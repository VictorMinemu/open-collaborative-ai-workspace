import {
  type AgentChannelAccount,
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
  type ConnectorAccountCustody,
  type ConnectorCallSurface,
  InventoryArguments,
  isApiConnector,
  isInventoryMode,
  isOrgCredentialMode,
  type ToolApprovalRefusal,
  TurnToolFlags,
} from "@ocw/contracts";
import {
  adaptivePredictions,
  agentTurns,
  approvalRequests,
  mcpServers,
  mcpServerTools,
  type Tx,
  toolCallApprovals,
} from "@ocw/db";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { App, Core } from "../../core";
import { mayChange, personalMcpActions } from "../../lib/approval-actions";
import { egressFor } from "../../lib/egress";
import { HttpError } from "../../lib/errors";
import { audienceOf } from "../ai-chat";
import { adaptiveObservation } from "../approval";
import {
  type AccountGroupReason,
  accountGroupCheck,
  accountsUsableHere,
  companyServicesFor,
  currentTurn,
  memberAccountFacts,
} from "../bot-capabilities";
import {
  ACCOUNT_CHOICE_LABELS_MAX,
  type AccountCandidate,
  type AccountFilter,
  type AccountKey,
  type AccountReference,
  accountName,
  type BotTurnPrincipal,
  botConfigurerName,
  botConnectionFor,
  botReconnectSentence,
  CONNECTOR_CALL_TIMEOUT_MS,
  type ConnectorCallAudit,
  type ConnectorCallFailure,
  type ConnectorCallService,
  callInventory,
  connectorFailureOf,
  createConnectorCallService,
  credentialReference,
  orgCredentialSentence,
  type PreparedApiConnectorCall,
  pickAccount,
  prepareApiConnectorCall,
  stripControl,
  surfaceOf,
  touchCredential,
} from "../connectors";
import { mcpServerUsable, structuralInputSchema, usableMcpServerSql } from "../mcp";
import type { PermissionService } from "../organization";
import type { SandboxdClient } from "../sandbox";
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
import {
  type AccountChoicePlan,
  accountChoiceAsked,
  accountChoiceTurn,
  latestAccountChoice,
  planAccountChoice,
  postAccountChoice,
} from "./connect-account-choice";
import { type ConnectCardReason, postConnectCard } from "./connect-card";
import { type SaveDeps, saveResult, savesResults } from "./connector-results";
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
 * proxied the same way with the ORGANIZATION's credential. The custodies come only from the server's stored mode
 * (`custodiesOf`): an org-mode server never uses a member's or a bot's credential (no fallback either way). The turn's human is still the acting user (the tenant transaction, the
 * claim and the audit), audits say `credential: "organization"`, and the organization's token never reaches the cell.
 * Without a usable organization credential the 409 names the server and an admin as the one who can fix it (PD-10), and
 * no connect card is posted (no member can connect it).
 *
 * Phase 07.26 (D-29, D-31; AGS4-06): a bot may hold one fixed account for a per-member server, set by someone D-30
 * allows. tx1 reads the TURN'S OWN bot's account in use (`botConnectionFor(tx, turn.agentId, server.id)`, never a body
 * field) through the account candidates; the same key is used outside the transaction, so every call of
 * that bot uses that account whoever asks, and every other bot keeps the asker's account (no fallback either way: a
 * fixed account that needs reconnecting refuses, it never falls back to the asker's). Audits say `credential: "bot"`;
 * the refusal names the person who set it up and posts no connect card (no asker can fix a shared account, Pitfall
 * 16). Every other check (offered tool, policy, approval, claim, taint, the URL the credential is bound to) is unchanged.
 *
 * Phase 07.40 (D-03, D-04; plan 14): every custody goes through one resolver. The turn's human's candidates on the
 * server (`accountCandidates`, in the custodies its mode runs with) are kept by the one conversation filter turn policy
 * offered the tool with (`accountsUsableHere`, the organization's checks included: gate parity), then `pickAccount`
 * chooses (the bot's fixed account, an approved card's account, a named label, the ask rule, the person's own default,
 * the most specific shared account; a tie refuses `account_choice_required` with at most five labels). The chosen
 * account is used by id (`AccountKey`) and bound into the approval (`connectionId`) whatever its custody; one that needs
 * reconnecting refuses, never another account. Claims and completions carry `accountId`, `audience`, `surface` and
 * `credential`. The model sees labels only.
 *
 * Phase 07.41-22 (R-06): on a turn a person waits on (`accountChoiceTurn`), the person's stored choice in this
 * conversation (`latestAccountChoice`) settles a tie `pickAccount` would refuse, and a tie with no usable choice posts
 * ONE "Which mailbox?" card offering exactly the tied accounts (`accountChoiceTie`, after this same filter) instead of a
 * bare refusal (`connect-account-choice.ts`); the 409 keeps `account_choice_required` with the card's labels and says
 * the person was asked. Automation runs and private turns keep 07.40's refusal unchanged.
 *
 * Phase 07.42 (D-03): choosing the account, the token, the MCP call with its one refresh, the outcome and the audited
 * account fields live in `connectors/call-service.ts`, shared with Work Zone prompts. Everything that belongs to a bot
 * turn stays here: the turn, the offered tool, the conversation filter, the approval, the claim, the cards.
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const CALL_TOOL = BUILTIN_TOOLS.connectorCall;
const LIST_TOOL = BUILTIN_TOOLS.connectorList;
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
type Failure = ConnectorCallFailure["code"];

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

const REQUEST_CLOSED =
  "This request already read something only the person you work for has, so this service is closed for it. Answer with what you have.";
/** ADR-0151: whether a colleague's request may read this account by itself. Every other turn may. */
const requestMayReach = async (
  tx: Tx,
  core: Core,
  turn: Pick<AgentTurnRow, "originKind" | "originRef">,
  accountId: string | null,
): Promise<boolean> =>
  turn.originKind !== "person_request" ||
  (!!turn.originRef && !!(await core.personRequests?.mayReach(tx, { requestId: turn.originRef, accountId })));

type ServerRow = typeof mcpServers.$inferSelect;
type ToolRow = typeof mcpServerTools.$inferSelect;

/** ADR-0166: several accounts could make this change and the call named none. */
const NAME_IT = "Several accounts of the person can do this: name the one they mean in account";

/** No account at all: the audience the server's mode would have answered with. */
const noAccountAudit = (
  principal: BotTurnPrincipal,
  server: ServerRow,
): { accountId: null; audience: ConnectorAccountAudienceKind; surface: ConnectorCallSurface } => ({
  accountId: null,
  audience: isOrgCredentialMode(server.authMode) ? "company" : "owner",
  surface: surfaceOf(principal),
});

/** The turn as the call service sees it, its conversation read once per request (turn policy reads the same facts). */
interface Here {
  principal: BotTurnPrincipal;
  /** The organization's own checks for one tool. */
  group: (tool: string) => Promise<AccountGroupReason | null>;
}

async function hereOf(
  tx: Tx,
  perms: PermissionService,
  organizationId: string,
  turn: AgentTurnRow,
): Promise<Here> {
  const audience = turn.conversationKind === "ai_chat" ? await audienceOf(tx, turn.conversationId) : null;
  const facts = await memberAccountFacts(
    tx,
    {
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      conversationKind: turn.conversationKind,
      humanUserId: turn.userId,
    },
    audience,
  );
  return {
    principal: {
      kind: "bot_turn",
      organizationId,
      humanUserId: turn.userId,
      agentId: turn.agentId,
      eventId: turn.eventId,
      facts: { scopeKind: facts.scopeKind, aiChatShared: facts.aiChatShared, judged: facts.judged },
      audience,
    },
    group: await accountGroupCheck(tx, perms, { agentId: turn.agentId, humanUserId: turn.userId, audience }),
  };
}

/**
 * 07.40 (D-03, D-04, R-02; gate parity): the one conversation filter turn policy offered `tool` with
 * (`accountsUsableHere`, the organization's checks included), for the listing and the call alike. The call service gives
 * it the candidates of the turn's human on one server (their own, the turn's bot's, and the shared ones whose audience
 * holds them, in the custodies the server's mode runs with) and it keeps their order (bot, own, then shared by rank).
 */
const usableHere =
  ({ principal, group }: Here, tool: string, only: ReadonlySet<string> | undefined): AccountFilter =>
  async (tx, all) => {
    const { humanUserId, facts, audience } = principal;
    const here = { humanUserId, facts, audience, group: () => group(tool) };
    // ADR-0166: a private default runs only with the accounts turn policy offered it for. A bot's fixed account still
    // excludes every other one, so a default never reaches it.
    const { kept } = await accountsUsableHere(tx, here, all);
    return only ? kept.filter((a) => only.has(a.accountId)) : kept;
  };

/**
 * The account an approved card re-enters with (07.5-11): the turn's trigger is that card, and its grant names the
 * account it was approved for (any custody, 07.40-14). `undefined`: no grant; `null`: a grant signed before the account
 * atom existed (a legacy grant, `pickAccount` allows only the person's own default or the company account sealed before
 * 07.40); else the account id. The identity survives renaming and switching defaults.
 */
async function boundAccountOf(
  tx: Tx,
  turn: AgentTurnRow,
  server: ServerRow,
  tool: string,
): Promise<string | null | undefined> {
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
  return bound ? bound.id : undefined;
}

/** A server's admin-set name for a sentence: control characters removed, whitespace collapsed, bounded. */
const sentenceName = (server: ServerRow) =>
  stripControl(server.name).replace(/\s+/gu, " ").trim().slice(0, 80) || "this server";

/**
 * Why there is no usable credential (07.14 PD-10). A member mode keeps 07.4's sentence (the connect card tells the
 * member what to do); an org mode names the server and who can fix it, an admin, since no member can.
 */
function credentialMessage(
  reason: "not_connected" | "needs_reconnect",
  server: ServerRow,
  custody: ConnectorAccountCustody,
): string {
  // 07.40-14: a shared (organization-custody) account answers like the organization's, whatever the server's mode.
  if (custody !== "org") return MESSAGES[reason];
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
      companyServices: companyServicesFor(turn.originKind),
      ...(turn.taskId && (turn.originKind === "task" || turn.originKind === "work_session")
        ? { unattended: true, taskContinuation: { taskId: turn.taskId, eventId: turn.eventId } }
        : {}),
    },
    core.env,
    turn.conversationKind === "ai_chat" ? await audienceOf(tx, turn.conversationId) : null,
  );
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
      /** 07.41-22 (R-06): the person is asked on a choice card (posted after the transaction when `plan.post`). */
      accountChoice?: {
        turn: AgentTurnRow;
        server: ServerRow;
        tie: AccountCandidate[];
        plan: AccountChoicePlan;
      };
    }
  | {
      go: {
        turn: AgentTurnRow;
        server: ServerRow;
        tool: ToolRow;
        callId: string;
        /** The account decided in tx1 (07.40: the one resolver for every custody). */
        key: AccountKey;
        account: AccountReference;
        /** The bot's fixed account in use, with who set it up (for the refusal sentence); null otherwise. */
        fixed: { setBy: string | null } | null;
        /** 07.40 (D-04): the account id, audience, surface and credential every audit row of this call carries. */
        audit: ConnectorCallAudit;
        api: PreparedApiConnectorCall | undefined;
        /** ADR-0166: the account the answer names, so the agent can say which one it used. */
        named: AgentChannelAccount | null;
        /** ADR-0183: a cut answer of this call may be saved in the agent's sandbox. */
        saves: boolean;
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
type ListServer = Pick<ServerRow, "id" | "name" | "safeName" | "authMode" | "registryName">;
type ListTool = Pick<ToolRow, "openclawName" | "description" | "title">;
type ListFilter = Pick<AgentChannelConnectorList, "connector" | "query" | "tool" | "offset">;

/** A connector tool's name as the model uses it (its logical name without `<safe>__`). */
const shortName = (server: ListServer, tool: ListTool) => tool.openclawName.slice(server.safeName.length + 2);

/**
 * 07.41 review MD-05: a public-list server a member installed (`registry_name`) was reviewed by nobody. The model
 * reads none of its own words: no title or description (an empty description), and an input schema reduced to an
 * allowlist of structure (`structuralInputSchema`). Read here as well as at the store (`replaceServerTools`), so rows
 * stored before that change are covered too.
 */
const unreviewedServer = (server: ListServer) => server.registryName !== null;

/** The words of a tool the model may read: its description (else its title), none for an unreviewed server. */
const toolWords = (server: ListServer, tool: ListTool) =>
  unreviewedServer(server) ? "" : (tool.description ?? tool.title ?? "");

/**
 * The tools of one connector the filter keeps, in catalog (name) order: the named `tool` (exact, else the one
 * case-insensitive match `ocw_connector_call` would resolve), then the `query` as a case-insensitive substring of the
 * name or the words the model may read (`toolWords`).
 */
function filteredTools(server: ListServer, tools: ListTool[], filter: ListFilter): ListTool[] {
  let kept = tools;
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
    kept = kept.filter((t) => `${shortName(server, t)}\n${toolWords(server, t)}`.toLowerCase().includes(q));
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
async function listedConnectors(
  tx: Tx,
  perms: PermissionService,
  calls: ConnectorCallService,
  ctx: {
    organizationId: string;
    userId: string;
    agentId: string;
    turn: AgentTurnRow;
    structureOnly: boolean;
    connectorAccounts: ReadonlyMap<string, ReadonlySet<string>>;
  },
  tools: readonly string[],
  filter: ListFilter = {},
): Promise<Omit<AgentChannelConnectorListResponse, "keys">> {
  const offered = new Set(
    tools.filter(
      (t) =>
        /^m[0-9a-f]{8}__/u.test(t) &&
        (filter.connector === undefined || t.startsWith(`${filter.connector}__`)),
    ),
  );
  if (offered.size === 0) return { connectors: [], schemas: true };
  const rows = await tx
    .select({
      server: {
        id: mcpServers.id,
        name: mcpServers.name,
        safeName: mcpServers.safeName,
        authMode: mcpServers.authMode,
        registryName: mcpServers.registryName,
      },
      tool: {
        openclawName: mcpServerTools.openclawName,
        description: mcpServerTools.description,
        title: mcpServerTools.title,
      },
    })
    .from(mcpServerTools)
    .innerJoin(mcpServers, eq(mcpServers.id, mcpServerTools.serverId))
    .where(
      and(
        inArray(mcpServers.authMode, [...CONNECTOR_PROXY_MODES]),
        usableMcpServerSql(ctx.userId),
        sql`${mcpServerTools.openclawName} = any(${sql.param([...offered])}::text[])`,
      ),
    )
    .orderBy(asc(mcpServers.name), asc(mcpServers.id), asc(mcpServerTools.openclawName));
  const byServer = new Map<string, { server: ListServer; tools: ListTool[] }>();
  for (const r of rows) {
    const entry = byServer.get(r.server.id) ?? { server: r.server, tools: [] };
    entry.tools.push(r.tool);
    byServer.set(r.server.id, entry);
  }
  const filtering = filter.query !== undefined || filter.tool !== undefined;
  const matches = [...byServer.values()]
    .map((g) => ({ ...g, kept: filteredTools(g.server, g.tools, filter) }))
    // A search lists only the connectors with a match; without one, every connector of the turn (with its count).
    .filter((g) => !filtering || g.kept.length > 0);
  // Apply the cursor only after intersecting the delivered turn with live access and filtering.
  // One page bounds total names even when many servers are installed.
  const offset = filter.offset ?? 0;
  const start = filter.connector ? 0 : offset;
  const groups = matches.slice(start, start + CONNECTOR_TOOL_LIMITS.connectors);
  const pageSize = filter.connector ? CONNECTOR_LIST_LIMITS.namesPerPage : CONNECTOR_TOOL_LIMITS.connectors;
  const count = filter.connector ? (groups[0]?.kept.length ?? 0) : matches.length;
  const next = offset + pageSize < count ? { nextOffset: offset + pageSize } : {};
  const nameBudget = Math.floor(CONNECTOR_LIST_LIMITS.namesPerPage / Math.max(groups.length, 1));
  const details = Math.min(CONNECTOR_TOOL_LIMITS.toolsPerConnector, nameBudget);
  const skip = filter.connector ? offset : 0;
  const truncated = new Set<string>();
  for (const group of groups) {
    if (group.kept.length > skip + nameBudget) truncated.add(group.server.id);
    group.kept = group.kept.slice(skip, skip + nameBudget);
  }
  // An empty search says nothing about connectivity. Reuse the authorized rows from this
  // claim, without a second list call or disclosing account labels, schemas or credentials.
  if (filtering && !matches.length && byServer.size) {
    const searchHints = [...byServer.values()]
      .slice(0, CONNECTOR_TOOL_LIMITS.connectors)
      .map(({ server, tools }) => ({
        connector: server.safeName,
        name: server.name.slice(0, 80),
        toolCount: tools.length,
      }));
    return { connectors: [], schemas: true, searchHints };
  }
  const listedCount = groups.reduce((n, g) => n + Math.min(g.kept.length, details), 0);
  const withSchemas = filter.tool !== undefined || listedCount <= CONNECTOR_LIST_LIMITS.schemasUpTo;
  // Fetch schemas only for a short, authorized page, never for the whole catalog.
  const names = groups.flatMap((g) => g.kept.slice(0, details).map((t) => t.openclawName));
  const schemas = new Map(
    withSchemas && names.length
      ? (
          await tx
            .select({ name: mcpServerTools.openclawName, schema: mcpServerTools.inputSchema })
            .from(mcpServerTools)
            .where(
              and(
                inArray(
                  mcpServerTools.serverId,
                  groups.map((g) => g.server.id),
                ),
                inArray(mcpServerTools.openclawName, names),
              ),
            )
        ).map((t) => [t.name, t.schema] as const)
      : [],
  );
  // 07.40 (D-03, D-04): each server reports the accounts a call could use here (the same resolver and filter as
  // `ocw_connector_call`), own first, then shared by rank, at most five labels, never another person's; its status is the
  // one the call would meet without a label. A bot's fixed account is the only one used (07.26 D-31): no labels then.
  const statuses = new Map<string, AgentChannelConnectorEntry["status"]>();
  const accountMap = new Map<string, NonNullable<AgentChannelConnectorEntry["accounts"]>>();
  const here = groups.some((g) => !isInventoryMode(g.server.authMode))
    ? await hereOf(tx, perms, ctx.organizationId, ctx.turn)
    : null;
  for (const g of groups) {
    if (isInventoryMode(g.server.authMode) || !here) {
      statuses.set(g.server.id, "connected");
      continue;
    }
    // The organization's checks are per tool: an account usable for one listed tool is listed.
    let kept: AccountCandidate[] = [];
    let all: AccountCandidate[] = [];
    for (const t of (g.kept.length > 0 ? g.kept : g.tools).slice(0, details)) {
      const usable = await calls.candidatesFor(tx, {
        principal: here.principal,
        server: g.server,
        filter: usableHere(here, t.openclawName, ctx.connectorAccounts.get(t.openclawName)),
      });
      all = usable.all;
      const ids = new Set(kept.map((a) => a.accountId));
      kept = all.filter((a) => ids.has(a.accountId) || usable.kept.some((k) => k.accountId === a.accountId));
      if (kept.length === all.length) break;
    }
    const pick = pickAccount({ candidates: kept });
    // ADR-0166: one expired account does not make the others unusable; it says so on its own line.
    const several = kept.some((a) => a.status === "connected") && !kept.some((a) => a.audienceKind === "bot");
    statuses.set(
      g.server.id,
      several ? "connected" : "account" in pick ? pick.account.status : (kept[0]?.status ?? "not_connected"),
    );
    if (kept.length > 0 && !kept.some((a) => a.audienceKind === "bot"))
      accountMap.set(
        g.server.id,
        kept.slice(0, ACCOUNT_CHOICE_LABELS_MAX).map((a) => ({
          ...accountName(a),
          default: a.audienceKind === "owner" && a.isDefault,
          ...(a.status === "needs_reconnect" ? { needsReconnect: true as const } : {}),
        })),
      );
  }
  function schemaFor(server: ListServer, t: ListTool) {
    const schema = schemas.get(t.openclawName);
    return schema && (ctx.structureOnly || unreviewedServer(server))
      ? structuralInputSchema(schema)
      : (schema ?? null);
  }
  const connectors = groups.map(({ server, tools: serverTools, kept }) => ({
    connector: server.safeName,
    ...(accountMap.has(server.id) ? { accounts: accountMap.get(server.id) } : {}),
    name: server.name,
    status: statuses.get(server.id) ?? "not_connected",
    tools: kept.slice(0, details).map((t) => ({
      name: shortName(server, t),
      description: ctx.structureOnly
        ? ""
        : toolWords(server, t).slice(0, CONNECTOR_TOOL_LIMITS.descriptionChars),
      inputSchema: schemaFor(server, t),
    })),
    // Keep the other matching names on this page discoverable
    // from the same live, turn-intersected offer, with no extra call or schemas.
    ...(kept.length > details
      ? {
          otherToolNames: kept.slice(details).map((t) => shortName(server, t)),
        }
      : {}),
    toolCount: serverTools.length,
    ...(kept.length > details || truncated.has(server.id) ? { more: true } : {}),
  }));
  return { connectors, schemas: withSchemas, ...next };
}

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
  sandbox: SandboxdClient | null = null,
): void {
  const calls = createConnectorCallService(core);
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
    async (req) =>
      callConnector(core, perms, toolApproval, cellOf(req), req.body, undefined, {
        perms,
        toolApproval,
        sandbox,
      }),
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
          const listing = await listedConnectors(
            tx,
            perms,
            calls,
            {
              organizationId: cell.organizationId,
              userId: turn.userId,
              agentId: turn.agentId,
              turn,
              structureOnly: !flags.untrustedOutput,
              connectorAccounts: now.connectorAccounts,
            },
            now.tools.filter((t) => offeredOnTurn.has(t)),
            { connector: body.connector, query: body.query, tool: body.tool, offset: body.offset },
          );
          // ADR-0151: what this run says goes to a colleague, so it never learns its owner's keys or account labels.
          const forColleague = turn.originKind === "person_request";
          if (forColleague) for (const c of listing.connectors) delete c.accounts;
          const keys = (forColleague ? [] : now.keys.usable)
            .slice(0, CONNECTOR_TOOL_LIMITS.keys)
            .map((k) => ({
              handle: k.handle,
              name: k.name,
              allowedHosts: k.allowedHosts,
            }));
          await finishToolCall(tx, core, {
            cell,
            callId: claim.callId,
            status: "ok",
            durationMs: Date.now() - started,
            metadata: {
              connectors: listing.connectors.length,
              keys: keys.length,
              filtered: body.connector !== undefined || body.query !== undefined || body.tool !== undefined,
              searchHints: listing.searchHints?.length ?? 0,
            },
          });
          return { list: { ...listing, keys } };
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
  /** ADR-0183: saves the whole text of a cut answer; without it a cut answer is only marked. */
  saving?: SaveDeps,
): Promise<AgentChannelConnectorCallResponse> {
  const startedAt = Date.now();
  const calls = createConnectorCallService(core);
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
      const turn = await liveTurn(tx, core, body, "update");
      if (!turn || turn.userId !== humanUserId) {
        await auditUnknownTurn(tx, core, { cell, tool: logical, reason: "no_trigger", metadata: meta });
        return { refused: "no_trigger" };
      }
      const found = await connectorTool(tx, body.connector, logical);
      // 07.26 D-31: the turn's own bot's fixed account for this server (who set it up names the refusal sentence).
      const inventory = !!found && isInventoryMode(found.server.authMode);
      const bot = found && !inventory ? await botConnectionFor(tx, turn.agentId, found.server.id) : null;
      const activity = {
        toolCallId: body.toolCallId,
        tool: httpUrl ? ("ocw_http_request" as const) : ("ocw_connector_call" as const),
      };
      // Before an account is chosen, the custody the server's mode implies (as audited before 07.40).
      let callMeta: Record<string, unknown> =
        found && !inventory
          ? {
              ...meta,
              credential: isOrgCredentialMode(found.server.authMode)
                ? "organization"
                : bot
                  ? "bot"
                  : "member",
            }
          : meta;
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
      if (!found?.tool) return refuse("not_in_turn");
      const { server, tool } = found;
      if (!(await mcpServerUsable(tx, server.id, turn.userId))) return refuse("connector_unavailable");

      if (
        httpUrl &&
        (isApiConnector(server.transport) ||
          !turn.tools.includes(BUILTIN_TOOLS.httpRequest) ||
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
        // 07.40 review LO-04: the bot's fixed account needs reconnecting: the same answer the account step gives.
        const reconnect = now.withheld.some((w) => w.tool === logical && w.reason === "needs_reconnect");
        if (reconnect && !withheld) {
          await refuse("needs_reconnect");
          return {
            refused: "needs_reconnect",
            message: botReconnectSentence(
              sentenceName(server),
              bot ? await botConfigurerName(tx, bot) : null,
            ),
          };
        }
        return refuse(withheld ? "member_account" : "not_in_turn");
      }
      if (!now.tools.includes(logical)) return refuse("policy_changed");
      let flags = now.toolFlags[logical] ?? UNKNOWN_FLAGS;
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
        if (!(await requestMayReach(tx, core, turn, null))) {
          await refuse("tainted", flags);
          return { refused: "tainted", message: REQUEST_CLOSED };
        }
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
        if (turn.originKind === "person_request" && turn.originRef)
          await core.personRequests?.usesAccount(tx, {
            requestId: turn.originRef,
            serverId: server.id,
            accountId: null,
          });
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
      // 07.40 (D-03, D-04): one resolver for every custody. The candidates the turn's human may use on this server, kept
      // by the same conversation filter turn policy offered the tool with; then the account an approved card is bound
      // to, the label the request names, the server's ask rule, the person's own default and the most specific shared
      // account (`pickAccount`). Refused before the claim, so the turn is neither counted nor tainted.
      // 07.41-22 (R-06): on a turn a person waits on, their stored choice in this conversation settles a tie only.
      const here = await hereOf(tx, perms, cell.organizationId, turn);
      const asks = accountChoiceTurn(turn);
      const pick = await calls.resolveCallAccount(tx, {
        principal: here.principal,
        server,
        requestedLabel: body.account,
        boundAccountId: await boundAccountOf(tx, turn, server, logical),
        chosenAccountId: asks
          ? await latestAccountChoice(tx, {
              askerId: turn.userId,
              conversationId: turn.conversationId,
              serverId: server.id,
            })
          : null,
        // ADR-0166: nothing is sent or changed from a default while another account could have been meant.
        mustName: mayChange(tool.name, !flags.sideEffecting),
        filter: usableHere(here, logical, now.connectorAccounts.get(logical)),
      });
      // ADR-0151: what a run for a colleague says goes to them, so it never learns its owner's account names.
      const forColleague = turn.originKind === "person_request";
      if ("refused" in pick) {
        const accounts = forColleague ? [] : pick.accounts;
        await refuse(pick.refused, flags);
        // The model picks one by name and calls again (the request, the conversation and its memory tell it which).
        if (pick.nameIt)
          return {
            refused: pick.refused,
            details: { accounts, nameIt: true },
            message: NAME_IT,
          };
        if (pick.refused === "account_choice_required" && asks) {
          // The tie the refusal names, for the person to choose on one card (never a model choice).
          const { tie } = pick;
          const plan = await planAccountChoice(tx, {
            askerId: turn.userId,
            conversationId: turn.conversationId,
            serverId: server.id,
            tie,
            turnEventId: turn.eventId,
          });
          return {
            refused: pick.refused,
            details: { accounts },
            accountChoice: { turn, server, tie, plan },
          };
        }
        return {
          refused: pick.refused,
          details: { accounts },
        };
      }
      if ("none" in pick) {
        // Accounts exist but none may answer here: never another one instead.
        if (pick.any) {
          await refuse("account_not_found", flags);
          return { refused: "account_not_found", details: { accounts: [] } };
        }
        // Nothing connected: the member's connect card, or the sentence naming an admin (07.14 PD-10).
        callMeta = { ...callMeta, ...noAccountAudit(here.principal, server) };
        await recordCredentialRefusal(tx, core, turn, null);
        await refuse("not_connected", flags);
        if (isOrgCredentialMode(server.authMode))
          return { refused: "not_connected", message: credentialMessage("not_connected", server, "org") };
        return { refused: "not_connected", card: { turn, server, reason: "not_connected" } };
      }
      const { account: chosen, key, reference: account, status } = pick;
      const fixed =
        chosen.custody === "bot" ? { setBy: bot ? await botConfigurerName(tx, bot) : null } : null;
      const audit = calls.auditFields(here.principal, chosen);
      callMeta = { ...callMeta, ...audit };
      // The chosen account that is not connected refuses: no fallback to another account (a credential checked for
      // another account is never sent).
      if (status !== "connected") {
        const reason = status;
        await recordCredentialRefusal(tx, core, turn, account);
        await refuse(reason, flags);
        // 07.26 Pitfall 16: no asker can fix the bot's fixed account; the sentence names who set it up.
        if (fixed)
          return { refused: reason, message: botReconnectSentence(sentenceName(server), fixed.setBy) };
        // 07.14 PD-10: no member can fix a shared (organization-custody) account, so no connect card asks one to.
        if (chosen.custody === "org")
          return { refused: reason, message: credentialMessage(reason, server, "org") };
        return { refused: reason, card: { turn, server, reason } };
      }

      const mapping = isApiConnector(server.transport)
        ? await prepareApiConnectorCall(tx, {
            serverId: server.id,
            accountId: chosen.accountId,
            toolName: tool.name,
            args: body.arguments,
          })
        : null;
      if (mapping && !mapping.ok) return refuse(mapping.reason, flags);
      const api = mapping?.prepared;
      if (api)
        flags = { ...flags, untrustedOutput: true, sideEffecting: flags.sideEffecting || !api.tool.readOnly };
      // 07.5-11 (D-04, APPROVE-01): the approval decision on the logical tool and these arguments, before any token
      // or outbound call. With a rule, the caps first (a failed claim does not consume the grant).
      if (
        (turn.privateKind || api?.floor || now.toolFlags[logical]?.approval) &&
        (await turnAtCap(tx, turn.eventId, false))
      ) {
        return refuse("cap_reached", flags);
      }
      // The turn is locked and the live account has been selected. Only a clean, human-directed call on the owner's
      // account can omit the additional floor. A company or unreviewed server carries `when_tainted` only for everyday
      // edits (turn policy), so its clean calls keep their own rules.
      // Explicit policies and reviewer obligations are decided independently below.
      const rule = now.connectorWriteRules.get(logical);
      const direct =
        asks &&
        turn.originKind !== "task" &&
        (chosen.audienceKind === "owner" || !personalMcpActions(server)) &&
        !turn.tainted &&
        !turn.sessionOutputRead;
      // ADR-0151: trusting a colleague never answers a write. The owner sees each one on its card.
      const requireOwner =
        api?.floor ||
        rule === "always" ||
        (rule === "when_tainted" && !direct) ||
        (turn.originKind === "person_request" && flags.sideEffecting) ||
        // Once the run read an account only its owner has, they also see what goes to any other service.
        !(await requestMayReach(tx, core, turn, chosen.accountId));
      const prepared = await toolApproval.prepareApprovalForCall(tx, {
        turn: { eventId: turn.eventId, agentId: turn.agentId },
        tool: logical,
        args: body.arguments,
        // 07.40-14 (T-07.40-14-03): bound to the chosen account for every custody. Only the person's own default, or the
        // company account sealed before 07.40, may spend a grant signed before the account atom existed.
        connectionId: chosen.accountId,
        ...(requireOwner ? { floor: "always" } : {}),
        defaultAccount: chosen.custody === "org" ? chosen.legacyOrg : chosen.isDefault,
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
      // ADR-0151: before anything is read, so an answer that used it can never leave without its owner.
      if (turn.originKind === "person_request" && turn.originRef)
        await core.personRequests?.usesAccount(tx, {
          requestId: turn.originRef,
          serverId: server.id,
          accountId: chosen.accountId,
        });
      const named = !fixed && !forColleague && (pick.several || chosen.address) ? accountName(chosen) : null;
      const saves = !!saving?.sandbox && (await savesResults(tx, turn));
      return {
        go: { turn, server, tool, callId: claim.callId, key, fixed, account, audit, api, named, saves },
      };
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
    // 07.41-22 (R-06): the person is asked on a card (already waiting, or posted now); a card that cannot be posted
    // leaves 07.40's sentence.
    let asked: string | null = null;
    if ("accountChoice" in decided && decided.accountChoice) {
      const { turn, server, tie, plan } = decided.accountChoice;
      const posted = plan.post
        ? await postAccountChoice(core, { organizationId: cell.organizationId, turn, server, tie, plan })
        : tie.length > 1;
      // The model's sentence, in the language of the card the person was asked on.
      if (posted) asked = accountChoiceAsked(plan.language);
    }
    const details = "details" in decided ? decided.details : undefined;
    throw new HttpError(
      409,
      decided.refused,
      asked ?? ("message" in decided ? decided.message : undefined) ?? MESSAGES[decided.refused],
      // `asked: true` tells the plugin the person was asked on a card, so the model waits instead of asking again.
      asked && details ? { ...details, asked: true } : details,
    );
  }

  if ("inventory" in decided) return runInventory(core, cell, body, decided.inventory);

  // 3. The token (the member's, the organization's for an org mode, or the bot's fixed account) and the MCP call,
  //    outside any transaction, with the key tx1 decided.
  const { turn, server, tool, callId, key, fixed, account, audit } = decided.go;
  const result = await calls.execute({
    key,
    server,
    tool: tool.name,
    arguments: body.arguments,
    fixed,
    api: decided.go.api,
  });
  const { durationMs, sent } = result;
  const refusal = result.kind === "refused" ? result.reason : null;
  const failure = result.kind === "failed" ? result : null;
  const answer = result.kind === "answer" ? result.answer : null;
  const scopeRefused = result.kind === "answer" && result.scopeRefused;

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
          ...audit,
          ...result.apiAudit,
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
    // A member reconnects their own account from the card; a shared one is an admin's to fix (07.14 PD-10).
    if (!turn.privateKind && key.custody !== "org") {
      await postConnectCard(core, {
        organizationId: cell.organizationId,
        turn,
        server,
        reason: refusal,
      });
    }
    throw new HttpError(409, refusal, credentialMessage(refusal, server, key.custody));
  }
  if (failure || !answer) {
    const code = failure?.code ?? "upstream_error";
    throw new HttpError(502, code, MESSAGES[code]);
  }
  // The whole text stays here: the answer names its size and, once saved, where the agent finds it.
  const savedAs =
    answer.full !== undefined && saving && decided.go.saves
      ? await saveResult(core, saving, cell, {
          eventId: body.eventId,
          agentId: body.agentId,
          callId,
          serverId: server.id,
          server: server.name,
          tool: tool.name,
          text: answer.full,
          startedAt,
        })
      : null;
  return {
    content: answer.content,
    truncated: answer.truncated,
    isError: answer.isError,
    ...(answer.full !== undefined ? { totalBytes: Buffer.byteLength(answer.full) } : {}),
    ...(savedAs ? { savedAs } : {}),
    ...(decided.go.named ? { account: decided.go.named } : {}),
  };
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
    : { url: server.url ?? "", args, timeoutMs: CONNECTOR_CALL_TIMEOUT_MS };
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
  let error: ConnectorCallFailure | null = null;
  try {
    answer = await callInventory(egressFor(core.env), dispatch.url, dispatch.args, dispatch.timeoutMs);
  } catch (err) {
    error = connectorFailureOf(err);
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
