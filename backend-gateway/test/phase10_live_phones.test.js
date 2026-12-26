const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createGatewayApp } = require('../src/server');

async function requestJson(server, method, path, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const addr = server.address();
        const payload = body ? JSON.stringify(body) : null;
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port: addr.port,
                path,
                method,
                headers: {
                    ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
                    ...headers,
                },
            },
            (res) => {
                let raw = '';
                res.on('data', (c) => (raw += c));
                res.on('end', () => {
                    try {
                        resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : {} });
                    } catch {
                        resolve({ status: res.statusCode, body: raw });
                    }
                });
            }
        );
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

test('Multi-phone live telemetry, GPS trails, command state, and two-way commands work end-to-end', async () => {
    const { server, store } = createGatewayApp({
        dbPath: ':memory:',
        readApiToken: 'test-read-token',
        allowDevAttestation: true,
        corsAllowLan: true,
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
        // Phone 1 moves across 2 coordinates
        const p1A = await requestJson(server, 'POST', '/api/telemetry/heartbeat', {
            deviceId: 'phone_pixel_9a_01',
            deviceLabel: 'Pixel 9a (Field-1)',
            deviceModel: 'Google Pixel 9a',
            sourceType: 'android',
            timestamp: Date.now(),
            latitude: 28.6139,
            longitude: 77.209,
            accuracyM: 6.5,
            speedMps: 1.4,
            batteryPct: 88,
            isSensing: true,
            accelX: 0.12,
            accelY: -0.05,
            accelZ: 9.81,
            accelMag: 9.82,
            peakFrequencyHz: 2.35,
            staLtaRatio: 1.15,
            audioDb: 42,
            aiAnomalyScore: 0.12,
            peersCount: 3,
        });
        assert.equal(p1A.status, 200);
        assert.equal(p1A.body.ok, true);
        assert.ok(p1A.body.sensorRef.startsWith('node-'));

        const p1B = await requestJson(server, 'POST', '/api/telemetry/heartbeat', {
            deviceId: 'phone_pixel_9a_01',
            deviceLabel: 'Pixel 9a (Field-1)',
            deviceModel: 'Google Pixel 9a',
            sourceType: 'android',
            timestamp: Date.now() + 2000,
            latitude: 28.6146,
            longitude: 77.2101,
            speedMps: 1.9,
            batteryPct: 87,
            isSensing: true,
            accelMag: 14.2,
            peakFrequencyHz: 2.4,
            staLtaRatio: 4.8,
            aiAnomalyScore: 0.89,
            peersCount: 4,
        });
        assert.equal(p1B.status, 200);
        assert.equal(p1B.body.status, 'CRITICAL');

        // Phone 2 connects from another location
        const p2 = await requestJson(server, 'POST', '/api/telemetry/heartbeat', {
            deviceId: 'phone_galaxy_s24_02',
            deviceLabel: 'Galaxy S24 (Field-2)',
            deviceModel: 'Samsung Galaxy S24',
            sourceType: 'web-mobile',
            timestamp: Date.now() + 2500,
            latitude: 28.6152,
            longitude: 77.2078,
            speedMps: 0.4,
            batteryPct: 64,
            isSensing: true,
            accelMag: 9.8,
            peakFrequencyHz: 1.1,
            staLtaRatio: 1.0,
            aiAnomalyScore: 0.08,
            peersCount: 2,
        });
        assert.equal(p2.status, 200);

        // Fetch command state and verify both phones & trail for Phone 1
        const stateRes = await requestJson(
            server,
            'GET',
            '/api/command-state',
            null,
            { Authorization: 'Bearer test-read-token' }
        );
        assert.equal(stateRes.status, 200);
        assert.equal(stateRes.body.phones.length, 2);
        const ref1 = p1A.body.sensorRef;
        assert.equal(stateRes.body.trails[ref1].length, 2);
        assert.equal(stateRes.body.stats.phoneCount, 2);

        // Queue command to Phone 1 and confirm delivery on next heartbeat
        const cmdRes = await requestJson(
            server,
            'POST',
            `/api/phones/${ref1}/command`,
            { commandType: 'EVACUATE', payload: { message: 'Move north 200m' } },
            { Authorization: 'Bearer test-read-token' }
        );
        assert.equal(cmdRes.status, 201);

        const p1C = await requestJson(server, 'POST', '/api/telemetry/heartbeat', {
            deviceId: 'phone_pixel_9a_01',
            sessionId: 'sess-pixel-9a-test',
            timestamp: Date.now() + 4000,
            latitude: 28.6148,
            longitude: 77.2105,
        });
        assert.equal(p1C.status, 200);
        assert.equal(p1C.body.commands.length, 1);
        assert.equal(p1C.body.commands[0].commandType, 'EVACUATE');

        // Verify Fleet Summary distinguishes Registered Users, Active Sessions, Connected Devices, Alerts & Server Health
        const summaryRes = await requestJson(
            server,
            'GET',
            '/api/fleet/summary',
            null,
            { Authorization: 'Bearer test-read-token' }
        );
        assert.equal(summaryRes.status, 200);
        assert.ok(summaryRes.body.registeredUsers >= 2);
        assert.ok(summaryRes.body.activeSessions >= 2);
        assert.equal(summaryRes.body.connectedDevices, 2);
        assert.ok(summaryRes.body.activeAlerts >= 1);
        assert.equal(summaryRes.body.serverHealth.status, 'ok');

        // Verify Device filtering + privacy coarsening + viewport bbox
        const devicesRes = await requestJson(
            server,
            'GET',
            '/api/fleet/devices?status=NORMAL&coarsen=true&minLat=28.6&maxLat=28.7&minLon=77.1&maxLon=77.3',
            null,
            { Authorization: 'Bearer test-read-token' }
        );
        assert.equal(devicesRes.status, 200);
        assert.ok(devicesRes.body.count >= 1);
        assert.ok(devicesRes.body.devices[0].geohash.length >= 4);

        // Verify Alerts + Acknowledge
        const alertsRes = await requestJson(server, 'GET', '/api/alerts?unacknowledged=true', null, {
            Authorization: 'Bearer test-read-token',
        });
        assert.equal(alertsRes.status, 200);
        assert.ok(alertsRes.body.alerts.length >= 1);
        const firstAlertId = alertsRes.body.alerts[0].alertId;
        const ackRes = await requestJson(server, 'POST', `/api/alerts/${firstAlertId}/ack`, {}, {
            Authorization: 'Bearer test-read-token',
        });
        assert.equal(ackRes.status, 200);
        assert.equal(ackRes.body.acknowledged, true);

        // Verify Session End
        const endRes = await requestJson(server, 'POST', '/api/sessions/end', { sessionId: 'sess-pixel-9a-test' });
        assert.equal(endRes.status, 200);
        assert.equal(endRes.body.ended, true);

        // Verify 1M-scale regional cluster simulation + clear
        const simRes = await requestJson(
            server,
            'POST',
            '/api/fleet/simulate-scale',
            { action: 'enable' },
            { Authorization: 'Bearer test-read-token' }
        );
        assert.equal(simRes.status, 200);
        assert.ok(simRes.body.fleetSummary.registeredUsers > 1_000_000);
        assert.ok(simRes.body.clusters.length >= 9);

        const clearRes = await requestJson(
            server,
            'POST',
            '/api/fleet/simulate-scale',
            { action: 'clear' },
            { Authorization: 'Bearer test-read-token' }
        );
        assert.equal(clearRes.status, 200);
        assert.equal(clearRes.body.fleetSummary.simulatedUsers, 0);
    } finally {
        store.close();
        server.close();
    }
});
