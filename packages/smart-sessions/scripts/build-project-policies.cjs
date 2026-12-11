#!/usr/bin/env node
// Rebuilds (or, with --check, verifies) project-deployments.json from contracts/policies/*.sol.
// The address is a CREATE2 address on the Safe Singleton Factory, so it is the same on every chain, but only for
// byte-identical init code: the compiler version and settings below are part of the address.
//   cd packages/smart-sessions && npm i --no-save solc@0.8.28 && node scripts/build-project-policies.cjs [--check]
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const solc = require('solc');

const REPO = path.resolve(__dirname, '../../..');
const OUT = path.join(__dirname, '../project-deployments.json');
const FACTORY = '0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7';
const SOLC = '0.8.28';
const SETTINGS = { optimizer: { enabled: true, runs: 200 }, evmVersion: 'cancun', metadata: { bytecodeHash: 'none', appendCBOR: false } };
const POLICIES = [{ name: 'RecipientAllowlistPolicy', file: 'contracts/policies/RecipientAllowlistPolicy.sol', saltLabel: 'aa-smart-wallet.RecipientAllowlistPolicy.v2' }];

if (!solc.version().startsWith(SOLC)) throw new Error(`solc ${SOLC} is required (found ${solc.version()}); run: npm i --no-save solc@${SOLC}`);
const contracts = POLICIES.map((p) => {
  const input = { language: 'Solidity', sources: { [path.basename(p.file)]: { content: fs.readFileSync(path.join(REPO, p.file), 'utf8') } },
    settings: { ...SETTINGS, outputSelection: { '*': { '*': ['evm.bytecode.object', 'evm.deployedBytecode.object'] } } } };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === 'error');
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join('\n'));
  const c = out.contracts[path.basename(p.file)][p.name];
  const initCode = '0x' + c.evm.bytecode.object;
  const salt = '0x' + '00'.repeat(20) + ethers.id(p.saltLabel).slice(2, 26);
  return { name: p.name, address: ethers.getCreate2Address(FACTORY, salt, ethers.keccak256(initCode)), salt, initCode, runtimeCodeHash: ethers.keccak256('0x' + c.evm.deployedBytecode.object) };
});
const doc = { source: `${POLICIES.map((p) => p.file).join(', ')} (compiled standalone; see packages/smart-sessions/scripts/build-project-policies.cjs)`,
  factory: FACTORY, compiler: { solc: solc.version(), settings: SETTINGS }, contracts };
if (process.argv.includes('--check')) {
  const current = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  const same = JSON.stringify(current.contracts) === JSON.stringify(doc.contracts);
  console.log(same ? 'project-deployments.json matches the sources' : 'project-deployments.json is OUT OF DATE');
  process.exit(same ? 0 : 1);
}
fs.writeFileSync(OUT, JSON.stringify(doc, null, 1) + '\n');
for (const c of contracts) console.log(`${c.name} ${c.address}`);
