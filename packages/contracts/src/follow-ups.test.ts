import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { BoundedAssessment, CheckedReference, FollowUpDecision, FollowUpTerms } from "./background";

const check = { id: randomUUID(), label: "The due date has passed", test: "date_reached" };
const terms = {
  objective: "Wait for settlement",
  source: { kind: "date", date: "2027-03-03" },
  timeZone: "UTC",
  reviewDays: 1,
  reminderDays: 7,
  criteria: [check],
  actions: ["read", "compare", "record", "remind"],
  requiresApproval: ["close"],
  assessment: "deterministic",
};
it("binds date, board and verified feed terms to one declared source", () => {
  expect(FollowUpTerms.parse(terms)).toEqual(terms);
  for (const kind of ["board", "mail", "webhook"]) {
    const source = { kind, id: randomUUID() };
    expect(
      FollowUpTerms.safeParse({ ...terms, source, criteria: [{ ...check, test: "review" }] }).success,
    ).toBe(true);
    expect(
      FollowUpTerms.safeParse({ ...terms, source: { ...source, url: "https://example.invalid" } }).success,
    ).toBe(false);
  }
});
it("refuses unbounded, ambiguous or credential-bearing terms", () => {
  for (const patch of [
    { userId: randomUUID() },
    { source: { kind: "page" } },
    { source: { kind: "date", date: "2027-02-29" } },
    { criteria: [] },
    { criteria: [check, check] },
    { criteria: Array(9).fill(check) },
    { actions: ["write"] },
    { actions: ["read"] },
    { reviewDays: 0 },
    { reminderDays: 0 },
    { objective: "TOKEN=abcdefgh" },
    { objective: "https://example.invalid" },
    { accepted: true },
  ]) {
    expect(FollowUpTerms.safeParse({ ...terms, ...patch }).success).toBe(false);
  }
});
it("keeps revisions, actions, evidence and assessment claims separate", () => {
  const decision = {
    action: "confirm",
    requestId: randomUUID(),
    expectedVersion: 1,
    actionHash: "1".repeat(64),
  };
  expect(FollowUpDecision.parse(decision)).toEqual(decision);
  for (const field of ["expectedVersion", "actionHash", "requestId"])
    expect(FollowUpDecision.safeParse({ ...decision, [field]: undefined }).success).toBe(false);
  const reference = { kind: "date", id: randomUUID(), version: "1" };
  expect(CheckedReference.parse(reference)).toEqual(reference);
  expect(CheckedReference.safeParse({ ...reference, url: "file:///dev/null" }).success).toBe(false);
  expect(
    BoundedAssessment.safeParse({ items: [{ criterionId: check.id, outcome: "met", references: [] }] })
      .success,
  ).toBe(false);
  expect(
    BoundedAssessment.safeParse({
      items: [{ criterionId: check.id, outcome: "met", references: [reference] }],
    }).success,
  ).toBe(true);
});
