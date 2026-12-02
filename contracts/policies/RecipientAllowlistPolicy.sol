// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

/**
 * @title RecipientAllowlistPolicy
 * @notice SmartSessions (ERC-7579) action policy: the FIRST static argument of the call (the recipient of
 *         `transfer(address,uint256)`, the spender of `approve(address,uint256)`, ...) must be one of a fixed set of
 *         addresses chosen by the account owner when the session is enabled.
 *
 * Why a separate policy: UniActionPolicy can only AND its rules, so it can pin ONE recipient but not "any of N".
 * Amount and cumulative limits stay with UniActionPolicy / ERC20SpendingLimitPolicy on the same action; SmartSessions
 * requires every policy on an action to pass.
 *
 * ERC-4337 / ERC-7562: this contract is called during validation without being staked, so it only touches storage
 * associated with the account: every mapping below has the account as its innermost key, i.e. each slot is
 * keccak256(account || x). No other storage, no external calls, no banned opcodes.
 */
contract RecipientAllowlistPolicy {
    /// @dev SmartSessions ConfigId (bytes32 on the wire).
    type ConfigId is bytes32;

    uint256 internal constant VALIDATION_SUCCESS = 0;
    uint256 internal constant VALIDATION_FAILED = 1;
    uint256 public constant MAX_RECIPIENTS = 32;

    event PolicySet(ConfigId id, address multiplexer, address account);

    error PolicyNotInitialized(ConfigId id, address multiplexer, address account);
    error InvalidRecipients();

    /// @dev Bumped on every (re)initialisation, so entries from an earlier grant stop counting without deletes.
    mapping(ConfigId id => mapping(address multiplexer => mapping(address account => uint256))) public epochOf;
    /// @dev Epoch in which `recipient` was allowed. Account is the innermost key (associated storage).
    mapping(ConfigId id => mapping(address multiplexer => mapping(address recipient => mapping(address account => uint256))))
        internal _allowedAt;

    /**
     * @param initData abi.encode(address[] recipients): 1..MAX_RECIPIENTS distinct, non-zero addresses that are not
     *        the account itself. Called by the multiplexer (SmartSessions) when the owner enables the session; it may
     *        be called again for the same id and MUST overwrite the previous set.
     */
    function initializeWithMultiplexer(address account, ConfigId configId, bytes calldata initData) external {
        address[] memory recipients = abi.decode(initData, (address[]));
        uint256 n = recipients.length;
        if (n == 0 || n > MAX_RECIPIENTS) revert InvalidRecipients();
        uint256 epoch = epochOf[configId][msg.sender][account] + 1;
        epochOf[configId][msg.sender][account] = epoch;
        for (uint256 i; i < n; ++i) {
            address r = recipients[i];
            if (r == address(0) || r == account) revert InvalidRecipients();
            if (_allowedAt[configId][msg.sender][r][account] == epoch) revert InvalidRecipients(); // duplicate
            _allowedAt[configId][msg.sender][r][account] = epoch;
        }
        emit PolicySet(configId, msg.sender, account);
    }

    /**
     * @notice Reads the first 32-byte argument after the selector as an address and checks it against the set.
     *         A word with dirty upper bits is rejected (the token's ABI decoder would read a different address).
     */
    function checkAction(ConfigId id, address account, address, uint256, bytes calldata data)
        external
        view
        returns (uint256)
    {
        uint256 epoch = epochOf[id][msg.sender][account];
        if (epoch == 0) revert PolicyNotInitialized(id, msg.sender, account);
        if (data.length < 36) return VALIDATION_FAILED;
        uint256 word = uint256(bytes32(data[4:36]));
        if (word >> 160 != 0) return VALIDATION_FAILED;
        return _allowedAt[id][msg.sender][address(uint160(word))][account] == epoch ? VALIDATION_SUCCESS : VALIDATION_FAILED;
    }

    function isAllowed(ConfigId id, address multiplexer, address account, address recipient) external view returns (bool) {
        uint256 epoch = epochOf[id][multiplexer][account];
        return epoch != 0 && _allowedAt[id][multiplexer][recipient][account] == epoch;
    }

    /// @dev ERC-165: IERC165, IPolicy (initializeWithMultiplexer) and IActionPolicy (checkAction).
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == 0x01ffc9a7 // IERC165
            || interfaceId == this.initializeWithMultiplexer.selector // IPolicy
            || interfaceId == this.checkAction.selector; // IActionPolicy
    }
}
