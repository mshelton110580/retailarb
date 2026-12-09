// eBay changes a purchase's OrderID over its life. While an auction win or an
// accepted (counter) offer is unpaid, GetOrders returns it as "Active" under a
// pre-payment id ("<itemId>-<transactionId>", sometimes followed by an
// "NN-NN-NNNNNNNN" id). Once paid it comes back under a new id and the old one
// never appears again. The line item (OrderLineItemID = itemId-transactionId)
// is the stable identity, so when an order arrives under an id we have not
// stored, an existing unpaid row for the same line item is renamed to the new
// id instead of a second row being inserted. Every foreign key to
// orders.order_id and order_items.id is ON UPDATE CASCADE, so shipments,
// returns, INR cases and received units follow the rename.
import { Prisma, PrismaClient } from "@prisma/client";

/** eBay OrderStatus of a purchase that has not been paid yet. */
export const UNPAID_STATUS = "Active";

export type RekeyCandidate = {
  orderId: string;
  orderStatus: string;
  purchaseDate: Date;
  /** Line-item keys of ALL items on this existing order. */
  lineItemIds: string[];
};

export type RekeyPlan =
  | { action: "none"; reason?: "ambiguous" }
  /** Incoming unpaid id is stale: the paid order is already stored. Do not insert it. */
  | { action: "skip_stale"; paidOrderId: string }
  /** Rename `from` to the incoming id; tombstone `supersede` (other stale unpaid rows) against it. */
  | { action: "rekey"; from: string; supersede: string[] };

/** Stable per-purchase key of a line item, or null when eBay gave us nothing unique. */
export function lineItemKey(tx: { orderLineItemId?: string | null; itemId: string | number; transactionId?: string | number | null }): string | null {
  const txId = tx.transactionId == null ? "" : String(tx.transactionId);
  // TransactionID 0 is shared by every purchase of some fixed-price listings.
  if (!txId || txId === "0") return null;
  return tx.orderLineItemId ? String(tx.orderLineItemId) : `${String(tx.itemId)}-${txId}`;
}

export function planOrderRekey(input: {
  incomingOrderId: string;
  incomingStatus: string;
  incomingExists: boolean;
  incomingLineItemIds: string[];
  /** Other non-superseded orders on the same account sharing at least one line item. */
  candidates: RekeyCandidate[];
}): RekeyPlan {
  if (input.incomingExists) return { action: "none" };
  if (input.incomingLineItemIds.length === 0 || input.candidates.length === 0) return { action: "none" };

  const incoming = new Set(input.incomingLineItemIds);
  const paid = input.candidates.filter(c => c.orderStatus !== UNPAID_STATUS);
  const unpaid = input.candidates.filter(c => c.orderStatus === UNPAID_STATUS);

  if (paid.length > 0) {
    // The same purchase is already stored under a paid id.
    if (input.incomingStatus === UNPAID_STATUS) return { action: "skip_stale", paidOrderId: paid[0].orderId };
    return { action: "none", reason: "ambiguous" };
  }

  // Only rename rows that the incoming order fully covers.
  const eligible = unpaid
    .filter(c => c.lineItemIds.length > 0 && c.lineItemIds.every(k => incoming.has(k)))
    .sort((a, b) => a.purchaseDate.getTime() - b.purchaseDate.getTime() || a.orderId.localeCompare(b.orderId));
  if (eligible.length === 0 || eligible.length !== unpaid.length) return { action: "none", reason: "ambiguous" };

  return { action: "rekey", from: eligible[0].orderId, supersede: eligible.slice(1).map(c => c.orderId) };
}

/** Existing non-superseded orders on this account that share a line item with the incoming order. */
export async function findRekeyCandidates(
  db: PrismaClient,
  accountId: string,
  incomingOrderId: string,
  lineItemIds: string[]
): Promise<RekeyCandidate[]> {
  if (lineItemIds.length === 0) return [];
  const orders = await db.orders.findMany({
    where: {
      ebay_account_id: accountId,
      superseded_by_order_id: null,
      order_id: { not: incomingOrderId },
      order_items: { some: { order_line_item_id: { in: lineItemIds } } },
    },
    select: {
      order_id: true,
      order_status: true,
      purchase_date: true,
      order_items: { select: { order_line_item_id: true, item_id: true, transaction_id: true } },
    },
  });
  return orders.map(o => ({
    orderId: o.order_id,
    orderStatus: o.order_status,
    purchaseDate: o.purchase_date,
    lineItemIds: o.order_items.map(i =>
      lineItemKey({ orderLineItemId: i.order_line_item_id, itemId: i.item_id, transactionId: i.transaction_id }) ?? `no-key:${i.item_id}`
    ),
  }));
}

export function orderUrl(orderId: string): string {
  return `https://order.ebay.com/ord/show?orderId=${orderId}`;
}

/**
 * Rename order `from` to `to` in one transaction. Child rows follow through
 * ON UPDATE CASCADE; order_items ids ("<orderId>-<itemId>") are re-keyed too so
 * the sync's item upsert updates them instead of adding duplicates.
 */
export async function rekeyOrder(db: PrismaClient, from: string, to: string, supersede: string[] = []): Promise<void> {
  await db.$transaction(async (tx) => {
    const renamed = await tx.$executeRaw(
      Prisma.sql`UPDATE orders SET order_id = ${to}, order_url = ${orderUrl(to)}, updated_at = now() WHERE order_id = ${from}`
    );
    if (renamed !== 1) throw new Error(`rekeyOrder: expected to rename 1 order, renamed ${renamed}`);
    await tx.$executeRaw(
      Prisma.sql`UPDATE order_items SET id = ${to} || '-' || item_id WHERE order_id = ${to} AND id = ${from} || '-' || item_id`
    );
    // Tombstones have no foreign key: repoint any that referenced the old id.
    await tx.orders.updateMany({ where: { superseded_by_order_id: from }, data: { superseded_by_order_id: to } });
    if (supersede.length > 0) {
      await tx.orders.updateMany({ where: { order_id: { in: supersede } }, data: { superseded_by_order_id: to } });
    }
    await tx.audit_log.create({
      data: {
        action: "order_rekeyed",
        entity_type: "order",
        entity_id: to,
        payload_json: { from, to, superseded: supersede },
      },
    });
  });
}
