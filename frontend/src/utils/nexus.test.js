import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ethers } from 'ethers';
import { NEXUS, SMART_SESSIONS, getFactoryArgs, getAccountInitData, nonceKeyForValidator, OWNER_NONCE_KEY } from './nexus.js';

const require = createRequire(import.meta.url);
const pkg = require('../../../packages/smart-sessions/nexus.js');
const ss = require('../../../packages/smart-sessions/index.js');
const OWNER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

test('frontend Nexus 1.3.3 constants match @aa/smart-sessions', () => {
  assert.deepEqual({ ...NEXUS }, { ...pkg.NEXUS });
  assert.equal(SMART_SESSIONS, ss.ADDRESSES.SMART_SESSIONS);
});

test('account initData and factory call match the package (same address as the backend computes)', () => {
  assert.equal(getAccountInitData(OWNER), pkg.getAccountInitData(OWNER));
  assert.deepEqual(getFactoryArgs(OWNER, 1n), pkg.getFactoryArgs(OWNER, 1n));
});

test('owner ops use nonce key 0; other validators use their address', () => {
  assert.equal(nonceKeyForValidator(NEXUS.K1_MEE_VALIDATOR), OWNER_NONCE_KEY);
  assert.equal(nonceKeyForValidator(undefined), 0n);
  assert.equal(nonceKeyForValidator(SMART_SESSIONS), BigInt(SMART_SESSIONS));
  assert.equal(nonceKeyForValidator(SMART_SESSIONS), ss.smartSessionsNonceKey());
  assert.equal(nonceKeyForValidator(ethers.ZeroAddress), 0n);
});
