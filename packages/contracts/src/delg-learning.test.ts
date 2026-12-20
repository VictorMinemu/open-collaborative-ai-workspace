import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  AdaptiveActivationDecision,
  AdaptiveConsent,
  AdaptiveEnrollment,
  AdaptiveReport,
  InventoryArguments,
} from "./adaptive-review";

const ruleId = randomUUID(),
  reviewers = [randomUUID(), randomUUID()];
const enrollment = {
  agentId: randomUUID(),
  requesterId: randomUUID(),
  installationId: randomUUID(),
  descriptor: "inventory_availability",
  arguments: { id: 1 },
  reviewers,
  revision: 1,
};
it("allows only the exact bounded inventory read, excluding requester and duplicate reviewers", () => {
  expect(AdaptiveEnrollment.parse(enrollment)).toEqual(enrollment);
  for (const bad of [0, -1, 1.5, "1", Number.NaN, 2147483648])
    expect(InventoryArguments.safeParse({ id: bad }).success).toBe(false);
  expect(InventoryArguments.safeParse({ id: 2147483647 }).success).toBe(true);
  for (const patch of [
    { score: 1 },
    { url: "https://example.test" },
    { reviewers: [] },
    { reviewers: Array.from({ length: 9 }, () => randomUUID()) },
    { reviewers: [...reviewers, ...reviewers] },
    { reviewers: [enrollment.requesterId] },
    { arguments: { id: 1, write: true } },
    { descriptor: "read_record" },
    { revision: 0 },
  ])
    expect(AdaptiveEnrollment.safeParse({ ...enrollment, ...patch }).success).toBe(false);
});
it("cannot substitute consent, a different requester or a report for activation", () => {
  const consent = { ruleId, revision: 1, commitment: "1".repeat(64), acknowledged: true };
  expect(AdaptiveConsent.parse(consent)).toEqual(consent);
  for (const patch of [{ acknowledged: false }, { requesterId: randomUUID() }, { days: 15 }])
    expect(AdaptiveConsent.safeParse({ ...consent, ...patch }).success).toBe(false);
  expect(AdaptiveActivationDecision.safeParse(consent).success).toBe(false);
  expect(AdaptiveReport.safeParse(consent).success).toBe(false);
});
