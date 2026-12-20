import { ReviewIdentity, reviewChoices, reviewTimeLabel } from "@ocw/contracts";
import { conversationMembers, conversations, type Tx } from "@ocw/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { channelResource, createPermissionService } from "../organization";
import type { ConversationAccess } from "./access";
import { channelFacts, getChannel } from "./service";

export async function sharingChannels(access: ConversationAccess, tx: Tx, owner: string) {
  const ids = await access.readableIds(tx, owner, { kinds: ["channel"] });
  const rows = await tx
    .select({
      id: conversations.id,
      name: conversations.name,
      visibility: conversations.visibility,
      createdAt: conversations.createdAt,
    })
    .from(conversations)
    .where(and(inArray(conversations.id, ids), isNull(conversations.archivedAt)))
    .orderBy(asc(conversations.name), asc(conversations.id));
  const active = rows.flatMap(({ id, name, visibility, createdAt }) => {
    const checked = ReviewIdentity.safeParse({ id, name });
    return checked.success ? [{ ...checked.data, visibility, createdAt }] : [];
  });
  return reviewChoices(
    active,
    (c) => `${c.visibility === "public" ? "Public" : "Private"} · created ${reviewTimeLabel(c.createdAt)}`,
  );
}

/** Reuse channelFacts and the resolver in bulk. A public channel can have readers who have never posted. */
export async function sharingChannelReaders(
  core: Core,
  tx: Tx,
  owner: string,
  id: string,
  people: readonly string[],
) {
  const conv = await getChannel(tx, id);
  if (!conv || conv.archivedAt || !conv.name) return null;
  const facts = await channelFacts(tx, conv, { kind: "user", id: owner });
  const rows = await tx
    .select({
      id: conversationMembers.memberId,
      role: conversationMembers.role,
      stamp: sql<string>`xmin::text`,
    })
    .from(conversationMembers)
    .where(and(eq(conversationMembers.memberKind, "user"), eq(conversationMembers.conversationId, id)));
  const roster = new Map(rows.map((row) => [row.id, row]));
  const users = await createPermissionService(core).usersDecider(tx, [owner, ...people]);
  if (!users.allowed([owner], "channel.read", () => channelResource(facts)).length) return null;
  const readers = users.allowed(people, "channel.read", (userId) =>
    channelResource({ ...facts, viewerRole: roster.get(userId)?.role ?? null }),
  );
  return {
    name: conv.name,
    members: readers.map((id) => ({ id, stamp: roster.get(id)?.stamp ?? "public" })),
  };
}
