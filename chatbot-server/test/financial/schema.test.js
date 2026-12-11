'use strict';
// The financial client schema must match the backend's own definitions of the same tables (minus the SmartAccount relation).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8');
const model = (schema, name) => {
    const m = schema.match(new RegExp(`^model ${name} \\{[\\s\\S]*?^\\}`, 'm'));
    assert.ok(m, `model ${name} missing`);
    return m[0].split('\n').filter((l) => !/\bSmartAccount\s+@relation/.test(l)).map((l) => l.trim()).filter(Boolean).join('\n');
};

test('financial client schema mirrors the backend tables and declares nothing else', () => {
    const client = read('../../financial/prisma/schema.prisma');
    const backend = read('../../../apps/backend/prisma/schema.prisma');
    for (const name of ['TransactionProposal', 'FinancialSnapshot', 'FinancialAuditLog']) assert.equal(model(client, name), model(backend, name), name);
    assert.deepEqual([...client.matchAll(/^model (\w+)/gm)].map((m) => m[1]), ['TransactionProposal', 'FinancialSnapshot', 'FinancialAuditLog']);
});
