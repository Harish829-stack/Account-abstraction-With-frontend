import * as ss from "@aa/smart-sessions";
import { AlchemyWebhookClient, WebhookAdminError } from "../src/webhooks/alchemy-webhook.client";
import { setWebhookPathReachable, webhookPath } from "../src/common/webhook-path";
import { IndexerService } from "../src/indexer/indexer.service";
import { openSecret, sealSecret } from "../src/webhooks/webhook-crypto";
import { WebhookHealthService } from "../src/webhooks/webhook-health.service";
import { WebhookKeyStore } from "../src/webhooks/webhook-keystore.service";
import { WebhookManagerService } from "../src/webhooks/webhook-manager.service";
import { announceAccountCreated, newAccountsSubscribeFirst, setNewAccountsSubscribeFirst } from "../src/common/account-events";
import { WebhookRegistryRepository, type ProviderWebhookRow } from "../src/webhooks/webhook-registry.repository";
import {
  addressFromTopic,
  buildGraphqlQuery,
  padAddressTopic,
  variableItem,
  variableName,
  webhookName
} from "../src/webhooks/webhook-kinds";
import { alchemyNetworkFor, loadWebhookConfig, normalizePublicUrl, parseEncryptionKey } from "../src/webhooks/webhook.config";

const ENC_KEY_HEX = "ab".repeat(32);
const MANAGED_ENV = {
  ALCHEMY_WEBHOOK_ENABLED: "true",
  ALCHEMY_AUTH_TOKEN: "tok_secret_0123456789",
  WEBHOOK_PUBLIC_URL: "https://hooks.example.com",
  WEBHOOK_KEY_ENCRYPTION_KEY: ENC_KEY_HEX,
  ALCHEMY_WEBHOOK_NAMESPACE: "t"
};
const CHAIN = 11155111;
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

describe("webhook config", () => {
  it("runs managed only with token, https public URL and a valid encryption key", () => {
    expect(loadWebhookConfig(MANAGED_ENV)).toMatchObject({ enabled: true, manage: true, manageProblem: undefined, publicUrl: "https://hooks.example.com", namespace: "t" });
    expect(loadWebhookConfig({ ...MANAGED_ENV, ALCHEMY_AUTH_TOKEN: "" })).toMatchObject({ manage: false, enabled: false, manageProblem: "ALCHEMY_AUTH_TOKEN is not set" });
    expect(loadWebhookConfig({ ...MANAGED_ENV, WEBHOOK_PUBLIC_URL: "http://hooks.example.com" }).manageProblem).toMatch(/https/);
    expect(loadWebhookConfig({ ...MANAGED_ENV, WEBHOOK_PUBLIC_URL: undefined }).manageProblem).toBe("WEBHOOK_PUBLIC_URL is not set");
    expect(loadWebhookConfig({ ...MANAGED_ENV, WEBHOOK_KEY_ENCRYPTION_KEY: undefined }).manageProblem).toBe("WEBHOOK_KEY_ENCRYPTION_KEY is not set");
    expect(loadWebhookConfig({ ...MANAGED_ENV, WEBHOOK_KEY_ENCRYPTION_KEY: "short" }).manageProblem).toMatch(/64 hex/);
  });

  it("stays off without the master flag, and ALCHEMY_WEBHOOK_MANAGE=false keeps hand-made webhooks only", () => {
    expect(loadWebhookConfig({ ...MANAGED_ENV, ALCHEMY_WEBHOOK_ENABLED: undefined })).toMatchObject({ enabled: false, manage: false });
    const handMade = loadWebhookConfig({ ...MANAGED_ENV, ALCHEMY_WEBHOOK_MANAGE: "false", ALCHEMY_WEBHOOK_SIGNING_KEYS: '{"wh":"k"}' });
    expect(handMade).toMatchObject({ enabled: true, manage: false });
  });

  it("normalises the public URL and refuses unsafe forms", () => {
    expect(normalizePublicUrl("https://a.example.com/")).toBe("https://a.example.com");
    expect(normalizePublicUrl("https://a.example.com/base///")).toBe("https://a.example.com/base");
    for (const bad of ["http://a.example.com", "https://user:pw@a.example.com", "https://a.example.com/?x=1", "https://a.example.com/#f", "not a url", ""]) {
      expect(normalizePublicUrl(bad)).toBeUndefined();
    }
  });

  it("accepts a 32-byte key as hex or base64 only", () => {
    expect(parseEncryptionKey(ENC_KEY_HEX)?.length).toBe(32);
    expect(parseEncryptionKey(Buffer.alloc(32, 7).toString("base64"))?.length).toBe(32);
    expect(parseEncryptionKey("abcd")).toBeUndefined();
    expect(parseEncryptionKey(Buffer.alloc(16, 7).toString("base64"))).toBeUndefined();
    expect(parseEncryptionKey(undefined)).toBeUndefined();
  });

  it("knows which chains Alchemy webhooks cover", () => {
    expect(alchemyNetworkFor(CHAIN)).toBe("ETH_SEPOLIA");
    expect(alchemyNetworkFor(84532)).toBe("BASE_SEPOLIA");
    expect(alchemyNetworkFor(999999)).toBeUndefined();
  });
});

describe("sealed signing keys", () => {
  const key = Buffer.from(ENC_KEY_HEX, "hex");
  it("round-trips and uses a fresh nonce each time", () => {
    const a = sealSecret(key, "whsec_abc", "row-1");
    expect(openSecret(key, a, "row-1")).toBe("whsec_abc");
    expect(sealSecret(key, "whsec_abc", "row-1")).not.toBe(a);
    expect(a).not.toContain("whsec_abc");
  });
  it("fails closed on tampering, another row, another key or garbage", () => {
    const sealed = sealSecret(key, "whsec_abc", "row-1");
    expect(() => openSecret(key, sealed, "row-2")).toThrow(/authentication/);
    expect(() => openSecret(Buffer.alloc(32, 1), sealed, "row-1")).toThrow(/authentication/);
    const parts = sealed.split(".");
    parts[3] = Buffer.from("tampered").toString("base64");
    expect(() => openSecret(key, parts.join("."), "row-1")).toThrow();
    for (const junk of ["", "v1", "v2.a.b.c", "v1.AA==.AA==.AA=="]) expect(() => openSecret(key, junk, "row-1")).toThrow();
    expect(() => sealSecret(Buffer.alloc(8), "x", "r")).toThrow(/32 bytes/);
  });
});

describe("webhook kinds and GraphQL", () => {
  it("pads and unpads address topics", () => {
    const topic = padAddressTopic(addr(0xabc));
    expect(topic).toBe(`0x${"0".repeat(61)}abc`.replace(/^0x0{61}abc$/, `0x${"0".repeat(24)}${addr(0xabc).slice(2)}`));
    expect(addressFromTopic(topic)).toBe(addr(0xabc));
    expect(addressFromTopic(`0x${"f".repeat(64)}`)).toBeUndefined();
    expect(addressFromTopic("0x1234")).toBeUndefined();
    expect(addressFromTopic(5)).toBeUndefined();
    expect(() => padAddressTopic("0x12")).toThrow();
  });

  it("builds the EntryPoint filter on topic2 with topic0 open, and the account filter on addresses", () => {
    const ep = buildGraphqlQuery("ENTRYPOINT_LOGS", "t_1_ep_7", ss.NEXUS.ENTRY_POINT_V07);
    expect(ep).toContain("$t_1_ep_7: [Bytes32!]!");
    expect(ep).toContain(`addresses: ["${ss.NEXUS.ENTRY_POINT_V07.toLowerCase()}"]`);
    expect(ep).toContain("topics: [[], [], $t_1_ep_7]");
    const acct = buildGraphqlQuery("ACCOUNT_LOGS", "t_1_acct_8", ss.NEXUS.ENTRY_POINT_V07);
    expect(acct).toContain("$t_1_acct_8: [Address!]!");
    expect(acct).toContain("addresses: $t_1_acct_8");
    expect(acct).not.toContain(ss.NEXUS.ENTRY_POINT_V07.toLowerCase());
  });

  it("refuses names that could inject into the query", () => {
    for (const bad of ["a b", "1abc", "a-b", 'x"} { evil', "", "a".repeat(65)]) {
      expect(() => buildGraphqlQuery("ACCOUNT_LOGS", bad, ss.NEXUS.ENTRY_POINT_V07)).toThrow();
    }
    expect(() => buildGraphqlQuery("ENTRYPOINT_LOGS", "ok", "0xnotanaddress")).toThrow();
  });

  it("names things deterministically and within provider limits", () => {
    expect(webhookName("t", CHAIN, "ENTRYPOINT_LOGS", 7)).toBe("t-11155111-entrypoint-logs-7");
    expect(webhookName("t", CHAIN, "ENTRYPOINT_LOGS", 7)).toBe(webhookName("t", CHAIN, "ENTRYPOINT_LOGS", 7));
    expect(variableName("t", CHAIN, "ENTRYPOINT_LOGS", 7)).toBe("t_11155111_ep_7");
    expect(variableName("t", CHAIN, "ACCOUNT_LOGS", 8)).toBe("t_11155111_acct_8");
    expect(variableName("x".repeat(80), CHAIN, "ACCOUNT_LOGS", 8).length).toBeLessThanOrEqual(64);
    expect(variableItem("ENTRYPOINT_LOGS", addr(5))).toBe(padAddressTopic(addr(5)));
    expect(variableItem("ACCOUNT_LOGS", addr(5).toUpperCase().replace("0X", "0x"))).toBe(addr(5));
  });
});

describe("AlchemyWebhookClient (managed calls)", () => {
  const make = () => withEnv(MANAGED_ENV, () => new AlchemyWebhookClient());
  const ok = (data: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
  const fail = (status: number, text = "nope") => ({ ok: false, status, text: async () => text });

  it("creates an address-activity webhook and refuses to create one without addresses", async () => {
    const client = make();
    const fetchImpl = jest.fn().mockResolvedValue(ok({ data: { id: "wh_1", signing_key: "whsec_1" } }));
    client.fetchImpl = fetchImpl as never;
    await expect(client.createAddressActivity({ network: "ETH_SEPOLIA", url: "https://h/webhooks/alchemy", name: "n", addresses: [addr(1)] })).resolves.toEqual({ id: "wh_1", signingKey: "whsec_1" });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({ network: "ETH_SEPOLIA", webhook_type: "ADDRESS_ACTIVITY", webhook_url: "https://h/webhooks/alchemy", name: "n", addresses: [addr(1)] });
    await expect(client.createAddressActivity({ network: "ETH_SEPOLIA", url: "u", name: "n", addresses: [] })).rejects.toMatchObject({ retryable: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects a create reply that carries no signing key (it could never be verified)", async () => {
    const client = make();
    client.fetchImpl = jest.fn().mockResolvedValue(ok({ data: { id: "wh_1" } })) as never;
    await expect(client.createAddressActivity({ network: "n", url: "u", name: "n", addresses: [addr(1)] })).rejects.toMatchObject({ retryable: false });
  });

  it("creates a GraphQL webhook, falling back to the plain-string query form when the object form is refused", async () => {
    const client = make();
    const fetchImpl = jest.fn().mockResolvedValueOnce(fail(400, "bad graphql_query")).mockResolvedValueOnce(ok({ data: { id: "wh_g", signing_key: "k" } }));
    client.fetchImpl = fetchImpl as never;
    await expect(client.createGraphql({ network: "ETH_SEPOLIA", url: "u", name: "n", query: "query {}" })).resolves.toEqual({ id: "wh_g", signingKey: "k" });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).graphql_query).toEqual({ query: "query {}", skip_empty_messages: true });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body).graphql_query).toBe("query {}");
  });

  it("does not hide other failures behind the fallback", async () => {
    const client = make();
    const fetchImpl = jest.fn().mockResolvedValue(fail(401, "bad token"));
    client.fetchImpl = fetchImpl as never;
    await expect(client.createGraphql({ network: "n", url: "u", name: "n", query: "q" })).rejects.toMatchObject({ status: 401, retryable: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("upserts variables with items first and values as a fallback, and skips empty lists", async () => {
    const client = make();
    const fetchImpl = jest.fn().mockResolvedValueOnce(fail(400)).mockResolvedValueOnce(ok({}));
    client.fetchImpl = fetchImpl as never;
    await client.upsertVariable("t_1_ep_7", ["0x01"]);
    expect(fetchImpl.mock.calls[0][0]).toBe("https://dashboard.alchemy.com/api/graphql/variables/t_1_ep_7");
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({ items: ["0x01"] });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({ values: ["0x01"] });
    fetchImpl.mockClear();
    await client.upsertVariable("t_1_ep_7", []);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("treats deleting a webhook that is already gone as success", async () => {
    const client = make();
    client.fetchImpl = jest.fn().mockResolvedValueOnce(fail(404)).mockResolvedValueOnce(fail(500)) as never;
    await expect(client.deleteWebhook("wh_gone")).resolves.toBeUndefined();
    await expect(client.deleteWebhook("wh_x")).rejects.toMatchObject({ retryable: true });
  });

  it("moves a webhook with PUT update-webhook", async () => {
    const client = make();
    const fetchImpl = jest.fn().mockResolvedValue(ok({}));
    client.fetchImpl = fetchImpl as never;
    await client.updateUrl("wh_1", "https://new/webhooks/alchemy");
    expect(fetchImpl.mock.calls[0][1].method).toBe("PUT");
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({ webhook_id: "wh_1", webhook_url: "https://new/webhooks/alchemy" });
  });

  it("lists webhooks tolerantly", async () => {
    const client = make();
    client.fetchImpl = jest.fn().mockResolvedValue(ok({ data: [{ id: "a", name: "n1", webhook_url: "u", signing_key: "k" }, { id: 5 }, null, { id: "b" }] })) as never;
    await expect(client.listWebhooks()).resolves.toEqual([{ id: "a", name: "n1", url: "u", signingKey: "k" }, { id: "b", name: "", url: undefined, signingKey: undefined }]);
    client.fetchImpl = jest.fn().mockResolvedValue(ok({ nope: true })) as never;
    await expect(client.listWebhooks()).resolves.toEqual([]);
  });

  it("never leaks the token, even when the provider echoes it back", async () => {
    const client = make();
    client.fetchImpl = jest.fn().mockResolvedValue(fail(401, "invalid token tok_secret_0123456789")) as never;
    const error = await client.deleteVariable("v").catch((e: WebhookAdminError) => e);
    expect((error as Error).message).not.toContain("tok_secret");
  });
});

// ── fakes for the manager ─────────────────────────────────────────────────────────────────────────────────────────

interface FakeAccount { id: number; address: string; chainId: number }

function fakeRegistry(accounts: FakeAccount[], opts: { chains?: number[] } = {}) {
  const rows: (ProviderWebhookRow & { createdOrder: number })[] = [];
  const subs = new Map<string, number>(); // `${accountId}:${kind}` -> rowId
  const locks = new Map<string, { holder: string; expiresAt: number }>();
  let nextId = 1;
  const failNext: { addSubscriptions: number } = { addSubscriptions: 0 };
  const registry = {
    rows, subs, locks, failNext, accounts,
    listActiveChainIds: jest.fn().mockImplementation(async () => opts.chains ?? [CHAIN]),
    listRows: jest.fn().mockImplementation(async (f: { chainId?: number; kind?: string; status?: string } = {}) =>
      rows.filter((r) => (f.chainId === undefined || r.chainId === f.chainId) && (f.kind === undefined || r.kind === f.kind) && (f.status === undefined || r.status === f.status)).map((r) => ({ ...r }))),
    reserveRow: jest.fn().mockImplementation(async (i: { chainId: number; kind: string; shard: number; url: string; nameFor: (id: number) => string }) => {
      const id = nextId++;
      const row = { id, chainId: i.chainId, kind: i.kind, shard: i.shard, name: i.nameFor(id), providerWebhookId: null, url: i.url, variableName: null, encSigningKey: null, addressCount: 0, status: "creating", createdOrder: id };
      rows.push(row);
      return { ...row };
    }),
    completeRow: jest.fn().mockImplementation(async (id: number, d: { providerWebhookId: string; encSigningKey: string; variableName: string | null }) => {
      const row = rows.find((r) => r.id === id)!;
      Object.assign(row, d, { status: "active" });
      return { ...row };
    }),
    setUrl: jest.fn().mockImplementation(async (id: number, url: string) => { rows.find((r) => r.id === id)!.url = url; }),
    deleteRow: jest.fn().mockImplementation(async (id: number) => {
      const i = rows.findIndex((r) => r.id === id);
      if (i >= 0) rows.splice(i, 1);
      for (const [k, v] of [...subs]) if (v === id) subs.delete(k);
      return { count: 1 };
    }),
    nextShard: jest.fn().mockImplementation(async (chainId: number, kind: string) => {
      const mine = rows.filter((r) => r.chainId === chainId && r.kind === kind);
      return mine.length ? Math.max(...mine.map((r) => r.shard)) + 1 : 0;
    }),
    listPendingAccounts: jest.fn().mockImplementation(async (chainId: number, kind: string, limit: number) =>
      accounts.filter((a) => a.chainId === chainId && !subs.has(`${a.id}:${kind}`)).slice(0, limit).map((a) => ({ id: a.id, address: a.address }))),
    addSubscriptions: jest.fn().mockImplementation(async (row: { id: number; chainId: number; kind: string }, ids: number[]) => {
      if (failNext.addSubscriptions > 0) { failNext.addSubscriptions -= 1; throw new Error("db down"); }
      for (const id of ids) subs.set(`${id}:${row.kind}`, row.id);
      rows.find((r) => r.id === row.id)!.addressCount = [...subs.values()].filter((v) => v === row.id).length;
    }),
    tryAcquireLock: jest.fn().mockImplementation(async (key: string, holder: string, ttl: number) => {
      const held = locks.get(key);
      if (held && held.expiresAt > Date.now() && held.holder !== holder) return false;
      locks.set(key, { holder, expiresAt: Date.now() + ttl });
      return true;
    }),
    renewLock: jest.fn().mockImplementation(async (key: string, holder: string) => locks.get(key)?.holder === holder),
    releaseLock: jest.fn().mockImplementation(async (key: string, holder: string) => { if (locks.get(key)?.holder === holder) locks.delete(key); }),
    listAccountsAfter: jest.fn().mockImplementation(async (afterId: number, limit: number) => accounts.filter((a) => a.id > afterId).slice(0, limit)),
    beat: jest.fn().mockResolvedValue(null),
    lastBeat: jest.fn().mockResolvedValue(null)
  };
  return registry;
}

function fakeClient() {
  const remote: { id: string; name: string }[] = [];
  let n = 0;
  const calls: string[] = [];
  const client = {
    remote, calls,
    isConfigured: () => true,
    createAddressActivity: jest.fn().mockImplementation(async (i: { name: string; addresses: string[] }) => {
      calls.push("createAA"); const id = `wh_${++n}`; remote.push({ id, name: i.name }); return { id, signingKey: `whsec_${n}` };
    }),
    createGraphql: jest.fn().mockImplementation(async (i: { name: string }) => {
      calls.push("createGQL"); const id = `wh_${++n}`; remote.push({ id, name: i.name }); return { id, signingKey: `whsec_${n}` };
    }),
    updateAddresses: jest.fn().mockImplementation(async () => { calls.push("updateAddresses"); }),
    upsertVariable: jest.fn().mockImplementation(async () => { calls.push("upsertVariable"); }),
    deleteVariable: jest.fn().mockImplementation(async () => { calls.push("deleteVariable"); }),
    updateUrl: jest.fn().mockImplementation(async () => { calls.push("updateUrl"); }),
    deleteWebhook: jest.fn().mockImplementation(async (id: string) => { calls.push("deleteWebhook"); const i = remote.findIndex((r) => r.id === id); if (i >= 0) remote.splice(i, 1); }),
    listWebhooks: jest.fn().mockImplementation(async () => remote.map((r) => ({ ...r, url: undefined, signingKey: undefined })))
  };
  return client;
}

function buildManager(accounts: FakeAccount[], env: Record<string, string | undefined> = MANAGED_ENV, opts: { chains?: number[] } = {}) {
  const registry = fakeRegistry(accounts, opts);
  const client = fakeClient();
  const keyStore = { invalidate: jest.fn() };
  const refresher = { refresh: jest.fn().mockResolvedValue({ refreshed: 0, failed: 0 }) };
  const manager = withEnv(env, () => new WebhookManagerService(registry as unknown as WebhookRegistryRepository, client as unknown as AlchemyWebhookClient, keyStore as unknown as WebhookKeyStore, refresher as never));
  return { manager, registry, client, keyStore, refresher };
}

const accountList = (count: number): FakeAccount[] => Array.from({ length: count }, (_, i) => ({ id: i + 1, address: addr(i + 1), chainId: CHAIN }));

describe("WebhookManagerService", () => {
  it("creates one webhook per kind with the right content and subscribes every account", async () => {
    const { manager, registry, client, keyStore, refresher } = buildManager(accountList(3));
    const summary = await manager.reconcile();
    expect(summary).toMatchObject({ chains: 1, created: 3, subscribed: 9, failures: 0 });

    const aa = client.createAddressActivity.mock.calls[0][0];
    expect(aa).toMatchObject({ network: "ETH_SEPOLIA", url: "https://hooks.example.com/webhooks/alchemy" });
    expect(aa.addresses).toEqual([addr(1), addr(2), addr(3)]);

    const [epRow] = registry.rows.filter((r) => r.kind === "ENTRYPOINT_LOGS");
    expect(client.upsertVariable).toHaveBeenCalledWith(variableName("t", CHAIN, "ENTRYPOINT_LOGS", epRow.id), [1, 2, 3].map((i) => padAddressTopic(addr(i))));
    const query = client.createGraphql.mock.calls.find((c) => c[0].name === epRow.name)![0].query as string;
    expect(query).toContain(ss.NEXUS.ENTRY_POINT_V07.toLowerCase());
    expect(query).toContain(`$${variableName("t", CHAIN, "ENTRYPOINT_LOGS", epRow.id)}`);

    // Variable is populated BEFORE the webhook is created: an empty topic filter would mean "every sender".
    expect(client.calls.indexOf("upsertVariable")).toBeLessThan(client.calls.indexOf("createGQL"));
    expect(registry.rows.every((r) => r.status === "active" && r.addressCount === 3)).toBe(true);
    expect(registry.subs.size).toBe(9);
    expect(keyStore.invalidate).toHaveBeenCalled();
    expect(refresher.refresh).toHaveBeenCalledWith(CHAIN, [addr(1), addr(2), addr(3)]);
  });

  it("stores signing keys encrypted, bound to the row", async () => {
    const { manager, registry } = buildManager(accountList(1));
    await manager.reconcile();
    const row = registry.rows[0];
    expect(row.encSigningKey).not.toContain("whsec_");
    expect(openSecret(Buffer.from(ENC_KEY_HEX, "hex"), row.encSigningKey!, `provider-webhook:${row.name}`)).toMatch(/^whsec_/);
    expect(() => openSecret(Buffer.from(ENC_KEY_HEX, "hex"), row.encSigningKey!, "provider-webhook:other")).toThrow();
  });

  it("creates nothing while there are no accounts (never an empty GraphQL filter)", async () => {
    const { manager, client } = buildManager([]);
    await expect(manager.reconcile()).resolves.toMatchObject({ created: 0, subscribed: 0, failures: 0 });
    expect(client.calls).toEqual([]);
  });

  it("adds new accounts to the existing webhooks and is a no-op when nothing changed", async () => {
    const accounts = accountList(2);
    const { manager, client, registry } = buildManager(accounts);
    await manager.reconcile();
    client.calls.length = 0;
    await expect(manager.reconcile()).resolves.toMatchObject({ created: 0, subscribed: 0 });
    expect(client.calls).toEqual([]);

    accounts.push({ id: 3, address: addr(3), chainId: CHAIN });
    const summary = await manager.reconcile();
    expect(summary).toMatchObject({ created: 0, subscribed: 3 });
    expect(client.updateAddresses).toHaveBeenCalledWith(expect.any(String), [addr(3)]);
    expect(client.upsertVariable).toHaveBeenLastCalledWith(expect.any(String), expect.any(Array));
    expect(registry.rows.every((r) => r.addressCount === 3)).toBe(true);
  });

  it("starts a second webhook (shard) when one is full", async () => {
    const { manager, registry, client } = buildManager(accountList(5), { ...MANAGED_ENV, WEBHOOK_MAX_ADDRESSES_PER_SHARD: "2" });
    await manager.reconcile();
    const aaRows = registry.rows.filter((r) => r.kind === "ADDRESS_ACTIVITY");
    expect(aaRows.map((r) => r.addressCount)).toEqual([2, 2, 1]);
    expect(aaRows.map((r) => r.shard)).toEqual([0, 1, 2]);
    expect(client.createAddressActivity).toHaveBeenCalledTimes(3);
    expect(registry.subs.size).toBe(15);
  });

  it("leaves accounts unsubscribed when the provider fails, then backs off and recovers", async () => {
    const { manager, registry, client } = buildManager(accountList(2));
    client.createAddressActivity.mockRejectedValueOnce(new WebhookAdminError("HTTP 503", true, 503));
    const t0 = Date.now();
    const first = await manager.reconcile(t0);
    expect(first.failures).toBe(1);
    expect([...registry.subs.keys()].some((k) => k.endsWith("ADDRESS_ACTIVITY"))).toBe(false);
    // The other two kinds were not blocked by it.
    expect(registry.rows.filter((r) => r.status === "active").map((r) => r.kind).sort()).toEqual(["ACCOUNT_LOGS", "ENTRYPOINT_LOGS"]);

    const early = await manager.reconcile(t0 + 1_000);
    expect(early.skipped).toBeGreaterThanOrEqual(1);
    expect(client.createAddressActivity).toHaveBeenCalledTimes(1);

    const later = await manager.reconcile(t0 + 5 * 60_000);
    expect(later).toMatchObject({ failures: 0, created: 1 });
    expect(registry.rows.filter((r) => r.kind === "ADDRESS_ACTIVITY" && r.status === "active")).toHaveLength(1);
    // The reservation the failed attempt left was cleaned up first, not duplicated.
    expect(registry.rows.filter((r) => r.kind === "ADDRESS_ACTIVITY")).toHaveLength(1);
  });

  it("cleans up a reservation a crash left behind, by name, before creating again", async () => {
    const accounts = accountList(1);
    const { manager, registry, client } = buildManager(accounts);
    // Simulate: row reserved and webhook created at the provider, then the process died before saving the id.
    const stale = await registry.reserveRow({ chainId: CHAIN, kind: "ENTRYPOINT_LOGS", shard: 0, url: "https://old", nameFor: (id: number) => webhookName("t", CHAIN, "ENTRYPOINT_LOGS", id) });
    client.remote.push({ id: "wh_orphan", name: stale.name });
    await manager.reconcile();
    expect(client.deleteWebhook).toHaveBeenCalledWith("wh_orphan");
    expect(client.deleteVariable).toHaveBeenCalledWith(variableName("t", CHAIN, "ENTRYPOINT_LOGS", stale.id));
    expect(registry.rows.find((r) => r.id === stale.id)).toBeUndefined();
    expect(registry.rows.filter((r) => r.kind === "ENTRYPOINT_LOGS" && r.status === "active")).toHaveLength(1);
    expect(client.remote.some((r) => r.id === "wh_orphan")).toBe(false);
  });

  it("repeats half-finished work: provider accepted the accounts but the database write failed", async () => {
    const { manager, registry, client } = buildManager(accountList(2));
    await manager.reconcile();
    const extra: FakeAccount = { id: 3, address: addr(3), chainId: CHAIN };
    registry.accounts.push(extra);
    registry.failNext.addSubscriptions = 1;
    const first = await manager.reconcile();
    expect(first.failures).toBe(1);
    expect(registry.subs.has("3:ADDRESS_ACTIVITY")).toBe(false);
    manager.forget();
    client.updateAddresses.mockClear();
    const second = await manager.reconcile();
    expect(second.failures).toBe(0);
    expect(client.updateAddresses).toHaveBeenCalledWith(expect.any(String), [addr(3)]);
    expect(registry.subs.has("3:ADDRESS_ACTIVITY")).toBe(true);
    expect(registry.rows.filter((r) => r.kind === "ADDRESS_ACTIVITY")[0].addressCount).toBe(3);
  });

  it("moves webhooks in place when the public URL changes", async () => {
    const { manager, registry, client } = buildManager(accountList(2));
    await manager.reconcile();
    const moved = withEnv({ ...MANAGED_ENV, WEBHOOK_PUBLIC_URL: "https://new.example.com" }, () =>
      new WebhookManagerService(registry as never, client as never, { invalidate: jest.fn() } as never, { refresh: jest.fn().mockResolvedValue({ refreshed: 0, failed: 0 }) } as never));
    const summary = await moved.reconcile();
    expect(summary).toMatchObject({ replaced: 0, failures: 0 });
    expect(client.updateUrl).toHaveBeenCalledTimes(3);
    expect(registry.rows.every((r) => r.url === "https://new.example.com/webhooks/alchemy")).toBe(true);
    expect(registry.subs.size).toBe(6);
  });

  it("replaces a webhook the provider refuses to move, and re-registers its accounts in the same pass", async () => {
    const { manager, registry, client } = buildManager(accountList(2));
    await manager.reconcile();
    const oldIds = registry.rows.map((r) => r.providerWebhookId);
    client.updateUrl.mockRejectedValue(new WebhookAdminError("HTTP 400", false, 400));
    const refresh = jest.fn().mockResolvedValue({ refreshed: 2, failed: 0 });
    const moved = withEnv({ ...MANAGED_ENV, WEBHOOK_PUBLIC_URL: "https://new.example.com" }, () =>
      new WebhookManagerService(registry as never, client as never, { invalidate: jest.fn() } as never, { refresh } as never));
    const summary = await moved.reconcile();
    expect(summary).toMatchObject({ replaced: 3, created: 3, failures: 0 });
    for (const id of oldIds) expect(client.deleteWebhook).toHaveBeenCalledWith(id);
    expect(registry.rows.map((r) => r.providerWebhookId)).not.toEqual(expect.arrayContaining(oldIds));
    expect(registry.rows.every((r) => r.status === "active" && r.addressCount === 2)).toBe(true);
    // Accounts are refreshed from chain after the switch, so the gap loses nothing.
    expect(refresh).toHaveBeenCalledWith(CHAIN, [addr(1), addr(2)]);
  });

  it("does not touch the provider when another instance holds the lock", async () => {
    const { manager, registry, client } = buildManager(accountList(2));
    for (const kind of ["ADDRESS_ACTIVITY", "ENTRYPOINT_LOGS", "ACCOUNT_LOGS"]) registry.locks.set(`webhooks:${CHAIN}:${kind}`, { holder: "someone-else", expiresAt: Date.now() + 60_000 });
    await expect(manager.reconcile()).resolves.toMatchObject({ skipped: 3, created: 0 });
    expect(client.calls).toEqual([]);
  });

  it("releases the lock after a failure, so the next pass can run", async () => {
    const { manager, registry, client } = buildManager(accountList(1));
    client.createAddressActivity.mockRejectedValueOnce(new Error("boom"));
    await manager.reconcile();
    expect(registry.locks.size).toBe(0);
  });

  it("skips chains Alchemy webhooks do not cover, and does nothing when management is off", async () => {
    const odd = buildManager([{ id: 1, address: addr(1), chainId: 999999 }], MANAGED_ENV, { chains: [999999] });
    await expect(odd.manager.reconcile()).resolves.toMatchObject({ chains: 0 });
    const off = buildManager(accountList(1), { ...MANAGED_ENV, ALCHEMY_AUTH_TOKEN: undefined });
    await expect(off.manager.reconcile()).resolves.toMatchObject({ chains: 0, created: 0 });
    expect(off.client.calls).toEqual([]);
  });

  it("a permanent provider error waits the maximum before trying again", async () => {
    const { manager, client } = buildManager(accountList(1));
    client.createAddressActivity.mockRejectedValue(new WebhookAdminError("HTTP 401", false, 401));
    const t0 = Date.now();
    await manager.reconcile(t0);
    await manager.reconcile(t0 + 20 * 60_000);
    expect(client.createAddressActivity).toHaveBeenCalledTimes(1);
    await manager.reconcile(t0 + 31 * 60_000);
    expect(client.createAddressActivity).toHaveBeenCalledTimes(2);
  });

  it("forget() lets an admin retry immediately", async () => {
    const { manager, client } = buildManager(accountList(1));
    client.createAddressActivity.mockRejectedValueOnce(new WebhookAdminError("HTTP 503", true));
    await manager.reconcile();
    manager.forget();
    await expect(manager.reconcile()).resolves.toMatchObject({ failures: 0, created: 1 });
  });

  it("a failed refresh never fails the pass", async () => {
    const { manager, refresher } = buildManager(accountList(1));
    refresher.refresh.mockResolvedValue({ refreshed: 0, failed: 1 });
    await expect(manager.reconcile()).resolves.toMatchObject({ failures: 0, subscribed: 3 });
  });
});

describe("WebhookKeyStore", () => {
  const keyBuf = Buffer.from(ENC_KEY_HEX, "hex");
  const row = (over: Partial<ProviderWebhookRow> = {}): ProviderWebhookRow => ({
    id: 1, chainId: CHAIN, kind: "ENTRYPOINT_LOGS", shard: 0, name: "t-11155111-entrypoint-logs-1", providerWebhookId: "wh_db", url: "u", variableName: "v",
    encSigningKey: sealSecret(keyBuf, "whsec_db", "provider-webhook:t-11155111-entrypoint-logs-1"), addressCount: 1, status: "active", ...over
  });
  const build = (rows: ProviderWebhookRow[], env: Record<string, string | undefined> = MANAGED_ENV) => {
    const registry = { listRows: jest.fn().mockResolvedValue(rows) };
    return { registry, store: withEnv(env, () => new WebhookKeyStore(registry as never)) };
  };

  it("serves managed keys with their chain and kind, next to hand-made ones", async () => {
    const { store } = build([row()], { ...MANAGED_ENV, ALCHEMY_WEBHOOK_SIGNING_KEYS: '{"wh_hand":"whsec_hand"}', ALCHEMY_WEBHOOK_IDS: `{"${CHAIN}":"wh_hand"}` });
    const snap = await store.snapshot();
    expect(snap.keys).toEqual({ wh_hand: "whsec_hand", wh_db: "whsec_db" });
    expect(snap.origins.get("wh_db")).toEqual({ chainId: CHAIN, kind: "ENTRYPOINT_LOGS" });
    expect(snap.origins.get("wh_hand")).toEqual({ chainId: CHAIN, kind: "ADDRESS_ACTIVITY" });
  });

  it("never verifies with a key it cannot authenticate (tampered, swapped or encrypted with another key)", async () => {
    const swapped = row({ name: "t-11155111-entrypoint-logs-2" });
    const wrongKey = row({ providerWebhookId: "wh_other", encSigningKey: sealSecret(Buffer.alloc(32, 9), "x", "provider-webhook:t-11155111-entrypoint-logs-1") });
    const { store } = build([swapped, wrongKey, row({ providerWebhookId: null }), row({ providerWebhookId: "wh_nokey", encSigningKey: null })]);
    await expect(store.snapshot()).resolves.toMatchObject({ keys: {} });
  });

  it("caches briefly, and invalidate() makes a new webhook acceptable at once", async () => {
    const { store, registry } = build([row()]);
    let now = 1_000;
    store.now = () => now;
    await store.snapshot();
    await store.snapshot();
    expect(registry.listRows).toHaveBeenCalledTimes(1);
    store.invalidate();
    await store.snapshot();
    expect(registry.listRows).toHaveBeenCalledTimes(2);
    now += 31_000;
    await store.snapshot();
    expect(registry.listRows).toHaveBeenCalledTimes(3);
  });

  it("shares one load between concurrent deliveries", async () => {
    const { store, registry } = build([row()]);
    await Promise.all([store.snapshot(), store.snapshot(), store.snapshot()]);
    expect(registry.listRows).toHaveBeenCalledTimes(1);
  });

  it("surfaces a database failure instead of pretending there are no keys", async () => {
    const { store, registry } = build([row()]);
    registry.listRows.mockRejectedValue(new Error("db down"));
    await expect(store.snapshot()).rejects.toThrow("db down");
  });
});

describe("WebhookRegistryRepository lock", () => {
  function build() {
    const prisma = { webhookLock: { create: jest.fn(), updateMany: jest.fn(), deleteMany: jest.fn() } };
    return { prisma, repo: new WebhookRegistryRepository(prisma as never) };
  }
  it("acquires a free lock", async () => {
    const { repo, prisma } = build();
    prisma.webhookLock.create.mockResolvedValue({});
    await expect(repo.tryAcquireLock("k", "a", 1000)).resolves.toBe(true);
    expect(prisma.webhookLock.updateMany).not.toHaveBeenCalled();
  });
  it("takes over an expired lock or renews its own, but not a live one held by someone else", async () => {
    const { repo, prisma } = build();
    prisma.webhookLock.create.mockRejectedValue(Object.assign(new Error("dup"), { code: "P2002" }));
    prisma.webhookLock.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const now = new Date(5_000);
    await expect(repo.tryAcquireLock("k", "a", 1000, now)).resolves.toBe(true);
    await expect(repo.tryAcquireLock("k", "b", 1000, now)).resolves.toBe(false);
    expect(prisma.webhookLock.updateMany.mock.calls[0][0].where).toEqual({ key: "k", OR: [{ expiresAt: { lt: now } }, { holder: "a" }] });
  });
  it("does not swallow unexpected database errors", async () => {
    const { repo, prisma } = build();
    prisma.webhookLock.create.mockRejectedValue(Object.assign(new Error("connection lost"), { code: "P1001" }));
    await expect(repo.tryAcquireLock("k", "a", 1000)).rejects.toThrow("connection lost");
  });
  it("renew and release only touch the holder's own lock", async () => {
    const { repo, prisma } = build();
    prisma.webhookLock.updateMany.mockResolvedValue({ count: 0 });
    await expect(repo.renewLock("k", "a", 1000)).resolves.toBe(false);
    await repo.releaseLock("k", "a");
    expect(prisma.webhookLock.deleteMany).toHaveBeenCalledWith({ where: { key: "k", holder: "a" } });
  });
  it("reserves a row with its deterministic name", async () => {
    const prisma = { providerWebhook: { create: jest.fn().mockResolvedValue({ id: 42 }), update: jest.fn().mockResolvedValue({ id: 42, name: "n-42" }) } };
    const repo = new WebhookRegistryRepository(prisma as never);
    await repo.reserveRow({ chainId: CHAIN, kind: "ACCOUNT_LOGS", shard: 0, url: "u", nameFor: (id) => `n-${id}` });
    expect(prisma.providerWebhook.update).toHaveBeenCalledWith({ where: { id: 42 }, data: { name: "n-42" } });
  });
});

describe("WebhookHealthService", () => {
  const OLD_REACHABLE = webhookPath.reachable;
  afterEach(() => setWebhookPathReachable(OLD_REACHABLE));

  function build(env: Record<string, string | undefined> = MANAGED_ENV, accounts: FakeAccount[] = accountList(3)) {
    const registry = fakeRegistry(accounts);
    const refresher = { refresh: jest.fn().mockResolvedValue({ refreshed: 1, failed: 0 }) };
    const indexer = { catchUp: jest.fn().mockResolvedValue([]) };
    const health = withEnv({ ...env, WEBHOOK_FULL_RECONCILE_PER_SECOND: "1000" }, () => new WebhookHealthService(registry as never, refresher as never, indexer as never));
    health.sleep = async () => undefined;
    return { health, registry, refresher, indexer };
  }
  const answer = (status: number) => jest.fn().mockResolvedValue({ status });

  it("marks the path unreachable when the public URL does not answer, and tells the indexer to poll fast", async () => {
    const { health } = build();
    setWebhookPathReachable(true);
    health.fetchImpl = jest.fn().mockRejectedValue(new TypeError("fetch failed")) as never;
    await expect(health.probe()).resolves.toBe(false);
    expect(webhookPath.reachable).toBe(false);
    expect(health.status().lastProbe).toMatchObject({ ok: false, error: "unreachable" });
    health.fetchImpl = answer(502) as never;
    await expect(health.probe()).resolves.toBe(false);
    expect(health.status().lastProbe).toMatchObject({ ok: false, error: "health answered 502" });
  });

  it("when the URL answers again it refreshes every account and runs a catch-up (deliveries were lost meanwhile)", async () => {
    const { health, refresher, indexer } = build();
    setWebhookPathReachable(false);
    health.fetchImpl = answer(200) as never;
    await expect(health.probe()).resolves.toBe(true);
    expect(webhookPath.reachable).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(indexer.catchUp).toHaveBeenCalledTimes(1);
    expect(refresher.refresh).toHaveBeenCalledTimes(3);
  });

  it("does not trigger a refresh while it simply stays reachable", async () => {
    const { health, refresher, indexer } = build();
    setWebhookPathReachable(true);
    health.fetchImpl = answer(200) as never;
    await health.probe();
    await health.probe();
    expect(refresher.refresh).not.toHaveBeenCalled();
    expect(indexer.catchUp).not.toHaveBeenCalled();
  });

  it("a probe never throws and never overlaps itself", async () => {
    const { health } = build();
    let release!: () => void;
    health.fetchImpl = jest.fn().mockImplementation(() => new Promise((resolve) => { release = () => resolve({ status: 200 }); })) as never;
    const first = health.probe();
    const second = await health.probe();
    expect(typeof second).toBe("boolean");
    release();
    await first;
    expect((health.fetchImpl as jest.Mock)).toHaveBeenCalledTimes(1);
  });

  it("refreshes every account one by one, in id order, and records a report", async () => {
    const { health, refresher } = build();
    const report = await health.fullReconcile("test");
    expect(report).toMatchObject({ reason: "test", accounts: 3, failed: 0, truncated: false });
    expect(refresher.refresh.mock.calls.map((c) => c[1][0])).toEqual([addr(1), addr(2), addr(3)]);
    expect(health.status().lastFullReconcile).toMatchObject({ accounts: 3 });
  });

  it("stops at the configured cap and says so", async () => {
    const { health, refresher } = build({ ...MANAGED_ENV, WEBHOOK_FULL_RECONCILE_MAX_ACCOUNTS: "2" });
    const report = await health.fullReconcile("cap");
    expect(refresher.refresh).toHaveBeenCalledTimes(2);
    expect(report).toMatchObject({ accounts: 2, truncated: true });
  });

  it("counts failures and keeps going", async () => {
    const { health, refresher } = build();
    refresher.refresh.mockResolvedValueOnce({ refreshed: 0, failed: 1 }).mockResolvedValue({ refreshed: 1, failed: 0 });
    await expect(health.fullReconcile("x")).resolves.toMatchObject({ accounts: 3, failed: 1 });
  });

  it("does not start a second full refresh while one is running", async () => {
    const { health, refresher } = build();
    let unblock!: () => void;
    refresher.refresh.mockImplementationOnce(() => new Promise((resolve) => { unblock = () => resolve({ refreshed: 1, failed: 0 }); }));
    const first = health.fullReconcile("a");
    await new Promise((resolve) => setImmediate(resolve));
    await health.fullReconcile("b");
    unblock();
    await first;
    expect(refresher.refresh).toHaveBeenCalledTimes(3);
  });

  it("at startup, a long heartbeat gap means deliveries were lost, so every account is refreshed", async () => {
    const { health, registry, refresher } = build();
    registry.beat.mockResolvedValue(new Date(Date.now() - 10 * 60_000));
    await (health as unknown as { startup(): Promise<void> }).startup();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(refresher.refresh).toHaveBeenCalledTimes(3);
  });

  it("at startup, a short gap or a first start refreshes nothing", async () => {
    const { health, registry, refresher } = build();
    registry.beat.mockResolvedValueOnce(new Date(Date.now() - 5_000)).mockResolvedValueOnce(null);
    await (health as unknown as { startup(): Promise<void> }).startup();
    await (health as unknown as { startup(): Promise<void> }).startup();
    await new Promise((resolve) => setImmediate(resolve));
    expect(refresher.refresh).not.toHaveBeenCalled();
  });

  it("a heartbeat failure is logged, never thrown", async () => {
    const { health, registry } = build();
    registry.beat.mockRejectedValue(new Error("db down"));
    await expect(health.beat()).resolves.toBeUndefined();
  });
});

describe("IndexerService poll rhythm with webhooks", () => {
  const OLD = webhookPath.reachable;
  afterEach(() => setWebhookPathReachable(OLD));
  function build(env: Record<string, string | undefined>) {
    const service = withEnv(env, () => new IndexerService({} as never));
    const poll = jest.spyOn(service, "pollOnce").mockResolvedValue({} as never);
    return { service, poll, tick: () => (service as unknown as { tick(): void }).tick() };
  }
  const ENV = { ...MANAGED_ENV, USEROP_INDEXER_POLL_INTERVAL_MS: "30000", USEROP_INDEXER_BACKUP_POLL_INTERVAL_MS: "120000" };

  it("polls on the slow backup interval while webhooks are reachable", () => {
    const { service, poll, tick } = build(ENV);
    setWebhookPathReachable(true);
    (service as unknown as { lastPollAt: number }).lastPollAt = Date.now() - 30_000;
    tick();
    expect(poll).not.toHaveBeenCalled();
    (service as unknown as { lastPollAt: number }).lastPollAt = Date.now() - 121_000;
    tick();
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it("goes back to the fast interval while the webhook URL is unreachable", () => {
    const { service, poll, tick } = build(ENV);
    setWebhookPathReachable(false);
    (service as unknown as { lastPollAt: number }).lastPollAt = Date.now() - 31_000;
    tick();
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it("without webhooks it always polls on the fast interval", () => {
    const { poll, tick } = build({ ...ENV, ALCHEMY_WEBHOOK_ENABLED: undefined });
    setWebhookPathReachable(true);
    tick();
    expect(poll).toHaveBeenCalledTimes(1);
  });
});

describe("WebhookManagerService: new accounts are subscribed at once", () => {
  const start = (manager: WebhookManagerService) => withEnv({ PROCESS_ROLE: undefined }, () => manager.onModuleInit());

  afterEach(() => setNewAccountsSubscribeFirst(false));

  it("subscribes a newly registered account on wake, then reads it once (no timer, no double read)", async () => {
    const { manager, client, refresher } = buildManager(accountList(1));
    start(manager);
    try {
      expect(newAccountsSubscribeFirst()).toBe(true);
      announceAccountCreated({ address: addr(1), chainId: CHAIN });
      await manager.runWake();
      expect(client.createAddressActivity).toHaveBeenCalledTimes(1);
      expect(client.createAddressActivity.mock.calls[0][0].addresses).toEqual([addr(1)]);
      // Subscribed first, read second, and only once.
      expect(refresher.refresh).toHaveBeenCalledTimes(1);
      expect(refresher.refresh).toHaveBeenCalledWith(CHAIN, [addr(1)]);
      const lastProviderCall = Math.max(...[client.createAddressActivity, client.createGraphql].map((m) => Math.max(...m.mock.invocationCallOrder)));
      expect(refresher.refresh.mock.invocationCallOrder[0]).toBeGreaterThan(lastProviderCall);
    } finally {
      manager.onModuleDestroy();
    }
    expect(newAccountsSubscribeFirst()).toBe(false);
  });

  it("merges accounts registered close together into one pass", async () => {
    const { manager, refresher } = buildManager(accountList(3));
    const reconcile = jest.spyOn(manager, "reconcile");
    start(manager);
    try {
      for (const n of [1, 2, 3]) announceAccountCreated({ address: addr(n), chainId: CHAIN });
      await manager.runWake();
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(refresher.refresh).toHaveBeenCalledTimes(1);
      expect(refresher.refresh.mock.calls[0][1]).toEqual([addr(1), addr(2), addr(3)]);
    } finally {
      manager.onModuleDestroy();
    }
  });

  it("still reads a new account when it could not be subscribed, so the wallet never waits on the provider", async () => {
    const { manager, refresher } = buildManager(accountList(1));
    jest.spyOn(manager, "reconcile").mockResolvedValue({ chains: 1, subscribed: 0, created: 0, replaced: 0, failures: 3, skipped: 0 });
    start(manager);
    try {
      announceAccountCreated({ address: addr(1), chainId: CHAIN });
      await manager.runWake();
      expect(refresher.refresh).toHaveBeenCalledWith(CHAIN, [addr(1)]);
    } finally {
      manager.onModuleDestroy();
    }
  });

  it("does not take over the first read when webhooks are not managed (the scheduler reads at once)", () => {
    const { manager } = buildManager(accountList(1), { ...MANAGED_ENV, ALCHEMY_AUTH_TOKEN: "" });
    start(manager);
    try {
      expect(newAccountsSubscribeFirst()).toBe(false);
    } finally {
      manager.onModuleDestroy();
    }
  });
});
