/**
 * PATCH /api/dashboard/sales-copilot/drafts/:id
 *
 * Records what the rep did with a draft, for evaluation:
 *   { status: "used" | "edited" | "rejected", chosenVariant?, finalText?, note? }
 * Scoped to a restaurant the caller owns or is an active member of.
 */

import { NextRequest, NextResponse } from "next/server";
import { assertAuthenticated } from "@/lib/mobile-auth";
import { recordSalesDraftFeedback, type SalesDraftFeedbackBody } from "@/lib/sales-copilot-service";

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const authed = await assertAuthenticated();
    if (authed instanceof NextResponse) return authed;
    const { id } = await params;
    const body = (await request.json().catch(() => ({}))) as SalesDraftFeedbackBody;
    const r = await recordSalesDraftFeedback(authed.user.id, id, body);
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    return NextResponse.json(r.data);
  } catch (error) {
    console.error("[sales-copilot] feedback failed:", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "Feedback failed" }, { status: 500 });
  }
}
