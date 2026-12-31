import {
  BOT_WORK_ZONE_LIMITS,
  type BotWorkSessionReadModel,
  CONTEXT_SESSION_ITEMS_MAX,
  DIFF_FILE_LIMIT,
  DiffFile,
  onlyRelativePaths,
  type PromptStatus,
  redactSecrets,
  scrubHostPaths,
  sessionErrorSentence,
  userHandle,
  WorkSessionChanges,
  WorkSessionChangesInvalidated,
  type WorkSessionDecider,
} from "@ocw/contracts";
import {
  orgMembers,
  projects,
  streamEvents,
  type Tx,
  tenantOf,
  workApprovals,
  workPrompts,
  workSessions,
} from "@ocw/db";
import { and, asc, count, desc, eq, gt, isNull, lt, lte, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { contextPage } from "../../lib/context-page";
import type { PermissionService, ResourceFacts } from "../organization";
import { createPermissionService } from "../organization";
import { ownBotSession } from "./bot-sessions";
import { sessionFacts, sessionFactsForUsers, sessionOriginNames } from "./facts";
import { type SessionRow, wsTopic } from "./service";
import { mayReadTranscript, transcriptEvent } from "./transcript";

/** Old durable summaries could mix absolute or upward paths with usable rows. Validate the
 * bounded list before retaining a safe subset. A new checkout projection must pass as a whole.
 * Neither bot surface reports a total for the original list. */
function storedChanges(value: unknown) {
  if (
    !value ||
    typeof value !== "object" ||
    !("files" in value) ||
    !Array.isArray(value.files) ||
    value.files.length > DIFF_FILE_LIMIT
  )
    return null;
  if ("baseState" in value || "baseSha" in value || "dirty" in value || "projectLocalId" in value)
    return WorkSessionChanges.safeParse(value);
  const files: DiffFile[] = [];
  for (const entry of value.files as unknown[]) {
    const file = DiffFile.safeParse(entry);
    if (file.success) files.push(file.data);
  }
  if (value.files.length && !files.length) return null;
  return WorkSessionChanges.safeParse({ ...value, files });
}

/**
 * Phase 07.16-17 (D-05, D-10, PD-14, principle 7): what `ocw_work_session_read` answers about a bot's own session.
 * Called in the sponsor's tenant transaction after the Agent Channel route found the bot's own session and claimed the
 * call. Sources, all cut at one snapshot (the stream's `lastSeq` read FIRST, then rows `≤ lastSeq`, the detail route's
 * order, so nothing committed in between is half in the answer):
 *
 * - `stream_events` of `ws:<id>`, type `work_session.event`: the `assistant.message` texts with `seq > cursor`, newest
 *   last, Σ ≤ `readOutputChars` with the tail kept (`truncated`); the latest `tool.started` (name, summary) with their
 *   `tool.completed` (ok), never their output. `assistant.delta` is never persisted, so it never shows here.
 * - the latest `work_session.changes`: ≤ `readFiles` files, every path re-filtered with `onlyRelativePaths` (the
 *   device's `contain()` ran first; the server never trusts it alone).
 * - `work_approvals` pending: tool, ≤ `readApprovalPaths` relative paths, summary. The bot cannot decide them (P3): the
 *   answer names up to three `deciders` instead (D-10, `sessionDeciders`).
 * - `work_prompts`: counts by status and the bot's own prompts (`author_agent_id`), by id: never a person's prompt text.
 * - the session's `lastError` when it failed (≤ `errorChars`).
 *
 * Every text passes `redactSecrets` before it is measured or cut, so the bounds hold on what is returned. No absolute
 * host path, URL or person's prompt can be expressed by the answer (the contract's `RelativePath` fields).
 */

export interface BotReadDeps {
  core: Pick<Core, "realtime">;
  perms: PermissionService;
}

export interface BotReadParams {
  /** The bot's own session (`ownBotSession`). */
  session: SessionRow;
  /** The session's sponsor (`bot_work_sessions.sponsor_user_id`): the first decider. */
  sponsorUserId: string;
  /** The bot reading: only its own prompts are listed. Absent (ADR-0129) = the person's own read, under their rights. */
  agentId?: string;
  /** A stream seq; absent = from the start. */
  cursor?: number;
}

/** How many tool events one read looks at (the newest first): enough to name the latest `readTools` tool uses. */
const TOOL_WINDOW = 200;

const L = BOT_WORK_ZONE_LIMITS;
const NAME_MAX = 200;
/** The contract's bound on the number of output texts. */
const OUTPUT_TEXTS_MAX = 50;

/** A text as the bot may read it: secrets redacted first, then bounded. */
const clean = (text: string, max: number) => redactSecrets(text).slice(0, max);

/**
 * The `assistant.message` texts of `rows` (newest first) cut to `budget` characters, the tail kept: the newest text is
 * always whole when it fits, an older one loses its head, anything older is dropped (`truncated`).
 */
function tailTexts(
  rows: ReadonlyArray<{ seq: number; text: string }>,
  budget: number,
  maxTexts: number,
): { texts: Array<{ seq: number; text: string }>; truncated: boolean } {
  const out: Array<{ seq: number; text: string }> = [];
  let left = budget;
  let truncated = rows.length > maxTexts;
  for (const r of rows.slice(0, maxTexts)) {
    if (left <= 0) {
      truncated = true;
      break;
    }
    const text = redactSecrets(r.text);
    if (text.length <= left) {
      out.push({ seq: r.seq, text });
      left -= text.length;
    } else {
      out.push({ seq: r.seq, text: text.slice(text.length - left) });
      left = 0;
      truncated = true;
    }
  }
  return { texts: out.reverse(), truncated };
}

/** Both the bot and its human sponsor must still have the two session
 * rights. The current session row supplies at most one private observation.
 * Legacy rows are checked under the very same decision, never via replay. */
async function currentChanges(
  tx: Tx,
  perms: PermissionService,
  s: SessionRow,
  lastSeq: number,
  userId: string,
  agentId?: string,
) {
  if (s.folderPreparationId || s.checkoutConflict) return null;
  const [row] = await tx
    .select({ seq: streamEvents.seq, payload: streamEvents.payload })
    .from(streamEvents)
    .where(
      and(
        eq(streamEvents.streamId, wsTopic(s.id)),
        eq(streamEvents.type, "work_session.changes"),
        lte(streamEvents.seq, lastSeq),
      ),
    )
    .orderBy(desc(streamEvents.seq))
    .limit(1);
  if (!row) return null;
  const human = await sessionFacts(tx, userId, s);
  const target = agentId ? await sessionFacts(tx, userId, s, undefined, { agentId }) : human;
  const principal = agentId
    ? { kind: "agent" as const, agentId, onBehalfOfUserId: userId }
    : { kind: "user" as const, userId };
  for (const action of ["work_session.read", "work_session.diff_view"] as const) {
    if (!(await perms.decide(tx, principal, action, target, human)).allowed) return null;
  }
  if (!WorkSessionChangesInvalidated.safeParse(row.payload).success) return storedChanges(row.payload);
  const stat = s.diffStat;
  if (!stat || !("lastObservation" in stat)) return null;
  const snapshot = stat.lastObservation;
  if (
    !snapshot ||
    typeof snapshot !== "object" ||
    !("seq" in snapshot) ||
    snapshot.seq !== row.seq ||
    !("changes" in snapshot)
  )
    return null;
  return WorkSessionChanges.safeParse(snapshot.changes);
}

export async function readBotWorkSession(
  tx: Tx,
  deps: BotReadDeps,
  p: BotReadParams,
): Promise<BotWorkSessionReadModel> {
  const s = p.session;
  // Reuse the existing ownership decision, including the bot's right to report and stop.
  const verify = async () => {
    if (tenantOf(tx).userId !== p.sponsorUserId || tenantOf(tx).organizationId !== s.organizationId)
      throw new Error("Session unavailable");
    if (s.startedByAgentId && p.agentId) {
      const own = await ownBotSession(tx, { agentId: p.agentId, workSessionId: s.id });
      if (!own || own.session.mcpBound || own.bot.sponsorUserId !== p.sponsorUserId)
        throw new Error("Session unavailable");
    } else if (!(await mayReadTranscript(tx, deps.perms, s.id, p.sponsorUserId)))
      throw new Error("Session unavailable");
  };
  await verify();
  const topic = wsTopic(s.id);
  // Snapshot cut: lastSeq FIRST, then only rows up to it.
  const lastSeq = await deps.core.realtime.lastSeq(tx, topic);
  const after = Math.min(p.cursor ?? 0, lastSeq);
  const eventType = sql<string>`${streamEvents.payload}->'event'->>'type'`;
  const inSnapshot = and(
    eq(streamEvents.organizationId, tenantOf(tx).organizationId),
    eq(streamEvents.streamId, topic),
    eq(streamEvents.type, "work_session.event"),
    lte(streamEvents.seq, lastSeq),
  );

  const [project] = await tx
    .select({ name: projects.name })
    .from(projects)
    .where(
      and(eq(projects.kind, "folder"), isNull(projects.folderPreparationId), eq(projects.id, s.projectId)),
    )
    .limit(1);

  // Output: the newest `assistant.message` texts after the cursor (one more than the cap tells whether any was left).
  const messageRows = await tx
    .select({ seq: streamEvents.seq, payload: streamEvents.payload })
    .from(streamEvents)
    .where(and(inSnapshot, gt(streamEvents.seq, after), eq(eventType, "assistant.message")))
    .orderBy(desc(streamEvents.seq))
    .limit(OUTPUT_TEXTS_MAX + 1);
  const messages = messageRows.flatMap((r) => {
    const ev = transcriptEvent(r.seq, r.payload)?.event;
    return ev?.type === "assistant.message" ? [{ seq: r.seq, text: ev.text }] : [];
  });
  const output = tailTexts(messages, L.readOutputChars, OUTPUT_TEXTS_MAX);

  // Tools: the latest uses after the cursor, names and summaries, ok from their completion; never their output.
  const toolRows = await tx
    .select({ seq: streamEvents.seq, payload: streamEvents.payload })
    .from(streamEvents)
    .where(
      and(inSnapshot, gt(streamEvents.seq, after), sql`${eventType} in ('tool.started', 'tool.completed')`),
    )
    .orderBy(desc(streamEvents.seq))
    .limit(TOOL_WINDOW);
  const completed = new Map<string, boolean>();
  const started: Array<{ toolUseId: string; name: string; summary: string }> = [];
  for (const r of toolRows) {
    const ev = transcriptEvent(r.seq, r.payload)?.event;
    if (ev?.type === "tool.completed") {
      if (!completed.has(ev.toolUseId)) completed.set(ev.toolUseId, ev.ok);
    } else if (ev?.type === "tool.started" && started.length < L.readTools) {
      started.push({ toolUseId: ev.toolUseId, name: ev.name, summary: ev.summary });
    }
  }
  const tools = started.reverse().map((t) => ({
    name: clean(t.name, 100),
    ok: completed.get(t.toolUseId) ?? null,
    summary: clean(t.summary, L.toolSummaryChars),
  }));

  const parsedChanges = await currentChanges(tx, deps.perms, s, lastSeq, p.sponsorUserId, p.agentId);
  let changes: BotWorkSessionReadModel["changes"] = null;
  if (parsedChanges?.success) {
    const relative = parsedChanges.data.files.filter((f) => onlyRelativePaths([f.path]).length === 1);
    changes = {
      files: relative.slice(0, L.readFiles).map((f) => ({
        path: f.path,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
      })),
      branch: parsedChanges.data.branch === null ? null : clean(parsedChanges.data.branch, NAME_MAX),
      truncated: parsedChanges.data.truncated || relative.length > L.readFiles,
    };
  }

  // Pending runtime approvals, oldest first (the order the runtime waits on them).
  const approvalRows = await tx
    .select({ id: workApprovals.id, request: workApprovals.request })
    .from(workApprovals)
    .where(and(eq(workApprovals.workSessionId, s.id), eq(workApprovals.status, "pending")))
    .orderBy(asc(workApprovals.createdAt))
    .limit(L.readApprovals);
  const approvals = approvalRows.map((a) => ({
    id: a.id,
    tool: clean(a.request.tool, 100),
    paths: onlyRelativePaths(a.request.paths ?? []).slice(0, L.readApprovalPaths),
    summary: clean(a.request.summary, L.toolSummaryChars),
  }));

  // The queue: counts by status, and the bot's own prompts by id (never a person's text, never any text).
  const counts = await tx
    .select({ status: workPrompts.status, n: count() })
    .from(workPrompts)
    .where(eq(workPrompts.workSessionId, s.id))
    .groupBy(workPrompts.status);
  const n = (...statuses: PromptStatus[]) =>
    counts.filter((c) => statuses.includes(c.status)).reduce((t, c) => t + Number(c.n), 0);
  const mine = p.agentId
    ? await tx
        .select({ id: workPrompts.id, status: workPrompts.status, position: workPrompts.position })
        .from(workPrompts)
        .where(and(eq(workPrompts.workSessionId, s.id), eq(workPrompts.authorAgentId, p.agentId)))
        .orderBy(desc(workPrompts.position), desc(workPrompts.createdAt))
        .limit(L.readMine)
    : [];

  const deciders = await sessionDeciders(tx, deps.perms, { session: s, sponsorUserId: p.sponsorUserId });
  await verify();
  return {
    session: {
      id: s.id,
      status: s.status,
      runtime: s.runtime,
      model: s.model === null ? null : s.model.slice(0, NAME_MAX),
      mode: s.permissionMode,
      worktree: s.worktree,
      title: clean(s.title, NAME_MAX),
      projectName: (project?.name ?? "").slice(0, NAME_MAX),
      updatedAt: new Date(s.updatedAt).toISOString(),
    },
    queue: {
      queued: n("queued"),
      running: n("dispatched", "running"),
      completed: n("completed"),
      failed: n("failed"),
      cancelled: n("cancelled"),
      mine: mine.reverse(),
    },
    output,
    tools,
    changes,
    approvals,
    deciders,
    error:
      s.status === "failed" && s.lastError ? clean(sessionErrorSentence(s.lastError), L.errorChars) : null,
    cursor: lastSeq,
  };
}

/**
 * The people who may decide the session's runtime approvals (D-10): up to `deciders` active members the resolver allows
 * `work_session.approve` on the session's own facts (`sessionFactsForUsers`, the one builder), the sponsor first, then
 * the device's owner, then the others by display name. The bot names them; it never decides (P3). 07.16-20's wake
 * reuses this list.
 */
export async function sessionDeciders(
  tx: Tx,
  perms: PermissionService,
  p: { session: Pick<SessionRow, "id" | "createdBy" | "deviceId">; sponsorUserId: string },
): Promise<WorkSessionDecider[]> {
  const members = await tx
    .select({ userId: orgMembers.userId, displayName: orgMembers.displayName, email: orgMembers.email })
    .from(orgMembers)
    .where(isNull(orgMembers.deactivatedAt));
  if (members.length === 0) return [];
  const ids = members.map((m) => m.userId);
  const facts = await sessionFactsForUsers(tx, p.session, ids);
  const allowed = new Set(
    await perms.usersAllowed(tx, {
      candidates: ids,
      permission: "work_session.approve",
      resourceFor: (id) => facts.get(id) as ResourceFacts,
    }),
  );
  const ownerRow = await tx.execute(
    sql`select sh.owner::text as owner from app.work_session_shape(${p.session.id}::uuid) sh`,
  );
  const owner = (ownerRow.rows[0] as { owner: string | null } | undefined)?.owner ?? null;
  const rank = (id: string) => (id === p.sponsorUserId ? 0 : id === owner ? 1 : 2);
  return members
    .filter((m) => allowed.has(m.userId))
    .sort(
      (a, b) =>
        rank(a.userId) - rank(b.userId) ||
        a.displayName.localeCompare(b.displayName, "en", { sensitivity: "base" }),
    )
    .slice(0, L.deciders)
    .map((m) => ({
      id: m.userId,
      handle: userHandle({ displayName: m.displayName, email: m.email }).slice(0, 64),
      displayName: m.displayName.slice(0, NAME_MAX),
    }));
}

/** Batched per-viewer labels for attached sessions. Use the same audience and resolver as origin chips. */
export function contextSessionNames(tx: Tx, core: Core, viewerId: string, ids: string[]) {
  return sessionOriginNames(createPermissionService(core))(tx, viewerId, ids);
}

/** A person attached this session. This grants no control of it, no transcript of prompts and no approval payloads. */
export async function readSessionForPerson(
  tx: Tx,
  core: Core,
  p: { viewerId: string; sessionId: string; before?: number | undefined },
) {
  const [session] = await tx.select().from(workSessions).where(eq(workSessions.id, p.sessionId));
  if (!session) return null;
  const perms = createPermissionService(core);
  const decision = await perms.decide(
    tx,
    { kind: "user", userId: p.viewerId },
    "work_session.read",
    await sessionFacts(tx, p.viewerId, session),
  );
  if (!decision.allowed) return null;
  const topic = wsTopic(session.id);
  const lastSeq = await core.realtime.lastSeq(tx, topic);
  const snapshot = and(eq(streamEvents.streamId, topic), lte(streamEvents.seq, lastSeq));
  const [project] = await tx
    .select({ name: projects.name })
    .from(projects)
    .where(eq(projects.id, session.projectId));
  const counts = await tx
    .select({ status: workPrompts.status, n: count() })
    .from(workPrompts)
    .where(eq(workPrompts.workSessionId, session.id))
    .groupBy(workPrompts.status);
  const changes = await currentChanges(tx, perms, session, lastSeq, p.viewerId);
  const files = changes?.success
    ? onlyRelativePaths(changes.data.files.map((f) => f.path)).slice(0, L.readFiles)
    : [];
  const heading = [
    session.title,
    session.status,
    project?.name,
    ...counts.map((c) => `${c.status} ${c.n}`),
    ...files,
  ]
    .filter(Boolean)
    .join(" · ");
  const rows = await tx
    .select({ seq: streamEvents.seq, payload: streamEvents.payload })
    .from(streamEvents)
    .where(
      and(
        snapshot,
        p.before !== undefined ? lt(streamEvents.seq, p.before) : undefined,
        eq(streamEvents.type, "work_session.event"),
        sql`${streamEvents.payload}->'event'->>'type' in ('assistant.message','tool.started')`,
      ),
    )
    .orderBy(desc(streamEvents.seq))
    .limit(CONTEXT_SESSION_ITEMS_MAX + 1);
  const safe = (text: string) => scrubHostPaths(redactSecrets(text)).replace(/[\r\n]+/gu, " ");
  const items = rows.flatMap((row) => {
    const event = transcriptEvent(row.seq, row.payload)?.event;
    if (event?.type === "assistant.message") return [{ seq: row.seq, text: safe(event.text) }];
    if (event?.type === "tool.started")
      return [{ seq: row.seq, text: safe(`${event.name} ${event.summary}`) }];
    return [];
  });
  if (!(await mayReadTranscript(tx, perms, session.id, p.viewerId))) return null;
  return contextPage(items, CONTEXT_SESSION_ITEMS_MAX, safe(heading));
}
