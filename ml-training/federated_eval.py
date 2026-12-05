"""
Evaluates real Federated Learning (FedAvg vs Coordinate-Wise Trimmed Mean vs Krum)
over subject/site-partitioned real sensor windows under Byzantine poisoning attacks.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

os.environ.setdefault("TF_ENABLE_ONEDNN_OPTS", "0")
os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "2")

import numpy as np
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import StratifiedGroupKFold
from sklearn.preprocessing import StandardScaler

BASE_DIR = Path(__file__).resolve().parent
DATASET_NPZ = BASE_DIR / "data" / "processed_dataset.npz"
FL_REPORT_PATH = BASE_DIR / "federated_eval_report.json"


def sigmoid(z: np.ndarray) -> np.ndarray:
    return 1.0 / (1.0 + np.exp(-np.clip(z, -30.0, 30.0)))


def local_sgd_update(w: np.ndarray, x: np.ndarray, y: np.ndarray, lr: float = 0.08, epochs: int = 5) -> np.ndarray:
    """Computes genuine local logistic-head SGD delta [bias + 12 weights] on client data."""
    w_loc = w.copy()
    n = max(1, len(x))
    x_aug = np.column_stack([np.ones(n, dtype=np.float32), x])
    for _ in range(epochs):
        probs = sigmoid(x_aug @ w_loc)
        grad = (x_aug.T @ (probs - y)) / n + 1e-4 * w_loc
        w_loc -= lr * grad
    return w_loc - w


def agg_fedavg(deltas: list[np.ndarray]) -> np.ndarray:
    return np.mean(np.stack(deltas), axis=0)


def agg_trimmed_mean(deltas: list[np.ndarray], trim_ratio: float = 0.25) -> np.ndarray:
    mat = np.sort(np.stack(deltas), axis=0)
    k = int(len(deltas) * trim_ratio)
    if 2 * k >= len(deltas):
        k = max(0, (len(deltas) - 1) // 2)
    trimmed = mat[k : len(deltas) - k] if k > 0 else mat
    return np.mean(trimmed, axis=0)


def agg_krum(deltas: list[np.ndarray], f_assumed: int) -> np.ndarray:
    n = len(deltas)
    m = max(1, n - f_assumed - 2)
    mat = np.stack(deltas)
    scores = []
    for i in range(n):
        dists = np.sum((mat - mat[i]) ** 2, axis=1)
        dists_sorted = np.sort(dists)
        scores.append(float(np.sum(dists_sorted[1 : m + 1])))
    return mat[int(np.argmin(scores))]


def evaluate_federated_poisoning() -> dict:
    data = np.load(DATASET_NPZ, allow_pickle=False)
    X_12 = data["X_feat"][:, :12]
    y = data["y"].astype(np.float32)
    groups = data["groups"]

    sgkf = StratifiedGroupKFold(n_splits=5, shuffle=True, random_state=42)
    train_idx, test_idx = next(sgkf.split(X_12, y, groups))

    scaler = StandardScaler()
    X_train = scaler.fit_transform(X_12[train_idx])
    X_test = scaler.transform(X_12[test_idx])
    y_train, y_test = y[train_idx], y[test_idx]

    # Partition train set into 10 heterogeneous clients (preserving positive+negative mix)
    rng = np.random.default_rng(42)
    pos_idx = np.where(y_train == 1)[0]
    neg_idx = np.where(y_train == 0)[0]
    rng.shuffle(pos_idx)
    rng.shuffle(neg_idx)
    n_clients = 10
    pos_splits = np.array_split(pos_idx, n_clients)
    neg_splits = np.array_split(neg_idx, n_clients)
    clients = [np.concatenate([pos_splits[i], neg_splits[i]]) for i in range(n_clients)]

    results = {}
    for method in ("fedavg", "trimmed_mean", "krum"):
        results[method] = []
        for poison_frac in (0.0, 0.1, 0.2, 0.3, 0.4):
            n_poison = int(round(n_clients * poison_frac))
            w = np.zeros(13, dtype=np.float32)
            for _round in range(12):
                deltas = []
                for cid in range(n_clients):
                    idx = clients[cid]
                    xc, yc = X_train[idx], y_train[idx]
                    if cid < n_poison:
                        # Byzantine label-flip + scaling attack (gradient ascent * 8)
                        d = local_sgd_update(w, xc, 1.0 - yc, lr=0.08, epochs=5) * 8.0
                    else:
                        d = local_sgd_update(w, xc, yc, lr=0.08, epochs=5)
                    deltas.append(d)

                if method == "fedavg":
                    w = w + agg_fedavg(deltas)
                elif method == "trimmed_mean":
                    w = w + agg_trimmed_mean(deltas, trim_ratio=0.25)
                else:
                    w = w + agg_krum(deltas, f_assumed=min(4, max(1, n_poison)))

            x_test_aug = np.column_stack([np.ones(len(X_test), dtype=np.float32), X_test])
            probs = sigmoid(x_test_aug @ w)
            auc = float(roc_auc_score(y_test, probs))
            results[method].append({
                "poison_fraction": poison_frac,
                "test_roc_auc": round(auc, 4),
            })

    FL_REPORT_PATH.write_text(json.dumps(results, indent=2), encoding="utf-8")
    print(json.dumps(results, indent=2))
    return results


if __name__ == "__main__":
    evaluate_federated_poisoning()
