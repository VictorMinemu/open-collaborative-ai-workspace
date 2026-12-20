import { composeNoticeTitle, type Notice } from "@ocw/contracts";
import { messagingAcl, type Tx, messagingThreads as threads } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { Core } from "../../core";
import { createPermissionService } from "../organization";
import { type Deps, inboxAccess, mayAssign } from "./access";
import type { Thread } from "./routing";

export async function notifyAssignment(tx: Tx, d: Deps, t: Thread) {
  if (!d.core.notices || (!t.waiting && !t.assignee)) return;
  const people = t.assignee
    ? [{ userId: t.assignee }]
    : await tx
        .select({ userId: messagingAcl.userId })
        .from(messagingAcl)
        .where(and(eq(messagingAcl.linkId, t.linkId), eq(messagingAcl.dispatcher, true)));
  for (const { userId } of people) {
    if (
      !(t.assignee
        ? await inboxAccess(tx, d.perms, t.linkId, userId)
        : await mayAssign(tx, d.perms, t.linkId, userId))
    )
      continue;
    await d.core.notices.write(tx, {
      kind: "messaging.assigned",
      userId,
      title: composeNoticeTitle("messaging.assigned", {}),
      link: t.assignee ? { kind: "messaging_thread", threadId: t.id } : { kind: "messaging_queue" },
      dedupeKey: `messaging:${t.id}:${t.revision}`,
    });
  }
}

// A notice remains the recipient's record. Its destination is always a live decision.
export async function visibleMessagingNotice(
  tx: Tx,
  core: Core,
  userId: string,
  notice: Notice,
): Promise<Notice> {
  if (notice.kind !== "messaging.assigned" || !notice.link) return notice;
  const perms = createPermissionService(core);
  if (notice.link.kind === "messaging_thread") {
    const [t] = await tx
      .select()
      .from(threads)
      .where(and(eq(threads.id, notice.link.threadId), eq(threads.assignee, userId)));
    if (t && (await inboxAccess(tx, perms, t.linkId, userId))) return notice;
  } else if (notice.link.kind === "messaging_queue") {
    const candidates = await tx
      .select({ id: messagingAcl.linkId })
      .from(messagingAcl)
      .where(and(eq(messagingAcl.userId, userId), eq(messagingAcl.dispatcher, true)));
    for (const { id } of candidates) if (await mayAssign(tx, perms, id, userId)) return notice;
  }
  return { ...notice, link: null };
}
