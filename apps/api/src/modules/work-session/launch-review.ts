import { createHmac, hkdfSync, randomUUID } from "node:crypto";
import { canonicalJson, Id, WorkLaunchReviewRef as refSchema, WorkLaunchDraft } from "@ocw/contracts";
import { workLaunchReviews as reviews, type Tx, tenantOf, withSavepoint } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import { decodeKey } from "../../config/env";
import { open, safeEqual, seal } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import { reviewLaunchAudience } from "./launch-audience";
import { lockPromptOperation, promptSource } from "./prompt-identity";
import type { WorkSessionActor } from "./start";

type Deps = Parameters<typeof reviewLaunchAudience>[0];
type Audience = Awaited<ReturnType<typeof reviewLaunchAudience>>;
type Row = typeof reviews.$inferSelect;
type Reservation = Pick<
  Row,
  "id" | "sessionId" | "organizationId" | "requesterId" | "operationId" | "revision" | "expiresAt"
>;
// An explicit edit carries its predecessor inside the authenticated ciphertext.
// The same parser accepts previously sealed plain drafts.
const PrivateInput = WorkLaunchDraft.safeExtend({ previousReview: refSchema.optional() });
export type LaunchReviewRef = z.infer<typeof refSchema>;

function requester(tx: Tx, actor: WorkSessionActor) {
  const tenant = tenantOf(tx);
  if (
    !tenant.userId ||
    tenant.organizationId !== actor.organizationId ||
    tenant.userId !== actor.userId ||
    (actor.clientKind && tenant.clientKind && actor.clientKind !== tenant.clientKind)
  )
    return null;
  const kind = actor.clientKind ?? tenant.clientKind;
  if (kind !== "desktop" && kind !== "web" && kind !== "mobile") return null;
  if (
    actor.verifiedOriginDeviceId != null &&
    (kind !== "desktop" || !Id.safeParse(actor.verifiedOriginDeviceId).success)
  )
    return null;
  const source = promptSource(tx, actor);
  return { clientKind: kind, originSource: source.originSource, originDeviceId: source.originDeviceId };
}
type Source = NonNullable<ReturnType<typeof requester>>;
async function currentOrigin(tx: Tx, source: Source) {
  if (!source.originDeviceId) return true;
  const { organizationId, userId } = tenantOf(tx);
  return (
    (
      await tx.execute(sql`select 1 from app.devices where organization_id=${organizationId}
  and id=${source.originDeviceId} and owner_user_id=${userId} and identity_state='bound'
  and revoked_at is null for share`)
    ).rows.length === 1
  );
}

function reservation(r: Reservation) {
  return {
    organizationId: r.organizationId,
    requesterId: r.requesterId,
    operationId: r.operationId,
    id: r.id,
    sessionId: r.sessionId,
    revision: r.revision,
    expiresAt: new Date(r.expiresAt).toISOString(),
  };
}
function digest(
  { core }: Deps,
  r: Reservation,
  source: Source,
  review: Audience,
  previousReview?: LaunchReviewRef,
) {
  return createHmac("sha256", core.env.OCW_ENCRYPTION_KEY)
    .update(
      canonicalJson({
        scope: "ocw.work-launch-review.v1",
        ...reservation(r),
        ...source,
        audience: review.fingerprint,
        ...(previousReview ? { previousReview } : {}),
      }),
    )
    .digest("hex");
}

function protect<T>(
  { core }: Deps,
  r: Reservation & { fingerprint: string },
  use: (key: Buffer, scope: string) => T,
): T {
  const master = decodeKey(core.env.OCW_ENCRYPTION_KEY);
  if (!master) throw new Error("Invalid launch review configuration");
  const key = Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), "ocw.work-launch-input.v1", 32));
  master.fill(0);
  try {
    return use(key, canonicalJson({ ...reservation(r), fingerprint: r.fingerprint }));
  } finally {
    key.fill(0);
  }
}

function audienceFields(a: Audience) {
  return {
    sourceKind: a.source.kind,
    conversationId: a.source.conversationId,
    threadRootId: a.source.kind === "thread" ? a.source.threadRootId : null,
    sourceRevision: a.sourceRevision,
    projectId: a.projectId,
    deviceId: a.deviceId,
    hostGeneration: a.hostGeneration,
    runtime: a.runtime,
    settings: a.settings,
    readers: a.readers.map(({ userId, template, sourceAccess, permissions }) => ({
      userId,
      template,
      sourceAccess,
      permissions,
    })),
  };
}

async function authorized(deps: Deps, tx: Tx, input: WorkLaunchDraft) {
  try {
    return await reviewLaunchAudience(deps, tx, input);
  } catch (error) {
    if (error instanceof HttpError && [400, 403, 404, 409, 410].includes(error.statusCode)) return null;
    throw error;
  }
}

function privateReview(audience: Audience, r: Row, source: Source) {
  const ref = {
    reviewId: r.id,
    operationId: r.operationId,
    revision: r.revision,
    fingerprint: r.fingerprint,
  };
  return {
    ...audience,
    ...ref,
    ...source,
    ref,
    sessionId: r.sessionId,
    createdAt: new Date(r.createdAt).toISOString(),
    expiresAt: new Date(r.expiresAt).toISOString(),
  };
}
export type LaunchReview = ReturnType<typeof privateReview>;

/** Keep the operation key after closing a review. The database clears its protected content. */
export async function expireLaunchReviews(tx: Tx) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) {
    const { rows } = await tx.execute<{ count: number }>(
      sql`select app.expire_work_launch_reviews() as count`,
    );
    return rows[0]!.count;
  }
  const closed = await tx
    .update(reviews)
    .set({ state: "expired" })
    .where(
      and(
        eq(reviews.organizationId, organizationId),
        eq(reviews.requesterId, userId),
        eq(reviews.state, "pending"),
        sql`${reviews.expiresAt}<=clock_timestamp()`,
      ),
    )
    .returning({ id: reviews.id });
  return closed.length;
}

async function close(tx: Tx, r: Row, outcome: "consumed" | "rejected") {
  const [result] = await tx
    .update(reviews)
    .set({ state: sql`case when expires_at<=clock_timestamp() then 'expired' else ${outcome}::text end` })
    .where(
      and(eq(reviews.organizationId, r.organizationId), eq(reviews.id, r.id), eq(reviews.state, "pending")),
    )
    .returning({ state: reviews.state });
  return result?.state === outcome;
}

async function current(tx: Tx, r: Row) {
  return (
    (
      await tx.execute(sql`select 1 from app.work_launch_reviews where id=${r.id}
   and organization_id=${r.organizationId} and state='pending' and expires_at>clock_timestamp()`)
    ).rows.length === 1
  );
}

function byOperation(actor: WorkSessionActor, operationId: string) {
  return and(
    eq(reviews.organizationId, actor.organizationId),
    eq(reviews.requesterId, actor.userId),
    eq(reviews.operationId, operationId),
  );
}

function matches(row: Row, source: Source) {
  return (
    row.clientKind === source.clientKind &&
    row.originSource === source.originSource &&
    row.originDeviceId === source.originDeviceId
  );
}

async function locked(tx: Tx, actor: WorkSessionActor, raw: unknown, states: Row["state"][] = ["pending"]) {
  const parsed = refSchema.safeParse(raw),
    source = requester(tx, actor);
  if (!parsed.success || !source) return null;
  const ref = parsed.data;
  const [row] = await tx.select().from(reviews).where(byOperation(actor, ref.operationId)).for("update");
  if (
    !row ||
    !states.includes(row.state) ||
    !matches(row, source) ||
    row.id !== ref.reviewId ||
    row.revision !== ref.revision ||
    !safeEqual(row.fingerprint, ref.fingerprint)
  )
    return null;
  return { row, source };
}

/** All functions run under the original requester's tenant in the caller's transaction.
 * Review and expiry timestamps come from the database. No receipt extends the deadline. */
export async function saveLaunchReview(
  deps: Deps,
  tx: Tx,
  actor: WorkSessionActor,
  raw: unknown,
  admissionExpiresAt?: string,
): Promise<LaunchReview | null> {
  const source = requester(tx, actor);
  const parsed = PrivateInput.safeParse(raw);
  const deadline = admissionExpiresAt === undefined ? null : Date.parse(admissionExpiresAt);
  if (
    !source ||
    !parsed.success ||
    (deadline !== null && !Number.isFinite(deadline)) ||
    !(await currentOrigin(tx, source))
  )
    return null;
  const { previousReview, ...input } = parsed.data;
  await lockPromptOperation(tx, input.operationId);
  // Replaying a review is valid, but a completed human operation or an
  // unrelated draft cannot be adopted by creating a review after the fact.
  const used = await tx.execute(sql`select 1 from app.work_prompt_operations
    where organization_id=${actor.organizationId} and user_id=${actor.userId}
      and actor_kind='user' and actor_id=${actor.userId} and operation_id=${input.operationId}
    union all select 1 from app.work_session_admissions a
    where a.organization_id=${actor.organizationId} and a.requester_id=${actor.userId}
      and a.operation_id=${input.operationId} and not exists(
        select 1 from app.work_launch_reviews r where r.organization_id=a.organization_id
          and r.requester_id=a.requester_id and r.operation_id=a.operation_id
          and r.session_id=a.session_id and a.state='pending')`);
  if (used.rows.length) return null;
  if (!previousReview) return persist(deps, tx, actor, source, input, deadline);
  if (input.operationId === previousReview.operationId) return null;
  const previous = await locked(tx, actor, previousReview, ["pending", "rejected"]);
  if (!previous) return null;
  const old = previous.row;
  if (old.state === "rejected") {
    // Only the winning operation can recover from a lost reply. A refusal
    // without that exact successor can never open a new review.
    const [winner] = await tx
      .select()
      .from(reviews)
      .where(and(byOperation(actor, input.operationId), eq(reviews.state, "pending")))
      .for("update");
    if (!winner || !matches(winner, source) || (deadline !== null && Date.parse(winner.expiresAt) > deadline))
      return null;
    const live = await authorized(deps, tx, input);
    if (!live || !safeEqual(digest(deps, winner, source, live, previousReview), winner.fingerprint))
      return null;
    return recheck(deps, tx, winner, source, false);
  }

  const prior = await recheck(deps, tx, old, source, false);
  if (!prior || canonicalJson(prior.source) !== canonicalJson(input.source)) return null;
  const end = Math.min(Date.parse(old.expiresAt), deadline ?? Infinity);
  // Do not close a usable predecessor if validation or insertion fails.
  return withSavepoint(
    tx,
    async (sp) => {
      const next = await persist(deps, sp, actor, source, input, end, previousReview);
      if (!next || !(await close(sp, old, "rejected"))) return null;
      return next;
    },
    (result) => result !== null,
  );
}

async function persist(
  deps: Deps,
  tx: Tx,
  actor: WorkSessionActor,
  source: Source,
  input: WorkLaunchDraft,
  deadline: number | null,
  previousReview?: LaunchReviewRef,
): Promise<LaunchReview | null> {
  const { rows } = await tx.execute<{ now: string }>(sql`select clock_timestamp()::text as now`);
  const now = Date.parse(rows[0]!.now);
  if (deadline !== null && deadline <= now) return null;
  const expiresAt = new Date(Math.min(now + 600_000, deadline ?? Infinity)).toISOString();
  const review = await authorized(deps, tx, input);
  if (!review) return null;
  const r = {
    id: randomUUID(),
    sessionId: randomUUID(),
    organizationId: actor.organizationId,
    requesterId: actor.userId,
    operationId: input.operationId,
    revision: 1,
    expiresAt,
  };
  const fingerprint = digest(deps, r, source, review, previousReview);
  const sealed = protect(deps, { ...r, fingerprint }, (key, scope) =>
    seal(
      key,
      JSON.stringify({
        ...input,
        ...(review.summary === null ? {} : { summary: review.summary }),
        ...(previousReview ? { previousReview } : {}),
      }),
      scope,
    ),
  );
  const a = audienceFields(review);
  // Only these columns are writable by the application. SQL owns the initial
  // state, revision, creation time and every subsequent transition.
  const inserted = await tx.execute(sql`insert into app.work_launch_reviews(
   organization_id,id,operation_id,requester_id,session_id,source_kind,conversation_id,
   thread_root_id,project_id,device_id,host_generation,runtime,settings,source_revision,
   fingerprint,readers,protected_input,client_kind,origin_source,origin_device_id,expires_at)
 select ${r.organizationId},${r.id},${r.operationId},${r.requesterId},${r.sessionId},${a.sourceKind},${a.conversationId},
   ${a.threadRootId},${a.projectId},${a.deviceId},${a.hostGeneration},${a.runtime},${JSON.stringify(a.settings)}::jsonb,${a.sourceRevision},
   ${fingerprint},${JSON.stringify(a.readers)}::jsonb,${JSON.stringify(sealed)}::jsonb,${source.clientKind},
   ${source.originSource},${source.originDeviceId},${expiresAt}::timestamptz
 where ${expiresAt}::timestamptz>clock_timestamp()
 on conflict (organization_id,requester_id,operation_id) do nothing returning id`);
  if (previousReview && !inserted.rows.length) return null;
  const [row] = await tx.select().from(reviews).where(byOperation(actor, r.operationId)).for("update");
  if (row?.state !== "pending" || !matches(row, source)) return null;
  if (deadline !== null && Date.parse(row.expiresAt) > deadline) return null;
  if (!inserted.rows.length) {
    // A concurrent save may have waited on another replica. Re-resolve the
    // stored input after that lock before replaying a matching operation.
    if (!safeEqual(digest(deps, row, source, review), row.fingerprint)) return null;
    return recheck(deps, tx, row, source, false);
  }
  if (!(await current(tx, row))) {
    await close(tx, row, "rejected");
    return null;
  }
  return privateReview(review, row, source);
}

async function recheck(deps: Deps, tx: Tx, row: Row, source: Source, consume: boolean) {
  const reject = async () => {
    await close(tx, row, "rejected");
    return null;
  };
  if (!row.protectedInput || !(await current(tx, row)) || !(await currentOrigin(tx, source))) return reject();
  const draft = protect(deps, row, (key, scope) => {
    try {
      return PrivateInput.parse(JSON.parse(open(key, row.protectedInput!, scope)));
    } catch {
      return null;
    }
  });
  if (!draft) return reject();
  const { previousReview, ...input } = draft;
  const review = await authorized(deps, tx, input);
  if (!review || !safeEqual(digest(deps, row, source, review, previousReview), row.fingerprint))
    return reject();
  const expected = audienceFields(review);
  for (const field of Object.keys(expected) as (keyof typeof expected)[]) {
    if (canonicalJson(expected[field]) !== canonicalJson(row[field])) return reject();
  }
  if (consume) {
    if (!(await close(tx, row, "consumed"))) return null;
  } else if (!(await current(tx, row))) return reject();
  return privateReview(review, row, source);
}

/** Check the exact requester, client and immutable operation before inspecting
 * a reservation. Consumed reviews can only identify an existing launch. */
export async function lockLaunchReservation(tx: Tx, actor: WorkSessionActor, ref: LaunchReviewRef) {
  const target = await locked(tx, actor, ref, ["pending", "consumed", "expired", "rejected"]);
  if (!target || !(await currentOrigin(tx, target.source))) return null;
  const { state, sessionId, projectId, deviceId, createdAt, sourceKind, conversationId, threadRootId } =
    target.row;
  const source =
    sourceKind === "thread"
      ? { kind: sourceKind, conversationId, threadRootId: threadRootId! }
      : { kind: sourceKind, conversationId };
  return { state, sessionId, projectId, deviceId, createdAt, source };
}

export async function loadLaunchReview(deps: Deps, tx: Tx, actor: WorkSessionActor, ref: unknown) {
  const target = await locked(tx, actor, ref);
  return target ? recheck(deps, tx, target.row, target.source, false) : null;
}

/** The caller confirms consent and admission, then creates the reserved session, prompt
 * and Chat notice before committing. A thrown activation error rolls everything back. */
export async function consumeLaunchReview(deps: Deps, tx: Tx, actor: WorkSessionActor, ref: unknown) {
  const target = await locked(tx, actor, ref);
  return target ? recheck(deps, tx, target.row, target.source, true) : null;
}

export async function rejectLaunchReview(tx: Tx, actor: WorkSessionActor, ref: unknown) {
  const target = await locked(tx, actor, ref);
  return target ? close(tx, target.row, "rejected") : false;
}

/** Match a terminal admission under the stored requester. A stale callback
 * cannot close another review or reverse an already consumed launch. */
export async function closeAdmissionReview(tx: Tx, sessionId: string) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) return;
  await tx.execute(sql`update app.work_launch_reviews r set state=case
      when r.expires_at<=clock_timestamp() then 'expired' else 'rejected' end
    where r.organization_id=${organizationId} and r.requester_id=${userId}
      and r.session_id=${sessionId} and r.state='pending' and exists (
        select 1 from app.work_session_admissions a where a.organization_id=r.organization_id
          and a.session_id=r.session_id and a.requester_id=r.requester_id and a.operation_id=r.operation_id
          and a.state in ('rejected','expired','withdrawn','failed'))`);
}
