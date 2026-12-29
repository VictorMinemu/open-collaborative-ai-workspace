import type {
  AuthzDenial,
  Permission,
  UpdatePromptRequest,
  WorkPrompt,
  WorkPromptActions,
  WorkSession,
} from "@ocw/contracts";
import { type Tx, tenantOf, workPromptRevisions, workPrompts, workSessions } from "@ocw/db";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { HttpError, notFound } from "../../lib/errors";
import { AuthzDeniedError } from "../organization";
import type { assertNotSlashCommand, WorkSessionControllerDeps } from "./controller";
import { excludedPromptOrigin } from "./growth-feedback";
import { awaitingHandoff, closeLaunch } from "./launch-context";
import {
  promptOperation,
  recordPromptOperation,
  settleInterrupts,
  transitionIdentity,
} from "./prompt-identity";
import type { SessionRow } from "./service";
import type { WorkSessionActor } from "./start";

type Prompt = typeof workPrompts.$inferSelect;
type Evidence = Pick<
  Prompt,
  | "authorUserId"
  | "authorAgentId"
  | "proposedByAgentId"
  | "sourceSessionId"
  | "permissionMode"
  | "executionMode"
  | "accountSwitches"
  | "dispatchedAt"
  | "steeredInto"
>;

function humanAuthor(row: Evidence, userId: string) {
  return row.authorUserId === userId && !row.authorAgentId && !row.proposedByAgentId && !row.sourceSessionId;
}

export type PromptAuthor = Pick<Evidence, "authorUserId" | "authorAgentId">;

/** Whose queued message this is for `userId` (ADR-0176). One a bot wrote is the bot's, whoever sponsors it. */
export const queuedPromptOf = (row: PromptAuthor, userId: string) =>
  row.authorUserId === userId && !row.authorAgentId ? ("own" as const) : ("other" as const);

/** The same from its id. One that does not exist counts as theirs, so whoever may write is told it is missing. */
export async function queuedPromptById(tx: Tx, sessionId: string, promptId: string, userId: string) {
  const [row] = await tx
    .select({ authorUserId: workPrompts.authorUserId, authorAgentId: workPrompts.authorAgentId })
    .from(workPrompts)
    .where(and(eq(workPrompts.workSessionId, sessionId), eq(workPrompts.id, promptId)));
  return row ? queuedPromptOf(row, userId) : "own";
}

const QUEUE_REFUSAL: Partial<Record<Permission, string>> = {
  "work_session.prompt": "You do not have permission to write in this session.",
  "work_session.queue": "You do not have permission to send messages while the agent is working.",
  "work_session.steer": "You do not have permission to steer the running turn.",
  "work_session.reorder_queue": "You do not have permission to move other people's messages in the queue.",
  "work_session.cancel": "You do not have permission to cancel other people's messages.",
};

/** The denial as the person reads it: which right is missing, not only that one is. */
export const queueDenied = (denial: AuthzDenial) =>
  new AuthzDeniedError(denial, { message: QUEUE_REFUSAL[denial.permission] });

/**
 * Whether `userId` may put messages before or after other people's. Without a rule naming them they may only arrange
 * their own, and only so that nobody else's message changes place.
 */
async function movesOthers(
  tx: Tx,
  svc: Pick<WorkSessionControllerDeps["svc"], "promptPermission">,
  s: SessionRow,
  userId: string,
) {
  return (await svc.promptPermission(tx, s, userId, null, "work_session.reorder_queue", "other")).allowed;
}

/** Whether they may pin or prioritise: with someone else's message waiting, that would change its place. */
export async function mayJump(
  tx: Tx,
  svc: Pick<WorkSessionControllerDeps["svc"], "promptPermission">,
  s: SessionRow,
  userId: string,
) {
  const waiting = await tx
    .select({ authorUserId: workPrompts.authorUserId, authorAgentId: workPrompts.authorAgentId })
    .from(workPrompts)
    .where(waitingFor(s.organizationId, s.id));
  return (
    waiting.every((row) => queuedPromptOf(row, userId) === "own") || (await movesOthers(tx, svc, s, userId))
  );
}
export const othersWaiting = () =>
  queueDenied({ permission: "work_session.reorder_queue", layer: "resource", reason: "others_waiting" });

/** A requeue can clear dispatchedAt. It cannot erase the decision made at first dispatch. */
function unstarted(row: Evidence, granted: boolean) {
  return (
    !row.permissionMode &&
    !row.executionMode &&
    !row.dispatchedAt &&
    !row.steeredInto &&
    !row.accountSwitches &&
    !granted
  );
}

export async function promptChoices(
  tx: Tx,
  session: WorkSession,
  prompts: WorkPrompt[],
  viewer: string,
  rights: readonly Permission[],
  /** The same rights about a queued message of the viewer's own, and about someone else's (ADR-0176). */
  about: Record<"own" | "other", readonly Permission[]>,
) {
  const result: Record<string, WorkPromptActions> = {};
  const active = prompts.some((p) => !p.steeredInto && (p.status === "running" || p.status === "dispatched"));
  const canPrompt = rights.includes("work_session.prompt") && session.status !== "archived";
  const rows = await tx
    .select({
      id: workPrompts.id,
      authorUserId: workPrompts.authorUserId,
      authorAgentId: workPrompts.authorAgentId,
      proposedByAgentId: workPrompts.proposedByAgentId,
      sourceSessionId: workPrompts.sourceSessionId,
      permissionMode: workPrompts.permissionMode,
      accountSwitches: workPrompts.accountSwitches,
      executionMode: workPrompts.executionMode,
      dispatchedAt: workPrompts.dispatchedAt,
      steeredInto: workPrompts.steeredInto,
      granted: sql<boolean>`${workPrompts.executionGrant} is not null`,
      hasFiles: sql<boolean>`${workPrompts.hostFileRefs} is not null or exists(select from app.attachments a where a.organization_id=${workPrompts.organizationId} and a.work_prompt_id=${workPrompts.id})`,
    })
    .from(workPrompts)
    .where(waitingFor(tenantOf(tx).organizationId, session.id));
  const waiting = new Map(rows.map((r) => [r.id, r]));
  const reviewed = rows.length ? await awaitingHandoff(tx, session.id) : undefined;
  const broad = about.other.includes("work_session.reorder_queue");
  const ownRows = prompts.filter((p) => {
    const row = p.status === "queued" ? waiting.get(p.id) : undefined;
    return row && queuedPromptOf(row, viewer) === "own";
  });
  const alone = ownRows.length === rows.length;
  const band = (p: WorkPrompt) => `${p.runNext === true}:${p.priority}`;
  for (const p of prompts) {
    const row = p.status === "queued" ? waiting.get(p.id) : undefined;
    const held = row ? about[queuedPromptOf(row, viewer)] : [];
    const queue = canPrompt && held.includes("work_session.queue");
    const move = !!row && reviewed !== p.id && queue && held.includes("work_session.reorder_queue");
    const jump = move && (broad || alone);
    result[p.id] = {
      edit: !!row && reviewed !== p.id && queue && humanAuthor(row, viewer) && unstarted(row, row.granted),
      cancel: !!row && queue && held.includes("work_session.cancel"),
      reorder: jump || (move && ownRows.some((o) => o.id !== p.id && band(o) === band(p))),
      priority: jump,
      runNext: jump,
      steer:
        reviewed !== p.id &&
        !!row &&
        canPrompt &&
        held.includes("work_session.steer") &&
        !row.authorAgentId &&
        !row.hasFiles &&
        !!session.steerable &&
        active &&
        (session.status === "running" || session.status === "waiting_approval"),
    };
  }
  return result;
}

export function waitingFor(organizationId: string, sessionId: string) {
  return and(
    eq(workPrompts.organizationId, organizationId),
    eq(workPrompts.workSessionId, sessionId),
    eq(workPrompts.status, "queued"),
    isNull(workPrompts.steeredInto),
  );
}

export async function advanceQueue(tx: Tx, s: Pick<SessionRow, "organizationId" | "id">) {
  const [row] = await tx
    .update(workSessions)
    .set({ queueRevision: sql`${workSessions.queueRevision}+1` })
    .where(and(eq(workSessions.organizationId, s.organizationId), eq(workSessions.id, s.id)))
    .returning({ revision: workSessions.queueRevision });
  if (!row) throw notFound("Session not found");
  return row.revision;
}

/** Never apply waiting priorities to history or to an in-flight turn. The
 * optional projection ranks a proposed replacement in PostgreSQL before
 * writing either half of the single-slot switch. */
export function queueOrder(project?: Pick<Prompt, "id"> & Pick<UpdatePromptRequest, "runNext" | "priority">) {
  const pin =
    project?.runNext === undefined
      ? workPrompts.runNext
      : project.runNext
        ? eq(workPrompts.id, project.id)
        : sql`(${workPrompts.runNext} and ${workPrompts.id}<>${project.id})`;
  const priority =
    project?.priority === undefined
      ? workPrompts.priority
      : sql`case when ${workPrompts.id}=${project.id} then ${project.priority} else ${workPrompts.priority} end`;
  return [
    asc(sql`case when ${workPrompts.status}<>'queued' or ${workPrompts.steeredInto} is not null then -1
   when ${pin} then 0 when (${workPrompts.pause}->>'continues')::boolean then 1
   when (${priority})='high' then 2 when (${priority})='normal' then 3 else 4 end`),
    asc(workPrompts.position),
    asc(workPrompts.createdAt),
    asc(workPrompts.id),
  ];
}

async function waitingRows(tx: Tx, s: SessionRow, project?: Parameters<typeof queueOrder>[0]) {
  return tx
    .select()
    .from(workPrompts)
    .where(waitingFor(s.organizationId, s.id))
    .orderBy(...queueOrder(project))
    .for("update");
}

/** Keep a dense waiting suffix without writing a running or historical row. */
function firstPosition(rows: readonly Prompt[]) {
  return rows.reduce((lowest, row) => Math.min(lowest, row.position), rows[0]!.position);
}

/** One queue revision per system transition or admission, including a batch
 * returning from the previous account. A new normal item precedes low items.
 * Relative order is checked in SQL, including sub-millisecond timestamps. */
export async function publishQueue(
  tx: Tx,
  svc: Pick<WorkSessionControllerDeps["svc"], "emitPrompt">,
  s: SessionRow,
  changes: readonly Prompt[],
) {
  if (!changes.length) return;
  const revision = await advanceQueue(tx, s);
  if (!changes.some((row) => row.status === "queued")) {
    for (const row of changes) await svc.emitPrompt(tx, row, revision);
    return;
  }
  const changed = new Set(changes.map((p) => p.id));
  const waiting = await waitingRows(tx, s);
  if (!waiting.length) throw new Error("Missing waiting prompt");
  const base = firstPosition(waiting);
  for (const [i, p] of waiting.entries()) {
    if (p.position === base + i) {
      if (changed.has(p.id)) await svc.emitPrompt(tx, p, revision);
      continue;
    }
    // Only placement changes here. Queue revision protects system shifts.
    const [placed] = await tx
      .update(workPrompts)
      .set({ position: base + i })
      .where(and(waitingFor(s.organizationId, s.id), eq(workPrompts.id, p.id)))
      .returning();
    if (!placed) throw stale(s, p);
    await svc.emitPrompt(tx, placed, revision);
  }
}

export async function reserveNext(
  tx: Tx,
  { svc, core }: WorkSessionControllerDeps,
  s: SessionRow,
  p: Prompt,
) {
  // Retire the prior unique pin before choosing the replacement. Publication
  // includes both rows, even when a displacement leaves a position unchanged.
  const [previous] = await tx
    .select()
    .from(workPrompts)
    .where(and(waitingFor(s.organizationId, s.id), eq(workPrompts.runNext, true)))
    .for("update");
  const rows: Prompt[] = [];
  if (previous) {
    const { organizationId, workSessionId, id, version, body, priority, position, runNext } = previous;
    await tx.insert(workPromptRevisions).values({
      organizationId,
      workSessionId,
      promptId: id,
      version,
      body,
      priority,
      position,
      runNext,
      actorUserId: p.authorUserId,
      queueRevision: s.queueRevision,
    });
    const [released] = await tx
      .update(workPrompts)
      .set({ runNext: false, version: version + 1 })
      .where(
        and(waitingFor(s.organizationId, s.id), eq(workPrompts.id, id), eq(workPrompts.version, version)),
      )
      .returning();
    if (!released) throw stale(s, previous);
    rows.push(released);
  }
  const [pinned] = await tx
    .update(workPrompts)
    .set({ runNext: true })
    .where(and(waitingFor(s.organizationId, s.id), eq(workPrompts.id, p.id)))
    .returning();
  if (!pinned) throw stale(s, p);
  await publishQueue(tx, svc, s, [pinned, ...rows]);
  await core.audit.record(tx, {
    action: "work_prompt.reordered",
    deviceId: s.deviceId,
    resourceType: "work_prompt",
    resourceId: p.id,
    sessionId: s.id,
    metadata: {
      ...transitionIdentity(pinned),
      movedBy: p.authorUserId,
      mutation: "run_next",
      runNext: true,
      queueRevision: s.queueRevision + 1,
    },
  });
}

export function refreshRequired() {
  return new HttpError(409, "refresh_required", "Refresh the session before sending this action.");
}

export function stale(s: SessionRow, p: Prompt, code = "queue_conflict") {
  return new HttpError(409, code, "The queue changed. Refresh it before making another change.", {
    version: p.version,
    queueRevision: s.queueRevision,
  });
}

/** The caller owns the operation key and session lock and checked all action grants. */
export async function changePrompt(
  tx: Tx,
  { startDeps, svc, core }: WorkSessionControllerDeps,
  actor: WorkSessionActor,
  s: SessionRow,
  promptId: string,
  change: UpdatePromptRequest,
  checkText: typeof assertNotSlashCommand,
  /** The bot whose proposal the actor approved; its words are never taken for the actor's own (ADR-0135). */
  proposedByAgentId?: string,
) {
  const scope = and(eq(workPrompts.organizationId, s.organizationId), eq(workPrompts.workSessionId, s.id));
  const [p] = await tx
    .select()
    .from(workPrompts)
    .where(and(scope, eq(workPrompts.id, promptId)))
    .for("update");
  if (!p) throw notFound("Prompt not found");
  if (change.body !== undefined && !humanAuthor(p, actor.userId))
    throw new AuthzDeniedError({
      permission: "work_session.queue",
      layer: "resource",
      reason: "prompt_author_required",
    });
  if (!change.operationId || !change.expectedVersion || !change.expectedQueueRevision)
    throw refreshRequired();
  const verb = change.status
    ? "cancel"
    : change.body !== undefined
      ? "edit"
      : change.priority !== undefined
        ? "priority"
        : change.runNext !== undefined
          ? "run_next"
          : "reorder";
  const { operationId, ...payload } = change;
  const { operation, prior } = await promptOperation(tx, startDeps.core, actor, {
    verb,
    targetId: p.id,
    operationId,
    payload: { sessionId: s.id, ...payload },
  });
  if (prior) {
    if (prior.promptId !== p.id || prior.workSessionId !== s.id) throw stale(s, p);
    return;
  }
  if (p.status !== "queued" || p.steeredInto || s.status === "archived")
    throw stale(s, p, "prompt_not_queued");
  if (p.tainted && (await awaitingHandoff(tx, s.id)) === p.id) {
    if (!change.status) throw stale(s, p, "launch_bound");
    await closeLaunch(tx, s.id);
  }
  if (change.expectedVersion !== p.version || change.expectedQueueRevision !== s.queueRevision)
    throw stale(s, p);
  if (change.body !== undefined) {
    if (!unstarted(p, !!p.executionGrant)) throw stale(s, p, "prompt_already_dispatched");
    checkText(change.body, s.runtime);
  }
  const updates = new Map<string, { before: Prompt; patch: Partial<Prompt> }>();
  if (change.body !== undefined)
    updates.set(p.id, { before: p, patch: { body: change.body, ...excludedPromptOrigin } });
  else if (change.status)
    updates.set(p.id, {
      before: p,
      patch: { status: "cancelled", runNext: false, completedAt: new Date().toISOString() },
    });
  else {
    if (change.index === undefined && !(await mayJump(tx, svc, s, actor.userId))) throw othersWaiting();
    const ordered = await waitingRows(tx, s, {
      id: p.id,
      runNext: change.runNext,
      priority: change.priority,
    });
    if (change.index !== undefined) {
      const index = operationId ? change.index : Math.min(change.index, ordered.length - 1);
      const other = ordered[index];
      if (!other || other.priority !== p.priority || other.runNext !== p.runNext)
        throw stale(s, p, "priority_band");
      // Without the right over other people's messages, only the places one's own already hold change hands.
      const slots = (await movesOthers(tx, svc, s, actor.userId))
        ? ordered.map((_, i) => i)
        : ordered.flatMap((row, i) => (queuedPromptOf(row, actor.userId) === "own" ? [i] : []));
      if (!slots.includes(index)) throw othersWaiting();
      const moved = slots.map((i) => ordered[i]!).filter((row) => row.id !== p.id);
      moved.splice(slots.indexOf(index), 0, p);
      for (const [n, i] of slots.entries()) ordered[i] = moved[n]!;
    }
    const base = firstPosition(ordered);
    for (const [i, row] of ordered.entries()) {
      const target = row.id === p.id;
      const runNext = target
        ? (change.runNext ?? row.runNext)
        : change.runNext === true
          ? false
          : row.runNext;
      const priority = target ? (change.priority ?? row.priority) : row.priority;
      if (target || row.position !== base + i || runNext !== row.runNext)
        updates.set(row.id, { before: row, patch: { position: base + i, priority, runNext } });
    }
  }
  const revision = await advanceQueue(tx, s);
  const saved = new Map<string, Prompt>();
  // Retire the displaced pin before setting the new unique slot. Publish
  // later in canonical order, with one common revision across all rows.
  for (const { before, patch } of [...updates.values()].sort(
    (a, b) => Number(b.before.runNext) - Number(a.before.runNext),
  )) {
    const { organizationId, workSessionId, id, version, body, priority, position, runNext } = before;
    await tx.insert(workPromptRevisions).values({
      organizationId,
      workSessionId,
      promptId: id,
      actorUserId: actor.userId,
      queueRevision: s.queueRevision,
      version,
      body,
      priority,
      position,
      runNext,
    });
    const [row] = await tx
      .update(workPrompts)
      .set({ ...patch, version: version + 1 })
      .where(
        and(
          scope,
          eq(workPrompts.id, id),
          eq(workPrompts.version, version),
          eq(workPrompts.status, "queued"),
        ),
      )
      .returning();
    if (!row) throw stale(s, before);
    saved.set(id, row);
  }
  for (const id of updates.keys()) await svc.emitPrompt(tx, saved.get(id)!, revision);
  await recordPromptOperation(tx, operation, s.id, p.id);
  await core.audit.record(tx, {
    action:
      verb === "cancel"
        ? "work_prompt.cancelled"
        : verb === "edit"
          ? "work_prompt.edited"
          : "work_prompt.reordered",
    deviceId: s.deviceId,
    resourceType: "work_prompt",
    resourceId: p.id,
    sessionId: s.id,
    metadata: {
      ...transitionIdentity(saved.get(p.id)!),
      mutationOperationId: operation.operationId,
      queueRevision: revision,
      mutation: verb,
      ...(proposedByAgentId ? { proposedByAgentId } : {}),
      priority: saved.get(p.id)!.priority,
      runNext: saved.get(p.id)!.runNext,
      position: saved.get(p.id)!.position,
      ...(verb === "cancel"
        ? { cancelledBy: actor.userId }
        : verb === "edit"
          ? { editedBy: actor.userId }
          : { movedBy: actor.userId }),
    },
  });
  if (change.status && p.requestedMode === "interrupt") await settleInterrupts(tx, core.audit, s.id);
  await svc.emitSession(tx, s.id);
}
