import hre from "hardhat";
const { ethers } = await hre.network.connect();

// Official Biconomy Nexus 1.3.3 default validator (K1MeeValidator).
const K1_MEE_VALIDATOR = "0x0000B1C0790E5a28293276C320d2B95D651dBaD6";

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log("Deployer:", deployer.address);

  const minDelay = Number(process.env.RECOVERY_MIN_DELAY || 86400); // seconds, default 1 day

  const WebAuthn = await ethers.getContractFactory("WebAuthnValidator");
  const webauthn = await WebAuthn.deploy();
  await webauthn.waitForDeployment();
  console.log("WEBAUTHN_VALIDATOR=", await webauthn.getAddress());

  const Recovery = await ethers.getContractFactory("SocialRecoveryValidator");
  const recovery = await Recovery.deploy(K1_MEE_VALIDATOR, minDelay);
  await recovery.waitForDeployment();
  console.log("SOCIAL_RECOVERY_VALIDATOR=", await recovery.getAddress());

  const Multisig = await ethers.getContractFactory("Multisig");
  const impl = await Multisig.deploy();
  await impl.waitForDeployment();
  console.log("MULTISIG_IMPLEMENTATION=", await impl.getAddress());
  console.log("Deploy MultisigFactory with this implementation, then verify all addresses with `cast code`.");
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
