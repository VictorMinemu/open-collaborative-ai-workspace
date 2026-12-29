"use client";

import {
  type AutomationTarget,
  type AutomationTargetOptions,
  BOARD_DATE_CARDS_PER_RUN,
  BOARD_DATE_OFFSET_MAX,
  type BoardDateSchedule,
  isKnownTimeZone,
} from "@ocw/contracts";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { useTargetOptions } from "@/lib/automation-queries";
import { wallTimeText } from "@/lib/clock";
import { cn } from "@/lib/utils";
import { TimeZoneField } from "./schedule-builder";
import { conversationOptionLabel } from "./target-picker";

/**
 * "N days before a date" on a board (07.24 D-17, D-27, UI-SPEC § 8.2), as the person typed it: the board (its id is the
 * automation's board target, without a column), one of its date fields, the days before (text, so a half-typed value
 * is kept) and the time of the daily check in an IANA zone.
 */
export interface BoardDateValue {
  boardId: string;
  fieldKey: string;
  /** Whole days before the date, 0–`BOARD_DATE_OFFSET_MAX`, as typed. */
  offsetDays: string;
  /** `HH:mm`, 24-hour, "" while empty. */
  time: string;
  timeZone: string;
}

export type BoardDateErrors = Partial<Record<"board" | "field" | "offset" | "time" | "timeZone", string>>;

const TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const TOUCH = "max-md:h-11";

export const BOARD_DATE_OFFSET_ERROR = `Enter a number from 0 to ${BOARD_DATE_OFFSET_MAX}.`;

/** A new Before a date: no board yet, 1 day before, 09:00 in the person's zone. */
export function defaultBoardDate(timeZone: string): BoardDateValue {
  return { boardId: "", fieldKey: "", offsetDays: "1", time: "09:00", timeZone };
}

/** A stored `board_date` schedule and its board target as the form's value. */
export function boardDateValueOf(s: BoardDateSchedule, boardId: string): BoardDateValue {
  return {
    boardId,
    fieldKey: s.fieldKey,
    offsetDays: String(s.offsetDays),
    time: s.time,
    timeZone: s.timeZone,
  };
}

/** Days before: a whole number from 0 to `BOARD_DATE_OFFSET_MAX` (typed text or a number); null when it fits. */
export function boardDateErrorOf(offset: number | string): string | null {
  const n =
    typeof offset === "number" ? offset : /^\d{1,3}$/.test(offset.trim()) ? Number(offset) : Number.NaN;
  return Number.isInteger(n) && n >= 0 && n <= BOARD_DATE_OFFSET_MAX ? null : BOARD_DATE_OFFSET_ERROR;
}

/** Every problem of Before a date under its own field. The API re-checks the board's readability and its field. */
export function boardDateErrors(v: BoardDateValue): BoardDateErrors {
  const e: BoardDateErrors = {};
  if (!v.boardId) e.board = "Pick a board";
  if (!v.fieldKey) e.field = "Pick a date field";
  const offset = boardDateErrorOf(v.offsetDays);
  if (offset) e.offset = offset;
  if (!TIME_RE.test(v.time)) e.time = "Enter a time";
  if (!isKnownTimeZone(v.timeZone)) e.timeZone = "Pick a time zone from the list";
  return e;
}

/** The schedule a save sends (`BoardDateSchedule`); null while a field it needs is missing or out of range. */
export function boardDateScheduleOf(v: BoardDateValue): BoardDateSchedule | null {
  if (!v.fieldKey || boardDateErrorOf(v.offsetDays) || !TIME_RE.test(v.time)) return null;
  return {
    kind: "board_date",
    fieldKey: v.fieldKey,
    offsetDays: Number(v.offsetDays.trim()),
    time: v.time,
    timeZone: v.timeZone,
  };
}

/**
 * The target of a Before a date (D-27, D-34): the board itself, without a column, for every bot kind and action. The
 * runs act on its existing cards: a team bot in each card's thread, a personal agent in a new chat with its owner (the
 * board is only the source), a reminder in the owner's notices.
 */
export function boardDateTargetOf(v: Pick<BoardDateValue, "boardId">): AutomationTarget | null {
  return v.boardId ? { kind: "board", conversationId: v.boardId } : null;
}

/**
 * "Every day at 09:00, Nova checks «Inspections» for cards whose «Inspection date» is in 5 days and runs once for each
 * card." (UI-SPEC § 8.2): "is today" at 0, "is tomorrow" at 1; a reminder "… and reminds you once for each card.".
 */
export function boardDatePreview(i: {
  agent: string;
  board: string;
  field: string;
  offsetDays: number;
  time: string;
  reminder?: boolean | undefined;
}): string {
  const when = i.offsetDays === 0 ? "today" : i.offsetDays === 1 ? "tomorrow" : `in ${i.offsetDays} days`;
  const does = i.reminder ? "reminds you once for each card" : "runs once for each card";
  return `Every day at ${wallTimeText(i.time)}, ${i.agent} checks «${i.board}» for cards whose «${i.field}» is ${when} and ${does}.`;
}

type Conversation = AutomationTargetOptions["conversations"][number];

export interface BoardDateBoard {
  value: string;
  /** The board's own name, for the preview. */
  name: string;
  /** The option's text: the name, or a team bot's disabled reason with it. */
  label: string;
  disabled: boolean;
  dateFields: { key: string; label: string }[];
}

/**
 * The boards Before a date offers, from the bot's target options (boards the person can read; channels are not date
 * sources). A team bot keeps today's disabled options and their reason (`conversationOptionLabel`): it runs in the
 * cards' threads. For a personal agent the board is only the source (D-34), so nothing is posted there and no option
 * is disabled for the agent not being a member.
 */
export function boardDateBoardsOf(
  conversations: readonly Conversation[],
  p: { personal: boolean; bot: string },
): BoardDateBoard[] {
  return conversations
    .filter((c) => c.layout === "board")
    .map((c) => ({
      value: c.conversationId,
      name: c.name,
      label: p.personal ? c.name : conversationOptionLabel(c, p.bot),
      disabled: p.personal ? false : c.disabledReason !== null,
      dateFields: c.dateFields ?? [],
    }));
}

/**
 * Before a date (07.24 D-17, D-34, UI-SPEC § 8.2): Board, Date field (only the board's `date` fields), Days before,
 * At and Time zone, then the sentence of what happens every day. The boards come from the server's target options
 * for the chosen bot (the person's readable boards); the API re-checks readability at save and at every run.
 */
export function BoardDateFields({
  value,
  onChange,
  agentId,
  agentName,
  personal,
  errors,
  reminder = false,
  disabled,
}: {
  value: BoardDateValue;
  onChange: (next: BoardDateValue) => void;
  agentId: string | null;
  agentName: string;
  personal: boolean;
  errors: BoardDateErrors;
  reminder?: boolean | undefined;
  disabled?: boolean | undefined;
}) {
  const options = useTargetOptions(disabled ? null : agentId);
  const boards = boardDateBoardsOf(options.data?.conversations ?? [], { personal, bot: agentName });
  const board = boards.find((b) => b.value === value.boardId) ?? null;
  const field = board?.dateFields.find((f) => f.key === value.fieldKey) ?? null;
  const loading = !disabled && !!agentId && options.isPending;
  const set = (patch: Partial<BoardDateValue>) => onChange({ ...value, ...patch });
  const id = (k: string) => `automation-board-date-${k}`;
  const noBoards = !loading && options.isSuccess && boards.length === 0;
  const noDateFields = !!board && board.dateFields.length === 0;
  const offset = boardDateErrorOf(value.offsetDays) ? null : Number(value.offsetDays.trim());
  const preview =
    board && field && offset !== null && TIME_RE.test(value.time)
      ? boardDatePreview({
          agent: agentName,
          board: board.name,
          field: field.label,
          offsetDays: offset,
          time: value.time,
          reminder,
        })
      : null;

  return (
    <div className="grid gap-4" data-testid="board-date-fields">
      <FormField
        id={id("board")}
        label="Board"
        error={errors.board}
        hint={noBoards ? "You can't read any board yet." : undefined}
      >
        <div className="relative">
          <Select
            items={boards.map((b) => ({ value: b.value, label: b.label }))}
            value={board ? board.value : null}
            onValueChange={(v) => {
              if (!v) return;
              const next = boards.find((b) => b.value === String(v));
              // A board's first date field is picked with it, as a board's first column is for Deliver to.
              set({ boardId: String(v), fieldKey: next?.dateFields[0]?.key ?? "" });
            }}
            disabled={disabled || loading || noBoards}
          >
            <SelectTrigger
              id={id("board")}
              data-testid="board-date-board"
              placeholder={loading ? "Loading boards…" : "Pick a board"}
              aria-invalid={!!errors.board}
              aria-describedby={describedBy(id("board"), errors.board, noBoards)}
              className={TOUCH}
            />
            <SelectContent>
              {boards.map((b) => (
                <SelectItem
                  key={b.value}
                  value={b.value}
                  disabled={b.disabled}
                  data-testid="board-date-board-option"
                  className="max-md:min-h-11"
                >
                  {b.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {loading ? <Spinner className="absolute top-1/2 right-9 size-3.5 -translate-y-1/2" /> : null}
        </div>
      </FormField>

      <FormField
        id={id("field")}
        label="Date field"
        error={errors.field}
        hint={noDateFields ? "This board has no date fields. Add one in the board's fields." : undefined}
      >
        <Select
          items={(board?.dateFields ?? []).map((f) => ({ value: f.key, label: f.label }))}
          value={field ? field.key : null}
          onValueChange={(v) => v && set({ fieldKey: String(v) })}
          disabled={disabled || !board || noDateFields}
        >
          <SelectTrigger
            id={id("field")}
            data-testid="board-date-field"
            placeholder="Pick a date field"
            aria-invalid={!!errors.field}
            aria-describedby={describedBy(id("field"), errors.field, noDateFields)}
            className={TOUCH}
          />
          <SelectContent>
            {(board?.dateFields ?? []).map((f) => (
              <SelectItem key={f.key} value={f.key} className="max-md:min-h-11">
                {f.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FormField>

      <FormField id={id("offset")} label="Days before" error={errors.offset}>
        <div className="flex items-center gap-2">
          <Input
            id={id("offset")}
            data-testid="board-date-offset"
            inputMode="numeric"
            value={value.offsetDays}
            disabled={disabled}
            onChange={(e) => set({ offsetDays: e.target.value })}
            aria-invalid={!!errors.offset}
            aria-describedby={[describedBy(id("offset"), errors.offset), `${id("offset")}-suffix`]
              .filter(Boolean)
              .join(" ")}
            className={cn("w-20 text-right", TOUCH)}
          />
          <span id={`${id("offset")}-suffix`} className="text-[13px] text-muted-foreground">
            days before
          </span>
        </div>
      </FormField>

      <div className="grid items-start gap-4 sm:grid-cols-[8rem_minmax(0,1fr)]">
        <FormField id={id("time")} label="At" error={errors.time}>
          <Input
            id={id("time")}
            type="time"
            data-testid="board-date-time"
            value={value.time}
            disabled={disabled}
            onChange={(e) => set({ time: e.target.value })}
            aria-invalid={!!errors.time}
            aria-describedby={describedBy(id("time"), errors.time)}
            className={TOUCH}
          />
        </FormField>
        <TimeZoneField
          id={id("zone")}
          testId="board-date-zone"
          value={value.timeZone}
          onChange={(timeZone) => set({ timeZone })}
          error={errors.timeZone}
          disabled={disabled}
        />
      </div>

      {preview ? (
        <div className="grid gap-0.5 text-[13px]" data-testid="board-date-preview" aria-live="polite">
          <p>{preview}</p>
          <p className="text-muted-foreground">
            Up to {BOARD_DATE_CARDS_PER_RUN} cards a day. A card whose date moves is checked again.
          </p>
        </div>
      ) : null}
    </div>
  );
}
