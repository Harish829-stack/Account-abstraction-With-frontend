// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

/**
 * Test doubles with the exact ABI of Uniswap V3 SwapRouter02.exactInputSingle and QuoterV2.quoteExactInputSingle.
 * Prices ETH→USDC from a Chainlink-style feed (like MockUniswapRouter) so tests can check slippage handling.
 * Only used by the local end-to-end tests.
 */
interface IFeed {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

interface IMintable {
    function mint(address to, uint256 amount) external;
}

contract MockSwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    address public immutable WETH9;
    IFeed public immutable feed;
    IMintable public immutable usdc;
    /// @dev Basis points taken from the quoted price at execution time, to simulate price movement / a sandwich.
    uint256 public executionSlippageBps;

    constructor(address weth, address priceFeed, address usdcToken) {
        WETH9 = weth;
        feed = IFeed(priceFeed);
        usdc = IMintable(usdcToken);
    }

    function setExecutionSlippageBps(uint256 bps) external {
        executionSlippageBps = bps;
    }

    function quote(uint256 amountIn) public view returns (uint256) {
        (, int256 price,,,) = feed.latestRoundData();
        return (amountIn * uint256(price)) / 1e20;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut) {
        require(params.tokenIn == WETH9 && msg.value == params.amountIn, "ETH in only");
        require(params.tokenOut == address(usdc), "USDC out only");
        amountOut = quote(params.amountIn) * (10_000 - executionSlippageBps) / 10_000;
        require(amountOut >= params.amountOutMinimum, "Too little received");
        usdc.mint(params.recipient, amountOut);
    }
}

contract MockQuoterV2 {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    MockSwapRouter02 public immutable router;

    constructor(MockSwapRouter02 r) {
        router = r;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams memory params)
        external
        view
        returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)
    {
        require(params.tokenIn == router.WETH9(), "unsupported pair");
        return (router.quote(params.amountIn), 0, 1, 100_000);
    }
}
