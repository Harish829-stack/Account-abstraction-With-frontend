'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { looksLikeAction, groupMembers, unionTools, memberForTool, conversationKey } = require('../assistantGroup');
const { toolsFor } = require('../agentPrompt');

const A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40), C = '0x' + 'c'.repeat(40);
const native = { agentAddress: A, scope: 'native', groupId: 'grp-12345678', authorized: true, status: 'active', recipients: [C], maxAmount: '1' };
const erc20 = { agentAddress: B, scope: 'erc20', groupId: 'grp-12345678', authorized: true, status: 'active', recipients: [C], maxAmount: '1' };
const other = { agentAddress: C, scope: 'native', groupId: 'grp-other-99', authorized: true, status: 'active', recipients: [A], maxAmount: '1' };
const chain = { usdcToken: '0x' + 'd'.repeat(40) };
const tf = (m) => toolsFor(m, chain);

test('actions go to the agent, questions to the financial assistant', () => {
    assert.equal(looksLikeAction('send 1 USDC to 0xabc'), true);
    assert.equal(looksLikeAction('Swap 0.01 ETH for USDC'), true);
    assert.equal(looksLikeAction('what is my balance?'), false);
    assert.equal(looksLikeAction('how much have I earned on aave'), false);
});

test('group members exclude other groups and inactive agents', () => {
    const revoked = { ...erc20, agentAddress: '0x' + 'e'.repeat(40), revoked: true };
    const members = groupMembers(native, [native, erc20, other, revoked]);
    assert.deepEqual(members.map((m) => m.agentAddress).sort(), [A, B]);
    assert.deepEqual(groupMembers({ ...native, groupId: undefined }, [native, erc20]).length, 1);
});

test('tools are the union, and each tool is routed to the member that allows it', () => {
    const members = [native, erc20];
    const names = unionTools(members, tf).map((t) => t.function.name);
    assert.ok(names.includes('transfer_eth') && names.includes('erc20_transfer'));
    assert.equal(new Set(names).size, names.length);
    assert.equal(memberForTool(members, 'transfer_eth', tf).agentAddress, A);
    assert.equal(memberForTool(members, 'erc20_transfer', tf).agentAddress, B);
    assert.equal(memberForTool(members, 'uniswap_swap', tf), null);
});

test('one conversation per group', () => {
    assert.equal(conversationKey(native), conversationKey(erc20));
    assert.notEqual(conversationKey(native), conversationKey(other));
    assert.equal(conversationKey({ agentAddress: A }), A);
});
