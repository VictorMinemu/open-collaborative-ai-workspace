import {
  ConversationExport,
  EXPORT_LIMITS,
  ExportSaved,
  exportContentType,
  exportExtension,
  IdParams,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { type App, authOf, tenant } from "../../core";
import { notFound } from "../../lib/errors";
import type { ObjectStorage } from "../artifact";
import { createGeneratedSavedFile } from "../files";
import { exportLimit } from "./export-limit";
import { renderMarkdown, tooLarge } from "./export-markdown";
import { renderPdf } from "./export-pdf";
import { exportSnapshot, revalidateExport } from "./export-projection";
import type { MessageActionsContext } from "./message-actions";
import { READABLE_KINDS } from "./readable-kinds";

export function registerExportRoutes(
  app: App,
  { core, access }: MessageActionsContext,
  storage: ObjectStorage | null,
) {
  const limited = exportLimit(2);
  app.post(
    "/conversations/:id/export",
    {
      config: { authz: "user" },
      onRequest: core.identity.requireUser,
      bodyLimit: 4096,
      schema: { tags: ["chat"], params: IdParams, body: ConversationExport },
    },
    async (req, reply) => {
      reply.headers({ "cache-control": "private, no-store", "x-content-type-options": "nosniff" });
      const viewer = authOf(req);
      const id = req.params.id;
      const request = req.body;
      const { format, destination } = request;
      return limited(async () => {
        const snapshot = await core.db.withTenant(tenant(req), async (tx) => {
          await access.readable(req, tx, id, { kinds: READABLE_KINDS });
          return exportSnapshot(tx, core, viewer.userId, id);
        });
        const max = Math.min(EXPORT_LIMITS.bytes, core.env.OCW_ATTACHMENT_MAX_BYTES);
        const text = renderMarkdown(snapshot.rows);
        const bytes = format === "pdf" ? await renderPdf(snapshot.rows, { bytes: max }) : text;
        if (bytes.length > max) throw tooLarge();
        const authorize = async (tx: Tx) => {
          await revalidateExport(tx, core, viewer.userId, snapshot);
          if (
            req.raw.aborted ||
            reply.raw.destroyed ||
            !(await core.identity.isSessionActive(viewer.sessionId, viewer)) ||
            !(await core.identity.isMemberActive(viewer.organizationId, viewer.userId))
          )
            throw notFound("Conversation not found");
          await core.audit.record(tx, {
            action: "conversation.exported",
            resourceType: "conversation",
            resourceId: id,
            metadata: { format, destination },
          });
        };
        if (request.destination === "saved") {
          const file = await createGeneratedSavedFile({ core, storage }, viewer, {
            requestId: request.requestId,
            identity: snapshot.identity,
            format,
            name: request.name,
            acknowledgeSecrets: request.acknowledgeSecrets,
            text: text.toString("utf8"),
            bytes,
            authorize,
          });
          return ExportSaved.parse({ savedFileId: file.id });
        }
        await core.db.withTenant(tenant(req), authorize);
        return reply
          .header("content-disposition", `attachment; filename="conversation.${exportExtension(format)}"`)
          .type(exportContentType(format))
          .send(bytes);
      });
    },
  );
}
