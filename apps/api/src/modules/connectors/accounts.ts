import {
  type ConnectorAccount,
  ConnectorAccountCreate,
  ConnectorAccountCreateAnswer,
  ConnectorAccountPatch,
  ConnectorAccountReconnect,
  ConnectorAccountRemoved,
  ConnectorAccountResult,
  Id,
  IdParams,
} from "@ocw/contracts";
import { connectorConnections, mcpServerTools, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { mcpServerUsable } from "../mcp";
import type { PermissionService } from "../organization";
import {
  checkAccountLabel,
  disconnect,
  type MemberConnectionTarget,
  memberAccounts,
  missingAccount,
  perMemberServer,
  storeConnection,
} from "./credentials";
import { HEADER_VALUE_RE, startOAuthFlow } from "./flow";
import { probeConnector } from "./probe";

export function accountDto(r: typeof connectorConnections.$inferSelect): ConnectorAccount {
  return {
    id: r.id,
    label: r.label,
    isDefault: r.isDefault,
    accountLabel: r.accountLabel,
    createdAt: new Date(r.connectedAt).toISOString(),
    lastUsedAt: r.lastUsedAt ? new Date(r.lastUsedAt).toISOString() : null,
    scopes: r.status === "connected" ? r.scopes : [],
    status: r.status,
  };
}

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
  const row = await storeConnection(tx, core, {
    userId,
    serverId: server.id,
    account,
    bundle: { kind: "secret", value, ...(server.url ? { serverUrl: server.url } : {}) },
  });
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
      schema: {
        tags,
        params: IdParams,
        body: ConnectorAccountCreate,
        response: { 200: ConnectorAccountCreateAnswer },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { userId } = authOf(req);
      const { label, secret } = req.body;
      const account: MemberConnectionTarget = { mode: "new", label };
      const result = await core.db.withTenant(tenant(req), async (tx) => {
        const server = await available(tx, userId, req.params.id, true);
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
        if (previous && isDefault && !current.isDefault)
          await tx
            .update(connectorConnections)
            .set({ isDefault: false })
            .where(eq(connectorConnections.id, previous.id));
        const [updated] = await tx
          .update(connectorConnections)
          .set({ ...changed, isDefault: isDefault ?? current.isDefault, updatedAt: new Date().toISOString() })
          .where(eq(connectorConnections.id, accountId))
          .returning();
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
