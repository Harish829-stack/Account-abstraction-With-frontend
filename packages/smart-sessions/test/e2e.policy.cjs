// RecipientAllowlistPolicy on its own: a funded EOA plays the multiplexer (SmartSessions passes msg.sender).
// Run like the other e2e tests (hardhat node on :8545).
const { ethers, ss, funder, setup, expect, summary } = require('./harness.cjs');

(async () => {
  await setup();
  const policy = new ethers.Contract(ss.ADDRESSES.RECIPIENT_ALLOWLIST_POLICY, [
    'function initializeWithMultiplexer(address account, bytes32 configId, bytes initData)',
    'function checkAction(bytes32 id, address account, address target, uint256 value, bytes data) view returns (uint256)',
    'function supportsInterface(bytes4) view returns (bool)',
    'function isAllowed(bytes32 id, address multiplexer, address account, address recipient) view returns (bool)',
  ], funder);
  const mux = await funder.getAddress();
  const account = '0x00000000000000000000000000000000000ACC01';
  const id = ethers.id('config-1');
  const [alice, bob, carol] = ['0x000000000000000000000000000000000000A11C', '0x0000000000000000000000000000000000000B0B', '0x0000000000000000000000000000000000000CA7'];
  const iface = new ethers.Interface(['function transfer(address,uint256)']);
  const check = async (data, acct = account, cfg = id) => {
    try { return { ok: (await policy.checkAction(cfg, acct, alice, 0n, data)) === 0n, why: 'returned' }; } catch (e) { return { ok: false, why: `reverted ${e.shortMessage ?? ''}` }; }
  };
  // Expected-to-fail inits are simulated (a failed send would leave a gap in the NonceManager's nonces).
  const tx = async (args, simulateOnly = false) => {
    try {
      await policy.initializeWithMultiplexer.staticCall(...args);
      if (!simulateOnly) await (await policy.initializeWithMultiplexer(...args)).wait();
      return { ok: true, why: simulateOnly ? 'simulated' : 'mined' };
    } catch (e) { return { ok: false, why: `reverted ${e.revert?.name ?? e.shortMessage ?? ''}` }; }
  };
  const enc = (list) => ethers.AbiCoder.defaultAbiCoder().encode(['address[]'], [list]);

  expect('ERC-165: IActionPolicy (checkAction)', { ok: await policy.supportsInterface(policy.interface.getFunction('checkAction').selector), why: '' }, true);
  expect('ERC-165: IPolicy (initializeWithMultiplexer)', { ok: await policy.supportsInterface(policy.interface.getFunction('initializeWithMultiplexer').selector), why: '' }, true);
  expect('ERC-165: IERC165', { ok: await policy.supportsInterface('0x01ffc9a7'), why: '' }, true);
  expect('ERC-165: random id', { ok: await policy.supportsInterface('0xdeadbeef'), why: '' }, false);
  expect('[deny] check before init reverts', await check(iface.encodeFunctionData('transfer', [alice, 1n])), false);
  expect('[deny] init with empty list', await tx([account, id, enc([])], true), false);
  expect('[deny] init with the account itself', await tx([account, id, enc([alice, account])], true), false);
  expect('[deny] init with zero address', await tx([account, id, enc([ethers.ZeroAddress])], true), false);
  expect('[deny] init with duplicate', await tx([account, id, enc([alice, alice])], true), false);
  expect('[deny] init with 33 recipients', await tx([account, id, enc(Array.from({ length: 33 }, (_, i) => ethers.zeroPadValue(ethers.toBeHex(i + 1), 20)))], true), false);
  expect('init [alice, bob]', await tx([account, id, enc([alice, bob])]), true);
  expect('alice allowed', await check(iface.encodeFunctionData('transfer', [alice, 5n])), true);
  expect('bob allowed', await check(iface.encodeFunctionData('transfer', [bob, 5n])), true);
  expect('[deny] carol', await check(iface.encodeFunctionData('transfer', [carol, 5n])), false);
  expect('[deny] short calldata', await check('0xa9059cbb'), false);
  const dirty = iface.encodeFunctionData('transfer', [alice, 1n]).replace(/^(0x[0-9a-f]{8})00/, '$1ff');
  expect('[deny] dirty upper bits', await check(dirty), false);
  expect('[deny] other account (state is per account)', await check(iface.encodeFunctionData('transfer', [alice, 5n]), '0x00000000000000000000000000000000000ACC02'), false);
  expect('[deny] other config id', await check(iface.encodeFunctionData('transfer', [alice, 5n]), account, ethers.id('config-2')), false);
  expect('re-init [carol] overwrites', await tx([account, id, enc([carol])]), true);
  expect('carol allowed after re-init', await check(iface.encodeFunctionData('transfer', [carol, 5n])), true);
  expect('[deny] alice dropped after re-init', await check(iface.encodeFunctionData('transfer', [alice, 5n])), false);
  expect('isAllowed view agrees', { ok: (await policy.isAllowed(id, mux, account, carol)) && !(await policy.isAllowed(id, mux, account, bob)), why: '' }, true);
  summary();
})().catch((e) => { console.error(e); process.exit(2); });
