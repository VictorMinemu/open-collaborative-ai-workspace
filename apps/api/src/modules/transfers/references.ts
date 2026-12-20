import {
  BOT_HISTORY_EXCLUDED_STATES,
  FileLocator,
  ReviewDigest,
  ReviewLabel,
  type SharedFileRef,
  type TransferDestination,
  type TransferDraft,
  type TransferLinks,
  type TransferReview,
} from "@ocw/contracts";
import {
  attachments,
  botChatQueue,
  memoryFiles,
  memoryScopes,
  messageFileRefs,
  messages,
  type Tx,
  tenantOf,
  transferOrigins,
} from "@ocw/db";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { authOf, type Core } from "../../core";
import type { FileDescription } from "../../lib/file-refs";
import { createConversationAccess, type ReviewedMessage, storedSharedPointer } from "../chat";
import { changed, digest, unavailable } from "./audience";

type Selection = TransferDraft["references"];
export type TransferredLink = ReviewedMessage["links"][number];
type Source = { conversationId: string; taskMessageId: string | null };
const fileVersion = (ref: FileLocator, file: FileDescription) =>
  digest([ref, file.name, file.version, file.sha256 ?? null, file.contentType, file.size]);
/** Candidates are visible, already-persisted attachments or shared memory references on the author's own messages.
 * Never dereference a private Saved original, a sandbox, an object URL or a file named by the request. */
async function candidates(tx: Tx, source: Source, userId: string, selection?: Selection) {
  if (selection && !selection.length) return [];
  const ids = selection?.map((r) => r.id);
  const visible = and(
    eq(messages.conversationId, source.conversationId),
    eq(messages.authorKind, "user"),
    eq(messages.authorId, userId),
    isNotNull(messages.sessionId),
    inArray(messages.clientKind, ["web", "desktop", "mobile"]),
    isNull(messages.deletedAt),
    isNull(messages.originKind),
    isNull(messages.invokedSkill),
    isNull(messages.answersQuestionId),
    isNull(messages.systemEvent),
    eq(messages.status, "sent"),
    sql`not exists (select from ${botChatQueue} where ${botChatQueue.messageId}=${messages.id} and ${botChatQueue.state} in ${[...BOT_HISTORY_EXCLUDED_STATES]})`,
    source.taskMessageId ? eq(messages.id, source.taskMessageId) : undefined,
  );
  const files = await tx
    .select({ id: attachments.id })
    .from(attachments)
    .innerJoin(
      messages,
      and(eq(attachments.messageId, messages.id), eq(attachments.conversationId, messages.conversationId)),
    )
    .where(
      and(
        visible,
        eq(attachments.uploaderId, userId),
        eq(attachments.status, "ready"),
        isNotNull(attachments.sha256),
        ids ? inArray(attachments.id, ids) : undefined,
      ),
    )
    .orderBy(desc(messages.seq), attachments.id)
    .limit(50)
    .for("share");
  const memory = await tx
    .select({ id: messageFileRefs.id, fileId: memoryFiles.id })
    .from(messageFileRefs)
    .innerJoin(
      messages,
      and(
        eq(messages.id, messageFileRefs.messageId),
        eq(messages.conversationId, messageFileRefs.conversationId),
      ),
    )
    .innerJoin(memoryFiles, eq(memoryFiles.id, messageFileRefs.memoryFileId))
    .innerJoin(memoryScopes, eq(memoryFiles.scopeId, memoryScopes.id))
    .where(
      and(
        visible,
        eq(messageFileRefs.createdBy, userId),
        eq(messageFileRefs.root, "memory"),
        isNull(memoryFiles.deletedAt),
        isNull(memoryFiles.personalOwnerUserId),
        inArray(memoryScopes.kind, ["unit", "org"]),
        ids ? inArray(messageFileRefs.id, ids) : undefined,
      ),
    )
    .orderBy(desc(messages.seq), messageFileRefs.id)
    .limit(50)
    .for("share");
  const pointers = await tx
    .select({
      id: messageFileRefs.id,
      root: messageFileRefs.root,
      sharedItemId: messageFileRefs.sharedItemId,
      sharedGeneration: messageFileRefs.sharedGeneration,
      sharedVersion: messageFileRefs.sharedVersion,
    })
    .from(messageFileRefs)
    .innerJoin(
      messages,
      and(
        eq(messages.id, messageFileRefs.messageId),
        eq(messages.conversationId, messageFileRefs.conversationId),
      ),
    )
    .where(
      and(
        visible,
        eq(messageFileRefs.createdBy, userId),
        eq(messageFileRefs.root, "shared"),
        ids ? inArray(messageFileRefs.id, ids) : undefined,
      ),
    )
    .orderBy(desc(messages.seq), messageFileRefs.id)
    .limit(50)
    .for("share");
  return [
    ...pointers.flatMap((p) => {
      const ref = storedSharedPointer(p);
      return ref ? [{ id: p.id, ref }] : [];
    }),
    ...files.map(({ id }) => ({ id, ref: { root: "attachment" as const, attachmentId: id } })),
    ...memory.map(({ id, fileId }) => ({ id, ref: { root: "memory" as const, fileId } })),
  ];
}

export async function transferReferences(
  core: Core,
  tx: Tx,
  source: Source,
  userId: string,
  selection?: Selection,
  destination?: TransferDestination,
) {
  const references: TransferReview["references"] = [];
  const links: TransferredLink[] = [];
  const resolver = core.fileRefs;
  if (!resolver) return { references, links };
  const viewer = { organizationId: tenantOf(tx).organizationId, userId };
  const available = await candidates(tx, source, userId, selection);
  const ordered = selection
    ? selection.flatMap((selected) => available.filter((file) => file.id === selected.id))
    : available;
  for (const { id, ref } of ordered) {
    if (ref.root === "shared") {
      // No tool-independent path to a bot. Each person must already have this
      // projection, including the same generation, before seeing its label.
      if (destination?.kind === "handoff") continue;
      const item = await resolver.resolveSharedItem?.(viewer, ref, tx);
      if (!item || !ReviewLabel.safeParse(item.file.name).success) continue;
      const revision = digest([ref, item.digest, item.file.name]);
      if (destination) {
        const other = await resolver.resolveSharedItem?.({ ...viewer, userId: destination.userId }, ref);
        if (!other || digest([ref, other.digest, other.file.name]) !== revision) continue;
      }
      if (selection && !selection.some((s) => s.id === id && s.revision === revision)) throw changed();
      references.push({ id, revision, label: item.file.name });
      links.push({ ref, revision });
      if (!selection && references.length === 100) break;
      continue;
    }
    const file = await resolver.describe(viewer, ref);
    if (!file?.version || !ReviewLabel.safeParse(file.name).success) continue;
    const revision = fileVersion(ref, file);
    if (destination) {
      const shared =
        destination.kind === "invite"
          ? await resolver.describe({ ...viewer, userId: destination.userId }, ref)
          : await resolver.describeForBot?.(viewer, destination.agentId, ref);
      if (!shared?.version || fileVersion(ref, shared) !== revision) continue;
    }
    if (selection && !selection.some((handle) => handle.id === id && handle.revision === revision))
      throw changed();
    references.push({ id, revision, label: file.name });
    links.push({ ref, revision });
    if (!selection && references.length === 100) break;
  }
  return { references, links };
}

// Re-resolve every link as its actual current reader. An absent link contributes
// no name, placeholder, hidden count or stale source pointer.
export async function reviewedLinks(
  core: Core,
  req: FastifyRequest,
  tx: Tx,
  id: string,
): Promise<TransferLinks> {
  const [row] = await tx
    .select({
      conversationId: messages.conversationId,
      authorId: messages.authorId,
      links: transferOrigins.links,
    })
    .from(transferOrigins)
    .innerJoin(
      messages,
      and(
        eq(messages.id, transferOrigins.messageId),
        eq(messages.conversationId, transferOrigins.conversationId),
      ),
    )
    .where(and(eq(transferOrigins.messageId, id), isNull(messages.deletedAt)));
  if (!row) throw unavailable();
  await createConversationAccess(core).readable(req, tx, row.conversationId, {
    kinds: ["channel", "ai_chat"],
  });
  const viewer = authOf(req);
  const links: TransferLinks["links"] = [];
  if (!core.fileRefs) return { links };
  const shared: SharedFileRef[] = [];
  const resolved = new Set<string>();
  for (const item of row.links) {
    const record = z.strictObject({ ref: FileLocator, revision: ReviewDigest }).safeParse(item);
    if (!record.success) continue;
    const { ref, revision } = record.data;
    if (ref.root === "shared") {
      if (!row.authorId || resolved.has(revision)) continue;
      const item = await core.fileRefs.resolveSharedItem?.(viewer, ref, tx);
      if (!item || digest([ref, item.digest, item.file.name]) !== revision) continue;
      if (
        row.authorId !== viewer.userId &&
        !(await core.fileRefs.resolveSharedItem?.(
          { organizationId: viewer.organizationId, userId: row.authorId },
          ref,
        ))
      )
        continue;
      resolved.add(revision);
      shared.push(ref);
      continue;
    }
    if ((ref.root !== "attachment" && ref.root !== "memory") || resolved.has(revision)) continue;
    const file = await core.fileRefs.describe(viewer, ref);
    if (!file?.version || !ReviewLabel.safeParse(file.name).success || fileVersion(ref, file) !== revision)
      continue;
    resolved.add(revision);
    links.push({ readable: true, root: ref.root, name: file.name, ref, agentId: null });
  }
  return shared.length ? { links, shared } : { links };
}
