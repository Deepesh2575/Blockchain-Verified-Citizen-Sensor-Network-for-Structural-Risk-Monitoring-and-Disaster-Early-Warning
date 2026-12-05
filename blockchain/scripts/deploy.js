import hre from "hardhat";

const DISALLOWED_MAINNET_CHAIN_IDS = new Set([1n, 137n, 10n, 42161n, 56n, 43114n, 8453n]);

async function main() {
  const network = await hre.ethers.provider.getNetwork();
  if (DISALLOWED_MAINNET_CHAIN_IDS.has(network.chainId)) {
    throw new Error(
      `Refusing deployment to mainnet chainId=${network.chainId}. Only local Hardhat or public testnets (e.g. Sepolia 11155111, Amoy 80002) are permitted.`
    );
  }

  const signers = await hre.ethers.getSigners();
  const deployer = signers[0];
  const oraclesRaw = process.env.ORACLE_ADDRESSES
    ? process.env.ORACLE_ADDRESSES.split(",").map((s) => s.trim()).filter(Boolean)
    : signers.slice(0, Math.min(3, signers.length)).map((s) => s.address);

  const threshold = Math.min(2, oraclesRaw.length);
  const minRiskBps = 7500;

  console.log(`Deploying Phase 6 contracts on chainId=${network.chainId} (${hre.network.name})...`);

  const ReliefToken = await hre.ethers.getContractFactory("ReliefToken");
  const reliefToken = await ReliefToken.deploy(deployer.address);
  await reliefToken.waitForDeployment();

  const MerkleEventAnchor = await hre.ethers.getContractFactory("MerkleEventAnchor");
  const merkleAnchor = await MerkleEventAnchor.deploy(deployer.address);
  await merkleAnchor.waitForDeployment();

  const Groth16Verifier = await hre.ethers.getContractFactory("Groth16Verifier");
  const groth16 = await Groth16Verifier.deploy();
  await groth16.waitForDeployment();

  const ZKVerifier = await hre.ethers.getContractFactory("ZKVerifier");
  const zkVerifier = await ZKVerifier.deploy(await groth16.getAddress(), deployer.address);
  await zkVerifier.waitForDeployment();

  const ParametricInsurance = await hre.ethers.getContractFactory("ParametricInsurance");
  const insurance = await ParametricInsurance.deploy(
    await reliefToken.getAddress(),
    deployer.address,
    oraclesRaw,
    threshold,
    minRiskBps
  );
  await insurance.waitForDeployment();

  const SensorIncentiveVault = await hre.ethers.getContractFactory("SensorIncentiveVault");
  const incentiveVault = await SensorIncentiveVault.deploy(
    await reliefToken.getAddress(),
    deployer.address
  );
  await incentiveVault.waitForDeployment();

  console.log("Deployed Contract Addresses:");
  console.log("  RELIEF_TOKEN_ADDRESS=", await reliefToken.getAddress());
  console.log("  MERKLE_ANCHOR_ADDRESS=", await merkleAnchor.getAddress());
  console.log("  GROTH16_VERIFIER_ADDRESS=", await groth16.getAddress());
  console.log("  ZK_VERIFIER_ADDRESS=", await zkVerifier.getAddress());
  console.log("  PARAMETRIC_INSURANCE_ADDRESS=", await insurance.getAddress());
  console.log("  SENSOR_INCENTIVE_VAULT_ADDRESS=", await incentiveVault.getAddress());
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
