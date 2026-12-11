import test from 'node:test';
import assert from 'node:assert/strict';
import { displayName, usernameFormatError, USERNAME_HINT } from './username.js';

test('accepts valid names and stays quiet on empty input', () => {
  for (const name of ['abc', 'Jatin_S', 'a1_b2', 'a'.repeat(20), '']) assert.equal(usernameFormatError(name), '');
});

test('rejects bad formats with the hint', () => {
  for (const name of ['ab', 'a'.repeat(21), '1abc', '_abc', 'has space', 'dash-ed', 'émile', 'a​bc']) {
    assert.equal(usernameFormatError(name), USERNAME_HINT, name);
  }
});

test('display name falls back to the address', () => {
  assert.equal(displayName('jatin', '0x12…ab'), 'jatin');
  assert.equal(displayName(null, '0x12…ab'), '0x12…ab');
  assert.equal(displayName('', '0x12…ab'), '0x12…ab');
});
