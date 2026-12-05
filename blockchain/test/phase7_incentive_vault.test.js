import { expect } from "chai";
import hre from "hardhat";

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

describe("Phase 7 - SensorIncentiveVault ERC-20 Settlement", function () {
  it("distributes quality-weighted epoch ERC-20 rewards via Merkle proof and blocks double-claims / spoofing", async function () {
    const [admin, c1, c2, spoofUser] = await ethers.getSigners();

    const ReliefToken = await ethers.getContractFactory("ReliefToken");
    const token = await ReliefToken.deploy(admin.address);

    const Vault = await ethers.getContractFactory("SensorIncentiveVault");
    const vault = await Vault.deploy(await token.getAddress(), admin.address);

    const amt1 = ethers.parseEther("7.92");
    const amt2 = ethers.parseEther("5.40");
    const budget = amt1 + amt2;

    await token.connect(admin).mint(await vault.getAddress(), budget);

    const epochId = 1n;
    const leaf1 = ethers.solidityPackedKeccak256(
      ["string", "uint256", "address", "uint256"],
      ["AEGIS_REWARD_V1", epochId, c1.address, amt1]
    );
    const leaf2 = ethers.solidityPackedKeccak256(
      ["string", "uint256", "address", "uint256"],
      ["AEGIS_REWARD_V1", epochId, c2.address, amt2]
    );
    const { root, layers } = buildMerkleTree([leaf1, leaf2]);

    await vault.connect(admin).publishEpoch(epochId, root, budget);

    const proof1 = getMerkleProof(layers, 0);
    await vault.connect(c1).claimEpochReward(epochId, amt1, proof1);
    expect(await token.balanceOf(c1.address)).to.equal(amt1);

    // Double claim rejected
    await expect(vault.connect(c1).claimEpochReward(epochId, amt1, proof1)).to.be.revertedWithCustomError(
      vault,
      "AlreadyClaimed"
    );

    // Spoofed address/amount rejected
    await expect(vault.connect(spoofUser).claimEpochReward(epochId, amt1, proof1)).to.be.revertedWithCustomError(
      vault,
      "InvalidProof"
    );
  });
});
