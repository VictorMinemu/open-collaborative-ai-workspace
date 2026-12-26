import {
  BotSkillCandidate,
  type BotSkillCandidateReason,
  BotSkillsView,
  InstallOnBotRequest,
  PatchInstallRequest,
  STORE_SKILL_LIMITS,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { type SQL, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import { conflict, forbidden, notFound } from "../../lib/errors";
import { findBot, loadBotFacts } from "../bot-capabilities";
import { agentResource, type PermissionService } from "../organization";
import { type EffectiveSkill, effectiveSkillsForAgent, effectiveSkillsForUser } from "./access";
import type { SkillsCtx } from "./index";
import {
  freeInstallSlots,
  installPlaces,
  installSkillFor,
  patchSkillInstall,
  uninstallSkillFor,
} from "./installs";
import { personName, readableSkills, type SkillBase, scopeOf, uuidArray } from "./lists";

/**
 * Phase 07.27-29 (D-17, D-22, D-37, D-58; UI-SPEC § 9; SKL-03): a team bot's skills, installed and removed by whoever
 * may configure the bot. Five routes, each a signed-in member's behind the module grain `skill.use`, `no-store`, in one
 * tenant transaction as the viewer:
 *   - `GET /agents/:id/skills`: the bot's required skills (with the company or unit that requires them) and its
 *     installs (channel, pin), `canConfigure`; a personal agent answers its owner's in-use count only (its skills are
 *     its owner's, N1);
 *   - `GET /agents/:id/skills/candidates?q=`: up to 20 skills the viewer reads, each with the closed reason it cannot be
 *     installed on this bot (personal, scope too narrow, outside content, archived, already there, the cap);
 *   - `POST /agents/:id/skills`, `PATCH /agents/:id/skills/:skillId`, `DELETE /agents/:id/skills/:skillId`: the 07.27-06
 *     install helpers (the cap, the pin rule, the mandatory rule and the audit) after the bot rule and the scope rule.
 *
 * The bot's rights are the bot-accounts rule (`connectors/bot-accounts.ts`): a bot the viewer may not read (`bot.read`:
 * another organization's, a deleted one, someone else's personal agent) is the one 404 `agent_not_found`; writes need
 * `bot.configure` on it (else 403 `not_allowed`). D-58: a team bot takes only company skills and unit skills whose unit
 * covers the bot's unit (never a personal skill, never a project's), decided by `botSkillScopeRefusal` for both the
 * candidates and `POST` (409 `skill_bot_scope`); a version from outside content nobody reviewed is refused
 * (409 `skill_outside_content`). Per-agent skill selection for personal agents is deferred (outline § 2 [43]): `POST` on
 * one answers `skill_bot_scope`. No cell configuration changes: the API lists every turn's skills, so a change shows on
 * the bot's next turn. Names and titles are data in the answer only, never in a log or audit line (the helpers audit ids).
 */

const IdParams = z.object({ id: z.string().max(100) });
const SkillParams = z.object({ id: z.string().max(100), skillId: z.string().max(100) });
const CandidatesQuery = z.strictObject({ q: z.string().max(100).optional() });
const CANDIDATES_MAX = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

type BotRow = NonNullable<Awaited<ReturnType<typeof findBot>>>;

interface BotRights {
  bot: BotRow;
  /** Root → self ids of the bot's unit; empty for an organization-wide bot. */
  unitPath: readonly string[];
  canConfigure: boolean;
}

const botNotFound = () => notFound("Bot not found", "agent_not_found");
const skillNotFound = () => notFound("Skill not found", "skill_not_found");
const notAllowed = () =>
  forbidden("You can't change this bot's skills. Ask whoever configures it.", "not_allowed");
const botScope = () =>
  conflict(
    "This skill can't be installed on this bot: not everyone who talks to it can read it.",
    "skill_bot_scope",
  );
const outsideContent = () => conflict("Outside content: mark it reviewed first", "skill_outside_content");
const alreadyRequired = () => conflict("This skill is already required for this bot", "skill_mandatory");

/** The bot-accounts rule: null when the viewer may not read the bot (404); `canConfigure` = `bot.configure` on it. */
async function botRights(
  tx: Tx,
  perms: PermissionService,
  p: { userId: string; agentId: string },
): Promise<BotRights | null> {
  if (!UUID.test(p.agentId)) return null;
  const bot = await findBot(tx, p.agentId);
  if (!bot) return null;
  const facts = await loadBotFacts(tx, bot);
  const resource = agentResource(facts, p.userId);
  const principal = { kind: "user" as const, userId: p.userId };
  if (!(await perms.decide(tx, principal, "bot.read", resource)).allowed) return null;
  const canConfigure = (await perms.decide(tx, principal, "bot.configure", resource)).allowed;
  return { bot, unitPath: facts.unitPath, canConfigure };
}

/**
 * D-58: why a skill may not be installed on a bot, or null. A personal agent takes no installs (its skills are its
 * owner's); a team bot takes company skills, and unit skills whose unit is the bot's unit or one above it (so every
 * reader of the bot's conversations is inside that unit's subtree); an organization-wide bot takes company skills only.
 */
export function botSkillScopeRefusal(
  bot: { scope: string; unitPath: readonly string[] },
  skill: Pick<SkillBase, "scope" | "scopeUnitId">,
): Extract<BotSkillCandidateReason, "personal_scope" | "audience_too_wide"> | null {
  if (skill.scope === "personal") return "personal_scope";
  if (bot.scope === "personal") return "audience_too_wide";
  if (skill.scope === "org") return null;
  if (skill.scope === "unit" && skill.scopeUnitId !== null && bot.unitPath.includes(skill.scopeUnitId))
    return null;
  return "audience_too_wide";
}

/** The skill ids among `skillIds` whose version for `channel` came from outside content nobody reviewed (D-37). */
async function flaggedSkills(
  tx: Tx,
  skillIds: readonly string[],
  channel: "stable" | "candidate",
): Promise<Set<string>> {
  if (skillIds.length === 0) return new Set();
  const version: SQL =
    channel === "candidate"
      ? sql`coalesce(s.candidate_version_id, s.stable_version_id)`
      : sql`s.stable_version_id`;
  const res = await tx.execute(sql`
    select s.id from app.skills s
      join app.skill_versions v on v.id = ${version} and v.skill_id = s.id
     where s.id = any(${uuidArray(skillIds)}) and v.outside_content and v.reviewed_at is null`);
  return new Set((res.rows as { id: string }[]).map((r) => r.id));
}

/** True when the pinned version came from outside content nobody reviewed. */
async function flaggedVersion(tx: Tx, skillId: string, versionId: string): Promise<boolean> {
  if (!UUID.test(versionId)) return false;
  const res = await tx.execute(sql`
    select 1 from app.skill_versions
     where id = ${versionId}::uuid and skill_id = ${skillId}::uuid and outside_content and reviewed_at is null`);
  return res.rows.length > 0;
}

/** The one skill the viewer reads by id, or 404 `skill_not_found` (no existence leak). */
async function readableSkillById(tx: Tx, viewerId: string, skillId: string): Promise<SkillBase> {
  if (!UUID.test(skillId)) throw skillNotFound();
  const [base] = await readableSkills(tx, viewerId, sql`s.id = ${skillId}::uuid`);
  if (!base) throw skillNotFound();
  return base;
}

type InstallDb = {
  skill_id: string;
  channel: string;
  pin_seq: number | null;
  pin_semver: string | null;
};

/** The bot's view (UI-SPEC § 9): what the viewer reads of its required skills and installs. */
async function botSkillsView(tx: Tx, viewerId: string, r: BotRights): Promise<BotSkillsView> {
  const base = { agentId: r.bot.id, canConfigure: r.canConfigure };
  if (r.bot.scope === "personal") {
    const owner = r.bot.ownerUserId;
    const inUse = owner
      ? (await effectiveSkillsForUser(tx, { userId: owner })).filter((e) => e.hiddenBy === null).length
      : 0;
    return { ...base, personal: true, inUse, required: [], installed: [], installedCount: 0 };
  }

  const effective = (await effectiveSkillsForAgent(tx, r.bot.id)).filter((e) => e.mandatory);
  const installRows = (
    await tx.execute(sql`
      select i.skill_id, i.channel, v.seq as pin_seq, v.semver as pin_semver
        from app.skill_installs i
        left join app.skill_versions v on v.id = i.pinned_version_id and v.skill_id = i.skill_id
        left join app.skills k on k.id = i.skill_id
       where i.subject = 'agent' and i.subject_id = ${r.bot.id}::uuid and not i.mandatory
       order by coalesce(k.state = 'archived', false), i.created_at, i.id
       limit ${STORE_SKILL_LIMITS.installRows}`)
  ).rows as InstallDb[];
  // Only what the viewer reads is shown (D-06): a skill she may not read is not named to her here either.
  const ids = [...new Set([...effective.map((e) => e.skillId), ...installRows.map((i) => i.skill_id)])];
  const readable =
    ids.length === 0
      ? new Map<string, SkillBase>()
      : new Map(
          (await readableSkills(tx, viewerId, sql`s.id = any(${uuidArray(ids)})`)).map((b) => [b.id, b]),
        );

  const versionIds = effective.map((e) => e.versionId);
  const versions = new Map<string, { seq: number; version: string }>();
  if (versionIds.length > 0) {
    const res = await tx.execute(sql`
      select id, seq, semver from app.skill_versions where id = any(${uuidArray(versionIds)})`);
    for (const v of res.rows as { id: string; seq: number; semver: string }[]) {
      versions.set(v.id, { seq: Number(v.seq), version: v.semver });
    }
  }
  const unitIds = effective.flatMap((e) => (e.requiredUnitId ? [e.requiredUnitId] : []));
  const unitNames = new Map<string, string>();
  if (unitIds.length > 0) {
    const res = await tx.execute(
      sql`select id, name from app.org_units where id = any(${uuidArray(unitIds)})`,
    );
    for (const u of res.rows as { id: string; name: string }[]) unitNames.set(u.id, u.name.slice(0, 200));
  }

  const required: BotSkillsView["required"] = [];
  for (const e of effective) {
    const b = readable.get(e.skillId);
    if (!b || required.some((x) => x.skillId === e.skillId)) continue;
    const requiredBy: BotSkillsView["required"][number]["requiredBy"] =
      e.reason === "mandatory_org" || !e.requiredUnitId
        ? { kind: "org" }
        : {
            kind: "unit",
            unitId: e.requiredUnitId,
            ...(unitNames.has(e.requiredUnitId) ? { unitName: unitNames.get(e.requiredUnitId) } : {}),
          };
    const version = versions.get(e.versionId);
    required.push({
      skillId: b.id,
      name: b.name,
      title: b.title,
      scope: scopeOf(b),
      requiredBy,
      ...(version ? { version } : {}),
    });
  }
  const installed: BotSkillsView["installed"] = [];
  for (const i of installRows) {
    // The view's bound (07.45): live installs first, archived ones after, never more than the places cap.
    if (installed.length >= STORE_SKILL_LIMITS.installs) break;
    const b = readable.get(i.skill_id);
    if (!b) continue;
    installed.push({
      skillId: b.id,
      name: b.name,
      title: b.title,
      scope: scopeOf(b),
      channel: i.channel === "candidate" ? "candidate" : "stable",
      pinnedVersion:
        i.pin_seq != null && i.pin_semver != null ? { seq: Number(i.pin_seq), version: i.pin_semver } : null,
      archived: b.state === "archived",
    });
  }
  return { ...base, personal: false, required, installed, installedCount: installRows.length };
}

/** Up to 20 skills the viewer reads matching `q`, each with why it cannot go on this bot (UI-SPEC § 9). */
async function botSkillCandidates(
  tx: Tx,
  viewerId: string,
  r: BotRights,
  q: string | undefined,
): Promise<BotSkillCandidate[]> {
  const bases = (await readableSkills(tx, viewerId, sql`true`, q))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1))
    .slice(0, CANDIDATES_MAX);
  if (bases.length === 0) return [];
  const ids = bases.map((b) => b.id);
  const effective: EffectiveSkill[] =
    r.bot.scope === "personal" ? [] : await effectiveSkillsForAgent(tx, r.bot.id);
  const present = new Set(effective.map((e) => e.skillId));
  const atCap = freeInstallSlots(await installPlaces(tx, "agent", r.bot.id)) < 1;
  const flagged = await flaggedSkills(tx, ids, "stable");
  // A catalog skill has no owner (07.45 D-07): it is left out of the name lookup and offered with no owner.
  const ownerIds = [...new Set(bases.flatMap((b) => (b.ownerUserId ? [b.ownerUserId] : [])))];
  const owners = new Map<string, string>();
  const res = await tx.execute(sql`
    select user_id, display_name from app.org_members where user_id = any(${uuidArray(ownerIds)})`);
  for (const o of res.rows as { user_id: string; display_name: string | null }[]) {
    owners.set(o.user_id, personName(o.display_name));
  }

  return bases.map((b) => {
    const reason: BotSkillCandidateReason | null =
      botSkillScopeRefusal({ scope: r.bot.scope, unitPath: r.unitPath }, b) ??
      (b.state === "archived"
        ? "archived"
        : present.has(b.id)
          ? "already_installed"
          : flagged.has(b.id)
            ? "outside_content"
            : atCap
              ? "install_cap"
              : null);
    return {
      skillId: b.id,
      name: b.name,
      title: b.title,
      scope: scopeOf(b),
      owner: b.ownerUserId
        ? { id: b.ownerUserId, name: owners.get(b.ownerUserId) ?? personName(null) }
        : null,
      canInstall: reason === null && r.canConfigure,
      ...(reason ? { reason } : {}),
    };
  });
}

export function registerBotSkillRoutes(app: App, ctx: SkillsCtx): void {
  const { core, perms } = ctx;
  const tags = ["skills"];
  const member = {
    config: { authz: "user" as const },
    preHandler: [core.identity.requireUser, perms.requirePermission("skill.use")],
  };
  const viewerOf = (req: FastifyRequest) => {
    markDecided(req);
    return { ...tenant(req), userId: authOf(req).userId };
  };
  /** The bot as the viewer may see it (404), and, for a write, configure it (403). */
  const rightsOf = async (tx: Tx, userId: string, agentId: string, write: boolean): Promise<BotRights> => {
    const r = await botRights(tx, perms, { userId, agentId });
    if (!r) throw botNotFound();
    if (write && !r.canConfigure) throw notAllowed();
    return r;
  };

  // GET /api/v1/agents/:id/skills (UI-SPEC § 9)
  app.get(
    "/agents/:id/skills",
    { ...member, schema: { tags, params: IdParams, response: { 200: BotSkillsView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, async (tx) =>
        botSkillsView(tx, viewer.userId, await rightsOf(tx, viewer.userId, req.params.id, false)),
      );
    },
  );

  // GET /api/v1/agents/:id/skills/candidates?q= (the Install dialog): for whoever may configure the bot.
  app.get(
    "/agents/:id/skills/candidates",
    {
      ...member,
      schema: {
        tags,
        params: IdParams,
        querystring: CandidatesQuery,
        response: { 200: z.array(BotSkillCandidate).max(CANDIDATES_MAX) },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, async (tx) =>
        botSkillCandidates(
          tx,
          viewer.userId,
          await rightsOf(tx, viewer.userId, req.params.id, true),
          req.query.q,
        ),
      );
    },
  );

  // POST /api/v1/agents/:id/skills { skillId, channel? }
  app.post(
    "/agents/:id/skills",
    {
      ...member,
      schema: { tags, params: IdParams, body: InstallOnBotRequest, response: { 200: BotSkillsView } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, async (tx) => {
        const r = await rightsOf(tx, viewer.userId, req.params.id, true);
        const skill = await readableSkillById(tx, viewer.userId, req.body.skillId);
        if (
          r.bot.scope === "personal" ||
          botSkillScopeRefusal({ scope: r.bot.scope, unitPath: r.unitPath }, skill)
        ) {
          throw botScope();
        }
        const channel = req.body.channel ?? "stable";
        if ((await flaggedSkills(tx, [skill.id], channel)).has(skill.id)) throw outsideContent();
        const required = (await effectiveSkillsForAgent(tx, r.bot.id)).some(
          (e) => e.skillId === skill.id && e.mandatory,
        );
        if (required) throw alreadyRequired();
        // The cap (409 `skill_install_cap`), an archived skill (409 `skill_archived`) and the `skill.installed` audit.
        await installSkillFor(tx, core, {
          skillId: skill.id,
          subject: "agent",
          subjectId: r.bot.id,
          actorUserId: viewer.userId,
          channel,
        });
        return botSkillsView(tx, viewer.userId, r);
      });
    },
  );

  // PATCH /api/v1/agents/:id/skills/:skillId { channel, pinnedVersionId }
  app.patch(
    "/agents/:id/skills/:skillId",
    {
      ...member,
      schema: { tags, params: SkillParams, body: PatchInstallRequest, response: { 200: BotSkillsView } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, async (tx) => {
        const r = await rightsOf(tx, viewer.userId, req.params.id, true);
        const skill = await readableSkillById(tx, viewer.userId, req.params.skillId);
        const { channel, pinnedVersionId } = req.body;
        const flagged = pinnedVersionId
          ? await flaggedVersion(tx, skill.id, pinnedVersionId)
          : (await flaggedSkills(tx, [skill.id], channel)).has(skill.id);
        if (flagged) throw outsideContent();
        // The pin rule (`assertPinnableVersion`) and the `skill.pinned` audit; no own install answers 404.
        await patchSkillInstall(tx, core, {
          skillId: skill.id,
          subject: "agent",
          subjectId: r.bot.id,
          actorUserId: viewer.userId,
          channel,
          pinnedVersionId,
        });
        return botSkillsView(tx, viewer.userId, r);
      });
    },
  );

  // DELETE /api/v1/agents/:id/skills/:skillId
  app.delete(
    "/agents/:id/skills/:skillId",
    { ...member, schema: { tags, params: SkillParams, response: { 200: BotSkillsView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, async (tx) => {
        const r = await rightsOf(tx, viewer.userId, req.params.id, true);
        const skill = await readableSkillById(tx, viewer.userId, req.params.skillId);
        // A required skill answers 409 `skill_mandatory`; no own install 404; audited `skill.uninstalled`.
        await uninstallSkillFor(tx, core, {
          skillId: skill.id,
          subject: "agent",
          subjectId: r.bot.id,
          actorUserId: viewer.userId,
        });
        return botSkillsView(tx, viewer.userId, r);
      });
    },
  );
}
