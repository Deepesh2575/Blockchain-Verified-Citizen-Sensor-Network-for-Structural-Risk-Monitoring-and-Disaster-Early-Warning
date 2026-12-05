const { encodeGeohash, coarsenLocation } = require('./geohash');
const { computeConsensus, DEFAULT_CONFIG } = require('./consensusEngine');

/**
 * Deterministic PRNG (Mulberry32) for reproducible attacker threat-model evaluation.
 */
function createRng(seed = 42) {
    let a = seed >>> 0;
    return function next() {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function makeDeviceEvent({
    idx,
    keyId,
    lat,
    lon,
    timestampMs,
    aiAnomalyScore,
    hardwareTier = 'T1',
    deviceTrust = 1.0,
    locationContext = null,
}) {
    const { coarseLat, coarseLon } = coarsenLocation(lat, lon, 6);
    return {
        eventId: `sim-evt-${idx}-${Math.round(timestampMs)}`,
        deviceId: `sim-dev-${idx}`,
        sensorRef: `node-sim-${idx}`,
        ecPublicKeySha256: keyId || `key-${idx}`,
        hardwareTier,
        deviceTrust,
        securityLevel: hardwareTier === 'T1' ? 'STRONGBOX' : 'TEE',
        timestampMs,
        exactLat: lat,
        exactLon: lon,
        coarseLat,
        coarseLon,
        cellGeohash: encodeGeohash(lat, lon, DEFAULT_CONFIG.microCellPrecision),
        aiAnomalyScore,
        locationContext,
    };
}

/**
 * Simulates one scenario under an explicit adversary model and evaluates consensus output.
 */
function evaluateScenario({
    totalDevices = 16,
    maliciousFraction = 0.25,
    attackMode = 'coordinated_burst_same_cell',
    triggerThreshold = 0.65,
    seed = 42,
    consensusConfig = {},
}) {
    const rng = createRng(seed);
    const baseLat = 28.6139;
    const baseLon = 77.209;
    const baseTs = 1_750_000_000_000;
    const maliciousCount = Math.round(totalDevices * maliciousFraction);
    const honestCount = Math.max(1, totalDevices - maliciousCount);

    const events = [];

    if (attackMode === 'honest_earthquake') {
        // Epicenter 6 km SW of array; true P-wave propagates NE at 5.5 km/s
        const epiLat = baseLat - 0.04;
        const epiLon = baseLon - 0.04;
        const cosLat = Math.cos((baseLat * Math.PI) / 180);

        for (let i = 0; i < totalDevices; i++) {
            const isMalicious = i < maliciousCount;
            // Spread across ~3 km x 3 km (~multiple micro-cells)
            const dLat = (rng() - 0.5) * 0.028;
            const dLon = (rng() - 0.5) * 0.028;
            const lat = baseLat + dLat;
            const lon = baseLon + dLon;
            const distFromEpiKm = Math.hypot((lat - epiLat) * 110.574, (lon - epiLon) * 111.32 * cosLat);
            const arrivalMs = Math.round((distFromEpiKm / 5.5) * 1000 + (rng() - 0.5) * 80);

            const score = isMalicious ? 0.05 : 0.88 + rng() * 0.1; // Adversarial blackout vs true trigger
            events.push(
                makeDeviceEvent({
                    idx: i,
                    lat,
                    lon,
                    timestampMs: baseTs + arrivalMs,
                    aiAnomalyScore: score,
                    locationContext: { cellIds: [`cell-${Math.floor(i / 4)}`] },
                })
            );
        }
    } else {
        // Honest baseline devices report ambient vibration (~0.05) across distinct cells
        for (let i = 0; i < honestCount; i++) {
            const dLat = (rng() - 0.5) * 0.025;
            const dLon = (rng() - 0.5) * 0.025;
            events.push(
                makeDeviceEvent({
                    idx: i,
                    lat: baseLat + dLat,
                    lon: baseLon + dLon,
                    timestampMs: baseTs + Math.round(rng() * 1000),
                    aiAnomalyScore: 0.04 + rng() * 0.05,
                    locationContext: { wifiBssids: [`honestap${i.toString().padStart(8, '0')}12345678`] },
                })
            );
        }

        // Malicious devices execute the configured attack
        for (let m = 0; m < maliciousCount; m++) {
            const idx = honestCount + m;
            if (attackMode === 'coordinated_burst_same_cell') {
                // Sybil cluster jammed inside one 150 m micro-cell
                events.push(
                    makeDeviceEvent({
                        idx,
                        lat: baseLat + (rng() - 0.5) * 0.0004,
                        lon: baseLon + (rng() - 0.5) * 0.0004,
                        timestampMs: baseTs + Math.round(rng() * 200),
                        aiAnomalyScore: 0.99,
                    })
                );
            } else if (attackMode === 'gps_spoofing') {
                // Spread geographically while physically co-located on one Wi-Fi AP
                events.push(
                    makeDeviceEvent({
                        idx,
                        lat: baseLat + (rng() - 0.5) * 0.04,
                        lon: baseLon + (rng() - 0.5) * 0.04,
                        timestampMs: baseTs + Math.round(rng() * 500),
                        aiAnomalyScore: 0.99,
                        locationContext: { wifiBssids: ['deadbeefdeadbeef1111222233334444'] },
                    })
                );
            } else if (attackMode === 'unphysical_wave_burst') {
                // Spread across ~3 km with unphysical random 0..18s arrival delays
                events.push(
                    makeDeviceEvent({
                        idx,
                        lat: baseLat + ((m % 4) - 1.5) * 0.012,
                        lon: baseLon + (Math.floor(m / 4) - 1.5) * 0.012,
                        timestampMs: baseTs + Math.round(rng() * 18_000),
                        aiAnomalyScore: 0.99,
                    })
                );
            } else if (attackMode === 'replay_storm') {
                // Single compromised key replaying the same event repeatedly
                events.push(
                    makeDeviceEvent({
                        idx,
                        keyId: 'replayed-single-hw-key',
                        lat: baseLat + (rng() - 0.5) * 0.03,
                        lon: baseLon + (rng() - 0.5) * 0.03,
                        timestampMs: baseTs + m * 50,
                        aiAnomalyScore: 0.99,
                    })
                );
            } else {
                throw new Error(`Unknown attackMode: ${attackMode}`);
            }
        }
    }

    // Evaluate consensus anchored at the highest-anomaly (or first malicious) event
    const anchor =
        attackMode === 'honest_earthquake'
            ? events[events.length - 1]
            : events.find((e) => e.aiAnomalyScore > 0.5) || events[0];

    const result = computeConsensus(anchor, events, null, consensusConfig);
    return {
        attackMode,
        totalDevices,
        maliciousFraction,
        maliciousCount,
        confidence: result.confidence,
        uncertainty: result.uncertainty,
        effectiveSampleSize: result.effectiveSampleSize,
        pWaveConsistent: result.pWave.pWaveConsistent,
        gpsSpoofsDetected: result.gpsSpoofsDetected,
        triggered: result.confidence >= triggerThreshold,
    };
}

/**
 * Sweeps attacker malicious fractions across attack modes to quantify false-trigger
 * vs true-detection rates.
 */
function runAttackSweep({
    totalDevices = 16,
    maliciousFractions = [0.1, 0.25, 0.4],
    trialsPerPoint = 5,
    triggerThreshold = 0.65,
    consensusConfig = {},
} = {}) {
    const attackModes = [
        'coordinated_burst_same_cell',
        'gps_spoofing',
        'unphysical_wave_burst',
        'replay_storm',
    ];
    const summary = {};

    for (const mode of attackModes) {
        summary[mode] = [];
        for (const f of maliciousFractions) {
            let triggers = 0;
            let maxConf = 0;
            for (let t = 0; t < trialsPerPoint; t++) {
                const res = evaluateScenario({
                    totalDevices,
                    maliciousFraction: f,
                    attackMode: mode,
                    triggerThreshold,
                    seed: 1000 + t * 37 + Math.round(f * 100),
                    consensusConfig,
                });
                if (res.triggered) triggers += 1;
                if (res.confidence > maxConf) maxConf = res.confidence;
            }
            summary[mode].push({
                maliciousFraction: f,
                falseTriggerRate: Number((triggers / trialsPerPoint).toFixed(3)),
                maxConfidence: Number(maxConf.toFixed(4)),
            });
        }
    }

    // Honest earthquake baseline detection rate across malicious dropout fractions
    summary.honest_earthquake = [];
    for (const f of maliciousFractions) {
        let detections = 0;
        let minConf = 1;
        for (let t = 0; t < trialsPerPoint; t++) {
            const res = evaluateScenario({
                totalDevices,
                maliciousFraction: f,
                attackMode: 'honest_earthquake',
                triggerThreshold,
                seed: 2000 + t * 41 + Math.round(f * 100),
                consensusConfig,
            });
            if (res.triggered) detections += 1;
            if (res.confidence < minConf) minConf = res.confidence;
        }
        summary.honest_earthquake.push({
            maliciousFraction: f,
            trueDetectionRate: Number((detections / trialsPerPoint).toFixed(3)),
            minConfidence: Number(minConf.toFixed(4)),
        });
    }

    return summary;
}

module.exports = {
    evaluateScenario,
    runAttackSweep,
};
