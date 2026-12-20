import { backgroundText, type EvidenceView, SourceId } from "@ocw/contracts";
import {
  botTasks as B,
  webPageCache as C,
  webSources as S,
  agentTurns as T,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { OMITTED_LINK, quoteFound } from "../../lib/quotes";

/** Ordinary tasks have turn-local S numbers. A cache hit without a recorded
 * successful read in the very same scope cannot establish a quotation. */
export async function checkedEvidence(
  tx: Tx,
  p: {
    agentId: string;
    conversationId: string;
    eventId: string;
    taskId?: string | undefined;
    sourceId: string;
    quote: string;
  },
): Promise<EvidenceView | null> {
  const { userId } = tenantOf(tx);
  if (
    !userId ||
    !SourceId.safeParse(p.sourceId).success ||
    !p.quote.trim() ||
    p.quote.length > 500 ||
    p.quote.includes(OMITTED_LINK)
  )
    return null;
  const [turn] = await tx
    .select({ taskId: T.taskId })
    .from(T)
    .where(
      and(
        eq(T.eventId, p.eventId),
        eq(T.agentId, p.agentId),
        eq(T.userId, userId),
        eq(T.conversationId, p.conversationId),
        isNull(T.stoppedAt),
      ),
    );
  if (!turn || turn.taskId !== (p.taskId ?? null)) return null;
  if (turn.taskId) {
    const [ordinary] = await tx
      .select({ id: B.id })
      .from(B)
      .where(
        and(
          eq(B.id, turn.taskId),
          eq(B.agentId, p.agentId),
          eq(B.conversationId, p.conversationId),
          eq(B.requesterUserId, userId),
          eq(B.kind, "task"),
        ),
      );
    if (!ordinary) return null;
  }
  const [row] = await tx
    .select({ host: S.host, text: C.text })
    .from(S)
    .innerJoin(
      C,
      and(eq(C.organizationId, S.organizationId), eq(C.urlHash, S.urlHash), sql`${C.expiresAt}>now()`),
    )
    .where(
      and(
        eq(S.scopeKind, "turn"),
        eq(S.scopeKey, p.eventId),
        eq(S.n, Number(p.sourceId.slice(1))),
        inArray(S.readOutcome, ["read", "archived"]),
      ),
    )
    .for("share");
  if (!row || !quoteFound(row.text, p.quote)) return null;
  const label = backgroundText(200).safeParse(row.host);
  return {
    label: label.success ? label.data : "Web source",
    link: { kind: "web", id: p.eventId, sourceId: p.sourceId, quote: p.quote },
  };
}
