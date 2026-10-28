const http = require('http');

function sendRequest(name, path, method, payloadData) {
    return new Promise((resolve) => {
        const payloadStr = payloadData ? JSON.stringify(payloadData) : null;
        const options = {
            hostname: 'localhost',
            port: 4000,
            path: path,
            method: method,
            headers: {
                'Content-Type': 'application/json',
                ...(payloadStr ? { 'Content-Length': Buffer.byteLength(payloadStr) } : {})
            }
        };

        const req = http.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                console.log(`\n--- Test: ${name} ---`);
                console.log(`Endpoint: ${method} ${path}`);
                console.log(`Status Code: ${res.statusCode}`);
                console.log(`Response: ${data}`);
                resolve(res.statusCode);
            });
        });

        req.on('error', error => {
            console.error(`\n--- Test: ${name} ---`);
            console.error(`Error connecting to Gateway: ${error.message}`);
            resolve(null);
        });

        if (payloadStr) req.write(payloadStr);
        req.end();
    });
}

async function runTests() {
    console.log("🚀 Starting Comprehensive E2E Gateway Tests...");

    // Test 1: The Spoofing Attack (Should be rejected by Trust Layer)
    await sendRequest("Spoofed Payload Attack (Expect 403)", "/api/ingest", "POST", {
        deviceId: "HACKER_DEVICE_001",
        signature: "INVALID_SPOOF_SIG",
        signature_pqc: "DILITHIUM_5_SIG_MOCK",
        payload: {
            eventId: "fake-event-123",
            aiAnomalyScore: 0.99,
            sensorTier: "T1"
        }
    });

    // Test 2: Valid High-Risk Structural Anomaly
    await sendRequest("Valid Structural Anomaly (Expect 200)", "/api/ingest", "POST", {
        deviceId: "CITIZEN_DEVICE_402",
        signature: "VALID_ECDSA_SIGNATURE_0x8f2a99",
        signature_pqc: "DILITHIUM_5_SIG_0x4b9a912f",
        payload: {
            eventId: "real-event-999",
            structureId: "downtown_bridge_01",
            peakFrequencyHz: 2.38,
            aiAnomalyScore: 0.92,
            sensorTier: "T1",
            hasHardwareAttestation: true,
            mockNearbyDetections: 6
        }
    });

    // Test 3: Federated Learning - Gradient Aggregation
    await sendRequest("Federated Gradient Upload (Expect 200)", "/api/upload-gradients", "POST", {
        deviceId: "CITIZEN_DEVICE_402",
        signature: "VALID_SIG",
        gradients: [0.012, -0.045, 0.003, 0.081]
    });

    // Test 4: Federated Learning - Model Download
    await sendRequest("Federated Model Download (Expect 200)", "/api/download-model", "GET");

    // Test 5: Evacuation Route Simulation
    await sendRequest("Evacuation Route Generator (Expect 200)", "/api/evacuation-routes", "GET");

    // Test 6: Satellite Constellation Tracking
    await sendRequest("NTN Satellite Scan (Expect 200)", "/api/satellite-scan", "POST", {
        lat: 28.6139,
        lon: 77.2090
    });

    // Test 7: Dashboard Command State Feed
    await sendRequest("Dashboard Command State Feed (Expect 200)", "/api/command-state", "GET");

    console.log("\n✅ All Gateway E2E Tests Complete.");
}

runTests();
