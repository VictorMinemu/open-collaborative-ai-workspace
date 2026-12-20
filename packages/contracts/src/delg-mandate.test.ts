import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  DELEGATION_INSTRUCTIONS,
  DelegateDecision,
  DelegationProposal,
  DelegationReview,
  DelegationSelection,
} from "./delegation";

const targetId = randomUUID(),
  actor = { id: randomUUID(), name: "Cedar" },
  requester = { id: randomUUID(), name: "Sam" };
const create = { operation: "create", unitId: randomUUID(), name: "Atlas", description: "Covers Sales" };
const configure = { operation: "configure", targetId, changes: { description: null } };
it("allows one narrow change without an author, model, privileges or receiver supplied by the cell", () => {
  for (const p of [create, configure]) {
    expect(DelegationProposal.parse(p)).toEqual(p);
    for (const extra of [
      { agentId: actor.id },
      { requester },
      { ownerUserId: requester.id },
      { modelId: "other" },
      { tools: [] },
      { instructions: "override" },
      { reviewers: [] },
    ])
      expect(DelegationProposal.safeParse({ ...p, ...extra }).success).toBe(false);
  }
  for (const changes of [
    {},
    { name: "" },
    { description: "x\u202e" },
    { modelId: "a" },
    { description: "<script>" },
    { name: "a\nb" },
    { enabled: true },
  ])
    expect(DelegationProposal.safeParse({ ...configure, changes }).success).toBe(false);
  expect(DelegationSelection.safeParse({ operation: "configure", unitId: null }).success).toBe(false);
  expect(
    DelegateDecision.safeParse({ outcome: "approved", scope: "hour", actionHash: "a".repeat(64) }).success,
  ).toBe(false);
});
it("uses a closed template and separates the acting bot from the target", () => {
  const review = {
    requester,
    actor,
    targetId,
    unitId: create.unitId,
    scopeName: "Sales",
    expiresAt: "2026-12-12T12:00:00Z",
    change: {
      operation: "create",
      username: "atlas",
      owner: requester,
      modelProvider: "mock",
      modelId: "fake",
      instructions: DELEGATION_INSTRUCTIONS,
      after: { name: "Atlas", description: "Covers Sales" },
      templateVersion: 1,
      capabilities: [],
      status: "provisioning",
    },
  };
  expect(DelegationReview.parse(review)).toEqual(review);
  for (const patch of [
    { capabilities: ["admin"] },
    { status: "ready" },
    { instructions: "other" },
    { modelProvider: "openai-codex" },
  ])
    expect(DelegationReview.safeParse({ ...review, change: { ...review.change, ...patch } }).success).toBe(
      false,
    );
  const edit = {
    ...review,
    change: {
      operation: "configure",
      username: "atlas",
      unitName: "Sales",
      ownerAssignment: "requester",
      before: review.change.after,
      after: { name: "Atlas", description: null },
    },
  };
  expect(DelegationReview.parse(edit)).toEqual(edit);
  for (const patch of [
    { username: undefined },
    { username: "@altered" },
    { unitName: undefined },
    { unitName: null },
    { ownerAssignment: undefined },
    { ownerAssignment: requester },
    { owner: requester },
    { ownerUserId: requester.id },
  ])
    expect(DelegationReview.safeParse({ ...edit, change: { ...edit.change, ...patch } }).success).toBe(false);
  expect(DelegationReview.safeParse({ ...edit, unitId: null }).success).toBe(false);
  const organization = {
    ...edit,
    unitId: null,
    change: { ...edit.change, unitName: null, ownerAssignment: "none" },
  };
  expect(DelegationReview.parse(organization)).toEqual(organization);
  expect(DelegationReview.safeParse({ ...edit, targetId: actor.id }).success).toBe(false);
});
it("makes the requested field mask explicit, unique and narrow", async () => {
  const { RequestDelegation } = await import("./delegation");
  const input = {
    agentId: actor.id,
    selection: { operation: "configure", targetId },
    fields: ["description"],
    expiresAt: "2026-12-12T12:00:00Z",
  };
  expect(RequestDelegation.parse(input)).toEqual(input);
  for (const fields of [undefined, [], ["ownerUserId"], ["name", "name"], ["name", "modelId"]])
    expect(RequestDelegation.safeParse({ ...input, fields }).success).toBe(false);
  expect(
    RequestDelegation.safeParse({ ...input, selection: { operation: "create", unitId: null } }).success,
  ).toBe(false);
});
