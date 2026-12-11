import {
  AgentChannelFileSend,
  AgentChannelFileSendResponse,
  BUILTIN_TOOLS,
  extensionOf,
  FILE_SEND_EXTENSIONS,
  FILE_SEND_FLAGS,
  FILE_SEND_LIMITS,
  FILE_SEND_SENTENCES,
  type FileSendRefusal,
  MAX_ATTACHMENTS_PER_MESSAGE,
  sanitizeFilename,
} from "@ocw/contracts";
import { agentToolCalls, agentTurns, type Tx } from "@ocw/db";
import { and, count, eq, sql } from "drizzle-orm";
import type { App, Core } from "../../core";
import { type ObjectStorage, pendingTurnAttachmentCount, storeServerAttachment } from "../artifact";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, cellAuditBase, claimToolCall, liveTurn } from "./claim";

/**
 * 07.25 D-06 (AGS3-02, AGS3-08): `POST /agent-channel/v1/files/send` (`ocw_file_send`), a bot's own small text file as
 * an attachment of its reply. The bytes are bot output, never executed or rendered by the API: stored as given through
 * `storeServerAttachment` (type sniffed, no renditions), a `pending` attachment of the turn that the reply posted for it
 * links (`linkTurnAttachments`, like `ocw_sandbox_share`), and served only through the attachment routes (the
 * conversation's readers, `Content-Disposition: attachment`).
 *
 * Order (the notices.ts two-transaction pattern):
 * - tx0, user-less: the delivered turn of THIS agent in the cell's organization (RLS hides another organization's); none
 *   = `not_in_turn`, recorded by `auditUnknownTurn`.
 * - the file, checked before any transaction work (`checkFile`): a plain name (`invalid_name`), an extension of the
 *   closed list (`invalid_extension`), well-formed UTF-8 text without NUL (`not_utf8`), at most 1 MiB once encoded
 *   (`too_large`); applied in tx1, once a live turn can carry the denied claim.
 * - tx1, AS the turn's human: the live turn (stopped or unreadable = `not_in_turn`) → the tool on the turn
 *   (`not_offered`) → the file → the storage (`service_unavailable`) → under the bot's own advisory lock,
 *   the allowed sends of this turn under `FILE_SEND_LIMITS.perTurn` (`turn_limit`), the bot's allowed sends of the last
 *   24 hours under `FILE_SEND_LIMITS.perDay` (`daily_limit`), the turn's pending files (this tool's and
 *   `ocw_sandbox_share`'s) under `MAX_ATTACHMENTS_PER_MESSAGE` (`message_attachment_limit`) → the claim
 *   (`FILE_SEND_FLAGS`; on a turn that read outside content `outsideContent`, D-06: a file of the bot's own is like the
 *   reply it posts) → the attachment, always in the turn's own conversation → `agent.file_sent { attachmentId, size }`.
 *   One transaction: a storage failure rolls the claim back, so a failed send never counts.
 *
 * Every refusal answers 200 `{ ok: false, code, sentence }` with the fixed sentence; one decided on a live turn is a
 * denied `agent_tool_calls` row and its `bot.tool_call` audit (the turn not counted). Ids and sizes only in every record
 * and log line: never the name or the content.
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const TOOL = BUILTIN_TOOLS.fileSend;
const EXTENSIONS: ReadonlySet<string> = new Set(FILE_SEND_EXTENSIONS);

const refusal = (code: FileSendRefusal): AgentChannelFileSendResponse => ({
  ok: false,
  code,
  sentence: FILE_SEND_SENTENCES[code],
});

/** The longest name a file keeps (`sanitizeFilename`'s and the attachment row's limit). */
const NAME_MAX = 255;

/**
 * The file as it will be stored, or why it is refused (pure: decided before any transaction). The name and the content
 * are untrusted model output: the name is sanitized like every attachment name, never trusted for the type; the content
 * is stored as the bytes of its UTF-8 encoding.
 */
function checkFile(
  name: string,
  content: string,
): { ok: true; name: string; bytes: Buffer } | { ok: false; code: FileSendRefusal } {
  // The body schema already refuses a separator and a name over 255 characters; kept here for defence.
  if (name.includes("/") || name.includes("\\") || name.length > NAME_MAX)
    return { ok: false, code: "invalid_name" };
  const cleaned = sanitizeFilename(name);
  // `sanitizeFilename` names a result it emptied (dots, controls, bidi marks only) "file": refused, never renamed.
  if (cleaned === "file" && name !== "file") return { ok: false, code: "invalid_name" };
  if (!EXTENSIONS.has(extensionOf(cleaned))) return { ok: false, code: "invalid_extension" };
  // A JSON string can carry a lone surrogate (`\ud800`), which has no UTF-8 form, and NUL, which is no text.
  if (!content.isWellFormed() || content.includes("\u0000")) return { ok: false, code: "not_utf8" };
  // The limit is on the stored bytes: a multi-byte character counts as its bytes.
  if (Buffer.byteLength(content, "utf8") > FILE_SEND_LIMITS.maxBytes) return { ok: false, code: "too_large" };
  return { ok: true, name: cleaned, bytes: Buffer.from(content, "utf8") };
}

export function registerFileSendRoutes(
  scope: App,
  core: Core,
  deps: { storage: ObjectStorage | null },
): void {
  /** A refusal decided on a live turn, before the claim: recorded and audited, the turn not counted. */
  async function refuse(
    tx: Tx,
    p: { cell: CellPrincipal; turn: AgentTurnRow; metadata: Record<string, unknown>; code: FileSendRefusal },
  ): Promise<AgentChannelFileSendResponse> {
    await claimToolCall(tx, core, {
      cell: p.cell,
      turn: p.turn,
      tool: TOOL,
      flags: FILE_SEND_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason: p.code,
      metadata: p.metadata,
    });
    return refusal(p.code);
  }

  scope.post(
    "/files/send",
    {
      config: { authz: "cell" as const },
      // JSON escaping can take a 1 MiB text past the global 2 MiB body limit (07.25 Pitfall 10).
      bodyLimit: FILE_SEND_LIMITS.bodyLimitBytes,
      schema: {
        tags,
        security: bearer,
        body: AgentChannelFileSend,
        response: { 200: AgentChannelFileSendResponse },
      },
    },
    async (req): Promise<AgentChannelFileSendResponse> => {
      const body = req.body;
      const cell = cellOf(req);
      // Ids only: never the name or the content.
      const metadata: Record<string, unknown> = { eventId: body.eventId };
      const notInTurn = async (tx: Tx): Promise<AgentChannelFileSendResponse> => {
        await auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: "not_in_turn", metadata });
        return refusal("not_in_turn");
      };

      // tx0 (no user): the turn of this agent and its human.
      const found = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: null },
        async (tx): Promise<AgentChannelFileSendResponse | { userId: string }> => {
          const [turn] = await tx
            .select({ agentId: agentTurns.agentId, userId: agentTurns.userId })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, body.eventId));
          if (!turn || turn.agentId !== body.agentId) return notInTurn(tx);
          return { userId: turn.userId };
        },
      );
      if (!("userId" in found)) return found;

      const file = checkFile(body.name, body.content);
      const storage = deps.storage;

      // tx1, as the turn's human: the reply's readers are the conversation's, decided when the reply posts.
      return core.db.withTenant(
        { organizationId: cell.organizationId, userId: found.userId },
        async (tx): Promise<AgentChannelFileSendResponse> => {
          const turn = await liveTurn(tx, core, body);
          if (!turn) return notInTurn(tx);
          const base = { cell, turn, metadata };
          if (!turn.tools.includes(TOOL)) return refuse(tx, { ...base, code: "not_offered" });
          if (!file.ok) return refuse(tx, { ...base, code: file.code });
          if (!storage) return refuse(tx, { ...base, code: "service_unavailable" });

          // T-0725-16-D: one bot's sends serialise here, so the counts below are read under it and two concurrent calls
          // never both pass a cap. Only allowed claims count (a refusal or a rolled-back send does not).
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:file_send:${turn.agentId}`}))`);
          const allowed = and(
            eq(agentToolCalls.agentId, turn.agentId),
            eq(agentToolCalls.tool, TOOL),
            eq(agentToolCalls.decision, "allowed"),
          );
          const [inTurn] = await tx
            .select({ n: count() })
            .from(agentToolCalls)
            .where(and(allowed, eq(agentToolCalls.eventId, turn.eventId)));
          if (Number(inTurn?.n ?? 0) >= FILE_SEND_LIMITS.perTurn)
            return refuse(tx, { ...base, code: "turn_limit" });
          const [inDay] = await tx
            .select({ n: count() })
            .from(agentToolCalls)
            .where(and(allowed, sql`${agentToolCalls.createdAt} > now() - interval '24 hours'`));
          if (Number(inDay?.n ?? 0) >= FILE_SEND_LIMITS.perDay)
            return refuse(tx, { ...base, code: "daily_limit" });
          // D-46: one reply carries at most `MAX_ATTACHMENTS_PER_MESSAGE` files, this tool's and `ocw_sandbox_share`'s.
          if ((await pendingTurnAttachmentCount(tx, turn.eventId)) >= MAX_ATTACHMENTS_PER_MESSAGE) {
            return refuse(tx, { ...base, code: "message_attachment_limit" });
          }

          // D-06: the turn's taint as it stands, under its row lock (a concurrent call of this turn that read outside
          // content either committed before, and is seen here, or waits until this one commits).
          const [fresh] = await tx
            .select({ tainted: agentTurns.tainted })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, turn.eventId))
            .for("update");
          const outsideContent = fresh?.tainted === true;
          const claimed = await claimToolCall(tx, core, {
            cell,
            turn,
            tool: TOOL,
            flags: FILE_SEND_FLAGS,
            web: false,
            sourceKind: "builtin",
            sourceId: null,
            target: null,
            reason: null,
            metadata,
            // D-06: sending a file of its own is like posting its reply, allowed after outside content; the audit says so.
            ...(outsideContent ? { outsideContent: true } : {}),
          });
          if (!claimed.allowed) {
            return refusal(claimed.reason === "turn_stopped" ? "turn_stopped" : "not_in_turn");
          }

          // Always the turn's own conversation; the reply posted for this turn links it (`linkTurnAttachments`).
          const row = await storeServerAttachment(tx, storage, {
            conversationId: turn.conversationId,
            uploaderAgentId: turn.agentId,
            eventId: turn.eventId,
            name: file.name,
            bytes: file.bytes,
          });
          await core.audit.record(tx, {
            ...cellAuditBase(cell),
            action: "agent.file_sent",
            actorKind: "agent",
            actorId: turn.agentId,
            agentId: turn.agentId,
            userId: turn.userId,
            resourceType: "attachment",
            resourceId: row.id,
            result: "success",
            metadata: {
              attachmentId: row.id,
              size: row.sizeBytes,
              eventId: turn.eventId,
              conversationId: turn.conversationId,
              ...(outsideContent ? { outsideContent: true } : {}),
            },
          });
          return { ok: true, attachmentId: row.id, name: row.filename, size: row.sizeBytes };
        },
      );
    },
  );
}
