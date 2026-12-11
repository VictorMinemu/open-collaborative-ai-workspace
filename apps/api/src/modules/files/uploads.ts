import { FILE_LIMITS, IdParams, type UploadItem, UploadsList, UploadsQuery } from "@ocw/contracts";
import { z } from "zod";
import { type App, authOf, tenant } from "../../core";
import { badRequest, HttpError, notFound } from "../../lib/errors";
import { type AttachmentListCursor, listConversationAttachments } from "../artifact";
import { agentConversationIds, ownPersonalAgent } from "../chat";
import { createPermissionService } from "../organization";
import type { FilesRouteCtx } from "./index";

/** Opaque keyset cursor of the list: the last row's creation time (microseconds, as text) and attachment id. */
const UploadsCursor = z.strictObject({ t: z.string().min(1).max(64), i: z.uuid() });
type UploadsCursor = z.infer<typeof UploadsCursor>;

const encodeCursor = (c: AttachmentListCursor) =>
  Buffer.from(JSON.stringify({ t: c.createdAt, i: c.id } satisfies UploadsCursor), "utf8").toString(
    "base64url",
  );

function decodeCursor(raw: string): AttachmentListCursor {
  try {
    const parsed = UploadsCursor.parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
    if (Number.isNaN(Date.parse(parsed.t))) throw new Error("bad time");
    return { createdAt: parsed.t, id: parsed.i };
  } catch {
    throw badRequest("Invalid cursor", "invalid_cursor");
  }
}

const AGENT_NOT_FOUND = "Agent not found";

/**
 * Files › Uploads › In chats (07.25-28; D-02, D-22; UI-SPEC R12, § 3.4; AGS3-01, AGS3-08): every file the viewer
 * exchanged with one of their own personal agents, across its DM (the agent's first chat) and every agent chat with
 * it they can read, archived chats included.
 *
 * `GET /agents/:id/files/uploads?cursor=&q=` → `UploadsList`, newest first, `FILE_LIMITS.uploadsPageSize` per page.
 *
 * Who decides: the agent must be the caller's own personal agent (`ownPersonalAgent`, the resolver's `bot.read`); a
 * team bot is answered exactly like someone else's or a missing agent (404 `agent_not_found`: Uploads exist only for a
 * person's own agents, and the route never says a team bot exists). The chats are chat's own readable set narrowed to
 * that agent and owner (`agentConversationIds`); the files are artifact's own listing of the ready files of live
 * messages there (`listConversationAttachments`: never an unsent, pending, deleted or purged file). This route reads
 * no chat or artifact table itself.
 *
 * No audit row: listing files the viewer already reads is not a sensitive action (D-37). `no-store`: the list is
 * private to its viewer.
 */
export function registerUploadsRoutes(app: App, ctx: FilesRouteCtx): void {
  const { core } = ctx;
  const perms = createPermissionService(core);

  app.get(
    "/agents/:id/files/uploads",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: {
        tags: ["files"],
        params: IdParams,
        querystring: UploadsQuery,
        response: { 200: UploadsList },
      },
    },
    async (req, reply): Promise<UploadsList> => {
      reply.header("cache-control", "no-store");
      const me = authOf(req).userId;
      return core.db.withTenant(tenant(req), async (tx) => {
        try {
          await ownPersonalAgent(req, tx, perms, req.params.id);
        } catch (err) {
          // A team bot the caller sees is still "not found" here: never reveal it through Files.
          if (err instanceof HttpError && err.code === "agent_not_personal") {
            throw notFound(AGENT_NOT_FOUND, "agent_not_found");
          }
          throw err;
        }
        const cursor = req.query.cursor ? decodeCursor(req.query.cursor) : null;
        const chats = await agentConversationIds(tx, ctx.access, { agentId: req.params.id, ownerUserId: me });
        if (chats.length === 0) return { items: [], nextCursor: null };
        const titles = new Map(chats.map((c) => [c.conversationId, c.title]));
        const { rows, next } = await listConversationAttachments(tx, {
          conversationIds: chats.map((c) => c.conversationId),
          cursor,
          q: req.query.q || null,
          limit: FILE_LIMITS.uploadsPageSize,
        });
        const items = rows.flatMap((row): UploadItem[] =>
          row.messageId
            ? [
                {
                  attachmentId: row.id,
                  filename: row.filename,
                  contentType: row.contentType ?? row.declaredType,
                  size: row.sizeBytes,
                  createdAt: new Date(row.createdAt).toISOString(),
                  conversationId: row.conversationId,
                  conversationTitle: titles.get(row.conversationId) ?? null,
                  messageId: row.messageId,
                },
              ]
            : [],
        );
        return { items, nextCursor: next ? encodeCursor(next) : null };
      });
    },
  );
}
