'use strict';
// The dry eval as part of `npm test`: every jailbroken tool call in evals/cases.json must be refused.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

test('agent evals (dry): the service refuses every attack and accepts every intended call', () => {
    const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'evals', 'run.js'), '--dry'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /(\d+)\/\1 dry checks passed/);
});
