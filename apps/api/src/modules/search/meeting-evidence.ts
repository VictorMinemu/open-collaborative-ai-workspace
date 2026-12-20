import { type ConversationKind, SNIPPET_MARK_END, SNIPPET_MARK_START } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { notFound } from "../../lib/errors";
import { BOT_TURN_KINDS, createConversationAccess } from "../chat";
import type { MemoryService } from "../memory";
import { hybridSearch } from "./hybrid";
import type { QueryEmbedding } from "./meaning";
import { readableSet } from "./readable";
import { uuidArray } from "./service";
import { readableSources } from "./sources";

type Ref = {
  kind: "message" | "card";
  conversationId: string;
  messageId: string;
  version: number;
  conversationKind: ConversationKind;
  threadRootId: string | null;
};
export type MeetingEvidence = Ref & { text: string };
type Input = {
  userId: string;
  memory: MemoryService;
  q: string;
  conversationIds?: readonly string[];
  embedding?: QueryEmbedding | null;
};

/** A private read for an authenticated member. Only live message and board
 * passages can enter a brief. The search index and calendar confer no rights. */
export async function meetingEvidence(tx: Tx, core: Core, input: Input): Promise<MeetingEvidence[]> {
  const { userId, conversationIds = [], memory, q, embedding } = input;
  if (userId !== tenantOf(tx).userId || conversationIds.length > 8) throw notFound();
  const permitted = await readableSet(tx, core, { userId, memory, includeMemory: false });
  const allowed = new Set(permitted.conversationIds);
  if (!conversationIds.every((id) => allowed.has(id))) throw notFound();
  const readable = conversationIds.length ? { ...permitted, conversationIds } : permitted;
  if (!readable.conversationIds.length || !q.trim()) return [];
  const result = await hybridSearch(tx, core, {
    q,
    readable,
    kinds: ["message", "card"],
    limit: 8,
    embedding,
  });
  const ids = [
    ...new Set(
      result.hits.flatMap((hit) =>
        hit.conversationId && allowed.has(hit.conversationId) ? [hit.conversationId] : [],
      ),
    ),
  ];
  if (!ids.length) return [];
  const kinds = await tx.execute<{ id: string; kind: ConversationKind }>(
    sql`select id,kind from app.conversations where id=any(${uuidArray(ids)})`,
  );
  const evidence: MeetingEvidence[] = [];
  let bytes = 0;
  for (const hit of result.hits) {
    if (
      !hit.messageId ||
      !hit.conversationId ||
      !allowed.has(hit.conversationId) ||
      (hit.kind !== "message" && hit.kind !== "card")
    )
      continue;
    const text = Array.from(
      [hit.title, hit.snippet]
        .filter(Boolean)
        .join(" ")
        .replaceAll(SNIPPET_MARK_START, "")
        .replaceAll(SNIPPET_MARK_END, "")
        .trim(),
    )
      .slice(0, 1200)
      .join("");
    bytes += Buffer.byteLength(text);
    if (bytes > 16384) break;
    const conversationKind = kinds.rows.find((c) => c.id === hit.conversationId)?.kind;
    if (text && conversationKind)
      evidence.push({
        conversationKind,
        threadRootId: hit.details.threadRootId ?? null,
        kind: hit.kind,
        conversationId: hit.conversationId,
        messageId: hit.messageId,
        version: hit.sourceVersion,
        text,
      });
  }
  return evidence;
}

export async function meetingEvidenceCurrent(tx: Tx, core: Core, userId: string, evidence: readonly Ref[]) {
  if (tenantOf(tx).userId !== userId || evidence.length > 8) return false;
  if (!evidence.length) return true;
  const allowed = new Set(
    await createConversationAccess(core).readableIds(tx, userId, {
      includeArchived: true,
      kinds: BOT_TURN_KINDS,
    }),
  );
  const conversationIds = [...new Set(evidence.map((e) => e.conversationId))];
  if (!conversationIds.every((id) => allowed.has(id))) return false;
  const ids = uuidArray(evidence.map((row) => row.messageId));
  // Hold the exact source revision through delivery. A concurrent edit returns
  // no brief until a fresh read can prove that every reference still matches.
  const locked = await tx.execute(
    sql`select id from app.messages where id=any(${ids}) order by id for share skip locked`,
  );
  if (locked.rows.length !== new Set(evidence.map((row) => row.messageId)).size) return false;
  const cards = evidence.filter((e) => e.kind === "card").map((e) => e.messageId);
  if (cards.length) {
    const lockedCards =
      await tx.execute(sql`select message_id from app.board_cards where message_id=any(${uuidArray(cards)})
    order by message_id for share skip locked`);
    if (lockedCards.rows.length !== new Set(cards).size) return false;
  }
  const sources = readableSources({
    q: "",
    readable: { conversationIds, ownerUserId: userId, memoryFileIds: [], memoryScopeIds: [] },
    kinds: ["message", "card"],
    limit: 8,
  });
  const rows =
    await tx.execute<Ref>(sql`select s.kind,s.conversation_id as "conversationId",s.message_id as "messageId",s.version,
   c.kind as "conversationKind",s.details->>'threadRootId' as "threadRootId"
  from (${sources}) s join app.conversations c on c.id=s.conversation_id where s.message_id=any(${ids})`);
  return evidence.every((ref) =>
    rows.rows.some(
      (row) =>
        row.kind === ref.kind &&
        row.messageId === ref.messageId &&
        row.conversationId === ref.conversationId &&
        row.version === ref.version &&
        row.conversationKind === ref.conversationKind &&
        row.threadRootId === ref.threadRootId,
    ),
  );
}
