/**
 * POST /api/dashboard/sales-copilot/draft
 *
 * Drafts the next sales message for a human rep. NEVER sends anything: the
 * response is text for the rep to review, edit and send themselves.
 *
 * Body (one of):
 *   { conversationId, kind?, instruction?, repName?, lead? }
 *   { transcript, repNames?, kind?, instruction?, repName?, lead? }  // pasted WhatsApp chat
 *
 * Auth: Supabase cookie session; caller must be the owner or an active team
 * member of the conversation's restaurant. Gated per tenant by
 * SALES_COPILOT_RESTAURANT_IDS (comma-separated restaurant ids).
 * LLM work runs on explicit rep request only — never in the webhook.
 */

import { NextRequest, NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { adminSupabaseClient } from "@/lib/supabase/admin";
import { getRestaurantForUserId } from "@/lib/tenant";
import {
  createGeminiComplete,
  generateSalesDrafts,
  SALES_COPILOT_DEFAULT_MODEL,
  type LeadContext,
} from "@/lib/sales-copilot";
import { loadPriceBook } from "@/lib/sales-playbook";
import { parseWhatsAppTranscript, type SalesMessage, type SalesMessageKind } from "@/lib/sales-signals";
import type { SalesDraftKind } from "@/lib/types";

interface DraftBody {
  conversationId?: string;
  transcript?: string;
  repNames?: string[];
  repName?: string;
  kind?: SalesDraftKind;
  instruction?: string;
  lead?: LeadContext;
}

const KINDS: SalesDraftKind[] = ["opener", "reply", "follow_up"];

function isSalesCopilotEnabled(
  restaurantId: string,
  raw: string | undefined = process.env.SALES_COPILOT_RESTAURANT_IDS
): boolean {
  return (raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(restaurantId);
}

function kindFromMessageType(t: string | null): SalesMessageKind {
  if (t === "voice" || t === "audio") return "voice";
  if (t === "image") return "image";
  if (t === "video") return "video";
  if (t === "document" || t === "file") return "document";
  return "text";
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = (await request.json().catch(() => ({}))) as DraftBody;
    const kind = body.kind && KINDS.includes(body.kind) ? body.kind : undefined;

    let restaurantId: string;
    let conversationId: string | null = null;
    let messages: SalesMessage[];

    if (body.conversationId) {
      const { data: conv } = await adminSupabaseClient
        .from("conversations")
        .select("id, restaurant_id")
        .eq("id", body.conversationId)
        .maybeSingle();
      if (!conv) return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
      restaurantId = conv.restaurant_id as string;
      conversationId = conv.id as string;

      const [{ data: member }, { data: restaurant }] = await Promise.all([
        adminSupabaseClient
          .from("team_members")
          .select("id")
          .eq("user_id", user.id)
          .eq("restaurant_id", restaurantId)
          .eq("is_active", true)
          .maybeSingle(),
        adminSupabaseClient.from("restaurants").select("owner_id").eq("id", restaurantId).maybeSingle(),
      ]);
      if (!member && restaurant?.owner_id !== user.id) {
        return NextResponse.json({ error: "Forbidden: not a member of this tenant" }, { status: 403 });
      }

      // Tenant-scoped: only this conversation's messages, most recent 60.
      const { data: rows } = await adminSupabaseClient
        .from("messages")
        .select("role, content, message_type, created_at")
        .eq("conversation_id", conversationId)
        .in("role", ["customer", "agent"])
        .order("created_at", { ascending: false })
        .limit(60);
      messages = (rows || []).reverse().map((r) => ({
        from: r.role === "agent" ? "us" : "lead",
        text: (r.content as string) || "",
        at: r.created_at ? new Date(r.created_at as string) : null,
        kind: kindFromMessageType(r.message_type as string | null),
      }));
    } else if (typeof body.transcript === "string") {
      if (body.transcript.length > 60_000) {
        return NextResponse.json({ error: "Transcript too long" }, { status: 400 });
      }
      const restaurant = await getRestaurantForUserId(user.id);
      if (!restaurant) return NextResponse.json({ error: "No restaurant" }, { status: 403 });
      restaurantId = restaurant.id;
      messages = parseWhatsAppTranscript(body.transcript, body.repNames ?? []).messages;
    } else {
      return NextResponse.json({ error: "conversationId or transcript required" }, { status: 400 });
    }

    if (!isSalesCopilotEnabled(restaurantId)) {
      return NextResponse.json({ error: "Sales copilot is not enabled for this account" }, { status: 403 });
    }

    const model = process.env.SALES_COPILOT_MODEL || SALES_COPILOT_DEFAULT_MODEL;
    const result = await generateSalesDrafts(
      {
        messages,
        kind,
        repName: body.repName ?? null,
        instruction: body.instruction ?? null,
        lead: body.lead,
        priceBook: loadPriceBook(),
      },
      { complete: createGeminiComplete(model), model }
    );

    // Best-effort log for evaluation. The migration may not be applied yet;
    // drafting must still work without it.
    let draftId: string | null = null;
    const { data: saved, error: saveError } = await adminSupabaseClient
      .from("sales_drafts")
      .insert({
        restaurant_id: restaurantId,
        conversation_id: conversationId,
        source: conversationId ? "conversation" : "transcript",
        kind: result.kind,
        situation: result.situation,
        variants: result.variants,
        warnings: result.warnings,
        exemplar_ids: result.exemplarIds,
        model: result.model,
        prompt_version: result.promptVersion,
        created_by_user_id: user.id,
      })
      .select("id")
      .maybeSingle();
    if (saveError) {
      console.warn("[sales-copilot] draft not logged:", saveError.message);
    } else {
      draftId = (saved?.id as string) ?? null;
    }

    return NextResponse.json({ draftId, ...result });
  } catch (error) {
    console.error("[sales-copilot] draft failed:", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "Draft generation failed" }, { status: 500 });
  }
}
