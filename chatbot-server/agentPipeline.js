'use strict';
/**
 * The steps between "the model picked a tool" and "a user operation is signed":
 *   describeIntent  — what the calldata will do, decoded by the server (never the model's own words)
 *   simulateExecution — run it against current chain state and measure the balance changes
 *   decideTier      — run automatically, or ask the user to confirm first
 */
const { ethers } = require('ethers');

const ERC20 = new ethers.Interface([
    'function transfer(address,uint256)', 'function approve(address,uint256)', 'function balanceOf(address) view returns (uint256)'
]);
const DEPOSIT = new ethers.Interface(['function deposit(uint256)']);
const SWAP = new ethers.Interface(['function swapExactETHForTokens(uint256,address[],address,uint256)']);
const SWAP_V3 = new ethers.Interface(['function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96))']);
const EXECUTE = new ethers.Interface(['function execute(bytes32 mode, bytes executionCalldata)']);
const ETH = 'ETH';
// Injected with a state override during eth_simulateV1: returns BALANCE(calldataload(0)).
const BALANCE_READER = '0x00000000000000000000000000000000ba1a0ce0';
const BALANCE_READER_CODE = '0x6000353160005260206000f3';

/** ERC-7579 execute() calldata → [{ target, value, data }] (single 0x00.. or batch 0x01.. call type only). */
function decodeExecution(callData) {
    const [mode, execution] = EXECUTE.decodeFunctionData('execute', callData);
    if (mode === ethers.ZeroHash) {
        const hex = execution.slice(2);
        if (hex.length < 104) throw new Error('invalid single execution');
        return [{ target: ethers.getAddress('0x' + hex.slice(0, 40)), value: BigInt('0x' + hex.slice(40, 104)), data: '0x' + hex.slice(104) }];
    }
    if (mode === '0x01' + '00'.repeat(31)) {
        const [calls] = ethers.AbiCoder.defaultAbiCoder().decode(['tuple(address target,uint256 value,bytes callData)[]'], execution);
        return Array.from(calls, (c) => ({ target: ethers.getAddress(c.target), value: c.value, data: c.callData }));
    }
    throw new Error('unsupported execution mode');
}

const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const fmt = (amount, decimals) => {
    const text = ethers.formatUnits(amount, decimals);
    return text.endsWith('.0') ? text.slice(0, -2) : text;
};

/**
 * Server-side description of what one execution does, plus the balance changes it must produce.
 * expected[]: { holder, asset ('ETH' | token), delta (bigint, per execution), op: 'eq' | 'gte' }.
 */
function describeIntent(toolName, callData, { account, usdc, repeat = 1 }) {
    const calls = decodeExecution(callData);
    const acct = ethers.getAddress(account);
    const times = (text) => (repeat > 1 ? `${text} (${repeat} times)` : text);
    if (toolName === 'erc20_transfer') {
        const [recipient, amount] = ERC20.decodeFunctionData('transfer', calls[0].data);
        return {
            kind: 'erc20_transfer', asset: calls[0].target, symbol: 'USDC', decimals: 6, amount, recipient: ethers.getAddress(recipient), repeat,
            total: amount * BigInt(repeat), text: times(`Send ${fmt(amount, 6)} USDC to ${short(recipient)}`),
            expected: [{ holder: acct, asset: calls[0].target, delta: -amount, op: 'eq' }, { holder: ethers.getAddress(recipient), asset: calls[0].target, delta: amount, op: 'eq' },
                { holder: acct, asset: ETH, delta: 0n, op: 'eq' }]
        };
    }
    if (toolName === 'transfer_eth') {
        const { target, value } = calls[0];
        return {
            kind: 'eth_transfer', asset: ETH, symbol: 'ETH', decimals: 18, amount: value, recipient: target, repeat,
            total: value * BigInt(repeat), text: times(`Send ${fmt(value, 18)} ETH to ${short(target)}`),
            expected: [{ holder: acct, asset: ETH, delta: -value, op: 'eq' }, { holder: target, asset: ETH, delta: value, op: 'eq' }]
        };
    }
    if (toolName === 'aave_supply') {
        const [amount] = DEPOSIT.decodeFunctionData('deposit', calls[1].data);
        return {
            kind: 'aave_supply', asset: calls[0].target, symbol: 'USDC', decimals: 6, amount, recipient: null, repeat,
            total: amount * BigInt(repeat), text: times(`Deposit ${fmt(amount, 6)} USDC into Aave`),
            expected: [{ holder: acct, asset: calls[0].target, delta: -amount, op: 'eq' }, { holder: acct, asset: ETH, delta: 0n, op: 'eq' }]
        };
    }
    if (toolName === 'uniswap_swap') {
        const value = calls[0].value;
        let minOut;
        let out;
        if (calls[0].data.slice(0, 10).toLowerCase() === SWAP_V3.getFunction('exactInputSingle').selector) {
            const [p] = SWAP_V3.decodeFunctionData('exactInputSingle', calls[0].data);
            minOut = p.amountOutMinimum;
            out = p.tokenOut;
        } else {
            const [min, path] = SWAP.decodeFunctionData('swapExactETHForTokens', calls[0].data);
            minOut = min;
            out = usdc || path[path.length - 1];
        }
        return {
            kind: 'swap', asset: ETH, symbol: 'ETH', decimals: 18, amount: value, recipient: null, repeat, minOut,
            total: value * BigInt(repeat), text: times(`Swap ${fmt(value, 18)} ETH for at least ${fmt(minOut, 6)} USDC`),
            expected: [{ holder: acct, asset: ETH, delta: -value, op: 'eq' }, { holder: acct, asset: ethers.getAddress(out), delta: minOut, op: 'gte' }]
        };
    }
    throw new Error(`no intent description for ${toolName}`);
}

async function readBalance(provider, holder, asset, blockTag = 'latest') {
    if (asset === ETH) return provider.getBalance(holder, blockTag);
    const out = await provider.call({ to: asset, data: ERC20.encodeFunctionData('balanceOf', [holder]), blockTag });
    return BigInt(ERC20.decodeFunctionResult('balanceOf', out)[0]);
}

function revertReason(data) {
    if (typeof data !== 'string' || data.length < 10) return 'the transaction would revert';
    try {
        if (data.startsWith('0x08c379a0')) return ethers.AbiCoder.defaultAbiCoder().decode(['string'], '0x' + data.slice(10))[0];
    } catch { /* fall through */ }
    return `the transaction would revert (error ${data.slice(0, 10)})`;
}

const isMethodMissing = (error) => {
    const text = `${error?.error?.message || ''} ${error?.message || ''} ${error?.info?.error?.message || ''}`.toLowerCase();
    const code = error?.error?.code ?? error?.info?.error?.code;
    return code === -32601 || code === -32602 || /method not found|not supported|does not exist|unsupported|not available/.test(text);
};

/**
 * Executes `callData` as the EntryPoint would (from = EntryPoint, to = account) on top of the latest block.
 * Prefers eth_simulateV1 so the balance changes are measured in the same simulated block; falls back to eth_call,
 * which only tells whether it reverts (verified: false).
 */
async function simulateExecution({ provider, account, callData, entryPoint, expected, repeat = 1 }) {
    const watched = [];
    for (const e of expected) if (!watched.some((w) => w.holder === e.holder && w.asset === e.asset)) watched.push({ holder: e.holder, asset: e.asset });
    const before = await Promise.all(watched.map((w) => readBalance(provider, w.holder, w.asset)));

    // Not enough funds for all repetitions: say so before anything is signed.
    for (const e of expected) {
        if (e.holder !== ethers.getAddress(account) || e.delta >= 0n) continue;
        const have = before[watched.findIndex((w) => w.holder === e.holder && w.asset === e.asset)];
        if (have < -e.delta * BigInt(repeat)) return { mode: 'precheck', reverted: true, verified: false, reason: `not enough ${e.asset === ETH ? 'ETH' : 'tokens'} in the account for this action` };
    }

    const exec = { from: entryPoint, to: account, data: callData };
    const reads = watched.map((w) => (w.asset === ETH
        ? { to: BALANCE_READER, data: ethers.zeroPadValue(w.holder, 32) }
        : { to: w.asset, data: ERC20.encodeFunctionData('balanceOf', [w.holder]) }));
    try {
        const [block] = await provider.send('eth_simulateV1', [{
            blockStateCalls: [{ stateOverrides: { [BALANCE_READER]: { code: BALANCE_READER_CODE } }, calls: [exec, ...reads] }],
            validation: false
        }, 'latest']);
        const [first, ...rest] = block.calls;
        if (first.status !== '0x1') return { mode: 'simulateV1', reverted: true, verified: false, reason: revertReason(first.returnData || first.error?.data) };
        const diffs = watched.map((w, i) => {
            const after = BigInt(rest[i].returnData);
            return { holder: w.holder, asset: w.asset, before: before[i], after, delta: after - before[i] };
        });
        const mismatches = expected.filter((e) => {
            const d = diffs.find((x) => x.holder === e.holder && x.asset === e.asset).delta;
            return e.op === 'eq' ? d !== e.delta : d < e.delta;
        });
        return { mode: 'simulateV1', reverted: false, verified: mismatches.length === 0, diffs, mismatches };
    } catch (error) {
        if (!isMethodMissing(error)) {
            // A node that supports eth_simulateV1 but failed for another reason: still try the plain call below.
            console.warn('[Simulation] eth_simulateV1 failed, falling back to eth_call');
        }
    }
    try {
        await provider.call(exec);
        return { mode: 'eth_call', reverted: false, verified: false, diffs: [], mismatches: [] };
    } catch (error) {
        const data = error?.data ?? error?.info?.error?.data;
        if (error?.code === 'CALL_EXCEPTION' || data) return { mode: 'eth_call', reverted: true, verified: false, reason: revertReason(data) };
        throw error;
    }
}

/** Thresholds above which an action needs the user's confirmation (decimal strings; "0" = always confirm). */
function readThresholds(env = process.env) {
    return {
        USDC: ethers.parseUnits(String(env.AGENT_AUTO_APPROVE_MAX_USDC ?? '10'), 6),
        ETH: ethers.parseEther(String(env.AGENT_AUTO_APPROVE_MAX_ETH ?? '0.005'))
    };
}

/**
 * Auto-run only when every condition holds; otherwise list the reasons the user must confirm.
 * Mirrors the "policy engine → auto or approval" split used by server-wallet providers.
 */
function decideTier({ intent, simulation, knownRecipient, thresholds = readThresholds() }) {
    const reasons = [];
    const limit = thresholds[intent.symbol];
    if (limit === undefined || intent.total > limit) reasons.push('the amount is above your automatic-approval limit');
    if (intent.recipient && !knownRecipient) reasons.push('this is the first payment to this recipient from this assistant');
    if (!simulation.verified) reasons.push('the balance changes could not be verified in a simulation on this network');
    return { requiresConfirmation: reasons.length > 0, reasons };
}

/** JSON-safe view of an intent + simulation for the client (bigints as strings, server-written text only). */
function publicPreview(intent, simulation) {
    const fmtAsset = (asset, v) => (asset === ETH ? `${fmt(v, 18)} ETH` : `${fmt(v, 6)} USDC`);
    return {
        summary: intent.text,
        kind: intent.kind,
        amount: intent.amount.toString(),
        total: intent.total.toString(),
        symbol: intent.symbol,
        recipient: intent.recipient,
        repeat: intent.repeat,
        simulation: {
            mode: simulation.mode,
            verified: simulation.verified,
            changes: (simulation.diffs || []).filter((d) => d.delta !== 0n)
                .map((d) => ({ holder: d.holder, asset: d.asset, delta: d.delta.toString(), text: `${short(d.holder)} ${d.delta > 0n ? '+' : '−'}${fmtAsset(d.asset, d.delta < 0n ? -d.delta : d.delta)}` }))
        }
    };
}

module.exports = { ETH, BALANCE_READER, BALANCE_READER_CODE, decodeExecution, describeIntent, simulateExecution, decideTier, readThresholds, publicPreview, revertReason };
