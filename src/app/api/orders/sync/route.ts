import { NextResponse } from "next/server";
import { requireRole } from "@/lib/rbac";
import { prisma } from "@/lib/db";
import { getValidAccessToken } from "@/lib/ebay/token";
import { getOrders } from "@/lib/ebay/trading";
import { deriveShippingStatus } from "@/lib/shipping";
import { queues } from "@/lib/queue";
import { UNPAID_STATUS, findRekeyCandidates, lineItemKey, planOrderRekey, rekeyOrder } from "@/lib/order-rekey";
import { z } from "zod";

const schema = z.object({
  ebayAccountId: z.string().optional(),
  orderId: z.string().optional()
});

type SyncDeps = { getOrders: typeof getOrders; getValidAccessToken: typeof getValidAccessToken };

// `deps` exists so tests can feed the sync a scripted eBay response.
export async function syncOrders(
  ebayAccountId?: string,
  deps: SyncDeps = { getOrders, getValidAccessToken }
): Promise<{ synced: number }> {
  const accounts = ebayAccountId
    ? await prisma.ebay_accounts.findMany({ where: { id: ebayAccountId }, select: { id: true } })
    : await prisma.ebay_accounts.findMany({ select: { id: true } });

  if (accounts.length === 0) throw new Error("No eBay accounts connected");

  const now = new Date();
  const earliestDate = new Date(now);
  earliestDate.setDate(earliestDate.getDate() - 90);
  const windows: Array<{ from: Date; to: Date }> = [{ from: earliestDate, to: now }];
  console.log(`[Order Sync] Fetching orders from ${earliestDate.toISOString()} to ${now.toISOString()} (90-day limit)`);

  let totalOrders = 0;

  for (const account of accounts) {
    const { token } = await deps.getValidAccessToken(account.id);

    for (const window of windows) {
      console.log(`[Order Sync] Fetching orders from ${window.from.toISOString()} to ${window.to.toISOString()}`);

      try {
        const result = await deps.getOrders(token, window.from.toISOString(), window.to.toISOString());
        console.log(`[Order Sync] Window returned ${result.orders.length} orders`);

        for (const order of result.orders) {
          // Upsert the order.
          // IMMUTABLE fields (set on CREATE, never overwritten on UPDATE):
          //   subtotal       = eBay Subtotal (items only)
          //   shipping_cost  = cost at checkout (0 = legitimately free shipping)
          //   tax_amount     = eBay-collected tax at purchase time
          //   original_total = subtotal + shipping_cost + tax_amount
          // MUTABLE fields (updated every sync):
          //   order_status, totals.total (may reflect post-purchase refunds), ship_to_*
          //
          // shipping_cost source priority:
          //   1. Sum of Transaction.ActualShippingCost (most reliable — set at checkout)
          //   2. Sum of Transaction.ShippingServiceCost (transaction-level)
          //   3. Order-level ShippingServiceSelected.ShippingServiceCost (summed)
          const subtotalNum = parseFloat(order.subtotal);

          // 1. Try ActualShippingCost sum across transactions
          const txActualShippingSum = order.transactions.reduce(
            (sum, tx) => sum + (tx.actualShippingCost ? parseFloat(tx.actualShippingCost) : 0), 0
          );
          // 2. Try ShippingServiceCost sum across transactions (transaction-level)
          const txServiceShippingSum = order.transactions.reduce(
            (sum, tx) => sum + (tx.shippingServiceCost ? parseFloat(tx.shippingServiceCost) : 0), 0
          );
          // 3. Order-level ShippingServiceCost (already summed across svc entries in trading.ts)
          const orderLevelShipping = parseFloat(order.shippingCost);

          const ebayShippingNum = txActualShippingSum > 0
            ? parseFloat(txActualShippingSum.toFixed(2))
            : txServiceShippingSum > 0
              ? parseFloat(txServiceShippingSum.toFixed(2))
              : orderLevelShipping;

          // Log shipping breakdown for diagnosis — remove once root cause confirmed
          console.log(`[Order Sync] ${order.orderId} shipping: txActual=${txActualShippingSum} txService=${txServiceShippingSum} orderLevel=${orderLevelShipping} → used=${ebayShippingNum}`);

          const shippingNum = ebayShippingNum;

          const taxNum = parseFloat(parseFloat(order.taxAmount).toFixed(2));
          const originalTotal = parseFloat((subtotalNum + shippingNum + taxNum).toFixed(2));

          // eBay re-issues an unpaid purchase under a new OrderID once it is paid
          // (see src/lib/order-rekey.ts). If this id is new to us but the same
          // line item is already stored on an unpaid row, rename that row.
          const incomingOrderId = String(order.orderId);
          let prior = await prisma.orders.findUnique({
            where: { order_id: incomingOrderId },
            select: { order_status: true }
          });
          if (!prior) {
            const lineItemIds = order.transactions
              .map(tx => lineItemKey(tx))
              .filter((k): k is string => k !== null);
            const plan = planOrderRekey({
              incomingOrderId,
              incomingStatus: order.orderStatus,
              incomingExists: false,
              incomingLineItemIds: lineItemIds,
              candidates: await findRekeyCandidates(prisma, account.id, incomingOrderId, lineItemIds)
            });
            if (plan.action === "skip_stale") {
              console.log(`[Order Sync] ${incomingOrderId} is a stale pre-payment id of ${plan.paidOrderId} — skipped`);
              continue;
            }
            if (plan.action === "rekey") {
              try {
                await rekeyOrder(prisma, plan.from, incomingOrderId, plan.supersede);
                prior = { order_status: UNPAID_STATUS };
                console.log(`[Order Sync] Re-keyed order ${plan.from} -> ${incomingOrderId}${plan.supersede.length ? ` (superseded ${plan.supersede.join(", ")})` : ""}`);
              } catch (err: any) {
                console.error(`[Order Sync] Re-key ${plan.from} -> ${incomingOrderId} failed, inserting as new order:`, err.message);
              }
            } else if (plan.reason === "ambiguous") {
              console.warn(`[Order Sync] ${incomingOrderId} shares a line item with another stored order but could not be matched safely — inserting as new order`);
            }
          }
          // Until an order is paid, its dates and checkout amounts are provisional
          // (shipping is often 0 before checkout), so they stay mutable while the
          // stored row is unpaid and are captured for good on the first paid sync.
          const wasUnpaid = prior?.order_status === UNPAID_STATUS;

          await prisma.orders.upsert({
            where: { order_id: String(order.orderId) },
            update: {
              ...(wasUnpaid ? {
                purchase_date: new Date(order.createdTime),
                subtotal: subtotalNum,
                shipping_cost: shippingNum,
                tax_amount: taxNum,
                original_total: originalTotal,
              } : {}),
              // Mutable: status and current total (may reflect refunds) and address
              order_status: order.orderStatus,
              totals: { total: order.total },
              ship_to_city: order.shippingAddress?.city ?? null,
              ship_to_state: order.shippingAddress?.state ?? null,
              ship_to_postal: order.shippingAddress?.postalCode ?? null,
              // subtotal, shipping_cost, tax_amount, original_total are immutable —
              // captured once on create and never overwritten.
            },
            create: {
              order_id: String(order.orderId),
              ebay_account_id: account.id,
              purchase_date: new Date(order.createdTime),
              order_status: order.orderStatus,
              totals: { total: order.total },
              subtotal: subtotalNum,
              shipping_cost: shippingNum,
              tax_amount: taxNum,
              original_total: originalTotal, // subtotal + shipping + tax at purchase time
              ship_to_city: order.shippingAddress?.city ?? null,
              ship_to_state: order.shippingAddress?.state ?? null,
              ship_to_postal: order.shippingAddress?.postalCode ?? null,
              order_url: `https://order.ebay.com/ord/show?orderId=${String(order.orderId)}`,
            }
          });

          // Upsert order items and targets
          for (const tx of order.transactions) {
            const itemId = String(tx.itemId);
            // Upsert target
            const existingTarget = await prisma.targets.findUnique({
              where: { item_id: itemId }
            });
            if (existingTarget) {
              await prisma.targets.update({
                where: { item_id: itemId },
                data: {
                  status: "PURCHASED",
                  status_history: [
                    ...(existingTarget.status_history as any[] ?? []),
                    { status: "PURCHASED", at: new Date().toISOString() }
                  ]
                }
              });
            } else {
              await prisma.targets.create({
                data: {
                  item_id: itemId,
                  type: "BIN",
                  max_snipe_bid: null,
                  best_offer_amount: null,
                  lead_seconds: 5,
                  created_by: order.orderId,
                  status: "PURCHASED",
                  status_history: [{ status: "PURCHASED", at: new Date().toISOString() }]
                }
              });
            }

            // Upsert order item using the deterministic composite key: orderId-itemId
            await prisma.order_items.upsert({
              where: { id: `${String(order.orderId)}-${itemId}` },
              update: {
                title: String(tx.title),
                qty: Number(tx.quantity),
                transaction_price: Number(tx.transactionPrice),
                shipping_cost: tx.shippingServiceCost ? Number(tx.shippingServiceCost) : null,
                purchase_date: new Date(order.createdTime),
                transaction_id: tx.transactionId ?? null,
                order_line_item_id: tx.orderLineItemId ?? null,
              },
              create: {
                id: `${String(order.orderId)}-${itemId}`,
                order_id: String(order.orderId),
                item_id: itemId,
                transaction_id: tx.transactionId ?? null,
                order_line_item_id: tx.orderLineItemId ?? null,
                title: String(tx.title),
                qty: Number(tx.quantity),
                transaction_price: Number(tx.transactionPrice),
                shipping_cost: tx.shippingServiceCost ? Number(tx.shippingServiceCost) : null,
                purchase_date: new Date(order.createdTime)
              }
            });

            // Queue listing enrichment if raw_json is not yet populated
            const existingListing = await prisma.listings.findUnique({
              where: { item_id: itemId },
              select: { raw_json: true }
            });
            const rawJson = existingListing?.raw_json as Record<string, any> | null;
            const needsEnrichment = !rawJson || Object.keys(rawJson).length === 0;
            if (needsEnrichment) {
              await queues.enrichListing.add("enrich", {
                itemId,
                ebayAccountId: account.id
              }, {
                jobId: `enrich-${itemId}`,
                removeOnComplete: true,
                removeOnFail: 10
              });
            }
          }

          // Derive shipping status
          const derivedStatus = deriveShippingStatus({
            actualDelivery: order.delivery.actualDelivery,
            cancelStatus: null,
            scheduledMax: order.delivery.scheduledMax ?? null,
            estimatedMax: order.delivery.estimatedMax ?? null,
            hasTracking: order.shipments.length > 0,
            hasScheduledWindow: Boolean(order.delivery.scheduledMin || order.delivery.scheduledMax),
            hasEstimatedWindow: Boolean(order.delivery.estimatedMin || order.delivery.estimatedMax),
            shippedTime: order.shippedTime ?? null,
            orderStatus: order.orderStatus,
            purchaseDate: order.createdTime ?? null
          });

          // Calculate expected units from order transactions
          const totalExpectedUnits = order.transactions.reduce((sum, txn) => sum + (txn.quantity || 1), 0);

          // Upsert shipment - use order_id to find existing
          const existingShipment = await prisma.shipments.findFirst({
            where: { order_id: String(order.orderId) },
            select: { id: true, derived_status: true, delivered_at: true }
          });
          let shipmentId: string;
          if (existingShipment) {
            // Protect INR-set delivery: if the shipment is already marked delivered
            // (by INR sync) but eBay's order API has no actualDelivery, don't null it out.
            const protectDelivery = existingShipment.derived_status === "delivered" && !order.delivery.actualDelivery;
            await prisma.shipments.update({
              where: { id: existingShipment.id },
              data: {
                derived_status: protectDelivery ? "delivered" : derivedStatus,
                estimated_min: order.delivery.estimatedMin ? new Date(order.delivery.estimatedMin) : null,
                estimated_max: order.delivery.estimatedMax ? new Date(order.delivery.estimatedMax) : null,
                scheduled_min: order.delivery.scheduledMin ? new Date(order.delivery.scheduledMin) : null,
                scheduled_max: order.delivery.scheduledMax ? new Date(order.delivery.scheduledMax) : null,
                delivered_at: protectDelivery ? existingShipment.delivered_at : (order.delivery.actualDelivery ? new Date(order.delivery.actualDelivery) : null),
                last_refreshed_at: new Date(),
                expected_units: totalExpectedUnits
              }
            });
            shipmentId = existingShipment.id;
          } else {
            const newShipment = await prisma.shipments.create({
              data: {
                order_id: String(order.orderId),
                derived_status: derivedStatus,
                estimated_min: order.delivery.estimatedMin ? new Date(order.delivery.estimatedMin) : null,
                estimated_max: order.delivery.estimatedMax ? new Date(order.delivery.estimatedMax) : null,
                scheduled_min: order.delivery.scheduledMin ? new Date(order.delivery.scheduledMin) : null,
                scheduled_max: order.delivery.scheduledMax ? new Date(order.delivery.scheduledMax) : null,
                delivered_at: order.delivery.actualDelivery ? new Date(order.delivery.actualDelivery) : null,
                last_refreshed_at: new Date(),
                expected_units: totalExpectedUnits
              }
            });
            shipmentId = newShipment.id;
          }

          // Upsert tracking numbers
          for (const tracking of order.shipments) {
            if (!tracking.trackingNumber) continue;
            const existingTracking = await prisma.tracking_numbers.findFirst({
              where: { shipment_id: shipmentId, tracking_number: tracking.trackingNumber }
            });
            if (existingTracking) {
              await prisma.tracking_numbers.update({
                where: { id: existingTracking.id },
                data: {
                  carrier: tracking.carrier,
                  status_text: tracking.statusText,
                  last_seen_at: new Date()
                }
              });
            } else {
              await prisma.tracking_numbers.create({
                data: {
                  shipment_id: shipmentId,
                  carrier: tracking.carrier ?? null,
                  tracking_number: tracking.trackingNumber,
                  status_text: tracking.statusText ?? null,
                  last_seen_at: new Date()
                }
              });
            }
          }

          totalOrders++;
        }
      } catch (err: any) {
        console.error(`[Order Sync] Window ${window.from.toISOString()} to ${window.to.toISOString()} failed:`, err.message);
        // Continue with next window instead of failing entirely
      }
    } // end windows loop

    // Update last sync time on the account
    await prisma.ebay_accounts.update({
      where: { id: account.id },
      data: { last_sync_at: new Date() }
    });
  }

  return { synced: totalOrders };
}

export async function POST(req: Request) {
  const auth = await requireRole(["ADMIN", "RECEIVER"]);
  if (!auth.ok) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 403 });
  }
  let payload: unknown = {};
  try { payload = await req.json(); } catch { payload = {}; }
  const body = schema.safeParse(payload);
  if (!body.success) {
    return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
  }
  try {
    const result = await syncOrders(body.data.ebayAccountId);
    return NextResponse.json({ ok: true, synced: result.synced });
  } catch (error: any) {
    console.error("Order sync failed:", error);
    return NextResponse.json({ error: error.message ?? "Sync failed" }, { status: 500 });
  }
}
