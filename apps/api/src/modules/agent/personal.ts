import {
  type AllowedModel,
  agentColorOf,
  type BotCapabilities,
  type BotPolicy,
  type CreatePersonalBotRequest,
  type CreatePersonalBotResponse,
  EventTypes,
  type PersonalAgentsResponse,
  type PersonalAgentsSummary,
} from "@ocw/contracts";
import { agents, botPolicies, conversations, orgMembers, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, inArray, isNull, like, or, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type AuthContext, authOf, type Core } from "../../core";
import { badRequest, conflict } from "../../lib/errors";
import { loadPolicy } from "../bot-capabilities";
import { dmKey, ensureDm, unreadAgentChatCounts } from "../chat";
import { agentResource, createPermissionService, type PermissionService } from "../organization";
import { beginOnboarding } from "./onboarding";
import { onboardingLocaleFor } from "./onboarding-locale";
import { nextFreeUsername, slugifyUsername } from "./providers";
import { botModels, notifyCell, publishAgent, toAgentDto } from "./service";

/** D-01: personal bots per member when the organization has no `bot_policies` row. */
export const DEFAULT_MAX_PERSONAL_BOTS = 3;

type PolicyRow = typeof botPolicies.$inferSelect;

/**
 * Models a personal bot may use: the organization's allowed models narrowed by
 * `bot_policies.personal_allowed_models` (empty or no policy row = every allowed model).
 */
export async function personalModels(core: Core, tx: Tx, policy?: PolicyRow | null): Promise<AllowedModel[]> {
  const row = policy === undefined ? ((await tx.select().from(botPolicies).limit(1))[0] ?? null) : policy;
  const personalAllowed = row?.personalAllowedModels ?? [];
  return (await botModels(core, tx)).filter(
    (m) => personalAllowed.length === 0 || personalAllowed.includes(`${m.provider}/${m.modelId}`),
  );
}

/**
 * What internal callers (07.4-08 templates) may add to a one-click create, written in the same insert under the same
 * advisory lock and cap. The public `/agents/personal` route keeps its contract: its body schema never carries these.
 */
export interface PersonalBotInput extends CreatePersonalBotRequest {
  /** Stored capability toggles (partial; defaults are filled in by the capability model). */
  capabilities?: Record<string, unknown>;
  /** The template and version this bot is forked from (D-05). */
  templateId?: string;
  templateVersion?: number;
}

/**
 * What a new personal agent has switched on (ADR-0155): Internet, Sandbox and Browser, so it can work without its owner
 * finding three switches first. These are only the agent's own switches: the organization's policy, its Sandbox & Browser
 * switch, the kill switch and every deny rule still decide each turn. The browser reaches the web without asking the
 * internet policy, so it stays off where that policy, a rule that denies its owner the internet (`ownerOnline`, the
 * resolver's `bot.internet`), or the template the agent comes from, keeps the agent offline.
 * Stored explicitly and only here: an agent that already exists, whose missing switches read as off, never changes.
 */
export function newAgentSwitches(
  policy: Pick<BotPolicy, "capabilities">,
  chosen: Record<string, unknown>,
  ownerOnline: boolean,
): Pick<BotCapabilities, "internet" | "sandbox" | "browser"> {
  const { orgWide, personal } = policy.capabilities.internet;
  const online = orgWide && personal && ownerOnline && chosen.internet !== false;
  return { internet: true, sandbox: true, browser: online };
}

function firstName(displayName: string): string {
  return displayName.trim().split(/\s+/u)[0] || "My";
}

/**
 * One-click personal bot (BOT-01/02): a bot owned by the caller (`scope = 'personal'`) and its private DM,
 * in the caller's transaction. Decided by the resolver (`bot.create_personal`, deniable by rules), capped by
 * `bot_policies.max_personal_bots_per_user`, audited, and announced only to the owner (never `org:`).
 */
export async function createPersonalBot(
  core: Core,
  req: FastifyRequest,
  tx: Tx,
  body: PersonalBotInput,
): Promise<CreatePersonalBotResponse> {
  const perms = createPermissionService(core);
  await perms.assertCan(req, tx, "bot.create_personal");
  const auth = authOf(req);
  const { organizationId } = tenantOf(tx);

  // Serialise concurrent creates of the same member so the cap cannot be raced.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:personal-bots:${auth.userId}`}))`);

  const [policy = null] = await tx.select().from(botPolicies).limit(1);
  const max = policy?.maxPersonalBotsPerUser ?? DEFAULT_MAX_PERSONAL_BOTS;
  const [{ n } = { n: 0 }] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(agents)
    .where(and(eq(agents.scope, "personal"), eq(agents.ownerUserId, auth.userId), isNull(agents.deletedAt)));
  if (n >= max) {
    throw conflict(
      max === 1
        ? "You already have a personal bot (the limit is 1)"
        : `You already have ${n} personal bots (the limit is ${max})`,
      "personal_bot_limit",
    );
  }

  // Model: the requested one when the organization allows it for personal bots, else the default.
  const models = await personalModels(core, tx, policy);
  let model = models.find((m) => m.isDefault) ?? models[0];
  if (body.modelProvider || body.modelId) {
    const wanted = models.find((m) => m.provider === body.modelProvider && m.modelId === body.modelId);
    if (!wanted) {
      throw badRequest("This model is not allowed for personal bots", "model_not_allowed");
    }
    model = wanted;
  }
  if (!model) {
    throw conflict(
      "No model is available yet: an admin needs to connect a model provider first",
      "no_models",
    );
  }

  const [owner] = await tx
    .select({ displayName: orgMembers.displayName })
    .from(orgMembers)
    .where(eq(orgMembers.userId, auth.userId));
  const ownerName = owner?.displayName ?? "you";
  const name = body.name ?? `${firstName(ownerName)}'s assistant`;
  const base = slugifyUsername(name);
  const taken = await tx
    .select({ username: agents.username })
    .from(agents)
    .where(and(isNull(agents.deletedAt), or(eq(agents.username, base), like(agents.username, `${base}-%`))));
  const username = nextFreeUsername(base, new Set(taken.map((r) => r.username)));
  const instructions =
    body.instructions ?? `You are ${name}, the personal assistant of ${ownerName}. Be concise and helpful.`;

  const chosen = body.capabilities ?? {};
  const facts = { scope: "personal" as const, ownerUserId: auth.userId, disabled: false, unitPath: [] };
  const ownerOnline = await perms.can(req, tx, "bot.internet", agentResource(facts, auth.userId));
  const capabilities = { ...newAgentSwitches(await loadPolicy(tx), chosen, ownerOnline), ...chosen };

  const [row] = await tx
    .insert(agents)
    .values({
      organizationId,
      name,
      username,
      avatarUrl: body.avatarUrl ?? null,
      description: null,
      instructions,
      modelProvider: model.provider,
      modelId: model.modelId,
      status: "provisioning",
      createdBy: auth.userId,
      scope: "personal",
      ownerUserId: auth.userId,
      capabilities,
      templateId: body.templateId ?? null,
      templateVersion: body.templateVersion ?? null,
    })
    .returning();
  if (!row) throw new Error("personal bot insert failed");

  const { conv } = await ensureDm(
    tx,
    { audit: core.audit, realtime: core.realtime },
    {
      agentId: row.id,
      userId: auth.userId,
    },
  );

  // 07.26 (D-01, D-44): the new agent's interview with its owner starts here, in this transaction: its row and one
  // ids-only start job (a failure rolls the whole create back). No message is posted now; the job anchors the first
  // turn once the cell reports the agent ready.
  await beginOnboarding(tx, core, {
    agentId: row.id,
    ownerUserId: auth.userId,
    conversationId: conv.id,
    // Phase 35 D-21: the owner's language from the first message (the browser's tag, else their saved language).
    locale: await onboardingLocaleFor(tx, auth.userId, body.locale),
    trigger: "created",
  });

  const agent = toAgentDto(row);
  await core.audit.record(tx, {
    action: "agent.created",
    resourceType: "agent",
    resourceId: row.id,
    agentId: row.id,
    sessionId: auth.sessionId,
    metadata: {
      scope: "personal",
      ownerUserId: auth.userId,
      username,
      model: `${model.provider}/${model.modelId}`,
      runtime: "openclaw",
      capabilities: {
        internet: capabilities.internet,
        sandbox: capabilities.sandbox,
        browser: capabilities.browser,
      },
    },
  });
  await publishAgent(core, tx, EventTypes.agentCreated, agent);
  await notifyCell(core, tx, "agent.created", row.id);
  return { agent, dmId: conv.id };
}

// ---------------------------------------------------------------- the caller's personal agents (07.23 D-01, D-08)

type PersonalRow = Pick<typeof agents.$inferSelect, "id" | "name" | "avatarUrl" | "color" | "status">;

/**
 * The caller's live personal agents (by name), the organization's cap, whether one more fits, and per agent its chats
 * with something unread. `canCreate` mirrors both refusals of `createPersonalBot` (the resolver on
 * `bot.create_personal`, deniable by rules, and the cap), which still enforces them under its advisory lock: this only
 * decides what the switcher and the navigation offer (T-07.23-11-02). Runs as the caller; the owner filter and tenant
 * RLS keep anyone else's agents and counts out (T-07.23-11-01).
 */
async function personalAgentsOf(tx: Tx, perms: PermissionService, auth: Pick<AuthContext, "userId">) {
  const rows: PersonalRow[] = await tx
    .select({
      id: agents.id,
      name: agents.name,
      avatarUrl: agents.avatarUrl,
      color: agents.color,
      status: agents.status,
    })
    .from(agents)
    .where(and(eq(agents.scope, "personal"), eq(agents.ownerUserId, auth.userId), isNull(agents.deletedAt)))
    .orderBy(asc(sql`lower(${agents.name})`), asc(agents.id));
  const [policy] = await tx.select({ max: botPolicies.maxPersonalBotsPerUser }).from(botPolicies).limit(1);
  const max = policy?.max ?? DEFAULT_MAX_PERSONAL_BOTS;
  const canCreate =
    rows.length < max &&
    (await perms.decide(tx, { kind: "user", userId: auth.userId }, "bot.create_personal")).allowed;
  const unread = await unreadAgentChatCounts(tx, auth.userId);
  return { rows, max, canCreate, unread };
}

/** `GET /api/v1/agents/personal` (R2): the switcher's agents with colour, DM and unread chats, the cap, `canCreate`. */
export async function listPersonalAgents(
  tx: Tx,
  perms: PermissionService,
  auth: Pick<AuthContext, "userId">,
): Promise<PersonalAgentsResponse> {
  const { rows, max, canCreate, unread } = await personalAgentsOf(tx, perms, auth);
  // Each agent's DM (its first chat) by its stable pair key; an archived DM (the agent switched off) is still its DM.
  const agentOfKey = new Map(rows.map((r) => [dmKey(r.id, auth.userId), r.id]));
  const dms = agentOfKey.size
    ? await tx
        .select({ id: conversations.id, dmKey: conversations.dmKey })
        .from(conversations)
        .where(and(eq(conversations.kind, "dm"), inArray(conversations.dmKey, [...agentOfKey.keys()])))
    : [];
  const dmOf = new Map<string, string>();
  for (const d of dms) {
    const agentId = d.dmKey ? agentOfKey.get(d.dmKey) : undefined;
    if (agentId) dmOf.set(agentId, d.id);
  }
  return {
    bots: rows.map((r) => ({
      id: r.id,
      name: r.name,
      avatarUrl: r.avatarUrl,
      color: agentColorOf(r),
      status: r.status,
      dmId: dmOf.get(r.id) ?? null,
      unreadChats: unread.get(r.id) ?? 0,
    })),
    max,
    canCreate,
  };
}

/**
 * `me.personalAgents` (R1): enough for the navigation entry on first paint (hidden exactly when `max = 0` and
 * `count = 0`) and its badge (the live agents' chats with something unread).
 */
export async function personalAgentsSummary(
  tx: Tx,
  perms: PermissionService,
  auth: Pick<AuthContext, "userId">,
): Promise<PersonalAgentsSummary> {
  const { rows, max, canCreate, unread } = await personalAgentsOf(tx, perms, auth);
  return {
    count: rows.length,
    max,
    canCreate,
    unreadChats: rows.reduce((n, r) => n + (unread.get(r.id) ?? 0), 0),
  };
}
