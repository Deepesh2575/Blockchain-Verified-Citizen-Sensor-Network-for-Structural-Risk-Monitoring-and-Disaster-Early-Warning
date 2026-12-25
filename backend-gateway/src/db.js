const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

/**
 * Bounded SQLite persistence layer for enrolled devices, attestation challenges,
 * replay-prevention nonces, and verified sensor events.
 */
class GatewayStore {
    constructor(dbPath = ':memory:', options = {}) {
        this.dbPath = dbPath;
        this.maxStoredEvents = Number(options.maxStoredEvents ?? 10000);

        if (dbPath !== ':memory:') {
            const dir = path.dirname(path.resolve(dbPath));
            fs.mkdirSync(dir, { recursive: true });
        }

        this.db = new DatabaseSync(dbPath);
        if (dbPath !== ':memory:') {
            this.db.exec('PRAGMA journal_mode = WAL;');
        }
        this.db.exec('PRAGMA foreign_keys = ON;');
        this._initSchema();
    }

    _initSchema() {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS challenges (
                challenge TEXT PRIMARY KEY,
                device_id TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL,
                expires_at_ms INTEGER NOT NULL,
                used INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS devices (
                device_id TEXT PRIMARY KEY,
                ec_public_key_pem TEXT NOT NULL,
                ec_public_key_sha256 TEXT NOT NULL,
                pqc_public_key_b64 TEXT NOT NULL,
                security_level TEXT NOT NULL,
                hardware_tier TEXT NOT NULL,
                device_trust REAL NOT NULL,
                verified_boot_state TEXT NOT NULL,
                device_locked INTEGER NOT NULL,
                attestation_version INTEGER NOT NULL,
                keymaster_version INTEGER NOT NULL,
                enrolled_at_ms INTEGER NOT NULL,
                last_seen_ms INTEGER,
                revoked INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS seen_nonces (
                nonce_key TEXT PRIMARY KEY,
                device_id TEXT NOT NULL,
                event_id TEXT NOT NULL,
                seen_at_ms INTEGER NOT NULL,
                expires_at_ms INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_seen_nonces_expires ON seen_nonces(expires_at_ms);

            CREATE TABLE IF NOT EXISTS events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_id TEXT UNIQUE NOT NULL,
                device_id TEXT NOT NULL,
                sensor_ref TEXT NOT NULL,
                timestamp_ms INTEGER NOT NULL,
                received_at_ms INTEGER NOT NULL,
                geohash TEXT NOT NULL,
                spatial_geohash TEXT NOT NULL DEFAULT '',
                cell_geohash TEXT NOT NULL DEFAULT '',
                coarse_lat REAL NOT NULL,
                coarse_lon REAL NOT NULL,
                exact_lat REAL NOT NULL,
                exact_lon REAL NOT NULL,
                ai_anomaly_score REAL NOT NULL,
                peak_frequency_hz REAL,
                final_risk_score REAL NOT NULL,
                twin_correlation REAL,
                status TEXT NOT NULL,
                structure_id TEXT,
                ledger_hash TEXT NOT NULL,
                signature_status TEXT NOT NULL,
                factors_json TEXT NOT NULL,
                location_context_json TEXT,
                consensus_json TEXT,
                twin_assessment_json TEXT,
                merkle_batch_id INTEGER,
                leaf_hash TEXT,
                merkle_proof_json TEXT
            );

            CREATE TABLE IF NOT EXISTS merkle_batches (
                batch_id INTEGER PRIMARY KEY AUTOINCREMENT,
                merkle_root TEXT UNIQUE NOT NULL,
                event_count INTEGER NOT NULL,
                window_start_ms INTEGER NOT NULL,
                window_end_ms INTEGER NOT NULL,
                metadata_hash TEXT NOT NULL,
                anchor_status TEXT NOT NULL,
                chain_id TEXT,
                contract_address TEXT,
                tx_hash TEXT,
                on_chain_batch_id INTEGER,
                gas_used TEXT,
                confirmation_ms INTEGER,
                created_at_ms INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_events_received ON events(received_at_ms DESC);
            CREATE INDEX IF NOT EXISTS idx_events_spatial_time ON events(spatial_geohash, timestamp_ms);
            CREATE INDEX IF NOT EXISTS idx_events_device_time ON events(device_id, timestamp_ms DESC);

            CREATE TABLE IF NOT EXISTS reward_ledger (
                reward_id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_id TEXT UNIQUE NOT NULL,
                ec_public_key_sha256 TEXT NOT NULL,
                sensor_ref TEXT NOT NULL,
                cell_geohash TEXT NOT NULL,
                hardware_tier TEXT NOT NULL,
                reward_atr REAL NOT NULL,
                penalty_atr REAL NOT NULL,
                net_atr REAL NOT NULL,
                eligible INTEGER NOT NULL,
                reason TEXT NOT NULL,
                breakdown_json TEXT NOT NULL,
                settlement_status TEXT NOT NULL DEFAULT 'OFFCHAIN_LEDGER',
                settlement_tx_hash TEXT,
                created_at_ms INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_reward_key_time ON reward_ledger(ec_public_key_sha256, created_at_ms DESC);
            CREATE INDEX IF NOT EXISTS idx_reward_sensor_ref ON reward_ledger(sensor_ref);

            CREATE TABLE IF NOT EXISTS live_phones (
                sensor_ref TEXT PRIMARY KEY,
                device_id TEXT UNIQUE NOT NULL,
                device_label TEXT NOT NULL,
                device_model TEXT NOT NULL,
                source_type TEXT NOT NULL DEFAULT 'android',
                latitude REAL NOT NULL,
                longitude REAL NOT NULL,
                accuracy_m REAL,
                speed_mps REAL DEFAULT 0,
                bearing REAL DEFAULT 0,
                battery_pct INTEGER,
                is_sensing INTEGER NOT NULL DEFAULT 1,
                accel_x REAL DEFAULT 0,
                accel_y REAL DEFAULT 0,
                accel_z REAL DEFAULT 0,
                accel_mag REAL DEFAULT 0,
                peak_freq_hz REAL DEFAULT 0,
                sta_lta_ratio REAL DEFAULT 1,
                audio_db REAL DEFAULT 0,
                ai_anomaly_score REAL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'NORMAL',
                peers_count INTEGER DEFAULT 0,
                signature_status TEXT NOT NULL DEFAULT 'attested',
                last_seen_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS phone_trails (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                sensor_ref TEXT NOT NULL,
                latitude REAL NOT NULL,
                longitude REAL NOT NULL,
                speed_mps REAL DEFAULT 0,
                accel_mag REAL DEFAULT 0,
                ai_anomaly_score REAL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'NORMAL',
                timestamp_ms INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_phone_trails_ref_time ON phone_trails(sensor_ref, timestamp_ms DESC);

            CREATE TABLE IF NOT EXISTS phone_commands (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                target_sensor_ref TEXT NOT NULL,
                command_type TEXT NOT NULL,
                payload_json TEXT,
                created_at_ms INTEGER NOT NULL,
                delivered INTEGER NOT NULL DEFAULT 0
            );

            CREATE INDEX IF NOT EXISTS idx_phone_commands_target ON phone_commands(target_sensor_ref, delivered);
        `);

        // Idempotent column migration for existing Phase 1 SQLite files
        const cols = new Set(this.db.prepare('PRAGMA table_info(events)').all().map((c) => c.name));
        if (!cols.has('spatial_geohash')) {
            this.db.exec("ALTER TABLE events ADD COLUMN spatial_geohash TEXT NOT NULL DEFAULT ''");
        }
        if (!cols.has('cell_geohash')) {
            this.db.exec("ALTER TABLE events ADD COLUMN cell_geohash TEXT NOT NULL DEFAULT ''");
        }
        if (!cols.has('location_context_json')) {
            this.db.exec('ALTER TABLE events ADD COLUMN location_context_json TEXT');
        }
        if (!cols.has('consensus_json')) {
            this.db.exec('ALTER TABLE events ADD COLUMN consensus_json TEXT');
        }
        if (!cols.has('twin_assessment_json')) {
            this.db.exec('ALTER TABLE events ADD COLUMN twin_assessment_json TEXT');
        }
        if (!cols.has('merkle_batch_id')) {
            this.db.exec('ALTER TABLE events ADD COLUMN merkle_batch_id INTEGER');
        }
        if (!cols.has('leaf_hash')) {
            this.db.exec('ALTER TABLE events ADD COLUMN leaf_hash TEXT');
        }
        if (!cols.has('merkle_proof_json')) {
            this.db.exec('ALTER TABLE events ADD COLUMN merkle_proof_json TEXT');
        }
    }

    createChallenge({ challenge, deviceId, createdAtMs, expiresAtMs }) {
        this.db.prepare('DELETE FROM challenges WHERE expires_at_ms < ?').run(createdAtMs);
        this.db.prepare(`
            INSERT INTO challenges (challenge, device_id, created_at_ms, expires_at_ms, used)
            VALUES (?, ?, ?, ?, 0)
        `).run(challenge, deviceId, createdAtMs, expiresAtMs);
    }

    consumeChallenge({ challenge, deviceId, nowMs }) {
        const stmt = this.db.prepare(`
            UPDATE challenges
            SET used = 1
            WHERE challenge = ? AND device_id = ? AND used = 0 AND expires_at_ms >= ?
        `);
        const info = stmt.run(challenge, deviceId, nowMs);
        return info.changes === 1;
    }

    upsertDevice(device) {
        this.db.prepare(`
            INSERT INTO devices (
                device_id, ec_public_key_pem, ec_public_key_sha256, pqc_public_key_b64,
                security_level, hardware_tier, device_trust, verified_boot_state,
                device_locked, attestation_version, keymaster_version,
                enrolled_at_ms, last_seen_ms, revoked
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
            ON CONFLICT(device_id) DO UPDATE SET
                ec_public_key_pem = excluded.ec_public_key_pem,
                ec_public_key_sha256 = excluded.ec_public_key_sha256,
                pqc_public_key_b64 = excluded.pqc_public_key_b64,
                security_level = excluded.security_level,
                hardware_tier = excluded.hardware_tier,
                device_trust = excluded.device_trust,
                verified_boot_state = excluded.verified_boot_state,
                device_locked = excluded.device_locked,
                attestation_version = excluded.attestation_version,
                keymaster_version = excluded.keymaster_version,
                enrolled_at_ms = excluded.enrolled_at_ms,
                revoked = 0
        `).run(
            device.deviceId,
            device.ecPublicKeyPem,
            device.ecPublicKeySha256,
            device.pqcPublicKeyB64,
            device.securityLevel,
            device.hardwareTier,
            device.deviceTrust,
            device.verifiedBootState,
            device.deviceLocked ? 1 : 0,
            device.attestationVersion,
            device.keymasterVersion,
            device.enrolledAtMs,
            device.lastSeenMs ?? null
        );
    }

    getDevice(deviceId) {
        const row = this.db.prepare(`
            SELECT
                device_id AS deviceId,
                ec_public_key_pem AS ecPublicKeyPem,
                ec_public_key_sha256 AS ecPublicKeySha256,
                pqc_public_key_b64 AS pqcPublicKeyB64,
                security_level AS securityLevel,
                hardware_tier AS hardwareTier,
                device_trust AS deviceTrust,
                verified_boot_state AS verifiedBootState,
                device_locked AS deviceLocked,
                attestation_version AS attestationVersion,
                keymaster_version AS keymasterVersion,
                enrolled_at_ms AS enrolledAtMs,
                last_seen_ms AS lastSeenMs,
                revoked AS revoked
            FROM devices
            WHERE device_id = ?
        `).get(deviceId);
        if (!row) return null;
        return {
            ...row,
            deviceLocked: row.deviceLocked === 1,
            revoked: row.revoked === 1,
        };
    }

    touchDeviceLastSeen(deviceId, nowMs) {
        this.db.prepare('UPDATE devices SET last_seen_ms = ? WHERE device_id = ?').run(nowMs, deviceId);
    }

    recordNonceIfFresh({ deviceId, eventId, nowMs, ttlMs }) {
        const nonceKey = `${deviceId}:${eventId}`;
        this.db.prepare('DELETE FROM seen_nonces WHERE expires_at_ms < ?').run(nowMs);
        const info = this.db.prepare(`
            INSERT OR IGNORE INTO seen_nonces (nonce_key, device_id, event_id, seen_at_ms, expires_at_ms)
            VALUES (?, ?, ?, ?, ?)
        `).run(nonceKey, deviceId, eventId, nowMs, nowMs + ttlMs);
        return info.changes === 1;
    }

    insertEvent(event) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            this.db.prepare(`
                INSERT INTO events (
                    event_id, device_id, sensor_ref, timestamp_ms, received_at_ms,
                    geohash, spatial_geohash, cell_geohash, coarse_lat, coarse_lon, exact_lat, exact_lon,
                    ai_anomaly_score, peak_frequency_hz, final_risk_score,
                    twin_correlation, status, structure_id, ledger_hash,
                    signature_status, factors_json, location_context_json, consensus_json, twin_assessment_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                event.eventId,
                event.deviceId,
                event.sensorRef,
                event.timestampMs,
                event.receivedAtMs,
                event.geohash,
                event.spatialGeohash || '',
                event.cellGeohash || '',
                event.coarseLat,
                event.coarseLon,
                event.exactLat,
                event.exactLon,
                event.aiAnomalyScore,
                event.peakFrequencyHz ?? null,
                event.finalRiskScore,
                event.twinCorrelation ?? null,
                event.status,
                event.structureId ?? null,
                event.ledgerHash,
                event.signatureStatus,
                JSON.stringify(event.factors),
                event.locationContext ? JSON.stringify(event.locationContext) : null,
                event.consensus ? JSON.stringify(event.consensus) : null,
                event.twinAssessment ? JSON.stringify(event.twinAssessment) : null
            );

            // Enforce bounded storage
            if (this.maxStoredEvents > 0) {
                this.db.prepare(`
                    DELETE FROM events
                    WHERE id NOT IN (
                        SELECT id FROM events ORDER BY id DESC LIMIT ?
                    )
                `).run(this.maxStoredEvents);
            }
            this.db.exec('COMMIT');
        } catch (err) {
            this.db.exec('ROLLBACK');
            throw err;
        }
    }

    /**
     * Queries verified events in a spatial geohash neighborhood + sliding time window,
     * joined with enrolled device attestation metadata for Sybil-resistant consensus.
     */
    queryVerifiedEventsInWindow({ spatialGeohashes, minTimestampMs, maxTimestampMs }) {
        if (!Array.isArray(spatialGeohashes) || spatialGeohashes.length === 0) {
            return [];
        }
        const placeholders = spatialGeohashes.map(() => '?').join(',');
        const rows = this.db.prepare(`
            SELECT
                e.event_id AS eventId,
                e.device_id AS deviceId,
                e.sensor_ref AS sensorRef,
                d.ec_public_key_sha256 AS ecPublicKeySha256,
                d.hardware_tier AS hardwareTier,
                d.device_trust AS deviceTrust,
                d.security_level AS securityLevel,
                e.timestamp_ms AS timestampMs,
                e.exact_lat AS exactLat,
                e.exact_lon AS exactLon,
                e.coarse_lat AS coarseLat,
                e.coarse_lon AS coarseLon,
                e.cell_geohash AS cellGeohash,
                e.ai_anomaly_score AS aiAnomalyScore,
                e.peak_frequency_hz AS peakFrequencyHz,
                e.location_context_json AS locationContextJson
            FROM events e
            INNER JOIN devices d ON e.device_id = d.device_id
            WHERE d.revoked = 0
              AND e.spatial_geohash IN (${placeholders})
              AND e.timestamp_ms BETWEEN ? AND ?
            ORDER BY e.timestamp_ms ASC
        `).all(...spatialGeohashes, minTimestampMs, maxTimestampMs);

        return rows.map((row) => ({
            eventId: row.eventId,
            deviceId: row.deviceId,
            sensorRef: row.sensorRef,
            ecPublicKeySha256: row.ecPublicKeySha256,
            hardwareTier: row.hardwareTier,
            deviceTrust: row.deviceTrust,
            securityLevel: row.securityLevel,
            timestampMs: row.timestampMs,
            exactLat: row.exactLat,
            exactLon: row.exactLon,
            coarseLat: row.coarseLat,
            coarseLon: row.coarseLon,
            cellGeohash: row.cellGeohash,
            aiAnomalyScore: row.aiAnomalyScore,
            peakFrequencyHz: row.peakFrequencyHz,
            locationContext: row.locationContextJson ? JSON.parse(row.locationContextJson) : null,
        }));
    }

    getLatestDeviceEvent(ecPublicKeySha256, beforeTimestampMs) {
        return this.db.prepare(`
            SELECT
                e.event_id AS eventId,
                e.timestamp_ms AS timestampMs,
                e.exact_lat AS exactLat,
                e.exact_lon AS exactLon
            FROM events e
            INNER JOIN devices d ON e.device_id = d.device_id
            WHERE d.ec_public_key_sha256 = ?
              AND e.timestamp_ms <= ?
            ORDER BY e.timestamp_ms DESC
            LIMIT 1
        `).get(ecPublicKeySha256, beforeTimestampMs) || null;
    }

    /**
     * Returns public-safe event projections: NO deviceId, coarsened geohash/lat/lon only.
     */
    getPublicEvents(limit = 250) {
        const safeLimit = Math.max(1, Math.min(250, Math.floor(limit)));
        const rows = this.db.prepare(`
            SELECT
                event_id AS eventId,
                sensor_ref AS sensorRef,
                timestamp_ms AS timestampMs,
                received_at_ms AS receivedAtMs,
                geohash,
                coarse_lat AS latitude,
                coarse_lon AS longitude,
                ai_anomaly_score AS aiAnomalyScore,
                peak_frequency_hz AS peakFrequencyHz,
                final_risk_score AS finalRiskScore,
                twin_correlation AS twinCorrelation,
                status,
                structure_id AS structureId,
                ledger_hash AS ledgerHash,
                signature_status AS signatureStatus,
                factors_json AS factorsJson,
                consensus_json AS consensusJson,
                twin_assessment_json AS twinAssessmentJson,
                merkle_batch_id AS merkleBatchId,
                leaf_hash AS leafHash
            FROM events
            ORDER BY id DESC
            LIMIT ?
        `).all(safeLimit);

        return rows.reverse().map((row) => ({
            eventId: row.eventId,
            sensorRef: row.sensorRef,
            timestamp: new Date(row.timestampMs).toISOString(),
            receivedAt: new Date(row.receivedAtMs).toISOString(),
            geohash: row.geohash,
            latitude: row.latitude,
            longitude: row.longitude,
            aiAnomalyScore: row.aiAnomalyScore,
            peakFrequencyHz: row.peakFrequencyHz,
            finalRiskScore: Number(row.finalRiskScore).toFixed(2),
            twinCorrelation: row.twinCorrelation !== null ? Number(row.twinCorrelation).toFixed(2) : null,
            status: row.status,
            structureId: row.structureId,
            ledgerHash: row.ledgerHash,
            signatureStatus: row.signatureStatus,
            factors: JSON.parse(row.factorsJson),
            consensus: row.consensusJson ? JSON.parse(row.consensusJson) : null,
            twinAssessment: row.twinAssessmentJson ? JSON.parse(row.twinAssessmentJson) : null,
            merkleBatchId: row.merkleBatchId ?? null,
            leafHash: row.leafHash ?? null,
        }));
    }

    getUnanchoredEvents(limit = 100) {
        const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
        return this.db.prepare(`
            SELECT
                event_id AS eventId,
                sensor_ref AS sensorRef,
                timestamp_ms AS timestampMs,
                geohash,
                final_risk_score AS finalRiskScore,
                ledger_hash AS ledgerHash,
                structure_id AS structureId
            FROM events
            WHERE merkle_batch_id IS NULL
            ORDER BY id ASC
            LIMIT ?
        `).all(safeLimit);
    }

    saveMerkleBatch(batch) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const info = this.db.prepare(`
                INSERT INTO merkle_batches (
                    merkle_root, event_count, window_start_ms, window_end_ms, metadata_hash,
                    anchor_status, chain_id, contract_address, tx_hash, on_chain_batch_id,
                    gas_used, confirmation_ms, created_at_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                batch.merkleRoot,
                batch.eventCount,
                batch.windowStartMs,
                batch.windowEndMs,
                batch.metadataHash,
                batch.anchorStatus,
                batch.chainId ?? null,
                batch.contractAddress ?? null,
                batch.txHash ?? null,
                batch.onChainBatchId ?? null,
                batch.gasUsed ?? null,
                batch.confirmationMs ?? null,
                batch.createdAtMs ?? Date.now()
            );

            const batchId = Number(info.lastInsertRowid);
            const updateStmt = this.db.prepare(`
                UPDATE events
                SET merkle_batch_id = ?, leaf_hash = ?, merkle_proof_json = ?
                WHERE event_id = ?
            `);
            for (const item of batch.leavesAndProofs || []) {
                updateStmt.run(batchId, item.leafHash, JSON.stringify(item.proof), item.eventId);
            }
            this.db.exec('COMMIT');
            return {
                batchId,
                ...batch,
            };
        } catch (err) {
            this.db.exec('ROLLBACK');
            throw err;
        }
    }

    getMerkleBatches(limit = 50) {
        const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
        return this.db.prepare(`
            SELECT
                batch_id AS batchId,
                merkle_root AS merkleRoot,
                event_count AS eventCount,
                window_start_ms AS windowStartMs,
                window_end_ms AS windowEndMs,
                metadata_hash AS metadataHash,
                anchor_status AS anchorStatus,
                chain_id AS chainId,
                contract_address AS contractAddress,
                tx_hash AS txHash,
                on_chain_batch_id AS onChainBatchId,
                gas_used AS gasUsed,
                confirmation_ms AS confirmationMs,
                created_at_ms AS createdAtMs
            FROM merkle_batches
            ORDER BY batch_id DESC
            LIMIT ?
        `).all(safeLimit);
    }

    getEventMerkleProof(eventId) {
        const row = this.db.prepare(`
            SELECT
                e.event_id AS eventId,
                e.sensor_ref AS sensorRef,
                e.timestamp_ms AS timestampMs,
                e.geohash AS geohash,
                e.final_risk_score AS finalRiskScore,
                e.ledger_hash AS ledgerHash,
                e.leaf_hash AS leafHash,
                e.merkle_proof_json AS merkleProofJson,
                b.batch_id AS batchId,
                b.merkle_root AS merkleRoot,
                b.event_count AS eventCount,
                b.anchor_status AS anchorStatus,
                b.chain_id AS chainId,
                b.contract_address AS contractAddress,
                b.tx_hash AS txHash,
                b.on_chain_batch_id AS onChainBatchId,
                b.gas_used AS gasUsed,
                b.confirmation_ms AS confirmationMs
            FROM events e
            LEFT JOIN merkle_batches b ON e.merkle_batch_id = b.batch_id
            WHERE e.event_id = ?
        `).get(eventId);
        if (!row) return null;
        return {
            eventId: row.eventId,
            sensorRef: row.sensorRef,
            timestampMs: row.timestampMs,
            geohash: row.geohash,
            finalRiskScore: row.finalRiskScore,
            ledgerHash: row.ledgerHash,
            leafHash: row.leafHash,
            proof: row.merkleProofJson ? JSON.parse(row.merkleProofJson) : null,
            batchId: row.batchId,
            merkleRoot: row.merkleRoot,
            eventCount: row.eventCount,
            anchorStatus: row.anchorStatus || 'UNANCHORED',
            chainId: row.chainId,
            contractAddress: row.contractAddress,
            txHash: row.txHash,
            onChainBatchId: row.onChainBatchId,
            gasUsed: row.gasUsed,
            confirmationMs: row.confirmationMs,
        };
    }

    countEvents() {
        const row = this.db.prepare('SELECT COUNT(*) AS count FROM events').get();
        return row.count;
    }

    countDeviceRewardsInEpoch(ecPublicKeySha256, sinceMs) {
        const row = this.db.prepare(`
            SELECT COUNT(*) AS count
            FROM reward_ledger
            WHERE ec_public_key_sha256 = ? AND created_at_ms >= ? AND reward_atr > 0
        `).get(ecPublicKeySha256, sinceMs);
        return row.count;
    }

    countCellContributorsInWindow(cellGeohash, minTimestampMs, maxTimestampMs) {
        const row = this.db.prepare(`
            SELECT COUNT(DISTINCT d.ec_public_key_sha256) AS count
            FROM events e
            INNER JOIN devices d ON e.device_id = d.device_id
            WHERE e.cell_geohash = ? AND e.timestamp_ms BETWEEN ? AND ?
        `).get(cellGeohash, minTimestampMs, maxTimestampMs);
        return Math.max(1, Number(row?.count ?? 1));
    }

    insertRewardEntry(entry) {
        this.db.prepare(`
            INSERT INTO reward_ledger (
                event_id, ec_public_key_sha256, sensor_ref, cell_geohash, hardware_tier,
                reward_atr, penalty_atr, net_atr, eligible, reason, breakdown_json,
                settlement_status, settlement_tx_hash, created_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            entry.eventId,
            entry.ecPublicKeySha256,
            entry.sensorRef,
            entry.cellGeohash,
            entry.hardwareTier,
            entry.rewardAtr,
            entry.penaltyAtr,
            entry.netAtr,
            entry.eligible ? 1 : 0,
            entry.reason,
            JSON.stringify(entry.weights || {}),
            entry.settlementStatus || 'OFFCHAIN_LEDGER',
            entry.settlementTxHash ?? null,
            entry.createdAtMs ?? Date.now()
        );
    }

    getIncentiveSummary(limit = 25) {
        const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
        const totals = this.db.prepare(`
            SELECT
                COALESCE(SUM(reward_atr), 0) AS totalRewardAtr,
                COALESCE(SUM(penalty_atr), 0) AS totalPenaltyAtr,
                COALESCE(SUM(net_atr), 0) AS totalNetAtr,
                COUNT(*) AS totalEntries,
                COUNT(DISTINCT CASE WHEN eligible = 1 THEN sensor_ref END) AS rewardedSensors
            FROM reward_ledger
        `).get();

        const leaderboard = this.db.prepare(`
            SELECT
                sensor_ref AS sensorRef,
                MAX(hardware_tier) AS hardwareTier,
                COUNT(*) AS verifiedSubmissions,
                SUM(CASE WHEN eligible = 1 THEN 1 ELSE 0 END) AS confirmedSubmissions,
                ROUND(SUM(reward_atr), 4) AS grossRewardAtr,
                ROUND(SUM(penalty_atr), 4) AS slashedAtr,
                ROUND(MAX(0, SUM(net_atr)), 4) AS netBalanceAtr,
                MAX(created_at_ms) AS lastRewardedAtMs
            FROM reward_ledger
            GROUP BY sensor_ref
            ORDER BY netBalanceAtr DESC, confirmedSubmissions DESC
            LIMIT ?
        `).all(safeLimit);

        const recentLedger = this.db.prepare(`
            SELECT
                event_id AS eventId,
                sensor_ref AS sensorRef,
                hardware_tier AS hardwareTier,
                reward_atr AS rewardAtr,
                penalty_atr AS penaltyAtr,
                net_atr AS netAtr,
                eligible,
                reason,
                settlement_status AS settlementStatus,
                created_at_ms AS createdAtMs
            FROM reward_ledger
            ORDER BY reward_id DESC
            LIMIT ?
        `).all(safeLimit);

        return {
            totals: {
                totalRewardAtr: Number(Number(totals.totalRewardAtr).toFixed(4)),
                totalPenaltyAtr: Number(Number(totals.totalPenaltyAtr).toFixed(4)),
                totalNetAtr: Number(Math.max(0, Number(totals.totalNetAtr)).toFixed(4)),
                totalEntries: totals.totalEntries,
                rewardedSensors: totals.rewardedSensors,
            },
            leaderboard,
            recentLedger: recentLedger.map((r) => ({ ...r, eligible: r.eligible === 1 })),
        };
    }

    upsertLivePhone(phone) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            this.db.prepare(`
                INSERT INTO live_phones (
                    sensor_ref, device_id, device_label, device_model, source_type,
                    latitude, longitude, accuracy_m, speed_mps, bearing, battery_pct,
                    is_sensing, accel_x, accel_y, accel_z, accel_mag, peak_freq_hz,
                    sta_lta_ratio, audio_db, ai_anomaly_score, status, peers_count,
                    signature_status, last_seen_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(sensor_ref) DO UPDATE SET
                    device_id = excluded.device_id,
                    device_label = excluded.device_label,
                    device_model = excluded.device_model,
                    source_type = excluded.source_type,
                    latitude = excluded.latitude,
                    longitude = excluded.longitude,
                    accuracy_m = excluded.accuracy_m,
                    speed_mps = excluded.speed_mps,
                    bearing = excluded.bearing,
                    battery_pct = excluded.battery_pct,
                    is_sensing = excluded.is_sensing,
                    accel_x = excluded.accel_x,
                    accel_y = excluded.accel_y,
                    accel_z = excluded.accel_z,
                    accel_mag = excluded.accel_mag,
                    peak_freq_hz = excluded.peak_freq_hz,
                    sta_lta_ratio = excluded.sta_lta_ratio,
                    audio_db = excluded.audio_db,
                    ai_anomaly_score = excluded.ai_anomaly_score,
                    status = excluded.status,
                    peers_count = excluded.peers_count,
                    signature_status = excluded.signature_status,
                    last_seen_ms = excluded.last_seen_ms
            `).run(
                phone.sensorRef,
                phone.deviceId,
                phone.deviceLabel,
                phone.deviceModel,
                phone.sourceType || 'android',
                phone.latitude,
                phone.longitude,
                phone.accuracyM ?? null,
                phone.speedMps ?? 0,
                phone.bearing ?? 0,
                phone.batteryPct ?? null,
                phone.isSensing ? 1 : 0,
                phone.accelX ?? 0,
                phone.accelY ?? 0,
                phone.accelZ ?? 0,
                phone.accelMag ?? 0,
                phone.peakFrequencyHz ?? 0,
                phone.staLtaRatio ?? 1,
                phone.audioDb ?? 0,
                phone.aiAnomalyScore ?? 0,
                phone.status || 'NORMAL',
                phone.peersCount ?? 0,
                phone.signatureStatus || 'attested',
                phone.lastSeenMs
            );

            // Append trail point if moved >= ~1.5m or >= 5s since last trail point, or status escalated
            const lastTrail = this.db.prepare(`
                SELECT latitude, longitude, status, timestamp_ms AS timestampMs
                FROM phone_trails
                WHERE sensor_ref = ?
                ORDER BY id DESC
                LIMIT 1
            `).get(phone.sensorRef);

            const shouldAppend = !lastTrail ||
                Math.abs(lastTrail.latitude - phone.latitude) > 0.000015 ||
                Math.abs(lastTrail.longitude - phone.longitude) > 0.000015 ||
                lastTrail.status !== phone.status ||
                (phone.lastSeenMs - lastTrail.timestampMs) >= 5000;

            if (shouldAppend) {
                this.db.prepare(`
                    INSERT INTO phone_trails (
                        sensor_ref, latitude, longitude, speed_mps, accel_mag,
                        ai_anomaly_score, status, timestamp_ms
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    phone.sensorRef,
                    phone.latitude,
                    phone.longitude,
                    phone.speedMps ?? 0,
                    phone.accelMag ?? 0,
                    phone.aiAnomalyScore ?? 0,
                    phone.status || 'NORMAL',
                    phone.lastSeenMs
                );

                // Keep bounded trail (latest 150 points per phone)
                this.db.prepare(`
                    DELETE FROM phone_trails
                    WHERE sensor_ref = ?
                      AND id NOT IN (
                        SELECT id FROM phone_trails
                        WHERE sensor_ref = ?
                        ORDER BY id DESC
                        LIMIT 150
                      )
                `).run(phone.sensorRef, phone.sensorRef);
            }

            this.db.exec('COMMIT');
        } catch (err) {
            this.db.exec('ROLLBACK');
            throw err;
        }
    }

    getLivePhones(limit = 100) {
        const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
        const rows = this.db.prepare(`
            SELECT
                sensor_ref AS sensorRef,
                device_label AS deviceLabel,
                device_model AS deviceModel,
                source_type AS sourceType,
                latitude,
                longitude,
                accuracy_m AS accuracyM,
                speed_mps AS speedMps,
                bearing,
                battery_pct AS batteryPct,
                is_sensing AS isSensing,
                accel_x AS accelX,
                accel_y AS accelY,
                accel_z AS accelZ,
                accel_mag AS accelMag,
                peak_freq_hz AS peakFrequencyHz,
                sta_lta_ratio AS staLtaRatio,
                audio_db AS audioDb,
                ai_anomaly_score AS aiAnomalyScore,
                status,
                peers_count AS peersCount,
                signature_status AS signatureStatus,
                last_seen_ms AS lastSeenMs
            FROM live_phones
            ORDER BY last_seen_ms DESC
            LIMIT ?
        `).all(safeLimit);

        return rows.map((r) => ({
            ...r,
            isSensing: r.isSensing === 1,
            lastSeen: new Date(r.lastSeenMs).toISOString(),
        }));
    }

    getAllPhoneTrails(limitPerPhone = 120) {
        const safeLimit = Math.max(1, Math.min(200, Math.floor(limitPerPhone)));
        const rows = this.db.prepare(`
            SELECT
                sensor_ref AS sensorRef,
                latitude,
                longitude,
                speed_mps AS speedMps,
                accel_mag AS accelMag,
                ai_anomaly_score AS aiAnomalyScore,
                status,
                timestamp_ms AS timestampMs
            FROM phone_trails
            ORDER BY id ASC
        `).all();

        const trails = {};
        for (const row of rows) {
            if (!trails[row.sensorRef]) trails[row.sensorRef] = [];
            trails[row.sensorRef].push({
                lat: row.latitude,
                lon: row.longitude,
                speedMps: row.speedMps,
                accelMag: row.accelMag,
                aiAnomalyScore: row.aiAnomalyScore,
                status: row.status,
                timestamp: new Date(row.timestampMs).toISOString(),
                timestampMs: row.timestampMs,
            });
        }
        for (const ref of Object.keys(trails)) {
            if (trails[ref].length > safeLimit) {
                trails[ref] = trails[ref].slice(-safeLimit);
            }
        }
        return trails;
    }

    queuePhoneCommand(targetSensorRef, commandType, payload = {}, nowMs = Date.now()) {
        const info = this.db.prepare(`
            INSERT INTO phone_commands (target_sensor_ref, command_type, payload_json, created_at_ms, delivered)
            VALUES (?, ?, ?, ?, 0)
        `).run(targetSensorRef, commandType, JSON.stringify(payload || {}), nowMs);
        return Number(info.lastInsertRowid);
    }

    popPhoneCommands(sensorRef) {
        const rows = this.db.prepare(`
            SELECT id, target_sensor_ref AS targetSensorRef, command_type AS commandType, payload_json AS payloadJson, created_at_ms AS createdAtMs
            FROM phone_commands
            WHERE delivered = 0 AND (target_sensor_ref = ? OR target_sensor_ref = 'all')
            ORDER BY id ASC
        `).all(sensorRef);

        if (rows.length > 0) {
            const directIds = rows.filter((r) => r.targetSensorRef === sensorRef).map((r) => r.id);
            for (const id of directIds) {
                this.db.prepare('UPDATE phone_commands SET delivered = 1 WHERE id = ?').run(id);
            }
            // For 'all' broadcast commands, mark delivered if older than 15s, or return recent ones once per phone
            // Keep simple: mark delivered after 15s cleanup
            this.db.prepare("DELETE FROM phone_commands WHERE target_sensor_ref = 'all' AND created_at_ms < ?").run(Date.now() - 15000);
        }

        return rows.map((r) => ({
            id: r.id,
            commandType: r.commandType,
            payload: r.payloadJson ? JSON.parse(r.payloadJson) : {},
            createdAtMs: r.createdAtMs,
        }));
    }

    close() {
        this.db.close();
    }
}

module.exports = {
    GatewayStore,
};
