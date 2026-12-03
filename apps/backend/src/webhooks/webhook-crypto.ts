import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Signing keys authenticate deliveries, so they are encrypted at rest (AES-256-GCM). The additional data binds a
 * ciphertext to the row it belongs to: copying one webhook's encrypted key onto another row makes decryption fail
 * instead of silently making the wrong key valid.
 */
const VERSION = "v1";

export function sealSecret(key: Buffer, plaintext: string, aad: string): string {
  if (key.length !== 32) throw new Error("Encryption key must be 32 bytes");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [VERSION, iv.toString("base64"), cipher.getAuthTag().toString("base64"), ciphertext.toString("base64")].join(".");
}

export function openSecret(key: Buffer, sealed: string, aad: string): string {
  const parts = sealed.split(".");
  if (key.length !== 32 || parts.length !== 4 || parts[0] !== VERSION) throw new Error("Unreadable sealed secret");
  const iv = Buffer.from(parts[1], "base64");
  const tag = Buffer.from(parts[2], "base64");
  if (iv.length !== 12 || tag.length !== 16) throw new Error("Unreadable sealed secret");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(Buffer.from(parts[3], "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Sealed secret failed authentication");
  }
}
