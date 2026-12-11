// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import "@chainlink/contracts/src/v0.8/shared/interfaces/AggregatorV3Interface.sol";

/// @notice Test-only Chainlink feed whose price, age, round ids, decimals and failure mode are all settable.
///         MockAggregator always answers "fresh"; the paymaster's stale / broken-feed branches need this one.
contract MockControllableAggregator is AggregatorV3Interface {
    uint8 public immutable feedDecimals;
    int256 public price;
    uint256 public updatedAt;
    uint80 public roundId = 1;
    uint80 public answeredInRound = 1;
    bool public reverting;

    constructor(int256 _price, uint8 _decimals) {
        price = _price;
        feedDecimals = _decimals;
        updatedAt = block.timestamp;
    }

    function set(int256 _price, uint256 _updatedAt, uint80 _roundId, uint80 _answeredInRound) external {
        price = _price;
        updatedAt = _updatedAt;
        roundId = _roundId;
        answeredInRound = _answeredInRound;
    }

    function setPrice(int256 _price) external {
        price = _price;
        updatedAt = block.timestamp;
    }

    function setReverting(bool r) external {
        reverting = r;
    }

    function decimals() external view returns (uint8) {
        return feedDecimals;
    }

    function description() external pure returns (string memory) {
        return "MockControllableAggregator";
    }

    function version() external pure returns (uint256) {
        return 1;
    }

    function getRoundData(uint80) external view returns (uint80, int256, uint256, uint256, uint80) {
        return latestRoundData();
    }

    function latestRoundData() public view returns (uint80, int256, uint256, uint256, uint80) {
        require(!reverting, "feed down");
        return (roundId, price, updatedAt, updatedAt, answeredInRound);
    }
}
