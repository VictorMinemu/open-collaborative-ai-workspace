import { ReviewIdentity, reviewChoices, reviewMemberDetail } from "@ocw/contracts";
import { orgMembers, orgUnits, type Tx, unitMemberships } from "@ocw/db";
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { orgResource, unitResource, userResource } from "./permissions/policy";
import { createPermissionService } from "./permissions/service";

export async function sharingPeople(tx: Tx, owner: string, only?: readonly string[]) {
  return tx
    .select({
      id: orgMembers.userId,
      name: orgMembers.displayName,
      role: orgMembers.role,
      joinedAt: orgMembers.joinedAt,
      stamp: sql<string>`xmin::text`,
    })
    .from(orgMembers)
    .where(
      and(
        isNull(orgMembers.deactivatedAt),
        ne(orgMembers.userId, owner),
        only ? inArray(orgMembers.userId, [...only]) : undefined,
      ),
    )
    .orderBy(asc(orgMembers.userId));
}

/** A team contains only its direct people. Its inherited authority still applies to every decision. */
export async function sharingTeam(tx: Tx, id: string) {
  const [team] = await tx
    .select()
    .from(orgUnits)
    .where(and(eq(orgUnits.id, id), eq(orgUnits.kind, "team")));
  if (!team) return null;
  const members = await tx
    .select({ id: unitMemberships.userId, stamp: sql<string>`xmin::text` })
    .from(unitMemberships)
    .where(eq(unitMemberships.unitId, id))
    .orderBy(asc(unitMemberships.userId));
  return { team, members };
}

export async function sharePrincipals(
  core: Core,
  tx: Tx,
  owner: string,
  readers: readonly string[],
  team?: typeof orgUnits.$inferSelect,
) {
  const users = await createPermissionService(core).usersDecider(tx, [owner, ...readers]);
  const self = [owner];
  const eligible = (ids: readonly string[]) => {
    const live = users.allowed(ids, "account.manage", (id) => userResource(id, id));
    return team ? users.allowed(live, "unit.read", () => unitResource(team)) : live;
  };
  const allowed =
    eligible(self).length === 1 &&
    users.allowed(self, "member.read", orgResource).length === 1 &&
    users.allowed(self, "org.read", orgResource).length === 1;
  return { allowed, readers: new Set(allowed ? eligible(readers) : []) };
}
export async function sharingDirectory(core: Core, tx: Tx, owner: string) {
  const people = await sharingPeople(tx, owner);
  const gate = await sharePrincipals(
    core,
    tx,
    owner,
    people.map((p) => p.id),
  );
  if (!gate.allowed) return null;
  const teams = await tx
    .select()
    .from(orgUnits)
    .where(eq(orgUnits.kind, "team"))
    .orderBy(asc(orgUnits.name), asc(orgUnits.id));
  const users = await createPermissionService(core).usersDecider(tx, [owner]);
  const visible = teams.filter((t) => users.allowed([owner], "unit.read", () => unitResource(t)).length);
  const readable = ({ id, name }: { id: string; name: string }) =>
    ReviewIdentity.safeParse({ id, name }).success;
  return {
    people: reviewChoices(
      people
        .filter((p) => gate.readers.has(p.id) && readable(p))
        .sort((a, b) => a.name.localeCompare(b.name)),
      reviewMemberDetail,
    ),
    teams: reviewChoices(visible.filter(readable), (t) => `@${t.handle}`),
  };
}
