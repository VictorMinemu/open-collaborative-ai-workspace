import { isInventoryMode, isOrgCredentialMode, rendersInCell } from "@ocw/contracts";
import { agents, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import type { PermissionService } from "../organization";
import { agentResource } from "../organization";
import { loadCatalog, loadGrants } from "./catalog";
import { connectedTools, madeByOwner, selectionOf } from "./connected-tools";
import { isOrganizationHrAgent } from "./hr-lock";
import { findBot, loadBotFacts, notifyCellConfig } from "./routes";

/**
 * ADR-0182: one service as the owner's private chat with their personal agent has it, for `ocw_connect`:
 * - `on`: this agent may already use something of it;
 * - `off`: the person could use it, and only the agent's own choice is missing (its owner turned it off, or somebody
 *   else designed the agent). The owner's yes on a card is enough;
 * - `not_allowed`: the company keeps it out of personal agents, which only an admin changes;
 * - `other`: nothing here to turn on (a team bot, a service that needs an account first, one that does not answer).
 */
export type CompanyServiceState = "on" | "off" | "not_allowed" | "other";

export async function companyServiceState(
  tx: Tx,
  p: { agentId: string; userId: string; serverId: string },
): Promise<CompanyServiceState> {
  const bot = await findBot(tx, p.agentId);
  if (bot?.scope !== "personal" || bot.ownerUserId !== p.userId || bot.status === "disabled") return "other";
  if (await isOrganizationHrAgent(tx, bot.id)) return "other";
  const catalog = await loadCatalog(tx, { descriptions: false });
  const source = catalog.find((s) => s.sourceKind === "mcp" && s.sourceId === p.serverId);
  if (!source?.authMode || isInventoryMode(source.authMode) || !source.orgEnabled) return "other";
  // The company holds the access, so a service that does not answer has nothing to turn on. One each person signs in to
  // may just be waiting for its first account.
  const companyHeld = isOrgCredentialMode(source.authMode) || rendersInCell(source.authMode);
  if (companyHeld && source.status !== "ready") return "other";
  if (!source.personalAllowed) return "not_allowed";
  if (source.status !== "ready") return "other";
  const explicit = await loadGrants(tx, bot.id);
  const mine = (g: { sourceKind: string; sourceId: string }) =>
    g.sourceKind === "mcp" && g.sourceId === p.serverId;
  if (explicit.some(mine)) return "on";
  const defaults = await connectedTools(tx, bot, p.userId, catalog, explicit);
  if (defaults.enabled.some(mine)) return "on";
  // Offered but not chosen: its owner switched every tool off.
  if (defaults.available.some(mine)) return "off";
  return companyHeld && !madeByOwner(bot) && selectionOf(bot, p.serverId) === undefined ? "off" : "other";
}

/**
 * ADR-0191: the accounts of one service this personal agent may use for its owner in their private chat, by id. Null =
 * no limit of its own: a tool somebody chose for the agent, or a bot that is not this person's personal agent.
 * `companyServices` = `companyServicesFor` the turn that asks, so this never names an account its calls would refuse.
 */
export async function accountsOfferedTo(
  tx: Tx,
  p: { agentId: string; userId: string; serverId: string; companyServices: boolean },
): Promise<ReadonlySet<string> | null> {
  const bot = await findBot(tx, p.agentId);
  if (bot?.scope !== "personal" || bot.ownerUserId !== p.userId) return null;
  const mine = (g: { sourceKind: string; sourceId: string }) =>
    g.sourceKind === "mcp" && g.sourceId === p.serverId;
  const explicit = await loadGrants(tx, bot.id);
  if (explicit.some(mine)) return null;
  const catalog = await loadCatalog(tx, { descriptions: false });
  const defaults = await connectedTools(
    tx,
    bot,
    p.userId,
    catalog,
    explicit,
    undefined,
    undefined,
    p.companyServices,
  );
  return new Set(defaults.enabled.filter(mine).flatMap((g) => [...(defaults.accounts.get(g.tool) ?? [])]));
}

/**
 * The owner's yes to one service in their private chat with this agent. For an agent they made themselves the switch-off
 * is forgotten, so new tools come too; for one somebody else designed, the tools it has now become its selection. It
 * never widens a narrower choice: stored grants and a shorter list stay as they are. Never a stored grant: unattended
 * work gets nothing from it. Null when the caller may not configure the agent (any more).
 */
export async function turnOnService(
  core: Core,
  tx: Tx,
  perms: PermissionService,
  p: { agentId: string; userId: string; serverId: string },
): Promise<true | null> {
  const bot = await findBot(tx, p.agentId, true);
  if (bot?.scope !== "personal" || bot.ownerUserId !== p.userId || bot.status === "disabled") return null;
  if (await isOrganizationHrAgent(tx, bot.id)) return null;
  const resource = agentResource(await loadBotFacts(tx, bot), p.userId);
  if (!(await perms.decide(tx, { kind: "user", userId: p.userId }, "bot.configure", resource)).allowed)
    return null;
  const catalog = await loadCatalog(tx, { descriptions: false });
  const source = catalog.find((s) => s.sourceKind === "mcp" && s.sourceId === p.serverId);
  if (!source) return null;
  const stored = (bot.capabilities ?? {}) as Record<string, unknown>;
  const selections = { ...((stored.connectorReadSelections ?? {}) as Record<string, unknown>) };
  const pinned = (await loadGrants(tx, bot.id)).some(
    (g) => g.sourceKind === "mcp" && g.sourceId === p.serverId,
  );
  const chosen = selectionOf(bot, p.serverId);
  const off = chosen !== undefined && chosen.length === 0;
  // A service each person signs in to is there with their account: only a switch-off is ever undone.
  const companyHeld =
    source.authMode !== undefined && (isOrgCredentialMode(source.authMode) || rendersInCell(source.authMode));
  if (pinned || (!off && (chosen !== undefined || madeByOwner(bot) || !companyHeld))) return true;
  if (madeByOwner(bot) || !companyHeld) delete selections[p.serverId];
  else selections[p.serverId] = source.tools.map((t) => t.name);
  await tx
    .update(agents)
    .set({ capabilities: { ...stored, connectorReadSelections: selections } })
    .where(eq(agents.id, bot.id));
  await core.audit.record(tx, {
    action: "agent.capabilities_updated",
    resourceType: "agent",
    resourceId: bot.id,
    agentId: bot.id,
    userId: p.userId,
    metadata: { scope: bot.scope, changed: ["tools"], serverId: p.serverId, from: "connect_card" },
  });
  await notifyCellConfig(core, tx, "agent.capabilities_updated", bot.id);
  return true;
}
