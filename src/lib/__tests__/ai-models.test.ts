import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_GEMINI_FALLBACK_MODEL,
  DEFAULT_GEMINI_TEXT_MODEL,
  geminiFallbackModel,
  geminiModelChain,
  geminiTextModel,
  supportsThinkingOff,
  thinkingOff,
  withGeminiFallback,
} from "@/lib/ai-models";

describe("gemini model selection", () => {
  it("defaults to a primary + fallback chain", () => {
    expect(geminiTextModel({})).toBe(DEFAULT_GEMINI_TEXT_MODEL);
    expect(geminiFallbackModel({})).toBe(DEFAULT_GEMINI_FALLBACK_MODEL);
    expect(geminiModelChain({})).toEqual([DEFAULT_GEMINI_TEXT_MODEL, DEFAULT_GEMINI_FALLBACK_MODEL]);
  });

  it("never defaults to the overloaded lite preview model", () => {
    expect(geminiModelChain({})).not.toContain("gemini-3.1-flash-lite-preview");
  });

  it("honours env overrides and drops a duplicate or disabled fallback", () => {
    expect(geminiModelChain({ GEMINI_TEXT_MODEL: "m1", GEMINI_FALLBACK_MODEL: "m2" })).toEqual(["m1", "m2"]);
    expect(geminiModelChain({ GEMINI_TEXT_MODEL: "m1", GEMINI_FALLBACK_MODEL: "m1" })).toEqual(["m1"]);
    expect(geminiModelChain({ GEMINI_FALLBACK_MODEL: "none" })).toEqual([DEFAULT_GEMINI_TEXT_MODEL]);
  });

  it("only sends thinkingBudget 0 to models that accept it", () => {
    expect(supportsThinkingOff("gemini-3.5-flash")).toBe(true);
    expect(supportsThinkingOff("gemini-3.1-flash-lite-preview")).toBe(true);
    expect(supportsThinkingOff("gemini-3.5-flash-lite")).toBe(false);
    expect(supportsThinkingOff("gemini-2.5-pro")).toBe(false);
    expect(thinkingOff("gemini-3.5-flash")).toEqual({ thinkingConfig: { thinkingBudget: 0 } });
    expect(thinkingOff("gemini-3.5-flash-lite")).toEqual({});
  });
});

describe("withGeminiFallback", () => {
  it("moves to the next model when the first one fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const seen: string[] = [];
    const out = await withGeminiFallback(
      "test",
      async (model) => {
        seen.push(model);
        if (model === "a") throw new Error("503 high demand");
        return `ok:${model}`;
      },
      ["a", "b"]
    );
    expect(out).toBe("ok:b");
    expect(seen).toEqual(["a", "b"]);
  });

  it("rethrows the last error when every model fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      withGeminiFallback(
        "test",
        async (model) => {
          throw new Error(`fail:${model}`);
        },
        ["a", "b"]
      )
    ).rejects.toThrow("fail:b");
  });
});
