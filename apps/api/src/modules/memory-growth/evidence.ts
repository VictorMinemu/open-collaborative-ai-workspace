import { createHash } from "node:crypto";
import { GROWTH_LIMITS, type GrowthPurpose } from "@ocw/contracts";
import { memoryGrowthEvidence, memoryGrowthRuns, memoryGrowthSettings, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { GrowthTarget } from "./anchors";
import { type GrowthAudience, growthAudience } from "./audience";
import { loadChatEvidence } from "./chat-evidence";
import type { GrowthDeps } from "./index";
import { growthPolicy, growthReason, preferenceKey } from "./policy";
import { growthTargets } from "./targets";
import { workEvidence } from "./work-completion";

export type GrowthRun = typeof memoryGrowthRuns.$inferSelect;
export type Observation = typeof memoryGrowthEvidence.$inferSelect;
export type ReviewPass = Observation["purpose"];
type Proof = Pick<Observation, "messageId" | "workPromptId" | "revision" | "sourceDigest">;
export type GrowthSource = Proof &
  Pick<
    Observation,
    "scopeId" | "skillId" | "skillVersionId" | "signal" | "reactionId" | "reactedAt" | "observedAt"
  > & {
    id: string;
    text: string;
    conversationId: string | null;
  };
export interface EvidencePack {
  purpose: ReviewPass;
  audience: GrowthAudience;
  sources: GrowthSource[];
  targets: GrowthTarget[];
  digest: string;
}
export function growthDigest(value: unknown): string {
  const encoded = JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
  return createHash("sha256").update(encoded).digest("hex");
}

export async function liveGrowthRun(
  tx: Tx,
  deps: GrowthDeps,
  run: GrowthRun,
  purpose: GrowthPurpose,
  lock = false,
) {
  const { organizationId, agentId, ownerUserId } = run;
  if (tenantOf(tx).organizationId !== organizationId) return null;
  const pref = tx.select().from(memoryGrowthSettings).where(preferenceKey(agentId, ownerUserId));
  const [p] = await (lock ? pref.for("update") : pref);
  if (!p?.enabled || p.revision !== run.revision || !p.enrolledAt) return null;
  const lookup = tx
    .select()
    .from(memoryGrowthRuns)
    .where(
      and(
        eq(memoryGrowthRuns.id, run.id),
        eq(memoryGrowthRuns.agentId, agentId),
        eq(memoryGrowthRuns.ownerUserId, ownerUserId),
        eq(memoryGrowthRuns.revision, p.revision),
        sql`cleared_at is null and created_at>now()-interval '30 days'`,
      ),
    );
  const [current] = await (lock ? lookup.for("update") : lookup);
  if (
    !current ||
    current.state === "stale" ||
    current.state === "refused" ||
    current.trigger !== run.trigger ||
    (current.windowStart && Date.parse(current.windowStart) < Date.parse(p.enrolledAt))
  )
    return null;
  if (
    (purpose === "private" && !(p.memory || p.patterns || p.skills)) ||
    (purpose === "shared" && !p.sharedScopeId) ||
    (purpose === "style" && !p.style) ||
    (purpose === "completion" && !p.completions) ||
    (["baseline", "candidate"].includes(purpose) && !p.skills) ||
    (purpose !== "baseline" &&
      purpose !== "candidate" &&
      (current.trigger === "completion") !== (purpose === "completion"))
  )
    return null;
  const policy = await growthPolicy(tx, deps, ownerUserId, agentId);
  if (!policy || (await growthReason(tx, policy, p))) return null;
  return { run: current, settings: p, policy };
}

export async function loadGrowthEvidence(
  tx: Tx,
  deps: GrowthDeps,
  identity: GrowthRun,
  purpose: ReviewPass,
  opts: { only?: Proof[]; lock?: boolean } = {},
): Promise<EvidencePack | null> {
  const live = await liveGrowthRun(tx, deps, identity, purpose, opts.lock);
  if (!live) return null;
  const { run, settings } = live;
  const scopeId = purpose === "shared" ? settings.sharedScopeId : null;
  const audience = await growthAudience(tx, deps, run, scopeId);
  if (!audience) return null;
  const ids = opts.only?.flatMap((r) => (r.messageId ? [r.messageId] : []));
  const sources = await loadChatEvidence(
    tx,
    deps,
    run,
    audience,
    settings.skills && purpose !== "style",
    ids,
    opts.lock,
  );
  if (settings.skills && settings.enrolledAt && (purpose === "private" || purpose === "completion")) {
    const workIds = opts.only?.flatMap((s) => (s.workPromptId ? [s.workPromptId] : []));
    sources.push(...(await workEvidence(tx, deps, run, settings.enrolledAt, workIds, opts.lock)));
    sources.sort(
      (a, b) =>
        b.observedAt.localeCompare(a.observedAt) ||
        (b.messageId ?? b.workPromptId!).localeCompare(a.messageId ?? a.workPromptId!),
    );
    sources.splice(GROWTH_LIMITS.messages);
    sources.forEach((source, i) => {
      source.id = `s${i + 1}`;
    });
  }
  if (!sources.length) return null;
  for (const source of sources) {
    // The digest includes the actual revision and recipients, never a position in a prompt.
    const { id: _handle, sourceDigest: _digest, ...contents } = source;
    source.sourceDigest = growthDigest([
      run.organizationId,
      run.agentId,
      run.ownerUserId,
      run.revision,
      purpose,
      audience,
      contents,
    ]);
  }
  const memory = purpose === "shared" || (purpose === "private" && settings.memory);
  const targets = memory && !opts.only ? await growthTargets(tx, deps, run, audience, opts.lock) : [];
  const digest = growthDigest([
    run.id,
    purpose,
    sources.map((s) => s.sourceDigest),
    targets.map((t) => [t.fileId, t.scopeId, t.version, t.path, t.entries]),
  ]);
  return { purpose, audience, sources, targets, digest };
}

/** For a later proposal check the exact prior observations, even if the window now
 * contains other eligible records. Every member of the original set must survive. */
export async function verifyEvidence(
  tx: Tx,
  deps: GrowthDeps,
  run: GrowthRun,
  purpose: ReviewPass,
  only: Proof[],
  lock = false,
) {
  if (!only.length || only.length > GROWTH_LIMITS.messages) return false;
  const pack = await loadGrowthEvidence(tx, deps, run, purpose, { only, lock });
  if (!pack || pack.sources.length !== only.length) return false;
  return only.every((p) =>
    pack.sources.some(
      (s) =>
        s.messageId === p.messageId &&
        s.workPromptId === p.workPromptId &&
        s.revision === p.revision &&
        s.sourceDigest === p.sourceDigest,
    ),
  );
}

/** Persist only re-resolvable structural facts. Idempotent retries must resolve
 * the same revision and cannot extend the lifetime of the original proof. */
export async function saveEvidence(
  tx: Tx,
  run: GrowthRun,
  purpose: ReviewPass,
  sources: GrowthSource[],
  patternKey: string | null = null,
) {
  if (!sources.length) return [];
  const values = sources.map(({ id: _handle, text: _text, conversationId: _conversationId, ...r }) => ({
    ...r,
    organizationId: run.organizationId,
    ownerUserId: run.ownerUserId,
    agentId: run.agentId,
    runId: run.id,
    purpose,
    patternKey,
  }));
  await tx.insert(memoryGrowthEvidence).values(values).onConflictDoNothing();
  const e = memoryGrowthEvidence;
  const available = await tx
    .select()
    .from(e)
    .where(
      and(
        eq(e.runId, run.id),
        eq(e.purpose, purpose),
        patternKey ? eq(e.patternKey, patternKey) : isNull(e.patternKey),
        inArray(
          e.sourceDigest,
          values.map((v) => v.sourceDigest),
        ),
        sql`${e.expiresAt}>now()`,
      ),
    );
  return available.length === values.length ? available.sort((a, b) => a.id.localeCompare(b.id)) : [];
}
