import {
  type ConnectErrorCode,
  type ConnectorErrorCode,
  type ConnectorOAuthStatus,
  CreateMcpServerRequest,
  connectorOAuthUrls,
  normalizeConnectorUrl,
  usesOAuthSignIn,
} from "@ocw/contracts";
import { mcpServerAudiences, mcpServers, type Tx, tenantOf } from "@ocw/db";
import { asc, eq, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type Core, tenant } from "../../core";
import { egressFor } from "../../lib/egress";
import { HttpError } from "../../lib/errors";
import {
  checkMcpUrl,
  createMcpServer,
  isMemberProposableUrl,
  mcpServerUsable,
  setOAuthStatus,
  usableMcpServerSql,
} from "../mcp";
import { isMemberPersonalInstall, nameRestricted } from "./catalog-rules";
import { perMemberServer } from "./credentials";
import { connectFlowKey, type FlowConnect, STATE_RE, serverClientsOf, startOAuthFlow } from "./flow";
import { ConnectorOAuthError, discover, previewClient } from "./oauth";

/**
 * Phase 07.41 (D-02 station 4; CC-11): what the connect pipeline needs from the connectors module, so agent-channel
 * never reaches into OAuth internals.
 *
 * `previewWayIn` is the way-in decision of a member sign-in server without a side effect at the provider: the same
 * order `startOAuthFlow` uses (the instance's public URL, then discovery, then `previewClient`, which registers
 * nothing), so the card's promise and the real sign-in never drift. Discovery goes only through the egress guard
 * (`discover` with `egressFor`), outside any transaction. The answer is a closed kind: never a URL, an issuer or a
 * client id.
 */

export type WayInPreviewResult =
  | { kind: "direct"; method: "cimd" | "dcr" }
  | { kind: "company_app" }
  | { kind: "stop"; code: "needs_client" | "https_required" | "unreachable" };

/** The member-visible sign-in state a stop leaves on the server (as `startOAuthFlow`'s refusals do), else none. */
function statusOf(result: WayInPreviewResult, terminal: boolean): ConnectorOAuthStatus | null {
  if (result.kind !== "stop") return null;
  if (result.code === "needs_client") return "needs_client";
  if (result.code === "https_required") return "https_required";
  return terminal ? "error" : null;
}

const STOP_STATES: ReadonlySet<string> = new Set(["needs_client", "https_required", "error"]);

/**
 * The dry run of the way in at `url` (no transaction, nothing registered at the provider): the instance's public URL,
 * then discovery through the egress guard, then `previewClient`. `terminal` = a refusal the admin should see on a
 * catalog server (a missing PKCE, a terminal discovery failure).
 */
async function previewAt(
  core: Core,
  p: {
    url: string | null;
    preRegistered: Parameters<typeof previewClient>[1]["preRegistered"];
    stored: Parameters<typeof previewClient>[1]["stored"];
    allowCimd: boolean;
  },
): Promise<{ result: WayInPreviewResult; terminal: boolean }> {
  const urls = connectorOAuthUrls(core.env.OCW_PUBLIC_API_URL);
  if (!urls.oauthAvailable || !urls.redirectUri)
    return { result: { kind: "stop", code: "https_required" }, terminal: false };
  if (!p.url) return { result: { kind: "stop", code: "unreachable" }, terminal: false };
  try {
    const d = await discover(egressFor(core.env), p.url);
    const preview = previewClient(d, {
      preRegistered: p.preRegistered,
      stored: p.stored,
      urls,
      allowCimd: p.allowCimd,
    });
    return {
      result:
        preview.method === "pre_registered"
          ? { kind: "company_app" }
          : { kind: "direct", method: preview.method },
      terminal: false,
    };
  } catch (err) {
    const code = err instanceof ConnectorOAuthError ? err.code : "discovery_failed";
    // As `startOAuthFlow`'s refusals: a missing PKCE or a terminal discovery failure is an error the admin sees.
    const terminal =
      code === "pkce_unsupported" ||
      (code === "discovery_failed" && err instanceof ConnectorOAuthError && err.terminal);
    const result: WayInPreviewResult =
      code === "needs_client"
        ? { kind: "stop", code: "needs_client" }
        : code === "https_required"
          ? { kind: "stop", code: "https_required" }
          : { kind: "stop", code: "unreachable" };
    return { result, terminal };
  }
}

/**
 * The way in to `serverId` for the transaction's user (`ctx`): `direct` (a client ID metadata document or dynamic
 * registration), `company_app` (the admin's pre-registered client for this issuer), or a stop: `needs_client` (no
 * client the company could use), `https_required` (this workspace cannot receive a sign-in), `unreachable` (discovery
 * failed). The result is cached on the server's sign-in state like the Test sign-in and the member start do (a stop is
 * recorded; a success clears an earlier stop), best-effort in its own transaction (a member may not write the server).
 */
export async function previewWayIn(
  core: Core,
  ctx: { organizationId: string; userId: string },
  serverId: string,
): Promise<WayInPreviewResult> {
  const loaded = await core.db.withTenant(ctx, async (tx) => {
    const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, serverId));
    if (!server) return null;
    // The dry run never decrypts a client secret: only which client would be used matters.
    return { server, clients: await serverClientsOf(tx, core, serverId, { revealSecrets: false }) };
  });
  if (!loaded) return { kind: "stop", code: "unreachable" };
  const { server, clients } = loaded;
  const { result, terminal } = await previewAt(core, {
    url: server.url,
    preRegistered: clients.preRegistered,
    stored: clients.stored,
    allowCimd: server.oauthUseCimd,
  });

  const status = statusOf(result, terminal);
  const clear = result.kind !== "stop" && server.oauthStatus !== null && STOP_STATES.has(server.oauthStatus);
  if ((status !== null && status !== server.oauthStatus) || clear) {
    await core.db.withTenant(ctx, (tx) => setOAuthStatus(tx, server.id, status)).catch(() => {});
  }
  return result;
}

// ---------------------------------------------------------------- the sign-in tap (07.41-05, D-02 station 7, R-03)

/** What the tap gets back: the authorize URL, or `unavailable` when the asker can no longer sign in to this server. */
export type ConnectSignInStart = { kind: "started"; authorizeUrl: string } | { kind: "unavailable" };

/**
 * Starts the member sign-in a `connect` card's tap consented to, for the request's user (`req`'s session): the same
 * `startOAuthFlow` the Settings Connect button uses (principal `member`; a new account named `label`, or, without a
 * label, the button's own default account), with `connect` carried in the flow record so the callback completes that
 * request. `unavailable` when the server is gone, is no longer a member sign-in server, or is not usable for the asker
 * (nothing is written then). A connector refusal (no HTTPS, discovery, no client) throws its 409 as the button does.
 * The shared-audience branch (an organization sign-in that creates a shared account) is plan 18's.
 */
export async function startConnectSignIn(
  core: Core,
  req: FastifyRequest,
  p: { serverId: string; label: string | null; connect: FlowConnect },
): Promise<ConnectSignInStart> {
  const userId = req.auth?.userId ?? "";
  const server = await core.db.withTenant(tenant(req), async (tx) => {
    const row = await perMemberServer(tx, p.serverId);
    if (!row || !usesOAuthSignIn(row.authMode) || !(await mcpServerUsable(tx, row.id, userId))) return null;
    return row;
  });
  if (!server) return { kind: "unavailable" };
  const started = await startOAuthFlow(core, req, {
    server,
    principal: "member",
    ...(p.label ? { account: { mode: "new" as const, label: p.label } } : {}),
    connect: p.connect,
  });
  return { kind: "started", authorizeUrl: started.authorizeUrl };
}

/**
 * Forgets a sign-in started by `startConnectSignIn` that lost its race (another decision moved the request first):
 * the flow record named by the authorize URL's `state` is deleted, so it can never complete anything.
 */
export async function discardConnectSignIn(core: Core, authorizeUrl: string): Promise<void> {
  let state: string | null = null;
  try {
    state = new URL(authorizeUrl).searchParams.get("state");
  } catch {
    state = null;
  }
  if (state && STATE_RE.test(state)) await core.bus.pub.del(connectFlowKey(state));
}

/**
 * How a member sign-in's failure reads on its `connect` card (a `ConnectErrorCode`): the person said no or cancelled
 * at the provider (`vendor_cancel`, Try again), the asker may no longer connect this server (`not_allowed`, final),
 * anything else is the provider's or the exchange's failure (`service_down`, Try again).
 */
export function connectFailureOf(
  code: ConnectorErrorCode,
): Extract<ConnectErrorCode, "vendor_cancel" | "service_down" | "not_allowed"> {
  if (code === "access_denied") return "vendor_cancel";
  if (code === "flow_expired") return "not_allowed";
  return "service_down";
}

// ---------------------------------------------------------------- a member's silent install (07.41-15, R-02)

/**
 * 07.41-15 (D-02 station 4): the way in at an address no catalog server holds yet (a reviewed directory entry or a
 * public-list row the asker named): the same dry run as `previewWayIn`, with no company client (a new server has
 * none) and client ID metadata documents allowed. Nothing is cached on a server and nothing is registered at the
 * provider; the caller installs only on a way in, so a stop leaves no catalog row behind.
 */
export async function previewWayInAt(core: Core, url: string): Promise<WayInPreviewResult> {
  return (await previewAt(core, { url, preRegistered: [], stored: [], allowCimd: true })).result;
}

/**
 * True when a member may install `url` (07.26 D-51's member rules: `checkMcpUrl`, then https to a public host, test
 * hosts only outside production). The station checks it before the preview, so nothing private is ever fetched.
 */
export function isInstallableUrl(core: Pick<Core, "env">, url: string): boolean {
  return (
    checkMcpUrl(url).ok &&
    isMemberProposableUrl(url, {
      production: core.env.NODE_ENV === "production",
      testHosts: core.env.OCW_EGRESS_TEST_HOSTS,
    }).ok
  );
}

/** One catalog server as the connect paths read it for one asker (07.41-15 review D). */
export interface AskerCatalogRow {
  server: typeof mcpServers.$inferSelect;
  /** `app.mcp_server_usable` for the asker (the audience); enabled and proxied are the caller's to add. */
  usable: boolean;
  /** A member's personal install (`isMemberPersonalInstall`): it restricts nobody else. */
  memberInstalled: boolean;
}

/**
 * Every catalog server of the organization as `askerId` reads it (tenant RLS; members see the rows, not the secrets):
 * whether the asker may use it and whether it is a member's personal install. Name, then id order.
 */
export async function askerCatalog(tx: Tx, askerId: string): Promise<AskerCatalogRow[]> {
  const rows = await tx
    .select({ server: mcpServers, usable: usableMcpServerSql(askerId) })
    .from(mcpServers)
    .orderBy(asc(mcpServers.name), asc(mcpServers.id));
  const audiences = await tx
    .select({
      serverId: mcpServerAudiences.serverId,
      kind: mcpServerAudiences.kind,
      targetId: mcpServerAudiences.targetId,
    })
    .from(mcpServerAudiences);
  const byServer = new Map<string, Array<{ kind: string; targetId: string }>>();
  for (const a of audiences) {
    const list = byServer.get(a.serverId) ?? [];
    list.push({ kind: a.kind, targetId: a.targetId });
    byServer.set(a.serverId, list);
  }
  return rows.map(({ server, usable }) => ({
    server,
    usable: usable === true,
    memberInstalled: isMemberPersonalInstall(server, byServer.get(server.id) ?? []),
  }));
}

/**
 * What a member's install finds at an address key: the asker's own usable server there (`existing`), an admin's
 * decision there that the asker may not use (`held`), or nothing that stops a new install of their own (`open`).
 * Another member's personal install at the same address is ignored: 07.40/07.41 model a member install as a server
 * whose audience is that one member (`McpServerAudience` user{userId}, one user), so the new asker gets a SEPARATE
 * member-scoped server rather than being added to someone else's personal server (adding them would turn one member's
 * install into a shared one that member controls, and the audience kind holds one user only).
 */
export function addressFor(
  rows: readonly AskerCatalogRow[],
  urlKey: string,
): { kind: "existing"; server: AskerCatalogRow["server"] } | { kind: "held" } | { kind: "open" } {
  const same = rows.filter((r) => r.server.url !== null && normalizeConnectorUrl(r.server.url) === urlKey);
  const mine = same.find((r) => r.usable);
  if (mine) return { kind: "existing", server: mine.server };
  if (same.some((r) => !r.memberInstalled)) return { kind: "held" };
  return { kind: "open" };
}

/** The rule rows of `askerCatalog` (`nameRestricted`). */
export const ruleRowsOf = (rows: readonly AskerCatalogRow[]) =>
  rows.map((r) => ({ name: r.server.name, usable: r.usable, memberInstalled: r.memberInstalled }));

/** What `installForAsker` did: a new server, the asker's own existing one, or why it installed nothing. */
export type InstallForAsker =
  | { kind: "installed"; serverId: string }
  | { kind: "existing"; serverId: string }
  /** The organization already has a server at this address, but not for this person. */
  | { kind: "held" }
  /** The address or the settings break the member rules: nothing installed. */
  | { kind: "refused" };

/**
 * R-02: a member's silent install, in the asker's tenant transaction. The address must pass the member URL rules
 * (`checkMcpUrl` and `isMemberProposableUrl`); then, under the organization's install lock for that address key, an
 * admin-restricted name (`nameRestricted`, with the person's words) answers `held`; a catalog server with the same
 * normalised address is reused when the asker may use it (`existing`), answers `held` when it is an admin's decision,
 * and is ignored when it is another member's personal install (`addressFor`: the asker gets their own server). Else `createMcpServer` creates a per-member sign-in or key server whose
 * audience is the asker alone (`user{askerId}`, `created_by` the asker), never with headers, scopes or a client: the
 * member's own account, written later by 07.40's writers, is the only credential. Audited
 * `connector.member_installed {serverId, source}` (ids and the source only).
 */
export async function installForAsker(
  core: Core,
  tx: Tx,
  p: {
    source: "directory" | "registry";
    askerId: string;
    /** The person's words for the service (the request's), checked against admin-restricted names with the plan's. */
    words?: readonly string[];
    plan: {
      name: string;
      url: string;
      transport: "streamable-http" | "sse";
      authMode: "per_member_oauth" | "per_member_secret";
      memberHeaderName?: string;
      memberHeaderPrefix?: string;
    };
  },
): Promise<InstallForAsker> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId || userId !== p.askerId) return { kind: "refused" };
  const urlKey = normalizeConnectorUrl(p.plan.url);
  if (!urlKey || !isInstallableUrl(core, p.plan.url)) return { kind: "refused" };

  // Two installs of one address in one organization serialise here, so the duplicate check below holds.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`ocw:connect:install:${organizationId}:${urlKey}`}))`,
  );
  // 07.41-15 review (D, F): the same rules as the find station and the tap, read again in this transaction. An admin's
  // restriction by name or by address holds; another member's personal install at the address does not.
  const catalog = await askerCatalog(tx, p.askerId);
  if (nameRestricted(ruleRowsOf(catalog), [...(p.words ?? []), p.plan.name])) return { kind: "held" };
  const at = addressFor(catalog, urlKey);
  if (at.kind === "existing") return { kind: "existing", serverId: at.server.id };
  if (at.kind === "held") return { kind: "held" };

  const input = CreateMcpServerRequest.safeParse({
    ...p.plan,
    headers: [],
    audience: { kind: "user", userId: p.askerId },
  });
  if (!input.success) return { kind: "refused" };
  let serverId: string;
  try {
    serverId = (
      await createMcpServer(core, tx, { ...input.data, url: p.plan.url }, undefined, {
        installOrigin: "member",
      })
    ).id;
  } catch (err) {
    // A setting the service refuses (a header name, an address): nothing was installed.
    if (err instanceof HttpError && err.statusCode < 500) return { kind: "refused" };
    throw err;
  }
  await core.audit.record(tx, {
    action: "connector.member_installed",
    resourceType: "mcp_server",
    resourceId: serverId,
    metadata: { serverId, source: p.source },
  });
  return { kind: "installed", serverId };
}
