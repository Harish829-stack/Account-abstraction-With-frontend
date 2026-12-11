// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

/**
 * @title RecipientAllowlistPolicy (v2)
 * @notice SmartSessions (ERC-7579) action policy: the FIRST static argument of the call (the recipient of
 *         `transfer(address,uint256)` or the spender of `approve(address,uint256)`) must be one of up to 10
 *         addresses chosen by the account owner when the session is enabled. The list is fixed for the life of
 *         the session config: it cannot be edited, only replaced by granting a new session (fresh salt).
 *
 * Why a separate policy: UniActionPolicy can only AND its rules, so it can pin ONE recipient but not "any of N".
 * Amount and cumulative limits stay with UniActionPolicy / ERC20SpendingLimitPolicy on the same action; SmartSessions
 * requires every policy on an action to pass.
 *
 * Design (v2):
 *  - One SLOAD per action check. Each allowed recipient is a single storage entry that also records the selector it
 *    was granted for, so a config granted for `transfer` never passes a `transferFrom`/`permit`/`safeTransferFrom`
 *    whose first argument means something else. Only `transfer` and `approve` can be granted.
 *  - Write-once: a config can be initialised exactly once per (multiplexer, account). Re-initialising reverts
 *    instead of overwriting, so two grants can never union their lists. Use a fresh configId (fresh session salt).
 *  - Recipients are passed sorted strictly ascending, which rejects duplicates and the zero address without
 *    reading storage. Addresses up to 0x100 (zero, precompiles, ABI offsets) and the account itself are refused.
 *  - ERC-4337 / ERC-7562: called during validation without being staked, so it only touches storage associated
 *    with the account: every mapping has the account as its innermost key (slot = keccak256(account || x)).
 *    No other storage, no external calls, no banned opcodes.
 */
contract RecipientAllowlistPolicy {
    /// @dev SmartSessions ConfigId (bytes32 on the wire).
    type ConfigId is bytes32;

    uint256 internal constant VALIDATION_SUCCESS = 0;
    uint256 internal constant VALIDATION_FAILED = 1;
    uint256 public constant MAX_RECIPIENTS = 10;
    /// @dev Recipients up to and including this are the zero address, the precompiles (0x01..0x11 and the P256
    ///      verifier at 0x100) and small numbers an ABI offset (0x40, 0x60, ...) could be mistaken for.
    uint160 internal constant MAX_RESERVED = 0x100;
    /// @dev Marks an entry as set; the low 32 bits hold the selector the recipient was granted for.
    uint256 internal constant ENTRY_SET = 1 << 32;
    bytes4 internal constant TRANSFER = 0xa9059cbb; // transfer(address,uint256)
    bytes4 internal constant APPROVE = 0x095ea7b3; // approve(address,uint256)
    /// @dev Same value as TYPE_POLICY in the vendored @rhinestone/module-bases.
    uint256 internal constant MODULE_TYPE_POLICY = 7;

    event PolicySet(ConfigId id, address multiplexer, address account);

    error AlreadyInitialized(ConfigId id, address multiplexer, address account);
    error InvalidRecipients();
    error InvalidSelector();
    error NotInstallable();

    /// @dev Account is the innermost key (ERC-7562 associated storage).
    mapping(ConfigId id => mapping(address multiplexer => mapping(address account => bool))) internal _initialized;
    /// @dev ENTRY_SET | selector for each allowed recipient. Account is the innermost key.
    mapping(ConfigId id => mapping(address multiplexer => mapping(address recipient => mapping(address account => uint256))))
        internal _entry;

    /**
     * @param initData abi.encode(bytes4 selector, address[] recipients): `selector` is `transfer` or `approve`;
     *        1..MAX_RECIPIENTS addresses sorted strictly ascending, each above 0x100 and not the account itself.
     *        Called by the multiplexer (SmartSessions) when the owner enables the session. Reverts when this
     *        (config, multiplexer, account) was already initialised: grant a new session instead.
     */
    function initializeWithMultiplexer(address account, ConfigId configId, bytes calldata initData) external {
        (bytes4 selector, address[] memory recipients) = abi.decode(initData, (bytes4, address[]));
        if (selector != TRANSFER && selector != APPROVE) revert InvalidSelector();
        uint256 n = recipients.length;
        if (n == 0 || n > MAX_RECIPIENTS) revert InvalidRecipients();
        if (_initialized[configId][msg.sender][account]) revert AlreadyInitialized(configId, msg.sender, account);
        _initialized[configId][msg.sender][account] = true;

        uint256 entry = ENTRY_SET | uint32(selector);
        address prev;
        for (uint256 i; i < n;) {
            address r = recipients[i];
            if (r <= prev || uint160(r) <= MAX_RESERVED || r == account) revert InvalidRecipients();
            _entry[configId][msg.sender][r][account] = entry;
            prev = r;
            unchecked {
                ++i;
            }
        }
        emit PolicySet(configId, msg.sender, account);
    }

    /**
     * @notice Reads the first 32-byte argument after the selector as an address and passes only when that address
     *         was granted for this very selector. Fails closed on: short calldata, a word with dirty upper bits
     *         (the token's ABI decoder would read a different address), an unlisted recipient, another selector,
     *         or a config that was never initialised.
     */
    function checkAction(ConfigId id, address account, address, uint256, bytes calldata data)
        external
        view
        returns (uint256)
    {
        if (data.length < 36) return VALIDATION_FAILED;
        uint256 word = uint256(bytes32(data[4:36]));
        if (word >> 160 != 0) return VALIDATION_FAILED;
        uint256 expected = ENTRY_SET | uint32(bytes4(data[0:4]));
        return _entry[id][msg.sender][address(uint160(word))][account] == expected ? VALIDATION_SUCCESS : VALIDATION_FAILED;
    }

    function isAllowed(ConfigId id, address multiplexer, address account, address recipient, bytes4 selector)
        external
        view
        returns (bool)
    {
        return _entry[id][multiplexer][recipient][account] == (ENTRY_SET | uint32(selector));
    }

    // ---- IPolicy / IModule surface (see @rhinestone/module-bases) ----

    /// @dev Multiplexer = msg.sender, matching how SmartSessions calls the policy.
    function isInitialized(address account, ConfigId configId) external view returns (bool) {
        return _initialized[configId][msg.sender][account];
    }

    function isInitialized(address account, address multiplexer, ConfigId configId) external view returns (bool) {
        return _initialized[configId][multiplexer][account];
    }

    /// @dev Policies are referenced by SmartSessions, never installed on an account.
    function onInstall(bytes calldata) external pure {
        revert NotInstallable();
    }

    function onUninstall(bytes calldata) external pure {
        revert NotInstallable();
    }

    function isModuleType(uint256 moduleTypeId) external pure returns (bool) {
        return moduleTypeId == MODULE_TYPE_POLICY;
    }

    /// @dev ERC-165: IERC165, IActionPolicy (checkAction) and IPolicy. IPolicy is answered both as its ERC-165 id
    ///      (XOR of its three functions) and as the bare initializeWithMultiplexer selector, so multiplexers built
    ///      against either revision of the interface accept it.
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        bytes4 init = this.initializeWithMultiplexer.selector;
        bytes4 policyId = init ^ bytes4(keccak256("isInitialized(address,bytes32)"))
            ^ bytes4(keccak256("isInitialized(address,address,bytes32)"));
        return interfaceId == 0x01ffc9a7 // IERC165
            || interfaceId == init
            || interfaceId == policyId // IPolicy
            || interfaceId == this.checkAction.selector; // IActionPolicy
    }
}
