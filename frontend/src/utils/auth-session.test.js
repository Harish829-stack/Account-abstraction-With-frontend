import test from 'node:test';
import assert from 'node:assert/strict';
import { createWalletAuth } from './auth-session.js';

const address = '0x0000000000000000000000000000000000000001';
const origin = 'http://localhost:5173';
const message = `localhost:5173 wants you to sign in with your Ethereum account:\n${address}\n\nSign in to AA Smart Wallet. This does not authorize transactions.\n\nURI: ${origin}\nVersion: 1\nChain ID: 421614\nNonce: abcdef1234567890\nIssued At: ${new Date().toISOString()}\nExpiration Time: ${new Date(Date.now() + 300000).toISOString()}`;
function setup(challengeMessage = message) {
  let signatures = 0;
  const auth = createWalletAuth({ baseUrl: 'http://backend', origin, fetchImpl: async (url) => ({
    ok: true, status: 200, json: async () => url.endsWith('/challenge')
      ? { challengeId: 'a'.repeat(64), message: challengeMessage }
      : { accessToken: 'test-token', expiresAt: Date.now() + 900000, address, chainId: 421614 }
  }) });
  const signer = { signMessage: async () => { signatures++; return 'test-signature'; } };
  auth.configure({ signer, address, chainId: 421614 });
  return { auth, signatures: () => signatures };
}
test('concurrent API requests share one SIWE prompt and keep the token in memory', async () => {
  const { auth, signatures } = setup();
  const results = await Promise.all([auth.headers(), auth.headers(), auth.headers()]);
  assert.equal(signatures(), 1);
  assert.deepEqual(results[0], { Authorization: 'Bearer test-token' });
});
test('refuses a challenge for another domain before asking the wallet to sign', async () => {
  const { auth, signatures } = setup(message.replace('localhost:5173 wants', 'attacker.example wants'));
  await assert.rejects(auth.headers());
  assert.equal(signatures(), 0);
});
test('disconnect immediately clears local authentication', async () => {
  const { auth } = setup();
  await auth.headers();
  auth.clear();
  await assert.rejects(auth.headers(), /Connect your wallet/);
});
test('a wallet switch invalidates a pending sign-in', async () => {
  let release;
  const { auth } = setup();
  auth.configure({ address, chainId: 421614, signer: { signMessage: () => new Promise((resolve) => { release = resolve; }) } });
  const pending = auth.headers();
  while (!release) await new Promise((resolve) => setTimeout(resolve, 0));
  auth.clear();
  release('test-signature');
  await assert.rejects(pending, /Wallet changed/);
});

test('configuring the same wallet again keeps the session and the sign-in already in flight', async () => {
  let signs = 0;
  const address = '0x1111111111111111111111111111111111111111';
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/challenge')) {
      const now = Date.now();
      return { ok: true, status: 201, json: async () => ({ challengeId: 'c1', message: [
        'localhost:5173 wants you to sign in with your Ethereum account:', address, '',
        'Sign in to AA Smart Wallet. This does not authorize transactions.', '', 'URI: http://localhost:5173',
        'Version: 1', 'Chain ID: 421614', 'Nonce: abcdefgh1234',
        `Issued At: ${new Date(now).toISOString()}`, `Expiration Time: ${new Date(now + 600000).toISOString()}`].join('\n') }) };
    }
    return { ok: true, status: 200, json: async () => ({ accessToken: 't', address, chainId: 421614, expiresAt: Date.now() + 600000 }) };
  };
  const auth = createWalletAuth({ baseUrl: 'http://api', origin: 'http://localhost:5173', fetchImpl });
  const signer = { signMessage: async () => { signs++; return '0xsig'; } };
  auth.configure({ signer, address, chainId: 421614 });
  const first = auth.headers();
  auth.configure({ signer, address, chainId: 421614 });
  assert.deepEqual(await first, { Authorization: 'Bearer t' });
  assert.deepEqual(await auth.headers(), { Authorization: 'Bearer t' });
  assert.equal(signs, 1);
});
