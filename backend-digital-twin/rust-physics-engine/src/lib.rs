pub mod modal_physics;

#[cfg(feature = "python")]
use pyo3::prelude::*;

#[cfg(feature = "python")]
#[pyfunction]
fn compute_dominant_frequency(sensor_data: Vec<f64>, sampling_rate: f64) -> PyResult<f64> {
    modal_physics::analyze_psd(&sensor_data, sampling_rate, 0.3, sampling_rate * 0.48)
        .map(|res| res.peak_frequency_hz)
        .map_err(|e| pyo3::exceptions::PyValueError::new_err(e))
}

#[cfg(feature = "python")]
#[pyfunction]
fn validate_structural_health(dominant_freq: f64, baseline_freq: f64, tolerance: f64) -> PyResult<bool> {
    let diff = (dominant_freq - baseline_freq).abs();
    Ok(diff <= tolerance)
}

#[cfg(feature = "python")]
#[pymodule]
fn civil_twin_physics(_py: Python, m: &PyModule) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(compute_dominant_frequency, m)?)?;
    m.add_function(wrap_pyfunction!(validate_structural_health, m)?)?;
    Ok(())
}
