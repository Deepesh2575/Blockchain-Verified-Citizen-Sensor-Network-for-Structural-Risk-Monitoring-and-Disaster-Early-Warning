const crypto = require('crypto');
const express = require('express');
const { z } = require('zod');

function l2Norm(vec) {
    let s = 0;
    for (let i = 0; i < vec.length; i++) s += vec[i] * vec[i];
    return Math.sqrt(s);
}

function clipByL2Norm(vec, maxNorm) {
    const norm = l2Norm(vec);
    if (norm <= maxNorm || norm === 0) return vec.slice();
    const scale = maxNorm / norm;
    return vec.map((v) => v * scale);
}

function aggregateFedAvg(updates) {
    const dim = updates[0].delta.length;
    const out = new Array(dim).fill(0);
    let totalWeight = 0;
    for (const u of updates) {
        const w = Math.min(500, Math.max(1, u.sampleCount || 1));
        totalWeight += w;
        for (let j = 0; j < dim; j++) {
            out[j] += w * u.delta[j];
        }
    }
    return out.map((v) => v / totalWeight);
}

function aggregateTrimmedMean(updates, trimRatio = 0.25) {
    const n = updates.length;
    const dim = updates[0].delta.length;
    let k = Math.floor(n * trimRatio);
    if (2 * k >= n) k = Math.max(0, Math.floor((n - 1) / 2));

    const out = new Array(dim).fill(0);
    for (let j = 0; j < dim; j++) {
        const col = updates.map((u) => u.delta[j]).sort((a, b) => a - b);
        const kept = k > 0 ? col.slice(k, n - k) : col;
        out[j] = kept.reduce((s, v) => s + v, 0) / kept.length;
    }
    return out;
}

function aggregateKrum(updates, assumedByzantine = 1) {
    const n = updates.length;
    if (n <= 2) return aggregateFedAvg(updates);
    const f = Math.min(assumedByzantine, Math.max(0, Math.floor((n - 3) / 2)));
    const m = Math.max(1, n - f - 2);
    const dim = updates[0].delta.length;

    let bestIdx = 0;
    let bestScore = Infinity;
    for (let i = 0; i < n; i++) {
        const dists = [];
        for (let j = 0; j < n; j++) {
            if (i === j) continue;
            let sq = 0;
            for (let d = 0; d < dim; d++) {
                const diff = updates[i].delta[d] - updates[j].delta[d];
                sq += diff * diff;
            }
            dists.push(sq);
        }
        dists.sort((a, b) => a - b);
        const score = dists.slice(0, m).reduce((s, v) => s + v, 0);
        if (score < bestScore) {
            bestScore = score;
            bestIdx = i;
        }
    }
    return updates[bestIdx].delta.slice();
}

class FederatedCoordinator {
    constructor(options = {}) {
        this.dimension = Number(options.dimension ?? 13);
        this.method = options.method ?? 'trimmed_mean'; // 'fedavg' | 'trimmed_mean' | 'krum'
        this.trimRatio = Number(options.trimRatio ?? 0.25);
        this.assumedByzantine = Number(options.assumedByzantine ?? 1);
        this.minClientsPerRound = Number(options.minClientsPerRound ?? 5);
        this.maxNorm = Number(options.maxNorm ?? 5.0);

        this.modelVersion = 1;
        this.round = 1;
        this.globalWeights = options.initialWeights
            ? options.initialWeights.slice()
            : new Array(this.dimension).fill(0);
        this.lastUpdated = new Date().toISOString();
        this.pendingUpdates = new Map(); // clientKey -> { delta, sampleCount, receivedAt }
        this.history = [];
    }

    getWeightsSha256() {
        return crypto
            .createHash('sha256')
            .update(JSON.stringify(this.globalWeights.map((v) => Number(v.toFixed(8)))))
            .digest('hex');
    }

    submitUpdate({ clientKey, round, delta, sampleCount = 1 }) {
        if (round !== undefined && round !== this.round) {
            return { accepted: false, reason: 'STALE_OR_FUTURE_ROUND', currentRound: this.round };
        }
        if (!Array.isArray(delta) || delta.length !== this.dimension || !delta.every(Number.isFinite)) {
            return { accepted: false, reason: 'INVALID_DELTA_DIMENSION' };
        }
        if (this.pendingUpdates.has(clientKey)) {
            return { accepted: false, reason: 'DUPLICATE_CLIENT_ROUND_UPDATE' };
        }

        const clipped = clipByL2Norm(delta, this.maxNorm);
        this.pendingUpdates.set(clientKey, {
            clientKey,
            delta: clipped,
            rawNorm: Number(l2Norm(delta).toFixed(4)),
            sampleCount: Math.max(1, Math.min(10_000, Math.floor(sampleCount))),
            receivedAt: new Date().toISOString(),
        });

        let aggregated = null;
        if (this.pendingUpdates.size >= this.minClientsPerRound) {
            aggregated = this.aggregateRound();
        }
        return {
            accepted: true,
            round: this.round,
            pendingCount: this.pendingUpdates.size,
            aggregated,
        };
    }

    aggregateRound(overrideMethod = null) {
        const updates = Array.from(this.pendingUpdates.values());
        if (updates.length === 0) return null;

        const method = overrideMethod || this.method;
        let aggDelta;
        if (method === 'fedavg') {
            aggDelta = aggregateFedAvg(updates);
        } else if (method === 'krum') {
            aggDelta = aggregateKrum(updates, this.assumedByzantine);
        } else {
            aggDelta = aggregateTrimmedMean(updates, this.trimRatio);
        }

        for (let i = 0; i < this.dimension; i++) {
            this.globalWeights[i] = Number((this.globalWeights[i] + aggDelta[i]).toFixed(8));
        }

        this.modelVersion += 1;
        this.round += 1;
        this.lastUpdated = new Date().toISOString();
        this.pendingUpdates.clear();

        const summary = {
            modelVersion: this.modelVersion,
            completedRound: this.round - 1,
            method,
            numClients: updates.length,
            weightsSha256: this.getWeightsSha256(),
            timestamp: this.lastUpdated,
        };
        this.history.push(summary);
        if (this.history.length > 100) this.history.shift();
        return summary;
    }

    getModelArtifact() {
        return {
            modelVersion: this.modelVersion,
            round: this.round,
            dimension: this.dimension,
            aggregationMethod: this.method,
            weights: this.globalWeights,
            weightsSha256: this.getWeightsSha256(),
            lastUpdated: this.lastUpdated,
        };
    }
}

function createFederatedRouter(options = {}) {
    const router = express.Router();
    const coordinator = new FederatedCoordinator(options);

    const UploadSchema = z
        .object({
            deviceId: z.string().min(8).max(128),
            signature: z.string().min(8).max(512),
            round: z.number().int().min(1).optional(),
            sampleCount: z.number().int().min(1).max(10_000).optional(),
            gradients: z.array(z.number().finite()).min(1).max(4096),
        })
        .strict();

    router.post('/upload-gradients', (req, res) => {
        const parsed = UploadSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: 'INVALID_GRADIENT_PAYLOAD', details: parsed.error.issues });
        }
        const { deviceId, round, gradients, sampleCount } = parsed.data;
        const result = coordinator.submitUpdate({
            clientKey: deviceId,
            round: round ?? coordinator.round,
            delta: gradients,
            sampleCount: sampleCount ?? 1,
        });
        if (!result.accepted) {
            return res.status(409).json({ error: result.reason, currentRound: coordinator.round });
        }
        return res.status(200).json({
            message: 'Gradient update accepted for federated aggregation.',
            ...result,
            modelVersion: coordinator.modelVersion,
        });
    });

    router.get('/download-model', (req, res) => {
        res.json(coordinator.getModelArtifact());
    });

    router.get('/federated/status', (req, res) => {
        res.json({
            modelVersion: coordinator.modelVersion,
            round: coordinator.round,
            aggregationMethod: coordinator.method,
            pendingCount: coordinator.pendingUpdates.size,
            minClientsPerRound: coordinator.minClientsPerRound,
            weightsSha256: coordinator.getWeightsSha256(),
            history: coordinator.history,
        });
    });

    return { router, coordinator };
}

const defaultInstance = createFederatedRouter();
module.exports = defaultInstance.router;
module.exports.FederatedCoordinator = FederatedCoordinator;
module.exports.createFederatedRouter = createFederatedRouter;
module.exports.aggregateFedAvg = aggregateFedAvg;
module.exports.aggregateTrimmedMean = aggregateTrimmedMean;
module.exports.aggregateKrum = aggregateKrum;
