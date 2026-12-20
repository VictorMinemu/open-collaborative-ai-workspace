import { orgMembers, type Tx, workApprovals, workSessions } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import { closeApprovalNotices, type NoticeWriter } from "../../lib/notices";
import type { PermissionService } from "../organization";
import { browserApproverRule } from "./browser-grant";
import { sessionFactsForSessions } from "./facts";
import { announceFollowUpdate } from "./follow-notices";
import type { WorkSessionDeps } from "./service";

/** Apply exactly the route's decision, including the requested tool and browser sign-in owner.
 * A delivery rechecks its one recipient. Realtime publication evaluates all active members in a batch. */
export async function workApprovalRecipients(
  tx: Tx,
  perms: PermissionService,
  approvalId: string,
  userId?: string,
): Promise<string[]> {
  const [record] = await tx
    .select({
      id: workSessions.id,
      deviceId: workSessions.deviceId,
      createdBy: workSessions.createdBy,
      request: workApprovals.request,
    })
    .from(workApprovals)
    .innerJoin(workSessions, eq(workSessions.id, workApprovals.workSessionId))
    .where(and(eq(workApprovals.id, approvalId), eq(workApprovals.status, "pending")));
  if (!record) return [];
  const browser = await browserApproverRule(tx, record, record.request);
  if (browser !== "approve_permission" && !browser.only) return [];
  const members = await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(
      and(
        isNull(orgMembers.deactivatedAt),
        userId ? eq(orgMembers.userId, userId) : undefined,
        browser !== "approve_permission" && browser.only ? eq(orgMembers.userId, browser.only) : undefined,
      ),
    );
  const ids = members.map((r) => r.id);
  if (!ids.length) return [];
  const facts = (await sessionFactsForSessions(tx, [record], ids, record.request.tool)).get(record.id);
  if (!facts) return [];
  const decider = await perms.usersDecider(tx, ids);
  function resource(id: string) {
    const f = facts?.get(id);
    if (!f) throw new Error("Missing Work Zone audience facts");
    return f;
  }
  const readers = decider.allowed(
    ids.filter((id) => facts.has(id)),
    "work_session.read",
    resource,
  );
  return decider.allowed(readers, "work_session.approve", resource).sort();
}

export async function announceWorkApproval(
  tx: Tx,
  core: Pick<WorkSessionDeps, "perms" | "realtime" | "jobs"> & { notices?: NoticeWriter | undefined },
  row: typeof workApprovals.$inferSelect,
) {
  if (!core.notices) return;
  if (row.status !== "pending") return closeApprovalNotices(tx, core, "work_approval", row.id);
  await announceFollowUpdate(tx, core, row.workSessionId, row.id, {
    event: "waiting_approval",
    approvers: await workApprovalRecipients(tx, core.perms, row.id),
  });
}
