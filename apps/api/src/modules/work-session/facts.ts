import type { SessionAudienceInput, WorkSessionTemplate } from "@ocw/contracts";
import { type Tx, workSessions } from "@ocw/db";
import { inArray, type SQL, sql } from "drizzle-orm";
import type { OriginNameResolver, OriginNameResult } from "../../lib/origin-names";
import { type PermissionService, type ResourceFacts, uuidArray, workSessionResource } from "../organization";
import { checkMcpAudience } from "./mcp-audience";

type SessionRef = Pick<typeof workSessions.$inferSelect, "id" | "createdBy" | "deviceId">;

/**
 * The audience facts of `userId` on the session of the current `work_sessions` row (lists): the only place in the API
 * that calls the SQL rule, with `sessionFacts` and `sessionFactsForUsers` below.
 */
export const sessionAccessSql = (userId: string): SQL<string[]> =>
  sql<string[]>`app.work_session_access(${workSessions.id}, ${userId}::uuid)`;

/** People eligible for the device audience of a personal project draft. */
export async function draftDeviceViewers(tx: Tx, draft: SessionRef): Promise<string[]> {
  // An editor with device access is still eligible. The enumerator reports
  // 'owner' first for the draft, so check that editor's independent viewer fact.
  const res = await tx.execute(sql`
    select user_id::text as user_id from app.work_session_viewers(${draft.id}::uuid)
    where reason = 'device'
       or (reason = 'owner' and 'viewer' = any(app.work_session_access(${draft.id}::uuid, user_id)))`);
  return (res.rows as Array<{ user_id: string }>).map((r) => r.user_id);
}

/** Only a server-selected subject can contribute a ceiling. Never carry a previous viewer's decision. */
export const sessionTemplateSql = (userId: string) =>
  sql<WorkSessionTemplate | null>`app.work_session_template(${workSessions.id}, 'user', ${userId}::uuid)`;

/**
 * One session row as the resolver needs it (Phase 07.9, C-01): the device's owner and revocation (Device layer, D-11),
 * the team project's unit path (`[]` for a personal project; unit rules, module rows and lead grants reach the session
 * through it) and the principal's audience facts from `app.work_session_access` (the one SQL rule, P-03).
 */
export interface SessionFactsRow {
  sessionId?: string;
  sessionMissing?: boolean;
  sessionTemplate?: WorkSessionTemplate;
  createdBy: string | null;
  deviceOwnerUserId: string | null;
  deviceRevoked: boolean;
  unitPath: readonly string[];
  access: readonly string[];
}

/**
 * Per-principal facts supplied by the server for this decision only. The file authority must
 * recheck membership, access and the exact grant against the independent target on every use.
 * Never populate these from a request, a device event or another participant's assignment.
 */
type SessionPermissionContext = Pick<
  ResourceFacts,
  "sessionTemplate" | "fileId" | "sessionFile" | "queuedPrompt"
> & {
  /** Independent agent decision. Its sponsor is checked separately with the ordinary user facts. */
  agentId?: string;
};

/**
 * THE builder of a session resource (Pitfall 3): every reader (list, detail, prompts, commands, interrupt, approvals,
 * settings, controls, diff, archive, attachments, the `ws:` authorizer) gets its facts from here, through
 * `sessionFacts`, `sessionFactsForUsers` or `WorkSessionService.readableSessions`, so the audience is never copied.
 */
export function sessionResourceOf(
  row: SessionFactsRow,
  userId: string | null,
  tool?: string,
  context?: SessionPermissionContext,
): ResourceFacts {
  return workSessionResource(
    {
      createdBy: row.createdBy,
      deviceOwnerUserId: row.deviceOwnerUserId,
      deviceRevoked: row.deviceRevoked,
      access: row.access,
      unitPath: row.unitPath,
      sessionId: row.sessionId,
      sessionMissing: row.sessionMissing,
      sessionTemplate: row.sessionTemplate ?? context?.sessionTemplate,
      queuedPrompt: context?.queuedPrompt,
      fileId: context?.fileId,
      sessionFile: context?.sessionFile,
      tool: tool ?? null,
    },
    userId,
  );
}

/** The session's own facts (device, project path), shared by every user it is decided for. */
interface SessionShape {
  owner: string | null;
  revoked: boolean;
  unit_path: string[] | null;
  template: WorkSessionTemplate | null;
}

const fromShape = (
  s: SessionRef,
  shape: SessionShape | undefined,
  userId: string,
  access: readonly string[],
): SessionFactsRow => ({
  sessionId: s.id,
  sessionMissing: !shape,
  sessionTemplate: shape?.template ?? undefined,
  // A delayed job or subscription can hold a reference from before an ownership transfer.
  // Only the current audience query can name this user as the creator.
  createdBy: access.includes("creator") || access.includes("creator_left") ? userId : null,
  deviceOwnerUserId: shape?.owner ?? null,
  // A session whose device row is gone is treated as on a revoked device (fail closed, as before).
  deviceRevoked: !shape || shape.revoked,
  unitPath: shape?.unit_path ?? [],
  access,
});

/**
 * The device and team-project facts of a session (`app.work_session_shape`, definer, scoped to the tenant). Not read
 * through the caller's RLS: under the audience backstop (07.9-12) a caller outside the audience sees no row, and
 * `sessionFactsForUsers` decides OTHER people (who still reads after a change, the fan-out), whose facts must not
 * depend on the caller's own audience. Ids and the revoked flag only.
 */
const shapeSql = (sessionId: string) => sql`
  select sh.owner, sh.revoked, sh.unit_path::text[] as unit_path from app.work_session_shape(${sessionId}::uuid) sh`;

/**
 * Resolver facts for one person on one session: relations (creator, device owner, viewer), states (revoked device,
 * creator who left), the team project's path and, for approvals, the tool the request would run (Tool layer). One query.
 */
export async function sessionFacts(
  tx: Tx,
  userId: string,
  s: SessionRef,
  tool?: string,
  context?: SessionPermissionContext,
): Promise<ResourceFacts> {
  const res = await tx.execute(sql`
    select shape.*, app.work_session_access(${s.id}::uuid, ${userId}::uuid) as access,
           app.work_session_template(${s.id}::uuid, ${context?.agentId ? "agent" : "user"},
                                     ${context?.agentId ?? userId}::uuid) as template
      from (${shapeSql(s.id)}) shape`);
  const row = res.rows[0] as (SessionShape & { access: string[] | null }) | undefined;
  return sessionResourceOf(
    fromShape(s, row, userId, await checkMcpAudience(tx, s.id, userId, row?.access ?? [])),
    userId,
    tool,
    context,
  );
}

/**
 * The same facts for many people at once (live fan-out, re-authorization): one query over the ids, so every person is
 * decided by the same rule as the request routes. The SQL rule returns no access for inactive members,
 * and a missing session shape prevents even an administrator from reaching across tenants.
 */
export async function sessionFactsForUsers(
  tx: Tx,
  s: SessionRef,
  userIds: readonly string[],
): Promise<Map<string, ResourceFacts>> {
  return (await sessionFactsForSessions(tx, [s], userIds)).get(s.id) ?? new Map();
}

/**
 * The facts of many people on many sessions (the per-user delivery, WINDOWS #311), by session id then user id: ONE
 * query for the whole set, the rule called once per (session, person) exactly as `sessionFactsForUsers` calls it, each
 * session's shape read once. A session outside the tenant gets no device facts (fail closed).
 */
export async function sessionFactsForSessions(
  tx: Tx,
  sessions: readonly SessionRef[],
  userIds: readonly string[],
  tool?: string,
): Promise<Map<string, Map<string, ResourceFacts>>> {
  const out = new Map<string, Map<string, ResourceFacts>>();
  for (const s of sessions) out.set(s.id, new Map());
  // By the id PostgreSQL prints (lower case), whatever case the caller's id has.
  const byId = new Map(sessions.map((s) => [s.id.toLowerCase(), s]));
  const users = [...new Set(userIds)];
  if (byId.size === 0 || users.length === 0) return out;
  const res = await tx.execute(sql`
    with shape as materialized (
      select s.id, sh.owner, sh.revoked, sh.unit_path::text[] as unit_path
        from unnest(${uuidArray([...byId.keys()])}) as s(id)
        left join lateral app.work_session_shape(s.id) sh on true)
    select shape.id::text as session_id, u.id::text as user_id, shape.owner, shape.revoked, shape.unit_path,
           app.work_session_access(shape.id, u.id) as access,
           app.work_session_template(shape.id, 'user', u.id) as template
      from shape cross join unnest(${uuidArray(users)}) as u(id)`);
  type Row = Omit<SessionShape, "revoked"> & {
    revoked: boolean | null;
    session_id: string;
    user_id: string;
    access: string[] | null;
  };
  for (const r of res.rows as Row[]) {
    const s = byId.get(r.session_id);
    if (!s) continue;
    // No shape row (the session is not in this tenant): no device facts, fail closed.
    const shape = r.revoked === null ? undefined : { ...r, revoked: r.revoked };
    out
      .get(s.id)
      ?.set(
        r.user_id,
        sessionResourceOf(
          fromShape(s, shape, r.user_id, await checkMcpAudience(tx, s.id, r.user_id, r.access ?? [])),
          r.user_id,
          tool,
        ),
      );
  }
  return out;
}

/**
 * 07.23-20 (D-07, R8): the origin chip names of Work Zone sessions (a bot's wake replies carry the session id) for
 * `viewerUserId`: the session's title when the resolver allows `work_session.read` on it, with the facts of the one
 * builder above, else null. The lookup runs under the viewer's RLS (the 07.9-12 audience backstop): a session outside
 * their audience is not even found, and gets `null` like any refusal.
 */
export function sessionOriginNames(perms: PermissionService): OriginNameResolver {
  return async (tx, viewerUserId, refIds) => {
    const out = new Map<string, OriginNameResult>();
    for (const id of refIds) out.set(id, { name: null });
    const rows = await tx
      .select({
        id: workSessions.id,
        createdBy: workSessions.createdBy,
        deviceId: workSessions.deviceId,
        title: workSessions.title,
      })
      .from(workSessions)
      .where(inArray(workSessions.id, refIds));
    if (rows.length === 0) return out;
    const facts = await sessionFactsForSessions(tx, rows, [viewerUserId]);
    // A session without facts (not expected: the lookup above is in this tenant) is never named.
    const decidable = rows.flatMap((r) => {
      const f = facts.get(r.id)?.get(viewerUserId);
      return f ? [{ ...r, facts: f }] : [];
    });
    const allowed = await perms.filterFor(
      tx,
      { kind: "user", userId: viewerUserId },
      decidable,
      "work_session.read",
      (r) => r.facts,
    );
    for (const r of allowed) out.set(r.id, { name: r.title });
    return out;
  };
}

/** A sealed session can only retain readers with a current binding and source access. */
export async function checkMcpChange(tx: Tx, s: SessionRef, input: SessionAudienceInput) {
  if (input.kind === "people") {
    for (const id of input.userIds) {
      const a = await tx.execute(sql`select app.work_session_access(${s.id}::uuid,${id}::uuid) as access`);
      const access = a.rows[0]?.access as string[] | undefined;
      if (
        !access?.includes("mcp_bound") ||
        !(await checkMcpAudience(tx, s.id, id, access)).includes("mcp_bound")
      )
        return false;
    }
    return true;
  }
  // A dynamic audience cannot establish a smaller set of readers.
  return input.kind === "owner";
}
