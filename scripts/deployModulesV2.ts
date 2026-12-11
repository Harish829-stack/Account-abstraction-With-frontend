import hre from "hardhat";
const { ethers } = await hre.network.connect();

// Official Biconomy Nexus 1.3.3 default validator (K1MeeValidator).
const K1_MEE_VALIDATOR = "0x0000B1C0790E5a28293276C320d2B95D651dBaD6";

// Re-runnable: a contract whose address is already in the environment (WEBAUTHN_VALIDATOR,
// SOCIAL_RECOVERY_VALIDATOR, MULTISIG_IMPLEMENTATION, MULTISIG_FACTORY) is reused, not redeployed.
async function main() {
  const [deployer] = await ethers.getSigners();
  console.log("Deployer:", deployer.address);

  const minDelay = Number(process.env.RECOVERY_MIN_DELAY || 86400); // seconds, default 1 day

  let webauthn = process.env.WEBAUTHN_VALIDATOR;
  if (webauthn) {
    console.log("WEBAUTHN_VALIDATOR (existing)=", webauthn);
  } else {
    const c = await (await ethers.getContractFactory("WebAuthnValidator")).deploy();
    await c.waitForDeployment();
    webauthn = await c.getAddress();
    console.log("WEBAUTHN_VALIDATOR=", webauthn);
  }

  let recovery = process.env.SOCIAL_RECOVERY_VALIDATOR;
  if (recovery) {
    console.log("SOCIAL_RECOVERY_VALIDATOR (existing)=", recovery);
  } else {
    const c = await (await ethers.getContractFactory("SocialRecoveryValidator")).deploy(K1_MEE_VALIDATOR, minDelay);
    await c.waitForDeployment();
    recovery = await c.getAddress();
    console.log("SOCIAL_RECOVERY_VALIDATOR=", recovery);
  }

  // The multisig contracts are named SafeMultiSigUUPS (implementation) and SafeMultiSigFactory.
  let impl = process.env.MULTISIG_IMPLEMENTATION;
  if (impl) {
    console.log("MULTISIG_IMPLEMENTATION (existing)=", impl);
  } else {
    const c = await (await ethers.getContractFactory("SafeMultiSigUUPS")).deploy();
    await c.waitForDeployment();
    impl = await c.getAddress();
    console.log("MULTISIG_IMPLEMENTATION=", impl);
  }

  let factory = process.env.MULTISIG_FACTORY;
  if (factory) {
    console.log("MULTISIG_FACTORY (existing)=", factory);
  } else {
    const c = await (await ethers.getContractFactory("SafeMultiSigFactory")).deploy(impl);
    await c.waitForDeployment();
    factory = await c.getAddress();
    console.log("MULTISIG_FACTORY=", factory);
  }

  console.log("\nSave these in your .env files, then verify each with `cast code <address> --rpc-url <rpc>`.");
  console.log("Create a multisig wallet with MULTISIG_FACTORY (owners, threshold, guardian) to get MULTISIG_PROXY.");
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
