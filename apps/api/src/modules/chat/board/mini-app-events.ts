import type { Tx } from "@ocw/db";
import type { ChatDeps } from "../service";

export type MiniAppBoardChange = { channelId: string } & (
  | { kind: "rows" }
  | { kind: "policy" }
  | { kind: "fields"; fields: string[] }
  | { kind: "access"; userId?: string }
  | { kind: "destination"; defaultColumn: string | null }
);
type Observer = (tx: Tx, event: MiniAppBoardChange) => Promise<void>;
const observers = new WeakMap<ChatDeps["realtime"], Observer>();

/** An observer sees field names and stable ids in-process only. The Chat transaction owns
 * both the change and its invalidations. Nothing is published before it commits. */
export function observeMiniAppBoards(realtime: ChatDeps["realtime"], observer: Observer) {
  observers.set(realtime, observer);
  return () => {
    if (observers.get(realtime) === observer) observers.delete(realtime);
  };
}
export async function notifyMiniAppBoards(tx: Tx, realtime: ChatDeps["realtime"], event: MiniAppBoardChange) {
  await observers.get(realtime)?.(tx, event);
}

import { conversationMembers } from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import { channelResource, orgResource, type PermissionService } from "../../organization";
import { channelFacts, getConversation } from "../service";

/** The regular channel decision, batched for the exact set of current viewers.
 * A board is always a channel. Only membership role varies between its viewers. */
export async function miniAppBoardAudience(
  tx: Tx,
  perms: PermissionService,
  channelId: string,
  users: string[],
) {
  const read = new Set<string>(),
    write = new Set<string>();
  if (!users.length) return { read, write };
  const conv = await getConversation(tx, channelId, ["channel"]);
  if (conv?.layout !== "board" || conv.archivedAt) return { read, write };
  const facts = await channelFacts(tx, conv, { kind: "user", id: users[0]! });
  const memberships = await tx
    .select({ id: conversationMembers.memberId, role: conversationMembers.role })
    .from(conversationMembers)
    .where(
      and(
        eq(conversationMembers.conversationId, channelId),
        eq(conversationMembers.memberKind, "user"),
        inArray(conversationMembers.memberId, users),
      ),
    );
  const roles = new Map(memberships.map((r) => [r.id, r.role]));
  const decider = await perms.usersDecider(tx, users);
  const resource = (id: string) => channelResource({ ...facts, viewerRole: roles.get(id) ?? null });
  const enabled = decider.allowed(users, "mini_app.use", orgResource);
  for (const id of decider.allowed(enabled, "channel.read", resource)) read.add(id);
  for (const id of decider.allowed([...read], "channel.post", resource)) write.add(id);
  return { read, write };
}
