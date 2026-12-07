import { escalationReasonLabel, escalationReasonTone } from "../lib/escalation-labels";

describe("ai_error escalation label", () => {
  it("tells the agent the bot failed and they must reply manually", () => {
    expect(escalationReasonLabel("ai_error")).toContain("ردّ يدوياً");
    expect(escalationReasonTone("ai_error")).toBe("danger");
  });
});
