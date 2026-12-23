import { agentTurns, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";

/**
 * Phase 07.41 (R-05; security review, 07.41 review HI-01): the marks a connect card's continuation carries. Every path
 * that re-runs the bot after a person's decision on a connect card (an account choice, a finished sign-in or key, a
 * confirmed change) unions the request's own marks with the originating turn's marks as they stand at the decision, so
 * a turn that read outside content, a member's data or a session's output after the card was posted never continues
 * clean. Marks only ever go up.
 */

/** The marks a turn's continuation carries: its taint, a member's sign-in data and a Work Zone session's output. */
export interface TurnMarks {
  tainted: boolean;
  memberData: boolean;
  sessionOutputRead: boolean;
}

export const NO_MARKS: TurnMarks = { tainted: false, memberData: false, sessionOutputRead: false };

/** Both sets of marks: a mark set on either side is set. */
export const unionMarks = (a: TurnMarks, b: TurnMarks): TurnMarks => ({
  tainted: a.tainted || b.tainted,
  memberData: a.memberData || b.memberData,
  sessionOutputRead: a.sessionOutputRead || b.sessionOutputRead,
});

/** A turn's marks as they stand now, in the caller's transaction (none when the turn is gone). */
export async function liveMarks(tx: Tx, eventId: string): Promise<TurnMarks> {
  const [row] = await tx
    .select({
      tainted: agentTurns.tainted,
      memberData: agentTurns.memberData,
      sessionOutputRead: agentTurns.sessionOutputRead,
    })
    .from(agentTurns)
    .where(eq(agentTurns.eventId, eventId))
    .limit(1);
  return row ?? NO_MARKS;
}

/** A request's taint with the originating turn's live marks (what a continuation emits). */
export async function continuationMarks(
  tx: Tx,
  row: { tainted: boolean; turnEventId: string },
): Promise<TurnMarks> {
  return unionMarks({ ...NO_MARKS, tainted: row.tainted }, await liveMarks(tx, row.turnEventId));
}
