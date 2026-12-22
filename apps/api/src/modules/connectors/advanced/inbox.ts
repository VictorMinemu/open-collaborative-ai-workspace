import {
  advancedConnectionAdminCards as cards,
  advancedConnectionRequests as requests,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { Core } from "../../../core";
import { orgResource } from "../../organization";
import { proposalDepsOf } from "../proposals";
import { providerState } from "../providers/registry";
import { requestSummary } from "./key-routes";

export function createAdvancedInbox(core: Core) {
  return {
    async pendingFor(tx: Tx, viewerUserId: string) {
      if (
        tenantOf(tx).userId !== viewerUserId ||
        !(
          await proposalDepsOf(core).perms.decide(
            tx,
            { kind: "user", userId: viewerUserId },
            "mcp.manage",
            orgResource(),
          )
        ).allowed
      )
        return null;
      const [row] = await tx
        .select({ id: requests.id, cardMessageId: cards.messageId })
        .from(requests)
        .leftJoin(cards, and(eq(cards.requestId, requests.id), eq(cards.adminUserId, viewerUserId)))
        .where(eq(requests.status, "open"));
      if (!row || (await providerState(tx, core)) === "unavailable") return null;
      const summary = await requestSummary(tx, row.id);
      if (!summary?.waiting_count) return null;
      return {
        ...row,
        waitingCount: summary.waiting_count,
        openedAt: new Date(summary.opened_at).toISOString(),
        expiresAt: new Date(summary.expires_at).toISOString(),
      };
    },
  };
}
export type AdvancedInboxSource = ReturnType<typeof createAdvancedInbox>;
