const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

const { createGatewayApp } = require('../src/server');
const { canonicalizeJsonBytes } = require('../src/canonicalJson');
const { ANDROID_ATTESTATION_OID } = require('../src/androidAttestation');
const { computeContributionReward, runIncentiveGamingAnalysis } = require('../src/incentiveEngine');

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

test('Quality-weighted incentive formula rewards confirmed multi-cell contributors, pays 0 for solo alarms, and slashes tampering', () => {
    const confirmedT1 = computeContributionReward({
        device: { hardwareTier: 'T1' },
        payload: { aiAnomalyScore: 0.9, peakFrequencyHz: 2.38 },
        consensus: { effectiveSampleSize: 3.5, distinctCells: 3, confidence: 0.85, polStatus: 'OK', pWave: { pWaveStatus: 'CONSISTENT' } },
        twinAssessment: { status: 'twin_verified', spectralEngine: 'rustfft-6.1', twinCorrelation: 0.95, tamperDetected: false },
        deviceEpochCount: 0,
        cellEventContributors: 1,
    });
    assert.ok(confirmedT1.eligible && confirmedT1.rewardAtr > 6.0);

    const soloFake = computeContributionReward({
        device: { hardwareTier: 'T1' },
        payload: { aiAnomalyScore: 0.99, peakFrequencyHz: 2.4 },
        consensus: { effectiveSampleSize: 1.0, distinctCells: 1, confidence: 0.2, polStatus: 'UNVERIFIED' },
        twinAssessment: { status: 'twin_verified', spectralEngine: 'rustfft-6.1', twinCorrelation: 0.92, tamperDetected: false },
    });
    assert.equal(soloFake.rewardAtr, 0);
    assert.equal(soloFake.eligible, false);

    const tamper = computeContributionReward({
        device: { hardwareTier: 'T1' },
        payload: { aiAnomalyScore: 0.95, peakFrequencyHz: 12.8 },
        consensus: { effectiveSampleSize: 3.0, distinctCells: 2, confidence: 0.8 },
        twinAssessment: { status: 'twin_verified', tamperDetected: true, tamperReason: 'Out-of-band 12.8 Hz injection' },
    });
    assert.equal(tamper.rewardAtr, 0);
    assert.ok(tamper.penaltyAtr >= 15);
    assert.ok(tamper.netAtr < 0);
});

test('Game-theoretic spoofing & collusion simulation proves all attacker strategies are unprofitable', () => {
    const sim = runIncentiveGamingAnalysis();
    assert.equal(sim.simulation, true);
    assert.equal(sim.allAttacksUnprofitable, true);

    const honest = sim.scenarios.find((s) => s.strategy === 'honest_attested_contributor');
    assert.ok(honest && honest.netProfitAtr > 0, `Honest contributor must earn positive net profit, got ${honest?.netProfitAtr}`);

    for (const s of sim.scenarios) {
        if (s.strategy !== 'honest_attested_contributor') {
            assert.equal(s.profitableToAttack, false, `Attack ${s.strategy} was profitable! net=${s.netProfitAtr}`);
            assert.ok(s.netProfitAtr < 0, `Attack ${s.strategy} must have negative net profit, got ${s.netProfitAtr}`);
        }
    }
});

test('End-to-end /api/ingest populates server-side incentive ledger without client uptime counters', async () => {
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
        readApiToken: 'phase7-token',
        trustedRootPems: [rootPem],
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
        const d1 = await enrollDevice(baseUrl, rootKp, 'dev-p7-01');
        const d2 = await enrollDevice(baseUrl, rootKp, 'dev-p7-02');
        const d3 = await enrollDevice(baseUrl, rootKp, 'dev-p7-03');
        const now = Date.now();

        // Device 1 solo event (~28.6139, 77.2090) -> uncorroborated => 0 ATR reward
        const r1 = await signAndPost(baseUrl, d1, {
            eventId: 'evt_p7_solo_01',
            timestamp: now,
            latitude: 28.6139,
            longitude: 77.2090,
            aiAnomalyScore: 0.88,
            peakFrequencyHz: 2.38,
        });
        assert.equal(r1.status, 200);
        assert.equal(r1.body.serverDerived.incentive.rewardAtr, 0);

        // Device 2 ~400m away + Device 3 ~800m away (3 distinct micro-cells) submit within window => confirmed quorum!
        const r2 = await signAndPost(baseUrl, d2, {
            eventId: 'evt_p7_peer_02',
            timestamp: now + 200,
            latitude: 28.6152,
            longitude: 77.2110,
            aiAnomalyScore: 0.90,
            peakFrequencyHz: 2.40,
        });
        assert.equal(r2.status, 200);

        const r3 = await signAndPost(baseUrl, d3, {
            eventId: 'evt_p7_corroborated_03',
            timestamp: now + 400,
            latitude: 28.6175,
            longitude: 77.2145,
            aiAnomalyScore: 0.92,
            peakFrequencyHz: 2.39,
        });
        assert.equal(r3.status, 200);
        assert.ok(r3.body.serverDerived.incentive.rewardAtr > 3.0);

        // Tamper injection (12.8 Hz) by d1 => slashed (-15 ATR)
        const rTamper = await signAndPost(baseUrl, d1, {
            eventId: 'evt_p7_tamper_04',
            timestamp: now + 600,
            latitude: 28.6139,
            longitude: 77.2090,
            aiAnomalyScore: 0.91,
            peakFrequencyHz: 12.8,
        });
        assert.equal(rTamper.status, 200);
        assert.equal(rTamper.body.serverDerived.incentive.rewardAtr, 0);
        assert.equal(rTamper.body.serverDerived.incentive.penaltyAtr, 15);

        const sumRes = await requestJson(baseUrl, '/api/incentives/summary', 'GET', null, {
            Authorization: 'Bearer phase7-token',
        });
        assert.equal(sumRes.status, 200);
        assert.equal(sumRes.body.computation, 'SERVER_SIDE_QUALITY_WEIGHTED');
        assert.ok(sumRes.body.totals.rewardedSensors >= 1);
        assert.equal(sumRes.body.totals.totalPenaltyAtr, 15);

        const gameRes = await requestJson(baseUrl, '/api/incentives/gaming-analysis', 'GET', null, {
            Authorization: 'Bearer phase7-token',
        });
        assert.equal(gameRes.status, 200);
        assert.equal(gameRes.body.allAttacksUnprofitable, true);
    } finally {
        store.close();
        server.close();
    }
});
