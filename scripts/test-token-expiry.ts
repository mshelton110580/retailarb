// Test for src/lib/ebay/token-expiry.ts — tokenNeedsRefresh()
// Run: npx ts-node --transpile-only scripts/test-token-expiry.ts
//
// A stored access token must be refreshed while it still has less than
// TOKEN_REFRESH_MARGIN_MS left, not only once it has expired: callers hold the
// token for a whole sync run (the returns sync takes ~3 minutes), so a token
// that is valid at the start of a run can expire in the middle of it.

import { tokenNeedsRefresh, TOKEN_REFRESH_MARGIN_MS } from "../src/lib/ebay/token-expiry";

let failed = 0;
function check(name: string, actual: boolean, expected: boolean) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}` + (ok ? "" : ` — expected ${expected}, got ${actual}`));
}

const now = new Date("2026-12-09T17:00:00Z");
const inMs = (ms: number) => new Date(now.getTime() + ms);

check("margin is at least 5 minutes", TOKEN_REFRESH_MARGIN_MS >= 5 * 60_000, true);
check("already expired token needs refresh", tokenNeedsRefresh(inMs(-1000), now), true);
check("token expiring exactly now needs refresh", tokenNeedsRefresh(inMs(0), now), true);
// The production failure: run starts at 17:00:00, token expires seconds later.
check("token expiring 5s into the run needs refresh", tokenNeedsRefresh(inMs(5_000), now), true);
check("token expiring just inside the margin needs refresh", tokenNeedsRefresh(inMs(TOKEN_REFRESH_MARGIN_MS - 1), now), true);
check("token expiring exactly at the margin is reused", tokenNeedsRefresh(inMs(TOKEN_REFRESH_MARGIN_MS), now), false);
check("fresh 2h token is reused", tokenNeedsRefresh(inMs(2 * 60 * 60_000), now), false);

if (failed > 0) {
  console.error(`\n${failed} test(s) failed`);
  process.exit(1);
}
console.log("\nAll tests passed");
