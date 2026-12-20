import { SessionSkillsView, type SkillScope } from "@ocw/contracts";
import { devices, type Tx, workProjectRepos, workSessions } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { AuthzDeniedError, type PermissionService, type ResourceFacts } from "../organization";
import { effectiveSkillsForUser, type SkillsModule, sessionSkillSet, skillsForAudience } from "../skills";
import { sessionFacts } from "./facts";
import { sessionNotFound } from "./hidden";
import type { SessionRow } from "./service";
import { skillsPending } from "./skills-refresh";

const SessionParams = z.object({ id: z.uuid() });
const SESSION_NOT_FOUND = "Work session not found";
/** The contract's cap on a listed version string (`SessionSkillsView.skills[].version`). */
const VERSION_MAX = 32;

type ListedRow = {
  version_id: string;
  outside_content: boolean;
  skill_id: string;
  title: string;
  scope: SkillScope;
  semver: string;
};

/**
 * `GET /api/v1/work-sessions/:id/skills` [07.27-31] (D-23, D-24, D-37; UI-SPEC § 12, R18, U-24): the skills a Work Zone
 * session loaded, as the viewer may see them. A per-viewer surface (never on `ws:`), `cache-control: no-store`:
 *
 * - `work_session.read` on the session's facts, every denial (another organization, someone outside the audience)
 *   the same 404 as a missing id; an admin reads through the resolver's admin rule, with no audit row (only the session
 *   open writes one);
 * - `runtime_too_old` when the device never announced `hello.skills`; otherwise the loaded bundle is the one the device
 *   acked, else (a start not acked yet) the planned one: `none` without one, `pending` while the device has not acked
 *   the planned bundle, `loaded` once it has;
 * - each skill of that bundle the viewer may read (`skillsForAudience` over the viewer alone, through the viewer's
 *   own transaction) is listed with its id, title, scope, version and whether a rule of the creator's requires it; every
 *   other one is only counted in `hidden` (never both);
 * - `shared` = the session's audience is not its creator alone; `deviceOwner` = the viewer owns the session's device.
 *
 * Never a path, an object key, a bundle id or hash, a file or a body.
 */
export function registerSessionSkillRoutes(
  app: App,
  core: Core,
  deps: { perms: PermissionService; skills: SkillsModule },
): void {
  const { perms } = deps;
  const user = { config: { authz: "user" as const }, preHandler: core.identity.requireUser };

  /** The session, readable by the caller (else the 404 of a missing session), and the caller's facts on it. */
  async function readable(
    req: FastifyRequest,
    tx: Tx,
    id: string,
  ): Promise<{ s: SessionRow; facts: ResourceFacts }> {
    const [s] = await tx.select().from(workSessions).where(eq(workSessions.id, id));
    if (!s) return sessionNotFound(tx, id, SESSION_NOT_FOUND);
    const facts = await sessionFacts(tx, authOf(req).userId, s);
    await perms.assertCan(req, tx, "work_session.read", facts, { hideAs404: true }).catch((err) => {
      if (err instanceof AuthzDeniedError && err.hidden) {
        throw new AuthzDeniedError(err.denial, { hideAs404: true, message: SESSION_NOT_FOUND });
      }
      throw err;
    });
    return { s, facts };
  }

  app.get(
    "/work-sessions/:id/skills",
    {
      ...user,
      schema: { tags: ["work-session"], params: SessionParams, response: { 200: SessionSkillsView } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) => sessionSkillsView(req, tx, req.params.id));
    },
  );

  async function sessionSkillsView(req: FastifyRequest, tx: Tx, id: string): Promise<SessionSkillsView> {
    const viewer = authOf(req).userId;
    const { s, facts } = await readable(req, tx, id);
    const deviceOwner = facts.relations.has("device_owner");
    const empty = { skills: [], hidden: 0, deviceOwner };

    const [repo] = await tx
      .select({ unitId: workProjectRepos.unitId })
      .from(workProjectRepos)
      .where(eq(workProjectRepos.projectId, s.projectId))
      .limit(1);
    const projectUnitId = repo?.unitId ?? null;
    const { solo } = await sessionSkillSet(tx, {
      organizationId: s.organizationId,
      sessionId: s.id,
      creatorUserId: s.createdBy,
      projectUnitId,
      startedByAgentId: s.startedByAgentId,
    });
    const shared = !solo;

    const [d] = await tx
      .select({ skills: devices.skillsVersion })
      .from(devices)
      .where(eq(devices.id, s.deviceId));
    if (!d || d.skills === null) return { state: "runtime_too_old", ...empty, shared };
    const loaded = s.skillBundleAppliedId ?? s.skillBundleId;
    if (loaded === null) return { state: "none", ...empty, shared };

    // Every version of the bundle counts; the viewer's own transaction reads only the skills it may (RLS).
    const total = await tx.execute(
      sql`select coalesce(cardinality(version_ids), 0)::int as n from app.skill_bundles where id = ${loaded}::uuid`,
    );
    const count = (total.rows[0] as { n: number } | undefined)?.n ?? 0;
    const rows = (
      await tx.execute(sql`
        select distinct v.id::text as version_id,v.outside_content,v.skill_id::text as skill_id, k.title, k.scope, v.semver
          from app.skill_bundles b
          cross join lateral unnest(b.version_ids) as vid
          join app.skill_versions v on v.id = vid
          join app.skills k on k.id = v.skill_id
         where b.id = ${loaded}::uuid`)
    ).rows as ListedRow[];
    const mayRead = await skillsForAudience(tx, {
      skillIds: rows.map((r) => r.skill_id),
      userIds: [viewer],
      unbounded: false,
    });
    const required = new Set(
      (await effectiveSkillsForUser(tx, { userId: s.createdBy, projectUnitId }))
        .filter((k) => k.mandatory)
        .map((k) => k.skillId),
    );
    const skills = rows
      .filter((r) => mayRead.has(r.skill_id))
      .sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : a.skill_id < b.skill_id ? -1 : 1))
      .map((r) => ({
        id: r.skill_id,
        title: r.title,
        scope: r.scope,
        version: r.semver.slice(0, VERSION_MAX),
        required: required.has(r.skill_id),
        ...(viewer === s.createdBy &&
        !s.startedByAgentId &&
        s.status !== "archived" &&
        !skillsPending(s) &&
        s.skillBundleAppliedId &&
        !r.outside_content
          ? { feedbackVersionId: r.version_id }
          : {}),
      }));
    return {
      state: skillsPending(s) ? "pending" : "loaded",
      skills,
      hidden: Math.max(0, count - skills.length),
      shared,
      deviceOwner,
    };
  }
}
