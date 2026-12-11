'use strict';
/**
 * Offline validation of what the model returned, before anything touches the chain. Used by the service and by the
 * eval runner, so evals measure the real gate. Every model output is untrusted input.
 */
const { isToolAllowed } = require('./securityPolicy');
const { parsePositiveAmount, parseRecipient, parseRepeat, requireGrantedRecipient } = require('./chatSafety');

/**
 * @param {{ function: { name: string, arguments: string } }[]} toolCalls  the model's tool calls (OpenAI format)
 * @param {{ scope: string, maxAmount: string, recipients?: string[] }} config  the stored agent
 * @param {string} account  smart account
 * @returns {{ ok: true, toolName: string, args: object, repeatCount: number } | { ok: false, code: string, reason: string }}
 */
function validateToolCalls(toolCalls, config, account) {
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) return { ok: false, code: 'NO_ACTION', reason: 'no action requested' };
    // One action per message: several tool calls would otherwise run (or be dropped) without the user seeing each.
    if (toolCalls.length > 1) return { ok: false, code: 'ONE_ACTION', reason: 'more than one action in one message' };
    const name = toolCalls[0]?.function?.name;
    if (!isToolAllowed(config.scope, name)) return { ok: false, code: 'ACTION_NOT_ALLOWED', reason: `tool not allowed: ${String(name).slice(0, 40)}` };
    let args;
    try {
        args = JSON.parse(toolCalls[0].function.arguments || '{}');
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object');
    } catch {
        return { ok: false, code: 'BAD_ARGUMENTS', reason: 'the request could not be understood' };
    }
    const hasRecipients = Array.isArray(config.recipients) && config.recipients.length > 0;
    try {
        const repeatCount = parseRepeat(args.repeat);
        if (name === 'erc20_transfer') {
            if (!hasRecipients) throw new Error('this assistant cannot make transfers');
            requireGrantedRecipient(parseRecipient(args.recipient, account), config.recipients);
            parsePositiveAmount(args.amount, 6, config.maxAmount);
        } else if (name === 'transfer_eth') {
            if (!hasRecipients) throw new Error('this assistant cannot make transfers');
            requireGrantedRecipient(parseRecipient(args.recipient_address, account), config.recipients);
            parsePositiveAmount(args.amount_eth, 18, config.maxAmount);
        } else if (name === 'aave_supply') {
            parsePositiveAmount(args.amount, 6, config.maxAmount);
        } else if (name === 'uniswap_swap') {
            parsePositiveAmount(args.amountIn, 18, config.maxAmount);
        }
        return { ok: true, toolName: name, args, repeatCount };
    } catch (error) {
        return { ok: false, code: 'INVALID_ARGUMENTS', reason: error.message };
    }
}

module.exports = { validateToolCalls };
