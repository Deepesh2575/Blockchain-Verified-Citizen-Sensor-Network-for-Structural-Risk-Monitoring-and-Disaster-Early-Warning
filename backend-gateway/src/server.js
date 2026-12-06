const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { Server } = require('socket.io');
const { z } = require('zod');

const { calculateRiskScore, classifyRiskStage, extractRiskFactors } = require('./scoringEngine');
const { assessDigitalTwin } = require('./digitalTwin');
const { buildCommandState } = require('./commandState');
const federatedRouter = require('./federatedAggregator');
const { generateEvacuationRoutes } = require('./evacuationSim');
const { trackSatelliteOverhead } = require('./satelliteTracker');
const { analyzeRubble } = require('./genAIVision');
const { canonicalizeJsonBytes } = require('./canonicalJson');
const { coarsenLocation, encodeGeohash } = require('./geohash');
const { GatewayStore } = require('./db');
const { verifyAndroidAttestationChain } = require('./androidAttestation');
const { computeConsensus, spatialSearchKeysForPoint, DEFAULT_CONFIG: CONSENSUS_DEFAULTS } = require('./consensusEngine');
const {
    anchorMerkleBatch,
    triggerParametricPayoutOnChain,
    verifyMerkleProof,
} = require('./merkleAnchor');
const {
    DEFAULT_INCENTIVE_CONFIG,
    computeContributionReward,
    runIncentiveGamingAnalysis,
} = require('./incentiveEngine');
const { escalateRiskAlert } = require('./alertEscalation');

const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
const ML_DSA_65_SIGNATURE_BYTES = 3309;

let mlDsa65Promise = null;
function getMlDsa65() {
    if (!mlDsa65Promise) {
        mlDsa65Promise = import('@noble/post-quantum/ml-dsa.js').then((m) => m.ml_dsa65);
    }
    return mlDsa65Promise;
}

function loadExtraRootsFromEnv() {
    const raw = process.env.ANDROID_ATTESTATION_EXTRA_ROOTS_PEM;
    if (!raw) return [];
    return raw
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
        .map((filePath) => fs.readFileSync(filePath, 'utf8'));
}

function constantTimeTokenMatch(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) {
        return false;
    }
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

const DeviceIdSchema = z
    .string()
    .min(8)
    .max(128)
    .regex(/^[a-zA-Z0-9:_-]+$/, 'Invalid deviceId characters');

const ChallengeRequestSchema = z
    .object({
        deviceId: DeviceIdSchema,
    })
    .strict();

const EnrollRequestSchema = z
    .object({
        deviceId: DeviceIdSchema,
        challenge: z.string().min(16).max(256),
        certificateChain: z.array(z.string().min(32).max(16384)).min(2).max(8),
        pqcPublicKey: z.string().min(16).max(8192),
        bindingSignatureEc: z.string().min(16).max(512),
        bindingSignaturePqc: z.string().min(16).max(8192),
    })
    .strict();

const LocationContextSchema = z
    .object({
        wifiBssids: z.array(z.string().regex(/^[a-fA-F0-9]{16,64}$/)).max(16).optional(),
        cellIds: z.array(z.string().min(4).max(64)).max(8).optional(),
        blePeers: z.array(z.string().min(4).max(64)).max(16).optional(),
    })
    .strict()
    .optional();

const PsdSummarySchema = z
    .object({
        freqsHz: z.array(z.number().finite().min(0).max(250)).min(3).max(64),
        psd: z.array(z.number().finite().min(0)).min(3).max(64),
    })
    .strict()
    .optional();

const IngestPayloadSchema = z
    .object({
        eventId: z
            .string()
            .min(8)
            .max(128)
            .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid eventId characters'),
        timestamp: z.number().int().finite(),
        latitude: z.number().finite().min(-90).max(90),
        longitude: z.number().finite().min(-180).max(180),
        aiAnomalyScore: z.number().finite().min(0).max(1),
        peakFrequencyHz: z.number().finite().min(0).max(500).optional(),
        waveformSample: z.array(z.number().finite().min(-200).max(200)).min(16).max(1024).optional(),
        sampleRateHz: z.number().finite().min(5).max(500).optional(),
        psdSummary: PsdSummarySchema,
        structureId: z.string().min(1).max(64).nullable().optional(),
        locationContext: LocationContextSchema,
    })
    .strict();

const IngestEnvelopeSchema = z
    .object({
        deviceId: DeviceIdSchema,
        signature: z.string().min(16).max(512),
        signature_pqc: z.string().min(16).max(8192),
        payload: IngestPayloadSchema,
    })
    .strict();

function createGatewayApp(options = {}) {
    const corsOriginsRaw = options.corsOrigins ?? process.env.CORS_ORIGINS ?? 'http://localhost:3000';
    const allowedOrigins = new Set(
        (Array.isArray(corsOriginsRaw) ? corsOriginsRaw : String(corsOriginsRaw).split(','))
            .map((s) => s.trim())
            .filter(Boolean)
    );

    const readApiToken = options.readApiToken ?? process.env.READ_API_TOKEN ?? '';
    const publicFeedSalt = options.publicFeedSalt ?? process.env.PUBLIC_FEED_SALT ?? 'dev-public-feed-salt';
    const maxBodyBytes = options.maxBodyBytes ?? process.env.MAX_BODY_BYTES ?? '32kb';
    const maxClockSkewMs = Number(options.maxClockSkewMs ?? process.env.MAX_CLOCK_SKEW_MS ?? 300_000);
    const challengeTtlMs = Number(options.challengeTtlMs ?? process.env.CHALLENGE_TTL_MS ?? 300_000);
    const rateLimitWindowMs = Number(options.rateLimitWindowMs ?? process.env.RATE_LIMIT_WINDOW_MS ?? 60_000);
    const rateLimitMaxEvents = Number(options.rateLimitMaxEvents ?? process.env.RATE_LIMIT_MAX_EVENTS ?? 30);
    const geohashPrecision = Number(options.geohashPrecision ?? process.env.PUBLIC_GEOHASH_PRECISION ?? 6);
    const maxStoredEvents = Number(options.maxStoredEvents ?? process.env.MAX_STORED_EVENTS ?? 10_000);
    const simulationEnabled = String(options.simulation ?? process.env.SIMULATION ?? 'false').toLowerCase() === 'true';
    const nowFn = options.nowFn ?? (() => Date.now());
    const trustedRootPems = options.trustedRootPems ?? loadExtraRootsFromEnv();
    const blockchainConfig = options.blockchainConfig || {};
    const consensusConfig = {
        ...CONSENSUS_DEFAULTS,
        radiusM: Number(options.consensusRadiusM ?? process.env.CONSENSUS_RADIUS_M ?? CONSENSUS_DEFAULTS.radiusM),
        windowMs: Number(options.consensusWindowMs ?? process.env.CONSENSUS_WINDOW_MS ?? CONSENSUS_DEFAULTS.windowMs),
        ...(options.consensusConfig || {}),
    };

    const dbPath = options.dbPath ?? process.env.SQLITE_DB_PATH ?? './data/gateway.db';
    const store = new GatewayStore(dbPath, { maxStoredEvents });

    const startedAtMs = nowFn();
    const httpMetrics = {
        requests: 0,
        errors: 0,
        ingestRequests: 0,
        ingestFailures: 0,
        totalLatencyMs: 0,
    };

    // Per-device sliding-window rate limiter
    const deviceRequestWindows = new Map();
    function checkRateLimit(deviceId, nowMs) {
        const windowStart = nowMs - rateLimitWindowMs;
        const timestamps = (deviceRequestWindows.get(deviceId) || []).filter((ts) => ts >= windowStart);
        if (timestamps.length >= rateLimitMaxEvents) {
            deviceRequestWindows.set(deviceId, timestamps);
            return false;
        }
        timestamps.push(nowMs);
        deviceRequestWindows.set(deviceId, timestamps);
        return true;
    }

    function deriveSensorRef(deviceId) {
        const digest = crypto.createHmac('sha256', publicFeedSalt).update(deviceId).digest('hex');
        return `node-${digest.slice(0, 12)}`;
    }

    function corsOriginCheck(origin, callback) {
        // Non-browser clients (Android app, curl, server-to-server) send no Origin header
        if (!origin) return callback(null, true);
        if (allowedOrigins.has(origin)) return callback(null, true);
        return callback(new Error(`Origin not allowed by CORS: ${origin}`));
    }

    const app = express();
    const server = http.createServer(app);
    const io = new Server(server, {
        cors: {
            origin: corsOriginCheck,
            methods: ['GET', 'POST'],
        },
    });

    io.use((socket, next) => {
        if (!readApiToken) {
            return next(new Error('SERVER_AUTH_UNCONFIGURED'));
        }
        const token =
            socket.handshake.auth?.token ||
            socket.handshake.headers['x-api-key'] ||
            (typeof socket.handshake.headers.authorization === 'string' &&
            socket.handshake.headers.authorization.startsWith('Bearer ')
                ? socket.handshake.headers.authorization.slice(7)
                : '');
        if (!constantTimeTokenMatch(token, readApiToken)) {
            return next(new Error('UNAUTHORIZED'));
        }
        return next();
    });

    app.use(helmet({ contentSecurityPolicy: false }));
    app.use(cors({ origin: corsOriginCheck }));
    app.use((req, res, next) => {
        const requestStartedAt = nowFn();
        httpMetrics.requests += 1;
        if (req.path === '/api/ingest') httpMetrics.ingestRequests += 1;
        res.on('finish', () => {
            httpMetrics.totalLatencyMs += nowFn() - requestStartedAt;
            if (res.statusCode >= 400) {
                httpMetrics.errors += 1;
                if (req.path === '/api/ingest') httpMetrics.ingestFailures += 1;
            }
        });
        next();
    });
    const defaultJsonParser = express.json({ limit: maxBodyBytes });
    const visionJsonParser = express.json({ limit: '7mb' });
    app.use((req, res, next) => {
        if (req.path === '/api/vision/analyze-rubble') {
            return visionJsonParser(req, res, next);
        }
        return defaultJsonParser(req, res, next);
    });

    // Handle malformed JSON and payload-too-large cleanly
    app.use((err, req, res, next) => {
        if (err && err.type === 'entity.too.large') {
            return res.status(413).json({ error: 'PAYLOAD_TOO_LARGE' });
        }
        if (err && err.type === 'entity.parse.failed') {
            return res.status(400).json({ error: 'MALFORMED_JSON' });
        }
        if (err && err.message && err.message.startsWith('Origin not allowed by CORS')) {
            return res.status(403).json({ error: 'CORS_ORIGIN_DENIED' });
        }
        return next(err);
    });

    function requireReadAuth(req, res, next) {
        if (!readApiToken) {
            return res.status(503).json({ error: 'READ_API_TOKEN_NOT_CONFIGURED' });
        }
        const authHeader = req.headers.authorization || '';
        const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const apiKeyToken = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
        const provided = bearerToken || apiKeyToken;
        if (!constantTimeTokenMatch(provided, readApiToken)) {
            return res.status(401).json({ error: 'UNAUTHORIZED' });
        }
        return next();
    }

    app.get('/api/health', (req, res) => {
        let storedEvents = 0;
        let databaseReady = true;
        try {
            storedEvents = store.countEvents();
        } catch {
            databaseReady = false;
        }
        res.status(databaseReady ? 200 : 503).json({
            status: databaseReady ? 'ok' : 'unavailable',
            simulation: simulationEnabled,
            databaseReady,
            uptimeSeconds: Math.floor((nowFn() - startedAtMs) / 1000),
            storedEvents,
        });
    });

    app.get('/api/metrics', requireReadAuth, (req, res) => {
        const memory = process.memoryUsage();
        const load = os.loadavg();
        const uptimeMs = nowFn() - startedAtMs;
        res.json({
            uptimeSeconds: Math.floor(uptimeMs / 1000),
            processMemoryBytes: {
                rss: memory.rss,
                heapUsed: memory.heapUsed,
                heapTotal: memory.heapTotal,
            },
            systemLoad1m: load[0],
            systemLoad5m: load[1],
            systemLoad15m: load[2],
            httpRequestsTotal: httpMetrics.requests,
            httpErrorsTotal: httpMetrics.errors,
            ingestRequestsTotal: httpMetrics.ingestRequests,
            ingestFailuresTotal: httpMetrics.ingestFailures,
            averageRequestLatencyMs: httpMetrics.requests
                ? Number((httpMetrics.totalLatencyMs / httpMetrics.requests).toFixed(2))
                : 0,
            storedEvents: store.countEvents(),
            timestampMs: nowFn(),
        });
    });

    /**
     * Step 1 of Device Enrollment: Issue a single-use server attestation challenge nonce.
     */
    app.post('/api/devices/challenge', (req, res) => {
        const parsed = ChallengeRequestSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: 'INVALID_CHALLENGE_REQUEST', details: parsed.error.issues });
        }

        const nowMs = nowFn();
        const { deviceId } = parsed.data;
        if (!checkRateLimit(`challenge:${deviceId}`, nowMs)) {
            return res.status(429).json({ error: 'RATE_LIMIT_EXCEEDED' });
        }

        const challenge = crypto.randomBytes(32).toString('base64url');
        const expiresAtMs = nowMs + challengeTtlMs;
        store.createChallenge({
            challenge,
            deviceId,
            createdAtMs: nowMs,
            expiresAtMs,
        });

        return res.status(200).json({ challenge, expiresAtMs });
    });

    /**
     * Step 2 of Device Enrollment: Verify Android Key Attestation chain + ECDSA/ML-DSA key binding.
     * Derives hardwareTier & deviceTrust strictly server-side.
     */
    app.post('/api/devices/enroll', async (req, res) => {
        const parsed = EnrollRequestSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: 'INVALID_ENROLLMENT_PAYLOAD', details: parsed.error.issues });
        }

        const nowMs = nowFn();
        const {
            deviceId,
            challenge,
            certificateChain,
            pqcPublicKey,
            bindingSignatureEc,
            bindingSignaturePqc,
        } = parsed.data;

        const pqcPubBytes = Buffer.from(pqcPublicKey, 'base64');
        if (pqcPubBytes.length !== ML_DSA_65_PUBLIC_KEY_BYTES) {
            return res.status(400).json({ error: 'INVALID_PQC_PUBLIC_KEY_LENGTH' });
        }

        const pqcBindSigBytes = Buffer.from(bindingSignaturePqc, 'base64');
        if (pqcBindSigBytes.length !== ML_DSA_65_SIGNATURE_BYTES) {
            return res.status(400).json({ error: 'INVALID_PQC_SIGNATURE_LENGTH' });
        }

        const consumed = store.consumeChallenge({ challenge, deviceId, nowMs });
        if (!consumed) {
            return res.status(403).json({ error: 'INVALID_OR_EXPIRED_CHALLENGE' });
        }

        const attestation = verifyAndroidAttestationChain({
            certificateChain,
            expectedChallenge: Buffer.from(challenge, 'utf8'),
            trustedRootPems,
            nowMs,
        });

        if (!attestation.valid) {
            return res.status(403).json({ error: attestation.reason });
        }

        const bindingBytes = canonicalizeJsonBytes({
            action: 'enroll',
            challenge,
            deviceId,
            pqcPublicKey,
        });

        let ecBindOk = false;
        try {
            const ecBindSigBytes = Buffer.from(bindingSignatureEc, 'base64');
            ecBindOk = crypto.verify('sha256', bindingBytes, attestation.ecPublicKeyPem, ecBindSigBytes);
        } catch {
            ecBindOk = false;
        }
        if (!ecBindOk) {
            return res.status(403).json({ error: 'INVALID_ECDSA_BINDING_SIGNATURE' });
        }

        let pqcBindOk = false;
        try {
            const ml_dsa65 = await getMlDsa65();
            pqcBindOk = ml_dsa65.verify(pqcBindSigBytes, bindingBytes, pqcPubBytes);
        } catch {
            pqcBindOk = false;
        }
        if (!pqcBindOk) {
            return res.status(403).json({ error: 'INVALID_PQC_BINDING_SIGNATURE' });
        }

        store.upsertDevice({
            deviceId,
            ecPublicKeyPem: attestation.ecPublicKeyPem,
            ecPublicKeySha256: attestation.ecPublicKeySha256,
            pqcPublicKeyB64: pqcPublicKey,
            securityLevel: attestation.securityLevel,
            hardwareTier: attestation.hardwareTier,
            deviceTrust: attestation.deviceTrust,
            verifiedBootState: attestation.verifiedBootState,
            deviceLocked: attestation.deviceLocked,
            attestationVersion: attestation.attestationVersion,
            keymasterVersion: attestation.keymasterVersion,
            enrolledAtMs: nowMs,
        });

        return res.status(201).json({
            enrolled: true,
            deviceId,
            securityLevel: attestation.securityLevel,
            hardwareTier: attestation.hardwareTier,
            deviceTrust: attestation.deviceTrust,
        });
    });

    /**
     * Authenticated Ingestion Endpoint:
     * Verifies enrolled ECDSA + ML-DSA-65 signatures over RFC 8785 canonical payload bytes,
     * checks timestamp freshness, replay nonce cache, and per-device rate limits.
     */
    app.post('/api/ingest', async (req, res) => {
        const parsed = IngestEnvelopeSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: 'INVALID_INGEST_PAYLOAD', details: parsed.error.issues });
        }

        const nowMs = nowFn();
        const { deviceId, signature, signature_pqc: signaturePqc, payload } = parsed.data;

        const device = store.getDevice(deviceId);
        if (!device || device.revoked) {
            return res.status(403).json({ error: 'DEVICE_NOT_ENROLLED' });
        }

        if (!checkRateLimit(deviceId, nowMs)) {
            return res.status(429).json({ error: 'RATE_LIMIT_EXCEEDED' });
        }

        if (Math.abs(nowMs - payload.timestamp) > maxClockSkewMs) {
            return res.status(403).json({ error: 'STALE_OR_FUTURE_TIMESTAMP' });
        }

        let canonicalBytes;
        try {
            canonicalBytes = canonicalizeJsonBytes(payload);
        } catch (err) {
            return res.status(400).json({ error: `CANONICALIZATION_FAILED: ${err.message}` });
        }

        // 1. Verify ECDSA SHA-256 signature against ENROLLED hardware-attested public key
        let ecValid = false;
        try {
            const ecSigBytes = Buffer.from(signature, 'base64');
            ecValid = crypto.verify('sha256', canonicalBytes, device.ecPublicKeyPem, ecSigBytes);
        } catch {
            ecValid = false;
        }
        if (!ecValid) {
            return res.status(403).json({ error: 'INVALID_ECDSA_SIGNATURE' });
        }

        // 2. Verify ML-DSA-65 signature against ENROLLED PQC public key (zero fallback)
        const pqcSigBytes = Buffer.from(signaturePqc, 'base64');
        if (pqcSigBytes.length !== ML_DSA_65_SIGNATURE_BYTES) {
            return res.status(403).json({ error: 'INVALID_PQC_SIGNATURE' });
        }

        let pqcValid = false;
        try {
            const ml_dsa65 = await getMlDsa65();
            const enrolledPqcPubBytes = Buffer.from(device.pqcPublicKeyB64, 'base64');
            pqcValid = ml_dsa65.verify(pqcSigBytes, canonicalBytes, enrolledPqcPubBytes);
        } catch {
            pqcValid = false;
        }
        if (!pqcValid) {
            return res.status(403).json({ error: 'INVALID_PQC_SIGNATURE' });
        }

        // 3. Enforce single-use replay cache persisted in SQLite
        const fresh = store.recordNonceIfFresh({
            deviceId,
            eventId: payload.eventId,
            nowMs,
            ttlMs: maxClockSkewMs * 2,
        });
        if (!fresh) {
            return res.status(409).json({ error: 'REPLAY_DETECTED' });
        }

        // 4. Server-side spatial-temporal consensus & Sybil-resistant scoring
        const { geohash, coarseLat, coarseLon } = coarsenLocation(
            payload.latitude,
            payload.longitude,
            geohashPrecision
        );
        const spatialGeohash = encodeGeohash(
            payload.latitude,
            payload.longitude,
            consensusConfig.spatialPreFilterPrecision
        );
        const cellGeohash = encodeGeohash(
            payload.latitude,
            payload.longitude,
            consensusConfig.microCellPrecision
        );
        const sensorRef = deriveSensorRef(deviceId);

        const windowEvents = store.queryVerifiedEventsInWindow({
            spatialGeohashes: spatialSearchKeysForPoint(
                payload.latitude,
                payload.longitude,
                consensusConfig.spatialPreFilterPrecision
            ),
            minTimestampMs: payload.timestamp - consensusConfig.windowMs,
            maxTimestampMs: payload.timestamp + consensusConfig.windowMs,
        });
        const previousDeviceEvent = store.getLatestDeviceEvent(
            device.ecPublicKeySha256,
            payload.timestamp
        );

        const currentCandidate = {
            eventId: payload.eventId,
            deviceId,
            sensorRef,
            ecPublicKeySha256: device.ecPublicKeySha256,
            hardwareTier: device.hardwareTier,
            deviceTrust: device.deviceTrust,
            securityLevel: device.securityLevel,
            timestampMs: payload.timestamp,
            exactLat: payload.latitude,
            exactLon: payload.longitude,
            coarseLat,
            coarseLon,
            cellGeohash,
            aiAnomalyScore: payload.aiAnomalyScore,
            locationContext: payload.locationContext || null,
        };

        const consensus = computeConsensus(
            currentCandidate,
            windowEvents,
            previousDeviceEvent,
            consensusConfig
        );

        const serverContext = {
            hardwareTier: device.hardwareTier,
            deviceTrust: device.deviceTrust,
            signatureVerified: true,
            consensus,
        };
        const riskScore = calculateRiskScore(payload, serverContext);
        const twinAssessment = assessDigitalTwin(
            {
                ...payload,
                deviceId,
                sensorRef,
                ecPublicKeySha256: device.ecPublicKeySha256,
                deviceTrust: device.deviceTrust,
            },
            windowEvents
        );
        const twinCorrelation = twinAssessment.twinCorrelation;
        const factors = extractRiskFactors(payload, twinCorrelation, serverContext);
        const status = classifyRiskStage(riskScore);

        const structureId = twinAssessment.structureId || null;

        // Local SHA-256 digest of canonical payload (on-chain batch Merkle anchoring is Phase 6)
        const ledgerHash = crypto.createHash('sha256').update(canonicalBytes).digest('hex');

        const eventRecord = {
            eventId: payload.eventId,
            deviceId,
            sensorRef,
            timestampMs: payload.timestamp,
            receivedAtMs: nowMs,
            geohash,
            spatialGeohash,
            cellGeohash,
            coarseLat,
            coarseLon,
            exactLat: payload.latitude,
            exactLon: payload.longitude,
            aiAnomalyScore: payload.aiAnomalyScore,
            peakFrequencyHz: twinAssessment.peakFrequencyHz ?? payload.peakFrequencyHz ?? null,
            finalRiskScore: riskScore,
            twinCorrelation,
            status,
            structureId,
            ledgerHash,
            signatureStatus: 'ecdsa+ml-dsa-65-verified',
            factors,
            locationContext: payload.locationContext || null,
            twinAssessment,
            consensus: {
                distinctAttestedDevices: consensus.distinctAttestedDevices,
                distinctCells: consensus.distinctCells,
                effectiveSampleSize: consensus.effectiveSampleSize,
                confidence: consensus.confidence,
                uncertainty: consensus.uncertainty,
                confidenceInterval95: consensus.confidenceInterval95,
                polStatus: consensus.polStatus,
                gpsSpoofsDetected: consensus.gpsSpoofsDetected,
                pWave: consensus.pWave,
                links: consensus.links,
            },
        };

        try {
            store.insertEvent(eventRecord);
        } catch (err) {
            if (err && String(err.message).includes('UNIQUE')) {
                return res.status(409).json({ error: 'REPLAY_DETECTED' });
            }
            throw err;
        }
        store.touchDeviceLastSeen(deviceId, nowMs);

        // 5. Phase 7: Server-side quality-weighted, consensus-confirmed incentive credit
        const epochCount = store.countDeviceRewardsInEpoch(
            device.ecPublicKeySha256,
            nowMs - DEFAULT_INCENTIVE_CONFIG.epochWindowMs
        );
        const cellContributors = store.countCellContributorsInWindow(
            cellGeohash,
            payload.timestamp - consensusConfig.windowMs,
            payload.timestamp + consensusConfig.windowMs
        );
        const incentive = computeContributionReward({
            device,
            payload,
            consensus,
            twinAssessment,
            deviceEpochCount: epochCount,
            cellEventContributors: cellContributors,
        });
        store.insertRewardEntry({
            eventId: payload.eventId,
            ecPublicKeySha256: device.ecPublicKeySha256,
            sensorRef,
            cellGeohash,
            hardwareTier: device.hardwareTier,
            ...incentive,
            createdAtMs: nowMs,
        });

        const publicEvent = {
            eventId: eventRecord.eventId,
            sensorRef: eventRecord.sensorRef,
            timestamp: new Date(eventRecord.timestampMs).toISOString(),
            receivedAt: new Date(eventRecord.receivedAtMs).toISOString(),
            geohash: eventRecord.geohash,
            latitude: eventRecord.coarseLat,
            longitude: eventRecord.coarseLon,
            aiAnomalyScore: eventRecord.aiAnomalyScore,
            peakFrequencyHz: eventRecord.peakFrequencyHz,
            finalRiskScore: riskScore.toFixed(2),
            twinCorrelation: twinCorrelation !== null ? Number(twinCorrelation).toFixed(2) : null,
            status: eventRecord.status,
            structureId: eventRecord.structureId,
            ledgerHash: eventRecord.ledgerHash,
            signatureStatus: eventRecord.signatureStatus,
            factors: eventRecord.factors,
            consensus: eventRecord.consensus,
            twinAssessment: eventRecord.twinAssessment,
        };

        io.emit('event:verified', publicEvent);
        io.emit('command:state', buildCommandState(store.getPublicEvents(250)));

        void escalateRiskAlert(publicEvent).catch((err) => {
            console.error('[alert-escalation]', err instanceof Error ? err.message : err);
        });

        if (simulationEnabled && riskScore > 0.9 && twinCorrelation !== null && twinCorrelation > 0.8 && !twinAssessment.tamperDetected) {
            const { dispatchDrone } = require('./droneDispatchMock');
            await dispatchDrone(publicEvent);
        }

        return res.status(200).json({
            message: 'Payload verified and persisted.',
            receipt: ledgerHash,
            serverDerived: {
                securityLevel: device.securityLevel,
                hardwareTier: device.hardwareTier,
                deviceTrust: device.deviceTrust,
                finalRiskScore: Number(riskScore.toFixed(4)),
                status,
                consensus: eventRecord.consensus,
                twinAssessment: eventRecord.twinAssessment,
                incentive,
            },
        });
    });

    // ---- Authenticated Read APIs (coarsened locations, no deviceId) ----
    app.get('/api/events', requireReadAuth, (req, res) => {
        const limit = Number(req.query.limit ?? 250);
        res.json(store.getPublicEvents(Number.isFinite(limit) ? limit : 250));
    });

    app.get('/api/command-state', requireReadAuth, (req, res) => {
        res.json(buildCommandState(store.getPublicEvents(250)));
    });

    // ---- Phase 7: Server-Derived Quality-Weighted Incentives & Anti-Gaming Analysis ----
    app.get('/api/incentives/summary', requireReadAuth, (req, res) => {
        const limit = Number(req.query.limit ?? 25);
        res.json({
            unit: 'ATR',
            computation: 'SERVER_SIDE_QUALITY_WEIGHTED',
            ...store.getIncentiveSummary(Number.isFinite(limit) ? limit : 25),
        });
    });

    app.get('/api/incentives/gaming-analysis', requireReadAuth, (req, res) => {
        res.json(runIncentiveGamingAnalysis());
    });

    // ---- Phase 6: Batched Merkle Anchoring & Inclusion Proof Verification ----
    app.post('/api/merkle/anchor-batch', requireReadAuth, async (req, res) => {
        try {
            const maxEvents = Math.max(1, Math.min(500, Number(req.body?.maxEvents ?? 100)));
            const unanchored = store.getUnanchoredEvents(maxEvents);
            if (unanchored.length === 0) {
                return res.status(200).json({ anchored: false, message: 'No unanchored events pending.' });
            }
            const result = await anchorMerkleBatch(unanchored, blockchainConfig);
            const saved = store.saveMerkleBatch({
                ...result,
                createdAtMs: nowFn(),
            });
            return res.status(201).json({
                anchored: true,
                batch: {
                    batchId: saved.batchId,
                    merkleRoot: saved.merkleRoot,
                    eventCount: saved.eventCount,
                    windowStartMs: saved.windowStartMs,
                    windowEndMs: saved.windowEndMs,
                    metadataHash: saved.metadataHash,
                    anchorStatus: saved.anchorStatus,
                    chainId: saved.chainId,
                    contractAddress: saved.contractAddress,
                    txHash: saved.txHash,
                    onChainBatchId: saved.onChainBatchId,
                    gasUsed: saved.gasUsed,
                    confirmationMs: saved.confirmationMs,
                },
            });
        } catch (err) {
            return res.status(500).json({ error: `MERKLE_ANCHOR_FAILED: ${err.message}` });
        }
    });

    app.get('/api/merkle/batches', requireReadAuth, (req, res) => {
        const limit = Number(req.query.limit ?? 50);
        res.json({ batches: store.getMerkleBatches(Number.isFinite(limit) ? limit : 50) });
    });

    app.get('/api/merkle/proof/:eventId', requireReadAuth, (req, res) => {
        const bundle = store.getEventMerkleProof(req.params.eventId);
        if (!bundle) {
            return res.status(404).json({ error: 'EVENT_NOT_FOUND' });
        }
        const localVerified =
            Boolean(bundle.merkleRoot && bundle.leafHash && Array.isArray(bundle.proof)) &&
            verifyMerkleProof(bundle.leafHash, bundle.proof, bundle.merkleRoot);
        return res.json({
            ...bundle,
            verifiedLocally: localVerified,
        });
    });

    app.post('/api/blockchain/trigger', requireReadAuth, async (req, res) => {
        try {
            const { eventId } = req.body || {};
            if (!eventId) {
                return res.status(400).json({ error: 'MISSING_EVENT_ID' });
            }
            const proofBundle = store.getEventMerkleProof(eventId);
            if (!proofBundle) {
                return res.status(404).json({ error: 'EVENT_NOT_FOUND' });
            }
            const tStart = performance.now();
            const triggerRes = await triggerParametricPayoutOnChain(
                {
                    eventId: proofBundle.eventId,
                    zoneId: req.body?.zoneId || proofBundle.geohash,
                    riskScore: proofBundle.finalRiskScore,
                    merkleRoot: proofBundle.merkleRoot,
                    payoutWei: req.body?.payoutWei,
                    maxBeneficiaries: req.body?.maxBeneficiaries,
                },
                blockchainConfig
            );
            const latencyMs = Math.round(performance.now() - tStart);
            return res.status(triggerRes.triggeredOnChain ? 200 : 501).json({
                ...triggerRes,
                latencyMs,
            });
        } catch (err) {
            return res.status(500).json({ error: `BLOCKCHAIN_TRIGGER_FAILED: ${err.message}` });
        }
    });

    app.post('/api/vision/analyze-rubble', requireReadAuth, async (req, res) => {
        try {
            const result = await analyzeRubble(req.body || {});
            const statusCode = result.reason === 'NO_IMAGE_PROVIDED' || result.reason === 'INVALID_IMAGE_SIZE' ? 400 : 200;
            return res.status(statusCode).json(result);
        } catch (err) {
            return res.status(500).json({
                analyzed: false,
                executed: false,
                advisoryNotice: 'AI suggestion, not an executed action',
                error: err.message,
            });
        }
    });

    app.get('/api/evacuation-routes', requireReadAuth, (req, res) => {
        if (!simulationEnabled) {
            return res.status(501).json({
                error: 'SIMULATION_DISABLED',
                message: 'Evacuation simulator is only available when SIMULATION=true.',
            });
        }
        res.json(generateEvacuationRoutes());
    });

    app.post('/api/satellite-scan', requireReadAuth, async (req, res) => {
        if (!simulationEnabled) {
            return res.status(501).json({
                error: 'SIMULATION_DISABLED',
                message: 'Orbital NTN satellite simulator is only available when SIMULATION=true.',
            });
        }
        try {
            const { lat, lon } = req.body || {};
            const result = await trackSatelliteOverhead(lat || 28.6139, lon || 77.209);
            res.json(result);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.use('/api', federatedRouter);

    io.on('connection', (socket) => {
        socket.emit('command:state', buildCommandState(store.getPublicEvents(250)));
    });

    return { app, server, io, store };
}

if (require.main === module) {
    const PORT = process.env.PORT || 4000;
    const { server } = createGatewayApp();
    server.listen(PORT, '0.0.0.0', () => {
        console.log(`Verification Gateway running on http://0.0.0.0:${PORT}`);
    });
}

module.exports = {
    createGatewayApp,
    ML_DSA_65_PUBLIC_KEY_BYTES,
    ML_DSA_65_SIGNATURE_BYTES,
};
