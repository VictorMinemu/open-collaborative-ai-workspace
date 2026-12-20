import { type Message, QUOTE_GRAPHEMES, type QuotePreview } from "@ocw/contracts";
import { messages, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { notFound } from "../../lib/errors";
import { authorOf, type Directory } from "./directory";
import { visibleMarkdown } from "./visible-markdown";

const clusters = new Intl.Segmenter("en", { granularity: "grapheme" });
/** Limit both UTF-16 and graphemes. A pathological cluster must never split. */
export function quoteExcerpt(raw: string): string {
  const plain = visibleMarkdown(raw)
    .replace(/(\*\*|__|~~|`+)([^\n]+?)\1/g, "$2")
    .replace(/\s+/gu, " ")
    .trim();
  let out = "",
    count = 0;
  for (const { segment, index } of clusters.segment(plain)) {
    if (
      index + segment.length > 639 ||
      (++count === QUOTE_GRAPHEMES && index + segment.length < plain.length)
    )
      return `${out}…`;
    out += segment;
  }
  return out;
}

type Source = Pick<typeof messages.$inferSelect, "id" | "authorId" | "authorKind" | "body" | "editedAt">;
export function previewOf(source: Source, dir: Directory): QuotePreview {
  return {
    state: "available",
    id: source.id,
    author: authorOf(dir, source.authorKind, source.authorId),
    excerpt: quoteExcerpt(source.body),
    edited: source.editedAt !== null,
  };
}

/** Only after resolving the conversation and deduplicating. Skip locked rows to avoid the edit/stream lock inversion. */
export async function bindQuote(tx: Tx, conversationId: string, id: string) {
  const [target] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.organizationId, tenantOf(tx).organizationId),
        eq(messages.conversationId, conversationId),
        eq(messages.id, id),
        isNull(messages.deletedAt),
        inArray(messages.status, ["sent", "completed"]),
      ),
    )
    .for("share", { skipLocked: true });
  if (!target) throw notFound("Original message unavailable");
  return target.id;
}

/**
 * REST only. The caller already decided channel.read on every reply via ConversationAccess.
 * Join on the authorized conversation as well as the organization and ID, in one query for
 * the whole page. A visible source cannot expand to a second source or an older version.
 */
export async function withQuotes(
  tx: Tx,
  list: Message[],
  viewerId: string,
  dir: Directory,
): Promise<Message[]> {
  const ids = list.filter((m) => m.hasQuote && !m.deletedAt).map((m) => m.id);
  if (!ids.length) return list;
  if (tenantOf(tx).userId !== viewerId) throw notFound("Message not found");
  const source = alias(messages, "quote_source");
  const rows = await tx
    .select({
      replyId: messages.id,
      conversationId: messages.conversationId,
      id: source.id,
      body: source.body,
      authorKind: source.authorKind,
      authorId: source.authorId,
      editedAt: source.editedAt,
    })
    .from(messages)
    .innerJoin(
      source,
      and(
        eq(source.organizationId, messages.organizationId),
        eq(source.conversationId, messages.conversationId),
        eq(source.id, messages.quotedMessageId),
      ),
    )
    .where(
      and(
        inArray(messages.id, ids),
        isNull(messages.deletedAt),
        isNull(source.deletedAt),
        inArray(source.status, ["sent", "completed"]),
      ),
    );
  const byId = new Map(rows.map((r) => [r.replyId, r]));
  return list.map((m) => {
    if (!m.hasQuote || m.deletedAt) return m;
    const original = byId.get(m.id);
    return {
      ...m,
      quote:
        original && original.conversationId === m.conversationId
          ? previewOf(original, dir)
          : { state: "unavailable" },
    };
  });
}
