import { ConnectCardView, connectText, FORMER_MEMBER_NAME } from "@ocw/contracts";
import {
  advancedConnectionAdminCards as cards,
  messageCards,
  advancedConnectionRequests as requests,
  type Tx,
  tenantOf,
  advancedConnectionWaiters as waiters,
} from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import type { Core } from "../../../core";
import { sha256Hex } from "../../../lib/crypto";
import { orgResource, type PermissionService } from "../../organization";
import { memberNames, proposalDeciders } from "../proposal-kind";
import { providerState } from "../providers/registry";
import { requestSummary, serviceNames } from "./key-routes";

type Base = {
  requestId: string;
  language: string;
  service: string;
  expiresAt: string | null;
  actionHash: string | null;
};
function base(row: Base) {
  return { ...row, viewerIsAsker: true, actionHash: row.actionHash ?? sha256Hex(row.requestId) };
}
export async function advancedEnabled(tx: Tx, core: Core) {
  return (await providerState(tx, core)) === "on";
}
export async function memberAdvancedView(tx: Tx, core: Core, perms: PermissionService, row: Base) {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const [wait] = await tx
    .select()
    .from(waiters)
    .where(and(eq(waiters.userId, userId), eq(waiters.connectRequestId, row.requestId)));
  if (!wait) return null;
  if (
    wait.status === "waiting" &&
    row.actionHash &&
    (!row.expiresAt || Date.parse(row.expiresAt) > Date.now()) &&
    (await advancedEnabled(tx, core))
  )
    return "ready" as const;
  const ids = await proposalDeciders(tx, perms);
  const names = [...(await memberNames(tx, ids.slice(0, 2))).values()].map((v) => v.slice(0, 200));
  const expired = wait.status === "expired" || (!!row.expiresAt && Date.parse(row.expiresAt) <= Date.now());
  return ConnectCardView.parse({
    ...base(row),
    widget: "waiting_admin",
    state: wait.status === "cancelled" ? "cancelled" : expired ? "expired" : "idle",
    waiterId: wait.id,
    admins: names.length ? { names, more: ids.length - names.length } : null,
  });
}
export async function adminTurnOnView(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  row: Base,
  notice = false,
) {
  if ((await providerState(tx, core)) === "unavailable") return null;
  const { userId } = tenantOf(tx);
  if (!userId || !(await perms.decide(tx, { kind: "user", userId }, "mcp.manage", orgResource())).allowed)
    return null;
  const [request] = notice ? await tx.select().from(requests).where(eq(requests.id, row.requestId)) : [];
  if (notice && !request) return null;
  const summary = await requestSummary(tx, request?.id);
  const first = summary?.user_ids[0] ?? userId;
  const saved = request?.closedBy;
  const members = await memberNames(tx, saved ? [first, saved] : [first]);
  const names = await serviceNames(tx, summary?.toolkits ?? []);
  const count = summary?.waiting_count ?? 0;
  const state =
    request?.closedReason === "key_saved"
      ? "done"
      : request?.status === "closed" ||
          (notice && !count) ||
          (row.expiresAt && Date.parse(row.expiresAt) <= Date.now())
        ? "expired"
        : "idle";
  return ConnectCardView.parse({
    ...base(row),
    widget: "turn_on",
    state,
    waitingCount: count,
    requesters: {
      first: (members.get(first)?.trim().split(/\s+/u)[0] || FORMER_MEMBER_NAME).slice(0, 200),
      more: Math.max(0, count - 1),
    },
    services: names.length ? names : [row.service],
    moreServices: (summary?.toolkits.length ?? 0) > 3,
    turnedOnBy: saved ? (members.get(saved) ?? FORMER_MEMBER_NAME) : null,
    savedByViewer: saved === userId,
    expiresAt: summary ? new Date(summary.expires_at).toISOString() : row.expiresAt,
  });
}
export async function adminNoticeViews(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  ids: string[],
  viewerId: string,
) {
  const out = new Map<string, ConnectCardView>();
  if (!ids.length || tenantOf(tx).userId !== viewerId) return out;
  const links = await tx
    .select({ messageId: cards.messageId, requestId: cards.requestId, title: messageCards.title })
    .from(cards)
    .innerJoin(messageCards, eq(cards.messageId, messageCards.messageId))
    .where(and(inArray(cards.messageId, ids), eq(cards.adminUserId, viewerId)));
  for (const link of links) {
    const view = await adminTurnOnView(
      tx,
      core,
      perms,
      {
        requestId: link.requestId,
        service: link.title,
        language: link.title === connectText("es", "advanced_title") ? "es" : "en",
        expiresAt: null,
        actionHash: null,
      },
      true,
    );
    out.set(
      link.messageId,
      view ?? {
        viewerIsAsker: false,
        state: "idle",
        widget: "turn_on",
        service: link.title,
        askerName: FORMER_MEMBER_NAME,
      },
    );
  }
  return out;
}
