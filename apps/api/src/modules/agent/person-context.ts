import { TurnPersonContext } from "@ocw/contracts";
import { agents, orgMembers, personPreferences, type Tx } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { PermissionService } from "../organization";

/**
 * Phase 07.26 (D-04; AGS4-01): what OCW already knows about a person, for their personal agent's onboarding interview
 * (`turn.onboarding.personContext`). Built server-side AS the person (the caller's transaction: RLS on, the person's own
 * lens), from an allowlist of fields of data they can read: never an email, an id (but the agent's own, inside the
 * Import page path), HR records, pay, documents or another member's private data. The result is the closed
 * `TurnPersonContext` of `@ocw/contracts` (unknown keys refused, at most 8 KiB serialised), parsed before it is
 * returned. Null unless `agentId` is a live personal agent of `userId` in the transaction's organization.
 */

/** Every string the context carries is cut to this many characters (names, the zone, the agent's name). */
const TEXT_MAX = 120;

const cut = (s: string, max = TEXT_MAX): string => {
  let out = "";
  for (const ch of s) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
};

export async function buildPersonContext(
  tx: Tx,
  p: {
    userId: string;
    agentId: string;
    locale: string | null;
    /** Decides `connector.connect` for the catalog the person may connect (the `GET /connectors` rule). */
    perms: Pick<PermissionService, "decide">;
  },
): Promise<TurnPersonContext | null> {
  const [agent] = await tx
    .select({ name: agents.name })
    .from(agents)
    .where(
      and(
        eq(agents.id, p.agentId),
        eq(agents.scope, "personal"),
        eq(agents.ownerUserId, p.userId),
        isNull(agents.deletedAt),
      ),
    )
    .limit(1);
  if (!agent) return null;
  const [member] = await tx
    .select({ displayName: orgMembers.displayName, role: orgMembers.role })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, p.userId), isNull(orgMembers.deactivatedAt)))
    .limit(1);
  if (!member) return null;
  const [prefs] = await tx
    .select({ timeZone: personPreferences.timeZone })
    .from(personPreferences)
    .where(eq(personPreferences.userId, p.userId))
    .limit(1);

  const context: TurnPersonContext = {
    displayName: cut(member.displayName) || "You",
    timeZone: prefs?.timeZone ? cut(prefs.timeZone, 64) : null,
    orgRole: member.role,
    units: [],
    workZoneProjects: [],
    connectorsConnected: [],
    connectorsAvailable: [],
    agentName: cut(agent.name, 80) || "your agent",
    locale: p.locale,
    currentProfile: null,
    importPath: `/agent/${p.agentId}/import`,
  };
  return TurnPersonContext.parse(context);
}
