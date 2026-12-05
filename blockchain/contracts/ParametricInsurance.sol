// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

/**
 * @title ParametricInsurance
 * @notice Escrowed, k-of-n multi-oracle, pull-payment parametric relief contract.
 *         - Uses bytes32 event/zone IDs and fixed-point basis-point scores (0..10000 bps).
 *         - Strictly rejects duplicate/already-triggered eventIds (fixes double-trigger flaw).
 *         - Enforces multi-oracle threshold (via multi-sig ECDSA or k distinct oracle votes).
 *         - Maintains a citizen policy registry with pre-event timestamp eligibility.
 *         - Uses pull-payment claims protected by ReentrancyGuard & SafeERC20.
 */
contract ParametricInsurance is AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant ORACLE_ROLE = keccak256("ORACLE_ROLE");
    bytes32 public constant REGISTRAR_ROLE = keccak256("REGISTRAR_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    uint32 public constant MAX_BPS = 10_000;

    IERC20 public immutable reliefToken;
    uint256 public oracleThreshold;
    uint32 public minRiskScoreBps;
    uint256 public totalReservedEscrow;

    struct CitizenPolicy {
        bytes32 zoneId;
        uint256 maxCoverage;
        uint64 registeredAt;
        bool active;
    }

    struct OracleProposal {
        bytes32 proposalHash;
        bytes32 zoneId;
        uint32 riskScoreBps;
        uint256 payoutPerCitizen;
        uint256 maxBeneficiaries;
        bytes32 merkleRoot;
        uint256 voteCount;
    }

    struct DisasterTrigger {
        bytes32 eventId;
        bytes32 zoneId;
        uint32 riskScoreBps;
        uint256 payoutPerCitizen;
        uint256 maxBeneficiaries;
        uint256 claimsPaid;
        bytes32 merkleRoot;
        uint64 triggeredAt;
        bool triggered;
    }

    mapping(address => CitizenPolicy) public citizens;
    mapping(bytes32 => DisasterTrigger) public disasterEvents;
    mapping(bytes32 => OracleProposal) public proposals;
    mapping(bytes32 => mapping(address => bool)) public hasOracleVoted;
    mapping(bytes32 => mapping(address => bool)) public hasCitizenClaimed;

    event EscrowFunded(address indexed funder, uint256 amount);
    event CitizenRegistered(address indexed citizen, bytes32 indexed zoneId, uint256 maxCoverage, uint64 registeredAt);
    event CitizenDeactivated(address indexed citizen);
    event OracleThresholdUpdated(uint256 oldThreshold, uint256 newThreshold);
    event MinRiskScoreUpdated(uint32 oldMinBps, uint32 newMinBps);
    event OracleVoteRecorded(bytes32 indexed eventId, address indexed oracle, uint256 voteCount, uint256 threshold);
    event DisasterTriggered(
        bytes32 indexed eventId,
        bytes32 indexed zoneId,
        uint32 riskScoreBps,
        uint256 payoutPerCitizen,
        uint256 maxBeneficiaries,
        bytes32 merkleRoot
    );
    event ClaimPaid(bytes32 indexed eventId, address indexed citizen, uint256 amount);

    error InvalidAddress();
    error InvalidThreshold();
    error InvalidRiskScore(uint32 riskScoreBps, uint32 requiredMinBps);
    error InvalidEventId();
    error EventAlreadyTriggered(bytes32 eventId);
    error AlreadyVoted(bytes32 eventId, address oracle);
    error ConflictingOracleProposal(bytes32 eventId);
    error InsufficientOracleQuorum(uint256 validSigners, uint256 required);
    error DuplicateOrUnsortedSigner();
    error InvalidOracleSigner(address recovered);
    error InsufficientEscrow(uint256 required, uint256 available);
    error EventNotTriggered(bytes32 eventId);
    error IneligibleCitizen(address citizen);
    error AlreadyClaimed(bytes32 eventId, address citizen);
    error MaxBeneficiariesReached(bytes32 eventId);
    error InvalidAmount();

    constructor(
        address _reliefToken,
        address admin,
        address[] memory initialOracles,
        uint256 _oracleThreshold,
        uint32 _minRiskScoreBps
    ) {
        if (_reliefToken == address(0) || admin == address(0)) revert InvalidAddress();
        if (_oracleThreshold == 0 || _oracleThreshold > initialOracles.length) revert InvalidThreshold();
        if (_minRiskScoreBps > MAX_BPS) revert InvalidThreshold();

        reliefToken = IERC20(_reliefToken);
        oracleThreshold = _oracleThreshold;
        minRiskScoreBps = _minRiskScoreBps;

        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(REGISTRAR_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);

        for (uint256 i = 0; i < initialOracles.length; i++) {
            if (initialOracles[i] == address(0)) revert InvalidAddress();
            _grantRole(ORACLE_ROLE, initialOracles[i]);
        }
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    function setOracleThreshold(uint256 newThreshold) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newThreshold == 0) revert InvalidThreshold();
        uint256 old = oracleThreshold;
        oracleThreshold = newThreshold;
        emit OracleThresholdUpdated(old, newThreshold);
    }

    function setMinRiskScoreBps(uint32 newMinBps) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newMinBps > MAX_BPS) revert InvalidThreshold();
        uint32 old = minRiskScoreBps;
        minRiskScoreBps = newMinBps;
        emit MinRiskScoreUpdated(old, newMinBps);
    }

    function availableEscrow() public view returns (uint256) {
        uint256 bal = reliefToken.balanceOf(address(this));
        return bal > totalReservedEscrow ? bal - totalReservedEscrow : 0;
    }

    function fundEscrow(uint256 amount) external whenNotPaused nonReentrant {
        if (amount == 0) revert InvalidAmount();
        reliefToken.safeTransferFrom(msg.sender, address(this), amount);
        emit EscrowFunded(msg.sender, amount);
    }

    function registerCitizen(
        address citizen,
        bytes32 zoneId,
        uint256 maxCoverage
    ) external onlyRole(REGISTRAR_ROLE) whenNotPaused {
        if (citizen == address(0)) revert InvalidAddress();
        if (zoneId == bytes32(0) || maxCoverage == 0) revert InvalidAmount();
        uint64 nowTs = uint64(block.timestamp);
        citizens[citizen] = CitizenPolicy({
            zoneId: zoneId,
            maxCoverage: maxCoverage,
            registeredAt: nowTs,
            active: true
        });
        emit CitizenRegistered(citizen, zoneId, maxCoverage, nowTs);
    }

    function deactivateCitizen(address citizen) external onlyRole(REGISTRAR_ROLE) {
        citizens[citizen].active = false;
        emit CitizenDeactivated(citizen);
    }

    /**
     * @notice Computes the domain-separated 32-byte payload hash (to sign with EIP-191 signMessage).
     */
    function computeTriggerStructHash(
        bytes32 eventId,
        bytes32 zoneId,
        uint32 riskScoreBps,
        uint256 payoutPerCitizen,
        uint256 maxBeneficiaries,
        bytes32 merkleRoot
    ) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                block.chainid,
                address(this),
                eventId,
                zoneId,
                riskScoreBps,
                payoutPerCitizen,
                maxBeneficiaries,
                merkleRoot
            )
        );
    }

    /**
     * @notice Computes the EIP-191 ethSignedMessageHash recovered on-chain by triggerWithOracleSignatures.
     */
    function computeTriggerDigest(
        bytes32 eventId,
        bytes32 zoneId,
        uint32 riskScoreBps,
        uint256 payoutPerCitizen,
        uint256 maxBeneficiaries,
        bytes32 merkleRoot
    ) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(
            computeTriggerStructHash(
                eventId,
                zoneId,
                riskScoreBps,
                payoutPerCitizen,
                maxBeneficiaries,
                merkleRoot
            )
        );
    }

    /**
     * @notice Step-by-step k-of-n oracle voting path. Once oracleThreshold distinct oracles approve
     *         identical parameters for eventId, the parametric payout reserve is locked.
     */
    function submitOracleVote(
        bytes32 eventId,
        bytes32 zoneId,
        uint32 riskScoreBps,
        uint256 payoutPerCitizen,
        uint256 maxBeneficiaries,
        bytes32 merkleRoot
    ) external onlyRole(ORACLE_ROLE) whenNotPaused {
        if (eventId == bytes32(0)) revert InvalidEventId();
        if (disasterEvents[eventId].triggered) revert EventAlreadyTriggered(eventId);
        if (riskScoreBps < minRiskScoreBps || riskScoreBps > MAX_BPS) {
            revert InvalidRiskScore(riskScoreBps, minRiskScoreBps);
        }
        if (zoneId == bytes32(0) || payoutPerCitizen == 0 || maxBeneficiaries == 0) revert InvalidAmount();
        if (hasOracleVoted[eventId][msg.sender]) revert AlreadyVoted(eventId, msg.sender);

        bytes32 pHash = keccak256(
            abi.encode(zoneId, riskScoreBps, payoutPerCitizen, maxBeneficiaries, merkleRoot)
        );
        OracleProposal storage prop = proposals[eventId];
        if (prop.voteCount == 0) {
            prop.proposalHash = pHash;
            prop.zoneId = zoneId;
            prop.riskScoreBps = riskScoreBps;
            prop.payoutPerCitizen = payoutPerCitizen;
            prop.maxBeneficiaries = maxBeneficiaries;
            prop.merkleRoot = merkleRoot;
        } else if (prop.proposalHash != pHash) {
            revert ConflictingOracleProposal(eventId);
        }

        hasOracleVoted[eventId][msg.sender] = true;
        prop.voteCount += 1;

        emit OracleVoteRecorded(eventId, msg.sender, prop.voteCount, oracleThreshold);

        if (prop.voteCount >= oracleThreshold) {
            _activateTrigger(
                eventId,
                zoneId,
                riskScoreBps,
                payoutPerCitizen,
                maxBeneficiaries,
                merkleRoot
            );
        }
    }

    /**
     * @notice Single-transaction k-of-n oracle threshold trigger using strictly increasing ECDSA signer addresses.
     */
    function triggerWithOracleSignatures(
        bytes32 eventId,
        bytes32 zoneId,
        uint32 riskScoreBps,
        uint256 payoutPerCitizen,
        uint256 maxBeneficiaries,
        bytes32 merkleRoot,
        bytes[] calldata signatures
    ) external whenNotPaused {
        if (eventId == bytes32(0)) revert InvalidEventId();
        if (disasterEvents[eventId].triggered) revert EventAlreadyTriggered(eventId);
        if (riskScoreBps < minRiskScoreBps || riskScoreBps > MAX_BPS) {
            revert InvalidRiskScore(riskScoreBps, minRiskScoreBps);
        }
        if (zoneId == bytes32(0) || payoutPerCitizen == 0 || maxBeneficiaries == 0) revert InvalidAmount();
        if (signatures.length < oracleThreshold) {
            revert InsufficientOracleQuorum(signatures.length, oracleThreshold);
        }

        bytes32 ethSignedDigest = computeTriggerDigest(
            eventId,
            zoneId,
            riskScoreBps,
            payoutPerCitizen,
            maxBeneficiaries,
            merkleRoot
        );

        address lastSigner = address(0);
        for (uint256 i = 0; i < signatures.length; i++) {
            address recovered = ECDSA.recover(ethSignedDigest, signatures[i]);
            if (recovered <= lastSigner) revert DuplicateOrUnsortedSigner();
            if (!hasRole(ORACLE_ROLE, recovered)) revert InvalidOracleSigner(recovered);
            lastSigner = recovered;
        }

        _activateTrigger(
            eventId,
            zoneId,
            riskScoreBps,
            payoutPerCitizen,
            maxBeneficiaries,
            merkleRoot
        );
    }

    function _activateTrigger(
        bytes32 eventId,
        bytes32 zoneId,
        uint32 riskScoreBps,
        uint256 payoutPerCitizen,
        uint256 maxBeneficiaries,
        bytes32 merkleRoot
    ) internal {
        uint256 requiredEscrow = payoutPerCitizen * maxBeneficiaries;
        uint256 avail = availableEscrow();
        if (requiredEscrow > avail) revert InsufficientEscrow(requiredEscrow, avail);

        totalReservedEscrow += requiredEscrow;

        disasterEvents[eventId] = DisasterTrigger({
            eventId: eventId,
            zoneId: zoneId,
            riskScoreBps: riskScoreBps,
            payoutPerCitizen: payoutPerCitizen,
            maxBeneficiaries: maxBeneficiaries,
            claimsPaid: 0,
            merkleRoot: merkleRoot,
            triggeredAt: uint64(block.timestamp),
            triggered: true
        });

        emit DisasterTriggered(
            eventId,
            zoneId,
            riskScoreBps,
            payoutPerCitizen,
            maxBeneficiaries,
            merkleRoot
        );
    }

    /**
     * @notice Pull-payment relief claim with strict eligibility, replay guard, and ReentrancyGuard.
     */
    function claimPayout(bytes32 eventId) external whenNotPaused nonReentrant {
        DisasterTrigger storage evt = disasterEvents[eventId];
        if (!evt.triggered) revert EventNotTriggered(eventId);
        if (hasCitizenClaimed[eventId][msg.sender]) revert AlreadyClaimed(eventId, msg.sender);
        if (evt.claimsPaid >= evt.maxBeneficiaries) revert MaxBeneficiariesReached(eventId);

        CitizenPolicy storage policy = citizens[msg.sender];
        if (!policy.active || policy.zoneId != evt.zoneId || policy.registeredAt > evt.triggeredAt) {
            revert IneligibleCitizen(msg.sender);
        }

        uint256 payout = evt.payoutPerCitizen <= policy.maxCoverage
            ? evt.payoutPerCitizen
            : policy.maxCoverage;

        // Effects before interactions
        hasCitizenClaimed[eventId][msg.sender] = true;
        evt.claimsPaid += 1;
        totalReservedEscrow -= evt.payoutPerCitizen;

        reliefToken.safeTransfer(msg.sender, payout);
        emit ClaimPaid(eventId, msg.sender, payout);
    }
}
