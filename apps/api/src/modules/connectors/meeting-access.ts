import {
  canonicalJson,
  isApprovableTool,
  isPerMemberMode,
  isStreamableMcp,
  MeetingAccount,
  type MeetingSource,
} from "@ocw/contracts";
import { connectorAccounts as links, mcpServers as servers, type Tx, mcpServerTools as tools } from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { usableMcpServerSql } from "../mcp";
import { createPermissionService, loadPrincipalFacts, orgResource } from "../organization";
import { loadToolApprovalPolicies, resolveToolApproval } from "../tool-approval";
import { type MeetingMethod, meetingTool, pinnedTool, refuseMeeting } from "./meeting-protocol";

export type MeetingReader = { organizationId: string; userId: string; sessionId?: string };

type Checked = {
  account: MeetingAccount;
  url: string;
  allowed: Set<MeetingMethod>;
  required: Set<MeetingMethod>;
};

/** Only human-owned account credentials are eligible. Bot grants, organization accounts and defaults never apply. */
export async function meetingAccess(
  core: Core,
  tx: Tx,
  viewer: MeetingReader,
  binding?: MeetingSource,
  lock = false,
): Promise<Checked[]> {
  const { userId, organizationId } = viewer;
  if (viewer.sessionId !== undefined && !(await core.identity.isSessionActive(viewer.sessionId, viewer)))
    return [];
  const principal = { kind: "user", userId } as const;
  const perms = createPermissionService(core);
  if (!(await perms.decide(tx, principal, "connector.connect", orgResource())).allowed) return [];
  const facts = await loadPrincipalFacts(tx, principal);
  if (facts.deactivated || !facts.orgRole) return [];
  const query = tx
    .select({
      id: links.id,
      serverId: servers.id,
      status: links.status,
      authorizationId: links.authorizationId,
      serverName: servers.name,
      label: links.label,
      url: servers.url,
      mode: servers.authMode,
      transport: servers.transport,
      enabled: servers.orgEnabled,
      ready: servers.status,
      header: servers.memberHeaderName,
      prefix: servers.memberHeaderPrefix,
      scopes: servers.oauthScopes,
    })
    .from(links)
    .innerJoin(servers, eq(servers.id, links.serverId))
    .where(
      and(
        eq(links.organizationId, organizationId),
        // 07.40 D-04: the person's own member-custody accounts only. A shared (company, team, people) or bot account
        // is never a meeting source, whatever account id a binding names.
        eq(links.custody, "member"),
        eq(links.ownerUserId, userId),
        usableMcpServerSql(userId),
        binding ? and(eq(servers.id, binding.serverId), eq(links.id, binding.account.slice(8))) : undefined,
      ),
    )
    .orderBy(servers.name, links.label, links.id)
    .limit(256);
  const rows = await (lock ? query.for("share") : query);
  if (!rows.length) return [];
  const catalog = await tx
    .select()
    .from(tools)
    .where(
      inArray(
        tools.serverId,
        rows.map((r) => r.serverId),
      ),
    );
  const policies = await loadToolApprovalPolicies(tx, userId);
  const result: Checked[] = [];
  for (const row of rows) {
    if (!isPerMemberMode(row.mode) || !row.url || !row.enabled) continue;
    const candidates = catalog.filter((t) => t.serverId === row.serverId && meetingTool(t.name));
    if (!candidates.length && row.ready === "ready") continue;
    const version = sha256Hex(
      canonicalJson([
        "ocw:meeting:1",
        organizationId,
        userId,
        row.serverId,
        row.id,
        row.authorizationId,
        row.url,
        row.transport,
        row.mode,
        row.header,
        row.prefix,
        row.scopes,
      ]),
    );
    if (binding && version !== binding.version) continue;
    const allowed = new Set<MeetingMethod>(),
      required = new Set<MeetingMethod>();
    if (isStreamableMcp(row.transport) && row.ready === "ready") {
      for (const tool of candidates) {
        const name = meetingTool(tool.name);
        if (!name || !pinnedTool(tool, name) || !isApprovableTool(tool.openclawName)) continue;
        if (
          !(await perms.decide(tx, principal, "bot.tool.use", { ...orgResource(), tool: tool.openclawName }))
            .allowed
        )
          continue;
        const rule = resolveToolApproval(
          policies,
          { humanUserId: userId, humanUnitPaths: facts.memberUnitPaths, agentUnitPath: null },
          tool.openclawName,
        );
        // External data is always untrusted. An agent's one-turn approval cannot authorize a direct human read.
        if (rule && (rule.mode !== "never" || "quorumRules" in rule)) required.add(name);
        else allowed.add(name);
      }
    }
    const recordings = allowed.has("plaud_recordings_list") && allowed.has("plaud_transcript_read");
    const calendar = allowed.has("calendar_instances_list") && allowed.has("calendar_instance_read");
    const status =
      row.status !== "connected"
        ? "needs_reconnect"
        : recordings || calendar
          ? "connected"
          : required.size
            ? "approval_required"
            : "unsupported";
    const account = MeetingAccount.safeParse({
      serverId: row.serverId,
      account: "account:" + row.id,
      serverName: row.serverName,
      label: row.label,
      version,
      recordings,
      calendar,
      status,
    });
    if (account.success) result.push({ url: row.url, account: account.data, allowed, required });
  }
  return result;
}

export async function requireMeetingAccess(
  core: Core,
  tx: Tx,
  viewer: MeetingReader,
  binding: MeetingSource,
  method: MeetingMethod,
  lock = false,
) {
  const [row] = await meetingAccess(core, tx, viewer, binding, lock);
  if (!row) throw refuseMeeting("not_connected");
  if (row.account.status === "needs_reconnect") throw refuseMeeting("needs_reconnect");
  if (row.required.has(method)) throw refuseMeeting("approval_required");
  if (!row.allowed.has(method)) throw refuseMeeting("unsupported");
  return row;
}
