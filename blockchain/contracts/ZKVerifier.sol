// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Groth16Verifier} from "./Groth16Verifier.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/**
 * @title ZKVerifier
 * @notice On-chain wrapper around the compiled Groth16 BN254 verifier (circuits/anomaly.circom).
 *         Proves that an edge device observed metricBps >= thresholdBps bound to a private
 *         (deviceSecret, nonce) without revealing device identity or exact reading, while
 *         preventing replay via on-chain nullifier tracking.
 */
contract ZKVerifier is AccessControl, Pausable {
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    Groth16Verifier public immutable groth16;
    mapping(uint256 => bool) public usedNullifiers;
    mapping(uint256 => bool) public verifiedCommitments;

    event AnomalyZKProofVerified(
        address indexed submitter,
        uint256 indexed nullifier,
        uint256 publicCommitment,
        uint256 thresholdBps,
        uint256 timestamp
    );

    error NullifierAlreadyUsed(uint256 nullifier);
    error InvalidGroth16Proof();

    constructor(address groth16Address, address admin) {
        require(groth16Address != address(0), "Invalid Groth16 verifier");
        require(admin != address(0), "Invalid admin");
        groth16 = Groth16Verifier(groth16Address);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    /**
     * @param _pA Groth16 G1 point A
     * @param _pB Groth16 G2 point B
     * @param _pC Groth16 G1 point C
     * @param _pubSignals [thresholdBps, nullifier, publicCommitment]
     */
    function verifyAnomalyProof(
        uint256[2] calldata _pA,
        uint256[2][2] calldata _pB,
        uint256[2] calldata _pC,
        uint256[3] calldata _pubSignals
    ) external whenNotPaused returns (bool) {
        uint256 thresholdBps = _pubSignals[0];
        uint256 nullifier = _pubSignals[1];
        uint256 commitment = _pubSignals[2];

        if (usedNullifiers[nullifier]) revert NullifierAlreadyUsed(nullifier);

        bool valid = groth16.verifyProof(_pA, _pB, _pC, _pubSignals);
        if (!valid) revert InvalidGroth16Proof();

        usedNullifiers[nullifier] = true;
        verifiedCommitments[commitment] = true;

        emit AnomalyZKProofVerified(
            msg.sender,
            nullifier,
            commitment,
            thresholdBps,
            block.timestamp
        );
        return true;
    }
}
