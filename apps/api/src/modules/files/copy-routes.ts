import { DIRECT_KINDS, FILE_SENTENCES, SendToChatRequest, SendToChatResponse } from "@ocw/contracts";
import { type App, authOf, tenant } from "../../core";
import { gone, HttpError } from "../../lib/errors";
import {
  type AttachmentRow,
  type CopySource,
  createCopiedAttachment,
  ObjectNotFoundError,
  readableAttachment,
  toAttachment,
} from "../artifact";
import { channelResource, createPermissionService } from "../organization";
import type { FilesRouteCtx } from "./index";
import { fileNotFound } from "./saved";

/**
 * The conversations a file can be sent to: those a person posts in through the message route (channels, DMs, group DMs
 * and agent chats). An AI chat is never a target: its composer posts through its own routes (P-10), and the Send to a
 * chat picker never lists one (UI-SPEC § 11.8). Channels plus every direct kind (D-16: decided by the contracts traits).
 */
const TARGET_KINDS = ["channel", ...DIRECT_KINDS] as const;

/** What the decision step answers: an unsent file already in the target, or what the copy step needs to know. */
type Decided =
  | { kind: "as_is"; row: AttachmentRow }
  | { kind: "copy"; sourceAttachment: AttachmentRow | null };

/**
 * Send to a chat (07.25-28; D-02, D-03, D-33, D-44; UI-SPEC R18, § 11.8; AGS3-07, AGS3-08): a server-side copy of a chat
 * attachment or a Saved file into a conversation the viewer can post in, as a ready, unsent attachment the web hands to
 * that chat's composer. The person still presses Send; a copy nobody sends is swept after 24 h (the copy arm of the
 * attachment sweep).
 *
 * `POST /files/send-to-chat { ref, conversationId }` → `{ attachment }`.
 *
 * Who decides, in this order, as the viewer:
 * 1. A memory or sandbox ref → 422 `copy_not_supported` (D-44: only stored objects are copied; those are downloaded or
 *    saved to memory instead).
 * 2. The target, in one tenant transaction, exactly like posting a message with a file: the resolver's `channel.read`
 *    (`access.readable`, hidden = missing = 404), archived → 410 `channel_archived`, the post right hidden as 404, and
 *    `attachment.upload` (the upload route's own decision, so a copy is never a way around it).
 * 3. The source, as the viewer through the one FileRef resolver (`fileRefs.copySource`: chat's attachment read rule or
 *    the Saved owner); unreadable and missing are the same 404 `file_not_found`. The viewer's own unsent file already in
 *    the target (a second click) is answered as is; a file already sent there is copied anew, since a sent file can
 *    never join another message.
 * 4. The copy, outside any transaction (artifact's draft-mode copy: pending → objects copied under the copy's
 *    own id-only keys → ready). An image's renditions are copied with it, so the copy keeps its preview.
 *
 * Posting the message later re-decides everything (the message route's post right and the uploader-only link rule).
 * No audit row: copying a file the viewer reads into a conversation they post in is not a sensitive action; the message
 * that carries it is the record (D-37). Nothing here logs a name.
 */
export function registerCopyRoutes(app: App, ctx: FilesRouteCtx): void {
  const { core } = ctx;
  const perms = createPermissionService(core);

  app.post(
    "/files/send-to-chat",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: { tags: ["files"], body: SendToChatRequest, response: { 200: SendToChatResponse } },
    },
    async (req): Promise<SendToChatResponse> => {
      const { ref, conversationId } = req.body;
      if (ref.root === "memory" || ref.root === "sandbox") {
        throw new HttpError(422, "copy_not_supported", FILE_SENTENCES.copy_not_supported);
      }
      const { storage, fileRefs } = ctx;
      if (!storage || !fileRefs) {
        throw new HttpError(503, "attachments_disabled", "File attachments are not configured");
      }
      const { organizationId, userId } = authOf(req);

      const decided = await core.db.withTenant(tenant(req), async (tx): Promise<Decided> => {
        const { conv, facts } = await ctx.access.readable(req, tx, conversationId, {
          kinds: TARGET_KINDS,
          notFoundMessage: "Conversation not found",
        });
        if (conv.archivedAt) throw gone("This conversation is archived", "channel_archived");
        await perms.assertCan(req, tx, "channel.post", channelResource(facts), { hideAs404: true });
        await perms.assertCan(req, tx, "attachment.upload", channelResource(facts));
        if (ref.root !== "attachment") return { kind: "copy", sourceAttachment: null };
        const row = await readableAttachment(tx, { conversations: ctx.access, userId }, ref.attachmentId);
        if (!row) throw fileNotFound();
        // Readable and unsent means it is the viewer's own upload: already in this chat's next message.
        if (row.conversationId === conv.id && row.messageId === null) return { kind: "as_is", row };
        return { kind: "copy", sourceAttachment: row };
      });
      if (decided.kind === "as_is") return { attachment: toAttachment(decided.row) };

      const found = await fileRefs.copySource({ organizationId, userId }, ref);
      if (!found) throw fileNotFound();
      const from = decided.sourceAttachment;
      const source: CopySource =
        from && found.copiedFromKind === "attachment"
          ? {
              ...found,
              hasRenditions: from.hasRenditions,
              width: from.width,
              height: from.height,
              largeBytes: from.largeBytes,
              sourceAttachment: { conversationId: from.conversationId, attachmentId: from.id },
            }
          : found;
      try {
        const { attachment } = await createCopiedAttachment({
          db: core.db,
          storage,
          organizationId,
          conversationId,
          uploadedBy: userId,
          source,
          copiedFromKind: found.copiedFromKind,
        });
        return { attachment: toAttachment(attachment) };
      } catch (err) {
        // The source's bytes were purged between the decision and the copy: the file isn't available anymore.
        if (err instanceof ObjectNotFoundError) throw fileNotFound();
        throw err;
      }
    },
  );
}
