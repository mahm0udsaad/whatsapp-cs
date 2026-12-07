/**
 * What the AI reply worker does when the model call fails (Gemini 503 "high
 * demand", quota, timeout, bad output...).
 *
 * Rule: an error is NEVER sent to the customer as a WhatsApp message. The
 * inbound message is handed to the humans instead: a pending `escalation`
 * order with reason `ai_error` is created (which pushes on-duty agents and
 * shows the red banner in the chat), and the job is completed with the error
 * recorded so it is not retried into a late, duplicate reply.
 */

import { createOrder as defaultCreateOrder, type CreateOrderInput } from "@/lib/order-manager";
import { adminSupabaseClient } from "@/lib/supabase/admin";

export const AI_ERROR_ESCALATION_REASON = "ai_error";

/** Short, log-safe description of a model error (no URLs, one line, ≤160 chars). */
export function summarizeAiError(error: unknown): string {
  const raw =
    error instanceof Error ? error.message : typeof error === "string" ? error : "unknown error";
  const status = raw.match(/\[(\d{3})[^\]]*\]/)?.[1];
  const cleaned = raw
    .replace(/\[GoogleGenerativeAI Error\]:?\s*/gi, "")
    .replace(/Error fetching from\s+\S+:?\s*/gi, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const text = status && !cleaned.startsWith(status) ? `${status} ${cleaned}` : cleaned;
  return (text || "unknown error").slice(0, 160);
}

export interface AiFailureInput {
  jobId: string;
  restaurantId: string;
  conversationId: string;
  customerPhone: string;
  customerName?: string | null;
  inboundContent: string;
  error: unknown;
}

export interface AiFailureDeps {
  createOrder?: (input: CreateOrderInput) => Promise<string | null>;
  completeJob?: (jobId: string, lastError: string) => Promise<void>;
}

async function defaultCompleteJob(jobId: string, lastError: string): Promise<void> {
  await adminSupabaseClient
    .from("ai_reply_jobs")
    .update({
      status: "completed",
      processed_at: new Date().toISOString(),
      last_error: lastError,
    })
    .eq("id", jobId);
}

/**
 * Hand the conversation to the humans after a model failure. Never throws:
 * if creating the escalation fails we still complete the job, because a
 * retry could send a stale reply minutes later.
 */
export async function escalateAiFailure(
  input: AiFailureInput,
  deps: AiFailureDeps = {}
): Promise<{ orderId: string | null; lastError: string }> {
  const createOrder = deps.createOrder ?? defaultCreateOrder;
  const completeJob = deps.completeJob ?? defaultCompleteJob;
  const summary = summarizeAiError(input.error);
  const lastError = `${AI_ERROR_ESCALATION_REASON}: ${summary}`;

  let orderId: string | null = null;
  try {
    orderId = await createOrder({
      restaurantId: input.restaurantId,
      conversationId: input.conversationId,
      customerPhone: input.customerPhone,
      customerName: input.customerName ?? null,
      type: "escalation",
      details: input.inboundContent,
      escalationReason: AI_ERROR_ESCALATION_REASON,
      priority: "urgent",
    });
  } catch (e) {
    console.error(
      `[ai-reply] could not escalate AI failure for conversation ${input.conversationId}:`,
      e instanceof Error ? e.message : e
    );
  }

  try {
    await completeJob(input.jobId, lastError);
  } catch (e) {
    console.error(
      `[ai-reply] could not complete job ${input.jobId} after AI failure:`,
      e instanceof Error ? e.message : e
    );
  }

  return { orderId, lastError };
}
