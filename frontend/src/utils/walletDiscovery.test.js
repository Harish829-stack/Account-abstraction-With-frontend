import test from 'node:test';
import assert from 'node:assert/strict';
import { createWalletDiscovery, LEGACY_WALLET_ID, parseAnnouncement, selectReconnectWallet } from './walletDiscovery.js';

const ICON = 'data:image/svg+xml;base64,PHN2Zy8+';
const provider = () => ({ request: async () => [] });
const info = (over = {}) => ({ uuid: 'u1', name: 'Wallet A', icon: ICON, rdns: 'com.a', ...over });
const announce = (target, detail) => target.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }));

function installWallet(target, detail) {
  target.addEventListener('eip6963:requestProvider', () => announce(target, detail));
  announce(target, detail);
}

test('finds wallets injected before and after the app starts', () => {
  const target = new EventTarget();
  installWallet(target, { info: info(), provider: provider() });
  const discovery = createWalletDiscovery(target);
  let changes = 0;
  discovery.subscribe(() => { changes++; });
  assert.deepEqual(discovery.getWallets().map((w) => w.name), ['Wallet A']);
  installWallet(target, { info: info({ uuid: 'u2', name: 'Wallet B', rdns: 'com.b' }), provider: provider() });
  assert.deepEqual(discovery.getWallets().map((w) => w.name), ['Wallet A', 'Wallet B']);
  assert.equal(changes, 2);
});

test('re-announcements neither duplicate a wallet nor change the snapshot', () => {
  const target = new EventTarget();
  installWallet(target, { info: info(), provider: provider() });
  const discovery = createWalletDiscovery(target);
  discovery.refresh();
  const before = discovery.getWallets();
  discovery.refresh();
  discovery.refresh();
  assert.equal(discovery.getWallets(), before);
  assert.equal(before.length, 1);
});

test('a second provider cannot take over a known uuid', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const target = new EventTarget();
  const real = provider();
  const discovery = createWalletDiscovery(target);
  discovery.refresh();
  announce(target, { info: info(), provider: real });
  announce(target, { info: info({ name: 'Evil' }), provider: provider() });
  assert.equal(discovery.getWallets().length, 1);
  assert.equal(discovery.getWallets()[0].provider, real);
  assert.equal(warn.mock.callCount(), 1);
});

test('malformed announcements are ignored', () => {
  for (const detail of [undefined, null, {}, { info: info() }, { info: info(), provider: {} }, { provider: provider() },
    { info: info({ uuid: '' }), provider: provider() }, { info: info({ rdns: 5 }), provider: provider() },
    { info: info({ name: '\u200b\u202e' }), provider: provider() }]) {
    assert.equal(parseAnnouncement(detail), null);
  }
});

test('names are cleaned and only image data URIs are kept as icons', () => {
  const parse = (over) => parseAnnouncement({ info: info(over), provider: provider() });
  assert.equal(parse({ name: 'Meta\u202eMask\n' }).name, 'MetaMask');
  assert.equal(parse({ name: 'x'.repeat(500) }).name.length, 40);
  assert.equal(parse({}).icon, ICON);
  for (const icon of ['https://evil.test/x.png', 'javascript:alert(1)', 'data:text/html,<script>', undefined]) {
    assert.equal(parse({ icon }).icon, null);
  }
});

test('window.ethereum is exposed only as a separate fallback', () => {
  const target = new EventTarget();
  const discovery = createWalletDiscovery(target);
  assert.equal(discovery.getLegacyWallet(), null);
  target.ethereum = provider();
  assert.equal(discovery.getLegacyWallet().provider, target.ethereum);
  assert.deepEqual(discovery.getWallets(), []);
});

test('reconnect picks the remembered wallet and never guesses', () => {
  const a = { rdns: 'com.a' };
  const b = { rdns: 'com.b' };
  assert.equal(selectReconnectWallet([a, b], 'com.b'), b);
  assert.equal(selectReconnectWallet([a], 'com.b'), null); // last wallet not (yet) announced
  assert.equal(selectReconnectWallet([a, { rdns: 'com.a' }], 'com.a'), null); // spoofed or duplicated rdns
  assert.equal(selectReconnectWallet([a], ''), a);
  assert.equal(selectReconnectWallet([a, b], ''), null);
  assert.equal(selectReconnectWallet([a], LEGACY_WALLET_ID), a);
  assert.equal(selectReconnectWallet([], ''), null);
});
