'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { planGas, publicGasPlan, gasNoteFor, paymasterPreCharge } = require('../paymasterRouter');

const ACCOUNT = '0x327417CC2049d9921d94c0FAA185a940925adcD9';
const PM = '0x505Ff509afb5b3a269D1bF504b8803acfFc0F55b';
const USDC = ethers.getAddress('0x4665ed736379c8b1bede411ebcda607dd4cab111');
const ERC20 = new ethers.Interface(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)']);
const PMI = new ethers.Interface([
    'function maxNativePriceUsd() view returns (uint256)',
    'function NATIVE_USD_FEED_DECIMALS() view returns (uint8)',
    'function tokenConfigs(address) view returns (bool enabled, uint8 decimals, uint8 feedDecimals, address tokenUsdFeed, uint256 minTokenPriceUsd)',
]);
const enc = (iface, fn, values) => iface.encodeFunctionResult(fn, values);
const EP = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';
const EPI = new ethers.Interface(['function getDepositInfo(address) view returns (uint112 deposit, bool staked, uint112 stake, uint32 unstakeDelaySec, uint48 withdrawTime)']);

/** A provider whose chain state is a plain object. */
function fakeProvider({ balance = 780_000_000n, allowance = 10_000_000_000n, eth = 10n ** 17n, enabled = true, maxNative = 3000n * 10n ** 8n,
    pmStake = { deposit: 2n * 10n ** 17n, staked: true, stake: 10n ** 17n, unstakeDelaySec: 86400 } } = {}) {
    const provider = {
        getBalance: async () => eth,
        async call(tx) {
            const sel = tx.data.slice(0, 10);
            if (sel === ERC20.getFunction('balanceOf').selector) return enc(ERC20, 'balanceOf', [balance]);
            if (sel === ERC20.getFunction('allowance').selector) return enc(ERC20, 'allowance', [allowance]);
            if (sel === PMI.getFunction('maxNativePriceUsd').selector) return enc(PMI, 'maxNativePriceUsd', [maxNative]);
            if (sel === PMI.getFunction('NATIVE_USD_FEED_DECIMALS').selector) return enc(PMI, 'NATIVE_USD_FEED_DECIMALS', [8]);
            if (sel === EPI.getFunction('getDepositInfo').selector) {
                const [who] = EPI.decodeFunctionData('getDepositInfo', tx.data);
                if (who.toLowerCase() !== PM.toLowerCase()) return enc(EPI, 'getDepositInfo', [0n, false, 0n, 0, 0]);
                const s = pmStake;
                return enc(EPI, 'getDepositInfo', [s.deposit, s.staked, s.stake, s.unstakeDelaySec, 0]);
            }
            if (sel === PMI.getFunction('tokenConfigs').selector) return enc(PMI, 'tokenConfigs', [enabled, 6, 8, ethers.ZeroAddress, 90_000_000n]);
            throw new Error(`unexpected call ${sel}`); // EntryPoint deposit lookups fall back to 0
        },
    };
    provider.provider = provider;
    return provider;
}

const base = (over = {}) => ({
    provider: fakeProvider(over.chain), smartAccountAddress: ACCOUNT, paymasterAddress: PM, gasTokenAddress: USDC,
    permitsPaymaster: true, gasMode: 'auto', tokenEthExchangeRate: 3000n * 10n ** 6n,
    gasEstimate: { callGasLimit: '100000', verificationGasLimit: '200000', preVerificationGas: '50000' },
    maxFeePerGas: 2_000_000_000n, entryPointAddress: undefined, ...over.opts,
});

test('pre-charge uses the paymaster price ceiling, not the live price', () => {
    // 0.01 ETH at a $10,000 ceiling with a $0.90 token floor and 10% markup = 122.222222 USDC.
    const v = paymasterPreCharge({ maxCostWei: 10n ** 16n, tokenDecimals: 6, tokenFeedDecimals: 8, minTokenPriceUsd: 90_000_000n, maxNativePriceUsd: 10_000n * 10n ** 8n, nativeFeedDecimals: 8 });
    assert.equal(v, 122_222_222n);
});

test('enabled when the session permits it and balance and allowance cover the pre-charge', async () => {
    const plan = await planGas(base());
    assert.equal(plan.status, 'enabled');
    assert.equal(plan.mode, 'paymaster');
    assert.equal(plan.route.paymaster, PM);
    assert.equal(plan.route.paymasterData, USDC);
    assert.equal(publicGasPlan(plan).paymaster.status, 'enabled');
    assert.match(gasNoteFor(plan), /through the paymaster/);
});

test('needs_allowance when the allowance is below the pre-charge, and falls back to ETH', async () => {
    const plan = await planGas(base({ chain: { allowance: 1n } }));
    assert.equal(plan.status, 'needs_allowance');
    assert.equal(plan.mode, 'native');
    assert.equal(plan.route, null);
    assert.equal(plan.canPay, true);
    assert.match(gasNoteFor(plan), /Increase your USDC allowance/);
    assert.ok(BigInt(plan.required) > 1n);
});

test('needs_balance when the account holds too little USDC', async () => {
    const plan = await planGas(base({ chain: { balance: 1n } }));
    assert.equal(plan.status, 'needs_balance');
    assert.equal(plan.mode, 'native');
});

test('a session that does not permit a paymaster never uses one, whatever the allowance', async () => {
    for (const permitsPaymaster of [false, undefined]) {
        const plan = await planGas(base({ opts: { permitsPaymaster } }));
        assert.equal(plan.status, 'not_permitted');
        assert.equal(plan.mode, 'native');
        assert.equal(plan.route, null);
    }
});

test('the user can choose ETH even when the paymaster is available', async () => {
    const plan = await planGas(base({ opts: { gasMode: 'native' } }));
    assert.equal(plan.status, 'user_declined');
    assert.equal(plan.mode, 'native');
});

test('token not accepted, missing price and missing configuration are reported, not thrown', async () => {
    assert.equal((await planGas(base({ chain: { enabled: false } }))).status, 'token_not_accepted');
    assert.equal((await planGas(base({ opts: { tokenEthExchangeRate: null } }))).status, 'price_unavailable');
    assert.equal((await planGas(base({ opts: { paymasterAddress: '' } }))).status, 'not_configured');
});

test('cannot pay when ETH is short and the paymaster is not usable', async () => {
    const plan = await planGas(base({ chain: { eth: 0n, allowance: 1n } }));
    assert.equal(plan.canPay, false);
    assert.equal(publicGasPlan(plan).canPay, false);
});

test('the public plan carries strings only', async () => {
    const pub = publicGasPlan(await planGas(base()));
    JSON.stringify(pub); // BigInt would throw
    assert.equal(typeof pub.paymaster.requiredAllowance, 'string');
});

test('an unstaked paymaster is never offered: bundlers accept its ops and drop them while bundling', async () => {
    const unstaked = { deposit: 2n * 10n ** 17n, staked: false, stake: 0n, unstakeDelaySec: 0 };
    const plan = await planGas(base({ chain: { pmStake: unstaked }, opts: { entryPointAddress: EP } }));
    assert.equal(plan.status, 'paymaster_unstaked');
    assert.equal(plan.mode, 'native');
    assert.equal(plan.route, null);
    assert.match(gasNoteFor(plan), /not staked/);
});

test('a stake with an unstake delay under one day counts as unstaked', async () => {
    const short = { deposit: 2n * 10n ** 17n, staked: true, stake: 10n ** 17n, unstakeDelaySec: 60 };
    assert.equal((await planGas(base({ chain: { pmStake: short }, opts: { entryPointAddress: EP } }))).status, 'paymaster_unstaked');
});

test('a staked paymaster with too small a deposit is reported as underfunded', async () => {
    const poor = { deposit: 1n, staked: true, stake: 10n ** 17n, unstakeDelaySec: 86400 };
    assert.equal((await planGas(base({ chain: { pmStake: poor }, opts: { entryPointAddress: EP } }))).status, 'paymaster_underfunded');
});

test('a staked, funded paymaster is enabled when the EntryPoint is checked', async () => {
    const plan = await planGas(base({ opts: { entryPointAddress: EP } }));
    assert.equal(plan.status, 'enabled');
    assert.equal(plan.mode, 'paymaster');
});
