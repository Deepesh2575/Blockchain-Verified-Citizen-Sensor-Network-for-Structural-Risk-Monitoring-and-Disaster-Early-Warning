import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as snarkjs from "snarkjs";

const rootDir = path.resolve(import.meta.dirname, "..");
const circuitsDir = path.join(rootDir, "circuits");
const buildDir = path.join(circuitsDir, "build");
const contractsDir = path.join(rootDir, "contracts");

fs.mkdirSync(buildDir, { recursive: true });

console.log("1. Compiling anomaly.circom via circom...");
execFileSync("circom", ["circuits/anomaly.circom", "--r1cs", "--wasm", "--sym", "-o", "circuits/build"], {
  cwd: rootDir,
  stdio: "inherit",
});

const ptau0 = path.join(buildDir, "pot10_0000.ptau");
const ptau1 = path.join(buildDir, "pot10_0001.ptau");
const ptauFinal = path.join(buildDir, "pot10_final.ptau");
const r1csPath = path.join(buildDir, "anomaly.r1cs");
const zkey0 = path.join(buildDir, "anomaly_0000.zkey");
const zkeyFinal = path.join(buildDir, "anomaly_final.zkey");
const vkeyPath = path.join(buildDir, "verification_key.json");
const verifierSolPath = path.join(contractsDir, "Groth16Verifier.sol");

const entropyHex = (bytes = 32) => crypto.randomBytes(bytes).toString("hex");

console.log("2. Running BN254 Powers of Tau ceremony (power 10, local reproducible setup)...");
const bn128 = await snarkjs.curves.getCurveFromName("bn128");
await snarkjs.powersOfTau.newAccumulator(bn128, 10, ptau0);
await snarkjs.powersOfTau.contribute(ptau0, ptau1, "phase6-p1", entropyHex());
await snarkjs.powersOfTau.preparePhase2(ptau1, ptauFinal);

console.log("3. Running Groth16 circuit-specific setup...");
await snarkjs.zKey.newZKey(r1csPath, ptauFinal, zkey0);
await snarkjs.zKey.contribute(zkey0, zkeyFinal, "phase6-p2", entropyHex());
const vKey = await snarkjs.zKey.exportVerificationKey(zkeyFinal);
fs.writeFileSync(vkeyPath, JSON.stringify(vKey, null, 2));

console.log("4. Exporting Solidity Groth16Verifier.sol...");
const templatesDir = path.join(rootDir, "node_modules", "snarkjs", "templates");
const groth16Template = fs.readFileSync(path.join(templatesDir, "verifier_groth16.sol.ejs"), "utf8");
let solidityCode = await snarkjs.zKey.exportSolidityVerifier(zkeyFinal, { groth16: groth16Template });
// Pin Solidity ^0.8.24 pragma cleanly
solidityCode = solidityCode.replace(/pragma solidity .*?;/, "pragma solidity ^0.8.20;");
fs.writeFileSync(verifierSolPath, solidityCode);

// Helper matching MiMC7_2(32) over BN254 scalar field for witness generation
const FR = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const mod = (a) => ((a % FR) + FR) % FR;
function pow7(x) {
  const x2 = mod(x * x);
  const x4 = mod(x2 * x2);
  const x6 = mod(x4 * x2);
  return mod(x6 * x);
}
export function mimc7_2(in0, in1, rounds = 32) {
  let state = mod(BigInt(in0));
  const k = mod(BigInt(in1));
  for (let i = 0; i < rounds; i++) {
    const c = i === 0 ? 0n : BigInt(i) * 1000003n + 42n;
    state = pow7(mod(state + k + c));
  }
  return mod(state + k);
}

const deviceSecret = 98765432101234567n;
const metricBps = 8850n;
const thresholdBps = 7500n;
const nonce = 424242n;
const nullifier = mimc7_2(deviceSecret, nonce);
const inner = mimc7_2(deviceSecret, metricBps);
const publicCommitment = mimc7_2(inner, nonce);

const wasmPath = path.join(buildDir, "anomaly_js", "anomaly.wasm");
const t0 = performance.now();
const { proof, publicSignals } = await snarkjs.groth16.fullProve(
  {
    deviceSecret: deviceSecret.toString(),
    metricBps: metricBps.toString(),
    nonce: nonce.toString(),
    thresholdBps: thresholdBps.toString(),
    nullifier: nullifier.toString(),
    publicCommitment: publicCommitment.toString(),
  },
  wasmPath,
  zkeyFinal
);
const proveMs = performance.now() - t0;

const ok = await snarkjs.groth16.verify(vKey, publicSignals, proof);
console.log(`5. Verified sample proof=${ok} | JS/WASM proving latency=${proveMs.toFixed(1)} ms`);
if (!ok) process.exit(1);
process.exit(0);
