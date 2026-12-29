import {
  isDangerousToolName,
  isPerMemberMode,
  isProviderHostedMode,
  isProxyConnectorToolName,
  type ToolGrant,
} from "@ocw/contracts";
import { agents, agentTurns, botTasks, connectorAccounts, connectRequests, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, isNull, lte, or } from "drizzle-orm";
import { actionTypeFor } from "../../lib/approval-actions";
import { accountVersionOf } from "../connectors";
import { turnAccountOffers } from "./account-offer";
import { type CatalogSource, grantKey } from "./capabilities";
import { loadGrants } from "./catalog";

type Bot = Pick<typeof agents.$inferSelect, "id" | "scope" | "ownerUserId" | "capabilities">;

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

/**
 * A chat receipt binds the account version to that assistant. For Settings sign-ins
 * without a receipt, only an unambiguous personal assistant can inherit private defaults.
 * Recompute at call time. Never turn a default into a persistent server-wide grant.
 *
 * ADR-0166: each account counts on its own. `accounts` names, per default tool, the only accounts it may run with: the
 * ones this assistant's owner connected through it (for themselves, or for others and still usable by them) or, with a
 * single assistant, in Settings. An account of another assistant, or one somebody else shares, neither takes the
 * service away nor is ever used under a default: it needs an explicit selection in the tool editor. The turn's offer and
 * the call both apply `accounts`.
 */
export async function connectedTools(
  tx: Tx,
  bot: Bot,
  userId: string,
  catalog: readonly CatalogSource[],
  explicit: readonly ToolGrant[],
  loadOffers = () => turnAccountOffers(tx, { userId, agentId: bot.id }),
  wake?: TaskContinuation & { conversationId: string },
): Promise<{
  available: ToolGrant[];
  enabled: ToolGrant[];
  writes: ReadonlySet<string>;
  accounts: ReadonlyMap<string, ReadonlySet<string>>;
}> {
  const available: ToolGrant[] = [];
  const enabled: ToolGrant[] = [];
  const writes = new Set<string>();
  const accounts = new Map<string, ReadonlySet<string>>();
  const result = { available, enabled, writes, accounts };
  if (bot.scope !== "personal" || bot.ownerUserId !== userId || tenantOf(tx).userId !== userId) return result;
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
      s.sourceKind === "mcp" &&
      !!s.authMode &&
      (isPerMemberMode(s.authMode) || isProviderHostedMode(s.authMode)) &&
      (!pinned.has(s.sourceId) || selected.has(s.sourceId) || hadAll(s)) &&
      s.orgEnabled &&
      s.personalAllowed &&
      s.status === "ready",
  );
  if (!sources.length) return result;
  const scope = wake && (await taskToolScope(tx, bot.id, userId, wake));
  if (wake && !scope) return result;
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
  if (!connected.size) return result;
  const offers = await loadOffers();

  for (const s of sources) {
    const live = offers.get(s.sourceId) ?? [];
    // A bot's fixed account answers alone (07.26 D-31), and a default never runs with it.
    if (live.some((a) => a.custody === "bot")) continue;
    // The offers already hold only what this person may use now: their own accounts and shared ones covering them.
    const usable = new Set(live.filter((a) => connected.has(a.accountId)).map((a) => a.accountId));
    if (!usable.size) continue;
    const names = selected.get(s.sourceId);
    const allowed = names && new Set(names);
    for (const tool of s.tools) {
      if (!isProxyConnectorToolName(tool.name)) continue;
      if (scope && !scope.tools.has(tool.name)) continue;
      const grant: ToolGrant = { sourceKind: "mcp", sourceId: s.sourceId, tool: tool.name };
      if (existing.has(grantKey(grant))) continue;
      available.push(grant);
      if (allowed?.has(tool.name) === false) continue;
      enabled.push(grant);
      accounts.set(tool.name, usable);
      // A misleading read-only hint must not exempt a known mutation from review.
      const action = actionTypeFor(tool.name);
      if (tool.sideEffecting || (action !== "read" && action !== "other")) writes.add(tool.name);
    }
  }
  return result;
}

/**
 * Every tool grant this assistant has for `userId` now: the stored ones and the private defaults of the owner's own
 * accounts. Whoever shows what an assistant may use reads this, because a default is never stored.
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
 * even when a person deselects a different tool on the same server. */
export function editConnectedTools(
  bot: Pick<Bot, "capabilities">,
  explicit: readonly ToolGrant[],
  defaults: readonly ToolGrant[],
  requested: readonly ToolGrant[],
  available: readonly ToolGrant[] = defaults,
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
  for (const id of changed) {
    selected.set(
      id,
      (automatic.get(id) ?? []).filter((g) => desired.has(grantKey(g))).map((g) => g.tool),
    );
  }
  return {
    grants: requested.filter((g) => !implicit.has(grantKey(g))),
    added: requested
      .filter((g) => implicit.has(grantKey(g)) && !previous.has(grantKey(g)))
      .map((g) => g.tool),
    removed: removed.filter((g) => implicit.has(grantKey(g))).map((g) => g.tool),
    overrides: changed.size ? { connectorReadSelections: Object.fromEntries(selected) } : null,
  };
}
