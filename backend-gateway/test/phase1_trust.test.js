const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { createGatewayApp } = require('../src/server');
const { canonicalizeJson, canonicalizeJsonBytes } = require('../src/canonicalJson');
const { coarsenLocation } = require('../src/geohash');
const { ANDROID_ATTESTATION_OID } = require('../src/androidAttestation');

// ---- Minimal ASN.1 DER encoder to build authentic signed X.509 v3 attestation chains in tests ----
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

function derEnum(num) {
    return derNode([0x0a], Buffer.from([num]));
}

function derBool(val) {
    return derNode([0x01], Buffer.from([val ? 0xff : 0x00]));
}

function derOctet(buf) {
    return derNode([0x04], buf);
}

function derSeq(items) {
    return derNode([0x30], items);
}

function derSet(items) {
    return derNode([0x31], items);
}

function derBitString(buf) {
    return derNode([0x03], Buffer.concat([Buffer.from([0x00]), buf]));
}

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

function derUtf8(str) {
    return derNode([0x0c], Buffer.from(str, 'utf8'));
}

function derName(cn) {
    return derSeq([
        derSet([derSeq([derOid('2.5.4.3'), derUtf8(cn)])]),
    ]);
}

// High-tag-number explicit context tag helper (supports tag 704 = 0xBF 0x85 0x40)
function derCtxExplicit(tagNum, inner) {
    if (tagNum < 31) {
        return derNode([0xa0 | tagNum], inner);
    }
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

function buildAndroidAttestationExtension({
    challenge,
    attestationSecurityLevel = 2, // 2 = STRONGBOX, 1 = TEE, 0 = SOFTWARE
    keymasterSecurityLevel = 2,
    deviceLocked = true,
    verifiedBootState = 0, // 0 = VERIFIED, 1 = SELF_SIGNED, 2 = UNVERIFIED
}) {
    const rootOfTrust = derSeq([
        derOctet(crypto.randomBytes(32)),
        derBool(deviceLocked),
        derEnum(verifiedBootState),
    ]);
    const teeEnforced = derSeq([
        derCtxExplicit(1, derSet([derInt(2), derInt(3)])),
        derCtxExplicit(2, derInt(3)), // EC
        derCtxExplicit(3, derInt(256)),
        derCtxExplicit(704, rootOfTrust),
    ]);
    const keyDescription = derSeq([
        derInt(4), // attestationVersion
        derEnum(attestationSecurityLevel),
        derInt(41), // keymasterVersion
        derEnum(keymasterSecurityLevel),
        derOctet(Buffer.from(challenge, 'utf8')),
        derOctet(Buffer.alloc(0)),
        derSeq([]), // softwareEnforced
        teeEnforced,
    ]);
    return derSeq([
        derOid(ANDROID_ATTESTATION_OID),
        derOctet(keyDescription),
    ]);
}

function signX509({
    serial,
    subjectCn,
    issuerCn,
    subjectPublicKey,
    issuerPrivateKey,
    isCa = false,
    notBefore,
    notAfter,
    extraExtensions = [],
}) {
    const spkiDer = subjectPublicKey.export({ type: 'spki', format: 'der' });
    const algId = derSeq([derOid('1.2.840.10045.4.3.2')]); // ecdsa-with-SHA256

    const exts = [
        derSeq([
            derOid('2.5.29.19'), // basicConstraints
            derBool(true),
            derOctet(derSeq(isCa ? [derBool(true)] : [])),
        ]),
        ...extraExtensions,
    ];

    const tbs = derSeq([
        derNode([0xa0], derInt(2)), // v3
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
    const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
    return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----`;
}

function buildTestAttestationChain({
    rootKp,
    challenge,
    attestationSecurityLevel = 2,
    keymasterSecurityLevel = 2,
    deviceLocked = true,
    verifiedBootState = 0,
    nowMs = Date.now(),
}) {
    const interKp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const leafKp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const notBefore = new Date(nowMs - 60_000);
    const notAfter = new Date(nowMs + 86_400_000);

    const rootPem = signX509({
        serial: 1,
        subjectCn: 'Test Google Attestation Root',
        issuerCn: 'Test Google Attestation Root',
        subjectPublicKey: rootKp.publicKey,
        issuerPrivateKey: rootKp.privateKey,
        isCa: true,
        notBefore,
        notAfter,
    });
    const interPem = signX509({
        serial: 2,
        subjectCn: 'Test Attestation Intermediate',
        issuerCn: 'Test Google Attestation Root',
        subjectPublicKey: interKp.publicKey,
        issuerPrivateKey: rootKp.privateKey,
        isCa: true,
        notBefore,
        notAfter,
    });
    const leafPem = signX509({
        serial: 3,
        subjectCn: 'Android Keystore Key',
        issuerCn: 'Test Attestation Intermediate',
        subjectPublicKey: leafKp.publicKey,
        issuerPrivateKey: interKp.privateKey,
        isCa: false,
        notBefore,
        notAfter,
        extraExtensions: [
            buildAndroidAttestationExtension({
                challenge,
                attestationSecurityLevel,
                keymasterSecurityLevel,
                deviceLocked,
                verifiedBootState,
            }),
        ],
    });

    return { leafKp, rootPem, chain: [leafPem, interPem, rootPem] };
}

function requestJson(baseUrl, reqPath, method = 'GET', body = null, headers = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(reqPath, baseUrl);
        const bodyStr = body === null ? null : typeof body === 'string' ? body : JSON.stringify(body);
        const req = http.request(
            {
                hostname: url.hostname,
                port: url.port,
                path: url.pathname + url.search,
                method,
                headers: {
                    ...(bodyStr !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) } : {}),
                    ...headers,
                },
            },
            (res) => {
                let raw = '';
                res.on('data', (c) => (raw += c));
                res.on('end', () => {
                    let json = null;
                    try {
                        json = raw ? JSON.parse(raw) : null;
                    } catch {
                        json = { raw };
                    }
                    resolve({ status: res.statusCode, headers: res.headers, body: json });
                });
            }
        );
        req.on('error', reject);
        if (bodyStr !== null) req.write(bodyStr);
        req.end();
    });
}

async function createTestServer(overrides = {}) {
    const rootKp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const now = overrides.nowMs ?? Date.now();
    const rootPem = signX509({
        serial: 1,
        subjectCn: 'Test Google Attestation Root',
        issuerCn: 'Test Google Attestation Root',
        subjectPublicKey: rootKp.publicKey,
        issuerPrivateKey: rootKp.privateKey,
        isCa: true,
        notBefore: new Date(now - 60_000),
        notAfter: new Date(now + 86_400_000),
    });

    let currentNow = now;
    const { server, store } = createGatewayApp({
        dbPath: overrides.dbPath ?? ':memory:',
        readApiToken: 'test-secret-read-token',
        corsOrigins: 'http://localhost:3000',
        trustedRootPems: overrides.trustedRootPems ?? [rootPem],
        rateLimitMaxEvents: overrides.rateLimitMaxEvents ?? 10,
        maxStoredEvents: overrides.maxStoredEvents ?? 100,
        maxBodyBytes: overrides.maxBodyBytes ?? '16kb',
        nowFn: () => currentNow,
        ...overrides,
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
        baseUrl: `http://127.0.0.1:${port}`,
        rootKp,
        rootPem,
        store,
        setNow: (t) => {
            currentNow = t;
        },
        close: async () => {
            await new Promise((resolve) => server.close(resolve));
            store.close();
        },
    };
}

async function enrollDevice(ctx, deviceId, attestationOpts = {}) {
    const { ml_dsa65 } = await import('@noble/post-quantum/ml-dsa.js');
    const pqcKp = ml_dsa65.keygen();
    const pqcPublicKey = Buffer.from(pqcKp.publicKey).toString('base64');

    const chResp = await requestJson(ctx.baseUrl, '/api/devices/challenge', 'POST', { deviceId });
    assert.equal(chResp.status, 200);
    const challenge = chResp.body.challenge;

    const { leafKp, chain } = buildTestAttestationChain({
        rootKp: ctx.rootKp,
        challenge: attestationOpts.overrideChallenge ?? challenge,
        attestationSecurityLevel: attestationOpts.attestationSecurityLevel ?? 2,
        keymasterSecurityLevel: attestationOpts.keymasterSecurityLevel ?? 2,
        deviceLocked: attestationOpts.deviceLocked ?? true,
        verifiedBootState: attestationOpts.verifiedBootState ?? 0,
    });

    const bindingBytes = canonicalizeJsonBytes({
        action: 'enroll',
        challenge,
        deviceId,
        pqcPublicKey,
    });
    const bindingSignatureEc = crypto.sign('sha256', bindingBytes, leafKp.privateKey).toString('base64');
    const bindingSignaturePqc = attestationOpts.badPqcBindSig
        ? Buffer.alloc(3309, 0x42).toString('base64')
        : Buffer.from(ml_dsa65.sign(bindingBytes, pqcKp.secretKey)).toString('base64');

    const enrollResp = await requestJson(ctx.baseUrl, '/api/devices/enroll', 'POST', {
        deviceId,
        challenge,
        certificateChain: attestationOpts.chainOverride ?? chain,
        pqcPublicKey,
        bindingSignatureEc,
        bindingSignaturePqc,
    });

    return { enrollResp, leafKp, pqcKp, ml_dsa65 };
}

test('RFC 8785 canonicalization sorts keys and normalizes -0', () => {
    const out = canonicalizeJson({ b: 2.0, a: -0, nested: { z: true, m: [1, 'hi'] } });
    assert.equal(out, '{"a":0,"b":2,"nested":{"m":[1,"hi"],"z":true}}');
});

test('Geohash coarsening hides exact coordinates within ~1.2km cell', () => {
    const exactLat = 28.61391;
    const exactLon = 77.20902;
    const coarse = coarsenLocation(exactLat, exactLon, 6);
    assert.equal(coarse.geohash.length, 6);
    assert.notEqual(coarse.coarseLat, exactLat);
    assert.notEqual(coarse.coarseLon, exactLon);
});

test('Attestation rejects wrong challenge, unlocked bootloader, rooted boot, software level, untrusted root, and bad PQC binding', async () => {
    const ctx = await createTestServer();
    try {
        // 1. Wrong attestation challenge
        const wrongChallenge = await enrollDevice(ctx, 'did:sih26223:ep1:0000000000000001', {
            overrideChallenge: 'attacker-wrong-challenge',
        });
        assert.equal(wrongChallenge.enrollResp.status, 403);
        assert.equal(wrongChallenge.enrollResp.body.error, 'ATTESTATION_CHALLENGE_MISMATCH');

        // 2. Unlocked bootloader
        const unlocked = await enrollDevice(ctx, 'did:sih26223:ep1:0000000000000002', {
            deviceLocked: false,
        });
        assert.equal(unlocked.enrollResp.status, 403);
        assert.equal(unlocked.enrollResp.body.error, 'UNLOCKED_BOOTLOADER_REJECTED');

        // 3. Rooted / unverified boot
        const unverified = await enrollDevice(ctx, 'did:sih26223:ep1:0000000000000003', {
            verifiedBootState: 2,
        });
        assert.equal(unverified.enrollResp.status, 403);
        assert.equal(unverified.enrollResp.body.error, 'UNVERIFIED_BOOT_STATE_UNVERIFIED');

        // 4. Software-only attestation
        const swOnly = await enrollDevice(ctx, 'did:sih26223:ep1:0000000000000004', {
            attestationSecurityLevel: 0,
            keymasterSecurityLevel: 0,
        });
        assert.equal(swOnly.enrollResp.status, 403);
        assert.equal(swOnly.enrollResp.body.error, 'SOFTWARE_ATTESTATION_REJECTED');

        // 5. Untrusted Root CA
        const rogueRootKp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const chResp = await requestJson(ctx.baseUrl, '/api/devices/challenge', 'POST', {
            deviceId: 'did:sih26223:ep1:0000000000000005',
        });
        const rogueChain = buildTestAttestationChain({
            rootKp: rogueRootKp,
            challenge: chResp.body.challenge,
        }).chain;
        const { ml_dsa65 } = await import('@noble/post-quantum/ml-dsa.js');
        const pqcKp = ml_dsa65.keygen();
        const pqcPub = Buffer.from(pqcKp.publicKey).toString('base64');
        const bindBytes = canonicalizeJsonBytes({
            action: 'enroll',
            challenge: chResp.body.challenge,
            deviceId: 'did:sih26223:ep1:0000000000000005',
            pqcPublicKey: pqcPub,
        });
        const rogueEnroll = await requestJson(ctx.baseUrl, '/api/devices/enroll', 'POST', {
            deviceId: 'did:sih26223:ep1:0000000000000005',
            challenge: chResp.body.challenge,
            certificateChain: rogueChain,
            pqcPublicKey: pqcPub,
            bindingSignatureEc: crypto.sign('sha256', bindBytes, rogueRootKp.privateKey).toString('base64'),
            bindingSignaturePqc: Buffer.from(ml_dsa65.sign(bindBytes, pqcKp.secretKey)).toString('base64'),
        });
        assert.equal(rogueEnroll.status, 403);
        assert.equal(rogueEnroll.body.error, 'UNTRUSTED_ATTESTATION_ROOT');

        // 6. Invalid PQC binding signature
        const badPqc = await enrollDevice(ctx, 'did:sih26223:ep1:0000000000000006', {
            badPqcBindSig: true,
        });
        assert.equal(badPqc.enrollResp.status, 403);
        assert.equal(badPqc.enrollResp.body.error, 'INVALID_PQC_BINDING_SIGNATURE');
    } finally {
        await ctx.close();
    }
});

test('Ingest verifies ECDSA + ML-DSA-65, blocks replay/stale/forged/oversized/rate-limit, hides deviceId, and persists in SQLite', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sih-gw-test-'));
    const dbPath = path.join(tmpDir, 'gateway.db');
    const baseNow = Date.now();
    const ctx = await createTestServer({
        dbPath,
        nowMs: baseNow,
        rateLimitMaxEvents: 5,
        maxStoredEvents: 2,
        maxBodyBytes: '12kb',
    });

    try {
        const deviceId = 'did:sih26223:ep100:abcdef0123456789abcdef0123456789';
        const { enrollResp, leafKp, pqcKp, ml_dsa65 } = await enrollDevice(ctx, deviceId, {
            attestationSecurityLevel: 1, // TEE -> server derives T2 / 0.85
            keymasterSecurityLevel: 1,
        });
        assert.equal(enrollResp.status, 201);
        assert.equal(enrollResp.body.securityLevel, 'TEE');
        assert.equal(enrollResp.body.hardwareTier, 'T2');
        assert.equal(enrollResp.body.deviceTrust, 0.85);

        const makeSignedEvent = (eventId, ts = baseNow) => {
            const payload = {
                eventId,
                timestamp: ts,
                latitude: 28.61391,
                longitude: 77.20902,
                aiAnomalyScore: 0.92,
                peakFrequencyHz: 2.38,
            };
            const cBytes = canonicalizeJsonBytes(payload);
            return {
                deviceId,
                signature: crypto.sign('sha256', cBytes, leafKp.privateKey).toString('base64'),
                signature_pqc: Buffer.from(ml_dsa65.sign(cBytes, pqcKp.secretKey)).toString('base64'),
                payload,
            };
        };

        // 1. Valid event accepted and server-derived trust applied
        const ev1 = makeSignedEvent('evt-valid-0001');
        const res1 = await requestJson(ctx.baseUrl, '/api/ingest', 'POST', ev1);
        assert.equal(res1.status, 200);
        assert.equal(res1.body.serverDerived.hardwareTier, 'T2');
        assert.equal(res1.body.serverDerived.deviceTrust, 0.85);

        // 2. Replayed nonce rejected (409)
        const replayRes = await requestJson(ctx.baseUrl, '/api/ingest', 'POST', ev1);
        assert.equal(replayRes.status, 409);
        assert.equal(replayRes.body.error, 'REPLAY_DETECTED');

        // 3. Forged ECDSA signature rejected (403)
        const forgedEc = makeSignedEvent('evt-forged-ec-01');
        const otherKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        forgedEc.signature = crypto.sign('sha256', canonicalizeJsonBytes(forgedEc.payload), otherKey.privateKey).toString('base64');
        const forgedEcRes = await requestJson(ctx.baseUrl, '/api/ingest', 'POST', forgedEc);
        assert.equal(forgedEcRes.status, 403);
        assert.equal(forgedEcRes.body.error, 'INVALID_ECDSA_SIGNATURE');

        // 4. Forged / wrong-key ML-DSA-65 signature rejected (403, no soft-accept!)
        const forgedPqc = makeSignedEvent('evt-forged-pqc-01');
        const otherPqc = ml_dsa65.keygen();
        forgedPqc.signature_pqc = Buffer.from(ml_dsa65.sign(canonicalizeJsonBytes(forgedPqc.payload), otherPqc.secretKey)).toString('base64');
        const forgedPqcRes = await requestJson(ctx.baseUrl, '/api/ingest', 'POST', forgedPqc);
        assert.equal(forgedPqcRes.status, 403);
        assert.equal(forgedPqcRes.body.error, 'INVALID_PQC_SIGNATURE');

        // 5. Stale timestamp rejected (403)
        const staleEv = makeSignedEvent('evt-stale-0001', baseNow - 600_000);
        const staleRes = await requestJson(ctx.baseUrl, '/api/ingest', 'POST', staleEv);
        assert.equal(staleRes.status, 403);
        assert.equal(staleRes.body.error, 'STALE_OR_FUTURE_TIMESTAMP');

        // 6. Client-asserted trust fields rejected by strict Zod schema (400)
        const spoofedFieldsRes = await requestJson(ctx.baseUrl, '/api/ingest', 'POST', {
            ...makeSignedEvent('evt-client-trust'),
            payload: {
                ...makeSignedEvent('evt-client-trust').payload,
                sensorTier: 'T1',
                hasHardwareAttestation: true,
                mockNearbyDetections: 99,
            },
        });
        assert.equal(spoofedFieldsRes.status, 400);

        // 7. Oversized payload rejected (413)
        const bigRes = await requestJson(ctx.baseUrl, '/api/ingest', 'POST', {
            deviceId,
            signature: 'A'.repeat(20),
            signature_pqc: 'B'.repeat(20000),
            payload: ev1.payload,
        });
        assert.equal(bigRes.status, 413);

        // 8. Rate limit exceeded (429) — maxStoredEvents=2 also tested via extra valid events
        // Note: previous requests consumed rate-limit quota on this device (3 max)
        const rateRes = await requestJson(ctx.baseUrl, '/api/ingest', 'POST', makeSignedEvent('evt-rate-limit'));
        assert.equal(rateRes.status, 429);
        assert.equal(rateRes.body.error, 'RATE_LIMIT_EXCEEDED');

        // 9. Read API auth + privacy checks (no deviceId, coarsened location, CORS)
        const unauthEvents = await requestJson(ctx.baseUrl, '/api/events', 'GET');
        assert.equal(unauthEvents.status, 401);

        const authEvents = await requestJson(ctx.baseUrl, '/api/events', 'GET', null, {
            Authorization: 'Bearer test-secret-read-token',
        });
        assert.equal(authEvents.status, 200);
        assert.equal(authEvents.body.length, 1);
        assert.equal('deviceId' in authEvents.body[0], false);
        assert.ok(authEvents.body[0].sensorRef.startsWith('node-'));
        assert.equal(authEvents.body[0].geohash.length, 6);
        assert.notEqual(authEvents.body[0].latitude, 28.61391);

        const unauthState = await requestJson(ctx.baseUrl, '/api/command-state', 'GET');
        assert.equal(unauthState.status, 401);

        const authState = await requestJson(ctx.baseUrl, '/api/command-state', 'GET', null, {
            'x-api-key': 'test-secret-read-token',
        });
        assert.equal(authState.status, 200);
        assert.equal('deviceId' in authState.body.sensors[0], false);

        // 10. Disallowed CORS origin rejected
        const badCors = await requestJson(ctx.baseUrl, '/api/health', 'GET', null, {
            Origin: 'https://evil.example',
        });
        assert.equal(badCors.status, 403);

        // 11. Simulation disabled returns 501 for simulated routes
        const evacRes = await requestJson(ctx.baseUrl, '/api/evacuation-routes', 'GET', null, {
            Authorization: 'Bearer test-secret-read-token',
        });
        assert.equal(evacRes.status, 501);
    } finally {
        await ctx.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('SQLite persistence survives restart and bounds stored events', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sih-gw-persist-'));
    const dbPath = path.join(tmpDir, 'gateway.db');
    const baseNow = Date.now();

    let ctx = await createTestServer({ dbPath, nowMs: baseNow, maxStoredEvents: 2, rateLimitMaxEvents: 20 });
    const deviceId = 'did:sih26223:ep200:11112222333344445555666677778888';
    const { leafKp, pqcKp, ml_dsa65 } = await enrollDevice(ctx, deviceId);

    for (let i = 1; i <= 3; i++) {
        const payload = {
            eventId: `evt-persist-000${i}`,
            timestamp: baseNow + i,
            latitude: 28.61391,
            longitude: 77.20902,
            aiAnomalyScore: 0.85,
        };
        const cBytes = canonicalizeJsonBytes(payload);
        const res = await requestJson(ctx.baseUrl, '/api/ingest', 'POST', {
            deviceId,
            signature: crypto.sign('sha256', cBytes, leafKp.privateKey).toString('base64'),
            signature_pqc: Buffer.from(ml_dsa65.sign(cBytes, pqcKp.secretKey)).toString('base64'),
            payload,
        });
        assert.equal(res.status, 200);
    }
    await ctx.close();

    // Reopen gateway pointing to the same SQLite DB
    ctx = await createTestServer({ dbPath, nowMs: baseNow + 1000, maxStoredEvents: 2 });
    try {
        const events = await requestJson(ctx.baseUrl, '/api/events', 'GET', null, {
            Authorization: 'Bearer test-secret-read-token',
        });
        assert.equal(events.status, 200);
        assert.equal(events.body.length, 2);
        assert.deepEqual(
            events.body.map((e) => e.eventId),
            ['evt-persist-0002', 'evt-persist-0003']
        );

        // Replay across restart must still be rejected!
        const payload2 = {
            eventId: 'evt-persist-0002',
            timestamp: baseNow + 2,
            latitude: 28.61391,
            longitude: 77.20902,
            aiAnomalyScore: 0.85,
        };
        const cBytes2 = canonicalizeJsonBytes(payload2);
        const replayAfterRestart = await requestJson(ctx.baseUrl, '/api/ingest', 'POST', {
            deviceId,
            signature: crypto.sign('sha256', cBytes2, leafKp.privateKey).toString('base64'),
            signature_pqc: Buffer.from(ml_dsa65.sign(cBytes2, pqcKp.secretKey)).toString('base64'),
            payload: payload2,
        });
        assert.equal(replayAfterRestart.status, 409);
    } finally {
        await ctx.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
