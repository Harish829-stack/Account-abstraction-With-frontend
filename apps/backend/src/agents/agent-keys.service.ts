import { Inject, Injectable, Logger, Optional, ServiceUnavailableException } from "@nestjs/common";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { Signature, Wallet, computeAddress, getBytes, hexlify, recoverAddress, toBeHex, zeroPadValue } from "ethers";

/** What the signer needs: the agent address and a raw-digest signer (no EIP-191 prefix). */
export interface AgentDigestSigner {
  address: string;
  signDigest(digest: string): Promise<string>;
}

/**
 * Minimal KMS surface used here. The AWS implementation is below; tests inject an in-memory one.
 * Encryption context binds every data key to the chain + account it was made for.
 */
export interface KmsAdapter {
  generateDataKey(context: Record<string, string>): Promise<{ plaintext: Buffer; ciphertext: Buffer; keyId: string }>;
  decrypt(ciphertext: Buffer, context: Record<string, string>): Promise<Buffer>;
  createSigningKey(description: string, tags: Record<string, string>): Promise<{ keyId: string; publicKeyDer: Buffer }>;
  signDigest(keyId: string, digest: Buffer): Promise<Buffer>;
}

type Provider = "local" | "aws-kms-envelope" | "aws-kms-sign";
/** Optional DI token for a KmsAdapter (tests, or another cloud's KMS). */
export const KMS_ADAPTER = Symbol("KMS_ADAPTER");
const SECP256K1_N = BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141");

/**
 * Agent key custody. Stored formats (SessionKey.privateKey):
 *   v1:<iv>:<tag>:<ct>                        local AES-256-GCM under AGENT_KEY_ENCRYPTION_KEY (development)
 *   v2:kms:<wrappedDataKey>:<iv>:<tag>:<ct>   envelope encryption: a fresh KMS data key per agent, plaintext data key
 *                                             only in memory while signing (AWS KMS GenerateDataKey/Decrypt)
 *   v3:kms-sign:<keyId>:<address>             the agent key is a secp256k1 key inside KMS (HSM) and never leaves it;
 *                                             signatures come from KMS Sign over the userOpHash digest
 * AGENT_KEY_PROVIDER picks the format for new agents; every format stays readable.
 */
@Injectable()
export class AgentKeysService {
  private readonly logger = new Logger(AgentKeysService.name);
  private kmsAdapter?: KmsAdapter;

  constructor(@Optional() @Inject(KMS_ADAPTER) kms?: KmsAdapter) {
    this.kmsAdapter = kms;
  }

  private provider(): Provider {
    const configured = (process.env.AGENT_KEY_PROVIDER || "local") as Provider;
    if (!["local", "aws-kms-envelope", "aws-kms-sign"].includes(configured)) {
      throw new ServiceUnavailableException(`Unknown AGENT_KEY_PROVIDER ${configured}`);
    }
    if (configured === "local" && process.env.NODE_ENV === "production") {
      this.logger.warn("AGENT_KEY_PROVIDER=local in production: agent keys are protected by one environment key, not a KMS/HSM.");
    }
    return configured;
  }

  private kms(): KmsAdapter {
    if (!this.kmsAdapter) this.kmsAdapter = createAwsKmsAdapter();
    return this.kmsAdapter;
  }

  /** New agent key in the configured custody. Returns the address and the stored reference. */
  async createKey(account: string, chainId: number): Promise<{ agentAddress: string; encryptedKey: string }> {
    const provider = this.provider();
    if (provider === "local") return this.generate(account, chainId);
    if (provider === "aws-kms-envelope") {
      const wallet = Wallet.createRandom();
      const dataKey = await this.kms().generateDataKey(this.kmsContext(account, chainId));
      try {
        const sealed = seal(dataKey.plaintext, wallet.privateKey, this.context(account, chainId, wallet.address));
        return { agentAddress: wallet.address, encryptedKey: ["v2", "kms", dataKey.ciphertext.toString("base64"), sealed].join(":") };
      } finally { dataKey.plaintext.fill(0); }
    }
    const { keyId, publicKeyDer } = await this.kms().createSigningKey(`agent key for ${account} on ${chainId}`, { account: account.toLowerCase(), chainId: String(chainId) });
    const agentAddress = computeAddress(publicKeyFromSpki(publicKeyDer));
    return { agentAddress, encryptedKey: ["v3", "kms-sign", keyId, agentAddress].join(":") };
  }

  /** A digest signer for a stored key, after checking it belongs to this account, chain and agent address. */
  async signerFor(stored: string, account: string, chainId: number, agent: string): Promise<Wallet | AgentDigestSigner> {
    try {
      if (stored.startsWith("v1:")) return this.unlock(stored, account, chainId, agent);
      if (stored.startsWith("v2:kms:")) {
        const [, , wrapped, ...sealedParts] = stored.split(":");
        const dataKey = await this.kms().decrypt(Buffer.from(wrapped, "base64"), this.kmsContext(account, chainId));
        try {
          const privateKey = open(dataKey, sealedParts.join(":"), this.context(account, chainId, agent));
          const wallet = new Wallet(privateKey);
          if (wallet.address.toLowerCase() !== agent.toLowerCase()) throw new Error("Key mismatch");
          return wallet;
        } finally { dataKey.fill(0); }
      }
      if (stored.startsWith("v3:kms-sign:")) {
        const parts = stored.split(":");
        const address = parts[parts.length - 1];
        const keyId = parts.slice(2, -1).join(":"); // AWS key ARNs contain ':'
        if (address.toLowerCase() !== agent.toLowerCase()) throw new Error("Key mismatch");
        const kms = this.kms();
        return { address, signDigest: async (digest: string) => kmsSignatureToEthers(await kms.signDigest(keyId, Buffer.from(getBytes(digest))), digest, address) };
      }
      throw new Error("Unsupported key format");
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException("Agent key is unavailable; revoke and recreate the agent");
    }
  }

  // ---- v1 local format (kept for development and existing rows) ----

  private encryptionKey(): Buffer {
    const configured = process.env.AGENT_KEY_ENCRYPTION_KEY || "";
    const key = Buffer.from(configured, "base64");
    if (key.length !== 32 || key.toString("base64") !== configured) {
      throw new ServiceUnavailableException("Agent key encryption is not configured");
    }
    return key;
  }

  private context(account: string, chainId: number, agent: string): Buffer {
    return Buffer.from(`${chainId}:${account.toLowerCase()}:${agent.toLowerCase()}`);
  }

  private kmsContext(account: string, chainId: number): Record<string, string> {
    return { purpose: "aa-agent-key", chainId: String(chainId), account: account.toLowerCase() };
  }

  generate(account: string, chainId: number): { agentAddress: string; encryptedKey: string } {
    const wallet = Wallet.createRandom();
    return { agentAddress: wallet.address, encryptedKey: `v1:${seal(this.encryptionKey(), wallet.privateKey, this.context(account, chainId, wallet.address))}` };
  }

  unlock(encrypted: string, account: string, chainId: number, agent: string): Wallet {
    const key = this.encryptionKey();
    try {
      const [version, ...rest] = encrypted.split(":");
      if (version !== "v1" || rest.length !== 3) throw new Error("Unsupported key format");
      const wallet = new Wallet(open(key, rest.join(":"), this.context(account, chainId, agent)));
      if (wallet.address.toLowerCase() !== agent.toLowerCase()) throw new Error("Key mismatch");
      return wallet;
    } catch {
      throw new ServiceUnavailableException("Agent key is unavailable; revoke and recreate the agent");
    }
  }
}

/** AES-256-GCM with AAD: "<iv>:<tag>:<ciphertext>" (base64 parts). */
function seal(key: Buffer, plaintext: string, aad: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), ciphertext.toString("base64")].join(":");
}

function open(key: Buffer, sealed: string, aad: Buffer): string {
  const [iv, tag, ciphertext, extra] = sealed.split(":");
  if (!iv || !tag || !ciphertext || extra !== undefined) throw new Error("Unsupported key format");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]);
  try { return plaintext.toString("utf8"); } finally { plaintext.fill(0); }
}

/** Uncompressed secp256k1 public key (0x04||X||Y) from a DER SubjectPublicKeyInfo. */
export function publicKeyFromSpki(der: Buffer): string {
  const point = der.subarray(der.length - 65);
  if (point.length !== 65 || point[0] !== 0x04) throw new Error("Not an uncompressed secp256k1 public key");
  return hexlify(point);
}

/** KMS returns DER ECDSA (r, s): make s low (EIP-2) and find the recovery id that yields the agent address. */
export function kmsSignatureToEthers(der: Buffer, digest: string, address: string): string {
  if (der[0] !== 0x30) throw new Error("Invalid DER signature");
  let offset = 2;
  const readInt = () => {
    if (der[offset] !== 0x02) throw new Error("Invalid DER integer");
    const length = der[offset + 1];
    const value = BigInt(hexlify(der.subarray(offset + 2, offset + 2 + length)));
    offset += 2 + length;
    return value;
  };
  const r = readInt();
  let s = readInt();
  if (s > SECP256K1_N / 2n) s = SECP256K1_N - s;
  for (const v of [27, 28]) {
    const signature = Signature.from({ r: zeroPadValue(toBeHex(r), 32), s: zeroPadValue(toBeHex(s), 32), v });
    if (recoverAddress(digest, signature).toLowerCase() === address.toLowerCase()) return signature.serialized;
  }
  throw new Error("KMS signature does not recover to the agent address");
}

/** AWS KMS via @aws-sdk/client-kms (loaded only when a KMS provider is configured). */
export function createAwsKmsAdapter(): KmsAdapter {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const sdk = require("@aws-sdk/client-kms");
  const client = new sdk.KMSClient({ region: process.env.AWS_REGION });
  const keyId = process.env.AGENT_KMS_KEY_ID || "";
  return {
    async generateDataKey(context) {
      if (!keyId) throw new ServiceUnavailableException("AGENT_KMS_KEY_ID is required for aws-kms-envelope");
      const out = await client.send(new sdk.GenerateDataKeyCommand({ KeyId: keyId, KeySpec: "AES_256", EncryptionContext: context }));
      return { plaintext: Buffer.from(out.Plaintext), ciphertext: Buffer.from(out.CiphertextBlob), keyId: out.KeyId };
    },
    async decrypt(ciphertext, context) {
      const out = await client.send(new sdk.DecryptCommand({ CiphertextBlob: ciphertext, EncryptionContext: context, KeyId: keyId || undefined }));
      return Buffer.from(out.Plaintext);
    },
    async createSigningKey(description, tags) {
      const created = await client.send(new sdk.CreateKeyCommand({
        KeySpec: "ECC_SECG_P256K1", KeyUsage: "SIGN_VERIFY", Description: description,
        Tags: Object.entries(tags).map(([TagKey, TagValue]) => ({ TagKey, TagValue }))
      }));
      const id = created.KeyMetadata.Arn || created.KeyMetadata.KeyId;
      const pub = await client.send(new sdk.GetPublicKeyCommand({ KeyId: id }));
      return { keyId: id, publicKeyDer: Buffer.from(pub.PublicKey) };
    },
    async signDigest(id, digest) {
      const out = await client.send(new sdk.SignCommand({ KeyId: id, Message: digest, MessageType: "DIGEST", SigningAlgorithm: "ECDSA_SHA_256" }));
      return Buffer.from(out.Signature);
    }
  };
}
