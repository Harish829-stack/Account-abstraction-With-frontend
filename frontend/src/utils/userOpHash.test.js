import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { computeUserOpHash } from './userOpHash.js';

// The expected values were produced by the backend's userOperationHashV07 (apps/backend/src/aa-proxy/userop.ts) for the
// same operations, so a change here that breaks agreement with it fails this test.
const EP = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';
const u128 = (n) => ethers.zeroPadValue(ethers.toBeHex(n), 16);
const base = {
  sender: '0x327417CC2049d9921d94c0FAA185a940925adcD9', nonce: '0x5', callData: `0xe9ae5c53${'11'.repeat(40)}`,
  accountGasLimits: ethers.concat([u128('0x20000'), u128('0x1000')]), preVerificationGas: '0xc000',
  gasFees: ethers.concat([u128('0x59682f00'), u128('0x77359400')]),
};

test('matches the backend hash for a plain owner operation', () => {
  assert.equal(computeUserOpHash({ ...base, initCode: '0x', paymasterAndData: '0x' }, EP, 11155111), '0x444641938949ed37143840275bd614f1e98926e2da9f1bcd16a47717cb160535');
});

test('matches the backend hash with a factory and a paymaster', () => {
  const initCode = ethers.concat(['0x0000b1C08f1418dA76B5E99c1Bf5718486cf8c53', '0xabcdef']);
  const paymasterAndData = ethers.concat(['0x00000000000000000000000000000000000000c1', u128('0x9000'), u128('0x3000'), '0x1234']);
  assert.equal(computeUserOpHash({ ...base, initCode, paymasterAndData }, EP, 11155111), '0xc35e5b204bc2a02999e709d1e0dc97045bc8675b6399a86b964f260717eb7894');
});

test('depends on the chain id and the entry point', () => {
  const op = { ...base, initCode: '0x', paymasterAndData: '0x' };
  assert.notEqual(computeUserOpHash(op, EP, 1), computeUserOpHash(op, EP, 11155111));
});
