/**
 * Whether Alchemy deliveries can reach us right now. The webhook health probe sets it; the indexer reads it to decide how
 * often to poll. It is plain shared state on purpose: the indexer must not depend on the webhooks module (which depends on it).
 *
 * Default is "reachable" so a deployment without managed webhooks (nothing to probe) keeps its current polling rhythm.
 */
export const webhookPath = {
  reachable: true,
  changedAt: Date.now()
};

export function setWebhookPathReachable(reachable: boolean): boolean {
  if (webhookPath.reachable === reachable) return false;
  webhookPath.reachable = reachable;
  webhookPath.changedAt = Date.now();
  return true;
}
