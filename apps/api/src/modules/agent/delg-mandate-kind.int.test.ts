import { randomUUID } from "node:crypto";
import {
  ApprovalView,
  DELEGATE_KIND,
  DELEGATION_INSTRUCTIONS,
  type DelegationReview,
  KNOWN_APPROVAL_KINDS,
} from "@ocw/contracts";
import type { delegatedActions } from "@ocw/db";
import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { actionHash } from "../approval";
import { delegatedHashInput } from "./delegation-kind";

const setup = keysFixture();
const hash = (a: typeof delegatedActions.$inferSelect) => actionHash(DELEGATE_KIND, delegatedHashInput(a));

it("uses the registered one-use kind and refuses an orphan before publishing any detail", async () => {
  const f = setup();
  expect(KNOWN_APPROVAL_KINDS).toContain(DELEGATE_KIND);
  const id = randomUUID();
  await expect(
    f.stack.built.core.db.withTenant({ organizationId: f.orgA, userId: f.samId }, (tx) =>
      f.stack.built.approvals.request(tx, {
        kind: DELEGATE_KIND,
        resourceId: id,
        requestedByAgentId: f.keeperId,
        requestedForUserId: f.samId,
        eventId: randomUUID(),
      }),
    ),
  ).rejects.toMatchObject({ code: "delegation_changed" });
  expect((await f.su.query("select id from app.approval_requests where resource_id=$1", [id])).rowCount).toBe(
    0,
  );
});

it("binds the strict review, authority, roster commitment, original event, expiry, session, and reserved target regardless of key order", () => {
  const f = setup(),
    createdAt = new Date().toISOString(),
    expiresAt = new Date(Date.now() + 90000).toISOString();
  const review: DelegationReview = {
    requester: { id: f.samId, name: "Sam" },
    actor: { id: f.keeperId, name: "Keeper" },
    targetId: randomUUID(),
    unitId: f.sales,
    scopeName: "Sales",
    expiresAt,
    change: {
      operation: "create",
      after: { name: "Sun", description: null },
      owner: { id: f.samId, name: "Sam" },
      username: "sun",
      instructions: DELEGATION_INSTRUCTIONS,
      modelProvider: "mock",
      modelId: "mock-1",
      templateVersion: 1,
      capabilities: [],
      status: "provisioning",
    },
  };
  const a: typeof delegatedActions.$inferSelect = {
    id: randomUUID(),
    organizationId: f.orgA,
    requesterId: f.samId,
    agentId: f.keeperId,
    mandateId: randomUUID(),
    mandateRevision: 2,
    eventId: randomUUID(),
    sessionId: randomUUID(),
    conversationId: f.dm,
    approvalId: randomUUID(),
    targetId: null,
    reservedId: review.targetId,
    targetRevision: "1",
    inputDigest: "1".repeat(64),
    authorityDigest: "2".repeat(64),
    beforeDigest: "3".repeat(64),
    policyRevision: 4,
    createdAt,
    expiresAt,
    review: { ...review },
    settledAt: null,
    decidedBy: null,
    result: null,
  };
  const original = hash(a);
  expect(hash({ ...a, review: Object.fromEntries(Object.entries(review).reverse()) })).toBe(original);
  for (const key of [
    "id",
    "organizationId",
    "requesterId",
    "agentId",
    "mandateId",
    "eventId",
    "sessionId",
    "conversationId",
    "approvalId",
    "reservedId",
    "targetRevision",
    "inputDigest",
    "authorityDigest",
    "beforeDigest",
  ])
    expect(hash({ ...a, [key]: randomUUID() }), key).not.toBe(original);
  for (const patch of [
    { policyRevision: 5 },
    { mandateRevision: 3 },
    { expiresAt: createdAt },
    { review: { ...review, unitId: null } },
    { review: { ...review, change: { ...review.change, username: "other" } } },
  ])
    expect(hash({ ...a, ...patch })).not.toBe(original);
  expect(ApprovalView.parse({ type: "delegation", review })).toEqual({ type: "delegation", review });
  expect(ApprovalView.safeParse({ type: "delegation", review: { ...review, policy: {} } }).success).toBe(
    false,
  );
});
