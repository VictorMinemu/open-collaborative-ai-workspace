import {
  BUILTIN_TOOLS,
  composeNoticeTitle,
  EventTypes,
  type NoticeTitleNames,
  parseSkillFrontmatter,
  prepareSkillVersion,
  SKILL_HTTP_REFUSAL_CODES,
  SKILL_REVIEW_REASON_LIMITS,
  type SkillFinding,
  type SkillPublishTarget,
  type SkillReviewStatus,
  type SkillReviewView,
  type SkillScanFile,
  type SkillVersionInputFile,
  STORE_SKILL_LIMITS,
  scanSkillVersion,
  tokenizeAllowedTools,
} from "@ocw/contracts";
import { approvalRequests, orgMembers, type Tx, tenantOf, withSavepoint } from "@ocw/db";
import { and, asc, desc, eq, inArray, lte, or, sql } from "drizzle-orm";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import { createNoticeWriter } from "../../lib/notices";
import type { ApplyResult, ApprovalRow } from "../approval";
import {
  orgResource,
  type PermissionService,
  type ResourceFacts,
  unitResource,
  workProjectResource,
} from "../organization";
import { isSkillMaintainer, skillAccess } from "./access";
import { loadSkillVersionFiles } from "./files";
import type { SkillsCtx } from "./index";
import { assertNotCatalog, assertSkillNotCatalog } from "./read-only";

/**
 * Phase 07.27-17 (D-04, D-05, D-26, D-27, D-28, D-35, D-36, D-45, D-58; UI-SPEC § 6.1, § 6.2, § 6.5, § 13): publishing a
 * personal skill to a team, the company or a project, and promoting a candidate to stable in those scopes, only through
 * a review (`app.skill_reviews` + one `skill.publish` approval request) decided by someone the resolver allows
 * `skill.publish` on the target or `skill.manage`, bound to the version's manifest, one use.
 *
 * The requester lens (`withSkillRequester`): a personal skill and its review are hidden from everyone but its owner and
 * the people it is shared with (the RESTRICTIVE `skills_personal_private` / `skill_reviews_skill_private` policies), so a
 * reviewer could never read the review she decides. The lens sets the transaction-local `app.user_id` to the review's
 * requester for a fixed read of the review and its skill row (and `apply`'s scope or pointer update), only inside the
 * kind's hooks or after the approval engine's visibility rule passed, and restores it after. Files are never read
 * through it: deciders read them only through `app.skill_review_files` after `canDecide` (07.27-32).
 *
 * 07.27-32 (D-27, D-28, D-35, D-36, D-58; UI-SPEC § 6.3–§ 6.5): the rest of a review's life. A rejection needs a reason
 * the author reads (never an audit row); the author withdraws; `skill_review.expire` ends a review after 14 days; the
 * details a reviewer reads before deciding (every file as source, scripts first, findings by line, allowed tools, the
 * changes against stable); approving a version with scripts needs "I read the scripts".
 *
 * Audit rows, notices and realtime frames carry ids only (D-35, D-36); the notice titles carry the skill's display title
 * and version label, which its readers see anyway.
 */

/** The approval kind of a publish or promote review (D-26, D-27). */
export const SKILL_PUBLISH_KIND = "skill.publish";
/** The approval rows' resource type. */
export const SKILL_REVIEW_RESOURCE = "skill_review";

/** Every `ocw_*` tool the platform offers: an `allowed-tools` token outside it blocks a version (D-55). */
const KNOWN_OCW_TOOLS: readonly string[] = Object.values(BUILTIN_TOOLS).filter((t) => t.startsWith("ocw_"));
const KNOWN_REFUSALS: ReadonlySet<string> = new Set(SKILL_HTTP_REFUSAL_CODES);

const skillNotFound = () => notFound("Skill not found", "skill_not_found");
const skillInvalid = (message: string) => badRequest(message, "skill_invalid");

// ---------------------------------------------------------------- the requester lens

/**
 * Runs `fn` with the transaction-local `app.user_id` set to `requesterUserId`, then restores the previous value (the
 * 07.26 `withProposer` shape). Only fixed reads of a review and its skill row, and `apply`'s update of them, run inside;
 * never a file read, never a permission decision.
 */
export async function withSkillRequester<T>(
  tx: Tx,
  requesterUserId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const res = await tx.execute(sql`select current_setting('app.user_id', true) as uid`);
  const previous = ((res.rows[0] as { uid: string | null } | undefined)?.uid ?? "") as string;
  if (previous === requesterUserId) return fn();
  await tx.execute(sql`select set_config('app.user_id', ${requesterUserId}, true)`);
  try {
    return await fn();
  } finally {
    await tx.execute(sql`select set_config('app.user_id', ${previous}, true)`);
  }
}

// ---------------------------------------------------------------- rows

/** One `app.skill_reviews` row. */
export interface SkillReviewRow {
  id: string;
  growthSuggestionId?: string | null;
  skillId: string;
  versionId: string;
  kind: "publish" | "promote";
  targetScope: "unit" | "org" | "project";
  targetUnitId: string | null;
  manifestSha256: string;
  status: SkillReviewStatus;
  requestedBy: string;
  decidedBy: string | null;
  selfReviewed: boolean;
  readScripts: boolean;
  reason: string | null;
  approvalRequestId: string | null;
  expiresAt: string;
  decidedAt: string | null;
  createdAt: string;
}

type RawReview = {
  id: string;
  growth_suggestion_id: string | null;
  skill_id: string;
  version_id: string;
  kind: "publish" | "promote";
  target_scope: "unit" | "org" | "project";
  target_unit_id: string | null;
  manifest_sha256: string;
  status: SkillReviewStatus;
  requested_by: string;
  decided_by: string | null;
  self_reviewed: boolean;
  read_scripts: boolean;
  reason: string | null;
  approval_request_id: string | null;
  expires_at: string | Date;
  decided_at: string | Date | null;
  created_at: string | Date;
};

const iso = (v: string | Date) => new Date(v).toISOString();

/** The review `id`, as the transaction's current `app.user_id` reads it (RLS); null when hidden or unknown. */
export async function readReview(tx: Tx, id: string): Promise<SkillReviewRow | null> {
  const res = await tx.execute(sql`
    select id,growth_suggestion_id, skill_id, version_id, kind, target_scope, target_unit_id, manifest_sha256, status, requested_by,
           decided_by, self_reviewed, read_scripts, reason, approval_request_id, expires_at, decided_at, created_at
      from app.skill_reviews
     where id = ${id}::uuid`);
  const r = res.rows[0] as RawReview | undefined;
  if (!r) return null;
  return {
    id: r.id,
    growthSuggestionId: r.growth_suggestion_id,
    skillId: r.skill_id,
    versionId: r.version_id,
    kind: r.kind,
    targetScope: r.target_scope,
    targetUnitId: r.target_unit_id,
    manifestSha256: r.manifest_sha256,
    status: r.status,
    requestedBy: r.requested_by,
    decidedBy: r.decided_by,
    selfReviewed: r.self_reviewed,
    readScripts: r.read_scripts,
    reason: r.reason,
    approvalRequestId: r.approval_request_id,
    expiresAt: iso(r.expires_at),
    decidedAt: r.decided_at ? iso(r.decided_at) : null,
    createdAt: iso(r.created_at),
  };
}

/** The review behind a `skill.publish` request, read under its requester's lens; null when it is gone. */
export async function reviewOfRequest(tx: Tx, row: ApprovalRow): Promise<SkillReviewRow | null> {
  const requester = row.requestedForUserId;
  if (!requester || row.kind !== SKILL_PUBLISH_KIND) return null;
  const review = await withSkillRequester(tx, requester, () => readReview(tx, row.resourceId));
  return review && review.requestedBy === requester ? review : null;
}

/** One `app.skills` row, as the transaction's current `app.user_id` reads it. */
interface SkillRow {
  id: string;
  ownerUserId: string;
  scope: "personal" | "unit" | "org" | "project";
  scopeUnitId: string | null;
  name: string;
  title: string;
  state: "active" | "archived";
  stableVersionId: string | null;
  candidateVersionId: string | null;
  /** 07.45: set for a built-in catalog skill, which no review publishes or promotes (D-14). */
  catalogKey: string | null;
}

async function readSkill(tx: Tx, id: string, opts: { lock?: boolean } = {}): Promise<SkillRow | null> {
  const res = await tx.execute(sql`
    select id, owner_user_id, scope, scope_unit_id, name, title, state, stable_version_id, candidate_version_id,
           catalog_key
      from app.skills
     where id = ${id}::uuid
     ${opts.lock ? sql`for update` : sql``}`);
  const r = res.rows[0] as
    | {
        id: string;
        owner_user_id: string;
        scope: SkillRow["scope"];
        scope_unit_id: string | null;
        name: string;
        title: string;
        state: SkillRow["state"];
        stable_version_id: string | null;
        candidate_version_id: string | null;
        catalog_key: string | null;
      }
    | undefined;
  if (!r) return null;
  return {
    id: r.id,
    ownerUserId: r.owner_user_id,
    scope: r.scope,
    scopeUnitId: r.scope_unit_id,
    name: r.name,
    title: r.title,
    state: r.state,
    stableVersionId: r.stable_version_id,
    candidateVersionId: r.candidate_version_id,
    catalogKey: r.catalog_key,
  };
}

/** One version's facts (no files). */
interface VersionRow {
  id: string;
  seq: number;
  semver: string;
  manifestSha256: string;
  outsideContent: boolean;
}

async function readVersion(
  tx: Tx,
  where: { skillId: string; seq: number } | { id: string },
): Promise<VersionRow | null> {
  const res = await tx.execute(sql`
    select id, seq, semver, manifest_sha256, outside_content
      from app.skill_versions
     where ${"id" in where ? sql`id = ${where.id}::uuid` : sql`skill_id = ${where.skillId}::uuid and seq = ${where.seq}`}`);
  const r = res.rows[0] as
    | { id: string; seq: number; semver: string; manifest_sha256: string; outside_content: boolean }
    | undefined;
  return r
    ? {
        id: r.id,
        seq: Number(r.seq),
        semver: r.semver,
        manifestSha256: r.manifest_sha256,
        outsideContent: r.outside_content,
      }
    : null;
}

// ---------------------------------------------------------------- targets and deciders

/** A unit's resolver facts and its name (the tenant's own units only, RLS). */
interface UnitFacts {
  id: string;
  kind: "department" | "team" | "project";
  path: string[];
  name: string;
  createdBy: string | null;
}

async function loadUnit(tx: Tx, id: string): Promise<UnitFacts | null> {
  const res = await tx.execute(sql`
    select id, kind, path, name, created_by from app.org_units where id = ${id}::uuid`);
  const r = res.rows[0] as
    | { id: string; kind: UnitFacts["kind"]; path: string[]; name: string; created_by: string | null }
    | undefined;
  return r ? { id: r.id, kind: r.kind, path: r.path, name: r.name, createdBy: r.created_by } : null;
}

/** Where a review publishes to (or the scope a candidate becomes stable in). */
export interface ReviewTarget {
  scope: "unit" | "org" | "project";
  /** The team or project unit; null for the company. */
  unit: UnitFacts | null;
}

async function targetOfReview(
  tx: Tx,
  review: Pick<SkillReviewRow, "targetScope" | "targetUnitId">,
): Promise<ReviewTarget | null> {
  if (review.targetScope === "org") return { scope: "org", unit: null };
  const unit = review.targetUnitId ? await loadUnit(tx, review.targetUnitId) : null;
  return unit ? { scope: review.targetScope, unit } : null;
}

/** The words a notice uses for the target: a unit's name or "the company". */
const targetWords = (target: ReviewTarget) => target.unit?.name ?? "the company";

/**
 * Each person's resource for `skill.publish` on the target: the company, a team unit, or a team project with that
 * person's `app.work_project_access` (so `project_creator` and `project_member` are theirs, D-45).
 */
async function targetResources(
  tx: Tx,
  target: ReviewTarget,
  userIds: readonly string[] | "members",
): Promise<(userId: string) => ResourceFacts> {
  const unit = target.unit;
  if (target.scope === "org" || !unit) return () => orgResource();
  if (target.scope === "unit") {
    return (userId) =>
      unitResource({ id: unit.id, path: unit.path, kind: unit.kind, createdBy: unit.createdBy }, userId);
  }
  const res = await tx.execute(sql`
    select om.user_id, app.work_project_access(${unit.id}::uuid, om.user_id) as access
      from app.org_members om
     where om.deactivated_at is null
       ${userIds === "members" ? sql`` : sql`and om.user_id = any(${`{${userIds.join(",")}}`}::uuid[])`}`);
  const access = new Map(
    (res.rows as { user_id: string; access: string | null }[]).map((r) => [r.user_id, r.access]),
  );
  return (userId) =>
    workProjectResource(
      { id: unit.id, path: unit.path, access: access.get(userId) ?? null, createdBy: unit.createdBy },
      userId,
    );
}

/**
 * The people who may decide a review of `target` (and hear about it): every active member the resolver allows
 * `skill.publish` on the target, and every one it allows `skill.manage` (D-58), sorted.
 */
export async function reviewDeciders(
  tx: Tx,
  perms: PermissionService,
  target: ReviewTarget,
): Promise<string[]> {
  const resourceFor = await targetResources(tx, target, "members");
  const publishers = await perms.usersAllowed(tx, {
    candidates: "members",
    permission: "skill.publish",
    resourceFor,
  });
  const managers = await perms.usersAllowed(tx, {
    candidates: "members",
    permission: "skill.manage",
    resourceFor: () => orgResource(),
  });
  return [...new Set([...publishers, ...managers])].sort();
}

/** Whether `userId` holds the right to decide a review of `target` (`skill.publish` there, or `skill.manage`). */
async function holdsDecideRight(
  tx: Tx,
  perms: PermissionService,
  target: ReviewTarget,
  userId: string,
): Promise<boolean> {
  const principal = { kind: "user" as const, userId };
  if ((await perms.decide(tx, principal, "skill.manage", orgResource())).allowed) return true;
  const resourceFor = await targetResources(tx, target, [userId]);
  return (await perms.decide(tx, principal, "skill.publish", resourceFor(userId))).allowed;
}

/** True when nobody but `userId` may decide a review of `target` (D-27: then she reviews her own version). */
async function onlyDecider(
  tx: Tx,
  perms: PermissionService,
  target: ReviewTarget,
  userId: string,
): Promise<boolean> {
  const deciders = await reviewDeciders(tx, perms, target);
  return deciders.length === 1 && deciders[0] === userId;
}

/**
 * Whether `deciderUserId` may decide this review now (the kind's `canDecide`, evaluated live by the approval engine):
 * she holds the right on the target, and she is not its requester unless nobody else could decide it (self-review).
 */
export async function mayDecideReview(
  tx: Tx,
  perms: PermissionService,
  review: SkillReviewRow,
  deciderUserId: string,
): Promise<boolean> {
  const target = await targetOfReview(tx, review);
  if (!target || !(await holdsDecideRight(tx, perms, target, deciderUserId))) return false;
  return deciderUserId !== review.requestedBy || onlyDecider(tx, perms, target, deciderUserId);
}

/** The deciders of a review (the kind's `audience`); none when its target is gone. */
export async function deciderAudience(
  tx: Tx,
  perms: PermissionService,
  review: SkillReviewRow,
): Promise<string[]> {
  const target = await targetOfReview(tx, review);
  return target ? reviewDeciders(tx, perms, target) : [];
}

// ---------------------------------------------------------------- small shared pieces

/** Display names of these members (tenant RLS), by user id. */
async function memberNames(tx: Tx, userIds: readonly string[]): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({ userId: orgMembers.userId, name: orgMembers.displayName })
    .from(orgMembers)
    .where(inArray(orgMembers.userId, ids));
  return new Map(rows.map((r) => [r.userId, r.name]));
}

const nameOr = (names: Map<string, string>, id: string, fallback: string) => names.get(id) || fallback;

/** `text` in at most `max` characters, ending in an ellipsis when it was cut. */
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** Locks these people's `user:` streams in ascending order (the order every message post and decision takes). */
async function lockUserStreams(ctx: SkillsCtx, tx: Tx, userIds: readonly string[]): Promise<void> {
  await ctx.core.realtime.lockStreams(
    tx,
    [...new Set(userIds)].sort().map((id) => `user:${id}`),
  );
}

async function frames(ctx: SkillsCtx, tx: Tx, userIds: readonly string[], review: SkillReviewRow) {
  for (const userId of [...new Set(userIds)].sort()) {
    await ctx.core.realtime.appendEvent(tx, `user:${userId}`, EventTypes.skillReviewUpdated, {
      reviewId: review.id,
      skillId: review.skillId,
    });
  }
}

const notices = (ctx: SkillsCtx) => ctx.core.notices ?? createNoticeWriter(ctx.core);

/** "Publish «title» 1.0.0 to Sales" / "Make «title» 1.1.0 stable in Sales" (UI-SPEC § 6.4). */
function reviewTitle(review: SkillReviewRow, title: string, version: string, target: ReviewTarget): string {
  return review.kind === "publish"
    ? `Publish «${title}» ${version} to ${targetWords(target)}`
    : `Make «${title}» ${version} stable in ${targetWords(target)}`;
}

/** The notice body for reviewers (UI-SPEC § 6.5). */
function reviewAsk(kind: SkillReviewRow["kind"], target: ReviewTarget): string {
  return kind === "publish"
    ? `To publish to ${targetWords(target)}.`
    : `To make it stable in ${targetWords(target)}.`;
}

// ---------------------------------------------------------------- request: publish and promote

/** Codes and counts of a version's findings (`skill_reviews.findings`, never a path or a line). */
function findingCounts(findings: readonly SkillFinding[]): { code: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const f of findings) counts.set(f.code, (counts.get(f.code) ?? 0) + f.count);
  return [...counts].map(([code, count]) => ({ code, count }));
}

/**
 * The version's files scanned again at request time (D-26, D-28): a blocking finding refuses 422 `skill_blocked` with
 * `{ code, path, line }` only; files that no longer hash to the version's manifest refuse `skill_invalid`.
 */
async function rescan(ctx: SkillsCtx, tx: Tx, version: VersionRow): Promise<SkillFinding[]> {
  const files = await loadSkillVersionFiles(tx, ctx.storage, version.id);
  const input: SkillVersionInputFile[] = files.map((f) =>
    f.kind === "text"
      ? { path: f.path, kind: "text", text: Buffer.from(f.content).toString("utf8") }
      : { path: f.path, kind: "binary", bytes: f.content },
  );
  const prepared = await prepareSkillVersion(input, { knownOcwTools: KNOWN_OCW_TOOLS });
  if (!prepared.ok) throw skillInvalid("This version can't be published");
  if (prepared.blocked) {
    throw new HttpError(
      422,
      "skill_blocked",
      "This version has blocking findings",
      prepared.findings
        .filter((f) => f.severity === "block")
        .map((f) =>
          f.line === undefined
            ? { code: f.code, path: f.path }
            : { code: f.code, path: f.path, line: f.line },
        ),
    );
  }
  if (prepared.manifestSha256 !== version.manifestSha256) throw skillInvalid("This version's files changed");
  return prepared.findings;
}

/**
 * The skill the actor asks about: readable (else 404), not a built-in catalog skill (else 409 `skill_catalog_read_only`,
 * 07.45 D-14), maintained by her (else 403), not archived (else 409).
 */
async function maintainedSkill(
  ctx: SkillsCtx,
  tx: Tx,
  actorUserId: string,
  skillId: string,
): Promise<SkillRow> {
  const skill = await readSkill(tx, skillId);
  if (!skill || (await skillAccess(tx, { skillId, userId: actorUserId })) === null) throw skillNotFound();
  assertNotCatalog(skill);
  if (!(await isSkillMaintainer(tx, ctx.perms, { skillId, userId: actorUserId }))) {
    throw forbidden("Only the people who maintain this skill can do that", "skill_not_maintainer");
  }
  if (skill.state !== "active") throw conflict("This skill is archived", "skill_archived");
  return skill;
}

/** The publish target as the resolver and the review row name it; a unit of the wrong kind is `skill_invalid`. */
async function resolvePublishTarget(tx: Tx, target: SkillPublishTarget): Promise<ReviewTarget> {
  if (target.kind === "org") return { scope: "org", unit: null };
  const unit = await loadUnit(tx, target.kind === "unit" ? target.unitId : target.projectId);
  if (!unit) throw skillInvalid("That team or project was not found");
  if (target.kind === "unit" && unit.kind === "project") throw skillInvalid("That unit is a project");
  if (target.kind === "project" && unit.kind !== "project") throw skillInvalid("That unit is not a project");
  return { scope: target.kind, unit };
}

/** The pending-review partial unique index (`skill_reviews_pending_uq`): a second request is `skill_review_pending`. */
const pendingRefusal = () => conflict("This skill already has a review in progress", "skill_review_pending");

function uniqueViolationOn(err: unknown): string | null {
  const e = err as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  const pg = e?.code === "23505" ? e : e?.cause?.code === "23505" ? e.cause : null;
  return pg ? (pg.constraint ?? "") : null;
}

/**
 * Starts a review of `version` towards `target` in the actor's own transaction: the review row, its `skill.publish`
 * request (made for the actor), the 14-day expiry job, the audit, the reviewers' notices and the frames.
 */
async function startReview(
  ctx: SkillsCtx,
  tx: Tx,
  p: {
    actorUserId: string;
    skill: SkillRow;
    version: VersionRow;
    kind: SkillReviewRow["kind"];
    target: ReviewTarget;
    findings: readonly SkillFinding[];
    growthSuggestionId?: string;
  },
): Promise<{ reviewId: string; selfReview: boolean }> {
  const { actorUserId, skill, version, kind, target } = p;
  const pending = await tx.execute(sql`
    select 1 from app.skill_reviews where skill_id = ${skill.id}::uuid and status = 'pending' limit 1`);
  if (pending.rows.length > 0) throw pendingRefusal();

  const deciders = await reviewDeciders(tx, ctx.perms, target);
  if (p.growthSuggestionId) {
    if (!deciders.length) throw skillNotFound();
    for (const userId of deciders)
      if (!(await skillAccess(tx, { skillId: skill.id, userId }))) throw skillNotFound();
  }
  const selfReview = deciders.length === 1 && deciders[0] === actorUserId;

  const { organizationId } = tenantOf(tx);
  let inserted: RawReview | undefined;
  try {
    inserted = await withSavepoint(
      tx,
      async (sp) =>
        (
          await sp.execute(sql`
            insert into app.skill_reviews
              (organization_id, skill_id, version_id, kind, target_scope, target_unit_id, manifest_sha256, requested_by,
               growth_suggestion_id, findings, expires_at)
            values (${organizationId}::uuid, ${skill.id}::uuid, ${version.id}::uuid, ${kind}, ${target.scope},
                    ${target.unit?.id ?? null}::uuid, ${version.manifestSha256}, ${actorUserId}::uuid,
                    ${p.growthSuggestionId ?? null},${JSON.stringify(findingCounts(p.findings))}::jsonb,
                    now() + make_interval(days => ${STORE_SKILL_LIMITS.reviewDays}))
            returning id, skill_id, expires_at`)
        ).rows[0] as RawReview | undefined,
      () => true,
    );
  } catch (err) {
    if (uniqueViolationOn(err) === "skill_reviews_pending_uq") throw pendingRefusal();
    throw err;
  }
  if (!inserted) throw new Error("skill review insert returned no row");
  const reviewId = inserted.id;
  const expiresAt = new Date(inserted.expires_at);

  // Stream lock order: every `user:` stream this request appends to, ascending, before the first append.
  await lockUserStreams(ctx, tx, [actorUserId, ...deciders]);
  const request = await ctx.approvals.request(tx, {
    kind: SKILL_PUBLISH_KIND,
    resourceId: reviewId,
    requestedByAgentId: null,
    requestedForUserId: actorUserId,
    eventId: null,
  });
  await tx.execute(sql`
    update app.skill_reviews set approval_request_id = ${request.id}::uuid where id = ${reviewId}::uuid`);
  await ctx.core.jobs.sendInTx(
    tx,
    "skill_review.expire",
    { organizationId },
    { startAfter: expiresAt, singletonKey: reviewId },
  );
  await ctx.core.audit.record(tx, {
    action: "skill.publish_requested",
    resourceType: SKILL_REVIEW_RESOURCE,
    resourceId: reviewId,
    metadata: {
      skillId: skill.id,
      reviewId,
      versionId: version.id,
      targetScope: target.scope,
      ...(target.unit ? { unitId: target.unit.id } : {}),
      kind,
    },
  });

  const names = await memberNames(tx, [actorUserId]);
  const title = composeNoticeTitle("skill.review_requested", {
    person: nameOr(names, actorUserId, "A member"),
    title: skill.title,
    version: version.semver,
  });
  for (const reviewer of deciders) {
    if (reviewer === actorUserId) continue;
    await notices(ctx).write(tx, {
      userId: reviewer,
      kind: "skill.review_requested",
      title,
      body: reviewAsk(kind, target),
      link: { kind: "skill_review", reviewId },
      dedupeKey: `skill.review_requested:${reviewId}`,
    });
  }
  const row = { id: reviewId, skillId: skill.id } as SkillReviewRow;
  await frames(ctx, tx, [actorUserId, ...deciders], row);
  return { reviewId, selfReview };
}

/**
 * `POST /skills/:id/publish` (D-26, D-27): asks to move the actor's personal skill, at version `seq`, to a team, the
 * company or a project. The actor must maintain it; she does not need the right to publish (she asks). Refusals:
 * 404 `skill_not_found`, 403 `skill_not_maintainer`, 409 `skill_archived`, 400 `skill_invalid` (not personal, no such
 * version or target), 422 `skill_blocked`, 409 `skill_outside_content`, `skill_name_taken`, `skill_review_pending`.
 */
export async function requestPublish(
  tx: Tx,
  ctx: SkillsCtx,
  input: { actorUserId: string; skillId: string; target: SkillPublishTarget; seq: number },
): Promise<{ reviewId: string; selfReview: boolean }> {
  const skill = await maintainedSkill(ctx, tx, input.actorUserId, input.skillId);
  // A skill moves up once, from personal; never sideways or down (D-05).
  if (skill.scope !== "personal") throw skillInvalid("Only a personal skill can be published");
  const target = await resolvePublishTarget(tx, input.target);
  const version = await readVersion(tx, { skillId: skill.id, seq: input.seq });
  if (!version) throw skillInvalid("That version does not exist");
  const findings = await rescan(ctx, tx, version);
  if (version.outsideContent) {
    throw conflict("Outside content: mark it reviewed first", "skill_outside_content");
  }
  if (await nameTaken(tx, skill, target)) {
    throw conflict("That scope already has a skill with this name", "skill_name_taken");
  }
  return startReview(ctx, tx, {
    actorUserId: input.actorUserId,
    skill,
    version,
    kind: "publish",
    target,
    findings,
  });
}

/**
 * `POST /skills/:id/promote` (D-04, D-27): asks to make version `seq` of a team, company or project skill its stable
 * version, through the same review in the skill's own scope. Refusals as `requestPublish`, plus 400 `skill_invalid`
 * for a personal skill (its versions are stable at save) or the current stable version.
 */
export async function requestPromote(
  tx: Tx,
  ctx: SkillsCtx,
  input: { actorUserId: string; skillId: string; seq: number; growthSuggestionId?: string },
): Promise<{ reviewId: string; selfReview: boolean }> {
  const skill = await maintainedSkill(ctx, tx, input.actorUserId, input.skillId);
  if (skill.scope === "personal") throw skillInvalid("A personal skill's versions are stable when saved");
  const version = await readVersion(tx, { skillId: skill.id, seq: input.seq });
  if (!version) throw skillInvalid("That version does not exist");
  if (version.id === skill.stableVersionId) throw skillInvalid("That version is already stable");
  if (
    !input.growthSuggestionId &&
    (
      await tx.execute(
        sql`select 1 from app.skill_reviews where version_id=${version.id} and growth_suggestion_id is not null limit 1`,
      )
    ).rows.length
  )
    throw conflict("This comparison needs a new review.");
  const target =
    skill.scope === "org"
      ? ({ scope: "org", unit: null } as ReviewTarget)
      : await targetOfReview(tx, { targetScope: skill.scope, targetUnitId: skill.scopeUnitId });
  if (!target) throw skillNotFound();
  const findings = await rescan(ctx, tx, version);
  if (version.outsideContent) {
    throw conflict("Outside content: mark it reviewed first", "skill_outside_content");
  }
  return startReview(ctx, tx, {
    actorUserId: input.actorUserId,
    skill,
    version,
    kind: "promote",
    ...(input.growthSuggestionId ? { growthSuggestionId: input.growthSuggestionId } : {}),
    target,
    findings,
  });
}

/**
 * Whether the target scope already holds another skill named like `skill` (`skills_scoped_name_uq`). A built-in
 * catalog row never takes the name: the index leaves it out, and the company's own skill wins over it (ADR-0131).
 */
async function nameTaken(tx: Tx, skill: SkillRow, target: ReviewTarget): Promise<boolean> {
  const res = await tx.execute(sql`
    select 1 from app.skills
     where scope = ${target.scope}
       and coalesce(scope_unit_id, '00000000-0000-0000-0000-000000000000'::uuid)
           = coalesce(${target.unit?.id ?? null}::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
       and name = ${skill.name}
       and id <> ${skill.id}::uuid
       and catalog_key is null
     limit 1`);
  return res.rows.length > 0;
}

// ---------------------------------------------------------------- the decision

/** The `skill.publish` request of a review (approval rows are tenant-scoped); null when there is none. */
async function requestOfReview(tx: Tx, reviewId: string): Promise<ApprovalRow | null> {
  const [row] = await tx
    .select()
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.kind, SKILL_PUBLISH_KIND),
        eq(approvalRequests.resourceType, SKILL_REVIEW_RESOURCE),
        eq(approvalRequests.resourceId, reviewId),
      ),
    )
    .orderBy(desc(approvalRequests.createdAt))
    .limit(1);
  return row ?? null;
}

/**
 * The review `reviewId` for `viewerUserId`, decided by the approval engine's visibility rule (its deciders, its
 * requester, whoever decided it); anyone else, and an unknown or foreign id, gets 404 `skill_not_found`.
 */
async function visibleReview(
  ctx: SkillsCtx,
  tx: Tx,
  viewerUserId: string,
  reviewId: string,
): Promise<{ request: ApprovalRow; review: SkillReviewRow; mayDecide: boolean }> {
  const request = await requestOfReview(tx, reviewId);
  if (!request) throw skillNotFound();
  let viewerCan: readonly string[];
  try {
    viewerCan = (await ctx.approvals.get(tx, request.id, viewerUserId)).viewerCan;
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) throw skillNotFound();
    throw err;
  }
  const review = await reviewOfRequest(tx, request);
  if (!review) throw skillNotFound();
  if (
    review.growthSuggestionId &&
    review.status === "pending" &&
    !(await ctx.core.growthGuard?.improvements.publication(tx, review, false))
  )
    throw skillNotFound();
  return { request, review, mayDecide: viewerCan.includes("decide") && review.status === "pending" };
}

/** A decided or expired review refuses another decision. */
function refuseUnlessPending(review: SkillReviewRow, request: ApprovalRow): void {
  if (
    review.status === "expired" ||
    (review.status === "pending" && new Date(request.expiresAt) <= new Date())
  ) {
    throw conflict("This review expired", "skill_review_expired");
  }
  if (review.status !== "pending") throw conflict("This review was already decided", "skill_review_decided");
}

/**
 * `POST /skill-reviews/:id/decision` (D-27): the decider approves or rejects, bound to the manifest she was shown
 * (another one is `skill_review_stale`, nothing changes). The approval engine decides who may (404 `skill_not_found` for
 * anyone who may not see it, 403 `not_approver` for its requester while someone else can decide), once (409
 * `skill_review_decided`), and applies it in this transaction; an apply refusal rolls everything back as 409 with its
 * code. Answers the review's header after the decision.
 */
export async function decideReview(
  tx: Tx,
  ctx: SkillsCtx,
  input: {
    reviewId: string;
    deciderUserId: string;
    outcome: "approve" | "reject";
    manifestSha: string;
    readScripts?: boolean | undefined;
    reason?: string | undefined;
  },
): Promise<SkillReviewView> {
  const { request, review, mayDecide } = await visibleReview(ctx, tx, input.deciderUserId, input.reviewId);
  // 07.45 (D-14): a review of a built-in catalog skill is never decided (nothing changes; it stays pending).
  await assertSkillNotCatalog(tx, review.skillId);
  refuseUnlessPending(review, request);
  if (input.manifestSha !== review.manifestSha256) {
    throw conflict("This version changed since you opened it; reload it", "skill_review_stale");
  }
  // The decision's own rules, for someone who may decide (anyone else gets the engine's refusal below). A rejection
  // carries the reason the author reads (D-27): it is the decision's note, which the private kind audits as a length.
  let note: string | undefined;
  if (mayDecide && input.outcome === "reject") note = rejectionReason(input.reason);
  // 07.27-32 (U-16): a version with scripts is approved only by someone who says she read them.
  if (mayDecide && input.outcome === "approve" && input.readScripts !== true) {
    if (await reviewHasScripts(tx, review.id)) {
      throw badRequest("Read the scripts, then tick the box", "skill_scripts_unread");
    }
  }
  let decided: Awaited<ReturnType<SkillsCtx["approvals"]["decide"]>>;
  try {
    decided = await ctx.approvals.decide(tx, {
      id: request.id,
      deciderUserId: input.deciderUserId,
      outcome: input.outcome === "approve" ? "approved" : "denied",
      actionHash: request.actionHash,
      ...(note === undefined ? {} : { note }),
    });
  } catch (err) {
    if (err instanceof HttpError) {
      if (err.code === "approval_already_decided") throw conflict(err.message, "skill_review_decided");
      if (err.code === "approval_expired") throw conflict(err.message, "skill_review_expired");
      if (err.code === "approval_action_changed") throw conflict(err.message, "skill_review_stale");
      if (err.code === "approval_not_found") throw skillNotFound();
    }
    throw err;
  }
  if (decided.status === "failed") {
    // Rolls the decision back with everything else: the review stays pending, and can still be rejected.
    const code =
      decided.resultCode && KNOWN_REFUSALS.has(decided.resultCode)
        ? decided.resultCode
        : "skill_review_stale";
    throw conflict("The review couldn't be applied", code);
  }
  if (input.outcome === "approve" && input.readScripts === true) {
    // After the engine locked the request and applied it (its row first, then the review: one lock order everywhere).
    await withSkillRequester(tx, review.requestedBy, () =>
      tx.execute(sql`
        update app.skill_reviews set read_scripts = true
         where id = ${review.id}::uuid and status = 'approved'`),
    );
  }
  return reviewHeader(tx, ctx, input.deciderUserId, input.reviewId);
}

/** A rejection's reason, trimmed: 3–280 characters (`skill_reason_required` below, `skill_invalid` above). */
function rejectionReason(raw: string | undefined): string {
  const reason = (raw ?? "").trim();
  const chars = Array.from(reason).length;
  if (chars < SKILL_REVIEW_REASON_LIMITS.min) {
    throw badRequest("Say why, so the author can fix it", "skill_reason_required");
  }
  if (chars > SKILL_REVIEW_REASON_LIMITS.max) {
    throw skillInvalid(`A reason has at most ${SKILL_REVIEW_REASON_LIMITS.max} characters`);
  }
  return reason;
}

// ---------------------------------------------------------------- withdraw (07.27-32)

/** Locks the review's approval request (the engine's row first, as every decision takes it). */
async function lockRequest(tx: Tx, requestId: string): Promise<void> {
  await tx.execute(sql`select id from app.approval_requests where id = ${requestId}::uuid for update`);
}

/**
 * `POST /skill-reviews/:id/withdraw` (D-27): the author takes back her pending request. Only she may (anyone who may
 * not see the review: 404 `skill_not_found`; a decider: 403 `skill_not_maintainer`), only while it is pending (409
 * `skill_review_decided`, or `skill_review_expired`). The review becomes `withdrawn`, its approval request closes
 * through the kind's `gone` (`skill_review_withdrawn`, `approval.closed`), so nobody can decide it after; audited
 * `skill.reviewed { outcome: "withdrawn" }` (ids only), framed to her and the deciders. Answers the review's header.
 */
export async function withdrawReview(
  tx: Tx,
  ctx: SkillsCtx,
  input: { actorUserId: string; reviewId: string },
): Promise<SkillReviewView> {
  const { request, review } = await visibleReview(ctx, tx, input.actorUserId, input.reviewId);
  if (review.requestedBy !== input.actorUserId) {
    throw forbidden("Only the person who asked for this review can withdraw it", "skill_not_maintainer");
  }
  refuseUnlessPending(review, request);
  // Lock order: the request, then every `user:` stream this withdrawal appends to (ascending), then the review.
  await lockRequest(tx, request.id);
  const target = await targetOfReview(tx, review);
  const deciders = target ? await reviewDeciders(tx, ctx.perms, target) : [];
  await lockUserStreams(ctx, tx, [review.requestedBy, ...deciders]);
  const marked = await withSkillRequester(tx, review.requestedBy, () =>
    tx.execute(sql`
      update app.skill_reviews set status = 'withdrawn', decided_at = now()
       where id = ${review.id}::uuid and status = 'pending'
       returning id`),
  );
  if (marked.rows.length === 0) throw conflict("This review was already decided", "skill_review_decided");
  await ctx.approvals.closeGone(tx, { ids: [request.id] });
  await ctx.core.audit.record(tx, {
    action: "skill.reviewed",
    resourceType: SKILL_REVIEW_RESOURCE,
    resourceId: review.id,
    metadata: { skillId: review.skillId, reviewId: review.id, outcome: "withdrawn" },
  });
  await frames(ctx, tx, [review.requestedBy, ...deciders], review);
  return reviewHeader(tx, ctx, input.actorUserId, input.reviewId);
}

// ---------------------------------------------------------------- the 14-day expiry (07.27-32)

/**
 * The follow-up of `app.expire_skill_reviews` (the `skill_review.expire` job, in a user-less tenant transaction): the
 * reviews `expiredReviewIds` it just ended, and any expired review whose request a failed earlier run left open (a
 * pending `skill.publish` request past its own expiry), get their request closed through the kind's `gone`
 * (`skill_review_expired`, `approval.closed`); then, for each request this call closed, `skill.reviewed { outcome:
 * "expired" }` (system actor, ids only), the author's `skill.review_decided` ("Your review request for … expired") and
 * the frames. A request already closed is left as it is, so a repeated run tells nobody twice. Answers how many closed.
 */
export async function closeExpiredReviews(
  ctx: SkillsCtx,
  tx: Tx,
  expiredReviewIds: readonly string[],
): Promise<number> {
  const due = [
    eq(approvalRequests.status, "pending"),
    eq(approvalRequests.kind, SKILL_PUBLISH_KIND),
    eq(approvalRequests.resourceType, SKILL_REVIEW_RESOURCE),
  ];
  const whose =
    expiredReviewIds.length > 0
      ? or(
          inArray(approvalRequests.resourceId, [...expiredReviewIds]),
          lte(approvalRequests.expiresAt, sql`now()`),
        )
      : lte(approvalRequests.expiresAt, sql`now()`);
  // Lock order: the requests (ascending), then the streams, then the reviews.
  const requests = await tx
    .select()
    .from(approvalRequests)
    .where(and(...due, whose))
    .orderBy(asc(approvalRequests.id))
    .limit(500)
    .for("update");
  const ended: { request: ApprovalRow; review: SkillReviewRow; target: ReviewTarget | null }[] = [];
  for (const request of requests) {
    const review = await reviewOfRequest(tx, request);
    if (review?.status !== "expired" || review.approvalRequestId !== request.id) continue;
    ended.push({ request, review, target: await targetOfReview(tx, review) });
  }
  if (ended.length === 0) return 0;
  const deciders = new Map<string, string[]>();
  for (const e of ended) {
    deciders.set(e.review.id, e.target ? await reviewDeciders(tx, ctx.perms, e.target) : []);
  }
  await lockUserStreams(ctx, tx, [
    ...ended.map((e) => e.review.requestedBy),
    ...[...deciders.values()].flat(),
  ]);
  let closed = 0;
  for (const { request, review } of ended) {
    if ((await ctx.approvals.closeGone(tx, { ids: [request.id] })).length === 0) continue;
    closed += 1;
    await ctx.core.audit.record(tx, {
      action: "skill.reviewed",
      resourceType: SKILL_REVIEW_RESOURCE,
      resourceId: review.id,
      metadata: { skillId: review.skillId, reviewId: review.id, outcome: "expired" },
    });
    const facts = await reviewFacts(tx, review);
    await tellAuthor(ctx, tx, review, facts?.skill.title ?? "", { reviewOutcome: "expired" });
    await frames(ctx, tx, [review.requestedBy, ...(deciders.get(review.id) ?? [])], review);
  }
  return closed;
}

// ---------------------------------------------------------------- the kind's apply and settled

/**
 * Applies an approved review (the kind's `apply`, in the decision's savepoint, after the engine locked the streams):
 * publish moves the skill to the target scope with the reviewed version stable (owner and versions kept); promote moves
 * the stable pointer to the reviewed version and clears the candidate when it pointed there. A refusal is a result code
 * (the savepoint rolls back). The review is marked approved; audits, the author's notice and the frames follow.
 */
export async function applyReview(
  ctx: SkillsCtx,
  tx: Tx,
  row: ApprovalRow,
  deciderUserId: string,
): Promise<ApplyResult> {
  const review = await reviewOfRequest(tx, row);
  if (!review) return { ok: false, code: "skill_review_gone" };
  if (review.status !== "pending") return { ok: false, code: "skill_review_decided" };
  if (review.growthSuggestionId && !(await ctx.core.growthGuard?.improvements.publication(tx, review, true)))
    return { ok: false, code: "skill_review_stale" };
  const target = await targetOfReview(tx, review);
  if (!target) return { ok: false, code: "skill_review_gone" };
  const selfReviewed = deciderUserId === review.requestedBy;

  const moved = await withSkillRequester(
    tx,
    review.requestedBy,
    async (): Promise<ApplyResult | SkillRow> => {
      const skill = await readSkill(tx, review.skillId, { lock: true });
      if (!skill) return { ok: false, code: "skill_review_gone" };
      if (skill.catalogKey !== null) return { ok: false, code: "skill_catalog_read_only" };
      if (skill.state !== "active") return { ok: false, code: "skill_archived" };
      if (review.kind === "publish") {
        if (skill.scope !== "personal") return { ok: false, code: "skill_invalid" };
        if (await nameTaken(tx, skill, target)) return { ok: false, code: "skill_name_taken" };
        await tx.execute(sql`
        update app.skills
           set scope = ${target.scope}, scope_unit_id = ${target.unit?.id ?? null}::uuid,
               stable_version_id = ${review.versionId}::uuid,
               candidate_version_id = case when candidate_version_id = ${review.versionId}::uuid then null
                                           else candidate_version_id end,
               updated_at = now()
         where id = ${skill.id}::uuid and scope = 'personal'`);
      } else {
        if (skill.scope !== target.scope || (skill.scopeUnitId ?? null) !== (target.unit?.id ?? null)) {
          return { ok: false, code: "skill_review_stale" };
        }
        await tx.execute(sql`
        update app.skills
           set stable_version_id = ${review.versionId}::uuid,
               candidate_version_id = case when candidate_version_id = ${review.versionId}::uuid then null
                                           else candidate_version_id end,
               updated_at = now()
         where id = ${skill.id}::uuid`);
      }
      const marked = await tx.execute(sql`
      update app.skill_reviews
         set status = 'approved', decided_by = ${deciderUserId}::uuid, decided_at = now(),
             self_reviewed = ${selfReviewed}
       where id = ${review.id}::uuid and status = 'pending'
       returning id`);
      if (marked.rows.length === 0) return { ok: false, code: "skill_review_decided" };
      return skill;
    },
  );
  if ("ok" in moved) return moved;
  if (review.growthSuggestionId)
    await ctx.core.growthGuard?.settle(tx, review.growthSuggestionId, row.id, "applied");
  const skill = moved;

  await ctx.core.audit.record(tx, {
    action: "skill.reviewed",
    resourceType: SKILL_REVIEW_RESOURCE,
    resourceId: review.id,
    metadata: { skillId: review.skillId, reviewId: review.id, outcome: "approved", selfReviewed },
  });
  if (review.kind === "promote") {
    await ctx.core.audit.record(tx, {
      action: "skill.promoted",
      resourceType: "skill",
      resourceId: review.skillId,
      metadata: { skillId: review.skillId, versionId: review.versionId },
    });
  }
  if (!selfReviewed) {
    await tellAuthor(ctx, tx, review, skill.title, {
      reviewOutcome: review.kind === "publish" ? "published" : "stable",
      target: targetWords(target),
    });
  }
  await frames(ctx, tx, [review.requestedBy, deciderUserId], review);
  await ctx.core.realtime.appendEvent(tx, `user:${review.requestedBy}`, EventTypes.skillUpdated, {
    skillId: review.skillId,
  });
  return { ok: true };
}

/**
 * After a decision that left the request `denied` (a rejection) or `failed` (an apply refusal through the generic
 * decision route), on the review's current request only: the review is rejected (with the decision note as its reason,
 * ≤ 500), audited `skill.reviewed { outcome: "rejected" }`, its author told unless she decided herself.
 */
export async function settleReview(
  ctx: SkillsCtx,
  tx: Tx,
  row: ApprovalRow,
  deciderUserId: string,
): Promise<void> {
  if (row.status !== "denied" && row.status !== "failed") return;
  const review = await reviewOfRequest(tx, row);
  if (review?.status !== "pending" || review.approvalRequestId !== row.id) return;
  const target = await targetOfReview(tx, review);
  await lockUserStreams(ctx, tx, [
    review.requestedBy,
    deciderUserId,
    ...(target ? await reviewDeciders(tx, ctx.perms, target) : []),
  ]);
  const selfReviewed = deciderUserId === review.requestedBy;
  const reason = row.decisionNote?.trim().slice(0, 500) || null;
  const title = await withSkillRequester(tx, review.requestedBy, async () => {
    const marked = await tx.execute(sql`
      update app.skill_reviews
         set status = 'rejected', decided_by = ${deciderUserId}::uuid, decided_at = now(),
             self_reviewed = ${selfReviewed}, reason = ${reason}
       where id = ${review.id}::uuid and status = 'pending'
       returning id`);
    if (marked.rows.length === 0) return null;
    return (await readSkill(tx, review.skillId))?.title ?? "";
  });
  if (title === null) return;
  if (review.growthSuggestionId)
    await ctx.core.growthGuard?.settle(
      tx,
      review.growthSuggestionId,
      row.id,
      row.status === "denied" ? "declined" : "stale",
    );
  await ctx.core.audit.record(tx, {
    action: "skill.reviewed",
    resourceType: SKILL_REVIEW_RESOURCE,
    resourceId: review.id,
    metadata: {
      skillId: review.skillId,
      reviewId: review.id,
      outcome: "rejected",
      selfReviewed,
      ...(row.status === "failed" && row.resultCode ? { resultCode: row.resultCode } : {}),
    },
  });
  if (!selfReviewed) {
    const names = await memberNames(tx, [deciderUserId]);
    await tellAuthor(
      ctx,
      tx,
      review,
      title,
      { reviewOutcome: "rejected", person: nameOr(names, deciderUserId, "A reviewer") },
      reason,
    );
  }
  await frames(ctx, tx, [review.requestedBy, deciderUserId], review);
}

/** The author's `skill.review_decided` notice (UI-SPEC § 6.5), linking the skill's page. */
async function tellAuthor(
  ctx: SkillsCtx,
  tx: Tx,
  review: SkillReviewRow,
  title: string,
  names: Pick<NoticeTitleNames, "reviewOutcome" | "target" | "person">,
  body: string | null = null,
): Promise<void> {
  const version = await withSkillRequester(tx, review.requestedBy, () =>
    readVersion(tx, { id: review.versionId }),
  );
  await notices(ctx).write(tx, {
    userId: review.requestedBy,
    kind: "skill.review_decided",
    title: composeNoticeTitle("skill.review_decided", {
      ...names,
      title,
      ...(version ? { version: version.semver } : {}),
    }),
    body,
    link: { kind: "skill", skillId: review.skillId },
    dedupeKey: `skill.review_decided:${review.id}`,
  });
}

/** Why a pending request can never be applied again (the kind's `gone`): its review vanished or ended elsewhere. */
export async function reviewGone(tx: Tx, row: ApprovalRow): Promise<string | null> {
  const review = await reviewOfRequest(tx, row);
  if (!review) return "skill_review_gone";
  if (review.status === "expired") return "skill_review_expired";
  if (review.status === "withdrawn") return "skill_review_withdrawn";
  if (review.status !== "pending") return "skill_review_decided";
  return null;
}

// ---------------------------------------------------------------- what people see

/** The review's title, version and target words, read under the requester's lens; null when gone. */
export async function reviewFacts(
  tx: Tx,
  review: SkillReviewRow,
): Promise<{ skill: SkillRow; version: VersionRow; target: ReviewTarget } | null> {
  const read = await withSkillRequester(tx, review.requestedBy, async () => ({
    skill: await readSkill(tx, review.skillId),
    version: await readVersion(tx, { id: review.versionId }),
  }));
  const target = await targetOfReview(tx, review);
  return read.skill && read.version && target ? { skill: read.skill, version: read.version, target } : null;
}

/** The kind's inbox line and view title: "Publish «title» 1.0.0 to Sales" (UI-SPEC § 6.4). */
export async function reviewHeadline(
  tx: Tx,
  review: SkillReviewRow,
): Promise<{ title: string; author: string; target: string } | null> {
  const facts = await reviewFacts(tx, review);
  if (!facts) return null;
  const names = await memberNames(tx, [review.requestedBy]);
  return {
    title: clip(reviewTitle(review, facts.skill.title, facts.version.semver, facts.target), 200),
    author: clip(nameOr(names, review.requestedBy, "A member"), 200),
    target: clip(targetWords(facts.target), 500),
  };
}

/**
 * The review's header (R10) for its requester and the people the approval engine shows it to (anyone else: 404
 * `skill_not_found`): what, where, who asked, when it expires, its decision once decided. No files.
 */
export async function reviewHeader(
  tx: Tx,
  ctx: SkillsCtx,
  viewerUserId: string,
  reviewId: string,
): Promise<SkillReviewView> {
  const { review, mayDecide } = await visibleReview(ctx, tx, viewerUserId, reviewId);
  return headerOf(tx, ctx, review, mayDecide);
}

async function headerOf(
  tx: Tx,
  ctx: SkillsCtx,
  review: SkillReviewRow,
  mayDecide: boolean,
): Promise<SkillReviewView> {
  const facts = await reviewFacts(tx, review);
  if (!facts) throw skillNotFound();
  const decided = (review.status === "approved" || review.status === "rejected") && review.decidedBy !== null;
  const names = await memberNames(tx, [review.requestedBy, ...(review.decidedBy ? [review.decidedBy] : [])]);
  const selfReview =
    review.status === "pending"
      ? await onlyDecider(tx, ctx.perms, facts.target, review.requestedBy)
      : review.selfReviewed;
  return {
    id: review.id,
    skillId: review.skillId,
    title: facts.skill.title,
    name: facts.skill.name,
    version: { seq: facts.version.seq, version: facts.version.semver },
    ...(review.growthSuggestionId && review.status === "pending"
      ? { growthSuggestionId: review.growthSuggestionId }
      : {}),
    kind: review.kind,
    target: {
      kind: review.targetScope,
      ...(facts.target.unit ? { id: facts.target.unit.id, name: facts.target.unit.name } : {}),
    },
    requestedBy: { id: review.requestedBy, name: nameOr(names, review.requestedBy, "A member") },
    createdAt: review.createdAt,
    expiresAt: review.expiresAt,
    status: review.status,
    selfReview,
    mayDecide,
    manifestSha: review.manifestSha256,
    ...(decided && review.decidedBy && review.decidedAt
      ? {
          decision: {
            by: { id: review.decidedBy, name: nameOr(names, review.decidedBy, "A member") },
            at: review.decidedAt,
            outcome: review.status === "approved" ? ("approve" as const) : ("reject" as const),
            selfReviewed: review.selfReviewed,
            ...(review.reason ? { reason: review.reason } : {}),
          },
        }
      : {}),
  };
}

// ---------------------------------------------------------------- the details (07.27-32)

/** Extensions read as scripts wherever they live (UI-SPEC § 6.3: "under `scripts/` or script extensions"). */
const SCRIPT_EXTENSION =
  /\.(?:sh|bash|zsh|fish|ksh|py|pyw|js|mjs|cjs|ts|mts|cts|rb|pl|pm|php|ps1|psm1|bat|cmd|lua|r|swift|go|rs|java|kt|scala|groovy|tcl|awk)$/i;

/** A file under `scripts/` or with a script extension (the review sheet's `isScriptPath`, the same rule). */
export function isReviewScriptPath(path: string): boolean {
  return path.startsWith("scripts/") || SCRIPT_EXTENSION.test(path);
}

/** Files under `scripts/`, then other scripts, then `SKILL.md`, then the rest; alphabetical within each group. */
function reviewFileRank(path: string): number {
  if (path.startsWith("scripts/")) return 0;
  if (SCRIPT_EXTENSION.test(path)) return 1;
  return path === "SKILL.md" ? 2 : 3;
}

/** How many leading bytes of a binary the scan reads (`isExecutableMagic` needs at most 4). */
const MAGIC_BYTES = 16;

/** One file of a pending review's version, as `app.skill_review_files` answers it. */
interface ReviewFileRow {
  path: string;
  kind: "text" | "binary";
  text: string | null;
  object_key: string | null;
  bytes: number;
  sha256: string;
}

/**
 * The reviewed version's files, only through `app.skill_review_files` (SECURITY DEFINER: pending reviews of this
 * organization only), never through the requester's lens (§ 0 rec. 13). Call it only after the approval engine showed
 * the request to the viewer.
 */
async function reviewFiles(tx: Tx, reviewId: string): Promise<ReviewFileRow[]> {
  const res = await tx.execute(sql`
    select path, kind, "text", object_key, bytes, sha256 from app.skill_review_files(${reviewId}::uuid)`);
  return (res.rows as unknown as ReviewFileRow[]).map((r) => ({ ...r, bytes: Number(r.bytes) }));
}

/** Whether the pending review's version holds a script (its paths only). */
async function reviewHasScripts(tx: Tx, reviewId: string): Promise<boolean> {
  const res = await tx.execute(sql`select path from app.skill_review_files(${reviewId}::uuid)`);
  return (res.rows as { path: string }[]).some((r) => isReviewScriptPath(r.path));
}

/**
 * What the scanner reads of each file: the text, or a binary's first bytes from object storage (the only rule on a
 * binary is its executable magic). Without object storage a binary is scanned as empty: every stored version was
 * scanned whole when it was made, and again when its review was requested.
 */
async function scanInput(ctx: SkillsCtx, files: readonly ReviewFileRow[]): Promise<SkillScanFile[]> {
  const out: SkillScanFile[] = [];
  for (const f of files) {
    if (f.kind === "text") {
      out.push({ path: f.path, kind: "text", text: f.text ?? "" });
      continue;
    }
    const head =
      ctx.storage && f.object_key && f.bytes > 0
        ? await ctx.storage.rangeGet(f.object_key, Math.min(MAGIC_BYTES, f.bytes))
        : new Uint8Array();
    out.push({ path: f.path, kind: "binary", bytes: head });
  }
  return out;
}

/** The changes against the skill's stable version (a promote), or everything new (a publish, or no stable yet). */
async function reviewChanges(
  tx: Tx,
  review: SkillReviewRow,
  stableVersionId: string | null,
  files: readonly ReviewFileRow[],
): Promise<NonNullable<SkillReviewView["details"]>["changes"]> {
  const fresh = { base: null, added: files.length, changed: 0, removed: 0 };
  if (review.kind !== "promote" || !stableVersionId || stableVersionId === review.versionId) return fresh;
  // A promoted skill is a team, company or project skill: its stable version is not private (RLS reads it as the
  // viewer); only paths and hashes are read.
  const base = await readVersion(tx, { id: stableVersionId });
  if (!base) return fresh;
  const res = await tx.execute(sql`
    select path, sha256 from app.skill_files where version_id = ${stableVersionId}::uuid`);
  const before = new Map((res.rows as { path: string; sha256: string }[]).map((r) => [r.path, r.sha256]));
  let added = 0;
  let changed = 0;
  for (const f of files) {
    const was = before.get(f.path);
    if (was === undefined) added += 1;
    else if (was !== f.sha256) changed += 1;
  }
  const now = new Set(files.map((f) => f.path));
  const removed = [...before.keys()].filter((p) => !now.has(p)).length;
  return { base: { seq: base.seq, version: base.semver }, added, changed, removed };
}

/**
 * `GET /skill-reviews/:id` (R10; D-27, D-28, U-16): the header and, while the review is pending, the details its
 * requester and the people who may decide it read: every file as source (scripts first, then `SKILL.md`, then the rest
 * alphabetically; text whole, binaries by size), the scan's findings by file and line (codes only, never the matched
 * text: the version is scanned again here), `allowed-tools`, whether it has scripts, and the changes against the
 * scope's stable version. Files come only from `app.skill_review_files`, after the approval engine's visibility rule
 * (anyone else: 404 `skill_not_found`). A decided, withdrawn or expired review answers its header (and decision) only.
 */
export async function skillReviewDetail(
  tx: Tx,
  ctx: SkillsCtx,
  viewerUserId: string,
  reviewId: string,
): Promise<SkillReviewView> {
  const { review, mayDecide } = await visibleReview(ctx, tx, viewerUserId, reviewId);
  const header = await headerOf(tx, ctx, review, mayDecide);
  if (review.status !== "pending") return header;
  const files = await reviewFiles(tx, review.id);
  if (files.length === 0) return header;

  const root = files.find((f) => f.path === "SKILL.md" && f.kind === "text");
  const parsed = root?.text ? parseSkillFrontmatter(root.text) : null;
  const allowedTools = parsed?.ok ? tokenizeAllowedTools(parsed.frontmatter.allowedTools) : [];
  const findings = scanSkillVersion(await scanInput(ctx, files), {
    knownOcwTools: KNOWN_OCW_TOOLS,
    allowedTools,
  });
  const perFile = new Map<string, number>();
  for (const f of findings) perFile.set(f.path, (perFile.get(f.path) ?? 0) + 1);
  const ordered = [...files].sort(
    (a, b) =>
      reviewFileRank(a.path) - reviewFileRank(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
  const skill = await withSkillRequester(tx, review.requestedBy, () => readSkill(tx, review.skillId));
  return {
    ...header,
    details: {
      findings: findings.slice(0, 500),
      allowedTools: allowedTools.filter((tool) => tool.length <= 200).slice(0, 100),
      hasScripts: files.some((f) => isReviewScriptPath(f.path)),
      changes: await reviewChanges(tx, review, skill?.stableVersionId ?? null, files),
      files: ordered.map((f) => ({
        path: f.path,
        kind: f.kind,
        bytes: f.bytes,
        findings: perFile.get(f.path) ?? 0,
        script: isReviewScriptPath(f.path),
        ...(f.kind === "text" ? { text: f.text ?? "" } : {}),
      })),
    },
  };
}
