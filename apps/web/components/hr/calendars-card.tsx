"use client";

import type { HrCalendar, HrHoliday, HrHolidayCreate, HrHolidayPasteResult } from "@ocw/contracts";
import { Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, isApiError } from "@/lib/api";
import { useCalendars, useHolidays } from "@/lib/hr-absence-queries";
import { useHrAccess } from "@/lib/hr-queries";
import { dayShort } from "@/lib/hr-time-format";
import {
  useAddHoliday,
  useCreateCalendar,
  usePasteHolidays,
  useRemoveHoliday,
} from "@/lib/hr-time-settings-queries";
import { cn } from "@/lib/utils";
import { HrEmptyLine, HrSection, NATIVE_SELECT, TOUCH } from "./hr-section";

/**
 * 07.20-17 (D-29, D-30, PD-17): holiday calendars in HR › Settings. Holidays are typed or pasted by a manager; nothing
 * is fetched from outside. The paste is parsed server-side (07.20-09) and its answer is shown line by line
 * (T-07.20-17-03); removal is soft there. Every write refreshes the absence views (working days moved).
 */

const CALENDAR_HINT = "For example a country or a region.";

export const PASTE_HINT = "One per line: 2027-01-06 Epiphany or 06/01/2027 Epiphany";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const lines = (ns: readonly number[]) => `${ns.length === 1 ? "line" : "lines"} ${ns.join(", ")}`;

/** The paste's answer in words: "Added 12, skipped 1 (already there), 1 line not understood: line 4." */
export function pasteResultText(r: HrHolidayPasteResult): string {
  const limit = r.errors.find((e) => e.reason === "too_many" || e.reason === "too_long");
  if (limit) {
    return limit.reason === "too_many"
      ? "Nothing added: paste at most 100 lines at a time."
      : "Nothing added: the list is too long. Paste it in parts.";
  }
  const parts = [`Added ${r.added}`];
  if (r.skipped > 0) parts.push(`skipped ${r.skipped} (already there)`);
  const bad = r.errors.filter((e) => e.reason === "date").map((e) => e.line);
  if (bad.length > 0) parts.push(`${plural(bad.length, "line", "lines")} not understood: ${lines(bad)}`);
  const repeated = r.errors.filter((e) => e.reason === "duplicate").map((e) => e.line);
  if (repeated.length > 0) {
    parts.push(`${plural(repeated.length, "repeated date", "repeated dates")}: ${lines(repeated)}`);
  }
  return `${parts.join(", ")}.`;
}

/** The API's refusal of a holiday write, in words. */
export function holidayErrorText(err: unknown): string {
  if (isApiError(err) && err.code === "holiday_exists")
    return "That date is already a holiday on this calendar.";
  if (isApiError(err) && err.code === "calendar_not_found")
    return "This calendar no longer exists. Reload the page.";
  return errorMessage(err);
}

const longDate = (date: string) => `${dayShort(date)} ${date.slice(0, 4)}`;

/** The year shown first: this year when it has holidays, else the next one with some, else the latest. */
function defaultYear(years: readonly number[], thisYear: number): number {
  if (years.includes(thisYear)) return thisYear;
  return years.find((y) => y > thisYear) ?? years[years.length - 1] ?? thisYear;
}

export function CalendarsCardView({
  calendars,
  selectedId,
  holidays,
  thisYear,
  busy,
  error,
  pasteResult,
  onSelect,
  onAddCalendar,
  onAdd,
  onPaste,
  onRemove,
}: {
  calendars: readonly HrCalendar[];
  selectedId: string | null;
  /** The selected calendar's live holidays (undefined while loading). */
  holidays: readonly HrHoliday[] | undefined;
  thisYear: number;
  busy: boolean;
  error: string | null;
  pasteResult: HrHolidayPasteResult | null;
  onSelect: (calendarId: string) => void;
  onAddCalendar: (name: string) => void;
  onAdd: (body: HrHolidayCreate) => void;
  onPaste: (text: string) => void;
  onRemove: (holiday: HrHoliday) => void;
}) {
  const [date, setDate] = useState("");
  const [name, setName] = useState("");
  const [paste, setPaste] = useState("");
  const [calendarName, setCalendarName] = useState("");
  const live = calendars.filter((c) => c.archivedAt === null);
  const selected = live.find((c) => c.id === selectedId) ?? null;
  const years = [...new Set((holidays ?? []).map((h) => Number(h.date.slice(0, 4))))].sort((a, b) => a - b);
  const [year, setYear] = useState<number | null>(null);
  const shownYear = year !== null && years.includes(year) ? year : defaultYear(years, thisYear);
  const shown = (holidays ?? []).filter((h) => Number(h.date.slice(0, 4)) === shownYear);

  return (
    <HrSection
      title="Holidays"
      description="Public holidays per calendar. Groups pick their calendar; holidays are days off, never deducted."
      testId="hr-calendars"
    >
      <div className="grid gap-5">
        {live.length === 0 ? (
          <p className="text-muted-foreground text-sm">No holiday calendars yet. Add one below.</p>
        ) : (
          <fieldset className="grid gap-2">
            <legend className="mb-1 font-medium text-sm">Calendars</legend>
            <div className="flex flex-wrap gap-2">
              {live.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  aria-pressed={c.id === selected?.id}
                  onClick={() => onSelect(c.id)}
                  className={cn(
                    "min-h-11 rounded-lg border px-3 text-sm transition-colors sm:min-h-9",
                    "focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40",
                    c.id === selected?.id
                      ? "border-primary bg-primary/5 font-medium"
                      : "bg-background hover:bg-muted/50",
                  )}
                >
                  {c.name} · {plural(c.holidayCount, "holiday", "holidays")}
                </button>
              ))}
            </div>
          </fieldset>
        )}

        {selected ? (
          <div className="grid gap-4 rounded-xl border bg-background/50">
            <div className="flex flex-col gap-2 border-b px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between">
              <h3 className="font-medium text-sm">{selected.name}</h3>
              {years.length > 1 ? (
                <div className="flex items-center gap-2">
                  <label htmlFor="hr-holiday-year" className="text-muted-foreground text-sm">
                    Year
                  </label>
                  <select
                    id="hr-holiday-year"
                    value={shownYear}
                    onChange={(e) => setYear(Number(e.target.value))}
                    className={cn(NATIVE_SELECT, "w-28")}
                  >
                    {years.map((y) => (
                      <option key={y} value={y}>
                        {y}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
            </div>
            {holidays === undefined ? (
              <Skeleton className="mx-3.5 h-16 rounded-lg" />
            ) : shown.length === 0 ? (
              <HrEmptyLine>No holidays on {selected.name} yet. Add them below or paste a list.</HrEmptyLine>
            ) : (
              <ul className="grid divide-y px-3.5" data-testid="hr-holidays">
                {shown.map((h) => (
                  <li
                    key={h.id}
                    className="flex items-center justify-between gap-3 py-1.5"
                    data-testid="hr-holiday"
                  >
                    <span className="min-w-0 text-sm">
                      <span className="tabular-nums">{longDate(h.date)}</span> · {h.name}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      className={TOUCH}
                      disabled={busy}
                      onClick={() => onRemove(h)}
                    >
                      Remove
                      <span className="sr-only">
                        {" "}
                        {h.name} on {longDate(h.date)}
                      </span>
                    </Button>
                  </li>
                ))}
              </ul>
            )}

            <form
              className="grid gap-3 border-t px-3.5 pt-3.5 sm:grid-cols-[11rem_minmax(0,1fr)_auto] sm:items-end"
              onSubmit={(e) => {
                e.preventDefault();
                onAdd({ date, name: name.trim() });
                setName("");
              }}
            >
              <FormField id="hr-holiday-date" label="Date">
                <Input
                  id="hr-holiday-date"
                  type="date"
                  required
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  className={TOUCH}
                />
              </FormField>
              <FormField id="hr-holiday-name" label="Name">
                <Input
                  id="hr-holiday-name"
                  required
                  maxLength={80}
                  placeholder="Epiphany"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className={TOUCH}
                />
              </FormField>
              <Button
                type="submit"
                data-primary="true"
                data-testid="hr-holiday-add"
                className={cn(TOUCH, "max-sm:w-full")}
                disabled={busy || date === "" || name.trim() === ""}
              >
                {busy ? <Spinner /> : null}
                Add holiday
              </Button>
            </form>

            <form
              className="grid gap-2 px-3.5 pb-3.5"
              onSubmit={(e) => {
                e.preventDefault();
                onPaste(paste);
              }}
            >
              <FormField id="hr-holiday-paste" label="Paste holidays" hint={PASTE_HINT}>
                <Textarea
                  id="hr-holiday-paste"
                  rows={4}
                  maxLength={10_000}
                  value={paste}
                  onChange={(e) => setPaste(e.target.value)}
                  aria-describedby={describedBy("hr-holiday-paste", undefined, PASTE_HINT)}
                  className="font-mono text-[13px]"
                />
              </FormField>
              {pasteResult ? (
                <p
                  role="status"
                  data-testid="hr-holiday-paste-result"
                  className="rounded-lg bg-muted/40 px-3 py-2 text-[13px]"
                >
                  {pasteResultText(pasteResult)}
                </p>
              ) : null}
              <Button
                type="submit"
                variant="outline"
                className={cn(TOUCH, "justify-self-end max-sm:w-full")}
                disabled={busy || paste.trim() === ""}
              >
                Add pasted holidays
              </Button>
            </form>
          </div>
        ) : null}

        {error ? (
          <p role="alert" className="text-[13px] text-destructive">
            {error}
          </p>
        ) : null}

        <form
          className="grid gap-3 border-t pt-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            onAddCalendar(calendarName.trim());
            setCalendarName("");
          }}
        >
          <FormField id="hr-calendar-name" label="New calendar" hint={CALENDAR_HINT}>
            <Input
              id="hr-calendar-name"
              maxLength={80}
              placeholder="Spain"
              value={calendarName}
              onChange={(e) => setCalendarName(e.target.value)}
              aria-describedby={describedBy("hr-calendar-name", undefined, CALENDAR_HINT)}
              className={TOUCH}
            />
          </FormField>
          <Button
            type="submit"
            variant="outline"
            className={cn(TOUCH, "max-sm:w-full")}
            disabled={busy || calendarName.trim() === ""}
          >
            <Plus />
            Add calendar
          </Button>
        </form>
      </div>
    </HrSection>
  );
}

/** Managers only (D-06): members get nothing; the API refuses their writes anyway. */
export function CalendarsCard() {
  const access = useHrAccess();
  const ready = (access.data?.manager ?? false) && (access.data?.setUp ?? false);
  const calendars = useCalendars(ready);
  const [picked, setPicked] = useState<string | null>(null);
  const live = (calendars.data ?? []).filter((c) => c.archivedAt === null);
  const selectedId = live.find((c) => c.id === picked)?.id ?? live[0]?.id ?? null;
  const holidays = useHolidays(ready ? selectedId : null);
  const create = useCreateCalendar();
  const add = useAddHoliday();
  const paste = usePasteHolidays();
  const remove = useRemoveHoliday();
  const [pasteResult, setPasteResult] = useState<HrHolidayPasteResult | null>(null);

  if (!ready) return null;
  if (calendars.isPending) return <Skeleton className="h-56 rounded-2xl" />;
  if (calendars.isError) {
    return (
      <HrSection title="Holidays" testId="hr-calendars">
        <p role="alert" className="text-destructive text-sm">
          {errorMessage(calendars.error)}
        </p>
      </HrSection>
    );
  }
  const failed = create.error ?? add.error ?? paste.error ?? remove.error;
  const reset = () => {
    create.reset();
    add.reset();
    paste.reset();
    remove.reset();
  };
  return (
    <CalendarsCardView
      calendars={calendars.data}
      selectedId={selectedId}
      holidays={holidays.data}
      thisYear={new Date().getFullYear()}
      busy={create.isPending || add.isPending || paste.isPending || remove.isPending}
      error={failed ? holidayErrorText(failed) : null}
      pasteResult={pasteResult}
      onSelect={(id) => {
        reset();
        setPasteResult(null);
        setPicked(id);
      }}
      onAddCalendar={(name) => {
        reset();
        create.mutate(
          { name },
          {
            onSuccess: (c) => {
              setPicked(c.id);
              toast.success(`${c.name} added`);
            },
          },
        );
      }}
      onAdd={(body) => {
        reset();
        if (selectedId)
          add.mutate({ calendarId: selectedId, body }, { onSuccess: () => toast.success("Holiday added") });
      }}
      onPaste={(text) => {
        reset();
        setPasteResult(null);
        if (selectedId) paste.mutate({ calendarId: selectedId, text }, { onSuccess: setPasteResult });
      }}
      onRemove={(h) => {
        reset();
        remove.mutate(
          { calendarId: h.calendarId, holidayId: h.id },
          { onSuccess: () => toast.success(`${h.name} removed`) },
        );
      }}
    />
  );
}
