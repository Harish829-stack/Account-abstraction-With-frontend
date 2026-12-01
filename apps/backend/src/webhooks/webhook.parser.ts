import { createHash } from "node:crypto";
import { ALCHEMY_NETWORK_CHAIN_IDS } from "./webhook.config";

export interface ParsedWebhook {
  externalId: string;
  webhookId: string | null;
  /** Known only when the network or webhook id maps to a chain; checked against the database later. */
  chainId: number | null;
  hintFromBlock: number | null;
  hintToBlock: number | null;
  hintAddresses: string[];
  type: string | null;
  /** Provider's event creation time (ms since epoch) when present and parseable. */
  createdAtMs: number | null;
}

/** A hint wider than this is not a real "look here" signal; ignore it and let the backup poll cover it. */
const MAX_HINT_SPAN = 2_000;
const MAX_ACTIVITY_ITEMS = 2_000;
const ADDRESS = /^0x[0-9a-f]{40}$/i;

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function hexBlock(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^0x[0-9a-f]{1,16}$/i.test(value)) return undefined;
  const parsed = Number(BigInt(value));
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * Pulls only what we need from an address-activity payload. Everything is treated as untrusted input
 * (even after the signature check) because the shape is the provider's to change.
 */
export function parseAlchemyWebhook(
  rawBody: Buffer,
  payload: unknown,
  webhookChainIds: Record<number, string>
): ParsedWebhook {
  const root = asObject(payload) ?? {};
  const event = asObject(root.event);
  const webhookId = typeof root.webhookId === "string" ? root.webhookId : null;
  const externalId = typeof root.id === "string" && root.id.length > 0 && root.id.length <= 128
    ? root.id
    : `sha256:${createHash("sha256").update(rawBody).digest("hex")}`;

  let chainId: number | null = null;
  if (webhookId) {
    const match = Object.entries(webhookChainIds).find(([, id]) => id === webhookId);
    if (match) chainId = Number(match[0]);
  }
  if (chainId === null && typeof event?.network === "string") {
    chainId = ALCHEMY_NETWORK_CHAIN_IDS[event.network.toUpperCase()] ?? null;
  }

  const blocks: number[] = [];
  const addresses = new Set<string>();
  const activity = Array.isArray(event?.activity) ? event.activity.slice(0, MAX_ACTIVITY_ITEMS) : [];
  for (const item of activity) {
    const entry = asObject(item);
    if (!entry) continue;
    const block = hexBlock(entry.blockNum);
    if (block !== undefined) blocks.push(block);
    for (const field of [entry.fromAddress, entry.toAddress]) {
      if (typeof field === "string" && ADDRESS.test(field)) addresses.add(field.toLowerCase());
    }
  }

  let from: number | null = null;
  let to: number | null = null;
  if (blocks.length > 0) {
    from = Math.min(...blocks);
    to = Math.max(...blocks);
    if (to - from + 1 > MAX_HINT_SPAN) {
      from = null;
      to = null;
    }
  }

  return {
    externalId,
    webhookId,
    chainId,
    hintFromBlock: from,
    hintToBlock: to,
    hintAddresses: [...addresses].slice(0, 200),
    type: typeof root.type === "string" ? root.type : null,
    createdAtMs: typeof root.createdAt === "string" && !Number.isNaN(Date.parse(root.createdAt)) ? Date.parse(root.createdAt) : null
  };
}
