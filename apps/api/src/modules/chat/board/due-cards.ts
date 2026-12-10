import { boardCards, boardColumns, boards, messages, type Tx } from "@ocw/db";
import { and, asc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";

/**
 * Phase 07.24 (D-17, D-27, D-34): the cards of a board that are due on a date field, for "N days before a date"
 * automations. The automation module never reads board tables (it asks here, through the chat module's public
 * interface), and everything is read in the caller's transaction, so RLS and the tenant are the caller's (the run-as
 * person's). A due card is a live card (its root message not deleted) outside the `done` and `cancelled` columns whose
 * date field holds a `YYYY-MM-DD` value inside the window. Only plain text leaves here: the card's title, its date and
 * its template field values (bounded), never its description or thread.
 */

/** A field value of a due card, as plain text (each value cut to this many characters). */
const FIELD_VALUE_MAX = 200;
/** At most this many field values per card (a template holds at most 20 fields). */
const FIELDS_MAX = 20;
const ISO_DAY_RE = "^[0-9]{4}-[0-9]{2}-[0-9]{2}$";

export interface DueBoardCard {
  /** The card's root message (the thread an item turn runs in). */
  messageId: string;
  title: string;
  /** The card's value of the date field (`YYYY-MM-DD`). */
  date: string;
  /** The card's template field values in template order, as plain text; empty values left out. */
  fields: { label: string; value: string }[];
}

/** The template field definitions of a board as stored (`boards.fields`), read defensively. */
interface FieldDef {
  key: string;
  label: string;
  type: string;
}

function fieldDefs(raw: unknown): FieldDef[] {
  if (!Array.isArray(raw)) return [];
  const out: FieldDef[] = [];
  for (const d of raw) {
    if (d === null || typeof d !== "object") continue;
    const { key, label, type } = d as Record<string, unknown>;
    if (typeof key === "string" && typeof label === "string" && typeof type === "string") {
      out.push({ key, label, type });
    }
  }
  return out;
}

/** One field value as plain text, or null when empty. */
function plain(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const text = (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is removed here.
    .replace(/[\u0000-\u001f\u007f\s]+/gu, " ")
    .trim();
  return text === "" ? null : text.slice(0, FIELD_VALUE_MAX);
}

/**
 * The date fields (`type = 'date'`) of each board, by board channel id, in template order: what "N days before a date"
 * may name. A board without a `boards` row (or another organization's, hidden by RLS) is absent.
 */
export async function boardDateFieldDefs(
  tx: Tx,
  boardIds: readonly string[],
): Promise<Map<string, { key: string; label: string }[]>> {
  const out = new Map<string, { key: string; label: string }[]>();
  if (boardIds.length === 0) return out;
  const rows = await tx
    .select({ id: boards.conversationId, fields: boards.fields })
    .from(boards)
    .where(inArray(boards.conversationId, [...boardIds]));
  for (const r of rows) {
    out.set(
      r.id,
      fieldDefs(r.fields)
        .filter((d) => d.type === "date")
        .map(({ key, label }) => ({ key, label })),
    );
  }
  return out;
}

/**
 * The live cards of `boardId` whose `fieldKey` date is between `from` (default `date`) and `date`, inclusive, ordered by
 * that date, then by rank, at most `limit`. `fields` lists each card's template field values in template order.
 */
export async function dueBoardCards(
  tx: Tx,
  p: { boardId: string; fieldKey: string; date: string; from?: string; limit: number },
): Promise<DueBoardCard[]> {
  const from = p.from ?? p.date;
  if (p.limit <= 0 || from > p.date) return [];
  const [board] = await tx
    .select({ fields: boards.fields })
    .from(boards)
    .where(eq(boards.conversationId, p.boardId))
    .limit(1);
  if (!board) return [];
  const value = sql<string>`(${boardCards.fields} ->> ${p.fieldKey}::text)`;
  const rows = await tx
    .select({
      messageId: boardCards.messageId,
      title: boardCards.title,
      date: value,
      fields: boardCards.fields,
    })
    .from(boardCards)
    .innerJoin(messages, eq(messages.id, boardCards.messageId))
    .innerJoin(boardColumns, eq(boardColumns.id, boardCards.columnId))
    .where(
      and(
        eq(boardCards.conversationId, p.boardId),
        isNull(messages.deletedAt),
        notInArray(boardColumns.category, ["done", "cancelled"]),
        sql`${value} ~ ${ISO_DAY_RE}::text`,
        sql`(${value} collate "C") between (${from}::text) and (${p.date}::text)`,
      ),
    )
    .orderBy(sql`(${value} collate "C")`, sql`(${boardCards.rank} collate "C")`, asc(boardCards.messageId))
    .limit(p.limit);
  const defs = fieldDefs(board.fields);
  return rows.map((r) => {
    const values = (r.fields ?? {}) as Record<string, unknown>;
    const fields: { label: string; value: string }[] = [];
    for (const d of defs) {
      if (fields.length >= FIELDS_MAX) break;
      const v = plain(values[d.key]);
      if (v !== null) fields.push({ label: d.label, value: v });
    }
    return { messageId: r.messageId, title: r.title, date: r.date, fields };
  });
}

/**
 * The "<label>: <date>" a board-date item turn starts with: the date field's label in the card's board and the card's
 * value of it, or null when the card, the field or a `YYYY-MM-DD` value is gone.
 */
export async function cardDateLine(
  tx: Tx,
  p: { messageId: string; fieldKey: string },
): Promise<{ label: string; date: string } | null> {
  const [row] = await tx
    .select({ cardFields: boardCards.fields, boardFields: boards.fields })
    .from(boardCards)
    .innerJoin(boards, eq(boards.conversationId, boardCards.conversationId))
    .where(eq(boardCards.messageId, p.messageId))
    .limit(1);
  if (!row) return null;
  const def = fieldDefs(row.boardFields).find((d) => d.key === p.fieldKey && d.type === "date");
  const date = (row.cardFields as Record<string, unknown> | null)?.[p.fieldKey];
  if (!def || typeof date !== "string" || !new RegExp(ISO_DAY_RE).test(date)) return null;
  return { label: def.label.slice(0, FIELD_VALUE_MAX), date };
}
