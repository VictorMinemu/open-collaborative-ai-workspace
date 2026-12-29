import {
  type ConnectorAccountAudienceKind,
  isPerMemberMode,
  isProviderHostedMode,
  isRemoteMcp,
  rendersInCell,
} from "@ocw/contracts";
import { mcpServers, mcpServerTools } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import { egressFor } from "../../lib/egress";
import { replaceServerTools } from "../mcp";
import { AdvancedRefusal } from "./advanced/credentials";
import { accessTokenFor } from "./credentials";
import { listTools, type McpTarget, McpUpstreamError } from "./mcp-client";

type ProbeContext = { organizationId: string; userId: string; serverId: string };

/** Only the account just authorized in the callback or selected again from this user's candidates. */
export async function probeHostedAccount(
  core: Core,
  p: ProbeContext & { accountId: string; audience: { kind: ConnectorAccountAudienceKind } },
): Promise<{ ok: boolean; code?: string }> {
  try {
    const kind = p.audience.kind;
    const token = await accessTokenFor(core, {
      principal: "account",
      accountId: p.accountId,
      serverId: p.serverId,
      custody: kind === "owner" ? "member" : kind === "bot" ? "bot" : "org",
      organizationId: p.organizationId,
      actingUserId: p.userId,
    });
    if (!token.ok || !token.target) return { ok: false, code: "not_connected" };
    return probeConnector(core, p, token);
  } catch (err) {
    // A session failure happens before tools/list. Keep the account so Settings can retry without consent.
    return probeFailure(core, p, err instanceof AdvancedRefusal ? err.reason : "provider_unavailable");
  }
}

/**
 * The API-side probe of a proxied connector (07.4 D-02; 07.14 D-05): the cell never probes these servers, so the
 * first member who connects, the admin who connects the organization's account, or an admin's Re-probe
 * (`POST /connectors/:id/probe`) lists the tools with that credential, through the egress guard, and the catalog
 * records names, flags and input schemas (`replaceServerTools`).
 * `auth.url` is the server URL the credential is bound to: a server whose URL changed since is never called.
 * A failure never fails the member's connection. It sets the server's status to `error` with a coded detail only while
 * nobody could list the tools yet: once a per-person service has its catalog, one account that does not answer says
 * nothing about the others, so the catalog stays usable and the failure is audited (ADR-0166).
 *
 * It never throws (07.14 review IN-05): it runs after a credential was stored and audited, so a failure, even of the
 * write that records it, answers `{ ok: false }` and the caller still redirects or responds.
 */
export async function probeConnector(
  core: Core,
  p: ProbeContext,
  auth: { headerName: string; headerValue: string; url: string; target?: McpTarget },
): Promise<{ ok: boolean; code?: string }> {
  try {
    return await probe(core, p, auth);
  } catch {
    core.log.warn({ serverId: p.serverId, code: "probe_failed" }, "connector probe could not complete");
    return { ok: false, code: "probe_failed" };
  }
}

async function probe(
  core: Core,
  p: ProbeContext,
  auth: { headerName: string; headerValue: string; url: string; target?: McpTarget },
): Promise<{ ok: boolean; code?: string }> {
  const ctx = { organizationId: p.organizationId, userId: p.userId };
  const server = await core.db.withTenant(ctx, async (tx) => {
    const [row] = await tx.select().from(mcpServers).where(eq(mcpServers.id, p.serverId)).limit(1);
    return row ?? null;
  });
  if (!server?.url || rendersInCell(server.authMode) || !isRemoteMcp(server.transport)) {
    return { ok: false, code: "not_probeable" };
  }
  // The credential goes only to the URL it was granted for (07.14 review CR-01): a URL changed since sends nothing.
  if (
    isProviderHostedMode(server.authMode) !== !!auth.target ||
    (auth.target?.url ?? server.url) !== auth.url ||
    (auth.target && server.url !== core.env.composioBaseUrl)
  )
    return { ok: false, code: "url_changed" };
  const target = auth.target ?? {
    url: server.url,
    transport: server.transport,
  };
  try {
    const tools = await listTools(egressFor(core.env), target, {
      headerName: auth.headerName,
      headerValue: auth.headerValue,
    });
    await core.db.withTenant(ctx, (tx) =>
      replaceServerTools(
        core,
        tx,
        p.serverId,
        tools.map((t) => ({
          name: t.name,
          description: t.description,
          readOnly: t.readOnly,
          destructive: t.destructive,
          inputSchema: t.inputSchema,
        })),
      ),
    );
    return { ok: true };
  } catch (err) {
    return probeFailure(core, p, err instanceof McpUpstreamError ? err.code : "upstream_error");
  }
}

/** Every person signs in for themselves here, so a listing proves something about one account only. */
const perPerson = (mode: typeof mcpServers.$inferSelect.authMode) =>
  isPerMemberMode(mode) || isProviderHostedMode(mode);

async function probeFailure(core: Core, p: ProbeContext, code: string) {
  core.log.warn({ serverId: p.serverId, code }, "connector probe failed");
  await core.db
    .withTenant({ organizationId: p.organizationId, userId: p.userId }, async (tx) => {
      const now = new Date().toISOString();
      const [known] = await tx
        .select({ mode: mcpServers.authMode })
        .from(mcpServers)
        .innerJoin(mcpServerTools, eq(mcpServerTools.serverId, mcpServers.id))
        .where(eq(mcpServers.id, p.serverId))
        .limit(1);
      const catalogKept = !!known && perPerson(known.mode);
      if (!catalogKept)
        await tx
          .update(mcpServers)
          .set({ status: "error", statusDetail: `The probe failed (${code})`, probedAt: now, updatedAt: now })
          .where(eq(mcpServers.id, p.serverId));
      await core.audit.record(tx, {
        action: "mcp.server.probed",
        resourceType: "mcp_server",
        resourceId: p.serverId,
        actorKind: "system",
        result: "error",
        metadata: { ok: false, toolCount: 0, code, ...(catalogKept ? { catalogKept } : {}) },
      });
    })
    .catch(() =>
      core.log.warn({ serverId: p.serverId, code: "probe_failed" }, "connector probe could not be recorded"),
    );
  return { ok: false, code };
}
