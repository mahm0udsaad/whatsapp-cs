/**
 * AI sales agent: the bot replies to leads by itself, using the sales
 * playbook (rules + real won/ignored exemplars + situation classifier +
 * confirmed price list) instead of the generic customer-service prompt.
 *
 * Enabled per tenant with SALES_AGENT_RESTAURANT_IDS (separate from the
 * copilot flag, so drafting for reps can be on without auto-replies).
 *
 * The bot sends one reply and hands the lead to a human when:
 * - the lead wants a call or a meeting, or asks for a person (reply + alert),
 * - the lead is already a paying client (reply + alert),
 * - the model is unsure / says a teammate will follow up (reply + alert),
 * - the message is a complaint or refund/cancel (no reply, alert only),
 * - no safe sendable text came back (placeholder, blocked) (no reply, alert
 *   with the draft so the rep can send it with one tap).
 */

import { classifyEscalation } from "@/lib/escalation-classifier";
import {
  createGeminiComplete,
  generateSalesDrafts,
  SALES_COPILOT_DEFAULT_MODEL,
  type CompleteFn,
  type SalesDraftResult,
} from "@/lib/sales-copilot";
import { loadPriceBook } from "@/lib/sales-playbook";
import type { SalesMessage, SalesMessageKind, SalesSituation } from "@/lib/sales-signals";

export type HandoffPriority = "normal" | "urgent";
export interface Handoff {
  reason: string;
  priority: HandoffPriority;
}

export type SalesAutoDecision =
  | {
      action: "send";
      text: string;
      situation: SalesSituation;
      /** Also alert a human (the reply still goes out). */
      handoff: Handoff | null;
    }
  | {
      action: "escalate";
      situation: SalesSituation;
      handoff: Handoff;
      /** Best draft for the rep to approve/edit, if any. */
      draft: string | null;
    };

export function isSalesAgentEnabled(
  restaurantId: string,
  raw: string | undefined = process.env.SALES_AGENT_RESTAURANT_IDS
): boolean {
  return (raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(restaurantId);
}

/** Situations where a human must follow up even though the bot replied. */
export const SITUATION_HANDOFF: Partial<Record<SalesSituation, Handoff>> = {
  call_requested: { reason: "lead_wants_call", priority: "urgent" },
  meeting_scheduling: { reason: "lead_meeting", priority: "normal" },
  post_sale: { reason: "paying_client", priority: "normal" },
};

/** Any "[...]" fill-in slot, e.g. [السعر], [رقم], [الاسم]. Never sent to a lead. */
export function hasPlaceholder(text: string): boolean {
  return /\[[^\]\n]{1,30}\]/.test(text);
}

export function decideSalesAutoReply(
  result: SalesDraftResult,
  customerMessage: string
): SalesAutoDecision {
  const situation = result.situation;
  const sendable = result.variants.find((v) => !hasPlaceholder(v.text)) ?? null;
  const draft = sendable?.text ?? result.variants[0]?.text ?? null;

  // Customer-side intent first (complaint, asks for a person). RAG-based
  // "knowledge gap" checks don't apply: the playbook is the grounding here.
  const esc = classifyEscalation({
    customerMessage,
    aiReply: sendable?.text ?? "",
    ragChunkCount: 1,
    ragTopScore: null,
  });
  if (esc.shouldEscalate && esc.reason === "sensitive") {
    return { action: "escalate", situation, handoff: { reason: "sensitive", priority: "urgent" }, draft };
  }

  if (!sendable) {
    return {
      action: "escalate",
      situation,
      handoff: { reason: "sales_needs_human", priority: "normal" },
      draft,
    };
  }

  let handoff: Handoff | null = SITUATION_HANDOFF[situation] ?? null;
  if (esc.shouldEscalate && esc.reason === "customer_asked_human") {
    handoff = { reason: "customer_asked_human", priority: "urgent" };
  } else if (!handoff && esc.shouldEscalate && esc.reason === "knowledge_gap") {
    handoff = { reason: "knowledge_gap", priority: "normal" };
  }

  return { action: "send", text: sendable.text, situation, handoff };
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export interface DbMessageRow {
  role: string;
  content: string | null;
  message_type: string | null;
  metadata: unknown;
  created_at: string | null;
}

function kindOf(t: string | null): SalesMessageKind {
  if (t === "voice" || t === "audio") return "voice";
  if (t === "image") return "image";
  if (t === "video") return "video";
  if (t === "document" || t === "file") return "document";
  return "text";
}

/**
 * Map stored messages (oldest first) to the sales classifier's shape. Button
 * taps show their title instead of the raw "[user_action:id]" token, and the
 * bot's interactive messages show their body.
 */
export function toSalesMessages(rows: DbMessageRow[]): SalesMessage[] {
  const out: SalesMessage[] = [];
  for (const r of rows) {
    if (r.role !== "customer" && r.role !== "agent") continue;
    let text = r.content ?? "";
    const meta = (r.metadata ?? null) as {
      tap?: { title?: string | null };
      interactive?: { body?: string };
    } | null;
    if (r.role === "customer" && r.message_type === "interactive_reply") {
      text = meta?.tap?.title?.trim() || text.replace(/\[user_action:[^\]]*\]/g, "").trim() || text;
    }
    if (r.role === "agent" && r.message_type === "interactive" && meta?.interactive?.body) {
      text = meta.interactive.body;
    }
    out.push({
      from: r.role === "agent" ? "us" : "lead",
      text,
      at: r.created_at ? new Date(r.created_at) : null,
      kind: r.message_type === "interactive_reply" || r.message_type === "interactive" ? "text" : kindOf(r.message_type),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Model call with a fallback (the lite preview model returns 503 under load)
// ---------------------------------------------------------------------------

export const SALES_AGENT_FALLBACK_MODEL = "gemini-2.5-flash";

export function withFallback(primary: CompleteFn, fallback: CompleteFn | null): CompleteFn {
  return async (args) => {
    try {
      return await primary(args);
    } catch (e) {
      if (!fallback) throw e;
      console.warn(
        "[sales-agent] primary model failed, trying fallback:",
        e instanceof Error ? e.message.slice(0, 200) : e
      );
      return fallback(args);
    }
  };
}

export interface RunSalesAgentInput {
  history: SalesMessage[];
  customerMessage: string;
  knowledge?: string | null;
  businessBrief?: string | null;
  now?: Date;
}

/** Generate and decide. Throws only if every model attempt failed. */
export async function runSalesAgent(
  input: RunSalesAgentInput,
  deps: { complete?: CompleteFn } = {}
): Promise<{ decision: SalesAutoDecision; result: SalesDraftResult }> {
  const primaryModel = process.env.SALES_AGENT_MODEL || process.env.SALES_COPILOT_MODEL || SALES_COPILOT_DEFAULT_MODEL;
  const fallbackModel = process.env.SALES_AGENT_FALLBACK_MODEL || SALES_AGENT_FALLBACK_MODEL;
  const complete =
    deps.complete ??
    withFallback(
      createGeminiComplete(primaryModel),
      fallbackModel && fallbackModel !== primaryModel ? createGeminiComplete(fallbackModel) : null
    );

  const result = await generateSalesDrafts(
    {
      messages: input.history,
      mode: "auto",
      knowledge: input.knowledge ?? null,
      businessBrief: input.businessBrief ?? null,
      priceBook: loadPriceBook(),
      now: input.now,
    },
    { complete, model: primaryModel }
  );
  return { decision: decideSalesAutoReply(result, input.customerMessage), result };
}
