use rustfft::{num_complex::Complex, FftPlanner};
use std::f64::consts::PI;

#[derive(Debug, Clone, PartialEq)]
pub struct PsdAnalysisResult {
    pub freqs_hz: Vec<f64>,
    pub psd: Vec<f64>,
    pub peak_frequency_hz: f64,
    pub peak_power: f64,
    pub total_power: f64,
    pub spectral_concentration: f64,
    pub spectral_entropy: f64,
    pub bandwidth_3db_hz: f64,
}

/// Computes Welch / Hann-windowed FFT power spectral density with parabolic
/// peak interpolation over the structural/seismic passband `[min_hz, max_hz]`.
pub fn analyze_psd(
    samples: &[f64],
    sample_rate_hz: f64,
    min_hz: f64,
    max_hz: f64,
) -> Result<PsdAnalysisResult, String> {
    if samples.len() < 16 {
        return Err("At least 16 samples are required for PSD estimation".to_string());
    }
    if !sample_rate_hz.is_finite() || sample_rate_hz <= 2.0 {
        return Err("sample_rate_hz must be finite and > 2 Hz".to_string());
    }
    let nyquist = sample_rate_hz * 0.5;
    let lo_hz = min_hz.max(0.05);
    let hi_hz = max_hz.min(nyquist * 0.98);
    if hi_hz <= lo_hz {
        return Err("Invalid frequency passband".to_string());
    }

    // Global DC removal first
    let global_mean = samples.iter().sum::<f64>() / samples.len() as f64;
    let centered: Vec<f64> = samples.iter().map(|&x| x - global_mean).collect();

    // Choose segment length and overlap; keep full resolution up to 256 samples before Welch splitting
    let seg_len = if centered.len() >= 256 {
        (centered.len() / 2).max(128).min(256)
    } else {
        centered.len()
    };
    let nfft = seg_len.next_power_of_two().max(512);
    let hop = (seg_len / 2).max(1);

    // Build Hann window and compute its coherent energy normalization factor
    let window: Vec<f64> = (0..seg_len)
        .map(|n| {
            if seg_len <= 1 {
                1.0
            } else {
                0.5 * (1.0 - (2.0 * PI * n as f64 / (seg_len - 1) as f64).cos())
            }
        })
        .collect();
    let win_energy: f64 = window.iter().map(|w| w * w).sum::<f64>().max(1e-12);

    let mut planner = FftPlanner::<f64>::new();
    let fft = planner.plan_fft_forward(nfft);

    let half_bins = nfft / 2 + 1;
    let mut psd_acc = vec![0.0_f64; half_bins];
    let mut segment_count = 0usize;

    let mut start = 0usize;
    loop {
        let end = (start + seg_len).min(centered.len());
        let actual_len = end - start;
        if actual_len < (seg_len / 2).max(16) && segment_count > 0 {
            break;
        }
        let seg_mean = centered[start..end].iter().sum::<f64>() / actual_len as f64;
        let mut buffer = vec![Complex { re: 0.0, im: 0.0 }; nfft];
        for i in 0..actual_len {
            buffer[i].re = (centered[start + i] - seg_mean) * window[i];
        }
        fft.process(&mut buffer);

        let scale = 1.0 / (sample_rate_hz * win_energy);
        for k in 0..half_bins {
            let p = buffer[k].norm_sqr() * scale;
            let onesided = if k == 0 || k == nfft / 2 { p } else { 2.0 * p };
            psd_acc[k] += onesided;
        }
        segment_count += 1;

        if end >= centered.len() || seg_len == centered.len() {
            break;
        }
        start += hop;
    }

    for v in &mut psd_acc {
        *v /= segment_count.max(1) as f64;
    }

    let df = sample_rate_hz / nfft as f64;
    let freqs_hz: Vec<f64> = (0..half_bins).map(|k| k as f64 * df).collect();

    // Collect passband bins
    let mut band_indices = Vec::new();
    for (k, &f) in freqs_hz.iter().enumerate() {
        if f >= lo_hz && f <= hi_hz {
            band_indices.push(k);
        }
    }
    if band_indices.is_empty() {
        return Err("No FFT bins inside requested frequency passband".to_string());
    }

    let mut max_idx = band_indices[0];
    let mut max_power = -1.0_f64;
    let mut total_power = 0.0_f64;
    for &k in &band_indices {
        let p = psd_acc[k];
        total_power += p;
        if p > max_power {
            max_power = p;
            max_idx = k;
        }
    }

    // Parabolic interpolation around peak bin for sub-bin accuracy
    let mut peak_bin = max_idx as f64;
    if max_idx > band_indices[0] && max_idx < *band_indices.last().unwrap() {
        let alpha = psd_acc[max_idx - 1];
        let beta = psd_acc[max_idx];
        let gamma = psd_acc[max_idx + 1];
        let denom = alpha - 2.0 * beta + gamma;
        if denom.abs() > 1e-18 {
            let delta = 0.5 * (alpha - gamma) / denom;
            if delta.abs() <= 0.6 {
                peak_bin += delta;
            }
        }
    }
    let peak_frequency_hz = peak_bin * df;

    // Spectral concentration: energy within +/- max(0.35 Hz, 1.5 * Rayleigh bin) around peak / total passband power
    let rayleigh_hz = sample_rate_hz / seg_len as f64;
    let conc_half_width = (1.5 * rayleigh_hz).max(0.35);
    let near_peak_power: f64 = band_indices
        .iter()
        .filter(|&&k| (freqs_hz[k] - peak_frequency_hz).abs() <= conc_half_width)
        .map(|&k| psd_acc[k])
        .sum();
    let spectral_concentration = if total_power > 1e-15 {
        (near_peak_power / total_power).clamp(0.0, 1.0)
    } else {
        0.0
    };

    // Normalized Shannon spectral entropy in [0, 1]
    let spectral_entropy = if total_power > 1e-15 && band_indices.len() > 1 {
        let mut h = 0.0_f64;
        for &k in &band_indices {
            let p = psd_acc[k] / total_power;
            if p > 1e-15 {
                h -= p * p.ln();
            }
        }
        (h / (band_indices.len() as f64).ln()).clamp(0.0, 1.0)
    } else {
        1.0
    };

    // 3 dB half-power bandwidth around peak
    let half_pow = max_power * 0.5;
    let mut left_idx = max_idx;
    while left_idx > band_indices[0] && psd_acc[left_idx] >= half_pow {
        left_idx -= 1;
    }
    let mut right_idx = max_idx;
    while right_idx < *band_indices.last().unwrap() && psd_acc[right_idx] >= half_pow {
        right_idx += 1;
    }
    let bandwidth_3db_hz = ((right_idx - left_idx).max(1) as f64) * df;

    Ok(PsdAnalysisResult {
        freqs_hz,
        psd: psd_acc,
        peak_frequency_hz,
        peak_power: max_power,
        total_power,
        spectral_concentration,
        spectral_entropy,
        bandwidth_3db_hz,
    })
}

/// Computes natural modal frequencies (Hz) for an idealized uniform N-story
/// lumped-mass shear building given fundamental frequency f1_hz and floors N.
/// Closed-form eigenvalue formula:
///   omega_r = 2 * sqrt(k/m) * sin((2r - 1) * pi / (2 * (2N + 1)))
pub fn shear_building_modal_frequencies(f1_hz: f64, stories: usize) -> Vec<f64> {
    if !f1_hz.is_finite() || f1_hz <= 0.0 || stories == 0 {
        return Vec::new();
    }
    let n = stories.min(12) as f64;
    let sin1 = (PI / (2.0 * (2.0 * n + 1.0))).sin();
    if sin1 <= 1e-12 {
        return Vec::new();
    }
    let k_scale = f1_hz / sin1;
    (1..=stories.min(6))
        .map(|r| {
            let arg = ((2 * r - 1) as f64) * PI / (2.0 * (2.0 * n + 1.0));
            k_scale * arg.sin()
        })
        .collect()
}

/// Computes modal frequencies for a pinned-pinned uniform Euler-Bernoulli bridge span
/// (f_r = r^2 * f1) up to 3 modes.
pub fn euler_beam_modal_frequencies(f1_hz: f64, modes: usize) -> Vec<f64> {
    if !f1_hz.is_finite() || f1_hz <= 0.0 {
        return Vec::new();
    }
    (1..=modes.min(4))
        .map(|r| (r as f64) * (r as f64) * f1_hz)
        .collect()
}

/// Estimates structural stiffness change under constant modal mass assumption:
/// k / k_0 = (f_est / f_baseline)^2  =>  loss = 1 - (f_est / f_baseline)^2.
pub fn estimate_stiffness_loss_ratio(estimated_freq_hz: f64, baseline_freq_hz: f64) -> f64 {
    if !estimated_freq_hz.is_finite()
        || !baseline_freq_hz.is_finite()
        || baseline_freq_hz <= 0.0
        || estimated_freq_hz < 0.0
    {
        return 0.0;
    }
    let ratio = estimated_freq_hz / baseline_freq_hz;
    (1.0 - ratio * ratio).clamp(-1.0, 1.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_pure_sine_within_point_zero_five_hz() {
        let fs = 50.0;
        let n = 200; // 4 seconds
        let target_freq = 2.40;
        let samples: Vec<f64> = (0..n)
            .map(|i| (2.0 * PI * target_freq * (i as f64 / fs)).sin())
            .collect();

        let res = analyze_psd(&samples, fs, 0.3, 20.0).expect("PSD should succeed");
        assert!(
            (res.peak_frequency_hz - target_freq).abs() < 0.06,
            "expected ~{} Hz, got {} Hz",
            target_freq,
            res.peak_frequency_hz
        );
        assert!(
            res.spectral_concentration > 0.75,
            "pure sine must have high spectral concentration, got {}",
            res.spectral_concentration
        );
    }

    #[test]
    fn detects_point_eight_hz_seismic_wave_accurately() {
        let fs = 50.0;
        let n = 250; // 5 seconds
        let samples: Vec<f64> = (0..n)
            .map(|i| {
                let t = i as f64 / fs;
                // Broadband-like multi-component seismic waveform dominated by 0.8 Hz
                1.0 * (2.0 * PI * 0.8 * t).sin()
                    + 0.45 * (2.0 * PI * 1.4 * t).sin()
                    + 0.30 * (2.0 * PI * 2.1 * t).sin()
            })
            .collect();

        let res = analyze_psd(&samples, fs, 0.3, 20.0).expect("PSD should succeed");
        assert!((res.peak_frequency_hz - 0.8).abs() < 0.1, "got {}", res.peak_frequency_hz);
        assert!(
            res.spectral_concentration < 0.85,
            "multi-component seismic spectrum should fall below pure-tone injection threshold: {}",
            res.spectral_concentration
        );
    }

    #[test]
    fn shear_building_modes_and_stiffness_loss() {
        let modes = shear_building_modal_frequencies(1.5, 5);
        assert_eq!(modes.len(), 5);
        assert!((modes[0] - 1.5).abs() < 1e-9);
        assert!(modes[1] > modes[0] && modes[2] > modes[1]);

        // Frequency drop from 2.40 Hz to 1.92 Hz (ratio 0.8) => 1 - 0.64 = 36% stiffness loss
        let loss = estimate_stiffness_loss_ratio(1.92, 2.40);
        assert!((loss - 0.36).abs() < 1e-6, "expected 0.36, got {}", loss);
    }
}
