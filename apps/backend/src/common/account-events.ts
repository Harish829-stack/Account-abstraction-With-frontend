/**
 * In-process notification that a smart account row was just created. The accounts module cannot depend on the sync
 * module (the dependency runs the other way), so creation is announced here and the sync module listens, the same
 * way the indexer and webhook modules share `webhook-path`. A new account then gets its first read immediately
 * instead of waiting for the next scheduler pass, and the webhook manager registers its address with the provider.
 */
type Listener = (account: { address: string; chainId: number }) => void;
const listeners = new Set<Listener>();

export function onAccountCreated(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function announceAccountCreated(account: { address: string; chainId: number }): void {
  for (const listener of listeners) {
    try { listener(account); } catch { /* a listener must never fail an upsert */ }
  }
}
