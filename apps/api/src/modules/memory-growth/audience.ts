import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { conversationAudience } from "../agent-channel";
import { BOT_TURN_KINDS, createConversationAccess } from "../chat";
import { memoryResource } from "../organization";
import type { GrowthDeps } from "./index";

export interface GrowthOwner {
  organizationId: string;
  ownerUserId: string;
  agentId: string;
}
export interface GrowthAudience {
  scopeId: string | null;
  unitId: string | null;
  readers: string[];
  reviewers: string[];
}
export async function growthAudience(
  tx: Tx,
  deps: GrowthDeps,
  owner: GrowthOwner,
  scopeId: string | null,
  path?: string,
): Promise<GrowthAudience | null> {
  const { ownerUserId, agentId } = owner;
  if (scopeId === null) return { scopeId, unitId: null, readers: [ownerUserId], reviewers: [] };
  const team = (await deps.memory.listScopes(tx, ownerUserId)).find(
    (s) => s.id === scopeId && s.kind === "unit" && s.unitKind === "team",
  );
  if (!team) return null;
  const { row, facts } = await deps.memory.scopeFacts(tx, scopeId);
  if (!row.unitId) return null;
  const group = async (permission: "memory.read" | "memory.promote") =>
    (
      await deps.perms.usersAllowed(tx, {
        candidates: "members",
        permission,
        resourceFor: (userId) => memoryResource(facts, path, { kind: "user", id: userId }),
      })
    ).sort();
  const readers = await group("memory.read");
  const reviewers = await group("memory.promote");
  if (!readers.includes(ownerUserId) || !reviewers.length) return null;
  const userIds = [...new Set([...readers, ...reviewers])];
  // A rule we cannot enumerate, or a reviewer unable to read the base, is never proof.
  if (
    userIds.length > 200 ||
    !(
      await deps.memory.decideAgentRead(tx, {
        agentId,
        onBehalfOfUserId: ownerUserId,
        scopeId,
        path,
        audience: { userIds, unbounded: false },
      })
    ).allowed
  )
    return null;
  return { scopeId, unitId: row.unitId, readers, reviewers };
}

/** Narrow by destination before the source query selects a body. A team's channel must
 * belong to that very team. A membership row alone is not the channel.read decision. */
export async function growthConversations(
  tx: Tx,
  deps: GrowthDeps,
  owner: GrowthOwner,
  audience: GrowthAudience,
) {
  const access = createConversationAccess(deps.core);
  const allowed = await access.readableIds(tx, owner.ownerUserId, { kinds: BOT_TURN_KINDS });
  if (!audience.scopeId || !allowed.length) return allowed;
  const recipients = new Set([...audience.readers, ...audience.reviewers]);
  const { rows } = await tx.execute<{ id: string }>(sql`select id from app.conversations
   where unit_id=${audience.unitId} and id=any(${`{${allowed.join(",")}}`}::uuid[])
    and kind='channel' and layout='text' and archived_at is null and visibility='private'`);
  const complete: string[] = [];
  for (const { id } of rows) {
    const actual = await conversationAudience(tx, { conversationId: id });
    if (actual.unbounded || [...recipients].some((id) => !actual.userIds.includes(id))) continue;
    complete.push(id);
  }
  let covered = complete;
  for (const id of recipients) {
    if (!covered.length) break;
    if (id === owner.ownerUserId) continue;
    const permitted = new Set(await access.readableIds(tx, id, { kinds: ["channel"] }));
    covered = covered.filter((c) => permitted.has(c));
  }
  return covered;
}
