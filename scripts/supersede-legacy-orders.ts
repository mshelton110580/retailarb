// Tombstone stale pre-payment order rows by pointing them at their paid twin.
// NON-DESTRUCTIVE: writes orders.superseded_by_order_id on stale rows and (with
// --apply) repoints returns / INR cases that were attached to a stale row; nothing is deleted.
//
// eBay returns an unpaid purchase as "Active" under a pre-payment id
// ("<itemId>-<transactionId>", sometimes then "NN-NN-NNNNNNNN") and re-issues it
// under a new id once paid. Before the sync learned to rename the row
// (src/lib/order-rekey.ts) each id became its own order row. A row is stale when
// it is still Active and exactly one non-Active order holds the same line item
// (order_line_item_id) for every one of its items. Rows with zero or several
// such twins are never touched.
//
// Usage:
//   (no args)   dry-run: print every stale -> twin pair and every child row that would move; write nothing
//   --apply     write superseded_by_order_id markers and repoint returns / INR cases
//   --restore   null ALL superseded_by_order_id markers (child rows are not moved back; see audit_log "order_superseded")
import { prisma } from "../src/lib/db";

const UNPAID = "Active";

async function main() {
  const mode = process.argv[2] ?? "";

  if (mode === "--restore") {
    const res = await prisma.orders.updateMany({
      where: { superseded_by_order_id: { not: null } },
      data: { superseded_by_order_id: null }
    });
    console.log(`Restored: cleared superseded marker on ${res.count} order(s).`);
    return;
  }

  const apply = mode === "--apply";
  const stale = await prisma.orders.findMany({
    where: { order_status: UNPAID },
    select: { order_id: true, superseded_by_order_id: true, order_items: { select: { order_line_item_id: true } } },
    orderBy: { purchase_date: "asc" }
  });
  console.log(`unpaid (Active) orders=${stale.length} (${apply ? "APPLY" : "dry-run"})`);

  let marked = 0, alreadyMarked = 0, skipped = 0, moved = 0;
  for (const o of stale) {
    const keys = o.order_items.map(i => i.order_line_item_id).filter((k): k is string => !!k);
    // Paid twin: a non-Active, non-superseded order holding every line item of this row.
    const twins = keys.length === 0 || keys.length !== o.order_items.length ? [] : (await prisma.orders.findMany({
      where: {
        order_id: { not: o.order_id },
        order_status: { not: UNPAID },
        superseded_by_order_id: null,
        AND: keys.map(k => ({ order_items: { some: { order_line_item_id: k } } }))
      },
      select: { order_id: true }
    })).map(t => t.order_id);

    // Child rows stranded on the stale row (the returns/INR sync used to resolve by item id alone).
    const [strandedReturns, strandedInr, strandedUnits] = await Promise.all([
      prisma.returns.findMany({ where: { order_id: o.order_id }, select: { id: true } }),
      prisma.inr_cases.findMany({ where: { order_id: o.order_id }, select: { id: true } }),
      prisma.received_units.count({ where: { order_id: o.order_id } })
    ]);

    if (o.superseded_by_order_id && twins.length === 1 && o.superseded_by_order_id !== twins[0]) {
      console.log(`  NOTE ${o.order_id}: marked superseded by ${o.superseded_by_order_id} but twin is ${twins[0]} — left as is, review manually`);
    }
    if (twins.length !== 1) {
      if (o.superseded_by_order_id) { alreadyMarked++; continue; }
      skipped++;
      console.log(`  SKIP ${o.order_id}: ${twins.length === 0 ? "no paid twin (still unpaid, or cancelled)" : `ambiguous twins ${twins.join(", ")}`} — left untouched`);
      continue;
    }
    const twin = twins[0];

    if (strandedUnits > 0) {
      console.log(`  SKIP ${o.order_id}: has ${strandedUnits} received unit(s) — needs a manual look before anything moves`);
      skipped++;
      continue;
    }
    for (const r of strandedReturns) console.log(`  MOVE return ${r.id}: ${o.order_id} -> ${twin}`);
    for (const c of strandedInr) console.log(`  MOVE inr_case ${c.id}: ${o.order_id} -> ${twin}`);
    moved += strandedReturns.length + strandedInr.length;

    if (o.superseded_by_order_id) {
      alreadyMarked++;
    } else {
      const [staleShip, twinShip] = await Promise.all([
        prisma.shipments.findFirst({ where: { order_id: o.order_id }, select: { derived_status: true } }),
        prisma.shipments.findFirst({ where: { order_id: twin }, select: { derived_status: true } })
      ]);
      console.log(`  ${o.order_id} (${staleShip?.derived_status ?? "no shipment"}) -> superseded by ${twin} (${twinShip?.derived_status ?? "no shipment"})`);
      marked++;
    }

    const nothingToDo = o.superseded_by_order_id === twin && strandedReturns.length + strandedInr.length === 0;
    if (apply && !nothingToDo) {
      await prisma.$transaction([
        prisma.orders.update({ where: { order_id: o.order_id }, data: { superseded_by_order_id: twin } }),
        prisma.returns.updateMany({ where: { order_id: o.order_id }, data: { order_id: twin } }),
        prisma.inr_cases.updateMany({ where: { order_id: o.order_id }, data: { order_id: twin } }),
        prisma.audit_log.create({ data: {
          action: "order_superseded", entity_type: "order", entity_id: o.order_id,
          payload_json: { superseded_by: twin, moved_returns: strandedReturns.map(r => r.id), moved_inr_cases: strandedInr.map(c => c.id) }
        } })
      ]);
    }
  }

  console.log(`\n${apply ? "Marked" : "Would mark"}: ${marked}; already marked: ${alreadyMarked}; skipped: ${skipped}; child rows ${apply ? "moved" : "to move"}: ${moved}`);
  if (!apply) console.log("Dry run — nothing written. Re-run with --apply to execute. Undo anytime with --restore.");
}

main().finally(() => prisma.$disconnect());
