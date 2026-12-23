import {
  isDangerousToolName,
  isPerMemberMode,
  isProviderHostedMode,
  type ToolGrant,
  TURN_CONNECTOR_TOOLS_MAX,
} from "@ocw/contracts";
import {
  type agents,
  agentTurns,
  botTasks,
  connectorAccounts,
  connectRequests,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, inArray, lte } from "drizzle-orm";
import { accountVersionOf } from "../connectors";
import { turnAccountOffers } from "./account-offer";
import type { CatalogSource } from "./capabilities";

type Bot = Pick<typeof agents.$inferSelect, "id" | "scope" | "ownerUserId" | "capabilities">;

export type TaskContinuation = { taskId: string; eventId: string };

// A wake may keep the private reads offered when the owner started this task. The
// ledger is an upper bound only. A missing start or a different controller fails closed.
async function taskReadScope(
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
function readSelections(bot: Pick<Bot, "capabilities">): Map<string, string[]> {
  const saved = bot.capabilities?.connectorReadSelections;
  const result = new Map<string, string[]>();
  if (saved && typeof saved === "object") {
    for (const [id, tools] of Object.entries(saved))
      result.set(id, Array.isArray(tools) ? tools.filter((v): v is string => typeof v === "string") : []);
  }
  return result;
}

/**
 * The owner consented to this account with this assistant. Derive only private read access
 * from that receipt, never a persistent server-wide tool grant. Resolve it again at call time.
 * A server with another possible credential needs an explicit selection in the tool editor.
 */
export async function connectedReads(
  tx: Tx,
  bot: Bot,
  userId: string,
  catalog: readonly CatalogSource[],
  explicit: readonly ToolGrant[],
  loadOffers = () => turnAccountOffers(tx, { userId, agentId: bot.id }),
  wake?: TaskContinuation & { conversationId: string },
): Promise<ToolGrant[]> {
  if (bot.scope !== "personal" || bot.ownerUserId !== userId || tenantOf(tx).userId !== userId) return [];
  const selected = readSelections(bot);
  for (const g of explicit)
    if (g.sourceKind === "mcp" && !selected.has(g.sourceId)) selected.set(g.sourceId, []);
  const sources = catalog.filter(
    (s) =>
      s.sourceKind === "mcp" &&
      !!s.authMode &&
      (isPerMemberMode(s.authMode) || isProviderHostedMode(s.authMode)) &&
      selected.get(s.sourceId)?.length !== 0 &&
      s.orgEnabled &&
      s.personalAllowed &&
      s.status === "ready" &&
      s.tools.some((t) => !t.sideEffecting),
  );
  if (!sources.length) return [];
  const scope = wake && (await taskReadScope(tx, bot.id, userId, wake));
  if (wake && !scope) return [];
  const rows = await tx
    .select({
      id: connectorAccounts.id,
      connectedAt: connectorAccounts.connectedAt,
      candidate: connectRequests.candidate,
    })
    .from(connectRequests)
    .innerJoin(
      connectorAccounts,
      and(
        eq(connectorAccounts.id, connectRequests.accountId),
        eq(connectorAccounts.serverId, connectRequests.serverId),
      ),
    )
    .where(
      and(
        inArray(
          connectRequests.serverId,
          sources.map((s) => s.sourceId),
        ),
        eq(connectRequests.askerUserId, userId),
        eq(connectRequests.agentId, bot.id),
        eq(connectRequests.intent, "connect"),
        eq(connectRequests.widget, "receipt"),
        eq(connectRequests.state, "done"),
        eq(connectRequests.outcome, "connected"),
        eq(connectorAccounts.custody, "member"),
        eq(connectorAccounts.ownerUserId, userId),
        eq(connectorAccounts.audienceKind, "owner"),
        eq(connectorAccounts.status, "connected"),
        scope ? lte(connectorAccounts.connectedAt, scope.createdAt) : undefined,
      ),
    );
  const connected = new Set(
    rows.filter((r) => r.candidate?.accountVersion === accountVersionOf(r)).map((r) => r.id),
  );
  if (!connected.size) return [];
  const offers = await loadOffers();
  const reads: ToolGrant[] = [];
  for (const s of sources) {
    const accounts = offers.get(s.sourceId);
    if (!accounts?.length || !accounts.every((a) => a.custody === "member" && connected.has(a.accountId)))
      continue;
    for (const tool of s.tools) {
      if (explicit.length + reads.length >= TURN_CONNECTOR_TOOLS_MAX) return reads;
      if (scope && !scope.tools.has(tool.name)) continue;
      if (selected.get(s.sourceId)?.includes(tool.name) === false) continue;
      if (!tool.sideEffecting && !isDangerousToolName(tool.name))
        reads.push({ sourceKind: "mcp", sourceId: s.sourceId, tool: tool.name });
    }
  }
  return reads;
}

/** Saving the tools editor must never promote a private default to a permanent grant,
 * even when a person deselects a different tool on the same server. */
export function editConnectedReads(
  bot: Pick<Bot, "capabilities">,
  explicit: readonly ToolGrant[],
  defaults: readonly ToolGrant[],
  requested: readonly ToolGrant[],
) {
  const selected = readSelections(bot);
  const key = (g: ToolGrant) => [g.sourceKind, g.sourceId, g.tool].join(":");
  const desired = new Set(requested.map(key));
  const implicit = new Set(defaults.map(key));
  const removed = [...explicit, ...defaults].filter((g) => g.sourceKind === "mcp" && !desired.has(key(g)));
  const previous = new Set([...explicit, ...defaults].map(key));
  const changed = new Set(removed.map((g) => g.sourceId));
  const automatic = new Set(defaults.map((g) => g.sourceId));
  for (const g of requested)
    if (g.sourceKind === "mcp" && automatic.has(g.sourceId) && !previous.has(key(g))) changed.add(g.sourceId);
  for (const id of changed) {
    selected.set(
      id,
      defaults.filter((g) => g.sourceId === id && desired.has(key(g))).map((g) => g.tool),
    );
  }
  return {
    grants: requested.filter((g) => !implicit.has(key(g))),
    removed: removed.filter((g) => implicit.has(key(g))).map((g) => g.tool),
    overrides: changed.size ? { connectorReadSelections: Object.fromEntries(selected) } : null,
  };
}
