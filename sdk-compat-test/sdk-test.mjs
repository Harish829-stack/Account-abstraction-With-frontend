// Test: does @biconomy/abstractjs work against the project's own Nexus 1.2.1 (K1ValidatorFactory, CREATE3 addrs)?
import fs from "fs";
import { http, parseEther, encodeFunctionData, formatEther, toHex, concat, pad } from "viem";
import { toNexusAccount, getLegacyMEEVersion, MEEVersion } from "@biconomy/abstractjs";
import { chain, pub, owner, deployer, EP } from "./setup.mjs";
import { createWalletClient } from "viem";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const EP_ABI = require("@account-abstraction/contracts/artifacts/EntryPoint.json").abi;

const d = JSON.parse(fs.readFileSync("deployed.json"));
const RECIPIENT = "0x8375c615DEdf492B1B2036c786EDBcfB0801c3cb";
const transport = http("http://127.0.0.1:8545");

// Our deployment expressed as an abstractjs "MEE version" config (1.2.x code path)
const ourVersion = {
  ...getLegacyMEEVersion(MEEVersion.V2_1_0),
  accountId: "biconomy.nexus.1.2.1",
  factoryAddress: d.factory,
  bootStrapAddress: d.bootstrap,
  implementationAddress: d.nexusImpl,
  validatorAddress: d.k1,
};

const log = (k, v) => console.log(k.padEnd(34), v);

// ---- Test 1: address calculation with NO override ----
try {
  const a = await toNexusAccount({ signer: owner, chainConfiguration: { chain, transport, version: ourVersion, versionCheck: false } });
  const addr = await a.getAddress();
  log("T1 SDK-computed address:", addr);
  log("T1 real account (our factory):", d.account);
  log("T1 match?", addr.toLowerCase() === d.account.toLowerCase());
} catch (e) {
  log("T1 SDK address calc FAILED:", (e.shortMessage || e.message).split("\n")[0]);
}

// ---- Test 2: initCode the SDK would use for a NEW account ----
try {
  const a = await toNexusAccount({ signer: owner, chainConfiguration: { chain, transport, version: ourVersion, versionCheck: false, accountAddress: d.account } });
  const { factory, factoryData } = await a.getFactoryArgs();
  log("T2 SDK factory call selector:", factoryData?.slice(0, 10), "->", factory);
  const r = await pub.call({ to: d.factory, data: factoryData }).then(() => "OK", (e) => "REVERTS (" + (e.shortMessage || "").split("\n")[0] + ")");
  log("T2 calling our factory with it:", r);
} catch (e) {
  log("T2 FAILED:", (e.shortMessage || e.message).split("\n")[0]);
}

// ---- Test 3: existing account with accountAddress override -> send 0.01 ETH via handleOps ----
const acct = await toNexusAccount({ signer: owner, chainConfiguration: { chain, transport, version: ourVersion, versionCheck: false, accountAddress: d.account } });
log("T3 SDK account address:", await acct.getAddress());
const callData = await acct.encodeCalls([{ to: RECIPIENT, value: parseEther("0.01"), data: "0x" }]);
const nonce = await acct.getNonce();
log("T3 nonce (validator key in hex):", toHex(nonce));
const fees = await pub.estimateFeesPerGas();
const userOp = {
  sender: d.account, nonce, callData,
  callGasLimit: 200000n, verificationGasLimit: 300000n, preVerificationGas: 60000n,
  maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
  signature: "0x",
};
userOp.signature = await acct.signUserOperation({ ...userOp, chainId: chain.id });
log("T3 signature length (bytes):", (userOp.signature.length - 2) / 2);

const packed = {
  sender: userOp.sender, nonce: userOp.nonce, initCode: "0x", callData: userOp.callData,
  accountGasLimits: concat([pad(toHex(userOp.verificationGasLimit), { size: 16 }), pad(toHex(userOp.callGasLimit), { size: 16 })]),
  preVerificationGas: userOp.preVerificationGas,
  gasFees: concat([pad(toHex(userOp.maxPriorityFeePerGas), { size: 16 }), pad(toHex(userOp.maxFeePerGas), { size: 16 })]),
  paymasterAndData: "0x", signature: userOp.signature,
};
const before = await pub.getBalance({ address: RECIPIENT });
const bundlerEOA = createWalletClient({ chain, transport, account: deployer });
try {
  const h = await bundlerEOA.writeContract({ address: EP, abi: EP_ABI, functionName: "handleOps", args: [[packed], deployer.address], gas: 2_000_000n });
  const r = await pub.waitForTransactionReceipt({ hash: h });
  const after = await pub.getBalance({ address: RECIPIENT });
  log("T3 handleOps tx status:", r.status);
  log("T3 recipient received:", formatEther(after - before) + " ETH");
} catch (e) {
  log("T3 handleOps FAILED:", (e.shortMessage || e.message).split("\n").slice(0, 3).join(" | "));
}

// ---- Test 4: ERC-1271 signMessage through the SDK, verified by our account ----
try {
  const sig = await acct.signMessage({ message: "hello nexus" });
  const ok = await pub.verifyMessage({ address: d.account, message: "hello nexus", signature: sig });
  log("T4 SDK signMessage valid on-chain?", ok);
} catch (e) {
  log("T4 FAILED:", (e.shortMessage || e.message).split("\n")[0]);
}

// ---- Test 5: brand-new (undeployed) account: what initCode does the SDK produce? ----
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
const fresh = privateKeyToAccount(generatePrivateKey());
const F_ABI = require((process.env.ARTIFACTS || new URL("../artifacts/contracts", import.meta.url).pathname) + "/factory/K1ValidatorFactory.sol/K1ValidatorFactory.json").abi;
const realAddr = await pub.readContract({ address: d.factory, abi: F_ABI, functionName: "computeAccountAddress", args: [fresh.address, 0n, [], 0] });
const freshAcct = await toNexusAccount({ signer: fresh, chainConfiguration: { chain, transport, version: ourVersion, versionCheck: false, accountAddress: realAddr } });
const fa = await freshAcct.getFactoryArgs();
log("T5 SDK initCode selector:", fa.factoryData.slice(0, 10) + "  (our factory createAccount = " + encodeFunctionData({ abi: F_ABI, functionName: "createAccount", args: [fresh.address, 0n, [], 0] }).slice(0, 10) + ")");
const r5 = await pub.call({ to: d.factory, data: fa.factoryData }).then(() => "OK", () => "REVERTS");
log("T5 our factory accepts SDK initCode?", r5);
