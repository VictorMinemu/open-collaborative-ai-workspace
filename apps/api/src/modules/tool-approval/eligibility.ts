import {
  accountMethodForMode,
  CONNECTOR_ACCOUNT_AAD_FORMS,
  type ConnectorAccountCustody,
  canonicalJson,
  isInventoryMode,
  isOrgCredentialMode,
  isPerMemberMode,
  isProviderHostedMode,
  ReusableScope,
  type ReusableScope as Scope,
} from "@ocw/contracts";
import {
  agentToolCalls,
  type agentTurns,
  approvalRequests,
  connectorAccounts,
  mcpServers,
  mcpServerTools,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import { activeApprovalTask, approvalParent, approvalSourceTurn } from "../approval";
import { accountCandidates, pickAccount } from "../connectors";
import { type PersonalRule, personalRulesFor } from "./personal";
import { type ApprovalSubject, approvalFactsFor, loadToolApprovalPolicies } from "./policies";
import { applicablePolicies } from "./resolve";
import { eligibleToolName, preapprovalBlock } from "./risk";

type Turn = typeof agentTurns.$inferSelect;
type Actor = ApprovalSubject & { serverId: string; connectionId: string | null };

type ConsentRow = {
  id: string;
  apiVersionId: string | null;
  secretId: string | null;
  connectedAt: string;
  status: string;
  custody: ConnectorAccountCustody;
  aadForm: number | null;
  method: string;
};

function credential(row: ConsentRow | undefined, mode: typeof mcpServers.$inferSelect.authMode) {
  if (row?.status !== "connected") return null;
  // A hosted account is identified by the OCW account and connection epoch. No per-member secret exists.
  if (isProviderHostedMode(mode))
    return row.method === "provider" && row.secretId === null && row.aadForm === null
      ? [row.id, "provider", new Date(row.connectedAt).toISOString()]
      : null;
  if (!row.secretId || row.method === "provider") return null;
  // 07.40-17: on a per-member server an organization-held account counts only when it is a shared one (AAD form 4)
  // whose method the server's mode still takes, exactly when the credential module would open it there.
  if (
    row.custody === "org" &&
    isPerMemberMode(mode) &&
    (row.aadForm !== CONNECTOR_ACCOUNT_AAD_FORMS.org ||
      (row.method !== accountMethodForMode(mode) &&
        !(row.apiVersionId && row.method === "client_credentials")))
  ) {
    return null;
  }
  return [row.id, row.secretId, new Date(row.connectedAt).toISOString()];
}

/** The custodies a server's mode runs a call with (07.40 D-04), the same sets the call path uses: the person's own
 * accounts, the turn's bot's fixed account and the shared organization-held accounts in their audience on a member mode
 * (07.40-17), a shared account on an organization-credential mode, none (header or inventory) else. */
function custodiesOf(
  mode: typeof mcpServers.$inferSelect.authMode,
): ReadonlySet<ConnectorAccountCustody> | null {
  if (isPerMemberMode(mode) || isProviderHostedMode(mode)) return MEMBER_CUSTODIES;
  if (isOrgCredentialMode(mode)) return ORG_CUSTODIES;
  return null;
}
const MEMBER_CUSTODIES: ReadonlySet<ConnectorAccountCustody> = new Set(["member", "bot", "org"]);
const ORG_CUSTODIES: ReadonlySet<ConnectorAccountCustody> = new Set(["org"]);

/**
 * Never copy a credential. Include the account and connection epoch so a reconnect cannot inherit consent (07.40-12,
 * D-04, D-05): the identity is `[id, secretId, connectedAt]` of one `connector_accounts` row, whatever its custody (a
 * shared organization-held account on a per-member server included, 07.40-17: never another account's), so an
 * account connected before 07.40 (same id, secret id and connected_at) keeps its consents. Every new credential of
 * every custody (a member reconnect included, 07.40 review HI-01) writes a new `connected_at`; a token refresh does
 * not. A bound account must be one
 * the asker may use on this server now (`accountCandidates`: own accounts only the asker's, shared ones only in their
 * audience); with a bot's fixed account in use only that account binds. Unbound, the identity is the account
 * `pickAccount` would choose (no label, no binding); a tie or no account binds nothing. Header servers (R-07) keep the
 * organization binding.
 */
export async function consentAccount(
  tx: Tx,
  p: Actor,
  mode: typeof mcpServers.$inferSelect.authMode,
): Promise<string[] | null> {
  const custodies = custodiesOf(mode);
  if (!custodies) return p.connectionId ? null : ["organization"];
  const candidates = (
    await accountCandidates(tx, { serverId: p.serverId, userId: p.userId, agentId: p.agentId })
  ).filter((c) => custodies.has(c.custody));
  let chosen: string | undefined;
  if (p.connectionId) {
    const bot = candidates.find((c) => c.audienceKind === "bot");
    if (bot && bot.accountId !== p.connectionId) return null;
    chosen = candidates.find((c) => c.accountId === p.connectionId)?.accountId;
  } else {
    const pick = pickAccount(candidates);
    chosen = "account" in pick ? pick.account.accountId : undefined;
  }
  if (!chosen) return null;
  const [row] = await tx
    .select({
      id: connectorAccounts.id,
      secretId: connectorAccounts.secretId,
      connectedAt: connectorAccounts.connectedAt,
      status: connectorAccounts.status,
      custody: connectorAccounts.custody,
      aadForm: connectorAccounts.aadForm,
      method: connectorAccounts.method,
      apiVersionId: connectorAccounts.apiVersionId,
    })
    .from(connectorAccounts)
    .where(and(eq(connectorAccounts.id, chosen), eq(connectorAccounts.serverId, p.serverId)))
    .limit(1);
  const identity = credential(row, mode);
  // A moved pin cannot inherit consent, including when the latest inventory did not change.
  return identity && row?.apiVersionId ? [...identity, row.apiVersionId] : identity;
}

export interface ToolAuthority {
  binding: string;
  destructive: boolean;
  scopes: Scope[];
  scheduled: boolean;
  personalAllow: boolean;
}

/** Load one fresh snapshot for the offer. Calls and decisions pass a single name and pin the
 * exact server. Nothing is cached across a request, a tenant transaction or an account. */
export async function connectorAuthorities(
  tx: Tx,
  subject: ApprovalSubject,
  names: readonly string[],
  preferences: ReadonlyMap<string, PersonalRule>,
  serverId?: string,
  connectionId: string | null = null,
) {
  const result: Array<{ tool: string; connector: string; authority: ToolAuthority }> = [];
  if (!names.length || tenantOf(tx).userId !== subject.userId) return result;
  const rows = await tx
    .select({ server: mcpServers, tool: mcpServerTools })
    .from(mcpServers)
    .innerJoin(mcpServerTools, eq(mcpServerTools.serverId, mcpServers.id))
    .where(
      and(
        serverId ? eq(mcpServers.id, serverId) : undefined,
        sql`${mcpServerTools.openclawName} = any(${sql.param([...names])}::text[])`,
        eq(mcpServers.status, "ready"),
        eq(mcpServers.orgEnabled, true),
      ),
    )
    .orderBy(asc(mcpServerTools.openclawName))
    .limit(200);
  if (!rows.length) return result;
  const policies = await loadToolApprovalPolicies(tx, subject.userId);
  const facts = await approvalFactsFor(tx, subject);
  const identities = new Map<string, Awaited<ReturnType<typeof consentAccount>>>();
  for (const { server, tool } of rows) {
    if (isInventoryMode(server.authMode)) continue;
    const name = tool.openclawName;
    const personal = preferences.get(name);
    if (name !== `${server.safeName}__${tool.name}` || (personal && !server.personalAllowed)) continue;
    if (!identities.has(server.id))
      identities.set(
        server.id,
        await consentAccount(
          tx,
          { agentId: subject.agentId, userId: subject.userId, serverId: server.id, connectionId },
          server.authMode,
        ),
      );
    const identity = identities.get(server.id);
    if (!identity) continue;
    const rules = applicablePolicies(policies, facts, name);
    const required = rules.filter((r) => r.mode === "always");
    const allowed =
      eligibleToolName(name) &&
      !tool.destructive &&
      (!personal || personal.owner) &&
      personal?.preference !== "ask";
    // Every always-rule restricts duration, independent of which one supplies the approver.
    const scopes = allowed
      ? ReusableScope.options.filter((scope) =>
          required.every((r) => r.approverKind === "requester" && r.reusableScopes.includes(scope)),
        )
      : [];
    const binding = sha256Hex(
      canonicalJson({
        domain: "ocw-connector-consent-v1",
        agent: subject.agentId,
        owner: subject.userId,
        server: server.id,
        transport: server.transport,
        address: server.url ?? server.sandboxServer,
        headers: server.headers,
        auth: server.authMode,
        memberHeader: server.memberHeaderName,
        memberPrefix: server.memberHeaderPrefix,
        identity,
        name,
        schema: tool.inputSchema,
        readOnly: tool.readOnly,
        destructive: tool.destructive,
        rules: rules.map((r) => [r.id, r.version, r.mode, r.approverKind, r.reusableScopes]),
        preference: personal ? [personal.preference, personal.version] : null,
      }),
    );
    result.push({
      tool: name,
      connector: server.name.slice(0, 200),
      authority: {
        binding,
        scopes,
        destructive: tool.destructive,
        scheduled: scopes.includes("task"),
        personalAllow: allowed && personal?.preference === "allow" && !required.length,
      },
    });
  }
  return result;
}

export interface CallAuthority {
  binding: string | null;
  taskId: string | null;
  sourceEventId: string;
  outside: boolean;
  connector: ToolAuthority | null;
  child: boolean;
}

export async function callAuthority(
  tx: Tx,
  t: Turn,
  tool: string,
  serverId: string | null,
  personal?: PersonalRule,
  connectionId: string | null = null,
): Promise<CallAuthority> {
  const original = await approvalSourceTurn(tx, t);
  const child = await approvalParent(tx, original.eventId);
  const task = await activeApprovalTask(tx, original);
  const outside =
    [t, original, child?.turn].some(
      (x) => x && (x.tainted || x.memberData || x.sessionOutputRead || x.stoppedAt),
    ) ||
    !!task?.tainted ||
    !!(original.taskId && !task);
  const [entry] = serverId
    ? await connectorAuthorities(
        tx,
        t,
        [tool],
        new Map(personal ? [[tool, personal]] : []),
        serverId,
        connectionId,
      )
    : [];
  const connector = entry?.authority ?? null;
  // Children have separate action identities, including for a tool which can never be preapproved.
  const binding = child
    ? sha256Hex(canonicalJson(["ocw-child-v1", child.id, child.turn.eventId, connector?.binding ?? null]))
    : (connector?.binding ?? null);
  return {
    binding,
    connector,
    outside,
    taskId: task?.id ?? null,
    sourceEventId: original.eventId,
    child: !!child,
  };
}

/** A known destination is a conservative proof. Even the rest of the canonical call must match the
 * human decision on this exact account, in this conversation, with confirmed successful execution. */
export async function mayRemember(
  tx: Tx,
  a: CallAuthority,
  tool: string,
  args: Record<string, unknown>,
  hash: string,
): Promise<boolean> {
  if (!a.connector || a.outside) return false;
  const input = { tool, args, destructive: a.connector.destructive, outside: a.outside };
  const block = preapprovalBlock({ ...input, knownDestination: false });
  if (!block) return true;
  if (block !== "new_destination") return false;
  const [prior] = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .innerJoin(agentToolCalls, eq(agentToolCalls.approvalId, approvalRequests.id))
    .where(
      and(
        eq(approvalRequests.actionHash, hash),
        eq(approvalRequests.kind, "tool.call"),
        eq(approvalRequests.status, "applied"),
        isNull(approvalRequests.undoneAt),
        isNull(approvalRequests.reportedEditedAt),
        eq(agentToolCalls.status, "ok"),
      ),
    )
    .limit(1);
  return !!prior && !preapprovalBlock({ ...input, knownDestination: true });
}

export async function personalRuleFor(tx: Tx, s: ApprovalSubject, tool: string) {
  return (await personalRulesFor(tx, s, [tool])).get(tool);
}
