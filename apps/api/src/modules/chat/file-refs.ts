import { type AboutFile, FILE_SENTENCES, type FileRef, isFlatKind } from "@ocw/contracts";
import { messageFileRefs, messages, type TenantDb, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import type { FileCopySource, FileDescription, FileViewer } from "../../lib/file-refs";
import { createCopiedAttachment, type ObjectStorage } from "../artifact";
import type { ConversationRow } from "./service";

/**
 * Phase 07.25-29 (D-19, D-20, D-30, D-44; ADR-0061): the file a question is about. A person's post (a message, or the
 * first message of a new agent chat) may carry one `FileRef`. Chat never reads another module's files: the reference is
 * decided as the asker through `core.fileRefs` (each root by the module that owns it) before any transaction opens, and
 * the server then turns it into something the asked bot reads with its own decided tools:
 *
 * - a chat attachment the turn already reads (in a flat conversation, or the question's own thread) is referenced as it
 *   is; any other attachment, and a Saved file, becomes a server-side copy attached to the question (`ocw_attachment_read`
 *   then reads it under its same-thread rule);
 * - a sandbox file is named by its path (`ocw_sandbox_read`, the bot's own sandbox), a memory file by its scope and path
 *   (the memory read tool and its audience rule). Neither is ever copied, and nothing is widened.
 *
 * The reference is stored once per message (`message_file_refs`, ids and root-relative paths only) and the bot is told
 * about it from that row (`aboutFile` on the delivery). The server never puts file contents into a prompt.
 */

/** A reference decided as the asker, ready to be posted. */
export interface ResolvedFileRef {
  ref: FileRef;
  description: FileDescription;
  /** Where a copy starts (attachment and Saved roots); null for sandbox and memory files. */
  copySource: FileCopySource | null;
  /**
   * The objects written for this reference's copy, filled by `prepareFileRef`. The route removes them when its
   * transaction fails (nothing references them then).
   */
  objectKeys: string[];
}

/** What a question tells its bot (`aboutFile`), and which bot alone may hear it. */
export interface QuestionFile {
  about: AboutFile;
  /** A sandbox file is named only to the bot whose sandbox holds it; null = every bot the question reaches. */
  onlyAgentId: string | null;
}

/** The reference row without its message (written by `postMessage` once the message exists). */
export type FileRefRow = Pick<
  typeof messageFileRefs.$inferInsert,
  "root" | "attachmentId" | "savedFileId" | "agentId" | "path" | "memoryFileId" | "memoryScopeId" | "name"
>;

/** What `postMessage` writes with the question: the row, the copy it links, and what the bot is told. */
export interface PreparedFileRef {
  row: FileRefRow;
  /** The server-made copy to link to the question; null when the file is referenced where it is. */
  copiedAttachmentId: string | null;
  question: QuestionFile;
}

/** Display names are untrusted text, at most 255 characters wherever they are stored or sent. */
const NAME_MAX = 255;
function displayName(name: string): string {
  const chars = Array.from(name.trim());
  const cut = chars.slice(0, NAME_MAX).join("");
  return cut.length > 0 ? cut : "file";
}

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** 404 `file_not_found` with its fixed sentence: missing, unreadable and malformed are the same answer. */
export const fileNotFound = () => notFound(FILE_SENTENCES.file_not_found, "file_not_found");

/**
 * The question's file as the asker, or null when they may not read it (the caller answers 404 `file_not_found`
 * before anything is written). Outside any transaction: the resolver opens its own as the viewer.
 */
export async function resolveQuestionFile(
  core: Core,
  viewer: FileViewer,
  ref: FileRef,
): Promise<ResolvedFileRef | null> {
  const refs = core.fileRefs;
  if (!refs) throw new Error("core.fileRefs is not set");
  const description = await refs.describe(viewer, ref);
  if (!description) return null;
  let copySource: FileCopySource | null = null;
  if (ref.root === "attachment" || ref.root === "saved") {
    copySource = await refs.copySource(viewer, ref);
    // Gone between the two reads: the same answer as unreadable.
    if (!copySource) return null;
  }
  return { ref, description, copySource, objectKeys: [] };
}

/**
 * Whether the asked bot's turn already reads `attachmentId` where it is: an attachment of this very post, or one linked
 * to a live message the turn reads (the whole conversation when it is flat, else the question's thread).
 */
async function readsInPlace(
  tx: Tx,
  input: {
    conv: ConversationRow;
    file: ResolvedFileRef;
    threadRootId: string | null;
    attachmentIds: readonly string[];
  },
): Promise<boolean> {
  const { conv, file } = input;
  if (file.ref.root !== "attachment") return false;
  if (input.attachmentIds.includes(file.ref.attachmentId)) return true;
  const at = file.description.locator;
  if (at?.root !== "attachment" || at.conversationId !== conv.id || !at.messageId) return false;
  if (isFlatKind(conv.kind)) return true;
  // A channel turn reads one thread (the root and its replies): a top-level question roots its own thread.
  if (!input.threadRootId) return false;
  const [m] = await tx
    .select({ id: messages.id, threadId: messages.threadId })
    .from(messages)
    .where(eq(messages.id, at.messageId))
    .limit(1);
  return m !== undefined && (m.id === input.threadRootId || m.threadId === input.threadRootId);
}

/**
 * Turns a decided reference into what the question carries, in the posting transaction (after the post decision):
 * the reference row, the copy to link (made here, in the copy's in-transaction mode, because a new agent
 * chat's conversation exists only inside its creating transaction), and what the bot is told. The copy's object keys
 * are pushed onto `file.objectKeys` so the route removes them if the transaction fails.
 */
export async function prepareFileRef(
  tx: Tx,
  deps: { db: Pick<TenantDb, "withTenant">; storage: ObjectStorage | null },
  input: {
    conv: ConversationRow;
    file: ResolvedFileRef;
    viewerId: string;
    threadRootId: string | null;
    attachmentIds: readonly string[];
  },
): Promise<PreparedFileRef> {
  const { conv, file } = input;
  const { ref, description } = file;
  const name = displayName(description.name);
  switch (ref.root) {
    case "sandbox":
      return {
        row: { root: "sandbox", agentId: ref.agentId, path: ref.path, name },
        copiedAttachmentId: null,
        question: { about: { root: "sandbox", name, path: ref.path }, onlyAgentId: ref.agentId },
      };
    case "memory": {
      const at = description.locator;
      if (at?.root !== "memory") throw new Error("a memory description carries its scope and path");
      return {
        row: { root: "memory", memoryFileId: ref.fileId, memoryScopeId: at.scopeId, path: at.path, name },
        copiedAttachmentId: null,
        question: {
          about: { root: "memory", name: displayName(baseName(at.path)), scopeId: at.scopeId, path: at.path },
          onlyAgentId: null,
        },
      };
    }
    case "attachment":
    case "saved": {
      if (ref.root === "attachment" && (await readsInPlace(tx, input))) {
        return {
          row: { root: "attachment", attachmentId: ref.attachmentId, name },
          copiedAttachmentId: null,
          question: {
            about: { root: "attachment", name, attachmentId: ref.attachmentId },
            onlyAgentId: null,
          },
        };
      }
      const source = file.copySource;
      if (!source) throw new Error("an attachment or Saved reference carries its copy source");
      // Files (CHAT-12) need object storage; without it nothing can be copied, so say why (P-10).
      if (!deps.storage)
        throw new HttpError(503, "attachments_disabled", "File attachments are not configured");
      const copy = await createCopiedAttachment({
        db: deps.db,
        storage: deps.storage,
        organizationId: conv.organizationId,
        conversationId: conv.id,
        uploadedBy: input.viewerId,
        source,
        copiedFromKind: source.copiedFromKind,
        tx,
      });
      file.objectKeys.push(...copy.objectKeys);
      const copyId = copy.attachment.id;
      const copyName = displayName(copy.attachment.filename);
      return {
        row:
          ref.root === "saved"
            ? { root: "saved", savedFileId: ref.savedFileId, attachmentId: copyId, name: copyName }
            : { root: "attachment", attachmentId: copyId, name: copyName },
        copiedAttachmentId: copyId,
        question: { about: { root: ref.root, name: copyName, attachmentId: copyId }, onlyAgentId: null },
      };
    }
  }
}

/** Records a question's reference, in the message's transaction (one row per message: `message_file_refs_message_uq`). */
export async function writeMessageFileRef(
  tx: Tx,
  row: FileRefRow & { organizationId: string; conversationId: string; messageId: string; createdBy: string },
): Promise<void> {
  await tx.insert(messageFileRefs).values(row);
}

/**
 * Removes the objects a failed post's copy wrote (best effort: the copy's row rolled back with the transaction, so
 * nothing references them). Only ids reach the log.
 */
export async function dropCopiedObjects(
  core: Core,
  storage: ObjectStorage | null,
  file: ResolvedFileRef | undefined,
): Promise<void> {
  if (!storage || !file || file.objectKeys.length === 0) return;
  const keys = file.objectKeys.splice(0);
  try {
    await storage.remove(keys);
  } catch (err) {
    core.log.warn(
      { err: { name: (err as Error)?.name }, objects: keys.length },
      "could not remove the copy of a question that was not posted",
    );
  }
}
