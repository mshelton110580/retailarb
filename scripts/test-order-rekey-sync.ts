// Integration test: the real order sync, fed scripted eBay responses, against
// the DEV database. Proves that an unpaid purchase whose eBay OrderID changes
// stays ONE order row through its whole life, with every child row following,
// and that scan lookup and return/INR lookup resolve to it.
// Uses synthetic item ids (999000000xxx) and deletes them before and after.
// Run from /opt/retailarb-dev:
//   TS_NODE_TRANSPILE_ONLY=1 TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' \
//     node --env-file=.env -r ts-node/register -r tsconfig-paths/register scripts/test-order-rekey-sync.ts
import { prisma } from "../src/lib/db";
import { syncOrders } from "../src/app/api/orders/sync/route";
import { resolveOrderId } from "../src/app/api/sync/returns/route";
import type { GetOrdersResult } from "../src/lib/ebay/trading";

type EbayOrder = GetOrdersResult["orders"][number];

let failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}` + (ok ? "" : ` — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`));
}

const ITEMS = ["999000000001", "999000000002", "999000000003", "999000000004"];
const TX = (item: string) => `9${item}`;
const LINE = (item: string) => `${item}-${TX(item)}`;
const A = ITEMS[0], B = ITEMS[1], C = ITEMS[2], D = ITEMS[3];
const IDS = {
  aComposite: LINE(A), aBetween: "99-99-90000001", aPaid: "99-99001-00001",
  bComposite: LINE(B), cComposite: LINE(C), bcPaid: "99-99001-00002",
  dPaid: "99-99001-00003",
};
const TRACKING = "TESTTRACK999000000001";

function ebayOrder(orderId: string, status: string, items: string[], opts: { created: string; shipping?: string; tracking?: string } ): EbayOrder {
  const shipping = opts.shipping ?? "0.00";
  const subtotal = (10 * items.length).toFixed(2);
  return {
    orderId, createdTime: opts.created, orderStatus: status,
    total: (parseFloat(subtotal) + parseFloat(shipping)).toFixed(2), subtotal, adjustmentAmount: "0.00",
    shippingCost: shipping, taxAmount: "0.00",
    shippingAddress: { city: "Testville", state: "UT", postalCode: "84000" },
    transactions: items.map(itemId => ({
      itemId, transactionId: TX(itemId), orderLineItemId: LINE(itemId), title: `Synthetic test item ${itemId}`,
      quantity: 1, transactionPrice: "10.00",
    })),
    shipments: opts.tracking ? [{ carrier: "FedEx", trackingNumber: opts.tracking, statusText: "In transit" }] : [],
    delivery: {},
    shippedTime: opts.tracking ? opts.created : undefined,
  };
}

async function cleanup() {
  const orders = await prisma.orders.findMany({ where: { order_items: { some: { item_id: { in: ITEMS } } } }, select: { order_id: true } });
  const orderIds = [...new Set([...orders.map(o => o.order_id), ...Object.values(IDS)])];
  await prisma.received_units.deleteMany({ where: { item_id: { in: ITEMS } } });
  await prisma.returns.deleteMany({ where: { ebay_return_id: "TEST-RETURN-999" } });
  await prisma.inr_cases.deleteMany({ where: { order_id: { in: orderIds } } });
  await prisma.tracking_numbers.deleteMany({ where: { shipment: { order_id: { in: orderIds } } } });
  await prisma.shipments.deleteMany({ where: { order_id: { in: orderIds } } });
  await prisma.order_items.deleteMany({ where: { item_id: { in: ITEMS } } });
  await prisma.orders.deleteMany({ where: { order_id: { in: orderIds } } });
  await prisma.audit_log.deleteMany({ where: { action: "order_rekeyed", entity_id: { in: orderIds } } });
  await prisma.listings.deleteMany({ where: { item_id: { in: ITEMS } } });
  await prisma.targets.deleteMany({ where: { item_id: { in: ITEMS } } });
}

async function liveOrdersFor(item: string) {
  const rows = await prisma.orders.findMany({
    where: { order_items: { some: { item_id: item } }, superseded_by_order_id: null },
    select: { order_id: true }, orderBy: { order_id: "asc" },
  });
  return rows.map(r => r.order_id);
}

async function main() {
  if (!/\/arbdesk_dev(\?|$)/.test(process.env.DATABASE_URL ?? "")) throw new Error("Refusing to run: DATABASE_URL is not arbdesk_dev");
  const account = await prisma.ebay_accounts.findFirstOrThrow({ select: { id: true } });
  const user = await prisma.users.findFirstOrThrow({ select: { id: true } });
  const totalBefore = await prisma.orders.count();
  await cleanup();

  // Listings with raw_json already set, so the sync does not queue enrichment for fake items.
  for (const item of ITEMS) {
    await prisma.targets.create({ data: { item_id: item, type: "BIN", lead_seconds: 5, created_by: "test", status: "PURCHASED", status_history: [] } });
    await prisma.listings.create({ data: { item_id: item, title: `Synthetic test item ${item}`, raw_json: { test: true } } });
  }

  let script: EbayOrder[] = [];
  const run = (orders: EbayOrder[]) => {
    script = orders;
    return syncOrders(account.id, {
      getValidAccessToken: (async () => ({ token: "test-token", account: {} })) as any,
      getOrders: (async () => ({ raw: null, orders: script })) as any,
    });
  };

  // ---- 1. Auction won / offer accepted, not yet paid
  await run([ebayOrder(IDS.aComposite, "Active", [A], { created: "2026-12-05T15:41:00.000Z" })]);
  check("1. unpaid purchase stored under the pre-payment id", await liveOrdersFor(A), [IDS.aComposite]);
  const ship1 = await prisma.shipments.findFirstOrThrow({ where: { order_id: IDS.aComposite } });

  // Attach one child of every kind to prove they follow the rename.
  const unit = await prisma.received_units.create({ data: {
    item_id: A, order_id: IDS.aComposite, order_item_id: `${IDS.aComposite}-${A}`, unit_index: 1,
    condition_status: "good", scanned_by_user_id: user.id } });
  const ret = await prisma.returns.create({ data: { order_id: IDS.aComposite, ebay_return_id: "TEST-RETURN-999" } as any });
  const inr = await prisma.inr_cases.create({ data: { order_id: IDS.aComposite } as any });

  // ---- 2. eBay moves it to an in-between id, still unpaid
  await run([ebayOrder(IDS.aBetween, "Active", [A], { created: "2026-12-05T22:56:00.000Z" })]);
  check("2. in-between id: still exactly one order", await liveOrdersFor(A), [IDS.aBetween]);
  check("2. pre-payment row is gone, not duplicated", await prisma.orders.count({ where: { order_id: IDS.aComposite } }), 0);

  // ---- 3. Paid: final id, real shipping cost, tracking
  await run([ebayOrder(IDS.aPaid, "Completed", [A], { created: "2026-12-06T23:57:00.000Z", shipping: "7.50", tracking: TRACKING })]);
  check("3. paid: still exactly one order, under the paid id", await liveOrdersFor(A), [IDS.aPaid]);
  check("3. no order rows left under earlier ids", await prisma.orders.count({ where: { order_id: { in: [IDS.aComposite, IDS.aBetween] } } }), 0);
  const paid = await prisma.orders.findUniqueOrThrow({ where: { order_id: IDS.aPaid }, include: { order_items: true, shipments: { include: { tracking_numbers: true } } } });
  check("3. status is Completed", paid.order_status, "Completed");
  check("3. order_url points at the paid id", paid.order_url, `https://order.ebay.com/ord/show?orderId=${IDS.aPaid}`);
  check("3. shipping cost captured at payment (was 0 while unpaid)", Number(paid.shipping_cost), 7.5);
  check("3. original_total captured at payment", Number(paid.original_total), 17.5);
  check("3. purchase_date matches the paid order", paid.purchase_date.toISOString(), "2026-12-06T23:57:00.000Z");
  check("3. exactly one line item, re-keyed", paid.order_items.map(i => i.id), [`${IDS.aPaid}-${A}`]);
  check("3. line item keeps its stable key", paid.order_items[0].order_line_item_id, LINE(A));
  check("3. exactly one shipment, the original row", paid.shipments.map(s => s.id), [ship1.id]);
  check("3. tracking attached to it", paid.shipments[0].tracking_numbers.map(t => t.tracking_number), [TRACKING]);
  check("3. shipment status left 'pending'", paid.shipments[0].derived_status !== "pending", true);
  check("3. expected units not doubled", paid.shipments[0].expected_units, 1);
  const unitAfter = await prisma.received_units.findUniqueOrThrow({ where: { id: unit.id } });
  check("3. received unit followed the order", [unitAfter.order_id, unitAfter.order_item_id], [IDS.aPaid, `${IDS.aPaid}-${A}`]);
  check("3. return followed the order", (await prisma.returns.findUniqueOrThrow({ where: { id: ret.id } })).order_id, IDS.aPaid);
  check("3. INR case followed the order", (await prisma.inr_cases.findUniqueOrThrow({ where: { id: inr.id } })).order_id, IDS.aPaid);
  const audits = await prisma.audit_log.findMany({ where: { action: "order_rekeyed", entity_id: { in: [IDS.aBetween, IDS.aPaid] } }, orderBy: { created_at: "asc" } });
  check("3. both renames are in the audit log", audits.map(a => (a.payload_json as any).from + " -> " + (a.payload_json as any).to), [`${IDS.aComposite} -> ${IDS.aBetween}`, `${IDS.aBetween} -> ${IDS.aPaid}`]);

  // ---- 4. Later syncs of the paid order: amounts are now frozen, nothing duplicates
  await run([ebayOrder(IDS.aPaid, "Completed", [A], { created: "2026-12-06T23:57:00.000Z", shipping: "0.00", tracking: TRACKING })]);
  const again = await prisma.orders.findUniqueOrThrow({ where: { order_id: IDS.aPaid }, include: { order_items: true, shipments: { include: { tracking_numbers: true } } } });
  check("4. repeat sync: checkout amounts stay frozen once paid", Number(again.shipping_cost), 7.5);
  check("4. repeat sync: no duplicate item / shipment / tracking", [again.order_items.length, again.shipments.length, again.shipments[0].tracking_numbers.length], [1, 1, 1]);

  // ---- 5. A stale pre-payment id shows up again: must not recreate the old row
  await run([ebayOrder(IDS.aComposite, "Active", [A], { created: "2026-12-05T15:41:00.000Z" })]);
  check("5. stale pre-payment id is not re-inserted", await liveOrdersFor(A), [IDS.aPaid]);
  check("5. and no hidden row either", await prisma.orders.count({ where: { order_id: IDS.aComposite } }), 0);

  // ---- 6. What the receiving scan does with the tracking number (same lookup as scan/route.ts)
  const scanMatches = await prisma.tracking_numbers.findMany({ where: { tracking_number: TRACKING }, include: { shipment: { include: { order: { include: { order_items: true } } } } } });
  check("6. scan: tracking resolves to exactly one shipment on the paid order", scanMatches.map(m => m.shipment.order_id), [IDS.aPaid]);
  check("6. scan: expected quantity from order items is 1", scanMatches[0].shipment.order.order_items.reduce((s, i) => s + i.qty, 0), 1);

  // ---- 7. Return / INR lookup
  check("7. return quoting the paid id resolves", await resolveOrderId(A, IDS.aPaid), IDS.aPaid);
  check("7. return quoting the pre-payment id resolves to the paid order", await resolveOrderId(null, IDS.aComposite), IDS.aPaid);
  check("7. INR case by item id resolves to the paid order", await resolveOrderId(A, null), IDS.aPaid);

  // ---- 8. Two unpaid purchases paid in one checkout
  await run([
    ebayOrder(IDS.bComposite, "Active", [B], { created: "2026-12-07T10:00:00.000Z" }),
    ebayOrder(IDS.cComposite, "Active", [C], { created: "2026-12-07T11:00:00.000Z" }),
  ]);
  await run([ebayOrder(IDS.bcPaid, "Completed", [B, C], { created: "2026-12-08T09:00:00.000Z", shipping: "5.00" })]);
  check("8. combined checkout: one live order for item B", await liveOrdersFor(B), [IDS.bcPaid]);
  check("8. combined checkout: one live order for item C", await liveOrdersFor(C), [IDS.bcPaid]);
  const bc = await prisma.orders.findUniqueOrThrow({ where: { order_id: IDS.bcPaid }, include: { order_items: true, shipments: true } });
  check("8. combined order holds both line items once", bc.order_items.map(i => i.item_id).sort(), [B, C]);
  check("8. combined order has one shipment expecting 2 units", [bc.shipments.length, bc.shipments[0].expected_units], [1, 2]);
  check("8. the leftover unpaid row is tombstoned against the paid order",
    (await prisma.orders.findUnique({ where: { order_id: IDS.cComposite }, select: { superseded_by_order_id: true } }))?.superseded_by_order_id, IDS.bcPaid);
  check("8. INR lookup for item C skips the tombstone", await resolveOrderId(C, null), IDS.bcPaid);

  // ---- 9. Ordinary Buy It Now purchase: first seen already paid, behaves as before
  await run([ebayOrder(IDS.dPaid, "Completed", [D], { created: "2026-12-08T12:00:00.000Z", shipping: "3.00" })]);
  check("9. normal purchase inserted as usual", await liveOrdersFor(D), [IDS.dPaid]);
  check("9. normal purchase writes no rename audit", await prisma.audit_log.count({ where: { action: "order_rekeyed", entity_id: IDS.dPaid } }), 0);

  await cleanup();
  check("cleanup: order count back to where it started", await prisma.orders.count(), totalBefore);
}

main()
  .catch(e => { failed++; console.error("ERROR:", e); })
  .finally(async () => {
    try { await cleanup(); } catch {}
    await prisma.$disconnect();
    if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
    console.log("\nAll checks passed");
    process.exit(0);
  });
