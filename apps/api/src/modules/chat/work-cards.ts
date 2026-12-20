import { randomUUID } from "node:crypto";
import {
  AgentCard,
  EventTypes,
  Id,
  isAiChatKind,
  type Message,
  type ThreadUpdatedEvent,
  WorkCardInvalidation,
  WorkLaunchSource,
} from "@ocw/contracts";
import { messages, type Tx, tenantOf, workLaunchOrigins, workResultCards } from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import { resolveAiWorkOrigin } from "../ai-chat";
import { loadDirectory } from "./directory";
import {
  convTopic,
  getConversation,
  getMessage,
  iso,
  lockNextSeq,
  type MessageRow,
  replyParticipantsFor,
  toMessage,
} from "./service";
import { resolveWorkOrigin } from "./work-origin";

const identity = {
  source: WorkLaunchSource,
  sessionId: Id.toLowerCase(),
  operationId: Id.toLowerCase(),
};
const bindingSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("launch"), ...identity, reviewId: Id.toLowerCase() }),
    z.strictObject({
      kind: z.literal("result"),
      ...identity,
      artifactId: Id.toLowerCase(),
      artifactVersion: z.number().int().positive().max(2147483647),
      launchMessageId: Id.toLowerCase().optional(),
      launchGeneration: Id.toLowerCase().optional(),
    }),
  ])
  .refine(
    (b) =>
      b.kind === "launch" ||
      (isAiChatKind(b.source.kind)
        ? b.launchMessageId !== undefined && b.launchGeneration !== undefined
        : b.launchMessageId === undefined && b.launchGeneration === undefined),
  );

/** Internal Chat operation. The initiator is always the person on this transaction. */
export type WorkCardBinding = z.infer<typeof bindingSchema>;
export type WorkCardReceipt = { messageId: string; generation: string; seq: number; created: boolean };
/** The owning module checks both current resources for this exact message and viewer. */
export type WorkCardReader = (tx: Tx, viewerId: string, message: MessageRow) => Promise<AgentCard | null>;

/** This identifies only the fixed system text. It grants no access and a
 * human or bot sending the same words remains an ordinary author. */
export function isWorkCardNotice(row: Pick<MessageRow, "authorKind" | "authorId" | "body" | "deletedAt">) {
  return (
    row.authorKind === "system" && row.authorId === null && !row.deletedAt && row.body === "Work Zone update"
  );
}

/** Hydrate the final per-viewer response only. The Work Session service owns
 * the access decision. Chat checks that the returned version still names this
 * exact live message after the asynchronous lookup. */
export async function withWorkCards(
  tx: Tx,
  list: Message[],
  rows: readonly MessageRow[],
  viewerId: string,
  read?: WorkCardReader,
): Promise<Message[]> {
  if (!read || tenantOf(tx).userId !== viewerId) return list;
  const notices = new Map(rows.filter(isWorkCardNotice).map((row) => [row.id, row]));
  if (!notices.size) return list;
  const result: Message[] = [];
  for (const dto of list) {
    const row = notices.get(dto.id);
    if (
      !row ||
      dto.deletedAt ||
      dto.conversationId !== row.conversationId ||
      dto.organizationId !== row.organizationId ||
      dto.threadId !== row.threadId
    ) {
      result.push(dto);
      continue;
    }
    let response: AgentCard | null;
    try {
      response = await read(tx, viewerId, row);
    } catch (error) {
      if (!(error instanceof HttpError && (error.statusCode === 403 || error.statusCode === 404)))
        throw error;
      response = null;
    }
    if (!response?.workCard) {
      result.push(dto);
      continue;
    }
    const parsed = AgentCard.safeParse(response);
    const ref = parsed.success ? parsed.data.workCard : null;
    if (!parsed.success || !ref) {
      result.push(dto);
      continue;
    }
    const table = ref.kind === "launch" ? workLaunchOrigins : workResultCards;
    const exact =
      ref.kind === "launch"
        ? sql`true`
        : sql`o.artifact_id=${ref.artifactId} and o.artifact_version=${ref.artifactVersion}`;
    const current = await tx.execute(sql`select 1 from ${table} o
   join app.messages m on m.organization_id=o.organization_id and m.conversation_id=o.conversation_id
     and m.id=o.message_id and m.thread_id is not distinct from o.thread_root_id
   where m.deleted_at is null and m.status='sent' and m.author_kind='system' and m.author_id is null
     and m.body='Work Zone update' and o.message_id=${row.id} and o.conversation_id=${row.conversationId}
     and o.thread_root_id is not distinct from ${row.threadId}::uuid
     and o.initiator_id=${ref.initiatorId} and o.work_session_id=${ref.sessionId} and o.generation=${ref.generation}
     and o.retired_at is null and o.version=${parsed.data.version} and ${exact}`);
    result.push(current.rows.length ? { ...dto, card: parsed.data } : dto);
  }
  return result;
}

const rootOf = (source: WorkLaunchSource) => (source.kind === "thread" ? source.threadRootId : null);

/** Text replies lock the root before their stream, like postMessage. Activation
 * can take the same lock before re-reading a reviewed source FOR SHARE. */
export async function lockWorkCardRoot(tx: Tx, source: WorkLaunchSource) {
  if (source.kind !== "thread") return;
  const [root] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, source.conversationId),
        eq(messages.id, source.threadRootId),
        isNull(messages.threadId),
        isNull(messages.deletedAt),
        inArray(messages.status, ["sent", "completed"]),
      ),
    )
    .for("no key update");
  if (!root) throw notFound();
}

// Inspect only the caller's own operation. Never adopt an unrelated notice,
// a deleted source, a different artifact revision or an ordinary agent card.
async function replay(tx: Tx, actor: string, b: WorkCardBinding): Promise<WorkCardReceipt | null> {
  const table = b.kind === "launch" ? workLaunchOrigins : workResultCards;
  const exact =
    b.kind === "launch"
      ? sql`o.review_id=${b.reviewId}`
      : sql`o.artifact_id=${b.artifactId} and o.artifact_version=${b.artifactVersion}
          and o.launch_message_id is not distinct from ${b.launchMessageId ?? null}::uuid
          and o.launch_generation is not distinct from ${b.launchGeneration ?? null}::uuid`;
  const {
    rows: [row],
  } = await tx.execute<{ message_id: string; generation: string; seq: string; matches: boolean }>(sql`
  select o.message_id,o.generation,m.seq,
     (o.work_session_id=${b.sessionId} and o.conversation_id=${b.source.conversationId}
      and o.source_kind=${b.source.kind} and o.thread_root_id is not distinct from ${rootOf(b.source)}::uuid
      and m.thread_id is not distinct from o.thread_root_id and m.author_kind='system' and m.author_id is null
      and m.deleted_at is null and o.retired_at is null and ${exact}) as matches
  from ${table} o join app.messages m on m.organization_id=o.organization_id
    and m.conversation_id=o.conversation_id and m.id=o.message_id
  where o.initiator_id=${actor} and o.operation_id=${b.operationId}`);
  if (!row) return null;
  if (!row.matches) throw notFound();
  return { messageId: row.message_id, generation: row.generation, seq: Number(row.seq), created: false };
}

// Only the two resource-specific SQL operations can mint these associations.
// Validate the caller's exact reference before using the server-owned values.
async function insertNotice(
  tx: Tx,
  actor: string,
  b: WorkCardBinding,
  revision: string,
  messageId: string,
  seq: number,
) {
  const query =
    b.kind === "launch"
      ? sql`select app.post_work_launch(r.id,${messageId},${seq}) as generation
      from app.work_launch_reviews r
      where r.id=${b.reviewId} and r.requester_id=${actor} and r.operation_id=${b.operationId}
        and r.session_id=${b.sessionId} and r.source_kind=${b.source.kind} and r.conversation_id=${b.source.conversationId}
        and r.thread_root_id is not distinct from ${rootOf(b.source)}::uuid and r.source_revision=${revision}
        and r.state='consumed' and r.consumed_tx=pg_current_xact_id()::text and r.expires_at>clock_timestamp()`
      : sql`select app.post_work_result(${b.operationId},${b.sessionId},${b.artifactId},${b.artifactVersion},
       ${b.source.conversationId},${rootOf(b.source)},${b.launchMessageId ?? null},${b.launchGeneration ?? null},
       ${messageId},${seq}) as generation`;
  try {
    const {
      rows: [row],
    } = await tx.execute<{ generation: string }>(query);
    if (!row?.generation) throw notFound();
    return row.generation;
  } catch (error) {
    // A publication can disappear or be bound to another destination as we wait.
    // Fail the calling transaction without reflecting private database details.
    const e = error as { code?: string; cause?: { code?: string } };
    const code = e?.cause?.code ?? e?.code;
    if (code === "23505" || code === "23514") throw notFound();
    throw error;
  }
}

/** Post after consumption or a verified publication, before the caller commits.
 * This does not call an agent, post as the person or construct a viewer projection. */
export async function postWorkCard(core: Core, tx: Tx, binding: WorkCardBinding): Promise<WorkCardReceipt> {
  const { userId } = tenantOf(tx);
  const parsed = bindingSchema.safeParse(binding);
  if (!userId || !parsed.success) throw notFound();
  const b = parsed.data;
  const { source } = b;
  const ai = isAiChatKind(source.kind);
  // Resolve the tenant-scoped conversation before touching the shared stream key.
  // Recheck posting authority below once any earlier stream writer has committed.
  const conversation = await getConversation(tx, source.conversationId, ai ? ["ai_chat"] : ["channel"]);
  if (conversation?.layout !== "text" || conversation.archivedAt) throw notFound();
  await lockWorkCardRoot(tx, source);
  const topic = convTopic(source.conversationId);
  const seq = await lockNextSeq(tx, topic);
  const origin = ai
    ? await resolveAiWorkOrigin(core, tx, source, { kind: "post" })
    : await resolveWorkOrigin(core, tx, source, { kind: "post" });
  const previous = await replay(tx, userId, b);
  if (previous) return previous;
  const messageId = randomUUID();
  // An AI launch also requires current sharing authority and the same
  // approved participants, exclusions and exact conversation revision.
  const revision =
    ai && b.kind === "launch"
      ? (await resolveAiWorkOrigin(core, tx, source, { kind: "handoff" })).revision
      : origin.revision;
  const generation = await insertNotice(tx, userId, b, revision, messageId, seq);
  const row = await getMessage(tx, messageId);
  if (
    !row ||
    row.conversationId !== source.conversationId ||
    row.threadId !== rootOf(source) ||
    row.authorKind !== "system" ||
    row.authorId !== null ||
    row.deletedAt ||
    row.seq !== seq
  )
    throw notFound();
  const dir = await loadDirectory(tx);
  // Legacy clients see a generic system message. All current details require
  // a fresh, per-viewer read, including after replay.
  const created = await core.realtime.appendEvent(tx, topic, EventTypes.messageCreated, {
    message: toMessage(row, dir),
    workCard: WorkCardInvalidation.parse({ messageId }),
  });
  if (created !== seq) throw new Error("Work notice stream sequence changed");
  if (row.threadId) {
    const [root] = await tx
      .update(messages)
      .set({ replyCount: sql`${messages.replyCount}+1`, lastReplyAt: row.createdAt })
      .where(
        and(
          eq(messages.id, row.threadId),
          eq(messages.conversationId, row.conversationId),
          isNull(messages.deletedAt),
        ),
      )
      .returning();
    if (!root) throw notFound();
    const update: ThreadUpdatedEvent = {
      rootId: root.id,
      replyCount: root.replyCount,
      lastReplyAt: iso(row.createdAt),
      replyParticipants: (await replyParticipantsFor(tx, [root.id], dir)).get(root.id) ?? [],
    };
    await core.realtime.appendEvent(tx, topic, EventTypes.threadUpdated, update);
  }
  await core.audit.record(tx, {
    action: "work_card.post",
    resourceType: "message",
    resourceId: messageId,
    metadata: { conversationId: source.conversationId, operationId: b.operationId },
  });
  return { messageId, generation, seq, created: true };
}
