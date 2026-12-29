import {
  type Permission,
  type TeamProjectRef,
  WORK_SESSION_GRAINS,
  WORK_SESSION_TURN_WINDOW_MS,
  type WorkSession,
  type WorkSessionAttention,
} from "@ocw/contracts";
import { type Tx, workPrompts, workSessions } from "@ocw/db";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { type ResourceFacts, type UsersDecider, uuidArray, workProjectResource } from "../organization";
import { answersPending, pendingApprovers } from "./browser-grant";

/**
 * Per-viewer session fields (Phase 07.10, PD-03, PD-04, PD-05; UI-SPEC R2).
 *
 * - The team project (PD-04): named to a person only when the resolver lets them open that project
 *   (`work_session.read` on its `work_project` resource, built from `app.work_project_access`: the decision
 *   `GET /projects` makes for 07.9 D-14) or when they created the session (D-12: a creator who left keeps the name).
 *   Anyone else who reads the session (the device owner outside the project, D-11; a person granted the session alone)
 *   gets `teamProject: null` and `teamProjectHidden: true`.
 * - Attention (PD-05): `approval` when the session has a pending approval and the resolver lets this person decide it
 *   (`work_session.approve` on their session facts, built by `facts.ts`: the detail's `viewerCan` decision);
 *   `lastTurnEndedAt` when the session's last finished turn ran this person's prompt.
 * - Rename (07.13.1.1 WR-03): `canRename` when the resolver lets this person `work_session.configure` the session (the
 *   rename PATCH's decision) and it is not archived, decided in memory on the facts already built (no query).
 * - Archive (07.13.1.1.2 D-05): `canArchive` when the resolver lets this person `work_session.archive` the session (the
 *   archive route's decision) and it is not archived, decided the same way, so the row menus offer Archive only then.
 *
 * These fields travel only on a viewer's own surfaces: the list and the detail (shaped for the requester) and each
 * `user:` frame (shaped for its recipient). The shared `ws:` stream and the public `WorkSessionService.session` /
 * `sessions` carry the viewer-neutral DTO (`withoutViewerFields`): a surface that forgets the shaping answers less,
 * never more. The visibility panel (`visibility.ts`, 07.10-07) names the project with the same decision
 * (`projectNamedFor`). The decisions are taken by the resolver, never by reading a role; the list and the delivery
 * batch the project access (one query per list or batch).
 */

/** A session's team project as the shaping needs it (its unit path decides module and unit rules); never sent as is. */
export interface SessionProject {
  id: string;
  name: string;
  path: readonly string[];
}

/** One session to shape: its DTO (shaped fields are replaced) and its team project, null for a personal repository. */
export interface ShapeSource {
  /** Internal only. Never infer access from a hidden join. */
  folderReserved?: boolean;
  dto: WorkSession;
  project: SessionProject | null;
}

/** One session shaped for one viewer: with that viewer's resolver facts on it (`facts.ts`). */
export interface ViewerSource extends ShapeSource {
  facts: ResourceFacts;
}

/** One delivered session: its recipients and each recipient's resolver facts on it (`sessionFactsForUsers`). */
export interface DeliverySource extends ShapeSource {
  recipients: readonly string[];
  facts: ReadonlyMap<string, ResourceFacts>;
}

/** What one viewer reads of one session beyond the neutral DTO. */
export interface ViewerFields {
  teamProject: TeamProjectRef | null;
  /** True only when the session has a team project this viewer may not see named. */
  teamProjectHidden: boolean;
  attention: WorkSessionAttention;
  /** 07.13.1.1 (WR-03): `work_session.configure` on a session that is not archived (the rename PATCH's decision). */
  canRename: boolean;
  /** 07.13.1.1.2 (D-05): `work_session.archive` on a session that is not archived (the archive route's decision). */
  canArchive: boolean;
  /** Internal decision for both assigned and unassigned sessions. */
  canViewDiff?: boolean;
  /** Current session actions on an assigned participant's own surface. */
  viewerCan?: WorkSession["viewerCan"];
}

/** The request's own decision for its viewer (`perms.filter(req, tx, …)`: principal facts memoized per request). */
export type ViewerFilter = <T>(
  items: readonly T[],
  permission: Permission,
  toResource: (item: T) => ResourceFacts,
) => Promise<T[]>;

const PER_VIEWER_KEYS = [
  "teamProject",
  "teamProjectHidden",
  "attention",
  "canRename",
  "canArchive",
  "viewerCan",
] as const;

/** The viewer-neutral DTO: none of the per-viewer fields (the `ws:` snapshot, the public session readers). */
export function withoutViewerFields(dto: WorkSession): WorkSession {
  const out: Record<string, unknown> = { ...dto, branch: null, diffStat: null };
  for (const k of PER_VIEWER_KEYS) delete out[k];
  return out as WorkSession;
}

/** The DTO as `fields`' viewer reads it. Pure. */
export function withViewerFields(dto: WorkSession, fields: ViewerFields): WorkSession {
  return {
    ...withoutViewerFields(dto),
    ...(fields.canViewDiff ? { branch: dto.branch, diffStat: dto.diffStat } : {}),
    teamProject: fields.teamProject,
    ...(fields.teamProjectHidden ? { teamProjectHidden: true } : {}),
    attention: fields.attention,
    canRename: fields.canRename,
    canArchive: fields.canArchive,
    ...(fields.viewerCan ? { viewerCan: fields.viewerCan } : {}),
  };
}

/** What a viewer may do from the session's menus: `canRename` (Rename; Settle uses the same decision), `canArchive`. */
type ViewerRights = Pick<ViewerFields, "canRename" | "canArchive" | "viewerCan" | "canViewDiff">;

// Downloads require a decision for a particular file. These surfaces have only session facts.
const sessionActions = Object.values(WORK_SESSION_GRAINS).filter(
  (p) => p !== WORK_SESSION_GRAINS.FILES_DOWNLOAD,
);
type SessionActions = NonNullable<WorkSession["viewerCan"]>;

function fieldsOf(
  project: SessionProject | null,
  named: boolean,
  attention: WorkSessionAttention,
  rights: ViewerRights,
): ViewerFields {
  if (!project) return { teamProject: null, teamProjectHidden: false, attention, ...rights };
  return named
    ? { teamProject: { id: project.id, name: project.name }, teamProjectHidden: false, attention, ...rights }
    : { teamProject: null, teamProjectHidden: true, attention, ...rights };
}

/** Distinct team projects of `sources` (by unit id). */
function distinctProjects(sources: readonly ShapeSource[]): SessionProject[] {
  const out = new Map<string, SessionProject>();
  for (const s of sources) if (s.project && !out.has(s.project.id)) out.set(s.project.id, s.project);
  return [...out.values()];
}

/** The "Your turn" window in seconds, for SQL. */
const TURN_WINDOW_SECONDS = WORK_SESSION_TURN_WINDOW_MS / 1000;

/** A session's last finished turn: who wrote its prompt and when it ended. */
interface LastTurn {
  authorUserId: string;
  endedAt: string;
}

/**
 * The last finished turn of each session (PD-05), in one query for the batch: per session, the most recent prompt
 * that was dispatched and then completed or failed. Queued, dispatched, running and cancelled prompts never count.
 * Only turns that ended within `WORK_SESSION_TURN_WINDOW_MS` are read (07.10-07, LO-01): the client acts on no older
 * one, and the bound keeps the sort to recent prompts on every list and delivery (an admin's archived history too).
 */
async function lastTurns(tx: Tx, sessionIds: readonly string[]): Promise<Map<string, LastTurn>> {
  const out = new Map<string, LastTurn>();
  if (sessionIds.length === 0) return out;
  const rows = await tx
    .selectDistinctOn([workPrompts.workSessionId], {
      sessionId: workPrompts.workSessionId,
      authorUserId: workPrompts.authorUserId,
      completedAt: workPrompts.completedAt,
      sourceId: workPrompts.sourceSessionId,
      parentId: workSessions.parentSessionId,
    })
    .from(workPrompts)
    .leftJoin(workSessions, eq(workSessions.id, workPrompts.workSessionId))
    .where(
      and(
        inArray(workPrompts.workSessionId, [...sessionIds]),
        inArray(workPrompts.status, ["completed", "failed"]),
        isNotNull(workPrompts.dispatchedAt),
        isNotNull(workPrompts.completedAt),
        // 07.13.1.1.4 review WR-07: a joined steer is part of the turn it joined, never a turn of its own.
        isNull(workPrompts.steeredInto),
        sql`${workPrompts.completedAt} > now() - make_interval(secs => ${TURN_WINDOW_SECONDS})`,
      ),
    )
    .orderBy(workPrompts.workSessionId, desc(workPrompts.completedAt), desc(workPrompts.position));
  for (const r of rows) {
    // A child session's task goes back to its parent's agent: it waits on no person (ADR-0158).
    if (r.completedAt === null || (r.sourceId && r.sourceId === r.parentId)) continue;
    out.set(r.sessionId, { authorUserId: r.authorUserId, endedAt: new Date(r.completedAt).toISOString() });
  }
  return out;
}

const lastTurnFor = (turn: LastTurn | undefined, userId: string): string | null =>
  turn && turn.authorUserId === userId ? turn.endedAt : null;

/**
 * The team projects among `projects` that ONE viewer may open (PD-04): `work_session.read` on each project's
 * `work_project` resource, built from `app.work_project_access` (the `GET /projects` decision, 07.9 D-14), through the
 * request's `filter`. One query for every project. Every surface that names a session's project to its reader decides
 * it here (the list, the detail, the visibility panel), so the rule cannot drift between them.
 */
export async function openProjects(
  tx: Tx,
  a: { viewerId: string; projects: readonly SessionProject[]; filter: ViewerFilter },
): Promise<Set<string>> {
  const open = new Set<string>();
  if (a.projects.length === 0) return open;
  const res = await tx.execute(sql`
    select u.id::text as unit_id, app.work_project_access(u.id, ${a.viewerId}::uuid) as access
      from unnest(${uuidArray(a.projects.map((p) => p.id))}) as u(id)`);
  const access = new Map(
    (res.rows as Array<{ unit_id: string; access: string | null }>).map((r) => [r.unit_id, r.access]),
  );
  const allowed = await a.filter(a.projects, "work_session.read", (p) =>
    workProjectResource({ id: p.id, path: p.path, access: access.get(p.id) ?? null }, a.viewerId),
  );
  for (const p of allowed) open.add(p.id);
  return open;
}

/**
 * Whether ONE viewer reads a session's team project named: its creator always (D-12), anyone else only when they may
 * open the project (`openProjects`). A personal repository has no project to name (true).
 */
export async function projectNamedFor(
  tx: Tx,
  a: { viewerId: string; createdBy: string; project: SessionProject | null; filter: ViewerFilter },
): Promise<boolean> {
  if (!a.project || a.createdBy === a.viewerId) return true;
  return (await openProjects(tx, { viewerId: a.viewerId, projects: [a.project], filter: a.filter })).has(
    a.project.id,
  );
}

/**
 * The per-viewer fields of `sessions` for ONE viewer (the list and the detail), by session id. One project-access
 * query over the distinct team projects the viewer did not create a session in and one last-turn query over the
 * sessions, then in-memory resolver decisions through the request's `filter` (one per project, one per session with a
 * pending approval).
 */
export async function loadViewerFields(
  tx: Tx,
  a: { viewerId: string; sessions: readonly ViewerSource[]; filter: ViewerFilter },
): Promise<Map<string, ViewerFields>> {
  const toDecide = distinctProjects(a.sessions.filter((s) => s.dto.createdBy !== a.viewerId));
  const turns = await lastTurns(
    tx,
    a.sessions.map((s) => s.dto.id),
  );
  const open = await openProjects(tx, { viewerId: a.viewerId, projects: toDecide, filter: a.filter });
  // PD-05: the session-level approve decision on the viewer's own facts, only where something is pending; 07.13-21:
  // and only where one pending approval is not another member's alone (a sign-in request, a signed-in page's host).
  const mayApprove = (
    await a.filter(
      a.sessions.filter((s) => s.dto.pendingApprovals > 0),
      "work_session.approve",
      (s) => s.facts,
    )
  ).map((s) => s.dto.id);
  const rules = await pendingApprovers(tx, mayApprove);
  const approves = new Set(mayApprove.filter((id) => answersPending(rules, id, a.viewerId)));
  // 07.13.1.1 (WR-03): the rename PATCH's decision on the facts already built (in memory, no query); 07.13.1.1.2
  // (D-05): the archive route's decision the same way.
  const nonArchived = a.sessions.filter((s) => s.dto.status !== "archived");
  const renames = new Set(
    (await a.filter(nonArchived, "work_session.configure", (s) => s.facts)).map((s) => s.dto.id),
  );
  const archives = new Set(
    (await a.filter(nonArchived, "work_session.archive", (s) => s.facts)).map((s) => s.dto.id),
  );
  const diffs = new Set(
    (
      await a.filter(
        a.sessions.filter((s) => !s.folderReserved),
        WORK_SESSION_GRAINS.DIFF_VIEW,
        (s) => s.facts,
      )
    ).map((s) => s.dto.id),
  );
  // Preserve the original wire shape for unassigned sessions. Reuse the same request facts
  // across every session. An assignment can only narrow an independently allowed action.
  const assigned = a.sessions.filter((s) => !s.folderReserved && s.facts.sessionTemplate !== undefined);
  const actions = new Map<string, SessionActions>(assigned.map((s) => [s.dto.id, []]));
  if (assigned.length) {
    for (const action of sessionActions) {
      const allowed = await a.filter(assigned, action, (s) => s.facts);
      for (const s of allowed) actions.get(s.dto.id)?.push(action);
    }
  }
  const out = new Map<string, ViewerFields>();
  for (const s of a.sessions) {
    const named = s.dto.createdBy === a.viewerId || (s.project !== null && open.has(s.project.id));
    out.set(
      s.dto.id,
      fieldsOf(
        s.project,
        named,
        {
          approval: (!s.folderReserved || s.dto.createdBy === a.viewerId) && approves.has(s.dto.id),
          lastTurnEndedAt: lastTurnFor(turns.get(s.dto.id), a.viewerId),
        },
        {
          canRename: (!s.folderReserved || s.dto.createdBy === a.viewerId) && renames.has(s.dto.id),
          canArchive: !s.folderReserved && archives.has(s.dto.id),
          canViewDiff: diffs.has(s.dto.id),
          viewerCan: actions.get(s.dto.id),
        },
      ),
    );
  }
  return out;
}

/**
 * The per-viewer fields of each delivered session for EACH of its recipients (the `user:` fan-out), by session id then
 * user id. One project-access query over every (project, recipient) pair of the batch and one last-turn query over its
 * sessions; then one in-memory resolver decision per distinct project over its recipients and one per session with a
 * pending approval over its recipients (on the facts the delivery already built), through the delivery's `decider`,
 * which must be loaded with every recipient (one it was not loaded with is never named nor asked: fail closed).
 */
export async function loadViewerFieldsForRecipients(
  tx: Tx,
  decider: UsersDecider,
  deliveries: readonly DeliverySource[],
): Promise<Map<string, Map<string, ViewerFields>>> {
  // Recipients to decide per project: the session's creator is named without a decision (D-12).
  const byProject = new Map<string, { project: SessionProject; users: Set<string> }>();
  for (const d of deliveries) {
    if (!d.project) continue;
    const entry = byProject.get(d.project.id) ?? { project: d.project, users: new Set<string>() };
    for (const uid of d.recipients) if (uid !== d.dto.createdBy) entry.users.add(uid);
    byProject.set(d.project.id, entry);
  }
  const units: string[] = [];
  const users: string[] = [];
  for (const { project, users: us } of byProject.values()) {
    for (const uid of us) {
      units.push(project.id);
      users.push(uid);
    }
  }
  const key = (a: string, b: string) => `${a}:${b}`;
  const open = new Set<string>();
  const turns = await lastTurns(
    tx,
    deliveries.map((d) => d.dto.id),
  );
  if (units.length > 0) {
    const res = await tx.execute(sql`
      select x.unit_id::text as unit_id, x.user_id::text as user_id,
             app.work_project_access(x.unit_id, x.user_id) as access
        from unnest(${uuidArray(units)}, ${uuidArray(users)}) as x(unit_id, user_id)`);
    const access = new Map(
      (res.rows as Array<{ unit_id: string; user_id: string; access: string | null }>).map((r) => [
        key(r.unit_id, r.user_id),
        r.access,
      ]),
    );
    for (const { project, users: us } of byProject.values()) {
      if (us.size === 0) continue;
      const allowed = decider.allowed([...us], "work_session.read", (uid) =>
        workProjectResource(
          { id: project.id, path: project.path, access: access.get(key(project.id, uid)) ?? null },
          uid,
        ),
      );
      for (const uid of allowed) open.add(key(project.id, uid));
    }
  }
  // PD-05: who among each session's recipients may decide its pending approvals, on the facts the delivery built;
  // 07.13-21: a member-only pending approval (a sign-in request, a signed-in page's host) waits on that member alone.
  const withPending = deliveries.filter((d) => d.dto.pendingApprovals > 0 && d.recipients.length > 0);
  const rules = await pendingApprovers(
    tx,
    withPending.map((d) => d.dto.id),
  );
  const approves = new Set<string>();
  for (const d of withPending) {
    const allowed = decider.allowed([...d.recipients], "work_session.approve", (uid) => {
      const f = d.facts.get(uid);
      if (!f) throw new Error("session facts missing for a recipient");
      return f;
    });
    for (const uid of allowed) if (answersPending(rules, d.dto.id, uid)) approves.add(key(d.dto.id, uid));
  }
  // 07.13.1.1 (WR-03): who among each session's recipients may rename it, and 07.13.1.1.2 (D-05) archive it, on the
  // facts the delivery built.
  const renames = new Set<string>();
  const archives = new Set<string>();
  for (const d of deliveries) {
    if (d.dto.status === "archived" || d.recipients.length === 0) continue;
    const factsOf = (uid: string) => {
      const f = d.facts.get(uid);
      if (!f) throw new Error("session facts missing for a recipient");
      return f;
    };
    for (const uid of decider.allowed([...d.recipients], "work_session.configure", factsOf)) {
      renames.add(key(d.dto.id, uid));
    }
    for (const uid of decider.allowed([...d.recipients], "work_session.archive", factsOf)) {
      archives.add(key(d.dto.id, uid));
    }
  }
  const out = new Map<string, Map<string, ViewerFields>>();
  for (const d of deliveries) {
    const perUser = new Map<string, ViewerFields>();
    const diffs = new Set(
      d.folderReserved
        ? []
        : decider.allowed([...d.recipients], WORK_SESSION_GRAINS.DIFF_VIEW, (uid) => d.facts.get(uid)!),
    );
    const assigned = d.folderReserved
      ? []
      : d.recipients.filter((uid) => d.facts.get(uid)?.sessionTemplate !== undefined);
    const actions = new Map<string, SessionActions>(assigned.map((uid) => [uid, []]));
    if (assigned.length) {
      for (const action of sessionActions) {
        const allowed = decider.allowed(assigned, action, (uid) => d.facts.get(uid)!);
        for (const uid of allowed) actions.get(uid)?.push(action);
      }
    }
    for (const uid of d.recipients) {
      const named = uid === d.dto.createdBy || (d.project !== null && open.has(key(d.project.id, uid)));
      perUser.set(
        uid,
        fieldsOf(
          d.project,
          named,
          {
            approval: (!d.folderReserved || uid === d.dto.createdBy) && approves.has(key(d.dto.id, uid)),
            lastTurnEndedAt: lastTurnFor(turns.get(d.dto.id), uid),
          },
          {
            canRename: (!d.folderReserved || uid === d.dto.createdBy) && renames.has(key(d.dto.id, uid)),
            canArchive: !d.folderReserved && archives.has(key(d.dto.id, uid)),
            canViewDiff: diffs.has(uid),
            viewerCan: actions.get(uid),
          },
        ),
      );
    }
    out.set(d.dto.id, perUser);
  }
  return out;
}

/** The live tool offer belongs to a detail read only. Keep it out of the fields
 * used to construct lists, subscriber snapshots and notification payloads. */
export { workspaceStatusForViewer } from "./mcp-principal";
