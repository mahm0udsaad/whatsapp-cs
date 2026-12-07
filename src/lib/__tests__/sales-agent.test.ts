import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  decideSalesAutoReply,
  hasPlaceholder,
  isSalesAgentEnabled,
  runSalesAgent,
  toSalesMessages,
  withFallback,
} from "@/lib/sales-agent";
import { buildSalesDraftPrompt, type SalesDraftResult } from "@/lib/sales-copilot";
import { classifySalesSituation } from "@/lib/sales-signals";

const result = (
  situation: SalesDraftResult["situation"],
  texts: string[]
): SalesDraftResult => ({
  kind: "reply",
  situation,
  signals: [],
  variants: texts.map((text) => ({ text, rationale: "", warnings: [] })),
  warnings: [],
  exemplarIds: [],
  model: "m",
  promptVersion: "v",
});

beforeEach(() => {
  delete process.env.SALES_COPILOT_PRICE_BOOK;
});

describe("isSalesAgentEnabled", () => {
  it("only for listed tenants", () => {
    expect(isSalesAgentEnabled("a", "b, a")).toBe(true);
    expect(isSalesAgentEnabled("a", "")).toBe(false);
  });
});

describe("hasPlaceholder", () => {
  it("catches any fill-in slot", () => {
    expect(hasPlaceholder("السعر [السعر] ريال")).toBe(true);
    expect(hasPlaceholder("كلمني على [رقم]")).toBe(true);
    expect(hasPlaceholder("الباقة بـ 999 ريال بدل 1149")).toBe(false);
  });
});

describe("decideSalesAutoReply", () => {
  it("sends a clean reply with no hand-off for a price question", () => {
    const d = decideSalesAutoReply(
      result("price_question", ["باقة نمو الأعمال بـ 999 ريال بدل 1149 🌷 يناسبك نجرب لك ٣ أيام مجاناً؟"]),
      "كم السعر؟"
    );
    expect(d).toMatchObject({ action: "send", handoff: null });
  });

  it("skips a variant with a placeholder and sends the next one", () => {
    const d = decideSalesAutoReply(
      result("price_question", ["السعر [السعر]", "الباقة بـ 999 ريال 🌷"]),
      "كم السعر؟"
    );
    expect(d).toMatchObject({ action: "send", text: "الباقة بـ 999 ريال 🌷" });
  });

  it("escalates with the draft when every variant has a placeholder", () => {
    const d = decideSalesAutoReply(result("general_reply", ["سعر الـ HR [السعر]"]), "كم سعر نظام HR؟");
    expect(d).toEqual({
      action: "escalate",
      situation: "general_reply",
      handoff: { reason: "sales_needs_human", priority: "normal" },
      draft: "سعر الـ HR [السعر]",
    });
  });

  it("escalates when nothing came back", () => {
    expect(decideSalesAutoReply(result("general_reply", []), "مرحبا")).toMatchObject({
      action: "escalate",
      draft: null,
    });
  });

  it("replies and alerts urgently when the lead wants a call", () => {
    const d = decideSalesAutoReply(
      result("call_requested", ["أبشر 🌷 بيتواصل معك أحد الزملاء، متى يناسبك؟"]),
      "اتصلي علي"
    );
    expect(d).toMatchObject({
      action: "send",
      handoff: { reason: "lead_wants_call", priority: "urgent" },
    });
  });

  it("alerts when a paying client writes, and when the lead asks for a person", () => {
    expect(
      decideSalesAutoReply(result("post_sale", ["حياك الله 🌷 كيف نقدر نخدمك؟"]), "سويت التحويل")
    ).toMatchObject({ action: "send", handoff: { reason: "paying_client" } });
    expect(
      decideSalesAutoReply(result("general_reply", ["أبشر بحولك لزميل"]), "ابي اكلم موظف")
    ).toMatchObject({ action: "send", handoff: { reason: "customer_asked_human", priority: "urgent" } });
  });

  it("does not auto-reply to a complaint/refund", () => {
    const d = decideSalesAutoReply(result("general_reply", ["نعتذر منك"]), "ابي استرجاع فلوسي النظام سيء");
    expect(d).toMatchObject({ action: "escalate", handoff: { reason: "sensitive", priority: "urgent" } });
  });
});

describe("toSalesMessages", () => {
  it("maps roles, taps and interactive bodies, drops system rows", () => {
    const msgs = toSalesMessages([
      { role: "agent", content: "menu", message_type: "interactive", metadata: { interactive: { body: "وش يهمك؟" } }, created_at: "2026-12-07T10:00:00Z" },
      { role: "customer", content: "[user_action:more_hr]", message_type: "interactive_reply", metadata: { tap: { title: "نظام HR" } }, created_at: "2026-12-07T10:01:00Z" },
      { role: "system", content: "x", message_type: "text", metadata: null, created_at: null },
      { role: "customer", content: "[user_action:learn_more]", message_type: "interactive_reply", metadata: null, created_at: null },
    ]);
    expect(msgs.map((m) => [m.from, m.text])).toEqual([
      ["us", "وش يهمك؟"],
      ["lead", "نظام HR"],
      ["lead", "[user_action:learn_more]"],
    ]);
  });
});

describe("withFallback", () => {
  it("uses the fallback model when the primary fails (e.g. 503)", async () => {
    const primary = vi.fn(async () => {
      throw new Error("[503 Service Unavailable] high demand");
    });
    const fallback = vi.fn(async () => "ok");
    await expect(withFallback(primary, fallback)({ system: "", prompt: "" })).resolves.toBe("ok");
    await expect(withFallback(primary, null)({ system: "", prompt: "" })).rejects.toThrow("503");
  });
});

describe("auto-mode prompt", () => {
  it("adds the auto rules, product facts and business brief", () => {
    const { system } = buildSalesDraftPrompt(
      { messages: [], mode: "auto", knowledge: "نظام HR: حضور وانصراف", businessBrief: "عرض الشهر" },
      classifySalesSituation([], new Date()),
      [],
      "opener"
    );
    expect(system).toContain("ممنوع تكتب أي خانة للتعبئة");
    expect(system).toContain("نظام HR: حضور وانصراف");
    expect(system).toContain("عرض الشهر");
    expect(system).not.toContain("أنت لا ترسل شيء");
  });
});

describe("runSalesAgent", () => {
  it("uses the confirmed price list and returns a send decision", async () => {
    const complete = vi.fn(async () =>
      JSON.stringify({ variants: [{ text: "الباقة بـ 999 ريال بدل 1149 ريال 🌷 تحب نجربها لك ٣ أيام؟", rationale: "" }] })
    );
    const { decision, result: r } = await runSalesAgent(
      { history: [{ from: "lead", text: "كم السعر؟", at: null }], customerMessage: "كم السعر؟" },
      { complete }
    );
    expect(r.promptVersion).toMatch(/^sales-agent-v1/);
    expect(decision).toMatchObject({ action: "send", situation: "price_question" });
    const { system } = (complete.mock.calls[0] as unknown as [{ system: string }])[0];
    expect(system).toContain("باقة نمو الأعمال: 999 ريال بدل 1149 ريال");
  });

  it("an invented price becomes a placeholder, so it escalates instead of sending", async () => {
    const complete = vi.fn(async () =>
      JSON.stringify({ variants: [{ text: "نظام HR بـ 450 ريال شهرياً", rationale: "" }] })
    );
    const { decision } = await runSalesAgent(
      { history: [{ from: "lead", text: "كم سعر HR؟", at: null }], customerMessage: "كم سعر HR؟" },
      { complete }
    );
    expect(decision).toMatchObject({ action: "escalate", handoff: { reason: "sales_needs_human" } });
  });
});
