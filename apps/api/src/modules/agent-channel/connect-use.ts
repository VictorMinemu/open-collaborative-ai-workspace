import { UpdateMcpServerRequest } from "@ocw/contracts";
import { mcpServers, tenantOf } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { companyServiceState, turnOnService } from "../bot-capabilities";
import { updateMcpServer, usableMcpServerSql } from "../mcp";
import { orgResource, type PermissionService } from "../organization";
import { failConnectRequest } from "./connect-complete";
import { continuationMarks } from "./connect-marks";
import {
  ConnectStoredChoice,
  type ConnectStoredOption,
  loadConnectRequest,
  optionById,
  transition,
} from "./connect-requests";
import { updateConnectCard } from "./connect-view";

/**
 * ADR-0182: the one tap that puts a company service to work in the person's own assistant, so nobody is sent to
 * Settings. `use_service` is the owner's yes for this assistant; `allow_service` is an admin's, who first lets personal
 * assistants have the service at all (its audience, its tools' rules and every denial stay as they were).
 *
 * Decided again here as the caller, in one transaction with both writes and their audit events: the service must still
 * be in their audience, the assistant still theirs to configure and, to allow it, `mcp.manage` still theirs with a
 * request that no outside content touched (R-05). Anything else fails the card and writes nothing.
 */
const UseOption = z.strictObject({ kind: z.literal("use_service"), serverId: z.uuid(), allow: z.boolean() });

/** `done`: the bot goes on by itself. `connect`: the person's own sign-in is still missing. */
export type UseServiceResume = "done" | "connect" | "not_allowed" | "moved";

export async function resumeUseService(
  core: Core,
  perms: PermissionService,
  ctx: { organizationId: string; userId: string },
  requestId: string,
  optionId: string,
): Promise<UseServiceResume> {
  return core.db.withTenant(ctx, async (tx) => {
    const row = await loadConnectRequest(tx, requestId, { lock: true });
    if (row?.intent !== "connect" || row.widget !== "choice" || row.state !== "pending") return "moved";
    const refuse = async () => {
      await failConnectRequest(tx, core, row, "not_allowed");
      return "not_allowed" as const;
    };
    const option = optionById(row.options as ConnectStoredOption[], optionId);
    const detail = ConnectStoredChoice.safeParse(row.change);
    const value = UseOption.safeParse(option?.value);
    if (!option || !detail.success || !value.success) return refuse();
    const { serverId, allow } = value.data;
    if (detail.data.question !== (allow ? "allow_service" : "use_service")) return refuse();

    const [server] = await tx
      .select({ id: mcpServers.id })
      .from(mcpServers)
      .where(
        and(eq(mcpServers.id, serverId), eq(mcpServers.orgEnabled, true), usableMcpServerSql(ctx.userId)),
      );
    if (!server) return refuse();
    const marks = await continuationMarks(tx, row);
    if (allow) {
      const admin = await perms.decide(tx, { kind: "user", userId: ctx.userId }, "mcp.manage", orgResource());
      if (!admin.allowed || marks.tainted) return refuse();
    }
    // The assistant first: a refusal here must leave the company's switch as it was.
    if (!(await turnOnService(core, tx, perms, { agentId: row.agentId, userId: ctx.userId, serverId })))
      return refuse();
    if (allow)
      await updateMcpServer(core, tx, serverId, UpdateMcpServerRequest.parse({ personalAllowed: true }));

    const state = await companyServiceState(tx, { agentId: row.agentId, userId: ctx.userId, serverId });
    const shared = row.audience !== null && (row.audience as { kind: string }).kind !== "owner";
    if (state !== "on" || shared) return "connect";
    const done = await transition(
      tx,
      row,
      { widget: "choice", state: "done" },
      {
        serverId,
        resultCode: null,
        change: { ...detail.data, selectedIds: [option.id] } as unknown as Record<string, unknown>,
      },
    );
    if (!done) return "moved";
    await updateConnectCard(tx, core, done);
    if (done.cardMessageId) {
      await core.chatAgent.emitCardAction(
        tx,
        {
          messageId: done.cardMessageId,
          outcome: "approved",
          actorUserId: ctx.userId,
          turnUserId: ctx.userId,
          connected: { service: done.service, label: null, language: done.language },
          tainted: marks.tainted,
          memberData: marks.memberData,
          sessionOutputRead: marks.sessionOutputRead,
        },
        tenantOf(tx).afterCommit,
      );
    }
    return "done";
  });
}
