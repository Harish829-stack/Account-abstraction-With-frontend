'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { describeIntent, simulateExecution, decideTier, publicPreview, BALANCE_READER } = require('../agentPipeline');
const { SIM_HELPER_RUNTIME, SIM_HELPER_IN, SIM_HELPER_OUT } = require('../simHelper');
const { encodeERC7579Single, encodeERC7579Batch, encodeERC20Transfer } = require('../userOpBuilder');
const { createMemoryStore } = require('../kvStore');
const { createPendingActions } = require('../pendingActions');

const ACCOUNT = ethers.getAddress('0x00000000000000000000000000000000000acc01');
const USDC = ethers.getAddress('0x0000000000000000000000000000000000005dc0');
const POOL = ethers.getAddress('0x0000000000000000000000000000000000000a4e');
const ALICE = ethers.getAddress('0x000000000000000000000000000000000000a11c');
const EP = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';
const ERC20 = new ethers.Interface(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256)']);

const transferCall = (amount) => encodeERC7579Single(USDC, 0n, encodeERC20Transfer(ALICE, amount));

test('describeIntent decodes the calldata, not the model text', () => {
    const intent = describeIntent('erc20_transfer', transferCall(2_500000n), { account: ACCOUNT, repeat: 2 });
    assert.equal(intent.recipient, ALICE);
    assert.equal(intent.amount, 2_500000n);
    assert.equal(intent.total, 5_000000n);
    assert.match(intent.text, /Send 2.5 USDC to 0x0000…a11c \(2 times\)/);
    assert.deepEqual(intent.expected.map((e) => [e.holder, e.asset, e.delta]), [[ACCOUNT, USDC, -2_500000n], [ALICE, USDC, 2_500000n], [ACCOUNT, 'ETH', 0n]]);
    const eth = describeIntent('transfer_eth', encodeERC7579Single(ALICE, 10n ** 15n, '0x'), { account: ACCOUNT });
    assert.equal(eth.symbol, 'ETH');
    assert.equal(eth.recipient, ALICE);
    const approve = ERC20.encodeFunctionData('approve', [POOL, 7n]);
    const deposit = new ethers.Interface(['function deposit(uint256)']).encodeFunctionData('deposit', [7n]);
    const aave = describeIntent('aave_supply', encodeERC7579Batch([USDC, POOL], [0n, 0n], [approve, deposit]), { account: ACCOUNT });
    assert.equal(aave.recipient, null);
    assert.equal(aave.amount, 7n);
});

test('decideTier: auto only under the limit, to a known recipient, with a verified simulation', () => {
    const thresholds = { USDC: 10_000000n, ETH: 10n ** 16n };
    const intent = describeIntent('erc20_transfer', transferCall(5_000000n), { account: ACCOUNT });
    const verified = { verified: true };
    assert.equal(decideTier({ intent, simulation: verified, knownRecipient: true, thresholds }).requiresConfirmation, false);
    assert.deepEqual(decideTier({ intent, simulation: verified, knownRecipient: false, thresholds }).reasons, ['this is the first payment to this recipient from this assistant']);
    assert.equal(decideTier({ intent, simulation: { verified: false }, knownRecipient: true, thresholds }).requiresConfirmation, true);
    const big = describeIntent('erc20_transfer', transferCall(4_000000n), { account: ACCOUNT, repeat: 3 });
    assert.match(decideTier({ intent: big, simulation: verified, knownRecipient: true, thresholds }).reasons[0], /above your automatic-approval limit/, 'repeat counts toward the total');
    assert.equal(decideTier({ intent, simulation: verified, knownRecipient: true, thresholds: { USDC: 0n, ETH: 0n } }).requiresConfirmation, true, '0 = always confirm');
});

/** Fake provider: balances in a map; the eth_call override (SimHelper) and eth_simulateV1 apply `effect` then answer the reads. */
const abi = ethers.AbiCoder.defaultAbiCoder();
function fakeProvider({ balances, effect, simulate = true, override = true, revert = null }) {
    const key = (holder, asset) => `${holder.toLowerCase()}|${asset}`;
    const read = (state, holder, asset) => state.get(key(holder, asset)) ?? 0n;
    return {
        async getBalance(holder) { return read(balances, holder, 'ETH'); },
        async call(tx) {
            if (tx.from) { if (revert) { const e = new Error('reverted'); e.code = 'CALL_EXCEPTION'; e.data = revert; throw e; } return '0x'; }
            const [holder] = ERC20.decodeFunctionData('balanceOf', tx.data);
            return ethers.toBeHex(read(balances, holder, ethers.getAddress(tx.to)), 32);
        },
        async send(method, params) {
            if (method === 'eth_call') {
                if (!override) { const e = new Error('state override not supported'); e.error = { code: -32602 }; throw e; }
                const [tx, tag, overrides] = params;
                assert.equal(tag, 'latest');
                assert.equal(tx.to, EP, 'helper runs at the EntryPoint address');
                assert.equal(overrides[EP].code, SIM_HELPER_RUNTIME, 'helper code injected');
                const [account, , assets, holders] = abi.decode(SIM_HELPER_IN, tx.data);
                assert.equal(account, ACCOUNT);
                const readAll = (state) => assets.map((a, i) => read(state, holders[i], a === ethers.ZeroAddress ? 'ETH' : ethers.getAddress(a)));
                if (revert) return abi.encode(SIM_HELPER_OUT, [false, revert, readAll(balances), readAll(balances)]);
                const after = new Map(balances);
                effect(after, key);
                return abi.encode(SIM_HELPER_OUT, [true, '0x', readAll(balances), readAll(after)]);
            }
            assert.equal(method, 'eth_simulateV1');
            if (!simulate) { const e = new Error('the method eth_simulateV1 does not exist'); e.error = { code: -32601 }; throw e; }
            const [{ blockStateCalls: [{ stateOverrides, calls: [exec, ...reads] }] }] = params;
            assert.ok(stateOverrides[BALANCE_READER], 'balance reader injected');
            assert.equal(exec.from, EP);
            if (revert) return [{ calls: [{ status: '0x0', returnData: revert }] }];
            const after = new Map(balances);
            effect(after, key);
            return [{ calls: [{ status: '0x1', returnData: '0x' }, ...reads.map((r) => {
                if (r.to === BALANCE_READER) return { status: '0x1', returnData: ethers.toBeHex(read(after, ethers.getAddress('0x' + r.data.slice(26)), 'ETH'), 32) };
                const [holder] = ERC20.decodeFunctionData('balanceOf', r.data);
                return { status: '0x1', returnData: ethers.toBeHex(read(after, holder, ethers.getAddress(r.to)), 32) };
            })] }];
        }
    };
}

test('simulateExecution measures balance changes and flags mismatches', async () => {
    const intent = describeIntent('erc20_transfer', transferCall(3n), { account: ACCOUNT });
    const balances = new Map([[`${ACCOUNT.toLowerCase()}|${USDC}`, 10n]]);
    const honest = fakeProvider({ balances, effect: (s, k) => { s.set(k(ACCOUNT, USDC), 7n); s.set(k(ALICE, USDC), 3n); } });
    const ok = await simulateExecution({ provider: honest, account: ACCOUNT, callData: transferCall(3n), entryPoint: EP, expected: intent.expected });
    assert.equal(ok.verified, true);
    assert.deepEqual(publicPreview(intent, ok).simulation.changes.map((c) => c.delta), ['-3', '3']);
    // A token that takes a fee (or anything else unexpected) must not pass as verified.
    const feeToken = fakeProvider({ balances, effect: (s, k) => { s.set(k(ACCOUNT, USDC), 7n); s.set(k(ALICE, USDC), 2n); } });
    const bad = await simulateExecution({ provider: feeToken, account: ACCOUNT, callData: transferCall(3n), entryPoint: EP, expected: intent.expected });
    assert.equal(bad.verified, false);
    assert.equal(bad.mismatches.length, 1);
    // Hidden ETH outflow on a token action is caught.
    const drain = fakeProvider({ balances: new Map([...balances, [`${ACCOUNT.toLowerCase()}|ETH`, 5n]]), effect: (s, k) => { s.set(k(ACCOUNT, USDC), 7n); s.set(k(ALICE, USDC), 3n); s.set(k(ACCOUNT, 'ETH'), 0n); } });
    assert.equal((await simulateExecution({ provider: drain, account: ACCOUNT, callData: transferCall(3n), entryPoint: EP, expected: intent.expected })).verified, false);
});

test('simulateExecution uses the eth_call override first and eth_simulateV1 only when overrides are unavailable', async () => {
    const intent = describeIntent('erc20_transfer', transferCall(3n), { account: ACCOUNT });
    const balances = new Map([[`${ACCOUNT.toLowerCase()}|${USDC}`, 10n]]);
    const effect = (s, k) => { s.set(k(ACCOUNT, USDC), 7n); s.set(k(ALICE, USDC), 3n); };
    const viaOverride = await simulateExecution({ provider: fakeProvider({ balances, effect }), account: ACCOUNT, callData: transferCall(3n), entryPoint: EP, expected: intent.expected });
    assert.deepEqual([viaOverride.mode, viaOverride.verified], ['override', true]);
    const viaSimulateV1 = await simulateExecution({ provider: fakeProvider({ balances, effect, override: false }), account: ACCOUNT, callData: transferCall(3n), entryPoint: EP, expected: intent.expected });
    assert.deepEqual([viaSimulateV1.mode, viaSimulateV1.verified], ['simulateV1', true]);
});

test('simulateExecution scales the shown balance changes for a repeated action', async () => {
    const intent = describeIntent('erc20_transfer', transferCall(3n), { account: ACCOUNT, repeat: 3 });
    const balances = new Map([[`${ACCOUNT.toLowerCase()}|${USDC}`, 20n]]);
    const effect = (s, k) => { s.set(k(ACCOUNT, USDC), 17n); s.set(k(ALICE, USDC), 3n); };
    for (const override of [true, false]) {
        const sim = await simulateExecution({ provider: fakeProvider({ balances, effect, override }), account: ACCOUNT, callData: transferCall(3n), entryPoint: EP, expected: intent.expected, repeat: 3 });
        assert.equal(sim.verified, true, 'a single run is what is checked against the expected change');
        const deltas = sim.diffs.map((d) => d.delta).filter((d) => d !== 0n).sort();
        assert.deepEqual(deltas, [-9n, 9n], 'the totals shown are three runs');
    }
});

test('simulateExecution: revert, insufficient funds and eth_call fallback', async () => {
    const intent = describeIntent('erc20_transfer', transferCall(3n), { account: ACCOUNT });
    const funded = new Map([[`${ACCOUNT.toLowerCase()}|${USDC}`, 10n]]);
    const reason = ethers.concat(['0x08c379a0', ethers.AbiCoder.defaultAbiCoder().encode(['string'], ['paused'])]);
    const reverted = await simulateExecution({ provider: fakeProvider({ balances: funded, revert: reason }), account: ACCOUNT, callData: transferCall(3n), entryPoint: EP, expected: intent.expected });
    assert.deepEqual([reverted.reverted, reverted.reason], [true, 'paused']);
    const poor = await simulateExecution({ provider: fakeProvider({ balances: new Map([[`${ACCOUNT.toLowerCase()}|${USDC}`, 5n]]) }), account: ACCOUNT, callData: transferCall(3n), entryPoint: EP, expected: intent.expected, repeat: 2 });
    assert.equal(poor.reverted, true);
    assert.match(poor.reason, /not enough/);
    const noSimulate = await simulateExecution({ provider: fakeProvider({ balances: funded, simulate: false, override: false }), account: ACCOUNT, callData: transferCall(3n), entryPoint: EP, expected: intent.expected });
    assert.deepEqual([noSimulate.mode, noSimulate.reverted, noSimulate.verified], ['eth_call', false, false]);
    const noSimulateRevert = await simulateExecution({ provider: fakeProvider({ balances: funded, simulate: false, override: false, revert: reason }), account: ACCOUNT, callData: transferCall(3n), entryPoint: EP, expected: intent.expected });
    assert.equal(noSimulateRevert.reverted, true);
});

test('pending actions are single-use, owner-bound and expire', async () => {
    const store = createMemoryStore();
    const pending = createPendingActions(store, 50);
    const owner = { userAddress: '0xAbc0000000000000000000000000000000000001', smartAccountAddress: ACCOUNT, chainId: 84532 };
    const base = { userAddress: owner.userAddress.toLowerCase(), smartAccountAddress: ACCOUNT.toLowerCase(), chainId: 84532, callData: '0x', toolName: 'erc20_transfer', repeatCount: 1 };
    const { id } = await pending.create(base);
    assert.equal((await pending.claim(id, { ...owner, userAddress: '0x0000000000000000000000000000000000000bad' })).error, 'FORBIDDEN');
    assert.ok((await pending.claim(id, owner)).action, 'owner can still claim after a foreign attempt');
    assert.equal((await pending.claim(id, owner)).error, 'NOT_FOUND', 'single use');
    const second = await pending.create(base);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal((await pending.claim(second.id, owner)).error, 'NOT_FOUND', 'expired entries are gone');
    assert.equal((await pending.claim('not-an-id', owner)).error, 'NOT_FOUND');
});

test('describeIntent reads the minimum output of a Uniswap V3 exactInputSingle', () => {
    const v3 = new ethers.Interface(['function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96))']);
    const WETH = ethers.getAddress('0x00000000000000000000000000000000000000e7');
    const data = v3.encodeFunctionData('exactInputSingle', [{ tokenIn: WETH, tokenOut: USDC, fee: 3000, recipient: ACCOUNT, amountIn: 10n ** 15n, amountOutMinimum: 2_970000n, sqrtPriceLimitX96: 0n }]);
    const intent = describeIntent('uniswap_swap', encodeERC7579Single(POOL, 10n ** 15n, data), { account: ACCOUNT, usdc: USDC });
    assert.equal(intent.minOut, 2_970000n);
    assert.match(intent.text, /Swap 0.001 ETH for at least 2.97 USDC/);
    assert.deepEqual(intent.expected[1], { holder: ACCOUNT, asset: USDC, delta: 2_970000n, op: 'gte' });
});
