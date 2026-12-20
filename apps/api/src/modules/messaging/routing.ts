import type { MessagingPreviewResult, MessagingRule } from "@ocw/contracts";
import { messagingRoutes, type Tx, type messagingThreads as threads } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import type { Deps } from "./access";
import type { Link } from "./leases";
import { activeProfiles, resolvePublicProfile } from "./profile-access";

export const normalize = (text: string) => text.normalize("NFKC").trim().toLowerCase();
const rank = { pin: 0, owner: 1, keyword: 2, menu: 2, default: 3 };
type Rule = Omit<MessagingRule, "userId">;
export function selectRoute<T extends Rule>(rules: readonly T[], threadId: string, text: string): T | null {
  const value = normalize(text);
  return (
    rules
      .filter(
        (r) =>
          r.kind === "default" || r.match === (r.kind === "pin" || r.kind === "owner" ? threadId : value),
      )
      .sort(
        (a, b) => rank[a.kind] - rank[b.kind] || a.priority - b.priority || a.id.localeCompare(b.id),
      )[0] ?? null
  );
}

export type Thread = typeof threads.$inferSelect;
export async function chooseProfile(
  tx: Tx,
  d: Deps,
  l: Link,
  threadId: string,
  text: string,
  candidate?: MessagingRule[],
): Promise<z.infer<typeof MessagingPreviewResult>> {
  const none = { profileId: null, kind: "unassigned" as const };
  if (l.mode === "public") {
    const profiles = await activeProfiles(tx, l.id);
    const row = profiles[0];
    if (!row || profiles.length !== 1 || !(await resolvePublicProfile(tx, d, l, row.id))) return none;
    return { profileId: row.id, kind: "public" };
  }
  const rules =
    candidate ?? (await tx.select().from(messagingRoutes).where(eq(messagingRoutes.linkId, l.id)));
  const winner = selectRoute(rules, threadId, text);
  if (!winner || !(await resolvePublicProfile(tx, d, l, winner.profileId))) return none;
  if (
    winner.kind === "owner" &&
    !(await activeProfiles(tx, l.id)).some((r) => r.id === winner.profileId && r.ownerId === winner.userId)
  )
    return none;
  return { profileId: winner.profileId, kind: winner.kind };
}
