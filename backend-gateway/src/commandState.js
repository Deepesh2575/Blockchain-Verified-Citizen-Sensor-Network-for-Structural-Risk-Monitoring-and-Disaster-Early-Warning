const { geoFences, structureModels, resolveStructureByLocation } = require('./digitalTwin');
const { classifyRiskStage } = require('./scoringEngine');

const STRUCTURE_CATALOG = [
    {
        id: 'downtown_bridge_01',
        name: 'Downtown Bridge 01',
        lat: 28.6139,
        lon: 77.209,
        heightM: 42,
        radiusM: 220,
        kind: 'bridge',
    },
    {
        id: 'residential_tower_7b',
        name: 'Sector 7 Residential',
        lat: 19.076,
        lon: 72.8777,
        heightM: 96,
        radiusM: 90,
        kind: 'tower',
    },
    {
        id: 'metro_line_b',
        name: 'Metro Line B Tunnel',
        lat: 28.6304,
        lon: 77.2177,
        heightM: 16,
        radiusM: 140,
        kind: 'tunnel',
    },
    {
        id: 'city_hall',
        name: 'City Hall Foundation',
        lat: 28.6328,
        lon: 77.2197,
        heightM: 58,
        radiusM: 80,
        kind: 'building',
    },
];

const CAMERA_SITES = [
    { id: 'cam-rajpath-01', name: 'Rajpath West Cam', lat: 28.6129, lon: 77.2195 },
    { id: 'cam-ig-02', name: 'India Gate Perimeter', lat: 28.6127, lon: 77.2295 },
    { id: 'cam-bridge-03', name: 'Bridge 01 Underside', lat: 28.6146, lon: 77.2082 },
];

function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
        0.5 -
        Math.cos(dLat) / 2 +
        (Math.cos((lat1 * Math.PI) / 180) *
            Math.cos((lat2 * Math.PI) / 180) *
            (1 - Math.cos(dLon))) /
            2;
    return R * 2 * Math.asin(Math.sqrt(a));
}

function attachStructure(event) {
    if (event.twinAssessment && event.twinAssessment.status === 'no_twin') return null;
    if (event.structureId !== undefined) return event.structureId;
    return resolveStructureByLocation(event.latitude, event.longitude) || null;
}

/**
 * Builds the public/dashboard command state from coarsened, pseudonymized public events.
 * Raw deviceId and exact coordinates are never included in this projection.
 */
function buildCommandState(publicEvents, livePhones = [], phoneTrails = {}, extras = {}) {
    const events = (publicEvents || []).slice(-250);
    const sensorsByRef = new Map();

    for (const evt of events) {
        const ref = evt.sensorRef || evt.eventId;
        const lat = Number(evt.latitude);
        const lon = Number(evt.longitude);
        const score = Number(evt.finalRiskScore ?? 0);
        const stage = evt.status || classifyRiskStage(score);
        sensorsByRef.set(ref, {
            sensorRef: ref,
            geohash: evt.geohash || null,
            lat,
            lon,
            alt: 18,
            trust: Number(evt.factors?.T ?? 0),
            anomaly: score,
            signature: evt.signatureStatus === 'ecdsa+ml-dsa-65-verified' ? 'pqc' : 'valid',
            lastSeen: evt.timestamp,
            structureId: attachStructure(evt),
            stage,
        });
    }

    for (const p of livePhones || []) {
        const existing = sensorsByRef.get(p.sensorRef);
        sensorsByRef.set(p.sensorRef, {
            sensorRef: p.sensorRef,
            geohash: existing?.geohash || null,
            lat: Number(p.latitude),
            lon: Number(p.longitude),
            alt: 18,
            trust: existing?.trust ?? 0.85,
            anomaly: Number(p.aiAnomalyScore ?? existing?.anomaly ?? 0),
            signature: p.signatureStatus === 'ecdsa+ml-dsa-65-verified' ? 'pqc' : 'valid',
            lastSeen: p.lastSeen,
            structureId: existing?.structureId || resolveStructureByLocation(p.latitude, p.longitude) || null,
            stage: p.status || classifyRiskStage(Number(p.aiAnomalyScore ?? 0)),
        });
    }

    const structures = STRUCTURE_CATALOG.map((asset) => {
        const related = events.filter((evt) => {
            if (evt.twinAssessment && evt.twinAssessment.status === 'no_twin') return false;
            const sid = attachStructure(evt);
            if (sid === asset.id) return true;
            if (sid && sid !== asset.id) return false;
            const d = haversineKm(asset.lat, asset.lon, Number(evt.latitude), Number(evt.longitude));
            return d <= asset.radiusM / 1000;
        });
        const maxScore = related.reduce((m, evt) => Math.max(m, Number(evt.finalRiskScore ?? 0)), 0);
        const latest = related[related.length - 1];
        const refs = new Set(related.map((e) => e.sensorRef || e.eventId));
        const twin =
            latest && latest.twinCorrelation !== null && latest.twinCorrelation !== undefined
                ? Number(latest.twinCorrelation)
                : null;
        return {
            ...asset,
            polygon: geoFences[asset.id]?.polygon || null,
            modelType: structureModels[asset.id]?.modelType || null,
            modalFrequenciesHz: structureModels[asset.id]?.modalFrequenciesHz || [],
            stage: classifyRiskStage(maxScore),
            score: maxScore,
            twinConfidence: twin,
            twinStatus: latest?.twinAssessment?.status || (related.length === 0 ? 'no_telemetry' : 'no_twin'),
            estimatedModalFreqHz: latest?.twinAssessment?.crowdOma?.estimatedModalFreqHz ?? null,
            stiffnessLossPct: latest?.twinAssessment?.stiffnessLossPct ?? null,
            tamperDetected: related.some((e) => e.twinAssessment?.tamperDetected === true),
            verifiedSensorCount: refs.size,
            lastUpdate: latest?.timestamp || null,
            factors: latest?.factors || null,
        };
    });

    const correlations = [];
    for (const evt of events) {
        if (evt.consensus && Array.isArray(evt.consensus.links)) {
            for (const link of evt.consensus.links) {
                correlations.push(link);
            }
        }
    }

    return {
        generatedAt: new Date().toISOString(),
        sensors: Array.from(sensorsByRef.values()),
        phones: livePhones || [],
        trails: phoneTrails || {},
        clusters: extras.clusters || [],
        fleetSummary: extras.fleetSummary || null,
        alerts: extras.alerts || [],
        serverHealth: extras.serverHealth || null,
        structures,
        events: events.map((evt) => ({
            ...evt,
            structureId: attachStructure(evt),
            latitude: Number(evt.latitude),
            longitude: Number(evt.longitude),
        })),
        correlations,
        cameras: CAMERA_SITES,
        geofences: geoFences,
        stats: {
            eventCount: events.length,
            sensorCount: sensorsByRef.size,
            phoneCount: (livePhones || []).length,
            criticalCount: events.filter((e) => (e.status || '') === 'CRITICAL').length,
        },
    };
}

module.exports = {
    buildCommandState,
    STRUCTURE_CATALOG,
    CAMERA_SITES,
};
