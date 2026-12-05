const crypto = require('crypto');
const { ethers } = require('ethers');

const DISALLOWED_MAINNET_CHAIN_IDS = new Set([1n, 137n, 10n, 42161n, 56n, 43114n, 8453n]);

const MERKLE_ANCHOR_ABI = [
    'function anchorBatch(bytes32 merkleRoot, uint32 eventCount, uint64 windowStartMs, uint64 windowEndMs, bytes32 metadataHash) external returns (uint256 batchId)',
    'function verifyEventInclusion(uint256 batchId, bytes32 leafHash, bytes32[] calldata proof) external view returns (bool)',
    'function nextBatchId() external view returns (uint256)',
    'event BatchAnchored(uint256 indexed batchId, bytes32 indexed merkleRoot, uint32 eventCount, uint64 windowStartMs, uint64 windowEndMs, bytes32 metadataHash, address indexed anchoredBy)',
];

const PARAMETRIC_INSURANCE_ABI = [
    'function triggerWithOracleSignatures(bytes32 eventId, bytes32 zoneId, uint32 riskScoreBps, uint256 payoutPerCitizen, uint256 maxBeneficiaries, bytes32 merkleRoot, bytes[] calldata signatures) external',
    'function computeTriggerStructHash(bytes32 eventId, bytes32 zoneId, uint32 riskScoreBps, uint256 payoutPerCitizen, uint256 maxBeneficiaries, bytes32 merkleRoot) external view returns (bytes32)',
    'function oracleThreshold() external view returns (uint256)',
    'function disasterEvents(bytes32 eventId) external view returns (bytes32 id, bytes32 zoneId, uint32 riskScoreBps, uint256 payoutPerCitizen, uint256 maxBeneficiaries, uint256 claimsPaid, bytes32 merkleRoot, uint64 triggeredAt, bool triggered)',
];

/**
 * Deterministic leaf commitment compatible with Solidity abi.encodePacked & OpenZeppelin MerkleProof.
 */
function computeEventLeafHash(evt) {
    const riskBps = Math.max(0, Math.min(10000, Math.round(Number(evt.finalRiskScore ?? 0) * 10000)));
    return ethers.solidityPackedKeccak256(
        ['string', 'string', 'string', 'uint64', 'string', 'uint32', 'string'],
        [
            'AEGIS_EVENT_V1',
            String(evt.eventId),
            String(evt.sensorRef || ''),
            BigInt(Math.max(0, Math.trunc(Number(evt.timestampMs ?? 0)))),
            String(evt.geohash || ''),
            riskBps,
            String(evt.ledgerHash || ''),
        ]
    );
}

function hashSortedPair(a, b) {
    return BigInt(a) <= BigInt(b)
        ? ethers.solidityPackedKeccak256(['bytes32', 'bytes32'], [a, b])
        : ethers.solidityPackedKeccak256(['bytes32', 'bytes32'], [b, a]);
}

function buildMerkleTree(leaves) {
    if (!Array.isArray(leaves) || leaves.length === 0) {
        throw new Error('Cannot build Merkle tree from empty leaf set');
    }
    const layers = [leaves.slice()];
    while (layers[layers.length - 1].length > 1) {
        const cur = layers[layers.length - 1];
        const next = [];
        for (let i = 0; i < cur.length; i += 2) {
            if (i + 1 < cur.length) {
                next.push(hashSortedPair(cur[i], cur[i + 1]));
            } else {
                next.push(cur[i]);
            }
        }
        layers.push(next);
    }
    return {
        root: layers[layers.length - 1][0],
        layers,
    };
}

function getMerkleProof(layers, index) {
    const proof = [];
    let idx = index;
    for (let level = 0; level < layers.length - 1; level++) {
        const cur = layers[level];
        const isRight = idx % 2 === 1;
        const siblingIdx = isRight ? idx - 1 : idx + 1;
        if (siblingIdx < cur.length) {
            proof.push(cur[siblingIdx]);
        }
        idx = Math.floor(idx / 2);
    }
    return proof;
}

function verifyMerkleProof(leafHash, proof, expectedRoot) {
    let computed = leafHash;
    for (const sibling of proof || []) {
        computed = hashSortedPair(computed, sibling);
    }
    return computed.toLowerCase() === String(expectedRoot).toLowerCase();
}

async function assertTestnetProvider(provider) {
    const net = await provider.getNetwork();
    if (DISALLOWED_MAINNET_CHAIN_IDS.has(net.chainId)) {
        throw new Error(`Refusing mainnet chainId=${net.chainId}; only testnet or local EVM allowed`);
    }
    return net;
}

/**
 * Anchors a computed Merkle root on MerkleEventAnchor if RPC & contract config are supplied.
 * Returns honest LOCAL_MERKLE_ONLY status when no blockchain RPC is configured.
 */
async function anchorMerkleBatch(events, blockchainConfig = {}) {
    if (!Array.isArray(events) || events.length === 0) {
        return null;
    }
    const leaves = events.map((e) => computeEventLeafHash(e));
    const { root, layers } = buildMerkleTree(leaves);

    const timestamps = events.map((e) => Number(e.timestampMs || Date.now()));
    const windowStartMs = Math.min(...timestamps);
    const windowEndMs = Math.max(...timestamps);
    const metadataHash = `0x${crypto
        .createHash('sha256')
        .update(JSON.stringify({ count: events.length, windowStartMs, windowEndMs }))
        .digest('hex')}`;

    const leavesAndProofs = events.map((evt, idx) => ({
        eventId: evt.eventId,
        leafHash: leaves[idx],
        proof: getMerkleProof(layers, idx),
    }));

    const rpcUrl = blockchainConfig.rpcUrl ?? process.env.BLOCKCHAIN_RPC_URL ?? '';
    const anchorAddress = blockchainConfig.merkleAnchorAddress ?? process.env.MERKLE_ANCHOR_ADDRESS ?? '';
    const anchorPrivateKey = blockchainConfig.anchorPrivateKey ?? process.env.ANCHOR_PRIVATE_KEY ?? '';

    if (!rpcUrl || !anchorAddress || !anchorPrivateKey) {
        return {
            merkleRoot: root,
            eventCount: events.length,
            windowStartMs,
            windowEndMs,
            metadataHash,
            anchorStatus: 'LOCAL_MERKLE_ONLY',
            chainId: null,
            contractAddress: null,
            txHash: null,
            onChainBatchId: null,
            gasUsed: null,
            confirmationMs: null,
            leavesAndProofs,
        };
    }

    const provider = blockchainConfig.provider || new ethers.JsonRpcProvider(rpcUrl);
    const net = await assertTestnetProvider(provider);
    const signer = new ethers.Wallet(anchorPrivateKey, provider);
    const contract = new ethers.Contract(anchorAddress, MERKLE_ANCHOR_ABI, signer);

    const t0 = performance.now();
    const tx = await contract.anchorBatch(
        root,
        events.length,
        windowStartMs,
        windowEndMs,
        metadataHash
    );
    const receipt = await tx.wait();
    const confirmationMs = Math.round(performance.now() - t0);

    let onChainBatchId = null;
    for (const log of receipt.logs || []) {
        try {
            const parsed = contract.interface.parseLog(log);
            if (parsed && parsed.name === 'BatchAnchored') {
                onChainBatchId = Number(parsed.args.batchId);
                break;
            }
        } catch {
            // ignore unrelated logs
        }
    }

    return {
        merkleRoot: root,
        eventCount: events.length,
        windowStartMs,
        windowEndMs,
        metadataHash,
        anchorStatus: 'ANCHORED_ON_CHAIN',
        chainId: net.chainId.toString(),
        contractAddress: anchorAddress,
        txHash: receipt.hash,
        onChainBatchId,
        gasUsed: receipt.gasUsed.toString(),
        confirmationMs,
        leavesAndProofs,
    };
}

/**
 * Triggers a k-of-n multi-oracle payout on ParametricInsurance (testnet only).
 */
async function triggerParametricPayoutOnChain(params, blockchainConfig = {}) {
    const rpcUrl = blockchainConfig.rpcUrl ?? process.env.BLOCKCHAIN_RPC_URL ?? '';
    const contractAddress =
        blockchainConfig.parametricInsuranceAddress ?? process.env.PARAMETRIC_INSURANCE_ADDRESS ?? '';
    const oracleKeysRaw =
        blockchainConfig.oraclePrivateKeys ??
        (process.env.ORACLE_PRIVATE_KEYS ? process.env.ORACLE_PRIVATE_KEYS.split(',') : []);
    const oracleKeys = (Array.isArray(oracleKeysRaw) ? oracleKeysRaw : [])
        .map((k) => k.trim())
        .filter(Boolean);

    if (!rpcUrl || !contractAddress || oracleKeys.length === 0) {
        return {
            triggeredOnChain: false,
            status: 'BLOCKCHAIN_UNCONFIGURED',
            txHash: null,
        };
    }

    const provider = blockchainConfig.provider || new ethers.JsonRpcProvider(rpcUrl);
    const net = await assertTestnetProvider(provider);

    const wallets = oracleKeys.map((k) => new ethers.Wallet(k, provider));
    wallets.sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));

    const insurance = new ethers.Contract(contractAddress, PARAMETRIC_INSURANCE_ABI, wallets[0]);
    const threshold = Number(await insurance.oracleThreshold());
    if (wallets.length < threshold) {
        throw new Error(`Configured ${wallets.length} oracle keys, below contract oracleThreshold=${threshold}`);
    }

    const eventBytes32 = ethers.id(String(params.eventId));
    const zoneBytes32 = ethers.id(String(params.zoneId || 'unknown_zone'));
    const riskScoreBps = Math.max(0, Math.min(10000, Math.round(Number(params.riskScore ?? 0) * 10000)));
    const payoutWei = BigInt(params.payoutWei ?? ethers.parseEther('50'));
    const maxBeneficiaries = BigInt(params.maxBeneficiaries ?? 10);
    const merkleRoot = params.merkleRoot || ethers.ZeroHash;

    const structHash = await insurance.computeTriggerStructHash(
        eventBytes32,
        zoneBytes32,
        riskScoreBps,
        payoutWei,
        maxBeneficiaries,
        merkleRoot
    );

    const sigs = [];
    for (const w of wallets.slice(0, threshold)) {
        sigs.push(await w.signMessage(ethers.getBytes(structHash)));
    }

    const t0 = performance.now();
    const tx = await insurance.triggerWithOracleSignatures(
        eventBytes32,
        zoneBytes32,
        riskScoreBps,
        payoutWei,
        maxBeneficiaries,
        merkleRoot,
        sigs
    );
    const receipt = await tx.wait();
    const confirmationMs = Math.round(performance.now() - t0);

    return {
        triggeredOnChain: true,
        status: 'TRIGGERED_ON_CHAIN',
        chainId: net.chainId.toString(),
        contractAddress,
        txHash: receipt.hash,
        gasUsed: receipt.gasUsed.toString(),
        confirmationMs,
        oracleSignersUsed: wallets.slice(0, threshold).map((w) => w.address),
    };
}

module.exports = {
    DISALLOWED_MAINNET_CHAIN_IDS,
    MERKLE_ANCHOR_ABI,
    PARAMETRIC_INSURANCE_ABI,
    computeEventLeafHash,
    hashSortedPair,
    buildMerkleTree,
    getMerkleProof,
    verifyMerkleProof,
    anchorMerkleBatch,
    triggerParametricPayoutOnChain,
};
