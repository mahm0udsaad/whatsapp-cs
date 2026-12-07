import {
  clampTranscript,
  feedbackForSend,
  MAX_TRANSCRIPT_CHARS,
  parseRepNames,
  situationLabel,
} from "../lib/sales-copilot";

describe("feedbackForSend", () => {
  const picked = { draftId: "d1", variantIndex: 1, text: "هلا 🌷\nيناسبك أتصل الحين؟" };

  it("is 'used' when the variant is sent as is (whitespace ignored)", () => {
    expect(feedbackForSend(picked, "هلا 🌷  يناسبك أتصل الحين؟ ")).toEqual({
      status: "used",
      chosenVariant: 1,
      finalText: "هلا 🌷  يناسبك أتصل الحين؟",
    });
  });

  it("is 'edited' when the rep changed the text", () => {
    expect(feedbackForSend(picked, "هلا 🌷 أتصل عليك بعد العصر؟")).toMatchObject({
      status: "edited",
      chosenVariant: 1,
    });
  });

  it("logs nothing without a picked draft, a draft id or text", () => {
    expect(feedbackForSend(null, "x")).toBeNull();
    expect(feedbackForSend({ ...picked, draftId: "" }, "x")).toBeNull();
    expect(feedbackForSend(picked, "   ")).toBeNull();
  });
});

describe("parseRepNames", () => {
  it("splits on Arabic and Latin commas and new lines", () => {
    expect(parseRepNames("سلمى، Nehgz Hub,\n منال ,")).toEqual(["سلمى", "Nehgz Hub", "منال"]);
  });
});

describe("clampTranscript", () => {
  it("keeps short pastes and drops the oldest lines of long ones", () => {
    expect(clampTranscript("a\nb")).toBe("a\nb");
    const long = "old line\n" + "x".repeat(MAX_TRANSCRIPT_CHARS);
    const out = clampTranscript(long);
    expect(out.length).toBeLessThanOrEqual(MAX_TRANSCRIPT_CHARS);
    expect(out.startsWith("old")).toBe(false);
  });
});

describe("situationLabel", () => {
  it("maps known situations and passes unknown ones through", () => {
    expect(situationLabel("price_question")).toBe("يسأل عن السعر");
    expect(situationLabel("something_new")).toBe("something_new");
  });
});
