import { Id, memoryPathKey } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { memberDirectory, orgResource, type PermissionService } from "../organization";
import type { MemoryActor, MemoryAudience } from "./access";

/** Only a stable directory id in the canonical top-level folder has person semantics. */
export function personPathId(path: string): string | null {
  const id = /^people\/([\da-f-]+)\.md$/u.exec(memoryPathKey(path))?.[1];
  return id && Id.safeParse(id).success ? id : null;
}

export async function directoryReaders(perms: PermissionService, tx: Tx, candidates: readonly string[]) {
  return perms.usersAllowed(tx, {
    candidates: [...new Set(candidates)],
    permission: "member.read",
    resourceFor: orgResource,
  });
}

/** Agents already need their own memory.read plus that of the asker. Directory visibility
 * also has to hold for the asker and every person who will see the result. */
export async function visiblePersonPaths(
  perms: PermissionService,
  tx: Tx,
  actor: MemoryActor,
  paths: readonly string[],
  audience?: MemoryAudience,
) {
  const people = new Map<string, string>();
  const ids = new Set(paths.map(personPathId).filter((p): p is string => p !== null));
  if (!ids.size || audience?.unbounded) return people;
  const human =
    actor.kind === "user"
      ? actor.userId
      : actor.kind === "system"
        ? tenantOf(tx).userId
        : actor.onBehalfOfUserId;
  if (!human) return people;
  const viewers = new Set([human, ...(audience?.userIds ?? [])]);
  const decider = tenantOf(tx).userId;
  if (actor.kind === "approved" && decider) viewers.add(decider);
  if ((await directoryReaders(perms, tx, [...viewers])).length !== viewers.size) return people;
  const members = await memberDirectory(tx);
  for (const id of ids) {
    const person = members.get(id);
    if (person?.status === "active") people.set(id, person.displayName);
  }
  return people;
}

export async function visiblePersonPath(
  perms: PermissionService,
  tx: Tx,
  actor: MemoryActor,
  path: string,
  audience?: MemoryAudience,
): Promise<boolean> {
  const id = personPathId(path);
  return !id || (await visiblePersonPaths(perms, tx, actor, [path], audience)).has(id);
}

export async function filterPersonPaths<T>(
  perms: PermissionService,
  tx: Tx,
  actor: MemoryActor,
  items: readonly T[],
  path: (item: T) => string,
): Promise<T[]> {
  const visible = await visiblePersonPaths(perms, tx, actor, items.map(path));
  return items.filter((item) => {
    const id = personPathId(path(item));
    return !id || visible.has(id);
  });
}
