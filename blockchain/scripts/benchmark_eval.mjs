import fs from "node:fs";
import path from "node:path";
import hre from "hardhat";
import * as snarkjs from "snarkjs";

const { ethers } = hre;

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
      next.push(i + 1 < cur.length ? hashPair(cur[i], cur[i + 1]) : cur[i]);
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
    const siblingIdx = idx % 2 === 1 ? idx - 1 : idx + 1;
    if (siblingIdx < cur.length) proof.push(cur[siblingIdx]);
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

async function main() {
  const [admin, o1, o2, o3] = await ethers.getSigners();
  const ReliefToken = await ethers.getContractFactory("ReliefToken");
  const token = await ReliefToken.deploy(admin.address);
  const MerkleEventAnchor = await ethers.getContractFactory("MerkleEventAnchor");
  const anchor = await MerkleEventAnchor.deploy(admin.address);
  const ParametricInsurance = await ethers.getContractFactory("ParametricInsurance");
  const insurance = await ParametricInsurance.deploy(
    await token.getAddress(),
    admin.address,
    [o1.address, o2.address, o3.address],
    2,
    7500
  );
  const Groth16Verifier = await ethers.getContractFactory("Groth16Verifier");
  const g16 = await Groth16Verifier.deploy();
  const ZKVerifier = await ethers.getContractFactory("ZKVerifier");
  const zkVerifier = await ZKVerifier.deploy(await g16.getAddress(), admin.address);

  // Fund insurance escrow
  await token.mint(admin.address, ethers.parseEther("1000"));
  await token.approve(await insurance.getAddress(), ethers.parseEther("1000"));
  await insurance.fundEscrow(ethers.parseEther("1000"));

  // Benchmark single vs batched Merkle anchoring across batch sizes N = 1, 16, 64, 128
  const batchMetrics = [];
  for (const N of [1, 16, 64, 128]) {
    const leaves = Array.from({ length: N }, (_, i) =>
      ethers.solidityPackedKeccak256(["string", "uint256"], [`bench_evt_${N}_`, i])
    );
    const { root, layers } = buildMerkleTree(leaves);
    const t0 = performance.now();
    const tx = await anchor.anchorBatch(
      root,
      N,
      1760000000000n,
      1760000000000n + BigInt(N * 1000),
      ethers.id(`meta_${N}`)
    );
    const rc = await tx.wait();
    const confirmMs = performance.now() - t0;
    const gasUsed = Number(rc.gasUsed);
    const proof = getMerkleProof(layers, 0);
    const verified = await anchor.verifyEventInclusion(batchMetrics.length + 1, leaves[0], proof);
    batchMetrics.push({
      batchSize: N,
      totalGasUsed: gasUsed,
      gasPerEvent: Number((gasUsed / N).toFixed(2)),
      localEvmConfirmMs: Number(confirmMs.toFixed(2)),
      proofSiblings: proof.length,
      onChainVerified: verified,
    });
  }

  // Benchmark 2-of-3 multi-sig parametric trigger
  const eventId = ethers.id("bench_trigger_evt");
  const zoneId = ethers.id("downtown_bridge_01");
  const payout = ethers.parseEther("50");
  const rootRef = ethers.id("bench_root_ref");
  const structHash = await insurance.computeTriggerStructHash(eventId, zoneId, 9000, payout, 10n, rootRef);
  const sorted = [o1, o2].sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));
  const sigs = await Promise.all(sorted.map((s) => s.signMessage(ethers.getBytes(structHash))));
  const tTrig0 = performance.now();
  const trigTx = await insurance.triggerWithOracleSignatures(
    eventId,
    zoneId,
    9000,
    payout,
    10n,
    rootRef,
    sigs
  );
  const trigRc = await trigTx.wait();
  const trigConfirmMs = performance.now() - tTrig0;

  // Benchmark Groth16 proving & on-chain verify
  const wasmPath = path.resolve("circuits/build/anomaly_js/anomaly.wasm");
  const zkeyPath = path.resolve("circuits/build/anomaly_final.zkey");
  const deviceSecret = 555111222333n;
  const metricBps = 8900n;
  const thresholdBps = 7500n;
  const proveTimings = [];
  let pA, pB, pC, pubSignals;
  for (let i = 0; i < 5; i++) {
    const nonce = BigInt(7000 + i);
    const t0 = performance.now();
    const out = await snarkjs.groth16.fullProve(
      {
        deviceSecret: deviceSecret.toString(),
        metricBps: metricBps.toString(),
        nonce: nonce.toString(),
        thresholdBps: thresholdBps.toString(),
        nullifier: mimc7_2(deviceSecret, nonce).toString(),
        publicCommitment: mimc7_2(mimc7_2(deviceSecret, metricBps), nonce).toString(),
      },
      wasmPath,
      zkeyPath
    );
    proveTimings.push(performance.now() - t0);
    if (i === 0) {
      const cd = await snarkjs.groth16.exportSolidityCallData(out.proof, out.publicSignals);
      [pA, pB, pC, pubSignals] = JSON.parse(`[${cd}]`);
    }
  }
  const zkTx = await zkVerifier.verifyAnomalyProof(pA, pB, pC, pubSignals);
  const zkRc = await zkTx.wait();

  const out = {
    seed: 42,
    merkleAnchoring: batchMetrics,
    parametricTrigger2of3: {
      gasUsed: Number(trigRc.gasUsed),
      localEvmConfirmMs: Number(trigConfirmMs.toFixed(2)),
    },
    groth16: {
      constraints: 432,
      hostWasmProveMsMean: Number((proveTimings.reduce((a, b) => a + b, 0) / proveTimings.length).toFixed(2)),
      onChainVerifyGasUsed: Number(zkRc.gasUsed),
    },
  };

  const outPath = path.resolve(import.meta.dirname, "../../eval/results/exp_f_blockchain_gas.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log("Saved blockchain eval metrics ->", outPath);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
