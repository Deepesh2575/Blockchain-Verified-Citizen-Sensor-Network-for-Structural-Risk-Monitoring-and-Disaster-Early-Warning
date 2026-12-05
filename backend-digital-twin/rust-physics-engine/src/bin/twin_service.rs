use civil_twin_physics::modal_physics::{
    analyze_psd, estimate_stiffness_loss_ratio, euler_beam_modal_frequencies,
    shear_building_modal_frequencies,
};
use std::env;
use std::io::{self, BufRead, Read, Write};
use std::net::{TcpListener, TcpStream};

fn extract_json_number(json: &str, key: &str) -> Option<f64> {
    let pattern = format!("\"{}\"", key);
    let pos = json.find(&pattern)?;
    let after = &json[pos + pattern.len()..];
    let colon = after.find(':')?;
    let val_str = after[colon + 1..].trim_start();
    let end = val_str
        .find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-' || c == '+' || c == 'e' || c == 'E'))
        .unwrap_or(val_str.len());
    val_str[..end].parse::<f64>().ok()
}

fn extract_json_string(json: &str, key: &str) -> Option<String> {
    let pattern = format!("\"{}\"", key);
    let pos = json.find(&pattern)?;
    let after = &json[pos + pattern.len()..];
    let colon = after.find(':')?;
    let val_str = after[colon + 1..].trim_start();
    if !val_str.starts_with('"') {
        return None;
    }
    let rest = &val_str[1..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

fn extract_json_number_array(json: &str, key: &str) -> Option<Vec<f64>> {
    let pattern = format!("\"{}\"", key);
    let pos = json.find(&pattern)?;
    let after = &json[pos + pattern.len()..];
    let colon = after.find(':')?;
    let val_str = after[colon + 1..].trim_start();
    if !val_str.starts_with('[') {
        return None;
    }
    let end = val_str.find(']')?;
    let inner = &val_str[1..end];
    let mut out = Vec::new();
    for item in inner.split(',') {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(v) = trimmed.parse::<f64>() {
            if v.is_finite() {
                out.push(v);
            }
        }
    }
    Some(out)
}

fn json_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

fn process_request(body: &str) -> String {
    let op = extract_json_string(body, "op").unwrap_or_else(|| "analyze_psd".to_string());
    match op.as_str() {
        "analyze_psd" => {
            let samples = match extract_json_number_array(body, "samples") {
                Some(v) => v,
                None => return r#"{"ok":false,"error":"Missing samples array"}"#.to_string(),
            };
            let sample_rate_hz = extract_json_number(body, "sampleRateHz").unwrap_or(50.0);
            let min_hz = extract_json_number(body, "minHz").unwrap_or(0.3);
            let max_hz = extract_json_number(body, "maxHz").unwrap_or(sample_rate_hz * 0.45);
            let baseline_hz = extract_json_number(body, "baselineFreqHz");

            match analyze_psd(&samples, sample_rate_hz, min_hz, max_hz) {
                Ok(res) => {
                    // Downsample/trim PSD to passband [min_hz, max_hz] (max 64 bins)
                    let mut freqs_out = Vec::new();
                    let mut psd_out = Vec::new();
                    let band_pairs: Vec<(f64, f64)> = res
                        .freqs_hz
                        .iter()
                        .zip(res.psd.iter())
                        .filter(|(&f, _)| f >= min_hz && f <= max_hz)
                        .map(|(&f, &p)| (f, p))
                        .collect();
                    let step = (band_pairs.len() / 64).max(1);
                    for (idx, (f, p)) in band_pairs.iter().enumerate() {
                        if idx % step == 0 || (f - res.peak_frequency_hz).abs() < 0.05 {
                            freqs_out.push(format!("{:.4}", f));
                            psd_out.push(format!("{:.6}", p));
                        }
                    }

                    let stiffness_json = match baseline_hz {
                        Some(b) if b > 0.0 => format!(
                            "{:.6}",
                            estimate_stiffness_loss_ratio(res.peak_frequency_hz, b)
                        ),
                        _ => "null".to_string(),
                    };

                    format!(
                        r#"{{"ok":true,"engine":"rustfft-6.1","peakFrequencyHz":{:.5},"peakPower":{:.6},"totalPower":{:.6},"spectralConcentration":{:.5},"spectralEntropy":{:.5},"bandwidth3dbHz":{:.5},"stiffnessLossRatio":{},"freqsHz":[{}],"psd":[{}]}}"#,
                        res.peak_frequency_hz,
                        res.peak_power,
                        res.total_power,
                        res.spectral_concentration,
                        res.spectral_entropy,
                        res.bandwidth_3db_hz,
                        stiffness_json,
                        freqs_out.join(","),
                        psd_out.join(",")
                    )
                }
                Err(err) => format!(r#"{{"ok":false,"error":"{}"}}"#, json_escape(&err)),
            }
        }
        "modal_model" => {
            let model_type =
                extract_json_string(body, "modelType").unwrap_or_else(|| "shear_building".to_string());
            let f1_hz = extract_json_number(body, "baselineFreqHz").unwrap_or(2.0);
            let stories = extract_json_number(body, "stories").unwrap_or(3.0).max(1.0) as usize;
            let estimated_hz = extract_json_number(body, "estimatedFreqHz");
            let modes = if model_type == "euler_beam" {
                euler_beam_modal_frequencies(f1_hz, stories)
            } else {
                shear_building_modal_frequencies(f1_hz, stories)
            };
            let modes_str: Vec<String> = modes.iter().map(|m| format!("{:.4}", m)).collect();
            let stiffness_json = match estimated_hz {
                Some(f) => format!("{:.6}", estimate_stiffness_loss_ratio(f, f1_hz)),
                None => "null".to_string(),
            };
            format!(
                r#"{{"ok":true,"engine":"rust-modal-solver","modelType":"{}","modalFrequenciesHz":[{}],"stiffnessLossRatio":{}}}"#,
                json_escape(&model_type),
                modes_str.join(","),
                stiffness_json
            )
        }
        _ => format!(r#"{{"ok":false,"error":"Unknown op: {}"}}"#, json_escape(&op)),
    }
}

fn handle_http_client(mut stream: TcpStream) {
    let mut buffer = [0u8; 65536];
    let n = match stream.read(&mut buffer) {
        Ok(n) if n > 0 => n,
        _ => return,
    };
    let req = String::from_utf8_lossy(&buffer[..n]);
    let first_line = req.lines().next().unwrap_or("");
    let (status, resp_body) = if first_line.starts_with("GET /health") {
        ("200 OK", r#"{"ok":true,"service":"rust-twin-physics"}"#.to_string())
    } else if first_line.starts_with("POST /analyze") {
        let body = req.split("\r\n\r\n").nth(1).or_else(|| req.split("\n\n").nth(1)).unwrap_or("");
        ("200 OK", process_request(body))
    } else {
        ("404 Not Found", r#"{"ok":false,"error":"Not found"}"#.to_string())
    };
    let http_resp = format!(
        "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        status,
        resp_body.len(),
        resp_body
    );
    let _ = stream.write_all(http_resp.as_bytes());
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if let Some(pos) = args.iter().position(|a| a == "--listen") {
        let addr = args.get(pos + 1).map(|s| s.as_str()).unwrap_or("127.0.0.1:8001");
        let listener = TcpListener::bind(addr).expect("Failed to bind Rust twin HTTP service");
        for stream in listener.incoming().flatten() {
            handle_http_client(stream);
        }
        return;
    }

    if args.iter().any(|a| a == "--stdio") {
        let stdin = io::stdin();
        let stdout = io::stdout();
        let mut out = stdout.lock();
        for line in stdin.lock().lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let resp = process_request(trimmed);
            let _ = writeln!(out, "{}", resp);
            let _ = out.flush();
        }
        return;
    }

    // Default: --oneshot reads all stdin JSON and writes one JSON response
    let mut input = String::new();
    let _ = io::stdin().read_to_string(&mut input);
    println!("{}", process_request(input.trim()));
}
