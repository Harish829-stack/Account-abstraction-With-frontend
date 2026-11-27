'use strict';
// Biconomy Nexus 1.3.3 account helpers (official deployment, MEE 2.2.3 suite).
// Accounts: NexusAccountFactory.createAccount(initData, salt) with
//   initData = abi.encode(bootstrap, bootstrap.initNexusWithDefaultValidator(abi.encodePacked(owner)))
// The owner lives in the account's DEFAULT validator (K1MeeValidator), so owner user ops use
// nonce key 0 (validator = 0x0) and a plain 65-byte EIP-191 signature of the userOpHash.
const { AbiCoder, Interface, getAddress, zeroPadValue, toBeHex, solidityPacked, concat } = require('ethers');

const abi = AbiCoder.defaultAbiCoder();

const NEXUS = Object.freeze({
  VERSION: '1.3.3',
  ACCOUNT_ID: 'biconomy.nexus.1.3.3',
  ENTRY_POINT_V07: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
  IMPLEMENTATION: '0x0000B1c01cB3b5770D8806f0D214d50131a08a5B',
  FACTORY: '0x0000b1C08f1418dA76B5E99c1Bf5718486cf8c53',
  BOOTSTRAP: '0x0000B1c0A80cb7DD166a15e7390b8A4Ced4500C6',
  K1_MEE_VALIDATOR: '0x0000B1C0790E5a28293276C320d2B95D651dBaD6',
});

const factoryIface = new Interface([
  'function createAccount(bytes initData, bytes32 salt) payable returns (address)',
  'function computeAccountAddress(bytes initData, bytes32 salt) view returns (address)',
]);
const bootstrapIface = new Interface(['function initNexusWithDefaultValidator(bytes data)']);
const k1Iface = new Interface([
  'function getOwner(address account) view returns (address)',
  'function transferOwnership(address newOwner)',
]);
const accountIface = new Interface([
  'function accountId() view returns (string)',
  'function isModuleInstalled(uint256 moduleTypeId, address module, bytes additionalContext) view returns (bool)',
  'function installModule(uint256 moduleTypeId, address module, bytes initData)',
  'function uninstallModule(uint256 moduleTypeId, address module, bytes deInitData)',
  'function getValidatorsPaginated(address cursor, uint256 size) view returns (address[] array, address next)',
]);

/** Salt for the n-th account of an owner (index 0 = first account). */
function accountSalt(index = 0n) {
  return zeroPadValue(toBeHex(BigInt(index)), 32);
}

/** initData passed to NexusAccountFactory for an EOA owner. */
function getAccountInitData(owner) {
  return abi.encode(['address', 'bytes'], [NEXUS.BOOTSTRAP, bootstrapIface.encodeFunctionData('initNexusWithDefaultValidator', [solidityPacked(['address'], [getAddress(owner)])])]);
}

/** { factory, factoryData } for the user op of a not-yet-deployed account. */
function getFactoryArgs(owner, index = 0n) {
  return { factory: NEXUS.FACTORY, factoryData: factoryIface.encodeFunctionData('createAccount', [getAccountInitData(owner), accountSalt(index)]) };
}

/** Packed v0.7 initCode (factory ++ factoryData). */
function getInitCode(owner, index = 0n) {
  const { factory, factoryData } = getFactoryArgs(owner, index);
  return concat([factory, factoryData]);
}

/**
 * Counterfactual account address (eth_call to the factory).
 * @param {{call(tx:{to:string,data:string}):Promise<string>}} provider ethers provider
 */
async function computeAccountAddress(provider, owner, index = 0n) {
  const data = factoryIface.encodeFunctionData('computeAccountAddress', [getAccountInitData(owner), accountSalt(index)]);
  const out = await provider.call({ to: NEXUS.FACTORY, data });
  return getAddress(factoryIface.decodeFunctionResult('computeAccountAddress', out)[0]);
}

/** Owner of a Nexus 1.3.3 account (default validator). */
async function getAccountOwner(provider, account) {
  const out = await provider.call({ to: NEXUS.K1_MEE_VALIDATOR, data: k1Iface.encodeFunctionData('getOwner', [getAddress(account)]) });
  return getAddress(k1Iface.decodeFunctionResult('getOwner', out)[0]);
}

/** Nonce key for owner ops: validator 0x0 = Nexus default validator (K1MeeValidator). */
const OWNER_NONCE_KEY = 0n;

/** Nonce key for a non-default validator (WebAuthn, recovery, SmartSessions): [3 batch][1 mode=0][20 validator]. */
function validatorNonceKey(validator, batchId = 0n) {
  return (BigInt(batchId) << 168n) | BigInt(getAddress(validator));
}

/** Owner user op signature (MEE K1 "no-MEE flow"): 65-byte EIP-191 signature of the userOpHash. */
async function signUserOpHashAsOwner(userOpHash, signer) {
  return signer.signMessage(require('ethers').getBytes(userOpHash));
}

/** Stub signature for gas estimation of owner ops (65 bytes, valid ECDSA shape). */
const OWNER_STUB_SIGNATURE = '0x' + 'ff'.repeat(32) + '7aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' + '1c';

module.exports = {
  NEXUS, factoryIface, bootstrapIface, k1Iface, accountIface,
  accountSalt, getAccountInitData, getFactoryArgs, getInitCode, computeAccountAddress, getAccountOwner,
  OWNER_NONCE_KEY, validatorNonceKey, signUserOpHashAsOwner, OWNER_STUB_SIGNATURE,
};
