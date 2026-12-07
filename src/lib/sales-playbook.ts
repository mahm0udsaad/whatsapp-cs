/**
 * Sales playbook for the Nehgz Hub sales copilot.
 *
 * Pure data distilled from the Dec-2026 analysis of the real sales chats
 * (docs/sales-agent/analysis-2026-12.md). Every exemplar is a REAL message
 * pattern from a rep, REDACTED: no customer names, numbers, business names or
 * credentials, and every price replaced with [السعر] so the model can never
 * copy a stale or ad-hoc price.
 *
 * v1 is hand-curated. v2 mines exemplars automatically from the imported
 * WhatsApp history (see design.md §2) and should keep this same shape.
 */

import type { SalesDraftKind } from "./types";
import type { SalesSituation } from "./sales-signals";

export const SALES_PLAYBOOK_VERSION = "2026-12-07.1";

export type ExemplarOutcome = "won" | "engaged" | "ignored";

export interface SalesExemplar {
  id: string;
  kind: SalesDraftKind;
  situations: SalesSituation[];
  outcome: ExemplarOutcome;
  /** What was going on, redacted (what the lead said / state of the deal). */
  context: string;
  /** What the rep sent (redacted). For `ignored`, what NOT to send. */
  message: string;
  /** Why it worked or failed, in one line. */
  lesson: string;
}

/** Rules the model must follow. Arabic where it is about wording. */
export const SALES_RULES: string[] = [
  "اكتب بلهجة سعودية بيضاء ودودة ومحترمة (مثل: هلا، ابشري، الله يعافيك، شرايك؟). لا تستخدم لهجة مصرية (حضرتك، بصي، حنبعت، عاوز).",
  "رسالة واتساب قصيرة: سطرين إلى أربعة. سؤال واحد فقط في آخر الرسالة.",
  "أول رسالة لعميل جديد: نص فقط بدون ملف أو رابط أو فيديو. اذكر سبب التواصل (مكالمة سابقة، ترشيح، نوع نشاطه) واسأل سؤال سهل واحد.",
  "إذا العميل سأل سؤال (سعر، وقت، طريقة) جاوب على نفس السؤال مباشرة أولاً، ثم اقترح خطوة واحدة واضحة: مكالمة الآن، أو اجتماع بوقت محدد، أو تجربة مجانية ٣ أيام.",
  "إذا طلب العميل اتصال: وافق فوراً واذكر إنك بتتصل الحين أو اسأل عن الوقت المناسب.",
  "إذا رد موظف/استقبال: اشكره واطلب رقم الإدارة أو صاحبة الصالون بلطف.",
  "إذا قال العميل مو الحين/بعد شهرين/مشغول: لا تضغط ولا تهدد بارتفاع السعر. اتفق على موعد متابعة محدد واختم بلطف.",
  "التجربة المجانية: جهزها نفس اليوم، تابع في اليوم الثاني بسؤال (تحتاجين مساعدة؟)، وفي آخر يوم ذكّر بلطف وبصدق أن التجربة تنتهي.",
  "لا تذكر أي سعر إلا إذا كان موجود في قائمة الأسعار المعطاة. إذا ما فيه قائمة أسعار اكتب [السعر] ليعبّيه المندوب. لا تفاوض ولا تعطي خصم من عندك.",
  "لا تقول إننا نسوّق للعميل أو ندير إعلاناته أو نضمن له عملاء. نحن منصة حجز وتنظيم وولاء، والجانب التسويقي عندنا خطة تسويقية استشارية فقط (نعطيه خطة ونصائح، والتنفيذ عليه).",
  "لا تطلب أبداً كلمة مرور أو رمز تحقق (OTP) أو كود يوصل للعميل، ولا ترسل بيانات دخول في الرسالة.",
  "لا تخترع ميزات أو أسماء عملاء أو أرقام. لا تكتب أرقام جوالات.",
  "إذا كل ردود العميل ردود آلية (رسالة ترحيب الصالون)، اعتبر أنه ما رد إنسان للحين واكتب متابعة قصيرة مختلفة عن الرسالة الأولى.",
];

export const SALES_EXEMPLARS: SalesExemplar[] = [
  // --- Openers -------------------------------------------------------------
  {
    id: "op-after-call",
    kind: "opener",
    situations: ["new_lead"],
    outcome: "won",
    context: "WhatsApp right after a short phone call with the salon owner about loyalty cards.",
    message:
      "مرحبا انا منال الي كلمتك تو بخصوص نقاط الولاء 🌷\nالفكرة إن كل ما حجزت العميلة أو استخدمت خدمة تجمع نقاط تستبدلها بخصم أو خدمة مجانية، وهذا يرجّع عميلاتك أكثر.\nنصمم لك بطاقة باسم صالونك تنضاف لجوال العميلة.",
    lesson: "Names the call that just happened, one concrete benefit, no attachment. Reply within minutes, paid on day 5.",
  },
  {
    id: "op-referral-meeting",
    kind: "opener",
    situations: ["new_lead"],
    outcome: "won",
    context: "Warm lead referred by a colleague who already spoke to the owner; goal is to book a short meeting.",
    message:
      "مرحبا [اسم العميلة] كيف حالك؟ معك منال من منصة نحجز\nقالت لي [اسم من رشحها] اتواصل معك بخصوص الاجتماع وتحديد الوقت المناسب لك",
    lesson: "Personal name + who referred + one clear purpose. Lead answered 'متى يناسبك انتي؟'; paid on day 2.",
  },
  {
    id: "op-vertical-home-services",
    kind: "opener",
    situations: ["new_lead"],
    outcome: "engaged",
    context: "Cold lead, a home-services beauty business.",
    message:
      "أهلًا وسهلًا، معك منال من منصة نحجز 🌷\nنساعد الخدمات المنزلية يكون لها صفحة حجز خاصة فيها الخدمات والأسعار ومناطق التوصيل، وتستقبلين الحجوزات أونلاين بدل الرد على كل استفسار يدوي.\nتحبين أرسل لك مثال من شغلنا؟",
    lesson: "Speaks to their specific business; the manager replied asking for a phone call.",
  },
  {
    id: "op-pdf-blast",
    kind: "opener",
    situations: ["new_lead"],
    outcome: "ignored",
    context: "Mass cold opener sent with a 10-page PDF to hundreds of salons in Nov 2026.",
    message:
      "مرحبا معك منال من منصة نحجز . باختصار نحجز هب يخدم صالونك في جزئين: يجيب لك عميلات ويرجّعهم (حجز أونلاين، هدايا، بطاقة ولاء)، ويرتب لك التشغيل (كاشير، محاسبة، موارد بشرية)... أرفقت لك ملف يوضح لك",
    lesson: "Generic, long, PDF first: 2% real dialogue; mostly only the salon's auto-greeting came back.",
  },
  // --- Follow-ups when nobody (human) answered ------------------------------
  {
    id: "fu-decision-maker",
    kind: "follow_up",
    situations: ["auto_reply_only", "opener_no_reply", "gatekeeper"],
    outcome: "engaged",
    context: "The opener reached the salon reception / a staff member.",
    message: "يعطيك العافية 🌷 اذا ممكن ترسلين لي رقم الإدارة أو صاحبة الصالون عشان أرسل لها التفاصيل مباشرة؟",
    lesson: "Reception shared the manager's number within a minute.",
  },
  {
    id: "fu-short-different",
    kind: "follow_up",
    situations: ["auto_reply_only", "opener_no_reply", "gone_quiet"],
    outcome: "engaged",
    context: "No human reply to the first message for 1-2 days.",
    message: "هلا والله، عساك بخير 🌷 بس حبيت أسألك: العميلات عندكم يحجزون بالواتساب ولا بالاتصال؟",
    lesson: "Short, different from the opener, one easy question about THEIR business instead of re-pitching.",
  },
  // --- Replies to buying questions -------------------------------------------
  {
    id: "re-price-direct",
    kind: "reply",
    situations: ["price_question"],
    outcome: "won",
    context: "Lead (cold opener) replied 'كم الرسوم ؟'.",
    message: "الاشتراك سنوي مرة وحدة [السعر] وشامل كل المزايا 👌\nيناسبك أتصل عليك الحين دقيقتين أوضح لك؟",
    lesson: "Answered the exact question, no dodging, then one next step (a call). Paid on day 5.",
  },
  {
    id: "re-price-trial",
    kind: "reply",
    situations: ["price_question", "general_reply"],
    outcome: "won",
    context: "Owner asked the yearly price again after talking to staff.",
    message:
      "سعرها [السعر] سنوي وما ناخذ أي عمولة على حجوزاتك.\nوإذا تحبين، أسوي لك تجربة مجانية ٣ أيام تشوفين النظام بنفسك، شرايك؟",
    lesson: "Price + no-commission reassurance + a risk-free trial offer. Lead said 'اكيد'.",
  },
  {
    id: "re-price-bad-negotiation",
    kind: "reply",
    situations: ["price_question"],
    outcome: "ignored",
    context: "Lead objected to the price of the loyalty-only package.",
    message: "كم السعر المناسب لك؟",
    lesson: "Let the customer set the price (accepted a big discount). Don't negotiate in the draft; leave price decisions to the rep.",
  },
  // --- Calls and meetings ------------------------------------------------------
  {
    id: "re-call-now",
    kind: "reply",
    situations: ["call_requested"],
    outcome: "engaged",
    context: "Manager asked 'ممكن نتواصل على التليفون لو سمحت'.",
    message: "أكيد 🌷 بتصل عليك الحين على نفس الرقم، يناسبك؟",
    lesson: "Immediate yes to a call; the phone call is the bridge to a sale.",
  },
  {
    id: "re-meeting-slot",
    kind: "reply",
    situations: ["meeting_scheduling"],
    outcome: "won",
    context: "Lead asked 'متى يناسبك انتي؟' about a demo meeting.",
    message: "بكرا الجمعة الساعة ٥ العصر شرايك؟ ما ياخذ أكثر من نص ساعة 🌷",
    lesson: "One concrete slot + duration. Rescheduling was accepted graciously ('ابد تم ع راحتك').",
  },
  // --- Objections ---------------------------------------------------------------
  {
    id: "re-timing-dated",
    kind: "reply",
    situations: ["timing_objection"],
    outcome: "engaged",
    context: "Salon not open yet: 'بعد شهرين 3 شهور'.",
    message:
      "الله يوفقكم ويتمم افتتاحكم على خير 🌷\nأتواصل معك [التاريخ] قبل الافتتاح بأسبوعين نجهز كل شي سوا، يناسبك؟",
    lesson: "Agree on a dated follow-up; keeps the relationship warm.",
  },
  {
    id: "re-timing-pressure",
    kind: "reply",
    situations: ["timing_objection"],
    outcome: "ignored",
    context: "Same situation, what the rep actually sent.",
    message: "حنا اتفقنا ان السعر [السعر] بس لو ماجيت بعد شهرين بيرجع السعر... الي انا سويته مجازفه",
    lesson: "Pressure on a pre-opening salon: the lead went cold ('ماندري حين او ميتين').",
  },
  {
    id: "re-busy-graceful",
    kind: "reply",
    situations: ["timing_objection", "gone_quiet"],
    outcome: "won",
    context: "Lead: 'الحين مشغوله، بكره'.",
    message: "تمام ان شاءالله 🌷 متى ما فضيتي بلغيني وأتصل فيك",
    lesson: "No push; the lead came back the next day and paid on day 5.",
  },
  // --- Trial ------------------------------------------------------------------------
  {
    id: "tr-checkin",
    kind: "follow_up",
    situations: ["trial_active"],
    outcome: "won",
    context: "Day 1-2 of the 3-day free trial.",
    message: "مساء الخير 🌷 شلون التجربة معكم؟ تحتاجون شي أساعدكم فيه؟",
    lesson: "Helpful check-in, no selling; led to how-to questions and then a subscription.",
  },
  {
    id: "tr-last-day",
    kind: "follow_up",
    situations: ["trial_last_day"],
    outcome: "won",
    context: "Last day of the free trial, lead had been using it.",
    message:
      "مرحبا 🌷 اليوم آخر يوم للتجربة المجانية وما ودي تروح عليك.\nعساكم حبيتوا الخدمة؟ إذا حابة تستمرين أرسل لك الفاتورة",
    lesson: "Honest deadline + asks for their opinion + easy next step. Converted 2 of 2 trials seen.",
  },
  // --- After the sale ------------------------------------------------------------------
  {
    id: "ps-onboarding",
    kind: "reply",
    situations: ["post_sale"],
    outcome: "won",
    context: "Lead just paid.",
    message:
      "الله يبارك لك ويرزقك 🌷 عشان نبدأ نجهز صفحتك أحتاج منك: شعار الصالون، الاسم بالإنجليزي، الخدمات وأسعارها ومدتها، وأوقات العمل",
    lesson: "Start onboarding immediately while enthusiasm is high.",
  },
  {
    id: "ps-checkin",
    kind: "follow_up",
    situations: ["post_sale"],
    outcome: "engaged",
    context: "1-2 weeks after go-live.",
    message: "مساء الخير 🌷 بغيت أتطمن، أموركم طيبة والنظام ماشي معكم؟ تحتاجين أساعدك بشي؟",
    lesson: "Check-ins surfaced real feedback (speed, offers to loyalty holders).",
  },
];

// ---------------------------------------------------------------------------
// Price list (single source of truth for any number in a draft)
// ---------------------------------------------------------------------------

export interface PriceBookEntry {
  label: string;
  amountSar: number;
  /** Struck-through original price ("999 بدل 1149"). Allowed in a draft only as the old price. */
  originalSar?: number;
  note?: string;
}

/**
 * The prices confirmed by the owner (2026-12-07): باقة نمو الأعمال is 999 SAR
 * instead of 1149 SAR. Any other number in a draft is replaced by [السعر].
 */
export const DEFAULT_PRICE_BOOK: PriceBookEntry[] = [
  { label: "باقة نمو الأعمال", amountSar: 999, originalSar: 1149 },
];

/**
 * The allowed price list. SALES_COPILOT_PRICE_BOOK (JSON array of
 * {label, amountSar, originalSar?, note?}) overrides the default; set it to
 * "[]" to force the [السعر] placeholder everywhere. Unreadable values fall
 * back to the default so a config typo never lets invented prices through.
 */
export function loadPriceBook(
  raw: string | undefined = process.env.SALES_COPILOT_PRICE_BOOK
): PriceBookEntry[] {
  if (raw === undefined || raw.trim() === "") return DEFAULT_PRICE_BOOK;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return DEFAULT_PRICE_BOOK;
    return parsed
      .filter(
        (e): e is PriceBookEntry =>
          !!e &&
          typeof (e as PriceBookEntry).label === "string" &&
          typeof (e as PriceBookEntry).amountSar === "number" &&
          Number.isFinite((e as PriceBookEntry).amountSar)
      )
      .map((e) => {
        const entry: PriceBookEntry = { label: e.label, amountSar: e.amountSar };
        if (typeof e.originalSar === "number" && Number.isFinite(e.originalSar)) {
          entry.originalSar = e.originalSar;
        }
        if (typeof e.note === "string") entry.note = e.note;
        return entry;
      });
  } catch {
    return DEFAULT_PRICE_BOOK;
  }
}

/** Every amount a draft may contain (current and struck-through prices). */
export function allowedPriceAmounts(book: PriceBookEntry[]): Set<number> {
  const out = new Set<number>();
  for (const p of book) {
    out.add(p.amountSar);
    if (p.originalSar !== undefined) out.add(p.originalSar);
  }
  return out;
}
