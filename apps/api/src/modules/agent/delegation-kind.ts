import { canonicalJson, DELEGATE_KIND, DELEGATION_LIMITS, type DelegationReview } from "@ocw/contracts";
import { agents, delegatedActions, type Tx, tenantOf, withSavepoint } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { reviewEvent } from "../../lib/delegation-boundary";
import { forbidden } from "../../lib/errors";
import { type ApprovalKind, type ApprovalRow, actionHash } from "../approval";
import { convTopic } from "../chat";
import { agentResource, createPermissionService } from "../organization";
import { decideDelegationReview, delegationReviewState } from "../tool-approval";
import { applyReviewedConfiguration } from "./configure";
import { createTeamAgent } from "./create";
import {
  accessible,
  changed,
  type DelegatedAction,
  liveDelegation,
  lockDelegationSources,
  releaseReservation,
  reviewSubject,
  withDelegation,
} from "./delegation-live";
import { reviewedCreation } from "./delegation-template";
import { agentAudience, agentFacts, findAgent, loadAgentUnit, readersOf } from "./service";

export function delegatedHashInput(a: DelegatedAction) {
  return [
    1,
    a.organizationId,
    a.id,
    a.approvalId,
    a.agentId,
    a.requesterId,
    a.sessionId,
    a.eventId,
    a.conversationId,
    a.mandateId,
    a.mandateRevision,
    a.policyRevision,
    a.authorityDigest,
    a.inputDigest,
    a.targetId,
    a.reservedId,
    a.targetRevision,
    a.beforeDigest,
    canonicalJson(a.review),
    new Date(a.expiresAt).toISOString(),
  ] as const;
}
function event(a: DelegatedAction, reviewerId: string) {
  return reviewEvent("delegation.apply", {
    resourceId: a.id,
    requesterId: a.requesterId,
    agentId: a.agentId,
    reviewerId,
    targetId: a.reservedId ?? a.targetId ?? undefined,
    eventId: a.eventId,
    revision: a.mandateRevision,
    correlationId: a.approvalId,
  });
}
function titleOf(review: DelegationReview) {
  return review.change.operation === "create" ? "Create a team bot" : "Update a team bot";
}
async function settle(
  tx: Tx,
  a: DelegatedAction,
  decider: string,
  result: "applied" | "declined" | "failed",
) {
  const [updated] = await tx
    .update(delegatedActions)
    .set({ result, decidedBy: decider, settledAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(delegatedActions.id, a.id),
        isNull(delegatedActions.settledAt),
        result === "applied" ? sql`${delegatedActions.expiresAt}>clock_timestamp()` : undefined,
      ),
    )
    .returning({ id: delegatedActions.id });
  if (!updated) throw changed();
  await releaseReservation(tx, a);
}
async function execute(core: Core, tx: Tx, row: ApprovalRow, decider: string) {
  return withDelegation(tx, row, async (a, review) => {
    if (
      row.actionHash !== actionHash(DELEGATE_KIND, delegatedHashInput(a)) ||
      row.status !== "approved" ||
      row.decidedBy !== decider ||
      !row.consumedAt ||
      !(await liveDelegation(core, tx, row, a, review)).complete
    )
      throw changed();
    // Mark this comparison before provisioning invalidates other outstanding proposals.
    // The outer approval savepoint rolls back the comparison and every notification together.
    await settle(tx, a, decider, "applied");
    if (review.change.operation === "create") {
      await createTeamAgent(core, tx, await reviewedCreation(core, tx, review), {
        userId: a.requesterId,
        sessionId: a.sessionId,
        delegation: { targetId: review.targetId, approvalId: row.id },
      });
    } else {
      await applyReviewedConfiguration(core, tx, {
        review,
        revision: a.targetRevision,
        sessionId: a.sessionId,
        approvalId: row.id,
      });
    }
    await core.audit.record(tx, event(a, decider));
    return { ok: true } as const;
  });
}

export function createDelegationKind(core: Core): ApprovalKind {
  const permissions = createPermissionService(core);
  async function readableTarget(tx: Tx, viewer: string, review: DelegationReview) {
    if (viewer !== tenantOf(tx).userId) return false;
    const target = await findAgent(tx, review.targetId);
    if (target?.scope !== "team" || target.unitId !== review.unitId) return false;
    const unit = await loadAgentUnit(tx, target.unitId);
    if (target.unitId && !unit) return false;
    const decision = await permissions.decide(
      tx,
      { kind: "user", userId: viewer },
      "bot.read",
      agentResource(agentFacts(target, unit?.path), viewer),
    );
    return decision.allowed;
  }
  async function access(tx: Tx, row: ApprovalRow, viewer: string) {
    return accessible(() =>
      withDelegation(tx, row, async (a, review) => {
        const owner = viewer === a.requesterId;
        if (
          owner &&
          tenantOf(tx).userId === viewer &&
          tenantOf(tx).sessionId &&
          tenantOf(tx).sessionId !== a.sessionId
        )
          throw changed();
        const state =
          row.status === "pending"
            ? await liveDelegation(core, tx, row, a, review)
            : await delegationReviewState(tx, row, reviewSubject(a, review));
        if (!owner && !state.eligible.includes(viewer)) throw changed();
        return state;
      }),
    );
  }
  return {
    kind: DELEGATE_KIND,
    mode: "server_apply",
    resourceType: "delegated_action",
    ttlMs: DELEGATION_LIMITS.approvalMinutes * 60_000,
    lockSources: (tx, row) => lockDelegationSources(core, tx, row),
    hashInput: (tx, row) => withDelegation(tx, row, async (a) => delegatedHashInput(a)),
    async reviewAccess(tx, row, viewer) {
      const state = await access(tx, row, viewer);
      return { visible: !!state, decided: state?.decided(viewer) ?? false };
    },
    async canDecide(tx, actor, row) {
      return row.status === "pending" && !!(await access(tx, row, actor))?.canDecide(actor);
    },
    async reviewDecision(tx, row, viewer, outcome) {
      if (viewer !== tenantOf(tx).userId || !tenantOf(tx).sessionId) throw forbidden();
      const subject = await withDelegation(tx, row, async (a, review) => {
        if (viewer === a.requesterId && tenantOf(tx).sessionId !== a.sessionId) throw forbidden();
        const live = await liveDelegation(core, tx, row, a, review);
        if (!live.canDecide(viewer)) throw forbidden();
        return reviewSubject(a, review);
      });
      // Vote with the actual reviewer's SQL identity, never the original requester lens.
      return decideDelegationReview(tx, row, subject, viewer, outcome);
    },
    async quorum(tx, row, viewer, status) {
      return (await access(tx, row, viewer))?.progress(viewer, status) ?? null;
    },
    async audience(tx, row) {
      return (
        (await accessible(() =>
          withDelegation(
            tx,
            row,
            async (a, review) => (await delegationReviewState(tx, row, reviewSubject(a, review))).eligible,
          ),
        )) ?? []
      );
    },
    async view(tx, row, viewer) {
      const state = await access(tx, row, viewer);
      if (!state) throw forbidden();
      const review = await withDelegation(tx, row, async (_a, reviewed) => reviewed);
      // Resolve after leaving the requester's SQL lens. The signer can review
      // a private proposal without gaining any access to the resulting bot.
      const visible = row.status === "applied" && (await readableTarget(tx, viewer, review));
      return {
        type: "delegation" as const,
        review,
        ...(visible ? { canViewTarget: true as const } : {}),
      };
    },
    async headline(tx, row) {
      return withDelegation(tx, row, async (_a, review) => ({
        title: titleOf(review),
        context: review.scopeName,
        requester: review.requester.name,
        tags: [],
      }));
    },
    async card(tx, row) {
      const title = await withDelegation(tx, row, async (_a, review) => titleOf(review));
      return {
        card: {
          kind: "generic",
          title,
          summary: "Open the request to review the exact change.",
          status: "pending",
          fields: [],
          actions: [{ kind: "open", label: "Review change", target: `/approvals/${row.id}` }],
        },
        inlineDecision: false,
      };
    },
    async link() {
      return { display: "review_only", privateReview: true };
    },
    async isPrivate() {
      return true;
    },
    async applyTopics(tx, row) {
      return withDelegation(tx, row, async (a, review) => {
        const owner =
          review.change.operation === "create"
            ? (review.change.owner?.id ?? null)
            : ((
                await tx
                  .select({ owner: agents.ownerUserId })
                  .from(agents)
                  .where(eq(agents.id, review.targetId))
              )[0]?.owner ?? null);
        const readers = await readersOf(
          core,
          tx,
          await agentAudience(tx, { scope: "team", unitId: review.unitId, ownerUserId: owner }),
        );
        return [
          convTopic(a.conversationId),
          ...(readers.kind === "users" ? [...readers.userIds].map((id) => `user:${id}`) : []),
        ];
      });
    },
    async apply(tx, row, ctx) {
      // A rejected domain change or a database uniqueness conflict discards every
      // write before the single fixed failure result is recorded by settled().
      try {
        return await withSavepoint(
          tx,
          (sp) => execute(core, sp, row, ctx.deciderUserId),
          (r) => r.ok,
        );
      } catch {
        return { ok: false, code: "delegation_changed" };
      }
    },
    async settled(tx, row, ctx) {
      await withDelegation(tx, row, async (a) => {
        if (!a.settledAt)
          await settle(tx, a, ctx.deciderUserId, row.status === "denied" ? "declined" : "failed");
        await core.audit.record(tx, {
          ...event(a, ctx.deciderUserId),
          result: row.status === "denied" ? "denied" : "error",
        });
      });
    },
    async gone(tx, row) {
      const active = await accessible(() => withDelegation(tx, row, async (a) => !a.settledAt, true));
      return active ? null : "delegation_changed";
    },
  };
}
