// Local end-to-end test: the project's Nexus 1.2.1 (compiled artifacts) + the canonical SmartSessions v1
// contracts (canonical-deployments.json, deployed through the Safe Singleton Factory exactly as on mainnet).
//
//   1) npx hardhat compile            (once, so artifacts/ exists)
//   2) npx hardhat node               (any dev chain on :8545)
//   3) node packages/smart-sessions/test/e2e.local.cjs
//      node packages/smart-sessions/test/e2e.scopes.cjs
//
// Env overrides: RPC_URL, ARTIFACTS_DIR (repo artifacts/contracts), ENTRYPOINT_ARTIFACT.
const { ethers, ss, provider, funder, EP, setup, sendOp, expect, results } = require('./harness.cjs');
const owner = ethers.Wallet.createRandom();
const agent = ethers.Wallet.createRandom();
const recipient = '0x000000000000000000000000000000000000bEEF';
const stranger = '0x000000000000000000000000000000000000dEaD';
const ownerSign = async (h) => owner.signMessage(ethers.getBytes(h));
const agentSign = (pid) => async (h) => ss.encodeUseSignature(pid, await ss.signUserOpHashForSession(h, agent));
(async () => {
  // their account, created the same way the frontend does
  const { factory: facAddr, tokenArt } = await setup();
  const fac = new ethers.Contract(facAddr, ['function createAccount(address,uint256,address[],uint8) payable returns (address)', 'function computeAccountAddress(address,uint256,address[],uint8) view returns (address)'], funder);
  const account = await fac.computeAccountAddress(owner.address, 1, [], 0);
  await (await fac.createAccount(owner.address, 1, [], 0)).wait();
  await (await funder.sendTransaction({ to: account, value: ethers.parseEther('5') })).wait();
  // a token
  const token = await new ethers.ContractFactory(tokenArt.abi, tokenArt.bytecode, funder).deploy('Test USD', 'TUSD'); await token.waitForDeployment();
  await (await token.mint(account, 1000n)).wait();
  const transferSel = token.interface.getFunction('transfer').selector;

  const now = (await provider.getBlock('latest')).timestamp;
  const session = ss.buildSession({
    agent: agent.address, salt: ss.randomSalt(), account,
    actions: [
      { target: recipient, selector: ss.NATIVE_TRANSFER_SELECTOR, policies: [ss.policies.valueLimit(ethers.parseEther('0.03')), ss.policies.usageLimit(2n), ss.policies.timeFrame({ validUntil: now + 3600 })] },
      { target: await token.getAddress(), selector: transferSel, policies: [
        ss.policies.uniAction({ rules: [
          { condition: ss.ParamCondition.EQUAL, offset: ss.arg(1), ref: recipient },
          { condition: ss.ParamCondition.LESS_THAN_OR_EQUAL, offset: ss.arg(2), ref: 50n },
        ] }),
        ss.policies.spendingLimits([{ token: await token.getAddress(), limit: 100n }]),
        ss.policies.timeFrame({ validUntil: now + 3600 }),
      ] },
    ],
  });
  const pid = ss.getPermissionId(session);

  // guards in buildSession
  for (const [n, f] of [['self target', () => ss.buildSession({ agent: agent.address, salt: ss.randomSalt(), account, actions: [{ target: account, selector: '0x9517e29f', policies: [ss.policies.usageLimit(1n)] }] })],
    ['no policies', () => ss.buildSession({ agent: agent.address, salt: ss.randomSalt(), actions: [{ target: recipient, selector: '0xffffffff', policies: [] }] })],
    ['sudo without allowSudo', () => ss.buildSession({ agent: agent.address, salt: ss.randomSalt(), actions: [{ target: recipient, selector: '0xffffffff', policies: [ss.policies.sudo()] }] })],
    ['missing salt', () => ss.buildSession({ agent: agent.address, actions: [{ target: recipient, selector: '0xffffffff', policies: [ss.policies.usageLimit(1n)] }] })]]) {
    let threw = false; try { f(); } catch { threw = true; } expect(`buildSession rejects ${n}`, { ok: threw, why: threw ? 'threw' : 'accepted' }, true);
  }

  const K1_KEY = 0n;
  expect('owner: install SmartSessions + enableSessions in one op', await sendOp(account, K1_KEY, [ss.installSmartSessionsCall(account), ss.enableSessionsCall([session])], ownerSign), true);
  const smart = new ethers.Contract(ss.ADDRESSES.SMART_SESSIONS, ss.smartSessionsIface, provider);
  expect('permission enabled on-chain', { ok: await smart.isPermissionEnabled(pid, account), why: pid }, true);

  const KEY = ss.smartSessionsNonceKey();
  const tok = await token.getAddress();
  const xfer = (to, amt) => ({ to: tok, value: 0n, data: token.interface.encodeFunctionData('transfer', [to, amt]) });
  expect('agent: native 0.01 ETH to recipient', await sendOp(account, KEY, [{ to: recipient, value: ethers.parseEther('0.01') }], agentSign(pid)), true);
  expect('agent: token.transfer(recipient, 40)', await sendOp(account, KEY, [xfer(recipient, 40n)], agentSign(pid)), true);
  expect('agent: batch [token 40, native 0.01]', await sendOp(account, KEY, [xfer(recipient, 40n), { to: recipient, value: ethers.parseEther('0.01') }], agentSign(pid)), true);
  expect('[deny] token 30 more (cumulative 110 > 100)', await sendOp(account, KEY, [xfer(recipient, 30n)], agentSign(pid)), false);
  expect('[deny] token to stranger (arg rule 1)', await sendOp(account, KEY, [xfer(stranger, 1n)], agentSign(pid)), false);
  expect('[deny] token amount 60 (arg rule 2 ≤ 50)', await sendOp(account, KEY, [xfer(recipient, 60n)], agentSign(pid)), false);
  expect('[deny] native 3rd use (usage limit 2)', await sendOp(account, KEY, [{ to: recipient, value: 1n }], agentSign(pid)), false);
  expect('[deny] self-call installModule', await sendOp(account, KEY, [{ to: account, value: 0n, data: ss.nexusIface.encodeFunctionData('installModule', [1n, agent.address, '0x']) }], agentSign(pid)), false);
  expect('[deny] call into SmartSessions (enable more for itself)', await sendOp(account, KEY, [ss.enableSessionsCall([session])], agentSign(pid)), false);
  expect('[deny] EIP-191 (personal_sign) session signature', await sendOp(account, KEY, [xfer(recipient, 1n)], async (h) => ss.encodeUseSignature(pid, await agent.signMessage(ethers.getBytes(h)))), false);
  const intruder = ethers.Wallet.createRandom();
  expect('[deny] other key with this permissionId', await sendOp(account, KEY, [xfer(recipient, 1n)], async (h) => ss.encodeUseSignature(pid, intruder.signingKey.sign(h).serialized)), false);
  const probs = ss.checkCallsAgainstSession(session, [xfer(stranger, 1n), { to: account, data: '0x12345678' }, { to: recipient, value: 1n }], account);
  expect('off-chain check flags self-call + unknown selector, passes allowlisted', { ok: probs.length === 2 && probs.some((p) => p.includes('self-call')), why: JSON.stringify(probs) }, true);
  const isValid = new ethers.Contract(account, ['function isValidSignature(bytes32,bytes) view returns (bytes4)'], provider);
  const h = ethers.id('permit'); const s1 = agent.signingKey.sign(h).serialized;
  const r1 = await isValid.isValidSignature(h, ethers.concat([ss.ADDRESSES.SMART_SESSIONS, pid, s1])).catch(() => 'revert');
  expect('[deny] ERC-1271 via SmartSessions with agent key', { ok: r1 === '0x1626ba7e', why: r1 }, false);
  expect('owner: removeSession', await sendOp(account, K1_KEY, [ss.removeSessionCall(pid)], ownerSign), true);
  expect('[deny] agent after removeSession', await sendOp(account, KEY, [xfer(recipient, 1n)], agentSign(pid)), false);
  console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed; token balance recipient=${await token.balanceOf(recipient)}`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(2); });
