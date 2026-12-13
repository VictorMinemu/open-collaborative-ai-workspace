import {
  ConversationSkillsResponse,
  Id,
  type SkillOption,
  type SkillOptionScope,
  STORE_SKILL_LIMITS,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import { aiChatSkillsFor, aiChatSkillsOn, chatSkillAudience } from "../ai-chat";
import { BOT_TURN_KINDS, createConversationAccess } from "../chat";
import { orgResource, type PermissionService } from "../organization";
import {
  effectiveSkillsForAgent,
  effectiveSkillsForUser,
  INTERNAL_SKILL_NAMES,
  type SkillsModule,
  skillsForAudience,
  skillsLastUsedBy,
  systemSkills,
} from "../skills";
import { botConversationOf, promptableBotOf } from "./compact";
import { conversationAudience } from "./memory-files";

/**
 * `GET /api/v1/conversations/:id/skills` [07.27-30] (D-21, D-31; UI-SPEC R16): the skills the `/` menu offers the viewer
 * in one conversation, decided for the viewer and for every reader of the conversation (the audience rule).
 *
 * - An agent chat or a bot DM: the conversation must be one the viewer may prompt its bot in (`promptableBotOf`, the
 *   `/compact` decision: 404 when hidden, 403 `compact_not_allowed` otherwise); then the bot's effective skills (a
 *   personal agent's are its owner's, a team bot's its own; same-name losers and reserved names dropped) that every
 *   reader may read (`skillsForAudience` over `conversationAudience`), plus the listed system skills (`builtin`).
 * - An AI chat with its Skills switch on, for a viewer whose `skill.use` holds: the skills that chat applies to the
 *   viewer's own turns (`aiChatSkillsFor`: private = theirs, shared = company skills and those required for every
 *   reader, ADR-0019). Skills off or `skill.use` denied: none. `?skills=on` [07.27-40]: the composer's switch is on but
 *   not saved yet (it is saved with the next message, like Web): the same list as with Skills on, decided the same way
 *   (never wider than what the chat applies once on); nothing is saved by asking.
 * - Any other conversation the viewer reads (a channel, a group, a person's DM): none (no skill menu there).
 *
 * Each skill carries its scope word, whether a rule requires it and when the viewer last used it; ordered required,
 * then most recently used, then by name; at most 200. Everything is read through the skills helper layer and in the
 * viewer's own tenant transaction (RLS hides every personal skill from anyone but its readers).
 */

const tags = ["agent-channel"];
const NOT_FOUND = "Conversation not found";
const OPTIONS_MAX = 200;

/** The store scope as the menu names it (UI-SPEC § 11.2). */
const SCOPE_WORD: Readonly<Record<string, SkillOptionScope>> = {
  personal: "personal",
  unit: "team",
  org: "company",
  project: "project",
};

/** One skill the menu may offer, before its scope, version and last use are looked up (title: the skill's, when absent). */
interface MenuSkill {
  skillId: string;
  versionId: string;
  name: string;
  title?: string;
  description: string;
  required: boolean;
}

const listingText = (text: string): string => text.slice(0, STORE_SKILL_LIMITS.listingDescription);

/** Store skills as menu options: their scope, the version's semver and the viewer's last use (one query each). */
async function storeOptions(tx: Tx, viewerId: string, items: readonly MenuSkill[]): Promise<SkillOption[]> {
  if (items.length === 0) return [];
  const res = await tx.execute(sql`
    select v.id as version_id, v.semver, s.scope, s.title
      from app.skill_versions v
      join app.skills s on s.id = v.skill_id
     where v.id = any(${`{${items.map((i) => i.versionId).join(",")}}`}::uuid[])`);
  const facts = new Map(
    (res.rows as { version_id: string; semver: string; scope: string; title: string }[]).map((r) => [
      r.version_id,
      r,
    ]),
  );
  const lastUsed = await skillsLastUsedBy(tx, { userId: viewerId, skillIds: items.map((i) => i.skillId) });
  const out: SkillOption[] = [];
  for (const item of items) {
    const fact = facts.get(item.versionId);
    const scope = fact ? SCOPE_WORD[fact.scope] : undefined;
    // A version the viewer no longer reads (RLS) is not offered.
    if (!fact || !scope) continue;
    const used = lastUsed.get(item.skillId);
    out.push({
      name: item.name,
      title: item.title ?? fact.title,
      description: listingText(item.description),
      version: fact.semver.slice(0, 32),
      required: item.required,
      scope,
      lastUsedAt: used !== undefined ? new Date(used).toISOString() : null,
    });
  }
  return out;
}

/** D-31: required first, then the most recently used, then by name. */
function menuOrder(options: SkillOption[]): SkillOption[] {
  const at = (o: SkillOption) => (o.lastUsedAt ? Date.parse(o.lastUsedAt) : 0);
  return [...options]
    .sort(
      (a, b) =>
        Number(b.required) - Number(a.required) ||
        at(b) - at(a) ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
        (a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0),
    )
    .slice(0, OPTIONS_MAX);
}

/** The bot conversation's menu (see the file comment). */
async function botMenu(
  tx: Tx,
  viewerId: string,
  bot: { agentId: string; personalOwnerId: string | null },
  conversationId: string,
): Promise<SkillOption[]> {
  const system = (await systemSkills()).listed();
  const reserved = new Set<string>([...system.map((s) => s.name), ...INTERNAL_SKILL_NAMES]);
  const effective = bot.personalOwnerId
    ? await effectiveSkillsForUser(tx, { userId: bot.personalOwnerId })
    : await effectiveSkillsForAgent(tx, bot.agentId);
  const winners = effective.filter((e) => e.hiddenBy === null && !reserved.has(e.name));
  const audience = await conversationAudience(tx, { conversationId });
  const kept = await skillsForAudience(tx, {
    skillIds: winners.map((e) => e.skillId),
    userIds: audience.userIds,
    unbounded: audience.unbounded,
  });
  const store = await storeOptions(
    tx,
    viewerId,
    winners
      .filter((e) => kept.has(e.skillId))
      .map((e) => ({
        skillId: e.skillId,
        versionId: e.versionId,
        name: e.name,
        title: e.title,
        description: e.description.trim() || e.title,
        required: e.mandatory,
      })),
  );
  const builtin: SkillOption[] = system.map((s) => ({
    name: s.name,
    title: s.name,
    description: listingText(s.description),
    version: s.version.slice(0, 12),
    required: false,
    scope: "builtin",
    lastUsedAt: null,
  }));
  return menuOrder([...store, ...builtin]);
}

/** The menu of an AI chat whose Skills are on (see the file comment): what it applies to the viewer's own turns. */
async function aiChatMenu(
  tx: Tx,
  perms: PermissionService,
  viewerId: string,
  conversationId: string,
): Promise<SkillOption[]> {
  const viewer = { kind: "user" as const, userId: viewerId };
  if (!(await perms.decide(tx, viewer, "skill.use", orgResource())).allowed) return [];
  const { rows } = await aiChatSkillsFor(tx, {
    requesterUserId: viewerId,
    conversationId,
    ...(await chatSkillAudience(tx, conversationId)),
    limit: OPTIONS_MAX,
  });
  return menuOrder(
    await storeOptions(
      tx,
      viewerId,
      rows.map((r) => ({
        skillId: r.skillId,
        versionId: r.versionId,
        name: r.name,
        description: r.description,
        required: r.required,
      })),
    ),
  );
}

/** The menu for `conversationId` as `req`'s viewer sees it. */
async function conversationSkills(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  req: FastifyRequest,
  conversationId: string,
  preview: boolean,
): Promise<ConversationSkillsResponse> {
  const { userId } = authOf(req);
  let conv: { id: string; kind: string };
  try {
    conv = (
      await createConversationAccess(core).readable(req, tx, conversationId, {
        kinds: BOT_TURN_KINDS,
        notFoundMessage: NOT_FOUND,
      })
    ).conv;
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404)
      throw notFound(NOT_FOUND, "conversation_not_found");
    throw err;
  }
  const aiSkillsOn = await aiChatSkillsOn(tx, conv.id);
  if (aiSkillsOn !== null) {
    return { skills: aiSkillsOn || preview ? await aiChatMenu(tx, perms, userId, conv.id) : [] };
  }
  if (!(await botConversationOf(tx, conv.id))) return { skills: [] };
  // Decided like a prompt (the `/compact` decision): only someone who may prompt the bot here gets its skills.
  const bot = await promptableBotOf(tx, core, perms, req, conv.id);
  return { skills: await botMenu(tx, userId, bot, conv.id) };
}

/**
 * Registered on the module's person routes (07.27-06 wires it once at boot). `skills` is the skills module (the helpers
 * above are its public functions; the module itself is not needed by the route today).
 */
export function registerConversationSkillRoutes(
  app: App,
  core: Core,
  deps: { perms: PermissionService; skills: SkillsModule },
): void {
  app.register(
    async (raw) => {
      // Child scopes lose the Zod type provider in their inferred type; restore it.
      const scope = raw as unknown as App;
      scope.get(
        "/conversations/:id/skills",
        {
          config: { authz: "user" as const },
          preHandler: core.identity.requireUser,
          schema: {
            tags,
            params: z.object({ id: Id }),
            querystring: z.strictObject({ skills: z.literal("on").optional() }),
            response: { 200: ConversationSkillsResponse },
          },
        },
        async (req) =>
          ConversationSkillsResponse.parse(
            await core.db.withTenant(tenant(req), (tx) =>
              conversationSkills(tx, core, deps.perms, req, req.params.id, req.query.skills === "on"),
            ),
          ),
      );
    },
    { prefix: "/api/v1" },
  );
}
