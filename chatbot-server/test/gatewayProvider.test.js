'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createChainProvider, gatewayBase } = require('../gatewayProvider');

test('uses the backend gateway when a base URL and service token are configured', () => {
  const env = { CONFIG_API_URL: 'http://backend:3001/', SIGNING_SERVICE_TOKEN: 'x'.repeat(40) };
  assert.equal(gatewayBase(env), 'http://backend:3001');
  const provider = createChainProvider(84532, 'https://direct.example/KEY', env);
  const conn = provider._getConnection();
  assert.equal(conn.url, 'http://backend:3001/internal/rpc/84532');
  assert.equal(conn.getHeader('x-signing-service-token'), 'x'.repeat(40));
  provider.destroy();
});

test('falls back to the direct URL without a token or when disabled', () => {
  assert.equal(gatewayBase({ CONFIG_API_URL: 'http://b' }), null);
  assert.equal(gatewayBase({ CONFIG_API_URL: 'http://b', SIGNING_SERVICE_TOKEN: 'x', RPC_GATEWAY_DISABLED: 'true' }), null);
  const provider = createChainProvider(1, 'https://direct.example/KEY', {});
  assert.equal(provider._getConnection().url, 'https://direct.example/KEY');
  provider.destroy();
});

test('rejects non-http RPC URLs and a missing URL', () => {
  assert.throws(() => createChainProvider(1, 'ftp://x', {}), /http/);
  assert.throws(() => createChainProvider(1, '', {}), /No RPC/);
});
