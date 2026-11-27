// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.27;

import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { MessageHashUtils } from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import { PackedUserOperation } from "account-abstraction/interfaces/PackedUserOperation.sol";
import { IValidator } from "./interfaces/modules/IValidator.sol";
import { MODULE_TYPE_VALIDATOR } from "./types/Constants.sol";

interface IOwnerValidator {
    function transferOwnership(address newOwner) external;
}

/// @title SocialRecoveryValidator (v2)
/// @notice ERC-7579 validator for guardian-based owner recovery on Nexus 1.3.3 accounts.
///
/// Flow:
///  1. Owner installs: installModule(1, this, abi.encode(address[] guardians, uint16 threshold, uint48 delay)).
///  2. Guardians call approveRecovery(account, newOwner). When the threshold is reached the delay starts.
///  3. After the delay, a user op signed by newOwner and validated by this module may do exactly ONE thing:
///     account.execute(single, OWNER_VALIDATOR.transferOwnership(newOwner)). Validation consumes the request.
///  4. Until then the current owner can cancelRecovery() (from the account) to wipe all pending requests.
///
/// Security changes vs v1:
///  - v1 gave newOwner a permanent, unrestricted validator after recovery. v2 only validates the exact
///    transferOwnership call and consumes the request (one-shot).
///  - v1 read block.timestamp during validation (banned by ERC-7562). v2 returns validAfter instead.
///  - v1 started the delay at the FIRST approval, so an old approval could make recovery instantly
///    executable. v2 starts the delay when the threshold is reached and resets it if approvals drop.
///  - v1 kept approvals across uninstall / reinstall / guardian changes. v2 keys everything by an
///    epoch that is bumped on install, uninstall, cancel and successful recovery.
///  - Guardian list is capped and the delay has a deploy-time minimum.
contract SocialRecoveryValidator is IValidator {
    using ECDSA for bytes32;
    using MessageHashUtils for bytes32;

    bytes4 internal constant ERC1271_INVALID_VALUE = 0xffffffff;
    bytes4 internal constant EXECUTE_SELECTOR = 0xe9ae5c53; // execute(bytes32,bytes)
    uint256 public constant MAX_GUARDIANS = 32;

    /// @notice Owner validator whose transferOwnership() recovery calls (K1MeeValidator on Nexus 1.3.3).
    address public immutable OWNER_VALIDATOR;
    /// @notice Minimum recovery delay accepted at install.
    uint48 public immutable MIN_DELAY;

    struct RecoveryConfig {
        uint48 delay;
        uint16 threshold;
        uint16 guardianCount;
    }

    struct RecoveryRequest {
        uint48 executeAfter; // 0 until the threshold is reached
        uint16 approvalCount;
    }

    // Storage read/written during validateUserOp must be ERC-7562 "associated" with the account:
    // the account has to be the INNERMOST mapping key (slot = keccak(account || ...)).
    mapping(address account => RecoveryConfig) public recoveryConfigs;
    mapping(address account => uint256) public epochs;
    mapping(address account => address[]) internal _guardians;
    mapping(address account => mapping(address guardian => bool)) public isGuardian;
    /// @dev requestKey = keccak256(abi.encode(epoch, newOwner)); account innermost.
    mapping(bytes32 requestKey => mapping(address account => RecoveryRequest)) internal _requests;
    mapping(address account => mapping(uint256 epoch => mapping(address newOwner => mapping(address guardian => bool))))
        internal _approved;

    event SocialRecoveryInstalled(address indexed smartAccount, uint16 threshold, uint48 delay, address[] guardians);
    event SocialRecoveryUninstalled(address indexed smartAccount);
    event RecoveryApproved(
        address indexed smartAccount, address indexed guardian, address indexed newOwner, uint16 approvalCount, uint48 executeAfter
    );
    event RecoveryRevoked(address indexed smartAccount, address indexed guardian, address indexed newOwner, uint16 approvalCount);
    event RecoveryCancelled(address indexed smartAccount, uint256 newEpoch);
    event RecoveryExecuted(address indexed smartAccount, address indexed newOwner);

    error InvalidGuardian();
    error InvalidNewOwner();
    error InvalidThreshold();
    error InvalidDelay();
    error TooManyGuardians();
    error DuplicateGuardian();
    error NotGuardian();
    error AlreadyApproved();
    error ApprovalNotFound();
    error ZeroAddress();

    constructor(address ownerValidator, uint48 minDelay) {
        if (ownerValidator == address(0)) revert ZeroAddress();
        OWNER_VALIDATOR = ownerValidator;
        MIN_DELAY = minDelay;
    }

    // ─── IModule ─────────────────────────────────────────────────────────────

    function onInstall(bytes calldata data) external override {
        (address[] memory guardians, uint16 threshold, uint48 delay) = abi.decode(data, (address[], uint16, uint48));
        address account = msg.sender;
        if (guardians.length > MAX_GUARDIANS) revert TooManyGuardians();
        if (threshold == 0 || threshold > guardians.length) revert InvalidThreshold();
        if (delay < MIN_DELAY) revert InvalidDelay();

        for (uint256 i; i < guardians.length; ++i) {
            address g = guardians[i];
            if (g == address(0) || g == account) revert InvalidGuardian();
            if (isGuardian[account][g]) revert DuplicateGuardian();
            isGuardian[account][g] = true;
        }
        _guardians[account] = guardians;
        recoveryConfigs[account] = RecoveryConfig({ delay: delay, threshold: threshold, guardianCount: uint16(guardians.length) });
        unchecked { ++epochs[account]; }
        emit SocialRecoveryInstalled(account, threshold, delay, guardians);
    }

    function onUninstall(bytes calldata) external override {
        address account = msg.sender;
        address[] memory gs = _guardians[account];
        for (uint256 i; i < gs.length; ++i) delete isGuardian[account][gs[i]];
        delete _guardians[account];
        delete recoveryConfigs[account];
        unchecked { ++epochs[account]; }
        emit SocialRecoveryUninstalled(account);
    }

    function isModuleType(uint256 moduleTypeId) external pure override returns (bool) {
        return moduleTypeId == MODULE_TYPE_VALIDATOR;
    }

    function isInitialized(address smartAccount) external view override returns (bool) {
        return recoveryConfigs[smartAccount].threshold != 0;
    }

    // ─── IValidator ──────────────────────────────────────────────────────────

    /// @dev signature = abi.encode(newOwner) (32 bytes) ++ newOwner's 65-byte EIP-191 signature of userOpHash.
    ///      callData must be exactly execute(singleMode, OWNER_VALIDATOR, 0, transferOwnership(newOwner)).
    ///      Returns validAfter = executeAfter instead of reading block.timestamp (ERC-7562).
    function validateUserOp(PackedUserOperation calldata userOp, bytes32 userOpHash) external override returns (uint256) {
        address account = userOp.sender;
        if (account != msg.sender || userOp.signature.length != 97) return 1;

        address newOwner = abi.decode(userOp.signature[0:32], (address));
        if (keccak256(userOp.callData) != keccak256(recoveryCallData(newOwner))) return 1;

        RecoveryConfig memory config = recoveryConfigs[account];
        uint256 epoch = epochs[account];
        RecoveryRequest memory req = _requests[_key(epoch, newOwner)][account];
        if (config.threshold == 0 || req.executeAfter == 0 || req.approvalCount < config.threshold) return 1;

        (address recovered, ECDSA.RecoverError err,) = userOpHash.toEthSignedMessageHash().tryRecover(userOp.signature[32:97]);
        if (err != ECDSA.RecoverError.NoError || recovered != newOwner) return 1;

        // One-shot: consume every pending request for this account.
        unchecked { epochs[account] = epoch + 1; }
        emit RecoveryExecuted(account, newOwner);
        return uint256(req.executeAfter) << 208; // validAfter, validUntil = 0 (no expiry), sigFailed = 0
    }

    function isValidSignatureWithSender(address, bytes32, bytes calldata) external pure override returns (bytes4) {
        return ERC1271_INVALID_VALUE;
    }

    // ─── Guardian / owner actions ────────────────────────────────────────────

    function approveRecovery(address account, address newOwner) external {
        if (!isGuardian[account][msg.sender]) revert NotGuardian();
        if (newOwner == address(0) || newOwner == account || isGuardian[account][newOwner]) revert InvalidNewOwner();
        uint256 epoch = epochs[account];
        if (_approved[account][epoch][newOwner][msg.sender]) revert AlreadyApproved();
        _approved[account][epoch][newOwner][msg.sender] = true;

        RecoveryConfig memory config = recoveryConfigs[account];
        RecoveryRequest storage req = _requests[_key(epoch, newOwner)][account];
        req.approvalCount += 1;
        if (req.executeAfter == 0 && req.approvalCount >= config.threshold) {
            req.executeAfter = uint48(block.timestamp) + config.delay;
        }
        emit RecoveryApproved(account, msg.sender, newOwner, req.approvalCount, req.executeAfter);
    }

    function revokeRecovery(address account, address newOwner) external {
        uint256 epoch = epochs[account];
        if (!_approved[account][epoch][newOwner][msg.sender]) revert ApprovalNotFound();
        _approved[account][epoch][newOwner][msg.sender] = false;
        RecoveryRequest storage req = _requests[_key(epoch, newOwner)][account];
        req.approvalCount -= 1;
        if (req.approvalCount < recoveryConfigs[account].threshold) req.executeAfter = 0;
        emit RecoveryRevoked(account, msg.sender, newOwner, req.approvalCount);
    }

    /// @notice Called by the account (owner-signed op) to cancel all pending recoveries.
    function cancelRecovery() external {
        uint256 next;
        unchecked { next = ++epochs[msg.sender]; }
        emit RecoveryCancelled(msg.sender, next);
    }

    // ─── Views ───────────────────────────────────────────────────────────────

    /// @notice The only callData a recovery user op may carry.
    function recoveryCallData(address newOwner) public view returns (bytes memory) {
        return abi.encodeWithSelector(
            EXECUTE_SELECTOR,
            bytes32(0), // CALLTYPE_SINGLE, EXECTYPE_DEFAULT
            abi.encodePacked(OWNER_VALIDATOR, uint256(0), abi.encodeCall(IOwnerValidator.transferOwnership, (newOwner)))
        );
    }

    function getRecoveryRequest(address account, address newOwner) external view returns (uint48 executeAfter, uint16 approvalCount) {
        RecoveryRequest memory r = _requests[_key(epochs[account], newOwner)][account];
        return (r.executeAfter, r.approvalCount);
    }

    function hasApproved(address account, address newOwner, address guardian) external view returns (bool) {
        return _approved[account][epochs[account]][newOwner][guardian];
    }

    /// @notice Off-chain helper (uses block.timestamp; never called during validation).
    function canRecover(address account, address newOwner) external view returns (bool) {
        RecoveryConfig memory config = recoveryConfigs[account];
        RecoveryRequest memory r = _requests[_key(epochs[account], newOwner)][account];
        return config.threshold != 0 && r.approvalCount >= config.threshold && r.executeAfter != 0
            && block.timestamp >= r.executeAfter;
    }

    function _key(uint256 epoch, address newOwner) internal pure returns (bytes32) {
        return keccak256(abi.encode(epoch, newOwner));
    }

    function getGuardians(address account) external view returns (address[] memory) {
        return _guardians[account];
    }
}
