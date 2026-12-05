const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

const { createGatewayApp } = require('../src/server');
const { canonicalizeJsonBytes } = require('../src/canonicalJson');
const { ANDROID_ATTESTATION_OID } = require('../src/androidAttestation');
const { computeConsensus } = require('../src/consensusEngine');
const { runAttackSweep } = require('../src/consensusThreatModel');

// Reuse compact X.509 attestation builder for end-to-end gateway consensus tests
function derLen(len) {
    if (len < 0x80) return Buffer.from([len]);
    const bytes = [];
    let n = len;
    while (n > 0) {
        bytes.unshift(n & 0xff);
        n >>= 8;
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derNode(tagBytes, content) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.concat(content);
    return Buffer.concat([Buffer.from(tagBytes), derLen(buf.length), buf]);
}
function derInt(num) {
    if (num === 0) return derNode([0x02], Buffer.from([0x00]));
    const bytes = [];
    let n = num;
    while (n > 0) {
        bytes.unshift(n & 0xff);
        n >>= 8;
    }
    if (bytes[0] & 0x80) bytes.unshift(0x00);
    return derNode([0x02], Buffer.from(bytes));
}
function derEnum(num) { return derNode([0x0a], Buffer.from([num])); }
function derBool(val) { return derNode([0x01], Buffer.from([val ? 0xff : 0x00])); }
function derOctet(buf) { return derNode([0x04], buf); }
function derSeq(items) { return derNode([0x30], items); }
function derSet(items) { return derNode([0x31], items); }
function derBitString(buf) { return derNode([0x03], Buffer.concat([Buffer.from([0x00]), buf])); }
function derUtcTime(date) {
    const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
    const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(date.getUTCDate()).padStart(2, '0');
    const hh = String(date.getUTCHours()).padStart(2, '0');
    const mi = String(date.getUTCMinutes()).padStart(2, '0');
    const ss = String(date.getUTCSeconds()).padStart(2, '0');
    return derNode([0x17], Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}
function derOid(oidStr) {
    const parts = oidStr.split('.').map(Number);
    const out = [parts[0] * 40 + parts[1]];
    for (let i = 2; i < parts.length; i++) {
        let val = parts[i];
        const stack = [val & 0x7f];
        val >>= 7;
        while (val > 0) {
            stack.unshift((val & 0x7f) | 0x80);
            val >>= 7;
        }
        out.push(...stack);
    }
    return derNode([0x06], Buffer.from(out));
}
function derUtf8(str) { return derNode([0x0c], Buffer.from(str, 'utf8')); }
function derName(cn) { return derSeq([derSet([derSeq([derOid('2.5.4.3'), derUtf8(cn)])])]); }
function derCtxExplicit(tagNum, inner) {
    if (tagNum < 31) return derNode([0xa0 | tagNum], inner);
    const bytes = [];
    let n = tagNum;
    bytes.unshift(n & 0x7f);
    n >>= 7;
    while (n > 0) {
        bytes.unshift((n & 0x7f) | 0x80);
        n >>= 7;
    }
    return derNode([0xbf, ...bytes], inner);
}

function signX509({ serial, subjectCn, issuerCn, subjectPublicKey, issuerPrivateKey, isCa, notBefore, notAfter, extraExtensions = [] }) {
    const spkiDer = subjectPublicKey.export({ type: 'spki', format: 'der' });
    const algId = derSeq([derOid('1.2.840.10045.4.3.2')]);
    const exts = [
        derSeq([derOid('2.5.29.19'), derBool(true), derOctet(derSeq(isCa ? [derBool(true)] : []))]),
        ...extraExtensions,
    ];
    const tbs = derSeq([
        derNode([0xa0], derInt(2)),
        derInt(serial),
        algId,
        derName(issuerCn),
        derSeq([derUtcTime(notBefore), derUtcTime(notAfter)]),
        derName(subjectCn),
        spkiDer,
        derNode([0xa3], derSeq(exts)),
    ]);
    const sig = crypto.sign('sha256', tbs, issuerPrivateKey);
    const certDer = derSeq([tbs, algId, derBitString(sig)]);
    return `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----`;
}

function requestJson(baseUrl, reqPath, method = 'GET', body = null, headers = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(reqPath, baseUrl);
        const bodyStr = body === null ? null : JSON.stringify(body);
        const req = http.request(
            {
                hostname: url.hostname,
                port: url.port,
                path: url.pathname + url.search,
                method,
                headers: {
                    ...(bodyStr ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) } : {}),
                    ...headers,
                },
            },
            (res) => {
                let raw = '';
                res.on('data', (c) => (raw += c));
                res.on('end', () => resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null }));
            }
        );
        req.on('error', reject);
        if (bodyStr) req.write(bodyStr);
        req.end();
    });
}

async function enrollWithKey(baseUrl, rootKp, deviceId, existingLeafKp = null) {
    const { ml_dsa65 } = await import('@noble/post-quantum/ml-dsa.js');
    const pqcKp = ml_dsa65.keygen();
    const pqcPublicKey = Buffer.from(pqcKp.publicKey).toString('base64');

    const chResp = await requestJson(baseUrl, '/api/devices/challenge', 'POST', { deviceId });
    assert.equal(chResp.status, 200);
    const challenge = chResp.body.challenge;

    const now = Date.now();
    const interKp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const leafKp = existingLeafKp || crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const notBefore = new Date(now - 60_000);
    const notAfter = new Date(now + 86_400_000);

    const rootOfTrust = derSeq([derOctet(crypto.randomBytes(32)), derBool(true), derEnum(0)]);
    const teeEnforced = derSeq([derCtxExplicit(704, rootOfTrust)]);
    const keyDesc = derSeq([
        derInt(4),
        derEnum(2), // StrongBox
        derInt(41),
        derEnum(2),
        derOctet(Buffer.from(challenge, 'utf8')),
        derOctet(Buffer.alloc(0)),
        derSeq([]),
        teeEnforced,
    ]);
    const attExt = derSeq([derOid(ANDROID_ATTESTATION_OID), derOctet(keyDesc)]);

    const rootPem = signX509({
        serial: 1, subjectCn: 'Root', issuerCn: 'Root',
        subjectPublicKey: rootKp.publicKey, issuerPrivateKey: rootKp.privateKey,
        isCa: true, notBefore, notAfter,
    });
    const interPem = signX509({
        serial: 2, subjectCn: 'Inter', issuerCn: 'Root',
        subjectPublicKey: interKp.publicKey, issuerPrivateKey: rootKp.privateKey,
        isCa: true, notBefore, notAfter,
    });
    const leafPem = signX509({
        serial: 3, subjectCn: 'Leaf', issuerCn: 'Inter',
        subjectPublicKey: leafKp.publicKey, issuerPrivateKey: interKp.privateKey,
        isCa: false, notBefore, notAfter, extraExtensions: [attExt],
    });

    const bindingBytes = canonicalizeJsonBytes({ action: 'enroll', challenge, deviceId, pqcPublicKey });
    const enrollResp = await requestJson(baseUrl, '/api/devices/enroll', 'POST', {
        deviceId,
        challenge,
        certificateChain: [leafPem, interPem, rootPem],
        pqcPublicKey,
        bindingSignatureEc: crypto.sign('sha256', bindingBytes, leafKp.privateKey).toString('base64'),
        bindingSignaturePqc: Buffer.from(ml_dsa65.sign(bindingBytes, pqcKp.secretKey)).toString('base64'),
    });
    assert.equal(enrollResp.status, 201);
    return { deviceId, leafKp, pqcKp, ml_dsa65 };
}

async function ingestSigned(baseUrl, dev, payload) {
    const cBytes = canonicalizeJsonBytes(payload);
    return requestJson(baseUrl, '/api/ingest', 'POST', {
        deviceId: dev.deviceId,
        signature: crypto.sign('sha256', cBytes, dev.leafKp.privateKey).toString('base64'),
        signature_pqc: Buffer.from(dev.ml_dsa65.sign(cBytes, dev.pqcKp.secretKey)).toString('base64'),
        payload,
    });
}

test('End-to-end multi-device consensus boosts confidence, shrinks uncertainty, and enforces attested hardware uniqueness', async () => {
    const rootKp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const now = Date.now();
    const rootPem = signX509({
        serial: 1, subjectCn: 'Root', issuerCn: 'Root',
        subjectPublicKey: rootKp.publicKey, issuerPrivateKey: rootKp.privateKey,
        isCa: true, notBefore: new Date(now - 60_000), notAfter: new Date(now + 86_400_000),
    });
    const { server, store } = createGatewayApp({
        dbPath: ':memory:',
        readApiToken: 'consensus-read-token',
        trustedRootPems: [rootPem],
        nowFn: () => now,
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
        // Enroll 4 distinct attested devices spread across ~2 km (distinct micro-cells)
        // with physically consistent P-wave arrivals (~5.5 km/s from SW)
        const coords = [
            { lat: 28.610, lon: 77.205, dtMs: 0 },
            { lat: 28.615, lon: 77.210, dtMs: 140 },
            { lat: 28.620, lon: 77.214, dtMs: 280 },
            { lat: 28.624, lon: 77.219, dtMs: 410 },
        ];

        const results = [];
        for (let i = 0; i < coords.length; i++) {
            const dev = await enrollWithKey(baseUrl, rootKp, `did:sih26223:ep1:000000000000000${i + 1}`);
            const res = await ingestSigned(baseUrl, dev, {
                eventId: `evt-quake-${i + 1}-000`,
                timestamp: now - 1000 + coords[i].dtMs,
                latitude: coords[i].lat,
                longitude: coords[i].lon,
                aiAnomalyScore: 0.90,
                peakFrequencyHz: 2.38,
                locationContext: { cellIds: ['tower-delhi-central-01'] },
            });
            assert.equal(res.status, 200);
            results.push(res.body.serverDerived.consensus);
        }

        // Confidence increases and epistemic uncertainty decreases as distinct attested devices corroborate
        assert.equal(results[0].distinctAttestedDevices, 1);
        assert.equal(results[3].distinctAttestedDevices, 4);
        assert.equal(results[3].distinctCells, 4);
        assert.ok(results[3].confidence > results[0].confidence);
        assert.ok(results[3].confidence > 0.70, `Expected high confidence > 0.70, got ${results[3].confidence}`);
        assert.ok(results[3].uncertainty < results[0].uncertainty);
        assert.equal(results[3].polStatus, 'CORROBORATED');
        assert.equal(results[3].pWave.pWaveConsistent, true);

        // Sybil uniqueness test: re-enroll SAME hardware EC key under a second pseudonym
        const sharedKeyDev = await enrollWithKey(baseUrl, rootKp, 'did:sih26223:ep1:aaaaaaaaaaaaaaaa');
        const sybilRes1 = await ingestSigned(baseUrl, sharedKeyDev, {
            eventId: 'evt-sybil-key-01',
            timestamp: now - 500,
            latitude: 28.6155,
            longitude: 77.2105,
            aiAnomalyScore: 0.95,
        });
        assert.equal(sybilRes1.status, 200);
        assert.equal(sybilRes1.body.serverDerived.consensus.distinctAttestedDevices, 5);

        const secondPseudonymSameKey = await enrollWithKey(
            baseUrl,
            rootKp,
            'did:sih26223:ep1:bbbbbbbbbbbbbbbb',
            sharedKeyDev.leafKp
        );
        const sybilRes2 = await ingestSigned(baseUrl, secondPseudonymSameKey, {
            eventId: 'evt-sybil-key-02',
            timestamp: now - 450,
            latitude: 28.6156,
            longitude: 77.2106,
            aiAnomalyScore: 0.95,
        });
        assert.equal(sybilRes2.status, 200);
        // Distinct attested device count must NOT increase to 6!
        assert.equal(sybilRes2.body.serverDerived.consensus.distinctAttestedDevices, 5);

        // Command state correlations populated with coarsened links (no raw deviceId)
        const stateResp = await requestJson(baseUrl, '/api/command-state', 'GET', null, {
            Authorization: 'Bearer consensus-read-token',
        });
        assert.equal(stateResp.status, 200);
        assert.ok(stateResp.body.correlations.length > 0);
        assert.equal('deviceId' in stateResp.body.events[0], false);
    } finally {
        await new Promise((r) => server.close(r));
        store.close();
    }
});

test('Consensus enforces per-cell cap, detects GPS spoofing RF contradictions & impossible travel, and rejects unphysical P-wave arrivals', () => {
    const baseTs = 1_750_000_000_000;

    // 1. Per-cell Sybil cap: 10 distinct keys in ONE micro-cell cannot exceed maxCellWeight (1.8)
    const sameCellEvents = Array.from({ length: 10 }, (_, i) => ({
        eventId: `cell-sybil-${i}`,
        deviceId: `dev-${i}`,
        sensorRef: `node-${i}`,
        ecPublicKeySha256: `key-${i}`,
        hardwareTier: 'T1',
        deviceTrust: 1.0,
        timestampMs: baseTs + i * 20,
        exactLat: 28.6139 + i * 1e-6,
        exactLon: 77.209 + i * 1e-6,
        coarseLat: 28.61,
        coarseLon: 77.21,
        aiAnomalyScore: 0.99,
        locationContext: null,
    }));
    const cellCapRes = computeConsensus(sameCellEvents[0], sameCellEvents);
    assert.equal(cellCapRes.distinctAttestedDevices, 10);
    assert.equal(cellCapRes.distinctCells, 1);
    assert.ok(cellCapRes.effectiveSampleSize <= 1.8001, `Cell cap violated: ${cellCapRes.effectiveSampleSize}`);
    assert.ok(cellCapRes.confidence < 0.55, `Single-cell Sybil cluster overconfident: ${cellCapRes.confidence}`);

    // 2. GPS spoofing RF contradiction: two devices 4 km apart reporting the exact same Wi-Fi BSSID
    const spoofA = {
        eventId: 'spoof-a',
        deviceId: 'dev-a',
        sensorRef: 'node-a',
        ecPublicKeySha256: 'key-a',
        hardwareTier: 'T1',
        deviceTrust: 1.0,
        timestampMs: baseTs,
        exactLat: 28.610,
        exactLon: 77.200,
        coarseLat: 28.61,
        coarseLon: 77.20,
        aiAnomalyScore: 0.95,
        locationContext: { wifiBssids: ['aabbccddeeff00112233445566778899'] },
    };
    const spoofB = {
        ...spoofA,
        eventId: 'spoof-b',
        deviceId: 'dev-b',
        sensorRef: 'node-b',
        ecPublicKeySha256: 'key-b',
        exactLat: 28.645, // ~3.9 km away!
        exactLon: 77.200,
    };
    const polContra = computeConsensus(spoofA, [spoofA, spoofB]);
    assert.equal(polContra.polStatus, 'CONTRADICTION');
    assert.equal(polContra.gpsSpoofsDetected, 2);
    assert.ok(polContra.effectiveSampleSize < 0.3);

    // 3. Impossible travel velocity (>340 m/s) for the same attested key
    const prevSameKey = {
        eventId: 'prev-evt',
        timestampMs: baseTs - 2000,
        exactLat: 28.500, // ~12 km south 2 seconds earlier -> 6000 m/s!
        exactLon: 77.200,
    };
    const teleportRes = computeConsensus(spoofA, [spoofA], prevSameKey);
    assert.equal(teleportRes.polStatus, 'CONTRADICTION');
    assert.equal(teleportRes.gpsSpoofsDetected, 1);

    // 4. Unphysical P-wave arrival ordering: 1.5 km apart with 15 s arrival gap (v_app = 0.1 km/s << 2.0 km/s)
    const slowWave = [
        { ...spoofA, eventId: 'w-1', ecPublicKeySha256: 'wk-1', locationContext: null, timestampMs: baseTs, exactLat: 28.610, exactLon: 77.200 },
        { ...spoofA, eventId: 'w-2', ecPublicKeySha256: 'wk-2', locationContext: null, timestampMs: baseTs + 15_000, exactLat: 28.623, exactLon: 77.200 },
        { ...spoofA, eventId: 'w-3', ecPublicKeySha256: 'wk-3', locationContext: null, timestampMs: baseTs + 200, exactLat: 28.623, exactLon: 77.215 },
    ];
    const pWaveBad = computeConsensus(slowWave[0], slowWave);
    assert.equal(pWaveBad.pWave.pWaveChecked, true);
    assert.equal(pWaveBad.pWave.pWaveConsistent, false);
    assert.equal(pWaveBad.pWave.pWaveFactor, 0.35);
    assert.ok(pWaveBad.confidence < 0.3);
});

test('Attacker threat model sweep resists Sybil bursts, GPS spoofing, unphysical bursts, and replays while detecting real earthquakes', () => {
    const sweep = runAttackSweep({
        totalDevices: 16,
        maliciousFractions: [0.1, 0.25, 0.4],
        trialsPerPoint: 5,
        triggerThreshold: 0.65,
    });

    for (const mode of ['coordinated_burst_same_cell', 'gps_spoofing', 'unphysical_wave_burst', 'replay_storm']) {
        for (const point of sweep[mode]) {
            assert.equal(
                point.falseTriggerRate,
                0,
                `Expected 0 false triggers for ${mode} at f=${point.maliciousFraction}, maxConf=${point.maxConfidence}`
            );
        }
    }

    for (const point of sweep.honest_earthquake) {
        assert.equal(
            point.trueDetectionRate,
            1,
            `Expected 100% detection on honest earthquake at f=${point.maliciousFraction}, minConf=${point.minConfidence}`
        );
    }
});
