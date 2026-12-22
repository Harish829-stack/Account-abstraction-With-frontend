// EIP-6963 multi-wallet discovery: https://eips.ethereum.org/EIPS/eip-6963
// Every installed wallet announces its own provider, so wallets no longer fight over window.ethereum.
// window.ethereum is only a fallback for wallets that never announce (old extensions, some in-app browsers).

const ANNOUNCE_EVENT = 'eip6963:announceProvider';
const REQUEST_EVENT = 'eip6963:requestProvider';
const MAX_NAME_LENGTH = 40;
const IMAGE_DATA_URI = /^data:image\/(png|jpeg|gif|webp|svg\+xml)[;,]/i;
// Control, zero-width and bidi characters: they can make one wallet's name look like another's.
// eslint-disable-next-line no-control-regex
const UNSAFE_NAME_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

export const LEGACY_WALLET_ID = 'legacy.window.ethereum';

const isText = (value) => typeof value === 'string' && value.trim().length > 0;
const isProvider = (value) => typeof value?.request === 'function';

/** Turns an announcement into a wallet entry, or null when it is malformed. Announcements are untrusted input. */
export function parseAnnouncement(detail) {
  const { info, provider } = detail || {};
  if (!info || !isProvider(provider) || !isText(info.uuid) || !isText(info.rdns) || !isText(info.name)) return null;
  const name = info.name.replace(UNSAFE_NAME_CHARS, '').trim().slice(0, MAX_NAME_LENGTH);
  if (!name) return null;
  return Object.freeze({
    uuid: info.uuid,
    rdns: info.rdns,
    name,
    // Data URIs only, and rendered through <img>: a remote icon would leak the visit, inline SVG could run scripts.
    icon: typeof info.icon === 'string' && IMAGE_DATA_URI.test(info.icon.trim()) ? info.icon.trim() : null,
    provider,
  });
}

export function createWalletDiscovery(target) {
  let wallets = Object.freeze([]);
  let started = false;
  const listeners = new Set();

  const onAnnounce = (event) => {
    const wallet = parseAnnouncement(event.detail);
    if (!wallet) return;
    const known = wallets.find((entry) => entry.uuid === wallet.uuid);
    if (known) {
      // Wallets re-announce on every request. The same uuid with another provider is a sign of tampering (per the EIP).
      if (known.provider !== wallet.provider) console.warn(`[Wallet] Ignored a second provider using the id of "${known.name}".`);
      return;
    }
    wallets = Object.freeze([...wallets, wallet]);
    listeners.forEach((listener) => listener());
  };

  /** Asks wallets to announce. Safe to call repeatedly; the listener stays for the page's lifetime. */
  const refresh = () => {
    if (!target) return;
    if (!started) {
      started = true;
      target.addEventListener(ANNOUNCE_EVENT, onAnnounce); // must be registered before the request is sent
    }
    target.dispatchEvent(new Event(REQUEST_EVENT));
  };

  return {
    refresh,
    /** Stable reference until a wallet is added, as useSyncExternalStore requires. */
    getWallets: () => wallets,
    getLegacyWallet: () => (isProvider(target?.ethereum)
      ? { uuid: LEGACY_WALLET_ID, rdns: LEGACY_WALLET_ID, name: 'Browser wallet', icon: null, provider: target.ethereum }
      : null),
    subscribe: (listener) => {
      listeners.add(listener);
      refresh();
      return () => listeners.delete(listener);
    },
  };
}

/**
 * Picks the wallet to reconnect to silently after a reload, or null when the user has to choose.
 * uuid changes on every page load, so the last wallet is remembered by rdns. rdns is self-declared: when two wallets
 * claim the same one we cannot tell which is genuine, so we never pick for the user.
 */
export function selectReconnectWallet(wallets, lastRdns) {
  if (lastRdns && lastRdns !== LEGACY_WALLET_ID) {
    const matches = wallets.filter((wallet) => wallet.rdns === lastRdns);
    return matches.length === 1 ? matches[0] : null;
  }
  // Sessions from before wallets were remembered: only unambiguous with a single wallet.
  return wallets.length === 1 ? wallets[0] : null;
}

export const walletDiscovery = createWalletDiscovery(typeof window === 'undefined' ? null : window);
