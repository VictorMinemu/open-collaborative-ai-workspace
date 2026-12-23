import {
  accountMethodForMode,
  type ConnectorAccountAudience,
  ConnectorAccountCreateAnswer,
  ConnectorAccountCreateRequest,
  ConnectorAccountPatch,
  ConnectorAccountReconnect,
  ConnectorAccountRemoved,
  ConnectorAccountResult,
  Id,
  IdParams,
  isApiConnector,
  isRemoteMcp,
  rendersInCell,
} from "@ocw/contracts";
import { connectorAccounts, mcpServers, mcpServerTools, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { egressFor } from "../../lib/egress";
import { badRequest, conflict, HttpError, notFound } from "../../lib/errors";
import { mcpServerUsable } from "../mcp";
import { orgResource, type PermissionService } from "../organization";
import { decideAccountAudience } from "./account-rights";
import {
  accountDto,
  assertSharedLabelFree,
  createSharedAccount,
  type SharedAccountAudience,
} from "./account-store";
import {
  checkAccountLabel,
  disconnect,
  type MemberConnectionTarget,
  memberAccounts,
  missingAccount,
  ownConnection,
  perMemberServer,
  type StoredBundle,
  storeConnection,
} from "./credentials";
import { authFailureOf } from "./diagnosis";
import { HEADER_VALUE_RE, startOAuthFlow } from "./flow";
import { listTools } from "./mcp-client";
import { grantClientCredentials } from "./org-routes";
import { probeConnector } from "./probe";

export { accountDto } from "./account-store";

/** Shared-account creates per person per minute (T-07.40-13-04): each one may reach a provider. */
const SHARED_CREATES_PER_MINUTE = 10;

async function available(tx: Tx, userId: string, id: string, lock = false) {
  const server = await perMemberServer(tx, id, lock);
  if (!server || !(await mcpServerUsable(tx, id, userId)))
    throw notFound("Connector not found", "connector_not_found");
  return server;
}

async function connectKey(
  tx: Tx,
  core: Core,
  userId: string,
  server: Awaited<ReturnType<typeof available>>,
  account: MemberConnectionTarget,
  secret: string | undefined,
) {
  const value = secret?.trim();
  if (!value || !HEADER_VALUE_RE.test((server.memberHeaderPrefix ?? "") + value))
    throw new HttpError(400, "invalid_key", "Enter a key without line breaks");
  const stored = await storeConnection(tx, core, {
    userId,
    serverId: server.id,
    account,
    bundle: { kind: "secret", value, ...(server.url ? { serverUrl: server.url } : {}) },
  });
  // The account as the account model holds it.
  const row = await ownConnection(tx, userId, server.id, false, stored.id);
  if (!row) throw missingAccount();
  await core.audit.record(tx, {
    action: "connector.connected",
    resourceType: "connector_connection",
    resourceId: row.id,
    metadata: { serverId: server.id, connectionId: row.id, method: "secret" },
  });
  const [tool] = await tx
    .select({ name: mcpServerTools.name })
    .from(mcpServerTools)
    .where(eq(mcpServerTools.serverId, server.id))
    .limit(1);
  return { server, account: accountDto(row), needsProbe: !tool };
}
async function probeKey(
  core: Core,
  userId: string,
  server: Awaited<ReturnType<typeof available>>,
  value: string,
) {
  await probeConnector(
    core,
    { organizationId: server.organizationId, userId, serverId: server.id },
    {
      headerName: server.memberHeaderName ?? "Authorization",
      headerValue: (server.memberHeaderPrefix ?? "") + value.trim(),
      url: server.url ?? "",
    },
  );
}

type CreateRequest = FastifyRequest<{ Params: { id: string }; Body: ConnectorAccountCreateRequest }>;

/**
 * Whether a create asks for the caller's own personal account: no audience, `owner`, or `people` naming only the
 * caller (D-02). Those take today's personal path unchanged; anything else is a shared account.
 */
function isOwnAudience(req: FastifyRequest): boolean {
  const audience = (req.body as { audience?: ConnectorAccountAudience } | undefined)?.audience;
  const userId = req.auth?.userId;
  if (!audience || audience.kind === "owner") return true;
  return audience.kind === "people" && userId !== undefined && audience.userIds.every((id) => id === userId);
}

/** The server a shared account goes on, read in the caller's tenant: 404 outside it, 409 when it holds no accounts. */
async function sharedServer(tx: Tx, perms: PermissionService, userId: string, serverId: string) {
  const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, serverId)).limit(1);
  // A server the caller may not use is as absent as another tenant's, unless they manage MCP servers.
  if (
    !server ||
    (!(await mcpServerUsable(tx, server.id, userId)) &&
      !(await perms.decide(tx, { kind: "user", userId }, "mcp.manage", orgResource())).allowed)
  )
    throw notFound("Connector not found", "connector_not_found");
  const method = accountMethodForMode(server.authMode);
  // Cell-rendered headers (R-07) and inventory servers hold no accounts.
  if (method === null) throw conflict("This connector does not take accounts", "wrong_auth_mode");
  return { server, method };
}

/** Decides the audience in this transaction: the decision's own status and code, before any secret is touched. */
async function decided(
  tx: Tx,
  perms: PermissionService,
  userId: string,
  audience: ConnectorAccountAudience,
): Promise<SharedAccountAudience> {
  if (audience.kind === "bot") throw badRequest("A bot's account is set on the bot", "audience_invalid");
  const decision = await decideAccountAudience(tx, perms, { kind: "user", userId }, audience);
  if (!decision.allowed) {
    const { status, code, denial } = decision.refusal;
    throw new HttpError(status, code, "You cannot give this account to that audience", denial);
  }
  const a = decision.audience;
  if (a.kind === "company" || a.kind === "units" || a.kind === "people") return a;
  throw badRequest("Choose a team, people or the whole company", "audience_invalid");
}

/**
 * The key a shared account will hold lists the service's tools, through the egress guard, before anything is sealed
 * (T-07.40-13-02). Read only: a refused key changes no server status and stores nothing (409 `key_rejected`); the log
 * line carries the upstream code alone.
 */
async function checkSharedKey(
  core: Core,
  server: typeof mcpServers.$inferSelect,
  value: string,
): Promise<void> {
  if (!server.url || rendersInCell(server.authMode) || !isRemoteMcp(server.transport))
    throw conflict("This connector does not take accounts", "wrong_auth_mode");
  try {
    await listTools(
      egressFor(core.env),
      { url: server.url, transport: server.transport },
      {
        headerName: server.memberHeaderName ?? "Authorization",
        headerValue: (server.memberHeaderPrefix ?? "") + value,
      },
    );
  } catch (err) {
    const code =
      err instanceof Error && "code" in err ? String((err as { code: unknown }).code) : "upstream_error";
    core.log.info({ serverId: server.id, code }, "shared connector key refused");
    throw conflict("The connector did not accept this key", "key_rejected");
  }
}

/**
 * 07.40-13 (D-02, D-05, D-06, R-03; CC-02, CC-06): a shared account (company, units or named people) on a key or
 * client-credentials service. In one tenant transaction the server is read (404 outside the tenant), the audience is
 * decided by `decideAccountAudience` and the label checked among the server's shared accounts, all before any network
 * call; then the key lists the tools, or the client-credentials grant succeeds (the organization connection's own
 * discover → grant, `grantClientCredentials`); then, deciding again in the sealing transaction, the credential is
 * sealed for this account alone (AAD form 4) and audited once (`connector.account_created`). A sign-in service answers
 * an authorize URL instead (07.40-15): the organization sign-in carries the label and the decided audience in its flow
 * record, and the callback decides again before it seals. No answer, audit row or log line carries the key, client
 * secret or token.
 */
async function createShared(
  core: Core,
  perms: PermissionService,
  req: CreateRequest,
): Promise<ConnectorAccountCreateAnswer> {
  const { userId, organizationId } = authOf(req);
  const ctx = tenant(req);
  const { label, secret, clientCredentials } = req.body;
  const audience = req.body.audience as ConnectorAccountAudience;
  const { server, method, target } = await core.db.withTenant(ctx, async (tx) => {
    const found = await sharedServer(tx, perms, userId, req.params.id);
    if (isApiConnector(found.server.transport))
      throw conflict("Use the API connection card", "api_connector_managed");
    const target = await decided(tx, perms, userId, audience);
    await assertSharedLabelFree(tx, found.server.id, label);
    return { ...found, target };
  });

  let bundle: StoredBundle;
  let grantedScopes: string[] | undefined;
  let probeHeader: string | null = null;
  if (method === "secret") {
    if (clientCredentials !== undefined) throw conflict("This connector uses a key", "wrong_auth_mode");
    const value = secret?.trim();
    if (!value || !HEADER_VALUE_RE.test((server.memberHeaderPrefix ?? "") + value))
      throw new HttpError(400, "invalid_key", "Enter a key without line breaks");
    await checkSharedKey(core, server, value);
    bundle = { kind: "secret", value, ...(server.url ? { serverUrl: server.url } : {}) };
    probeHeader = (server.memberHeaderPrefix ?? "") + value;
  } else if (method === "client_credentials") {
    if (secret !== undefined) throw conflict("This connector uses client credentials", "wrong_auth_mode");
    if (!clientCredentials) throw badRequest("Enter this client's id and secret", "secret_required");
    try {
      const granted = await grantClientCredentials(core, server, clientCredentials);
      bundle = granted.bundle;
      grantedScopes = granted.token.scopes;
      probeHeader = `Bearer ${granted.token.accessToken}`;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const code = authFailureOf(err);
      req.log.info({ serverId: server.id, code, principal: "organization" }, "client credentials refused");
      // The organization's primary connection is another account: its `auth_failure` is left as it is.
      await core.db
        .withTenant(ctx, (tx) =>
          core.audit.record(tx, {
            action: "connector.connect_failed",
            resourceType: "mcp_server",
            resourceId: server.id,
            metadata: { serverId: server.id, code, principal: "organization", method: "client_credentials" },
          }),
        )
        .catch(() => {});
      throw new HttpError(409, code, "The client-credentials check failed");
    }
  } else {
    // 07.40-15: a sign-in service starts an organization sign-in that carries the account's name and audience; the
    // callback decides them again as this person before anything is stored (`completeOrgSignIn`).
    if (secret !== undefined || clientCredentials !== undefined)
      throw conflict("This connector uses sign-in", "wrong_auth_mode");
    return startOAuthFlow(core, req, {
      server,
      principal: "organization",
      shared: { label, audience: target, createdBy: userId },
    });
  }

  const saved = await core.db.withTenant(ctx, async (tx) => {
    // Decided again where it is sealed: a rule or membership that changed during the provider call wins.
    const target = await decided(tx, perms, userId, audience);
    const account = await createSharedAccount(tx, core, {
      serverId: server.id,
      label,
      audience: target,
      method,
      bundle,
      createdBy: userId,
      checkedUrl: server.url,
      ...(grantedScopes ? { grantedScopes } : {}),
    });
    const [tool] = await tx
      .select({ name: mcpServerTools.name })
      .from(mcpServerTools)
      .where(eq(mcpServerTools.serverId, server.id))
      .limit(1);
    return { account, needsProbe: !tool };
  });
  // Like a first personal key: the catalog is filled from the first credential that works, never replaced by a shared one.
  if (saved.needsProbe && probeHeader !== null) {
    await probeConnector(
      core,
      { organizationId, userId, serverId: server.id },
      {
        headerName: method === "secret" ? (server.memberHeaderName ?? "Authorization") : "Authorization",
        headerValue: probeHeader,
        url: server.url ?? "",
      },
    );
  }
  return { account: saved.account };
}

export function registerAccountRoutes(app: App, core: Core, perms: PermissionService) {
  const tags = ["connectors"];
  const own = {
    config: { authz: "user" as const },
    preHandler: core.identity.requireUser,
    logLevel: "info" as const,
  };
  const connect = {
    ...own,
    preHandler: [core.identity.requireUser, perms.requirePermission("connector.connect")],
  };
  const params = z.strictObject({ id: Id, accountId: Id });
  app.post(
    "/connectors/:id/accounts",
    {
      ...connect,
      // A copy: the rate-limit plugin appends its hook to the route's own array, never the shared one.
      preHandler: [...connect.preHandler],
      config: {
        ...connect.config,
        // Shared accounts only (T-07.40-13-04): a personal account keeps today's route exactly, with no limit.
        rateLimit: {
          max: SHARED_CREATES_PER_MINUTE,
          timeWindow: "1 minute",
          hook: "preHandler" as const,
          allowList: (r: FastifyRequest) => isOwnAudience(r),
          keyGenerator: (r: FastifyRequest) => `account-shared:${r.auth?.userId ?? r.ip}`,
        },
      },
      schema: {
        tags,
        params: IdParams,
        body: ConnectorAccountCreateRequest,
        response: { 200: ConnectorAccountCreateAnswer },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      if (!isOwnAudience(req)) return createShared(core, perms, req);
      const { userId } = authOf(req);
      const { label, secret, clientCredentials } = req.body;
      // Client credentials are an organization's sign-in: a personal account never holds them.
      if (clientCredentials !== undefined)
        throw conflict("This connector does not use client credentials", "wrong_auth_mode");
      const account: MemberConnectionTarget = { mode: "new", label };
      const result = await core.db.withTenant(tenant(req), async (tx) => {
        const server = await available(tx, userId, req.params.id, true);
        if (isApiConnector(server.transport))
          throw conflict("Use the API connection card", "api_connector_managed");
        checkAccountLabel(await memberAccounts(tx, userId, server.id, true), label);
        if (server.authMode === "per_member_oauth") {
          if (secret !== undefined) throw conflict("This connector uses sign-in", "wrong_auth_mode");
          return { server };
        }
        return connectKey(tx, core, userId, server, account, secret);
      });
      if ("account" in result) {
        if (result.needsProbe && req.body.secret)
          await probeKey(core, userId, result.server, req.body.secret);
        return { account: result.account };
      }
      return startOAuthFlow(core, req, {
        server: result.server,
        principal: "member",
        account,
        loopback: req.body.loopback,
      });
    },
  );
  app.patch(
    "/connectors/:id/accounts/:accountId",
    {
      ...connect,
      schema: { tags, params, body: ConnectorAccountPatch, response: { 200: ConnectorAccountResult } },
    },
    async (req) => {
      const { userId } = authOf(req);
      const { id, accountId } = req.params;
      const { label, isDefault } = req.body;
      return core.db.withTenant(tenant(req), async (tx) => {
        await available(tx, userId, id, true);
        const rows = await memberAccounts(tx, userId, id, true);
        const current = rows.find((r) => r.id === accountId);
        if (!current) throw missingAccount();
        const changed = label ? { label, labelKey: checkAccountLabel(rows, label, accountId) } : {};
        const previous = rows.find((r) => r.isDefault);
        // The member's own accounts (07.40 D-05: custody `member` of `connector_accounts`, owner-only by RLS).
        const own = (id: string) =>
          and(eq(connectorAccounts.id, id), eq(connectorAccounts.custody, "member"));
        if (previous && isDefault && !current.isDefault)
          await tx.update(connectorAccounts).set({ isDefault: false }).where(own(previous.id));
        await tx
          .update(connectorAccounts)
          .set({ ...changed, isDefault: isDefault ?? current.isDefault, updatedAt: new Date().toISOString() })
          .where(own(accountId));
        const updated = await ownConnection(tx, userId, id, false, accountId);
        if (!updated) throw missingAccount();
        await core.audit.record(tx, {
          action: "connector.account_updated",
          resourceType: "connector_connection",
          resourceId: accountId,
          metadata: { serverId: id, connectionId: accountId, renamed: !!label, madeDefault: !!isDefault },
        });
        return { account: accountDto(updated) };
      });
    },
  );
  app.delete(
    "/connectors/:id/accounts/:accountId",
    { ...own, schema: { tags, params, response: { 200: ConnectorAccountRemoved } } },
    async (req) => {
      // Owners can always remove their own credential, even after the audience or connect permission narrows.
      markDecided(req);
      const { organizationId, userId } = authOf(req);
      const result = await disconnect(core, {
        organizationId,
        userId,
        serverId: req.params.id,
        connectionId: req.params.accountId,
      });
      if (!result) throw missingAccount();
      return { defaultAccountId: result.defaultAccountId };
    },
  );
  app.post(
    "/connectors/:id/accounts/:accountId/reconnect",
    {
      ...connect,
      schema: {
        tags,
        params,
        body: ConnectorAccountReconnect,
        response: { 200: ConnectorAccountCreateAnswer },
      },
    },
    async (req) => {
      const { userId } = authOf(req);
      const account: MemberConnectionTarget = { mode: "reconnect", connectionId: req.params.accountId };
      const result = await core.db.withTenant(tenant(req), async (tx) => {
        const server = await available(tx, userId, req.params.id, true);
        if (isApiConnector(server.transport))
          throw conflict("Use the API connection card", "api_connector_managed");
        const rows = await memberAccounts(tx, userId, server.id, true);
        if (!rows.some((row) => row.id === account.connectionId)) throw missingAccount();
        const value = req.body.secret?.trim();
        if (server.authMode === "per_member_oauth") {
          if (value !== undefined) throw conflict("This connector uses sign-in", "wrong_auth_mode");
          return { server };
        }
        return connectKey(tx, core, userId, server, account, value);
      });
      if ("account" in result) {
        if (result.needsProbe && req.body.secret)
          await probeKey(core, userId, result.server, req.body.secret);
        return { account: result.account };
      }
      return startOAuthFlow(core, req, {
        server: result.server,
        principal: "member",
        account,
        loopback: req.body?.loopback,
      });
    },
  );
}
