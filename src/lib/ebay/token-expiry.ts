// Callers fetch a token once and hold it for a whole sync run (the returns
// sync takes ~3 minutes), so a token must be refreshed while it still has
// comfortably more life left than the longest run — not only once expired.
export const TOKEN_REFRESH_MARGIN_MS = 10 * 60 * 1000;

export function tokenNeedsRefresh(tokenExpiry: Date, now: Date = new Date()): boolean {
  return tokenExpiry.getTime() - now.getTime() < TOKEN_REFRESH_MARGIN_MS;
}
