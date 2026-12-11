// Deploys a local replica of the project's Nexus stack (same compiled artifacts, same
// constructor wiring as scripts/deployNexusCreate3.ts) + EntryPoint v0.7 at its canonical address.
import { createRequire } from "module";
import fs from "fs";
import { createPublicClient, createWalletClient, createTestClient, http, parseEther, zeroAddress, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";
const require = createRequire(import.meta.url);

const U = process.env.ARTIFACTS || new URL("../artifacts/contracts", import.meta.url).pathname;
const art = (p) => require(`${U}/${p}.json`);
const EP_ART = require("@account-abstraction/contracts/artifacts/EntryPoint.json");
export const EP = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";

export const chain = defineChain({ id: 11155111, name: "local-sepolia", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } } });
const transport = http("http://127.0.0.1:8545");
export const pub = createPublicClient({ chain, transport });
export const test = createTestClient({ chain, transport, mode: "hardhat" });
// hardhat default account #0 (public test key) = deployer; #1 = account owner
export const deployer = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
export const owner = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const wal = createWalletClient({ chain, transport, account: deployer });

async function deploy(a, args = []) {
  const hash = await wal.deployContract({ abi: a.abi, bytecode: a.bytecode, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error("deploy failed");
  return r.contractAddress;
}

export async function setup() {
  // EntryPoint v0.7 at canonical address
  const epTmp = await deploy(EP_ART);
  await test.setCode({ address: EP, bytecode: await pub.getCode({ address: epTmp }) });

  const k1 = await deploy(art("modules/validators/K1Validator.sol/K1Validator"));
  const nexusImpl = await deploy(art("Nexus.sol/Nexus"), [EP, k1, deployer.address]);
  // prod wires the bootstrap's default validator to the SessionKeyValidator; we use a 2nd K1 instance as stand-in
  const bootDefault = await deploy(art("modules/validators/K1Validator.sol/K1Validator"));
  const bootstrap = await deploy(art("utils/NexusBootstrap.sol/NexusBootstrap"), [bootDefault, deployer.address]);
  const F = art("factory/K1ValidatorFactory.sol/K1ValidatorFactory");
  const factory = await deploy(F, [nexusImpl, deployer.address, k1, bootstrap, zeroAddress]);

  // create the owner's account exactly the way the frontend does: createAccount(owner, 0, [], 0)
  const predicted = await pub.readContract({ address: factory, abi: F.abi, functionName: "computeAccountAddress", args: [owner.address, 0n, [], 0] });
  const h = await wal.writeContract({ address: factory, abi: F.abi, functionName: "createAccount", args: [owner.address, 0n, [], 0] });
  await pub.waitForTransactionReceipt({ hash: h });
  await test.setBalance({ address: predicted, value: parseEther("10") });
  const cfg = { EP, k1, nexusImpl, bootstrap, factory, account: predicted, owner: owner.address };
  fs.writeFileSync("deployed.json", JSON.stringify(cfg, null, 2));
  return cfg;
}

if (process.argv[1].endsWith("setup.mjs")) setup().then((c) => console.log(c));
