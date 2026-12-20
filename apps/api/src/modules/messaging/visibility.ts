import type { MessagingAccess } from "@ocw/contracts";
import type { messagingAcl } from "@ocw/db";

type Grant = Pick<typeof messagingAcl.$inferSelect, "linkId" | "userId" | "inbox" | "dispatcher">;

// Only the grants of an active member reach this projection. Restrict the SQL page
// before resolving profiles, eligible targets or message state for individual rows.
export function inboxScope(userId: string, rights: MessagingAccess, grants: readonly Grant[]) {
  const dispatch: string[] = [],
    read: string[] = [],
    claim: string[] = [];
  for (const row of grants) {
    if (row.userId !== userId) continue;
    if (row.dispatcher && rights.assign) dispatch.push(row.linkId);
    if (row.inbox && rights.read) {
      read.push(row.linkId);
      if (rights.reply) claim.push(row.linkId);
    }
  }
  return { dispatch, read, claim };
}

// A single joined statement keeps account revisions and their grants in the same
// database snapshot. Never let a misplaced grant change another account's actions.
export function groupAccounts<
  L extends { id: string; organizationId: string },
  G extends { linkId: string; organizationId: string },
>(rows: readonly { link: L; grant: G | null }[]) {
  const groups = new Map<string, { link: L; grants: G[] }>();
  for (const { link, grant } of rows) {
    const group = groups.get(link.id) ?? { link, grants: [] as G[] };
    if (
      group.link.organizationId !== link.organizationId ||
      (grant && (grant.linkId !== link.id || grant.organizationId !== link.organizationId))
    )
      throw new Error("Inconsistent account projection");
    if (grant) group.grants.push(grant);
    groups.set(link.id, group);
  }
  return [...groups.values()];
}
