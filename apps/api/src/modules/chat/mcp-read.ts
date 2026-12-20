import { createHash } from "node:crypto";
import { canonicalJson, isSafeWorkspaceText, type OcwMcpArgs } from "@ocw/contracts";
import { boardCards, messageCards, messageFileRefs, messages, type Tx } from "@ocw/db";
import { and, desc, eq, inArray, isNull, lt, ne, notExists, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { McpSource } from "../ocw-mcp";
import { createConversationAccess, readableConversation } from "./access";
import { MESSAGE_ACTION_KINDS } from "./readable-kinds";

const projection = {
  id: messages.id,
  conversationId: messages.conversationId,
  threadId: messages.threadId,
  seq: messages.seq,
  body: messages.body,
  editedAt: messages.editedAt,
  status: messages.status,
};
type Message = Pick<typeof messages.$inferSelect, keyof typeof projection>;
export function mcpConversationSource(id: string): McpSource {
  return {
    sourceKind: "conversation",
    sourceId: id,
    sourceVersion: "1",
    parentId: null,
    sourceType: "messages",
    tainted: true,
  };
}
export function mcpMessageSource(row: Message): McpSource {
  const version = createHash("sha256").update(canonicalJson(row)).digest("hex");
  return {
    sourceKind: "message",
    sourceId: row.id,
    sourceVersion: version,
    parentId: row.conversationId,
    sourceType: "body",
    tainted: true,
  };
}
/** Only plain visible messages are projected. Attachment and card data never enter the page. */
function visible() {
  return and(
    isNull(messages.deletedAt),
    inArray(messages.status, ["sent", "completed"]),
    ne(messages.authorKind, "system"),
    notExists(sql`(select 1 from ${messageCards} where ${messageCards.messageId}=${messages.id})`),
    notExists(sql`(select 1 from ${messageFileRefs} where ${messageFileRefs.messageId}=${messages.id})`),
  );
}
export async function readForMcp(
  tx: Tx,
  core: Core,
  readers: readonly string[],
  args: OcwMcpArgs<"read">,
  limit: number,
  before: number | null,
) {
  const { conversationId, parentId } = args;
  const access = createConversationAccess(core);
  for (const id of readers)
    if (!(await access.isReadable(tx, id, conversationId, { kinds: MESSAGE_ACTION_KINDS }))) return null;
  const sources = [mcpConversationSource(conversationId)];
  if (parentId) {
    const [root] = await tx
      .select(projection)
      .from(messages)
      .where(
        and(
          eq(messages.id, parentId),
          eq(messages.conversationId, conversationId),
          isNull(messages.threadId),
          visible(),
        ),
      );
    if (!root) return null;
    sources.push(mcpMessageSource(root));
  }
  const rows = await tx
    .select(projection)
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        visible(),
        parentId ? eq(messages.threadId, parentId) : isNull(messages.threadId),
        before !== null ? lt(messages.seq, before) : undefined,
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(limit + 1);
  return { sources, rows };
}

export async function retainsChatSources(
  tx: Tx,
  userId: string,
  sources: readonly McpSource[],
  lock = false,
) {
  const conversations = new Set<string>();
  const bodies = new Map<string, McpSource>();
  for (const r of sources) {
    if (r.sourceKind === "conversation") {
      if (r.sourceType !== "messages" || r.sourceVersion !== "1" || r.parentId !== null) return false;
      conversations.add(r.sourceId);
    } else if (r.sourceKind === "message" && r.parentId && r.sourceType === "receipt") {
      conversations.add(r.parentId);
      const query = tx
        .select(projection)
        .from(messages)
        .where(and(eq(messages.id, r.sourceId), eq(messages.conversationId, r.parentId), visible()));
      const [row] = await (lock ? query.for("share") : query);
      if (
        !row ||
        r.sourceVersion !==
          createHash("sha256")
            .update(canonicalJson(["receipt", row]))
            .digest("hex")
      )
        return false;
    } else if (r.sourceKind === "message" && r.parentId && r.sourceType === "board") {
      conversations.add(r.parentId);
      const query = tx
        .select({ version: boardCards.version })
        .from(boardCards)
        .innerJoin(
          messages,
          and(eq(messages.id, boardCards.messageId), eq(messages.conversationId, boardCards.conversationId)),
        )
        .where(
          and(
            eq(boardCards.messageId, r.sourceId),
            eq(boardCards.conversationId, r.parentId),
            isNull(messages.deletedAt),
          ),
        );
      const [row] = await (lock ? query.for("share") : query);
      if (!row || String(row.version) !== r.sourceVersion) return false;
    } else if (r.sourceKind === "message" && r.parentId && r.sourceType === "body") {
      if (bodies.has(r.sourceId)) return false;
      bodies.set(r.sourceId, r);
      conversations.add(r.parentId);
    } else return false;
  }
  for (const id of conversations)
    if (!(await readableConversation(tx, userId, id, MESSAGE_ACTION_KINDS))) return false;
  if (!bodies.size) return true;
  const query = tx
    .select(projection)
    .from(messages)
    .where(and(inArray(messages.id, [...bodies.keys()]), visible()))
    .orderBy(messages.id);
  const rows = await (lock ? query.for("share") : query);
  return (
    rows.length === bodies.size &&
    rows.every((row) => {
      const source = bodies.get(row.id);
      return (
        row.conversationId === source?.parentId &&
        mcpMessageSource(row).sourceVersion === source.sourceVersion
      );
    })
  );
}

export function visibleMcpBody(body: string) {
  return !!body.trim() && isSafeWorkspaceText(body);
}

export async function mcpSearchSources(
  tx: Tx,
  conversationId: string,
  id: string,
  kind: "message" | "card",
  revision: number,
) {
  const [row] = await tx
    .select(projection)
    .from(messages)
    .where(and(eq(messages.id, id), eq(messages.conversationId, conversationId), visible()));
  if (!row) return null;
  if (kind === "card") {
    const [card] = await tx
      .select({ version: boardCards.version })
      .from(boardCards)
      .where(and(eq(boardCards.messageId, id), eq(boardCards.conversationId, conversationId)));
    return card?.version === revision
      ? [
          {
            sourceKind: "message" as const,
            sourceType: "board",
            sourceId: id,
            sourceVersion: String(revision),
            parentId: conversationId,
            tainted: true,
          },
        ]
      : null;
  }
  if (!visibleMcpBody(row.body)) return null;
  const result = await tx.execute(
    sql`select (1+coalesce(max(version),0))::int as n from app.message_versions where message_id=${id}::uuid`,
  );
  if (Number(result.rows[0]?.n) !== revision) return null;
  const refs = [mcpMessageSource(row)];
  if (row.threadId) {
    const [root] = await tx
      .select(projection)
      .from(messages)
      .where(
        and(
          eq(messages.id, row.threadId),
          eq(messages.conversationId, conversationId),
          isNull(messages.threadId),
          visible(),
        ),
      );
    if (!root) return null;
    refs.push(mcpMessageSource(root));
  }
  return refs;
}

/** Only the reference is returned. Its row and parent must remain visible for the life of the transcript. */
export async function mcpReceiptSource(
  tx: Tx,
  conversationId: string,
  id: string,
  threadId: string | null,
): Promise<McpSource | null> {
  const [row] = await tx
    .select(projection)
    .from(messages)
    .where(
      and(
        eq(messages.id, id),
        eq(messages.conversationId, conversationId),
        threadId ? eq(messages.threadId, threadId) : isNull(messages.threadId),
        visible(),
      ),
    )
    .for("share");
  if (!row) return null;
  return {
    sourceKind: "message",
    sourceType: "receipt",
    sourceId: id,
    parentId: conversationId,
    tainted: false,
    sourceVersion: createHash("sha256")
      .update(canonicalJson(["receipt", row]))
      .digest("hex"),
  };
}
