import {
  canonicalJson,
  isAiWorkLaunchSource,
  type StartFromReview,
  WorkLaunchReview,
  type WorkLaunchReviewRequest,
  type WorkLaunchSource,
  type WorkSession,
  type WorkSessionDraft,
} from "@ocw/contracts";
import { projects, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { resolveAiWorkOrigin } from "../ai-chat";
import { lockWorkCardRoot, postWorkCard, resolveWorkOrigin } from "../chat";
import type { DeviceHub } from "../device";
import { type Promotion, recoverLaunch, sessionAdmission } from "./admission";
import { assertNotSlashCommand } from "./controller";
import { launchLabel, lockLaunchSource } from "./launch-context";
import {
  consumeLaunchReview,
  type LaunchReview,
  loadLaunchReview,
  lockLaunchReservation,
  rejectLaunchReview,
  saveLaunchReview,
} from "./launch-review";
import { lockPromptOperation } from "./prompt-identity";
import type { WorkSessionActor, WorkSessionStartDeps, WorkSessionStartInput } from "./start";

/** Only a private preview crosses this boundary. Reservation, source revision,
 * origin proof, control-plane state and protected inputs stay server-side. */
export async function reviewChatLaunch(
  deps: { core: Core; deviceHub: DeviceHub },
  tx: Tx,
  actor: WorkSessionActor,
  input: WorkLaunchReviewRequest,
) {
  assertNotSlashCommand(input.task, input.runtime);
  const review = await saveLaunchReview(deps, tx, actor, input);
  await deps.core.audit.record(tx, {
    action: "work_launch.review",
    resourceType: "work_launch_review",
    resourceId: review?.reviewId ?? null,
    deviceId: review?.deviceId ?? null,
    result: review ? "success" : "denied",
    metadata: { operationId: input.operationId },
  });
  if (!review) return null;
  const response = WorkLaunchReview.safeParse({
    ...review.ref,
    expiresAt: review.expiresAt,
    source: review.source,
    projectId: review.projectId,
    deviceId: review.deviceId,
    runtime: review.runtime,
    settings: review.settings,
    task: review.task,
    readers: review.readers,
    adminAccess: review.adminAccess,
    requiresHostConsent: review.requiresHostConsent,
    summary: review.summary,
    attribution: review.attribution,
    omitted: review.omitted,
    tainted: review.tainted,
  });
  if (!response.success) throw conflict("Review the destination again.", "launch_unavailable");
  return response.data;
}

function currentPost(core: Core, tx: Tx, source: WorkLaunchSource) {
  return isAiWorkLaunchSource(source)
    ? resolveAiWorkOrigin(core, tx, source, { kind: "post" })
    : resolveWorkOrigin(core, tx, source, { kind: "post" });
}

/** The card is an immutable receipt, never a substitute for today's source
 * and session permissions. Deletion or retirement cannot mint a new notice. */
async function replayChatLaunch(
  deps: WorkSessionStartDeps,
  tx: Tx,
  actor: WorkSessionActor,
  request: StartFromReview,
  source: WorkLaunchSource,
  sessionId: string,
) {
  await currentPost(deps.core, tx, source);
  const existing = await deps.svc.lock(tx, sessionId);
  if (
    !existing ||
    existing.createdBy !== actor.userId ||
    !(await deps.svc.promptPermission(tx, existing, actor.userId, undefined, "work_session.prompt"))
      .allowed ||
    (await sessionAdmission(tx, deps.perms, existing, actor.userId, existing.permissionMode, "review")) !==
      "allowed"
  )
    throw notFound();
  const receipt = await tx.execute(sql`select 1 from app.work_launch_origins o
    join app.work_prompt_operations p on p.organization_id=o.organization_id
      and p.work_session_id=o.work_session_id and p.operation_id=o.operation_id
    where o.work_session_id=${sessionId} and o.review_id=${request.origin.reviewId}
      and o.initiator_id=${actor.userId} and o.operation_id=${request.operationId} and o.retired_at is null
      and p.actor_kind='user' and p.actor_id=o.initiator_id and p.verb='start'`);
  if (receipt.rows.length !== 1) throw notFound();
  const session = await deps.svc.session(tx, sessionId);
  if (!session) throw notFound();
  return { session };
}

export type PreparedChatLaunch = { review: LaunchReview; input: WorkSessionStartInput; createdAt: string };
export async function prepareChatLaunch(
  deps: WorkSessionStartDeps,
  tx: Tx,
  actor: WorkSessionActor,
  request: StartFromReview,
  promotion?: Promotion,
): Promise<PreparedChatLaunch | { session: WorkSession } | { draft: WorkSessionDraft } | null> {
  const { confirmed, ...ref } = request.origin;
  if (!confirmed || request.operationId !== ref.operationId) throw notFound();
  await lockPromptOperation(tx, request.operationId);
  const reserved = await lockLaunchReservation(tx, actor, ref);
  if (!reserved) throw notFound();
  const { source, sessionId, projectId, deviceId, createdAt, state } = reserved;
  const ai = isAiWorkLaunchSource(source);
  if (!promotion) {
    if (state === "consumed") return replayChatLaunch(deps, tx, actor, request, source, sessionId);
    const prior = await recoverLaunch(tx, deps, request);
    if (prior) {
      if (!prior.draft || prior.draft.sessionId !== sessionId || prior.draft.state === "activated")
        throw notFound();
      if (prior.draft.state === "pending") {
        if (state !== "pending") throw notFound();
        await currentPost(deps.core, tx, source);
      }
      return { draft: prior.draft };
    }
  }
  if (state !== "pending") throw notFound();
  // Project before host, and root before the source's shared locks. Otherwise
  // two launches in the same thread could deadlock upgrading a shared lock.
  await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.deviceId, deviceId)))
    .for("update");
  try {
    if (ai) await lockLaunchSource(tx, source.conversationId);
    await lockWorkCardRoot(tx, source);
  } catch (error) {
    if (!(error instanceof HttpError && error.statusCode === 404)) throw error;
    await rejectLaunchReview(tx, actor, ref);
    return null;
  }
  const review = await loadLaunchReview({ core: deps.core, deviceHub: deps.hub }, tx, actor, ref);
  if (!review) return null;
  if (
    promotion &&
    (!review.requiresHostConsent ||
      !promotion.firstPromptId ||
      promotion.sessionId !== sessionId ||
      promotion.createdAt !== createdAt ||
      promotion.operationId !== review.operationId ||
      promotion.expiresAt !== review.expiresAt ||
      canonicalJson(promotion.visibility) !== canonicalJson(review.visibility))
  )
    throw notFound();
  const { model, permissionMode, effort, fastMode, contextWindow } = review.settings;
  if (
    !model ||
    ai !== review.tainted ||
    ai !== (review.summary !== null) ||
    (ai && permissionMode === "fullAccess")
  )
    throw notFound();
  const input: WorkSessionStartInput = {
    operationId: ref.operationId,
    projectId,
    deviceId,
    runtime: review.runtime,
    model,
    permissionMode,
    fastMode,
    ...(effort ? { effort } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    visibility: review.visibility,
    worktree: false,
    ...(ai ? { title: launchLabel, prompt: launchLabel } : { prompt: review.task }),
  };
  return { review, input, createdAt };
}

/** Recheck the authenticated input under the final destination locks, before
 * the reserved row is visible. A later failure rolls back consumption too. */
export async function consumeChatLaunch(
  deps: WorkSessionStartDeps,
  tx: Tx,
  actor: WorkSessionActor,
  review: LaunchReview,
) {
  const result = await consumeLaunchReview({ core: deps.core, deviceHub: deps.hub }, tx, actor, review.ref);
  if (!result || result.sessionId !== review.sessionId) throw notFound();
}

/** Chat binds the reviewed reader ceilings to the session in this transaction. */
export async function bindChatLaunch(core: Core, tx: Tx, review: LaunchReview) {
  const posted = await postWorkCard(core, tx, {
    kind: "launch",
    source: review.source,
    sessionId: review.sessionId,
    reviewId: review.reviewId,
    operationId: review.operationId,
  });
  if (!posted.created) throw notFound();
}
