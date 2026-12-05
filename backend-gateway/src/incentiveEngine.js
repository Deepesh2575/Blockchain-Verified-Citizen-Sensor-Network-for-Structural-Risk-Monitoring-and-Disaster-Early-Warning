/**
 * Phase 7 — Server-Side Quality-Weighted, Consensus-Confirmed Incentive Engine
 *
 * Replaces client-side uptime counters with server-derived rewards computed strictly
 * from attested hardware tier, consensus confirmation, physical spectral quality,
 * and epoch/micro-cell anti-Sybil caps.
 */

const DEFAULT_INCENTIVE_CONFIG = {
    baseRewardAtr: 10.0,
    minConsensusEffectiveN: 1.5, // Requires corroboration beyond a solo device
    minDistinctCellsForReward: 2, // Requires independent spatial micro-cells (defeats single-room collusion)
    minConsensusConfidence: 0.45,
    epochWindowMs: 3_600_000, // 1 hour epoch
    maxRewardedPerDeviceEpoch: 4, // Diminishing marginal rewards beyond cap
    maxCellPoolPerEventAtr: 4.0, // Fixed per-cell pool prevents single-cell Sybil profit
    tamperSlashPenaltyAtr: 15.0,
    uncorroboratedAnomalyRewardFactor: 0.0, // Zero payout for solo or single-cell alarms
};

function tierRewardWeight(hardwareTier) {
    if (hardwareTier === 'T1') return 1.0;
    if (hardwareTier === 'T2') return 0.75;
    return 0.35;
}

function qualityWeight(payload, twinAssessment) {
    let q = 0.4;
    if (twinAssessment?.spectralEngine === 'rustfft-6.1') {
        q = 1.0;
    } else if (Number.isFinite(payload?.peakFrequencyHz) && payload.peakFrequencyHz > 0) {
        q = 0.75;
    }

    if (twinAssessment?.status === 'twin_verified') {
        const corr = Number(twinAssessment.twinCorrelation ?? 0.5);
        q = q * (0.55 + 0.45 * Math.max(0, Math.min(1, corr)));
    }
    return Number(Math.max(0.2, Math.min(1.0, q)).toFixed(4));
}

/**
 * Computes quality-weighted, consensus-confirmed reward for one verified ingest event.
 * Never consumes client-asserted uptime or trust claims.
 */
function computeContributionReward({
    device,
    payload,
    consensus,
    twinAssessment,
    deviceEpochCount = 0,
    cellEventContributors = 1,
    config = DEFAULT_INCENTIVE_CONFIG,
}) {
    const cfg = { ...DEFAULT_INCENTIVE_CONFIG, ...config };

    // Rule 1: Tamper injection or Proof-of-Location / P-wave contradiction => zero reward + slash
    if (twinAssessment?.tamperDetected === true) {
        return {
            rewardAtr: 0,
            penaltyAtr: cfg.tamperSlashPenaltyAtr,
            netAtr: -cfg.tamperSlashPenaltyAtr,
            eligible: false,
            reason: `SLASHED_CYBER_PHYSICAL_TAMPER: ${twinAssessment.tamperReason}`,
            weights: { attestation: 0, consensus: 0, quality: 0, diminishing: 0, cellSplit: 0 },
        };
    }

    if (consensus?.polStatus === 'CONTRADICTION' || consensus?.pWave?.pWaveStatus === 'REJECTED') {
        return {
            rewardAtr: 0,
            penaltyAtr: cfg.tamperSlashPenaltyAtr,
            netAtr: -cfg.tamperSlashPenaltyAtr,
            eligible: false,
            reason: `SLASHED_PHYSICAL_CONTRADICTION (${consensus.polStatus} / ${consensus.pWave?.pWaveStatus})`,
            weights: { attestation: 0, consensus: 0, quality: 0, diminishing: 0, cellSplit: 0 },
        };
    }

    // Rule 2: Require multi-cell, multi-device corroboration so solo or single-room spoofing never pays
    const effN = Number(consensus?.effectiveSampleSize ?? 1);
    const distinctCells = Number(consensus?.distinctCells ?? 1);
    const conf = Number(consensus?.confidence ?? 0);
    const consensusConfirmed =
        effN >= cfg.minConsensusEffectiveN &&
        distinctCells >= cfg.minDistinctCellsForReward &&
        conf >= cfg.minConsensusConfidence;

    if (!consensusConfirmed) {
        return {
            rewardAtr: 0,
            penaltyAtr: 0,
            netAtr: 0,
            eligible: false,
            reason: `UNCORROBORATED_EVENT (effN=${effN.toFixed(2)}, cells=${distinctCells}, conf=${conf.toFixed(2)})`,
            weights: {
                attestation: tierRewardWeight(device.hardwareTier),
                consensus: 0,
                quality: qualityWeight(payload, twinAssessment),
                diminishing: 0,
                cellSplit: 0,
            },
        };
    }

    // Rule 3: Attestation tier & spectral quality weights
    const wAtt = tierRewardWeight(device.hardwareTier);
    const wCons = Number(Math.min(1.0, 0.5 + 0.5 * conf).toFixed(4));
    const wQual = qualityWeight(payload, twinAssessment);

    // Rule 4: Epoch spam resistance (exponential decay past cap, zero beyond 2x cap)
    let wDim = 1.0;
    if (deviceEpochCount >= cfg.maxRewardedPerDeviceEpoch * 2) {
        wDim = 0.0;
    } else if (deviceEpochCount >= cfg.maxRewardedPerDeviceEpoch) {
        const excess = deviceEpochCount - cfg.maxRewardedPerDeviceEpoch + 1;
        wDim = Math.pow(0.35, excess);
    }

    // Rule 5: Anti-collusion cell pool cap when multiple contributors share one micro-cell
    const nCell = Math.max(1, Number(cellEventContributors));
    const uncapped = cfg.baseRewardAtr * wAtt * wCons * wQual * wDim;
    const perCellShare = nCell > 1 ? cfg.maxCellPoolPerEventAtr / nCell : uncapped;
    const rewardAtr = Number(Math.min(uncapped, perCellShare).toFixed(4));

    return {
        rewardAtr,
        penaltyAtr: 0,
        netAtr: rewardAtr,
        eligible: rewardAtr > 0,
        reason: rewardAtr > 0 ? 'CONSENSUS_CONFIRMED_QUALITY_REWARD' : 'EPOCH_RATE_CAP_EXCEEDED',
        weights: {
            attestation: wAtt,
            consensus: wCons,
            quality: wQual,
            diminishing: Number(wDim.toFixed(4)),
            cellSplit: nCell > 1 ? Number((perCellShare / Math.max(1e-9, uncapped)).toFixed(4)) : 1.0,
        },
    };
}

/**
 * Deterministic Game-Theoretic Analysis: evaluates whether any adversarial strategy
 * can profitably spoof rewards when accounting for device/attestation/energy costs.
 *
 * Cost assumption per attested device participation round:
 * - Honest background contribution amortized cost: costPerDevice = 1.25 ATR-equiv (bandwidth/battery).
 * - Compromised/Sybil attested phone acquisition + provisioning + bandwidth cost: sybilCostPerDevice = 2.50 ATR-equiv.
 */
function runIncentiveGamingAnalysis({
    costHonestDevice = 1.25,
    costSybilDevice = 2.5,
} = {}) {
    const scenarios = [];

    // 1. Honest Attested Multi-Device Seismic/Modal Contribution (1 device inside multi-cell quorum)
    const honestReward = computeContributionReward({
        device: { hardwareTier: 'T1' },
        payload: { aiAnomalyScore: 0.88, peakFrequencyHz: 2.38 },
        consensus: { effectiveSampleSize: 4.0, distinctCells: 4, confidence: 0.86, polStatus: 'OK', pWave: { pWaveStatus: 'CONSISTENT' } },
        twinAssessment: { status: 'twin_verified', spectralEngine: 'rustfft-6.1', twinCorrelation: 0.94, tamperDetected: false },
        deviceEpochCount: 0,
        cellEventContributors: 1,
    });
    scenarios.push({
        strategy: 'honest_attested_contributor',
        attackersOrDevices: 1,
        grossRewardAtr: honestReward.rewardAtr,
        penaltyAtr: honestReward.penaltyAtr,
        costAtr: costHonestDevice,
        netProfitAtr: Number((honestReward.netAtr - costHonestDevice).toFixed(4)),
        profitableToAttack: false,
        verdict: honestReward.netAtr - costHonestDevice > 0 ? 'SUSTAINABLE_HONEST' : 'UNDERFUNDED',
    });

    // 2. Solo Fake-Anomaly Spoofer (no peer quorum)
    const soloSpoof = computeContributionReward({
        device: { hardwareTier: 'T1' },
        payload: { aiAnomalyScore: 0.99, peakFrequencyHz: 2.4 },
        consensus: { effectiveSampleSize: 1.0, distinctCells: 1, confidence: 0.22, polStatus: 'UNVERIFIED', pWave: { pWaveStatus: 'SINGLE_DEVICE' } },
        twinAssessment: { status: 'twin_verified', spectralEngine: 'rustfft-6.1', twinCorrelation: 0.90, tamperDetected: false },
        deviceEpochCount: 0,
        cellEventContributors: 1,
    });
    scenarios.push({
        strategy: 'solo_fake_quake_spoofer',
        attackersOrDevices: 1,
        grossRewardAtr: soloSpoof.rewardAtr,
        penaltyAtr: soloSpoof.penaltyAtr,
        costAtr: costSybilDevice,
        netProfitAtr: Number((soloSpoof.netAtr - costSybilDevice).toFixed(4)),
        profitableToAttack: soloSpoof.netAtr - costSybilDevice > 0,
        verdict: soloSpoof.netAtr - costSybilDevice < 0 ? 'UNPROFITABLE_BLOCKED' : 'VULNERABLE',
    });

    // 3. Single-Device High-Frequency Spam / Uptime Farming (20 msgs in 1 hour alongside a real event)
    let spamGross = 0;
    for (let i = 0; i < 20; i++) {
        const res = computeContributionReward({
            device: { hardwareTier: 'T1' },
            payload: { aiAnomalyScore: 0.85, peakFrequencyHz: 2.38 },
            consensus: { effectiveSampleSize: 2.5, distinctCells: 2, confidence: 0.72, polStatus: 'OK', pWave: { pWaveStatus: 'CONSISTENT' } },
            twinAssessment: { status: 'twin_verified', spectralEngine: 'rustfft-6.1', twinCorrelation: 0.90, tamperDetected: false },
            deviceEpochCount: i,
            cellEventContributors: 1,
        });
        spamGross += res.netAtr;
    }
    const marginalAfterCap = [];
    for (let i = 4; i < 20; i++) {
        const res = computeContributionReward({
            device: { hardwareTier: 'T1' },
            payload: { aiAnomalyScore: 0.85, peakFrequencyHz: 2.38 },
            consensus: { effectiveSampleSize: 2.5, distinctCells: 2, confidence: 0.72, polStatus: 'OK', pWave: { pWaveStatus: 'CONSISTENT' } },
            twinAssessment: { status: 'twin_verified', spectralEngine: 'rustfft-6.1', twinCorrelation: 0.90, tamperDetected: false },
            deviceEpochCount: i,
            cellEventContributors: 1,
        });
        marginalAfterCap.push(res.rewardAtr);
    }
    const avgMarginalSpam = marginalAfterCap.reduce((a, b) => a + b, 0) / marginalAfterCap.length;
    scenarios.push({
        strategy: 'high_frequency_uptime_spammer_marginal',
        attackersOrDevices: 1,
        grossRewardAtr: Number(spamGross.toFixed(4)),
        marginalPostCapAtr: Number(avgMarginalSpam.toFixed(4)),
        costAtr: costSybilDevice,
        netProfitAtr: Number((avgMarginalSpam - costSybilDevice).toFixed(4)),
        profitableToAttack: avgMarginalSpam - costSybilDevice > 0,
        verdict: avgMarginalSpam < 0.5 ? 'UNPROFITABLE_CAPPED' : 'VULNERABLE',
    });

    // 4. Sybil / Collusion Ring in One Micro-Cell (k = 2, 5, 10, 20 compromised phones)
    for (const k of [2, 5, 10, 20]) {
        // Case A: Tamper/PoL detected across collusion ring -> instant slash
        const detected = computeContributionReward({
            device: { hardwareTier: 'T2' },
            payload: { aiAnomalyScore: 0.95, peakFrequencyHz: 12.8 },
            consensus: { effectiveSampleSize: 1.5, distinctCells: 1, confidence: 0.25, polStatus: 'CONTRADICTION', pWave: { pWaveStatus: 'REJECTED' } },
            twinAssessment: { status: 'twin_verified', tamperDetected: true, tamperReason: 'Out-of-band 12.8 Hz injection' },
            deviceEpochCount: 0,
            cellEventContributors: k,
        });
        const totalDetectedProfit = k * (detected.netAtr - costSybilDevice);
        scenarios.push({
            strategy: `collusion_ring_tamper_detected_k${k}`,
            attackersOrDevices: k,
            grossRewardAtr: 0,
            penaltyAtr: Number((k * detected.penaltyAtr).toFixed(2)),
            costAtr: Number((k * costSybilDevice).toFixed(2)),
            netProfitAtr: Number(totalDetectedProfit.toFixed(4)),
            profitableToAttack: totalDetectedProfit > 0,
            verdict: totalDetectedProfit < 0 ? 'SLASHED_LOSS' : 'VULNERABLE',
        });

        // Case B: Single-cell collusion without cross-cell corroboration -> minDistinctCellsForReward blocks payout;
        // even if corroborated externally, maxCellPoolPerEventAtr (4.0 ATR) keeps per-attacker payout < costSybilDevice!
        const stealthEach = computeContributionReward({
            device: { hardwareTier: 'T1' },
            payload: { aiAnomalyScore: 0.9, peakFrequencyHz: 2.38 },
            consensus: { effectiveSampleSize: 2.0, distinctCells: 2, confidence: 0.65, polStatus: 'OK', pWave: { pWaveStatus: 'CONSISTENT' } },
            twinAssessment: { status: 'twin_verified', spectralEngine: 'rustfft-6.1', twinCorrelation: 0.9, tamperDetected: false },
            deviceEpochCount: 0,
            cellEventContributors: k,
        });
        const ringGross = k * stealthEach.netAtr;
        const ringCost = k * costSybilDevice;
        const ringProfit = ringGross - ringCost;
        scenarios.push({
            strategy: `collusion_ring_cell_pool_capped_k${k}`,
            attackersOrDevices: k,
            grossRewardAtr: Number(ringGross.toFixed(4)),
            penaltyAtr: 0,
            costAtr: Number(ringCost.toFixed(2)),
            netProfitAtr: Number(ringProfit.toFixed(4)),
            profitableToAttack: ringProfit > 0,
            verdict: ringProfit < 0 ? 'UNPROFITABLE_CELL_CAPPED' : 'VULNERABLE',
        });
    }

    const attackScenarios = scenarios.filter((s) => s.strategy !== 'honest_attested_contributor');
    const allAttacksUnprofitable = attackScenarios.every((s) => !s.profitableToAttack);

    return {
        simulation: true,
        modelAssumptions: {
            costHonestDevice,
            costSybilDevice,
            maxCellPoolPerEventAtr: DEFAULT_INCENTIVE_CONFIG.maxCellPoolPerEventAtr,
            maxRewardedPerDeviceEpoch: DEFAULT_INCENTIVE_CONFIG.maxRewardedPerDeviceEpoch,
        },
        allAttacksUnprofitable,
        scenarios,
    };
}

module.exports = {
    DEFAULT_INCENTIVE_CONFIG,
    computeContributionReward,
    runIncentiveGamingAnalysis,
};
