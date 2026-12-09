import { NextResponse } from "next/server";
import { requireRole } from "@/lib/rbac";
import { prisma } from "@/lib/db";
import { getValidAccessToken } from "@/lib/ebay/token";
import {
  searchReturns,
  searchInquiries,
  searchCases,
  getCaseDetail,
  extractCaseTracking,
  getReturnTracking,
  getReturnDetail,
  getInquiry,
  type EbayReturnSummary,
  type EbayInquirySummary,
  type EbayCaseSummary,
} from "@/lib/ebay/post-order";
import { updateInventoryStatesFromReturns } from "@/lib/inventory-transitions";
import { UNPAID_STATUS } from "@/lib/order-rekey";

/**
 * POST /api/sync/returns
 * Syncs return requests, INR inquiries, and escalated/direct cases from eBay Post-Order API.
 * Searches the last 90 days to match the order sync window (full pagination).
 *
 * Three sync steps:
 * 1. Returns (role=BUYER) — buyer return requests
 * 2. Inquiries — INR inquiries filed by the buyer
 * 3. Cases — escalated INR cases and direct cases (skipped inquiry step)
 */
export async function syncReturnsAndINR(): Promise<{ returns: number; inquiries: number; cases: number; errors: string[] }> {
  const accounts = await prisma.ebay_accounts.findMany({ select: { id: true } });
  if (accounts.length === 0) throw new Error("No eBay accounts connected");

  const now = new Date();

  // Match the order sync window: 90 days
  // (eBay Post-Order API allows up to 18 months, but we sync 90 days to match order history)
  const EARLIEST_DATE = new Date(now);
  EARLIEST_DATE.setDate(EARLIEST_DATE.getDate() - 90);
  const windows: Array<{ from: string; to: string }> = [{
    from: EARLIEST_DATE.toISOString(),
    to: now.toISOString(),
  }];
  console.log(`[Return/INR Sync] Syncing from ${EARLIEST_DATE.toISOString()} to ${now.toISOString()} (90-day window to match orders)`);

  let totalReturns = 0;
  let totalInquiries = 0;
  let totalCases = 0;
  const errors: string[] = [];

  for (const account of accounts) {
    // Get a fresh token for each account
    const { token } = await getValidAccessToken(account.id);

    // ============================================================
    // STEP 1: SYNC RETURNS (role=BUYER — we are the buyer)
    // ============================================================
    for (const window of windows) {
      try {
        let offset = 0;
        let hasMore = true;

        while (hasMore) {
          const result = await searchReturns(token, {
            dateFrom: window.from,
            dateTo: window.to,
            role: "BUYER",
            limit: 200,
            offset,
          });

          console.log(`[Sync Returns] Window ${window.from.slice(0,10)} to ${window.to.slice(0,10)}: Got ${result.members.length} returns (offset=${offset}, total=${result.paginationOutput.totalEntries})`);

          for (const ret of result.members) {
            try {
              await upsertReturn(ret, token);
              totalReturns++;
            } catch (err: any) {
              console.error(`[Sync Returns] Failed to upsert return ${ret.returnId}:`, err.message);
            }
          }

          const total = result.paginationOutput.totalEntries;
          offset += result.members.length;
          hasMore = offset < total && result.members.length > 0;
        }
      } catch (err: any) {
        console.error(`[Sync Returns] Window ${window.from.slice(0,10)} to ${window.to.slice(0,10)} failed:`, err.message);
        errors.push(`Returns (${window.from.slice(0,10)}): ${err.message}`);
      }
    }

    // ============================================================
    // STEP 2: SYNC INQUIRIES (INR)
    // ============================================================
    for (const window of windows) {
      try {
        let offset = 0;
        let hasMore = true;

        while (hasMore) {
          const result = await searchInquiries(token, {
            dateFrom: window.from,
            dateTo: window.to,
            limit: 200,
            offset,
          });

          console.log(`[Sync Inquiries] Window ${window.from.slice(0,10)} to ${window.to.slice(0,10)}: Got ${result.members.length} inquiries (offset=${offset}, total=${result.paginationOutput.totalEntries})`);

          for (const inq of result.members) {
            try {
              await upsertInquiry(inq, token);
              totalInquiries++;
            } catch (err: any) {
              console.error(`[Sync Inquiries] Failed to upsert inquiry ${inq.inquiryId}:`, err.message);
            }
          }

          const total = result.paginationOutput.totalEntries;
          offset += result.members.length;
          hasMore = offset < total && result.members.length > 0;
        }
      } catch (err: any) {
        console.error(`[Sync Inquiries] Window ${window.from.slice(0,10)} to ${window.to.slice(0,10)} failed:`, err.message);
        errors.push(`Inquiries (${window.from.slice(0,10)}): ${err.message}`);
      }
    }

    // ============================================================
    // STEP 3: SYNC CASES (escalated INR / direct cases)
    // These are cases that either:
    //   a) Were escalated from an inquiry (already have an inquiry record)
    //   b) Were filed directly as a case (no inquiry record exists)
    // We store direct cases as new inr_cases records.
    // For escalated cases, we update the existing inquiry record.
    // ============================================================
    for (const window of windows) {
      try {
        let offset = 0;
        let hasMore = true;

        while (hasMore) {
          const result = await searchCases(token, {
            dateFrom: window.from,
            dateTo: window.to,
            limit: 200,
            offset,
          });

          console.log(`[Sync Cases] Window ${window.from.slice(0,10)} to ${window.to.slice(0,10)}: Got ${result.members.length} cases (offset=${offset}, total=${result.paginationOutput.totalEntries})`);

          for (const cs of result.members) {
            try {
              await upsertCase(cs, token);
              totalCases++;
            } catch (err: any) {
              console.error(`[Sync Cases] Failed to upsert case ${cs.caseId}:`, err.message);
            }
          }

          const total = result.paginationOutput.totalEntries;
          offset += result.members.length;
          hasMore = offset < total && result.members.length > 0;
        }
      } catch (err: any) {
        console.error(`[Sync Cases] Window ${window.from.slice(0,10)} to ${window.to.slice(0,10)} failed:`, err.message);
        errors.push(`Cases (${window.from.slice(0,10)}): ${err.message}`);
      }
    }
  }

  // After syncing all returns, update inventory states based on return statuses
  try {
    await updateInventoryStatesFromReturns();
    console.log("[Return Sync] Inventory states updated based on return statuses");
  } catch (err: any) {
    console.error("[Return Sync] Failed to update inventory states:", err.message);
    errors.push(`Inventory state update failed: ${err.message}`);
  }

  return { returns: totalReturns, inquiries: totalInquiries, cases: totalCases, errors };
}

export async function POST(req: Request) {
  const auth = await requireRole(["ADMIN"]);
  if (!auth.ok) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 403 });
  }

  try {
    const result = await syncReturnsAndINR();
    return NextResponse.json({
      ok: true,
      synced: { returns: result.returns, inquiries: result.inquiries, cases: result.cases },
      errors: result.errors.length > 0 ? result.errors : undefined,
    });
  } catch (error: any) {
    console.error("Return/INR sync failed:", error);
    return NextResponse.json({ error: error.message ?? "Sync failed" }, { status: 500 });
  }
}

// ============================================================
// HELPERS: Try to resolve order_id and item_id to existing DB records
// ============================================================

/**
 * Try to find a matching order_id in our database.
 * Never resolves to a superseded (tombstoned) order, and prefers the paid order
 * over an unpaid pre-payment row for the same item.
 */
export async function resolveOrderId(itemId: string | null, rawOrderId: string | null): Promise<string | null> {
  // First try the orderId from the API directly
  if (rawOrderId) {
    const order = await prisma.orders.findUnique({
      where: { order_id: rawOrderId },
      select: { order_id: true, superseded_by_order_id: true },
    });
    if (order && !order.superseded_by_order_id) return order.order_id;
    if (order?.superseded_by_order_id) {
      const twin = await prisma.orders.findUnique({
        where: { order_id: order.superseded_by_order_id },
        select: { order_id: true },
      });
      if (twin) return twin.order_id;
    }

    // eBay may quote the pre-payment id ("<itemId>-<transactionId>"), which is
    // the line-item id of the order we now hold under its paid id.
    const byLineItem = await prisma.order_items.findMany({
      where: { order_line_item_id: rawOrderId, order: { superseded_by_order_id: null } },
      select: { order_id: true, order: { select: { order_status: true, purchase_date: true } } },
    });
    const best = pickBestOrder(byLineItem);
    if (best) return best;
  }

  // Try to find by item_id in order_items
  if (itemId) {
    const byItem = await prisma.order_items.findMany({
      where: { item_id: itemId, order: { superseded_by_order_id: null } },
      select: { order_id: true, order: { select: { order_status: true, purchase_date: true } } },
    });
    const best = pickBestOrder(byItem);
    if (best) return best;
  }

  return null;
}

/** Deterministic choice among candidate orders: paid before unpaid, then newest, then id. */
function pickBestOrder(rows: Array<{ order_id: string; order: { order_status: string; purchase_date: Date } }>): string | null {
  if (rows.length === 0) return null;
  const sorted = [...rows].sort((a, b) =>
    Number(a.order.order_status === UNPAID_STATUS) - Number(b.order.order_status === UNPAID_STATUS) ||
    b.order.purchase_date.getTime() - a.order.purchase_date.getTime() ||
    a.order_id.localeCompare(b.order_id)
  );
  return sorted[0].order_id;
}

/** Check if item_id exists as a listing (for the optional FK) */
async function resolveListingItemId(itemId: string | null): Promise<string | null> {
  if (!itemId) return null;
  const listing = await prisma.listings.findUnique({
    where: { item_id: itemId },
    select: { item_id: true },
  });
  return listing ? itemId : null;
}

// ============================================================
// UPSERT RETURN
// ============================================================

async function upsertReturn(ret: EbayReturnSummary, token: string) {
  const returnId = String(ret.returnId);

  // Extract nested fields from the actual API response structure
  const itemId = ret.creationInfo?.item?.itemId
    ? String(ret.creationInfo.item.itemId)
    : null;
  const rawOrderId = ret.orderId ? String(ret.orderId) : null;

  const resolvedOrderId = await resolveOrderId(itemId, rawOrderId);

  // Skip returns that can't be linked to an order in our database
  if (!resolvedOrderId) {
    console.log(`[Sync Returns] Skipping return ${returnId} — no matching order found (item: ${itemId}, order: ${rawOrderId})`);
    return;
  }

  // Extract refund amounts — store actual and estimated separately
  const actualRefund = ret.buyerTotalRefund?.actualRefundAmount?.value ?? null;
  const estimatedRefund = ret.buyerTotalRefund?.estimatedRefundAmount?.value ?? null;
  // refund_amount keeps the best available (actual if present, else estimated)
  const refundAmount = actualRefund ?? estimatedRefund ?? null;

  const refundCurrency =
    ret.buyerTotalRefund?.actualRefundAmount?.currency ??
    ret.buyerTotalRefund?.estimatedRefundAmount?.currency ??
    null;

  // Extract dates from nested structure
  const creationDateStr = ret.creationInfo?.creationDate?.value ?? null;
  const respondByStr =
    ret.buyerResponseDue?.respondByDate?.value ??
    ret.sellerResponseDue?.respondByDate?.value ??
    null;

  // Extract return reason from creationInfo
  const returnReason = ret.creationInfo?.reason ?? null;

  // Fetch full return details (contains shipment tracking in detail.returnShipmentInfo)
  let detailInfo: any = null;
  try {
    detailInfo = await getReturnDetail(token, returnId);
  } catch (err: any) {
    console.log(`[Sync Returns] Could not fetch details for ${returnId}:`, err.message);
  }

  // The API returns { summary: {...}, detail: { returnShipmentInfo: { shipmentTracking: {...}, allShipmentTrackings: [...] } } }
  const shipmentTracking = detailInfo?.detail?.returnShipmentInfo?.shipmentTracking ?? null;
  const allTrackings: any[] = detailInfo?.detail?.returnShipmentInfo?.allShipmentTrackings ?? [];

  const data: any = {
    order_id: resolvedOrderId,
    ebay_item_id: itemId,
    ebay_state: ret.state ?? null,
    ebay_status: ret.status ?? null,
    ebay_type: ret.currentType ?? null,
    return_reason: returnReason,
    buyer_login_name: ret.buyerLoginName ?? null,
    seller_login_name: ret.sellerLoginName ?? null,
    refund_amount: refundAmount,
    actual_refund: actualRefund,
    estimated_refund: estimatedRefund,
    refund_currency: refundCurrency,
    creation_date: creationDateStr ? new Date(creationDateStr) : null,
    respond_by_date: respondByStr ? new Date(respondByStr) : null,
    escalated: false,
    last_synced_at: new Date(),
  };

  // Extract all response history events once (used for tracking and refund dates)
  const history: any[] = detailInfo?.detail?.responseHistory ?? [];

  // Extract tracking info from detail.returnShipmentInfo.shipmentTracking
  if (shipmentTracking) {
    data.return_carrier = shipmentTracking.carrierUsed ?? shipmentTracking.carrierName ?? null;
    data.return_tracking_number = shipmentTracking.trackingNumber ?? null;
    data.return_tracking_status = shipmentTracking.deliveryStatus ?? null;
    data.label_created_date = shipmentTracking.labelDate?.value
      ? new Date(shipmentTracking.labelDate.value)
      : null;

    // Shipped: NOTIFIED_SHIPPED or BUYER_MARK_RETURN_SHIPPED transition
    const shippedEvent = history.find((e: any) =>
      e.activity === "NOTIFIED_SHIPPED" || e.activity === "BUYER_MARK_RETURN_SHIPPED"
    );
    if (shippedEvent?.creationDate?.value) {
      data.return_shipped_date = new Date(shippedEvent.creationDate.value);
    }

    // Delivered: NOTIFIED_DELIVERED or SELLER_MARK_AS_RECEIVED or EBAY_MARK_AS_RECEIVED
    const deliveredEvent = history.find((e: any) =>
      e.activity === "NOTIFIED_DELIVERED" ||
      e.activity === "SELLER_MARK_AS_RECEIVED" ||
      e.activity === "EBAY_MARK_AS_RECEIVED"
    );
    if (deliveredEvent?.creationDate?.value) {
      data.return_delivered_date = new Date(deliveredEvent.creationDate.value);
    }

    console.log(`[Sync Returns] Return ${returnId}: tracking=${data.return_tracking_number} carrier=${data.return_carrier} status=${data.return_tracking_status} shipped=${data.return_shipped_date?.toISOString().slice(0,10) ?? "null"} delivered=${data.return_delivered_date?.toISOString().slice(0,10) ?? "null"}`);
  }

  // Extract refund issued date from response history
  const refundEvent = history.find((e: any) =>
    e.activity === "REFUND_ISSUED" ||
    e.activity === "REFUND_CLOSED" ||
    e.activity === "LESS_THAN_A_FULL_REFUND_ISSUED"
  );
  if (refundEvent?.creationDate?.value) {
    data.refund_issued_date = new Date(refundEvent.creationDate.value);
  } else if (actualRefund && actualRefund > 0 && (
    ret.state === "REFUND_ISSUED" ||
    ret.state === "RETURN_CLOSED" ||
    ret.status === "REFUND_ISSUED" ||
    ret.status === "LESS_THAN_A_FULL_REFUND_ISSUED" ||
    ret.state === "CLOSED"
  )) {
    // No specific event date available — leave null rather than guess
    data.refund_issued_date = null;
  }

  // Check if status indicates escalation
  if (ret.status === "ESCALATED" || ret.state === "ESCALATED") {
    data.escalated = true;
  }

  const existing = await prisma.returns.findUnique({
    where: { ebay_return_id: returnId },
  });

  if (existing) {
    await prisma.returns.update({
      where: { ebay_return_id: returnId },
      data,
    });
  } else {
    await prisma.returns.create({
      data: {
        ...data,
        ebay_return_id: returnId,
        scrape_state: "COMPLETE",
        status_scraped: ret.status ?? ret.state ?? "synced",
      },
    });
  }
}

// ============================================================
// UPSERT INQUIRY (INR)
// ============================================================

async function upsertInquiry(inq: EbayInquirySummary, token: string) {
  const inquiryId = String(inq.inquiryId);
  const itemId = inq.itemId ? String(inq.itemId) : null;

  const resolvedOrderId = await resolveOrderId(itemId, null);

  // Skip inquiries that can't be linked to an order in our database
  if (!resolvedOrderId) {
    console.log(`[Sync Inquiries] Skipping inquiry ${inquiryId} — no matching order found (item: ${itemId})`);
    return;
  }

  // Fetch full inquiry details to get tracking/delivery information
  let fullInquiry: any = null;
  try {
    fullInquiry = await getInquiry(token, inquiryId);
    // Extract delivery information from inquiry tracking details
    if (resolvedOrderId && fullInquiry?.inquiryHistoryDetails?.shipmentTrackingDetails) {
      const trackingDetails = fullInquiry.inquiryHistoryDetails.shipmentTrackingDetails;

      // Write tracking number to tracking_numbers table whenever present,
      // regardless of currentStatus — this covers cases where the seller provides
      // tracking via the INR response rather than through the normal eBay shipping flow.
      const tn = trackingDetails.trackingNumber;
      if (tn) {
        try {
          const shipment = await prisma.shipments.findFirst({ where: { order_id: resolvedOrderId } });
          if (shipment) {
            const carrier = trackingDetails.carrierName ?? trackingDetails.carrier ?? null;
            const existingTn = await prisma.tracking_numbers.findFirst({
              where: { shipment_id: shipment.id, tracking_number: tn }
            });
            if (existingTn) {
              await prisma.tracking_numbers.update({
                where: { id: existingTn.id },
                data: {
                  carrier,
                  status_text: trackingDetails.currentStatus ?? null,
                  last_seen_at: new Date()
                }
              });
            } else {
              await prisma.tracking_numbers.create({
                data: {
                  shipment_id: shipment.id,
                  tracking_number: tn,
                  carrier,
                  status_text: trackingDetails.currentStatus ?? null,
                  last_seen_at: new Date()
                }
              });
            }
            console.log(`[Sync Inquiries] Order ${resolvedOrderId}: Wrote INR tracking ${tn} (${trackingDetails.currentStatus ?? 'unknown status'})`);
          }
        } catch (err: any) {
          console.error(`[Sync Inquiries] Failed to write INR tracking for ${resolvedOrderId}:`, err.message);
        }
      }

      // Check if the tracking shows delivered status
      if (trackingDetails.currentStatus === 'DELIVERED') {
        // Look for delivery date in the history
        const history = fullInquiry.inquiryHistoryDetails?.history || [];
        let deliveryDate: Date | null = null;

        // Search history for delivery-related events or system closure
        for (const event of history) {
          const eventDate = event.date?.value;
          const action = event.action?.toLowerCase() || '';

          // Look for case expiration (usually happens after delivery confirmation)
          if (action.includes('expired') && eventDate) {
            deliveryDate = new Date(eventDate);
            break;
          }
        }

        // If we found a delivery date, update the shipment
        if (deliveryDate && resolvedOrderId) {
          try {
            const updated = await prisma.shipments.updateMany({
              where: { order_id: resolvedOrderId },
              data: {
                delivered_at: deliveryDate,
                derived_status: "delivered",
                last_refreshed_at: new Date()
              }
            });
            if (updated.count > 0) {
              console.log(`[Sync Inquiries] Order ${resolvedOrderId}: Set delivered_at from INR case expiry (${deliveryDate.toISOString().slice(0,10)})`);
            }
          } catch (err: any) {
            console.error(`[Sync Inquiries] Failed to update shipment delivery for ${resolvedOrderId}:`, err.message);
          }
        }
      }
    }
  } catch (err: any) {
    console.error(`[Sync Inquiries] Could not fetch full inquiry ${inquiryId}:`, err.message);
  }

  const creationDateStr = inq.creationDate?.value ?? null;
  const lastModifiedStr = inq.lastModifiedDate?.value ?? null;
  const respondByStr = inq.respondByDate?.value ?? null;

  const data = {
    order_id: resolvedOrderId,
    ebay_item_id: itemId,
    ebay_status: inq.inquiryStatusEnum ?? null,
    ebay_state: inq.inquiryStatusEnum ?? null,
    claim_amount: inq.claimAmount?.value ?? null,
    claim_currency: inq.claimAmount?.currency ?? null,
    creation_date: creationDateStr ? new Date(creationDateStr) : null,
    last_modified: lastModifiedStr ? new Date(lastModifiedStr) : null,
    respond_by_date: respondByStr ? new Date(respondByStr) : null,
    buyer_login_name: inq.buyer ?? null,
    escalated_to_case: inq.escalationInfo?.escalateStatus === "ESCALATED",
    case_id: inq.escalationInfo?.caseId ?? null,
    last_synced_at: new Date(),
  };

  const existing = await prisma.inr_cases.findUnique({
    where: { ebay_inquiry_id: inquiryId },
  });

  if (existing) {
    await prisma.inr_cases.update({
      where: { ebay_inquiry_id: inquiryId },
      data,
    });
  } else {
    // Clean up any stale manual INR records for this order before creating the synced one
    if (resolvedOrderId) {
      await prisma.inr_cases.deleteMany({
        where: {
          order_id: resolvedOrderId,
          ebay_inquiry_id: { equals: null },
        },
      });
      // Also delete manual records with empty string ebay_inquiry_id
      await prisma.inr_cases.deleteMany({
        where: {
          order_id: resolvedOrderId,
          ebay_inquiry_id: "",
        },
      });
    }
    await prisma.inr_cases.create({
      data: {
        ...data,
        ebay_inquiry_id: inquiryId,
        status_text: inq.inquiryStatusEnum ?? "synced",
      },
    });
  }
}

// ============================================================
// UPSERT CASE (escalated or direct INR case)
// ============================================================

async function upsertCase(cs: EbayCaseSummary, token: string) {
  const caseId = String(cs.caseId);
  const itemId = cs.itemId ? String(cs.itemId) : null;

  const resolvedOrderId = await resolveOrderId(itemId, null);

  // Skip cases that can't be linked to an order in our database
  if (!resolvedOrderId) {
    console.log(`[Sync Cases] Skipping case ${caseId} — no matching order found (item: ${itemId})`);
    return;
  }

  const creationDateStr = cs.creationDate?.value ?? null;
  const lastModifiedStr = cs.lastModifiedDate?.value ?? null;
  const respondByStr = cs.respondByDate?.value ?? null;

  // Link this case to its originating escalated return (same order + item, not yet linked)
  if (resolvedOrderId && itemId) {
    await prisma.returns.updateMany({
      where: { order_id: resolvedOrderId, ebay_item_id: itemId, escalated: true, case_id: null },
      data: { case_id: caseId },
    });

    // Ship-back tracking/label for an escalated return lives on the CASE detail,
    // not the return record — copy it onto the linked return so the UI can show
    // "label available / shipped back" instead of a bare escalated status.
    try {
      const detail = await getCaseDetail(token, caseId);
      const trk = extractCaseTracking(detail);
      if (trk) {
        await prisma.returns.updateMany({
          where: { order_id: resolvedOrderId, ebay_item_id: itemId, case_id: caseId, return_tracking_number: null },
          data: { return_tracking_number: trk.trackingNumber, return_carrier: trk.carrier, return_tracking_status: trk.currentStatus },
        });
      }
    } catch (err: any) {
      console.error(`[Sync Cases] Case ${caseId} detail fetch failed:`, err.message);
    }
  }

  // First, check if this case already exists as an escalated inquiry
  // (i.e., an inquiry was filed first, then escalated to this case)
  const existingByCase = await prisma.inr_cases.findFirst({
    where: { case_id: caseId },
  });

  if (existingByCase) {
    // Update the existing inquiry record with case details
    await prisma.inr_cases.update({
      where: { id: existingByCase.id },
      data: {
        ebay_item_id: itemId ?? existingByCase.ebay_item_id,
        order_id: resolvedOrderId ?? existingByCase.order_id,
        ebay_status: cs.caseStatusEnum ?? existingByCase.ebay_status,
        claim_amount: cs.claimAmount?.value ?? existingByCase.claim_amount,
        claim_currency: cs.claimAmount?.currency ?? existingByCase.claim_currency,
        creation_date: creationDateStr ? new Date(creationDateStr) : existingByCase.creation_date,
        last_modified: lastModifiedStr ? new Date(lastModifiedStr) : existingByCase.last_modified,
        respond_by_date: respondByStr ? new Date(respondByStr) : existingByCase.respond_by_date,
        escalated_to_case: true,
        last_synced_at: new Date(),
      },
    });
    return;
  }

  // Check if this case already exists as a direct case (stored with ebay_inquiry_id = "case-{caseId}")
  const directCaseId = `case-${caseId}`;
  const existingDirect = await prisma.inr_cases.findUnique({
    where: { ebay_inquiry_id: directCaseId },
  });

  const data = {
    order_id: resolvedOrderId,
    ebay_item_id: itemId,
    ebay_status: cs.caseStatusEnum ?? null,
    ebay_state: cs.caseStatusEnum ?? null,
    claim_amount: cs.claimAmount?.value ?? null,
    claim_currency: cs.claimAmount?.currency ?? null,
    creation_date: creationDateStr ? new Date(creationDateStr) : null,
    last_modified: lastModifiedStr ? new Date(lastModifiedStr) : null,
    respond_by_date: respondByStr ? new Date(respondByStr) : null,
    buyer_login_name: cs.buyer ?? null,
    escalated_to_case: true,
    case_id: caseId,
    last_synced_at: new Date(),
  };

  if (existingDirect) {
    await prisma.inr_cases.update({
      where: { ebay_inquiry_id: directCaseId },
      data,
    });
  } else {
    // Clean up any stale manual INR records for this order before creating the synced one
    const effectiveOrderId = resolvedOrderId;
    if (effectiveOrderId) {
      await prisma.inr_cases.deleteMany({
        where: {
          order_id: effectiveOrderId,
          ebay_inquiry_id: { equals: null },
        },
      });
      await prisma.inr_cases.deleteMany({
        where: {
          order_id: effectiveOrderId,
          ebay_inquiry_id: "",
        },
      });
    }
    await prisma.inr_cases.create({
      data: {
        ...data,
        ebay_inquiry_id: directCaseId,
        status_text: cs.caseStatusEnum ?? "synced",
      },
    });
  }
}
