import { createHash } from "node:crypto";
import { BOT_QUEUE_LIVE_STATES, EXPORT_LIMITS, ModelRef } from "@ocw/contracts";
import { aiGenerations, conversationMembers, messages, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { createModelGateway } from "../model-gateway";
import { createConversationAccess } from "./access";
import { TURN_RUNNING_MINUTES } from "./bot-queue";
import { loadDirectory } from "./directory";
import { type ExportRow, ExportRows, portableText, safeFileLabel, tooLarge } from "./export-markdown";
import { withQuotes } from "./quotes";
import { READABLE_KINDS } from "./readable-kinds";
import { convTopic, getConversation, lockNextSeq, toMessage, withAttachments } from "./service";

type ExportSnapshot = {
  conversationId: string;
  userId: string;
  watermark: number;
  identity: string;
  rows: ExportRow[];
};
const changed = () => conflict("This conversation changed. Review it and try again.", "export_changed");
const missing = () => notFound("Conversation not found");
const STEP = 200;
async function requireRead(tx: Tx, core: Core, userId: string, id: string) {
  if (
    tenantOf(tx).userId !== userId ||
    !(await createConversationAccess(core).isReadable(tx, userId, id, { kinds: READABLE_KINDS }))
  )
    throw missing();
}

async function boundary(tx: Tx, id: string) {
  const { rows } = await tx.execute<{ high: string; n: number; busy: boolean }>(sql`
   select coalesce(max(m.seq),0)::text as high,
     (count(*) filter(where m.deleted_at is null and m.status in ('sent','completed')))::integer as n,
     (coalesce(bool_or(m.deleted_at is null and m.status='streaming'),false)
       or exists(select from app.ai_generations where conversation_id=${id} and status='running')
       or exists(select from app.agent_turns where conversation_id=${id} and done_at is null and stopped_at is null and lost_at is null
          and created_at>now()-make_interval(mins=>${TURN_RUNNING_MINUTES}))
       or exists(select from app.bot_chat_queue where conversation_id=${id}
          and state in (${sql.join(
            BOT_QUEUE_LIVE_STATES.map((s) => sql`${s}`),
            sql`,`,
          )}))) as busy
     from app.messages m where m.conversation_id=${id}`);
  const r = rows[0]!;
  if (r.busy) throw conflict("Wait for the current answer to finish.", "export_active");
  if (r.n > EXPORT_LIMITS.rows) throw tooLarge();
  return { watermark: Number(r.high), count: r.n };
}

/** Only a fingerprint of the audience is compared. Nothing about other readers goes to the renderer. */
async function audience(tx: Tx, id: string) {
  const people = await tx
    .select({
      kind: conversationMembers.memberKind,
      id: conversationMembers.memberId,
      role: conversationMembers.role,
      joined: conversationMembers.joinedAt,
    })
    .from(conversationMembers)
    .where(eq(conversationMembers.conversationId, id))
    .orderBy(asc(conversationMembers.memberKind), asc(conversationMembers.memberId));
  const grants =
    await tx.execute(sql`select id,level,subject_kind,subject_id,updated_at from app.ai_chat_grants
   where conversation_id=${id} and revoked_at is null order by id`);
  return [people, grants.rows];
}

export async function exportSnapshot(
  tx: Tx,
  core: Core,
  userId: string,
  id: string,
  final = false,
): Promise<ExportSnapshot> {
  await requireRead(tx, core, userId, id);
  if (final) await lockNextSeq(tx, convTopic(id));
  const conv = await getConversation(tx, id, READABLE_KINDS);
  if (!conv) throw missing();
  const { watermark, count } = await boundary(tx, id);
  const hash = createHash("sha256").update(
    JSON.stringify([
      tenantOf(tx).organizationId,
      userId,
      id,
      conv.kind,
      conv.archivedAt,
      conv.name,
      conv.visibility,
      watermark,
      await audience(tx, id),
    ]),
  );
  const directory = await loadDirectory(tx);
  const labels = createModelGateway(core);
  const result: ExportRow[] = [];
  const numbers = new Map<string, number>();
  let after = -1,
    bytes = 0;
  while (result.length < count) {
    const query = tx
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, id),
          isNull(messages.deletedAt),
          inArray(messages.status, ["sent", "completed"]),
          gt(messages.seq, after),
          lte(messages.seq, watermark),
        ),
      )
      .orderBy(asc(messages.seq), asc(messages.id))
      .limit(STEP);
    const rows = await (final ? query.for("share", { skipLocked: true }) : query);
    if (!rows.length) throw changed();
    const page = await withAttachments(
      tx,
      await withQuotes(
        tx,
        rows.map((m) => toMessage(m, directory)),
        userId,
        directory,
      ),
    );
    const generated = await tx
      .select({
        id: aiGenerations.assistantMessageId,
        backend: aiGenerations.backend,
        provider: aiGenerations.provider,
        modelId: aiGenerations.modelId,
      })
      .from(aiGenerations)
      .where(
        and(
          eq(aiGenerations.conversationId, id),
          inArray(
            aiGenerations.assistantMessageId,
            rows.map((m) => m.id),
          ),
        ),
      )
      .orderBy(asc(aiGenerations.startedAt), asc(aiGenerations.id));
    const modelNames = new Map(
      generated.map((g) => {
        const ref = ModelRef.safeParse({ backend: g.backend, provider: g.provider, modelId: g.modelId });
        return [g.id, ref.success ? labels.labelOf(ref.data) : "Assistant"];
      }),
    );
    for (const [index, m] of page.entries()) {
      const source = rows[index]!;
      if (m.seq <= after) throw changed();
      after = m.seq;
      const quote =
        m.quote?.state === "available"
          ? `${m.quote.author.displayName}: ${m.quote.excerpt}${m.quote.edited ? " (Edited)" : ""}`
          : m.hasQuote
            ? "Original message unavailable"
            : null;
      const row: ExportRow = {
        author:
          portableText(modelNames.get(m.id) ?? m.author?.displayName ?? "Former member").trim() ||
          "Former member",
        at: m.createdAt,
        edited: Boolean(m.editedAt),
        body: portableText(m.body),
        reply: m.threadId ? (numbers.get(m.threadId) ?? "unavailable") : null,
        quote: quote ? portableText(quote) : null,
        files: (m.attachments ?? []).map((a) => safeFileLabel(a.filename)),
      };
      bytes += Buffer.byteLength([row.author, row.at, row.body, row.quote ?? "", ...row.files].join("\n"));
      if (bytes > EXPORT_LIMITS.text || result.length >= EXPORT_LIMITS.rows) throw tooLarge();
      hash.update(
        JSON.stringify([
          m.id,
          m.seq,
          m.authorKind,
          m.authorId,
          m.createdAt,
          m.editedAt,
          m.status,
          m.threadId,
          m.mentions,
          source.quotedMessageId,
          source.body,
          row,
          (m.attachments ?? []).map((a) => [a.id, a.filename, a.size, a.contentType]),
        ]),
      );
      result.push(row);
      numbers.set(m.id, result.length);
    }
  }
  if (result.length !== count) throw changed();
  return {
    conversationId: id,
    userId,
    watermark,
    identity: hash.digest("hex"),
    rows: ExportRows.parse(result),
  };
}

/** Short release fence, called again inside the Saved insert transaction after private staging.
 * isReadable reloads policy facts instead of reusing the admission request's memoized facts. */
export async function revalidateExport(tx: Tx, core: Core, userId: string, initial: ExportSnapshot) {
  if (initial.userId !== userId) throw missing();
  const live = await exportSnapshot(tx, core, userId, initial.conversationId, true);
  if (live.identity !== initial.identity || live.watermark !== initial.watermark) throw changed();
  await requireRead(tx, core, userId, initial.conversationId);
}
