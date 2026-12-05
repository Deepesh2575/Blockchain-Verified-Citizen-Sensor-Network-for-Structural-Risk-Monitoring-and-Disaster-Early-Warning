const { encodeGeohash, geohashNeighbors, haversineMeters } = require('./geohash');

const DEFAULT_CONFIG = {
    radiusM: 5000,
    windowMs: 30_000,
    spatialPreFilterPrecision: 5, // ~4.9 km cell + 8 neighbors covers >5 km safely
    microCellPrecision: 7,        // ~150 m x 150 m cell for per-cell Sybil cap
    maxDeviceWeight: 1.0,
    maxCellWeight: 1.8,
    minWaveSpeedKmS: 2.0,         // Lower bound on physical seismic surface/S/P apparent speed
    clockToleranceSec: 1.5,
    maxResidualSec: 2.0,
    quorumSaturationK: 2.5,
    maxTravelSpeedMps: 340,       // Speed of sound / impossible teleportation threshold
};

function tierToQuality(hardwareTier) {
    if (hardwareTier === 'T1') return 1.0;
    if (hardwareTier === 'T2') return 0.85;
    return 0.6;
}

function clamp01(x) {
    return Math.max(0, Math.min(1, x));
}

function intersectCount(arrA, arrB) {
    if (!Array.isArray(arrA) || !Array.isArray(arrB) || arrA.length === 0 || arrB.length === 0) {
        return 0;
    }
    const setB = new Set(arrB);
    let count = 0;
    for (const item of arrA) {
        if (setB.has(item)) count += 1;
    }
    return count;
}

/**
 * Evaluates optional Proof-of-Location (PoL) consistency for a candidate event against
 * peers in the window and the device's own previous event (velocity check).
 */
function evaluateLocationProof(candidate, allCandidates, previousDeviceEvent, cfg) {
    let gpsTeleportSuspected = false;
    if (previousDeviceEvent && previousDeviceEvent.eventId !== candidate.eventId) {
        const dtSec = (candidate.timestampMs - previousDeviceEvent.timestampMs) / 1000;
        if (dtSec > 0) {
            const distM = haversineMeters(
                previousDeviceEvent.exactLat,
                previousDeviceEvent.exactLon,
                candidate.exactLat,
                candidate.exactLon
            );
            if (distM / dtSec > cfg.maxTravelSpeedMps && distM > 200) {
                gpsTeleportSuspected = true;
            }
        }
    }

    if (gpsTeleportSuspected) {
        return {
            polStatus: 'CONTRADICTION',
            polFactor: 0.1,
            gpsSpoofSuspected: true,
            reason: 'IMPOSSIBLE_TRAVEL_VELOCITY',
        };
    }

    const ctx = candidate.locationContext;
    if (!ctx) {
        return {
            polStatus: 'UNVERIFIED_OPTIONAL',
            polFactor: 0.85,
            gpsSpoofSuspected: false,
            reason: 'NO_LOCATION_CONTEXT',
        };
    }

    let hasContradiction = false;
    let hasCorroboration = false;

    for (const peer of allCandidates) {
        if (peer.ecPublicKeySha256 === candidate.ecPublicKeySha256 || !peer.locationContext) {
            continue;
        }
        const distM = haversineMeters(candidate.exactLat, candidate.exactLon, peer.exactLat, peer.exactLon);
        const sharedBle = intersectCount(ctx.blePeers, peer.locationContext.blePeers);
        const sharedWifi = intersectCount(ctx.wifiBssids, peer.locationContext.wifiBssids);
        const sharedCell = intersectCount(ctx.cellIds, peer.locationContext.cellIds);

        if (sharedBle > 0) {
            if (distM > 500) hasContradiction = true;
            else hasCorroboration = true;
        }
        if (sharedWifi > 0) {
            if (distM > 1500) hasContradiction = true;
            else hasCorroboration = true;
        }
        if (sharedCell > 0) {
            if (distM > 35_000) hasContradiction = true;
            else if (distM <= 5000) hasCorroboration = true;
        }
    }

    if (hasContradiction) {
        return {
            polStatus: 'CONTRADICTION',
            polFactor: 0.1,
            gpsSpoofSuspected: true,
            reason: 'RF_GEOLOCATION_CONTRADICTION',
        };
    }
    if (hasCorroboration) {
        return {
            polStatus: 'CORROBORATED',
            polFactor: 1.0,
            gpsSpoofSuspected: false,
            reason: 'RF_NEIGHBOR_CORROBORATED',
        };
    }

    return {
        polStatus: 'UNVERIFIED_OPTIONAL',
        polFactor: 0.85,
        gpsSpoofSuspected: false,
        reason: 'NO_CORROBORATING_PEERS_YET',
    };
}

/**
 * Seismology-aware P-wave / seismic-phase arrival-time consistency check.
 * Checks pairwise moveout bounds |dt| <= d / v_min + tol and fits a physical
 * 2D plane-wave slowness vector |s| <= 1 / v_min to arrival timestamps.
 */
function checkPWaveConsistency(devices, cfg) {
    const eligible = devices.filter((d) => !d.gpsSpoofSuspected && d.aiAnomalyScore >= 0.5);
    if (eligible.length < 2) {
        return {
            pWaveChecked: false,
            pWaveConsistent: true,
            pWaveFactor: 1.0,
            estimatedSpeedKmS: null,
            residualSec: 0,
            pairwiseViolations: 0,
            reason: 'INSUFFICIENT_TRIGGERED_DEVICES',
        };
    }

    // Compute local tangent-plane coordinates (km) relative to centroid
    const meanLat = eligible.reduce((s, d) => s + d.exactLat, 0) / eligible.length;
    const meanLon = eligible.reduce((s, d) => s + d.exactLon, 0) / eligible.length;
    const minTs = Math.min(...eligible.map((d) => d.timestampMs));
    const cosLat = Math.cos((meanLat * Math.PI) / 180);

    const pts = eligible.map((d) => ({
        xKm: (d.exactLon - meanLon) * 111.32 * cosLat,
        yKm: (d.exactLat - meanLat) * 110.574,
        tSec: (d.timestampMs - minTs) / 1000,
    }));

    let maxDistKm = 0;
    let pairwiseViolations = 0;
    for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) {
            const dx = pts[i].xKm - pts[j].xKm;
            const dy = pts[i].yKm - pts[j].yKm;
            const dKm = Math.hypot(dx, dy);
            if (dKm > maxDistKm) maxDistKm = dKm;

            const dtSec = Math.abs(pts[i].tSec - pts[j].tSec);
            const maxAllowedDt = dKm / cfg.minWaveSpeedKmS + cfg.clockToleranceSec;
            if (dtSec > maxAllowedDt) {
                pairwiseViolations += 1;
            }
        }
    }

    if (maxDistKm < 0.2) {
        return {
            pWaveChecked: false,
            pWaveConsistent: pairwiseViolations === 0,
            pWaveFactor: pairwiseViolations === 0 ? 1.0 : 0.35,
            estimatedSpeedKmS: null,
            residualSec: 0,
            pairwiseViolations,
            reason: pairwiseViolations === 0 ? 'CO_LOCATED_CLUSTER' : 'PAIRWISE_TIMING_VIOLATION',
        };
    }

    if (pts.length === 2) {
        const consistent = pairwiseViolations === 0;
        const dt = Math.abs(pts[1].tSec - pts[0].tSec);
        const speed = dt > 0.05 ? Number((maxDistKm / dt).toFixed(2)) : null;
        return {
            pWaveChecked: true,
            pWaveConsistent: consistent,
            pWaveFactor: consistent ? 1.0 : 0.35,
            estimatedSpeedKmS: speed,
            residualSec: 0,
            pairwiseViolations,
            reason: consistent ? 'TWO_STATION_MOVEOUT_OK' : 'PAIRWISE_TIMING_VIOLATION',
        };
    }

    // Fit 2D plane-wave model t_i = b0 + sx * x_i + sy * y_i with normal equations on centered data
    const n = pts.length;
    const meanX = pts.reduce((s, p) => s + p.xKm, 0) / n;
    const meanY = pts.reduce((s, p) => s + p.yKm, 0) / n;
    const meanT = pts.reduce((s, p) => s + p.tSec, 0) / n;

    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    let sxt = 0;
    let syt = 0;
    for (const p of pts) {
        const dx = p.xKm - meanX;
        const dy = p.yKm - meanY;
        const dt = p.tSec - meanT;
        sxx += dx * dx;
        syy += dy * dy;
        sxy += dx * dy;
        sxt += dx * dt;
        syt += dy * dt;
    }

    const det = sxx * syy - sxy * sxy;
    let sx = 0;
    let sy = 0;
    if (Math.abs(det) > 1e-6) {
        sx = (sxt * syy - syt * sxy) / det;
        sy = (syt * sxx - sxt * sxy) / det;
    } else if (sxx + syy > 1e-6) {
        // Collinear array fallback: 1D projection along principal axis
        const norm = sxx + syy;
        sx = sxt / norm;
        sy = syt / norm;
    }

    // Project slowness vector onto physical disk |s| <= 1 / minWaveSpeedKmS
    const maxSlowness = 1 / cfg.minWaveSpeedKmS;
    const slownessMag = Math.hypot(sx, sy);
    if (slownessMag > maxSlowness) {
        const scale = maxSlowness / slownessMag;
        sx *= scale;
        sy *= scale;
    }

    const b0 = meanT - sx * meanX - sy * meanY;
    let sqErr = 0;
    for (const p of pts) {
        const pred = b0 + sx * p.xKm + sy * p.yKm;
        const err = p.tSec - pred;
        sqErr += err * err;
    }
    const residualSec = Math.sqrt(sqErr / n);
    const clampedSlowness = Math.hypot(sx, sy);
    const estimatedSpeedKmS = clampedSlowness > 1e-3 ? Number((1 / clampedSlowness).toFixed(2)) : null;

    const consistent = pairwiseViolations === 0 && residualSec <= cfg.maxResidualSec;
    return {
        pWaveChecked: true,
        pWaveConsistent: consistent,
        pWaveFactor: consistent ? 1.0 : 0.35,
        estimatedSpeedKmS,
        residualSec: Number(residualSec.toFixed(3)),
        pairwiseViolations,
        reason: consistent ? 'WAVEFRONT_CONSISTENT' : 'WAVEFRONT_INCONSISTENT',
    };
}

function weightedMedian(items) {
    if (items.length === 0) return 0;
    if (items.length <= 2) {
        const totalW = items.reduce((s, x) => s + x.weight, 0);
        if (totalW <= 0) return items[0].value;
        return items.reduce((s, x) => s + x.weight * x.value, 0) / totalW;
    }
    const sorted = [...items].sort((a, b) => a.value - b.value);
    const totalW = sorted.reduce((s, x) => s + x.weight, 0);
    if (totalW <= 0) return sorted[Math.floor(sorted.length / 2)].value;
    const half = totalW / 2;
    let cum = 0;
    for (const item of sorted) {
        cum += item.weight;
        if (cum >= half) return item.value;
    }
    return sorted[sorted.length - 1].value;
}

/**
 * Computes Sybil-resistant, seismology-aware spatial-temporal consensus for `currentEvent`
 * using only verified events stored in the gateway.
 */
function computeConsensus(currentEvent, windowEvents, previousDeviceEvent = null, userConfig = {}) {
    const cfg = { ...DEFAULT_CONFIG, ...userConfig };

    // 1. Merge currentEvent + windowEvents, deduplicate by eventId
    const byEventId = new Map();
    for (const evt of windowEvents || []) {
        byEventId.set(evt.eventId, evt);
    }
    byEventId.set(currentEvent.eventId, currentEvent);

    // 2. Filter to radius R and time window W
    const inRadius = [];
    for (const evt of byEventId.values()) {
        if (Math.abs(evt.timestampMs - currentEvent.timestampMs) > cfg.windowMs) continue;
        const distM = haversineMeters(currentEvent.exactLat, currentEvent.exactLon, evt.exactLat, evt.exactLon);
        if (distM <= cfg.radiusM) {
            inRadius.push({
                ...evt,
                cellGeohash: evt.cellGeohash || encodeGeohash(evt.exactLat, evt.exactLon, cfg.microCellPrecision),
            });
        }
    }

    // 3. Enforce attested uniqueness: at most 1 vote per unique hardware EC key SHA-256
    inRadius.sort((a, b) => a.timestampMs - b.timestampMs);
    const uniqueByKey = new Map();
    for (const evt of inRadius) {
        const key = evt.ecPublicKeySha256 || evt.deviceId;
        if (!uniqueByKey.has(key)) {
            uniqueByKey.set(key, evt);
        }
    }
    const uniqueDevices = Array.from(uniqueByKey.values());

    // 4. Evaluate Proof-of-Location & per-device trust/quality weighting
    const weightedDevices = uniqueDevices.map((d) => {
        const isCurrent = d.eventId === currentEvent.eventId;
        const pol = evaluateLocationProof(
            d,
            uniqueDevices,
            isCurrent ? previousDeviceEvent : null,
            cfg
        );
        const quality = tierToQuality(d.hardwareTier);
        const trust = Number(d.deviceTrust ?? 0);
        const rawWeight = Math.min(cfg.maxDeviceWeight, trust * quality * pol.polFactor);
        return {
            ...d,
            quality,
            trust,
            polStatus: pol.polStatus,
            polFactor: pol.polFactor,
            gpsSpoofSuspected: pol.gpsSpoofSuspected,
            polReason: pol.reason,
            rawWeight,
        };
    });

    // 5. Enforce per-cell Sybil cap across micro-cells (~150 m)
    const cellSums = new Map();
    for (const d of weightedDevices) {
        cellSums.set(d.cellGeohash, (cellSums.get(d.cellGeohash) || 0) + d.rawWeight);
    }

    const finalDevices = weightedDevices.map((d) => {
        const cellTotal = cellSums.get(d.cellGeohash) || 0;
        const scale = cellTotal > cfg.maxCellWeight && cellTotal > 0 ? cfg.maxCellWeight / cellTotal : 1.0;
        return {
            ...d,
            effectiveWeight: d.rawWeight * scale,
            cellCapped: scale < 1.0,
        };
    });

    const effectiveSampleSize = finalDevices.reduce((s, d) => s + d.effectiveWeight, 0);
    const totalWeight = effectiveSampleSize;

    // 6. Seismology-aware P-wave arrival ordering check
    const pWave = checkPWaveConsistency(finalDevices, cfg);

    // 7. Calibrated confidence (Byzantine-robust weighted median) and epistemic + aleatoric uncertainty
    const weightedAnomalyMean =
        totalWeight > 0
            ? finalDevices.reduce((s, d) => s + d.effectiveWeight * d.aiAnomalyScore, 0) / totalWeight
            : Number(currentEvent.aiAnomalyScore ?? 0);

    const robustAnomalyScore =
        totalWeight > 0
            ? weightedMedian(finalDevices.map((d) => ({ value: d.aiAnomalyScore, weight: d.effectiveWeight })))
            : Number(currentEvent.aiAnomalyScore ?? 0);

    const quorumFactor = 1 - Math.exp(-effectiveSampleSize / cfg.quorumSaturationK);
    const confidence = clamp01(robustAnomalyScore * quorumFactor * pWave.pWaveFactor);

    const epistemicSigma = 0.5 / Math.sqrt(effectiveSampleSize + 1);
    const variance =
        totalWeight > 0
            ? finalDevices.reduce((s, d) => s + d.effectiveWeight * (d.aiAnomalyScore - weightedAnomalyMean) ** 2, 0) /
              totalWeight
            : 0;
    const aleatoricSigma = Math.sqrt(variance);
    const uncertainty = Math.min(0.5, Math.sqrt(epistemicSigma ** 2 + aleatoricSigma ** 2));
    const margin95 = 1.96 * uncertainty;

    const currentNode = finalDevices.find((d) => d.eventId === currentEvent.eventId) || finalDevices[0];
    const spoofsDetected = finalDevices.filter((d) => d.gpsSpoofSuspected).length;

    // Coarsened neighbor links (never exposing exact coordinates or raw deviceId)
    const links = finalDevices
        .filter((d) => d.eventId !== currentEvent.eventId)
        .map((peer) => ({
            eventId: currentEvent.eventId,
            fromSensorRef: currentEvent.sensorRef,
            toSensorRef: peer.sensorRef,
            from: { lat: currentEvent.coarseLat, lon: currentEvent.coarseLon },
            to: { lat: peer.coarseLat, lon: peer.coarseLon },
        }));

    return {
        distinctAttestedDevices: finalDevices.length,
        distinctCells: cellSums.size,
        effectiveSampleSize: Number(effectiveSampleSize.toFixed(4)),
        weightedAnomalyMean: Number(weightedAnomalyMean.toFixed(4)),
        robustAnomalyScore: Number(robustAnomalyScore.toFixed(4)),
        quorumFactor: Number(quorumFactor.toFixed(4)),
        confidence: Number(confidence.toFixed(4)),
        uncertainty: Number(uncertainty.toFixed(4)),
        confidenceInterval95: [
            Number(clamp01(confidence - margin95).toFixed(4)),
            Number(clamp01(confidence + margin95).toFixed(4)),
        ],
        polStatus: currentNode ? currentNode.polStatus : 'UNVERIFIED_OPTIONAL',
        gpsSpoofsDetected: spoofsDetected,
        pWave,
        links,
    };
}

function spatialSearchKeysForPoint(lat, lon, precision = DEFAULT_CONFIG.spatialPreFilterPrecision) {
    const center = encodeGeohash(lat, lon, precision);
    return geohashNeighbors(center);
}

module.exports = {
    DEFAULT_CONFIG,
    computeConsensus,
    checkPWaveConsistency,
    evaluateLocationProof,
    spatialSearchKeysForPoint,
};
