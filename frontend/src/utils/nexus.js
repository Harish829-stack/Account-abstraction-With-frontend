// Official Biconomy Nexus 1.3.3 (MEE 2.2.3 suite) — same addresses on every chain.
// Mirror of packages/smart-sessions/nexus.js for the browser (kept in sync by nexus.test.js).
//
// Accounts: NexusAccountFactory.createAccount(initData, salt) with
//   initData = abi.encode(bootstrap, bootstrap.initNexusWithDefaultValidator(abi.encodePacked(owner)))
// The owner lives in the account's DEFAULT validator (K1MeeValidator): owner user ops use nonce key 0
// and a 65-byte personal_sign signature of the userOpHash.
import { ethers } from "ethers";

export const NEXUS = Object.freeze({
  VERSION: "1.3.3",
  ACCOUNT_ID: "biconomy.nexus.1.3.3",
  ENTRY_POINT_V07: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  IMPLEMENTATION: "0x0000B1c01cB3b5770D8806f0D214d50131a08a5B",
  FACTORY: "0x0000b1C08f1418dA76B5E99c1Bf5718486cf8c53",
  BOOTSTRAP: "0x0000B1c0A80cb7DD166a15e7390b8A4Ced4500C6",
  K1_MEE_VALIDATOR: "0x0000B1C0790E5a28293276C320d2B95D651dBaD6",
});

/** Canonical SmartSessions v1 module (agent session keys). */
export const SMART_SESSIONS = "0x00000000008bDABA73cD9815d79069c247Eb4bDA";

export const NexusAccountFactoryABI = [
  "function createAccount(bytes initData, bytes32 salt) payable returns (address)",
  "function computeAccountAddress(bytes initData, bytes32 salt) view returns (address)",
];
const factoryIface = new ethers.Interface(NexusAccountFactoryABI);
const bootstrapIface = new ethers.Interface(["function initNexusWithDefaultValidator(bytes data)"]);
const abi = ethers.AbiCoder.defaultAbiCoder();

/** Owner user ops: validator 0x0 in the nonce key = Nexus default validator (K1MeeValidator). */
export const OWNER_NONCE_KEY = 0n;

export function accountSalt(index = 0n) {
  return ethers.zeroPadValue(ethers.toBeHex(BigInt(index)), 32);
}

export function getAccountInitData(owner) {
  return abi.encode(["address", "bytes"], [
    NEXUS.BOOTSTRAP,
    bootstrapIface.encodeFunctionData("initNexusWithDefaultValidator", [ethers.solidityPacked(["address"], [ethers.getAddress(owner)])]),
  ]);
}

/** { factory, factoryData } for the first user op of a not-yet-deployed account. */
export function getFactoryArgs(owner, index = 0n) {
  return { factory: NEXUS.FACTORY, factoryData: factoryIface.encodeFunctionData("createAccount", [getAccountInitData(owner), accountSalt(index)]) };
}

export async function computeAccountAddress(provider, owner, index = 0n) {
  const data = factoryIface.encodeFunctionData("computeAccountAddress", [getAccountInitData(owner), accountSalt(index)]);
  const out = await provider.call({ to: NEXUS.FACTORY, data });
  return ethers.getAddress(factoryIface.decodeFunctionResult("computeAccountAddress", out)[0]);
}

/**
 * Nonce key for a validator: [3 bytes batch][1 byte mode = 0x00][20 bytes validator].
 * The owner validator (K1MeeValidator) is the account's DEFAULT validator and is NOT in the
 * installed-validator list, so it must be addressed with key 0, never by its address.
 */
export function nonceKeyForValidator(validator) {
  if (!validator || validator === ethers.ZeroAddress || validator.toLowerCase() === NEXUS.K1_MEE_VALIDATOR.toLowerCase()) {
    return OWNER_NONCE_KEY;
  }
  return BigInt(ethers.getAddress(validator));
}
