import type { PromptReferencePayload, RuntimeId, WorkLearningInput, WorkPrompt } from "@ocw/contracts";
import { type Tx, workPrompts } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import { noAccountSentence } from "../account-pool";
import { sessionAdmission } from "./admission";
import { continueNow, waitingState } from "./continuity";
import { promptOperation, recordPromptTransition, transitionIdentity } from "./prompt-identity";
import { mayJump, othersWaiting, publishQueue, queueDenied, reserveNext } from "./queue-order";
import { pendingConversion } from "./scratch";
import type { SessionRow, WorkSessionService } from "./service";
import { assertSkillsReady } from "./skills-refresh";
import {
  isSessionCommand,
  joinConversation,
  queueWorkPrompt,
  SLASH_COMMAND_MESSAGE,
  type WorkSessionActor,
  type WorkSessionStartDeps,
} from "./start";
import { type ExpectedTurn, expectedTurn, runtimeSteers, steerQueuedPrompt } from "./steer";

/**
 * Phase 07.16 (PD-13, PD-23): the bodies people and bots share. `POST /work-sessions/:id/prompts` (and the slash
 * passthrough of `/commands`) and `POST /work-sessions/:id/archive` call these, and so do the bot's Work Zone routes,
 * so a bot's prompt or stop runs exactly the checks a person's does (no copy). The caller has locked the session row
 * and asserted the right (`work_session.prompt` / `work_session.archive`, or the bot's own-session rule).
 */

export interface WorkSessionControllerDeps {
  core: Pick<Core, "audit">;
  svc: WorkSessionService;
  startDeps: WorkSessionStartDeps;
}

export interface SubmitWorkPromptOptions {
  operationId?: string;
  requestedMode?: "queue";
  control?: ExpectedTurn & { requestedMode: "steer" | "interrupt" };
  learningInput?: WorkLearningInput;
  attachmentIds?: readonly string[];
  /** Already authenticated and resolved against this checkout, never taken from a request body. */
  hostFileRefs?: Pick<PromptReferencePayload, "checkoutGeneration" | "hostFileRefs">;
  hostFileProof?: string;
  /** 07.16 D-06: the bot that wrote the prompt in its sponsor's (`actor`'s) name; the arbiter applies its caps. */
  authorAgentId?: string;
  /** ADR-0129: the bot that proposed the prompt its author approved. The author stays the person. */
  proposedByAgentId?: string;
  /** ADR-0158: the session whose agent wrote the text (a parent's task, a child's answer). The author stays the person. */
  sourceSessionId?: string;
  /** 07.16 D-08: the prompt was written after outside content was read. */
  tainted?: boolean;
}

/**
 * D-13: a prompt body that starts with a settings or refused slash command never enters the queue; it must go
 * through `POST /work-sessions/:id/commands`. Passthrough commands and slashes later in the text are prompts.
 */
export function assertNotSlashCommand(body: string, runtime: RuntimeId): void {
  if (isSessionCommand(body, runtime)) throw new HttpError(400, "slash_command", SLASH_COMMAND_MESSAGE);
}

/**
 * Queue a prompt from `actor` and dispatch it (or restart a finished session). Call with the session LOCKED and the
 * right to prompt it decided. Archived → 409 `session_archived`; a session waiting for its device to ack its skills
 * bundle → 409 `skills_pending` (07.27-31); a slash command → 400 `slash_command`; then the actor
 * joins the conversation and the prompt is queued with its attachments decided (ADR-0045: inline images, files into
 * the working tree, or the file's refusal).
 */
export async function submitWorkPrompt(
  tx: Tx,
  deps: WorkSessionControllerDeps,
  actor: WorkSessionActor,
  s: SessionRow,
  body: string,
  opts: SubmitWorkPromptOptions = {},
): Promise<WorkPrompt> {
  const { svc, startDeps } = deps;
  const attachmentIds = opts.attachmentIds ?? [];
  if (
    opts.hostFileRefs &&
    (!opts.hostFileProof ||
      opts.control ||
      opts.authorAgentId ||
      s.startedByAgentId ||
      s.folderPreparationId ||
      !opts.operationId ||
      body.trimStart().startsWith("/") ||
      !["running", "waiting_approval", "idle"].includes(s.status))
  )
    throw conflict("A selected file is unavailable.", "file_unavailable");
  await svc.folderGeneration(tx, s, actor.userId);
  if (s.folderPreparationId && (opts.authorAgentId || attachmentIds.length))
    throw conflict("Use the folder workflow to transfer files.", "folder_private");
  if (s.status === "archived") throw conflict("This session is archived", "session_archived");
  if (await pendingConversion(tx, s.id)) throw conflict("The folder is being moved.", "session_busy");
  // 07.27-31 (D-47): no prompt while the device has not acked the session's skills bundle (409 `skills_pending`).
  assertSkillsReady(s);
  assertNotSlashCommand(body, s.runtime);
  if ((await sessionAdmission(tx, startDeps.perms, s, actor.userId)) !== "allowed")
    throw conflict("The host must authorize this session.", "host_admission_required");

  const authorize = async (
    action: "work_session.prompt" | "work_session.queue" | "work_session.reorder_queue",
    queuedPrompt?: "own",
  ) => {
    const result = await svc.promptPermission(tx, s, actor.userId, opts.authorAgentId, action, queuedPrompt);
    if (!result.allowed)
      throw queueDenied(result.denial ?? { permission: action, layer: "role", reason: "missing_permission" });
  };
  const { operation, prior } = await promptOperation(tx, startDeps.core, actor, {
    verb: opts.control?.requestedMode ?? "submit",
    targetId: s.id,
    operationId: opts.operationId,
    authorAgentId: opts.authorAgentId,
    payload: {
      body,
      attachmentIds,
      ...(opts.hostFileRefs ? { hostFileRefs: opts.hostFileRefs } : {}),
      requestedMode: opts.requestedMode ?? null,
      ...(opts.control ?? {}),
      learningInput: opts.learningInput ?? null,
      tainted: opts.tainted === true,
      ...(opts.sourceSessionId ? { sourceSessionId: opts.sourceSessionId } : {}),
    },
  });
  if (prior) {
    const [prompt] = await tx
      .select()
      .from(workPrompts)
      .where(
        and(
          eq(workPrompts.organizationId, actor.organizationId),
          eq(workPrompts.workSessionId, s.id),
          eq(workPrompts.id, prior.promptId),
          eq(workPrompts.authorUserId, actor.userId),
          eq(workPrompts.operationId, operation.operationId),
        ),
      );
    if (!prompt || prompt.authorAgentId !== (opts.authorAgentId ?? null)) throw notFound("Prompt not found");
    const original = await svc.promptAction(tx, s, prompt);
    await authorize(original);
    if (opts.control && original === "work_session.queue")
      await authorize(
        "work_session.reorder_queue",
        opts.control.requestedMode === "steer" ? "own" : undefined,
      );
    const current = (await svc.prompts(tx, s.id)).find((row) => row.id === prompt.id);
    if (!current) throw notFound("Prompt not found");
    return current;
  }
  const target = opts.control;
  const into = target ? await expectedTurn(tx, s, target) : null;
  const interrupt = target?.requestedMode === "interrupt";
  const fallback = target?.requestedMode === "steer" && !(await runtimeSteers(tx, s));
  if (target && into) {
    if (
      opts.authorAgentId ||
      attachmentIds.length ||
      !into.permissionMode ||
      !(await svc.controllerAllowed(
        tx,
        s,
        actor.userId,
        interrupt ? "work_session.interrupt" : "work_session.steer",
        into.permissionMode,
      )) ||
      !(await svc.authorTurn(tx, s, into, into.permissionMode)).ok
    )
      throw conflict("The running turn cannot accept this instruction.", "author_not_allowed");
    if (fallback || interrupt) {
      await authorize("work_session.queue");
      // A steer the runtime cannot take runs next instead: their own message, ahead of nobody else's (ADR-0176).
      await authorize("work_session.reorder_queue", fallback ? "own" : undefined);
      if (fallback && !(await mayJump(tx, svc, s, actor.userId))) throw othersWaiting();
    }
  }
  const waiting = target
    ? fallback || interrupt
    : opts.requestedMode === "queue" || !(await svc.readyForTurn(tx, s, true));
  // QUEUE independently requires PROMPT. A bot and its sponsor each need the exact action.
  await authorize(waiting ? "work_session.queue" : "work_session.prompt");
  // This message would start the session again. Ask what that start asks (`restart`), or it would wait for ever.
  if (
    (s.status === "failed" || s.status === "completed") &&
    (await sessionAdmission(tx, startDeps.perms, s, s.createdBy, s.permissionMode, true)) !== "allowed"
  )
    throw forbidden(
      "This session cannot start again. The person who created it can no longer use its computer or project.",
      "host_admission_required",
    );
  // ADR-0045 (supersedes 06.1's `images_not_supported` at submit): an image the model cannot read is copied into the
  // working tree like any other file; `queueWorkPrompt` decides every attachment (`decidePromptAttachments`).
  await joinConversation(tx, actor, s);
  const p = await queueWorkPrompt(tx, startDeps, actor, s, body, attachmentIds, {
    operation,
    submission: waiting ? "queue" : "immediate",
    ...(target ? { controlled: target.requestedMode } : {}),
    ...(opts.learningInput ? { learningInput: opts.learningInput } : {}),
    ...(opts.hostFileRefs ? { hostFileRefs: opts.hostFileRefs } : {}),
    ...(opts.authorAgentId ? { authorAgentId: opts.authorAgentId } : {}),
    ...(opts.proposedByAgentId ? { proposedByAgentId: opts.proposedByAgentId } : {}),
    ...(opts.sourceSessionId ? { sourceSessionId: opts.sourceSessionId } : {}),
    ...(opts.tainted ? { tainted: true } : {}),
  });
  if (target && into) {
    if (!fallback && !interrupt)
      return steerQueuedPrompt(
        tx,
        { svc, hub: startDeps.hub, audit: deps.core.audit },
        s,
        p.id,
        actor.userId,
        target,
      );
    if (!into.permissionMode || !(await svc.authorTurn(tx, s, p, into.permissionMode)).ok)
      throw conflict("The author no longer has access to this turn.", "author_not_allowed");
    await reserveNext(tx, deps, s, p);
    if (interrupt) await svc.interrupt(tx, s, actor.userId, target, p);
    else
      await deps.core.audit.record(tx, {
        action: "work_prompt.steer_fallback",
        resourceType: "work_prompt",
        resourceId: p.id,
        sessionId: s.id,
        deviceId: s.deviceId,
        metadata: {
          ...transitionIdentity(p),
          reason: "steer_unsupported",
          intoPromptId: into.id,
          targetAttemptId: target.expectedAttemptId,
        },
      });
    await svc.emitSession(tx, s.id);
    return (await svc.prompts(tx, s.id)).find((row) => row.id === p.id)!;
  }
  if (s.status === "failed" || s.status === "completed") await svc.restart(tx, s, "reopen");
  else {
    // ADR-0178: a person's message also continues a turn that waits; it does not sit out the time to the next attempt.
    if (waiting && !opts.authorAgentId) await continueNow(tx, s);
    await svc.tryDispatch(tx, s, waiting ? undefined : p.id, opts.hostFileProof);
  }
  await svc.emitSession(tx, s.id);
  const result = (await svc.prompts(tx, s.id)).find((x) => x.id === p.id)!;
  // A skills refresh or an account change may have made an immediate turn wait.
  // Refuse and roll back every effect if the author cannot leave it in the queue.
  // ADR-0178: its process is being replaced with a new credential; the turn is decided and starts by itself.
  if (!waiting && result.status === "queued" && !s.relaunch) {
    const held = await waitingState(tx, s.id);
    const may = await svc.promptPermission(tx, s, actor.userId, opts.authorAgentId, "work_session.queue");
    if (held && !may.allowed)
      throw conflict(noAccountSentence(held.until ? new Date(held.until) : null), "no_account");
    await authorize("work_session.queue");
  }
  return result;
}

/**
 * Archive the LOCKED session (the right decided by the caller): queued prompts cancelled, the device told to stop,
 * `work_session.archived` audited (with `byAgentId` only when a bot ended its own session), the status set. Archiving
 * an archived session does nothing.
 */
export async function archiveWorkSession(
  tx: Tx,
  deps: WorkSessionControllerDeps,
  s: SessionRow,
  opts: { byAgentId?: string; automatic?: never } | { automatic: true; byAgentId?: never } = {},
): Promise<void> {
  const { core, svc, startDeps } = deps;
  if (s.status === "archived") return;
  if (await pendingConversion(tx, s.id)) throw conflict("The folder is being moved.", "session_busy");
  const cancelled = await tx
    .update(workPrompts)
    .set({ status: "cancelled", runNext: false, completedAt: sql`now()` })
    .where(and(eq(workPrompts.workSessionId, s.id), eq(workPrompts.status, "queued")))
    .returning();
  for (const p of cancelled)
    await recordPromptTransition(tx, core.audit, p, s.deviceId, {
      action: "cancelled",
      cause: "archive",
      byAgentId: opts.byAgentId,
    });
  await publishQueue(tx, svc, s, cancelled);
  if (!s.folderPreparationId)
    await startDeps.hub.enqueue(tx, {
      deviceId: s.deviceId,
      workSessionId: s.id,
      kind: "session.stop",
      payload: {},
    });
  await core.audit.record(tx, {
    action: "work_session.archived",
    ...(opts.automatic
      ? {
          actorKind: "system" as const,
          actorId: null,
          userId: s.createdBy,
          agentId: s.startedByAgentId,
          metadata: { reason: "completed_age" },
        }
      : {}),
    resourceType: "work_session",
    resourceId: s.id,
    sessionId: s.id,
    deviceId: s.deviceId,
    ...(opts.byAgentId ? { agentId: opts.byAgentId, metadata: { byAgentId: opts.byAgentId } } : {}),
  });
  await svc.setStatus(tx, s, "archived");
}
