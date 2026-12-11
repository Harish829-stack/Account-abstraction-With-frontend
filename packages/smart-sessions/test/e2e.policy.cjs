// RecipientAllowlistPolicy (v2) on its own: a funded EOA plays the multiplexer (SmartSessions passes msg.sender).
// Run like the other e2e tests (hardhat node on :8545).
const { ethers, ss, provider, funder, setup, expect, summary } = require('./harness.cjs');

(async () => {
  await setup();
  const ABI = [
    'function initializeWithMultiplexer(address account, bytes32 configId, bytes initData)',
    'function checkAction(bytes32 id, address account, address target, uint256 value, bytes data) view returns (uint256)',
    'function supportsInterface(bytes4) view returns (bool)',
    'function isAllowed(bytes32 id, address multiplexer, address account, address recipient, bytes4 selector) view returns (bool)',
    'function isInitialized(address account, bytes32 configId) view returns (bool)',
    'function isInitialized(address account, address multiplexer, bytes32 configId) view returns (bool)',
    'function isModuleType(uint256) pure returns (bool)',
    'function onInstall(bytes)', 'function onUninstall(bytes)',
    'function MAX_RECIPIENTS() view returns (uint256)',
  ];
  const policy = new ethers.Contract(ss.ADDRESSES.RECIPIENT_ALLOWLIST_POLICY, ABI, funder);
  const mux = await funder.getAddress();
  const account = '0x00000000000000000000000000000000000ACC01';
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const SEL = { transfer: '0xa9059cbb', approve: '0x095ea7b3', transferFrom: '0x23b872dd', permit: '0xd505accf' };
  const [alice, bob, carol] = ['0x000000000000000000000000000000000000A11C', '0x0000000000000000000000000000000000000B0B', '0x0000000000000000000000000000000000000CA7'];
  const enc = (list, sel = SEL.transfer) => coder.encode(['bytes4', 'address[]'], [sel, list]);
  const sorted = (list) => [...list].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  const ifaceTok = new ethers.Interface(['function transfer(address,uint256)', 'function approve(address,uint256)', 'function transferFrom(address,address,uint256)']);
  const check = async (data, { acct = account, cfg, as } = {}) => {
    try { return { ok: (await (as ?? policy).checkAction(cfg, acct, alice, 0n, data)) === 0n, why: 'returned' }; } catch (e) { return { ok: false, why: `reverted ${e.shortMessage ?? ''}` }; }
  };
  const xfer = (to) => ifaceTok.encodeFunctionData('transfer', [to, 5n]);
  // Expected-to-fail inits are simulated (a failed send would leave a gap in the NonceManager's nonces).
  const init = async (args, simulateOnly = false) => {
    try {
      await policy.initializeWithMultiplexer.staticCall(...args);
      if (!simulateOnly) await (await policy.initializeWithMultiplexer(...args)).wait();
      return { ok: true, why: simulateOnly ? 'simulated' : 'mined' };
    } catch (e) { return { ok: false, why: `reverted ${e.revert?.name ?? e.shortMessage ?? ''}` }; }
  };
  const tiny = (n) => ethers.zeroPadValue(ethers.toBeHex(n), 20);
  let n = 0; const fresh = () => ethers.id(`config-${n++}`);

  // ---- interface surface ----
  const sel = (f) => policy.interface.getFunction(f).selector;
  const xor = (...ids) => ethers.toBeHex(ids.reduce((a, b) => a ^ BigInt(b), 0n), 4);
  const sel2 = (sig) => ethers.id(sig).slice(0, 10);
  expect('ERC-165: IActionPolicy (checkAction)', { ok: await policy.supportsInterface(sel('checkAction')), why: '' }, true);
  expect('ERC-165: IPolicy id (XOR of its three functions)', { ok: await policy.supportsInterface(xor(sel('initializeWithMultiplexer'), sel2('isInitialized(address,bytes32)'), sel2('isInitialized(address,address,bytes32)'))), why: '' }, true);
  expect('ERC-165: legacy IPolicy (initializeWithMultiplexer selector)', { ok: await policy.supportsInterface(sel('initializeWithMultiplexer')), why: '' }, true);
  expect('ERC-165: IERC165', { ok: await policy.supportsInterface('0x01ffc9a7'), why: '' }, true);
  expect('ERC-165: random id', { ok: await policy.supportsInterface('0xdeadbeef'), why: '' }, false);
  expect('IModule: isModuleType(7) policy', { ok: await policy.isModuleType(7), why: '' }, true);
  expect('IModule: isModuleType(1) validator', { ok: await policy.isModuleType(1), why: '' }, false);
  expect('[deny] onInstall reverts', await policy.onInstall.staticCall('0x').then(() => ({ ok: true, why: '' }), () => ({ ok: false, why: 'reverted' })), false);
  expect('[deny] onUninstall reverts', await policy.onUninstall.staticCall('0x').then(() => ({ ok: true, why: '' }), () => ({ ok: false, why: 'reverted' })), false);
  expect('MAX_RECIPIENTS is 10', { ok: (await policy.MAX_RECIPIENTS()) === 10n, why: '' }, true);

  // ---- init validation ----
  const id = fresh();
  expect('[deny] check before init fails closed', await check(xfer(alice), { cfg: id }), false);
  expect('isInitialized false before init', { ok: await policy['isInitialized(address,address,bytes32)'](account, mux, id), why: '' }, false);
  expect('[deny] init with empty list', await init([account, id, enc([])], true), false);
  expect('[deny] init with 11 recipients', await init([account, id, enc(Array.from({ length: 11 }, (_, i) => tiny(0x1000 + i)))], true), false);
  expect('[deny] init with zero address', await init([account, id, enc([ethers.ZeroAddress])], true), false);
  expect('[deny] init with 0x40 (ABI-offset look-alike)', await init([account, id, enc([tiny(0x40)])], true), false);
  expect('[deny] init with P256 precompile 0x100', await init([account, id, enc([tiny(0x100)])], true), false);
  expect('init with 0x101 is the first allowed address', await init([account, id, enc([tiny(0x101)])], true), true);
  expect('[deny] init with the account itself', await init([account, id, enc(sorted([alice, account]))], true), false);
  expect('[deny] init with duplicate', await init([account, id, enc([alice, alice])], true), false);
  expect('[deny] init unsorted (descending)', await init([account, id, enc([bob, alice].sort((a, b) => (BigInt(a) > BigInt(b) ? -1 : 1)))], true), false);
  expect('[deny] init with transferFrom selector', await init([account, id, enc([alice], SEL.transferFrom)], true), false);
  expect('[deny] init with permit selector', await init([account, id, enc([alice], SEL.permit)], true), false);
  const dirtySel = coder.encode(['bytes32', 'address[]'], ['0xa9059cbb00000000000000000000000000000000000000000000000000000001', [alice]]);
  expect('[deny] init with dirty selector padding', await init([account, id, dirtySel], true), false);

  // ---- happy path: transfer-bound config ----
  expect('init [alice, bob] (sorted)', await init([account, id, enc(sorted([alice, bob]))]), true);
  expect('isInitialized true after init', { ok: await policy['isInitialized(address,address,bytes32)'](account, mux, id), why: '' }, true);
  expect('isInitialized(account,id) uses msg.sender as multiplexer', { ok: await policy['isInitialized(address,bytes32)'](account, id), why: '' }, true);
  expect('alice allowed', await check(xfer(alice), { cfg: id }), true);
  expect('bob allowed', await check(xfer(bob), { cfg: id }), true);
  expect('[deny] carol', await check(xfer(carol), { cfg: id }), false);
  expect('[deny] short calldata', await check('0xa9059cbb', { cfg: id }), false);
  expect('[deny] empty calldata', await check('0x', { cfg: id }), false);
  const dirty = xfer(alice).replace(/^(0x[0-9a-f]{8})00/, '$1ff');
  expect('[deny] dirty upper bits', await check(dirty, { cfg: id }), false);
  expect('[deny] approve(alice) on a transfer-bound config', await check(ifaceTok.encodeFunctionData('approve', [alice, 1n]), { cfg: id }), false);
  expect('[deny] transferFrom(alice, ...) (first arg is a sender)', await check(ifaceTok.encodeFunctionData('transferFrom', [alice, bob, 1n]), { cfg: id }), false);
  expect('[deny] permit-style selector with alice as first word', await check(SEL.permit + xfer(alice).slice(10), { cfg: id }), false);
  expect('[deny] other account (state is per account)', await check(xfer(alice), { cfg: id, acct: '0x00000000000000000000000000000000000ACC02' }), false);
  expect('[deny] other config id', await check(xfer(alice), { cfg: fresh() }), false);
  expect('isAllowed(transfer) agrees', { ok: (await policy.isAllowed(id, mux, account, alice, SEL.transfer)) && !(await policy.isAllowed(id, mux, account, carol, SEL.transfer)) && !(await policy.isAllowed(id, mux, account, alice, SEL.approve)), why: '' }, true);

  // ---- write-once ----
  expect('[deny] re-init of the same config reverts (same list)', await init([account, id, enc(sorted([alice, bob]))], true), false);
  expect('[deny] re-init of the same config reverts (different list)', await init([account, id, enc([carol])], true), false);
  expect('alice still allowed after the failed re-init', await check(xfer(alice), { cfg: id }), true);
  expect('[deny] carol still not allowed (no union)', await check(xfer(carol), { cfg: id }), false);

  // ---- multiplexer isolation: someone else initialising the same (account, id) only writes their own namespace ----
  {
    const other = ethers.Wallet.createRandom().connect(provider);
    await (await funder.sendTransaction({ to: other.address, value: ethers.parseEther('1') })).wait();
    await (await policy.connect(other).initializeWithMultiplexer(account, id, enc([carol]))).wait();
    expect('[deny] a different multiplexer cannot add carol for our namespace', await check(xfer(carol), { cfg: id }), false);
    expect('a different multiplexer sees only its own list', await check(xfer(carol), { cfg: id, as: policy.connect(other) }), true);
    expect('[deny] ... and not ours', await check(xfer(alice), { cfg: id, as: policy.connect(other) }), false);
  }

  // ---- approve-bound config ----
  {
    const idA = fresh();
    expect('init approve-bound [bob]', await init([account, idA, enc([bob], SEL.approve)]), true);
    expect('approve(bob) allowed', await check(ifaceTok.encodeFunctionData('approve', [bob, 1n]), { cfg: idA }), true);
    expect('[deny] transfer(bob) on an approve-bound config', await check(xfer(bob), { cfg: idA }), false);
  }

  // ---- exactly 10 recipients ----
  const ten = Array.from({ length: 10 }, (_, i) => ethers.getAddress(tiny(0x2000 + i * 7)));
  const idTen = fresh();
  expect('init with exactly 10 recipients', await init([account, idTen, enc(ten)]), true);
  expect('all 10 allowed', { ok: (await Promise.all(ten.map((r) => check(xfer(r), { cfg: idTen })))).every((r) => r.ok), why: '' }, true);
  expect('[deny] the 11th address', await check(xfer(tiny(0x2000 + 70)), { cfg: idTen }), false);

  // ---- gas snapshot (hardhat estimateGas, includes the 21000 base); regression guard ----
  const gasInit = async (k) => policy.initializeWithMultiplexer.estimateGas(account, fresh(), enc(Array.from({ length: k }, (_, i) => ethers.getAddress(tiny(0x3000 + i)))));
  const g1 = await gasInit(1), g5 = await gasInit(5), g10 = await gasInit(10);
  const gCheck = await policy.checkAction.estimateGas(idTen, account, alice, 0n, xfer(ten[3]));
  console.log(`gas snapshot: init(1)=${g1} init(5)=${g5} init(10)=${g10} checkAction=${gCheck}`);
  expect('gas: init(5) under 190k', { ok: g5 < 190_000n, why: `${g5}` }, true);
  expect('gas: init(10) under 310k', { ok: g10 < 310_000n, why: `${g10}` }, true);
  expect('gas: checkAction under 30k (cold, incl. 21k base)', { ok: gCheck < 30_000n, why: `${gCheck}` }, true);

  // ---- randomised: membership must match exactly ----
  {
    let bad = 0; const trials = 40;
    const rnd = () => ethers.getAddress(ethers.hexlify(ethers.randomBytes(20)));
    for (let t = 0; t < trials; t++) {
      const k = 1 + Math.floor(Math.random() * 10);
      const list = sorted(Array.from({ length: k }, rnd).filter((a) => a !== account));
      if (new Set(list).size !== list.length) continue;
      const cfg = fresh(); const selName = Math.random() < 0.5 ? 'transfer' : 'approve';
      if (!(await init([account, cfg, enc(list, SEL[selName])])).ok) { bad++; continue; }
      const call = (name, to) => ifaceTok.encodeFunctionData(name, [to, 1n]);
      const other = selName === 'transfer' ? 'approve' : 'transfer';
      for (const m of list) {
        if (!(await check(call(selName, m), { cfg })).ok) bad++;           // member, bound selector
        if ((await check(call(other, m), { cfg })).ok) bad++;              // member, other selector
        if ((await check(call(selName, m).replace(/^(0x[0-9a-f]{8})00/, '$1' + (1 + Math.floor(Math.random() * 254)).toString(16).padStart(2, '0')), { cfg })).ok) bad++; // dirty bits
      }
      for (let j = 0; j < 8; j++) { const r = rnd(); if (!list.includes(r) && (await check(call(selName, r), { cfg })).ok) bad++; }
    }
    expect(`randomised: ${trials} configs, membership and selector binding match exactly`, { ok: bad === 0, why: `${bad} mismatches` }, true);
  }
  summary();
})().catch((e) => { console.error(e); process.exit(2); });
