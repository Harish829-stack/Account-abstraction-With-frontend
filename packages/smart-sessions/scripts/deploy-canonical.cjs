#!/usr/bin/env node
// Deploy the canonical contracts this app depends on to the SAME addresses as every other chain
// (CREATE2, permissionless). Only deploys what is missing; verifies runtime code of what exists.
//   - SmartSessions v1 + policies   → canonical-deployments.json (Safe Singleton Factory 0x914d…43d7)
//   - Biconomy Nexus 1.3.3 stack    → nexus-deployments.json     (deterministic deployer 0x4e59…956C)
//   - Project policies               → project-deployments.json   (Safe Singleton Factory; RecipientAllowlistPolicy)
//
//   RPC_URL=... DEPLOYER_KEY=... node packages/smart-sessions/scripts/deploy-canonical.cjs [--dry-run]
const { ethers } = require('ethers');
const SETS = [require('../canonical-deployments.json'), require('../nexus-deployments.json'), require('../project-deployments.json')];

async function main() {
  const dry = process.argv.includes('--dry-run');
  const rpc = process.env.RPC_URL;
  if (!rpc) throw new Error('RPC_URL is required');
  const provider = new ethers.JsonRpcProvider(rpc);
  const { chainId } = await provider.getNetwork();
  const signer = dry ? null : new ethers.NonceManager(new ethers.Wallet(process.env.DEPLOYER_KEY ?? (() => { throw new Error('DEPLOYER_KEY is required'); })(), provider));

  for (const { factory, contracts } of SETS) {
    if ((await provider.getCode(factory)) === '0x') throw new Error(`CREATE2 factory ${factory} is not deployed on chain ${chainId}`);
    for (const c of contracts) {
      const predicted = ethers.getCreate2Address(factory, c.salt, ethers.keccak256(c.initCode));
      if (predicted.toLowerCase() !== c.address.toLowerCase()) throw new Error(`${c.name}: CREATE2 address mismatch (${predicted})`);
      const code = await provider.getCode(c.address);
      if (code !== '0x') {
        const same = ethers.keccak256(code) === c.runtimeCodeHash;
        console.log(`${c.name.padEnd(26)} ${c.address} present${same ? '' : '  WARNING: runtime code differs from canonical'}`);
        continue;
      }
      if (dry) { console.log(`${c.name.padEnd(26)} ${c.address} MISSING (would deploy)`); continue; }
      const tx = await signer.sendTransaction({ to: factory, data: ethers.concat([c.salt, c.initCode]) });
      const rcpt = await tx.wait();
      const ok = ethers.keccak256(await provider.getCode(c.address, rcpt.blockNumber)) === c.runtimeCodeHash;
      console.log(`${c.name.padEnd(26)} ${c.address} deployed tx=${tx.hash} ${ok ? 'code verified' : 'CODE MISMATCH'}`);
      if (!ok) process.exitCode = 1;
    }
  }
}
main().catch((e) => { console.error(String(e.shortMessage ?? e.message ?? e).slice(0, 300)); process.exit(1); });
