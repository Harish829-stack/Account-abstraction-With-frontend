// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@account-abstraction/contracts/interfaces/IPaymaster.sol";
import "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import "@account-abstraction/contracts/core/UserOperationLib.sol";
import "@chainlink/contracts/src/v0.8/shared/interfaces/AggregatorV3Interface.sol";

/**
 * @title  MultiTokenPaymaster
 * @notice ERC-4337 Generic Dual-Feed Paymaster accepting any supported ERC-20 token.
 *         Compatible with Skandha public bundler on Sepolia and any EVM chain.
 *
 * ── Validation phase (EIP-7562 compliant) ────────────────────────────────────
 *
 *  Skandha simulates validatePaymasterUserOp under strict opcode/storage rules:
 *    - NO calls to unstaked external contracts (Chainlink is unstaked → banned)
 *    - NO banned opcodes (TIMESTAMP, NUMBER, BLOCKHASH, etc.)
 *    - Storage reads allowed only from: EntryPoint, this paymaster, sender account
 *
 *  Therefore validatePaymasterUserOp:
 *    - Uses only OUR OWN storage (tokenConfigs, maxNativePriceUsd, NATIVE_USD_FEED_DECIMALS)
 *    - Does NOT call Chainlink feeds directly
 *    - Uses `maxNativePriceUsd` and `minTokenPriceUsd` for worst-case pre-charge
 *    - Pre-charges tokens via safeTransferFrom (closes TOCTOU window)
 *
 * ── Execution phase (postOp) ─────────────────────────────────────────────────
 *
 *  postOp runs on-chain after the UserOp executes. External calls are allowed:
 *    - Calls both nativeUsdFeed and tokenUsdFeed latestRoundData()
 *    - Computes exact token cost from actualGasCost across the two price ratios
 *    - Refunds surplus (preCharge - actualCost) to user
 *
 * ── postOpReverted handling ──────────────────────────────────────────────────
 *
 *  If postOp itself reverts, EntryPoint calls postOp again with mode = postOpReverted.
 *  At that point tokens are already held by us from the pre-charge. We return early
 *  and keep the preCharge as the fee.
 *
 * ── paymasterAndData layout ──────────────────────────────────────────────────
 *
 *  [0  : 20]  paymaster address
 *  [20 : 36]  paymasterVerificationGasLimit (EntryPoint v0.7 packing)
 *  [36 : 52]  paymasterPostOpGasLimit
 *  [52 : 72]  token address       (any supported ERC20) = paymasterData
 */
contract MultiTokenPaymaster is IPaymaster, Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using UserOperationLib for PackedUserOperation;

    // ── Constants ──────────────────────────────────────────────────────────────

    /// @dev 10% markup: buffers price movement between validate and postOp.
    uint256 public constant PRICE_MARKUP = 110;
    uint256 public constant PRICE_DENOMINATOR = 100;

    /// @dev Chainlink answer rejected if older than this (checked in postOp only).
    uint256 public constant MAX_PRICE_AGE = 1 hours;

    /// @dev Returned in validationData to signal rejection without reverting.
    uint256 private constant SIG_VALIDATION_FAILED = 1;

    /**
     * @dev Decimal precision of the Chainlink Native/USD feed.
     *      Stored as an immutable to avoid external calls during validation.
     */
    uint8 public immutable NATIVE_USD_FEED_DECIMALS;

    // ── Immutables ─────────────────────────────────────────────────────────────

    IEntryPoint public immutable entryPoint;

    // ── Storage ────────────────────────────────────────────────────────────────

    /// @notice Chainlink feed for the native gas token (e.g. ETH/USD, POL/USD).
    AggregatorV3Interface public nativeUsdFeed;

    /**
     * @notice Native token price ceiling used during validation.
     *         Expressed in USD with NATIVE_USD_FEED_DECIMALS implicit decimal places.
     *         Default: $10 000 @ 8 decimals = 10_000 * 1e8 = 1_000_000_000_000
     */
    uint256 public maxNativePriceUsd = 10_000 * 1e8;

    struct TokenConfig {
        bool enabled;
        uint8 decimals; // Cached from IERC20Metadata
        uint8 feedDecimals; // Cached from Chainlink feed
        AggregatorV3Interface tokenUsdFeed;
        uint256 minTokenPriceUsd; // Worst-case low price for the token during validation
    }

    mapping(address => TokenConfig) public tokenConfigs;
    address[] public supportedTokens;
    /// @dev Every token ever added (enabled or paused). `tokenConfigs[t].decimals > 0` is not a safe "known" test
    ///      because a token may report 0 decimals; kept separate so the public `tokenConfigs` getter is unchanged.
    mapping(address => bool) private _knownToken;

    /// @notice How long the last good on-chain prices may stand in when a feed is stale during postOp.
    uint256 public constant FALLBACK_PRICE_AGE = 1 days;
    /// @dev Last prices postOp read successfully (feed decimals). Used only if a feed is stale or broken later.
    uint256 public lastNativeUsdPrice;
    uint256 public lastNativeUsdPriceAt;
    mapping(address => uint256) public lastTokenUsdPrice;
    mapping(address => uint256) public lastTokenUsdPriceAt;

    // ── Events ─────────────────────────────────────────────────────────────────

    event TokenAdded(address indexed token, uint8 decimals, address feed);
    event TokenEnabled(address indexed token, bool enabled);
    event TokenFeedUpdated(
        address indexed token,
        address newFeed,
        uint8 newFeedDecimals
    );
    event NativeUsdFeedUpdated(address indexed newFeed);
    event MaxNativePriceUpdated(uint256 newMaxPrice);
    event TokensWithdrawn(
        address indexed token,
        address indexed to,
        uint256 amount
    );
    event Deposited(uint256 amount);
    /// @notice postOp could not read a fresh price: it used the cached price (usedCache) or kept the pre-charge.
    event PriceFallback(address indexed user, address indexed token, bool usedCache, uint256 charged);

    // ── Constructor ────────────────────────────────────────────────────────────

    constructor(
        address _initialOwner,
        IEntryPoint _entryPoint,
        address _nativeUsdFeed
    ) Ownable(_initialOwner) {
        require(address(_entryPoint) != address(0), "PM: zero entryPoint");
        require(_nativeUsdFeed != address(0), "PM: zero feed");

        entryPoint = _entryPoint;
        nativeUsdFeed = AggregatorV3Interface(_nativeUsdFeed);

        NATIVE_USD_FEED_DECIMALS = AggregatorV3Interface(_nativeUsdFeed)
            .decimals();
    }

    // ── Token management (owner) ───────────────────────────────────────────────

    /**
     * @notice Register an ERC-20 as an accepted payment token.
     * @param token Address of the ERC-20 token
     * @param _tokenUsdFeed Chainlink Price Feed for Token/USD
     * @param _minTokenPriceUsd The absolute lowest price you expect this token to drop to.
     *                          Used to calculate the worst-case pre-charge during validation.
     *                          Must be scaled to _tokenUsdFeed's decimals (usually 8).
     */
    function addToken(
        address token,
        address _tokenUsdFeed,
        uint256 _minTokenPriceUsd
    ) external onlyOwner {
        require(token != address(0), "PM: zero token");
        require(_tokenUsdFeed != address(0), "PM: zero feed");
        require(_minTokenPriceUsd > 0, "PM: zero min price");
        require(!_knownToken[token], "PM: already added");

        uint8 dec = IERC20Metadata(token).decimals();
        uint8 feedDec = AggregatorV3Interface(_tokenUsdFeed).decimals();

        tokenConfigs[token] = TokenConfig({
            enabled: true,
            decimals: dec,
            feedDecimals: feedDec,
            tokenUsdFeed: AggregatorV3Interface(_tokenUsdFeed),
            minTokenPriceUsd: _minTokenPriceUsd
        });
        _knownToken[token] = true;
        supportedTokens.push(token);
        emit TokenAdded(token, dec, _tokenUsdFeed);
    }

    /// @notice Pause or resume a token without removing it.
    function setTokenEnabled(address token, bool enabled) external onlyOwner {
        require(_knownToken[token], "PM: unknown token");
        tokenConfigs[token].enabled = enabled;
        emit TokenEnabled(token, enabled);
    }

    /**
     * @notice Update the Chainlink feed for an already registered token.
     */
    function updateTokenFeed(
        address token,
        address newFeed
    ) external onlyOwner {
        require(_knownToken[token], "PM: unknown token");
        require(newFeed != address(0), "PM: zero feed");

        uint8 newFeedDec = AggregatorV3Interface(newFeed).decimals();

        tokenConfigs[token].tokenUsdFeed = AggregatorV3Interface(newFeed);
        tokenConfigs[token].feedDecimals = newFeedDec;

        emit TokenFeedUpdated(token, newFeed, newFeedDec);
    }

    /**
     * @notice Point the paymaster at a new Native/USD feed.
     */
    function setNativeUsdFeed(address feed) external onlyOwner {
        require(feed != address(0), "PM: zero feed");
        require(
            AggregatorV3Interface(feed).decimals() == NATIVE_USD_FEED_DECIMALS,
            "PM: feed decimals mismatch"
        );
        nativeUsdFeed = AggregatorV3Interface(feed);
        emit NativeUsdFeedUpdated(feed);
    }

    function setMaxNativePriceUsd(uint256 _maxPrice) external onlyOwner {
        require(_maxPrice > 0, "PM: zero price");
        maxNativePriceUsd = _maxPrice;
        emit MaxNativePriceUpdated(_maxPrice);
    }

    function setMinTokenPriceUsd(
        address token,
        uint256 _minPrice
    ) external onlyOwner {
        require(_knownToken[token], "PM: unknown token");
        require(_minPrice > 0, "PM: zero price");
        tokenConfigs[token].minTokenPriceUsd = _minPrice;
    }

    // ── IPaymaster ─────────────────────────────────────────────────────────────

    function validatePaymasterUserOp(
        PackedUserOperation calldata userOp,
        bytes32 /*userOpHash*/,
        uint256 maxCost
    ) external override returns (bytes memory context, uint256 validationData) {
        require(msg.sender == address(entryPoint), "PM: only EntryPoint");

        bytes calldata pmData = userOp.paymasterAndData;
        if (pmData.length < 72) {
            return ("", SIG_VALIDATION_FAILED);
        }
        address chosenToken = address(bytes20(pmData[52:72]));

        TokenConfig storage cfg = tokenConfigs[chosenToken];
        if (!cfg.enabled) {
            return ("", SIG_VALIDATION_FAILED);
        }

        // ── Compute worst-case token cost (no Chainlink call) ──────────
        // Reads from own storage: maxNativePriceUsd, cfg.minTokenPriceUsd, decimals
        uint256 worstCaseTokenCost = _calculateTokenAmount(
            maxCost,
            cfg.decimals,
            maxNativePriceUsd,
            NATIVE_USD_FEED_DECIMALS,
            cfg.minTokenPriceUsd,
            cfg.feedDecimals
        );

        IERC20(chosenToken).safeTransferFrom(
            userOp.sender,
            address(this),
            worstCaseTokenCost
        );

        context = abi.encode(userOp.sender, chosenToken, worstCaseTokenCost);
        return (context, 0);
    }

    function postOp(
        PostOpMode mode,
        bytes calldata context,
        uint256 actualGasCost,
        uint256 /*actualUserOpFeePerGas*/
    ) external override {
        require(msg.sender == address(entryPoint), "PM: only EntryPoint");

        (address user, address token, uint256 preCharge) = abi.decode(
            context,
            (address, address, uint256)
        );

        if (mode == PostOpMode.postOpReverted) {
            return;
        }

        // postOp must not revert on a price problem: under EntryPoint v0.7 a reverting postOp reverts the user's
        // call while the validation-time pre-charge (priced at the worst case) is kept, so the user would pay the
        // maximum and get nothing. Fall back to the last good prices, or keep the pre-charge as the fee.
        (bool ok, uint256 nativePrice, uint256 tokenPrice) = _tryLivePrices(token);
        uint256 actualTokenCost;
        if (ok) {
            lastNativeUsdPrice = nativePrice;
            lastNativeUsdPriceAt = block.timestamp;
            lastTokenUsdPrice[token] = tokenPrice;
            lastTokenUsdPriceAt[token] = block.timestamp;
            actualTokenCost = _priced(actualGasCost, token, nativePrice, tokenPrice);
        } else if (
            lastNativeUsdPrice > 0 && lastTokenUsdPrice[token] > 0 &&
            block.timestamp - lastNativeUsdPriceAt <= FALLBACK_PRICE_AGE &&
            block.timestamp - lastTokenUsdPriceAt[token] <= FALLBACK_PRICE_AGE
        ) {
            actualTokenCost = _priced(actualGasCost, token, lastNativeUsdPrice, lastTokenUsdPrice[token]);
            emit PriceFallback(user, token, true, actualTokenCost < preCharge ? actualTokenCost : preCharge);
        } else {
            actualTokenCost = preCharge;
            emit PriceFallback(user, token, false, preCharge);
        }

        if (preCharge > actualTokenCost) {
            IERC20(token).safeTransfer(user, preCharge - actualTokenCost);
        }
    }

    /// @dev Reads both feeds without reverting. ok = false if either call fails or the answer is invalid or stale.
    function _tryLivePrices(address token) internal view returns (bool ok, uint256 nativePrice, uint256 tokenPrice) {
        TokenConfig storage cfg = tokenConfigs[token];
        try nativeUsdFeed.latestRoundData() returns (uint80 r1, int256 p1, uint256, uint256 u1, uint80 a1) {
            if (p1 <= 0 || a1 < r1 || u1 > block.timestamp || block.timestamp - u1 > MAX_PRICE_AGE) return (false, 0, 0);
            nativePrice = uint256(p1);
        } catch {
            return (false, 0, 0);
        }
        try cfg.tokenUsdFeed.latestRoundData() returns (uint80 r2, int256 p2, uint256, uint256 u2, uint80 a2) {
            if (p2 <= 0 || a2 < r2 || u2 > block.timestamp || block.timestamp - u2 > MAX_PRICE_AGE) return (false, 0, 0);
            tokenPrice = uint256(p2);
        } catch {
            return (false, 0, 0);
        }
        return (true, nativePrice, tokenPrice);
    }

    function _priced(uint256 nativeWei, address token, uint256 nativePrice, uint256 tokenPrice) internal view returns (uint256) {
        TokenConfig storage cfg = tokenConfigs[token];
        return _calculateTokenAmount(nativeWei, cfg.decimals, nativePrice, NATIVE_USD_FEED_DECIMALS, tokenPrice, cfg.feedDecimals);
    }

    // ── Internal price math ────────────────────────────────────────────────────

    function _nativeToTokenRealTime(
        uint256 nativeWei,
        address token
    ) internal view returns (uint256) {
        TokenConfig storage cfg = tokenConfigs[token];

        (
            uint80 roundId1,
            int256 nativeUsdPrice,
            ,
            uint256 updatedAt1,
            uint80 answeredInRound1
        ) = nativeUsdFeed.latestRoundData();

        require(nativeUsdPrice > 0, "PM: native price non-positive");
        require(answeredInRound1 >= roundId1, "PM: native round stale");
        require(
            block.timestamp - updatedAt1 <= MAX_PRICE_AGE,
            "PM: native price stale"
        );

        (
            uint80 roundId2,
            int256 tokenUsdPrice,
            ,
            uint256 updatedAt2,
            uint80 answeredInRound2
        ) = cfg.tokenUsdFeed.latestRoundData();

        require(tokenUsdPrice > 0, "PM: token price non-positive");
        require(answeredInRound2 >= roundId2, "PM: token round stale");
        require(
            block.timestamp - updatedAt2 <= MAX_PRICE_AGE,
            "PM: token price stale"
        );

        return
            _calculateTokenAmount(
                nativeWei,
                cfg.decimals,
                uint256(nativeUsdPrice),
                NATIVE_USD_FEED_DECIMALS,
                uint256(tokenUsdPrice),
                cfg.feedDecimals
            );
    }

    /**
     * @dev Dual-feed stable math.
     *      tokenAmount = nativeWei * nativeUsdPrice * 10^tokenDecimals * 10^tokenFeedDecimals * MARKUP
     *                  ────────────────────────────────────────────────────────────────────────────────
     *                    10^18 * tokenUsdPrice * 10^nativeFeedDecimals * DENOMINATOR
     */
    function _calculateTokenAmount(
        uint256 nativeWei,
        uint8 tokenDecimals,
        uint256 nativeUsdPrice,
        uint8 nativeFeedDecimals,
        uint256 tokenUsdPrice,
        uint8 tokenFeedDecimals
    ) internal pure returns (uint256) {
        uint256 numerator = nativeWei *
            nativeUsdPrice *
            PRICE_MARKUP *
            (10 ** uint256(tokenDecimals)) *
            (10 ** uint256(tokenFeedDecimals));

        uint256 denominator = (10 ** 18) *
            tokenUsdPrice *
            PRICE_DENOMINATOR *
            (10 ** uint256(nativeFeedDecimals));

        return numerator / denominator;
    }

    // ── Public quote helper ────────────────────────────────────────────────────

    function getTokenAmount(
        address token,
        uint256 nativeWei
    ) external view returns (uint256) {
        require(tokenConfigs[token].enabled, "PM: token not enabled");
        return _nativeToTokenRealTime(nativeWei, token);
    }

    // ── EntryPoint management (owner) ──────────────────────────────────────────

    receive() external payable {}

    function deposit() external payable onlyOwner {
        entryPoint.depositTo{value: msg.value}(address(this));
        emit Deposited(msg.value);
    }

    function addStake(uint32 unstakeDelaySec) external payable onlyOwner {
        entryPoint.addStake{value: msg.value}(unstakeDelaySec);
    }

    function unlockStake() external onlyOwner {
        entryPoint.unlockStake();
    }

    function withdrawStake(address payable to) external onlyOwner {
        entryPoint.withdrawStake(to);
    }

    function withdrawTo(address payable to, uint256 amount) external onlyOwner {
        entryPoint.withdrawTo(to, amount);
    }

    function withdrawToken(
        address token,
        address to,
        uint256 amount
    ) external onlyOwner nonReentrant {
        require(to != address(0), "PM: zero to");
        IERC20(token).safeTransfer(to, amount);
        emit TokensWithdrawn(token, to, amount);
    }

    // ── View helpers ───────────────────────────────────────────────────────────

    function supportedTokenCount() external view returns (uint256) {
        return supportedTokens.length;
    }

    function getDeposit() external view returns (uint256) {
        return entryPoint.balanceOf(address(this));
    }
}
