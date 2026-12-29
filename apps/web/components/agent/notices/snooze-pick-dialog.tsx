"use client";

import { NOTICE_LIMITS } from "@ocw/contracts";
import { type FormEvent, type RefObject, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { wallTimeText } from "@/lib/clock";
import { useNoticeZone } from "@/lib/notice-queries";
import { calendarDayLabel, inPersonZone, localDateOf, snoozePresets, zoneCity, zonedInstant } from "../time";

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{2}):(\d{2})$/;
const MAX_AHEAD_MS = NOTICE_LIMITS.snoozeMaxDays * 24 * 60 * 60 * 1000;
const TOUCH = "max-lg:h-11";

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * The instant a picked local date (`YYYY-MM-DD`) and time (`HH:MM`) name in the person's zone (DST-safe through
 * `zonedInstant`), or null while either is empty or not a real date or time.
 */
export function pickedInstant(date: string, time: string, zone: string): Date | null {
  const d = DATE_RE.exec(date);
  const t = TIME_RE.exec(time);
  if (!d || !t) return null;
  const [year, month, day, hour, minute] = [d[1], d[2], d[3], t[1], t[2]].map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const real = new Date(Date.UTC(year, month - 1, day));
  if (real.getUTCFullYear() !== year || real.getUTCMonth() !== month - 1 || real.getUTCDate() !== day)
    return null;
  if (hour > 23 || minute > 59) return null;
  return zonedInstant({ year, month, day, hour, minute }, zone);
}

/**
 * Why a picked time can't be a snooze (UI-SPEC § 6.3; the server checks the same bounds, D-07): "Pick a time in the
 * future." at or before `now`, "Pick a time within a year." past `snoozeMaxDays`; null when it is fine, and also while a
 * field is empty (nothing to judge yet: Snooze stays disabled without a sentence).
 */
export function pickSnoozeError(date: string, time: string, zone: string, now: Date): string | null {
  const at = pickedInstant(date, time, zone);
  if (!at) return null;
  if (at.getTime() <= now.getTime()) return "Pick a time in the future.";
  if (at.getTime() > now.getTime() + MAX_AHEAD_MS) return "Pick a time within a year.";
  return null;
}

/** "Thu 11 Dec, 09:00" in the person's zone (the year too when it is not this year there). */
export function snoozeReturnText(at: Date, zone: string, now: Date): string {
  const p = inPersonZone(at, zone);
  const day = calendarDayLabel(localDateOf(at, zone), inPersonZone(now, zone).year);
  return `${day}, ${wallTimeText(`${pad(p.hour)}:${pad(p.minute)}`)}`;
}

/**
 * Pick a date and time (07.24 D-07, D-18; UI-SPEC § 6.3): Date (tomorrow in the person's zone) and Time (09:00), the
 * zone written under them ("In Madrid (Europe/Madrid)."), a live "Returns Thu 11 Dec, 09:00" preview, and an inline
 * alert for a past time or one more than a year ahead. Cancel has the first focus; Snooze stays disabled while the
 * pick is not valid and hands the instant to `onPick`. The fields start over each time it opens.
 */
export function SnoozePickDialog({
  open,
  onOpenChange,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (at: Date) => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent initialFocus={cancelRef} data-testid="snooze-pick-dialog">
        <SnoozePickForm
          cancelRef={cancelRef}
          onCancel={() => onOpenChange(false)}
          onPick={(at) => {
            onOpenChange(false);
            onPick(at);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function SnoozePickForm({
  cancelRef,
  onCancel,
  onPick,
}: {
  cancelRef: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onPick: (at: Date) => void;
}) {
  const { timeZone } = useNoticeZone();
  const base = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [date, setDate] = useState(() => {
    const tomorrow = snoozePresets(new Date(), timeZone).find((p) => p.key === "tomorrow");
    return tomorrow ? localDateOf(tomorrow.at, timeZone) : "";
  });
  const [time, setTime] = useState("09:00");

  const now = new Date();
  const at = pickedInstant(date, time, timeZone);
  const error = pickSnoozeError(date, time, timeZone, now);
  const valid = at !== null && error === null;
  const ids = { date: `${base}-date`, time: `${base}-time`, hint: `${base}-hint`, error: `${base}-error` };
  const describedBy = error ? `${ids.error} ${ids.hint}` : ids.hint;
  const lastDay = localDateOf(new Date(now.getTime() + MAX_AHEAD_MS), timeZone);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    // Judged again at the moment of the press: the minute may have turned since the last render.
    if (at && pickSnoozeError(date, time, timeZone, new Date()) === null) onPick(at);
  };

  return (
    <form onSubmit={submit} className="grid gap-5" noValidate>
      <DialogHeader>
        <DialogTitle>Snooze until</DialogTitle>
      </DialogHeader>
      <div className="grid gap-2">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid gap-2">
            <Label htmlFor={ids.date}>Date</Label>
            <Input
              id={ids.date}
              type="date"
              value={date}
              min={localDateOf(now, timeZone)}
              max={lastDay}
              onChange={(e) => setDate(e.currentTarget.value)}
              aria-invalid={error ? true : undefined}
              aria-describedby={describedBy}
              data-testid="snooze-pick-date"
              className={TOUCH}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor={ids.time}>Time</Label>
            <Input
              id={ids.time}
              type="time"
              value={time}
              onChange={(e) => setTime(e.currentTarget.value)}
              aria-invalid={error ? true : undefined}
              aria-describedby={describedBy}
              data-testid="snooze-pick-time"
              className={TOUCH}
            />
          </div>
        </div>
        {error ? (
          <p id={ids.error} role="alert" className="text-[13px] text-destructive">
            {error}
          </p>
        ) : null}
        <p id={ids.hint} className="text-[13px] text-muted-foreground">
          In {zoneCity(timeZone)} ({timeZone}).
        </p>
        <p aria-live="polite" className="min-h-4 text-[12px] text-muted-foreground tabular-nums">
          {valid && at ? `Returns ${snoozeReturnText(at, timeZone, now)}` : ""}
        </p>
      </div>
      <DialogFooter>
        <Button ref={cancelRef} type="button" variant="outline" className={TOUCH} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" className={TOUCH} disabled={!valid} data-testid="snooze-pick-submit">
          Snooze
        </Button>
      </DialogFooter>
    </form>
  );
}
