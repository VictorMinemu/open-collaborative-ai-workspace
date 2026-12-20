import { randomUUID } from "node:crypto";
import { canonicalJson, type QuorumObligation } from "@ocw/contracts";
import { approvalReviewBindings, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { keysFixture } from "../../testing-keys";
import { approvalRow, decideAs } from "../../testing-tool-approvals";
import * as roster from "../tool-approval";
import { type ApprovalKind, type ApprovalRow, recordReviewVote, reviewVotes } from "./index";

const setup = keysFixture();
it("supports an explicitly registered human server-apply review and no implicit fallback", async () => {
  const f = setup(),
    { approvals, core } = f.stack.built;
  const kind = "fixture.publish";
  const actor = { organizationId: f.orgA, userId: f.samId };
  const proposal = {
    kind,
    resourceId: randomUUID(),
    requestedByAgentId: null,
    requestedForUserId: f.samId,
    eventId: null,
  };
  const people = [f.martaId, f.luisId];
  let applied = 0;
  const base: ApprovalKind = {
    kind,
    mode: "server_apply",
    resourceType: "proposal",
    ttlMs: 60_000,
    async audience() {
      return people;
    },
    async canDecide(_tx, id) {
      return people.includes(id);
    },
    async hashInput(tx, row) {
      const [binding] = await tx
        .select()
        .from(approvalReviewBindings)
        .where(eq(approvalReviewBindings.approvalId, row.id));
      if (!binding || binding.invalidatedAt) throw new Error("Missing live binding");
      return [row.resourceId, row.requestedForUserId, binding.commitment];
    },
    async view() {
      return { type: "fields", title: "Publication", fields: [] };
    },
    async apply() {
      applied++;
      return { ok: true };
    },
  };
  const bind = async (tx: Tx, row: ApprovalRow) => {
    const groups = await roster.reviewerGroups(
      tx,
      [{ seats: 2, selectors: people.map((userId) => ({ kind: "user", userId })) }],
      null,
      [f.samId],
    );
    expect(roster.seatProgress(groups, people)).toEqual({ required: 2, completed: 2 });
    const obligations: QuorumObligation[] = [{ policyId: randomUUID(), groups }];
    await tx.insert(approvalReviewBindings).values({
      organizationId: f.orgA,
      userId: f.samId,
      approvalId: row.id,
      commitment: sha256Hex(canonicalJson(obligations)),
      eligibleIds: people,
      obligations,
      requesterRequired: false,
    });
  };
  approvals.register({ ...base, kind: "fixture.ordinary" });
  await expect(
    core.db.withTenant(actor, (tx) =>
      approvals.request(tx, { ...proposal, kind: "fixture.ordinary", beforeHash: bind }),
    ),
  ).rejects.toThrow(/review hooks/);
  approvals.register({
    ...base,
    async reviewAccess(tx, row, id) {
      return {
        visible: people.includes(id) || id === f.samId,
        decided: (await reviewVotes(tx, row.id)).some((v) => v.id === id),
      };
    },
    async reviewDecision(tx, row, id, outcome) {
      await recordReviewVote(tx, row, id, outcome, false);
      const [b] = await tx
        .select()
        .from(approvalReviewBindings)
        .where(eq(approvalReviewBindings.approvalId, row.id));
      const votes = (await reviewVotes(tx, row.id)).filter((v) => v.decision === "approve").map((v) => v.id);
      const done = roster.reviewProgress(
        b?.obligations as QuorumObligation[],
        votes,
        f.samId,
        false,
        false,
      ).satisfied;
      return { personal: false, pending: outcome === "approved" && !done };
    },
  });
  const { id } = await core.db.withTenant(actor, (tx) =>
    approvals.request(tx, { ...proposal, beforeHash: bind }),
  );
  expect((await decideAs(f, f.marta, id, "approved")).status).toBe(200);
  expect(applied).toBe(0);
  expect((await approvalRow(f, id)).decided_by).toBeNull();
  expect((await decideAs(f, f.luis, id, "approved")).status).toBe(200);
  expect(applied).toBe(1);
  expect(await approvalRow(f, id)).toMatchObject({
    decided_by: f.luisId,
    status: "applied",
    requested_by_agent_id: null,
    event_id: null,
  });
});
