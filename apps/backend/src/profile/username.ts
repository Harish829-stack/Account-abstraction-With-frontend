/**
 * Username rules. ASCII only on purpose: lookalike characters (Cyrillic "а", zero-width marks) would let one user
 * impersonate another. The name is a display label; it is never used for authentication or to resolve recipients.
 */
export const USERNAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{2,19}$/;

/** Names that look official. Compared against the lowercase key. */
export const RESERVED_USERNAMES: ReadonlySet<string> = new Set([
  "admin", "administrator", "root", "system", "support", "help", "security", "staff", "moderator", "mod",
  "official", "team", "owner", "operator", "bot", "null", "undefined", "anonymous",
  "nexus", "paymaster", "bundler", "entrypoint", "wallet", "agent", "agents", "sessionkey", "walletcopilot"
]);

export type UsernameCheck =
  | { ok: true; username: string; key: string }
  | { ok: false; reason: "invalid" | "reserved"; message: string };

export function usernameKey(username: string): string {
  return username.toLowerCase();
}

export function checkUsername(value: unknown): UsernameCheck {
  if (typeof value !== "string" || !USERNAME_PATTERN.test(value)) {
    return {
      ok: false,
      reason: "invalid",
      message: "Username must be 3-20 characters: letters, digits or underscore, starting with a letter"
    };
  }
  const key = usernameKey(value);
  if (RESERVED_USERNAMES.has(key)) return { ok: false, reason: "reserved", message: "That username is reserved" };
  return { ok: true, username: value, key };
}
