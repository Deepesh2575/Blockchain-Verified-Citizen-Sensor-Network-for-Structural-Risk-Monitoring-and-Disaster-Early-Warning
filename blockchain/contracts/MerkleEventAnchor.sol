// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/**
 * @title MerkleEventAnchor
 * @notice Anchors Merkle roots of batched verified sensor events on-chain rather than
 *         sending one transaction per telemetry event, reducing amortized gas overhead.
 *         Supports on-chain inclusion verification matching OpenZeppelin sorted-pair keccak256 proofs.
 */
contract MerkleEventAnchor is AccessControl, Pausable {
    bytes32 public constant ANCHOR_ROLE = keccak256("ANCHOR_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    struct AnchoredBatch {
        bytes32 merkleRoot;
        uint32 eventCount;
        uint64 windowStartMs;
        uint64 windowEndMs;
        bytes32 metadataHash;
        uint64 anchoredAt;
        address anchoredBy;
    }

    uint256 public nextBatchId = 1;
    mapping(uint256 => AnchoredBatch) public batches;
    mapping(bytes32 => uint256) public rootToBatchId;

    event BatchAnchored(
        uint256 indexed batchId,
        bytes32 indexed merkleRoot,
        uint32 eventCount,
        uint64 windowStartMs,
        uint64 windowEndMs,
        bytes32 metadataHash,
        address indexed anchoredBy
    );

    error EmptyMerkleRoot();
    error DuplicateMerkleRoot(bytes32 root);
    error InvalidBatchSize();
    error InvalidTimeWindow();
    error UnknownBatch(uint256 batchId);

    constructor(address admin) {
        require(admin != address(0), "Invalid admin");
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(ANCHOR_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    function anchorBatch(
        bytes32 merkleRoot,
        uint32 eventCount,
        uint64 windowStartMs,
        uint64 windowEndMs,
        bytes32 metadataHash
    ) external onlyRole(ANCHOR_ROLE) whenNotPaused returns (uint256 batchId) {
        if (merkleRoot == bytes32(0)) revert EmptyMerkleRoot();
        if (rootToBatchId[merkleRoot] != 0) revert DuplicateMerkleRoot(merkleRoot);
        if (eventCount == 0) revert InvalidBatchSize();
        if (windowEndMs < windowStartMs) revert InvalidTimeWindow();

        batchId = nextBatchId++;
        batches[batchId] = AnchoredBatch({
            merkleRoot: merkleRoot,
            eventCount: eventCount,
            windowStartMs: windowStartMs,
            windowEndMs: windowEndMs,
            metadataHash: metadataHash,
            anchoredAt: uint64(block.timestamp),
            anchoredBy: msg.sender
        });
        rootToBatchId[merkleRoot] = batchId;

        emit BatchAnchored(
            batchId,
            merkleRoot,
            eventCount,
            windowStartMs,
            windowEndMs,
            metadataHash,
            msg.sender
        );
    }

    function verifyEventInclusion(
        uint256 batchId,
        bytes32 leafHash,
        bytes32[] calldata proof
    ) external view returns (bool) {
        AnchoredBatch storage b = batches[batchId];
        if (b.merkleRoot == bytes32(0)) revert UnknownBatch(batchId);
        return MerkleProof.verifyCalldata(proof, b.merkleRoot, leafHash);
    }
}
