const test = require('node:test');
const assert = require('node:assert/strict');
const { getStubSignature, getValidatorFromNonce, ECDSA_STUB_SIGNATURE, SMART_SESSIONS_ADDRESS } = require('../stubSignature');

// Nonce captured from a SmartSessions user op on Nexus 1.2.1 (local chain test, 2026-11-27)
const SS_NONCE = '0xbf98e10000000000008bdaba73cd9815d79069c247eb4bda0000000000000000';
const PERMISSION_ID = '0x' + '11'.repeat(32);

test('default-validator ops keep the 65-byte ECDSA stub', () => {
  assert.equal(getStubSignature({ nonce: '0x5' }), ECDSA_STUB_SIGNATURE);
  assert.equal(getValidatorFromNonce('0x5'), '0x' + '0'.repeat(40));
});

test('validator is read from the Nexus nonce key', () => {
  assert.equal(getValidatorFromNonce(SS_NONCE).toLowerCase(), SMART_SESSIONS_ADDRESS.toLowerCase());
});

test('SmartSessions USE op gets mode 0x00 + permissionId + 65-byte sig (98 bytes)', () => {
  const sig = getStubSignature({ nonce: SS_NONCE }, { permissionId: PERMISSION_ID });
  assert.equal((sig.length - 2) / 2, 98);
  assert.equal(sig.slice(0, 4), '0x00');
  assert.equal(sig.slice(4, 68), '11'.repeat(32));
});

test('SmartSessions op without permissionId or stub fails loudly', () => {
  assert.throws(() => getStubSignature({ nonce: SS_NONCE }), /permissionId/);
});

test('explicit stubSignature wins (ENABLE ops)', () => {
  assert.equal(getStubSignature({ nonce: SS_NONCE }, { stubSignature: '0x01abcd' }), '0x01abcd');
});
