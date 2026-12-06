import { describe, it, expect } from "vitest";
import {
  classifySalesSituation,
  computeChatMetrics,
  isLikelyAutoReply,
  normalizeDigits,
  parseWhatsAppTranscript,
  type SalesMessage,
} from "@/lib/sales-signals";

// Fixtures are paraphrased / redacted from real Nehgz Hub sales chats
// (docs/sales-agent/analysis-2026-12.md). No real names or numbers.

const t = (iso: string) => new Date(iso);
const us = (text: string, at?: string): SalesMessage => ({ from: "us", text, at: at ? t(at) : null });
const lead = (text: string, at?: string): SalesMessage => ({ from: "lead", text, at: at ? t(at) : null });

const OPENER = "مرحبا معك سلمى من منصة نحجز، نساعد الصالونات تنظم الحجوزات وترجع عميلاتها.";

describe("isLikelyAutoReply", () => {
  it.each([
    "شكرا لك على تواصلك مع صالون الورد. يرجى إخبارنا بما يمكننا القيام به لمساعدتك.",
    "شكراً لك على رسالتك. نحن لسنا متوفرين في الوقت الحالي، ولكننا سنرد عليك في أسرع وقت ممكن.",
    "أهلاً وسهلاً بكِ في سبا النخبة، أوقات العمل من 4 الى 10 مساءً",
    "تآنسونا وتشرفونا، لبدء عملية الحجز يسعدنا تعبئة البيانات التالية: الاسم الثلاثي",
    "Thank you for contacting Glow Salon! How can we help you today?",
    "السلام عليكم نشكر اتصالك نجيب على رسالتك باقرب وقت ممكن",
  ])("flags salon greeting/away message: %s", (text) => {
    expect(isLikelyAutoReply(text)).toBe(true);
  });

  it.each([
    "كم الرسوم ؟",
    "متى يناسبك انتي ؟",
    "ممكن نتواصل على التليفون لوسمحت",
    "تمام",
    "شكرا لك 🌷",
    "اهلا اي كل شي تمام",
  ])("keeps human message: %s", (text) => {
    expect(isLikelyAutoReply(text)).toBe(false);
  });
});

describe("normalizeDigits", () => {
  it("converts Arabic-Indic digits and strips bidi marks", () => {
    expect(normalizeDigits("⁦٠٥٣٤٥⁩ ۱۲")).toBe("05345 12");
  });
});

describe("computeChatMetrics", () => {
  it("does not count an instant auto-greeting as a reply (the 56% vs 6% trap)", () => {
    const m = computeChatMetrics([
      us(OPENER, "2026-11-20T15:00:00Z"),
      lead("شكرا لك على تواصلك مع صالون الورد. كيف نقدر نخدمك؟", "2026-11-20T15:00:04Z"),
    ]);
    expect(m.startedBy).toBe("us");
    expect(m.leadMessages).toBe(1);
    expect(m.autoReplies).toBe(1);
    expect(m.humanTurns).toBe(0);
    expect(m.dialogue).toBe(false);
    expect(m.ourMessagesBeforeFirstHumanReply).toBeNull();
  });

  it("treats a long message 5 seconds after ours as automatic even without a known phrase", () => {
    const m = computeChatMetrics([
      us(OPENER, "2026-11-20T15:00:00Z"),
      lead("ا".repeat(150), "2026-11-20T15:00:05Z"),
    ]);
    expect(m.humanTurns).toBe(0);
  });

  it("counts human turns and the lag to the first human reply", () => {
    const m = computeChatMetrics([
      us(OPENER, "2026-10-27T15:00:00Z"),
      lead("كم الرسوم ؟", "2026-10-27T15:52:00Z"),
      us("الاشتراك سنوي [السعر]", "2026-10-27T16:44:00Z"),
      lead("عادي اكلمك اتصال", "2026-10-27T16:51:00Z"),
      lead("الان مشغوله", "2026-10-27T16:52:00Z"),
    ]);
    expect(m.humanTurns).toBe(2);
    expect(m.dialogue).toBe(true);
    expect(m.ourMessagesBeforeFirstHumanReply).toBe(1);
    expect(m.firstHumanReplyLagMinutes).toBe(52);
    expect(m.lastFrom).toBe("lead");
  });
});

describe("classifySalesSituation", () => {
  const now = t("2026-12-06T12:00:00Z");

  it("new lead → opener", () => {
    expect(classifySalesSituation([], now)).toMatchObject({ situation: "new_lead", kind: "opener" });
  });

  it("only our opener → follow-up for no reply", () => {
    expect(classifySalesSituation([us(OPENER)], now)).toMatchObject({
      situation: "opener_no_reply",
      kind: "follow_up",
    });
  });

  it("only auto-replies → auto_reply_only", () => {
    const r = classifySalesSituation(
      [us(OPENER), lead("مرحبا بك في صالون الورد، أوقات العمل من 1 الى 10")],
      now
    );
    expect(r).toMatchObject({ situation: "auto_reply_only", kind: "follow_up" });
  });

  it.each([
    ["كم الرسوم ؟", "price_question"],
    ["بكم السنه قلتي", "price_question"],
    ["ممكن نتواصل على التليفون لوسمحت", "call_requested"],
    ["متى يناسبك انتي ؟", "meeting_scheduling"],
    ["والله ما فتحنا للحين، بعد شهرين ان شاء الله", "timing_objection"],
    ["انا موظفة الاستقبال", "gatekeeper"],
    ["وش المزايا اللي عندكم؟", "general_reply"],
  ])("lead says %s → %s (reply)", (text, situation) => {
    const r = classifySalesSituation([us(OPENER), lead(text)], now);
    expect(r.situation).toBe(situation);
    expect(r.kind).toBe("reply");
  });

  it("price beats meeting when both appear in the same burst", () => {
    const r = classifySalesSituation(
      [us(OPENER), lead("كم السعر؟"), lead("ومتى نقدر نسوي اجتماع")],
      now
    );
    expect(r.situation).toBe("price_question");
  });

  it("lead went quiet after our reply → gone_quiet follow-up", () => {
    const r = classifySalesSituation(
      [us(OPENER), lead("وش تقدمون بالضبط؟"), us("نسوي لك صفحة حجز وبطاقة ولاء")],
      now
    );
    expect(r).toMatchObject({ situation: "gone_quiet", kind: "follow_up" });
  });

  it("timing objection we already answered stays a timing follow-up", () => {
    const r = classifySalesSituation(
      [us(OPENER), lead("شهرين 3 شهور"), us("الله يوفقكم")],
      now
    );
    expect(r).toMatchObject({ situation: "timing_objection", kind: "follow_up" });
  });

  it("free trial started 2+ days ago → trial_last_day nudge", () => {
    const r = classifySalesSituation(
      [
        us(OPENER, "2026-12-01T09:00:00Z"),
        lead("اكيد", "2026-12-01T10:00:00Z"),
        us("ممكن اسوي لك تجربه مجانيه لمدة ثلاث ايام شرايك ؟", "2026-12-04T09:00:00Z"),
        lead("تمام", "2026-12-04T10:00:00Z"),
        us("هذا الرابط وجربي", "2026-12-04T11:00:00Z"),
      ],
      now
    );
    expect(r).toMatchObject({ situation: "trial_last_day", kind: "follow_up" });
  });

  it("free trial started today → trial_active", () => {
    const r = classifySalesSituation(
      [
        us("نقدر نسوي لك تجربة مجانية ٣ ايام", "2026-12-06T08:00:00Z"),
        lead("كيف اضيف زيارة للعميلة؟", "2026-12-06T09:00:00Z"),
      ],
      now
    );
    expect(r).toMatchObject({ situation: "trial_active", kind: "reply" });
  });

  it("lead says they paid → post_sale", () => {
    const r = classifySalesSituation([us(OPENER), lead("كم السعر"), us("[السعر]"), lead("سددت")], now);
    expect(r).toMatchObject({ situation: "post_sale", kind: "reply" });
  });
});

describe("parseWhatsAppTranscript", () => {
  it("parses an iOS export with Arabic digits, continuation lines and a system line", () => {
    const raw = [
      "[٢٧/١٠/٢٠٢٦، ٦:٥٢:٠١ م] Salma: مرحبا معك سلمى من منصة نحجز",
      "نساعد الصالونات تنظم الحجوزات",
      "[27/10/2026, 6:53:10 PM] صالون الورد: كم الرسوم ؟",
      "[27/10/2026, 6:54:00 PM] صالون الورد: ‎<attached: 00000012-PHOTO.jpg>",
    ].join("\n");
    const p = parseWhatsAppTranscript(raw, ["Salma"]);
    expect(p.format).toBe("whatsapp_export");
    expect(p.messages).toHaveLength(3);
    expect(p.messages[0]).toMatchObject({ from: "us", kind: "text" });
    expect(p.messages[0].text).toContain("تنظم الحجوزات");
    expect(p.messages[0].at?.getHours()).toBe(18);
    expect(p.messages[1]).toMatchObject({ from: "lead", text: "كم الرسوم ؟" });
    expect(p.messages[2].kind).toBe("image");
    expect(p.senders).toEqual([
      { name: "Salma", role: "us" },
      { name: "صالون الورد", role: "lead" },
    ]);
  });

  it("parses an Android export and skips the encryption notice", () => {
    const raw = [
      "27/10/2026, 18:50 - Messages and calls are end-to-end encrypted. No one outside of this chat can read them.",
      "27/10/2026, 18:52 - Nehgz Hub: هلا والله",
      "27/10/2026, 18:53 - +966 5X XXX XXXX: تمام",
    ].join("\n");
    const p = parseWhatsAppTranscript(raw);
    expect(p.messages.map((m) => m.from)).toEqual(["us", "lead"]);
    expect(p.messages[0].at?.getDate()).toBe(27);
    expect(p.messages[0].at?.getMonth()).toBe(9);
  });

  it("parses the WhatsApp Web copy format (time first, year-first date)", () => {
    const raw = "[6:52 م، 2026/10/27] Nehgz Hub لإدارة الحجوزات: الدفع سنوي\n[7:51 م، 2026/10/27] نور: ايه";
    const p = parseWhatsAppTranscript(raw);
    expect(p.messages).toHaveLength(2);
    expect(p.messages[0]).toMatchObject({ from: "us", text: "الدفع سنوي" });
    expect(p.messages[0].at?.getFullYear()).toBe(2026);
    expect(p.messages[0].at?.getHours()).toBe(18);
  });

  it("falls back to role-prefixed lines", () => {
    const p = parseWhatsAppTranscript("أنا: هلا والله\nالعميل: كم السعر؟\nوهل فيه تجربة؟");
    expect(p.format).toBe("role_prefixed");
    expect(p.messages).toEqual([
      { from: "us", text: "هلا والله", at: null, kind: "text" },
      { from: "lead", text: "كم السعر؟\nوهل فيه تجربة؟", at: null, kind: "text" },
    ]);
  });

  it("treats unstructured text as the lead's message", () => {
    const p = parseWhatsAppTranscript("كم الرسوم؟");
    expect(p.format).toBe("plain");
    expect(p.messages).toEqual([{ from: "lead", text: "كم الرسوم؟", at: null, kind: "text" }]);
  });
});
