const http = require('http');

function postEvent(data) {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify(data);
        const req = http.request({
            hostname: 'localhost',
            port: 4000,
            path: '/api/ingest',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body)
            }
        }, (res) => {
            let resData = '';
            res.on('data', chunk => resData += chunk);
            res.on('end', () => resolve(JSON.parse(resData || '{}')));
        });
        req.on('error', reject);
        req.write(body);
        req.end();
    });
}

async function seed() {
    console.log("Seeding rich disaster and cyber events...");

    // Event 1: Cyber-Physical Threat Event (12.8 Hz on 2.4 Hz bridge -> twin correlation ~0.18)
    await postEvent({
        deviceId: "CITIZEN_DEVICE_402",
        signature: "VALID_ECDSA_TEE_SEC256R1",
        signature_pqc: "DILITHIUM_5_SIG_0x99A41C",
        zkProof: "GROTH16_ZKP_ANOMALY_PROOF_0x82b4",
        payload: {
            eventId: "EVT-CYBER-SCADA-8812",
            structureId: "downtown_bridge_01",
            latitude: 28.6139,
            longitude: 77.2090,
            peakFrequencyHz: 12.8,
            aiAnomalyScore: 0.96,
            sensorTier: "T1",
            hasHardwareAttestation: true,
            mockNearbyDetections: 124,
            localDeviceCount: 124,
            status: "CRITICAL"
        }
    });

    // Event 2: Natural Seismic Resonance Anomaly Event
    await postEvent({
        deviceId: "CSN-7A3F-DELHI",
        signature: "VALID_ECDSA_SIG_DELHI_01",
        signature_pqc: "DILITHIUM_5_SIG_DELHI",
        zkProof: "GROTH16_ZKP_SEISMIC_PROOF_0x11a9",
        payload: {
            eventId: "EVT-SEISMIC-RESONANCE-904",
            structureId: "downtown_bridge_01",
            latitude: 28.6146,
            longitude: 77.2085,
            peakFrequencyHz: 2.38,
            aiAnomalyScore: 0.91,
            sensorTier: "T1",
            hasHardwareAttestation: true,
            mockNearbyDetections: 88,
            localDeviceCount: 88,
            status: "CRITICAL"
        }
    });

    // Event 3: Ambient Node Mumbai
    await postEvent({
        deviceId: "CSN-2B91-MUMBAI",
        signature: "VALID_ECDSA_MUMBAI",
        signature_pqc: "DILITHIUM_5_SIG_MUMBAI",
        payload: {
            eventId: "EVT-HEARTBEAT-MUM-102",
            structureId: "residential_tower_7b",
            latitude: 19.0760,
            longitude: 72.8777,
            peakFrequencyHz: 1.12,
            aiAnomalyScore: 0.08,
            sensorTier: "T2",
            hasHardwareAttestation: true,
            status: "NORMAL"
        }
    });

    console.log("Seeding complete!");
}

seed();
