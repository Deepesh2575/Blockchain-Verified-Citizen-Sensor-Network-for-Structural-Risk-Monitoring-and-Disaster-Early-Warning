// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

interface IClaimTarget {
    function claimPayout(bytes32 eventId) external;
}

/**
 * @title CallbackReliefToken
 * @notice Test-only ERC-20 token that attempts a reentrant callback into
 *         ParametricInsurance.claimPayout during transfer to test ReentrancyGuard.
 */
contract CallbackReliefToken is ERC20 {
    address public attackTarget;
    bytes32 public attackEventId;
    bool public reentrancyAttempted;
    bool public reentrancySucceeded;

    constructor() ERC20("Callback Test Token", "CBT") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function armAttack(address target, bytes32 eventId) external {
        attackTarget = target;
        attackEventId = eventId;
        reentrancyAttempted = false;
        reentrancySucceeded = false;
    }

    function transfer(address to, uint256 value) public override returns (bool) {
        bool ok = super.transfer(to, value);
        if (attackTarget != address(0) && !reentrancyAttempted) {
            reentrancyAttempted = true;
            try IClaimTarget(attackTarget).claimPayout(attackEventId) {
                reentrancySucceeded = true;
            } catch {
                reentrancySucceeded = false;
            }
        }
        return ok;
    }
}
