import {
  type ConnectorAuthMode,
  isDangerousToolName,
  isInventoryMode,
  isOrgCredentialMode,
  isPerMemberMode,
  isProviderHostedMode,
  isProxyConnectorToolName,
  rendersInCell,
  type ToolGrant,
  usesConnectorProxy,
} from "@ocw/contracts";
import { agents, agentTurns, botTasks, connectorAccounts, connectRequests, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { actionTypeFor, approvalWords, mayChange } from "../../lib/approval-actions";
import { type AccountOffer, accountVersionOf } from "../connectors";
import { turnAccountOffers } from "./account-offer";
import { type CatalogSource, grantKey } from "./capabilities";
import { loadGrants } from "./catalog";

type Bot = Pick<
  typeof agents.$inferSelect,
  "id" | "scope" | "ownerUserId" | "capabilities" | "createdBy" | "templateVersion"
>;

export type TaskContinuation = { taskId: string; eventId: string };

// A wake may keep the private tools offered when the owner started this task. The
// ledger is an upper bound only. A missing start or a different controller fails closed.
async function taskToolScope(
  tx: Tx,
  agentId: string,
  userId: string,
  wake: TaskContinuation & { conversationId: string },
) {
  const [start] = await tx
    .select({ tools: agentTurns.tools, createdAt: agentTurns.createdAt })
    .from(botTasks)
    .innerJoin(
      agentTurns,
      and(eq(agentTurns.eventId, botTasks.startedEventId), eq(agentTurns.taskId, botTasks.id)),
    )
    .where(
      and(
        eq(botTasks.id, wake.taskId),
        eq(botTasks.currentEventId, wake.eventId),
        eq(botTasks.kind, "task"),
        eq(botTasks.status, "running"),
        eq(botTasks.agentId, agentId),
        eq(botTasks.requesterUserId, userId),
        eq(botTasks.conversationId, wake.conversationId),
        eq(agentTurns.agentId, agentId),
        eq(agentTurns.userId, userId),
        eq(agentTurns.conversationId, wake.conversationId),
        inArray(agentTurns.originKind, ["mention", "reply_mode", "question_answer"]),
      ),
    )
    .limit(1);
  return start && { tools: new Set(start.tools), createdAt: start.createdAt };
}

// A manual edit pins the remaining chat defaults for this server. Off is an empty list.
function toolSelections(bot: Pick<Bot, "capabilities">): Map<string, string[]> {
  // Keep the stored key so earlier opt-outs survive the upgrade.
  const saved = bot.capabilities?.connectorReadSelections;
  const result = new Map<string, string[]>();
  if (saved && typeof saved === "object") {
    for (const [id, tools] of Object.entries(saved))
      result.set(id, Array.isArray(tools) ? tools.filter((v): v is string => typeof v === "string") : []);
  }
  return result;
}

/** What this agent's owner chose for one service: undefined = nothing yet, empty = off. */
export const selectionOf = (bot: Pick<Bot, "capabilities">, serverId: string): string[] | undefined =>
  toolSelections(bot).get(serverId);

/** A service each person signs in to with their own account (directly or through the connection provider). */
const personalSource = (s: CatalogSource): boolean =>
  !!s.authMode && (isPerMemberMode(s.authMode) || isProviderHostedMode(s.authMode));

/** Installed, on for the organization and for personal agents, and answering. */
const sourceReady = (s: CatalogSource): boolean =>
  s.sourceKind === "mcp" && !!s.authMode && s.orgEnabled && s.personalAllowed && s.status === "ready";

/** A tool a private default may offer: a person's words or a known name can make it a change, never a safe one. */
const changes = (t: CatalogSource["tools"][number]): boolean => {
  const action = actionTypeFor(t.name);
  return t.sideEffecting || (action !== "read" && action !== "other");
};

const RUNS = /(?:^|_)(?:apply|call|exec|execute|import|invoke|run|sql|trigger|upload)(?:_|$)/;
/**
 * The same for a service the company holds, where nobody chose the tool: it fails closed. A read-only hint is not enough
 * for a name that tidies up, edits or runs something (`archive_item`, `run_report`).
 */
const companyChanges = (t: CatalogSource["tools"][number]): boolean =>
  changes(t) || mayChange(t.name, !t.sideEffecting) || RUNS.test(approvalWords(t.name));

/** The names a default may carry: a proxied tool's logical name, or one the cell may run. */
const offerable = (mode: ConnectorAuthMode, name: string): boolean =>
  usesConnectorProxy(mode) ? isProxyConnectorToolName(name) : !isDangerousToolName(name);

/** ADR-0182: the owner made this agent themselves, so nobody else chose what it may use. */
export const madeByOwner = (bot: Pick<Bot, "createdBy" | "ownerUserId" | "templateVersion">): boolean =>
  bot.createdBy === bot.ownerUserId && bot.templateVersion === null;

/**
 * ADR-0182: the services this personal agent may use because the company holds the access, before any per-person check.
 * A source with stored grants keeps exactly those, one its owner turned off stays off (an empty selection), and an agent
 * made from a template or by somebody else has none until its owner says yes to the service (a stored selection).
 */
function companySources(
  bot: Bot,
  catalog: readonly CatalogSource[],
  explicit: readonly ToolGrant[],
): { source: CatalogSource; allows: (tool: string) => boolean }[] {
  if (bot.scope !== "personal") return [];
  const selected = toolSelections(bot);
  const pinned = new Set(explicit.filter((g) => g.sourceKind === "mcp").map((g) => g.sourceId));
  return catalog.flatMap((source) => {
    // A public inventory keeps its explicit grant: adaptive approvals are bound to the moment its owner gave it.
    if (!sourceReady(source) || (source.authMode && isInventoryMode(source.authMode))) return [];
    const names = selected.get(source.sourceId);
    if (!names && (pinned.has(source.sourceId) || !madeByOwner(bot))) return [];
    return [{ source, allows: (tool: string) => !names || names.includes(tool) }];
  });
}

/**
 * ADR-0182: the company tools the cell itself runs for a personal agent (servers with the organization's headers), for
 * its configuration. Like every tool there it is an upper bound: each turn and each call decide again for the person.
 */
export function companyCellTools(
  bot: Bot,
  catalog: readonly CatalogSource[],
  explicit: readonly ToolGrant[],
): ToolGrant[] {
  const existing = new Set(explicit.map(grantKey));
  return companySources(bot, catalog, explicit)
    .filter(({ source }) => source.authMode && rendersInCell(source.authMode))
    .flatMap(({ source, allows }) =>
      source.tools
        .filter((t) => !isDangerousToolName(t.name) && allows(t.name))
        .map((t): ToolGrant => ({ sourceKind: "mcp", sourceId: source.sourceId, tool: t.name })),
    )
    .filter((g) => !existing.has(grantKey(g)));
}

/**
 * A chat receipt binds the account version to that assistant. For Settings sign-ins
 * without a receipt, only an unambiguous personal assistant can inherit private defaults.
 * Recompute at call time. Never turn a default into a persistent server-wide grant.
 *
 * ADR-0166: each account counts on its own. `accounts` names, per default tool, the only accounts it may run with: the
 * ones this assistant's owner connected through it (for themselves, or for others and still usable by them) or, with a
 * single assistant, in Settings. An account of another assistant neither takes the service away nor is ever used beside a
 * default of their own. The turn's offer and the call both apply `accounts`.
 *
 * ADR-0182: with `company`, a service whose access the company holds is a default too: the organization's own account,
 * its headers, and, on a per-person service, the accounts shared with them. `app.mcp_server_usable` decides for the
 * person, and every change is in `writes` (it always asks).
 *
 * ADR-0191: the shared accounts are there beside the owner's own too. `writes` then follows the own account, and
 * `sharedWrites` says for each tool which accounts carry the company's rule instead, so neither changes the other's.
 */
export async function connectedTools(
  tx: Tx,
  bot: Bot,
  userId: string,
  catalog: readonly CatalogSource[],
  explicit: readonly ToolGrant[],
  loadOffers = () => turnAccountOffers(tx, { userId, agentId: bot.id }),
  wake?: TaskContinuation & { conversationId: string },
  company = !wake,
): Promise<{
  available: ToolGrant[];
  enabled: ToolGrant[];
  writes: ReadonlySet<string>;
  accounts: ReadonlyMap<string, ReadonlySet<string>>;
  /** ADR-0191: per tool that changes something, the shared accounts offered beside an own one: they always ask. */
  sharedWrites: ReadonlyMap<string, ReadonlySet<string>>;
  /** ADR-0182: the sources offered because the company holds the access. */
  company: ReadonlySet<string>;
}> {
  const available: ToolGrant[] = [];
  const enabled: ToolGrant[] = [];
  const writes = new Set<string>();
  const accounts = new Map<string, ReadonlySet<string>>();
  const sharedWrites = new Map<string, ReadonlySet<string>>();
  const fromCompany = new Set<string>();
  const result = { available, enabled, writes, accounts, sharedWrites, company: fromCompany };
  if (bot.scope !== "personal" || bot.ownerUserId !== userId || tenantOf(tx).userId !== userId) return result;
  const existing = new Set(explicit.map(grantKey));
  const own = await ownAccounts(tx, bot, userId, catalog, explicit, wake);
  const shared = company ? await usableByPerson(tx, userId, companySources(bot, catalog, explicit)) : [];
  const needsOffers =
    own.connected.size > 0 ||
    shared.some(({ source: s }) => personalSource(s) || (!!s.authMode && isOrgCredentialMode(s.authMode)));
  const offers = needsOffers ? await loadOffers() : new Map<string, AccountOffer[]>();

  const offer = (
    s: CatalogSource,
    allows: (tool: string) => boolean,
    usable: ReadonlySet<string> | null,
    asks: (tool: CatalogSource["tools"][number]) => boolean,
    scope?: ReadonlySet<string>,
  ) => {
    for (const tool of s.tools) {
      if (!s.authMode || !offerable(s.authMode, tool.name)) continue;
      if (scope && !scope.has(tool.name)) continue;
      const grant: ToolGrant = { sourceKind: "mcp", sourceId: s.sourceId, tool: tool.name };
      if (existing.has(grantKey(grant))) continue;
      available.push(grant);
      if (!allows(tool.name)) continue;
      enabled.push(grant);
      if (usable) accounts.set(tool.name, usable);
      // A misleading read-only hint must not exempt a known mutation from review.
      if (asks(tool)) writes.add(tool.name);
    }
  };

  const served = new Set<string>();
  const withShared = new Set(shared.map(({ source }) => source.sourceId));
  for (const { source, allows } of own.sources) {
    const live = offers.get(source.sourceId) ?? [];
    // A bot's fixed account answers alone (07.26 D-31), and a default never runs with it.
    if (live.some((a) => a.custody === "bot")) continue;
    // The offers already hold only what this person may use now: their own accounts and shared ones covering them.
    const usable = new Set(live.filter((a) => own.connected.has(a.accountId)).map((a) => a.accountId));
    if (!usable.size) continue;
    served.add(source.sourceId);
    if (withShared.has(source.sourceId)) {
      const held = new Set(live.filter((a) => a.custody === "org").map((a) => a.accountId));
      for (const id of held) usable.add(id);
      if (held.size)
        for (const tool of source.tools) if (companyChanges(tool)) sharedWrites.set(tool.name, held);
    }
    offer(source, allows, usable, changes, own.scope);
  }
  for (const { source, allows } of shared) {
    if (served.has(source.sourceId) || !source.authMode) continue;
    fromCompany.add(source.sourceId);
    // The organization's headers answer without an account.
    if (!personalSource(source) && !isOrgCredentialMode(source.authMode)) {
      offer(source, allows, null, companyChanges);
      continue;
    }
    const live = offers.get(source.sourceId) ?? [];
    if (live.some((a) => a.custody === "bot")) continue;
    const usable = new Set(live.filter((a) => a.custody === "org").map((a) => a.accountId));
    if (usable.size) offer(source, allows, usable, companyChanges);
  }
  return result;
}

/** Kept with the turn's stored tool flags, under a key no tool can have (a tool name holds no ":"). */
const DELIVERY_KEY = "turn:delivery";

/** The tool flags as the turn stores them, with whether its delivery itself brought content from outside (ADR-0191). */
export function storedToolFlags(
  flags: Readonly<Record<string, unknown>>,
  broughtOutside: boolean,
): Record<string, unknown> {
  return { ...flags, [DELIVERY_KEY]: { broughtOutside } };
}

/**
 * ADR-0182: whether a stored turn may carry the company's services, for a decision at call time. Delivery never offers
 * them to unattended work, nor to one that brings content from outside; a call of such a turn must not find them either.
 * What the turn read later does not count: the person's own request opened it. A turn that did not store how it was
 * delivered is judged by its marks, on the closed side.
 */
export function companyServicesFor(turn: {
  originKind: string;
  toolFlags: Readonly<Record<string, unknown>>;
  tainted: boolean;
  taintInherited: boolean;
}): boolean {
  if (UNATTENDED_ORIGINS.has(turn.originKind)) return false;
  const delivery = turn.toolFlags[DELIVERY_KEY] as { broughtOutside?: unknown } | undefined;
  return delivery ? delivery.broughtOutside === false : !turn.tainted || turn.taintInherited;
}
const UNATTENDED_ORIGINS: ReadonlySet<string> = new Set([
  "automation",
  "automation_item",
  "consult",
  "import",
  "person_request",
  "task",
  "work_session",
]);

/**
 * ADR-0182: per personal agent, the organization's own services its owner may not use now. The cell's configuration
 * lists them last, so they never take the room of one the owner may use.
 */
export async function servicesOwnersMayNotUse(tx: Tx): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const { rows } = await tx.execute<{ agent_id: string; server_id: string }>(sql`
    select a.id as agent_id, s.id as server_id
      from app.agents a join app.mcp_servers s on s.organization_id = a.organization_id
     where a.scope = 'personal' and a.deleted_at is null and a.owner_user_id is not null
       and s.personal_allowed and s.org_enabled and s.auth_mode = 'org_secret'
       and not app.mcp_server_usable(s.id, a.owner_user_id)`);
  const out = new Map<string, Set<string>>();
  for (const r of rows) out.set(r.agent_id, (out.get(r.agent_id) ?? new Set()).add(r.server_id));
  return out;
}

/** ADR-0182: of these services, the ones this person may use now (the server's audience, in this organization only). */
async function usableByPerson<T extends { source: CatalogSource }>(
  tx: Tx,
  userId: string,
  sources: readonly T[],
): Promise<T[]> {
  if (!sources.length) return [];
  const rows = await tx.execute<{ id: string }>(
    sql`select id from app.mcp_servers where app.mcp_server_usable(id, ${userId}::uuid)`,
  );
  const usable = new Set(rows.rows.map((r) => String(r.id)));
  return sources.filter(({ source }) => usable.has(source.sourceId));
}

/** The per-person services this assistant may use with its owner's own accounts, and which accounts those are. */
async function ownAccounts(
  tx: Tx,
  bot: Bot,
  userId: string,
  catalog: readonly CatalogSource[],
  explicit: readonly ToolGrant[],
  wake?: TaskContinuation & { conversationId: string },
): Promise<{
  sources: { source: CatalogSource; allows: (tool: string) => boolean }[];
  connected: ReadonlySet<string>;
  scope?: ReadonlySet<string>;
}> {
  const none = { sources: [], connected: new Set<string>() };
  const selected = toolSelections(bot);
  const pinned = new Set(explicit.filter((g) => g.sourceKind === "mcp").map((g) => g.sourceId));
  const existing = new Set(explicit.map(grantKey));
  // A legacy "All" selection could never include messaging operations. Only fill that
  // gap when every previously selectable tool is still granted and no opt-out exists.
  const hadAll = (s: CatalogSource) => {
    const previous = s.tools.filter((t) => !isDangerousToolName(t.name));
    return (
      previous.length > 0 &&
      previous.every((t) => existing.has(grantKey({ sourceKind: "mcp", sourceId: s.sourceId, tool: t.name })))
    );
  };
  const sources = catalog.filter(
    (s) =>
      sourceReady(s) &&
      personalSource(s) &&
      (!pinned.has(s.sourceId) || selected.has(s.sourceId) || hadAll(s)),
  );
  if (!sources.length) return none;
  const scope = wake && (await taskToolScope(tx, bot.id, userId, wake));
  if (wake && !scope) return none;
  const rows = await tx
    .select({
      id: connectorAccounts.id,
      connectedAt: connectorAccounts.connectedAt,
      createdBy: connectorAccounts.createdBy,
      audienceKind: connectorAccounts.audienceKind,
      receipt: connectRequests.id,
      agentId: connectRequests.agentId,
      candidate: connectRequests.candidate,
    })
    .from(connectorAccounts)
    .leftJoin(
      connectRequests,
      and(
        eq(connectorAccounts.id, connectRequests.accountId),
        eq(connectorAccounts.serverId, connectRequests.serverId),
        eq(connectRequests.askerUserId, userId),
        eq(connectRequests.intent, "connect"),
        eq(connectRequests.widget, "receipt"),
        eq(connectRequests.state, "done"),
        eq(connectRequests.outcome, "connected"),
      ),
    )
    .where(
      and(
        inArray(
          connectorAccounts.serverId,
          sources.map((s) => s.sourceId),
        ),
        or(
          and(
            eq(connectorAccounts.custody, "member"),
            eq(connectorAccounts.ownerUserId, userId),
            eq(connectorAccounts.audienceKind, "owner"),
          ),
          // One this person connected for others through this assistant: only its receipt can qualify it below.
          and(eq(connectorAccounts.custody, "org"), eq(connectorAccounts.createdBy, userId)),
        ),
        // One that must sign in again keeps its tools: the call says so and offers the reconnection.
        inArray(connectorAccounts.status, ["connected", "needs_reconnect"]),
        scope ? lte(connectorAccounts.connectedAt, scope.createdAt) : undefined,
      ),
    );
  const connected = new Set(
    rows
      .filter((r) => r.agentId === bot.id && r.candidate?.accountVersion === accountVersionOf(r))
      .map((r) => r.id),
  );
  // Never reinterpret a different assistant's receipt or an outdated version as a Settings sign-in.
  const settings = rows.filter(
    (r) => r.receipt === null && r.audienceKind === "owner" && r.createdBy === userId,
  );
  if (settings.length) {
    const personal = await tx
      .select({ id: agents.id, templateVersion: agents.templateVersion, createdBy: agents.createdBy })
      .from(agents)
      .where(and(eq(agents.ownerUserId, userId), eq(agents.scope, "personal"), isNull(agents.deletedAt)))
      .limit(2);
    const only = personal.length === 1 ? personal[0] : undefined;
    if (only?.id === bot.id && only.createdBy === userId && only.templateVersion === null) {
      for (const row of settings) connected.add(row.id);
    }
  }
  return {
    sources: sources.map((source) => {
      const names = selected.get(source.sourceId);
      return { source, allows: (tool: string) => !names || names.includes(tool) };
    }),
    connected,
    ...(scope ? { scope: scope.tools } : {}),
  };
}

/**
 * Every tool grant this assistant has for `userId` now: the stored ones and the private defaults (the owner's own
 * accounts and the company's services). Whoever shows what an assistant may use reads this, because a default is never stored.
 */
export async function grantsInEffect(
  tx: Tx,
  bot: Bot,
  userId: string,
  catalog: readonly CatalogSource[],
): Promise<ToolGrant[]> {
  const explicit = await loadGrants(tx, bot.id);
  return [...explicit, ...(await connectedTools(tx, bot, userId, catalog, explicit)).enabled];
}

/** Saving the tools editor must never promote a private default to a permanent grant,
 * even when a person deselects a different tool on the same server.
 *
 * ADR-0182: turning on a tool of a `company` service that was off stores a grant, as it always did: the default covers
 * only the owner's private chat, and this is how they give the tool to their schedules too. */
export function editConnectedTools(
  bot: Pick<Bot, "capabilities">,
  explicit: readonly ToolGrant[],
  defaults: readonly ToolGrant[],
  requested: readonly ToolGrant[],
  available: readonly ToolGrant[] = defaults,
  company: ReadonlySet<string> = new Set(),
) {
  const selected = toolSelections(bot);
  const desired = new Set(requested.map(grantKey));
  const implicit = new Set(available.map(grantKey));
  const removed = [...explicit, ...defaults].filter(
    (g) => g.sourceKind === "mcp" && !desired.has(grantKey(g)),
  );
  const previous = new Set([...explicit, ...defaults].map(grantKey));
  const changed = new Set(removed.map((g) => g.sourceId));
  const automatic = Map.groupBy(available, (g) => g.sourceId);
  for (const g of requested)
    if (g.sourceKind === "mcp" && automatic.has(g.sourceId) && !previous.has(grantKey(g)))
      changed.add(g.sourceId);
  const chosen = (g: ToolGrant) =>
    g.sourceKind === "mcp" && company.has(g.sourceId) && !previous.has(grantKey(g));
  for (const id of changed) {
    selected.set(
      id,
      (automatic.get(id) ?? []).filter((g) => desired.has(grantKey(g)) && !chosen(g)).map((g) => g.tool),
    );
  }
  return {
    grants: requested.filter((g) => !implicit.has(grantKey(g)) || chosen(g)),
    added: requested
      .filter((g) => implicit.has(grantKey(g)) && !previous.has(grantKey(g)) && !chosen(g))
      .map((g) => g.tool),
    removed: removed.filter((g) => implicit.has(grantKey(g))).map((g) => g.tool),
    overrides: changed.size ? { connectorReadSelections: Object.fromEntries(selected) } : null,
  };
}
