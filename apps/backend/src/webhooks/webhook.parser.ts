import { createHash } from "node:crypto";
import { addressFromTopic } from "./webhook-kinds";
import { ALCHEMY_NETWORK_CHAIN_IDS } from "./webhook.config";

export interface ParsedWebhook {
  externalId: string;
  webhookId: string | null;
  /** Known only when the signing webhook (or, failing that, the network name) maps to a chain; checked against the database later. */
  chainId: number | null;
  hintFromBlock: number | null;
  hintToBlock: number | null;
  hintAddresses: string[];
  type: string | null;
  /** Provider's event creation time (ms since epoch) when present and parseable. */
  createdAtMs: number | null;
  /** True when the delivery carries nothing to act on (a block with no matching logs, an empty activity list). */
  empty: boolean;
}

export interface ParseContext {
  /** The webhook whose key verified the body. Never taken from the body itself. */
  webhookId: string | null;
  /** The chain that webhook belongs to, when we know it. */
  chainId: number | null;
}

/** A hint wider than this is not a real "look here" signal; ignore it and let the backup poll cover it. */
const MAX_HINT_SPAN = 2_000;
const MAX_ITEMS = 2_000;
const MAX_HINT_ADDRESSES = 200;
const ADDRESS = /^0x[0-9a-f]{40}$/i;

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Address Activity sends hex strings; GraphQL sends a number. Anything else is not a block number. */
function blockNumberOf(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  if (typeof value !== "string") return undefined;
  if (/^0x[0-9a-f]{1,16}$/i.test(value)) {
    const parsed = Number(BigInt(value));
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  if (/^[0-9]{1,15}$/.test(value)) return Number(value);
  return undefined;
}

function hint(blocks: number[]): { from: number | null; to: number | null } {
  if (blocks.length === 0) return { from: null, to: null };
  const from = Math.min(...blocks);
  const to = Math.max(...blocks);
  return to - from + 1 > MAX_HINT_SPAN ? { from: null, to: null } : { from, to };
}

/**
 * Pulls only what we need from a delivery. Everything is treated as untrusted input (even after the signature check)
 * because the shape is the provider's to change. Two shapes exist:
 *   ADDRESS_ACTIVITY  event.activity[]: blockNum, fromAddress, toAddress
 *   GRAPHQL           event.data.block: number, logs[]: topics, account.address
 */
export function parseAlchemyWebhook(rawBody: Buffer, payload: unknown, context: ParseContext): ParsedWebhook {
  const root = asObject(payload) ?? {};
  const event = asObject(root.event);
  const externalId = typeof root.id === "string" && root.id.length > 0 && root.id.length <= 128
    ? root.id
    : `sha256:${createHash("sha256").update(rawBody).digest("hex")}`;

  let chainId = context.chainId;
  if (chainId === null && typeof event?.network === "string") {
    chainId = ALCHEMY_NETWORK_CHAIN_IDS[event.network.toUpperCase()] ?? null;
  }

  const blocks: number[] = [];
  const addresses = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && ADDRESS.test(value) && addresses.size < MAX_HINT_ADDRESSES) addresses.add(value.toLowerCase());
  };
  let empty = true;

  const block = asObject(asObject(event?.data)?.block);
  if (block) {
    const number = blockNumberOf(block.number);
    const logs = Array.isArray(block.logs) ? block.logs.slice(0, MAX_ITEMS) : [];
    for (const item of logs) {
      const log = asObject(item);
      if (!log) continue;
      empty = false;
      if (number !== undefined) blocks.push(number);
      // EntryPoint logs name the account in topic2 (the sender); an account's own logs name it as the emitter.
      const topics = Array.isArray(log.topics) ? log.topics : [];
      const sender = addressFromTopic(topics[2]);
      if (sender) add(sender);
      add(asObject(log.account)?.address);
    }
  } else {
    const activity = Array.isArray(event?.activity) ? event.activity.slice(0, MAX_ITEMS) : [];
    for (const item of activity) {
      const entry = asObject(item);
      if (!entry) continue;
      empty = false;
      const number = blockNumberOf(entry.blockNum);
      if (number !== undefined) blocks.push(number);
      add(entry.fromAddress);
      add(entry.toAddress);
    }
  }

  const span = hint(blocks);
  return {
    externalId,
    webhookId: context.webhookId,
    chainId,
    hintFromBlock: span.from,
    hintToBlock: span.to,
    hintAddresses: [...addresses],
    type: typeof root.type === "string" ? root.type : null,
    createdAtMs: typeof root.createdAt === "string" && !Number.isNaN(Date.parse(root.createdAt)) ? Date.parse(root.createdAt) : null,
    empty
  };
}
