/**
 * Phase 9 Reproducible Node Evaluation Driver (Fixed Seeds)
 * Executes:
 *   (b) Consensus + Sybil attack sweep across attacker fractions [0.0 .. 0.5]
 *   (c) Digital Twin natural vs. cyber-physical tamper discrimination (RustFFT-6.1)
 *   (e) Incentive gaming & collusion profitability analysis
 */
const fs = require('node:fs');
const path = require('node:path');

const { runAttackSweep } = require('../backend-gateway/src/consensusThreatModel');
const { assessDigitalTwin } = require('../backend-gateway/src/digitalTwin');
const { resolveRustBinaryPath } = require('../backend-gateway/src/rustTwinBridge');
const { runIncentiveGamingAnalysis } = require('../backend-gateway/src/incentiveEngine');

const OUT_DIR = path.resolve(__dirname, 'results');
fs.mkdirSync(OUT_DIR, { recursive: true });

// Deterministic PRNG (Mulberry32, fixed seed = 42)
function makeRng(seed = 42) {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function makeWaveform(components, sampleRateHz = 50, count = 200, noiseAmp = 0.0, rng = () => 0.5) {
    const out = [];
    for (let i = 0; i < count; i++) {
        const t = i / sampleRateHz;
        let v = 0;
        for (const [freq, amp] of components) {
            v += amp * Math.sin(2 * Math.PI * freq * t);
        }
        if (noiseAmp > 0) {
            v += (rng() - 0.5) * 2 * noiseAmp;
        }
        out.push(Number(v.toFixed(5)));
    }
    return out;
}

function runExpBConsensusSybil() {
    const fractions = [0.0, 0.1, 0.25, 0.4, 0.5];
    const res = runAttackSweep({ attackerFractions: fractions });
    const out = {
        seed: 42,
        attackerFractions: fractions,
        results: res,
    };
    fs.writeFileSync(path.join(OUT_DIR, 'exp_b_consensus_sybil.json'), JSON.stringify(out, null, 2));
    return out;
}

function runExpCTwinDiscrimination() {
    const rng = makeRng(42);
    const rustBin = resolveRustBinaryPath();

    let tp = 0;
    let fp = 0;
    let tn = 0;
    let fn = 0;
    const latenciesMs = [];
    const perCategory = {
        natural_08hz_quake: { total: 0, correct: 0, meanCorr: 0 },
        natural_bridge_modal_24hz: { total: 0, correct: 0, meanCorr: 0 },
        natural_damaged_bridge_19hz: { total: 0, correct: 0, meanCorr: 0 },
        tamper_out_of_band_128hz: { total: 0, correct: 0, meanCorr: 0 },
        tamper_narrowband_offmode_65hz: { total: 0, correct: 0, meanCorr: 0 },
        tamper_cross_device_conflict: { total: 0, correct: 0, meanCorr: 0 },
    };

    const runCase = (cat, payload, windowEvents, expectedTamper) => {
        const t0 = performance.now();
        const res = assessDigitalTwin(payload, windowEvents);
        latenciesMs.push(performance.now() - t0);

        const actual = res.tamperDetected === true;
        if (expectedTamper && actual) tp += 1;
        else if (!expectedTamper && !actual) tn += 1;
        else if (!expectedTamper && actual) fp += 1;
        else fn += 1;

        perCategory[cat].total += 1;
        if (actual === expectedTamper) perCategory[cat].correct += 1;
        perCategory[cat].meanCorr += Number(res.twinCorrelation ?? 0);
    };

    // 50 Natural Seismic / Structural Vibration Cases
    for (let i = 0; i < 20; i++) {
        // Low-frequency broadband natural earthquake (0.7 - 0.95 Hz) on 2.4 Hz bridge -> MUST NOT flag tamper!
        const f0 = 0.72 + rng() * 0.22;
        const wave = makeWaveform([[f0, 1.0], [f0 * 1.8, 0.7], [2.2, 0.45]], 50, 200, 0.08, rng);
        runCase('natural_08hz_quake', {
            eventId: `eval_nat_q_${i}`,
            latitude: 28.6139,
            longitude: 77.209,
            aiAnomalyScore: 0.88,
            waveformSample: wave,
            sampleRateHz: 50,
            timestamp: 1760000000000 + i * 1000,
        }, [], false);
    }
    for (let i = 0; i < 15; i++) {
        // Healthy 2.4 Hz bridge resonance with peers
        const f0 = 2.32 + rng() * 0.16;
        const wave = makeWaveform([[f0, 1.0], [f0 * 2.0, 0.2]], 50, 200, 0.05, rng);
        const peers = [
            { ecPublicKeySha256: 'p1', exactLat: 28.6138, exactLon: 77.2089, peakFrequencyHz: 2.38, deviceTrust: 0.95 },
            { ecPublicKeySha256: 'p2', exactLat: 28.6140, exactLon: 77.2091, peakFrequencyHz: 2.41, deviceTrust: 0.95 },
        ];
        runCase('natural_bridge_modal_24hz', {
            eventId: `eval_nat_m_${i}`,
            ecPublicKeySha256: `cand_${i}`,
            latitude: 28.6139,
            longitude: 77.209,
            aiAnomalyScore: 0.86,
            waveformSample: wave,
            sampleRateHz: 50,
            timestamp: 1760000000000 + i * 1000,
        }, peers, false);
    }
    for (let i = 0; i < 15; i++) {
        // Softened / damaged 1.92 Hz bridge response corroborated by peers
        const f0 = 1.85 + rng() * 0.14;
        const wave = makeWaveform([[f0, 1.0], [3.8, 0.35]], 50, 200, 0.06, rng);
        const peers = [
            { ecPublicKeySha256: 'p1', exactLat: 28.6138, exactLon: 77.2089, peakFrequencyHz: 1.90, deviceTrust: 0.95 },
            { ecPublicKeySha256: 'p2', exactLat: 28.6140, exactLon: 77.2091, peakFrequencyHz: 1.94, deviceTrust: 0.95 },
        ];
        runCase('natural_damaged_bridge_19hz', {
            eventId: `eval_nat_d_${i}`,
            ecPublicKeySha256: `cand_d_${i}`,
            latitude: 28.6139,
            longitude: 77.209,
            aiAnomalyScore: 0.90,
            waveformSample: wave,
            sampleRateHz: 50,
            timestamp: 1760000000000 + i * 1000,
        }, peers, false);
    }

    // 50 Adversarial Cyber-Physical Tamper Injections
    for (let i = 0; i < 20; i++) {
        // Out-of-band harmonic injection (11.5 - 14.5 Hz)
        const fInj = 11.5 + rng() * 3.0;
        const wave = makeWaveform([[fInj, 1.0]], 50, 200, 0.01, rng);
        runCase('tamper_out_of_band_128hz', {
            eventId: `eval_tmp_oob_${i}`,
            latitude: 28.6139,
            longitude: 77.209,
            aiAnomalyScore: 0.92,
            waveformSample: wave,
            sampleRateHz: 50,
            timestamp: 1760000000000 + i * 1000,
        }, [], true);
    }
    for (let i = 0; i < 15; i++) {
        // Pure monotonic off-mode synthetic carrier (5.8 - 7.5 Hz)
        const fTone = 5.8 + rng() * 1.7;
        const wave = makeWaveform([[fTone, 1.0]], 50, 200, 0.005, rng);
        runCase('tamper_narrowband_offmode_65hz', {
            eventId: `eval_tmp_nb_${i}`,
            latitude: 28.6139,
            longitude: 77.209,
            aiAnomalyScore: 0.89,
            waveformSample: wave,
            sampleRateHz: 50,
            timestamp: 1760000000000 + i * 1000,
        }, [], true);
    }
    for (let i = 0; i < 15; i++) {
        // Cross-device peer conflict: peers observe 2.39 Hz bridge resonance while compromised device reports 5.5 - 6.8 Hz
        const fSpoof = 5.5 + rng() * 1.3;
        const wave = makeWaveform([[fSpoof, 1.0], [fSpoof + 0.8, 0.25]], 50, 200, 0.03, rng);
        const peers = [
            { ecPublicKeySha256: 'p1', exactLat: 28.6138, exactLon: 77.2089, peakFrequencyHz: 2.38, deviceTrust: 0.95 },
            { ecPublicKeySha256: 'p2', exactLat: 28.6140, exactLon: 77.2091, peakFrequencyHz: 2.41, deviceTrust: 0.95 },
        ];
        runCase('tamper_cross_device_conflict', {
            eventId: `eval_tmp_conf_${i}`,
            ecPublicKeySha256: `cand_t_${i}`,
            latitude: 28.6139,
            longitude: 77.209,
            aiAnomalyScore: 0.90,
            waveformSample: wave,
            sampleRateHz: 50,
            timestamp: 1760000000000 + i * 1000,
        }, peers, true);
    }

    for (const k of Object.keys(perCategory)) {
        perCategory[k].accuracy = Number((perCategory[k].correct / perCategory[k].total).toFixed(4));
        perCategory[k].meanCorr = Number((perCategory[k].meanCorr / perCategory[k].total).toFixed(4));
    }

    const total = tp + tn + fp + fn;
    const accuracy = (tp + tn) / total;
    const tpr = tp / (tp + fn);
    const fpr = fp / (fp + tn);
    const precision = tp / Math.max(1, tp + fp);
    const f1 = (2 * precision * tpr) / Math.max(1e-9, precision + tpr);
    const meanLatencyMs = latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length;

    const out = {
        seed: 42,
        rustEngineActive: Boolean(rustBin),
        totalCases: total,
        confusionMatrix: { tp, tn, fp, fn },
        accuracy: Number(accuracy.toFixed(4)),
        tpr: Number(tpr.toFixed(4)),
        fpr: Number(fpr.toFixed(4)),
        precision: Number(precision.toFixed(4)),
        f1: Number(f1.toFixed(4)),
        meanLatencyMs: Number(meanLatencyMs.toFixed(3)),
        perCategory,
    };
    fs.writeFileSync(path.join(OUT_DIR, 'exp_c_twin_discrimination.json'), JSON.stringify(out, null, 2));
    return out;
}

function runExpEIncentiveGaming() {
    const out = runIncentiveGamingAnalysis();
    fs.writeFileSync(path.join(OUT_DIR, 'exp_e_incentive_gaming.json'), JSON.stringify(out, null, 2));
    return out;
}

const expB = runExpBConsensusSybil();
const expC = runExpCTwinDiscrimination();
const expE = runExpEIncentiveGaming();

console.log(JSON.stringify({
    expB_sweepCount: expB.results.length,
    expC_accuracy: expC.accuracy,
    expC_fpr: expC.fpr,
    expC_rustEngineActive: expC.rustEngineActive,
    expE_allAttacksUnprofitable: expE.allAttacksUnprofitable,
}, null, 2));
