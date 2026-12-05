"""
Trains Tiny (12-feature) and Small (32-feature + 256-sample waveform) structural/seismic
anomaly models on real datasets with strict subject/site-level StratifiedGroupKFold splits,
exports int8-quantized TFLite models, updates model_manifest.json with SHA-256 hashes,
and evaluates against STA/LTA, classical threshold, and MyShake-style phone baselines.
"""
from __future__ import annotations

import hashlib
import json
import os
import time
from pathlib import Path

os.environ.setdefault("TF_ENABLE_ONEDNN_OPTS", "0")
os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "2")

import numpy as np
import tensorflow as tf
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import average_precision_score, fbeta_score, f1_score, precision_score, recall_score, roc_auc_score
from sklearn.model_selection import StratifiedGroupKFold
from sklearn.preprocessing import StandardScaler

from signal_features import extract_vibration_features, sta_lta_trigger_window

BASE_DIR = Path(__file__).resolve().parent
DATASET_NPZ = BASE_DIR / "data" / "processed_dataset.npz"
SEISMIC_DIR = BASE_DIR / "data" / "raw" / "seismic"
ANDROID_MODELS_DIR = BASE_DIR.parent / "android" / "sensing-core" / "src" / "main" / "assets" / "models"
EVAL_REPORT_PATH = BASE_DIR / "eval_report.json"

WINDOWS_PER_DEVICE_DAY = 86400.0 / 5.12
SEED = 42


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def compress_features(x: np.ndarray) -> np.ndarray:
    """Signed log1p compression; mirrored identically in TfliteVibrationAnomalyDetector.kt."""
    return (np.sign(x) * np.log1p(np.abs(x))).astype(np.float32)


def build_tiny_model(mean_12: np.ndarray, std_12: np.ndarray, batch_size: int | None = None) -> tf.keras.Model:
    tf.keras.utils.set_random_seed(SEED)
    inp = tf.keras.Input(shape=(12,), batch_size=batch_size, name="features")
    x = tf.keras.layers.Normalization(mean=mean_12, variance=std_12 ** 2, invert=False)(inp)
    x = tf.keras.layers.Dense(32, activation="relu")(x)
    x = tf.keras.layers.Dropout(0.15)(x)
    x = tf.keras.layers.Dense(16, activation="relu")(x)
    out = tf.keras.layers.Dense(1, name="logit")(x)  # raw logit -> sigmoid in Kotlin
    return tf.keras.Model(inp, out, name="vibration_tiny")


def build_small_model(
    mean_32: np.ndarray,
    std_32: np.ndarray,
    w_mean: float,
    w_std: float,
    batch_size: int | None = None,
) -> tf.keras.Model:
    tf.keras.utils.set_random_seed(SEED)
    reg = tf.keras.regularizers.l2(1e-3)
    feat_in = tf.keras.Input(shape=(32,), batch_size=batch_size, name="features")
    win_in = tf.keras.Input(shape=(256, 1), batch_size=batch_size, name="window")

    f = tf.keras.layers.Normalization(mean=mean_32, variance=std_32 ** 2, invert=False)(feat_in)
    f = tf.keras.layers.Dense(32, activation="relu", kernel_regularizer=reg)(f)
    f = tf.keras.layers.Dropout(0.25)(f)

    w = tf.keras.layers.Rescaling(scale=1.0 / max(w_std, 1e-6), offset=-w_mean / max(w_std, 1e-6))(win_in)
    w = tf.keras.layers.Conv1D(12, 7, activation="relu", kernel_regularizer=reg)(w)
    w = tf.keras.layers.MaxPooling1D(4)(w)
    w = tf.keras.layers.Conv1D(16, 5, activation="relu", kernel_regularizer=reg)(w)
    w = tf.keras.layers.GlobalAveragePooling1D()(w)
    w = tf.keras.layers.Dropout(0.25)(w)

    z = tf.keras.layers.Concatenate()([f, w])
    z = tf.keras.layers.Dense(24, activation="relu", kernel_regularizer=reg)(z)
    z = tf.keras.layers.Dropout(0.25)(z)
    out = tf.keras.layers.Dense(2, name="logits")(z)
    return tf.keras.Model([feat_in, win_in], out, name="vibration_small")


def export_int8_tflite(model: tf.keras.Model, rep_gen, out_path: Path) -> bytes:
    converter = tf.lite.TFLiteConverter.from_keras_model(model)
    converter.optimizations = [tf.lite.Optimize.DEFAULT]
    converter.representative_dataset = rep_gen
    tflite_bytes = converter.convert()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(tflite_bytes)
    return tflite_bytes


def run_tflite_tiny(tflite_bytes: bytes, x_12: np.ndarray) -> tuple[np.ndarray, float]:
    interp = tf.lite.Interpreter(model_content=tflite_bytes)
    interp.allocate_tensors()
    in_det = interp.get_input_details()[0]
    out_det = interp.get_output_details()[0]
    scores = np.zeros(len(x_12), dtype=np.float32)

    t0 = time.perf_counter()
    for i in range(len(x_12)):
        interp.set_tensor(in_det["index"], x_12[i : i + 1].astype(np.float32))
        interp.invoke()
        logit = float(interp.get_tensor(out_det["index"])[0][0])
        scores[i] = 1.0 / (1.0 + np.exp(-np.clip(logit, -30.0, 30.0)))
    elapsed_ms = (time.perf_counter() - t0) * 1000.0 / max(1, len(x_12))
    return scores, elapsed_ms


def run_tflite_small(tflite_bytes: bytes, x_32: np.ndarray, w_256: np.ndarray) -> tuple[np.ndarray, float]:
    interp = tf.lite.Interpreter(model_content=tflite_bytes)
    interp.allocate_tensors()
    in_dets = interp.get_input_details()
    out_det = interp.get_output_details()[0]
    if tuple(in_dets[0]["shape"])[-1] == 32:
        feat_idx, win_idx = in_dets[0]["index"], in_dets[1]["index"]
    else:
        feat_idx, win_idx = in_dets[1]["index"], in_dets[0]["index"]

    scores = np.zeros(len(x_32), dtype=np.float32)
    t0 = time.perf_counter()
    for i in range(len(x_32)):
        interp.set_tensor(feat_idx, x_32[i : i + 1].astype(np.float32))
        interp.set_tensor(win_idx, w_256[i : i + 1].astype(np.float32))
        interp.invoke()
        logits = interp.get_tensor(out_det["index"])[0]
        m = np.max(logits)
        exps = np.exp(logits - m)
        scores[i] = float(exps[1] / np.sum(exps))
    elapsed_ms = (time.perf_counter() - t0) * 1000.0 / max(1, len(x_32))
    return scores, elapsed_ms


def select_best_threshold(y_true: np.ndarray, scores: np.ndarray) -> float:
    """Selects precision-oriented threshold (F_0.5) on validation split to curb false alarms."""
    best_t, best_score = 0.5, -1.0
    for t in np.linspace(0.50, 0.95, 46):
        s = fbeta_score(y_true, (scores >= t).astype(int), beta=0.5, zero_division=0)
        if s > best_score:
            best_score = s
            best_t = float(t)
    return best_t


def compute_metrics(y_true: np.ndarray, scores: np.ndarray, threshold: float) -> dict[str, float]:
    preds = (scores >= threshold).astype(int)
    neg_mask = y_true == 0
    fpr = float(np.mean(preds[neg_mask] == 1)) if np.any(neg_mask) else 0.0
    return {
        "roc_auc": round(float(roc_auc_score(y_true, scores)), 4),
        "pr_auc": round(float(average_precision_score(y_true, scores)), 4),
        "f1": round(float(f1_score(y_true, preds, zero_division=0)), 4),
        "precision": round(float(precision_score(y_true, preds, zero_division=0)), 4),
        "recall": round(float(recall_score(y_true, preds, zero_division=0)), 4),
        "false_positive_rate": round(fpr, 5),
        "false_alarms_per_device_day": round(fpr * WINDOWS_PER_DEVICE_DAY, 2),
        "threshold": round(float(threshold), 4),
    }


def myshake_features(w_256: np.ndarray) -> np.ndarray:
    """Published phone-based earthquake feature triad (Kong et al., Sci. Adv. 2016): IQR, ZCR, max|a|."""
    w = w_256[:, :, 0]
    iqr = np.percentile(w, 75, axis=1) - np.percentile(w, 25, axis=1)
    zcr = np.mean((w[:, 1:] * w[:, :-1]) < 0, axis=1)
    max_amp = np.max(np.abs(w), axis=1)
    return np.column_stack([iqr, zcr, max_amp]).astype(np.float32)


def measure_detection_latency_sec(
    test_groups: set[str],
    tflite_tiny_bytes: bytes,
    tiny_thresh: float,
) -> dict[str, float]:
    from signal_features import extract_orientation_invariant_signals, resample_uniform

    index_file = SEISMIC_DIR / "seismic_index.json"
    if not index_file.exists():
        return {"mean_latency_sec": 0.0, "stations_evaluated": 0}

    records = json.loads(index_file.read_text(encoding="utf-8"))
    latencies = []
    for rec in records:
        if rec["label"] != 1 or rec["group"] not in test_groups:
            continue
        d = np.load(BASE_DIR / rec["file"])
        xyz = d["xyz"]
        fs = float(d["fs"])
        ts_ns = (np.arange(len(xyz), dtype=np.float64) * (1e9 / fs)).astype(np.int64)
        _, xyz_50 = resample_uniform(ts_ns, xyz.astype(np.float32), 50.0)
        dyn_mag, pca1 = extract_orientation_invariant_signals(xyz_50, 50.0)

        onset_idx = int(np.argmax(dyn_mag >= 0.08))
        if dyn_mag[onset_idx] < 0.08:
            continue

        detected_idx = None
        for end_idx in range(max(128, onset_idx), len(pca1), 25):
            win = pca1[end_idx - 128 : end_idx]
            feat12 = compress_features(extract_vibration_features(win, 50.0, feature_count=12)[np.newaxis, :])
            score, _ = run_tflite_tiny(tflite_tiny_bytes, feat12)
            if score[0] >= tiny_thresh:
                detected_idx = end_idx
                break
        if detected_idx is not None:
            latencies.append(max(0.0, (detected_idx - onset_idx) / 50.0))

    return {
        "mean_latency_sec": round(float(np.mean(latencies)), 3) if latencies else 0.0,
        "p90_latency_sec": round(float(np.percentile(latencies, 90)), 3) if latencies else 0.0,
        "stations_evaluated": len(latencies),
    }


def main():
    if not DATASET_NPZ.exists():
        raise FileNotFoundError(f"{DATASET_NPZ} not found. Run data_pipeline.py first.")

    data = np.load(DATASET_NPZ, allow_pickle=False)
    X_feat_raw = data["X_feat"]
    X_feat = compress_features(X_feat_raw)
    X_win = compress_features(data["X_win"])
    y = data["y"]
    groups = data["groups"]
    domains = data["domains"]

    sgkf = StratifiedGroupKFold(n_splits=5, shuffle=True, random_state=SEED)
    folds = list(sgkf.split(X_feat, y, groups))
    _, test_idx = folds[0]
    _, val_idx = folds[1]
    train_idx = np.concatenate([folds[2][1], folds[3][1], folds[4][1]])

    assert len(set(groups[train_idx]).intersection(set(groups[test_idx]))) == 0
    assert len(set(groups[val_idx]).intersection(set(groups[test_idx]))) == 0

    X_train_32, y_train = X_feat[train_idx], y[train_idx]
    X_val_32, y_val = X_feat[val_idx], y[val_idx]
    X_test_32, y_test = X_feat[test_idx], y[test_idx]
    W_train, W_val, W_test = X_win[train_idx], X_win[val_idx], X_win[test_idx]

    mean_32 = np.mean(X_train_32, axis=0).astype(np.float32)
    std_32 = np.maximum(np.std(X_train_32, axis=0), 1e-6).astype(np.float32)
    w_mean = float(np.mean(W_train))
    w_std = float(max(np.std(W_train), 1e-6))

    # 1. Train & Export TINY (12 compressed features, int8)
    tiny_model = build_tiny_model(mean_32[:12], std_32[:12])
    tiny_model.compile(
        optimizer=tf.keras.optimizers.Adam(learning_rate=1.5e-3),
        loss=tf.keras.losses.BinaryCrossentropy(from_logits=True),
        metrics=[tf.keras.metrics.AUC(from_logits=True, name="auc")],
    )
    tiny_model.fit(
        X_train_32[:, :12],
        y_train,
        validation_data=(X_val_32[:, :12], y_val),
        epochs=45,
        batch_size=64,
        callbacks=[tf.keras.callbacks.EarlyStopping(patience=8, restore_best_weights=True)],
        verbose=0,
    )
    tiny_export = build_tiny_model(mean_32[:12], std_32[:12], batch_size=1)
    tiny_export.set_weights(tiny_model.get_weights())

    def rep_tiny():
        for i in range(min(200, len(X_train_32))):
            yield {"features": X_train_32[i : i + 1, :12].astype(np.float32)}

    tiny_path = ANDROID_MODELS_DIR / "vibration_anomaly_tiny_int8.tflite"
    tiny_bytes = export_int8_tflite(tiny_export, rep_tiny, tiny_path)

    tiny_val_scores, _ = run_tflite_tiny(tiny_bytes, X_val_32[:, :12])
    tiny_thresh = select_best_threshold(y_val, tiny_val_scores)
    tiny_test_scores, tiny_ms = run_tflite_tiny(tiny_bytes, X_test_32[:, :12])
    tiny_metrics = compute_metrics(y_test, tiny_test_scores, tiny_thresh)
    tiny_metrics["inference_ms_host"] = round(tiny_ms, 4)
    tiny_metrics["size_kb"] = round(len(tiny_bytes) / 1024.0, 2)

    # 2. Train & Export SMALL (32 compressed features + 256 window, int8)
    small_model = build_small_model(mean_32, std_32, w_mean, w_std)
    small_model.compile(
        optimizer=tf.keras.optimizers.Adam(learning_rate=1.5e-3),
        loss=tf.keras.losses.SparseCategoricalCrossentropy(from_logits=True),
        metrics=["accuracy"],
    )
    small_model.fit(
        [X_train_32, W_train],
        y_train,
        validation_data=([X_val_32, W_val], y_val),
        epochs=45,
        batch_size=64,
        callbacks=[tf.keras.callbacks.EarlyStopping(patience=8, restore_best_weights=True)],
        verbose=0,
    )
    small_export = build_small_model(mean_32, std_32, w_mean, w_std, batch_size=1)
    small_export.set_weights(small_model.get_weights())

    def rep_small():
        for i in range(min(200, len(X_train_32))):
            yield {
                "features": X_train_32[i : i + 1].astype(np.float32),
                "window": W_train[i : i + 1].astype(np.float32),
            }

    small_path = ANDROID_MODELS_DIR / "vibration_anomaly_small_int8.tflite"
    small_bytes = export_int8_tflite(small_export, rep_small, small_path)

    small_val_scores, _ = run_tflite_small(small_bytes, X_val_32, W_val)
    small_thresh = select_best_threshold(y_val, small_val_scores)
    small_test_scores, small_ms = run_tflite_small(small_bytes, X_test_32, W_test)
    small_metrics = compute_metrics(y_test, small_test_scores, small_thresh)
    small_metrics["inference_ms_host"] = round(small_ms, 4)
    small_metrics["size_kb"] = round(len(small_bytes) / 1024.0, 2)

    # 3. Baselines on exact same test split (evaluated on uncompressed physical waveforms)
    W_test_phys = data["X_win"][test_idx]
    W_train_phys = data["X_win"][train_idx]
    W_val_phys = data["X_win"][val_idx]

    stalta_scores = np.array([sta_lta_trigger_window(np.abs(w[:, 0]))[1] for w in W_test_phys], dtype=np.float32)
    stalta_prob = np.clip(stalta_scores / 10.0, 0.0, 1.0)
    stalta_metrics = compute_metrics(y_test, stalta_prob, threshold=0.30)

    peak_val = np.max(np.abs(W_val_phys[:, :, 0]), axis=1)
    peak_test = np.max(np.abs(W_test_phys[:, :, 0]), axis=1)
    peak_norm = np.clip(peak_test / 5.0, 0.0, 1.0)
    best_p_thresh = select_best_threshold(y_val, np.clip(peak_val / 5.0, 0.0, 1.0))
    classical_metrics = compute_metrics(y_test, peak_norm, threshold=best_p_thresh)

    scaler = StandardScaler()
    ms_train = scaler.fit_transform(myshake_features(W_train_phys))
    ms_val = scaler.transform(myshake_features(W_val_phys))
    ms_test = scaler.transform(myshake_features(W_test_phys))
    ms_clf = LogisticRegression(random_state=SEED, max_iter=500)
    ms_clf.fit(ms_train, y_train)
    ms_thresh = select_best_threshold(y_val, ms_clf.predict_proba(ms_val)[:, 1])
    ms_test_scores = ms_clf.predict_proba(ms_test)[:, 1]
    myshake_metrics = compute_metrics(y_test, ms_test_scores, threshold=ms_thresh)

    hard_neg_fpr = {}
    for dom in sorted(set(domains[test_idx].tolist())):
        if dom == "seismic_quake":
            continue
        m = domains[test_idx] == dom
        hard_neg_fpr[dom] = {
            "n_test_windows": int(np.sum(m)),
            "tiny_fpr": round(float(np.mean(tiny_test_scores[m] >= tiny_thresh)), 4),
            "small_fpr": round(float(np.mean(small_test_scores[m] >= small_thresh)), 4),
            "myshake_fpr": round(float(np.mean(ms_test_scores[m] >= ms_thresh)), 4),
            "stalta_fpr": round(float(np.mean(stalta_prob[m] >= 0.30)), 4),
        }

    test_groups = set(groups[test_idx].tolist())
    latency_stats = measure_detection_latency_sec(test_groups, tiny_bytes, tiny_thresh)
    tiny_metrics["est_inference_mah_per_day"] = round(WINDOWS_PER_DEVICE_DAY * tiny_ms / 3_600_000.0 * 52.0, 4)
    small_metrics["est_inference_mah_per_day"] = round(WINDOWS_PER_DEVICE_DAY * small_ms / 3_600_000.0 * 52.0, 4)

    manifest = {
        "models": [
            {
                "id": "tiny",
                "file": "models/vibration_anomaly_tiny_int8.tflite",
                "version": "2.0.0",
                "input_features": 12,
                "feature_transform": "signed_log1p",
                "quantization": "int8",
                "size_bytes": len(tiny_bytes),
                "size_kb": round(len(tiny_bytes) / 1024.0, 2),
                "sha256": sha256_bytes(tiny_bytes),
                "recommended_threshold": round(tiny_thresh, 4),
            },
            {
                "id": "small",
                "file": "models/vibration_anomaly_small_int8.tflite",
                "version": "2.0.0",
                "input_features": 32,
                "window_samples": 256,
                "feature_transform": "signed_log1p",
                "quantization": "int8",
                "size_bytes": len(small_bytes),
                "size_kb": round(len(small_bytes) / 1024.0, 2),
                "sha256": sha256_bytes(small_bytes),
                "recommended_threshold": round(small_thresh, 4),
            },
        ]
    }
    manifest_path = ANDROID_MODELS_DIR / "model_manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    report = {
        "split_info": {
            "method": "StratifiedGroupKFold(n_splits=5)",
            "train_windows": int(len(train_idx)),
            "val_windows": int(len(val_idx)),
            "test_windows": int(len(test_idx)),
            "train_positives": int(np.sum(y_train == 1)),
            "test_positives": int(np.sum(y_test == 1)),
            "zero_group_leakage": True,
        },
        "models": {
            "tiny_int8": tiny_metrics,
            "small_int8": small_metrics,
        },
        "baselines": {
            "sta_lta": stalta_metrics,
            "classical_peak_threshold": classical_metrics,
            "myshake_2016_features": myshake_metrics,
        },
        "hard_negative_fpr_by_domain": hard_neg_fpr,
        "detection_latency": latency_stats,
    }
    EVAL_REPORT_PATH.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
