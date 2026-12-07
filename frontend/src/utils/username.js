// Client-side username check. The backend is the authority (it also enforces the reserved list and uniqueness);
// this only gives instant feedback and saves a request on obviously bad input. Keep the pattern in sync with
// apps/backend/src/profile/username.ts.
export const USERNAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{2,19}$/;
export const USERNAME_HINT = '3-20 characters: letters, digits or underscore, starting with a letter';

/** Returns an error message, or '' when the format is acceptable. */
export function usernameFormatError(value) {
  if (typeof value !== 'string' || !value) return '';
  return USERNAME_PATTERN.test(value) ? '' : USERNAME_HINT;
}

/** What the dashboard shows for a wallet: the username when set, else the shortened address. */
export function displayName(username, fallback) {
  return username || fallback;
}
