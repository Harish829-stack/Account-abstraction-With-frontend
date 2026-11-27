// Thin adapter: use @biconomy/abstractjs with OUR Nexus 1.2.1 deployment
// (K1ValidatorFactory + CREATE3 addresses) instead of Biconomy's canonical one.
//
// Why: the SDK's 1.2.x path assumes Biconomy's NexusAccountFactory
// (createAccount(bytes initData, bytes32 salt)). Our accounts come from
// K1ValidatorFactory.createAccount(owner, index, attesters, threshold), so the
// SDK can't compute our address or build our initCode on its own.
// Everything else (nonce key, ERC-7579 calldata, K1 signatures, ERC-1271) works as-is.
import { encodeFunctionData } from "viem";
import { toNexusAccount, getLegacyMEEVersion, MEEVersion } from "@biconomy/abstractjs";

const K1_FACTORY_ABI = [
  { type: "function", name: "createAccount", stateMutability: "payable",
    inputs: [{ name: "eoaOwner", type: "address" }, { name: "index", type: "uint256" }, { name: "attesters", type: "address[]" }, { name: "threshold", type: "uint8" }],
    outputs: [{ type: "address" }] },
  { type: "function", name: "computeAccountAddress", stateMutability: "view",
    inputs: [{ name: "eoaOwner", type: "address" }, { name: "index", type: "uint256" }, { name: "attesters", type: "address[]" }, { name: "threshold", type: "uint8" }],
    outputs: [{ type: "address" }] },
];

/**
 * @param {object} p
 * @param {import("viem").LocalAccount} p.signer   account owner (EOA signer)
 * @param {import("viem").Chain} p.chain
 * @param {import("viem").Transport} p.transport
 * @param {import("viem").PublicClient} p.publicClient
 * @param {{factory:`0x${string}`, bootstrap:`0x${string}`, implementation:`0x${string}`, k1Validator:`0x${string}`}} p.contracts
 * @param {bigint} [p.index=0n]
 */
export async function toOurNexusAccount({ signer, chain, transport, publicClient, contracts, index = 0n }) {
  const args = [signer.address, index, [], 0];
  const accountAddress = await publicClient.readContract({
    address: contracts.factory, abi: K1_FACTORY_ABI, functionName: "computeAccountAddress", args,
  });

  const account = await toNexusAccount({
    signer,
    index,
    chainConfiguration: {
      chain, transport, accountAddress,
      versionCheck: false,
      version: {
        ...getLegacyMEEVersion(MEEVersion.V2_1_0), // 1.2.x code path (default-validator nonce mode)
        accountId: "biconomy.nexus.1.2.1",
        factoryAddress: contracts.factory,
        bootStrapAddress: contracts.bootstrap,
        implementationAddress: contracts.implementation,
        validatorAddress: contracts.k1Validator,
      },
    },
  });

  // Replace the SDK's initCode with our factory's createAccount call.
  const factoryData = encodeFunctionData({ abi: K1_FACTORY_ABI, functionName: "createAccount", args });
  account.getFactoryArgs = async () => {
    const code = await publicClient.getCode({ address: accountAddress });
    return code && code !== "0x" ? { factory: undefined, factoryData: undefined } : { factory: contracts.factory, factoryData };
  };
  return account;
}
