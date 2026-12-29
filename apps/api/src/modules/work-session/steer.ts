import { randomUUID } from "node:crypto";
import {
  CancelPromptRequest,
  STEER_REFUSAL_TEXT,
  type SteerRefusal,
  steerSupported,
  WorkPrompt,
} from "@ocw/contracts";
import { devices, type Tx, workPrompts } from "@ocw/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { attachmentRowsForWorkPrompt } from "../artifact";
import type { AuditService } from "../audit";
import type { DeviceHub } from "../device";
import { dispatchText } from "./continuity";
import { excludedPromptOrigin } from "./growth-feedback";
import { attempt, lockPromptOperation, promptOperation, recordPromptOperation } from "./prompt-identity";
import { publishQueue, refreshRequired, stale } from "./queue-order";
import type { SessionRow, WorkSessionService } from "./service";
import { IN_FLIGHT } from "./states";

/**
 * Steering a queued Work Zone prompt into the running turn (Phase 07.13.1.1.4, D-01 … D-03, ADR-0051). A person moves
 * one queued prompt into the turn the session's device is running now, instead of waiting for it to end: the prompt
 * goes out at once as a `prompt` command with `delivery: "steer"`, and the device joins it to that turn (confirmed by
 * `prompt.steered`, stored only by `WorkSessionService.joinSteer`) or runs it as the next turn when it cannot.
 *
 * The controller needs PROMPT and STEER under the lock. Independently the queued author's
 * instruction is decided as its own turn
 * would be (`WorkSessionService.authorTurn`: its author's live access and cap, a bot's layer and taint), so a steer never
 * runs above what the arbiter would have let it run at. A refusal answers 409 with one fixed sentence and writes
 * nothing: the prompt stays queued and is decided again at its own turn exactly as before.
 */

const PromptParams = z.object({ id: z.uuid(), pid: z.uuid() });

export interface SteerRouteDeps {
  svc: WorkSessionService;
  hub: Pick<DeviceHub, "enqueue">;
  lockedFor(
    req: FastifyRequest,
    tx: Tx,
    id: string,
    permission: readonly ["work_session.prompt", "work_session.steer"],
    promptId: string,
  ): Promise<SessionRow>;
}

/** D-01: `POST /work-sessions/:id/prompts/:pid/steer` → 200 with the steered prompt; 409 `SteerRefusal` otherwise. */
export function registerSteerRoutes(app: App, core: Core, deps: SteerRouteDeps): void {
  const { svc, hub, lockedFor } = deps;
  const tags = ["work-session"];
  const user = { config: { authz: "user" as const }, preHandler: core.identity.requireUser };
  app.post(
    "/work-sessions/:id/prompts/:pid/steer",
    { ...user, schema: { tags, params: PromptParams, response: { 200: WorkPrompt } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const parsed = CancelPromptRequest.partial().safeParse(req.body === undefined ? {} : req.body);
        if (!parsed.success) throw badRequest("Supply the operation ID and both versions.");
        const { operationId, expectedVersion, expectedQueueRevision } = parsed.data;
        if (operationId) await lockPromptOperation(tx, operationId);
        const id = req.params.pid.toLowerCase();
        const s = await lockedFor(req, tx, req.params.id, ["work_session.prompt", "work_session.steer"], id);
        const actor = authOf(req);
        const key =
          operationId && expectedVersion && expectedQueueRevision
            ? await promptOperation(tx, core, actor, {
                verb: "steer",
                targetId: id,
                operationId,
                payload: { sessionId: s.id, expectedVersion, expectedQueueRevision },
              })
            : undefined;
        if (key?.prior) {
          if (key.prior.workSessionId !== s.id || key.prior.promptId !== id)
            throw notFound("Prompt not found");
          const row = (await svc.prompts(tx, s.id)).find((p) => p.id === id);
          if (!row) throw notFound("Prompt not found");
          return row;
        }
        const prompt = await steerQueuedPrompt(
          tx,
          { svc, hub, audit: core.audit },
          s,
          id,
          actor.userId,
          undefined,
          parsed.data,
        );
        if (!key) throw refreshRequired();
        await recordPromptOperation(tx, key.operation, s.id, prompt.id);
        return prompt;
      }),
  );
}

export interface SteerDeps {
  svc: Pick<
    WorkSessionService,
    | "controlTargets"
    | "promptAuthority"
    | "controllerAllowed"
    | "authorTurn"
    | "folderFields"
    | "ensureAccount"
    | "reopen"
    | "emitPrompt"
    | "emitSession"
    | "prompts"
  >;
  hub: Pick<DeviceHub, "enqueue">;
  audit: AuditService;
}

export interface ExpectedTurn {
  expectedActivePromptId: string;
  expectedAttemptId: string;
  expectedQueueRevision: number;
}

/** The session lock serializes admission, account replacement and completion.
 * A retry with an existing receipt returns before examining a successor. */
export async function expectedTurn(tx: Tx, s: SessionRow, target: ExpectedTurn) {
  if (
    s.queueRevision !== target.expectedQueueRevision ||
    (s.status !== "running" && s.status !== "waiting_approval")
  )
    throw conflict("The running turn or queue changed.", "turn_changed");
  const [into] = await tx
    .select()
    .from(workPrompts)
    .where(
      and(
        eq(workPrompts.organizationId, s.organizationId),
        eq(workPrompts.workSessionId, s.id),
        eq(workPrompts.id, target.expectedActivePromptId),
        eq(workPrompts.status, "running"),
        isNull(workPrompts.steeredInto),
      ),
    )
    .for("update");
  if (
    !into?.permissionMode ||
    !into.executionGrant ||
    into.executionGrant.deviceId !== s.deviceId ||
    attempt(into) !== target.expectedAttemptId.toLowerCase()
  )
    throw conflict("The running turn changed.", "turn_changed");
  return into;
}

export async function runtimeSteers(tx: Tx, s: SessionRow) {
  const [device] = await tx
    .select({ runtimeInfo: devices.runtimeInfo })
    .from(devices)
    .where(and(eq(devices.organizationId, s.organizationId), eq(devices.id, s.deviceId)));
  return steerSupported(device?.runtimeInfo, s.runtime);
}

const refuse = (code: SteerRefusal) => conflict(STEER_REFUSAL_TEXT[code], code);

/**
 * Steers queued prompt `promptId` of the LOCKED session `s` into the turn it runs, as `actorUserId`. Checks, cheapest
 * and most stable first, one refusal per call: a prompt of another session (404), `prompt_not_queued`, `bot_prompt`,
 * `has_files`, `not_running`, `steer_unsupported`, `author_not_allowed`, `account_unavailable`. Then the prompt is
 * `dispatched` into the joined prompt (the oldest in-flight prompt not itself steered: a turn handed to the device but
 * not started yet counts), one `prompt` command with `delivery: "steer"` and no files, images or account (the turn's
 * own account serves it), one `work_prompt.steered` audit (ids and the mode flags, never the text), and the prompt and
 * session on `ws:`.
 */
export async function steerQueuedPrompt(
  tx: Tx,
  deps: SteerDeps,
  s: SessionRow,
  promptId: string,
  actorUserId: string,
  direct?: ExpectedTurn,
  queueKey?: Partial<z.infer<typeof CancelPromptRequest>>,
): Promise<WorkPrompt> {
  const folder = await deps.svc.folderFields(tx, s, actorUserId);
  const [p] = await tx
    .select()
    .from(workPrompts)
    .where(and(eq(workPrompts.id, promptId), eq(workPrompts.workSessionId, s.id)));
  if (!p) throw notFound("Prompt not found");
  if (p.status !== "queued") throw refuse("prompt_not_queued");
  // D-01: a bot's prompt waits for its own turn in this phase (bots steering their sessions is deferred). A prompt a
  // person started from a bot's proposal is that person's.
  if (s.folderPreparationId && p.authorUserId !== s.createdBy) throw refuse("author_not_allowed");
  if (p.authorAgentId !== null) throw refuse("bot_prompt");
  const [into] = direct
    ? [await expectedTurn(tx, s, direct)]
    : s.status === "running" || s.status === "waiting_approval"
      ? await tx
          .select()
          .from(workPrompts)
          .where(
            and(
              eq(workPrompts.workSessionId, s.id),
              inArray(workPrompts.status, IN_FLIGHT),
              isNull(workPrompts.steeredInto),
            ),
          )
          .orderBy(asc(workPrompts.dispatchedAt), asc(workPrompts.position))
          .limit(1)
      : [];
  if (!into) throw refuse("not_running");
  // D-02: an older daemon never receives a control it cannot bind to a turn.
  if (!(await runtimeSteers(tx, s)) || !deps.svc.controlTargets(s.deviceId))
    throw refuse("steer_unsupported");
  if (!direct) {
    if (!queueKey?.operationId || !queueKey.expectedVersion || !queueKey.expectedQueueRevision)
      throw refreshRequired();
    if (queueKey.expectedVersion !== p.version || queueKey.expectedQueueRevision !== s.queueRevision)
      throw stale(s, p);
  }
  if (
    !into.permissionMode ||
    !into.executionGrant ||
    !(await deps.svc.controllerAllowed(tx, s, actorUserId, "work_session.steer", into.permissionMode, p)) ||
    !(await deps.svc.authorTurn(tx, s, p, into.permissionMode, direct ? p.id : undefined)).ok ||
    !(await deps.svc.authorTurn(tx, s, into, into.permissionMode)).ok
  )
    throw refuse("author_not_allowed");
  // Only after all three decisions may we examine private attachments or account state.
  if (p.hostFileRefs || (await attachmentRowsForWorkPrompt(tx, p.id)).length > 0) throw refuse("has_files");
  // Review WR-06: the arbiter's account check too. A steer rides the turn's own account, so the session must still be
  // able to serve on it: one the arbiter would replace (removed, disabled, needing a sign-in, cooling) or could not
  // serve at all is refused, and the refusal rolls back whatever the check wrote (the switch happens at the next turn).
  const accountBefore = s.poolAccountId;
  const account = await deps.svc.ensureAccount(tx, s);
  if (!account.ok || s.poolAccountId !== accountBefore) throw refuse("account_unavailable");
  // Joining cannot lower the active turn. Recheck the original author after account work and
  // refuse the steer if the exact running mode is unavailable (including a non-contiguous cap).
  const decided = await deps.svc.authorTurn(tx, s, p, into.permissionMode, direct ? p.id : undefined);
  if (!decided.ok) throw refuse("author_not_allowed");
  const mode = decided.mode;
  const [steered] = await tx
    .update(workPrompts)
    .set({
      ...excludedPromptOrigin,
      status: "dispatched",
      runNext: false,
      dispatchedAt: sql`now()`,
      permissionMode: mode,
      steeredInto: into.id,
    })
    .where(and(eq(workPrompts.id, p.id), eq(workPrompts.status, "queued")))
    .returning();
  if (!steered) throw refuse("prompt_not_queued");
  // ADR-0049 § 4: a prompt's first dispatch reopens a settled session, a steer included.
  if (p.permissionMode === null) await deps.svc.reopen(tx, s);
  const commandId = randomUUID();
  await deps.hub.enqueue(tx, {
    id: commandId,
    deviceId: s.deviceId,
    workSessionId: s.id,
    kind: "prompt",
    payload: {
      ...folder,
      promptId: p.id,
      text: dispatchText(s, p),
      permissionMode: mode,
      delivery: "steer",
      controlTarget: { promptId: into.id, attemptId: into.executionGrant.id },
      // Stage a runtime receipt ID for an own turn. No ledger reservation on a join.
      ...(into.executionGrant.precision
        ? { executionGrant: { id: commandId, model: into.executionGrant.model } }
        : {}),
      promptAuthority: await deps.svc.promptAuthority(tx, s, steered, into.executionGrant, {
        into: into.id,
        controller: actorUserId,
      }),
    },
  });
  await deps.audit.record(tx, {
    action: "work_prompt.steered",
    resourceType: "work_prompt",
    resourceId: p.id,
    userId: actorUserId,
    deviceId: s.deviceId,
    sessionId: s.id,
    // Review IN-08: the mode flags `work_prompt.dispatched` carries (D-04).
    metadata: {
      promptId: p.id,
      intoPromptId: into.id,
      authorId: p.authorUserId,
      requestedMode: s.permissionMode,
      effectiveMode: mode,
      capped: mode !== s.permissionMode,
      ...(mode === "fullAccess" ? { fullAccess: true } : {}),
    },
  });
  await publishQueue(tx, deps.svc, s, [steered]);
  await deps.svc.emitSession(tx, s.id);
  const dto = (await deps.svc.prompts(tx, s.id)).find((w) => w.id === p.id);
  if (!dto) throw notFound("Prompt not found");
  return dto;
}
