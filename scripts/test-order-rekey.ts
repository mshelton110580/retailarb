// Test for src/lib/order-rekey.ts — planOrderRekey() and lineItemKey()
// Run: npx ts-node --transpile-only -O '{"module":"commonjs","moduleResolution":"node"}' scripts/test-order-rekey.ts
//
// eBay returns an unpaid purchase (auction win, accepted offer) under a
// pre-payment order id ("<itemId>-<transactionId>", sometimes then an
// "NN-NN-NNNNNNNN" id) and re-issues it under a new id once paid. The stable
// identity is the line item. planOrderRekey decides, for one incoming order,
// whether an existing unpaid row should be renamed to the incoming id instead
// of a second row being inserted.

import { planOrderRekey, lineItemKey, RekeyCandidate } from "../src/lib/order-rekey";

let failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}` + (ok ? "" : ` — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`));
}

const L1 = "820399007471-10091050746307";
const L2 = "336922649512-10085955823401";
const cand = (orderId: string, orderStatus: string, day: number, lineItemIds: string[]): RekeyCandidate =>
  ({ orderId, orderStatus, purchaseDate: new Date(Date.UTC(2026, 11, day)), lineItemIds });

// --- lineItemKey
check("key prefers eBay OrderLineItemID", lineItemKey({ orderLineItemId: L1, itemId: "1", transactionId: "2" }), L1);
check("key falls back to itemId-transactionId", lineItemKey({ orderLineItemId: null, itemId: "820399007471", transactionId: "10091050746307" }), L1);
check("no key without a transaction id", lineItemKey({ orderLineItemId: null, itemId: "820399007471", transactionId: null }), null);
check("no key for transaction id 0 (not unique per purchase)", lineItemKey({ orderLineItemId: "820399007471-0", itemId: "820399007471", transactionId: "0" }), null);

// --- planOrderRekey
check("incoming id already stored: normal upsert",
  planOrderRekey({ incomingOrderId: "12-15526-53287", incomingStatus: "Completed", incomingExists: true, incomingLineItemIds: [L1], candidates: [cand(L1, "Active", 5, [L1])] }),
  { action: "none" });

check("no existing row shares the line item: normal insert",
  planOrderRekey({ incomingOrderId: "12-15526-53287", incomingStatus: "Completed", incomingExists: false, incomingLineItemIds: [L1], candidates: [] }),
  { action: "none" });

check("paid order arrives, unpaid row exists: rename it",
  planOrderRekey({ incomingOrderId: "12-15526-53287", incomingStatus: "Completed", incomingExists: false, incomingLineItemIds: [L1], candidates: [cand(L1, "Active", 5, [L1])] }),
  { action: "rekey", from: L1, supersede: [] });

check("in-between unpaid id arrives, unpaid row exists: rename it",
  planOrderRekey({ incomingOrderId: "25-15-49743692", incomingStatus: "Active", incomingExists: false, incomingLineItemIds: [L1], candidates: [cand(L1, "Active", 5, [L1])] }),
  { action: "rekey", from: L1, supersede: [] });

check("two stale unpaid rows for one line item: rename oldest, tombstone the other",
  planOrderRekey({ incomingOrderId: "12-15526-53287", incomingStatus: "Completed", incomingExists: false, incomingLineItemIds: [L1],
    candidates: [cand("25-15-49743692", "Active", 6, [L1]), cand(L1, "Active", 5, [L1])] }),
  { action: "rekey", from: L1, supersede: ["25-15-49743692"] });

check("combined checkout of two unpaid purchases: rename oldest, tombstone the other",
  planOrderRekey({ incomingOrderId: "12-15526-53287", incomingStatus: "Completed", incomingExists: false, incomingLineItemIds: [L1, L2],
    candidates: [cand(L1, "Active", 5, [L1]), cand(L2, "Active", 4, [L2])] }),
  { action: "rekey", from: L2, supersede: [L1] });

check("unpaid row also holds a line item the incoming order lacks: leave alone",
  planOrderRekey({ incomingOrderId: "12-15526-53287", incomingStatus: "Completed", incomingExists: false, incomingLineItemIds: [L1], candidates: [cand("x", "Active", 5, [L1, L2])] }),
  { action: "none", reason: "ambiguous" });

check("never rename a paid order",
  planOrderRekey({ incomingOrderId: "12-15526-53287", incomingStatus: "Completed", incomingExists: false, incomingLineItemIds: [L1], candidates: [cand("13-11111-22222", "Completed", 5, [L1])] }),
  { action: "none", reason: "ambiguous" });

check("stale unpaid id reappears after the paid order is stored: do not recreate it",
  planOrderRekey({ incomingOrderId: L1, incomingStatus: "Active", incomingExists: false, incomingLineItemIds: [L1], candidates: [cand("12-15526-53287", "Completed", 6, [L1])] }),
  { action: "skip_stale", paidOrderId: "12-15526-53287" });

check("incoming order with no usable line item key: normal insert",
  planOrderRekey({ incomingOrderId: "12-15526-53287", incomingStatus: "Completed", incomingExists: false, incomingLineItemIds: [], candidates: [] }),
  { action: "none" });

if (failed > 0) {
  console.error(`\n${failed} test(s) failed`);
  process.exit(1);
}
console.log("\nAll tests passed");
