import {
  type GrowthDecision,
  type GrowthImprovement,
  type GrowthImprovementSummary,
  type GrowthImprovements,
  GrowthModel,
} from "@ocw/contracts";
import {
  approvalRequests,
  memoryGrowthRuns,
  memoryGrowthSettings,
  memoryGrowthSuggestions,
  skillReviews,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { AuthzDeniedError, orgResource } from "../organization";
import {
  type GrowthPublication,
  type GrowthTargetRef,
  growthReviewTargets,
  prepareGrowthReview,
  skillAccess,
  stageGrowthPublication,
} from "../skills";
import { type Comparison, comparisonFacts, comparisonResult } from "./comparison";
import { currentProof } from "./guard";
import type { GrowthDeps } from "./index";
import { preferenceKey } from "./policy";
import { unscored } from "./score";
import { linkGrowthApproval } from "./suggestions";

type InOwner = <T>(tx: Tx, owner: string, fn: () => Promise<T>) => Promise<T>;
export interface GrowthImprovementsPort {
  list(tx: Tx, skillId: string): Promise<GrowthImprovements>;
  detail(tx: Tx, skillId: string, id: string): Promise<GrowthImprovement>;
  decide(tx: Tx, skillId: string, id: string, decision: GrowthDecision): Promise<GrowthImprovementSummary>;
  publication(tx: Tx, review: GrowthPublication, lock: boolean): Promise<string | null>;
}
type Projection = { summary: GrowthImprovementSummary; detail?: GrowthImprovement; facts?: Comparison };
const stale = () => conflict("This comparison has changed. Open the latest version.", "growth_stale");
const g = memoryGrowthSuggestions;
const restrict = (skillId: string, target: GrowthTargetRef) =>
  and(
    eq(g.id, target.id),
    eq(g.skillId, skillId),
    eq(g.ownerUserId, target.ownerUserId),
    eq(g.action, "improvement"),
  );

/** The caller first proves access to this skill or its submitted publication.
 * Only a binding returned by the skills service can select the review owner.
 * A different viewer receives the diff and booleans, never private receipts. */
export function createGrowthImprovements(deps: GrowthDeps, asOwner: InOwner): GrowthImprovementsPort {
  async function project(
    tx: Tx,
    skillId: string,
    target: GrowthTargetRef,
    lock = false,
  ): Promise<Projection | null> {
    return asOwner(tx, target.ownerUserId, async () => {
      if (lock) {
        const [match] = await tx.select({ agentId: g.agentId }).from(g).where(restrict(skillId, target));
        if (!match) return null;
        const [locked] = await tx
          .select({ id: memoryGrowthSettings.agentId })
          .from(memoryGrowthSettings)
          .where(preferenceKey(match.agentId, target.ownerUserId))
          .for("update", { skipLocked: true });
        if (!locked) return null;
      }
      const r = memoryGrowthRuns;
      const q = tx
        .select({ item: g, trigger: r.trigger, expired: sql<boolean>`${g.expiresAt}<=now()` })
        .from(g)
        .innerJoin(r, eq(r.id, g.runId))
        .where(and(restrict(skillId, target), isNull(r.clearedAt)));
      const [row] = await (lock ? q.for("update", { of: g }) : q);
      if (!row || (!row.item.scopeId && tenantOf(tx).userId !== target.ownerUserId)) return null;
      const { item, trigger } = row;
      const summary: GrowthImprovementSummary = {
        id: item.id,
        trigger,
        createdAt: new Date(item.createdAt).toISOString(),
        state: row.expired ? "expired" : item.state,
      };
      if (!["pending", "incomplete"].includes(summary.state)) return { summary };
      const unavailable: Projection = { summary: { ...summary, state: "stale" } };
      try {
        if (!(await currentProof(tx, deps, item, lock, true))) return unavailable;
        const facts = await comparisonFacts(tx, deps, item, lock);
        if (!facts) return unavailable;
        const result = await comparisonResult(tx, facts);
        const waiting = !result && ["deferred", "running", "queued"].includes(facts.run.state);
        if (!result && !waiting) return unavailable;
        const patch = prepareGrowthReview(facts.pair);
        if (!patch || !item.baseVersionId) return unavailable;
        let reviewId: string | null = null,
          messageId: string | null = null,
          conversationId: string | null = null;
        if (item.approvalRequestId) {
          const a = approvalRequests;
          const [approval] = await tx
            .select()
            .from(a)
            .where(and(eq(a.id, item.approvalRequestId), sql`${a.expiresAt}>now()`));
          if (!approval || !["pending", "approved"].includes(approval.status)) return unavailable;
          if (item.scopeId) {
            if (approval.kind !== "skill.publish") return unavailable;
            reviewId = approval.resourceId;
          } else {
            if (
              approval.kind !== "skill.save" ||
              approval.requestedForUserId !== item.ownerUserId ||
              !approval.cardMessageId ||
              typeof item.payload?.conversationId !== "string"
            )
              return unavailable;
            conversationId = item.payload.conversationId;
            messageId = approval.cardMessageId;
          }
        }
        const canDecline =
          !!item.scopeId && target.maintainer && !item.approvalRequestId && item.state === "pending";
        const detail: GrowthImprovement = {
          ...summary,
          ...patch,
          skillId,
          baseVersionId: item.baseVersionId,
          digest: result?.evaluationDigest ?? item.digest,
          model: GrowthModel.parse(facts.model),
          changelog: facts.changelog,
          shared: !!item.scopeId,
          approvalId: item.approvalRequestId,
          reviewId,
          messageId,
          conversationId,
          waiting,
          canRequestReview: canDecline && !!result?.recommend,
          canDecline,
          evaluation: result?.score ?? unscored(facts.set.revision, "incomplete"),
        };
        return { summary, detail, facts };
      } catch (error) {
        if (
          error instanceof AuthzDeniedError ||
          (error instanceof HttpError && [403, 404].includes(error.statusCode))
        )
          return unavailable;
        throw error;
      }
    });
  }
  async function locate(tx: Tx, skillId: string, id: string) {
    const target = (await growthReviewTargets(tx, deps, skillId)).find((t) => t.id === id);
    if (!target) throw notFound();
    return target;
  }

  return {
    async list(tx, skillId) {
      const items: GrowthImprovementSummary[] = [];
      for (const target of await growthReviewTargets(tx, deps, skillId)) {
        const record = await project(tx, skillId, target);
        if (record) items.push(record.summary);
      }
      return { items };
    },
    async detail(tx, skillId, id) {
      const current = await project(tx, skillId, await locate(tx, skillId, id));
      if (!current?.detail) throw notFound();
      return current.detail;
    },
    async decide(tx, skillId, id, decision) {
      const viewer = tenantOf(tx).userId;
      const target = await locate(tx, skillId, id);
      if (!viewer || !target.maintainer) throw notFound();
      const current = await project(tx, skillId, target, true);
      if (
        !current?.detail ||
        !current.facts ||
        !current.detail.shared ||
        !current.detail.canDecline ||
        decision.digest !== current.detail.digest
      )
        throw stale();
      const { facts, summary } = current;
      if (decision.action === "decline") {
        const declined = await asOwner(tx, target.ownerUserId, async () =>
          tx
            .update(g)
            .set({ state: "declined", decidedAt: sql`now()` })
            .where(and(restrict(skillId, target), eq(g.state, "pending"), isNull(g.approvalRequestId)))
            .returning({ id: g.id }),
        );
        if (!declined.length) throw stale();
        await deps.core.audit.record(tx, {
          action: "memory_growth.declined",
          agentId: facts.item.agentId,
          userId: viewer,
          resourceType: "skill",
          resourceId: skillId,
          metadata: { suggestionId: id },
        });
        return { ...summary, state: "declined" };
      }
      if (!current.detail.canRequestReview) throw stale();
      // Return to the actual maintainer before touching versions or the approval engine.
      const staged = await stageGrowthPublication(tx, deps, {
        pair: facts.pair,
        suggestionId: id,
        agentId: facts.item.agentId,
        changelog: facts.changelog,
      });
      if (
        !(await asOwner(tx, target.ownerUserId, () =>
          linkGrowthApproval(tx, facts.item, staged.approvalId, viewer),
        ))
      )
        throw stale();
      await deps.core.audit.record(tx, {
        action: "memory_growth.review_requested",
        agentId: facts.item.agentId,
        userId: viewer,
        resourceType: "skill",
        resourceId: skillId,
        metadata: { suggestionId: id, ...staged },
      });
      return summary;
    },
    async publication(tx, review, lock) {
      const { skillId, growthSuggestionId: id, requestedBy } = review;
      if (!id) return null;
      try {
        const requester = await skillAccess(tx, { userId: requestedBy, skillId });
        if (
          (requester !== "owner" && requester !== "maintainer") ||
          !(await deps.perms.decide(tx, { kind: "user", userId: requestedBy }, "skill.use", orgResource()))
            .allowed
        )
          return null;
        const current = await project(tx, skillId, await locate(tx, skillId, id), lock);
        const view = current?.detail;
        if (
          !view?.shared ||
          view.state !== "pending" ||
          !current?.facts ||
          view.evaluation.status !== "complete" ||
          !view.evaluation.wins ||
          view.evaluation.regressions ||
          current.facts.pair.skill.candidateVersionId !== review.versionId ||
          view.candidateHash !== review.manifestSha256 ||
          view.approvalId !== review.approvalRequestId ||
          (view.reviewId && view.reviewId !== review.id)
        )
          return null;
        const [binding] = await tx
          .select({ id: skillReviews.id })
          .from(skillReviews)
          .where(
            and(
              eq(skillReviews.id, review.id),
              eq(skillReviews.skillId, skillId),
              eq(skillReviews.versionId, review.versionId),
              eq(skillReviews.growthSuggestionId, id),
              eq(skillReviews.requestedBy, requestedBy),
              eq(skillReviews.status, "pending"),
            ),
          );
        return binding ? view.digest : null;
      } catch (error) {
        if (
          error instanceof AuthzDeniedError ||
          (error instanceof HttpError && [403, 404].includes(error.statusCode))
        )
          return null;
        throw error;
      }
    },
  };
}
