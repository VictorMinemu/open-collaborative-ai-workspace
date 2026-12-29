import { randomUUID } from "node:crypto";
import {
  CONNECT_SIGN_IN_WAIT_MS,
  ConnectorAccountAudienceChange,
  ConnectorAccountLabel,
  ConnectorErrorCode,
  ConnectorLoopback,
  connectorOAuthUrls,
  isApiConnector,
  isOrgCredentialMode,
  McpServerAudience,
} from "@ocw/contracts";
import { connectorOAuthClients, type mcpServers, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { authOf, type Core, tenant } from "../../core";
import { egressFor } from "../../lib/egress";
import { HttpError } from "../../lib/errors";
import { installedMemberRequest } from "../identity";
import { oauthClientsOf, setAuthFailure, setOAuthStatus } from "../mcp";
import { apiHostFindings } from "./api-host";
import type { ApiDiscoveredAuth } from "./api-oauth";
import { latestApiVersion } from "./api-versions";
import { authFailureOf } from "./diagnosis";
import { stripControl } from "./mcp-client";
import {
  buildAuthorization,
  type ClientChoice,
  type ClientPreviewOptions,
  ConnectorOAuthError,
  chooseClient,
  chooseScope,
  type DiscoveredAuth,
  discover,
} from "./oauth";

/** The client name the instance presents to authorization servers (CIMD and dynamic registration). */
export const CONNECTOR_CLIENT_NAME = "Tandem";

/**
 * A started sign-in lives this long, single use (GETDEL), bound to the user, organization and connector. 07.41 review
 * ME-02: the same wait after which a connect card's pending sign-in reads abandoned (`CONNECT_SIGN_IN_WAIT_MS`).
 */
export const CONNECT_FLOW_TTL_S = CONNECT_SIGN_IN_WAIT_MS / 1000;
export const connectFlowKey = (state: string) => `ocw:conn:oauth:${state}`;
/**
 * ADR-0116: an installed member sign-in's completion record, keyed by the flow id only the starting desktop session
 * knows. `pending` until the browser's callback, then `ready` (the code) or `failed`, each with the sha256 of the
 * one-time release the callback sent to the starting machine's loopback. Only that release redeems it.
 */
export const installedFlowKey = (flowId: string) => `ocw:conn:oauth:installed:${flowId}`;
/** `buildAuthorization` states are 32 random bytes, base64url: anything else is never looked up. */
export const STATE_RE = /^[A-Za-z0-9_-]{43}$/u;

/**
 * Who a sign-in connects: the member themself (07.4), the organization's shared account (07.14 D-02), or a bot's fixed
 * account (07.26 D-29, D-30: started by someone D-30 allows, re-decided at the callback).
 */
export const FlowPrincipal = z.enum(["member", "organization", "bot"]);
export type FlowPrincipal = z.infer<typeof FlowPrincipal>;

/**
 * A shared account a sign-in creates (07.40-15, D-02, D-06): its name, who it is for (stable ids only) and who started
 * it. Server-side only (Redis); the callback decides the audience again as `createdBy` before anything is stored.
 */
export const FlowShared = z.strictObject({
  label: ConnectorAccountLabel,
  audience: ConnectorAccountAudienceChange,
  createdBy: z.string(),
  /**
   * 07.41-18 review: the server audience the connect card stated and its hash bound (`serverAudienceFit`'s widening),
   * written only where the shared account is sealed, and only if the widening decided there is exactly this one.
   */
  serverAudience: McpServerAudience.optional(),
});
export type FlowShared = z.infer<typeof FlowShared>;

/**
 * Phase 07.41 (D-02 stations 6–8, R-03): the connect request a member sign-in was started from (the asker's tap on a
 * `connect` card) and the hash that tap consented to. Ids and the hash only; the callback completes the request only
 * while it is still pending under that same hash.
 */
export const FlowConnect = z.strictObject({
  requestId: z.uuid(),
  actionHash: z.string().regex(/^[0-9a-f]{64}$/u),
});
export type FlowConnect = z.infer<typeof FlowConnect>;

/** Header values carry visible ASCII / Latin-1 and tab only: a key with CR, LF or NUL could smuggle a header. */
export const HEADER_VALUE_RE = /^[\t\x20-\x7e\x80-\xff]+$/u;

/**
 * Server-side state of one sign-in (Redis only: the verifier never reaches the browser). The discovered authorization
 * server travels with it so the callback checks `iss` and redeems the code against the exact issuer the flow started
 * with; a client secret never does (it is read again from `connector_oauth_clients`). `principal` defaults to
 * `member`, so a record written by a pre-07.14 instance stays valid for its 10 minutes (A-01). `agentId` is the bot a
 * `bot` sign-in is for (07.26), present exactly then: a record without it (or with one for another principal) does not
 * parse, and its state is treated as unknown. `shared` (07.40-15) is a shared account an `organization` sign-in creates
 * instead of the organization's primary connection, started by the record's own user; it is optional, so a record
 * written before it completes as before, and a record carrying it for another principal or another user does not parse.
 * `connect` (07.41-05) is the connect request a member sign-in completes; optional likewise. 07.41-18: a shared
 * account's `organization` sign-in (with `shared`) completes one too (an admin or a lead connecting for a team or the
 * company, the audience decided again at the callback); 07.41-25: and a bot's fixed account sign-in (a person D-30
 * allows connecting an account for a bot by talking, decided again at the callback); any other principal with it does
 * not parse.
 */
export const FlowRecord = z
  .object({
    organizationId: z.string(),
    userId: z.string(),
    serverId: z.string(),
    apiVersionId: z.uuid().optional(),
    principal: FlowPrincipal.default("member"),
    account: z
      .discriminatedUnion("mode", [
        z.strictObject({ mode: z.literal("new"), label: z.string().trim().min(1).max(60) }),
        z.strictObject({
          mode: z.literal("reconnect"),
          connectionId: z.uuid(),
          apiReconnect: z
            .strictObject({
              accountVersion: z.string().regex(/^[0-9a-f]{64}$/u),
              label: ConnectorAccountLabel.nullable(),
            })
            .optional(),
        }),
      ])
      .optional(),
    agentId: z.string().optional(),
    shared: FlowShared.optional(),
    connect: FlowConnect.optional(),
    /**
     * ADR-0116: `installed` when a member started from the installed desktop client with a loopback. The browser's
     * callback then parks the outcome under `flowId` and sends the browser to `loopback` with a one-time release;
     * `sessionId` (the starting session) redeems it with that release.
     */
    completion: z.enum(["browser", "installed"]).default("browser"),
    flowId: z.uuid().optional(),
    sessionId: z.string().optional(),
    loopback: ConnectorLoopback.optional(),
    verifier: z.string(),
    redirectUri: z.string(),
    scope: z.string().nullable(),
    client: z.object({
      method: z.enum(["pre_registered", "cimd", "dcr"]),
      issuer: z.string(),
      clientId: z.string(),
    }),
    discovered: z.object({
      serverUrl: z.string(),
      resource: z.string(),
      issuer: z.string(),
      sameOrigin: z.string(),
      metadata: z.record(z.string(), z.unknown()),
    }),
  })
  .refine((r) => (r.principal === "bot") === (r.agentId !== undefined), {
    message: "agentId names the bot of a bot sign-in, and only then",
  })
  .refine(
    (r) =>
      r.account?.mode !== "reconnect" ||
      (r.apiVersionId
        ? !!r.account.apiReconnect && r.principal === "member" && !!r.connect
        : !r.account.apiReconnect),
    { message: "An API reconnect requires the member's card and the original account version" },
  )
  .refine(
    (r) => r.shared === undefined || (r.principal === "organization" && r.shared.createdBy === r.userId),
    { message: "a shared account is created only by an organization sign-in, by the user who started it" },
  )
  .refine(
    (r) =>
      r.connect === undefined ||
      r.principal === "member" ||
      r.principal === "bot" ||
      (r.principal === "organization" && r.shared !== undefined),
    {
      message:
        "a connect request is completed only by a member, a shared account's or a bot account's sign-in",
    },
  )
  .refine(
    (r) =>
      r.completion === "installed"
        ? r.principal === "member" &&
          r.flowId !== undefined &&
          r.sessionId !== undefined &&
          r.loopback !== undefined
        : r.flowId === undefined && r.sessionId === undefined && r.loopback === undefined,
    { message: "an installed completion names its member flow, session and loopback, and only then" },
  );
export type FlowRecord = z.infer<typeof FlowRecord>;

const MESSAGES: Record<ConnectorErrorCode, string> = {
  https_required: "Member sign-in needs HTTPS on this workspace.",
  discovery_failed: "Couldn't reach this connector's sign-in.",
  pkce_unsupported: "This connector's sign-in doesn't meet Tandem's security requirements.",
  needs_client: "This connector isn't ready for sign-in yet. An admin has to finish setting it up.",
  egress_refused: "This connector's sign-in points to an address Tandem won't contact.",
  flow_expired: "That sign-in took too long or was already used.",
  session_mismatch: "This sign-in was started from another account.",
  access_denied: "Access was not allowed.",
  issuer_mismatch: "The sign-in came back from an unexpected server.",
  token_exchange_failed: "The connector didn't finish the sign-in.",
  not_connected: "You aren't connected to this connector.",
  needs_reconnect: "Your sign-in stopped working. Reconnect to keep using it.",
};
export const connectError = (code: ConnectorErrorCode) => new HttpError(409, code, MESSAGES[code]);

/**
 * Why the organization's credential is unusable, in the admin's words (07.14 PD-10): no member can fix it, so the
 * sentence names the server and who can. `name` is the server's display name, already cleaned for a sentence.
 */
export function orgCredentialSentence(reason: "not_connected" | "needs_reconnect", name: string): string {
  return reason === "not_connected"
    ? `The organization hasn't connected ${name} yet. An admin can connect it in Settings › MCP servers.`
    : `The organization's connection to ${name} needs to be reconnected by an admin.`;
}

/**
 * The 409 for a credential that cannot be used (07.14 review IN-01): the member's copy for a member mode, the
 * organization's for an organization mode (Re-probe on an org server never says "You aren't connected").
 */
export function credentialError(
  reason: "not_connected" | "needs_reconnect",
  server: Pick<ServerRow, "authMode" | "name">,
): HttpError {
  if (!isOrgCredentialMode(server.authMode)) return connectError(reason);
  const name = stripControl(server.name).replace(/\s+/gu, " ").trim().slice(0, 80) || "this server";
  return new HttpError(409, reason, orgCredentialSentence(reason, name));
}

type ServerRow = typeof mcpServers.$inferSelect;

/**
 * Where a sign-in's browser lands: Settings › Connections for a member (07.4, unchanged), Settings › MCP servers for
 * the organization (07.14 D-02). The query carries a connector id or a closed code only.
 */
export const settingsUrl = (
  core: Core,
  principal: Exclude<FlowPrincipal, "bot">,
  query: Record<string, string>,
) =>
  `${core.env.OCW_PUBLIC_WEB_URL.replace(/\/+$/u, "")}/settings/${
    principal === "organization" ? "mcp-servers" : "connections"
  }?${new URLSearchParams(query)}`;

/**
 * Where a bot sign-in's browser lands (07.26 D-30): the bot's page with the connector, and a closed code when it failed.
 * Ids and closed codes only.
 */
export const botLandingUrl = (core: Core, agentId: string, query: { connector: string; error?: string }) =>
  `${core.env.OCW_PUBLIC_WEB_URL.replace(/\/+$/u, "")}/bots/${encodeURIComponent(agentId)}?${new URLSearchParams(query)}`;

/** The authorization server and client a flow started with, rebuilt for the code exchange at the callback. */
export function flowAuth(
  flow: FlowRecord,
  clientSecret: string | undefined,
): { d: DiscoveredAuth; client: ClientChoice } {
  const d: DiscoveredAuth = {
    serverUrl: flow.discovered.serverUrl,
    resource: flow.discovered.resource,
    issuer: flow.discovered.issuer,
    metadata: flow.discovered.metadata as unknown as DiscoveredAuth["metadata"],
    scopes: undefined,
    sameOrigin: flow.discovered.sameOrigin,
  };
  const client = {
    ...flow.client,
    ...(clientSecret ? { clientSecret } : {}),
    ...(flow.client.method === "dcr" ? { isNew: false } : {}),
  } as ClientChoice;
  return { d, client };
}

/**
 * A server's OAuth clients for `previewClient` / `chooseClient`, secrets revealed in the caller's tenant transaction
 * (RLS): the admin's pre-registered ones and the stored CIMD / DCR ones, per issuer. Shared by the sign-in start and
 * the Test sign-in (07.14-09), so both decide from the same clients. `revealSecrets: false` (the Test sign-in's dry
 * run, review IN-04: the client step only previews which client would be used, so no secret is ever sent) leaves every
 * client secret sealed: none is decrypted into process memory.
 */
export async function serverClientsOf(
  tx: Tx,
  core: Core,
  serverId: string,
  opts: { revealSecrets?: boolean } = {},
): Promise<Pick<ClientPreviewOptions, "preRegistered" | "stored">> {
  const clients = await oauthClientsOf(tx, serverId);
  const revealSecrets = opts.revealSecrets ?? true;
  const reveal = async (id: string | null) =>
    id && revealSecrets ? await core.secrets.reveal(tx, id).catch(() => undefined) : undefined;
  const preRegistered: Array<ClientPreviewOptions["preRegistered"][number]> = [];
  const stored: Array<ClientPreviewOptions["stored"][number]> = [];
  for (const c of clients) {
    const clientSecret = await reveal(c.clientSecretId);
    const entry = { issuer: c.issuer, clientId: c.clientId, ...(clientSecret ? { clientSecret } : {}) };
    if (c.method === "pre_registered") preRegistered.push(entry);
    else stored.push({ ...entry, method: c.method });
  }
  return { preRegistered, stored };
}

/**
 * Starts a sign-in for `principal` on a server the route already resolved (and authorized) in the caller's tenant
 * (07.4-10; 07.14 PD-06): load the server's clients, discover the authorization server, choose a client, keep a new
 * dynamic registration per issuer, choose the scope, build the PKCE authorization, then write the flow record. The
 * member, organization and bot (07.26) routes share this body; only the record's `principal` (and a bot's `agentId`)
 * differs.
 *
 * A refusal answers the 07.4 409 code. Admin-visible states are recorded in their own transaction (the request's own
 * rolls back with its 409): `oauth_status` (`needs_client` / `error`) for both principals as before, and, for the
 * organization only, `auth_failure` = the D-10 step that failed (D-10, D-15; member flows never write it).
 */
export async function startOAuthFlow(
  core: Core,
  req: FastifyRequest,
  p: { discovered?: ApiDiscoveredAuth | undefined } & (
    | {
        server: ServerRow;
        principal: Exclude<FlowPrincipal, "bot">;
        loopback?: ConnectorLoopback | undefined;
        account?: FlowRecord["account"];
        /** 07.40-15: an `organization` sign-in that creates this shared account instead of the primary connection. */
        shared?: FlowShared;
        /**
         * 07.41-05: the connect request a `member` sign-in completes (the asker's tap on a `connect` card); 07.41-18: or
         * a shared account's `organization` sign-in (with `shared`).
         */
        connect?: FlowConnect;
      }
    | {
        server: ServerRow;
        principal: "bot";
        agentId: string;
        /** 07.41-25: the connect request a bot's fixed account sign-in completes (a `connect` card for a bot). */
        connect?: FlowConnect;
      }
  ),
): Promise<{ authorizeUrl: string; flowId?: string }> {
  const { server, principal } = p;
  const auth = authOf(req);
  const oauthUrls = connectorOAuthUrls(core.env.OCW_PUBLIC_API_URL);

  const refuse = async (e: ConnectorOAuthError): Promise<HttpError> => {
    req.log.info({ serverId: server.id, code: e.code, principal }, "connector connect refused");
    const status =
      e.code === "needs_client"
        ? ("needs_client" as const)
        : e.code === "pkce_unsupported" || (e.code === "discovery_failed" && e.terminal)
          ? ("error" as const)
          : null;
    // D-10, D-15: the organization's server shows the step that failed; member flows never write it, nor does a shared
    // account's sign-in (the primary connection is another account, 07.40-15).
    const failure = principal === "organization" && !("shared" in p && p.shared) ? authFailureOf(e) : null;
    if (status || failure) {
      await core.db
        .withTenant(tenant(req), async (tx) => {
          if (status) await setOAuthStatus(tx, server.id, status);
          if (failure) await setAuthFailure(tx, server.id, failure);
        })
        .catch(() => {});
    }
    return connectError(e.code);
  };

  const loaded = await core.db.withTenant(tenant(req), (tx) => serverClientsOf(tx, core, server.id));
  if (!oauthUrls.oauthAvailable || !oauthUrls.redirectUri) {
    throw await refuse(new ConnectorOAuthError("https_required", { step: "https_required" }));
  }
  if (!server.url) {
    throw await refuse(new ConnectorOAuthError("discovery_failed", { step: "discovery_failed" }));
  }

  const egress = egressFor(core.env);
  let d: DiscoveredAuth;
  let client: ClientChoice;
  try {
    if (isApiConnector(server.transport)) {
      const explicit = p.discovered;
      if (
        !explicit?.apiVersionId ||
        explicit.serverUrl !== server.url ||
        explicit.resource !== server.url ||
        [server.url, explicit.metadata.authorization_endpoint, explicit.metadata.token_endpoint].some(
          (url) => !url || apiHostFindings(url, { env: core.env }).length,
        )
      )
        throw new ConnectorOAuthError("discovery_failed");
      const latest = await core.db.withTenant(tenant(req), (tx) => latestApiVersion(tx, server.id));
      if (latest?.id !== explicit.apiVersionId) throw new ConnectorOAuthError("discovery_failed");
      d = explicit;
      const registered = loaded.preRegistered.find((c) => c.issuer === d.issuer);
      if (!registered)
        throw new ConnectorOAuthError("needs_client", { step: "client_registration_unavailable" });
      client = { ...registered, method: "pre_registered" };
    } else {
      if (p.discovered) throw new ConnectorOAuthError("discovery_failed");
      d = await discover(egress, server.url);
      client = await chooseClient(egress, d, {
        preRegistered: loaded.preRegistered,
        stored: loaded.stored,
        urls: oauthUrls,
        clientName: CONNECTOR_CLIENT_NAME,
        // WINDOWS #179: the admin turned the client metadata document off for this server.
        allowCimd: server.oauthUseCimd,
      });
    }
  } catch (err) {
    throw await refuse(
      err instanceof ConnectorOAuthError ? err : new ConnectorOAuthError("discovery_failed"),
    );
  }

  if (client.method === "dcr" && client.isNew) {
    // Keep the registration per issuer; a concurrent registration for the same issuer wins and is used instead.
    const kept = await core.db.withTenant(tenant(req), async (tx) => {
      const secretId =
        client.method === "dcr" && client.clientSecret
          ? await core.secrets.put(tx, {
              name: "Connector OAuth client",
              kind: "mcp_credential",
              provider: server.id,
              value: client.clientSecret,
            })
          : null;
      const inserted = await tx
        .insert(connectorOAuthClients)
        .values({
          organizationId: auth.organizationId,
          serverId: server.id,
          issuer: client.issuer,
          clientId: client.clientId,
          clientSecretId: secretId,
          method: "dcr",
        })
        .onConflictDoNothing()
        .returning({ id: connectorOAuthClients.id });
      if (inserted.length > 0) return { ...client, isNew: false } as ClientChoice;
      if (secretId) await core.secrets.remove(tx, secretId);
      const [existing] = await tx
        .select()
        .from(connectorOAuthClients)
        .where(
          and(eq(connectorOAuthClients.serverId, server.id), eq(connectorOAuthClients.issuer, client.issuer)),
        )
        .limit(1);
      if (!existing) return null;
      const clientSecret = existing.clientSecretId
        ? await core.secrets.reveal(tx, existing.clientSecretId).catch(() => undefined)
        : undefined;
      return {
        method: "dcr",
        issuer: existing.issuer,
        clientId: existing.clientId,
        ...(clientSecret ? { clientSecret } : {}),
        isNew: false,
      } as ClientChoice;
    });
    if (!kept) {
      throw await refuse(
        new ConnectorOAuthError("needs_client", { step: "client_registration_unavailable" }),
      );
    }
    client = kept;
  }

  const scope = chooseScope(d, undefined, p.discovered ? d.scopes : server.oauthScopes);
  let started: Awaited<ReturnType<typeof buildAuthorization>>;
  try {
    started = await buildAuthorization(d, client, oauthUrls, scope);
  } catch (err) {
    throw await refuse(
      err instanceof ConnectorOAuthError ? err : new ConnectorOAuthError("discovery_failed"),
    );
  }
  // ADR-0116: only a member's own sign-in from the installed client (exact origin, marker and viewer, checked by
  // `installedMemberRequest` after the app hooks bound the viewer to the cookie owner) AND with a loopback completes
  // there. A web-origin start never does, whatever headers or body it sends; organization and bot sign-ins keep the
  // browser completion.
  const loopback =
    p.principal === "member" && p.loopback && installedMemberRequest(req, auth) ? p.loopback : undefined;
  const flowId = loopback ? randomUUID() : undefined;
  const flow: FlowRecord = {
    organizationId: auth.organizationId,
    userId: auth.userId,
    serverId: server.id,
    principal,
    ...(p.discovered?.apiVersionId ? { apiVersionId: p.discovered.apiVersionId } : {}),
    ...(p.principal === "bot" ? { agentId: p.agentId } : {}),
    ...(p.principal === "member" && p.account ? { account: p.account } : {}),
    ...(p.principal === "organization" && p.shared ? { shared: FlowShared.parse(p.shared) } : {}),
    ...((p.principal === "member" || p.principal === "bot" || (p.principal === "organization" && p.shared)) &&
    p.connect
      ? { connect: FlowConnect.parse(p.connect) }
      : {}),
    completion: flowId ? "installed" : "browser",
    ...(flowId && loopback ? { flowId, sessionId: auth.sessionId, loopback } : {}),
    verifier: started.codeVerifier,
    redirectUri: oauthUrls.redirectUri,
    scope: scope ?? null,
    client: { method: client.method, issuer: client.issuer, clientId: client.clientId },
    discovered: {
      serverUrl: d.serverUrl,
      resource: d.resource,
      issuer: d.issuer,
      sameOrigin: d.sameOrigin,
      metadata: d.metadata as unknown as Record<string, unknown>,
    },
  };
  if (flowId)
    await openInstalledFlow(
      core,
      flowId,
      {
        userId: auth.userId,
        organizationId: auth.organizationId,
        sessionId: auth.sessionId,
        serverId: server.id,
      },
      CONNECT_FLOW_TTL_S,
    );
  await core.bus.pub.set(connectFlowKey(started.state), JSON.stringify(flow), {
    expiration: { type: "EX", value: CONNECT_FLOW_TTL_S },
  });
  return flowId
    ? { authorizeUrl: started.authorizationUrl, flowId }
    : { authorizeUrl: started.authorizationUrl };
}

/** The completion record of an installed sign-in (ADR-0116): whose it is, and where the browser left it. */
const owner = {
  userId: z.string(),
  organizationId: z.string(),
  sessionId: z.string(),
  serverId: z.string(),
};
/** sha256 (hex) of the one-time release; the release itself is never stored. */
const releaseHash = z.string().regex(/^[0-9a-f]{64}$/u);
export const InstalledFlowState = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending"), ...owner }),
  z.object({ status: z.literal("ready"), ...owner, releaseHash, flow: FlowRecord, code: z.string() }),
  z.object({
    status: z.literal("failed"),
    ...owner,
    releaseHash,
    code: ConnectorErrorCode,
    connect: FlowConnect.optional(),
  }),
  /** An advanced connection's return (ADR-0169): its own flow record and query, read again by `finishAdvancedSignIn`. */
  z.object({
    status: z.literal("hosted"),
    ...owner,
    releaseHash,
    flow: z.unknown(),
    returned: z.unknown(),
    /** Set when the provider had not confirmed the consent at the callback: such a record only ever fails. */
    refusal: z.string().nullable(),
  }),
]);
export type InstalledFlowState = z.infer<typeof InstalledFlowState>;

/** Opens the completion record for a starting session: whose it is, for the flow's own life. */
export async function openInstalledFlow(
  core: Core,
  flowId: string,
  owner: { userId: string; organizationId: string; sessionId: string; serverId: string },
  ttlSeconds: number,
): Promise<void> {
  const pending: InstalledFlowState = { status: "pending", ...owner };
  await core.bus.pub.set(installedFlowKey(flowId), JSON.stringify(pending), {
    expiration: { type: "EX", value: ttlSeconds },
  });
}
