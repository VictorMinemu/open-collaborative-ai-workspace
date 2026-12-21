import {
  AgentChannelConnectorCall,
  AgentChannelConnectorCallResponse,
  type AgentChannelConnectorEntry,
  AgentChannelConnectorList,
  AgentChannelConnectorListResponse,
  type AgentChannelToolRefusal,
  BUILTIN_TOOLS,
  CONNECTOR_LIST_LIMITS,
  CONNECTOR_PROXY_MODES,
  CONNECTOR_TOOL_LIMITS,
  type ConnectorAccountAudienceKind,
  connectorLabelKey,
  InventoryArguments,
  isInventoryMode,
  isOrgCredentialMode,
  type ToolApprovalRefusal,
  TurnToolFlags,
} from "@ocw/contracts";
import {
  adaptivePredictions,
  agentTurns,
  approvalRequests,
  connectorBotConnections,
  mcpServers,
  mcpServerTools,
  type Tx,
  toolCallApprovals,
} from "@ocw/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { App, Core } from "../../core";
import { egressFor } from "../../lib/egress";
import { HttpError } from "../../lib/errors";
import { audienceOf } from "../ai-chat";
import { adaptiveObservation } from "../approval";
import { currentTurn, memberAccountAllowed, memberAccountFacts } from "../bot-capabilities";
import {
  type AccessToken,
  type AccountCandidate,
  accessTokenFor,
  accountCandidates,
  activeShare,
  botConfigurerName,
  botConnectionFor,
  botReconnectSentence,
  type CredentialKey,
  callInventory,
  callTool,
  connectionStatusFor,
  credentialKeyOf,
  credentialReference,
  credentialStatusFor,
  forceRefresh,
  isOrgKey,
  keyCustody,
  McpUpstreamError,
  markNeedsReconnect,
  memberAccounts,
  orgCredentialSentence,
  pickAccount,
  stripControl,
  touchCredential,
} from "../connectors";
import { mcpServerUsable, usableMcpServerSql } from "../mcp";
import type { PermissionService } from "../organization";
import {
  type AdaptiveClaim,
  finishAdaptiveCall,
  inventoryBinding,
  startAdaptiveCall,
} from "../tool-approval";
import { proxyActivity } from "./activity-report";
import { type CellPrincipal, cellOf } from "./auth";
import { noTrigger } from "./cards";
import { type AgentTurnRow, auditUnknownTurn, claimToolCall, finishToolCall, liveTurn } from "./claim";
import { type ConnectCardReason, postConnectCard } from "./connect-card";
import { awaitHelperApproval } from "./subagent-return";
import {
  APPROVAL_MESSAGES,
  approvalDetails,
  approvalVerdict,
  type ToolApprovalGate,
  turnAtCap,
} from "./tool-calls";

/**
 * The connector proxy (07.4-12; D-01, D-02, D-03, D-07; CONN-02 … CONN-04, SC2): the cell's `ocw_connector_call` runs one
 * tool of a per-member connector with the account of the person who asked. The member is ALWAYS the turn's human
 * (`agent_turns.user_id`, read from the ledger, never a body field); there is no fallback to the bot owner, another
 * member or an organization secret.
 *
 * `POST /connectors/call`, in the order of `/http-requests` (07.4-11):
 *   1. tx0 (no user): the turn's human; no turn of this agent → 403 `no_trigger`, audited;
 *   2. tx1, opened AS that human: the live turn → the connector and its logical tool `<safe>__<tool>` (unknown →
 *      `not_in_turn`) → the tool on the turn (`not_in_turn`, or `member_account` when the audience rule withholds it
 *      here now) → the turn re-decided now, audience rule and shares included (`policy_changed`) → the member's
 *      connection (`not_connected` / `needs_reconnect`) → the approval decision (07.5-11, `approvalForCall` with the
 *      logical tool and the call's arguments: none, the grant consumed for this call, or 409 `approval_required` /
 *      `approval_pending` / `approval_denied` … with `details`; never a credential or an outbound call before it) → the
 *      claim with the logical tool's flags (caps, taint; a grant lifts the taint condition for this call only);
 *      refusals before the claim are recorded and audited through `claimToolCall`;
 *   3. outside any tx: the member's token (`accessTokenFor`, refreshed serially when due) → the MCP call through the
 *      egress guard (`egress.bound` inside `callTool`, 30 s, every credential string redacted from the result). An
 *      upstream 401 on a token that still looked valid gets exactly one forced refresh and one retry; a second 401
 *      (or a refresh the provider refuses) marks the connection `needs_reconnect` (`upstream_unauthorized`);
 *   4. tx2 (as the human): `bot.tool_call.completed` with status and duration (never arguments or results) and the
 *      connection's `last_used_at`.
 * Not connected or needing a reconnect: 409 and, once per (turn, connector), the platform's connect card in the turn's
 * conversation and thread (`connect-card.ts`), posted after the transaction; a card that fails never changes the 409.
 *
 * `POST /connectors/list`: the per-member connectors and tools the turn may use now (re-decided, audience rule
 * included), with the asker's connection status and argument schemas, and the keys the bot may use here (handle, name,
 * hosts). Never a credential. Claimed like any tool with the turn's `ocw_connector_list` flags: once it lists
 * per-member connectors their third-party descriptions taint the turn (WINDOWS #184).
 *
 * Phase 07.14 (D-04, D-07, D-08, D-13): an organization-account server (`org_oauth`, `org_client_credentials`) is
 * proxied the same way with the ORGANIZATION's credential. The principal comes only from the server's stored mode
 * (`credentialKeyOf`): an org-mode server never uses a member's credential and a member-mode server never the
 * organization's (no fallback either way). The turn's human is still the acting user (the tenant transaction, the
 * claim and the audit), audits say `credential: "organization"`, and the organization's token never reaches the cell.
 * Without a usable organization credential the 409 names the server and an admin as the one who can fix it (PD-10), and
 * no connect card is posted (no member can connect it).
 *
 * Phase 07.26 (D-29, D-31; AGS4-06): a bot may hold one fixed account for a per-member server, set by someone D-30
 * allows. tx1 reads the TURN'S OWN bot's account in use (`botConnectionFor(tx, turn.agentId, server.id)`, never a body
 * field) and passes it explicitly to `credentialKeyOf`; the same key is used outside the transaction, so every call of
 * that bot uses that account whoever asks, and every other bot keeps the asker's account (no fallback either way: a
 * fixed account that needs reconnecting refuses, it never falls back to the asker's). Audits say `credential: "bot"`;
 * the refusal names the person who set it up and posts no connect card (no asker can fix a shared account, Pitfall
 * 16). Every other check (offered tool, policy, approval, claim, taint, the URL the credential is bound to) is unchanged.
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const CALL_TOOL = BUILTIN_TOOLS.connectorCall;
const LIST_TOOL = BUILTIN_TOOLS.connectorList;
const TIMEOUT_MS = 30_000;
/** A logical tool the turn carries no flags for is treated as the most dangerous kind. */
const UNKNOWN_FLAGS: TurnToolFlags = { untrustedOutput: true, sideEffecting: true };

type Refusal =
  | "account_not_found"
  | "account_choice_required"
  | "account_not_applicable"
  | "connector_unavailable"
  | Extract<
      AgentChannelToolRefusal,
      | "not_in_turn"
      | "policy_changed"
      | "member_account"
      | "not_connected"
      | "needs_reconnect"
      | "cap_reached"
      | "tainted"
    >
  | ToolApprovalRefusal;
type Failure = Extract<AgentChannelToolRefusal, "egress_refused" | "upstream_error" | "timeout">;

const MESSAGES: Record<Refusal | Failure, string> = {
  account_not_found: "That account is unavailable",
  account_choice_required: "Choose an account for this call",
  account_not_applicable: "This connector uses one fixed account",
  connector_unavailable: "That connector is unavailable",

  // First, so this route's own wording of a shared code (`policy_changed`) stays exactly as before.
  ...APPROVAL_MESSAGES,
  not_in_turn: "That connector tool was not offered on this turn",
  policy_changed: "That connector tool is no longer available on this turn",
  member_account: "That connector uses the member's own account and is not used in this conversation",
  not_connected: "The member has not connected this connector",
  needs_reconnect: "The member must reconnect this connector",
  cap_reached: "This turn reached its tool call limit",
  tainted: "This turn read untrusted content and can no longer make changes",
  egress_refused: "The connector is not reachable from the workspace",
  upstream_error: "The connector returned an error",
  timeout: "The connector did not answer in time",
};

type ServerRow = typeof mcpServers.$inferSelect;
type ToolRow = typeof mcpServerTools.$inferSelect;

/** Who the audit says the call ran as: the key the server's stored mode and the bot's own account chose, never a body field. */
const credentialOf = (key: CredentialKey) => {
  const custody = keyCustody(key);
  return custody === "org" ? "organization" : custody;
};

/**
 * 07.40 (D-04): the account a call used, audited with every claim and completion: its id, its audience and the surface.
 * A key that names no account by id (a member's or a bot's earlier key) reports the audience its custody implies.
 */
function accountAudit(
  key: CredentialKey,
  account: { id: string } | null,
  shared: AccountCandidate | null,
): { accountId: string | null; audience: ConnectorAccountAudienceKind; surface: "bot_turn" } {
  const custody = keyCustody(key);
  const audience =
    shared?.audienceKind ?? (custody === "org" ? "company" : custody === "bot" ? "bot" : "owner");
  return { accountId: account?.id ?? null, audience, surface: "bot_turn" };
}

/**
 * 07.40 (D-03, D-04): the shared organization-custody account this call uses on an organization-credential server: the
 * caller's candidates (`app.connector_account_candidates`, the server's own audience included), then the most specific
 * one (`pickAccount`). A team or named-people account is kept only where the asker alone reads the result (their DM with
 * the bot, a private AI chat): until the conversation reader rule lands it never answers in a conversation someone
 * outside its audience may read (fail closed). The company account keeps today's group checks (turn policy).
 */
async function sharedAccountFor(tx: Tx, turn: AgentTurnRow, server: ServerRow) {
  const all = await accountCandidates(tx, {
    serverId: server.id,
    userId: turn.userId,
    agentId: turn.agentId,
  });
  let candidates = all.filter((c) => c.custody === "org");
  if (candidates.some((c) => c.audienceKind !== "company")) {
    const facts = await memberAccountFacts(
      tx,
      {
        agentId: turn.agentId,
        conversationId: turn.conversationId,
        conversationKind: turn.conversationKind,
        humanUserId: turn.userId,
      },
      turn.conversationKind === "ai_chat" ? await audienceOf(tx, turn.conversationId) : null,
    );
    if (!memberAccountAllowed({ ...facts, hasShare: false }))
      candidates = candidates.filter((c) => c.audienceKind === "company");
  }
  return pickAccount(candidates);
}

/** A server's admin-set name for a sentence: control characters removed, whitespace collapsed, bounded. */
const sentenceName = (server: ServerRow) =>
  stripControl(server.name).replace(/\s+/gu, " ").trim().slice(0, 80) || "this server";

/**
 * Why there is no usable credential (07.14 PD-10). A member mode keeps 07.4's sentence (the connect card tells the
 * member what to do); an org mode names the server and who can fix it, an admin, since no member can.
 */
function credentialMessage(reason: "not_connected" | "needs_reconnect", server: ServerRow): string {
  if (!isOrgCredentialMode(server.authMode)) return MESSAGES[reason];
  // One sentence for the proxy and Re-probe (07.14 review IN-01).
  return orgCredentialSentence(reason, sentenceName(server));
}

/** A proxied connector of the tx's organization by its safe name, and its catalog tool by logical name. */
async function connectorTool(
  tx: Tx,
  safeName: string,
  logical: string,
): Promise<{ server: ServerRow; tool: ToolRow | null } | null> {
  const [server] = await tx
    .select()
    .from(mcpServers)
    .where(and(eq(mcpServers.safeName, safeName), inArray(mcpServers.authMode, [...CONNECTOR_PROXY_MODES])))
    .limit(1);
  if (!server) return null;
  const [tool] = await tx
    .select()
    .from(mcpServerTools)
    .where(and(eq(mcpServerTools.serverId, server.id), eq(mcpServerTools.openclawName, logical)))
    .limit(1);
  return { server, tool: tool ?? null };
}

/** The human of this agent's turn, from the ledger (tx without a user); null = no such turn, audited. */
async function turnHuman(
  core: Core,
  cell: CellPrincipal,
  body: { eventId: string; agentId: string },
  tool: string,
  meta: Record<string, unknown>,
): Promise<string | null> {
  return core.db.withTenant({ organizationId: cell.organizationId, userId: null }, async (tx) => {
    const [turn] = await tx
      .select({ agentId: agentTurns.agentId, userId: agentTurns.userId })
      .from(agentTurns)
      .where(eq(agentTurns.eventId, body.eventId));
    if (turn && turn.agentId === body.agentId) return turn.userId;
    await auditUnknownTurn(tx, core, { cell, tool, reason: "no_trigger", metadata: meta });
    return null;
  });
}

/** The turn re-decided now, with an AI chat's current readers (the audience rule). */
async function decideNow(tx: Tx, perms: PermissionService, core: Core, turn: AgentTurnRow) {
  return currentTurn(
    tx,
    perms,
    {
      agentId: turn.agentId,
      humanUserId: turn.userId,
      conversationKind: turn.conversationKind,
      conversationId: turn.conversationId,
    },
    core.env,
    turn.conversationKind === "ai_chat" ? await audienceOf(tx, turn.conversationId) : null,
  );
}

/** The scope names of an `insufficient_scope` challenge (plain scope tokens only, at most 10). */
function missingScopes(challenge: string | undefined): string[] {
  const raw = /\bscope\s*=\s*"([^"]*)"/iu.exec(challenge ?? "")?.[1] ?? "";
  return raw
    .split(/\s+/u)
    .filter((s) => /^[A-Za-z0-9:._/-]{1,64}$/u.test(s))
    .slice(0, 10);
}

/**
 * What the model reads when the account lacks a permission (CONN-02): the scopes, never a token. The member's account
 * is reconnected by the member; the organization's (07.14 PD-10) by an admin.
 */
function insufficientScopeAnswer(
  err: McpUpstreamError,
  server: ServerRow,
  fixed: { setBy: string | null } | null,
): AgentChannelConnectorCallResponse {
  const scopes = missingScopes(err.wwwAuthenticate);
  const asks = scopes.length > 0 ? ` (it asks for: ${scopes.join(", ")})` : "";
  if (fixed) {
    // 07.26 D-31: the bot's fixed account is the configurer's to reconnect, never the asker's.
    const who = fixed.setBy ? `Ask ${fixed.setBy}, who set it up,` : "Ask the person who set it up";
    return {
      content: `The service refused this: the fixed account this bot uses is missing a permission it needs${asks}. ${who} to reconnect it and allow it.`,
      truncated: false,
      isError: true,
    };
  }
  if (isOrgCredentialMode(server.authMode)) {
    return {
      content: `The service refused this: the organization's account is missing a permission it needs${asks}. An admin can reconnect it in Settings › MCP servers.`,
      truncated: false,
      isError: true,
    };
  }
  return {
    content:
      "The service refused this: the account of the person who asked is missing a permission it needs" +
      asks +
      ". They can reconnect in Settings › Connections and allow it, or ask an admin.",
    truncated: false,
    isError: true,
  };
}

function failureOf(err: unknown): { code: Failure; outcome: "blocked" | "error" } {
  if (err instanceof McpUpstreamError) {
    if (err.code === "timeout") return { code: "timeout", outcome: "error" };
    if (err.code === "egress_refused") return { code: "egress_refused", outcome: "blocked" };
  }
  return { code: "upstream_error", outcome: "error" };
}

type InventoryCall = {
  turn: AgentTurnRow;
  callId: string;
  server: ServerRow;
  args: { id: number };
  approval: string | null;
  reservation?: AdaptiveClaim;
};
type CallDecided =
  | { inventory: InventoryCall }
  | { refused: "no_trigger" }
  | {
      refused: Refusal;
      card?: { turn: AgentTurnRow; server: ServerRow; reason: ConnectCardReason };
      /** 07.5-11: the 409's `details` (the approval waited on, or who denied it). */
      details?: Record<string, unknown>;
      /** 07.14 PD-10: the 409's sentence when it is not the code's fixed one (an org mode's missing credential). */
      message?: string;
    }
  | {
      go: {
        turn: AgentTurnRow;
        server: ServerRow;
        tool: ToolRow;
        callId: string;
        /** The credential decided in tx1 (07.26 D-31: the bot's fixed account, the organization's or the asker's). */
        key: CredentialKey;
        account: AccountReference;
        /** The bot's fixed account in use, with who set it up (for the refusal sentence); null otherwise. */
        fixed: { setBy: string | null } | null;
        /** 07.40 (D-04): the account id, audience and surface every audit row of this call carries. */
        audit: ReturnType<typeof accountAudit>;
      };
    };

type ListDecided =
  | { refused: "no_trigger" }
  | { refused: Refusal }
  | { list: AgentChannelConnectorListResponse };

/** The stricter of two flag sets (either one untrusted / side-effecting makes the result so). */
const stricter = (a: TurnToolFlags | undefined, b: TurnToolFlags | undefined): TurnToolFlags => ({
  untrustedOutput: (a?.untrustedOutput ?? false) || (b?.untrustedOutput ?? false),
  sideEffecting: (a?.sideEffecting ?? false) || (b?.sideEffecting ?? false),
});

/** `ocw_connector_list`'s optional filters (quick 261116-k3p part 2), as the request carries them. */
type ListFilter = Pick<AgentChannelConnectorList, "connector" | "query" | "tool">;

/** A connector tool's name as the model uses it (its logical name without `<safe>__`). */
const shortName = (server: ServerRow, tool: ToolRow) => tool.openclawName.slice(server.safeName.length + 2);

/**
 * The tools of one connector the filter keeps, in catalog (name) order: the named `tool` (exact, else the one
 * case-insensitive match `ocw_connector_call` would resolve), then the `query` as a case-insensitive substring of the
 * name or the description.
 */
function filteredTools(server: ServerRow, tools: readonly ToolRow[], filter: ListFilter): ToolRow[] {
  let kept = [...tools];
  if (filter.tool !== undefined) {
    const named = filter.tool;
    const exact = kept.filter((t) => shortName(server, t) === named);
    kept =
      exact.length > 0
        ? exact
        : kept.filter((t) => shortName(server, t).toLowerCase() === named.toLowerCase());
    kept = kept.slice(0, 1);
  }
  if (filter.query !== undefined) {
    const q = filter.query.toLowerCase();
    kept = kept.filter((t) =>
      `${shortName(server, t)}\n${t.description ?? t.title ?? ""}`.toLowerCase().includes(q),
    );
  }
  return kept;
}

/**
 * The proxied connectors whose logical tools are in `tools`, each with those tools (catalog order) and the status of the
 * credential a call would use: the asker's own connection for a member mode, the organization's for an org mode
 * (07.14). Descriptions and schemas are the probe's (third-party) values, bounded by the contract.
 *
 * Quick 261116-k3p part 2: a big connector's listing stays small. Each connector says how many of its tools the turn
 * offers (`toolCount`) and lists at most `toolsPerConnector` of the ones the filter keeps (`more` when cut). Argument
 * schemas travel only for a named `tool` or when the whole listing has at most `CONNECTOR_LIST_LIMITS.schemasUpTo`
 * tools. A filter only narrows: `tools` (the turn's offer) is the only source, so nothing else is ever listed.
 */
/** The server may be offered because one account was shared. Only that exact account can be listed or used. */
async function visibleAccounts(tx: Tx, turn: AgentTurnRow, serverId: string) {
  const rows = await memberAccounts(tx, turn.userId, serverId);
  if (!rows.length) return rows;
  const facts = await memberAccountFacts(
    tx,
    {
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      conversationKind: turn.conversationKind,
      humanUserId: turn.userId,
    },
    turn.conversationKind === "ai_chat" ? await audienceOf(tx, turn.conversationId) : null,
  );
  if (memberAccountAllowed({ ...facts, hasShare: false })) return rows;
  const shared = [];
  for (const row of rows)
    if (
      await activeShare(tx, {
        userId: turn.userId,
        conversationId: facts.judgedId,
        resourceKind: "connector",
        resourceId: row.id,
      })
    )
      shared.push(row);
  return shared;
}

/** An approved card re-enters as a turn whose trigger is that card. The identity survives renaming and
 * switching defaults. Older grants were signed without the account atom and can use only the default. */
async function accountForCall(
  tx: Tx,
  turn: AgentTurnRow,
  server: ServerRow,
  tool: string,
  name: string | undefined,
) {
  const rows = await visibleAccounts(tx, turn, server.id);
  const [bound] = await tx
    .select({ id: toolCallApprovals.connectionId })
    .from(toolCallApprovals)
    .innerJoin(approvalRequests, eq(approvalRequests.resourceId, toolCallApprovals.id))
    .where(
      and(
        eq(approvalRequests.kind, "tool.call"),
        inArray(approvalRequests.status, ["approved", "applied"]),
        eq(approvalRequests.cardMessageId, turn.messageId),
        eq(toolCallApprovals.conversationId, turn.conversationId),
        eq(toolCallApprovals.requestedForUserId, turn.userId),
        eq(toolCallApprovals.agentId, turn.agentId),
        eq(toolCallApprovals.sourceId, server.id),
        eq(toolCallApprovals.tool, tool),
      ),
    );
  const accounts = rows.map((r) => r.label);
  if (!bound && !name && server.accountChoice === "ask" && rows.length > 1)
    return { refused: "account_choice_required" as const, accounts };
  const label = name ? connectorLabelKey(name) : "default";
  const row = bound?.id
    ? rows.find((r) => r.id === bound.id)
    : bound || label === "default"
      ? rows.find((r) => r.isDefault)
      : rows.find((r) => connectorLabelKey(r.label) === label);
  if (!row && (bound || name || rows.length || (await memberAccounts(tx, turn.userId, server.id)).length))
    return { refused: "account_not_found" as const, accounts };
  return { row };
}
async function listedConnectors(
  tx: Tx,
  ctx: { organizationId: string; userId: string; agentId: string; turn: AgentTurnRow },
  tools: readonly string[],
  filter: ListFilter = {},
): Promise<{ connectors: AgentChannelConnectorEntry[]; schemas: boolean }> {
  const offered = new Set(
    tools.filter(
      (t) =>
        /^m[0-9a-f]{8}__/u.test(t) &&
        (filter.connector === undefined || t.startsWith(`${filter.connector}__`)),
    ),
  );
  if (offered.size === 0) return { connectors: [], schemas: true };
  const rows = await tx
    .select({ server: mcpServers, tool: mcpServerTools })
    .from(mcpServerTools)
    .innerJoin(mcpServers, eq(mcpServers.id, mcpServerTools.serverId))
    .where(
      and(
        inArray(mcpServers.authMode, [...CONNECTOR_PROXY_MODES]),
        usableMcpServerSql(ctx.userId),
        inArray(mcpServerTools.openclawName, [...offered]),
      ),
    )
    .orderBy(asc(mcpServers.name), asc(mcpServerTools.openclawName));
  const byServer = new Map<string, { server: ServerRow; tools: ToolRow[] }>();
  for (const r of rows) {
    const entry = byServer.get(r.server.id) ?? { server: r.server, tools: [] };
    entry.tools.push(r.tool);
    byServer.set(r.server.id, entry);
  }
  const filtering = filter.query !== undefined || filter.tool !== undefined;
  const groups = [...byServer.values()]
    .map((g) => ({ ...g, kept: filteredTools(g.server, g.tools, filter) }))
    // A search lists only the connectors with a match; without one, every connector of the turn (with its count).
    .filter((g) => !filtering || g.kept.length > 0)
    .slice(0, CONNECTOR_TOOL_LIMITS.connectors);
  const listedCount = groups.reduce(
    (n, g) => n + Math.min(g.kept.length, CONNECTOR_TOOL_LIMITS.toolsPerConnector),
    0,
  );
  const withSchemas = filter.tool !== undefined || listedCount <= CONNECTOR_LIST_LIMITS.schemasUpTo;
  const isOrg = (g: { server: ServerRow }) => isOrgCredentialMode(g.server.authMode);
  const memberGroup = (g: { server: ServerRow }) => !isOrg(g) && !isInventoryMode(g.server.authMode);
  // Member modes in one query; each org-mode server reads its one organization row.
  const statuses = await connectionStatusFor(
    tx,
    ctx.userId,
    groups.filter(memberGroup).map((g) => g.server.id),
  );
  for (const { server } of groups) if (isInventoryMode(server.authMode)) statuses.set(server.id, "connected");
  for (const g of groups.filter(isOrg)) {
    statuses.set(g.server.id, await credentialStatusFor(tx, credentialKeyOf(g.server, ctx)));
  }
  // 07.26 D-31: a member-mode server where this bot holds a fixed account in use reports that account, as a call would
  // use it (the asker's own connection does not count there).
  const accountMap = new Map<string, { name: string; default: boolean }[]>();
  const memberIds = groups.filter(memberGroup).map((g) => g.server.id);
  if (memberIds.length > 0) {
    const fixed = await tx
      .select({ serverId: connectorBotConnections.serverId, status: connectorBotConnections.status })
      .from(connectorBotConnections)
      .where(
        and(
          eq(connectorBotConnections.agentId, ctx.agentId),
          inArray(connectorBotConnections.serverId, memberIds),
          inArray(connectorBotConnections.status, ["connected", "needs_reconnect"]),
        ),
      );
    for (const f of fixed) if (f.status !== "pending") statuses.set(f.serverId, f.status);
    for (const id of memberIds) {
      if (fixed.some((f) => f.serverId === id)) continue;
      const visible = await visibleAccounts(tx, ctx.turn, id);
      accountMap.set(
        id,
        visible.map((r) => ({ name: r.label, default: r.isDefault })),
      );
      statuses.set(id, visible.find((r) => r.isDefault)?.status ?? visible[0]?.status ?? "not_connected");
    }
  }
  const connectors = groups.map(({ server, tools: serverTools, kept }) => ({
    connector: server.safeName,
    ...(accountMap.has(server.id) ? { accounts: accountMap.get(server.id) } : {}),
    name: server.name,
    status: statuses.get(server.id) ?? "not_connected",
    tools: kept.slice(0, CONNECTOR_TOOL_LIMITS.toolsPerConnector).map((t) => ({
      name: shortName(server, t),
      description: (t.description ?? t.title ?? "").slice(0, CONNECTOR_TOOL_LIMITS.descriptionChars),
      inputSchema: withSchemas ? (t.inputSchema ?? null) : null,
    })),
    toolCount: serverTools.length,
    ...(kept.length > CONNECTOR_TOOL_LIMITS.toolsPerConnector ? { more: true } : {}),
  }));
  return { connectors, schemas: withSchemas };
}

type AccountReference = Awaited<ReturnType<typeof credentialReference>>;
async function recordCredentialRefusal(tx: Tx, core: Core, turn: AgentTurnRow, account: AccountReference) {
  if (turn.originKind !== "automation" || !core.automationFailures) return;
  const source = { kind: "run" as const, eventId: turn.eventId, agentId: turn.agentId };
  if (!account) return core.automationFailures.record(tx, source, { cause: "source_unavailable" });
  const ref = { serverId: account.serverId, connectionId: account.id };
  return core.automationFailures.record(
    tx,
    source,
    account.kind === "member"
      ? { ...ref, cause: "connection_lost", connectionKind: account.kind }
      : { ...ref, cause: "managed_connection_lost", connectionKind: account.kind },
  );
}
export function registerConnectorRoutes(
  scope: App,
  core: Core,
  perms: PermissionService,
  toolApproval: ToolApprovalGate,
): void {
  scope.post(
    "/connectors/call",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelConnectorCall,
        response: { 200: AgentChannelConnectorCallResponse },
      },
    },
    async (req) => callConnector(core, perms, toolApproval, cellOf(req), req.body),
  );

  scope.post(
    "/connectors/list",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelConnectorList,
        response: { 200: AgentChannelConnectorListResponse },
      },
    },
    async (req) => {
      const cell = cellOf(req);
      const body = req.body;
      const meta = { eventId: body.eventId };
      const humanUserId = await turnHuman(core, cell, body, LIST_TOOL, meta);
      if (!humanUserId) throw noTrigger();
      const decided = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: humanUserId },
        async (tx): Promise<ListDecided> => {
          const turn = await liveTurn(tx, core, body);
          if (!turn || turn.userId !== humanUserId) {
            await auditUnknownTurn(tx, core, { cell, tool: LIST_TOOL, reason: "no_trigger", metadata: meta });
            return { refused: "no_trigger" };
          }
          const now = await decideNow(tx, perms, core, turn);
          // The turn's flags and today's: listing per-member connectors is third-party content (WINDOWS #184).
          const delivered = TurnToolFlags.safeParse(turn.toolFlags[LIST_TOOL]);
          const flags = stricter(delivered.success ? delivered.data : undefined, now.toolFlags[LIST_TOOL]);
          const claimWith = (reason: Refusal | null) =>
            claimToolCall(tx, core, {
              cell,
              turn,
              tool: LIST_TOOL,
              flags,
              web: false,
              sourceKind: "builtin",
              sourceId: null,
              target: null,
              reason,
              metadata: meta,
            });
          if (!turn.tools.includes(LIST_TOOL)) {
            await claimWith("not_in_turn");
            return { refused: "not_in_turn" };
          }
          if (!now.tools.includes(LIST_TOOL)) {
            await claimWith("policy_changed");
            return { refused: "policy_changed" };
          }
          const started = Date.now();
          const claim = await claimWith(null);
          if (!claim.allowed) return { refused: claim.reason as Refusal };
          // Only what this turn offers and still offers now (a call needs both); the filters only narrow it.
          const offeredOnTurn = new Set(turn.tools);
          const { connectors, schemas } = await listedConnectors(
            tx,
            { organizationId: cell.organizationId, userId: turn.userId, agentId: turn.agentId, turn },
            now.tools.filter((t) => offeredOnTurn.has(t)),
            { connector: body.connector, query: body.query, tool: body.tool },
          );
          const keys = now.keys.usable.slice(0, CONNECTOR_TOOL_LIMITS.keys).map((k) => ({
            handle: k.handle,
            name: k.name,
            allowedHosts: k.allowedHosts,
          }));
          await finishToolCall(tx, core, {
            cell,
            callId: claim.callId,
            status: "ok",
            durationMs: Date.now() - started,
            metadata: { connectors: connectors.length, keys: keys.length },
          });
          return { list: { connectors, keys, schemas } };
        },
      );
      if ("refused" in decided) {
        if (decided.refused === "no_trigger") throw noTrigger();
        throw new HttpError(409, decided.refused, MESSAGES[decided.refused]);
      }
      return decided.list;
    },
  );
}

/** The HTTP connector form forwards exactly one MCP tools/call to this same gate. It never hands
 * a connector credential to the general HTTP client or accepts an arbitrary method or target. */
export async function callConnector(
  core: Core,
  perms: PermissionService,
  toolApproval: ToolApprovalGate,
  cell: CellPrincipal,
  body: AgentChannelConnectorCall,
  httpUrl?: URL,
): Promise<AgentChannelConnectorCallResponse> {
  const logical = `${body.connector}__${body.tool}`;
  // Ids and names only: never the arguments. Whose credential (`credential`) is named once the server is known.
  const meta: Record<string, unknown> = { eventId: body.eventId, connector: body.connector };

  // 1. The turn's human, from the ledger: a member-mode credential is always theirs.
  const humanUserId = await turnHuman(core, cell, body, logical, meta);
  if (!humanUserId) throw noTrigger();

  // 2. Everything decided as that human, in one short transaction without any outbound call.
  const decided = await core.db.withTenant(
    { organizationId: cell.organizationId, userId: humanUserId },
    async (tx): Promise<CallDecided> => {
      const turn = await liveTurn(tx, core, body);
      if (!turn || turn.userId !== humanUserId) {
        await auditUnknownTurn(tx, core, { cell, tool: logical, reason: "no_trigger", metadata: meta });
        return { refused: "no_trigger" };
      }
      const found = await connectorTool(tx, body.connector, logical);
      // 07.26 D-31: the turn's own bot's fixed account for this server, read once here and chosen explicitly; the key
      // used outside the transaction is this one.
      const inventory = !!found && isInventoryMode(found.server.authMode);
      const bot = found && !inventory ? await botConnectionFor(tx, turn.agentId, found.server.id) : null;
      let key =
        found && !inventory
          ? credentialKeyOf(
              found.server,
              { organizationId: cell.organizationId, userId: turn.userId },
              { botAccount: bot ? { agentId: turn.agentId } : null },
            )
          : null;
      const activity = {
        toolCallId: body.toolCallId,
        tool: httpUrl ? ("ocw_http_request" as const) : ("ocw_connector_call" as const),
      };
      let callMeta: Record<string, unknown> = key ? { ...meta, credential: credentialOf(key) } : meta;
      const refuse = async (
        reason: Refusal,
        flags: TurnToolFlags = UNKNOWN_FLAGS,
        extra: Record<string, unknown> = {},
      ): Promise<CallDecided> => {
        await claimToolCall(tx, core, {
          cell,
          turn,
          tool: logical,
          flags,
          web: false,
          sourceKind: "mcp",
          sourceId: found?.server.id ?? null,
          target: body.connector,
          reason,
          metadata: { ...callMeta, ...extra },
        });
        const approvalId = typeof extra.approvalId === "string" ? extra.approvalId : undefined;
        const target =
          found?.tool && turn.tools.includes(logical) && reason !== "connector_unavailable"
            ? found.server.name + " · " + found.tool.name
            : undefined;
        await proxyActivity(tx, core, turn, {
          ...activity,
          target,
          outcome: approvalId ? "waiting_approval" : "refused",
          approvalId,
        });
        return { refused: reason };
      };
      if (!found?.tool || (!key && !inventory)) return refuse("not_in_turn");
      const { server, tool } = found;
      if (!(await mcpServerUsable(tx, server.id, turn.userId))) return refuse("connector_unavailable");
      const fixed = bot ? { setBy: await botConfigurerName(tx, bot) } : null;

      if (
        httpUrl &&
        (!turn.tools.includes(BUILTIN_TOOLS.httpRequest) ||
          !server.url ||
          new URL(server.url).href !== httpUrl.href)
      )
        return refuse("not_in_turn");
      const now = await decideNow(tx, perms, core, turn);
      if (!turn.tools.includes(logical) || !turn.tools.includes(CALL_TOOL)) {
        // Never offered here: a forged call. Say why when the audience rule withholds it now.
        const withheld = now.withheld.some(
          (w) =>
            w.reason === "member_account" && w.resource?.kind === "connector" && w.resource.id === server.id,
        );
        return refuse(withheld ? "member_account" : "not_in_turn");
      }
      if (!now.tools.includes(logical)) return refuse("policy_changed");
      const flags = now.toolFlags[logical] ?? UNKNOWN_FLAGS;
      // A private helper cannot claim an inventory enrollment made by the owner.
      if (turn.privateKind && (inventory || !(await core.guardPrivateTurn?.(tx, turn, logical))))
        return refuse("policy_changed", flags);

      if (inventory) {
        // Credential-free lookup. Neither the general HTTP proxy nor an account
        // choice can reach this adapter, even with an otherwise valid grant.
        const args = InventoryArguments.safeParse(body.arguments);
        if (
          httpUrl ||
          body.account !== undefined ||
          !args.success ||
          flags.sideEffecting ||
          !now.tools.includes(CALL_TOOL) ||
          !inventoryBinding(core.env.OCW_INVENTORY_ENDPOINTS, server, tool)
        )
          return refuse("policy_changed", flags);
        if (await turnAtCap(tx, turn.eventId, false)) return refuse("cap_reached", flags);
        const prepared = await toolApproval.prepareApprovalForCall(tx, {
          turn,
          tool: logical,
          args: args.data,
          inventory: true,
          toolCallId: body.toolCallId ?? null,
          source: { kind: "mcp", id: server.id, target: body.connector },
        });
        const verdict = approvalVerdict(prepared.outcome);
        if (verdict.reason) {
          await refuse(verdict.reason, flags, verdict.metadata);
          return { refused: verdict.reason, details: approvalDetails(verdict) };
        }
        if (!verdict.grantApprovalId && !prepared.reserveAdaptiveCall) return refuse("policy_changed", flags);
        const claim = await claimToolCall(tx, core, {
          cell,
          turn,
          tool: logical,
          flags: { ...flags, untrustedOutput: true },
          web: false,
          sourceKind: "mcp",
          sourceId: server.id,
          target: body.connector,
          reason: null,
          metadata: { ...meta, ...verdict.metadata },
          grantApprovalId: verdict.grantApprovalId,
          prepared,
        });
        await proxyActivity(tx, core, turn, {
          ...activity,
          target: `${server.name} · ${tool.name}`,
          outcome: claim.allowed ? "running" : "refused",
        });
        if (!claim.allowed) return { refused: claim.reason as Refusal };
        if (prepared.reserveAdaptiveCall) {
          const reservation = await prepared.reserveAdaptiveCall(tx, claim.callId);
          return {
            inventory: { turn, callId: claim.callId, server, args: args.data, approval: null, reservation },
          };
        }
        if (!verdict.grantApprovalId) throw new HttpError(409, "policy_changed", "Review this lookup again.");
        const [manual] = await tx
          .select({ id: adaptivePredictions.approvalId })
          .from(adaptivePredictions)
          .where(eq(adaptivePredictions.approvalId, verdict.grantApprovalId));
        return {
          inventory: { turn, callId: claim.callId, server, args: args.data, approval: manual?.id ?? null },
        };
      }
      if (!key) return refuse("not_in_turn", flags);
      // No connection (or a dead one): refused before the claim, so the turn is neither counted nor tainted. The
      // credential is the one the server's mode names: the asker's own, the organization's (07.14), or the bot's
      // fixed account (07.26), never another one as a fallback.
      let selected: { id: string; isDefault: boolean } | undefined;
      let shared: AccountCandidate | null = null;
      if (isOrgKey(key)) {
        if (body.account !== undefined) return refuse("account_not_applicable", flags);
        // 07.40 (D-03): the most specific shared account the asker may use here; a tie is the person's to choose.
        const pick = await sharedAccountFor(tx, turn, server);
        if ("refused" in pick) {
          await refuse(pick.refused, flags);
          return { refused: pick.refused, details: { accounts: pick.accounts } };
        }
        if ("account" in pick) {
          shared = pick.account;
          key = {
            principal: "account",
            accountId: pick.account.accountId,
            custody: "org",
            organizationId: cell.organizationId,
            serverId: server.id,
            actingUserId: turn.userId,
          };
        }
      } else if (keyCustody(key) === "bot") {
        if (body.account !== undefined) return refuse("account_not_applicable", flags);
      } else if (!("principal" in key)) {
        const choice = await accountForCall(tx, turn, server, logical, body.account);
        if ("refused" in choice && choice.refused) {
          await refuse(choice.refused, flags);
          return { refused: choice.refused, details: { accounts: choice.accounts } };
        }
        selected = choice.row;
        if (selected) key = { ...key, connectionId: selected.id };
      }
      const account = await credentialReference(tx, key);
      const audit = accountAudit(key, account, shared);
      callMeta = { ...callMeta, ...audit };
      const status = account?.status ?? "not_connected";
      if (status !== "connected") {
        const reason = status === "needs_reconnect" ? "needs_reconnect" : "not_connected";
        await recordCredentialRefusal(tx, core, turn, account);
        await refuse(reason, flags);
        // 07.14 PD-10: no member can fix the organization's credential, so no connect card asks one to.
        if (isOrgCredentialMode(server.authMode)) {
          return { refused: reason, message: credentialMessage(reason, server) };
        }
        // 07.26 Pitfall 16: nor the bot's fixed account; the sentence names who set it up.
        if (fixed)
          return { refused: reason, message: botReconnectSentence(sentenceName(server), fixed.setBy) };
        return { refused: reason, card: { turn, server, reason } };
      }

      // 07.5-11 (D-04, APPROVE-01): the approval decision on the logical tool and these arguments, before any token
      // or outbound call. With a rule, the caps first (a failed claim does not consume the grant).
      if (
        (turn.privateKind || now.toolFlags[logical]?.approval) &&
        (await turnAtCap(tx, turn.eventId, false))
      ) {
        return refuse("cap_reached", flags);
      }
      const prepared = await toolApproval.prepareApprovalForCall(tx, {
        turn: { eventId: turn.eventId, agentId: turn.agentId },
        tool: logical,
        args: body.arguments,
        ...(selected ? { connectionId: selected.id, defaultAccount: selected.isDefault } : {}),
        toolCallId: body.toolCallId ?? null,
        source: { kind: "mcp", id: server.id, target: body.connector },
      });
      const verdict = approvalVerdict(prepared.outcome);
      if (verdict.reason) {
        if (turn.privateKind && verdict.approval)
          await awaitHelperApproval(tx, core, turn, verdict.approval.id);
        await refuse(verdict.reason, flags, verdict.metadata);
        return { refused: verdict.reason, details: approvalDetails(verdict) };
      }

      const claim = await claimToolCall(tx, core, {
        cell,
        turn,
        tool: logical,
        flags,
        web: false,
        sourceKind: "mcp",
        sourceId: server.id,
        target: body.connector,
        reason: null,
        metadata: { ...callMeta, ...verdict.metadata },
        grantApprovalId: verdict.grantApprovalId,
        prepared,
      });
      await proxyActivity(tx, core, turn, {
        ...activity,
        target: server.name + " · " + tool.name,
        outcome: claim.allowed ? "running" : "refused",
      });
      if (!claim.allowed) return { refused: claim.reason as Refusal };
      return { go: { turn, server, tool, callId: claim.callId, key, fixed, account, audit } };
    },
  );
  if ("refused" in decided) {
    if (decided.refused === "no_trigger") throw noTrigger();
    if ("card" in decided && decided.card && !decided.card.turn.privateKind) {
      await postConnectCard(core, {
        organizationId: cell.organizationId,
        turn: decided.card.turn,
        server: decided.card.server,
        reason: decided.card.reason,
      });
    }
    throw new HttpError(
      409,
      decided.refused,
      ("message" in decided ? decided.message : undefined) ?? MESSAGES[decided.refused],
      "details" in decided ? decided.details : undefined,
    );
  }

  if ("inventory" in decided) return runInventory(core, cell, body, decided.inventory);

  // 3. The token (the member's, the organization's for an org mode, or the bot's fixed account) and the MCP call,
  //    outside any transaction, with the key tx1 decided.
  const { turn, server, tool, callId, key, fixed, account, audit } = decided.go;
  const target = {
    url: server.url ?? "",
    transport: server.transport === "sse" ? ("sse" as const) : ("streamable-http" as const),
  };
  const started = Date.now();
  let refusal: Extract<Refusal, "not_connected" | "needs_reconnect"> | null = null;
  let failure: { code: Failure; outcome: "blocked" | "error" } | null = null;
  let answer: AgentChannelConnectorCallResponse | null = null;
  let sent = false;
  let scopeRefused = false;
  const run = (token: Extract<AccessToken, { ok: true }>) => {
    sent = true;
    return callTool(
      egressFor(core.env),
      target,
      { headerName: token.headerName, headerValue: token.headerValue },
      { name: tool.name, arguments: body.arguments },
      { timeoutMs: TIMEOUT_MS, redact: token.secretParts },
    );
  };
  const unauthorized = (err: unknown) => err instanceof McpUpstreamError && err.code === "unauthorized";
  // 07.14 review CR-01: a credential checked against another URL than the one about to be called is never sent.
  const elsewhere = (t: Extract<AccessToken, { ok: true }>) => t.url !== target.url;
  try {
    const token: AccessToken = await accessTokenFor(core, key);
    if (!token.ok) {
      refusal = token.reason;
    } else if (elsewhere(token)) {
      refusal = "needs_reconnect";
    } else {
      try {
        answer = await run(token);
      } catch (err) {
        if (!unauthorized(err)) throw err;
        // A 401 on a token that still looked valid: exactly one forced refresh and one retry (D-01).
        const fresh = await forceRefresh(core, key);
        if (!fresh.ok || elsewhere(fresh)) {
          refusal = "needs_reconnect";
        } else {
          try {
            answer = await run(fresh);
          } catch (retryErr) {
            if (!unauthorized(retryErr)) throw retryErr;
            const marked = await markNeedsReconnect(core, { ...key, code: "upstream_unauthorized" });
            // Client credentials (07.14 review WR-03): only the token was dropped, the connection stands and the
            // next call re-grants; this call is the server's error, not an admin's reconnect.
            if (marked === "token_dropped") failure = { code: "upstream_error", outcome: "error" };
            else refusal = "needs_reconnect";
          }
        }
      }
    }
  } catch (err) {
    // Codes only: an upstream error (which may carry response text) is never logged or returned.
    if (err instanceof McpUpstreamError && err.code === "insufficient_scope") {
      answer = insufficientScopeAnswer(err, server, fixed);
      scopeRefused = true;
    } else {
      failure = failureOf(err);
    }
  }
  const durationMs = Date.now() - started;

  // 4. The outcome, audited without arguments or results.
  const current = await core.db.withTenant(
    { organizationId: cell.organizationId, userId: turn.userId },
    async (tx) => {
      const active = !turn.privateKind || !!(await core.guardPrivateTurn?.(tx, turn, logical));
      await finishToolCall(tx, core, {
        cell,
        callId,
        status: !active || refusal ? "blocked" : failure ? failure.outcome : answer?.isError ? "error" : "ok",
        durationMs,
        metadata: {
          connector: body.connector,
          credential: credentialOf(key),
          ...audit,
          reason: refusal ?? failure?.code ?? (scopeRefused ? "insufficient_scope" : null),
        },
      });
      if (!active) return false;
      await proxyActivity(tx, core, turn, {
        toolCallId: body.toolCallId,
        tool: httpUrl ? "ocw_http_request" : "ocw_connector_call",
        target: server.name + " · " + tool.name,
        durationMs,
        outcome:
          refusal || failure?.outcome === "blocked"
            ? "refused"
            : failure || answer?.isError
              ? "failed"
              : "ok",
      });
      if (refusal) {
        // Do not report a late failure against an account linked since the call.
        const current = await credentialReference(tx, key);
        await recordCredentialRefusal(tx, core, turn, current?.id === account?.id ? account : null);
      } else if (scopeRefused) {
        await recordCredentialRefusal(tx, core, turn, null);
      }
      if (sent) await touchCredential(tx, key);
      return true;
    },
  );
  if (!current) throw noTrigger();
  if (refusal) {
    // 07.26 Pitfall 16: the bot's fixed account is its configurer's to reconnect: no card, their name instead.
    if (fixed) throw new HttpError(409, refusal, botReconnectSentence(sentenceName(server), fixed.setBy));
    // A member reconnects their own account from the card; the organization's is an admin's to fix (07.14 PD-10).
    if (!turn.privateKind && !isOrgCredentialMode(server.authMode)) {
      await postConnectCard(core, {
        organizationId: cell.organizationId,
        turn,
        server,
        reason: refusal,
      });
    }
    throw new HttpError(409, refusal, credentialMessage(refusal, server));
  }
  if (failure || !answer) {
    const code = failure?.code ?? "upstream_error";
    throw new HttpError(502, code, MESSAGES[code]);
  }
  return answer;
}

async function runInventory(
  core: Core,
  cell: CellPrincipal,
  body: AgentChannelConnectorCall,
  call: InventoryCall,
): Promise<AgentChannelConnectorCallResponse> {
  const { turn, callId, server, args, approval, reservation } = call;
  const ctx = { organizationId: cell.organizationId, userId: turn.userId };
  const dispatch = reservation
    ? await core.db.withTenant(ctx, (tx) =>
        startAdaptiveCall(core, tx, reservation, {
          installationId: server.id,
          url: server.url ?? "",
          args,
          tool: `${body.connector}__${body.tool}`,
        }),
      )
    : { url: server.url ?? "", args, timeoutMs: TIMEOUT_MS };
  if (!dispatch) {
    await core.db.withTenant(ctx, async (tx) => {
      await finishToolCall(tx, core, {
        cell,
        callId,
        status: "blocked",
        durationMs: 0,
        metadata: { reason: "policy_changed" },
      });
      if (reservation) await finishAdaptiveCall(core, tx, reservation, "denied");
      await proxyActivity(tx, core, turn, {
        toolCallId: body.toolCallId,
        tool: "ocw_connector_call",
        outcome: "refused",
      });
    });
    throw new HttpError(409, "policy_changed", "Review this lookup again.");
  }
  const started = Date.now();
  let answer: AgentChannelConnectorCallResponse | null = null;
  let error: ReturnType<typeof failureOf> | null = null;
  try {
    answer = await callInventory(egressFor(core.env), dispatch.url, dispatch.args, dispatch.timeoutMs);
  } catch (err) {
    error = failureOf(err);
  }
  const durationMs = Date.now() - started;
  const accepted = await core.db.withTenant(ctx, async (tx) => {
    await finishToolCall(tx, core, {
      cell,
      callId,
      status: error?.outcome ?? "ok",
      durationMs,
      metadata: { connector: server.safeName, reason: error?.code ?? null },
    });
    if (approval) await adaptiveObservation(core, tx, callId, approval, error?.code === "timeout");
    const confirmed = reservation
      ? await finishAdaptiveCall(
          core,
          tx,
          reservation,
          error?.code === "timeout" ? "unknown" : error ? "failed" : "succeeded",
        )
      : true;
    await proxyActivity(tx, core, turn, {
      toolCallId: body.toolCallId,
      tool: "ocw_connector_call",
      target: `${server.name} · read_record`,
      durationMs,
      outcome: error || !confirmed ? "failed" : "ok",
    });
    return confirmed;
  });
  if (!answer || error || !accepted) {
    const code = error?.code ?? "upstream_error";
    throw new HttpError(502, code, MESSAGES[code]);
  }
  return answer;
}
