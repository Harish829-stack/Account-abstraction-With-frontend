import { createCipheriv, createDecipheriv, createECDH, randomBytes } from "node:crypto";
import { SigningKey, Wallet, getBytes, hexlify, keccak256, recoverAddress, toUtf8Bytes } from "ethers";
import * as ss from "@aa/smart-sessions";
import { AgentKeysService, type KmsAdapter, kmsSignatureToEthers, publicKeyFromSpki } from "../src/agents/agent-keys.service";

/** DER-encode (r, s) like KMS does. */
function der(r: bigint, s: bigint): Buffer {
  const int = (v: bigint) => { let b = Buffer.from(v.toString(16).padStart(64, "0"), "hex"); while (b.length > 1 && b[0] === 0 && b[1] < 0x80) b = b.subarray(1); if (b[0] >= 0x80) b = Buffer.concat([Buffer.from([0]), b]); return Buffer.concat([Buffer.from([0x02, b.length]), b]); };
  const body = Buffer.concat([int(r), int(s)]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}
const SPKI_PREFIX = Buffer.from("3056301006072a8648ce3d020106052b8104000a034200", "hex");

/** In-memory KMS: a master key for data keys (with encryption context) and secp256k1 keys that never leave it. */
function fakeKms(): KmsAdapter & { calls: string[] } {
  const master = randomBytes(32);
  const signingKeys = new Map<string, SigningKey>();
  const calls: string[] = [];
  const ctx = (c: Record<string, string>) => Buffer.from(JSON.stringify(Object.entries(c).sort()));
  return {
    calls,
    async generateDataKey(context) {
      calls.push("GenerateDataKey");
      const plaintext = randomBytes(32); const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", master, iv); c.setAAD(ctx(context));
      const body = Buffer.concat([c.update(plaintext), c.final()]);
      return { plaintext, ciphertext: Buffer.concat([iv, c.getAuthTag(), body]), keyId: "test-key" };
    },
    async decrypt(blob, context) {
      calls.push("Decrypt");
      const d = createDecipheriv("aes-256-gcm", master, blob.subarray(0, 12)); d.setAAD(ctx(context)); d.setAuthTag(blob.subarray(12, 28));
      return Buffer.concat([d.update(blob.subarray(28)), d.final()]);
    },
    async createSigningKey() {
      calls.push("CreateKey");
      const ecdh = createECDH("secp256k1"); ecdh.generateKeys();
      const keyId = `arn:aws:kms:eu-west-1:000000000000:key/${randomBytes(4).toString("hex")}`;
      signingKeys.set(keyId, new SigningKey(hexlify(ecdh.getPrivateKey())));
      return { keyId, publicKeyDer: Buffer.concat([SPKI_PREFIX, ecdh.getPublicKey()]) };
    },
    async signDigest(keyId, digest) {
      calls.push("Sign");
      const sig = signingKeys.get(keyId)!.sign(hexlify(digest));
      // KMS may return either s; return the high-s form half the time to exercise normalisation.
      const n = BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141");
      const s = BigInt(sig.s);
      return der(BigInt(sig.r), digest[0] % 2 === 0 ? n - s : s);
    }
  };
}

describe("agent key custody with KMS", () => {
  const env = { ...process.env };
  afterEach(() => { process.env = { ...env }; });
  const ACCOUNT = "0x00000000000000000000000000000000000000a1";
  const digest = keccak256(toUtf8Bytes("user op"));

  it("envelope: one data key per agent, bound to account and chain; plaintext key never stored", async () => {
    process.env.AGENT_KEY_PROVIDER = "aws-kms-envelope";
    const kms = fakeKms();
    const keys = new AgentKeysService(kms);
    const created = await keys.createKey(ACCOUNT, 84532);
    expect(created.encryptedKey).toMatch(/^v2:kms:/);
    const signer = await keys.signerFor(created.encryptedKey, ACCOUNT, 84532, created.agentAddress);
    expect(signer.address).toBe(created.agentAddress);
    expect(created.encryptedKey).not.toContain((signer as Wallet).privateKey.slice(2));
    const sig = await ss.signUserOpHashForSession(digest as `0x${string}`, signer as Wallet);
    expect(recoverAddress(digest, sig)).toBe(created.agentAddress);
    await expect(keys.signerFor(created.encryptedKey, "0x00000000000000000000000000000000000000b2", 84532, created.agentAddress)).rejects.toThrow();
    await expect(keys.signerFor(created.encryptedKey, ACCOUNT, 1, created.agentAddress)).rejects.toThrow();
    // One data key generated; every unlock (including the two refused ones) asks KMS, which checks the context.
    expect(kms.calls).toEqual(["GenerateDataKey", "Decrypt", "Decrypt", "Decrypt"]);
  });

  it("kms-sign: the key lives in KMS; signatures are low-s and recover to the agent", async () => {
    process.env.AGENT_KEY_PROVIDER = "aws-kms-sign";
    const kms = fakeKms();
    const keys = new AgentKeysService(kms);
    const created = await keys.createKey(ACCOUNT, 84532);
    expect(created.encryptedKey).toMatch(/^v3:kms-sign:arn:aws:kms:/);
    const signer = await keys.signerFor(created.encryptedKey, ACCOUNT, 84532, created.agentAddress);
    for (const d of [digest, keccak256(toUtf8Bytes("another op")), keccak256(toUtf8Bytes("third"))]) {
      const sig = await ss.signUserOpHashForSession(d as `0x${string}`, signer as { signDigest(h: string): Promise<`0x${string}`> });
      expect(recoverAddress(d, sig)).toBe(created.agentAddress);
      expect(BigInt(`0x${sig.slice(66, 130)}`) <= BigInt("0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0")).toBe(true);
    }
    await expect(keys.signerFor(created.encryptedKey, ACCOUNT, 84532, Wallet.createRandom().address)).rejects.toThrow();
  });

  it("v1 local keys stay readable after switching provider", async () => {
    process.env.AGENT_KEY_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    const keys = new AgentKeysService(fakeKms());
    const local = keys.generate(ACCOUNT, 84532);
    process.env.AGENT_KEY_PROVIDER = "aws-kms-sign";
    expect((await keys.signerFor(local.encryptedKey, ACCOUNT, 84532, local.agentAddress)).address).toBe(local.agentAddress);
  });

  it("parses KMS public keys and rejects signatures from another key", () => {
    const wallet = Wallet.createRandom();
    const uncompressed = Buffer.from(getBytes(wallet.signingKey.publicKey));
    expect(publicKeyFromSpki(Buffer.concat([SPKI_PREFIX, uncompressed]))).toBe(wallet.signingKey.publicKey);
    const other = Wallet.createRandom().signingKey.sign(digest);
    expect(() => kmsSignatureToEthers(der(BigInt(other.r), BigInt(other.s)), digest, wallet.address)).toThrow(/does not recover/);
  });
});
