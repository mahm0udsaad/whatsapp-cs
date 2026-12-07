import { describe, it, expect, vi, beforeEach } from "vitest";

// In-memory stand-in for the admin Supabase client: enough of the query
// builder (select/eq/in/order/limit/maybeSingle/insert/update) for the service.
type Row = Record<string, unknown>;
const { db, writes } = vi.hoisted(() => ({
  db: {} as Record<string, Row[]>,
  writes: [] as Array<{ table: string; op: string; values: Row; filters: Array<[string, unknown]> }>,
}));

vi.mock("@/lib/supabase/admin", () => {
  function builder(table: string) {
    const filters: Array<[string, unknown[]]> = [];
    let op: "select" | "insert" | "update" = "select";
    let values: Row = {};
    let limit = Infinity;
    let order: { col: string; asc: boolean } | null = null;
    const rows = () => {
      let r = (db[table] || []).filter((row) => filters.every(([c, vs]) => vs.includes(row[c])));
      if (order) {
        const { col, asc } = order;
        r = [...r].sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1) * (asc ? 1 : -1));
      }
      return r.slice(0, limit);
    };
    const run = () => {
      if (op === "insert") {
        const row = { id: `draft-${(db[table] || []).length + 1}`, ...values };
        (db[table] ||= []).push(row);
        writes.push({ table, op, values, filters: [] });
        return { data: [row], error: null };
      }
      if (op === "update") {
        writes.push({ table, op, values, filters: filters.map(([c, v]) => [c, v[0]]) });
        rows().forEach((row) => Object.assign(row, values));
        return { data: null, error: null };
      }
      return { data: rows(), error: null };
    };
    const b = {
      select: () => b,
      insert: (v: Row) => ((op = "insert"), (values = v), b),
      update: (v: Row) => ((op = "update"), (values = v), b),
      eq: (c: string, v: unknown) => (filters.push([c, [v]]), b),
      in: (c: string, vs: unknown[]) => (filters.push([c, vs]), b),
      order: (col: string, o: { ascending: boolean }) => ((order = { col, asc: o.ascending }), b),
      limit: (n: number) => ((limit = n), b),
      maybeSingle: async () => {
        const r = run();
        return { data: Array.isArray(r.data) ? (r.data[0] ?? null) : null, error: r.error };
      },
      then: (resolve: (v: unknown) => void) => resolve(run()),
    };
    return b;
  }
  return { adminSupabaseClient: { from: (t: string) => builder(t) } };
});

vi.mock("@/lib/tenant", () => ({ getRestaurantForUserId: vi.fn(async () => null) }));

import {
  createSalesDraftForUser,
  getSalesCopilotStatus,
  isSalesCopilotEnabled,
  parseFeedbackBody,
  recordSalesDraftFeedback,
} from "@/lib/sales-copilot-service";

const HUB = "rest-hub";
const OTHER = "rest-other";
const fakeComplete = vi.fn(async () =>
  JSON.stringify({ variants: [{ text: "هلا 🌷 الباقة بـ 999 ريال بدل 1149 ريال، يناسبك أتصل الحين؟", rationale: "x" }] })
);

beforeEach(() => {
  process.env.SALES_COPILOT_RESTAURANT_IDS = HUB;
  delete process.env.SALES_COPILOT_PRICE_BOOK;
  writes.length = 0;
  fakeComplete.mockClear();
  for (const k of Object.keys(db)) delete db[k];
  Object.assign(db, {
    restaurants: [
      { id: HUB, owner_id: "owner-hub" },
      { id: OTHER, owner_id: "owner-other" },
    ],
    team_members: [
      { id: "tm1", user_id: "salma", restaurant_id: HUB, is_active: true },
      { id: "tm2", user_id: "ex-rep", restaurant_id: HUB, is_active: false },
      { id: "tm3", user_id: "other-agent", restaurant_id: OTHER, is_active: true },
    ],
    conversations: [
      { id: "c-hub", restaurant_id: HUB },
      { id: "c-other", restaurant_id: OTHER },
    ],
    messages: [
      { conversation_id: "c-hub", role: "agent", content: "هلا، معك سلمى من نحجز", message_type: "text", created_at: "2026-12-01T10:00:00Z" },
      { conversation_id: "c-hub", role: "customer", content: "كم السعر؟", message_type: "text", created_at: "2026-12-01T11:00:00Z" },
      { conversation_id: "c-hub", role: "system", content: "internal", message_type: "text", created_at: "2026-12-01T11:01:00Z" },
      { conversation_id: "c-other", role: "customer", content: "سر عميل آخر", message_type: "text", created_at: "2026-12-01T11:00:00Z" },
    ],
    sales_drafts: [],
  });
});

describe("isSalesCopilotEnabled", () => {
  it("only lists the configured tenants", () => {
    expect(isSalesCopilotEnabled(HUB, `${OTHER}, ${HUB}`)).toBe(true);
    expect(isSalesCopilotEnabled(HUB, "")).toBe(false);
    delete process.env.SALES_COPILOT_RESTAURANT_IDS;
    expect(isSalesCopilotEnabled(HUB)).toBe(false);
  });
});

describe("createSalesDraftForUser", () => {
  it("drafts from the conversation's own messages and logs the draft", async () => {
    const r = await createSalesDraftForUser("salma", { conversationId: "c-hub" }, { complete: fakeComplete });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.situation).toBe("price_question");
    expect(r.data.variants[0].text).toContain("999 ريال بدل 1149 ريال");
    expect(r.data.draftId).toBe("draft-1");

    const prompt = (fakeComplete.mock.calls[0] as unknown as [{ prompt: string }])[0].prompt;
    expect(prompt).toContain("كم السعر؟");
    expect(prompt).not.toContain("سر عميل آخر");
    expect(prompt).not.toContain("internal");

    const insert = writes.find((w) => w.table === "sales_drafts" && w.op === "insert");
    expect(insert?.values).toMatchObject({ restaurant_id: HUB, conversation_id: "c-hub", created_by_user_id: "salma" });
  });

  it("refuses a member of another tenant", async () => {
    const r = await createSalesDraftForUser("other-agent", { conversationId: "c-hub" }, { complete: fakeComplete });
    expect(r).toEqual({ ok: false, status: 403, error: "Forbidden: not a member of this tenant" });
    expect(fakeComplete).not.toHaveBeenCalled();
  });

  it("refuses an inactive team member", async () => {
    const r = await createSalesDraftForUser("ex-rep", { conversationId: "c-hub" }, { complete: fakeComplete });
    expect(r.ok).toBe(false);
  });

  it("refuses tenants without the feature flag, even for their own conversations", async () => {
    const r = await createSalesDraftForUser("other-agent", { conversationId: "c-other" }, { complete: fakeComplete });
    expect(r).toMatchObject({ ok: false, status: 403 });
    expect(fakeComplete).not.toHaveBeenCalled();
  });

  it("transcript mode checks membership of the given restaurant", async () => {
    const transcript = "سلمى: هلا\nالعميل: كم السعر؟";
    const denied = await createSalesDraftForUser(
      "other-agent",
      { transcript, restaurantId: HUB, repNames: ["سلمى"] },
      { complete: fakeComplete }
    );
    expect(denied).toMatchObject({ ok: false, status: 403 });

    const ok = await createSalesDraftForUser(
      "salma",
      { transcript, restaurantId: HUB, repNames: ["سلمى"] },
      { complete: fakeComplete }
    );
    expect(ok.ok).toBe(true);
    const insert = writes.find((w) => w.table === "sales_drafts" && w.op === "insert");
    expect(insert?.values).toMatchObject({ source: "transcript", conversation_id: null });
  });

  it("rejects an oversized transcript and an empty body", async () => {
    expect(
      await createSalesDraftForUser("salma", { transcript: "x".repeat(60_001), restaurantId: HUB })
    ).toMatchObject({ ok: false, status: 400 });
    expect(await createSalesDraftForUser("salma", {})).toMatchObject({ ok: false, status: 400 });
  });
});

describe("getSalesCopilotStatus", () => {
  it("is enabled for Hub members, disabled elsewhere, forbidden for outsiders", async () => {
    expect(await getSalesCopilotStatus("salma", HUB)).toEqual({ ok: true, data: { enabled: true } });
    expect(await getSalesCopilotStatus("owner-hub", HUB)).toEqual({ ok: true, data: { enabled: true } });
    expect(await getSalesCopilotStatus("other-agent", OTHER)).toEqual({ ok: true, data: { enabled: false } });
    expect(await getSalesCopilotStatus("other-agent", HUB)).toMatchObject({ ok: false, status: 403 });
    expect(await getSalesCopilotStatus("salma", null)).toMatchObject({ ok: false, status: 400 });
  });
});

describe("parseFeedbackBody", () => {
  it("validates status and variant", () => {
    expect(parseFeedbackBody({ status: "pending" }, 2)).toMatchObject({ ok: false });
    expect(parseFeedbackBody({ status: "used" }, 2)).toMatchObject({ ok: false });
    expect(parseFeedbackBody({ status: "used", chosenVariant: 2 }, 2)).toMatchObject({ ok: false });
    expect(parseFeedbackBody({ status: "rejected", note: "  طويلة " }, 2)).toEqual({
      ok: true,
      data: { status: "rejected", chosen_variant: null, final_text: null, feedback_note: "طويلة" },
    });
    expect(parseFeedbackBody({ status: "edited", chosenVariant: 1, finalText: " نص " }, 2)).toMatchObject({
      ok: true,
      data: { chosen_variant: 1, final_text: "نص" },
    });
  });
});

describe("recordSalesDraftFeedback", () => {
  it("updates a draft in the caller's tenant only", async () => {
    db.sales_drafts.push({ id: "d1", restaurant_id: HUB, variants: [{ text: "a" }, { text: "b" }] });
    expect(await recordSalesDraftFeedback("other-agent", "d1", { status: "rejected" })).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(await recordSalesDraftFeedback("salma", "d1", { status: "used", chosenVariant: 0 })).toEqual({
      ok: true,
      data: { id: "d1", status: "used" },
    });
    expect(db.sales_drafts[0]).toMatchObject({ status: "used", chosen_variant: 0 });
    const upd = writes.find((w) => w.op === "update");
    expect(upd?.filters).toEqual([
      ["id", "d1"],
      ["restaurant_id", HUB],
    ]);
  });

  it("404s an unknown draft", async () => {
    expect(await recordSalesDraftFeedback("salma", "nope", { status: "rejected" })).toMatchObject({
      ok: false,
      status: 404,
    });
  });
});
