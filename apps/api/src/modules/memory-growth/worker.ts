import type { GrowthReason, GrowthReviewOutput } from "@ocw/contracts";
import { memoryGrowthRuns, memoryGrowthSettings, memoryGrowthSuggestions, type Tx } from "@ocw/db";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { JobData } from "../../lib/jobs";
import { dayOf, refuse } from "./claims";
import { type DispatchOptions, dispatchGrowth } from "./dispatch";
import { recordGrowthCandidate } from "./evaluate";
import type { GrowthRun, ReviewPass } from "./evidence";
import { improveGrowthSkill } from "./improvement";
import type { GrowthDeps } from "./index";
import { overall, type PassStatus, passStatus, previousPasses } from "./pass-status";
import { stageGrowthPattern } from "./pattern-delivery";
import { applyPersonalReview } from "./personal";
import { type GrowthPreference, growthPolicy, growthReason, preferenceKey } from "./policy";
import { reconcileGrowthRun } from "./recovery";
import { growthRetention, invalidateGrowth } from "./retention";
import { checkedReview, writeRefusal } from "./review-apply";
import { type ReviewData, reviewRecipe } from "./review-request";
import { registerGrowthJobs } from "./schedule";
import { applySharedReview } from "./shared";
import { applyStyleReview } from "./style";
import { claimGrowthCompletion } from "./work-completion";

type Job = JobData<"memory_growth.run">;
const context = ({ organizationId, ownerUserId }: Job | GrowthRun) => ({
  organizationId,
  userId: ownerUserId,
});
const t = memoryGrowthRuns;
const match = (job: Job) =>
  and(eq(t.id, job.runId), eq(t.ownerUserId, job.ownerUserId), eq(t.agentId, job.agentId));
function plan(run: GrowthRun, pref: GrowthPreference) {
  if (run.trigger === "completion") return ["completion"] as const;
  const purposes: ReviewPass[] = [];
  if (pref.memory || pref.patterns || pref.skills) purposes.push("private");
  if (pref.style) purposes.push("style");
  if (pref.sharedScopeId) purposes.push("shared");
  return purposes;
}

async function claimWindow(tx: Tx, deps: GrowthDeps, job: Job, now: Date) {
  const { ownerUserId, agentId } = job;
  const key = preferenceKey(agentId, ownerUserId);
  const [settings] = await tx.select().from(memoryGrowthSettings).where(key).for("update");
  const [run] = await tx
    .select()
    .from(t)
    .where(
      and(
        match(job),
        isNull(t.clearedAt),
        sql`(${t.state} in ('queued','deferred') or (${t.state}='running' and ${t.updatedAt}<now()-interval '2 minutes'))`,
      ),
    )
    .for("update");
  if (!run) return null;
  if (run.state === "deferred" && dayOf(now) <= dayOf(new Date(run.updatedAt))) return null;
  let reason: GrowthReason | null = null;
  if (!settings?.enabled || settings.revision !== run.revision) reason = "consent_changed";
  else if (Date.parse(run.windowEnd ?? run.createdAt) < Date.now() - 86_400_000) reason = "expired";
  else {
    const policy = await growthPolicy(tx, deps, ownerUserId, agentId);
    reason = policy ? await growthReason(tx, policy, settings) : "access_lost";
    if (reason) {
      await tx
        .update(memoryGrowthSettings)
        .set({
          enabled: false,
          nextRun: null,
          revision: settings.revision + 1,
          reason,
          updatedAt: sql`now()`,
        })
        .where(key);
      await invalidateGrowth(tx, deps, agentId, false);
    }
  }
  if (reason || !settings) {
    await tx.update(t).set({ state: "stale", reason, updatedAt: sql`now()` }).where(match(job));
    await deps.core.audit.record(tx, {
      actorKind: "system",
      actorId: null,
      agentId,
      userId: ownerUserId,
      action: "memory_growth.skipped",
      resourceType: "memory_growth_run",
      resourceId: run.id,
      result: "denied",
      metadata: { reason },
    });
    return null;
  }
  const previous = run.state === "queued" ? [] : await previousPasses(tx, run);
  await tx.update(t).set({ state: "running", reason: null, updatedAt: sql`now()` }).where(match(job));
  // A crash can outlive pg-boss's immediate retries. A delayed ids-only delivery
  // can reconcile a lost worker without sending an ambiguous request twice.
  if (
    !(await deps.core.jobs.sendInTx(tx, "memory_growth.run", job, {
      startAfter: new Date(Date.now() + 7 * 60_000),
    }))
  )
    throw Error("Missing review recovery job");
  return { run, purposes: plan(run, settings), previous };
}

async function applyPass(deps: GrowthDeps, run: GrowthRun, purpose: ReviewPass, opts: DispatchOptions) {
  const result = await dispatchGrowth(deps, run, reviewRecipe(purpose), opts);
  if (!result.ok) return result;
  if (opts.signal?.aborted) return refuse("interrupted");
  if (purpose === "style") return applyStyleReview(deps, run, result);
  const stage = async (tx: Tx, live: GrowthRun, data: ReviewData, answer: GrowthReviewOutput) => {
    await stageGrowthPattern(tx, deps, live, data, answer);
    await recordGrowthCandidate(tx, deps, live, data, answer);
  };
  if (purpose === "private") return applyPersonalReview(deps, run, result, stage);
  if (purpose === "shared") return applySharedReview(deps, run, result, stage);
  return deps.core.db.withTenant(context(run), async (tx) => {
    const checked = await checkedReview(tx, deps, run, "completion", result);
    if (!checked.ok) return checked;
    if ("howToTalkToYou" in checked.answer) return refuse("invalid_output");
    await stage(tx, checked.run, checked.data, checked.answer);
    return { ok: true as const };
  });
}

async function evaluatePending(deps: GrowthDeps, run: GrowthRun, opts: DispatchOptions, steps: PassStatus[]) {
  const g = memoryGrowthSuggestions;
  const [item] = await deps.core.db.withTenant(context(run), (tx) =>
    tx
      .select({ id: g.id })
      .from(g)
      .where(
        and(
          eq(g.runId, run.id),
          eq(g.agentId, run.agentId),
          eq(g.ownerUserId, run.ownerUserId),
          eq(g.action, "improvement"),
          eq(g.state, "pending"),
          isNull(g.approvalRequestId),
        ),
      )
      .orderBy(asc(g.createdAt), asc(g.id))
      .limit(1),
  );
  if (!item) return;
  const result = await improveGrowthSkill(deps, run, item.id, opts);
  const reason = !result.ok
    ? result.reason
    : result.score.status === "complete"
      ? null
      : result.score.status === "no_examples"
        ? "no_examples"
        : "interrupted";
  steps.push(passStatus("baseline", reason), passStatus("candidate", reason));
}

export async function runGrowthWindow(
  deps: GrowthDeps,
  job: Job,
  options: DispatchOptions = {},
  testClock?: (run: GrowthRun) => Date,
) {
  const { core } = deps;
  const ctx = context(job);
  const [known] = await core.db.withTenant(ctx, (tx) => tx.select().from(t).where(match(job)));
  if (!known) return;
  const opts = testClock ? { ...options, now: () => testClock(known) } : options;
  // This also runs for a revoked owner. Only already measured usage can be settled.
  if (known.state !== "queued") await reconcileGrowthRun(deps, known);
  const now = opts.now?.() ?? new Date();
  const claim = await core.db.withTenant(ctx, (tx) => claimWindow(tx, deps, job, now));
  if (!claim) return;
  const { run, purposes, previous } = claim;
  const steps = previous.filter((s) => s.state !== "deferred");
  for (const purpose of purposes) {
    if (steps.some((p) => p.purpose === purpose)) continue;
    const result = opts.signal?.aborted
      ? refuse("interrupted")
      : await applyPass(deps, run, purpose, opts).catch(writeRefusal);
    steps.push(passStatus(purpose, result.ok ? null : result.reason));
    if (
      !result.ok &&
      ["consent_changed", "policy_changed", "model_unavailable", "access_lost", "interrupted"].includes(
        result.reason,
      )
    )
      break;
  }
  if (!opts.signal?.aborted && !steps.some((s) => s.purpose === "baseline"))
    await evaluatePending(deps, run, opts, steps);
  const outcome = overall(steps);
  await core.db.withTenant(ctx, async (tx) => {
    const [finished] = await tx
      .update(t)
      .set({ ...outcome, updatedAt: sql`now()` })
      .where(and(match(job), eq(t.state, "running"), isNull(t.clearedAt)))
      .returning({ id: t.id });
    if (!finished) return;
    if (outcome.state === "deferred") {
      const next = new Date(now);
      next.setUTCHours(24, 0, 1, 0);
      if (!(await core.jobs.sendInTx(tx, "memory_growth.run", job, { startAfter: next })))
        throw Error("Missing deferred review job");
    }
    await core.audit.record(tx, {
      actorKind: "system",
      actorId: null,
      agentId: run.agentId,
      userId: run.ownerUserId,
      resourceType: "memory_growth_run",
      resourceId: run.id,
      action: "memory_growth.finished",
      result:
        outcome.state === "incomplete"
          ? "error"
          : outcome.state === "stale" || outcome.state === "refused"
            ? "denied"
            : "success",
      metadata: { ...outcome, steps },
    });
  });
}

export function registerGrowthWorker(deps: GrowthDeps, testClock?: (run: GrowthRun) => Date) {
  registerGrowthJobs(deps.core, {
    expire: () => growthRetention(deps),
    run: (job, { signal }) => runGrowthWindow(deps, job, { signal }, testClock),
    completed: async (job) => {
      await claimGrowthCompletion(deps, job);
    },
  });
}
