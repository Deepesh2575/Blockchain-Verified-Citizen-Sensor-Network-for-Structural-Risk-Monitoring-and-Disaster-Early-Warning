const { analyzeWaveformWithRust, solveModalModelWithRust } = require('./rustTwinBridge');

/**
 * Operational Modal Identification & Structural Health Registry (Phase 5)
 *
 * Physical Modeling Assumptions:
 * 1. Linear elastic, small-amplitude operational vibration regime.
 * 2. Structures are modeled as either a uniform N-DOF lumped-mass shear building
 *    (closed-form eigenvalue spectrum f_r = scale * sin((2r-1)*pi / (2*(2N+1))))
 *    or a pinned-pinned Euler-Bernoulli bridge span (f_r = r^2 * f1).
 * 3. Effective modal mass remains approximately constant during an event, so a
 *    crowd-observed fundamental frequency drop from f1_0 to f1_est indicates
 *    effective lateral/flexural stiffness loss: Delta_k / k_0 = 1 - (f1_est / f1_0)^2.
 * 4. Unknown GPS coordinates outside any registered geofence polygon NEVER fall back
 *    to a default bridge — they explicitly return "no_twin".
 */

const STRUCTURE_REGISTRY = [
    {
        id: 'downtown_bridge_01',
        name: 'Downtown Bridge 01',
        kind: 'bridge',
        modelType: 'euler_beam',
        stories: 3,
        baselineFreqHz: 2.4,
        toleranceHz: 0.45,
        naturalSeismicBandHz: [0.3, 10.0],
        stiffnessAlertThresholdPct: 15.0,
        polygon: [
            [28.6120, 77.2065],
            [28.6120, 77.2115],
            [28.6158, 77.2115],
            [28.6158, 77.2065],
        ],
        assumptions:
            'Pinned-pinned uniform Euler-Bernoulli deck span (f1=2.40 Hz baseline); stiffness loss derived via constant-mass frequency shift squared.',
    },
    {
        id: 'residential_tower_7b',
        name: 'Sector 7 Residential',
        kind: 'tower',
        modelType: 'shear_building',
        stories: 10,
        baselineFreqHz: 1.5,
        toleranceHz: 0.35,
        naturalSeismicBandHz: [0.3, 10.0],
        stiffnessAlertThresholdPct: 15.0,
        polygon: [
            [19.0748, 72.8764],
            [19.0748, 72.8790],
            [19.0772, 72.8790],
            [19.0772, 72.8764],
        ],
        assumptions:
            'Uniform 10-DOF lumped-mass shear-building model (f1=1.50 Hz fundamental mode); linear elastic small-strain assumption.',
    },
    {
        id: 'metro_line_b',
        name: 'Metro Line B Tunnel',
        kind: 'tunnel',
        modelType: 'shear_building',
        stories: 2,
        baselineFreqHz: 4.5,
        toleranceHz: 0.9,
        naturalSeismicBandHz: [0.3, 12.0],
        stiffnessAlertThresholdPct: 18.0,
        polygon: [
            [28.6288, 77.2155],
            [28.6288, 77.2199],
            [28.6318, 77.2199],
            [28.6318, 77.2155],
        ],
        assumptions:
            '2-DOF soil-lining coupled shear approximation (f1=4.50 Hz lining mode); higher-frequency soil-structure interaction expected.',
    },
    {
        id: 'city_hall',
        name: 'City Hall Foundation',
        kind: 'building',
        modelType: 'shear_building',
        stories: 6,
        baselineFreqHz: 2.1,
        toleranceHz: 0.4,
        naturalSeismicBandHz: [0.3, 10.0],
        stiffnessAlertThresholdPct: 15.0,
        polygon: [
            [28.6319, 77.2186],
            [28.6319, 77.2208],
            [28.6337, 77.2208],
            [28.6337, 77.2186],
        ],
        assumptions:
            'Uniform 6-DOF shear-building model (f1=2.10 Hz fundamental mode); constant modal mass assumption.',
    },
];

// Export legacy-friendly shapes derived directly from STRUCTURE_REGISTRY for commandState/dashboard compatibility
const structureModels = {};
const geoFences = {};
for (const entry of STRUCTURE_REGISTRY) {
    const solved = solveModalModelWithRust({
        modelType: entry.modelType,
        baselineFreqHz: entry.baselineFreqHz,
        stories: entry.stories,
    });
    entry.modalFrequenciesHz = solved.modalFrequenciesHz;
    structureModels[entry.id] = {
        naturalFrequencyHz: entry.baselineFreqHz,
        toleranceHz: entry.toleranceHz,
        modelType: entry.modelType,
        stories: entry.stories,
        modalFrequenciesHz: entry.modalFrequenciesHz,
        assumptions: entry.assumptions,
    };
    const lats = entry.polygon.map((p) => p[0]);
    const lons = entry.polygon.map((p) => p[1]);
    geoFences[entry.id] = {
        minLat: Math.min(...lats),
        maxLat: Math.max(...lats),
        minLon: Math.min(...lons),
        maxLon: Math.max(...lons),
        polygon: entry.polygon,
    };
}

/**
 * Ray-casting point-in-polygon check over [lat, lon] ring.
 */
function pointInPolygon(lat, lon, polygon) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Array.isArray(polygon) || polygon.length < 3) {
        return false;
    }
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const xi = polygon[i][0];
        const yi = polygon[i][1];
        const xj = polygon[j][0];
        const yj = polygon[j][1];
        const intersect =
            yi > lon !== yj > lon &&
            lat < ((xj - xi) * (lon - yi)) / (yj - yi === 0 ? 1e-12 : yj - yi) + xi;
        if (intersect) inside = !inside;
    }
    return inside;
}

/**
 * Returns the enrolled structure metadata if (lat, lon) falls inside a registered geofence polygon,
 * or null if no registered digital twin covers that point (never falls back to a default structure).
 */
function resolveStructureEntry(lat, lon, explicitStructureId = null) {
    const la = Number(lat);
    const lo = Number(lon);
    if (Number.isFinite(la) && Number.isFinite(lo)) {
        for (const entry of STRUCTURE_REGISTRY) {
            if (pointInPolygon(la, lo, entry.polygon)) {
                return entry;
            }
        }
        // Coordinates were supplied and fell outside all registered polygons => explicitly no twin!
        return null;
    }
    if (explicitStructureId) {
        return STRUCTURE_REGISTRY.find((s) => s.id === explicitStructureId) || null;
    }
    return null;
}

function resolveStructureByLocation(lat, lon) {
    const entry = resolveStructureEntry(lat, lon);
    return entry ? entry.id : null;
}

function weightedMedian(items) {
    if (!items.length) return null;
    const sorted = [...items].sort((a, b) => a.value - b.value);
    const totalW = sorted.reduce((acc, it) => acc + Math.max(0.01, it.weight), 0);
    let acc = 0;
    for (const it of sorted) {
        acc += Math.max(0.01, it.weight);
        if (acc >= totalW * 0.5) return it.value;
    }
    return sorted[sorted.length - 1].value;
}

function computeSpectrumMetricsFromSummary(psdSummary, peakFreqHz) {
    if (!psdSummary || !Array.isArray(psdSummary.freqsHz) || !Array.isArray(psdSummary.psd)) {
        return null;
    }
    const len = Math.min(psdSummary.freqsHz.length, psdSummary.psd.length);
    if (len < 3) return null;

    let totalPower = 0;
    let maxPower = -1;
    let peakHz = Number.isFinite(peakFreqHz) ? peakFreqHz : psdSummary.freqsHz[0];
    for (let i = 0; i < len; i++) {
        const p = Math.max(0, Number(psdSummary.psd[i] || 0));
        totalPower += p;
        if (p > maxPower) {
            maxPower = p;
            if (!Number.isFinite(peakFreqHz)) peakHz = Number(psdSummary.freqsHz[i]);
        }
    }
    if (totalPower <= 1e-15) return null;

    let nearPeak = 0;
    let entropy = 0;
    for (let i = 0; i < len; i++) {
        const f = Number(psdSummary.freqsHz[i]);
        const p = Math.max(0, Number(psdSummary.psd[i] || 0));
        if (Math.abs(f - peakHz) <= 0.25) nearPeak += p;
        if (p > 1e-15) {
            const norm = p / totalPower;
            entropy -= norm * Math.log(norm);
        }
    }
    const spectralConcentration = nearPeak / totalPower;
    const spectralEntropy = entropy / Math.log(len);
    return {
        peakFrequencyHz: peakHz,
        spectralConcentration: Number(spectralConcentration.toFixed(4)),
        spectralEntropy: Number(spectralEntropy.toFixed(4)),
    };
}

/**
 * Crowd-sourced Operational Modal Identification (OMA):
 * Aggregates attested-device PSDs / peak frequencies inside a registered structure polygon.
 * Tracks shift from the enrolled baseline f1_0 to estimate structural stiffness loss.
 */
function estimateCrowdModalState(structure, windowEvents = [], currentObservation = null) {
    if (!structure) return null;

    // Deduplicate by attested public key (or sensorRef/deviceId), keeping latest reading per device
    const byDevice = new Map();
    for (const evt of windowEvents) {
        const inPoly = pointInPolygon(evt.exactLat ?? evt.latitude, evt.exactLon ?? evt.longitude, structure.polygon);
        if (!inPoly) continue;
        const f = Number(evt.peakFrequencyHz);
        if (!Number.isFinite(f) || f <= 0) continue;
        const devKey = evt.ecPublicKeySha256 || evt.sensorRef || evt.deviceId || evt.eventId;
        byDevice.set(devKey, {
            deviceKey: devKey,
            peakFrequencyHz: f,
            weight: Number(evt.deviceTrust ?? 0.5),
            timestampMs: Number(evt.timestampMs ?? 0),
        });
    }
    if (currentObservation && Number.isFinite(currentObservation.peakFrequencyHz) && currentObservation.peakFrequencyHz > 0) {
        const devKey =
            currentObservation.ecPublicKeySha256 ||
            currentObservation.sensorRef ||
            currentObservation.deviceId ||
            currentObservation.eventId ||
            'current';
        byDevice.set(devKey, {
            deviceKey: devKey,
            peakFrequencyHz: Number(currentObservation.peakFrequencyHz),
            weight: Number(currentObservation.deviceTrust ?? 0.5),
            timestampMs: Number(currentObservation.timestampMs ?? Date.now()),
        });
    }

    const observations = Array.from(byDevice.values());
    if (observations.length === 0) {
        return {
            contributingDevices: 0,
            estimatedModalFreqHz: null,
            modalSpreadHz: null,
            stiffnessLossPct: null,
            healthState: 'insufficient_crowd_data',
        };
    }

    // Reject clear out-of-band cyber-tamper spikes above physical seismic/modal band when computing crowd modal state
    const physicalObs = observations.filter(
        (o) => o.peakFrequencyHz >= structure.naturalSeismicBandHz[0] && o.peakFrequencyHz <= structure.naturalSeismicBandHz[1]
    );
    const pool = physicalObs.length > 0 ? physicalObs : observations;

    const medianFreq = weightedMedian(pool.map((o) => ({ value: o.peakFrequencyHz, weight: o.weight })));
    const devs = pool.map((o) => Math.abs(o.peakFrequencyHz - medianFreq));
    const mad = devs.length > 1 ? devs.sort((a, b) => a - b)[Math.floor(devs.length / 2)] * 1.4826 : 0;

    // Solve modal stiffness loss using the Rust physics engine
    const modalResult = solveModalModelWithRust({
        modelType: structure.modelType,
        baselineFreqHz: structure.baselineFreqHz,
        stories: structure.stories,
        estimatedFreqHz: medianFreq,
    });
    const stiffnessLossPct =
        modalResult.stiffnessLossRatio !== null
            ? Number((modalResult.stiffnessLossRatio * 100).toFixed(2))
            : null;

    let healthState = 'baseline_healthy';
    if (observations.length < 2) {
        healthState = 'single_device_observation';
    } else if (stiffnessLossPct !== null && stiffnessLossPct >= 20.0) {
        healthState = 'significant_stiffness_loss';
    } else if (stiffnessLossPct !== null && stiffnessLossPct >= structure.stiffnessAlertThresholdPct) {
        healthState = 'moderate_stiffness_loss';
    } else if (stiffnessLossPct !== null && stiffnessLossPct >= 8.0) {
        healthState = 'minor_softening';
    }

    return {
        contributingDevices: observations.length,
        estimatedModalFreqHz: Number(medianFreq.toFixed(4)),
        modalSpreadHz: Number(mad.toFixed(4)),
        baselineFreqHz: structure.baselineFreqHz,
        modalFrequenciesHz: modalResult.modalFrequenciesHz,
        stiffnessLossPct,
        healthState,
        modalEngine: modalResult.engine,
    };
}

/**
 * Statistical Hypothesis Test for Cyber-Physical Tampering vs. Natural Seismic / Structural Vibration:
 *
 * H0 (Natural event):
 *   - Frequency lies in natural seismic/structural band [0.3 Hz, 10.0 Hz] (e.g. a 0.8 Hz natural earthquake
 *     on a 2.4 Hz bridge), OR matches an active structural mode; AND
 *   - Spectrum is physically plausible (not an isolated ultra-pure monotonic out-of-band carrier), AND
 *   - Nearby attested devices (if present) are mutually consistent in frequency.
 *
 * H1 (Cyber-physical tamper / synthetic injection):
 *   - Non-physical high-frequency/narrow-band injection above seismic structural response (> 10.5 Hz, e.g. 12.8 Hz),
 *   - OR extreme single-tone injection off structural modes with spectralConcentration >= 0.88 & entropy <= 0.18,
 *   - OR strong cross-device spectral contradiction where >=2 peer devices agree on physical frequency f_peer while
 *     the candidate deviates sharply from them.
 */
function evaluateTamperHypothesis({
    peakFrequencyHz,
    spectralConcentration = null,
    spectralEntropy = null,
    structure = null,
    peerFrequenciesHz = [],
}) {
    const f = Number(peakFrequencyHz);
    if (!Number.isFinite(f) || f <= 0) {
        return {
            tamperDetected: false,
            classification: 'no_measured_frequency',
            reason: 'No measured frequency supplied',
            pValueProxy: null,
        };
    }

    const seismicLo = structure ? structure.naturalSeismicBandHz[0] : 0.3;
    const seismicHi = structure ? structure.naturalSeismicBandHz[1] : 10.0;
    const modalFreqs = structure?.modalFrequenciesHz || (structure ? [structure.baselineFreqHz] : []);
    const nearAnyMode = modalFreqs.some((m) => Math.abs(f - m) <= Math.max(0.45, 0.25 * m));

    // Peer consistency check (distinct attested devices in the same structure/window)
    let peerConflict = false;
    let peerConsensus = false;
    let peerMedian = null;
    if (Array.isArray(peerFrequenciesHz) && peerFrequenciesHz.length >= 1) {
        const sortedPeers = [...peerFrequenciesHz].sort((a, b) => a - b);
        peerMedian = sortedPeers[Math.floor(sortedPeers.length / 2)];
        const tol = Math.max(0.6, 0.35 * peerMedian);
        const agreeing = sortedPeers.filter((p) => Math.abs(p - peerMedian) <= tol).length;
        if (Math.abs(f - peerMedian) <= tol) {
            peerConsensus = agreeing >= 1;
        } else if (sortedPeers.length >= 2 && agreeing >= 2 && Math.abs(f - peerMedian) > Math.max(1.5, 0.5 * peerMedian)) {
            peerConflict = true;
        }
    }

    // Criterion 1: Out-of-band forced harmonic / actuator tampering (above natural seismic/structural passband)
    if (f > seismicHi + 0.5 && !nearAnyMode && !peerConsensus) {
        return {
            tamperDetected: true,
            classification: 'cyber_physical_tamper',
            reason: `Out-of-band excitation (${f.toFixed(2)} Hz > natural passband ${seismicHi.toFixed(1)} Hz)`,
            pValueProxy: 0.002,
        };
    }

    // Criterion 2: Cross-device spectral inconsistency (isolated compromised sensor / localized injection)
    if (peerConflict) {
        return {
            tamperDetected: true,
            classification: 'cyber_physical_tamper',
            reason: `Cross-device spectral conflict (${f.toFixed(2)} Hz vs peer consensus ${peerMedian.toFixed(2)} Hz)`,
            pValueProxy: 0.004,
        };
    }

    // Criterion 3: Pure monotonic synthetic injection off structural modes
    if (
        Number.isFinite(spectralConcentration) &&
        Number.isFinite(spectralEntropy) &&
        spectralConcentration >= 0.88 &&
        spectralEntropy <= 0.18 &&
        !nearAnyMode &&
        !peerConsensus
    ) {
        return {
            tamperDetected: true,
            classification: 'cyber_physical_tamper',
            reason: `Narrow-band off-mode monotonic injection (conc=${spectralConcentration.toFixed(2)}, H=${spectralEntropy.toFixed(2)})`,
            pValueProxy: 0.008,
        };
    }

    // H0 accepted: either resonance/modal response or natural seismic wave (including 0.8 Hz low-freq seismic wave!)
    if (nearAnyMode) {
        return {
            tamperDetected: false,
            classification: peerConsensus ? 'structural_modal_consensus' : 'structural_modal_excitation',
            reason: `Consistent with structural modal response (${f.toFixed(2)} Hz)`,
            pValueProxy: 0.68,
        };
    }

    if (f >= seismicLo && f <= seismicHi) {
        return {
            tamperDetected: false,
            classification: peerConsensus ? 'natural_seismic_consensus' : 'natural_seismic_off_resonance',
            reason: `Natural seismic-band event (${f.toFixed(2)} Hz in [${seismicLo}, ${seismicHi}] Hz; non-resonant with structure baseline)`,
            pValueProxy: 0.42,
        };
    }

    return {
        tamperDetected: false,
        classification: 'unclassified_low_frequency',
        reason: `Sub-band reading (${f.toFixed(2)} Hz) below structural seismic band`,
        pValueProxy: 0.25,
    };
}

/**
 * Full Phase 5 Physics & Digital Twin Assessment.
 * Keeps numeric return signature compatibility for validateWithPhysicsModel when needed,
 * while exposing full structured twinAssessment for /api/ingest and /api/command-state.
 */
function assessDigitalTwin(payload, windowEvents = []) {
    const structure = resolveStructureEntry(payload.latitude, payload.longitude, payload.structureId);

    // 1. Unknown coordinates => explicitly "no_twin" (never fall back to Downtown Bridge)
    if (!structure) {
        // Still run Rust/FFT spectral analysis if waveformSample or psdSummary was supplied
        let spectrum = null;
        let peakHz = Number.isFinite(payload.peakFrequencyHz) ? Number(payload.peakFrequencyHz) : null;
        if (Array.isArray(payload.waveformSample) && payload.waveformSample.length >= 16) {
            spectrum = analyzeWaveformWithRust({
                samples: payload.waveformSample,
                sampleRateHz: payload.sampleRateHz || 50,
            });
            if (spectrum && peakHz === null) peakHz = spectrum.peakFrequencyHz;
        } else if (payload.psdSummary) {
            spectrum = computeSpectrumMetricsFromSummary(payload.psdSummary, peakHz);
            if (spectrum && peakHz === null) peakHz = spectrum.peakFrequencyHz;
        }

        const tamper = peakHz !== null
            ? evaluateTamperHypothesis({
                  peakFrequencyHz: peakHz,
                  spectralConcentration: spectrum?.spectralConcentration ?? null,
                  spectralEntropy: spectrum?.spectralEntropy ?? null,
                  structure: null,
                  peerFrequenciesHz: [],
              })
            : {
                  tamperDetected: false,
                  classification: 'no_measured_frequency',
                  reason: 'No registered twin at location and no frequency spectrum provided',
                  pValueProxy: null,
              };

        return {
            status: 'no_twin',
            structureId: null,
            structureName: null,
            twinCorrelation: null,
            peakFrequencyHz: peakHz,
            spectralEngine: spectrum?.engine || null,
            spectralConcentration: spectrum?.spectralConcentration ?? null,
            spectralEntropy: spectrum?.spectralEntropy ?? null,
            crowdOma: null,
            tamperDetected: tamper.tamperDetected,
            classification: tamper.classification,
            tamperReason: tamper.reason,
            assumptions: null,
        };
    }

    // 2. Registered Twin inside polygon: extract spectrum via Rust FFT if raw samples supplied (zero Math.random)
    let spectrum = null;
    let peakHz = Number.isFinite(payload.peakFrequencyHz) && payload.peakFrequencyHz > 0
        ? Number(payload.peakFrequencyHz)
        : null;

    if (Array.isArray(payload.waveformSample) && payload.waveformSample.length >= 16) {
        spectrum = analyzeWaveformWithRust({
            samples: payload.waveformSample,
            sampleRateHz: payload.sampleRateHz || 50,
            minHz: structure.naturalSeismicBandHz[0],
            maxHz: Math.max(20, structure.naturalSeismicBandHz[1] * 2),
            baselineFreqHz: structure.baselineFreqHz,
        });
        if (spectrum && spectrum.ok) {
            peakHz = spectrum.peakFrequencyHz;
        }
    } else if (payload.psdSummary) {
        spectrum = computeSpectrumMetricsFromSummary(payload.psdSummary, peakHz);
        if (spectrum && peakHz === null) {
            peakHz = spectrum.peakFrequencyHz;
        }
    }

    // No frequency measured -> never invent one with Math.random()
    if (peakHz === null) {
        return {
            status: 'no_measured_frequency',
            structureId: structure.id,
            structureName: structure.name,
            twinCorrelation: null,
            peakFrequencyHz: null,
            spectralEngine: null,
            spectralConcentration: null,
            spectralEntropy: null,
            crowdOma: estimateCrowdModalState(structure, windowEvents, null),
            tamperDetected: false,
            classification: 'no_measured_frequency',
            tamperReason: 'No measured peakFrequencyHz or waveformSample provided',
            assumptions: structure.assumptions,
        };
    }

    // 3. Collect peer device frequencies inside the same structure polygon
    const peerByDevice = new Map();
    for (const evt of windowEvents) {
        if (!pointInPolygon(evt.exactLat ?? evt.latitude, evt.exactLon ?? evt.longitude, structure.polygon)) {
            continue;
        }
        const pf = Number(evt.peakFrequencyHz);
        if (!Number.isFinite(pf) || pf <= 0) continue;
        const devKey = evt.ecPublicKeySha256 || evt.sensorRef || evt.deviceId || evt.eventId;
        if (payload.ecPublicKeySha256 && devKey === payload.ecPublicKeySha256) continue;
        peerByDevice.set(devKey, pf);
    }
    const peerFrequenciesHz = Array.from(peerByDevice.values());

    // 4. Crowd-sourced Operational Modal Identification & stiffness shift
    const crowdOma = estimateCrowdModalState(structure, windowEvents, {
        eventId: payload.eventId,
        ecPublicKeySha256: payload.ecPublicKeySha256,
        sensorRef: payload.sensorRef,
        deviceId: payload.deviceId,
        deviceTrust: payload.deviceTrust,
        timestampMs: payload.timestamp,
        peakFrequencyHz: peakHz,
    });

    // 5. Cyber-Physical Tamper Hypothesis Test (H0 natural seismic vs H1 synthetic injection)
    const tamper = evaluateTamperHypothesis({
        peakFrequencyHz: peakHz,
        spectralConcentration: spectrum?.spectralConcentration ?? payload.spectralConcentration ?? null,
        spectralEntropy: spectrum?.spectralEntropy ?? payload.spectralEntropy ?? null,
        structure,
        peerFrequenciesHz,
    });

    // 6. Compute physics correlation score in [0, 1] reflecting modal proximity (separate from tamper flag!)
    const modalDistances = structure.modalFrequenciesHz.map((mf) => Math.abs(peakHz - mf) / Math.max(0.25, mf));
    const minRelDist = Math.min(...modalDistances);
    let twinCorrelation;
    if (tamper.tamperDetected) {
        twinCorrelation = Number(Math.max(0.05, 0.25 * Math.exp(-minRelDist)).toFixed(4));
    } else if (tamper.classification === 'natural_seismic_off_resonance' || tamper.classification === 'natural_seismic_consensus') {
        // Off-resonance natural quake still satisfies natural seismic physics -> moderate compatibility without false tamper
        twinCorrelation = Number(Math.max(0.45, Math.min(0.75, 0.72 * Math.exp(-0.25 * minRelDist))).toFixed(4));
    } else {
        twinCorrelation = Number(Math.max(0.25, Math.min(0.99, Math.exp(-0.65 * minRelDist * minRelDist))).toFixed(4));
    }

    return {
        status: 'twin_verified',
        structureId: structure.id,
        structureName: structure.name,
        modelType: structure.modelType,
        twinCorrelation,
        peakFrequencyHz: Number(peakHz.toFixed(4)),
        baselineFreqHz: structure.baselineFreqHz,
        modalFrequenciesHz: structure.modalFrequenciesHz,
        stiffnessLossPct: crowdOma?.stiffnessLossPct ?? null,
        spectralEngine: spectrum?.engine || 'scalar-peak-hz',
        spectralConcentration: spectrum?.spectralConcentration ?? null,
        spectralEntropy: spectrum?.spectralEntropy ?? null,
        crowdOma,
        tamperDetected: tamper.tamperDetected,
        classification: tamper.classification,
        tamperReason: tamper.reason,
        pValueProxy: tamper.pValueProxy,
        assumptions: structure.assumptions,
    };
}

/**
 * Backward-compatible wrapper returning scalar twinCorrelation (or null when no twin / no frequency).
 */
function validateWithPhysicsModel(eventPayload, windowEvents = []) {
    return assessDigitalTwin(eventPayload, windowEvents).twinCorrelation;
}

module.exports = {
    STRUCTURE_REGISTRY,
    structureModels,
    geoFences,
    pointInPolygon,
    resolveStructureEntry,
    resolveStructureByLocation,
    estimateCrowdModalState,
    evaluateTamperHypothesis,
    assessDigitalTwin,
    validateWithPhysicsModel,
};
