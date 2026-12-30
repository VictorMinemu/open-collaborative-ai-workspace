import {
  type CardFile,
  type CardListEntry,
  CONNECTOR_CARD_ACCOUNTS_MAX,
  type ConnectorAuthMode,
  isOrgCredentialMode,
  isPerMemberMode,
  isProviderHostedMode,
} from "@ocw/contracts";
import { mcpServers, mcpServerTools } from "@ocw/db";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { type CardFileProvider, type CardReader, cardMarkdown, cardTitle } from "../../lib/file-card";
import {
  effectiveTools,
  findBot,
  grantsInEffect,
  loadBotFacts,
  loadCatalog,
  loadPolicy,
  readCapabilities,
} from "../bot-capabilities";
import { agentResource, loadPrincipalFacts } from "../organization";
import { loadToolApprovalPolicies, resolveToolApproval } from "../tool-approval";
import { type AccountCandidate, accountCallNames, pickAccount } from "./account-choice";
import { accountCandidates } from "./account-store";

/** A private turn's tool set, intersected with current audience and bot grants. Never project credential rows. */
async function visible({ tx, userId, agentId, perms, req }: CardReader, only?: string) {
  const bot = await findBot(tx, agentId);
  if (!bot || bot.status === "disabled" || !(await perms.can(req, tx, "connector.connect"))) return [];
  const catalog = await loadCatalog(tx);
  const grants = await grantsInEffect(tx, bot, userId, catalog);
  const candidates = effectiveTools({
    scope: bot.scope,
    caps: readCapabilities(bot),
    policy: await loadPolicy(tx),
    catalog,
    grants,
    humanToolAllowed: () => null,
  });
  const allowed = new Map<string, Set<string>>();
  const resource = agentResource(await loadBotFacts(tx, bot), userId);
  for (const candidate of candidates) {
    if (!candidate.effective || candidate.sourceKind !== "mcp" || (only && candidate.sourceId !== only))
      continue;
    if (
      !(await perms.can(
        req,
        tx,
        "bot.tool.use",
        { ...resource, tool: candidate.tool },
        { as: { kind: "agent", agentId, onBehalfOfUserId: userId } },
      ))
    )
      continue;
    const tools = allowed.get(candidate.sourceId) ?? new Set<string>();
    tools.add(candidate.tool);
    allowed.set(candidate.sourceId, tools);
  }
  const ids = [...allowed.keys()];
  if (!ids.length) return [];
  const servers = await tx
    .select({ id: mcpServers.id, name: mcpServers.name, url: mcpServers.url, mode: mcpServers.authMode })
    .from(mcpServers)
    .where(and(inArray(mcpServers.id, ids), sql`app.mcp_server_usable(${mcpServers.id},${userId}::uuid)`))
    .orderBy(asc(mcpServers.name));
  const answers: Array<
    ServerAccounts & { id: string; title: string; tools: Set<string>; host: string | null }
  > = [];
  for (const server of servers) {
    // The viewer's own lens only (`withTenant` of this user): the SQL function answers nothing for anyone else.
    const candidates = await accountCandidates(tx, { serverId: server.id, userId, agentId });
    answers.push({
      id: server.id,
      title: cardTitle(server.name),
      tools: allowed.get(server.id) ?? new Set<string>(),
      host: server.url ? new URL(server.url).hostname : null,
      ...accountsOf(server.mode, candidates),
    });
  }
  return answers;
}

interface ServerAccounts {
  status: string;
  accounts: Array<{ label: string; isDefault: boolean }>;
  organizationAccount: boolean;
}

/**
 * What one server's card says about the accounts that would answer for this viewer (07.40 D-03, D-04), from their
 * candidates only: the agent's own connected account first, then (member servers) every account the viewer may use, their
 * own first and the shared ones after them (ADR-0191), else (organization-credential servers) the most specific shared
 * account, every tied one when a person has to choose. More than the card holds: the status keeps the whole count.
 * Never another member's own account: the candidates never hold one. Servers without accounts (cell headers, public
 * inventory) keep answering as the organization's.
 */
function accountsOf(mode: ConnectorAuthMode, candidates: readonly AccountCandidate[]): ServerAccounts {
  if (candidates.some((c) => c.custody === "bot" && c.status === "connected"))
    return { status: "Agent account", accounts: [], organizationAccount: false };
  if (isPerMemberMode(mode) || isProviderHostedMode(mode)) {
    const own = candidates.filter((c) => c.audienceKind === "owner");
    // 07.40 review MD-05: without an own account, the shared organization-held account the viewer's calls use there
    // (company, team or named people in their audience; the same pick as on an organization server).
    const shared = candidates.filter((c) => c.custody === "org");
    if (!own.length && shared.length > 0) return sharedAccountsOf(shared);
    const rows = [...own, ...shared];
    const names = accountCallNames(rows);
    const ownIds = new Set(own.map((c) => c.accountId));
    const labelOf = (c: AccountCandidate) => {
      const name = names.get(c.accountId) ?? c.label;
      const label = cardTitle(name);
      const told = ownIds.has(c.accountId) || name !== c.label || label.endsWith(" (shared)");
      return { label: told ? label : `${label} (shared)`, isDefault: c.isDefault };
    };
    const status = !rows.length
      ? "Not connected"
      : rows.some((r) => r.status === "needs_reconnect")
        ? "Needs reconnecting"
        : rows.length > 1
          ? rows.length + " accounts"
          : "Connected";
    return { status, accounts: shownOf(rows.map(labelOf)), organizationAccount: false };
  }
  if (!isOrgCredentialMode(mode)) return { status: "Connected", accounts: [], organizationAccount: true };
  return sharedAccountsOf(candidates);
}

/** What fits on the card; the last line says how many do not. */
function shownOf(accounts: ServerAccounts["accounts"]): ServerAccounts["accounts"] {
  if (accounts.length <= CONNECTOR_CARD_ACCOUNTS_MAX) return accounts;
  const shown = accounts.slice(0, CONNECTOR_CARD_ACCOUNTS_MAX - 1);
  return [...shown, { label: `and ${accounts.length - shown.length} more`, isDefault: false }];
}

/** The most specific shared account that answers for the viewer, or every tied one when a person has to choose. */
function sharedAccountsOf(candidates: readonly AccountCandidate[]): ServerAccounts {
  const pick = pickAccount(candidates);
  if ("none" in pick) return { status: "Not connected", accounts: [], organizationAccount: false };
  if ("refused" in pick)
    return {
      status: pick.accounts.length + " accounts",
      accounts: shownOf(pick.accounts.map((label) => ({ label: cardTitle(label), isDefault: false }))),
      organizationAccount: true,
    };
  return {
    status: pick.account.status === "needs_reconnect" ? "Needs reconnecting" : "Connected",
    accounts: [{ label: cardTitle(pick.account.label), isDefault: false }],
    organizationAccount: true,
  };
}
async function describeForFiles(reader: CardReader): Promise<CardListEntry[]> {
  return (await visible(reader)).map(({ id, title, status }) => ({
    id,
    title,
    kind: "connector",
    ref: { root: "connector", agentId: reader.agentId, id },
    trailing: { kind: "status", value: status },
  }));
}
async function cardOf(reader: CardReader, id: string): Promise<CardFile | null> {
  const [row] = await visible(reader, id);
  if (!row) return null;
  const { tx, userId } = reader;
  const tools = await tx
    .select({
      name: mcpServerTools.openclawName,
      read: mcpServerTools.readOnly,
      destroy: mcpServerTools.destructive,
    })
    .from(mcpServerTools)
    .where(
      and(
        eq(mcpServerTools.serverId, id),
        sql`${mcpServerTools.openclawName} = any(${sql.param([...row.tools])}::text[])`,
      ),
    );
  const policies = await loadToolApprovalPolicies(tx, userId);
  const human = await loadPrincipalFacts(tx, { kind: "user", userId });
  const facts = { humanUserId: userId, humanUnitPaths: human.memberUnitPaths, agentUnitPath: null };
  const modes = tools.map((t) => resolveToolApproval(policies, facts, t.name)?.mode ?? "never");
  const always = modes.filter((m) => m === "always").length;
  const after = modes.filter((m) => m === "when_tainted").length;
  const destroy = tools.filter((t) => t.destroy).length;
  const read = tools.filter((t) => t.read && !t.destroy).length;
  return {
    kind: "connector",
    id,
    title: row.title,
    status: row.status,
    accounts: row.accounts,
    organizationAccount: row.organizationAccount,
    ...(row.host ? { host: row.host } : {}),
    tools: tools.length,
    asks: always + after,
    breakdown: `${tools.length} ${tools.length === 1 ? "tool" : "tools"} · ${read} read-only · ${tools.length - read - destroy} change data · ${destroy} delete data`,
    approvals: `Always asks for ${always} · after outside content for ${after} · ${tools.length - always - after} without asking`,
  };
}
export const connectorFiles: CardFileProvider = {
  describeForFiles,
  cardOf,
  async textOf(reader, id) {
    const card = await cardOf(reader, id);
    return card ? cardMarkdown(card) : null;
  },
};
