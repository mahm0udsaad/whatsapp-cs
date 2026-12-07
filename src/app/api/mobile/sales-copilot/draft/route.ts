/**
 * POST /api/mobile/sales-copilot/draft
 *
 * Mobile entry point for the sales copilot (reps work in the Expo app).
 * Same contract as /api/dashboard/sales-copilot/draft: returns drafts only,
 * never sends. Body: { conversationId } or { transcript, restaurantId }.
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
    console.error("[sales-copilot] mobile draft failed:", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "Draft generation failed" }, { status: 500 });
  }
}
