import type { GrowthAction } from "@ocw/contracts";
import {
  memoryGrowthEvidence,
  memoryGrowthRuns,
  memoryGrowthSettings,
  memoryGrowthSuggestions,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createConversationAccess, privateReviewChat } from "../chat";
import { decideMemory, withPersonalOwner } from "../memory";
import { growthAudience } from "./audience";
import { comparisonFacts, comparisonResult } from "./comparison";
import {
  type GrowthSource,
  growthDigest,
  liveGrowthRun,
  loadGrowthEvidence,
  type Observation,
} from "./evidence";
import { createGrowthImprovements, type GrowthImprovementsPort } from "./improvement-review";
import type { GrowthDeps } from "./index";
import { preferenceKey } from "./policy";
import { forgetReviews, invalidateGrowth } from "./retention";
import { invocationSettled, qualifyingSignals, skillTarget } from "./signals";

export interface GrowthReference {
  /** Only from a persisted owning-module association, never from the request. */
  suggestionId: string;
  ownerUserId: string;
  action: GrowthAction;
  approvalRequestId?: string;
  conversationId?: string;
  /** The exact proposal supplied by the reviewing service. */
  draft?: unknown;
  skill?: { skillId: string; baseVersionId: string; body: string; changelog: string };
}
export interface GrowthGuard {
  improvements: GrowthImprovementsPort;
  closed(tx: Tx, approvalId: string): Promise<boolean>;
  invalidate(tx: Tx, agentId: string): Promise<void>;
  forget(tx: Tx, agentId: string): Promise<void>;
  deactivated(tx: Tx, userId: string): Promise<void>;
  settle(
    tx: Tx,
    suggestionId: string,
    approvalRequestId: string,
    state: "applied" | "declined" | "stale",
  ): Promise<void>;
  verify(tx: Tx, reference: GrowthReference, lock: boolean): Promise<boolean>;
  binding(tx: Tx, reference: GrowthReference, lock: boolean): Promise<GrowthBinding | null>;
}
export async function growthAllowed(
  guard: GrowthGuard | undefined,
  tx: Tx,
  reference: GrowthReference | null,
  lock = false,
) {
  return reference === null || (guard !== undefined && (await guard.verify(tx, reference, lock)));
}
type Item = typeof memoryGrowthSuggestions.$inferSelect;
type GrowthBinding = Pick<Item, "runId" | "digest" | "agentId" | "scopeId">;

/** Resolve every supporting observation under its own window. Pattern proposals
 * may cite earlier windows, but never another owner, agent, revision or audience. */
export async function currentProof(
  tx: Tx,
  deps: GrowthDeps,
  item: Item,
  lock: boolean,
  inspectIncomplete = false,
) {
  const e = memoryGrowthEvidence;
  const incomplete =
    inspectIncomplete &&
    item.action === "improvement" &&
    item.state === "incomplete" &&
    !item.approvalRequestId &&
    !lock;
  if (!item.evidenceIds.length || !item.payload || (!incomplete && item.state !== "pending")) return false;
  if (typeof item.payload.conversationId === "string") {
    const conversationId = item.payload.conversationId;
    if (
      !(await privateReviewChat(
        tx,
        createConversationAccess(deps.core),
        { ownerUserId: item.ownerUserId, agentId: item.agentId, conversationId },
        lock,
      ))
    )
      return false;
    if (item.approvalRequestId) {
      const linked =
        await tx.execute(sql`select 1 from app.approval_requests a join app.messages m on m.id=a.card_message_id
       where a.id=${item.approvalRequestId} and a.requested_for_user_id=${item.ownerUserId} and a.requested_by_agent_id=${item.agentId}
       and m.conversation_id=${conversationId} and m.author_kind='agent' and m.author_id=${item.agentId} and m.deleted_at is null`);
      if (!linked.rows.length) return false;
    }
  }
  const supporting = tx
    .select()
    .from(e)
    .where(
      and(
        inArray(e.id, item.evidenceIds),
        eq(e.ownerUserId, item.ownerUserId),
        eq(e.agentId, item.agentId),
        sql`${e.expiresAt}>now()`,
      ),
    )
    .orderBy(e.id);
  // Evidence is immutable. Clear and expiry take the same settings lock as final decisions.
  const sources = await supporting;
  if (sources.length !== item.evidenceIds.length || sources.some((r) => r.scopeId !== item.scopeId))
    return false;
  if (item.action === "style" && sources.some((s) => s.purpose !== "style")) return false;
  if (item.action === "memory" && (!item.scopeId || sources.some((s) => s.purpose !== "shared")))
    return false;
  if (
    (item.action === "automation" || item.action === "skill") &&
    (item.scopeId || sources.some((s) => s.purpose !== "private"))
  )
    return false;
  const signals: GrowthSource[] = [];
  const selected = new Set(Array.isArray(item.payload.signalIds) ? item.payload.signalIds : []);
  if (
    item.action === "improvement" &&
    (!selected.size || !sources.some((e) => selected.has(e.id) && e.runId === item.runId))
  )
    return false;
  if (item.action === "skill" || item.action === "automation") {
    const matches = sources.filter((e) => e.patternKey === item.dedupeKey);
    if (
      new Set(matches.map((e) => e.messageId ?? e.workPromptId)).size !== item.observations ||
      item.observations < 3
    )
      return false;
  }
  const batches = Map.groupBy(sources, (r) => r.runId);
  if (!batches.has(item.runId)) return false;
  const runs = await tx
    .select()
    .from(memoryGrowthRuns)
    .where(inArray(memoryGrowthRuns.id, [...batches.keys()]))
    .orderBy(memoryGrowthRuns.id);
  if (runs.length !== batches.size) return false;
  for (const run of runs) {
    if (item.action === "improvement") {
      const audience = await growthAudience(tx, deps, run, item.scopeId);
      if (
        !audience ||
        !item.skillId ||
        !item.baseVersionId ||
        !(await skillTarget(tx, run, audience, item.skillId, item.baseVersionId, lock))
      )
        return false;
    }
    if (item.action === "skill" || item.action === "automation") {
      const live = await liveGrowthRun(tx, deps, run, "private");
      if (
        !live?.settings.patterns ||
        !(await live.policy.can(item.action === "skill" ? "skill.create" : "automation.create"))
      )
        return false;
    }
    const batch = batches.get(run.id) as Observation[];
    if (batch.some((r) => r.purpose !== batch[0]!.purpose)) return false;
    const pack = await loadGrowthEvidence(tx, deps, run, batch[0]!.purpose, { only: batch, lock });
    if (!pack || pack.sources.length !== batch.length) return false;
    for (const receipt of batch) {
      const source = pack.sources.find(
        (r) =>
          r.messageId === receipt.messageId &&
          r.workPromptId === receipt.workPromptId &&
          r.revision === receipt.revision &&
          r.sourceDigest === receipt.sourceDigest,
      );
      if (!source) return false;
      if (item.action === "improvement" && selected.has(receipt.id)) {
        if (
          !source.signal ||
          source.skillId !== item.skillId ||
          source.skillVersionId !== item.baseVersionId ||
          !(await invocationSettled(tx, run, source, lock))
        )
          return false;
        signals.push(source);
      }
    }
  }
  return (
    item.action !== "improvement" ||
    (selected.size === signals.length && qualifyingSignals(signals).length === signals.length)
  );
}

async function checkOwner(tx: Tx, deps: GrowthDeps, r: GrowthReference, lock: boolean) {
  const g = memoryGrowthSuggestions;
  const predicate = and(
    eq(g.id, r.suggestionId),
    eq(g.action, r.action),
    eq(g.ownerUserId, r.ownerUserId),
    eq(g.state, "pending"),
    sql`${g.expiresAt}>now()`,
  );
  if (lock) {
    const [bound] = await tx.select({ agentId: g.agentId }).from(g).where(predicate);
    if (!bound) return null;
    const [locked] = await tx
      .select({ id: memoryGrowthSettings.agentId })
      .from(memoryGrowthSettings)
      .where(preferenceKey(bound.agentId, r.ownerUserId))
      .for("update", { skipLocked: true });
    // Decisions can hold the approval row first. Never wait on a concurrent consent change
    // which in turn closes that same approval.
    if (!locked) return null;
  }
  const q = tx.select().from(g).where(predicate);
  const [item] = await (lock ? q.for("update") : q);
  if (!item || (r.approvalRequestId && item.approvalRequestId !== r.approvalRequestId)) return null;
  if (r.conversationId && item.payload?.conversationId !== r.conversationId) return null;
  if (
    r.draft !== undefined &&
    (!item.payload?.draft || growthDigest(item.payload.draft) !== growthDigest(r.draft))
  )
    return null;
  if (
    r.skill &&
    (r.skill.skillId !== item.skillId ||
      r.skill.baseVersionId !== item.baseVersionId ||
      r.skill.body !== item.payload?.body ||
      r.skill.changelog !== item.payload.changelog)
  )
    return null;
  if (!(await currentProof(tx, deps, item, lock))) return null;
  const { runId, digest, agentId, scopeId } = item;
  if (item.action === "improvement") {
    const facts = await comparisonFacts(tx, deps, item, lock);
    const result = facts ? await comparisonResult(tx, facts) : null;
    if (!result?.recommend) return null;
    return { runId, digest: result.evaluationDigest, agentId, scopeId };
  }
  return { runId, digest, agentId, scopeId };
}

export function createGrowthGuard(deps: GrowthDeps): GrowthGuard {
  return {
    improvements: createGrowthImprovements(deps, (tx, owner, fn) => withPersonalOwner(tx, owner, fn)),
    async closed(tx, approvalId) {
      const { rows } = await tx.execute(sql`select 1 from app.memory_growth_suggestions
      where approval_request_id=${approvalId} and state in ('stale','expired') and payload is null`);
      return rows.length === 1;
    },
    invalidate: (tx, agentId) => invalidateGrowth(tx, deps, agentId, false),
    async forget(tx, agentId) {
      const owner = tenantOf(tx).userId;
      if (owner) await forgetReviews(tx, deps, owner, agentId);
    },
    async deactivated(tx, userId) {
      // Only the membership that this transaction already marked inactive. Return no private rows.
      const lost = await tx.execute<{ user_id: string }>(
        sql`select user_id from app.org_members where user_id=${userId} and deactivated_at is not null for update`,
      );
      const owner = lost.rows[0]?.user_id;
      if (owner) await withPersonalOwner(tx, owner, () => forgetReviews(tx, deps, owner));
    },
    async settle(tx, suggestionId, approvalRequestId, state) {
      const g = memoryGrowthSuggestions;
      const finish = async () => {
        const [row] = await tx
          .update(g)
          .set({ state, decidedAt: sql`clock_timestamp()` })
          .where(
            and(eq(g.id, suggestionId), eq(g.approvalRequestId, approvalRequestId), eq(g.state, "pending")),
          )
          .returning({ id: g.id });
        return !!row;
      };
      if (await finish()) return;
      const viewer = tenantOf(tx).userId;
      if (!viewer) return;
      // A shared memory decision closes only its own linked proof. No owner row
      // is returned to the person reviewing that team action.
      const { rows } = await tx.execute<{ owner: string }>(sql`
       select p.requested_for_user_id as owner from app.memory_proposals p
       join app.approval_requests a on a.resource_id=p.id and a.requested_for_user_id=p.requested_for_user_id
       where a.id=${approvalRequestId} and a.decided_by=${viewer} and a.kind='memory.write'
         and a.status in ('denied','approved','applied','failed') and p.personal_owner_user_id is null
         and p.growth_suggestion_id=${suggestionId}`);
      if (rows[0]) {
        await withPersonalOwner(tx, rows[0].owner, finish);
        return;
      }
      const staged = await tx.execute<{ owner: string }>(sql`
       select b.owner_user_id as owner from app.skill_reviews r
       join app.approval_requests a on a.id=r.approval_request_id and a.resource_id=r.id and a.kind='skill.publish'
       join app.skill_versions v on v.id=r.version_id and v.skill_id=r.skill_id and v.manifest_sha256=r.manifest_sha256
       join app.agents b on b.id=v.author_agent_id and b.scope='personal'
       where r.growth_suggestion_id=${suggestionId} and a.id=${approvalRequestId}
         and r.decided_by=${viewer} and r.status in ('approved','rejected') and r.kind='promote'`);
      if (staged.rows[0]) await withPersonalOwner(tx, staged.rows[0].owner, finish);
    },
    async verify(tx, r, lock) {
      return Boolean(await this.binding(tx, r, lock));
    },
    async binding(tx, r, lock) {
      const viewer = tenantOf(tx).userId;
      if (viewer === r.ownerUserId) return checkOwner(tx, deps, r, lock);
      if (!viewer || !r.approvalRequestId || r.action !== "memory") return null;
      // A reviewer cannot browse owner records. Only an exact persisted association
      // to a currently decidable team action can switch the lens for a boolean check.
      const { rows } = await tx.execute<{ owner: string; scope: string; path: string }>(sql`
    select p.requested_for_user_id as owner,p.scope_id as scope,p.path
    from app.memory_proposals p join app.approval_requests a
      on a.resource_id=p.id and a.organization_id=p.organization_id and a.requested_for_user_id=p.requested_for_user_id
    where a.id=${r.approvalRequestId} and a.kind='memory.write' and a.expires_at>now()
      and p.growth_suggestion_id=${r.suggestionId} and p.requested_for_user_id=${r.ownerUserId} and p.personal_owner_user_id is null`);
      const trusted = rows[0];
      if (!trusted) return null;
      const { facts } = await deps.memory.scopeFacts(tx, trusted.scope);
      for (const permission of ["memory.read", "memory.promote"] as const) {
        if (
          !(
            await decideMemory(
              deps.perms,
              tx,
              { kind: "user", userId: viewer },
              permission,
              facts,
              trusted.path,
            )
          ).allowed
        )
          return null;
      }
      return withPersonalOwner(tx, trusted.owner, () => checkOwner(tx, deps, r, lock));
    },
  };
}
