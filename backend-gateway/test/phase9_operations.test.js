const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createGatewayApp } = require('../src/server');
const { escalateRiskAlert } = require('../src/alertEscalation');

function requestJson(baseUrl, path, method = 'GET', body = null, headers = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(path, baseUrl);
        const req = http.request(url, {
            method,
            headers: {
                ...(body ? { 'content-type': 'application/json' } : {}),
                ...headers,
            },
        }, (res) => {
            let text = '';
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => {
                resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
            });
        });
        req.on('error', reject);
        if (body) req.end(JSON.stringify(body));
        else req.end();
    });
}

test('health and authenticated metrics expose operational state', async (t) => {
    const ctx = createGatewayApp({
        dbPath: ':memory:',
        readApiToken: 'operations-token',
        corsOrigins: ['http://localhost:3000'],
        simulation: false,
    });
    const httpServer = ctx.server.listen(0, '127.0.0.1');
    await new Promise((resolve) => httpServer.once('listening', resolve));
    t.after(() => ctx.store.close());
    t.after(() => httpServer.close());

    const address = httpServer.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const health = await requestJson(baseUrl, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.databaseReady, true);

    const unauthorized = await requestJson(baseUrl, '/api/metrics');
    assert.equal(unauthorized.status, 401);

    const metrics = await requestJson(baseUrl, '/api/metrics', 'GET', null, {
        Authorization: 'Bearer operations-token',
    });
    assert.equal(metrics.status, 200);
    assert.equal(typeof metrics.body.uptimeSeconds, 'number');
    assert.equal(typeof metrics.body.httpRequestsTotal, 'number');
});

test('alert escalation respects threshold, token, and configured webhook', async (t) => {
    let received = null;
    const webhook = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            received = { authorization: req.headers.authorization, body: JSON.parse(body) };
            res.writeHead(204);
            res.end();
        });
    });
    webhook.listen(0, '127.0.0.1');
    await new Promise((resolve) => webhook.once('listening', resolve));
    t.after(() => webhook.close());

    const address = webhook.address();
    const previousUrl = process.env.ALERT_ESCALATION_WEBHOOK_URL;
    const previousToken = process.env.ALERT_ESCALATION_BEARER_TOKEN;
    const previousMinRisk = process.env.ALERT_ESCALATION_MIN_RISK;
    const previousCooldown = process.env.ALERT_ESCALATION_COOLDOWN_MS;
    t.after(() => {
        if (previousUrl === undefined) delete process.env.ALERT_ESCALATION_WEBHOOK_URL;
        else process.env.ALERT_ESCALATION_WEBHOOK_URL = previousUrl;
        if (previousToken === undefined) delete process.env.ALERT_ESCALATION_BEARER_TOKEN;
        else process.env.ALERT_ESCALATION_BEARER_TOKEN = previousToken;
        if (previousMinRisk === undefined) delete process.env.ALERT_ESCALATION_MIN_RISK;
        else process.env.ALERT_ESCALATION_MIN_RISK = previousMinRisk;
        if (previousCooldown === undefined) delete process.env.ALERT_ESCALATION_COOLDOWN_MS;
        else process.env.ALERT_ESCALATION_COOLDOWN_MS = previousCooldown;
    });

    process.env.ALERT_ESCALATION_WEBHOOK_URL = `http://127.0.0.1:${address.port}/alerts`;
    process.env.ALERT_ESCALATION_BEARER_TOKEN = 'alert-secret';
    process.env.ALERT_ESCALATION_MIN_RISK = '0.85';
    process.env.ALERT_ESCALATION_COOLDOWN_MS = '0';

    const result = await escalateRiskAlert({
        eventId: 'evt-operation-test',
        sensorRef: 'node-test',
        receivedAt: new Date().toISOString(),
        geohash: 'tttttt',
        latitude: 28.6,
        longitude: 77.2,
        finalRiskScore: '0.92',
        twinCorrelation: '0.88',
        structureId: 'bridge-1',
        status: 'CRITICAL',
    });

    assert.equal(result.dispatched, true);
    assert.equal(received.authorization, 'Bearer alert-secret');
    assert.equal(received.body.event.eventId, 'evt-operation-test');
});
