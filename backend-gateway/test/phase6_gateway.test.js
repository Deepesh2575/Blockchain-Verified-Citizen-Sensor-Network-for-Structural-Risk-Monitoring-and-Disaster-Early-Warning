const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { ethers } = require('ethers');
const { createGatewayApp } = require('../src/server');
const { canonicalizeJsonBytes } = require('../src/canonicalJson');
const { ANDROID_ATTESTATION_OID } = require('../src/androidAttestation');
const {
    DISALLOWED_MAINNET_CHAIN_IDS,
    computeEventLeafHash,
    buildMerkleTree,
    getMerkleProof,
    verifyMerkleProof,
    anchorMerkleBatch,
} = require('../src/merkleAnchor');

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

test('Dashboard Keccak-256 Merkle verifier matches Solidity/ethers sorted-pair Merkle proof exactly', () => {
    const tsPath = path.resolve(__dirname, '../../my-app/lib/merkleVerify.ts');
    let src = fs.readFileSync(tsPath, 'utf8');
    // Strip ES imports & TypeScript annotations for direct Node VM cross-check
    src = src
        .replace(/^import .*?;\r?\n/gm, '')
        .replace(/export interface [\s\S]*?\n\}\r?\n/m, '')
        .replace(/export async function fetchAndVerifyEventProof[\s\S]*$/m, '')
        .replace(/export function /g, 'function ')
        .replace(/: bigint\[\]/g, '')
        .replace(/\(([^)]*)\): [^ {=>]+/g, (_, args) => {
            const cleanedArgs = args
                .replace(/: [A-Za-z0-9_<>\[\]| ]+/g, '');
            return `(${cleanedArgs})`;
        })
        .replace(/<bigint>/g, '');

    const sandbox = { module: { exports: {} }, Uint8Array, BigInt, Number, Math, Array, Boolean };
    vm.runInNewContext(`${src}\nmodule.exports = { keccak256Bytes, bytesToHex, verifyMerkleInclusionProof };`, sandbox);
    const { keccak256Bytes, bytesToHex, verifyMerkleInclusionProof } = sandbox.module.exports;

    // Cross-check keccak256Bytes against ethers.keccak256 on sample buffers
    for (const msg of ['', 'AEGIS_TEST', '0123456789abcdef0123456789abcdef']) {
        const bytes = Buffer.from(msg, 'utf8');
        const tsHex = bytesToHex(keccak256Bytes(bytes));
        const ethHex = ethers.keccak256(bytes);
        assert.equal(tsHex, ethHex);
    }

    // Cross-check Merkle inclusion proof across 7 leaves
    const leaves = Array.from({ length: 7 }, (_, i) => ethers.id(`leaf_${i}`));
    const { root, layers } = buildMerkleTree(leaves);
    for (let i = 0; i < leaves.length; i++) {
        const proof = getMerkleProof(layers, i);
        assert.equal(verifyMerkleProof(leaves[i], proof, root), true);
        assert.equal(verifyMerkleInclusionProof(leaves[i], proof, root), true);
        assert.equal(verifyMerkleInclusionProof(ethers.id('tampered'), proof, root), false);
    }
});

test('Gateway refuses mainnet chainIds and serves authenticated Merkle batch anchor + inclusion proofs', async () => {
    assert.ok(DISALLOWED_MAINNET_CHAIN_IDS.has(1n));
    assert.ok(DISALLOWED_MAINNET_CHAIN_IDS.has(137n));

    const fakeMainnetProvider = { getNetwork: async () => ({ chainId: 1n }) };
    await assert.rejects(
        () =>
            anchorMerkleBatch(
                [{ eventId: 'evt_1', sensorRef: 's1', timestampMs: Date.now(), geohash: 'ttnfv', finalRiskScore: 0.9, ledgerHash: 'abc' }],
                {
                    rpcUrl: 'http://localhost:8545',
                    merkleAnchorAddress: '0x0000000000000000000000000000000000000001',
                    anchorPrivateKey: '0x'.padEnd(66, '1'),
                    provider: fakeMainnetProvider,
                }
            ),
        /Refusing mainnet chainId=1/
    );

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
        readApiToken: 'phase6-token',
        trustedRootPems: [rootPem],
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
        const d1 = await enrollDevice(baseUrl, rootKp, 'dev-p6-01');
        const now = Date.now();
        for (let i = 0; i < 4; i++) {
            const r = await signAndPost(baseUrl, d1, {
                eventId: `evt_p6_batch_${i}`,
                timestamp: now + i * 200,
                latitude: 28.6139,
                longitude: 77.2090,
                aiAnomalyScore: 0.91,
                peakFrequencyHz: 2.38,
            });
            assert.equal(r.status, 200);
        }

        // Auth required on anchor endpoint
        const unauthAnchor = await requestJson(baseUrl, '/api/merkle/anchor-batch', 'POST', {});
        assert.equal(unauthAnchor.status, 401);

        // Authorized batch anchor (honest LOCAL_MERKLE_ONLY when no testnet RPC is configured)
        const anchorRes = await requestJson(
            baseUrl,
            '/api/merkle/anchor-batch',
            'POST',
            { maxEvents: 50 },
            { Authorization: 'Bearer phase6-token' }
        );
        assert.equal(anchorRes.status, 201);
        assert.equal(anchorRes.body.anchored, true);
        assert.equal(anchorRes.body.batch.eventCount, 4);
        assert.equal(anchorRes.body.batch.anchorStatus, 'LOCAL_MERKLE_ONLY');

        const batchesRes = await requestJson(baseUrl, '/api/merkle/batches', 'GET', null, {
            Authorization: 'Bearer phase6-token',
        });
        assert.equal(batchesRes.status, 200);
        assert.equal(batchesRes.body.batches.length, 1);

        // Verify inclusion proof API matches computed tree
        const proofRes = await requestJson(baseUrl, '/api/merkle/proof/evt_p6_batch_2', 'GET', null, {
            Authorization: 'Bearer phase6-token',
        });
        assert.equal(proofRes.status, 200);
        assert.equal(proofRes.body.verifiedLocally, true);
        assert.equal(proofRes.body.proof.length, 2); // ceil(log2(4)) = 2 siblings
        assert.equal(
            verifyMerkleProof(proofRes.body.leafHash, proofRes.body.proof, proofRes.body.merkleRoot),
            true
        );

        const unconfTrigger = await requestJson(
            baseUrl,
            '/api/blockchain/trigger',
            'POST',
            { eventId: 'evt_p6_batch_2' },
            { Authorization: 'Bearer phase6-token' }
        );
        assert.equal(unconfTrigger.status, 501);
        assert.equal(unconfTrigger.body.status, 'BLOCKCHAIN_UNCONFIGURED');
    } finally {
        store.close();
        server.close();
    }
});
