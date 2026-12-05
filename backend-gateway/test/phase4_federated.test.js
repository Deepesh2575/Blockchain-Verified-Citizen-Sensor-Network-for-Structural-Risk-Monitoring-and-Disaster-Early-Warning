const test = require('node:test');
const assert = require('node:assert/strict');

const {
    FederatedCoordinator,
    aggregateFedAvg,
    aggregateTrimmedMean,
    aggregateKrum,
} = require('../src/federatedAggregator');

test('FedAvg averages sample-weighted client updates accurately', () => {
    const out = aggregateFedAvg([
        { delta: [0.2, -0.4], sampleCount: 10 },
        { delta: [0.4, 0.2], sampleCount: 10 },
    ]);
    assert.ok(Math.abs(out[0] - 0.3) < 1e-9);
    assert.ok(Math.abs(out[1] + 0.1) < 1e-9);
});

test('Trimmed Mean and Krum resist Byzantine poisoning spike while FedAvg gets corrupted', () => {
    const honest = Array.from({ length: 7 }, (_, i) => ({
        delta: [0.1 + i * 0.002, -0.05, 0.02],
        sampleCount: 20,
    }));
    const poisoned = Array.from({ length: 3 }, () => ({
        delta: [-50.0, 40.0, -30.0],
        sampleCount: 20,
    }));
    const all = [...honest, ...poisoned];

    const fedavg = aggregateFedAvg(all);
    const trimmed = aggregateTrimmedMean(all, 0.3);
    const krum = aggregateKrum(all, 3);

    // FedAvg is pulled far negative on coord 0
    assert.ok(fedavg[0] < -10.0, `Expected FedAvg corruption, got ${fedavg[0]}`);
    // Trimmed Mean stays close to honest ~0.106
    assert.ok(Math.abs(trimmed[0] - 0.106) < 0.02, `Trimmed Mean drifted: ${trimmed[0]}`);
    // Krum selects an honest update near 0.10..0.112
    assert.ok(Math.abs(krum[0] - 0.106) < 0.02, `Krum drifted: ${krum[0]}`);
});

test('FederatedCoordinator enforces per-round uniqueness, L2 norm clipping, and versioned aggregation', () => {
    const coord = new FederatedCoordinator({
        dimension: 4,
        method: 'trimmed_mean',
        minClientsPerRound: 4,
        maxNorm: 2.0,
    });

    const d1 = coord.submitUpdate({ clientKey: 'dev-1', round: 1, delta: [0.1, 0.2, 0.0, -0.1], sampleCount: 10 });
    assert.equal(d1.accepted, true);

    // Duplicate update in same round rejected
    const dup = coord.submitUpdate({ clientKey: 'dev-1', round: 1, delta: [0.1, 0.2, 0.0, -0.1], sampleCount: 10 });
    assert.equal(dup.accepted, false);
    assert.equal(dup.reason, 'DUPLICATE_CLIENT_ROUND_UPDATE');

    coord.submitUpdate({ clientKey: 'dev-2', round: 1, delta: [0.12, 0.18, 0.01, -0.09], sampleCount: 10 });
    coord.submitUpdate({ clientKey: 'dev-3', round: 1, delta: [0.09, 0.21, -0.01, -0.11], sampleCount: 10 });
    // Attacker sends huge spike; clipped to maxNorm=2.0 and trimmed out by trimmed_mean
    const d4 = coord.submitUpdate({ clientKey: 'dev-4', round: 1, delta: [1000, -1000, 1000, 1000], sampleCount: 10 });

    assert.equal(d4.accepted, true);
    assert.ok(d4.aggregated !== null);
    assert.equal(coord.modelVersion, 2);
    assert.equal(coord.round, 2);
    assert.ok(Math.abs(coord.globalWeights[0] - 0.105) < 0.02);
    assert.equal(coord.getModelArtifact().weightsSha256.length, 64);
});
