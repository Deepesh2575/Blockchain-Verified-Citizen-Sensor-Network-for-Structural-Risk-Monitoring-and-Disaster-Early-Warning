"""
Exact Python mirror of Android SignalProcessor.kt + VibrationFeatureExtractor.kt.
Ensures train/inference feature parity between Python training and Kotlin on-device TFLite inference.
"""
from __future__ import annotations

import math
import numpy as np
from scipy.signal import butter, sosfiltfilt, welch

ALL_FEATURE_NAMES = [
    # Time domain (12) — TINY uses [0..11]
    "rms", "peak", "peak_to_peak", "crest_factor", "variance", "std", "skewness", "kurtosis",
    "jerk_rms", "jerk_peak", "zero_crossing_rate", "energy",
    # Frequency domain (9)
    "band_0_5_1hz", "band_1_2hz", "band_2_5hz", "band_5_10hz", "band_10_20hz",
    "band_20_40hz", "spectral_centroid", "spectral_spread", "spectral_entropy", "dominant_freq",
    # Structural proxies (8)
    "fundamental_freq", "harmonic_ratio_2f", "harmonic_ratio_3f", "modal_energy_ratio",
    "decay_rate", "quality_factor_q", "impulse_factor", "clearance_factor",
    # Gyro / context slots up to 32 — SMALL uses [0..31]
    "gyro_rms", "gyro_peak", "gyro_accel_ratio",
]


def resample_uniform(timestamps_ns: np.ndarray, xyz: np.ndarray, target_rate_hz: float = 50.0) -> tuple[np.ndarray, np.ndarray]:
    """Resamples irregular timestamped 3-axis samples onto a uniform sample rate grid."""
    if len(timestamps_ns) < 4:
        return timestamps_ns, xyz
    order = np.argsort(timestamps_ns)
    ts = timestamps_ns[order]
    vals = xyz[order]
    _, unique_idx = np.unique(ts, return_index=True)
    ts = ts[unique_idx]
    vals = vals[unique_idx]
    if len(ts) < 4 or ts[-1] <= ts[0]:
        return ts, vals
    dt_ns = 1e9 / target_rate_hz
    t_grid = np.arange(ts[0], ts[-1] + 0.5 * dt_ns, dt_ns)
    out = np.column_stack([np.interp(t_grid, ts, vals[:, c]) for c in range(3)]).astype(np.float32)
    return t_grid.astype(np.int64), out


def bandpass_zero_phase(signal: np.ndarray, fs: float, low_hz: float = 0.4, high_hz: float = 20.0) -> np.ndarray:
    """Zero-phase 2nd-order Butterworth bandpass mirroring SignalProcessor.bandPassZeroPhase."""
    if len(signal) < 12 or fs <= 2.0:
        return signal.astype(np.float32)
    nyq = 0.5 * fs
    safe_low = max(0.05, min(low_hz, nyq * 0.4))
    safe_high = max(safe_low * 1.5, min(high_hz, nyq * 0.9))
    sos = butter(2, [safe_low / nyq, safe_high / nyq], btype="bandpass", output="sos")
    padlen = min(15, len(signal) - 1)
    return sosfiltfilt(sos, signal.astype(np.float64), padlen=padlen).astype(np.float32)


def extract_orientation_invariant_signals(xyz: np.ndarray, fs: float = 50.0) -> tuple[np.ndarray, np.ndarray]:
    """
    Removes static gravity per axis, bandpass filters [0.4, 20.0] Hz,
    and returns (dynamic_magnitude, pca_primary_1d).
    """
    xyz_centered = xyz - np.mean(xyz, axis=0, keepdims=True)
    bp = np.column_stack([bandpass_zero_phase(xyz_centered[:, c], fs) for c in range(3)])
    dyn_mag = np.linalg.norm(bp, axis=1).astype(np.float32)

    cov = (bp.T @ bp) / max(1, len(bp))
    eigvals, eigvecs = np.linalg.eigh(cov)
    v1 = eigvecs[:, int(np.argmax(eigvals))]
    pca1 = (bp @ v1).astype(np.float32)
    return dyn_mag, pca1


def welch_peak_frequency(signal: np.ndarray, fs: float = 50.0, min_hz: float = 0.4, max_hz: float = 20.0) -> float:
    if len(signal) < 16:
        return 0.0
    nperseg = min(len(signal), 128)
    nfft = max(1024, 1 << int(math.ceil(math.log2(nperseg))))
    freqs, psd = welch(signal, fs=fs, window="hann", nperseg=nperseg, noverlap=nperseg // 2, nfft=nfft)
    mask = (freqs >= min_hz) & (freqs <= min(max_hz, fs * 0.45))
    idxs = np.where(mask)[0]
    if len(idxs) == 0:
        return 0.0
    best_i = idxs[int(np.argmax(psd[idxs]))]
    df = freqs[1] - freqs[0]
    if 0 < best_i < len(psd) - 1:
        y0, y1, y2 = float(psd[best_i - 1]), float(psd[best_i]), float(psd[best_i + 1])
        denom = y0 - 2.0 * y1 + y2
        if abs(denom) > 1e-20:
            delta = max(-0.5, min(0.5, 0.5 * (y0 - y2) / denom))
            return float((best_i + delta) * df)
    return float(freqs[best_i])


def extract_vibration_features(window: np.ndarray, fs: float = 50.0, feature_count: int = 32) -> np.ndarray:
    """
    Mirrors VibrationFeatureExtractor.extract(...) over a preprocessed 1D window
    (e.g., PCA1 or gravity-removed dynamic acceleration).
    """
    full = np.zeros(len(ALL_FEATURE_NAMES), dtype=np.float32)
    n = len(window)
    if n < 4:
        return full[:feature_count]

    w = window.astype(np.float64)
    mean = float(np.mean(w))
    std = float(np.std(w, ddof=1)) if n > 1 else 0.0
    rms = float(np.sqrt(np.mean(w * w)))
    peak = float(np.max(w))
    min_val = float(np.min(w))
    peak_to_peak = peak - min_val
    crest = peak / rms if rms > 1e-6 else 0.0
    variance = std * std
    energy = float(np.sum(w * w))

    if std >= 1e-6:
        z = (w - mean) / std
        skew = float(np.mean(z ** 3))
        kurt = float(np.mean(z ** 4)) - 3.0
    else:
        skew = 0.0
        kurt = 0.0

    diffs = np.diff(w)
    j_rms = float(np.sqrt(np.mean(diffs * diffs))) if len(diffs) > 0 else 0.0
    j_peak = float(np.max(np.abs(diffs))) if len(diffs) > 0 else 0.0
    zcr = float(np.sum((w[1:] * w[:-1]) < 0)) / max(1, n - 1)

    full[0] = rms
    full[1] = peak
    full[2] = peak_to_peak
    full[3] = crest
    full[4] = variance
    full[5] = std
    full[6] = skew
    full[7] = kurt
    full[8] = j_rms
    full[9] = j_peak
    full[10] = zcr
    full[11] = energy

    if feature_count <= 12:
        return full[:feature_count]

    # Magnitude spectrum matching VibrationFeatureExtractor.magnitudeSpectrum
    fft_vals = np.fft.rfft(w)
    half = n // 2
    spec = np.zeros(half, dtype=np.float64)
    for k in range(1, half):
        if k < len(fft_vals):
            spec[k] = abs(fft_vals[k])

    bands = [0.5, 1.0, 2.0, 5.0, 10.0, 20.0, 40.0]
    band_energies = np.zeros(len(bands) - 1, dtype=np.float64)
    freqs = np.arange(half) * (fs / n)
    for b in range(len(bands) - 1):
        mask = (freqs >= bands[b]) & (freqs <= bands[b + 1])
        mask[0] = False
        band_energies[b] = np.sum(spec[mask] ** 2)

    for i in range(min(5, len(band_energies))):
        full[12 + i] = float(band_energies[i])

    spec_sum = float(np.sum(spec))
    centroid = float(np.sum(freqs * spec) / spec_sum) if spec_sum > 0 else 0.0
    spread = float(np.sqrt(np.sum(((freqs - centroid) ** 2) * spec) / spec_sum)) if spec_sum > 0 else 0.0
    total_safe = max(spec_sum, 1e-8)
    probs = spec / total_safe
    pos = probs > 0
    entropy = float(-np.sum(probs[pos] * np.log(probs[pos])))
    dom_freq = float(np.argmax(spec[1:]) + 1) * fs / n if half > 2 else 0.0

    full[17] = centroid
    full[18] = spread
    full[19] = entropy
    full[20] = dom_freq
    full[21] = dom_freq

    def harmonic_ratio(h: int) -> float:
        target = dom_freq * h
        m = np.abs(freqs - target) < 0.5
        return float(np.sum(spec[m]) / total_safe)

    full[22] = harmonic_ratio(2)
    full[23] = harmonic_ratio(3)
    b_sum = float(np.sum(band_energies))
    full[24] = float(band_energies[2] / b_sum) if b_sum > 0 else 0.0

    peak_idx = int(np.argmax(w))
    if peak_idx < n - 2:
        env = np.abs(w[peak_idx:])
        mid = len(env) // 2
        if env[mid] >= 1e-6:
            decay = float(-math.log((env[-1] + 1e-6) / (env[mid] + 1e-6)) / max(1, len(env) - mid))
        else:
            decay = 0.0
    else:
        decay = 0.0
    full[25] = decay
    full[26] = float(dom_freq / (2.0 * decay)) if decay > 0 else 0.0
    full[27] = crest
    full[28] = float(peak_to_peak / peak) if peak > 0 else 0.0

    return full[:feature_count]


def sta_lta_trigger_window(
    dyn_mag: np.ndarray,
    fs: float = 50.0,
    short_sec: float = 0.5,
    long_sec: float = 10.0,
    trigger_ratio: float = 3.0,
    min_sta: float = 0.08,
) -> tuple[bool, float]:
    """Mirrors StaLtaDetector.kt for baseline evaluation."""
    sta_alpha = min(1.0, max(0.001, 1.0 / max(1.0, short_sec * fs)))
    lta_alpha = min(0.5, max(0.0005, 1.0 / max(1.0, long_sec * fs)))
    sta = 0.0
    lta = 0.05
    max_ratio = 0.0
    triggered = False
    for i, x_raw in enumerate(dyn_mag):
        x = abs(float(x_raw))
        sta = x if i == 0 else sta + sta_alpha * (x - sta)
        if not triggered:
            lta = max(0.03, x) if i == 0 else lta + lta_alpha * (x - lta)
        ratio = sta / max(0.02, lta)
        if ratio > max_ratio:
            max_ratio = ratio
        if i >= 10 and sta >= min_sta and ratio >= trigger_ratio:
            triggered = True
    return triggered, float(max_ratio)
