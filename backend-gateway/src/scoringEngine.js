/**
 * Multi-Stage Risk Scoring Engine
 * Implements: R = f(A, Q, T, S, P, C) using strictly server-derived trust metadata
 * and real spatial-temporal consensus (Sybil-capped, PoL-checked, P-wave consistent).
 */
function tierToQuality(hardwareTier) {
    if (hardwareTier === 'T1') return 1.0;
    if (hardwareTier === 'T2') return 0.85;
    return 0.6;
}

function calculateRiskScore(payload, serverContext = {}) {
    // 1. Edge AI Score (A) - 0.0 to 1.0
    const aiScore = Number(payload.aiAnomalyScore ?? 0);

    // 2. Sensor Quality (Q) - strictly from server-derived attestation tier
    const sensorQuality = tierToQuality(serverContext.hardwareTier);

    // 3. Device Trust (T) - strictly from server-verified hardware attestation
    const deviceTrust = Number(serverContext.deviceTrust ?? 0);

    // Base reliability of this specific reading
    const localReliability = sensorQuality * deviceTrust;
    let risk = aiScore * localReliability;

    // 4. Spatial-Temporal Consensus (S) + P-Wave & Proof-of-Location checks
    const consensus = serverContext.consensus;
    if (consensus) {
        const effN = Math.max(0, Number(consensus.effectiveSampleSize ?? 1));
        const quorumMultiplier = 1.0 + 0.8 * (1 - Math.exp(-Math.max(0, effN - 1) / 2.5));
        const pWaveFactor = Number(consensus.pWave?.pWaveFactor ?? 1.0);
        const polPenalty = consensus.polStatus === 'CONTRADICTION' ? 0.25 : 1.0;
        risk = risk * quorumMultiplier * pWaveFactor * polPenalty;
    }

    return Math.min(Math.max(risk, 0), 1.0);
}

function classifyRiskStage(score) {
    if (score >= 0.75) return 'CRITICAL';
    if (score >= 0.55) return 'WARNING';
    if (score >= 0.35) return 'WATCH';
    return 'NORMAL';
}

function extractRiskFactors(payload, twinCorrelation, serverContext = {}) {
    const consensus = serverContext.consensus;
    const sFactor = consensus
        ? Number((1 - Math.exp(-Math.max(0, consensus.effectiveSampleSize) / 2.5)).toFixed(3))
        : 0.2;
    return {
        A: Number(payload.aiAnomalyScore ?? 0),
        Q: tierToQuality(serverContext.hardwareTier),
        T: Number(serverContext.deviceTrust ?? 0),
        S: sFactor,
        P: Number(twinCorrelation ?? 0.5),
        C: serverContext.signatureVerified === true ? 1 : 0,
        H: 0, // Fake cardiac biometric removed; reserved
    };
}

module.exports = {
    calculateRiskScore,
    classifyRiskStage,
    extractRiskFactors,
};
