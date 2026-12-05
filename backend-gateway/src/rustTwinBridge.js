const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const RUST_ENGINE_DIR = path.resolve(__dirname, '../../backend-digital-twin/rust-physics-engine');

function resolveRustBinaryPath() {
    if (process.env.RUST_TWIN_BIN) {
        return path.resolve(process.env.RUST_TWIN_BIN);
    }
    const exeName = process.platform === 'win32' ? 'twin_service.exe' : 'twin_service';
    const releasePath = path.join(RUST_ENGINE_DIR, 'target', 'release', exeName);
    if (fs.existsSync(releasePath)) return releasePath;
    const debugPath = path.join(RUST_ENGINE_DIR, 'target', 'debug', exeName);
    if (fs.existsSync(debugPath)) return debugPath;
    return null;
}

/**
 * Invokes the compiled Rust (`rustfft` + modal physics) binary over oneshot stdio.
 * Returns null if the compiled binary is not present so callers can decide whether to
 * error (REQUIRE_RUST_TWIN=true) or use the pure-JS equivalent fallback.
 */
function invokeRustTwinSync(payload) {
    const binPath = resolveRustBinaryPath();
    if (!binPath) {
        if (String(process.env.REQUIRE_RUST_TWIN || 'false').toLowerCase() === 'true') {
            throw new Error('Compiled Rust twin_service binary not found while REQUIRE_RUST_TWIN=true');
        }
        return null;
    }
    const res = spawnSync(binPath, ['--oneshot'], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        timeout: 3000,
        maxBuffer: 1024 * 1024,
    });
    if (res.error || res.status !== 0 || !res.stdout) {
        if (String(process.env.REQUIRE_RUST_TWIN || 'false').toLowerCase() === 'true') {
            throw new Error(`Rust twin_service execution failed: ${res.error?.message || res.stderr}`);
        }
        return null;
    }
    try {
        const parsed = JSON.parse(res.stdout.trim());
        return parsed && parsed.ok ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * Optional HTTP client when twin_service is run as a dedicated daemon (--listen 127.0.0.1:8001).
 */
async function invokeRustTwinHttp(payload, baseUrl = process.env.RUST_TWIN_URL) {
    if (!baseUrl) {
        return invokeRustTwinSync(payload);
    }
    const url = `${baseUrl.replace(/\/$/, '')}/analyze`;
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    });
    if (!response.ok) {
        throw new Error(`Rust HTTP twin service returned ${response.status}`);
    }
    return response.json();
}

/**
 * Deterministic JS DFT/Hann fallback matching the Rust module contract when binary is absent.
 */
function analyzePsdJsFallback(samples, sampleRateHz, minHz = 0.3, maxHz = 20.0, baselineFreqHz = null) {
    const n = samples.length;
    if (n < 16 || !Number.isFinite(sampleRateHz) || sampleRateHz <= 2) return null;
    const mean = samples.reduce((a, b) => a + b, 0) / n;
    const win = samples.map((v, i) => (v - mean) * (0.5 * (1 - Math.cos((2 * Math.PI * i) / Math.max(1, n - 1)))));
    const df = 0.05;
    const lo = Math.max(0.05, minHz);
    const hi = Math.min(sampleRateHz * 0.48, maxHz);
    const freqsHz = [];
    const psd = [];
    let maxPower = -1;
    let peakFreq = lo;
    let totalPower = 0;

    for (let f = lo; f <= hi + 1e-9; f += df) {
        let re = 0;
        let im = 0;
        const omega = (2 * Math.PI * f) / sampleRateHz;
        for (let t = 0; t < n; t++) {
            const ang = omega * t;
            re += win[t] * Math.cos(ang);
            im -= win[t] * Math.sin(ang);
        }
        const power = (re * re + im * im) / (n * n);
        freqsHz.push(Number(f.toFixed(4)));
        psd.push(Number(power.toFixed(6)));
        totalPower += power;
        if (power > maxPower) {
            maxPower = power;
            peakFreq = f;
        }
    }

    let nearPeak = 0;
    let entropy = 0;
    for (let i = 0; i < freqsHz.length; i++) {
        if (Math.abs(freqsHz[i] - peakFreq) <= 0.25) nearPeak += psd[i];
        if (totalPower > 1e-15 && psd[i] > 1e-15) {
            const p = psd[i] / totalPower;
            entropy -= p * Math.log(p);
        }
    }
    const spectralEntropy = freqsHz.length > 1 ? Math.min(1, Math.max(0, entropy / Math.log(freqsHz.length))) : 1;
    const spectralConcentration = totalPower > 1e-15 ? Math.min(1, nearPeak / totalPower) : 0;
    const stiffnessLossRatio =
        baselineFreqHz && baselineFreqHz > 0
            ? Math.max(-1, Math.min(1, 1 - Math.pow(peakFreq / baselineFreqHz, 2)))
            : null;

    return {
        ok: true,
        engine: 'js-fallback-dft',
        peakFrequencyHz: Number(peakFreq.toFixed(5)),
        peakPower: Number(maxPower.toFixed(6)),
        totalPower: Number(totalPower.toFixed(6)),
        spectralConcentration: Number(spectralConcentration.toFixed(5)),
        spectralEntropy: Number(spectralEntropy.toFixed(5)),
        bandwidth3dbHz: 0.15,
        stiffnessLossRatio,
        freqsHz,
        psd,
    };
}

function analyzeWaveformWithRust({ samples, sampleRateHz = 50, minHz = 0.3, maxHz = 20, baselineFreqHz = null }) {
    if (!Array.isArray(samples) || samples.length < 16) return null;
    const rustRes = invokeRustTwinSync({
        op: 'analyze_psd',
        samples,
        sampleRateHz,
        minHz,
        maxHz,
        ...(baselineFreqHz ? { baselineFreqHz } : {}),
    });
    if (rustRes) return rustRes;
    return analyzePsdJsFallback(samples, sampleRateHz, minHz, maxHz, baselineFreqHz);
}

function solveModalModelWithRust({ modelType, baselineFreqHz, stories = 3, estimatedFreqHz = null }) {
    const rustRes = invokeRustTwinSync({
        op: 'modal_model',
        modelType,
        baselineFreqHz,
        stories,
        ...(Number.isFinite(estimatedFreqHz) ? { estimatedFreqHz } : {}),
    });
    if (rustRes) return rustRes;

    // Closed-form fallback matching Rust modal equations
    const modes = [];
    if (modelType === 'euler_beam') {
        for (let r = 1; r <= Math.min(stories, 4); r++) {
            modes.push(Number((r * r * baselineFreqHz).toFixed(4)));
        }
    } else {
        const n = Math.max(1, Math.min(12, stories));
        const sin1 = Math.sin(Math.PI / (2 * (2 * n + 1)));
        const kScale = baselineFreqHz / Math.max(1e-9, sin1);
        for (let r = 1; r <= Math.min(stories, 6); r++) {
            modes.push(Number((kScale * Math.sin(((2 * r - 1) * Math.PI) / (2 * (2 * n + 1)))).toFixed(4)));
        }
    }
    const stiffnessLossRatio =
        Number.isFinite(estimatedFreqHz) && baselineFreqHz > 0
            ? Number(Math.max(-1, Math.min(1, 1 - Math.pow(estimatedFreqHz / baselineFreqHz, 2))).toFixed(6))
            : null;
    return {
        ok: true,
        engine: 'js-fallback-modal',
        modelType,
        modalFrequenciesHz: modes,
        stiffnessLossRatio,
    };
}

module.exports = {
    resolveRustBinaryPath,
    invokeRustTwinSync,
    invokeRustTwinHttp,
    analyzeWaveformWithRust,
    solveModalModelWithRust,
};
