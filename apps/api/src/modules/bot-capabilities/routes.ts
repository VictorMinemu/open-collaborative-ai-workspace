import {
  AgentChannelEventTypes,
  type BotCapabilities,
  BotCapabilityView,
  type BotGovernanceEntry,
  BotGovernanceList,
  type BotPolicy,
  BotPolicyView,
  type BotUsage,
  type CellConfigChangedEvent,
  cellTopic,
  Id,
  IdParams,
  MAX_DAILY_LIMIT,
  MemoryList,
  Ok,
  type Permission,
  type ToolGrant,
  UpdateBotCapabilitiesRequest,
  UpdateBotPolicyRequest,
} from "@ocw/contracts";
import { agents, orgMembers, orgUnits, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { badRequest, notFound } from "../../lib/errors";
import { registryMirrorStatus } from "../connectors";
// Types only: the memory service is injected (a value import would be a module cycle).
import type { MemoryService } from "../memory";
import {
  agentResource,
  type PermissionService,
  type PrincipalRef,
  type ResourceFacts,
} from "../organization";
import { loadSandboxPolicy } from "../sandbox";
import {
  allowedCatalogToolName,
  confinedCapabilities,
  effectiveCapabilities,
  effectiveTools,
  readCapabilities,
} from "./capabilities";
import { loadCatalog, loadGrants, replaceGrants } from "./catalog";
import { connectedTools, editConnectedTools } from "./connected-tools";
import { HR_LOCKED_SWITCHES, isOrganizationHrAgent } from "./hr-lock";
import { clearMemories, listMemories } from "./memory";
import { miniAppsAvailable, miniAppToolsForTurn } from "./mini-app-tools";
import { availableSearchProviders, internetConfigured, loadPolicy, savePolicy } from "./policy";
import { toolsOverLimit } from "./turn-policy";
import { effectiveDailyLimit, nextResetAt, turnsToday } from "./usage";

type AgentRow = typeof agents.$inferSelect;

/** What the capability view needs from the Sandbox module (07.8-11): whether sandboxd is configured at all. */
export interface ConfinedSource {
  configured: boolean;
}

const tags = ["bot-capabilities"];
const VIEWER_CANDIDATES: Permission[] = ["bot.read", "bot.configure", "bot.manage"];
/**
 * The capability keys PATCH may change. `sandbox` and `browser` are the per-bot switches of the confined tools (07.8
 * D-12, P-05): off by default and effective only with the organization switch, no kill, the module allowed for the
 * human and agent ∩ human, all decided per turn and per call (`sandboxAvailable`). `longTasks` (07.17.1.1.2 D-04): on
 * by default, effective only with the organization's "Allow long tasks" (`loadTaskPolicy`).
 */
const TOGGLES = [
  "internet",
  "memory",
  "dateTime",
  "replyMode",
  "dailyLimit",
  "sandbox",
  "browser",
  "longTasks",
] as const;

// ---------------------------------------------------------------- data helpers (exported through index.ts)

/** A live (not deleted) bot of the tx's organization, or null. */
export async function findBot(tx: Tx, id: string, lock = false): Promise<AgentRow | null> {
  const query = tx
    .select()
    .from(agents)
    .where(and(eq(agents.id, id), isNull(agents.deletedAt)));
  const [row] = await (lock ? query.for("update") : query);
  return row ?? null;
}

/** Turns delivered today (UTC) per bot (D-11); the counter itself lives in usage.ts. */
export async function usageToday(tx: Tx, agentId?: string): Promise<Map<string, number>> {
  return turnsToday(tx, agentId ? [agentId] : undefined);
}

/** Today's turns against the limit that applies today (the same one delivery meters with). */
const usageView = (
  today: number,
  row: Pick<AgentRow, "scope">,
  caps: BotCapabilities,
  policy: Pick<BotPolicy, "personalDailyLimitMax">,
): BotUsage => ({
  today,
  limit: effectiveDailyLimit(row.scope, caps, policy),
  resetsAt: nextResetAt(),
});

/**
 * Personal-bot governance (D-01, BOT-05): metadata and usage only. Never instructions, DMs or memory
 * (Pitfall 5): the DTO is built field by field.
 */
export async function governanceList(tx: Tx): Promise<BotGovernanceEntry[]> {
  const rows = await tx
    .select({ agent: agents, ownerName: orgMembers.displayName })
    .from(agents)
    .leftJoin(orgMembers, eq(orgMembers.userId, agents.ownerUserId))
    .where(and(eq(agents.scope, "personal"), isNull(agents.deletedAt)))
    .orderBy(asc(agents.name), asc(agents.createdAt));
  const usage = await usageToday(tx);
  const policy = await loadPolicy(tx);
  return rows.map(({ agent: a, ownerName }) => {
    const caps = readCapabilities(a);
    return {
      id: a.id,
      name: a.name,
      username: a.username,
      avatarUrl: a.avatarUrl,
      owner: { id: a.ownerUserId as string, displayName: ownerName ?? "Former member" },
      model: { provider: a.modelProvider, modelId: a.modelId },
      status: a.status,
      capabilities: caps,
      usage: usageView(usage.get(a.id) ?? 0, a, caps, policy),
      createdAt: new Date(a.createdAt).toISOString(),
    };
  });
}

/** Durable hint on the cell stream: the plugin refetches `GET /agent-channel/v1/cell` and reconciles. */
export async function notifyCellConfig(
  core: Core,
  tx: Tx,
  reason: CellConfigChangedEvent["reason"],
  agentId: string | null,
): Promise<void> {
  const { organizationId } = tenantOf(tx);
  await core.realtime.appendEvent(tx, cellTopic(organizationId), AgentChannelEventTypes.configChanged, {
    type: AgentChannelEventTypes.configChanged,
    organizationId,
    cellId: organizationId,
    reason,
    agentId,
  });
}

// ---------------------------------------------------------------- the effective view

export const botFacts = (
  row: Pick<AgentRow, "scope" | "ownerUserId" | "status">,
  unitPath: readonly string[] = [],
) => ({
  scope: row.scope,
  ownerUserId: row.ownerUserId,
  disabled: row.status === "disabled",
  unitPath,
});

/** `botFacts` with the unit path of a unit persona loaded (AGENT-01): unit rules and unit leads apply to it. */
export async function loadBotFacts(tx: Tx, row: AgentRow) {
  if (!row.unitId) return botFacts(row);
  const [u] = await tx
    .select({ path: orgUnits.path })
    .from(orgUnits)
    .where(eq(orgUnits.id, row.unitId))
    .limit(1);
  return botFacts(row, u?.path ?? []);
}

/**
 * The bot as the human side of a decision sees it. A live bot is judged as itself acting for the caller
 * (agent ∩ human, the confused-deputy rule); a disabled bot cannot act at all, so its view is the caller's.
 */
function humanSide(row: AgentRow, userId: string): PrincipalRef | undefined {
  return row.status === "disabled" ? undefined : { kind: "agent", agentId: row.id, onBehalfOfUserId: userId };
}

async function capabilityView(
  core: Core,
  perms: PermissionService,
  req: FastifyRequest,
  tx: Tx,
  row: AgentRow,
  sandbox?: ConfinedSource,
): Promise<BotCapabilityView> {
  const caller = authOf(req).userId;
  const resource = agentResource(await loadBotFacts(tx, row), caller);
  const as = humanSide(row, caller);
  const caps = readCapabilities(row);
  const policy = await loadPolicy(tx);
  const configured = await internetConfigured(tx, core.env, policy);
  const internet = await perms.can(req, tx, "bot.internet", resource, as ? { as } : {});
  const catalog = await loadCatalog(tx);
  const grants = await loadGrants(tx, row.id);
  const defaults = await connectedTools(tx, row, caller, catalog, grants);
  grants.push(...defaults.enabled);

  // The tool layer per granted tool (facts are memoised per request: one in-memory decision each).
  const toolAllowed = new Map<string, boolean>();
  for (const g of grants) {
    const toolRes: ResourceFacts = { ...resource, tool: g.tool };
    toolAllowed.set(g.tool, await perms.can(req, tx, "bot.tool.use", toolRes, as ? { as } : {}));
  }
  const usage = await usageToday(tx, row.id);
  // 07.8-11 (D-12, R11): the Sandbox and Browser rows; the module side is the resolver's answer for the viewer.
  const sandboxPolicy = await loadSandboxPolicy(tx);
  const confined = confinedCapabilities({
    caps,
    configured: sandbox?.configured ?? false,
    settings: { enabled: sandboxPolicy.enabled, killed: sandboxPolicy.killed !== null },
    moduleAllowed: {
      sandbox: await perms.can(req, tx, "sandbox.use", resource),
      browser: await perms.can(req, tx, "browser.use", resource),
    },
  });
  const effective = effectiveCapabilities({
    scope: row.scope,
    caps,
    policy,
    configured: { internet: configured },
    human: { internet },
  });
  const tools = effectiveTools({
    scope: row.scope,
    caps,
    policy,
    catalog,
    grants,
    humanToolAllowed: (tool) => toolAllowed.get(tool) ?? null,
  });
  const usable = new Set(
    tools.filter((t) => t.effective).map((t) => `${t.sourceKind}:${t.sourceId}:${t.tool}`),
  );
  const appTools = await miniAppToolsForTurn(tx, core, perms, {
    agentId: row.id,
    humanUserId: caller,
    conversationKind: "dm",
  });
  return {
    agentId: row.id,
    scope: row.scope,
    miniApps: {
      available: miniAppsAvailable(core),
      tools: appTools.map(([name]) => name),
      approval: appTools.find(([name]) => name === "ocw_app_change")?.[1].approval ?? null,
    },
    capabilities: caps,
    effective,
    tools,
    usage: usageView(usage.get(row.id) ?? 0, row, caps, policy),
    dailyLimitMax: row.scope === "personal" ? policy.personalDailyLimitMax : MAX_DAILY_LIMIT,
    viewerCan: await perms.viewerCan(req, tx, resource, VIEWER_CANDIDATES),
    confined,
    toolsOverLimit: toolsOverLimit(effective, catalog, usable, false),
  };
}

/**
 * The bot, decided for the caller: a personal bot of someone else is 404 (`bot.read`, nobody learns it
 * exists), then `bot.configure` (owner of a personal bot; admins on team bots) or 403.
 */
async function configurableBot(
  perms: PermissionService,
  req: FastifyRequest,
  tx: Tx,
  id: string,
  lock = false,
) {
  const row = await findBot(tx, id, lock);
  if (!row) throw notFound("Bot not found", "agent_not_found");
  const resource = agentResource(await loadBotFacts(tx, row), authOf(req).userId);
  await perms.assertCan(req, tx, "bot.read", resource, { hideAs404: true });
  await perms.assertCan(req, tx, "bot.configure", resource);
  return row;
}

/**
 * The bot whose notes about the caller are read or cleared (D-10): any bot the caller may see (`bot.read`;
 * someone else's personal bot is 404 for everyone, admins included). The notes are always the caller's own.
 */
async function memoryBot(perms: PermissionService, req: FastifyRequest, tx: Tx, id: string) {
  const row = await findBot(tx, id);
  if (!row) throw notFound("Bot not found", "agent_not_found");
  const resource = agentResource(await loadBotFacts(tx, row), authOf(req).userId);
  await perms.assertCan(req, tx, "bot.read", resource, { hideAs404: true });
  return row;
}

const MemoryParams = z.object({ id: Id, memoryId: Id });

// ---------------------------------------------------------------- routes

export function registerBotCapabilityRoutes(
  app: App,
  core: Core,
  perms: PermissionService,
  memory: MemoryService,
  sandbox?: ConfinedSource,
) {
  const requireUser = core.identity.requireUser;
  const user = { config: { authz: "user" as const }, preHandler: [requireUser] };
  const manage = {
    config: { authz: "user" as const },
    preHandler: [requireUser, perms.requirePermission("bot.manage")],
  };

  app.get(
    "/agents/:id/capabilities",
    { ...user, schema: { tags, params: IdParams, response: { 200: BotCapabilityView } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const row = await configurableBot(perms, req, tx, req.params.id);
        return capabilityView(core, perms, req, tx, row, sandbox);
      }),
  );

  app.patch(
    "/agents/:id/capabilities",
    {
      ...user,
      schema: {
        tags,
        params: IdParams,
        body: UpdateBotCapabilitiesRequest,
        response: { 200: BotCapabilityView },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const auth = authOf(req);
        const body = req.body;
        // Capability switches and private read selections share one JSON column.
        const row = await configurableBot(perms, req, tx, req.params.id, true);
        const policy = await loadPolicy(tx);

        const selection = body.toolSelection;
        const matches = (g: ToolGrant) =>
          !selection || (g.sourceId === selection.sourceId && g.sourceKind === selection.sourceKind);
        const tools = selection
          ? [...new Set(selection.names)].map((tool) => ({
              sourceKind: selection.sourceKind,
              sourceId: selection.sourceId,
              tool,
            }))
          : body.tools;
        // 07.19 code review WR-10: the organization's HR agent never gets an outside channel (hr-lock.ts).
        if (
          (HR_LOCKED_SWITCHES.some((key) => body[key] === true) || (tools?.length ?? 0) > 0) &&
          (await isOrganizationHrAgent(tx, row.id))
        ) {
          throw badRequest(
            "The HR agent reads people's pay, so it never uses the internet, memory, a sandbox, a browser, long tasks or other tools",
            "hr_agent_locked",
          );
        }
        if (row.scope === "personal" && body.replyMode === "all") {
          throw badRequest("A personal bot only lives in its owner's DM", "dm_only");
        }
        if (
          row.scope === "personal" &&
          body.dailyLimit !== undefined &&
          body.dailyLimit > policy.personalDailyLimitMax
        ) {
          throw badRequest(
            `The organization allows at most ${policy.personalDailyLimitMax} turns a day for personal bots`,
            "limit_above_policy",
          );
        }
        let edit: ReturnType<typeof editConnectedTools> | undefined;
        if (tools) {
          const catalog = await loadCatalog(tx);
          if (row.scope === "personal") {
            const explicit = await loadGrants(tx, row.id);
            const defaults = await connectedTools(tx, row, auth.userId, catalog, explicit);
            edit = editConnectedTools(
              row,
              explicit.filter(matches),
              defaults.enabled.filter(matches),
              tools,
              defaults.available.filter(matches),
              defaults.company,
            );
          }
          const indexed = new Map(
            catalog.map((source) => [
              `${source.sourceKind}:${source.sourceId}`,
              { source, names: new Set(source.tools.map((t) => t.name)) },
            ]),
          );
          for (const g of tools) {
            const entry = indexed.get(`${g.sourceKind}:${g.sourceId}`);
            const known = entry?.names.has(g.tool) && entry.source;
            if (!known) throw badRequest(`Unknown tool ${g.tool}`, "unknown_tool");
            if (!allowedCatalogToolName(known, g.tool)) {
              throw badRequest(`The tool ${g.tool} can never be enabled on a bot`, "dangerous_tool");
            }
          }
        }

        const caps = readCapabilities(row);
        const patch: Partial<BotCapabilities> = {};
        const changed: string[] = [];
        for (const key of TOGGLES) {
          const value = body[key];
          if (value === undefined || value === caps[key]) continue;
          (patch as Record<string, unknown>)[key] = value;
          changed.push(key);
        }
        let current = row;
        const overrides = edit?.overrides;
        if (changed.length > 0 || overrides) {
          const stored = (row.capabilities ?? {}) as Record<string, unknown>;
          const [updated] = await tx
            .update(agents)
            .set({ capabilities: { ...stored, ...patch, ...overrides } })
            .where(eq(agents.id, row.id))
            .returning();
          if (updated) current = updated;
        }
        let toolChange: { granted: string[]; revoked: string[] } | null = null;
        if (tools) {
          toolChange = await replaceGrants(tx, row.id, edit?.grants ?? tools, auth.userId, selection);
          if (edit) {
            toolChange.revoked.push(...edit.removed);
            toolChange.granted.push(...edit.added);
          }
          if (toolChange.granted.length > 0 || toolChange.revoked.length > 0) changed.push("tools");
        }

        if (changed.length > 0) {
          // Keys and tool names only: never values of free text (T-03.1-03-06).
          await core.audit.record(tx, {
            action: "agent.capabilities_updated",
            resourceType: "agent",
            resourceId: row.id,
            agentId: row.id,
            sessionId: auth.sessionId,
            metadata: {
              scope: row.scope,
              changed,
              ...(toolChange ? { granted: toolChange.granted, revoked: toolChange.revoked } : {}),
            },
          });
          await notifyCellConfig(core, tx, "agent.capabilities_updated", row.id);
        }
        return capabilityView(core, perms, req, tx, current, sandbox);
      }),
  );

  // ---- memory (D-10): the caller's own notes, never anyone else's (no admin read path exists)
  app.get(
    "/agents/:id/memories",
    { ...user, schema: { tags, params: IdParams, response: { 200: MemoryList } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        const row = await memoryBot(perms, req, tx, req.params.id);
        return { items: await listMemories(tx, memory, row.id, authOf(req).userId) };
      });
    },
  );

  const recordCleared = async (
    req: FastifyRequest,
    tx: Tx,
    agentId: string,
    count: number,
    scope: string,
  ) => {
    // The count only: never the text of what was forgotten (T-03.1-07-05).
    await core.audit.record(tx, {
      action: "agent.memory_cleared",
      resourceType: "agent",
      resourceId: agentId,
      agentId,
      sessionId: authOf(req).sessionId,
      metadata: { count, scope },
    });
  };

  app.delete(
    "/agents/:id/memories",
    { ...user, schema: { tags, params: IdParams, response: { 200: Ok } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const row = await memoryBot(perms, req, tx, req.params.id);
        const count = await clearMemories(tx, memory, row.id, authOf(req).userId);
        await recordCleared(req, tx, row.id, count, "all");
        return { ok: true as const };
      }),
  );

  app.delete(
    "/agents/:id/memories/:memoryId",
    { ...user, schema: { tags, params: MemoryParams, response: { 200: Ok } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const row = await memoryBot(perms, req, tx, req.params.id);
        const count = await clearMemories(tx, memory, row.id, authOf(req).userId, req.params.memoryId);
        if (count === 0) throw notFound("Note not found", "memory_not_found");
        await recordCleared(req, tx, row.id, count, "one");
        return { ok: true as const };
      }),
  );

  /**
   * The policy, which search providers the cell can run (the admin page explains the others) and the public list's
   * state next to its switch (07.41-12, D-04): the state and the last success only, never its error code or size.
   */
  const policyView = async (tx: Tx, policy: BotPolicy): Promise<BotPolicyView> => {
    const list = await registryMirrorStatus(core);
    return {
      ...policy,
      availableSearchProviders: [...(await availableSearchProviders(tx, core.env))].sort(),
      miniAppsAvailable: miniAppsAvailable(core),
      registryList: { state: list.state, lastOkAt: list.lastOkAt },
    };
  };

  app.get("/bot-policy", { ...manage, schema: { tags, response: { 200: BotPolicyView } } }, async (req) =>
    core.db.withTenant(tenant(req), async (tx) => policyView(tx, await loadPolicy(tx))),
  );

  app.put(
    "/bot-policy",
    { ...manage, schema: { tags, body: UpdateBotPolicyRequest, response: { 200: BotPolicyView } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const auth = authOf(req);
        const { policy, changed } = await savePolicy(tx, core.env, req.body, auth.userId);
        if (changed.length > 0) {
          await core.audit.record(tx, {
            action: "bot_policy.updated",
            resourceType: "bot_policy",
            resourceId: auth.organizationId,
            sessionId: auth.sessionId,
            metadata: { changed },
          });
          await notifyCellConfig(core, tx, "policy.updated", null);
        }
        return policyView(tx, policy);
      }),
  );

  app.get(
    "/bot-governance",
    { ...manage, schema: { tags, response: { 200: BotGovernanceList } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return { bots: await core.db.withTenant(tenant(req), (tx) => governanceList(tx)) };
    },
  );
}
