import {
  MEMORY_LIMITS,
  ORG_CREDENTIAL_MODES,
  PER_MEMBER_MODES,
  PROFILE_FILE_NAME,
  TURN_PERSON_CONTEXT_BYTES,
  TurnPersonContext,
} from "@ocw/contracts";
import {
  agents,
  connectorAccounts,
  mcpServers,
  memoryFiles,
  memoryScopes,
  orgMembers,
  orgUnits,
  personPreferences,
  type Tx,
  unitMemberships,
  workProjectSettings,
} from "@ocw/db";
import { and, asc, eq, inArray, isNotNull, isNull, ne, notExists, sql } from "drizzle-orm";
import type { PermissionService } from "../organization";

/**
 * Phase 07.26 (D-04; AGS4-01): what OCW already knows about a person, for their personal agent's onboarding interview
 * (`turn.onboarding.personContext`). Built server-side AS the person (the caller's transaction: RLS on, the person's own
 * lens), from an allowlist of fields of data they can read: never an email, an id (but the agent's own, inside the
 * Import page path), HR records, pay, documents or another member's private data. The result is the closed
 * `TurnPersonContext` of `@ocw/contracts` (unknown keys refused, at most 12 KiB serialised), parsed before it is
 * returned. Null unless `agentId` is a live personal agent of `userId` in the transaction's organization.
 *
 * - `units`: the person's departments and teams (name, their role), each with the names of its leads among active
 *   members (the person excluded); at most 20, 5 leads each.
 * - `workZoneProjects`: the team projects the person works on (`app.work_project_access` lead, member or team; never the
 *   admin reach), not archived, by name; at most 20.
 * - `connectorsConnected` / `connectorsAvailable`: the connectors the person connected, and the enabled ones they may
 *   still connect (per-member modes when `connector.connect` allows it) or use through the organization's account.
 * - `currentProfile`: the live root `PROFILE.md` of the (agent, person) private scope, unless it holds outside content.
 *
 * Over 12 KiB serialised (`TURN_PERSON_CONTEXT_BYTES`, raised by Phase 33 D-03 so a full 6 KiB profile fits), entries
 * are dropped from the end: `connectorsAvailable`, then `workZoneProjects`, then `units`, then `connectorsConnected`;
 * the profile is kept.
 */

/** Every string the context carries is cut to this many characters (names, the zone, the agent's name). */
const TEXT_MAX = 120;

const LIST_MAX = { units: 20, leads: 5, projects: 20, connectors: 30 } as const;
const utf8 = (s: string) => Buffer.byteLength(s, "utf8");

/** `s` cut to whole code points within `max` UTF-8 bytes. */
const cutBytes = (s: string, max: number): string => {
  if (utf8(s) <= max) return s;
  let out = "";
  let bytes = 0;
  for (const ch of s) {
    const n = utf8(ch);
    if (bytes + n > max) break;
    bytes += n;
    out += ch;
  }
  return out;
};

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

  const person = { kind: "user" as const, userId: p.userId };

  const units = await tx
    .select({ id: orgUnits.id, name: orgUnits.name, role: unitMemberships.role })
    .from(unitMemberships)
    .innerJoin(orgUnits, eq(orgUnits.id, unitMemberships.unitId))
    .where(and(eq(unitMemberships.userId, p.userId), inArray(orgUnits.kind, ["department", "team"])))
    .orderBy(asc(orgUnits.name))
    .limit(LIST_MAX.units);
  const leadRows = units.length
    ? await tx
        .select({ unitId: unitMemberships.unitId, name: orgMembers.displayName })
        .from(unitMemberships)
        .innerJoin(orgMembers, eq(orgMembers.userId, unitMemberships.userId))
        .where(
          and(
            inArray(
              unitMemberships.unitId,
              units.map((u) => u.id),
            ),
            eq(unitMemberships.role, "lead"),
            ne(unitMemberships.userId, p.userId),
            isNull(orgMembers.deactivatedAt),
          ),
        )
        .orderBy(asc(orgMembers.displayName))
    : [];
  const leadsOf = (unitId: string) =>
    leadRows
      .filter((l) => l.unitId === unitId)
      .slice(0, LIST_MAX.leads)
      .map((l) => cut(l.name));

  // D-04: the person's own work: never the admin reach of `work_project_access`.
  const projects = await tx
    .select({ name: orgUnits.name })
    .from(orgUnits)
    .where(
      and(
        eq(orgUnits.kind, "project"),
        sql`app.work_project_access(${orgUnits.id}, ${p.userId}::uuid) in ('lead', 'member', 'team')`,
        notExists(
          tx
            .select({ one: sql`1` })
            .from(workProjectSettings)
            .where(
              and(eq(workProjectSettings.unitId, orgUnits.id), isNotNull(workProjectSettings.archivedAt)),
            ),
        ),
      ),
    )
    .orderBy(asc(orgUnits.name))
    .limit(LIST_MAX.projects);

  // 07.40 (CC-04): only the person's own accounts (member custody, owner = the person); a company, team or named-people
  // account is pooled by the organization, never a service the person connected (RLS keeps member rows owner-only too).
  const connected = await tx
    .selectDistinct({ id: mcpServers.id, name: mcpServers.name })
    .from(connectorAccounts)
    .innerJoin(mcpServers, eq(mcpServers.id, connectorAccounts.serverId))
    .where(
      and(
        eq(connectorAccounts.custody, "member"),
        eq(connectorAccounts.ownerUserId, p.userId),
        eq(connectorAccounts.status, "connected"),
      ),
    )
    .orderBy(asc(mcpServers.name));
  const connectedIds = new Set(connected.map((c) => c.id));
  const canConnect = (await p.perms.decide(tx, person, "connector.connect")).allowed;
  const modes = [...ORG_CREDENTIAL_MODES, ...(canConnect ? PER_MEMBER_MODES : [])];
  const available = modes.length
    ? (
        await tx
          .select({ id: mcpServers.id, name: mcpServers.name })
          .from(mcpServers)
          .where(and(eq(mcpServers.orgEnabled, true), inArray(mcpServers.authMode, [...modes])))
          .orderBy(asc(mcpServers.name))
      ).filter((s) => !connectedIds.has(s.id))
    : [];

  // The live, unflagged profile of (agent, person), read directly (the person's own lens: owner-only rows).
  const [profile] = await tx
    .select({ content: memoryFiles.content })
    .from(memoryFiles)
    .innerJoin(memoryScopes, eq(memoryScopes.id, memoryFiles.scopeId))
    .where(
      and(
        eq(memoryScopes.kind, "personal"),
        eq(memoryScopes.agentId, p.agentId),
        eq(memoryScopes.ownerUserId, p.userId),
        isNull(memoryFiles.deletedAt),
        eq(memoryFiles.outsideContent, false),
        sql`lower(${memoryFiles.path}) = lower(${PROFILE_FILE_NAME})`,
      ),
    )
    .limit(1);

  const context: TurnPersonContext = {
    displayName: cut(member.displayName) || "You",
    timeZone: prefs?.timeZone ? cut(prefs.timeZone, 64) : null,
    orgRole: member.role,
    units: units.map((u) => ({ name: cut(u.name), role: u.role, leads: leadsOf(u.id) })),
    workZoneProjects: projects.map((x) => cut(x.name)),
    connectorsConnected: connected.slice(0, LIST_MAX.connectors).map((c) => cut(c.name)),
    connectorsAvailable: available.slice(0, LIST_MAX.connectors).map((c) => cut(c.name)),
    agentName: cut(agent.name, 80) || "your agent",
    locale: p.locale,
    currentProfile: profile ? cutBytes(profile.content, MEMORY_LIMITS.profileBytes) : null,
    importPath: `/agent/${p.agentId}/import`,
  };
  // The 12 KiB cap (`TURN_PERSON_CONTEXT_BYTES`): drop from the end, least useful first; the profile stays unless its
  // escaped JSON alone is over the cap (below).
  const lists = [
    context.connectorsAvailable,
    context.workZoneProjects,
    context.units,
    context.connectorsConnected,
  ] as unknown[][];
  for (const list of lists) {
    while (list.length > 0 && utf8(JSON.stringify(context)) > TURN_PERSON_CONTEXT_BYTES) list.pop();
  }
  // IN-02: a profile whose JSON escapes alone pass the cap (quotes, backslashes, control characters) is cut from the
  // end until the context fits, never a thrown turn. Each removed byte removes at least one escaped byte.
  for (;;) {
    const over = utf8(JSON.stringify(context)) - TURN_PERSON_CONTEXT_BYTES;
    if (over <= 0 || context.currentProfile === null) break;
    const keep = utf8(context.currentProfile) - over;
    context.currentProfile = keep > 0 ? cutBytes(context.currentProfile, keep) : null;
  }
  return TurnPersonContext.parse(context);
}
