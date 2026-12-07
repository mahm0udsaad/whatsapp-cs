/**
 * Sales copilot (مساعد المبيعات): drafts the next sales message for a human
 * rep to review. It NEVER sends anything — callers return the text to the UI,
 * where the rep edits and sends it themselves.
 *
 * Learning approach (see docs/sales-agent/design.md §2): in-context learning.
 * The prompt = playbook rules + situation-matched real exemplars (redacted)
 * + the conversation so far. No fine-tuning.
 *
 * The model call is injected (`CompleteFn`) so everything except the network
 * hop is unit-tested. `createGeminiComplete()` is the production binding via
 * the Vercel AI SDK + @ai-sdk/google, same provider as `rag.ts`.
 */

import {
  DEFAULT_GEMINI_TEXT_MODEL,
  geminiFallbackModel,
  geminiTextModel,
  thinkingOff,
} from "./ai-models";
import {
  classifySalesSituation,
  normalizeDigits,
  type SalesMessage,
  type SalesSituation,
  type SituationResult,
} from "./sales-signals";
import {
  SALES_EXEMPLARS,
  SALES_PLAYBOOK_VERSION,
  SALES_RULES,
  allowedPriceAmounts,
  type PriceBookEntry,
  type SalesExemplar,
} from "./sales-playbook";
import type { SalesDraftKind, SalesDraftVariant } from "./types";

export const SALES_COPILOT_PROMPT_VERSION = `sales-copilot-v1/${SALES_PLAYBOOK_VERSION}`;
export const SALES_AGENT_PROMPT_VERSION = `sales-agent-v1/${SALES_PLAYBOOK_VERSION}`;
/** Default model; the env chain (SALES_COPILOT_MODEL → GEMINI_TEXT_MODEL) wins. */
export const SALES_COPILOT_DEFAULT_MODEL = DEFAULT_GEMINI_TEXT_MODEL;

export function salesCopilotModel(env: Record<string, string | undefined> = process.env): string {
  return env.SALES_COPILOT_MODEL?.trim() || geminiTextModel(env);
}

/** Max messages of history put in the prompt (most recent). */
const HISTORY_LIMIT = 30;
const MAX_VARIANTS = 3;

export interface LeadContext {
  businessType?: string | null;
  city?: string | null;
  notes?: string | null;
}

export interface SalesDraftRequest {
  messages: SalesMessage[];
  /** The rep's first name as the customer knows it (e.g. "سلمى"). */
  repName?: string | null;
  lead?: LeadContext;
  /** Force a kind instead of the classifier's choice. */
  kind?: SalesDraftKind;
  /** Free-text steer from the rep, e.g. "اعرض عليها التجربة المجانية". */
  instruction?: string | null;
  priceBook?: PriceBookEntry[];
  now?: Date;
  /**
   * "copilot" (default): drafts a rep reviews and sends.
   * "auto": the reply is sent to the lead as is by the bot (AI sales agent),
   * so the prompt forbids placeholders and promises only a human can keep.
   */
  mode?: "copilot" | "auto";
  /** Product facts retrieved from the tenant's knowledge base (auto mode). */
  knowledge?: string | null;
  /** The tenant's own agent instructions (product, offer, tone). */
  businessBrief?: string | null;
}

export interface SalesDraftResult {
  kind: SalesDraftKind;
  situation: SalesSituation;
  signals: string[];
  variants: SalesDraftVariant[];
  /** Conversation-level warnings for the rep (e.g. "only auto-replies so far"). */
  warnings: string[];
  exemplarIds: string[];
  model: string;
  promptVersion: string;
}

export type CompleteFn = (args: { system: string; prompt: string }) => Promise<string>;

// ---------------------------------------------------------------------------
// Exemplar selection
// ---------------------------------------------------------------------------

const OUTCOME_RANK = { won: 0, engaged: 1, ignored: 2 } as const;

/**
 * Pick the exemplars for a situation: up to `k` positive ones (won first, then
 * engaged) plus at most one `ignored` one as a "don't write like this".
 * Falls back to exemplars of the same kind when the situation has none.
 */
export function selectExemplars(
  situation: SalesSituation,
  kind: SalesDraftKind,
  k = 3,
  pool: SalesExemplar[] = SALES_EXEMPLARS
): SalesExemplar[] {
  const bySituation = pool.filter((e) => e.situations.includes(situation));
  const base = bySituation.length > 0 ? bySituation : pool.filter((e) => e.kind === kind);
  const positive = base
    .filter((e) => e.outcome !== "ignored")
    .sort((a, b) => OUTCOME_RANK[a.outcome] - OUTCOME_RANK[b.outcome])
    .slice(0, k);
  const negative = base.filter((e) => e.outcome === "ignored").slice(0, 1);
  return [...positive, ...negative];
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

/** Extra rules when the bot replies to the lead directly (AI sales agent). */
export const AUTO_MODE_RULES: string[] = [
  "أنت ترد مباشرة على العميل في واتساب باسم فريق نحجز، والرسالة تنرسل كما هي بدون مراجعة.",
  "ممنوع تكتب أي خانة للتعبئة بين قوسين مثل [السعر] أو [الاسم] أو [رقم]. إذا ما تعرف معلومة، قل إن زميل من الفريق بيوضحها له قريب.",
  "أنت مساعد آلي: لا تقول إنك بتتصل بنفسك أو بتسوي اجتماع بنفسك. إذا طلب اتصال أو اجتماع: وافق، وقل إن أحد الزملاء بيتواصل معه، واسأل عن الوقت المناسب.",
  "اعتمد فقط على «معلومات المنتج» و«تعليمات النشاط» والأسعار المعتمدة. لا تخترع ميزات أو عملاء أو أرقام.",
  "لا تستخدم أسماء المندوبين اللي في الأمثلة ولا توقّع باسم شخص.",
  "رد بلغة العميل؛ الافتراضي عربي بلهجة سعودية بيضاء.",
];

const SITUATION_GOAL: Record<SalesSituation, string> = {
  new_lead: "اكتب أول رسالة لعميل جديد (صالون/سبا/استديو). الهدف: رد بشري، مو بيع فوري.",
  opener_no_reply: "العميل ما رد على رسالتنا الأولى. اكتب متابعة قصيرة مختلفة عنها.",
  auto_reply_only: "كل اللي وصلنا ردود آلية من الصالون، ما رد إنسان للحين. اكتب متابعة قصيرة توصل لصاحبة القرار.",
  gone_quiet: "العميل كان يتكلم معنا ثم سكت بعد آخر رسالة منا. اكتب متابعة لطيفة بدون ضغط.",
  price_question: "العميل سأل عن السعر. جاوب مباشرة ثم اقترح خطوة واحدة (مكالمة أو تجربة مجانية).",
  meeting_scheduling: "العميل يرتب موعد/اجتماع. اقترح وقت محدد ومدة قصيرة.",
  call_requested: "العميل طلب اتصال. وافق فوراً.",
  timing_objection: "العميل قال مو الحين/مشغول/بعد فترة. لا تضغط، اتفق على موعد متابعة محدد.",
  gatekeeper: "اللي يرد موظف/استقبال. اطلب رقم الإدارة أو صاحبة الصالون بلطف.",
  trial_active: "العميل في التجربة المجانية. ساعده واسأل إذا يحتاج شي.",
  trial_last_day: "آخر يوم في التجربة المجانية. ذكّر بلطف وصدق واعرض إرسال الفاتورة.",
  post_sale: "العميل اشترك. رحب وابدأ التجهيز أو تابع رضاه.",
  general_reply: "رد على آخر رسالة من العميل بشكل مفيد ثم اقترح الخطوة الجاية.",
};

function formatHistory(messages: SalesMessage[]): string {
  const recent = messages.slice(-HISTORY_LIMIT);
  if (recent.length === 0) return "(لا توجد رسائل بعد — هذا عميل جديد)";
  return recent
    .map((m) => {
      const who = m.from === "us" ? "نحن" : "العميل";
      const when = m.at ? ` [${m.at.toISOString().slice(0, 16).replace("T", " ")}]` : "";
      const body =
        m.kind && m.kind !== "text" && !m.text.trim()
          ? `(${m.kind === "voice" ? "رسالة صوتية" : m.kind === "image" ? "صورة" : m.kind === "document" ? "ملف" : m.kind === "video" ? "فيديو" : "مرفق"})`
          : redactSecrets(m.text).slice(0, 600);
      return `${who}${when}: ${body}`;
    })
    .join("\n");
}

/** Strip phone numbers / credentials from history before it reaches the model. */
export function redactSecrets(text: string): string {
  return normalizeDigits(text || "")
    .replace(/(كلمة|كلمه)\s*(السر|المرور)\s*[:：]?\s*\S+/g, "$1 $2 [محذوف]")
    .replace(/(password|username|اسم المستخدم)\s*[:：]?\s*\S+/gi, "$1 [محذوف]")
    .replace(/(?:\+|00)?9665\d{8}|05\d{8}|\+?\d[\d\s-]{8,}\d/g, "[رقم]")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[ايميل]");
}

export function buildSalesDraftPrompt(
  req: SalesDraftRequest,
  situation: SituationResult,
  exemplars: SalesExemplar[],
  kind: SalesDraftKind
): { system: string; prompt: string } {
  const priceBook = req.priceBook ?? [];
  const priceText =
    priceBook.length > 0
      ? priceBook
          .map(
            (p) =>
              `- ${p.label}: ${p.amountSar} ريال${p.originalSar ? ` بدل ${p.originalSar} ريال` : ""}${p.note ? ` (${p.note})` : ""}`
          )
          .join("\n")
      : "(لا توجد قائمة أسعار معتمدة — إذا احتجت السعر اكتب [السعر] فقط)";

  const auto = req.mode === "auto";
  const rules = auto ? [...SALES_RULES, ...AUTO_MODE_RULES] : SALES_RULES;
  const system = [
    "أنت مساعد مبيعات لفريق «نحجز هب» (منصة حجوزات وولاء وتشغيل للصالونات والسبا والاستديوهات في السعودية).",
    auto
      ? "مهمتك: ترد على العميل المحتمل في واتساب وتقوده للخطوة الجاية (مكالمة مع الفريق، تجربة مجانية، أو اشتراك)."
      : "مهمتك: تكتب مسودات رسائل واتساب يراجعها المندوب ويرسلها بنفسه. أنت لا ترسل شيء.",
    "",
    "القواعد:",
    ...rules.map((r, i) => `${i + 1}. ${r}`),
    "",
    "قائمة الأسعار المعتمدة:",
    priceText,
    req.businessBrief ? `\nتعليمات النشاط (معلومات عن المنتج والعرض؛ القواعد أعلاه لها الأولوية):\n${req.businessBrief.slice(0, 4000)}` : null,
    req.knowledge ? `\nمعلومات المنتج من قاعدة المعرفة:\n${req.knowledge.slice(0, 6000)}` : null,
    "",
    auto
      ? `أعد JSON فقط بهذا الشكل: {"variants":[{"text":"...","rationale":"..."}]} — نسخة أو نسختين، الأولى هي اللي بتنرسل.`
      : `أعد JSON فقط بهذا الشكل: {"variants":[{"text":"...","rationale":"..."}]} — من 2 إلى ${MAX_VARIANTS} نسخ مختلفة الأسلوب.`,
    "rationale: جملة عربية قصيرة تشرح ليش هذي الصياغة مناسبة (واذكر المثال الحقيقي اللي استندت عليه إن وجد).",
  ]
    .filter((x) => x !== null)
    .join("\n");

  const examples = exemplars
    .map((e) => {
      const tag = e.outcome === "ignored" ? "❌ مثال لا تقلده" : e.outcome === "won" ? "✅ مثال أدى لاشتراك" : "👍 مثال جاب رد";
      return `${tag} [${e.id}]\nالسياق: ${e.context}\nالرسالة: ${e.message}\nالدرس: ${e.lesson}`;
    })
    .join("\n\n");

  const lead = req.lead ?? {};
  const leadLines = [
    lead.businessType ? `نوع النشاط: ${lead.businessType}` : null,
    lead.city ? `المدينة: ${lead.city}` : null,
    lead.notes ? `ملاحظات المندوب: ${redactSecrets(lead.notes).slice(0, 400)}` : null,
  ].filter(Boolean);

  const kindLabel = kind === "opener" ? "رسالة أولى" : kind === "reply" ? "رد" : "متابعة";

  const prompt = [
    `المطلوب: ${kindLabel}. ${SITUATION_GOAL[situation.situation]}`,
    req.repName ? `اسم المندوب اللي يكتب: ${req.repName} (استخدمه بدل أي اسم في الأمثلة).` : null,
    leadLines.length ? `معلومات عن العميل:\n${leadLines.join("\n")}` : null,
    req.instruction ? `توجيه المندوب: ${req.instruction.slice(0, 300)}` : null,
    "",
    "أمثلة حقيقية من محادثات فريقنا:",
    examples || "(لا توجد أمثلة لهذا الموقف)",
    "",
    "المحادثة حتى الآن:",
    formatHistory(req.messages),
  ]
    .filter((x) => x !== null)
    .join("\n");

  return { system, prompt };
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

/** Tolerant parse of the model's JSON (handles code fences / leading text). */
export function parseSalesDraftResponse(raw: string): Array<{ text: string; rationale: string }> {
  const cleaned = (raw || "").replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  try {
    const obj = JSON.parse(cleaned.slice(start, end + 1)) as {
      variants?: Array<{ text?: unknown; rationale?: unknown }>;
    };
    return (obj.variants ?? [])
      .map((v) => ({
        text: typeof v.text === "string" ? v.text.trim() : "",
        rationale: typeof v.rationale === "string" ? v.rationale.trim() : "",
      }))
      .filter((v) => v.text.length > 0)
      .slice(0, MAX_VARIANTS);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Guardrails
// ---------------------------------------------------------------------------

export interface LintResult {
  /** Draft after safe automatic fixes (unknown prices → [السعر], numbers → [رقم]). */
  text: string;
  /** Hard violations: the variant must not be shown. */
  blocked: string[];
  warnings: string[];
}

const RE_CREDENTIALS =
  /(كلمة|كلمه)\s*(السر|المرور)|باسورد|الباسوورد|password|\botp\b|رمز\s*(التحقق|التأكيد|التفعيل)|كود\s*(التحقق|التأكيد|التفعيل)|verification\s*code|الكود\s*(اللي|الي)\s*(وصلك|يوصلك|جاك)|(ارسل|أرسل|ارسلي|أرسلي|عطني|عطيني)\s*(لي\s*)?(الكود|الرمز)/i;
const RE_MARKETING_PROMISE =
  /(نسوق|نسوّق|نسوي)\s*(لك|لكم)\s*(التسويق|اعلانات|إعلانات|إعلاناتك|اعلاناتك)?|ندير\s*(لك|لكم)?\s*(اعلاناتك|إعلاناتك|الإعلانات|الاعلانات)|نضمن\s*(لك|لكم)|عملاء\s*مضمون/;
const RE_EGYPTIAN = /(^|\s)(بصي|بص|حضرتك|حنبعت|حنعمل|عاوز|عاوزه|عايز|عايزه|ازاي|إزاي|دلوقتي|كده|بتاعك|بتاعتك|بتاعنا)(?=\s|$|[،.!؟?])/;
const RE_URL = /(https?:\/\/|www\.)\S+/i;
// Digits in any of the scripts reps type (ASCII, Arabic-Indic, Persian), so the
// draft keeps the rep's own digits ("٣ أيام") while still being checked.
const D = "[0-9٠-٩۰-۹]";
const RE_PHONE = new RegExp(`\\+?${D}(?:${D}|[\\s-]){8,}${D}`, "g");
// A money amount: digits followed by a currency word, or a price word followed by digits.
const RE_AMOUNT_AFTER = new RegExp(`(${D}(?:${D}|[,٬.])*)\\s*(ريال|ر\\.?\\s?س|sar|﷼)`, "gi");
const RE_AMOUNT_BEFORE = new RegExp(`((?:بسعر|السعر|سعرها|سعره|سعر|بـ|ب)\\s*)(${D}{3,5})(?!${D})`, "g");

export function lintDraft(
  input: string,
  opts: { kind: SalesDraftKind; priceBook?: PriceBookEntry[] }
): LintResult {
  const blocked: string[] = [];
  const warnings: string[] = [];
  let text = (input || "").trim();
  const allowed = allowedPriceAmounts(opts.priceBook ?? []);

  if (RE_CREDENTIALS.test(normalizeDigits(text))) {
    blocked.push("يطلب أو يذكر كلمة مرور / رمز تحقق");
  }

  let priceFixed = false;
  const fixAmount = (raw: string): string | null => {
    const n = Number(normalizeDigits(raw).replace(/[,٬]/g, ""));
    if (!Number.isFinite(n)) return null;
    if (allowed.has(n)) return null;
    priceFixed = true;
    return "[السعر]";
  };
  text = text.replace(RE_AMOUNT_AFTER, (m, amount: string, cur: string) => {
    const r = fixAmount(amount);
    return r ? `${r} ${cur}` : m;
  });
  text = text.replace(RE_AMOUNT_BEFORE, (m, pre: string, amount: string) => {
    const r = fixAmount(amount);
    return r ? `${pre}${r}` : m;
  });
  if (priceFixed) warnings.push("فيه سعر مو موجود في قائمة الأسعار المعتمدة — استبدلناه بـ [السعر]");

  const withoutPhones = text.replace(RE_PHONE, "[رقم]");
  if (withoutPhones !== text) {
    text = withoutPhones;
    warnings.push("حذفنا رقم جوال من المسودة");
  }
  if (RE_MARKETING_PROMISE.test(text)) {
    warnings.push("يوحي إننا نسوّق للعميل أو نضمن له عملاء — راجع الصياغة");
  }
  if (RE_EGYPTIAN.test(text)) {
    warnings.push("فيه كلمات بلهجة مصرية — الأفضل لهجة سعودية");
  }
  if (opts.kind === "opener") {
    if (RE_URL.test(text)) warnings.push("الرسالة الأولى فيها رابط — الأفضل نص فقط");
    if (text.length > 350) warnings.push("الرسالة الأولى طويلة — الأفضل أقل من ٣٥٠ حرف");
  } else if (text.length > 600) {
    warnings.push("الرسالة طويلة — قصّرها إذا تقدر");
  }
  const questions = (text.match(/[؟?]/g) || []).length;
  if (questions > 2) warnings.push("أكثر من سؤالين في رسالة وحدة");

  return { text, blocked, warnings };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

function conversationWarnings(s: SituationResult): string[] {
  const w: string[] = [];
  if (s.situation === "auto_reply_only") {
    w.push("كل الردود اللي وصلت ردود آلية من الصالون — ما رد إنسان للحين.");
  }
  if (s.metrics.ourMessages >= 3 && s.metrics.humanTurns === 0) {
    w.push(`أرسلنا ${s.metrics.ourMessages} رسائل بدون رد بشري — جرّب مكالمة أو اطلب رقم الإدارة بدل رسالة جديدة.`);
  }
  return w;
}

export async function generateSalesDrafts(
  req: SalesDraftRequest,
  deps: { complete: CompleteFn; model?: string }
): Promise<SalesDraftResult> {
  const situation = classifySalesSituation(req.messages, req.now ?? new Date());
  const kind = req.kind ?? situation.kind;
  const exemplars = selectExemplars(situation.situation, kind);
  const { system, prompt } = buildSalesDraftPrompt(req, situation, exemplars, kind);

  const raw = await deps.complete({ system, prompt });
  const parsed = parseSalesDraftResponse(raw);

  const warnings = conversationWarnings(situation);
  const variants: SalesDraftVariant[] = [];
  let droppedForSafety = 0;
  for (const v of parsed) {
    const lint = lintDraft(v.text, { kind, priceBook: req.priceBook });
    if (lint.blocked.length > 0) {
      droppedForSafety++;
      continue;
    }
    variants.push({ text: lint.text, rationale: v.rationale, warnings: lint.warnings });
  }
  if (droppedForSafety > 0) {
    warnings.push(`حذفنا ${droppedForSafety} اقتراح لأنه يطلب كلمة مرور أو رمز تحقق.`);
  }
  if (parsed.length === 0) {
    warnings.push("ما قدرنا نقرأ رد النموذج — جرّب مرة ثانية.");
  }

  return {
    kind,
    situation: situation.situation,
    signals: situation.signals,
    variants,
    warnings,
    exemplarIds: exemplars.map((e) => e.id),
    model: deps.model ?? SALES_COPILOT_DEFAULT_MODEL,
    promptVersion: req.mode === "auto" ? SALES_AGENT_PROMPT_VERSION : SALES_COPILOT_PROMPT_VERSION,
  };
}

/**
 * Production model binding: Gemini via the Vercel AI SDK. Imported lazily so
 * unit tests (which inject a fake `complete`) never touch the network or need
 * GOOGLE_GEMINI_API_KEY.
 */
export function createGeminiComplete(modelName: string = salesCopilotModel()): CompleteFn {
  return async ({ system, prompt }) => {
    const [{ generateText, Output }, { createGoogleGenerativeAI }] = await Promise.all([
      import("ai"),
      import("@ai-sdk/google"),
    ]);
    const google = createGoogleGenerativeAI({ apiKey: process.env.GOOGLE_GEMINI_API_KEY });
    const { text } = await generateText({
      model: google(modelName),
      system,
      prompt,
      // JSON mode (responseMimeType=application/json); shape is validated by
      // parseSalesDraftResponse + lintDraft, not trusted blindly.
      output: Output.json(),
      temperature: 0.7,
      maxOutputTokens: 900,
      providerOptions: {
        google: { ...thinkingOff(modelName) },
      },
    });
    return text;
  };
}

/** Try `primary`; on any error (503 "high demand", 429, …) try `fallback`. */
export function withFallback(primary: CompleteFn, fallback: CompleteFn | null): CompleteFn {
  return async (args) => {
    try {
      return await primary(args);
    } catch (e) {
      if (!fallback) throw e;
      console.warn(
        "[sales-copilot] primary model failed, trying fallback:",
        e instanceof Error ? e.message.slice(0, 200) : e
      );
      return fallback(args);
    }
  };
}

/** Gemini with the shared fallback model (GEMINI_FALLBACK_MODEL). */
export function createGeminiCompleteWithFallback(
  primaryModel: string = salesCopilotModel(),
  fallbackModel: string | null = geminiFallbackModel()
): CompleteFn {
  return withFallback(
    createGeminiComplete(primaryModel),
    fallbackModel && fallbackModel !== primaryModel ? createGeminiComplete(fallbackModel) : null
  );
}
