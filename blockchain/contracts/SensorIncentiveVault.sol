// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/**
 * @title SensorIncentiveVault
 * @notice On-chain ERC-20 testnet distribution vault for quality-weighted,
 *         consensus-confirmed citizen sensor rewards via batched epoch Merkle roots.
 */
contract SensorIncentiveVault is AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant DISTRIBUTOR_ROLE = keccak256("DISTRIBUTOR_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    IERC20 public immutable rewardToken;

    struct EpochAllocation {
        bytes32 merkleRoot;
        uint256 totalBudget;
        uint256 claimedAmount;
        bool finalized;
    }

    mapping(uint256 => EpochAllocation) public epochs;
    mapping(uint256 => mapping(address => bool)) public hasClaimed;

    event EpochPublished(uint256 indexed epochId, bytes32 indexed merkleRoot, uint256 totalBudget);
    event RewardClaimed(uint256 indexed epochId, address indexed beneficiary, uint256 amount);

    error EpochAlreadyPublished(uint256 epochId);
    error UnknownEpoch(uint256 epochId);
    error AlreadyClaimed(uint256 epochId, address beneficiary);
    error InvalidProof();
    error InsufficientVaultBalance();

    constructor(address _rewardToken, address admin) {
        require(_rewardToken != address(0) && admin != address(0), "Invalid address");
        rewardToken = IERC20(_rewardToken);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(DISTRIBUTOR_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    function publishEpoch(
        uint256 epochId,
        bytes32 merkleRoot,
        uint256 totalBudget
    ) external onlyRole(DISTRIBUTOR_ROLE) whenNotPaused {
        if (epochs[epochId].finalized) revert EpochAlreadyPublished(epochId);
        require(merkleRoot != bytes32(0) && totalBudget > 0, "Invalid epoch params");
        if (rewardToken.balanceOf(address(this)) < totalBudget) revert InsufficientVaultBalance();

        epochs[epochId] = EpochAllocation({
            merkleRoot: merkleRoot,
            totalBudget: totalBudget,
            claimedAmount: 0,
            finalized: true
        });
        emit EpochPublished(epochId, merkleRoot, totalBudget);
    }

    function claimEpochReward(
        uint256 epochId,
        uint256 amount,
        bytes32[] calldata proof
    ) external whenNotPaused nonReentrant {
        EpochAllocation storage ep = epochs[epochId];
        if (!ep.finalized) revert UnknownEpoch(epochId);
        if (hasClaimed[epochId][msg.sender]) revert AlreadyClaimed(epochId, msg.sender);

        bytes32 leaf = keccak256(abi.encodePacked("AEGIS_REWARD_V1", epochId, msg.sender, amount));
        if (!MerkleProof.verifyCalldata(proof, ep.merkleRoot, leaf)) revert InvalidProof();
        if (ep.claimedAmount + amount > ep.totalBudget) revert InsufficientVaultBalance();

        hasClaimed[epochId][msg.sender] = true;
        ep.claimedAmount += amount;

        rewardToken.safeTransfer(msg.sender, amount);
        emit RewardClaimed(epochId, msg.sender, amount);
    }
}
