export const WEBHOOK_KINDS = ["ADDRESS_ACTIVITY", "ENTRYPOINT_LOGS", "ACCOUNT_LOGS"] as const;
export type WebhookKind = (typeof WEBHOOK_KINDS)[number];

export function isWebhookKind(value: unknown): value is WebhookKind {
  return typeof value === "string" && (WEBHOOK_KINDS as readonly string[]).includes(value);
}

/** The GraphQL kinds keep their addresses or topics in an Alchemy "custom webhook variable". */
export function isGraphqlKind(kind: WebhookKind): kind is "ENTRYPOINT_LOGS" | "ACCOUNT_LOGS" {
  return kind !== "ADDRESS_ACTIVITY";
}

const ADDRESS = /^0x[0-9a-f]{40}$/i;

export function normalizeAddress(address: string): string {
  if (!ADDRESS.test(address)) throw new Error("Not an address");
  return address.toLowerCase();
}

/** 32-byte topic form of an address, as it appears in an indexed event parameter. */
export function padAddressTopic(address: string): string {
  return `0x${normalizeAddress(address).slice(2).padStart(64, "0")}`;
}

/** Address in the low 20 bytes of a topic, or undefined when the topic is not a padded address. */
export function addressFromTopic(topic: unknown): string | undefined {
  if (typeof topic !== "string" || !/^0x[0-9a-f]{64}$/i.test(topic)) return undefined;
  if (!/^0{24}$/.test(topic.slice(2, 26))) return undefined;
  return `0x${topic.slice(26).toLowerCase()}`;
}

/**
 * What a provider webhook is called. Deterministic on purpose: a pass that crashed between "reserve" and "save the
 * provider id" leaves a webhook at the provider that can be found again by this name and cleaned up.
 */
export function webhookName(namespace: string, chainId: number, kind: WebhookKind, rowId: number): string {
  return `${namespace}-${chainId}-${kind.toLowerCase().replace(/_/g, "-")}-${rowId}`;
}

/** Variable names: letters, digits and underscores, at most 64, starting with a letter. */
export function variableName(namespace: string, chainId: number, kind: WebhookKind, rowId: number): string {
  const short = kind === "ENTRYPOINT_LOGS" ? "ep" : "acct";
  return `${namespace}_${chainId}_${short}_${rowId}`.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 64);
}

/** The value a variable holds for an account: a padded topic for the EntryPoint filter, the address itself otherwise. */
export function variableItem(kind: WebhookKind, address: string): string {
  return kind === "ENTRYPOINT_LOGS" ? padAddressTopic(address) : normalizeAddress(address);
}

/**
 * GraphQL for the two log kinds. The variable is never empty when a webhook is created (an empty topic filter would
 * mean "every sender"), which the manager guarantees by creating the webhook only together with its first accounts.
 *
 * ENTRYPOINT_LOGS leaves topic0 open on purpose: UserOperationEvent, UserOperationRevertReason, PostOpRevertReason and
 * AccountDeployed all carry the sender in topic2, so one filter sees the account's whole ERC-4337 lifecycle.
 */
export function buildGraphqlQuery(kind: "ENTRYPOINT_LOGS" | "ACCOUNT_LOGS", variable: string, entryPoint: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(variable)) throw new Error("Invalid variable name");
  if (kind === "ENTRYPOINT_LOGS") {
    return `query ($${variable}: [Bytes32!]!) { block { number hash logs(filter: { addresses: ["${normalizeAddress(entryPoint)}"], topics: [[], [], $${variable}] }) { index topics data transaction { hash } } } }`;
  }
  return `query ($${variable}: [Address!]!) { block { number hash logs(filter: { addresses: $${variable} }) { index topics data account { address } transaction { hash } } } }`;
}
