import { createHmac } from "node:crypto";
import { BadRequestException, PayloadTooLargeException, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { AuthGuard } from "../src/auth/auth.guard";
import { AlchemyWebhookClient, WebhookAdminError } from "../src/webhooks/alchemy-webhook.client";
import { WebhookKeyStore } from "../src/webhooks/webhook-keystore.service";
import { WebhookController } from "../src/webhooks/webhook.controller";
import { parseAlchemyWebhook } from "../src/webhooks/webhook.parser";
import { WebhookProcessor, backoffMs } from "../src/webhooks/webhook.processor";
import { WebhookRepository } from "../src/webhooks/webhook.repository";
import { WebhookService } from "../src/webhooks/webhook.service";
import { verifyAlchemySignature } from "../src/webhooks/webhook.signature";

const KEY = "whsec_test_key_1";
const KEY2 = "whsec_other_key_2";
const sign = (body: string | Buffer, key = KEY) => createHmac("sha256", key).update(body).digest("hex");
const ADDR = "0x00000000000000000000000000000000000000aa";

const payload = (over: Record<string, unknown> = {}) => ({
  webhookId: "wh_sepolia",
  id: "whevt_1",
  createdAt: new Date().toISOString(),
  type: "ADDRESS_ACTIVITY",
  event: {
    network: "ETH_SEPOLIA",
    activity: [
      { blockNum: "0x64", hash: "0xaa", fromAddress: ADDR, toAddress: "0x00000000000000000000000000000000000000bb", value: 0 },
      { blockNum: "0x66", hash: "0xbb", fromAddress: "0x00000000000000000000000000000000000000cc", toAddress: ADDR }
    ]
  },
  ...over
});

/** A real key store over an empty registry: hand-made keys from the environment only. */
const keyStoreFor = (env: Record<string, string | undefined>) =>
  withEnv(env, () => new WebhookKeyStore({ listRows: jest.fn().mockResolvedValue([]) } as never));

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

const ENABLED_ENV = {
  ALCHEMY_WEBHOOK_ENABLED: "true",
  ALCHEMY_WEBHOOK_SIGNING_KEYS: JSON.stringify({ wh_sepolia: KEY, wh_base: KEY2 }),
  ALCHEMY_WEBHOOK_IDS: JSON.stringify({ "11155111": "wh_sepolia", "84532": "wh_base" }),
  ALCHEMY_AUTH_TOKEN: "token-secret-0123456789abcdef",
  // Hermetic: a developer's local .env must not switch these tests into managed-webhook mode.
  WEBHOOK_PUBLIC_URL: undefined as string | undefined,
  WEBHOOK_KEY_ENCRYPTION_KEY: undefined as string | undefined
};

describe("verifyAlchemySignature", () => {
  const body = Buffer.from('{ "id":"x",  "event": {} }');
  it("accepts a correct signature over the raw bytes", () => {
    expect(verifyAlchemySignature(body, sign(body), [KEY])).toBe(true);
  });
  it("accepts any configured key and tolerates case and whitespace", () => {
    expect(verifyAlchemySignature(body, ` ${sign(body, KEY2).toUpperCase()} `, [KEY, KEY2])).toBe(true);
  });
  it("rejects tampering, wrong keys, missing and malformed signatures", () => {
    expect(verifyAlchemySignature(Buffer.from(`${body.toString()} `), sign(body), [KEY])).toBe(false);
    expect(verifyAlchemySignature(body, sign(body, "nope"), [KEY])).toBe(false);
    expect(verifyAlchemySignature(body, undefined, [KEY])).toBe(false);
    expect(verifyAlchemySignature(body, "abc", [KEY])).toBe(false);
    expect(verifyAlchemySignature(body, "z".repeat(64), [KEY])).toBe(false);
    expect(verifyAlchemySignature(body, sign(body), [])).toBe(false);
  });
});

describe("parseAlchemyWebhook", () => {
  const raw = Buffer.from("raw");
  const ctx = (over: Partial<{ webhookId: string | null; chainId: number | null }> = {}) => ({ webhookId: "wh_sepolia", chainId: 11155111, ...over });
  const none = { webhookId: null, chainId: null };
  it("extracts chain, block span and addresses", () => {
    const parsed = parseAlchemyWebhook(raw, payload(), ctx());
    expect(parsed).toMatchObject({ externalId: "whevt_1", chainId: 11155111, hintFromBlock: 100, hintToBlock: 102, type: "ADDRESS_ACTIVITY", empty: false });
    expect(parsed.hintAddresses).toContain(ADDR);
  });
  it("falls back to the network name only when the signing webhook has no chain", () => {
    expect(parseAlchemyWebhook(raw, payload(), none).chainId).toBe(11155111);
    expect(parseAlchemyWebhook(raw, payload(), ctx({ chainId: 84532 })).chainId).toBe(84532);
    expect(parseAlchemyWebhook(raw, payload({ event: { network: "MARS_MAINNET", activity: [] } }), none).chainId).toBeNull();
  });
  it("derives a stable id from the body when the payload has none", () => {
    const a = parseAlchemyWebhook(Buffer.from("same"), { event: {} }, none);
    const b = parseAlchemyWebhook(Buffer.from("same"), { event: {} }, none);
    expect(a.externalId).toBe(b.externalId);
    expect(a.externalId.startsWith("sha256:")).toBe(true);
  });
  it("survives hostile or malformed shapes", () => {
    const messy = parseAlchemyWebhook(raw, { id: 5, event: { activity: [null, "x", { blockNum: "banana", fromAddress: 12 }, { blockNum: "0x" + "f".repeat(40) }] } }, none);
    expect(messy.hintFromBlock).toBeNull();
    expect(messy.hintAddresses).toEqual([]);
    expect(parseAlchemyWebhook(raw, null, none).chainId).toBeNull();
  });
  it("drops an implausibly wide block span instead of triggering a huge scan", () => {
    const wide = parseAlchemyWebhook(raw, payload({ event: { network: "ETH_SEPOLIA", activity: [{ blockNum: "0x1" }, { blockNum: "0xffffff" }] } }), ctx());
    expect(wide.hintFromBlock).toBeNull();
    expect(wide.hintToBlock).toBeNull();
  });
  it("treats an empty activity list as nothing to do", () => {
    expect(parseAlchemyWebhook(raw, payload({ event: { network: "ETH_SEPOLIA", activity: [] } }), ctx()).empty).toBe(true);
  });

  describe("custom (GraphQL) deliveries", () => {
    const senderTopic = `0x${"0".repeat(24)}${ADDR.slice(2)}`;
    const graphql = (block: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
      webhookId: "wh_ep", id: "whevt_g1", createdAt: new Date().toISOString(), type: "GRAPHQL",
      event: { data: { block }, network: "ETH_SEPOLIA" }, ...over
    });
    it("reads the block number and the sender of EntryPoint logs", () => {
      const parsed = parseAlchemyWebhook(raw, graphql({ number: 5000, hash: "0x1", logs: [{ topics: ["0xaa", "0xbb", senderTopic], data: "0x" }] }), ctx({ webhookId: "wh_ep" }));
      expect(parsed).toMatchObject({ hintFromBlock: 5000, hintToBlock: 5000, hintAddresses: [ADDR], type: "GRAPHQL", empty: false });
    });
    it("reads the emitter of an account's own logs", () => {
      const parsed = parseAlchemyWebhook(raw, graphql({ number: "0x1388", logs: [{ topics: ["0xaa"], account: { address: ADDR.toUpperCase().replace("0X", "0x") } }] }), ctx());
      expect(parsed.hintFromBlock).toBe(5000);
      expect(parsed.hintAddresses).toEqual([ADDR]);
    });
    it("accepts decimal strings and rejects nonsense block numbers", () => {
      expect(parseAlchemyWebhook(raw, graphql({ number: "5000", logs: [{ topics: [] }] }), ctx()).hintFromBlock).toBe(5000);
      for (const number of [-1, 1.5, "banana", null, {}, 2 ** 60]) {
        expect(parseAlchemyWebhook(raw, graphql({ number, logs: [{ topics: [] }] }), ctx()).hintFromBlock).toBeNull();
      }
    });
    it("is empty when the block has no matching logs (webhook configured to fire every block)", () => {
      expect(parseAlchemyWebhook(raw, graphql({ number: 5000, logs: [] }), ctx()).empty).toBe(true);
      expect(parseAlchemyWebhook(raw, graphql({ number: 5000 }), ctx()).empty).toBe(true);
    });
    it("ignores topics that are not padded addresses", () => {
      const parsed = parseAlchemyWebhook(raw, graphql({ number: 7, logs: [{ topics: ["0xaa", "0xbb", `0x${"f".repeat(64)}`] }, { topics: ["0x1", "0x2", "0x3"] }, "junk"] }), ctx());
      expect(parsed.hintAddresses).toEqual([]);
      expect(parsed.hintFromBlock).toBe(7);
    });
  });
});

describe("WebhookService.ingestAlchemy", () => {
  function build(env: Record<string, string | undefined> = ENABLED_ENV, inserted = true) {
    const repository = { insertEvent: jest.fn().mockResolvedValue(inserted) };
    const service = withEnv(env, () => new WebhookService(repository as unknown as WebhookRepository, keyStoreFor(env)));
    return { service, repository };
  }
  const body = Buffer.from(JSON.stringify(payload()));

  it("stays closed unless explicitly enabled with a signing key", async () => {
    await expect(build({ ...ENABLED_ENV, ALCHEMY_WEBHOOK_ENABLED: undefined }).service.ingestAlchemy(body, sign(body))).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(build({ ...ENABLED_ENV, ALCHEMY_WEBHOOK_SIGNING_KEYS: undefined }).service.ingestAlchemy(body, sign(body))).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("rejects a bad signature without storing anything", async () => {
    const { service, repository } = build();
    await expect(service.ingestAlchemy(body, sign(body, "wrong"))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(service.ingestAlchemy(body, undefined)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(repository.insertEvent).not.toHaveBeenCalled();
  });

  it("rejects empty and oversized bodies before doing any crypto work", async () => {
    const { service } = build({ ...ENABLED_ENV, ALCHEMY_WEBHOOK_MAX_BODY_BYTES: "10" });
    await expect(service.ingestAlchemy(undefined, "x")).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.ingestAlchemy(body, sign(body))).rejects.toBeInstanceOf(PayloadTooLargeException);
  });

  it("rejects signed bodies that are not JSON objects", async () => {
    const { service } = build();
    for (const text of ["not json", "[1,2]", "null"]) {
      const raw = Buffer.from(text);
      await expect(service.ingestAlchemy(raw, sign(raw))).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it("stores a verified event with its hints and reports duplicates", async () => {
    const ok = build();
    await expect(ok.service.ingestAlchemy(body, sign(body))).resolves.toEqual({ status: "accepted" });
    expect(ok.repository.insertEvent).toHaveBeenCalledWith(expect.objectContaining({
      provider: "alchemy", externalId: "whevt_1", chainId: 11155111, hintFromBlock: 100, hintToBlock: 102
    }));
    const dup = build(ENABLED_ENV, false);
    await expect(dup.service.ingestAlchemy(body, sign(body))).resolves.toEqual({ status: "duplicate" });
  });

  it("lets a database failure surface so the provider retries delivery", async () => {
    const { service, repository } = build();
    repository.insertEvent.mockRejectedValue(new Error("db down"));
    await expect(service.ingestAlchemy(body, sign(body))).rejects.toThrow("db down");
  });
});

describe("POST /webhooks/alchemy over HTTP", () => {
  it("verifies the signature against the exact raw bytes, including odd formatting", async () => {
    const repository = { insertEvent: jest.fn().mockResolvedValue(true) };
    const service = withEnv(ENABLED_ENV, () => new WebhookService(repository as unknown as WebhookRepository, keyStoreFor(ENABLED_ENV)));
    const moduleRef = await Test.createTestingModule({
      controllers: [WebhookController],
      providers: [{ provide: WebhookService, useValue: service }]
    }).compile();
    const app = moduleRef.createNestApplication({ rawBody: true });
    await app.listen(0, "127.0.0.1");
    try {
      const url = `${await app.getUrl()}/webhooks/alchemy`;
      // Deliberately not what JSON.stringify would produce: extra spaces, newline.
      const raw = `{ "id" : "whevt_http",\n  "webhookId":"wh_sepolia", "event":{"network":"ETH_SEPOLIA","activity":[{"blockNum":"0x1"}]} }`;
      const good = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-alchemy-signature": sign(raw) }, body: raw });
      expect(good.status).toBe(200);
      expect(await good.json()).toEqual({ status: "accepted" });

      const bad = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-alchemy-signature": sign(JSON.stringify(JSON.parse(raw))) }, body: raw });
      expect(bad.status).toBe(401);
    } finally {
      await app.close();
    }
  });
});

describe("AuthGuard allowlist", () => {
  function guard() {
    const auth = { authenticate: jest.fn().mockRejectedValue(new UnauthorizedException()) };
    return { guard: new AuthGuard(auth as never, {} as never, {} as never), auth };
  }
  const ctx = (method: string, path: string) => ({ switchToHttp: () => ({ getRequest: () => ({ method, path, headers: {}, params: {}, query: {} }) }) }) as never;

  it("lets only the signed webhook route skip session auth", async () => {
    const { guard: g, auth } = guard();
    await expect(g.canActivate(ctx("POST", "/webhooks/alchemy"))).resolves.toBe(true);
    await expect(g.canActivate(ctx("POST", "/webhooks/alchemy/"))).resolves.toBe(true);
    expect(auth.authenticate).not.toHaveBeenCalled();
    await expect(g.canActivate(ctx("GET", "/webhooks/alchemy"))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(g.canActivate(ctx("POST", "/webhooks/other"))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(g.canActivate(ctx("GET", "/admin/webhooks/status"))).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe("WebhookProcessor", () => {
  const event = (over: Record<string, unknown> = {}) => ({
    id: 1, attempts: 1, chainId: 11155111, hintFromBlock: 100, hintToBlock: 102, hintAddresses: [ADDR], ...over
  });
  function build(events: unknown[], scan: jest.Mock, env: Record<string, string | undefined> = ENABLED_ENV, refresh?: jest.Mock) {
    const repository = {
      claimDue: jest.fn().mockResolvedValue(events),
      markDone: jest.fn().mockResolvedValue({}),
      markFailed: jest.fn().mockResolvedValue({}),
      reschedule: jest.fn().mockResolvedValue({}),
      chainExists: jest.fn().mockResolvedValue(true),
      purgeBefore: jest.fn().mockResolvedValue({ count: 0 })
    };
    const registry = { listAccountsByAddresses: jest.fn().mockImplementation(async (_c: number, addresses: string[]) => addresses.map((address, id) => ({ id, address }))) };
    const refresher = { refresh: refresh ?? jest.fn().mockResolvedValue({ refreshed: 1, failed: 0 }) };
    const processor = withEnv({ ...env, WEBHOOK_MAX_ATTEMPTS: "3", WEBHOOK_HINT_PADDING_BLOCKS: "2" }, () =>
      new WebhookProcessor(repository as unknown as WebhookRepository, { scanRange: scan } as never, registry as never, refresher as never));
    return { processor, repository, registry, refresher };
  }

  it("scans a padded range for the hinted addresses and completes the event", async () => {
    const scan = jest.fn().mockResolvedValue({ status: "scanned", indexedOps: 1 });
    const { processor, repository } = build([event()], scan);
    await expect(processor.processDue()).resolves.toMatchObject({ claimed: 1, done: 1 });
    expect(scan).toHaveBeenCalledWith(11155111, 98, 104, [ADDR]);
    expect(repository.markDone).toHaveBeenCalledWith(1, undefined);
  });

  it("refreshes the touched accounts from chain, so transfers and module changes update balances too", async () => {
    const scan = jest.fn().mockResolvedValue({ status: "scanned", indexedOps: 0 });
    const { processor, refresher } = build([event()], scan);
    await processor.processDue();
    expect(refresher.refresh).toHaveBeenCalledWith(11155111, [ADDR]);
  });

  it("refreshes even when the delivery carried no usable block hint", async () => {
    const scan = jest.fn();
    const { processor, refresher, repository } = build([event({ hintFromBlock: null, hintToBlock: null })], scan);
    await expect(processor.processDue()).resolves.toMatchObject({ done: 1 });
    expect(scan).not.toHaveBeenCalled();
    expect(refresher.refresh).toHaveBeenCalledTimes(1);
    expect(repository.markDone).toHaveBeenCalledWith(1, "no block hint; left to the backup poll");
  });

  it("retries the event when a refresh failed, and can be switched off", async () => {
    const scan = jest.fn().mockResolvedValue({ status: "scanned", indexedOps: 0 });
    const failing = build([event()], scan, ENABLED_ENV, jest.fn().mockResolvedValue({ refreshed: 0, failed: 1 }));
    await expect(failing.processor.processDue()).resolves.toMatchObject({ deferred: 1, done: 0 });
    const off = build([event()], scan, { ...ENABLED_ENV, WEBHOOK_SYNC_ON_EVENT: "false" });
    await expect(off.processor.processDue()).resolves.toMatchObject({ done: 1 });
    expect(off.refresher.refresh).not.toHaveBeenCalled();
  });

  it("only refreshes accounts we actually have, and caps how many per event", async () => {
    const scan = jest.fn().mockResolvedValue({ status: "scanned", indexedOps: 0 });
    const many = Array.from({ length: 40 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`);
    const { processor, registry } = build([event({ hintAddresses: many })], scan);
    await processor.processDue();
    expect(registry.listAccountsByAddresses.mock.calls[0][1]).toHaveLength(25);
  });

  it("retries later when the block is not confirmed yet, instead of indexing unconfirmed data", async () => {
    const scan = jest.fn().mockResolvedValue({ status: "deferred", indexedOps: 0, reason: "block not confirmed yet" });
    const { processor, repository } = build([event()], scan);
    await expect(processor.processDue()).resolves.toMatchObject({ deferred: 1, done: 0 });
    const [, next, reason] = repository.reschedule.mock.calls[0];
    expect((next as Date).getTime()).toBeGreaterThan(Date.now());
    expect(reason).toBe("block not confirmed yet");
  });

  it("gives up after the attempt limit and relies on the backup poll", async () => {
    const scan = jest.fn().mockResolvedValue({ status: "deferred", indexedOps: 0, reason: "block not confirmed yet" });
    const { processor, repository } = build([event({ attempts: 3 })], scan);
    await expect(processor.processDue()).resolves.toMatchObject({ failed: 1, deferred: 0 });
    expect(repository.markFailed).toHaveBeenCalled();
  });

  it("reschedules with backoff when the scan throws, and never leaks RPC URLs", async () => {
    const scan = jest.fn().mockRejectedValue(new Error("boom at https://rpc.example/v2/abcdef0123456789abcdef0123456789"));
    const { processor, repository } = build([event()], scan);
    await expect(processor.processDue()).resolves.toMatchObject({ deferred: 1 });
    expect(String(repository.reschedule.mock.calls[0][2])).not.toContain("rpc.example");
  });

  it("completes events it cannot act on without calling the RPC", async () => {
    const scan = jest.fn();
    const e = event({ chainId: null });
    const { processor, refresher } = build([e], scan);
    await expect(processor.processDue()).resolves.toMatchObject({ done: 1 });
    const inactive = build([event()], scan);
    inactive.repository.chainExists.mockResolvedValue(false);
    await expect(inactive.processor.processDue()).resolves.toMatchObject({ done: 1 });
    expect(scan).not.toHaveBeenCalled();
    expect(refresher.refresh).not.toHaveBeenCalled();
    expect(inactive.refresher.refresh).not.toHaveBeenCalled();
  });

  it("one failing event does not stop the rest of the batch", async () => {
    const scan = jest.fn().mockRejectedValueOnce(new Error("rpc down")).mockResolvedValueOnce({ status: "scanned", indexedOps: 0 });
    const { processor } = build([event({ id: 1 }), event({ id: 2 })], scan);
    await expect(processor.processDue()).resolves.toMatchObject({ claimed: 2, done: 1, deferred: 1 });
  });

  it("backoff grows, is capped, and is jittered", () => {
    expect(backoffMs(1, 1000, 60_000, () => 0.5)).toBe(1000);
    expect(backoffMs(3, 1000, 60_000, () => 0.5)).toBe(4000);
    expect(backoffMs(20, 1000, 60_000, () => 0.5)).toBe(60_000);
    expect(backoffMs(2, 1000, 60_000, () => 0)).toBe(1500);
    expect(backoffMs(2, 1000, 60_000, () => 1)).toBe(2500);
  });
});

describe("WebhookRepository.claimDue", () => {
  it("only returns events this instance actually won the lease on", async () => {
    const prisma = {
      webhookEvent: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, attempts: 0 }, { id: 2, attempts: 4 }]),
        updateMany: jest.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 })
      }
    };
    const repo = new WebhookRepository(prisma as never);
    const claimed = await repo.claimDue(10, 60_000, new Date(0));
    expect(claimed).toEqual([{ id: 1, attempts: 1 }]);
    expect(prisma.webhookEvent.updateMany.mock.calls[0][0].data).toMatchObject({ status: "processing", attempts: { increment: 1 } });
  });

  it("stores events with duplicate protection", async () => {
    const prisma = { webhookEvent: { createMany: jest.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }) } };
    const repo = new WebhookRepository(prisma as never);
    const input = { provider: "alchemy", externalId: "e", webhookId: null, chainId: 1, hintFromBlock: 1, hintToBlock: 2, hintAddresses: [], payload: {} };
    await expect(repo.insertEvent(input)).resolves.toBe(true);
    await expect(repo.insertEvent(input)).resolves.toBe(false);
    expect(prisma.webhookEvent.createMany.mock.calls[0][0].skipDuplicates).toBe(true);
  });
});

describe("AlchemyWebhookClient", () => {
  const make = () => withEnv(ENABLED_ENV, () => new AlchemyWebhookClient());

  it("sends the documented request and does not put the token in the body", async () => {
    const client = make();
    const fetchImpl = jest.fn().mockResolvedValue({ ok: true, status: 200, text: async () => "" });
    client.fetchImpl = fetchImpl as never;
    await client.updateAddresses("wh_sepolia", [ADDR]);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://dashboard.alchemy.com/api/update-webhook-addresses");
    expect(init.method).toBe("PATCH");
    expect(init.headers["X-Alchemy-Token"]).toBe("token-secret-0123456789abcdef");
    expect(JSON.parse(init.body)).toEqual({ webhook_id: "wh_sepolia", addresses_to_add: [ADDR], addresses_to_remove: [] });
  });

  it("marks 429 and 5xx retryable, other 4xx permanent", async () => {
    const client = make();
    for (const [status, retryable] of [[429, true], [503, true], [401, false], [422, false]] as const) {
      client.fetchImpl = jest.fn().mockResolvedValue({ ok: false, status, text: async () => "nope" }) as never;
      await expect(client.updateAddresses("w", [ADDR])).rejects.toMatchObject({ retryable });
    }
  });

  it("reports network failures as retryable without exposing the token", async () => {
    const client = make();
    client.fetchImpl = jest.fn().mockRejectedValue(new TypeError("fetch failed token-secret-0123456789abcdef")) as never;
    const error = await client.updateAddresses("w", [ADDR]).catch((e: WebhookAdminError) => e);
    expect(error).toMatchObject({ retryable: true });
    expect((error as Error).message).not.toContain("token-secret");
  });

  it("refuses oversized batches and missing tokens up front", async () => {
    const client = make();
    await expect(client.updateAddresses("w", Array(501).fill(ADDR))).rejects.toMatchObject({ retryable: false });
    const noToken = withEnv({ ...ENABLED_ENV, ALCHEMY_AUTH_TOKEN: undefined }, () => new AlchemyWebhookClient());
    expect(noToken.isConfigured()).toBe(false);
    await expect(noToken.updateAddresses("w", [ADDR])).rejects.toMatchObject({ retryable: false });
  });
});

