const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

const { createGatewayApp } = require('../src/server');
const { canonicalizeJsonBytes } = require('../src/canonicalJson');
const { ANDROID_ATTESTATION_OID } = require('../src/androidAttestation');
const {
    pointInPolygon,
    resolveStructureByLocation,
    assessDigitalTwin,
    estimateCrowdModalState,
    evaluateTamperHypothesis,
    STRUCTURE_REGISTRY,
} = require('../src/digitalTwin');
const {
    resolveRustBinaryPath,
    analyzeWaveformWithRust,
    solveModalModelWithRust,
} = require('../src/rustTwinBridge');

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
async function enrollDevice(baseUrl, rootKp, deviceId) {
    const { ml_dsa65 } = await import('@noble/post-quantum/ml-dsa.js');
    const pqcKp = ml_dsa65.keygen();
    const pqcPublicKey = Buffer.from(pqcKp.publicKey).toString('base64');

    const chResp = await requestJson(baseUrl, '/api/devices/challenge', 'POST', { deviceId });
    assert.equal(chResp.status, 200);
    const challenge = chResp.body.challenge;

    const now = Date.now();
    const interKp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const leafKp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const rootOfTrust = derSeq([derOctet(crypto.randomBytes(32)), derBool(true), derEnum(0)]);
    const teeEnforced = derSeq([derCtxExplicit(704, rootOfTrust)]);
    const keyDesc = derSeq([
        derInt(4),
        derEnum(2),
        derInt(41),
        derEnum(2),
        derOctet(Buffer.from(challenge, 'utf8')),
        derOctet(Buffer.alloc(0)),
        derSeq([]),
        teeEnforced,
    ]);
    const attExt = derSeq([derOid(ANDROID_ATTESTATION_OID), derOctet(keyDesc)]);
    const notBefore = new Date(now - 60_000);
    const notAfter = new Date(now + 86_400_000);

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
function signAndPost(baseUrl, dev, payload) {
    const cBytes = canonicalizeJsonBytes(payload);
    return requestJson(baseUrl, '/api/ingest', 'POST', {
        deviceId: dev.deviceId,
        signature: crypto.sign('sha256', cBytes, dev.leafKp.privateKey).toString('base64'),
        signature_pqc: Buffer.from(dev.ml_dsa65.sign(cBytes, dev.pqcKp.secretKey)).toString('base64'),
        payload,
    });
}

function makeSineWaveform(freqsAndAmps, sampleRateHz = 50, count = 200) {
    const out = [];
    for (let i = 0; i < count; i++) {
        const t = i / sampleRateHz;
        let v = 0;
        for (const [f, a] of freqsAndAmps) {
            v += a * Math.sin(2 * Math.PI * f * t);
        }
        out.push(Number(v.toFixed(5)));
    }
    return out;
}

test('Geofence polygons resolve known assets accurately and return no_twin (never default) for unknown coordinates', () => {
    assert.equal(resolveStructureByLocation(28.6139, 77.2090), 'downtown_bridge_01');
    assert.equal(resolveStructureByLocation(19.0760, 72.8777), 'residential_tower_7b');

    // Unknown locations outside every polygon must return null / no_twin, NEVER downtown_bridge_01
    assert.equal(resolveStructureByLocation(12.9716, 77.5946), null);
    assert.equal(resolveStructureByLocation(28.6500, 77.2500), null);

    const unknownAssess = assessDigitalTwin({
        eventId: 'evt_unknown_loc',
        latitude: 12.9716,
        longitude: 77.5946,
        structureId: 'downtown_bridge_01', // spoofed hint must NOT override polygon check
        peakFrequencyHz: 2.4,
    });
    assert.equal(unknownAssess.status, 'no_twin');
    assert.equal(unknownAssess.structureId, null);
    assert.equal(unknownAssess.twinCorrelation, null);

    // Non-convex ring sanity check
    const lShape = [[0, 0], [0, 10], [4, 10], [4, 4], [10, 4], [10, 0]];
    assert.equal(pointInPolygon(2, 2, lShape), true);
    assert.equal(pointInPolygon(7, 7, lShape), false);
});

test('Missing frequency never uses Math.random() and Rust FFT/modal engine resolves frequencies & stiffness loss', () => {
    const a = assessDigitalTwin({
        eventId: 'evt_no_freq_1',
        latitude: 28.6139,
        longitude: 77.2090,
        aiAnomalyScore: 0.7,
    });
    const b = assessDigitalTwin({
        eventId: 'evt_no_freq_2',
        latitude: 28.6139,
        longitude: 77.2090,
        aiAnomalyScore: 0.7,
    });
    assert.equal(a.status, 'no_measured_frequency');
    assert.equal(a.twinCorrelation, null);
    assert.equal(b.twinCorrelation, null);

    // Compiled Rust binary must exist and drive PSD & modal model
    assert.ok(resolveRustBinaryPath(), 'Expected compiled twin_service release/debug binary');

    const wave24 = makeSineWaveform([[2.4, 1.0]], 50, 200);
    const psd = analyzeWaveformWithRust({
        samples: wave24,
        sampleRateHz: 50,
        minHz: 0.3,
        maxHz: 20,
        baselineFreqHz: 2.4,
    });
    assert.equal(psd.engine, 'rustfft-6.1');
    assert.ok(Math.abs(psd.peakFrequencyHz - 2.4) < 0.08, `Expected ~2.40 Hz, got ${psd.peakFrequencyHz}`);
    assert.ok(psd.spectralConcentration > 0.85);

    const modal = solveModalModelWithRust({
        modelType: 'shear_building',
        baselineFreqHz: 1.5,
        stories: 5,
        estimatedFreqHz: 1.2, // ratio 0.8 -> stiffness loss = 1 - 0.64 = 0.36
    });
    assert.equal(modal.engine, 'rust-modal-solver');
    assert.equal(modal.modalFrequenciesHz.length, 5);
    assert.ok(Math.abs(modal.stiffnessLossRatio - 0.36) < 1e-4);
});

test('Crowd-sourced OMA estimates dominant frequency and tracks stiffness loss drop from baseline', () => {
    const bridge = STRUCTURE_REGISTRY.find((s) => s.id === 'downtown_bridge_01');
    assert.ok(bridge);

    const windowDamaged = [
        { ecPublicKeySha256: 'devA', exactLat: 28.6138, exactLon: 77.2089, peakFrequencyHz: 1.90, deviceTrust: 0.95 },
        { ecPublicKeySha256: 'devB', exactLat: 28.6140, exactLon: 77.2091, peakFrequencyHz: 1.94, deviceTrust: 0.95 },
        { ecPublicKeySha256: 'devC', exactLat: 28.6141, exactLon: 77.2092, peakFrequencyHz: 1.92, deviceTrust: 0.95 },
    ];
    const oma = estimateCrowdModalState(bridge, windowDamaged);
    assert.equal(oma.contributingDevices, 3);
    assert.ok(Math.abs(oma.estimatedModalFreqHz - 1.92) <= 0.03);
    // f_0 = 2.40, f_est = 1.92 => 1 - (1.92/2.4)^2 = 36% stiffness loss
    assert.ok(oma.stiffnessLossPct >= 34 && oma.stiffnessLossPct <= 38, `Unexpected lossPct ${oma.stiffnessLossPct}`);
    assert.equal(oma.healthState, 'significant_stiffness_loss');
});

test('Hypothesis test does NOT flag 0.8 Hz natural earthquake as tamper, while flagging 12.8 Hz injection & cross-device conflict', () => {
    const bridge = STRUCTURE_REGISTRY.find((s) => s.id === 'downtown_bridge_01');

    // Case 1: Broadband / multi-component 0.8 Hz natural earthquake (Defect #3 fix)
    const quakeWave = makeSineWaveform(
        [
            [0.8, 1.0],
            [1.45, 0.75],
            [2.15, 0.55],
        ],
        50,
        200
    );
    const quakeAssess = assessDigitalTwin({
        eventId: 'evt_natural_quake_08hz',
        latitude: 28.6139,
        longitude: 77.2090,
        aiAnomalyScore: 0.89,
        waveformSample: quakeWave,
        sampleRateHz: 50,
        timestamp: Date.now(),
    });
    assert.equal(quakeAssess.tamperDetected, false, `0.8 Hz quake must NEVER be flagged as tamper: ${quakeAssess.tamperReason}`);
    assert.equal(quakeAssess.classification, 'natural_seismic_off_resonance');
    assert.ok(quakeAssess.twinCorrelation >= 0.45);

    // Case 2: 12.8 Hz out-of-band narrowband harmonic cyber-physical tamper
    const tamperWave = makeSineWaveform([[12.8, 1.0]], 50, 200);
    const tamperAssess = assessDigitalTwin({
        eventId: 'evt_scada_tamper_128hz',
        latitude: 28.6139,
        longitude: 77.2090,
        aiAnomalyScore: 0.91,
        waveformSample: tamperWave,
        sampleRateHz: 50,
        timestamp: Date.now(),
    });
    assert.equal(tamperAssess.tamperDetected, true);
    assert.equal(tamperAssess.classification, 'cyber_physical_tamper');
    assert.ok(tamperAssess.twinCorrelation < 0.3);

    // Case 3: Cross-device conflict — 3 peers report ~2.38 Hz bridge resonance, 1 compromised sensor reports 6.2 Hz
    const conflictHyp = evaluateTamperHypothesis({
        peakFrequencyHz: 6.2,
        spectralConcentration: 0.82,
        spectralEntropy: 0.25,
        structure: bridge,
        peerFrequenciesHz: [2.36, 2.39, 2.41],
    });
    assert.equal(conflictHyp.tamperDetected, true);
    assert.match(conflictHyp.reason, /Cross-device spectral conflict/i);
});

test('End-to-end /api/ingest persists Rust-verified twinAssessment, stiffness shift, no_twin, and tamper verdicts', async () => {
    const rootKp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const rootPem = (() => {
        const spkiDer = rootKp.publicKey.export({ type: 'spki', format: 'der' });
        const algId = derSeq([derOid('1.2.840.10045.4.3.2')]);
        const tbs = derSeq([
            derNode([0xa0], derInt(2)),
            derInt(1),
            algId,
            derName('Root'),
            derSeq([derUtcTime(new Date(Date.now() - 60_000)), derUtcTime(new Date(Date.now() + 86_400_000))]),
            derName('Root'),
            spkiDer,
            derNode([0xa3], derSeq([derSeq([derOid('2.5.29.19'), derBool(true), derOctet(derSeq([derBool(true)]))])])),
        ]);
        const sig = crypto.sign('sha256', tbs, rootKp.privateKey);
        return `-----BEGIN CERTIFICATE-----\n${derSeq([tbs, algId, derBitString(sig)]).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----`;
    })();

    const { server, store } = createGatewayApp({
        dbPath: ':memory:',
        readApiToken: 'phase5-token',
        trustedRootPems: [rootPem],
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
        const d1 = await enrollDevice(baseUrl, rootKp, 'dev-twin-01');
        const d2 = await enrollDevice(baseUrl, rootKp, 'dev-twin-02');
        const now = Date.now();

        // 1. Two phones on Downtown Bridge submit 2.05 Hz waveform (softening vs 2.40 Hz baseline)
        const softenedWave = makeSineWaveform([[2.05, 1.0]], 50, 200);
        const r1 = await signAndPost(baseUrl, d1, {
            eventId: 'evt_p5_bridge_01',
            timestamp: now,
            latitude: 28.6139,
            longitude: 77.2090,
            aiAnomalyScore: 0.85,
            waveformSample: softenedWave,
            sampleRateHz: 50,
        });
        assert.equal(r1.status, 200);
        assert.equal(r1.body.serverDerived.twinAssessment.structureId, 'downtown_bridge_01');
        assert.equal(r1.body.serverDerived.twinAssessment.spectralEngine, 'rustfft-6.1');
        assert.equal(r1.body.serverDerived.twinAssessment.tamperDetected, false);

        const r2 = await signAndPost(baseUrl, d2, {
            eventId: 'evt_p5_bridge_02',
            timestamp: now + 500,
            latitude: 28.6140,
            longitude: 77.2091,
            aiAnomalyScore: 0.88,
            waveformSample: softenedWave,
            sampleRateHz: 50,
        });
        assert.equal(r2.status, 200);
        assert.equal(r2.body.serverDerived.twinAssessment.crowdOma.contributingDevices, 2);
        assert.ok(r2.body.serverDerived.twinAssessment.stiffnessLossPct > 20);

        // 2. Unknown coordinates outside registered geofences => no_twin
        const rUnknown = await signAndPost(baseUrl, d1, {
            eventId: 'evt_p5_unknown_01',
            timestamp: now + 1500,
            latitude: 12.9716,
            longitude: 77.5946,
            aiAnomalyScore: 0.72,
            peakFrequencyHz: 2.4,
        });
        assert.equal(rUnknown.status, 200);
        assert.equal(rUnknown.body.serverDerived.twinAssessment.status, 'no_twin');
        assert.equal(rUnknown.body.serverDerived.twinAssessment.structureId, null);

        // 3. Check command state projection has no fabricated twin on empty assets & real OMA stiffness on bridge
        const cmd = await requestJson(baseUrl, '/api/command-state', 'GET', null, {
            Authorization: 'Bearer phase5-token',
        });
        assert.equal(cmd.status, 200);
        const bridgeCmd = cmd.body.structures.find((s) => s.id === 'downtown_bridge_01');
        const towerCmd = cmd.body.structures.find((s) => s.id === 'residential_tower_7b');
        assert.equal(bridgeCmd.verifiedSensorCount, 2);
        assert.ok(bridgeCmd.stiffnessLossPct > 20);
        assert.equal(towerCmd.twinConfidence, null);
        assert.equal(towerCmd.twinStatus, 'no_telemetry');
    } finally {
        store.close();
        server.close();
    }
});
