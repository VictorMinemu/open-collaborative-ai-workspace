import type { CheckedReference } from "@ocw/contracts";
import type { TestHelper } from "./testing-helper-delivery";
export const answerHelper = (
  x: TestHelper,
  reference: CheckedReference = x.p.reference,
  text = "I verified the timestamp",
) => x.call("/subagents/result", { status: "complete", claims: [{ text, references: [reference] }] });
export const doneHelper = (x: TestHelper) =>
  x.request(`/turns/${x.input.eventId}/done`, { agentId: x.input.agentId, outcome: "replied" });
