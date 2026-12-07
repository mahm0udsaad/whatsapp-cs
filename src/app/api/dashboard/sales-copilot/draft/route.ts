/**
 * POST /api/dashboard/sales-copilot/draft
 *
 * Drafts the next sales message for a human rep. NEVER sends anything: the
 * response is text for the rep to review, edit and send themselves.
 *
 * Body (one of):
 *   { conversationId, kind?, instruction?, repName?, lead? }
 *   { transcript, restaurantId?, repNames?, kind?, instruction?, repName?, lead? }  // pasted WhatsApp chat
 *
 * Auth: Supabase session (cookie or Bearer); the caller must be the owner or
 * an active team member of the restaurant. Gated per tenant by
 * SALES_COPILOT_RESTAURANT_IDS. Logic lives in src/lib/sales-copilot-service.ts.
 */

import { NextRequest, NextResponse } from "next/server";
import { assertAuthenticated } from "@/lib/mobile-auth";
import { createSalesDraftForUser, type SalesDraftBody } from "@/lib/sales-copilot-service";

export async function POST(request: NextRequest) {
  try {
    const authed = await assertAuthenticated();
    if (authed instanceof NextResponse) return authed;
    const body = (await request.json().catch(() => ({}))) as SalesDraftBody;
    const r = await createSalesDraftForUser(authed.user.id, body);
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    return NextResponse.json(r.data);
  } catch (error) {
    console.error("[sales-copilot] draft failed:", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "Draft generation failed" }, { status: 500 });
  }
}
