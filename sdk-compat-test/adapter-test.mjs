import fs from "fs";
import { http, parseEther, formatEther, toHex, concat, pad, createWalletClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createRequire } from "module";
import { chain, pub, test, deployer, EP } from "./setup.mjs";
import { toOurNexusAccount } from "./ourNexusAccount.mjs";
const require = createRequire(import.meta.url);
const EP_ABI = require("@account-abstraction/contracts/artifacts/EntryPoint.json").abi;
const d = JSON.parse(fs.readFileSync("deployed.json"));
const transport = http("http://127.0.0.1:8545");
const contracts = { factory: d.factory, bootstrap: d.bootstrap, implementation: d.nexusImpl, k1Validator: d.k1 };
const bundler = createWalletClient({ chain, transport, account: deployer });
const RECIPIENT = "0x8375c615DEdf492B1B2036c786EDBcfB0801c3cb";

async function send(acct, label) {
  const { factory, factoryData } = await acct.getFactoryArgs();
  const fees = await pub.estimateFeesPerGas();
  const op = {
    sender: acct.address, nonce: await acct.getNonce(),
    callData: await acct.encodeCalls([{ to: RECIPIENT, value: parseEther("0.01"), data: "0x" }]),
    callGasLimit: 200000n, verificationGasLimit: factory ? 1_000_000n : 300000n, preVerificationGas: 60000n,
    maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    factory, factoryData, signature: "0x",
  };
  op.signature = await acct.signUserOperation({ ...op, chainId: chain.id });
  const packed = {
    sender: op.sender, nonce: op.nonce, initCode: factory ? concat([factory, factoryData]) : "0x", callData: op.callData,
    accountGasLimits: concat([pad(toHex(op.verificationGasLimit), { size: 16 }), pad(toHex(op.callGasLimit), { size: 16 })]),
    preVerificationGas: op.preVerificationGas,
    gasFees: concat([pad(toHex(op.maxPriorityFeePerGas), { size: 16 }), pad(toHex(op.maxFeePerGas), { size: 16 })]),
    paymasterAndData: "0x", signature: op.signature,
  };
  const before = await pub.getBalance({ address: RECIPIENT });
  const h = await bundler.writeContract({ address: EP, abi: EP_ABI, functionName: "handleOps", args: [[packed], deployer.address], gas: 3_000_000n });
  const r = await pub.waitForTransactionReceipt({ hash: h });
  console.log(label.padEnd(40), r.status, "| initCode:", !!factory, "| recipient +", formatEther((await pub.getBalance({ address: RECIPIENT })) - before), "ETH");
}

const fresh = privateKeyToAccount(generatePrivateKey());
const acct = await toOurNexusAccount({ signer: fresh, chain, transport, publicClient: pub, contracts });
console.log("Adapter address == our factory address:", acct.address);
await test.setBalance({ address: acct.address, value: parseEther("1") });
await send(acct, "New account (deploy + transfer in 1 op):");
await send(acct, "Same account, 2nd op:");
