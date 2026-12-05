import { expect } from "chai";
import hre from "hardhat";
import path from "node:path";
import * as snarkjs from "snarkjs";

const { ethers } = hre;

// Sorted-pair Keccak256 Merkle tree matching OpenZeppelin MerkleProof.sol
function hashPair(a, b) {
  return BigInt(a) <= BigInt(b)
    ? ethers.solidityPackedKeccak256(["bytes32", "bytes32"], [a, b])
    : ethers.solidityPackedKeccak256(["bytes32", "bytes32"], [b, a]);
}

function buildMerkleTree(leaves) {
  const layers = [leaves.slice()];
  while (layers[layers.length - 1].length > 1) {
    const cur = layers[layers.length - 1];
    const next = [];
    for (let i = 0; i < cur.length; i += 2) {
      if (i + 1 < cur.length) {
        next.push(hashPair(cur[i], cur[i + 1]));
      } else {
        next.push(cur[i]);
      }
    }
    layers.push(next);
  }
  return { root: layers[layers.length - 1][0], layers };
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

const BN254_FR = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const modFr = (a) => ((a % BN254_FR) + BN254_FR) % BN254_FR;
function pow7(x) {
  const x2 = modFr(x * x);
  const x4 = modFr(x2 * x2);
  const x6 = modFr(x4 * x2);
  return modFr(x6 * x);
}
function mimc7_2(in0, in1, rounds = 32) {
  let state = modFr(BigInt(in0));
  const k = modFr(BigInt(in1));
  for (let i = 0; i < rounds; i++) {
    const c = i === 0 ? 0n : BigInt(i) * 1000003n + 42n;
    state = pow7(modFr(state + k + c));
  }
  return modFr(state + k);
}

describe("Phase 6 - ParametricInsurance, MerkleEventAnchor & Real Groth16 ZKVerifier", function () {
  this.timeout(60_000);

  it("enforces k-of-n oracle threshold, rejects duplicate/existing eventId, checks escrow & citizen pull-payment", async function () {
    const [admin, oracle1, oracle2, oracle3, citizen1, citizenLate, citizenOtherZone, outsider] =
      await ethers.getSigners();

    const ReliefToken = await ethers.getContractFactory("ReliefToken");
    const token = await ReliefToken.deploy(admin.address);

    const ParametricInsurance = await ethers.getContractFactory("ParametricInsurance");
    const insurance = await ParametricInsurance.deploy(
      await token.getAddress(),
      admin.address,
      [oracle1.address, oracle2.address, oracle3.address],
      2,
      7500
    );

    const zoneBridge = ethers.id("downtown_bridge_01");
    const zoneTower = ethers.id("residential_tower_7b");
    const eventId = ethers.id("evt_quake_2026_001");
    const merkleRoot = ethers.id("batch_root_001");
    const payoutPerCitizen = ethers.parseEther("100");
    const maxBeneficiaries = 5n;

    // Register citizen1 before event trigger
    await insurance.connect(admin).registerCitizen(citizen1.address, zoneBridge, ethers.parseEther("250"));
    await insurance.connect(admin).registerCitizen(citizenOtherZone.address, zoneTower, ethers.parseEther("250"));

    // Mint & fund escrow (needs at least 5 * 100 = 500 tokens)
    await token.connect(admin).mint(admin.address, ethers.parseEther("400"));
    await token.connect(admin).approve(await insurance.getAddress(), ethers.parseEther("400"));
    await insurance.connect(admin).fundEscrow(ethers.parseEther("400"));

    // Non-oracle access control check
    await expect(
      insurance.connect(outsider).submitOracleVote(eventId, zoneBridge, 8800, payoutPerCitizen, maxBeneficiaries, merkleRoot)
    ).to.be.revertedWithCustomError(insurance, "AccessControlUnauthorizedAccount");

    // Low risk score rejected
    await expect(
      insurance.connect(oracle1).submitOracleVote(eventId, zoneBridge, 6000, payoutPerCitizen, maxBeneficiaries, merkleRoot)
    ).to.be.revertedWithCustomError(insurance, "InvalidRiskScore");

    // 1st oracle vote passes (1/2) — not yet triggered
    await insurance.connect(oracle1).submitOracleVote(eventId, zoneBridge, 8800, payoutPerCitizen, maxBeneficiaries, merkleRoot);
    expect((await insurance.disasterEvents(eventId)).triggered).to.equal(false);

    // Same oracle voting twice reverts
    await expect(
      insurance.connect(oracle1).submitOracleVote(eventId, zoneBridge, 8800, payoutPerCitizen, maxBeneficiaries, merkleRoot)
    ).to.be.revertedWithCustomError(insurance, "AlreadyVoted");

    // Conflicting parameters from oracle2 revert
    await expect(
      insurance.connect(oracle2).submitOracleVote(eventId, zoneBridge, 9100, payoutPerCitizen, maxBeneficiaries, merkleRoot)
    ).to.be.revertedWithCustomError(insurance, "ConflictingOracleProposal");

    // 2nd vote with insufficient escrow (400 < 500) reverts InsufficientEscrow
    await expect(
      insurance.connect(oracle2).submitOracleVote(eventId, zoneBridge, 8800, payoutPerCitizen, maxBeneficiaries, merkleRoot)
    ).to.be.revertedWithCustomError(insurance, "InsufficientEscrow");

    // Top up escrow to 600 tokens and finalize 2-of-3 quorum
    await token.connect(admin).mint(admin.address, ethers.parseEther("200"));
    await token.connect(admin).approve(await insurance.getAddress(), ethers.parseEther("200"));
    await insurance.connect(admin).fundEscrow(ethers.parseEther("200"));

    const triggerTx = await insurance
      .connect(oracle2)
      .submitOracleVote(eventId, zoneBridge, 8800, payoutPerCitizen, maxBeneficiaries, merkleRoot);
    const triggerReceipt = await triggerTx.wait();
    console.log(`    [Metric] 2-of-3 Parametric Trigger gasUsed=${triggerReceipt.gasUsed}`);

    expect((await insurance.disasterEvents(eventId)).triggered).to.equal(true);
    expect(await insurance.totalReservedEscrow()).to.equal(ethers.parseEther("500"));

    // Double-trigger / existing eventId MUST be rejected on BOTH voting & multi-sig paths
    await expect(
      insurance.connect(oracle3).submitOracleVote(eventId, zoneBridge, 8800, payoutPerCitizen, maxBeneficiaries, merkleRoot)
    ).to.be.revertedWithCustomError(insurance, "EventAlreadyTriggered");

    // Advance block timestamp & register citizenLate AFTER trigger => ineligible
    await ethers.provider.send("evm_increaseTime", [10]);
    await ethers.provider.send("evm_mine");
    await insurance.connect(admin).registerCitizen(citizenLate.address, zoneBridge, ethers.parseEther("250"));

    await expect(insurance.connect(citizenLate).claimPayout(eventId)).to.be.revertedWithCustomError(
      insurance,
      "IneligibleCitizen"
    );
    await expect(insurance.connect(citizenOtherZone).claimPayout(eventId)).to.be.revertedWithCustomError(
      insurance,
      "IneligibleCitizen"
    );

    // Eligible citizen claims once via pull-payment
    const beforeBal = await token.balanceOf(citizen1.address);
    await insurance.connect(citizen1).claimPayout(eventId);
    const afterBal = await token.balanceOf(citizen1.address);
    expect(afterBal - beforeBal).to.equal(payoutPerCitizen);

    // Replay claim reverts
    await expect(insurance.connect(citizen1).claimPayout(eventId)).to.be.revertedWithCustomError(
      insurance,
      "AlreadyClaimed"
    );

    // Pausable test
    await insurance.connect(admin).pause();
    await expect(insurance.connect(outsider).claimPayout(eventId)).to.be.revertedWithCustomError(
      insurance,
      "EnforcedPause"
    );
    await insurance.connect(admin).unpause();
  });

  it("verifies k-of-n ECDSA oracle signatures atomically and blocks reentrancy attacks on pull-payment", async function () {
    const [admin, o1, o2, o3, citizen] = await ethers.getSigners();
    const CallbackToken = await ethers.getContractFactory("CallbackReliefToken");
    const cbToken = await CallbackToken.deploy();

    const ParametricInsurance = await ethers.getContractFactory("ParametricInsurance");
    const insurance = await ParametricInsurance.deploy(
      await cbToken.getAddress(),
      admin.address,
      [o1.address, o2.address, o3.address],
      2,
      7500
    );

    const zone = ethers.id("metro_line_b");
    const eventId = ethers.id("evt_multisig_reentrancy");
    const merkleRoot = ethers.id("root_ms_01");
    const payout = ethers.parseEther("50");

    await insurance.connect(admin).registerCitizen(citizen.address, zone, ethers.parseEther("100"));
    await cbToken.mint(admin.address, ethers.parseEther("200"));
    await cbToken.connect(admin).approve(await insurance.getAddress(), ethers.parseEther("200"));
    await insurance.connect(admin).fundEscrow(ethers.parseEther("200"));

    const structHash = await insurance.computeTriggerStructHash(eventId, zone, 9200, payout, 2n, merkleRoot);

    // Sort signers ascending by numeric address as required by contract duplicate-prevention check
    const sortedOracles = [o1, o3].sort((a, b) =>
      BigInt(a.address) < BigInt(b.address) ? -1 : 1
    );
    const sig0 = await sortedOracles[0].signMessage(ethers.getBytes(structHash));
    const sig1 = await sortedOracles[1].signMessage(ethers.getBytes(structHash));

    // 1-of-2 fails quorum
    await expect(
      insurance.triggerWithOracleSignatures(eventId, zone, 9200, payout, 2n, merkleRoot, [sig0])
    ).to.be.revertedWithCustomError(insurance, "InsufficientOracleQuorum");

    // Duplicate signer fails DuplicateOrUnsortedSigner
    await expect(
      insurance.triggerWithOracleSignatures(eventId, zone, 9200, payout, 2n, merkleRoot, [sig0, sig0])
    ).to.be.revertedWithCustomError(insurance, "DuplicateOrUnsortedSigner");

    // Valid 2-of-3 atomic multi-sig succeeds
    await insurance.triggerWithOracleSignatures(eventId, zone, 9200, payout, 2n, merkleRoot, [sig0, sig1]);

    // Replay of same eventId via multi-sig fails EventAlreadyTriggered
    await expect(
      insurance.triggerWithOracleSignatures(eventId, zone, 9200, payout, 2n, merkleRoot, [sig0, sig1])
    ).to.be.revertedWithCustomError(insurance, "EventAlreadyTriggered");

    // Arm callback token to attempt reentrant claimPayout inside ERC20.transfer
    await cbToken.armAttack(await insurance.getAddress(), eventId);
    await insurance.connect(citizen).claimPayout(eventId);
    expect(await cbToken.reentrancyAttempted()).to.equal(true);
    expect(await cbToken.reentrancySucceeded()).to.equal(false);
    expect(await cbToken.balanceOf(citizen.address)).to.equal(payout);
  });

  it("anchors batched event Merkle roots on-chain, verifies proofs, and measures amortized batch gas", async function () {
    const [admin, outsider] = await ethers.getSigners();
    const MerkleEventAnchor = await ethers.getContractFactory("MerkleEventAnchor");
    const anchor = await MerkleEventAnchor.deploy(admin.address);

    const N = 64;
    const leaves = [];
    for (let i = 0; i < N; i++) {
      leaves.push(
        ethers.solidityPackedKeccak256(
          ["string", "string", "uint64", "uint32"],
          ["AEGIS_EVENT_V1", `evt_batch_${i}`, 1760000000000 + i * 1000, 8200]
        )
      );
    }
    const { root, layers } = buildMerkleTree(leaves);

    await expect(
      anchor.connect(outsider).anchorBatch(root, N, 1760000000000n, 1760000064000n, ethers.id("meta"))
    ).to.be.revertedWithCustomError(anchor, "AccessControlUnauthorizedAccount");

    const txSingle = await anchor
      .connect(admin)
      .anchorBatch(leaves[0], 1, 1760000000000n, 1760000001000n, ethers.id("single"));
    const receiptSingle = await txSingle.wait();

    const tAnchor0 = performance.now();
    const tx = await anchor.connect(admin).anchorBatch(root, N, 1760000000000n, 1760000064000n, ethers.id("meta"));
    const receipt = await tx.wait();
    const anchorConfirmMs = performance.now() - tAnchor0;
    const singleEventGas = Number(receiptSingle.gasUsed);
    const amortizedGas = Number(receipt.gasUsed) / N;
    console.log(
      `    [Metric] Single-event anchor gasUsed=${singleEventGas} vs Batch(N=${N}) gasUsed=${receipt.gasUsed} (${amortizedGas.toFixed(1)} gas/event, ${(singleEventGas / amortizedGas).toFixed(1)}x reduction, local EVM confirm=${anchorConfirmMs.toFixed(2)} ms)`
    );
    expect(amortizedGas).to.be.lessThan(singleEventGas / 10);

    // Duplicate root rejected
    await expect(
      anchor.connect(admin).anchorBatch(root, N, 1760000000000n, 1760000064000n, ethers.id("meta"))
    ).to.be.revertedWithCustomError(anchor, "DuplicateMerkleRoot");

    // Verify inclusion for arbitrary indices (batchId=2 since batchId=1 was single-event baseline)
    for (const idx of [0, 17, 63]) {
      const proof = getMerkleProof(layers, idx);
      expect(await anchor.verifyEventInclusion(2, leaves[idx], proof)).to.equal(true);
      expect(await anchor.verifyEventInclusion(2, ethers.id("forged_leaf"), proof)).to.equal(false);
    }
  });

  it("verifies real Circom Groth16 proof on-chain, rejects below-threshold & replays, and measures gas & prove time", async function () {
    const [admin] = await ethers.getSigners();
    const Groth16Verifier = await ethers.getContractFactory("Groth16Verifier");
    const g16 = await Groth16Verifier.deploy();
    const ZKVerifier = await ethers.getContractFactory("ZKVerifier");
    const zkVerifier = await ZKVerifier.deploy(await g16.getAddress(), admin.address);

    const wasmPath = path.resolve("circuits/build/anomaly_js/anomaly.wasm");
    const zkeyPath = path.resolve("circuits/build/anomaly_final.zkey");

    const deviceSecret = 777123456789n;
    const metricBps = 8950n;
    const thresholdBps = 7500n;
    const nonce = 109283n;
    const nullifier = mimc7_2(deviceSecret, nonce);
    const commitment = mimc7_2(mimc7_2(deviceSecret, metricBps), nonce);

    // Benchmark proving latency across 3 runs
    const timings = [];
    let lastProof;
    let lastSignals;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const out = await snarkjs.groth16.fullProve(
        {
          deviceSecret: deviceSecret.toString(),
          metricBps: metricBps.toString(),
          nonce: (nonce + BigInt(i)).toString(),
          thresholdBps: thresholdBps.toString(),
          nullifier: mimc7_2(deviceSecret, nonce + BigInt(i)).toString(),
          publicCommitment: mimc7_2(mimc7_2(deviceSecret, metricBps), nonce + BigInt(i)).toString(),
        },
        wasmPath,
        zkeyPath
      );
      timings.push(performance.now() - t0);
      if (i === 0) {
        lastProof = out.proof;
        lastSignals = out.publicSignals;
      }
    }
    const avgProveMs = timings.reduce((a, b) => a + b, 0) / timings.length;

    const calldataStr = await snarkjs.groth16.exportSolidityCallData(lastProof, lastSignals);
    const argv = JSON.parse(`[${calldataStr}]`);
    const [pA, pB, pC, pubSignals] = argv;

    const tx = await zkVerifier.verifyAnomalyProof(pA, pB, pC, pubSignals);
    const receipt = await tx.wait();
    console.log(
      `    [Metric] Groth16 host WASM mean prove=${avgProveMs.toFixed(1)} ms | on-chain verify gasUsed=${receipt.gasUsed}`
    );

    expect(await zkVerifier.usedNullifiers(nullifier)).to.equal(true);
    expect(await zkVerifier.verifiedCommitments(commitment)).to.equal(true);

    // Nullifier replay blocked
    await expect(zkVerifier.verifyAnomalyProof(pA, pB, pC, pubSignals)).to.be.revertedWithCustomError(
      zkVerifier,
      "NullifierAlreadyUsed"
    );

    // Tampered public commitment with fresh nullifier rejected by BN254 pairing check
    const forgedSignals = [pubSignals[0], BigInt(pubSignals[1]) + 1n, BigInt(pubSignals[2]) + 1n];
    await expect(zkVerifier.verifyAnomalyProof(pA, pB, pC, forgedSignals)).to.be.revertedWithCustomError(
      zkVerifier,
      "InvalidGroth16Proof"
    );

    // Below-threshold reading cannot produce a valid proof
    let failedConstraint = false;
    try {
      await snarkjs.groth16.fullProve(
        {
          deviceSecret: deviceSecret.toString(),
          metricBps: "6000", // < 7500!
          nonce: "999999",
          thresholdBps: thresholdBps.toString(),
          nullifier: mimc7_2(deviceSecret, 999999n).toString(),
          publicCommitment: mimc7_2(mimc7_2(deviceSecret, 6000n), 999999n).toString(),
        },
        wasmPath,
        zkeyPath
      );
    } catch {
      failedConstraint = true;
    }
    expect(failedConstraint).to.equal(true);
  });
});
