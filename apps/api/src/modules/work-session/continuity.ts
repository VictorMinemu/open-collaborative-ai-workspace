import {
  EventTypes,
  MESSAGE_SKIPPED_MESSAGE,
  type SessionEvent,
  type WorkPauseReason,
  type WorkSessionWaiting,
} from "@ocw/contracts";
import { devices, type Tx, tenantOf, workPrompts, workSessions } from "@ocw/db";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { requestRetirement } from "./approval-expiry";
import { matchesIssuedAttempt } from "./execution-grant";
import { awaitingHandoff, closeLaunch, launchTurnAllowed } from "./launch-context";
import { recordPromptTransition } from "./prompt-identity";
import { publishQueue, queueOrder, waitingFor } from "./queue-order";
import type { SessionRow, WorkSessionDeps, WorkSessionService } from "./service";
import { ACTIVE_STATES } from "./states";

/**
 * How a Work Zone turn goes on after it met a wall that takes nobody's right away (ADR-0178): the accounts' usage ran
 * out, no account can serve, or the process on the device holds a credential that is not good any more.
 *
 * While the turn runs, the refusal is noted on its prompt (`markTurn`). When the device then says the turn failed, the
 * prompt goes back to the head of the queue instead (`pauseFor`, `pauseTurn`). The ordinary arbiter (`tryDispatch`) sends
 * it again: every right, the device, the mode, the payer and the account are decided anew, and since the runtime keeps
 * the conversation, only a continuation is sent, never the request again. A prompt that cannot run yet stays queued
 * (`holdPrompt`) and `work_session.pause_scan` offers it to the arbiter every minute. All of it is rows: a restart of
 * the API loses nothing. No step asks a provider anything.
 */

type Prompt = typeof workPrompts.$inferSelect;
type PauseReason = WorkPauseReason;
type Pause = NonNullable<Prompt["pause"]>;

/** Minutes before each automatic attempt in a row that got no answer from the model; the last one repeats. */
const DELAY_MINUTES: Readonly<Record<PauseReason, readonly number[]>> = {
  usage: [0, 5, 10, 20, 40, 60],
  account: [0, 5, 10, 20, 40, 60],
  access: [0, 1, 5],
};
/** Automatic attempts in a row without one answer from the model; then a person continues. */
const MAX_ATTEMPTS: Readonly<Record<PauseReason, number>> = { usage: 20, account: 20, access: 3 };

/** `lastError` of a turn that met the same wall `MAX_ATTEMPTS` times in a row. */
export const GAVE_UP_TEXT: Readonly<Record<PauseReason, string>> = {
  usage: "The accounts kept reaching their usage limit, so this turn stopped. Send a message to continue.",
  account: "No account could run this turn, so it stopped. Send a message to continue.",
  access: "This session could not sign in to the model again. Send a message to continue.",
};

/** ADR-0200: the process is gone, so neither the last step nor anything it left running can be taken for granted. */
const RESTART_TEXT =
  "Go on with the request above from where it stopped. The process that was working on it ended (the computer or the app " +
  "restarted); the person did not stop it. Your last step may have finished, stopped halfway or still be running: look at " +
  "the real state before you repeat anything that changes something, and if you cannot find out, say so instead of " +
  "repeating it. Background commands and subagents of before are gone; child sessions that you started go on by " +
  "themselves, so list them before you start one again. A question or a permission request that was open " +
  "got no answer and has expired: ask again if you still need it.";

/** ADR-0210: the process ended before it said whether it had the message. */
const UNSURE_TEXT =
  "The request below may or may not have reached you just before the process that worked on it ended (the computer or the " +
  "app restarted). Look at what is already done, here and in the real state, before you act: do what is missing, and do " +
  "not repeat a step that took effect. If you cannot find out whether something was done, say so instead of repeating it.";

const CONTINUE_TEXT =
  "Go on with the request above from where it stopped. The platform interrupted it (a usage limit or an expired " +
  "sign-in), not the person. Check what is already done before you act, and do not repeat a step that took effect.";

/** Whether the runtime's process has the conversation that the continuation speaks of, with its request. */
export const keepsConversation = (s: Pick<SessionRow, "runtimeSessionId">, p: Pick<Prompt, "pause">) =>
  !!s.runtimeSessionId && !p.pause?.fresh && !p.pause?.unsure;

const JOINED = "\n\nAdded while it ran:\n\n";

/**
 * What the runtime is sent for a prompt: its text, or the continuation once its text reached the runtime. `joined` = the
 * messages that had joined the turn.
 */
export function dispatchText(
  s: Pick<SessionRow, "runtimeSessionId">,
  p: Pick<Prompt, "body" | "pause" | "hostFileRefs">,
  joined: readonly string[] = [],
) {
  if (!p.pause?.continues) return p.body;
  const text = p.pause.unsure ? UNSURE_TEXT : p.pause.lost ? RESTART_TEXT : CONTINUE_TEXT;
  if (keepsConversation(s, p)) return text;
  // Without the runtime's own conversation the continuation carries the request it speaks of.
  const files = p.hostFileRefs?.files.map((file) => JSON.stringify(file.path)).join(", ");
  const chosen = files ? `\n\nFiles of the project that were chosen with it: ${files}` : "";
  return [`${text}\n\nThe request was:\n\n${p.body}${chosen}`, ...joined].join(JOINED);
}

/** The messages that had joined turn `p`, when the runtime no longer has the conversation that held them. */
export async function joinedText(tx: Tx, s: SessionRow, p: Prompt) {
  if (!p.pause?.continues || keepsConversation(s, p)) return [];
  const rows = await tx
    .select({ body: workPrompts.body })
    .from(workPrompts)
    .where(and(eq(workPrompts.workSessionId, s.id), eq(workPrompts.steeredInto, p.id)))
    .orderBy(asc(workPrompts.createdAt), asc(workPrompts.id));
  return rows.map((row) => row.body);
}

/** Whether a stored command still says what its prompt says. */
export function sameDispatchText(p: Pick<Prompt, "body" | "pause" | "hostFileRefs">, text: unknown) {
  return [{ runtimeSessionId: "kept" }, { runtimeSessionId: null }].some((s) => {
    const own = dispatchText(s, p);
    return own === text || (!keepsConversation(s, p) && String(text).startsWith(own + JOINED));
  });
}

/** What stays known of a prompt that waits again. Once it ran, the process had its conversation and the cut is over. */
const carried = (p: Prompt) => {
  const { cuts, lost, fresh, unsure } = p.pause ?? {};
  const unread = p.status === "dispatched";
  return {
    ...(cuts ? { cuts } : {}),
    ...(unread && lost ? { lost } : {}),
    ...(unread && fresh ? { fresh } : {}),
    ...(unread && unsure ? { unsure } : {}),
  };
};

const later = (minutes: number) => (minutes ? new Date(Date.now() + minutes * 60_000).toISOString() : null);

/**
 * The session is LOCKED. Notes on its running turn that the model was refused it. The device's own report of the turn's
 * end decides whether that ended it: a turn that recovers clears the note with its next request (`clearMark`).
 */
export async function markTurn(tx: Tx, s: SessionRow, reason: PauseReason, until: Date | null) {
  // A native folder's consent names its exact account; it closes instead of waiting.
  if (s.folderPreparationId) return;
  const [p] = await tx
    .select()
    .from(workPrompts)
    .where(
      and(
        eq(workPrompts.organizationId, s.organizationId),
        eq(workPrompts.workSessionId, s.id),
        inArray(workPrompts.status, ["dispatched", "running"]),
        isNull(workPrompts.steeredInto),
      ),
    )
    .limit(1);
  // The turn of a former owner is not taken up again (Assign to me).
  if (!p?.executionGrant || p.executionGrant.ownerId !== s.createdBy) return;
  if (!matchesIssuedAttempt(s, p, p.executionGrant)) return;
  await tx
    .update(workPrompts)
    .set({
      pause: {
        ...p.pause,
        reason,
        until: until?.toISOString() ?? null,
        retryAt: null,
        count: p.pause?.count ?? 0,
        continues: p.pause?.continues ?? false,
      },
    })
    .where(eq(workPrompts.id, p.id));
}

/** The turn asks the model again: what was noted before no longer says how it ends. */
export async function clearMark(tx: Tx, promptId: string) {
  await tx
    .update(workPrompts)
    .set({ pause: sql`${workPrompts.pause} || '{"reason":null,"until":null}'::jsonb` })
    .where(and(eq(workPrompts.id, promptId), sql`${workPrompts.pause}->>'reason' is not null`));
}

/** The model answered the turn: the attempts in a row start again. */
export async function countProgress(tx: Tx, promptId: string) {
  await tx
    .update(workPrompts)
    .set({ pause: sql`${workPrompts.pause} || '{"count":0}'::jsonb` })
    .where(
      and(
        eq(workPrompts.id, promptId),
        sql`${workPrompts.pause}->>'reason' is null and (${workPrompts.pause}->>'count')::int>0`,
      ),
    );
}

/** The note on the LOCKED session's running turn, if any: the CLI's own error for it says nothing more. */
export async function markedTurn(tx: Tx, sessionId: string): Promise<PauseReason | null> {
  const [row] = await tx
    .select({ pause: workPrompts.pause })
    .from(workPrompts)
    .where(
      and(
        eq(workPrompts.workSessionId, sessionId),
        inArray(workPrompts.status, ["dispatched", "running"]),
        isNull(workPrompts.steeredInto),
      ),
    )
    .limit(1);
  const reason = row?.pause?.reason;
  return reason && reason !== "restart" ? reason : null;
}

/**
 * What the device's end of turn `p` means: `paused` = the prompt waits and goes on by itself, `gave_up` = it met the
 * same wall too often. Undefined = an ordinary end: no note, a person's Stop, a session that ended, or a launch from
 * outside content, whose one permitted run is spent.
 */
export async function pauseFor(
  tx: Tx,
  s: SessionRow,
  p: Prompt,
  ev: Extract<SessionEvent, { type: "prompt.completed" }>,
  stopping: boolean,
): Promise<{ kind: "paused" | "gave_up"; reason: PauseReason } | undefined> {
  const reason = p.pause?.reason;
  if (!reason || reason === "restart" || p.steeredInto || !ev.isError || ev.interrupted || stopping) return;
  if (!ACTIVE_STATES.includes(s.status) || s.folderPreparationId) return;
  if (!(await launchTurnAllowed(tx, s, { ...p, status: "queued" }, false))) return;
  return { kind: p.pause!.count >= MAX_ATTEMPTS[reason] ? "gave_up" : "paused", reason };
}

/**
 * The session is LOCKED and its turn `p` ended at a wall. It returns to the queue, ahead of everything but a prompt a
 * person pinned. Messages that joined it are in the runtime's conversation and end with it; the count grows until the
 * model answers again.
 */
export async function pauseTurn(
  tx: Tx,
  deps: WorkSessionDeps,
  svc: WorkSessionService,
  s: SessionRow,
  p: Prompt,
  reason: PauseReason,
) {
  const count = p.pause?.count ?? 0;
  const minutes = DELAY_MINUTES[reason][Math.min(count, DELAY_MINUTES[reason].length - 1)]!;
  // The device's own sign-in has no account row to cool, so its reset is the only thing to wait for.
  const until = p.pause?.until ?? null;
  const own = reason === "usage" && s.poolAccountId === null && until && Date.parse(until) > Date.now();
  if (reason === "access") {
    await tx.update(workSessions).set({ relaunch: "due" }).where(eq(workSessions.id, s.id));
    s.relaunch = "due";
  }
  await waitAgain(tx, deps, svc, s, p, {
    ...carried(p),
    reason,
    until,
    retryAt: own ? until : later(minutes),
    count: count + 1,
    continues: p.status === "running" || p.pause?.continues === true,
  });
}

/** ADR-0200: the LOCKED session's turn `p` lost its process. It waits for a new one; the model refused it nothing. */
export async function requeueCut(
  tx: Tx,
  deps: WorkSessionDeps,
  svc: WorkSessionService,
  s: SessionRow,
  p: Prompt,
  cuts: string[],
) {
  await waitAgain(tx, deps, svc, s, p, {
    ...carried(p),
    reason: "restart",
    until: null,
    retryAt: null,
    count: p.pause?.count ?? 0,
    continues: true,
    lost: true,
    ...(p.status === "dispatched" && !p.pause?.continues ? { unsure: true } : {}),
    cuts,
  });
}

/** Turn `p` returns to the queue, ahead of everything but a prompt a person pinned; what had joined it ends with it. */
async function waitAgain(
  tx: Tx,
  deps: Pick<WorkSessionDeps, "audit">,
  svc: WorkSessionService,
  s: SessionRow,
  p: Prompt,
  pause: Pause | null,
  reason?: "skipped",
) {
  const [row] = await tx
    .update(workPrompts)
    .set({
      status: "queued",
      dispatchedAt: null,
      completedAt: null,
      runNext: false,
      accountSwitches: 0,
      pause,
    })
    .where(and(eq(workPrompts.id, p.id), eq(workPrompts.status, p.status)))
    .returning();
  if (!row) return;
  await recordPromptTransition(tx, deps.audit, row, s.deviceId, {
    action: "requeued",
    reason: reason ?? `paused_${pause!.reason!}`,
  });
  const joined = await endJoined(tx, s, p.id);
  for (const steer of joined)
    await recordPromptTransition(tx, deps.audit, steer, s.deviceId, { action: "completed", device: true });
  await publishQueue(tx, svc, s, [row, ...joined]);
}

/** Messages that joined turn `into` are part of its conversation: they end with it and are never sent again. */
export function endJoined(tx: Tx, s: SessionRow, into: string) {
  return tx
    .update(workPrompts)
    .set({ status: "completed", completedAt: sql`now()` })
    .where(
      and(
        eq(workPrompts.workSessionId, s.id),
        eq(workPrompts.steeredInto, into),
        eq(workPrompts.status, "running"),
      ),
    )
    .returning();
}

/** The session is LOCKED: no account can run its next prompt now. It keeps its place and says why; nothing else runs. */
export async function holdPrompt(
  tx: Tx,
  svc: WorkSessionService,
  s: SessionRow,
  p: Prompt,
  until: Date | null,
) {
  const reason: PauseReason = until ? "usage" : "account";
  const at = until?.toISOString() ?? null;
  if (p.pause?.reason === reason && p.pause.until === at && !p.pause.retryAt && !s.lastError) return;
  const [row] = await tx
    .update(workPrompts)
    .set({
      pause: {
        ...p.pause,
        reason,
        until: at,
        retryAt: null,
        count: p.pause?.count ?? 0,
        continues: p.pause?.continues ?? false,
      },
    })
    .where(and(eq(workPrompts.id, p.id), eq(workPrompts.status, "queued")))
    .returning();
  if (!row) return;
  await svc.emitPrompt(tx, row);
  if (s.lastError) await svc.setStatus(tx, s, s.status, { lastError: null });
  else await svc.emitSession(tx, s.id);
}

/** Whether the arbiter leaves `p` alone for now (an attempt just failed). */
export const tooSoon = (p: Pick<Prompt, "pause">) =>
  !!p.pause?.retryAt && Date.parse(p.pause.retryAt) > Date.now();

/**
 * The session is LOCKED, idle and about to run a turn, and its process holds a credential of before (`relaunch` =
 * `due`). The process is retired by the existing fence, which starts a new one once the device proves it is gone, with
 * a new credential and the same conversation (`confirmRetirement`). Answers whether the turn must wait for that. An
 * unbound device (ADR-0104) has no such fence: its process renews with the daemon's own rule.
 */
export async function relaunch(tx: Tx, deps: WorkSessionDeps, s: SessionRow, proxied: boolean) {
  if (s.relaunch !== "due") return false;
  const [d] = proxied
    ? await tx.select({ generation: devices.keyGeneration }).from(devices).where(eq(devices.id, s.deviceId))
    : [];
  const pending = d?.generation
    ? await requestRetirement(tx, deps, s, d.generation, { reason: "credential" })
    : undefined;
  s.relaunch = pending?.commandId ?? null;
  await tx.update(workSessions).set({ relaunch: s.relaunch }).where(eq(workSessions.id, s.id));
  return !!pending;
}

/** What a session's queued prompts say of its wait: at most one of them waits (the turn that goes on). */
export const WAITING = sql<WaitingRow | null>`(array_agg(
  ${workPrompts.pause} || jsonb_build_object('promptId', ${workPrompts.id})
) filter (where ${workPrompts.pause}->>'reason'<>'restart'))[1]`;

type WaitingRow = NonNullable<(typeof workPrompts.$inferSelect)["pause"]> & { promptId: string };

export const waitingOf = (p: WaitingRow | null): WorkSessionWaiting | null =>
  p && { reason: p.reason as PauseReason, until: p.until ?? p.retryAt, promptId: p.promptId };

export async function waitingState(tx: Tx, id: string): Promise<WorkSessionWaiting | null> {
  const [row] = await tx
    .select({ waiting: WAITING })
    .from(workPrompts)
    .where(and(eq(workPrompts.workSessionId, id), eq(workPrompts.status, "queued")));
  return waitingOf(row?.waiting ?? null);
}

/** The queued prompt that a restart cut (ADR-0200). */
export const CUT_PROMPT = sql<string | null>`(array_agg(${workPrompts.id}) filter (
  where (${workPrompts.pause}->>'lost')::boolean))[1]`;

/** A person continues now: no wait before the next attempt and none for its turn; attempts and cuts start again. */
export async function continueNow(tx: Tx, s: SessionRow) {
  const start = s.status === "provisioning" && !!s.startWait?.at;
  if (start) {
    s.startWait = { count: 0, at: new Date().toISOString(), code: null };
    await tx.update(workSessions).set({ startWait: s.startWait }).where(eq(workSessions.id, s.id));
  }
  const rows = await tx
    .update(workPrompts)
    .set({ pause: sql`${workPrompts.pause} || '{"retryAt":null,"count":0,"cuts":[],"free":true}'::jsonb` })
    .where(
      and(
        eq(workPrompts.organizationId, s.organizationId),
        eq(workPrompts.workSessionId, s.id),
        eq(workPrompts.status, "queued"),
        isNotNull(workPrompts.pause),
      ),
    )
    .returning({ id: workPrompts.id });
  return start || rows.length > 0;
}

/**
 * ADR-0207: a person asks again for the message that the LOCKED session's runtime dropped unread. It goes back to the
 * head of the queue as it was, and its next delivery has an id that the runtime has not had. Never by itself.
 */
export async function sendSkippedAgain(
  tx: Tx,
  deps: Pick<WorkSessionDeps, "audit">,
  svc: WorkSessionService,
  s: SessionRow,
) {
  if (s.status !== "idle" || s.lastError !== MESSAGE_SKIPPED_MESSAGE) return false;
  const [last] = await tx
    .select()
    .from(workPrompts)
    .where(
      and(
        eq(workPrompts.organizationId, s.organizationId),
        eq(workPrompts.workSessionId, s.id),
        isNull(workPrompts.steeredInto),
        isNotNull(workPrompts.completedAt),
      ),
    )
    .orderBy(desc(workPrompts.completedAt))
    .limit(1);
  if (last?.status !== "failed") return false;
  const { ran: _, ...pause } = last.pause ?? {};
  await waitAgain(tx, deps, svc, s, last, "reason" in pause ? pause : null, "skipped");
  await svc.setStatus(tx, s, "idle", { lastError: null });
  return true;
}

/**
 * A person's Stop while no turn runs. What waits to go on is cancelled. While the runtime still starts, it is the
 * message that would be sent next (ADR-0207): it is never sent, and the timeline says so. The rest of the queue goes on.
 */
export async function stopWaiting(
  tx: Tx,
  deps: Pick<WorkSessionDeps, "audit" | "realtime">,
  svc: WorkSessionService,
  s: SessionRow,
) {
  if (s.status !== "idle" && s.status !== "provisioning") return false;
  const cancel = (which: SQL | undefined) =>
    tx
      .update(workPrompts)
      .set({ status: "cancelled", runNext: false, completedAt: sql`now()` })
      .where(and(waitingFor(s.organizationId, s.id), which))
      .returning();
  let rows = await cancel(
    sql`(${workPrompts.pause}->>'reason' is not null or (${workPrompts.pause}->>'lost')::boolean)`,
  );
  if (!rows.length && s.status === "provisioning") {
    const [next] = await tx
      .select({ id: workPrompts.id, tainted: workPrompts.tainted })
      .from(workPrompts)
      .where(waitingFor(s.organizationId, s.id))
      .orderBy(...queueOrder())
      .limit(1);
    if (!next) return false;
    if (next.tainted && (await awaitingHandoff(tx, s.id)) === next.id) await closeLaunch(tx, s.id);
    rows = await cancel(eq(workPrompts.id, next.id));
    const event: SessionEvent = {
      type: "prompt.completed",
      promptId: next.id,
      usage: { inputTokens: 0, outputTokens: 0 },
      interrupted: true,
      unsent: true,
    };
    await deps.realtime.appendEvent(tx, `ws:${s.id}`, EventTypes.workSessionEvent, {
      at: new Date().toISOString(),
      event,
    });
  }
  for (const p of rows)
    await recordPromptTransition(tx, deps.audit, p, s.deviceId, {
      action: "cancelled",
      cause: "stopped_waiting",
    });
  await publishQueue(tx, svc, s, rows);
  if (rows.length) await svc.emitSession(tx, s.id);
  return rows.length > 0;
}

/**
 * Offers the organization's waiting sessions to the arbiter, each under its own lock. ADR-0210: also a queue that waits
 * for no known reason. What held it (a receipt, a file, the skills) may be over without anybody having looked again.
 */
async function scan(tx: Tx, after?: string) {
  return tx
    .selectDistinct({ id: workPrompts.workSessionId })
    .from(workPrompts)
    .innerJoin(workSessions, eq(workSessions.id, workPrompts.workSessionId))
    .where(
      and(
        eq(workPrompts.organizationId, tenantOf(tx).organizationId),
        eq(workPrompts.status, "queued"),
        eq(workSessions.status, "idle"),
        after ? gt(workPrompts.workSessionId, after) : undefined,
      ),
    )
    .orderBy(workPrompts.workSessionId)
    .limit(100);
}

export async function dispatchWaiting(
  core: Core,
  svc: WorkSessionService,
  organizationId: string,
  id: string,
) {
  await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const s = await svc.lock(tx, id);
    if (s && s.organizationId === organizationId) await svc.tryDispatch(tx, s);
  });
}

/** ADR-0200: a person said to go on now. A session that waits for its process starts it whatever else is starting. */
export async function goOnNow(core: Core, svc: WorkSessionService, organizationId: string, id: string) {
  await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const s = await svc.lock(tx, id);
    if (s?.organizationId !== organizationId) return;
    if (s.status === "provisioning") await svc.startHeld(tx, s);
    else await svc.tryDispatch(tx, s);
  });
}

/** The devices of the organization with a start that may be tried now. */
function devicesToStart(tx: Tx) {
  return tx
    .selectDistinct({ id: workSessions.deviceId })
    .from(workSessions)
    .where(
      and(
        eq(workSessions.organizationId, tenantOf(tx).organizationId),
        eq(workSessions.status, "provisioning"),
        sql`${workSessions.startWait}->>'at' is not null and (${workSessions.startWait}->>'code' is null
          or (${workSessions.startWait}->>'at')::timestamptz<=now())`,
      ),
    );
}

export function registerPauseScan(core: Core, svc: WorkSessionService) {
  core.jobs.schedule("work_session.pause_scan", "* * * * *");
  core.jobs.work("work_session.pause_scan", async () => {
    let cursor: string | null = null;
    for (;;) {
      const due: { rows: { organization_id: string }[] } = await core.db.pool.query(
        "select organization_id from app.due_work_pause_orgs($1::uuid)",
        [cursor],
      );
      for (const { organization_id: organizationId } of due.rows) {
        cursor = organizationId;
        let after: string | undefined;
        for (;;) {
          const page = await core.db.withTenant({ organizationId, userId: null }, (tx) => scan(tx, after));
          for (const { id } of page) {
            // One session that cannot be decided never holds up the others.
            await dispatchWaiting(core, svc, organizationId, id).catch((err: unknown) =>
              core.log.warn(
                { workSessionId: id, code: (err as { code?: unknown } | null)?.code ?? null },
                "a waiting session was not offered",
              ),
            );
          }
          after = page.at(-1)?.id;
          if (page.length < 100) break;
        }
      }
      if (due.rows.length < 100) break;
    }
    // ADR-0200: starts to try again, and sessions whose turn to come back was missed.
    cursor = null;
    for (;;) {
      const due: { rows: { organization_id: string }[] } = await core.db.pool.query(
        "select organization_id from app.due_work_start_orgs($1::uuid)",
        [cursor],
      );
      for (const { organization_id: organizationId } of due.rows) {
        cursor = organizationId;
        await svc.askStartsAgain(organizationId);
        const hosts = await core.db.withTenant({ organizationId, userId: null }, (tx) => devicesToStart(tx));
        for (const { id } of hosts) svc.queueReturns(organizationId, id);
      }
      if (due.rows.length < 100) return;
    }
  });
}
