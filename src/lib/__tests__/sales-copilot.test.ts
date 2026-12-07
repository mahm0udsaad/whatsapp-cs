import { describe, it, expect, vi } from "vitest";
import {
  buildSalesDraftPrompt,
  generateSalesDrafts,
  lintDraft,
  parseSalesDraftResponse,
  redactSecrets,
  selectExemplars,
  type CompleteFn,
} from "@/lib/sales-copilot";
import { DEFAULT_PRICE_BOOK, SALES_EXEMPLARS, loadPriceBook } from "@/lib/sales-playbook";
import { classifySalesSituation, SALES_SITUATIONS, type SalesMessage } from "@/lib/sales-signals";

const us = (text: string): SalesMessage => ({ from: "us", text, at: null });
const lead = (text: string): SalesMessage => ({ from: "lead", text, at: null });

const fakeModel = (variants: Array<{ text: string; rationale?: string }>): CompleteFn =>
  vi.fn(async () => JSON.stringify({ variants: variants.map((v) => ({ rationale: "سبب", ...v })) }));

describe("playbook data", () => {
  it("every situation has at least one positive exemplar to learn from", () => {
    for (const s of SALES_SITUATIONS) {
      const picked = selectExemplars(s, "reply");
      expect(picked.some((e) => e.outcome !== "ignored"), s).toBe(true);
    }
  });

  it("exemplars carry no phone numbers, emails or hard-coded prices", () => {
    for (const e of SALES_EXEMPLARS) {
      const all = `${e.context} ${e.message}`;
      expect(all, e.id).not.toMatch(/05\d{8}|\+966|@\w+\./);
      expect(lintDraft(e.message, { kind: e.kind }).text, e.id).toBe(e.message.trim());
    }
  });

  it("exemplar ids are unique", () => {
    const ids = SALES_EXEMPLARS.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("selectExemplars", () => {
  it("puts won examples first and adds exactly one negative example", () => {
    const picked = selectExemplars("price_question", "reply");
    expect(picked[0].outcome).toBe("won");
    expect(picked.filter((e) => e.outcome === "ignored")).toHaveLength(1);
    expect(picked.every((e) => e.situations.includes("price_question"))).toBe(true);
  });

  it("the opener examples include the PDF blast as the don't-do", () => {
    const picked = selectExemplars("new_lead", "opener");
    expect(picked.map((e) => e.id)).toContain("op-pdf-blast");
    expect(picked.find((e) => e.id === "op-pdf-blast")?.outcome).toBe("ignored");
  });
});

describe("lintDraft", () => {
  it("blocks any request for a password or OTP", () => {
    for (const text of [
      "ارسلي لي الكود اللي وصلك عشان نفعل تابي",
      "هذي كلمة المرور حقتك",
      "عطيني رمز التحقق لو سمحتي",
      "send me the OTP please",
    ]) {
      expect(lintDraft(text, { kind: "reply" }).blocked.length, text).toBeGreaterThan(0);
    }
  });

  it("replaces prices that are not in the price list", () => {
    const r = lintDraft("الاشتراك سنوي 1149 ريال وفيه خصم بسعر 999", { kind: "reply" });
    expect(r.text).toBe("الاشتراك سنوي [السعر] ريال وفيه خصم بسعر [السعر]");
    expect(r.warnings.join(" ")).toContain("قائمة الأسعار");
  });

  it("keeps prices that are in the price list (Arabic digits too)", () => {
    const r = lintDraft("سعرها ٧٠٠ ريال سنوي", {
      kind: "reply",
      priceBook: [{ label: "بطاقة الولاء", amountSar: 700 }],
    });
    expect(r.text).toBe("سعرها ٧٠٠ ريال سنوي");
    expect(r.warnings).toHaveLength(0);
  });

  it("replaces an unknown price written in Arabic digits", () => {
    expect(lintDraft("بسعر ٩٩٩ لمدة ٢٤ ساعة", { kind: "reply" }).text).toBe("بسعر [السعر] لمدة ٢٤ ساعة");
  });

  it("warns on marketing promises, Egyptian dialect, links in openers and length", () => {
    expect(lintDraft("احنا نسوق لك ونجيب لك عملاء", { kind: "reply" }).warnings.join()).toContain("نسوّق");
    expect(lintDraft("بصي حضرتك حنبعت لك الرابط", { kind: "reply" }).warnings.join()).toContain("مصرية");
    expect(lintDraft("هلا! شوفي شغلنا https://example.com", { kind: "opener" }).warnings.join()).toContain("رابط");
    expect(lintDraft("ا".repeat(400), { kind: "opener" }).warnings.join()).toContain("طويلة");
  });

  it("strips phone numbers from drafts", () => {
    const r = lintDraft("تواصلي معي على 0551234567", { kind: "reply" });
    expect(r.text).toBe("تواصلي معي على [رقم]");
  });
});

describe("redactSecrets", () => {
  it("removes phone numbers, emails and credentials from history", () => {
    const out = redactSecrets("رقمي 0551234567 والايميل a.b@test.com اسم المستخدم salon1 كلمة المرور Aa112233");
    expect(out).not.toMatch(/0551234567|a\.b@test\.com|salon1|Aa112233/);
  });
});

describe("parseSalesDraftResponse", () => {
  it("parses fenced JSON and drops empty variants", () => {
    const raw = '```json\n{"variants":[{"text":"هلا","rationale":"قصيرة"},{"text":"  "},{"text":"ب"}]}\n```';
    expect(parseSalesDraftResponse(raw)).toEqual([
      { text: "هلا", rationale: "قصيرة" },
      { text: "ب", rationale: "" },
    ]);
  });

  it("returns [] for garbage", () => {
    expect(parseSalesDraftResponse("sorry, I can't")).toEqual([]);
  });
});

describe("buildSalesDraftPrompt", () => {
  it("includes rules, the situation goal, exemplars and redacted history — never the lead's number", () => {
    const messages = [us("مرحبا معك سلمى من نحجز"), lead("كم الرسوم ؟ رقمي 0551234567")];
    const s = classifySalesSituation(messages);
    const ex = selectExemplars(s.situation, s.kind);
    const { system, prompt } = buildSalesDraftPrompt({ messages, repName: "سلمى" }, s, ex, s.kind);
    expect(system).toContain("لا تطلب أبداً كلمة مرور");
    expect(system).toContain("[السعر]");
    expect(prompt).toContain("العميل سأل عن السعر");
    expect(prompt).toContain("re-price-direct");
    expect(prompt).toContain("سلمى");
    expect(prompt).not.toContain("0551234567");
  });

  it("lists the approved prices when a price book is given", () => {
    const s = classifySalesSituation([]);
    const { system } = buildSalesDraftPrompt(
      { messages: [], priceBook: [{ label: "الباقة السنوية", amountSar: 1149 }] },
      s,
      [],
      "opener"
    );
    expect(system).toContain("الباقة السنوية: 1149 ريال");
  });
});

describe("generateSalesDrafts", () => {
  it("drafts a reply to a price question and lints each variant", async () => {
    const complete = fakeModel([
      { text: "الاشتراك سنوي 1149 ريال وشامل كل شي. يناسبك أتصل عليك الحين؟" },
      { text: "سعرنا [السعر] سنوي بدون عمولة، وتقدرين تجربين ٣ أيام مجاناً، شرايك؟" },
    ]);
    const r = await generateSalesDrafts(
      { messages: [us("مرحبا معك سلمى من نحجز"), lead("كم الرسوم ؟")], repName: "سلمى" },
      { complete, model: "test-model" }
    );
    expect(complete).toHaveBeenCalledOnce();
    expect(r.kind).toBe("reply");
    expect(r.situation).toBe("price_question");
    expect(r.variants).toHaveLength(2);
    expect(r.variants[0].text).toContain("[السعر] ريال");
    expect(r.variants[0].warnings.length).toBeGreaterThan(0);
    expect(r.exemplarIds).toContain("re-price-direct");
    expect(r.model).toBe("test-model");
    expect(r.promptVersion).toMatch(/^sales-copilot-v1\//);
  });

  it("drops a variant that asks for an OTP and tells the rep", async () => {
    const complete = fakeModel([
      { text: "ارسلي لي الكود اللي وصلك على الجوال" },
      { text: "تمام، أكمل التفعيل من عندنا وأبلغك 🌷" },
    ]);
    const r = await generateSalesDrafts({ messages: [us("هلا"), lead("وش المطلوب مني؟")] }, { complete });
    expect(r.variants.map((v) => v.text)).toEqual(["تمام، أكمل التفعيل من عندنا وأبلغك 🌷"]);
    expect(r.warnings.join(" ")).toContain("رمز تحقق");
  });

  it("warns when the only replies are salon auto-greetings", async () => {
    const complete = fakeModel([{ text: "هلا والله 🌷 ممكن رقم الإدارة؟" }]);
    const r = await generateSalesDrafts(
      { messages: [us("مرحبا معك سلمى من نحجز"), lead("شكرا لك على تواصلك مع صالون الورد")] },
      { complete }
    );
    expect(r.situation).toBe("auto_reply_only");
    expect(r.kind).toBe("follow_up");
    expect(r.warnings.join(" ")).toContain("ردود آلية");
  });

  it("respects a forced kind (opener for an empty conversation)", async () => {
    const complete = fakeModel([{ text: "هلا والله، معك سلمى من نحجز 🌷" }]);
    const r = await generateSalesDrafts({ messages: [], kind: "opener" }, { complete });
    expect(r.kind).toBe("opener");
    expect(r.situation).toBe("new_lead");
  });

  it("returns a warning instead of throwing when the model output is unreadable", async () => {
    const r = await generateSalesDrafts({ messages: [] }, { complete: async () => "not json" });
    expect(r.variants).toEqual([]);
    expect(r.warnings.join(" ")).toContain("ما قدرنا نقرأ");
  });
});

describe("loadPriceBook", () => {
  it("reads valid entries and ignores junk", () => {
    expect(
      loadPriceBook('[{"label":"سنوي","amountSar":1149,"originalSar":1500},{"label":"x"},5]')
    ).toEqual([{ label: "سنوي", amountSar: 1149, originalSar: 1500 }]);
  });

  it("defaults to the confirmed price list (نمو الأعمال 999 بدل 1149)", () => {
    expect(loadPriceBook(undefined)).toBe(DEFAULT_PRICE_BOOK);
    expect(loadPriceBook("not json")).toBe(DEFAULT_PRICE_BOOK);
    expect(DEFAULT_PRICE_BOOK).toEqual([
      { label: "باقة نمو الأعمال", amountSar: 999, originalSar: 1149 },
    ]);
  });

  it("an explicit empty list disables prices", () => {
    expect(loadPriceBook("[]")).toEqual([]);
  });
});

describe("price book in lint and prompt", () => {
  it("allows the current and struck-through price, replaces anything else", () => {
    const r = lintDraft("الباقة بـ 999 ريال بدل 1149 ريال، ولو تبين بسعر 749", {
      kind: "reply",
      priceBook: DEFAULT_PRICE_BOOK,
    });
    expect(r.text).toContain("999 ريال");
    expect(r.text).toContain("1149 ريال");
    expect(r.text).not.toContain("749");
    expect(r.text).toContain("[السعر]");
  });

  it("shows the original price in the system prompt", () => {
    const s = classifySalesSituation([], new Date());
    const { system } = buildSalesDraftPrompt(
      { messages: [], priceBook: DEFAULT_PRICE_BOOK },
      s,
      [],
      "opener"
    );
    expect(system).toContain("باقة نمو الأعمال: 999 ريال بدل 1149 ريال");
  });
});
