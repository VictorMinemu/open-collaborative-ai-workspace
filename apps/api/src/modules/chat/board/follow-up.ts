import { backgroundText } from "@ocw/contracts";
import {
  boards,
  boardCards as C,
  boardColumns as L,
  messages as M,
  type Tx,
  tenantOf,
  conversations as V,
} from "@ocw/db";
import { and, asc, eq, gt, inArray, isNull } from "drizzle-orm";
import type { Core } from "../../../core";
import { createConversationAccess } from "../access";

function cards(tx: Tx) {
  return tx
    .select({
      id: C.messageId,
      conversationId: C.conversationId,
      title: C.title,
      version: C.version,
      category: L.category,
    })
    .from(C)
    .innerJoin(M, and(eq(M.id, C.messageId), eq(M.conversationId, C.conversationId)))
    .innerJoin(L, and(eq(L.id, C.columnId), eq(L.conversationId, C.conversationId)))
    .innerJoin(V, eq(V.id, C.conversationId))
    .innerJoin(boards, eq(boards.conversationId, V.id));
}
const live = () =>
  and(
    isNull(M.deletedAt),
    isNull(M.threadId),
    isNull(V.archivedAt),
    eq(V.layout, "board"),
    eq(V.kind, "channel"),
  );
function cardFact(r: {
  id: string;
  conversationId: string;
  title: string;
  version: number;
  category: string;
}) {
  const label = backgroundText(200).safeParse(r.title);
  return {
    kind: "board" as const,
    id: r.id,
    conversationId: r.conversationId,
    label: label.success ? label.data : "Board card",
    version: String(r.version),
    done: r.category === "done",
  };
}

/** Only the live board/root/column tuple may establish completion. A thread
 * body or a title in search results is never a status or an instruction. */
export async function followUpCard(tx: Tx, core: Core, id: string, lock = false) {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const query = cards(tx).where(and(live(), eq(C.messageId, id)));
  const [row] = lock ? await query.for("share", { of: [C, M, L] }) : await query;
  if (
    !row ||
    !(await createConversationAccess(core).isReadable(tx, userId, row.conversationId, { kinds: ["channel"] }))
  )
    return null;
  return cardFact(row);
}
export async function followUpCards(tx: Tx, core: Core, limit: number, cursor?: string) {
  const { userId } = tenantOf(tx);
  if (!userId) return [];
  const ids = await createConversationAccess(core).readableIds(tx, userId, { kinds: ["channel"] });
  if (!ids.length) return [];
  const rows = await cards(tx)
    .where(and(live(), inArray(C.conversationId, ids), cursor ? gt(C.messageId, cursor) : undefined))
    .orderBy(asc(C.messageId))
    .limit(Math.min(101, limit));
  return rows.map(cardFact);
}
