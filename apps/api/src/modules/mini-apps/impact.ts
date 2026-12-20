import { randomUUID } from "node:crypto";
import {
  miniAppLimits as limits,
  type MiniAppImpact,
  MiniAppImpactRequest,
  type MiniAppPublicProjection,
  MiniAppReview,
  type MiniAppTransform,
  miniAppFits,
  MiniAppTransform as Transform,
} from "@ocw/contracts";
import {
  miniAppDrafts,
  miniAppReleases,
  miniAppReviews,
  miniApps,
  miniAppVersions,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, desc, eq, gte, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { activeActor, checkedVersion, lockApp, releaseAt } from "./access";
import { appAuthority } from "./authority";
import { reviewBoards } from "./board";
import { type ChangePlan, planMiniAppChange } from "./changes";
import { appAudit, limit, type MiniApps, stale, unavailable, unsupported } from "./context";
import { candidate } from "./drafts";
import { appHash } from "./mini-app-version";
import { reviewPublicProjection } from "./public-preview";
import { reverseAppMappings } from "./recovery";
import { releasePolicies } from "./release-policy";

export type ReviewRow = typeof miniAppReviews.$inferSelect;
type Version = typeof miniAppVersions.$inferSelect;
type Source = NonNullable<Awaited<ReturnType<typeof releaseAt>>>;
type Steps = ReturnType<typeof makeStep>[];
export const impactTTL = 24 * 60 * 60 * 1000;

function makeStep(from: string, to: string, plan: ChangePlan, restore: string | null = null) {
  const changed = new Set(plan.changes.map((c) => c.collectionId));
  const rules = Object.fromEntries(
    plan.collections
      .filter((c) => c.before?.source.kind === "documents" && changed.has(c.id))
      .map((c) => [c.id, c.rules]),
  );
  return { from, to, restore, rules };
}

function mergeRecoveryMappings(generated: MiniAppTransform[], chosen: MiniAppTransform[]) {
  const key = (rule: MiniAppTransform) =>
    rule.collectionId +
    "." +
    (rule.kind === "rename" ? rule.from : rule.field) +
    "." +
    (rule.kind === "map" ? "convert" : rule.kind);
  const edited = new Set(chosen.map(key));
  return [...generated.filter((rule) => !edited.has(key(rule))), ...chosen];
}

/** Walk each approved inverse in descending generation order. Retained rows are authoritative only
 * for the outgoing release that captured them. An edit made later is tested against every target. */
async function recoveryProgram(tx: Tx, current: Source, requested: string, chosen: MiniAppTransform[]) {
  const target = await releaseAt(tx, current.app.id, requested);
  if (!target || target.release.generation > current.release.generation) throw unavailable();
  // Reopening the latest withdrawn version is a fresh recovery with no data movement.
  if (target.release.generation === current.release.generation && (current.active || chosen.length))
    throw unavailable();
  const releases = await tx
    .select({ release: miniAppReleases, version: miniAppVersions })
    .from(miniAppReleases)
    .innerJoin(miniAppVersions, eq(miniAppVersions.id, miniAppReleases.versionId))
    .where(
      and(
        eq(miniAppReleases.appId, current.app.id),
        gte(miniAppReleases.generation, target.release.generation),
        lte(miniAppReleases.generation, current.release.generation),
      ),
    )
    .orderBy(desc(miniAppReleases.generation))
    .limit(limits.versions + 1);
  if (
    releases.length > limits.versions ||
    releases.length !== current.release.generation - target.release.generation + 1
  )
    throw unsupported();
  const steps: Steps = [];
  const changes: MiniAppImpact["changes"] = [];
  const inverses: MiniAppTransform[][] = [];
  for (let i = 0; i < releases.length - 1; i++) {
    const from = releases[i]!,
      to = releases[i + 1]!;
    const prior = z.object({ inverse: z.array(Transform) }).safeParse(from.release.bindings);
    if (!prior.success) throw unsupported();
    const mappings =
      i === releases.length - 2 ? mergeRecoveryMappings(prior.data.inverse, chosen) : prior.data.inverse;
    const plan = planMiniAppChange(
      checkedVersion(from.version).manifest,
      checkedVersion(to.version).manifest,
      mappings,
      true,
    );
    steps.push(makeStep(from.version.id, to.version.id, plan, from.release.id));
    changes.push(...plan.changes);
    inverses.push(reverseAppMappings(plan));
  }
  if (changes.length > 2 * limits.collections * (limits.fields + 1)) throw limit();
  return {
    target: target.version,
    steps,
    changes,
    inverse: inverses.reverse().flat(),
    kind: "recovery" as const,
  };
}

async function releaseProgram(
  tx: Tx,
  appId: string,
  userId: string,
  current: Source | null,
  req: Extract<MiniAppImpactRequest, { kind: "release" }>,
  existing?: ReviewRow,
) {
  const [target] = await tx
    .select()
    .from(miniAppVersions)
    .where(
      and(
        eq(miniAppVersions.appId, appId),
        eq(miniAppVersions.id, req.versionId),
        eq(miniAppVersions.authorId, userId),
      ),
    );
  if (!target) throw unavailable();
  const [draft] = await tx.select().from(miniAppDrafts).where(eq(miniAppDrafts.versionId, target.id));
  if (
    !draft ||
    draft.baseReleaseId !== (current?.scope.releaseId ?? null) ||
    (existing?.status === "pending"
      ? draft.state !== "pending"
      : draft.state !== "private" && draft.state !== "rejected")
  )
    throw stale();
  const plan = planMiniAppChange(
    current?.compiled.manifest ?? null,
    checkedVersion(target).manifest,
    req.transforms,
  );
  return {
    target,
    steps: current ? [makeStep(current.version.id, target.id, plan)] : [],
    changes: plan.changes,
    inverse: reverseAppMappings(plan),
    kind: plan.kind,
  };
}

export async function reviewRow(tx: Tx, id: string) {
  const [review] = await tx.select().from(miniAppReviews).where(eq(miniAppReviews.id, id));
  if (!review) throw unavailable();
  return review;
}

async function assess(
  tx: Tx,
  ctx: MiniApps,
  userId: string,
  appId: string,
  request: MiniAppImpactRequest,
  existing?: ReviewRow,
) {
  const [app] = await tx.select().from(miniApps).where(eq(miniApps.id, appId));
  if (!app) throw unavailable();
  const current = await releaseAt(tx, appId);
  if (
    existing &&
    (app.dataRevision !== existing.dataRevision ||
      app.audienceRevision !== existing.audienceRevision ||
      (current?.release.id ?? null) !== existing.baseReleaseId ||
      new Date(existing.expiresAt).getTime() <= Date.now())
  )
    throw stale();
  const rights = await appAuthority(tx, ctx.perms, { userId });
  if (
    request.kind === "release" &&
    (!rights.draft || (current && (!current.active || (app.createdBy !== userId && !rights.publish))))
  )
    throw unavailable();
  if (request.kind === "recovery" && (!rights.publish || !current)) throw unavailable();
  if (request.kind === "public" && (!rights.publish || !rights.share || !current?.active))
    throw unavailable();
  const exposure =
    request.kind === "public"
      ? await reviewPublicProjection(tx, ctx, userId, current!, request, existing)
      : null;
  const program =
    request.kind === "public"
      ? { target: current!.version, kind: "public" as const, steps: [], changes: [], inverse: [] }
      : request.kind === "release"
        ? await releaseProgram(tx, appId, userId, current, request, existing)
        : await recoveryProgram(tx, current!, request.releaseId, request.transforms);
  const { kind, target, changes, steps, inverse } = program;
  const compiled = checkedVersion(target);
  // A public copy uses only its own reviewed fields. Never resolve unrelated private or external sources.
  const boards = exposure ? {} : await reviewBoards(tx, ctx, userId, compiled.manifest);
  if (!miniAppFits(steps, limits.initBytes)) throw limit();
  const base = current?.scope ?? null;
  const recovery = request.kind === "recovery" ? request.releaseId : null;
  const { rows } = exposure
    ? {
        rows: [
          {
            affected: exposure.projection.mode === "read" ? exposure.projection.rows.length : 0,
            rejected: 0,
            retained: 0,
            fits: true,
          },
        ],
      }
    : await tx.execute<{ affected: number; rejected: number; retained: number; fits: boolean }>(sql`
    select * from app.mini_app_impact(${appId}::uuid,${target.id}::uuid,${base?.releaseId ?? null}::uuid,
      ${recovery}::uuid,${JSON.stringify(steps)}::jsonb,${existing?.id ?? null}::uuid)`);
  if (!rows[0]) throw stale();
  const { affected, rejected, retained, fits } = rows[0];
  if (!fits) throw limit();
  const impact: MiniAppImpact = { kind, changes, affected, rejected, retained, reversible: rejected === 0 };
  const bindings = {
    ...(exposure ? { public: exposure.binding } : {}),
    boards,
    base,
    active: current?.active ?? false,
    steps,
    inverse,
    abi: compiled.abi,
    beforeSchema: current?.compiled.schemaHash ?? null,
    beforeBindings: current?.compiled.bindingHash ?? null,
    source: compiled.sourceHash,
    target: compiled.digest,
    schema: compiled.schemaHash,
    sources: compiled.bindingHash,
  };
  const { policyHash } = await releasePolicies(tx, userId, kind);
  const { dataRevision, audienceRevision } = app;
  const planHash = appHash("review-plan", [
    tenantOf(tx).organizationId,
    appId,
    userId,
    kind,
    target.id,
    request,
    impact,
    bindings,
    policyHash,
    dataRevision,
    audienceRevision,
  ]);
  const facts = {
    kind,
    versionId: target.id,
    requestedBy: userId,
    appId,
    baseReleaseId: base?.releaseId ?? null,
    impact,
    request,
    bindings,
    policyHash,
    planHash,
    dataRevision,
    audienceRevision,
  };
  return { facts, current, compiled, target, projection: exposure?.projection };
}

export async function recheckMiniAppImpact(tx: Tx, ctx: MiniApps, id: string) {
  const review = await reviewRow(tx, id);
  if (review.status !== "preview" && review.status !== "pending") throw stale();
  const data = await assess(
    tx,
    ctx,
    review.requestedBy,
    review.appId,
    MiniAppImpactRequest.parse(review.request),
    review,
  );
  if (
    review.planHash !== data.facts.planHash ||
    review.policyHash !== data.facts.policyHash ||
    appHash("stored", review.bindings) !== appHash("stored", data.facts.bindings) ||
    appHash("stored", review.impact) !== appHash("stored", data.facts.impact)
  )
    throw stale();
  return { review, ...data };
}

export function reviewDetails(
  review: ReviewRow,
  current: Source | null,
  target: Version,
  canDecide = false,
  projection?: MiniAppPublicProjection,
) {
  const {
    id: previewId,
    appId,
    versionId,
    requestedBy,
    approvalId,
    status,
    impact,
    request,
    dataRevision,
    audienceRevision,
  } = review;
  const { manifest: after, digest, sourceHash, schemaHash, bindingHash } = checkedVersion(target);
  if ((review.kind === "public") !== !!projection) throw unavailable();
  return MiniAppReview.parse({
    ...(projection ? { projection } : {}),
    previewId,
    appId,
    versionId,
    requestedBy,
    approvalId,
    status,
    impact,
    request,
    canDecide,
    dataRevision,
    audienceRevision,
    expiresAt: new Date(review.expiresAt).toISOString(),
    base: current?.scope ?? null,
    before: current?.compiled.manifest ?? null,
    after,
    digest,
    sourceHash,
    schemaHash,
    bindingHash,
  });
}

export async function previewMiniAppChange(
  tx: Tx,
  ctx: MiniApps,
  userId: string,
  appId: string,
  raw: MiniAppImpactRequest,
) {
  const request = MiniAppImpactRequest.parse(raw);
  if (!miniAppFits(request, limits.requestBytes)) throw limit();
  await lockApp(tx, appId);
  await activeActor(tx, ctx, { userId }, request.kind === "release" ? "draft" : "publish");
  if (request.kind === "release") {
    const { detail } = await candidate(tx, ctx, userId, request.versionId);
    if (detail.appId !== appId) throw unavailable();
    if (!detail.canRequest) throw stale();
  }
  const { facts, current, target, projection } = await assess(tx, ctx, userId, appId, request);
  const [review] = await tx
    .insert(miniAppReviews)
    .values({
      ...facts,
      id: randomUUID(),
      organizationId: tenantOf(tx).organizationId,
      expiresAt: new Date(Date.now() + impactTTL).toISOString(),
    })
    .returning();
  if (!review) throw unavailable();
  await appAudit(tx, ctx, { userId }, "impact_reviewed", appId, {
    versionId: target.id,
    count: facts.impact.affected,
  });
  return reviewDetails(review, current, target, false, projection);
}
