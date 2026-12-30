import { randomUUID } from "node:crypto";
import {
  AgentChannelEventTypes,
  type AgentChannelMcpProbeResult,
  ApiConnectorDefinition,
  accountMethodForMode,
  CELL_MODES,
  type CellMcpServer,
  CONNECTOR_ACCOUNT_AAD_FORMS,
  type ConnectorAccountCustody,
  type ConnectorAccountMethod,
  type ConnectorAuthFailure,
  type ConnectorAuthMode,
  type ConnectorOAuthClientInput,
  type ConnectorOAuthClientMethod,
  type ConnectorOAuthStatus,
  type ConnectorReconnectReason,
  type CreateMcpServerRequest,
  cellTopic,
  connectorOAuthUrls,
  isAllowedInjectionHeader,
  isApiConnector,
  isDangerousToolName,
  isInventoryMode,
  isOrgCredentialMode,
  isPerMemberMode,
  isProviderHostedMode,
  isSandboxedStdio,
  jsonBytes,
  MCP_INPUT_SCHEMA_MAX_BYTES,
  type McpHeaderInput,
  type McpServer,
  mcpWireTransport,
  type OrgConnection,
  type OrgConnectionMethod,
  rendersInCell,
  type UpdateMcpServerRequest,
  usesConnectorProxy,
  usesOAuthSignIn,
} from "@ocw/contracts";
import {
  agents,
  apiConnectorVersions,
  botToolGrants,
  connectorAccounts,
  connectorOAuthClients,
  mcpServers,
  mcpServerTools,
  orgMembers,
  streamEvents,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { badRequest, conflict, HttpError, notFound } from "../../lib/errors";
import { notifyCellConfig } from "../bot-capabilities";
import { serverAudiences, setServerAudience } from "./audience";
import { inventoryError, type probeInventory, validateInventoryInstall } from "./inventory-catalog";
import { cellEnvName, openclawToolNames, safeServerName } from "./names";
import { structuralInputSchema } from "./untrusted-schema";
import { checkMcpUrl } from "./url-policy";

/**
 * MCP server registry (D-13, BOT-08). Header values are stored only in `app.secrets` (kind `mcp_credential`);
 * `mcp_servers.headers` keeps `[{name, secretId}]`. Values are revealed in two places: `cellMcpServers`, whose result
 * travels only over the authenticated `/cell` channel, and `orgSecretHeaders` (Phase 07.6), whose result the API sends
 * only as request headers of its own guarded MCP call (watched records) and never logs or returns. DTOs, audits and
 * events carry names, ids and the host only (principle 8, T-03.1-09-01).
 */

type ServerRow = typeof mcpServers.$inferSelect;
type ToolRow = typeof mcpServerTools.$inferSelect;
type StoredHeader = { name: string; secretId: string };

/** Headers the MCP transport owns, or that would let a value smuggle a request (T-03.1-09-02). */
const RESERVED_HEADERS = new Set([
  "accept",
  "connection",
  "content-length",
  "content-type",
  "host",
  "keep-alive",
  "last-event-id",
  "mcp-protocol-version",
  "mcp-session-id",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
/** Visible ASCII / Latin-1 plus tab: what an HTTP header value may carry (no CR/LF/NUL). */
const HEADER_VALUE_RE = /^[\t\x20-\x7e\x80-\xff]+$/;

// ---------------------------------------------------------------- DTO

type ClientRow = typeof connectorOAuthClients.$inferSelect;

/**
 * What a DTO needs beyond the server row: its tools, OAuth clients, member-connection count and the organization's
 * connection (07.14, D-06).
 */
interface DtoExtras {
  audiences: Awaited<ReturnType<typeof serverAudiences>>;
  tools: readonly ToolRow[];
  clients: readonly ClientRow[];
  connections: ReadonlyMap<string, number>;
  orgConnections: ReadonlyMap<string, OrgConnection>;
}

/** Scopes are asked for by the two sign-in modes and by client credentials (07.14 D-03); the other modes take none. */
function takesScopes(mode: ConnectorAuthMode): boolean {
  return usesOAuthSignIn(mode) || mode === "org_client_credentials";
}

/**
 * Why a credential needs reconnecting, from the stored terminal error code (R2). The one table for both principals:
 * the connectors module's member view delegates here through `mcp/index.ts` (mcp never imports connectors).
 */
export function reconnectReasonOfCode(lastError: string | null): ConnectorReconnectReason {
  switch (lastError) {
    case "invalid_grant":
    case "refresh_token_reused":
    case "access_denied":
    case "invalid_client":
    case "unauthorized_client":
    case "upstream_unauthorized":
      return "revoked";
    case "issuer_changed":
    case "url_changed":
      return "provider_changed";
    default:
      return "expired";
  }
}

const iso = (t: string | null) => (t ? new Date(t).toISOString() : null);

type AccountRow = typeof connectorAccounts.$inferSelect;
type PrimaryOrgAccount = AccountRow & {
  method: OrgConnectionMethod;
  status: "connected" | "needs_reconnect";
  /** The display name of the member who connected it, while they are still a member of the organization. */
  connectedByName: string | null;
};

/**
 * The organization connection of each server (all, or one), on the account model (07.40 D-05, D-06): the server's
 * primary company account, which is the organization-custody row with AAD form 3 (the admin's sign-in, migrated from
 * the earlier per-server organization account with its id), else the oldest organization-custody account whose audience is the whole
 * company. A team or named-people account is never the organization connection, so adding one changes nothing here.
 * Tenant RLS scopes it to this organization; a pending row (no credential yet) is never shown.
 */
async function primaryOrgAccounts(tx: Tx, serverId?: string): Promise<Map<string, PrimaryOrgAccount>> {
  const rows = await tx
    .select({ a: connectorAccounts, connectedByName: orgMembers.displayName })
    .from(connectorAccounts)
    .leftJoin(
      orgMembers,
      and(
        eq(orgMembers.organizationId, connectorAccounts.organizationId),
        eq(orgMembers.userId, connectorAccounts.createdBy),
      ),
    )
    .where(
      and(
        eq(connectorAccounts.custody, "org"),
        inArray(connectorAccounts.method, ["oauth", "client_credentials"]),
        inArray(connectorAccounts.status, ["connected", "needs_reconnect"]),
        sql`(${connectorAccounts.aadForm} = 3 or ${connectorAccounts.audienceKind} = 'company')`,
        serverId ? eq(connectorAccounts.serverId, serverId) : undefined,
      ),
    )
    .orderBy(
      asc(connectorAccounts.serverId),
      desc(sql`${connectorAccounts.aadForm} = 3`),
      asc(connectorAccounts.createdAt),
      asc(connectorAccounts.id),
    );
  const out = new Map<string, PrimaryOrgAccount>();
  for (const { a, connectedByName } of rows) {
    if (out.has(a.serverId)) continue;
    if ((a.method !== "oauth" && a.method !== "client_credentials") || a.status === "pending") continue;
    out.set(a.serverId, { ...a, method: a.method, status: a.status, connectedByName });
  }
  return out;
}

/**
 * The organization's connection per server (all, or one), as the `mcp.manage` DTO shows it (D-06, D-11): the state,
 * the account label, the client-credential identifiers and who connected it, by name from the organization's members.
 * Never the sealed bundle or its id: only whether one is stored. Read from the server's primary company account
 * (`primaryOrgAccounts`), with the same fields as before the account model (07.40 D-06).
 */
async function orgConnectionsOf(tx: Tx, serverId?: string): Promise<Map<string, OrgConnection>> {
  const out = new Map<string, OrgConnection>();
  for (const [id, c] of await primaryOrgAccounts(tx, serverId)) {
    const cc = c.method === "client_credentials";
    out.set(id, {
      method: c.method,
      status: c.status,
      accountLabel: c.accountLabel,
      clientId: cc ? c.clientId : null,
      tokenEndpoint: cc ? c.tokenEndpoint : null,
      scopes: [...c.scopes],
      // The admin who connected it, while they are still a member of the organization.
      connectedBy:
        c.createdBy && c.connectedByName !== null ? { id: c.createdBy, name: c.connectedByName } : null,
      connectedAt: iso(c.connectedAt),
      lastUsedAt: iso(c.lastUsedAt),
      reconnectReason: c.status === "needs_reconnect" ? reconnectReasonOfCode(c.lastError) : null,
      hasSecret: c.secretId !== null,
    });
  }
  return out;
}

/** Read options: `oauthAvailable` (from `OCW_PUBLIC_API_URL`) turns a sign-in connector's status into `https_required`. */
export interface McpReadOptions {
  oauthAvailable?: boolean;
}

/** The instance's view for the DTOs (D-07 item 4: member sign-in needs HTTPS or localhost). */
export function mcpReadOptions(core: Core): McpReadOptions {
  return { oauthAvailable: connectorOAuthUrls(core.env.OCW_PUBLIC_API_URL).oauthAvailable };
}

function oauthStatusOf(row: ServerRow, opts: McpReadOptions): ConnectorOAuthStatus | null {
  if (!usesOAuthSignIn(row.authMode)) return null;
  if (opts.oauthAvailable === false) return "https_required";
  return row.oauthStatus ?? "ready";
}

function toDto(row: ServerRow, extras: DtoExtras, opts: McpReadOptions): McpServer {
  return {
    audience: extras.audiences.get(row.id) ?? { kind: "everyone" },
    accountChoice: row.accountChoice,
    id: row.id,
    name: row.name,
    safeName: row.safeName,
    transport: row.transport,
    url: row.url,
    sandboxServer: row.sandboxServer,
    // Names only: never the secret id or value.
    headers: row.headers.map((h) => ({ name: h.name, hasValue: true as const })),
    orgEnabled: row.orgEnabled,
    personalAllowed: row.personalAllowed,
    trustedChaining: row.trustedChaining,
    status: row.status,
    statusDetail: row.statusDetail,
    probedAt: row.probedAt ? new Date(row.probedAt).toISOString() : null,
    tools: extras.tools
      .filter((t) => t.serverId === row.id)
      .sort((a, b) => a.openclawName.localeCompare(b.openclawName))
      .map((t) => ({
        name: t.name,
        openclawName: t.openclawName,
        title: t.title,
        description: t.description,
        readOnly: t.readOnly,
        destructive: t.destructive,
        // Only once the API-side probe recorded one (a cell-probed tool has none, and its DTO stays as before).
        ...(t.inputSchema ? { inputSchema: t.inputSchema as Record<string, unknown> } : {}),
      })),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
    authMode: row.authMode,
    memberHeaderName: row.authMode === "per_member_secret" ? row.memberHeaderName : null,
    memberHeaderPrefix: row.authMode === "per_member_secret" ? row.memberHeaderPrefix : null,
    oauthScopes: takesScopes(row.authMode) ? (row.oauthScopes ?? null) : null,
    oauthStatus: oauthStatusOf(row, opts),
    oauthUseCimd: row.oauthUseCimd,
    // The client secret is never returned: only whether one is stored.
    oauthClients: extras.clients
      .filter((c) => c.serverId === row.id)
      .sort((a, b) => a.issuer.localeCompare(b.issuer))
      .map((c) => ({
        issuer: c.issuer,
        clientId: c.clientId,
        hasSecret: c.clientSecretId !== null,
        method: c.method,
      })),
    memberConnections:
      isPerMemberMode(row.authMode) || isProviderHostedMode(row.authMode)
        ? (extras.connections.get(row.id) ?? 0)
        : 0,
    orgConnection: isOrgCredentialMode(row.authMode) ? (extras.orgConnections.get(row.id) ?? null) : null,
    authFailure: row.authFailure ?? null,
  };
}

/**
 * The server of the tx's organization (RLS), or 404. `lock` takes the row (`for update`): an edit or a delete holds it
 * while it reads the connections it may destroy, so an organization connect holding the same row (07.14-07) has either
 * committed and is seen, or waits until this transaction ends (07.14-09).
 */
async function findServer(tx: Tx, id: string, lock = false): Promise<ServerRow> {
  const q = tx.select().from(mcpServers).where(eq(mcpServers.id, id));
  const [row] = lock ? await q.for("update") : await q;
  if (!row) throw notFound("MCP server not found", "mcp_server_not_found");
  return row;
}

const toolsOf = (tx: Tx, serverId: string) =>
  tx.select().from(mcpServerTools).where(eq(mcpServerTools.serverId, serverId));

/**
 * Member connections per server, one grouped count (UI-SPEC R4). A connection is its owner's alone under RLS (WINDOWS
 * #170), so the admin's count goes through the `mcp.manage` path: `app.connector_connection_counts`, a SECURITY
 * DEFINER function scoped to the tenant transaction's organization that returns numbers only (WINDOWS #186).
 */
async function connectionCounts(tx: Tx, serverId?: string): Promise<Map<string, number>> {
  const res = await tx.execute(
    sql`select server_id, connections from app.connector_connection_counts(${serverId ?? null}::uuid)`,
  );
  const rows = res.rows as Array<{ server_id: string; connections: number }>;
  return new Map(rows.map((r) => [r.server_id, Number(r.connections)]));
}

export async function listMcpServers(tx: Tx, opts: McpReadOptions = {}): Promise<McpServer[]> {
  const rows = await tx.select().from(mcpServers).orderBy(asc(mcpServers.name), asc(mcpServers.createdAt));
  const tools = await tx.select().from(mcpServerTools);
  const clients = await tx.select().from(connectorOAuthClients);
  const connections = await connectionCounts(tx);
  const orgConnections = await orgConnectionsOf(tx);
  const audiences = await serverAudiences(tx);
  return rows.map((r) => toDto(r, { tools, clients, connections, orgConnections, audiences }, opts));
}

/** 404 `mcp_server_not_found` when absent, including another tenant's server (RLS). */
export async function getMcpServer(tx: Tx, id: string, opts: McpReadOptions = {}): Promise<McpServer> {
  const row = await findServer(tx, id);
  const clients = await tx.select().from(connectorOAuthClients).where(eq(connectorOAuthClients.serverId, id));
  return toDto(
    row,
    {
      audiences: await serverAudiences(tx, id),
      tools: await toolsOf(tx, id),
      clients,
      connections: await connectionCounts(tx, id),
      orgConnections: await orgConnectionsOf(tx, id),
    },
    opts,
  );
}

/** The OAuth clients registered for a server, per issuer (07.4-10 picks one; the secret stays a reference). */
export async function oauthClientsOf(
  tx: Tx,
  serverId: string,
): Promise<
  Array<{
    issuer: string;
    clientId: string;
    clientSecretId: string | null;
    method: ConnectorOAuthClientMethod;
  }>
> {
  const rows = await tx
    .select()
    .from(connectorOAuthClients)
    .where(eq(connectorOAuthClients.serverId, serverId))
    .orderBy(asc(connectorOAuthClients.issuer));
  return rows.map((r) => ({
    issuer: r.issuer,
    clientId: r.clientId,
    clientSecretId: r.clientSecretId,
    method: r.method,
  }));
}

/** Records whether members can start a sign-in (07.4-10: `needs_client` after a discovery without a usable client). */
export async function setOAuthStatus(
  tx: Tx,
  serverId: string,
  status: ConnectorOAuthStatus | null,
): Promise<void> {
  await tx
    .update(mcpServers)
    .set({ oauthStatus: status, updatedAt: new Date().toISOString() })
    .where(eq(mcpServers.id, serverId));
}

/**
 * Records the step where the organization's sign-in last failed (07.14 D-10), or clears it (null) once a sign-in or a
 * grant succeeds. A closed code only (the column's check), never provider text.
 */
export async function setAuthFailure(
  tx: Tx,
  serverId: string,
  code: ConnectorAuthFailure | null,
): Promise<void> {
  await tx
    .update(mcpServers)
    .set({ authFailure: code, updatedAt: new Date().toISOString() })
    .where(eq(mcpServers.id, serverId));
}

export function sandboxInfo(core: Core): { available: boolean; servers: string[] } {
  const available = core.env.OCW_MCP_SANDBOX_URL !== null && core.env.OCW_MCP_SANDBOX_URL !== undefined;
  return { available, servers: available ? [...core.env.OCW_MCP_SANDBOX_SERVERS] : [] };
}

// ---------------------------------------------------------------- validation

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function assertUrl(url: string | undefined): string {
  if (!url) throw badRequest("A URL is required for this transport", "url_required");
  const check = checkMcpUrl(url);
  if (!check.ok) throw badRequest(check.reason, "invalid_url");
  return url;
}

function assertSandboxServer(core: Core, server: string | undefined): string {
  const sandbox = sandboxInfo(core);
  if (!sandbox.available) {
    throw conflict("The stdio sandbox is not configured on this installation", "sandbox_unavailable");
  }
  if (!server || !sandbox.servers.includes(server)) {
    throw badRequest("Pick one of the sandbox's vetted servers", "unknown_sandbox_server");
  }
  return server;
}

/**
 * Resolves a header list against the stored one: `value` → a new secret, `keep` → the stored secret of that
 * name. Returns the new stored list and the secret ids that are no longer referenced.
 */
async function resolveHeaders(
  core: Core,
  tx: Tx,
  safeName: string,
  input: readonly McpHeaderInput[],
  current: readonly StoredHeader[],
): Promise<{ headers: StoredHeader[]; orphaned: string[]; changed: boolean }> {
  const seen = new Set<string>();
  for (const h of input) {
    const lower = h.name.toLowerCase();
    if (RESERVED_HEADERS.has(lower))
      throw badRequest(`The header ${h.name} cannot be set`, "reserved_header");
    if (seen.has(lower)) throw badRequest(`The header ${h.name} is listed twice`, "duplicate_header");
    seen.add(lower);
    if (h.value !== undefined && h.keep) {
      throw badRequest(`Send either a new value or keep for ${h.name}`, "header_value_required");
    }
    if (h.value !== undefined && !HEADER_VALUE_RE.test(h.value)) {
      throw badRequest(
        `The value of ${h.name} contains characters a header cannot carry`,
        "invalid_header_value",
      );
    }
    if (h.value === undefined && !(h.keep && current.some((c) => c.name.toLowerCase() === lower))) {
      throw badRequest(`A value is required for ${h.name}`, "header_value_required");
    }
  }
  const headers: StoredHeader[] = [];
  let changed = input.length !== current.length;
  for (const h of input) {
    if (h.value === undefined) {
      const stored = current.find((c) => c.name.toLowerCase() === h.name.toLowerCase()) as StoredHeader;
      headers.push({ name: h.name, secretId: stored.secretId });
      if (stored.name !== h.name) changed = true;
      continue;
    }
    const secretId = await core.secrets.put(tx, {
      name: `MCP ${safeName} ${h.name}`,
      kind: "mcp_credential",
      value: h.value,
    });
    headers.push({ name: h.name, secretId });
    changed = true;
  }
  const kept = new Set(headers.map((h) => h.secretId));
  const orphaned = current.map((c) => c.secretId).filter((id) => !kept.has(id));
  if (orphaned.length > 0) changed = true;
  return { headers, orphaned, changed };
}

// ---------------------------------------------------------------- connector auth modes (07.4, D-01)

/** The API calls the proxied modes (member and organization accounts); the stdio sandbox is reachable only by the cell. */
const STDIO_PROXIED =
  "Member and organization accounts need a remote server (streamable HTTP or SSE), not the stdio sandbox";
const HEADERS_PROXIED = "Only an organization-headers server takes organization headers";

/**
 * The header a member's key is sent in. The contract checks only its shape (`mcp.ts` cannot import keychain's rule:
 * import cycle), so the forbidden-injection rule and the transport's reserved headers are enforced here.
 */
function assertMemberHeader(name: string | null | undefined): string {
  if (!name) throw badRequest("Name the header each member's key is sent in", "member_header_required");
  if (!isAllowedInjectionHeader(name) || RESERVED_HEADERS.has(name.toLowerCase())) {
    throw badRequest(`The header ${name} cannot carry a member's key`, "member_header_forbidden");
  }
  return name;
}

/** RFC 6749 scope-token: visible ASCII except space, `"` and `\`. Duplicates collapse, order kept. */
const SCOPE_TOKEN_RE = /^[\x21\x23-\x5b\x5d-\x7e]+$/;

function normalizeScopes(scopes: readonly string[] | null | undefined): string[] | null {
  if (!scopes || scopes.length === 0) return null;
  const out: string[] = [];
  for (const raw of scopes) {
    const s = raw.trim();
    if (!SCOPE_TOKEN_RE.test(s))
      throw badRequest(`"${s.slice(0, 40)}" is not a valid scope`, "invalid_scope");
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

const sameList = (a: readonly string[] | null, b: readonly string[] | null) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Deletes a server's OAuth client rows (all, or one method) and their sealed client secrets. Returns how many. */
async function removeOAuthClients(
  core: Core,
  tx: Tx,
  serverId: string,
  method?: ConnectorOAuthClientMethod,
): Promise<number> {
  const removed = await tx
    .delete(connectorOAuthClients)
    .where(
      and(
        eq(connectorOAuthClients.serverId, serverId),
        method ? eq(connectorOAuthClients.method, method) : undefined,
      ),
    )
    .returning({ secretId: connectorOAuthClients.clientSecretId });
  for (const r of removed) if (r.secretId) await core.secrets.remove(tx, r.secretId);
  return removed.length;
}

/**
 * The admin's pre-registered client (one per server, keyed by issuer): it replaces the previous pre-registered client
 * and any discovered client of the same issuer. The secret is sealed (`mcp_credential`) and never returned.
 */
async function putPreRegisteredClient(
  core: Core,
  tx: Tx,
  server: { id: string; safeName: string },
  input: ConnectorOAuthClientInput,
): Promise<void> {
  await removeOAuthClients(core, tx, server.id, "pre_registered");
  const sameIssuer = await tx
    .delete(connectorOAuthClients)
    .where(and(eq(connectorOAuthClients.serverId, server.id), eq(connectorOAuthClients.issuer, input.issuer)))
    .returning({ secretId: connectorOAuthClients.clientSecretId });
  for (const r of sameIssuer) if (r.secretId) await core.secrets.remove(tx, r.secretId);
  const clientSecretId = input.clientSecret
    ? await core.secrets.put(tx, {
        name: `MCP ${server.safeName} OAuth client`,
        kind: "mcp_credential",
        value: input.clientSecret,
      })
    : null;
  await tx.insert(connectorOAuthClients).values({
    organizationId: tenantOf(tx).organizationId,
    serverId: server.id,
    issuer: input.issuer,
    clientId: input.clientId,
    clientSecretId,
    method: "pre_registered",
  });
}

/** Why the registry destroyed stored credentials (audited): a mode switch, a URL change (07.14 CR-01) or a delete. */
type ClearReason = "mode_changed" | "url_changed" | "server_deleted";

/** 409 `connections_exist` with the count, so the admin confirms before members are disconnected (D-01, R4). */
function connectionsExist(count: number, what: string): HttpError {
  return new HttpError(
    409,
    "connections_exist",
    `${count} ${count === 1 ? "member is" : "members are"} connected. Confirm to ${what} and disconnect them.`,
    { count },
  );
}

/**
 * Deletes every bot's fixed account of a server and its sealed credential (07.26 D-45), in the caller's transaction:
 * the accounts through `clearAccounts` (custody `bot`, the caller's organization only), each returned secret removed
 * with them, one `connector.bot_account_disconnected { agentId, serverId }` per account. Tokens are destroyed locally,
 * never revoked (no egress inside a transaction; mcp does not depend on the connectors module).
 */
async function clearBotConnections(core: Core, tx: Tx, serverId: string): Promise<void> {
  // The server row is already held; the accounts next, as every store and refresh takes them.
  const bots = await tx
    .select({ id: connectorAccounts.id, agentId: connectorAccounts.agentId })
    .from(connectorAccounts)
    .where(and(eq(connectorAccounts.serverId, serverId), eq(connectorAccounts.custody, "bot")))
    .for("update");
  for (const secretId of await clearAccounts(tx, { serverId, agentId: null, custodies: ["bot"] })) {
    await core.secrets.remove(tx, secretId);
  }
  for (const bot of bots) {
    await core.audit.record(tx, {
      action: "connector.bot_account_disconnected",
      resourceType: "connector_bot_connection",
      resourceId: bot.id,
      metadata: { agentId: bot.agentId, serverId },
    });
  }
}

/**
 * Deletes every member's own account of a server and its sealed credential (custody `member`, through `clearAccounts`,
 * past the owner-only policy on this `mcp.manage` path, WINDOWS #186), in the caller's transaction, and audits how many
 * members were connected (the count the confirmation named); then every bot's fixed account of the server and its secret
 * (07.26 D-45, `clearBotConnections`). Tokens are destroyed locally; nothing is revoked at the provider (mcp does not
 * depend on the connectors module; a member's own disconnect revokes there).
 */
async function clearConnections(core: Core, tx: Tx, serverId: string, reason: ClearReason): Promise<number> {
  const members = (await connectionCounts(tx, serverId)).get(serverId) ?? 0;
  for (const secretId of await clearAccounts(tx, { serverId, agentId: null, custodies: ["member"] })) {
    await core.secrets.remove(tx, secretId);
  }
  if (members > 0) {
    await core.audit.record(tx, {
      action: "connector.connections_cleared",
      resourceType: "mcp_server",
      resourceId: serverId,
      metadata: { serverId, count: members, reason },
    });
  }
  await clearBotConnections(core, tx, serverId);
  return members;
}

/**
 * 409 `org_connection_exists` with the method, so the admin confirms before the organization's account goes (D-08);
 * with `shared`, how many organization-held shared accounts (team, named people or company) go too (07.40 review MD-04).
 * Without an organization connection shown, the same confirmation names the shared accounts alone.
 */
function orgConnectionExists(method: OrgConnectionMethod | null, what: string, shared = 0): HttpError {
  const message =
    method !== null
      ? `The organization's account is connected. Confirm to ${what} and disconnect it.`
      : `${shared === 1 ? "A shared account is" : `${shared} shared accounts are`} connected. Confirm to ${what} and disconnect ${shared === 1 ? "it" : "them"}.`;
  return new HttpError(409, "org_connection_exists", message, {
    ...(method !== null ? { method } : {}),
    ...(shared > 0 ? { shared } : {}),
  });
}

/**
 * The organization-custody accounts of a server a credential change would remove (07.40-17): every one on a URL change
 * or a delete; on a mode switch the organization's own (AAD form 3) and each shared one whose method the new mode no
 * longer takes (`keep`). Oldest first; locked when asked (the caller holds the server row).
 */
async function orgAccountsGone(
  tx: Tx,
  serverId: string,
  reason: ClearReason,
  keep: ConnectorAccountMethod | null,
  lock = false,
) {
  const q = tx
    .select({
      id: connectorAccounts.id,
      aadForm: connectorAccounts.aadForm,
      method: connectorAccounts.method,
      audienceKind: connectorAccounts.audienceKind,
      secretId: connectorAccounts.secretId,
    })
    .from(connectorAccounts)
    .where(and(eq(connectorAccounts.serverId, serverId), eq(connectorAccounts.custody, "org")))
    .orderBy(asc(connectorAccounts.createdAt), asc(connectorAccounts.id));
  const rows = lock ? await q.for("update") : await q;
  const gone = rows.filter(
    (r) =>
      reason !== "mode_changed" ||
      r.aadForm === CONNECTOR_ACCOUNT_AAD_FORMS.orgLegacy ||
      keep === null ||
      r.method !== keep,
  );
  return { rows, gone };
}

/**
 * 07.40 review MD-04 (W-1): the confirmation a credential change or a delete asks before it clears organization-held
 * accounts. The organization connection Settings shows (07.14 PD-05: the primary company account, 07.40 D-06) answers
 * with its method as before; shared accounts (any other
 * organization-custody account the change removes) are counted in `shared`, and alone they ask the same 409.
 */
async function confirmOrgAccountsGone(
  tx: Tx,
  serverId: string,
  p: { reason: ClearReason; keep: ConnectorAccountMethod | null; shownMethod: boolean; what: string },
): Promise<void> {
  const primary = (await primaryOrgAccounts(tx, serverId)).get(serverId) ?? null;
  const { gone } = await orgAccountsGone(tx, serverId, p.reason, p.keep);
  const method = p.shownMethod && primary ? primary.method : null;
  const shared = gone.filter((r) => r.id !== primary?.id || method === null).length;
  if (method !== null || shared > 0) throw orgConnectionExists(method, p.what, shared);
}

/**
 * Deletes the accounts of a server (07.40 D-05, Pitfall 10) in the caller's organization, in the caller's transaction:
 * those of one server and/or one bot whose custody is listed, through `app.clear_connector_accounts` (SECURITY DEFINER:
 * every member's own accounts too, past the owner-only policy, only on these `mcp.manage` paths and bot deletion). Returns
 * the ids of their sealed secrets, which the caller removes. The connectors module's `clearAccounts` is the same call;
 * this module does not depend on that one.
 */
async function clearAccounts(
  tx: Tx,
  p: { serverId: string | null; agentId: string | null; custodies: readonly ConnectorAccountCustody[] },
): Promise<string[]> {
  if (p.serverId === null && p.agentId === null) throw new Error("clearAccounts needs a server or a bot");
  if (p.custodies.length === 0) throw new Error("clearAccounts needs a custody");
  const custodies = sql.join(
    [...new Set(p.custodies)].map((c) => sql`${c}`),
    sql`, `,
  );
  const res = await tx.execute(
    sql`select secret_id from app.clear_connector_accounts(${p.serverId}::uuid, ${p.agentId}::uuid, array[${custodies}]::text[])`,
  );
  return (res.rows as Array<{ secret_id: string | null }>).flatMap((r) => (r.secret_id ? [r.secret_id] : []));
}

/**
 * Deletes a server's organization-custody accounts and their sealed bundles in the caller's transaction (07.14 D-08,
 * PD-11; 07.40-17), as `clearConnections` does for members. A URL change or a delete takes every one of them (a token or
 * key belongs to the URL it was granted for, shared team accounts included); a mode switch takes the organization's own
 * account (AAD form 3, as before 07.40) and every shared account whose method the new mode no longer takes (`keep`, the
 * new mode's method), and keeps those it still takes. Each is audited with the reason: `connector.org_disconnected` for
 * the organization's own account, `connector.account_disconnected` for a shared one. Nothing is revoked at the provider
 * (`revoked: false`): only an admin's Disconnect in the connectors module revokes.
 */
async function clearOrgAccounts(
  core: Core,
  tx: Tx,
  serverId: string,
  reason: ClearReason,
  keep: ConnectorAccountMethod | null,
): Promise<void> {
  // The server row is already held (`findServer(tx, id, true)`); the accounts next, as every store and refresh takes them.
  const { rows, gone } = await orgAccountsGone(tx, serverId, reason, keep, true);
  if (gone.length === 0) return;
  const secretIds =
    gone.length === rows.length
      ? await clearAccounts(tx, { serverId, agentId: null, custodies: ["org"] })
      : (
          await tx
            .delete(connectorAccounts)
            .where(
              inArray(
                connectorAccounts.id,
                gone.map((r) => r.id),
              ),
            )
            .returning({ secretId: connectorAccounts.secretId })
        ).flatMap((r) => (r.secretId ? [r.secretId] : []));
  for (const secretId of secretIds) await core.secrets.remove(tx, secretId);
  for (const r of gone) {
    await core.audit.record(
      tx,
      r.aadForm === CONNECTOR_ACCOUNT_AAD_FORMS.orgLegacy
        ? {
            action: "connector.org_disconnected",
            resourceType: "connector_org_connection",
            resourceId: r.id,
            metadata: { serverId, method: r.method, revoked: false, reason },
          }
        : {
            action: "connector.account_disconnected",
            resourceType: "connector_account",
            resourceId: r.id,
            metadata: {
              serverId,
              accountId: r.id,
              audience: r.audienceKind,
              method: r.method,
              revoked: false,
              reason,
            },
          },
    );
  }
}

// ---------------------------------------------------------------- probe

/** Appends `mcp.probe` on `cell:<org>` and marks the server `probing`. Returns the probe id. */
export async function requestProbe(core: Core, tx: Tx, serverId: string): Promise<string> {
  const { organizationId } = tenantOf(tx);
  const probeId = randomUUID();
  const [stored] = await tx
    .select({ transport: mcpServers.transport })
    .from(mcpServers)
    .where(eq(mcpServers.id, serverId))
    .limit(1);
  if (isApiConnector(stored?.transport)) return probeId;
  await tx
    .update(mcpServers)
    .set({ status: "probing", statusDetail: null, updatedAt: new Date().toISOString() })
    .where(eq(mcpServers.id, serverId));
  await core.realtime.appendEvent(tx, cellTopic(organizationId), AgentChannelEventTypes.mcpProbe, {
    type: AgentChannelEventTypes.mcpProbe,
    organizationId,
    cellId: organizationId,
    probeId,
    serverId,
  });
  return probeId;
}

/** The id of the newest `mcp.probe` requested for a server (only its result counts). */
async function latestProbeId(tx: Tx, serverId: string): Promise<string | null> {
  const { organizationId } = tenantOf(tx);
  const [row] = await tx
    .select({ payload: streamEvents.payload })
    .from(streamEvents)
    .where(
      and(
        eq(streamEvents.streamId, cellTopic(organizationId)),
        eq(streamEvents.type, AgentChannelEventTypes.mcpProbe),
        sql`${streamEvents.payload}->>'serverId' = ${serverId}`,
      ),
    )
    .orderBy(desc(streamEvents.seq))
    .limit(1);
  const payload = row?.payload as { probeId?: unknown } | undefined;
  return typeof payload?.probeId === "string" ? payload.probeId : null;
}

/** Removes every header value (and its long parts, e.g. the token after `Bearer `) from cell-reported text. */
async function redactHeaderValues(core: Core, tx: Tx, row: ServerRow, text: string): Promise<string> {
  let out = text;
  for (const h of row.headers) {
    const value = await core.secrets.reveal(tx, h.secretId).catch(() => null);
    if (!value) continue;
    const parts = [value, ...value.split(/\s+/).filter((p) => p.length >= 6)].sort(
      (a, b) => b.length - a.length,
    );
    for (const p of parts) out = out.split(p).join("[redacted]");
  }
  return out;
}

/** A discovered tool, normalized: what the cell probe and the API-side probe (07.4-10) both record. */
export interface DiscoveredTool {
  name: string;
  title?: string | null;
  description?: string | null;
  readOnly: boolean;
  destructive: boolean;
  /** The tool's JSON input schema; dropped when over 16 KB serialized or not an object. */
  inputSchema?: object | null;
}

/**
 * Replaces a server's tool list with a probe's result (names computed here, never trusted from the reporter), drops
 * the grants of tools that disappeared, marks the server ready, audits `mcp.server.probed` and tells the cell.
 * Shared by `recordProbeResult` (cell probe, org secret) and the API-side probe of per-member connectors (07.4-10).
 */
export async function replaceServerTools(
  core: Core,
  tx: Tx,
  serverId: string,
  discovered: readonly DiscoveredTool[],
): Promise<{ toolCount: number; removedTools: string[] }> {
  const row = await findServer(tx, serverId);
  const { organizationId } = tenantOf(tx);
  const now = new Date().toISOString();
  const seen = new Set<string>();
  const tools = discovered.filter((t) => !seen.has(t.name) && seen.add(t.name));
  const names = openclawToolNames(
    row.safeName,
    tools.map((t) => t.name),
  );
  const before = await toolsOf(tx, row.id);
  // 07.41 review MD-05: a public-list server a member installed (`registry_name`) was reviewed by nobody, so its own
  // annotations are not believed: every tool is stored as neither read-only nor safe, which keeps the per-tool approval
  // defaults and the outside-content write gates on it. Its own words are not kept either: no title or description, and
  // an input schema reduced to an allowlist of structure (`structuralInputSchema`), so nothing it wrote reaches a model
  // or a page.
  const unreviewed = row.registryName !== null;
  await tx.delete(mcpServerTools).where(eq(mcpServerTools.serverId, row.id));
  // Keep one atomic replacement while bounding SQL parameters per insert.
  for (let start = 0; start < tools.length; start += 1000) {
    await tx.insert(mcpServerTools).values(
      tools.slice(start, start + 1000).map((t, i) => ({
        organizationId,
        serverId: row.id,
        name: t.name,
        openclawName: names[start + i] as string,
        title: unreviewed ? null : (t.title ?? null),
        description: unreviewed ? null : (t.description ?? null),
        readOnly: unreviewed ? false : t.readOnly,
        destructive: unreviewed ? true : t.destructive,
        inputSchema: boundedSchema(
          unreviewed && t.inputSchema ? structuralInputSchema(t.inputSchema) : t.inputSchema,
        ),
      })),
    );
  }
  const current = new Set(names);
  const removedTools = before.map((t) => t.openclawName).filter((n) => !current.has(n));
  if (removedTools.length > 0) {
    await tx
      .delete(botToolGrants)
      .where(
        and(
          eq(botToolGrants.sourceKind, "mcp"),
          eq(botToolGrants.sourceId, row.id),
          sql`${botToolGrants.toolName} = any(${sql.param(removedTools)}::text[])`,
        ),
      );
  }
  await tx
    .update(mcpServers)
    .set({ status: "ready", statusDetail: null, probedAt: now, updatedAt: now })
    .where(eq(mcpServers.id, row.id));
  await core.audit.record(tx, {
    action: "mcp.server.probed",
    resourceType: "mcp_server",
    resourceId: row.id,
    actorKind: "system",
    metadata: {
      ok: true,
      toolCount: tools.length,
      ...(removedTools.length > 0 ? { removedTools: [...removedTools].sort() } : {}),
    },
  });
  await notifyCellConfig(core, tx, "tools.updated", null);
  return { toolCount: tools.length, removedTools: removedTools.sort() };
}

function boundedSchema(schema: object | null | undefined): Record<string, unknown> | null {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return null;
  return jsonBytes(schema) <= MCP_INPUT_SCHEMA_MAX_BYTES ? (schema as Record<string, unknown>) : null;
}

/**
 * Records the cell's probe report (03.1-10 wires the Agent Channel route). A report for anything but the
 * newest probe of the server is ignored (`applied: false`), and so is one for a per-member connector, which the
 * cell never probes. Success replaces the tool list (`replaceServerTools`); failure keeps the tools and stores a
 * redacted, length-capped reason.
 */
export async function recordProbeResult(
  core: Core,
  tx: Tx,
  r: AgentChannelMcpProbeResult,
): Promise<{ applied: boolean }> {
  const row = await findServer(tx, r.serverId);
  if (!rendersInCell(row.authMode)) return { applied: false };
  if ((await latestProbeId(tx, row.id)) !== r.probeId) return { applied: false };

  if (r.ok) {
    await replaceServerTools(
      core,
      tx,
      row.id,
      (r.tools ?? []).map((t) => ({
        name: t.name,
        title: t.title ?? null,
        description: t.description ?? null,
        // Only an explicit hint counts: unknown = not read-only, i.e. side-effecting (T-03.1-09-04).
        readOnly: t.annotations?.readOnlyHint === true,
        destructive: t.annotations?.destructiveHint === true,
      })),
    );
    return { applied: true };
  }

  const now = new Date().toISOString();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips control characters from cell-reported text
  const raw = (r.error ?? "The probe failed").replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  const detail = (await redactHeaderValues(core, tx, row, raw)).slice(0, 300) || "The probe failed";
  await tx
    .update(mcpServers)
    .set({ status: "error", statusDetail: detail, probedAt: now, updatedAt: now })
    .where(eq(mcpServers.id, row.id));
  await core.audit.record(tx, {
    action: "mcp.server.probed",
    resourceType: "mcp_server",
    resourceId: row.id,
    actorKind: "system",
    metadata: { ok: false, toolCount: 0 },
  });
  await notifyCellConfig(core, tx, "tools.updated", null);
  return { applied: true };
}

// ---------------------------------------------------------------- create / update / delete

export async function createMcpServer(
  core: Core,
  tx: Tx,
  input: CreateMcpServerRequest,
  checked?: Awaited<ReturnType<typeof probeInventory>>,
  /** 07.41-15 review: `member` only for a member's own install through `ocw_connect` (`installForAsker`). */
  /** 07.41-15 review (D, J): who decided the server exists, and the public-list row a member installed it from. */
  origin: { installOrigin: "admin" | "member"; registryName?: string | null } = { installOrigin: "admin" },
): Promise<McpServer> {
  const ctx = tenantOf(tx);
  const mode = input.authMode;
  if (isProviderHostedMode(mode))
    throw badRequest("Advanced services are managed from Connections", "provider_managed");
  if (isInventoryMode(mode)) {
    if (!checked || checked.url !== validateInventoryInstall(core, input)) throw inventoryError();
  } else if (checked) throw inventoryError();
  // Member and organization accounts are called by the API (the connectors proxy), never rendered in the cell.
  const proxied = usesConnectorProxy(mode);
  const signIn = usesOAuthSignIn(mode);
  let url: string | null = null;
  let sandboxServer: string | null = null;
  if (isSandboxedStdio(input.transport)) {
    if (proxied) throw badRequest(STDIO_PROXIED, "per_member_needs_remote");
    if (input.url) throw badRequest("A sandboxed server has no URL", "url_not_allowed");
    sandboxServer = assertSandboxServer(core, input.sandboxServer);
  } else {
    if (input.sandboxServer) {
      throw badRequest("Only sandboxed stdio servers name a sandbox server", "sandbox_server_not_allowed");
    }
    url = assertUrl(input.url);
  }
  // The contract refuses these; checked again so no caller of the service can mix the modes.
  if (proxied && input.headers.length > 0) throw badRequest(HEADERS_PROXIED, "headers_not_allowed");
  const memberHeaderName = mode === "per_member_secret" ? assertMemberHeader(input.memberHeaderName) : null;
  const memberHeaderPrefix = mode === "per_member_secret" ? input.memberHeaderPrefix || null : null;
  if (!signIn && (input.oauthClient || input.oauthUseCimd === false)) {
    throw badRequest("Only a sign-in connector takes an OAuth client", "oauth_not_allowed");
  }
  if (!takesScopes(mode) && input.oauthScopes && input.oauthScopes.length > 0) {
    throw badRequest("Only sign-in and client-credential connectors take scopes", "oauth_not_allowed");
  }
  const oauthScopes = takesScopes(mode) ? normalizeScopes(input.oauthScopes) : null;

  const id = randomUUID();
  const taken = new Set((await tx.select({ s: mcpServers.safeName }).from(mcpServers)).map((r) => r.s));
  const safeName = safeServerName(id, taken);
  const { headers } = await resolveHeaders(core, tx, safeName, input.headers, []);

  const [row] = await tx
    .insert(mcpServers)
    .values({
      id,
      organizationId: ctx.organizationId,
      name: input.name,
      safeName,
      installOrigin: origin.installOrigin,
      registryName: origin.registryName ?? null,
      transport: input.transport,
      url,
      sandboxServer,
      headers,
      orgEnabled: input.orgEnabled,
      personalAllowed: input.personalAllowed,
      accountChoice: input.accountChoice ?? "default",
      trustedChaining: input.trustedChaining,
      // The cell never probes a proxied connector: it waits for the first member (07.4-10's API-side probe) or for
      // the organization's connection (07.14: probed with that token).
      status: !proxied && input.orgEnabled ? "probing" : "pending",
      createdBy: ctx.userId ?? null,
      authMode: mode,
      memberHeaderName,
      memberHeaderPrefix,
      oauthScopes,
      oauthStatus: signIn ? "ready" : null,
      oauthUseCimd: signIn ? (input.oauthUseCimd ?? true) : true,
    })
    .returning();
  if (!row) throw new Error("mcp server insert failed");
  if (signIn && input.oauthClient) {
    await putPreRegisteredClient(core, tx, row, input.oauthClient);
  }

  await core.audit.record(tx, {
    action: "mcp.server.created",
    resourceType: "mcp_server",
    resourceId: row.id,
    metadata: {
      name: row.name,
      safeName,
      transport: row.transport,
      host: hostOf(url),
      sandboxServer,
      headerNames: headers.map((h) => h.name),
      orgEnabled: row.orgEnabled,
      personalAllowed: row.personalAllowed,
      trustedChaining: row.trustedChaining,
      // Never a client secret, key or token: the mode, the member header name and whether a client was entered.
      authMode: mode,
      ...(memberHeaderName ? { memberHeaderName } : {}),
      ...(signIn ? { preRegisteredClient: Boolean(input.oauthClient) } : {}),
      ...(signIn && input.oauthUseCimd === false ? { oauthUseCimd: false } : {}),
    },
  });
  if (row.orgEnabled && rendersInCell(mode)) {
    // The cell refetches `/cell` (connection details), then discovers the tools.
    await notifyCellConfig(core, tx, "tools.updated", null);
    await requestProbe(core, tx, row.id);
  }
  if (input.audience) await setServerAudience(core, tx, row.id, input.audience);
  if (checked) await replaceServerTools(core, tx, row.id, [checked.tool]);
  return getMcpServer(tx, row.id, mcpReadOptions(core));
}

/**
 * Edits a server; each field is checked against the resulting mode and the stored transport. A credential change that
 * would orphan credentials answers 409 until `UpdateMcpServerRequest.clearConnections` confirms it: `connections_exist`
 * (with the count) for a member mode, `org_connection_exists` (with the method) for an organization mode while its
 * connection is stored (07.14 PD-11). A credential change is a mode switch, or a new URL on a proxied server (07.14
 * review CR-01: a token or key belongs to the URL it was granted for, so the new URL never receives it). Confirmed,
 * they are destroyed in this transaction, never revoked.
 */
export async function updateMcpServer(
  core: Core,
  tx: Tx,
  id: string,
  input: UpdateMcpServerRequest & { transport?: ServerRow["transport"] | undefined },
  /**
   * 07.41 review HI-03: who decided an audience change. `admin` (every Settings route, an admin's connect): a member's
   * install it re-scopes becomes an admin's decision (`install_origin = 'admin'`), which the catalog rules honour as a
   * restriction. `creator`: only `widenServerAudience`, for the creator's own install opened to the teams they lead; it
   * stays a member's install, so it restricts nobody outside those teams.
   */
  opts: { decidedBy: "admin" | "creator" } = { decidedBy: "admin" },
): Promise<McpServer> {
  const row = await findServer(tx, id, true);
  if (
    isApiConnector(row.transport) &&
    Object.keys(input).some(
      (k) =>
        ![
          "oauthClient",
          "name",
          "orgEnabled",
          "audience",
          "accountChoice",
          "personalAllowed",
          "clearConnections",
        ].includes(k),
    )
  )
    throw conflict("Change the API definition instead", "api_connector_managed");
  if (isApiConnector(row.transport) && input.oauthClient) {
    const [latest] = await tx
      .select({ definition: apiConnectorVersions.definition })
      .from(apiConnectorVersions)
      .where(eq(apiConnectorVersions.serverId, id))
      .orderBy(desc(apiConnectorVersions.seq))
      .limit(1);
    const def = ApiConnectorDefinition.safeParse(latest?.definition);
    const auth = def.data?.auth;
    if (
      auth?.kind !== "oauth_company_app" ||
      auth.flow !== "authorization_code" ||
      new URL(auth.tokenUrl).origin !== input.oauthClient.issuer
    )
      throw badRequest("The issuer must match the API sign-in provider", "issuer_changed");
  }
  if (input.transport !== undefined && input.transport !== row.transport)
    throw conflict("Transport cannot change", "transport_fixed");
  const from = row.authMode;
  const to = input.authMode ?? from;
  const modeChanged = to !== from;
  if (
    (isProviderHostedMode(from) || isProviderHostedMode(to)) &&
    (modeChanged || (input.url !== undefined && input.url !== row.url))
  ) {
    throw badRequest("Advanced services are managed from Connections", "provider_managed");
  }
  if (
    (isInventoryMode(from) || isInventoryMode(to)) &&
    (modeChanged ||
      (input.url !== undefined && input.url !== row.url) ||
      input.trustedChaining ||
      input.accountChoice === "ask" ||
      input.memberHeaderPrefix ||
      input.oauthScopes?.length)
  )
    throw inventoryError();
  // Member and organization accounts are proxied by the API: no stdio sandbox, no organization headers.
  const proxied = usesConnectorProxy(to);
  const signIn = usesOAuthSignIn(to);

  // ---- the resulting mode's rules, against the stored server (the contract only sees the body)
  if (proxied && isSandboxedStdio(row.transport)) throw badRequest(STDIO_PROXIED, "per_member_needs_remote");
  if (proxied && input.headers !== undefined && input.headers.length > 0) {
    throw badRequest(HEADERS_PROXIED, "headers_not_allowed");
  }
  if (to !== "per_member_secret" && typeof input.memberHeaderName === "string") {
    throw badRequest("Only a member key connector takes a header", "member_header_not_allowed");
  }
  if (!signIn && (input.oauthClient || input.oauthUseCimd === false)) {
    throw badRequest("Only a sign-in connector takes an OAuth client", "oauth_not_allowed");
  }
  if (!takesScopes(to) && input.oauthScopes && input.oauthScopes.length > 0) {
    throw badRequest("Only sign-in and client-credential connectors take scopes", "oauth_not_allowed");
  }
  // A proxied server's credentials were granted for its URL: a new URL is a credential change (07.14 review CR-01).
  const urlChanged = input.url !== undefined && input.url !== row.url && !isSandboxedStdio(row.transport);
  const credentialChange = modeChanged || (urlChanged && usesConnectorProxy(from));
  const what = modeChanged ? "switch the mode" : "change the URL";
  const reason: ClearReason = modeChanged ? "mode_changed" : "url_changed";
  // Leaving a member mode, or moving its URL, orphans every member's credential: refuse until the admin confirms
  // (D-01, R4).
  const connectionCount =
    isPerMemberMode(from) && credentialChange ? ((await connectionCounts(tx, id)).get(id) ?? 0) : 0;
  if (connectionCount > 0 && input.clearConnections !== true) {
    throw connectionsExist(connectionCount, what);
  }
  // Leaving an organization mode (to any other mode, the other organization mode included), or moving its URL,
  // destroys the organization's account: the same confirmation (07.14 D-08, PD-11, CR-01).
  // 07.40 review MD-04 (W-1): the shared organization-held accounts the change clears ask the same confirmation.
  if (credentialChange && input.clearConnections !== true) {
    await confirmOrgAccountsGone(tx, id, {
      reason,
      keep: accountMethodForMode(to),
      shownMethod: isOrgCredentialMode(from),
      what,
    });
  }

  const patch: Partial<typeof mcpServers.$inferInsert> = {};
  const changed: string[] = [];
  if (input.audience && (await setServerAudience(core, tx, id, input.audience))) {
    changed.push("audience");
    if (row.installOrigin === "member" && opts.decidedBy === "admin") patch.installOrigin = "admin";
  }
  if (input.accountChoice !== undefined && row.accountChoice !== input.accountChoice) {
    patch.accountChoice = input.accountChoice;
    changed.push("accountChoice");
  }

  if (input.name !== undefined && input.name !== row.name) {
    patch.name = input.name;
    changed.push("name");
  }
  if (input.url !== undefined) {
    if (isSandboxedStdio(row.transport)) throw badRequest("A sandboxed server has no URL", "url_not_allowed");
    const url = assertUrl(input.url);
    if (url !== row.url) {
      patch.url = url;
      changed.push("url");
    }
  }
  if (input.sandboxServer !== undefined) {
    if (!isSandboxedStdio(row.transport)) {
      throw badRequest("Only sandboxed stdio servers name a sandbox server", "sandbox_server_not_allowed");
    }
    const server = assertSandboxServer(core, input.sandboxServer);
    if (server !== row.sandboxServer) {
      patch.sandboxServer = server;
      changed.push("sandboxServer");
    }
  }
  let orphaned: string[] = [];
  let headers = row.headers;
  if (proxied) {
    // A proxied connector keeps no organization headers: the stored headers go with the switch.
    if (row.headers.length > 0) {
      orphaned = row.headers.map((h) => h.secretId);
      headers = [];
      patch.headers = headers;
      changed.push("headers");
    }
  } else if (input.headers !== undefined) {
    const resolved = await resolveHeaders(core, tx, row.safeName, input.headers, row.headers);
    orphaned = resolved.orphaned;
    if (resolved.changed) {
      headers = resolved.headers;
      patch.headers = headers;
      changed.push("headers");
    }
  }
  for (const key of ["orgEnabled", "personalAllowed", "trustedChaining"] as const) {
    const value = input[key];
    if (value !== undefined && value !== row[key]) {
      patch[key] = value;
      changed.push(key);
    }
  }

  // ---- connector fields of the resulting mode; the other modes' fields are cleared
  if (modeChanged) {
    patch.authMode = to;
    changed.push("authMode");
  }
  if (to === "per_member_secret") {
    const name = assertMemberHeader(
      input.memberHeaderName === undefined ? row.memberHeaderName : input.memberHeaderName,
    );
    const prefix =
      input.memberHeaderPrefix === undefined
        ? modeChanged
          ? null
          : row.memberHeaderPrefix
        : input.memberHeaderPrefix || null;
    if (name !== row.memberHeaderName || prefix !== row.memberHeaderPrefix) {
      patch.memberHeaderName = name;
      patch.memberHeaderPrefix = prefix;
      changed.push("memberHeader");
    }
  } else if (row.memberHeaderName !== null || row.memberHeaderPrefix !== null) {
    patch.memberHeaderName = null;
    patch.memberHeaderPrefix = null;
  }
  if (takesScopes(to)) {
    if (input.oauthScopes !== undefined) {
      const scopes = normalizeScopes(input.oauthScopes);
      if (!sameList(scopes, row.oauthScopes)) {
        patch.oauthScopes = scopes;
        changed.push("oauthScopes");
      }
    }
  } else if (row.oauthScopes !== null) {
    patch.oauthScopes = null;
  }
  let clientChanged = false;
  // OAuth client registrations belong to the issuer, not to who signs in: kept between the two sign-in modes (D-14).
  if (signIn) {
    if (input.oauthClient === null) {
      clientChanged = (await removeOAuthClients(core, tx, id, "pre_registered")) > 0;
    } else if (input.oauthClient !== undefined) {
      await putPreRegisteredClient(core, tx, row, input.oauthClient);
      clientChanged = true;
    }
    if (clientChanged) changed.push("oauthClient");
    if (input.oauthUseCimd !== undefined && input.oauthUseCimd !== row.oauthUseCimd) {
      patch.oauthUseCimd = input.oauthUseCimd;
      changed.push("oauthUseCimd");
    }
    // A new mode starts ready; an admin's new client answers a `needs_client`.
    if (modeChanged || (clientChanged && row.oauthStatus === "needs_client")) patch.oauthStatus = "ready";
  } else if (usesOAuthSignIn(from)) {
    // Leaving both sign-in modes: the registrations go.
    await removeOAuthClients(core, tx, id);
    patch.oauthStatus = null;
    patch.oauthUseCimd = true;
  }

  if (changed.length === 0) return getMcpServer(tx, id, mcpReadOptions(core));

  const enabled = patch.orgEnabled ?? row.orgEnabled;
  const connectionChanged = changed.some(
    (k) => k === "url" || k === "sandboxServer" || k === "headers" || k === "authMode",
  );
  // Only an organization-headers server is probed by the cell; a proxied one waits for a member or the organization's
  // connection again.
  const reprobe =
    rendersInCell(to) && enabled && (connectionChanged || (changed.includes("orgEnabled") && enabled));
  // A proxied server with a new mode or URL waits for a member or the organization's connection again (CR-01).
  const credentialsMoved = proxied && (modeChanged || changed.includes("url"));
  if (credentialsMoved) {
    patch.status = "pending";
    patch.statusDetail = null;
  } else if (!enabled && connectionChanged) patch.status = "pending";
  // The last sign-in failure described the previous mode's (or URL's) account (07.14 D-10).
  if (modeChanged || (credentialsMoved && row.authFailure !== null)) patch.authFailure = null;
  await tx
    .update(mcpServers)
    .set({ ...patch, updatedAt: new Date().toISOString() })
    .where(eq(mcpServers.id, id));
  for (const secretId of orphaned) await core.secrets.remove(tx, secretId);
  // Every credential change of a per-member server clears its members (confirmed above) and its bots' fixed accounts
  // (07.26 D-45: no confirmation, a bot's account is re-set on the sheet), whatever the member count.
  if (isPerMemberMode(from) && credentialChange) await clearConnections(core, tx, id, reason);
  // The organization-custody accounts (07.40-17): the organization's own (confirmed above when it is shown) and the
  // shared ones, every one of them on a URL change, those the new mode cannot use on a mode switch.
  if (credentialChange) await clearOrgAccounts(core, tx, id, reason, accountMethodForMode(to));

  await core.audit.record(tx, {
    action: "mcp.server.updated",
    resourceType: "mcp_server",
    resourceId: id,
    // Keys, flags, host, header names and the mode only: never a client secret, key or token.
    metadata: {
      changed,
      ...(changed.includes("url") ? { host: hostOf(patch.url ?? null) } : {}),
      ...(changed.includes("headers") ? { headerNames: headers.map((h) => h.name) } : {}),
      ...Object.fromEntries(
        (["orgEnabled", "personalAllowed", "trustedChaining"] as const)
          .filter((k) => changed.includes(k))
          .map((k) => [k, patch[k]]),
      ),
      ...(modeChanged ? { authMode: to, previousAuthMode: from } : {}),
      ...(changed.includes("accountChoice") ? { accountChoice: patch.accountChoice } : {}),
      ...(changed.includes("memberHeader") ? { memberHeaderName: patch.memberHeaderName } : {}),
      ...(changed.includes("oauthUseCimd") ? { oauthUseCimd: patch.oauthUseCimd } : {}),
    },
  });
  // Everything but a rename reaches the cell (connection, toolFilter, alsoAllow, the taint flags, or the server
  // leaving or joining the snapshot on a mode switch).
  if (changed.some((k) => k !== "name")) await notifyCellConfig(core, tx, "tools.updated", null);
  if (reprobe) await requestProbe(core, tx, id);
  return getMcpServer(tx, id, mcpReadOptions(core));
}

/**
 * Deletes a server with its tools, grants, header secrets and OAuth clients. With member connections it answers 409
 * `connections_exist`, with the organization's connection 409 `org_connection_exists` (07.14 D-08), unless
 * `clearConnections` confirms; then every connection and its sealed credential go too (locally, never revoked).
 */
export async function deleteMcpServer(
  core: Core,
  tx: Tx,
  id: string,
  opts: { clearConnections?: boolean } = {},
): Promise<void> {
  const row = await findServer(tx, id, true);
  const connections = (await connectionCounts(tx, id)).get(id) ?? 0;
  if (connections > 0 && opts.clearConnections !== true) throw connectionsExist(connections, "delete it");
  if (opts.clearConnections !== true)
    await confirmOrgAccountsGone(tx, id, {
      reason: "server_deleted",
      keep: null,
      shownMethod: true,
      what: "delete it",
    });
  // Before the server row: its cascade would drop the connection row but leave the sealed bundle behind.
  await clearOrgAccounts(core, tx, id, "server_deleted", null);
  await clearConnections(core, tx, id, "server_deleted");
  await removeOAuthClients(core, tx, id);
  await tx
    .delete(botToolGrants)
    .where(and(eq(botToolGrants.sourceKind, "mcp"), eq(botToolGrants.sourceId, id)));
  // Tool rows go with the server (on delete cascade).
  await tx.delete(mcpServers).where(eq(mcpServers.id, id));
  for (const h of row.headers) await core.secrets.remove(tx, h.secretId);
  await core.audit.record(tx, {
    action: "mcp.server.deleted",
    resourceType: "mcp_server",
    resourceId: id,
    metadata: { name: row.name, safeName: row.safeName, transport: row.transport },
  });
  await notifyCellConfig(core, tx, "tools.updated", null);
}

/**
 * Admin "probe again" (the cell's probe): 409 for an org-disabled server (the cell does not know it), a per-member
 * connector (`member_connector`) or an organization-account one (`org_connector`, 07.14), which the API probes with
 * the member's or the organization's own token.
 */
export async function probeMcpServer(core: Core, tx: Tx, id: string): Promise<McpServer> {
  const row = await findServer(tx, id);
  if (isApiConnector(row.transport))
    throw conflict("API tools come from the saved version", "api_connector_managed");
  if (isPerMemberMode(row.authMode) || isProviderHostedMode(row.authMode)) {
    throw conflict("A member connector is probed with a member's own account", "member_connector");
  }
  if (!rendersInCell(row.authMode)) {
    throw conflict(
      "A connector with the organization's account is probed with that connection",
      "org_connector",
    );
  }
  if (!row.orgEnabled) throw conflict("Enable the server for the organization first", "server_disabled");
  const probeId = await requestProbe(core, tx, id);
  await core.audit.record(tx, {
    action: "mcp.server.probe_requested",
    resourceType: "mcp_server",
    resourceId: id,
    metadata: { probeId },
  });
  return getMcpServer(tx, id, mcpReadOptions(core));
}

// ---------------------------------------------------------------- API-side calls (Phase 07.6)

/**
 * The admin-set headers of an org-enabled, organization-secret server, for the API's own MCP call through the egress
 * guard (07.6 watched records read with the workspace's access, D-07). Null for a proxied connector (member or
 * organization account, 07.14: its token never leaves the connectors module), a disabled or unknown server (RLS:
 * another organization's id is never resolved). The caller sends them only as request headers and redacts every value
 * from what comes back (`callTool`); it never logs, stores or returns them.
 */
export async function orgSecretHeaders(
  core: Core,
  tx: Tx,
  serverId: string,
): Promise<Array<{ name: string; value: string }> | null> {
  const [row] = await tx.select().from(mcpServers).where(eq(mcpServers.id, serverId)).limit(1);
  if (!row || !rendersInCell(row.authMode) || !row.orgEnabled) return null;
  const out: Array<{ name: string; value: string }> = [];
  for (const h of row.headers) out.push({ name: h.name, value: await core.secrets.reveal(tx, h.secretId) });
  return out;
}

// ---------------------------------------------------------------- cell snapshot

/**
 * The org-enabled, organization-headers servers as the cell renders them (D-13; 07.4 C-01: never a per-member one;
 * 07.14: never an organization-account one, whose token stays in the API). Header values are revealed only here and in `orgSecretHeaders`; the caller
 * must send the result over the authenticated Agent Channel and never log it. `tools` (the server's
 * `toolFilter.include`) = MCP tool names granted on any live bot or `offered` to one by default (ADR-0182), minus
 * dangerous names; per-bot exposure is still decided by each agent's `alsoAllow` and every turn.
 */
export async function cellMcpServers(
  core: Core,
  tx: Tx,
  offered: ReadonlySet<string> = new Set(),
): Promise<CellMcpServer[]> {
  const rows = await tx
    .select()
    .from(mcpServers)
    // Proxied connectors never reach the cell: the API calls them with the member's or the organization's credential.
    .where(and(eq(mcpServers.orgEnabled, true), inArray(mcpServers.authMode, [...CELL_MODES])))
    .orderBy(asc(mcpServers.safeName));
  if (rows.length === 0) return [];
  const granted = await tx
    .selectDistinct({
      serverId: mcpServerTools.serverId,
      name: mcpServerTools.name,
      openclaw: mcpServerTools.openclawName,
    })
    .from(botToolGrants)
    .innerJoin(agents, eq(agents.id, botToolGrants.agentId))
    .innerJoin(
      mcpServerTools,
      and(
        eq(mcpServerTools.serverId, botToolGrants.sourceId),
        eq(mcpServerTools.openclawName, botToolGrants.toolName),
      ),
    )
    .where(and(eq(botToolGrants.sourceKind, "mcp"), isNull(agents.deletedAt)));
  // ADR-0182: a company service is a default of personal agents, never a stored grant, so it is read from the offer.
  const known = await tx
    .select({
      serverId: mcpServerTools.serverId,
      name: mcpServerTools.name,
      openclaw: mcpServerTools.openclawName,
    })
    .from(mcpServerTools)
    .where(
      inArray(
        mcpServerTools.serverId,
        rows.map((s) => s.id),
      ),
    );
  const listed = [...granted, ...known.filter((t) => offered.has(t.openclaw))];

  const sandbox = core.env.OCW_MCP_SANDBOX_URL?.replace(/\/+$/, "") ?? null;
  const out: CellMcpServer[] = [];
  for (const s of rows) {
    let url: string;
    if (isApiConnector(s.transport)) continue;
    if (isSandboxedStdio(s.transport)) {
      // The sidecar went away or no longer bakes this server: nothing to connect to.
      if (!sandbox || !s.sandboxServer || !core.env.OCW_MCP_SANDBOX_SERVERS.includes(s.sandboxServer))
        continue;
      url = `${sandbox}/${s.sandboxServer}/mcp`;
    } else {
      if (!s.url) continue;
      url = s.url;
    }
    const headers = [];
    for (const [i, h] of s.headers.entries()) {
      headers.push({
        name: h.name,
        envName: cellEnvName(s.safeName, i),
        value: await core.secrets.reveal(tx, h.secretId),
      });
    }
    const tools = [
      ...new Set(
        listed.filter((g) => g.serverId === s.id && !isDangerousToolName(g.openclaw)).map((g) => g.name),
      ),
    ].sort();
    out.push({
      id: s.id,
      safeName: s.safeName,
      transport: mcpWireTransport(s.transport) ?? "streamable-http",
      url,
      headers,
      tools,
    });
  }
  return out;
}
