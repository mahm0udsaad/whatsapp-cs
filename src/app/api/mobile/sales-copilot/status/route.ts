/**
 * GET /api/mobile/sales-copilot/status?restaurantId=...
 *
 * { enabled } — whether the sales copilot UI should be shown for this
 * restaurant. Only tenants listed in SALES_COPILOT_RESTAURANT_IDS see it.
 */

import { NextRequest, NextResponse } from "next/server";
import { assertAuthenticated } from "@/lib/mobile-auth";
import { getSalesCopilotStatus } from "@/lib/sales-copilot-service";

export async function GET(request: NextRequest) {
  try {
    const authed = await assertAuthenticated();
    if (authed instanceof NextResponse) return authed;
    const restaurantId = request.nextUrl.searchParams.get("restaurantId");
    const r = await getSalesCopilotStatus(authed.user.id, restaurantId);
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    return NextResponse.json(r.data);
  } catch (error) {
    console.error("[sales-copilot] status failed:", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "Status check failed" }, { status: 500 });
  }
}
