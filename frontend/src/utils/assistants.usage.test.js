import test from 'node:test';
import assert from 'node:assert/strict';
import { agentUsageRows, formatUnitsExact } from './assistants.js';

test('formatUnitsExact formats without floating point', () => {
  assert.equal(formatUnitsExact('1500000000000000000', 18), '1.5');
  assert.equal(formatUnitsExact('2500000', 6), '2.5');
  assert.equal(formatUnitsExact('0', 6), '0');
  assert.equal(formatUnitsExact(undefined, 6), '0');
  assert.equal(formatUnitsExact('123456789012345678901234567890', 18), '123456789012.34567890');
});

test('agentUsageRows returns one row per agent and scope with used, budget, percent and uses', () => {
  const rows = agentUsageRows({ members: [
    { agentAddress: '0xa', scope: 'erc20', maxAmount: '5', budget: '50000000', spentUnits: '12500000', usesCount: 3, maxUses: 50, status: 'active' },
    { agentAddress: '0xb', scope: 'native', maxAmount: '0.01', budget: '100000000000000000', spentUnits: '20000000000000000', usesCount: 2, maxUses: 10, status: 'active' },
  ] });
  assert.deepEqual([rows[0].symbol, rows[0].used, rows[0].budget, rows[0].percent, rows[0].uses, rows[0].maxUses], ['USDC', '12.5', '50', 25, 3, 50]);
  assert.deepEqual([rows[1].symbol, rows[1].used, rows[1].percent, rows[1].uses, rows[1].maxUses], ['ETH', '0.02', 20, 2, 10]);
});

test('agentUsageRows shows raw 6/18-decimal budgets as readable amounts', () => {
  const rows = agentUsageRows({ members: [
    { agentAddress: '0xa', scope: 'erc20', maxAmount: '10', budget: '100000000', spentUnits: '0', usesCount: 0, maxUses: 1 },
    { agentAddress: '0xb', scope: 'native', maxAmount: '0.001', budget: '10000000000000000', spentUnits: '0', usesCount: 0, maxUses: 1 },
  ] });
  assert.deepEqual([rows[0].budget, rows[1].budget], ['100', '0.01']);
});

test('agentUsageRows copes with agents that have no usage yet', () => {
  const [row] = agentUsageRows({ members: [{ agentAddress: '0xa', scope: 'native', maxAmount: '1' }] });
  assert.deepEqual([row.used, row.percent, row.uses, row.maxUses], ['0', null, 0, null]);
});
