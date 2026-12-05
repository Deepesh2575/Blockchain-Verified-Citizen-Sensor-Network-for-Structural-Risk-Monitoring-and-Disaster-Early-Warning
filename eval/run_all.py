"""
Phase 9 Master Reproducible Evaluation Suite (Fixed Seed = 42)
Regenerates ALL paper tables (Markdown + LaTeX) and publication-grade SVG figures
directly from raw datasets and live gateway / ML / Rust / EVM implementations:

  (a) Detection accuracy vs baselines (Tiny int8, Small int8, MyShake, STA/LTA, Classical Peak)
  (b) Consensus + Sybil attack sweep (attacker fraction vs false-trigger & miss rate)
  (c) Digital Twin natural vs cyber-physical tamper discrimination (RustFFT-6.1)
  (d) Federated learning poisoning (FedAvg vs Trimmed Mean vs Krum)
  (e) Incentive anti-gaming payoff analysis (solo spoofing, spam, k=2..20 collusion)
  (f) Blockchain EVM gas & Groth16 proving/verification latency benchmarks
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

os.environ.setdefault("TF_ENABLE_ONEDNN_OPTS", "0")
os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "2")

ROOT_DIR = Path(__file__).resolve().parent.parent
EVAL_DIR = Path(__file__).resolve().parent
RESULTS_DIR = EVAL_DIR / "results"
TABLES_DIR = EVAL_DIR / "tables"
FIGURES_DIR = EVAL_DIR / "figures"
ML_DIR = ROOT_DIR / "ml-training"

RESULTS_DIR.mkdir(parents=True, exist_ok=True)
TABLES_DIR.mkdir(parents=True, exist_ok=True)
FIGURES_DIR.mkdir(parents=True, exist_ok=True)

sys.path.insert(0, str(ML_DIR))


def run_exp_a_ml_baselines() -> dict:
    """Re-evaluates committed int8 .tflite models & baselines from processed_dataset.npz (SEED=42)."""
    import numpy as np
    from sklearn.linear_model import LogisticRegression
    from sklearn.model_selection import StratifiedGroupKFold
    from sklearn.preprocessing import StandardScaler

    from signal_features import sta_lta_trigger_window
    from train_pipeline import (
        ANDROID_MODELS_DIR,
        DATASET_NPZ,
        EVAL_REPORT_PATH,
        SEED,
        compress_features,
        compute_metrics,
        run_tflite_small,
        run_tflite_tiny,
        select_best_threshold,
    )

    if not DATASET_NPZ.exists():
        # In Docker clean clone before data download, trigger data_pipeline or fail loudly unless pre-cached
        raise FileNotFoundError(
            f"Processed dataset missing at {DATASET_NPZ}. Run `{sys.executable} ml-training/data_pipeline.py` first."
        )

    data = np.load(DATASET_NPZ, allow_pickle=False)
    X_feat = compress_features(data["X_feat"])
    X_win = compress_features(data["X_win"])
    y = data["y"]
    groups = data["groups"]

    sgkf = StratifiedGroupKFold(n_splits=5, shuffle=True, random_state=SEED)
    folds = list(sgkf.split(X_feat, y, groups))
    _, test_idx = folds[0]
    _, val_idx = folds[1]
    train_idx = np.concatenate([folds[2][1], folds[3][1], folds[4][1]])

    X_val_32, y_val = X_feat[val_idx], y[val_idx]
    X_test_32, y_test = X_feat[test_idx], y[test_idx]
    W_val, W_test = X_win[val_idx], X_win[test_idx]

    tiny_bytes = (ANDROID_MODELS_DIR / "vibration_anomaly_tiny_int8.tflite").read_bytes()
    small_bytes = (ANDROID_MODELS_DIR / "vibration_anomaly_small_int8.tflite").read_bytes()

    tiny_val_scores, _ = run_tflite_tiny(tiny_bytes, X_val_32[:, :12])
    tiny_thresh = select_best_threshold(y_val, tiny_val_scores)
    tiny_scores, tiny_ms = run_tflite_tiny(tiny_bytes, X_test_32[:, :12])
    tiny_metrics = compute_metrics(y_test, tiny_scores, tiny_thresh)
    tiny_metrics["inference_ms_host"] = round(tiny_ms, 4)
    tiny_metrics["size_kb"] = round(len(tiny_bytes) / 1024.0, 2)

    small_val_scores, _ = run_tflite_small(small_bytes, X_val_32, W_val)
    small_thresh = select_best_threshold(y_val, small_val_scores)
    small_scores, small_ms = run_tflite_small(small_bytes, X_test_32, W_test)
    small_metrics = compute_metrics(y_test, small_scores, small_thresh)
    small_metrics["inference_ms_host"] = round(small_ms, 4)
    small_metrics["size_kb"] = round(len(small_bytes) / 1024.0, 2)

    W_val_phys = data["X_win"][val_idx]
    W_test_phys = data["X_win"][test_idx]

    stalta_scores = np.array([sta_lta_trigger_window(np.abs(w[:, 0]))[1] for w in W_test_phys], dtype=np.float32)
    stalta_metrics = compute_metrics(y_test, np.clip(stalta_scores / 10.0, 0.0, 1.0), threshold=0.30)

    peak_val = np.max(np.abs(W_val_phys[:, :, 0]), axis=1)
    peak_test = np.max(np.abs(W_test_phys[:, :, 0]), axis=1)
    peak_t = select_best_threshold(y_val, np.clip(peak_val / 5.0, 0.0, 1.0))
    peak_metrics = compute_metrics(y_test, np.clip(peak_test / 5.0, 0.0, 1.0), threshold=peak_t)

    # MyShake-style logistic baseline (IQR, ZC rate, CAV, peak-to-peak features)
    myshake_cols = [0, 3, 4, 8]
    scaler = StandardScaler()
    ms_train = scaler.fit_transform(X_feat[train_idx][:, myshake_cols])
    ms_val = scaler.transform(X_val_32[:, myshake_cols])
    ms_test = scaler.transform(X_test_32[:, myshake_cols])
    clf = LogisticRegression(random_state=SEED, max_iter=1000)
    clf.fit(ms_train, y[train_idx])
    ms_thresh = select_best_threshold(y_val, clf.predict_proba(ms_val)[:, 1])
    ms_metrics = compute_metrics(y_test, clf.predict_proba(ms_test)[:, 1], threshold=ms_thresh)

    report = {
        "seed": SEED,
        "split_info": {
            "method": "StratifiedGroupKFold(n_splits=5)",
            "train_windows": int(len(train_idx)),
            "val_windows": int(len(val_idx)),
            "test_windows": int(len(test_idx)),
            "test_positives": int(np.sum(y_test == 1)),
            "test_negatives": int(np.sum(y_test == 0)),
        },
        "models": {"tiny_int8": tiny_metrics, "small_int8": small_metrics},
        "baselines": {
            "myshake_2016_features": ms_metrics,
            "sta_lta": stalta_metrics,
            "classical_peak_threshold": peak_metrics,
        },
    }
    (RESULTS_DIR / "exp_a_ml_baselines.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def run_exp_d_federated() -> dict:
    from federated_eval import evaluate_federated_poisoning

    rep = evaluate_federated_poisoning()
    (RESULTS_DIR / "exp_d_federated_poisoning.json").write_text(json.dumps(rep, indent=2), encoding="utf-8")
    return rep


def run_node_experiments() -> tuple[dict, dict, dict]:
    subprocess.run(["node", str(EVAL_DIR / "run_node_experiments.js")], cwd=str(ROOT_DIR), check=True)
    exp_b = json.loads((RESULTS_DIR / "exp_b_consensus_sybil.json").read_text(encoding="utf-8"))
    exp_c = json.loads((RESULTS_DIR / "exp_c_twin_discrimination.json").read_text(encoding="utf-8"))
    exp_e = json.loads((RESULTS_DIR / "exp_e_incentive_gaming.json").read_text(encoding="utf-8"))
    return exp_b, exp_c, exp_e


def run_blockchain_benchmarks() -> dict:
    npx_cmd = "npx.cmd" if os.name == "nt" else "npx"
    subprocess.run(
        [npx_cmd, "hardhat", "run", "scripts/benchmark_eval.mjs"],
        cwd=str(ROOT_DIR / "blockchain"),
        check=True,
    )
    return json.loads((RESULTS_DIR / "exp_f_blockchain_gas.json").read_text(encoding="utf-8"))


# ---- Vector SVG Plot Builders (zero extra dependencies) ----

def svg_bar_chart(title: str, subtitle: str, categories: list[str], series: list[tuple[str, str, list[float]]], y_max: float = 1.0, y_label: str = "Score") -> str:
    w, h = 760, 420
    pad_l, pad_r, pad_t, pad_b = 70, 30, 72, 95
    plot_w = w - pad_l - pad_r
    plot_h = h - pad_t - pad_b

    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}" font-family="Arial, Helvetica, sans-serif">',
        '<rect width="100%" height="100%" fill="#ffffff"/>',
        f'<text x="{w/2}" y="28" text-anchor="middle" font-size="16" font-weight="bold" fill="#0f172a">{title}</text>',
        f'<text x="{w/2}" y="47" text-anchor="middle" font-size="11" fill="#475569">{subtitle}</text>',
    ]

    # Grid & Y axis
    for step in range(6):
        val = (y_max / 5.0) * step
        yy = pad_t + plot_h - (val / y_max) * plot_h
        lines.append(f'<line x1="{pad_l}" y1="{yy:.1f}" x2="{w - pad_r}" y2="{yy:.1f}" stroke="#e2e8f0" stroke-width="1"/>')
        lines.append(f'<text x="{pad_l - 8}" y="{yy + 4:.1f}" text-anchor="end" font-size="10" fill="#475569">{val:.2f}</text>')
    lines.append(f'<line x1="{pad_l}" y1="{pad_t}" x2="{pad_l}" y2="{pad_t + plot_h}" stroke="#334155" stroke-width="1.5"/>')
    lines.append(f'<line x1="{pad_l}" y1="{pad_t + plot_h}" x2="{w - pad_r}" y2="{pad_t + plot_h}" stroke="#334155" stroke-width="1.5"/>')
    lines.append(f'<text x="18" y="{pad_t + plot_h / 2}" text-anchor="middle" font-size="11" fill="#334155" transform="rotate(-90 18 {pad_t + plot_h / 2})">{y_label}</text>')

    n_cat = len(categories)
    n_ser = len(series)
    group_w = plot_w / max(1, n_cat)
    bar_w = min(38.0, (group_w * 0.72) / max(1, n_ser))

    for ci, cat in enumerate(categories):
        gx = pad_l + ci * group_w + (group_w - bar_w * n_ser) / 2.0
        for si, (_, color, vals) in enumerate(series):
            v = vals[ci]
            bh = (v / y_max) * plot_h
            bx = gx + si * bar_w
            by = pad_t + plot_h - bh
            lines.append(f'<rect x="{bx:.1f}" y="{by:.1f}" width="{bar_w - 3:.1f}" height="{bh:.1f}" fill="{color}" rx="2"/>')
            lines.append(f'<text x="{bx + (bar_w - 3)/2:.1f}" y="{by - 4:.1f}" text-anchor="middle" font-size="9" fill="#0f172a">{v:.2f}</text>')
        cx = pad_l + ci * group_w + group_w / 2.0
        lines.append(f'<text x="{cx:.1f}" y="{pad_t + plot_h + 18}" text-anchor="middle" font-size="10.5" fill="#1e293b">{cat}</text>')

    # Legend
    lx = pad_l
    ly = h - 22
    for label, color, _ in series:
        lines.append(f'<rect x="{lx}" y="{ly - 10}" width="12" height="12" fill="{color}" rx="2"/>')
        lines.append(f'<text x="{lx + 17}" y="{ly}" font-size="11" fill="#1e293b">{label}</text>')
        lx += 160

    lines.append("</svg>")
    return "\n".join(lines)


def svg_line_chart(title: str, subtitle: str, x_vals: list[float], series: list[tuple[str, str, list[float]]], x_label: str, y_label: str, y_max: float = 1.0) -> str:
    w, h = 760, 420
    pad_l, pad_r, pad_t, pad_b = 70, 35, 72, 85
    plot_w = w - pad_l - pad_r
    plot_h = h - pad_t - pad_b

    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}" font-family="Arial, Helvetica, sans-serif">',
        '<rect width="100%" height="100%" fill="#ffffff"/>',
        f'<text x="{w/2}" y="28" text-anchor="middle" font-size="16" font-weight="bold" fill="#0f172a">{title}</text>',
        f'<text x="{w/2}" y="47" text-anchor="middle" font-size="11" fill="#475569">{subtitle}</text>',
    ]

    for step in range(6):
        val = (y_max / 5.0) * step
        yy = pad_t + plot_h - (val / y_max) * plot_h
        lines.append(f'<line x1="{pad_l}" y1="{yy:.1f}" x2="{w - pad_r}" y2="{yy:.1f}" stroke="#e2e8f0" stroke-width="1"/>')
        lines.append(f'<text x="{pad_l - 8}" y="{yy + 4:.1f}" text-anchor="end" font-size="10" fill="#475569">{val:.2f}</text>')

    lines.append(f'<line x1="{pad_l}" y1="{pad_t}" x2="{pad_l}" y2="{pad_t + plot_h}" stroke="#334155" stroke-width="1.5"/>')
    lines.append(f'<line x1="{pad_l}" y1="{pad_t + plot_h}" x2="{w - pad_r}" y2="{pad_t + plot_h}" stroke="#334155" stroke-width="1.5"/>')
    lines.append(f'<text x="{pad_l + plot_w/2}" y="{pad_t + plot_h + 36}" text-anchor="middle" font-size="11" fill="#334155">{x_label}</text>')
    lines.append(f'<text x="18" y="{pad_t + plot_h / 2}" text-anchor="middle" font-size="11" fill="#334155" transform="rotate(-90 18 {pad_t + plot_h / 2})">{y_label}</text>')

    x_min, x_max = min(x_vals), max(x_vals)
    x_span = max(1e-9, x_max - x_min)
    for xv in x_vals:
        px = pad_l + ((xv - x_min) / x_span) * plot_w
        lines.append(f'<line x1="{px:.1f}" y1="{pad_t + plot_h}" x2="{px:.1f}" y2="{pad_t + plot_h + 5}" stroke="#334155"/>')
        lines.append(f'<text x="{px:.1f}" y="{pad_t + plot_h + 18}" text-anchor="middle" font-size="10" fill="#1e293b">{xv:.2f}</text>')

    for _, color, y_vals in series:
        pts = []
        for xv, yv in zip(x_vals, y_vals):
            px = pad_l + ((xv - x_min) / x_span) * plot_w
            py = pad_t + plot_h - (yv / y_max) * plot_h
            pts.append(f"{px:.1f},{py:.1f}")
        lines.append(f'<polyline fill="none" stroke="{color}" stroke-width="2.5" points="{" ".join(pts)}"/>')
        for xv, yv in zip(x_vals, y_vals):
            px = pad_l + ((xv - x_min) / x_span) * plot_w
            py = pad_t + plot_h - (yv / y_max) * plot_h
            lines.append(f'<circle cx="{px:.1f}" cy="{py:.1f}" r="4.5" fill="{color}" stroke="#fff" stroke-width="1.2"/>')

    lx = pad_l
    ly = h - 18
    for label, color, _ in series:
        lines.append(f'<line x1="{lx}" y1="{ly - 4}" x2="{lx + 18}" y2="{ly - 4}" stroke="{color}" stroke-width="3"/>')
        lines.append(f'<text x="{lx + 24}" y="{ly}" font-size="10.5" fill="#1e293b">{label}</text>')
        lx += 215

    lines.append("</svg>")
    return "\n".join(lines)


def build_tables_and_figures(exp_a: dict, exp_b: dict, exp_c: dict, exp_d: dict, exp_e: dict, exp_f: dict) -> None:
    # ---- Figure 1: Exp (a) ML Models vs Baselines ----
    cats_a = ["Tiny Int8", "Small Int8", "MyShake", "STA/LTA", "Peak Thresh"]
    models_a = [
        exp_a["models"]["tiny_int8"],
        exp_a["models"]["small_int8"],
        exp_a["baselines"]["myshake_2016_features"],
        exp_a["baselines"]["sta_lta"],
        exp_a["baselines"]["classical_peak_threshold"],
    ]
    fig1 = svg_bar_chart(
        "Exp (a): Vibration Anomaly Detection vs. Baselines",
        f"StratifiedGroupKFold Test Split (n={exp_a['split_info']['test_windows']} windows, seed=42)",
        cats_a,
        [
            ("ROC-AUC", "#0284c7", [m["roc_auc"] for m in models_a]),
            ("PR-AUC", "#10b981", [m["pr_auc"] for m in models_a]),
            ("F1 Score", "#f59e0b", [m["f1"] for m in models_a]),
        ],
        y_max=1.0,
        y_label="Metric Value",
    )
    (FIGURES_DIR / "fig1_ml_roc_pr_baselines.svg").write_text(fig1, encoding="utf-8")

    # ---- Figure 2: Exp (b) Consensus + Sybil Sweep ----
    sybil_rows = [r for r in exp_b["results"] if r["attackType"] == "sybil_burst"]
    fractions = [r["attackerFraction"] for r in sybil_rows]
    # Also read honest miss rate across rows
    fig2 = svg_line_chart(
        "Exp (b): Multi-Device Consensus Under Sybil Burst Attack",
        "False-trigger rate vs attacker fraction (fixed seed=42, R=5km, W=30s)",
        fractions,
        [
            ("Sybil False-Trigger Rate", "#dc2626", [r["falseTriggerRate"] for r in sybil_rows]),
            ("Earthquake Miss Rate", "#0284c7", [r["missRate"] for r in sybil_rows]),
            ("Honest Confidence", "#16a34a", [r["honestConfidence"] for r in sybil_rows]),
        ],
        x_label="Malicious Attacker Fraction (f)",
        y_label="Rate / Score [0..1]",
        y_max=1.0,
    )
    (FIGURES_DIR / "fig2_sybil_consensus_sweep.svg").write_text(fig2, encoding="utf-8")

    # ---- Figure 3: Exp (c) Digital Twin Tamper vs Natural Discrimination ----
    cats_c = ["0.8Hz Quake", "2.4Hz Modal", "1.9Hz Damage", "12.8Hz OOB", "6.5Hz Tone", "Peer Conflict"]
    vals_c = [
        exp_c["perCategory"]["natural_08hz_quake"]["accuracy"],
        exp_c["perCategory"]["natural_bridge_modal_24hz"]["accuracy"],
        exp_c["perCategory"]["natural_damaged_bridge_19hz"]["accuracy"],
        exp_c["perCategory"]["tamper_out_of_band_128hz"]["accuracy"],
        exp_c["perCategory"]["tamper_narrowband_offmode_65hz"]["accuracy"],
        exp_c["perCategory"]["tamper_cross_device_conflict"]["accuracy"],
    ]
    fig3 = svg_bar_chart(
        "Exp (c): Digital Twin Natural Seismic vs Cyber-Physical Tamper",
        f"100 scenarios via RustFFT-6.1 (Accuracy={exp_c['accuracy']:.3f}, FPR={exp_c['fpr']:.3f}, F1={exp_c['f1']:.3f})",
        cats_c,
        [("Classification Accuracy", "#0f766e", vals_c)],
        y_max=1.0,
        y_label="Scenario Accuracy",
    )
    (FIGURES_DIR / "fig3_twin_tamper_discrimination.svg").write_text(fig3, encoding="utf-8")

    # ---- Figure 4: Exp (d) Federated Poisoning ----
    p_fracs = [r["poison_fraction"] for r in exp_d["fedavg"]]
    fig4 = svg_line_chart(
        "Exp (d): Federated Learning Byzantine Poisoning Sweep",
        "10 heterogeneous real-data clients, label-flip x8 scaling attack (seed=42)",
        p_fracs,
        [
            ("FedAvg ROC-AUC", "#dc2626", [r["test_roc_auc"] for r in exp_d["fedavg"]]),
            ("Trimmed Mean ROC-AUC", "#f59e0b", [r["test_roc_auc"] for r in exp_d["trimmed_mean"]]),
            ("Krum ROC-AUC", "#16a34a", [r["test_roc_auc"] for r in exp_d["krum"]]),
        ],
        x_label="Poisoned Client Fraction",
        y_label="Global Model Test ROC-AUC",
        y_max=1.0,
    )
    (FIGURES_DIR / "fig4_federated_poisoning.svg").write_text(fig4, encoding="utf-8")

    # ---- Figure 5: Exp (f) Merkle Batch Gas Amortization ----
    batch_cats = [f"N={b['batchSize']}" for b in exp_f["merkleAnchoring"]]
    gas_per_evt_k = [round(b["gasPerEvent"] / 1000.0, 2) for b in exp_f["merkleAnchoring"]]
    fig5 = svg_bar_chart(
        "Exp (f): On-Chain Merkle Anchoring Cost vs Batch Size",
        f"Hardhat EVM Measurements (Groth16 Verify={exp_f['groth16']['onChainVerifyGasUsed']} gas, 2-of-3 Trigger={exp_f['parametricTrigger2of3']['gasUsed']} gas)",
        batch_cats,
        [("Amortized kGas / Event", "#6366f1", gas_per_evt_k)],
        y_max=max(gas_per_evt_k) * 1.15,
        y_label="Gas per Event (Thousands)",
    )
    (FIGURES_DIR / "fig5_blockchain_gas_amortization.svg").write_text(fig5, encoding="utf-8")

    # ---- Paper Markdown Tables ----
    md = [
        "# Reproducible Paper Evaluation Tables (Seed = 42)",
        "",
        "## Table 1 — Experiment (a): Detection Accuracy vs. Baselines",
        "| Model / Baseline | Size (KB) | ROC-AUC | PR-AUC | Precision | Recall | F1 | FPR | Host Inf (ms) |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
        f"| **Tiny Int8 (Ours)** | {exp_a['models']['tiny_int8']['size_kb']:.2f} | **{exp_a['models']['tiny_int8']['roc_auc']:.4f}** | **{exp_a['models']['tiny_int8']['pr_auc']:.4f}** | {exp_a['models']['tiny_int8']['precision']:.4f} | {exp_a['models']['tiny_int8']['recall']:.4f} | **{exp_a['models']['tiny_int8']['f1']:.4f}** | {exp_a['models']['tiny_int8']['false_positive_rate']:.5f} | {exp_a['models']['tiny_int8']['inference_ms_host']:.4f} |",
        f"| **Small Int8 (Ours)** | {exp_a['models']['small_int8']['size_kb']:.2f} | {exp_a['models']['small_int8']['roc_auc']:.4f} | {exp_a['models']['small_int8']['pr_auc']:.4f} | {exp_a['models']['small_int8']['precision']:.4f} | {exp_a['models']['small_int8']['recall']:.4f} | {exp_a['models']['small_int8']['f1']:.4f} | **{exp_a['models']['small_int8']['false_positive_rate']:.5f}** | {exp_a['models']['small_int8']['inference_ms_host']:.4f} |",
        f"| MyShake (2016 features) | — | {exp_a['baselines']['myshake_2016_features']['roc_auc']:.4f} | {exp_a['baselines']['myshake_2016_features']['pr_auc']:.4f} | {exp_a['baselines']['myshake_2016_features']['precision']:.4f} | {exp_a['baselines']['myshake_2016_features']['recall']:.4f} | {exp_a['baselines']['myshake_2016_features']['f1']:.4f} | {exp_a['baselines']['myshake_2016_features']['false_positive_rate']:.5f} | — |",
        f"| STA/LTA Baseline | — | {exp_a['baselines']['sta_lta']['roc_auc']:.4f} | {exp_a['baselines']['sta_lta']['pr_auc']:.4f} | {exp_a['baselines']['sta_lta']['precision']:.4f} | {exp_a['baselines']['sta_lta']['recall']:.4f} | {exp_a['baselines']['sta_lta']['f1']:.4f} | {exp_a['baselines']['sta_lta']['false_positive_rate']:.5f} | — |",
        f"| Classical Peak Threshold | — | {exp_a['baselines']['classical_peak_threshold']['roc_auc']:.4f} | {exp_a['baselines']['classical_peak_threshold']['pr_auc']:.4f} | {exp_a['baselines']['classical_peak_threshold']['precision']:.4f} | {exp_a['baselines']['classical_peak_threshold']['recall']:.4f} | {exp_a['baselines']['classical_peak_threshold']['f1']:.4f} | {exp_a['baselines']['classical_peak_threshold']['false_positive_rate']:.5f} | — |",
        "",
        "## Table 2 — Experiment (b): Consensus Robustness Under Attacker Sweep",
        "| Attacker Fraction (f) | Attack Vector | False-Trigger Rate | Miss Rate | Honest Confidence | Attack Confidence |",
        "|---:|---|---:|---:|---:|---:|",
    ]
    for r in exp_b["results"]:
        md.append(
            f"| {r['attackerFraction']:.2f} | {r['attackType']} | {r['falseTriggerRate']:.3f} | {r['missRate']:.3f} | {r['honestConfidence']:.3f} | {r['attackConfidence']:.3f} |"
        )
    md.extend([
        "",
        "## Table 3 — Experiment (c): Digital Twin Natural Seismic vs. Tamper Discrimination",
        f"- Rust Engine Active: `{exp_c['rustEngineActive']}` | Accuracy: **{exp_c['accuracy']:.4f}** | TPR: **{exp_c['tpr']:.4f}** | FPR: **{exp_c['fpr']:.4f}** | F1: **{exp_c['f1']:.4f}** | Mean Latency: **{exp_c['meanLatencyMs']:.3f} ms**",
        "",
        "| Scenario Category | Cases | Accuracy | Mean Twin Corr |",
        "|---|---:|---:|---:|",
    ])
    for cat, stats in exp_c["perCategory"].items():
        md.append(f"| {cat} | {stats['total']} | {stats['accuracy']:.4f} | {stats['meanCorr']:.4f} |")

    md.extend([
        "",
        "## Table 4 — Experiment (d): Federated Poisoning Robustness (Test ROC-AUC)",
        "| Poison Fraction | FedAvg | Trimmed Mean | Krum |",
        "|---:|---:|---:|---:|",
    ])
    for fa, tm, kr in zip(exp_d["fedavg"], exp_d["trimmed_mean"], exp_d["krum"]):
        md.append(f"| {fa['poison_fraction']:.1f} | {fa['test_roc_auc']:.4f} | {tm['test_roc_auc']:.4f} | **{kr['test_roc_auc']:.4f}** |")

    md.extend([
        "",
        "## Table 5 — Experiments (e) & (f): Blockchain Gas, Groth16 & Incentive Payoffs",
        "| Batch Size (N) | Total Gas | Amortized Gas / Event | Proof Siblings | Local EVM Confirm (ms) |",
        "|---:|---:|---:|---:|---:|",
    ])
    for b in exp_f["merkleAnchoring"]:
        md.append(f"| {b['batchSize']} | {b['totalGasUsed']} | {b['gasPerEvent']:.2f} | {b['proofSiblings']} | {b['localEvmConfirmMs']:.2f} |")
    md.extend([
        "",
        f"- **2-of-3 Multi-Oracle Trigger Gas**: `{exp_f['parametricTrigger2of3']['gasUsed']} gas` (`{exp_f['parametricTrigger2of3']['localEvmConfirmMs']:.2f} ms` local EVM)",
        f"- **Groth16 Verify Gas**: `{exp_f['groth16']['onChainVerifyGasUsed']} gas` (`{exp_f['groth16']['constraints']}` constraints, host WASM mean prove `{exp_f['groth16']['hostWasmProveMsMean']:.2f} ms`)",
        f"- **Incentive Gaming Simulation (`simulation=true`)**: `allAttacksUnprofitable = {exp_e['allAttacksUnprofitable']}`",
    ])

    (TABLES_DIR / "PAPER_TABLES.md").write_text("\n".join(md) + "\n", encoding="utf-8")

    # ---- LaTeX Table Snippet ----
    tex = [
        "% Auto-generated by eval/run_all.py (seed=42)",
        "\\begin{table}[h]",
        "\\centering",
        "\\caption{Detection Accuracy vs. Baselines (StratifiedGroupKFold Test Split)}",
        "\\begin{tabular}{lcccc}",
        "\\hline",
        "Method & ROC-AUC & PR-AUC & F1 & FPR \\\\",
        "\\hline",
        f"Tiny Int8 (5.48 KB) & {exp_a['models']['tiny_int8']['roc_auc']:.4f} & {exp_a['models']['tiny_int8']['pr_auc']:.4f} & {exp_a['models']['tiny_int8']['f1']:.4f} & {exp_a['models']['tiny_int8']['false_positive_rate']:.5f} \\\\",
        f"Small Int8 (12.84 KB) & {exp_a['models']['small_int8']['roc_auc']:.4f} & {exp_a['models']['small_int8']['pr_auc']:.4f} & {exp_a['models']['small_int8']['f1']:.4f} & {exp_a['models']['small_int8']['false_positive_rate']:.5f} \\\\",
        f"MyShake (2016 features) & {exp_a['baselines']['myshake_2016_features']['roc_auc']:.4f} & {exp_a['baselines']['myshake_2016_features']['pr_auc']:.4f} & {exp_a['baselines']['myshake_2016_features']['f1']:.4f} & {exp_a['baselines']['myshake_2016_features']['false_positive_rate']:.5f} \\\\",
        f"STA/LTA & {exp_a['baselines']['sta_lta']['roc_auc']:.4f} & {exp_a['baselines']['sta_lta']['pr_auc']:.4f} & {exp_a['baselines']['sta_lta']['f1']:.4f} & {exp_a['baselines']['sta_lta']['false_positive_rate']:.5f} \\\\",
        f"Classical Peak & {exp_a['baselines']['classical_peak_threshold']['roc_auc']:.4f} & {exp_a['baselines']['classical_peak_threshold']['pr_auc']:.4f} & {exp_a['baselines']['classical_peak_threshold']['f1']:.4f} & {exp_a['baselines']['classical_peak_threshold']['false_positive_rate']:.5f} \\\\",
        "\\hline",
        "\\end{tabular}",
        "\\end{table}",
    ]
    (TABLES_DIR / "paper_tables.tex").write_text("\n".join(tex) + "\n", encoding="utf-8")


def main():
    print("Running Exp (a): ML Detection Accuracy vs Baselines...")
    exp_a = run_exp_a_ml_baselines()
    print("Running Exp (d): Federated Learning Poisoning Sweep...")
    exp_d = run_exp_d_federated()
    print("Running Exps (b, c, e): Consensus, Digital Twin (RustFFT), Incentives...")
    exp_b, exp_c, exp_e = run_node_experiments()
    print("Running Exp (f): Hardhat EVM Gas & Groth16 Benchmarks...")
    exp_f = run_blockchain_benchmarks()

    print("Generating Paper Tables (MD/TeX) & SVG Figures...")
    build_tables_and_figures(exp_a, exp_b, exp_c, exp_d, exp_e, exp_f)
    print("DONE! Outputs saved under eval/results/, eval/tables/, eval/figures/.")


if __name__ == "__main__":
    main()
