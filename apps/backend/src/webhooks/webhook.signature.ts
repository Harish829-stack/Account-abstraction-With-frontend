import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Alchemy signs the exact raw request body: hex HMAC-SHA256 with the per-webhook signing key, sent in
 * `X-Alchemy-Signature`. It must be checked against the raw bytes, never a re-serialised JSON body.
 */
export function verifyAlchemySignature(rawBody: Buffer | string, signature: string | undefined, signingKeys: string[]): boolean {
  if (!signature || signingKeys.length === 0) return false;
  const provided = signature.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(provided)) return false;
  const providedBytes = Buffer.from(provided, "hex");
  const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;

  // Check every key without short-circuiting so timing does not reveal which one matched.
  let valid = false;
  for (const key of signingKeys) {
    const expected = createHmac("sha256", key).update(body).digest();
    if (expected.length === providedBytes.length && timingSafeEqual(expected, providedBytes)) valid = true;
  }
  return valid;
}

/**
 * Like verifyAlchemySignature, but says WHICH webhook's key signed the body. Every key is still checked (no early
 * exit), so timing does not reveal the match. Returns null when no key matches.
 */
export function matchAlchemySigningKey(rawBody: Buffer | string, signature: string | undefined, keysByWebhookId: Record<string, string>): string | null {
  if (!signature) return null;
  const provided = signature.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(provided)) return null;
  const providedBytes = Buffer.from(provided, "hex");
  const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  let matched: string | null = null;
  for (const [webhookId, key] of Object.entries(keysByWebhookId)) {
    const expected = createHmac("sha256", key).update(body).digest();
    if (timingSafeEqual(expected, providedBytes) && matched === null) matched = webhookId;
  }
  return matched;
}
