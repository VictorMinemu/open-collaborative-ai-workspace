import {
  canonicalJson,
  isInventoryMode,
  isOrgCredentialMode,
  isPerMemberMode,
  ReusableScope,
  type ReusableScope as Scope,
} from "@ocw/contracts";
import {
  agentToolCalls,
  type agentTurns,
  approvalRequests,
  connectorBotConnections,
  connectorConnections,
  connectorOrgConnections,
  mcpServers,
  mcpServerTools,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import { activeApprovalTask, approvalParent, approvalSourceTurn } from "../approval";
import { type PersonalRule, personalRulesFor } from "./personal";
import { type ApprovalSubject, approvalFactsFor, loadToolApprovalPolicies } from "./policies";
import { applicablePolicies } from "./resolve";
import { eligibleToolName, preapprovalBlock } from "./risk";

type Turn = typeof agentTurns.$inferSelect;
type Actor = ApprovalSubject & { serverId: string; connectionId: string | null };

function credential(
  row: { id: string; secretId: string | null; connectedAt: string; status: string } | undefined,
) {
  if (!row?.secretId || row.status !== "connected") return null;
  return [row.id, row.secretId, new Date(row.connectedAt).toISOString()];
}

/** Never copy a credential. Include the account and connection epoch so a reconnect cannot inherit consent. */
async function account(tx: Tx, p: Actor, mode: typeof mcpServers.$inferSelect.authMode) {
  if (isPerMemberMode(mode)) {
    const [fixed] = await tx
      .select()
      .from(connectorBotConnections)
      .where(
        and(
          eq(connectorBotConnections.serverId, p.serverId),
          eq(connectorBotConnections.agentId, p.agentId),
          inArray(connectorBotConnections.status, ["connected", "needs_reconnect"]),
        ),
      )
      .limit(1);
    if (fixed) return p.connectionId ? null : credential(fixed);
    const [own] = await tx
      .select()
      .from(connectorConnections)
      .where(
        and(
          eq(connectorConnections.serverId, p.serverId),
          eq(connectorConnections.userId, p.userId),
          // Dispatch and approval decisions pin the actual account. A schedule offer
          // without an explicit selection can only describe the current default.
          p.connectionId
            ? eq(connectorConnections.id, p.connectionId)
            : eq(connectorConnections.isDefault, true),
        ),
      )
      .limit(1);
    return credential(own);
  }
  if (p.connectionId) return null;
  if (isOrgCredentialMode(mode)) {
    const [shared] = await tx
      .select()
      .from(connectorOrgConnections)
      .where(eq(connectorOrgConnections.serverId, p.serverId))
      .limit(1);
    return credential(shared);
  }
  return ["organization"];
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
        inArray(mcpServerTools.openclawName, [...names]),
        eq(mcpServers.status, "ready"),
        eq(mcpServers.orgEnabled, true),
      ),
    )
    .orderBy(asc(mcpServerTools.openclawName))
    .limit(200);
  if (!rows.length) return result;
  const policies = await loadToolApprovalPolicies(tx, subject.userId);
  const facts = await approvalFactsFor(tx, subject);
  const identities = new Map<string, Awaited<ReturnType<typeof account>>>();
  for (const { server, tool } of rows) {
    if (isInventoryMode(server.authMode)) continue;
    const name = tool.openclawName;
    const personal = preferences.get(name);
    if (name !== `${server.safeName}__${tool.name}` || (personal && !server.personalAllowed)) continue;
    if (!identities.has(server.id))
      identities.set(
        server.id,
        await account(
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
