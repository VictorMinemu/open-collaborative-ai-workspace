import {
  canonicalJson,
  isAiChatKind,
  MODULE_CATALOG,
  WorkLaunchSource,
  WorkOriginIntent,
} from "@ocw/contracts";
import { conversationMembers, conversations, messages, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { notFound } from "../../lib/errors";
import { channelResource, createPermissionService, orgResource } from "../organization";
import { readableConversation } from "./access";
import { channelFacts } from "./service";

// A result in a thread must be a direct child of that root. Never infer the
// requested thread from a reply. Reply counts do not change the root's identity.
async function activeMessage(tx: Tx, conversationId: string, id: string, parent: string | null) {
  const [row] = await tx
    .select({ id: messages.id, edited: sql<string | null>`${messages.editedAt}::text` })
    .from(messages)
    .where(
      and(
        eq(messages.id, id),
        eq(messages.conversationId, conversationId),
        parent ? eq(messages.threadId, parent) : isNull(messages.threadId),
        isNull(messages.deletedAt),
        inArray(messages.status, ["sent", "completed"]),
      ),
    )
    .for("share");
  if (!row) throw notFound();
  return row;
}

/** Resolve as the person on the current tenant transaction. No destination rights are inferred here. */
export async function resolveWorkOrigin(
  core: Core,
  tx: Tx,
  input: WorkLaunchSource,
  action: WorkOriginIntent,
) {
  const { organizationId, userId } = tenantOf(tx);
  const parsed = WorkLaunchSource.safeParse(input);
  const intent = WorkOriginIntent.safeParse(action);
  if (!userId || !parsed.success || isAiChatKind(parsed.data.kind) || !intent.success) throw notFound();
  const source = parsed.data;
  const { conversationId } = source;
  const [channel] = await tx
    .select({ conv: conversations, version: sql<string>`xmin::text` })
    .from(conversations)
    .where(
      and(
        eq(conversations.id, conversationId),
        eq(conversations.kind, "channel"),
        eq(conversations.layout, "text"),
        isNull(conversations.archivedAt),
      ),
    )
    .for("share");
  if (!channel?.conv.name) throw notFound();

  // A public reader need not have joined. A leave and rejoin changes the
  // generation, while a read marker or preference update does not.
  const [membership] = await tx
    .select({ role: conversationMembers.role, joined: sql<string>`${conversationMembers.joinedAt}::text` })
    .from(conversationMembers)
    .where(
      and(
        eq(conversationMembers.conversationId, conversationId),
        eq(conversationMembers.memberKind, "user"),
        eq(conversationMembers.memberId, userId),
      ),
    )
    .for("share");
  if (!(await readableConversation(tx, userId, conversationId, ["channel"]))) throw notFound();
  const users = await createPermissionService(core).usersDecider(tx, [userId]);
  if (!users.allowed([userId], MODULE_CATALOG.work_zone.entry, orgResource).length) throw notFound();
  if (intent.data.kind === "post") {
    const facts = await channelFacts(tx, channel.conv, { kind: "user", id: userId });
    if (!membership || !users.allowed([userId], "channel.post", () => channelResource(facts)).length)
      throw notFound();
  }

  const root =
    source.kind === "thread" ? await activeMessage(tx, conversationId, source.threadRootId, null) : null;
  const messageId = intent.data.kind === "read" ? (intent.data.messageId ?? root?.id ?? null) : null;
  const target =
    messageId && messageId !== root?.id
      ? await activeMessage(tx, conversationId, messageId, root?.id ?? null)
      : null;
  const revision = sha256Hex(
    canonicalJson([organizationId, userId, source, channel.version, membership ?? null, root, target]),
  );
  return intent.data.kind === "read"
    ? { source, messageId, revision }
    : { source, name: channel.conv.name, revision };
}
