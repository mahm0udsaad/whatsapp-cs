/**
 * Server-side glue for the sales copilot, shared by the dashboard routes
 * (/api/dashboard/sales-copilot/*) and the mobile routes
 * (/api/mobile/sales-copilot/*). Route files only do auth (user id) and
 * turn a ServiceResult into a NextResponse.
 *
 * Invariants:
 * - Never sends anything. Drafts are text for a human rep.
 * - Tenant isolation: every read and write is scoped to a restaurant the
 *   caller owns or is an active team member of.
 * - Gated per tenant by SALES_COPILOT_RESTAURANT_IDS.
 * - Runs only on an explicit rep request, never in the webhook.
 */

import { adminSupabaseClient } from "@/lib/supabase/admin";
import { getRestaurantForUserId } from "@/lib/tenant";
import {
  createGeminiComplete,
  generateSalesDrafts,
  SALES_COPILOT_DEFAULT_MODEL,
  type CompleteFn,
  type LeadContext,
  type SalesDraftResult,
} from "@/lib/sales-copilot";
import { loadPriceBook } from "@/lib/sales-playbook";
import {
  parseWhatsAppTranscript,
  type SalesMessage,
  type SalesMessageKind,
} from "@/lib/sales-signals";
import type { SalesDraftKind, SalesDraftStatus } from "@/lib/types";

export type ServiceResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string };

const fail = (status: number, error: string): ServiceResult<never> => ({ ok: false, status, error });

export interface SalesDraftBody {
  conversationId?: string;
  /** A chat pasted from the WhatsApp Business app. */
  transcript?: string;
  /** For transcript mode: which restaurant the rep is working for. */
  restaurantId?: string;
  repNames?: string[];
  repName?: string;
  kind?: SalesDraftKind;
  instruction?: string;
  lead?: LeadContext;
}

export interface SalesDraftFeedbackBody {
  status?: SalesDraftStatus;
  chosenVariant?: number | null;
  finalText?: string | null;
  note?: string | null;
}

const KINDS: SalesDraftKind[] = ["opener", "reply", "follow_up"];
const FEEDBACK_STATUSES: SalesDraftStatus[] = ["used", "edited", "rejected"];
export const MAX_TRANSCRIPT_CHARS = 60_000;
const MAX_INSTRUCTION_CHARS = 500;
const MAX_FINAL_TEXT_CHARS = 4096;

export function isSalesCopilotEnabled(
  restaurantId: string,
  raw: string | undefined = process.env.SALES_COPILOT_RESTAURANT_IDS
): boolean {
  return (raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(restaurantId);
}

export function kindFromMessageType(t: string | null): SalesMessageKind {
  if (t === "voice" || t === "audio") return "voice";
  if (t === "image") return "image";
  if (t === "video") return "video";
  if (t === "document" || t === "file") return "document";
  return "text";
}

/** Owner of the restaurant, or an active team member of it. */
export async function canAccessRestaurant(userId: string, restaurantId: string): Promise<boolean> {
  const [{ data: member }, { data: restaurant }] = await Promise.all([
    adminSupabaseClient
      .from("team_members")
      .select("id")
      .eq("user_id", userId)
      .eq("restaurant_id", restaurantId)
      .eq("is_active", true)
      .maybeSingle(),
    adminSupabaseClient.from("restaurants").select("owner_id").eq("id", restaurantId).maybeSingle(),
  ]);
  return !!member || (!!restaurant && restaurant.owner_id === userId);
}

/** Is the copilot available to this user for this restaurant? Used to show or hide the UI. */
export async function getSalesCopilotStatus(
  userId: string,
  restaurantId: string | null | undefined
): Promise<ServiceResult<{ enabled: boolean }>> {
  if (!restaurantId) return fail(400, "restaurantId required");
  if (!(await canAccessRestaurant(userId, restaurantId))) {
    return fail(403, "Forbidden: not a member of this tenant");
  }
  return { ok: true, data: { enabled: isSalesCopilotEnabled(restaurantId) } };
}

export async function createSalesDraftForUser(
  userId: string,
  body: SalesDraftBody,
  deps: { complete?: CompleteFn; model?: string } = {}
): Promise<ServiceResult<SalesDraftResult & { draftId: string | null }>> {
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
    if (!conv) return fail(404, "Conversation not found");
    restaurantId = conv.restaurant_id as string;
    conversationId = conv.id as string;
    if (!(await canAccessRestaurant(userId, restaurantId))) {
      return fail(403, "Forbidden: not a member of this tenant");
    }
    if (!isSalesCopilotEnabled(restaurantId)) {
      return fail(403, "Sales copilot is not enabled for this account");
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
    if (body.transcript.length > MAX_TRANSCRIPT_CHARS) return fail(400, "Transcript too long");
    if (body.restaurantId) {
      if (!(await canAccessRestaurant(userId, body.restaurantId))) {
        return fail(403, "Forbidden: not a member of this tenant");
      }
      restaurantId = body.restaurantId;
    } else {
      const restaurant = await getRestaurantForUserId(userId);
      if (!restaurant) return fail(403, "No restaurant");
      restaurantId = restaurant.id;
    }
    if (!isSalesCopilotEnabled(restaurantId)) {
      return fail(403, "Sales copilot is not enabled for this account");
    }
    messages = parseWhatsAppTranscript(body.transcript, (body.repNames ?? []).slice(0, 10)).messages;
  } else {
    return fail(400, "conversationId or transcript required");
  }

  const model = deps.model || process.env.SALES_COPILOT_MODEL || SALES_COPILOT_DEFAULT_MODEL;
  const result = await generateSalesDrafts(
    {
      messages,
      kind,
      repName: typeof body.repName === "string" ? body.repName.slice(0, 60) : null,
      instruction:
        typeof body.instruction === "string" ? body.instruction.slice(0, MAX_INSTRUCTION_CHARS) : null,
      lead: body.lead,
      priceBook: loadPriceBook(),
    },
    { complete: deps.complete ?? createGeminiComplete(model), model }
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
      created_by_user_id: userId,
    })
    .select("id")
    .maybeSingle();
  if (saveError) {
    console.warn("[sales-copilot] draft not logged:", saveError.message);
  } else {
    draftId = (saved?.id as string) ?? null;
  }

  return { ok: true, data: { draftId, ...result } };
}

/** Validate a feedback body. Pure, exported for tests. */
export function parseFeedbackBody(
  body: SalesDraftFeedbackBody,
  variantCount: number
): ServiceResult<{
  status: SalesDraftStatus;
  chosen_variant: number | null;
  final_text: string | null;
  feedback_note: string | null;
}> {
  if (!body.status || !FEEDBACK_STATUSES.includes(body.status)) {
    return fail(400, "status must be used, edited or rejected");
  }
  let chosen: number | null = null;
  if (body.chosenVariant !== undefined && body.chosenVariant !== null) {
    if (
      !Number.isInteger(body.chosenVariant) ||
      body.chosenVariant < 0 ||
      body.chosenVariant >= variantCount
    ) {
      return fail(400, "chosenVariant out of range");
    }
    chosen = body.chosenVariant;
  }
  if (body.status !== "rejected" && chosen === null) {
    return fail(400, "chosenVariant required when a draft is used or edited");
  }
  const finalText =
    typeof body.finalText === "string" && body.finalText.trim()
      ? body.finalText.trim().slice(0, MAX_FINAL_TEXT_CHARS)
      : null;
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 500) : null;
  return {
    ok: true,
    data: { status: body.status, chosen_variant: chosen, final_text: finalText, feedback_note: note },
  };
}

export async function recordSalesDraftFeedback(
  userId: string,
  draftId: string,
  body: SalesDraftFeedbackBody
): Promise<ServiceResult<{ id: string; status: SalesDraftStatus }>> {
  const { data: draft, error } = await adminSupabaseClient
    .from("sales_drafts")
    .select("id, restaurant_id, variants")
    .eq("id", draftId)
    .maybeSingle();
  if (error) return fail(503, "Draft log is not available");
  if (!draft) return fail(404, "Draft not found");
  if (!(await canAccessRestaurant(userId, draft.restaurant_id as string))) {
    return fail(403, "Forbidden: not a member of this tenant");
  }

  const variants = Array.isArray(draft.variants) ? draft.variants : [];
  const parsed = parseFeedbackBody(body, variants.length);
  if (!parsed.ok) return parsed;

  const { error: updateError } = await adminSupabaseClient
    .from("sales_drafts")
    .update({ ...parsed.data, updated_at: new Date().toISOString() })
    .eq("id", draftId)
    .eq("restaurant_id", draft.restaurant_id as string);
  if (updateError) return fail(500, "Could not save feedback");
  return { ok: true, data: { id: draftId, status: parsed.data.status } };
}
