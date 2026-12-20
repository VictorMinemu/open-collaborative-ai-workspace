import { AutomationRunReason, BackgroundFailureCause, FAILURE_SENTENCES } from "@ocw/contracts";
import { expect, it } from "vitest";
import { runReasonSentence } from "./automation-queries";

it("renders every old and new history reason with the checked recovery wording", () => {
  for (const reason of AutomationRunReason.options) {
    const label = runReasonSentence(reason, { bot: "Nova", conversation: "Office", maxRunsPerDay: 2 });
    expect(label.length).toBeGreaterThan(8);
    const parsed = BackgroundFailureCause.safeParse(reason);
    if (parsed.success && !["model_not_allowed", "delivery_failed"].includes(reason))
      expect(label).toEqual(FAILURE_SENTENCES[parsed.data]);
  }
});
