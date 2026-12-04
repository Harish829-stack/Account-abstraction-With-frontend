import hre from "hardhat";
import "dotenv/config";

// =============================================================================
//  addStake.ts  –  Stake the MultiTokenPaymaster with the EntryPoint
//
//  MultiTokenPaymaster returns a context, reads its own storage and pulls tokens into its own balance
//  during validation. ERC-7562 only allows that for a STAKED paymaster (EREP-050, STO-031, STO-032), and
//  bundlers re-check it right before bundling: an unstaked paymaster's operations are accepted and then
//  dropped with status "rejected". The stake is never slashed; it can be withdrawn after the unstake delay.
//
//  Usage:
//    STAKE_ETH=0.1 npx hardhat run scripts/addStake.ts --network sepolia
// =============================================================================

const ENTRY_POINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const MIN_UNSTAKE_DELAY_SEC = 86400; // ERC-7562 MIN_UNSTAKE_DELAY (1 day)

async function main() {
  const { ethers } = await hre.network.connect();
  const [owner] = await ethers.getSigners();

  const paymasterAddress = process.env.MULTITOKEN_PAYMASTER || process.env.PAYMASTER;
  if (!paymasterAddress) throw new Error("Set MULTITOKEN_PAYMASTER in .env");
  const stakeAmount = ethers.parseEther(process.env.STAKE_ETH || "0.1");
  const unstakeDelaySec = Math.max(Number(process.env.UNSTAKE_DELAY_SEC || MIN_UNSTAKE_DELAY_SEC), MIN_UNSTAKE_DELAY_SEC);

  const paymaster = await ethers.getContractAt("contracts/Erc20Paymaster.sol:MultiTokenPaymaster", paymasterAddress, owner);
  const entryPoint = new ethers.Contract(
    ENTRY_POINT,
    ["function getDepositInfo(address) view returns (uint112 deposit, bool staked, uint112 stake, uint32 unstakeDelaySec, uint48 withdrawTime)"],
    owner
  );

  const pmOwner = await paymaster.owner();
  console.log(`Paymaster : ${paymasterAddress}`);
  console.log(`Signer    : ${owner.address}`);
  if (pmOwner.toLowerCase() !== owner.address.toLowerCase()) throw new Error(`Only the paymaster owner (${pmOwner}) can stake it`);

  const show = async (label: string) => {
    const i = await entryPoint.getDepositInfo(paymasterAddress);
    console.log(`${label}: deposit=${ethers.formatEther(i.deposit)} ETH staked=${i.staked} stake=${ethers.formatEther(i.stake)} ETH unstakeDelay=${i.unstakeDelaySec}s`);
  };
  await show("Before");

  console.log(`\nStaking ${ethers.formatEther(stakeAmount)} ETH with a ${unstakeDelaySec}s unstake delay...`);
  const tx = await paymaster.addStake(unstakeDelaySec, { value: stakeAmount });
  console.log(`tx: ${tx.hash}`);
  await tx.wait();

  await show("After ");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
