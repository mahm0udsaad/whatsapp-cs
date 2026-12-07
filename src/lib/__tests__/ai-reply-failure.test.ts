import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({ adminSupabaseClient: {} }));
vi.mock("@/lib/order-manager", () => ({ createOrder: vi.fn() }));

import {
  AI_ERROR_ESCALATION_REASON,
  escalateAiFailure,
  summarizeAiError,
} from "@/lib/ai-reply-failure";

const GEMINI_503 = new Error(
  "[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite-preview:generateContent: [503 Service Unavailable] This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later."
);

const input = {
  jobId: "job-1",
  restaurantId: "rest-1",
  conversationId: "conv-1",
  customerPhone: "+966500000000",
  customerName: "عميل",
  inboundContent: "مهتم اعرف اكثر",
  error: GEMINI_503,
};

describe("summarizeAiError", () => {
  it("keeps the status and reason, drops the URL and SDK prefix", () => {
    const s = summarizeAiError(GEMINI_503);
    expect(s.startsWith("503")).toBe(true);
    expect(s).toContain("high demand");
    expect(s).not.toContain("https://");
    expect(s).not.toContain("GoogleGenerativeAI");
    expect(s.length).toBeLessThanOrEqual(160);
  });

  it("handles non-Error values", () => {
    expect(summarizeAiError("timeout")).toBe("timeout");
    expect(summarizeAiError(undefined)).toBe("unknown error");
  });
});

describe("escalateAiFailure", () => {
  it("creates an urgent ai_error escalation and completes the job; nothing is sent", async () => {
    const createOrder = vi.fn(async () => "order-1");
    const completeJob = vi.fn(async () => {});
    const r = await escalateAiFailure(input, { createOrder, completeJob });

    expect(createOrder).toHaveBeenCalledWith({
      restaurantId: "rest-1",
      conversationId: "conv-1",
      customerPhone: "+966500000000",
      customerName: "عميل",
      type: "escalation",
      details: "مهتم اعرف اكثر",
      escalationReason: AI_ERROR_ESCALATION_REASON,
      priority: "urgent",
    });
    expect(completeJob).toHaveBeenCalledWith("job-1", expect.stringMatching(/^ai_error: 503 /));
    expect(r.orderId).toBe("order-1");
  });

  it("still completes the job when the escalation cannot be created", async () => {
    const createOrder = vi.fn(async () => {
      throw new Error("db down");
    });
    const completeJob = vi.fn(async () => {});
    const r = await escalateAiFailure(input, { createOrder, completeJob });
    expect(completeJob).toHaveBeenCalledTimes(1);
    expect(r.orderId).toBeNull();
  });

  it("never throws even if completing the job fails", async () => {
    await expect(
      escalateAiFailure(input, {
        createOrder: async () => "o",
        completeJob: async () => {
          throw new Error("x");
        },
      })
    ).resolves.toMatchObject({ orderId: "o" });
  });
});
