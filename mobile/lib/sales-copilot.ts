/**
 * Pure helpers for the sales copilot UI (no React, no network) so they can be
 * unit-tested with jest.
 */

import type { SalesDraftFeedback, SalesDraftKind } from "./api";

/** Arabic label for the situation the server classified. */
export const SITUATION_LABELS: Record<string, string> = {
  new_lead: "عميل جديد — أول رسالة",
  opener_no_reply: "ما رد على أول رسالة",
  auto_reply_only: "وصلت ردود آلية فقط",
  gone_quiet: "العميل سكت",
  price_question: "يسأل عن السعر",
  meeting_scheduling: "ترتيب اجتماع",
  call_requested: "طلب اتصال",
  timing_objection: "مو الحين / توقيت",
  gatekeeper: "رد موظف أو استقبال",
  trial_active: "في فترة التجربة",
  trial_last_day: "آخر يوم في التجربة",
  post_sale: "عميل حالي — بعد الدفع",
  general_reply: "رد على رسالة العميل",
};

export function situationLabel(situation: string): string {
  return SITUATION_LABELS[situation] ?? situation;
}

export type KindChoice = "auto" | SalesDraftKind;

export const KIND_CHOICES: { value: KindChoice; label: string }[] = [
  { value: "auto", label: "تلقائي" },
  { value: "opener", label: "أول رسالة" },
  { value: "reply", label: "رد" },
  { value: "follow_up", label: "متابعة" },
];

/** What the rep picked from a draft, remembered until they press send. */
export interface PickedDraft {
  draftId: string;
  variantIndex: number;
  text: string;
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Feedback to log once the rep sends: "used" if they sent the variant as is
 * (whitespace ignored), "edited" otherwise. Null when there is nothing to log
 * (no draft picked, or the composer was cleared and something unrelated sent).
 */
export function feedbackForSend(
  picked: PickedDraft | null,
  sentText: string
): SalesDraftFeedback | null {
  if (!picked || !picked.draftId) return null;
  const sent = squash(sentText);
  if (!sent) return null;
  const original = squash(picked.text);
  return {
    status: sent === original ? "used" : "edited",
    chosenVariant: picked.variantIndex,
    finalText: sentText.trim(),
  };
}

/**
 * Split the "names the rep uses in WhatsApp" field into a clean list
 * ("سلمى، Nehgz Hub" → ["سلمى", "Nehgz Hub"]).
 */
export function parseRepNames(raw: string): string[] {
  return raw
    .split(/[,،\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 10);
}

/** Keep the paste under the server cap (60k chars) by dropping the oldest part. */
export const MAX_TRANSCRIPT_CHARS = 60_000;
export function clampTranscript(raw: string): string {
  if (raw.length <= MAX_TRANSCRIPT_CHARS) return raw;
  const tail = raw.slice(raw.length - MAX_TRANSCRIPT_CHARS);
  const nl = tail.indexOf("\n");
  return nl >= 0 ? tail.slice(nl + 1) : tail;
}
