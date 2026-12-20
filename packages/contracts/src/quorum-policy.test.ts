import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { QuorumPolicy } from "./quorum";
import { CreateToolApprovalPolicyRequest, UpdateToolApprovalPolicyRequest } from "./tool-approvals";

const group = {
  seats: 2,
  selectors: [
    { kind: "user", userId: randomUUID() },
    { kind: "org_role", role: "admin" },
  ],
};
const base = { version: 1, groups: [group] };
const tier = { atLeastMinor: 100, groups: [group] };
const amount = { descriptorId: "payment-usd-v1", tiers: [tier] };
it("requires a versioned base with bounded unique selectors, groups and sorted inclusive thresholds", () => {
  expect(QuorumPolicy.parse({ ...base, amount })).toMatchObject({ amount });
  for (const invalid of [
    { version: 2 },
    { groups: [] },
    { groups: Array(11).fill(group) },
    { groups: [{ ...group, seats: 0 }] },
    { groups: [{ ...group, selectors: [group.selectors[0], group.selectors[0]] }] },
    { amount: { ...amount, field: "total" } },
    { amount: { ...amount, tiers: [tier, tier] } },
    { amount: { ...amount, tiers: [tier, { ...tier, atLeastMinor: 1 }] } },
    { amount: { ...amount, tiers: [{ ...tier, atLeastMinor: -1 }] } },
    { amount: { ...amount, tiers: Array(11).fill(tier) } },
  ])
    expect(QuorumPolicy.safeParse({ ...base, ...invalid }).success).toBe(false);
});
it("keeps old policy requests unchanged and rejects mixed reusable or disabled review", () => {
  const ordinary = {
    scopeUnitId: null,
    toolPattern: "notes__write",
    mode: "always",
    approverKind: "requester",
  };
  expect(CreateToolApprovalPolicyRequest.parse(ordinary)).toEqual(ordinary);
  expect(CreateToolApprovalPolicyRequest.parse({ ...ordinary, quorum: base })).toMatchObject({
    quorum: base,
  });
  for (const extra of [{ mode: "never" }, { mode: "when_tainted" }, { reusableScopes: ["hour"] }])
    expect(CreateToolApprovalPolicyRequest.safeParse({ ...ordinary, quorum: base, ...extra }).success).toBe(
      false,
    );
  expect(UpdateToolApprovalPolicyRequest.parse({ expectedVersion: 2, quorum: null }).quorum).toBeNull();
});
