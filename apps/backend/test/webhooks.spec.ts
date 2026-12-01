import { createHmac } from "node:crypto";
import { BadRequestException, PayloadTooLargeException, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { AuthGuard } from "../src/auth/auth.guard";
import { AlchemyWebhookClient, WebhookAdminError } from "../src/webhooks/alchemy-webhook.client";
import { WebhookAddressSyncService } from "../src/webhooks/webhook-address-sync.service";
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

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

const ENABLED_ENV = {
  ALCHEMY_WEBHOOK_ENABLED: "true",
  ALCHEMY_WEBHOOK_SIGNING_KEYS: JSON.stringify({ wh_sepolia: KEY, wh_base: KEY2 }),
  ALCHEMY_WEBHOOK_IDS: JSON.stringify({ "11155111": "wh_sepolia", "84532": "wh_base" }),
  ALCHEMY_AUTH_TOKEN: "token-secret-0123456789abcdef"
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
  it("extracts chain, block span and addresses", () => {
    const parsed = parseAlchemyWebhook(raw, payload(), { 11155111: "wh_sepolia" });
    expect(parsed).toMatchObject({ externalId: "whevt_1", chainId: 11155111, hintFromBlock: 100, hintToBlock: 102, type: "ADDRESS_ACTIVITY" });
    expect(parsed.hintAddresses).toContain(ADDR);
  });
  it("falls back to the network name when the webhook id is unknown", () => {
    expect(parseAlchemyWebhook(raw, payload({ webhookId: "unknown" }), {}).chainId).toBe(11155111);
    expect(parseAlchemyWebhook(raw, payload({ webhookId: "unknown", event: { network: "MARS_MAINNET", activity: [] } }), {}).chainId).toBeNull();
  });
  it("derives a stable id from the body when the payload has none", () => {
    const a = parseAlchemyWebhook(Buffer.from("same"), { event: {} }, {});
    const b = parseAlchemyWebhook(Buffer.from("same"), { event: {} }, {});
    expect(a.externalId).toBe(b.externalId);
    expect(a.externalId.startsWith("sha256:")).toBe(true);
  });
  it("survives hostile or malformed shapes", () => {
    const messy = parseAlchemyWebhook(raw, { id: 5, event: { activity: [null, "x", { blockNum: "banana", fromAddress: 12 }, { blockNum: "0x" + "f".repeat(40) }] } }, {});
    expect(messy.hintFromBlock).toBeNull();
    expect(messy.hintAddresses).toEqual([]);
    expect(parseAlchemyWebhook(raw, null, {}).chainId).toBeNull();
  });
  it("drops an implausibly wide block span instead of triggering a huge scan", () => {
    const wide = parseAlchemyWebhook(raw, payload({ event: { network: "ETH_SEPOLIA", activity: [{ blockNum: "0x1" }, { blockNum: "0xffffff" }] } }), {});
    expect(wide.hintFromBlock).toBeNull();
    expect(wide.hintToBlock).toBeNull();
  });
});

describe("WebhookService.ingestAlchemy", () => {
  function build(env: Record<string, string | undefined> = ENABLED_ENV, inserted = true) {
    const repository = { insertEvent: jest.fn().mockResolvedValue(inserted) };
    const service = withEnv(env, () => new WebhookService(repository as unknown as WebhookRepository));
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
    const service = withEnv(ENABLED_ENV, () => new WebhookService(repository as unknown as WebhookRepository));
    const moduleRef = await Test.createTestingModule({
      controllers: [WebhookController],
      providers: [{ provide: WebhookService, useValue: service }]
    }).compile();
    const app = moduleRef.createNestApplication({ rawBody: true });
    await app.listen(0, "127.0.0.1");
    try {
      const url = `${await app.getUrl()}/webhooks/alchemy`;
      // Deliberately not what JSON.stringify would produce: extra spaces, newline.
      const raw = `{ "id" : "whevt_http",\n  "webhookId":"wh_sepolia", "event":{"network":"ETH_SEPOLIA","activity":[]} }`;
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
  function build(events: unknown[], scan: jest.Mock, env: Record<string, string | undefined> = ENABLED_ENV) {
    const repository = {
      claimDue: jest.fn().mockResolvedValue(events),
      markDone: jest.fn().mockResolvedValue({}),
      markFailed: jest.fn().mockResolvedValue({}),
      reschedule: jest.fn().mockResolvedValue({}),
      chainExists: jest.fn().mockResolvedValue(true),
      purgeBefore: jest.fn().mockResolvedValue({ count: 0 })
    };
    const processor = withEnv({ ...env, WEBHOOK_MAX_ATTEMPTS: "3", WEBHOOK_HINT_PADDING_BLOCKS: "2" }, () =>
      new WebhookProcessor(repository as unknown as WebhookRepository, { scanRange: scan } as never));
    return { processor, repository };
  }

  it("scans a padded range for the hinted addresses and completes the event", async () => {
    const scan = jest.fn().mockResolvedValue({ status: "scanned", indexedOps: 1 });
    const { processor, repository } = build([event()], scan);
    await expect(processor.processDue()).resolves.toMatchObject({ claimed: 1, done: 1 });
    expect(scan).toHaveBeenCalledWith(11155111, 98, 104, [ADDR]);
    expect(repository.markDone).toHaveBeenCalledWith(1, undefined);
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
    const cases = [event({ chainId: null }), event({ hintFromBlock: null, hintToBlock: null })];
    for (const e of cases) {
      const { processor } = build([e], scan);
      await expect(processor.processDue()).resolves.toMatchObject({ done: 1 });
    }
    const inactive = build([event()], scan);
    inactive.repository.chainExists.mockResolvedValue(false);
    await expect(inactive.processor.processDue()).resolves.toMatchObject({ done: 1 });
    expect(scan).not.toHaveBeenCalled();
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
    await client.addAddresses("wh_sepolia", [ADDR]);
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
      await expect(client.addAddresses("w", [ADDR])).rejects.toMatchObject({ retryable });
    }
  });

  it("reports network failures as retryable without exposing the token", async () => {
    const client = make();
    client.fetchImpl = jest.fn().mockRejectedValue(new TypeError("fetch failed token-secret-0123456789abcdef")) as never;
    const error = await client.addAddresses("w", [ADDR]).catch((e: WebhookAdminError) => e);
    expect(error).toMatchObject({ retryable: true });
    expect((error as Error).message).not.toContain("token-secret");
  });

  it("refuses oversized batches and missing tokens up front", async () => {
    const client = make();
    await expect(client.addAddresses("w", Array(501).fill(ADDR))).rejects.toMatchObject({ retryable: false });
    const noToken = withEnv({ ...ENABLED_ENV, ALCHEMY_AUTH_TOKEN: undefined }, () => new AlchemyWebhookClient());
    expect(noToken.isConfigured()).toBe(false);
    await expect(noToken.addAddresses("w", [ADDR])).rejects.toMatchObject({ retryable: false });
  });
});

describe("WebhookAddressSyncService", () => {
  const ONE_CHAIN = { ...ENABLED_ENV, ALCHEMY_WEBHOOK_IDS: JSON.stringify({ "11155111": "wh_sepolia" }) };
  function build(accountBatches: Array<Array<{ id: number; address: string }>>, addImpl?: jest.Mock, env: Record<string, string | undefined> = ENABLED_ENV) {
    const batches = [...accountBatches];
    const repository = {
      listUnsyncedAccounts: jest.fn().mockImplementation(async () => batches.shift() ?? []),
      markAccountsSynced: jest.fn().mockResolvedValue({}),
      clearAccountSync: jest.fn().mockResolvedValue({ count: 3 })
    };
    const client = withEnv(env, () => new AlchemyWebhookClient());
    const addAddresses = addImpl ?? jest.fn().mockResolvedValue(undefined);
    client.addAddresses = addAddresses as never;
    const service = withEnv(env, () => new WebhookAddressSyncService(repository as unknown as WebhookRepository, client));
    return { service, repository, addAddresses };
  }
  const acct = (id: number) => ({ id, address: `0x${id.toString(16).padStart(40, "0")}` });

  it("registers unsynced accounts and marks them only after the provider accepted", async () => {
    const { service, repository, addAddresses } = build([[acct(1), acct(2)], []], undefined, ONE_CHAIN);
    const summary = await service.syncAll();
    expect(addAddresses).toHaveBeenCalledWith("wh_sepolia", [acct(1).address, acct(2).address]);
    expect(repository.markAccountsSynced).toHaveBeenCalledWith([1, 2]);
    expect(summary.registered).toBe(2);
  });

  it("leaves accounts unsynced when registration fails, and waits before trying that chain again", async () => {
    const add = jest.fn().mockRejectedValue(new WebhookAdminError("HTTP 503", true));
    const { service, repository } = build([[acct(1)], [acct(1)], [acct(1)], [acct(1)]], add);
    const t0 = 1_000_000;
    const first = await service.syncAll(t0);
    expect(first.failedChains).toBe(2);
    expect(repository.markAccountsSynced).not.toHaveBeenCalled();
    const calls = add.mock.calls.length;
    await service.syncAll(t0 + 1_000);
    expect(add.mock.calls.length).toBe(calls);
    await service.syncAll(t0 + 5 * 60_000);
    expect(add.mock.calls.length).toBeGreaterThan(calls);
  });

  it("works through a backlog in provider-sized batches", async () => {
    const full = Array.from({ length: 500 }, (_, i) => acct(i + 1));
    const { service, addAddresses } = build([full, [acct(501)], [], []], undefined, ONE_CHAIN);
    const summary = await service.syncAll();
    expect(addAddresses.mock.calls.filter((c) => c[0] === "wh_sepolia")).toHaveLength(2);
    expect(summary.registered).toBe(501);
  });

  it("resync clears the registration state so everything is sent again", async () => {
    const { service, repository } = build([]);
    await expect(service.resync(11155111)).resolves.toBe(3);
    expect(repository.clearAccountSync).toHaveBeenCalledWith(11155111);
  });
});
