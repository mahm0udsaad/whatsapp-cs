/**
 * Sales-conversation signals for the sales copilot (مساعد المبيعات).
 *
 * Pure functions only (no I/O) so they are unit-testable and reusable from the
 * dashboard API, the mobile API and offline analysis scripts.
 *
 *  - isLikelyAutoReply: salons almost all run a WhatsApp Business greeting /
 *    away message. In the Dec-2026 analysis 61% of "first customer messages"
 *    on the Twilio side and most "replies" on the sales number were these
 *    auto-replies, so they must never be mistaken for a human answer.
 *  - computeChatMetrics: who started, human turns, dialogue yes/no, reply lag.
 *  - classifySalesSituation: maps a conversation to the situation the copilot
 *    drafts for (opener, price question, trial last day, ...).
 *  - parseWhatsAppTranscript: turns a pasted / exported WhatsApp chat into
 *    SalesMessage[] so reps can use the copilot on chats that live in the
 *    WhatsApp Business app rather than in our DB.
 *
 * See docs/sales-agent/analysis-2026-12.md and docs/sales-agent/design.md.
 */

import type { SalesDraftKind } from "./types";

export type SalesRole = "us" | "lead";
export type SalesMessageKind = "text" | "voice" | "image" | "document" | "video" | "other";

export interface SalesMessage {
  from: SalesRole;
  text: string;
  at?: Date | null;
  kind?: SalesMessageKind;
}

export type SalesSituation =
  | "new_lead"
  | "opener_no_reply"
  | "auto_reply_only"
  | "gone_quiet"
  | "price_question"
  | "meeting_scheduling"
  | "call_requested"
  | "timing_objection"
  | "gatekeeper"
  | "trial_active"
  | "trial_last_day"
  | "post_sale"
  | "general_reply";

export const SALES_SITUATIONS: readonly SalesSituation[] = [
  "new_lead",
  "opener_no_reply",
  "auto_reply_only",
  "gone_quiet",
  "price_question",
  "meeting_scheduling",
  "call_requested",
  "timing_objection",
  "gatekeeper",
  "trial_active",
  "trial_last_day",
  "post_sale",
  "general_reply",
] as const;

// ---------------------------------------------------------------------------
// Text normalisation
// ---------------------------------------------------------------------------

const ARABIC_INDIC = "٠١٢٣٤٥٦٧٨٩";
const PERSIAN_INDIC = "۰۱۲۳۴۵۶۷۸۹";
// Bidi marks / isolates WhatsApp sprinkles around numbers and names.
const BIDI = /[‎‏‪-‮⁦-⁩﻿]/g;

/** Convert Arabic-Indic / Persian digits to ASCII and strip bidi control marks. */
export function normalizeDigits(input: string): string {
  let out = "";
  for (const ch of input.replace(BIDI, "")) {
    const a = ARABIC_INDIC.indexOf(ch);
    if (a >= 0) {
      out += String(a);
      continue;
    }
    const p = PERSIAN_INDIC.indexOf(ch);
    out += p >= 0 ? String(p) : ch;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Auto-reply detection
// ---------------------------------------------------------------------------

/**
 * Phrases seen in real salon greeting / away messages (Dec-2026 sample).
 * Kept deliberately specific: a false positive hides a real human reply,
 * which is worse than a missed auto-reply.
 */
const AUTO_REPLY_PATTERNS: RegExp[] = [
  /(شكرا|شكراً|شكرًا)\s*(لك|لكم|لكِ)?\s*(على|علي)\s*(تواصلك|تواصلكم|رسالتك|رسالتكم|اتصالك)/,
  /نشكر\s*(اتصالك|تواصلك|تواصلكم)/,
  /(سيتم|سوف يتم|راح يتم)\s*(الرد|التواصل)/,
  /(سنرد|نرد)\s*(عليك|عليكم)\s*(في|ب)?\s*(أقرب|اقرب|أسرع|اسرع)/,
  /(لسنا|غير)\s*متوفرين/,
  /(أوقات|اوقات|ساعات)\s*(العمل|الدوام)/,
  /(يرجى|نرجو|الرجاء|يسعدنا)\s*(تعبئة|اخبارنا|إخبارنا|إخبارنا|ارسال|إرسال)/,
  /(أهلاً|اهلاً|أهلا|اهلا|أهلًا|مرحبا|مرحبًا|مرحباً)\s*(وسهلاً|وسهلا)?\s*(بك|بكم|بكِ)\s*(عزيزتي\s*)?(في|ب)\s+\S/,
  /(تآنسونا|نورتوا|نورتونا)/,
  /لا\s*يعتبر\s*الرد/,
  /thank\s*you\s*for\s*(contacting|your\s*message|reaching)/i,
  /welcome\s*to\s+\S/i,
  /we\s*(are|'re)\s*(currently\s*)?(away|closed|unavailable)/i,
  /how\s*can\s*we\s*help/i,
  /(كيف|كيف\s*يمكننا|كيف\s*اقدر|كيف\s*أقدر)\s*(نساعدك|مساعدتك|نخدمك|اساعدك|أساعدك)/,
  /بما\s*يمكننا\s*القيام\s*به/,
];

/** True when a lead message looks like a WhatsApp Business greeting/away auto-reply. */
export function isLikelyAutoReply(text: string): boolean {
  const t = normalizeDigits(text || "").trim();
  if (!t) return false;
  return AUTO_REPLY_PATTERNS.some((re) => re.test(t));
}

/**
 * A lead message counts as a human reply unless it looks like an auto-reply,
 * or it is a long message that arrived within 20 seconds of ours (auto-replies
 * fire instantly; people do not type 120+ characters in 20 seconds).
 */
function isHumanLeadMessage(m: SalesMessage, lastOurAt: Date | null): boolean {
  if (m.from !== "lead") return false;
  if (isLikelyAutoReply(m.text)) return false;
  if (m.at && lastOurAt) {
    const lagSec = (m.at.getTime() - lastOurAt.getTime()) / 1000;
    if (lagSec >= 0 && lagSec < 20 && (m.text || "").length > 120) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Chat metrics
// ---------------------------------------------------------------------------

export interface ChatMetrics {
  startedBy: SalesRole | null;
  ourMessages: number;
  leadMessages: number;
  autoReplies: number;
  /** Number of times the lead answered us like a human (one per our turn). */
  humanTurns: number;
  /** >= 2 human turns: the definition of "a real conversation" used in the analysis. */
  dialogue: boolean;
  /** How many of our messages went out before the first human reply. */
  ourMessagesBeforeFirstHumanReply: number | null;
  /** Minutes from our first message to the first human reply (needs timestamps). */
  firstHumanReplyLagMinutes: number | null;
  lastFrom: SalesRole | null;
}

export function computeChatMetrics(messages: SalesMessage[]): ChatMetrics {
  let ourMessages = 0;
  let leadMessages = 0;
  let autoReplies = 0;
  let humanTurns = 0;
  let answeredSinceOurLast = false;
  let lastOurAt: Date | null = null;
  let firstOurAt: Date | null = null;
  let ourBeforeHuman: number | null = null;
  let lagMinutes: number | null = null;

  for (const m of messages) {
    if (m.from === "us") {
      ourMessages++;
      answeredSinceOurLast = false;
      if (m.at) {
        lastOurAt = m.at;
        if (!firstOurAt) firstOurAt = m.at;
      }
      continue;
    }
    leadMessages++;
    if (!isHumanLeadMessage(m, lastOurAt)) {
      autoReplies++;
      continue;
    }
    if (ourBeforeHuman === null) {
      ourBeforeHuman = ourMessages;
      if (m.at && firstOurAt) {
        lagMinutes = Math.max(0, (m.at.getTime() - firstOurAt.getTime()) / 60000);
      }
    }
    // A lead-initiated chat counts its opening message as a turn too.
    if (!answeredSinceOurLast) {
      humanTurns++;
      answeredSinceOurLast = true;
    }
  }

  return {
    startedBy: messages[0]?.from ?? null,
    ourMessages,
    leadMessages,
    autoReplies,
    humanTurns,
    dialogue: humanTurns >= 2,
    ourMessagesBeforeFirstHumanReply: ourBeforeHuman,
    firstHumanReplyLagMinutes: lagMinutes,
    lastFrom: messages[messages.length - 1]?.from ?? null,
  };
}

// ---------------------------------------------------------------------------
// Situation classification
// ---------------------------------------------------------------------------

const RE_PAID =
  /(سددت|سدّدت|حولت|حوّلت|تم التحويل|دفعت|تم الدفع|تم الاشتراك|اشتركت|ارسلت الحواله|أرسلت الحوالة|ايصال|إيصال)/;
const RE_WE_CONFIRMED_PAYMENT =
  /(تم استلام (الدفع|المبلغ|الحواله|الحوالة)|وصلت(نا)? (الحواله|الحوالة|المبلغ|الدفعه|الدفعة)|شكرا على (الدفع|السداد))/;
const RE_PRICE =
  /(كم\s*(السعر|الرسوم|سعر|الاشتراك|التكلفه|التكلفة|يكلف|تكلف|المبلغ|الباقه|الباقة)|بكم|الأسعار|الاسعار|السعر|الرسوم|التكلفه|التكلفة|price|how much)/i;
const RE_CALL =
  /(اتصال|اتصل|تتصل|اتصلي|كلمني|كلميني|مكالمه|مكالمة|رن\s*(علي|عليه|عليّ)|على\s*التليفون|على\s*الجوال|call me)/i;
const RE_MEETING =
  /(متى\s*يناسب|اجتماع|ميتنج|ميتنق|موعد|الساعه\s*كم|الساعة\s*كم|زوم|zoom|قوقل\s*ميت|google\s*meet|meet)/i;
const RE_TIMING =
  /((بعد|خلال)\s*(شهر|شهرين|اسبوع|أسبوع|اسبوعين|أسبوعين|\d+\s*(شهور|أشهر|اشهر))|شهرين|3\s*شهور|مو\s*الحين|مب\s*الحين|ما\s*فتحنا|لسه\s*ما\s*فتح|قبل\s*الافتتاح|بعد\s*الافتتاح|نفكر|افكر|أفكر|خلني\s*افكر|بعدين|انشغلت|مشغول|مشغوله|مشغولة|ابشري\s*برد|برد\s*عليك)/;
const RE_GATEKEEPER =
  /((رقم|تواصل|تواصلي|كلم|كلمي)\s*(مع\s*)?(الاداره|الإدارة|الادارة|المديره|المديرة|المدير|صاحبة|صاحب|المالك|المالكه)|انا\s*(موظف|موظفه|موظفة)|الاستقبال|الرسبشن|مو\s*انا\s*المسؤول)/;
const RE_TRIAL = /(تجربه|تجربة)\s*(مجانيه|مجانية)|فترة\s*التجربة|التجربه\s*المجانيه|التجربة\s*المجانية|free trial/i;

export const TRIAL_DAYS = 3;

export interface SituationResult {
  situation: SalesSituation;
  kind: SalesDraftKind;
  /** Short machine-readable reasons, useful for debugging and the UI. */
  signals: string[];
  metrics: ChatMetrics;
}

function lastIndexWhere<T>(arr: T[], pred: (x: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i])) return i;
  return -1;
}

/**
 * Decide which situation the next message is for. Deterministic so it can be
 * tested and so the UI can show the rep *why* a given style of draft is
 * suggested.
 */
export function classifySalesSituation(
  messages: SalesMessage[],
  now: Date = new Date()
): SituationResult {
  const metrics = computeChatMetrics(messages);
  const signals: string[] = [];

  if (messages.length === 0) {
    return { situation: "new_lead", kind: "opener", signals: ["empty_conversation"], metrics };
  }

  // Index of human lead messages (skip auto-replies).
  let lastOurAt: Date | null = null;
  const humanIdx: number[] = [];
  messages.forEach((m, i) => {
    if (m.from === "us") {
      if (m.at) lastOurAt = m.at;
      return;
    }
    if (isHumanLeadMessage(m, lastOurAt)) humanIdx.push(i);
  });

  const allText = messages.map((m) => normalizeDigits(m.text || ""));
  const leadHumanText = humanIdx.map((i) => allText[i]).join("\n");

  // Paid / onboarding overrides everything.
  const ourText = messages
    .map((m, i) => (m.from === "us" ? allText[i] : ""))
    .join("\n");
  if (RE_PAID.test(leadHumanText) || RE_WE_CONFIRMED_PAYMENT.test(ourText)) {
    signals.push("paid_signal");
    const lastIsOurs = messages[messages.length - 1].from === "us";
    return { situation: "post_sale", kind: lastIsOurs ? "follow_up" : "reply", signals, metrics };
  }

  // Trial state: our latest message offering / starting a free trial.
  const trialIdx = lastIndexWhere(
    messages.map((m, i) => ({ m, i })),
    ({ m, i }) => m.from === "us" && RE_TRIAL.test(allText[i])
  );
  let trialSituation: SalesSituation | null = null;
  if (trialIdx >= 0) {
    signals.push("trial_mentioned");
    const startedAt = messages[trialIdx].at;
    if (startedAt) {
      const days = (now.getTime() - startedAt.getTime()) / 86_400_000;
      trialSituation = days >= TRIAL_DAYS - 1 ? "trial_last_day" : "trial_active";
      signals.push(`trial_age_days:${days.toFixed(1)}`);
    } else {
      trialSituation = "trial_active";
    }
  }

  if (humanIdx.length === 0) {
    const anyLead = messages.some((m) => m.from === "lead");
    if (anyLead) {
      signals.push("only_auto_replies");
      return { situation: "auto_reply_only", kind: "follow_up", signals, metrics };
    }
    signals.push("no_lead_message");
    return {
      situation: trialSituation ?? "opener_no_reply",
      kind: "follow_up",
      signals,
      metrics,
    };
  }

  const lastHuman = humanIdx[humanIdx.length - 1];
  const lastOurIdx = lastIndexWhere(messages, (m) => m.from === "us");

  // We spoke last: the lead has gone quiet on our latest message.
  if (lastOurIdx > lastHuman) {
    signals.push("awaiting_lead");
    if (trialSituation === "trial_last_day") {
      return { situation: "trial_last_day", kind: "follow_up", signals, metrics };
    }
    // A timing objection that we already acknowledged stays a timing follow-up.
    if (RE_TIMING.test(allText[lastHuman])) {
      signals.push("timing_objection");
      return { situation: "timing_objection", kind: "follow_up", signals, metrics };
    }
    return { situation: trialSituation ?? "gone_quiet", kind: "follow_up", signals, metrics };
  }

  // The lead spoke last (like a human): reply to their latest burst.
  const burstStart = lastOurIdx + 1;
  const burst = humanIdx
    .filter((i) => i >= burstStart)
    .map((i) => allText[i])
    .join("\n");

  const checks: Array<[SalesSituation, RegExp]> = [
    ["price_question", RE_PRICE],
    ["call_requested", RE_CALL],
    ["gatekeeper", RE_GATEKEEPER],
    ["meeting_scheduling", RE_MEETING],
    ["timing_objection", RE_TIMING],
  ];
  for (const [situation, re] of checks) {
    if (re.test(burst)) {
      signals.push(situation);
      return { situation, kind: "reply", signals, metrics };
    }
  }

  if (trialSituation) {
    return { situation: trialSituation, kind: "reply", signals, metrics };
  }
  return { situation: "general_reply", kind: "reply", signals, metrics };
}

// ---------------------------------------------------------------------------
// WhatsApp transcript parsing (export .txt or copy-paste)
// ---------------------------------------------------------------------------

export interface ParsedTranscript {
  messages: SalesMessage[];
  /** Sender names found, with the role they were mapped to. */
  senders: Array<{ name: string; role: SalesRole }>;
  format: "whatsapp_export" | "role_prefixed" | "plain";
}

// "[27/10/2026, 6:52:01 PM] Name: text"   (iOS export)
// "27/10/2026, 6:52 pm - Name: text"     (Android export)
// "[6:52 م، 2026/10/27] Name: text"       (WhatsApp Web copy)
const HEADER =
  /^\[?\s*((?:\d{1,4}[/.\-]\d{1,2}[/.\-]\d{1,4}[,،]?\s*\d{1,2}:\d{2}(?::\d{2})?\s*(?:[APap]\.?[Mm]\.?|ص|م)?)|(?:\d{1,2}:\d{2}(?::\d{2})?\s*(?:[APap]\.?[Mm]\.?|ص|م)?[,،]?\s*\d{1,4}[/.\-]\d{1,2}[/.\-]\d{1,4}))\s*\]?\s*(?:-\s*)?(.*)$/;

const MEDIA_HINTS: Array<[RegExp, SalesMessageKind]> = [
  [/(audio omitted|ptt|voice message|الصوت|رسالة صوتية|مقطع صوتي|\.opus)/i, "voice"],
  [/(image omitted|صورة|الصورة|\.jpe?g|\.png|\.webp)/i, "image"],
  [/(video omitted|فيديو|مقطع فيديو|\.mp4)/i, "video"],
  [/(document omitted|\.pdf|مستند|ملف)/i, "document"],
];

function detectMediaKind(text: string): SalesMessageKind {
  const t = text.trim();
  if (/^<?(media omitted|تم استبعاد الوسائط|الوسائط غير مضمنة)>?$/i.test(t)) return "other";
  if (/^<?(attached|مرفق)[:：]/i.test(t) || /omitted>?$/i.test(t)) {
    for (const [re, kind] of MEDIA_HINTS) if (re.test(t)) return kind;
    return "other";
  }
  return "text";
}

function parseHeaderDate(blob: string): Date | null {
  const s = blob.replace(/[,،]/g, " ");
  const date = /(\d{1,4})[/.\-](\d{1,2})[/.\-](\d{1,4})/.exec(s);
  const time = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([APap]\.?[Mm]\.?|ص|م)?/.exec(s);
  if (!date || !time) return null;
  const a = Number(date[1]);
  const b = Number(date[2]);
  let c = Number(date[3]);
  let year: number;
  let month: number;
  let day: number;
  if (date[1].length === 4) {
    year = a;
    month = b;
    day = c;
  } else {
    if (c < 100) c += 2000;
    year = c;
    // Saudi exports are day-first; switch only when the numbers force it.
    if (a > 12) {
      day = a;
      month = b;
    } else if (b > 12) {
      month = a;
      day = b;
    } else {
      day = a;
      month = b;
    }
  }
  let hour = Number(time[1]);
  const minute = Number(time[2]);
  const second = Number(time[3] || 0);
  const mer = (time[4] || "").toLowerCase().replace(/\./g, "");
  if (mer === "pm" || mer === "م") {
    if (hour < 12) hour += 12;
  } else if ((mer === "am" || mer === "ص") && hour === 12) {
    hour = 0;
  }
  const d = new Date(year, month - 1, day, hour, minute, second);
  return Number.isNaN(d.getTime()) ? null : d;
}

const US_ALIASES = [/^you$/i, /^أنت$/, /^انت$/, /نحجز|nehgz/i];

function roleFor(name: string, repNames: string[]): SalesRole {
  const n = name.trim().toLowerCase();
  if (US_ALIASES.some((re) => re.test(name.trim()))) return "us";
  for (const rep of repNames) {
    const r = rep.trim().toLowerCase();
    if (r && (n === r || n.includes(r))) return "us";
  }
  return "lead";
}

const ROLE_PREFIX =
  /^\s*(أنا|انا|احنا|إحنا|نحن|us|me|rep|المندوب|المندوبة|نحجز|العميل|العميلة|عميل|عميلة|الصالون|lead|customer|client)\s*[:：]\s*(.*)$/i;
const US_PREFIX = /^(أنا|انا|احنا|إحنا|نحن|us|me|rep|المندوب|المندوبة|نحجز)$/i;

/**
 * Parse a WhatsApp chat export or a copy-paste. `repNames` are the sender
 * names that belong to our side (e.g. ["Salma", "سلمى", "Nehgz Hub"]).
 */
export function parseWhatsAppTranscript(raw: string, repNames: string[] = []): ParsedTranscript {
  const lines = normalizeDigits(raw || "").replace(/\r\n?/g, "\n").split("\n");
  const messages: SalesMessage[] = [];
  const senders = new Map<string, SalesRole>();
  let sawHeader = false;

  for (const line of lines) {
    const m = HEADER.exec(line);
    if (m) {
      sawHeader = true;
      const rest = m[2] ?? "";
      const colon = rest.indexOf(":");
      if (colon <= 0 || colon > 60) {
        // System line ("Messages and calls are end-to-end encrypted", ...).
        continue;
      }
      const name = rest.slice(0, colon).trim();
      const text = rest.slice(colon + 1).trim();
      const role = roleFor(name, repNames);
      senders.set(name, role);
      messages.push({ from: role, text, at: parseHeaderDate(m[1]), kind: detectMediaKind(text) });
      continue;
    }
    if (sawHeader) {
      if (messages.length > 0 && line.trim()) {
        messages[messages.length - 1].text += `\n${line}`;
      }
      continue;
    }
  }

  if (sawHeader) {
    return {
      messages: messages.filter((x) => x.text.trim() || x.kind !== "text"),
      senders: [...senders].map(([name, role]) => ({ name, role })),
      format: "whatsapp_export",
    };
  }

  // Fallback 1: "أنا: ..." / "العميل: ..." prefixed lines.
  const prefixed: SalesMessage[] = [];
  let anyPrefix = false;
  for (const line of lines) {
    const p = ROLE_PREFIX.exec(line);
    if (p) {
      anyPrefix = true;
      prefixed.push({ from: US_PREFIX.test(p[1]) ? "us" : "lead", text: p[2].trim(), at: null, kind: "text" });
    } else if (anyPrefix && line.trim() && prefixed.length > 0) {
      prefixed[prefixed.length - 1].text += `\n${line}`;
    }
  }
  if (anyPrefix) {
    return { messages: prefixed.filter((x) => x.text.trim()), senders: [], format: "role_prefixed" };
  }

  // Fallback 2: the whole paste is what the lead said.
  const text = lines.join("\n").trim();
  return {
    messages: text ? [{ from: "lead", text, at: null, kind: "text" }] : [],
    senders: [],
    format: "plain",
  };
}
