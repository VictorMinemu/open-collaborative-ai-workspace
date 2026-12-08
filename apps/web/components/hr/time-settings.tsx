"use client";

import type { HrCalendar, HrSettings, HrSettingsPatch } from "@ocw/contracts";
import { Plus } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage, isApiError } from "@/lib/api";
import { useChannels } from "@/lib/chat-queries";
import { useCalendars } from "@/lib/hr-absence-queries";
import { useHrAccess, useHrSettings, usePatchHrSettings } from "@/lib/hr-queries";
import { dayShort } from "@/lib/hr-time-format";
import { useCreateWorkersChannel } from "@/lib/hr-time-settings-queries";
import { cn } from "@/lib/utils";
import { HrSection, NATIVE_SELECT, TOUCH } from "./hr-section";

/**
 * 07.20-17 (D-05, D-24, D-26, D-27, PD-22, PD-30, PD-31): the managers' time cards in HR › Settings. "Time" holds the
 * morning check, the break types, the anomaly thresholds and the default holiday calendar; "Workers channel" is where
 * the HR agent may ask whether someone is around; the clock start date says from when clock entries count for pay.
 * Views are pure (static-markup tests); `TimeSettings` is the managers-only container. The API validates everything
 * again and its refusal is shown where it happened.
 */

/** The contract's break-type cap (PD-30). */
export const BREAK_TYPES_MAX = 6;
/** The HR agent's default replies a day (persona.ts), changed on its bot page like any bot's daily limit. */
export const HR_AGENT_DEFAULT_DAILY_LIMIT = 300;

const DEFAULTS = {
  timeCheckTime: "09:00",
  breakTypes: ["Break", "Meal", "Personal"],
  weeklyDeviationPercent: 15,
  longDayMinutes: 720,
  longBreakMinutes: 120,
  minWorkedMinutes: 240,
} as const;

export interface TimeDraft {
  timeCheckTime: string;
  breakTypes: string[];
  weeklyDeviationPercent: string;
  longDayHours: string;
  longBreakHours: string;
  minWorkedHours: string;
  calendarId: string | null;
}

/** Minutes as hours for an input: 720 → "12", 450 → "7.5", 135 → "2.25". */
function hoursText(minutes: number): string {
  return String(Math.round((minutes / 60) * 100) / 100);
}

/** Typed hours ("7.5" or "7,5") as whole minutes, or null when it is not a number. */
function minutesOf(text: string): number | null {
  const t = text.trim().replace(",", ".");
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  return Math.round(Number(t) * 60);
}

/** The stored settings as typed text (07.19 rows without time fields take the API's defaults). */
export function timeDraftOf(s: HrSettings): TimeDraft {
  return {
    timeCheckTime: s.timeCheckTime ?? DEFAULTS.timeCheckTime,
    breakTypes: [...(s.breakTypes ?? DEFAULTS.breakTypes)],
    weeklyDeviationPercent: String(s.weeklyDeviationPercent ?? DEFAULTS.weeklyDeviationPercent),
    longDayHours: hoursText(s.longDayMinutes ?? DEFAULTS.longDayMinutes),
    longBreakHours: hoursText(s.longBreakMinutes ?? DEFAULTS.longBreakMinutes),
    minWorkedHours: hoursText(s.minWorkedMinutes ?? DEFAULTS.minWorkedMinutes),
    calendarId: s.calendarId ?? null,
  };
}

export type TimePatchResult = { ok: true; patch: HrSettingsPatch | null } | { ok: false; error: string };

/**
 * Only the fields that changed (null when none), or a refusal in words for what can't be sent at all (an empty or
 * repeated break type, more than six, a non-number). Bounds are the contract's: the API's message is shown for those.
 */
export function timePatch(settings: HrSettings, draft: TimeDraft): TimePatchResult {
  const base = timeDraftOf(settings);
  const breakTypes = draft.breakTypes.map((b) => b.trim());
  if (breakTypes.length === 0) return { ok: false, error: "Keep at least one break type." };
  if (breakTypes.length > BREAK_TYPES_MAX)
    return { ok: false, error: "At most six break types. Remove one." };
  const empty = breakTypes.indexOf("");
  if (empty >= 0) return { ok: false, error: `Break type ${empty + 1} needs a name.` };
  if (new Set(breakTypes.map((b) => b.toLowerCase())).size !== breakTypes.length) {
    return { ok: false, error: "Each break type needs a different name." };
  }
  const percentText = draft.weeklyDeviationPercent.trim();
  if (!/^\d+$/.test(percentText)) {
    return { ok: false, error: "Weekly difference must be a whole percent, like 15." };
  }
  const hours: [keyof TimeDraft, string, string, keyof HrSettingsPatch][] = [
    ["longDayHours", "Day longer than", "12", "longDayMinutes"],
    ["longBreakHours", "Break longer than", "2", "longBreakMinutes"],
    ["minWorkedHours", "A day counts as worked from", "4", "minWorkedMinutes"],
  ];
  const out: Record<string, unknown> = {};
  for (const [field, label, example, key] of hours) {
    const minutes = minutesOf(String(draft[field]));
    if (minutes === null) return { ok: false, error: `${label} must be a number of hours, like ${example}.` };
    if (draft[field] !== base[field] && minutes !== minutesOf(String(base[field]))) out[key] = minutes;
  }
  if (draft.timeCheckTime !== base.timeCheckTime) out.timeCheckTime = draft.timeCheckTime;
  if (JSON.stringify(breakTypes) !== JSON.stringify(base.breakTypes)) out.breakTypes = breakTypes;
  const percent = Number(percentText);
  if (percent !== Number(base.weeklyDeviationPercent)) out.weeklyDeviationPercent = percent;
  if (draft.calendarId !== base.calendarId) out.calendarId = draft.calendarId;
  return { ok: true, patch: Object.keys(out).length > 0 ? (out as HrSettingsPatch) : null };
}

/** The organization's calendar day in `timeZone` (`YYYY-MM-DD`). */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** `2027-01-04` → `Mon 4 Jan 2027`. */
export function longDate(date: string): string {
  return `${dayShort(date)} ${date.slice(0, 4)}`;
}

function InlineError({ error }: { error: string | null }) {
  return error ? (
    <p role="alert" className="text-[13px] text-destructive">
      {error}
    </p>
  ) : null;
}

interface CardProps {
  saving: boolean;
  error: string | null;
}

/** "Time" (D-24, D-26, PD-30): labelled fields, a live sentence per threshold, one Save. */
export function TimeCardView({
  settings,
  calendars,
  saving,
  error,
  onSave,
}: CardProps & {
  settings: HrSettings;
  calendars: readonly HrCalendar[];
  onSave: (patch: HrSettingsPatch) => Promise<HrSettings>;
}) {
  const [base, setBase] = useState(settings);
  const [draft, setDraft] = useState<TimeDraft>(() => timeDraftOf(settings));
  const [localError, setLocalError] = useState<string | null>(null);
  // Newer saved settings replace an untouched draft; edits in progress stay.
  if (settings !== base) {
    setBase(settings);
    const pending = timePatch(base, draft);
    if (pending.ok && pending.patch === null) setDraft(timeDraftOf(settings));
  }
  const result = timePatch(settings, draft);
  const set = (p: Partial<TimeDraft>) => {
    setLocalError(null);
    setDraft((d) => ({ ...d, ...p }));
  };
  const setBreak = (i: number, value: string) =>
    set({ breakTypes: draft.breakTypes.map((b, j) => (j === i ? value : b)) });
  const offered = calendars.filter((c) => c.archivedAt === null || c.id === draft.calendarId);

  async function submit() {
    if (!result.ok) {
      setLocalError(result.error);
      return;
    }
    if (!result.patch) return;
    try {
      const saved = await onSave(result.patch);
      setBase(saved);
      setDraft(timeDraftOf(saved));
      toast.success("Saved");
    } catch {
      // The mutation's error is shown inline under the fields.
    }
  }

  const shownHours = (text: string, fallback: string) => {
    const minutes = minutesOf(text);
    return minutes === null ? fallback : hoursText(minutes);
  };
  const weeklyHint = `Weekly hours differ by more than ${draft.weeklyDeviationPercent.trim() || "…"} % from the expected week.`;
  const longDayHint = `Day longer than ${shownHours(draft.longDayHours, "…")} h is flagged.`;
  const longBreakHint = `Break longer than ${shownHours(draft.longBreakHours, "…")} h is flagged.`;
  const minWorkedHint = `A day counts as worked from ${shownHours(draft.minWorkedHours, "…")} h (on 'deduct' groups).`;
  const checkHint = "In each person's own time zone. The HR agent asks once about a day left open.";
  const calendarHint = "Used for groups without a calendar of their own.";
  const shown = localError ?? error;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <HrSection
        title="Time"
        description="When the HR agent checks open days, which breaks people take and what gets flagged."
        testId="hr-time-settings"
      >
        <div className="grid gap-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField id="hr-time-check" label="Ask about unclosed days at" hint={checkHint}>
              <Input
                id="hr-time-check"
                type="time"
                value={draft.timeCheckTime}
                onChange={(e) => set({ timeCheckTime: e.target.value })}
                aria-describedby={describedBy("hr-time-check", undefined, checkHint)}
                className={TOUCH}
              />
            </FormField>
            <FormField id="hr-time-calendar" label="Default holiday calendar" hint={calendarHint}>
              <select
                id="hr-time-calendar"
                value={draft.calendarId ?? ""}
                onChange={(e) => set({ calendarId: e.target.value || null })}
                aria-describedby={describedBy("hr-time-calendar", undefined, calendarHint)}
                className={NATIVE_SELECT}
              >
                <option value="">None</option>
                {offered.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.archivedAt ? `${c.name} (archived)` : c.name}
                  </option>
                ))}
              </select>
            </FormField>
          </div>

          <fieldset className="grid gap-2">
            <legend className="font-medium text-sm">Break types</legend>
            <p className="text-[13px] text-muted-foreground">
              One to six. The break-type choice appears only with two or more.
            </p>
            <ol className="grid gap-2 sm:grid-cols-2">
              {draft.breakTypes.map((label, i) => (
                <li
                  // Break types have no id; the position is their identity while editing.
                  // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited in place, never reordered
                  key={i}
                  className="flex items-center gap-2"
                  data-testid="hr-break-type"
                >
                  <Input
                    aria-label={`Break type ${i + 1}`}
                    value={label}
                    maxLength={24}
                    onChange={(e) => setBreak(i, e.target.value)}
                    className={cn(TOUCH, "min-w-0 flex-1")}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    className={TOUCH}
                    disabled={draft.breakTypes.length <= 1}
                    onClick={() => set({ breakTypes: draft.breakTypes.filter((_, j) => j !== i) })}
                  >
                    Remove<span className="sr-only"> break type {i + 1}</span>
                  </Button>
                </li>
              ))}
            </ol>
            <Button
              type="button"
              variant="outline"
              className={cn(TOUCH, "justify-self-start max-sm:w-full")}
              disabled={draft.breakTypes.length >= BREAK_TYPES_MAX}
              onClick={() => set({ breakTypes: [...draft.breakTypes, ""] })}
            >
              <Plus />
              Add break type
            </Button>
          </fieldset>

          <fieldset className="grid gap-3">
            <legend className="font-medium text-sm">What gets flagged</legend>
            <p className="text-[13px] text-muted-foreground">
              Flags appear in the person's week and the managers' summary. They never change pay on their own.
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField id="hr-time-weekly" label="Weekly difference (%)" hint={weeklyHint}>
                <Input
                  id="hr-time-weekly"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={100}
                  value={draft.weeklyDeviationPercent}
                  onChange={(e) => set({ weeklyDeviationPercent: e.target.value })}
                  aria-describedby={describedBy("hr-time-weekly", undefined, weeklyHint)}
                  className={TOUCH}
                />
              </FormField>
              <FormField id="hr-time-long-day" label="Long day (hours)" hint={longDayHint}>
                <Input
                  id="hr-time-long-day"
                  inputMode="decimal"
                  value={draft.longDayHours}
                  onChange={(e) => set({ longDayHours: e.target.value })}
                  aria-describedby={describedBy("hr-time-long-day", undefined, longDayHint)}
                  className={TOUCH}
                />
              </FormField>
              <FormField id="hr-time-long-break" label="Long break (hours)" hint={longBreakHint}>
                <Input
                  id="hr-time-long-break"
                  inputMode="decimal"
                  value={draft.longBreakHours}
                  onChange={(e) => set({ longBreakHours: e.target.value })}
                  aria-describedby={describedBy("hr-time-long-break", undefined, longBreakHint)}
                  className={TOUCH}
                />
              </FormField>
              <FormField id="hr-time-min-worked" label="Worked day from (hours)" hint={minWorkedHint}>
                <Input
                  id="hr-time-min-worked"
                  inputMode="decimal"
                  value={draft.minWorkedHours}
                  onChange={(e) => set({ minWorkedHours: e.target.value })}
                  aria-describedby={describedBy("hr-time-min-worked", undefined, minWorkedHint)}
                  className={TOUCH}
                />
              </FormField>
            </div>
          </fieldset>

          <p className="rounded-xl bg-muted/40 px-3.5 py-2.5 text-[13px] text-muted-foreground">
            The HR agent answers up to its daily limit ({HR_AGENT_DEFAULT_DAILY_LIMIT} replies a day by
            default); its own questions and notices don't count. The limit is a configuration setting: change
            it under Capabilities on{" "}
            {settings.agentId ? (
              <Link
                href={`/bots/${settings.agentId}`}
                className="font-medium text-primary underline-offset-4 hover:underline"
              >
                the HR agent's page
              </Link>
            ) : (
              "the HR agent's page"
            )}
            .
          </p>
          <InlineError error={shown} />
          <div className="flex justify-end">
            <Button
              type="submit"
              data-testid="hr-time-save"
              className={cn(TOUCH, "max-sm:w-full")}
              disabled={saving || (result.ok && result.patch === null)}
            >
              {saving ? <Spinner /> : null}
              Save
            </Button>
          </div>
        </div>
      </HrSection>
    </form>
  );
}

/** A channel as the workers-channel card needs it (from `GET /channels`). */
export interface WorkersChannelOption {
  readonly id: string;
  readonly name: string | null;
  readonly kind: string;
  readonly visibility: string;
  readonly archivedAt: string | null;
}

const NAME_HINT = "Lowercase letters, digits, - and _. The HR agent is added to it.";

export const WORKERS_CHANNEL_LINE =
  "The HR agent asks here whether someone is around when they forgot to clock out. It never posts hours, pay or reasons.";

/** The API's refusal of a workers-channel choice or creation, in words. */
export function workersChannelErrorText(err: unknown): string {
  if (isApiError(err)) {
    if (err.code === "channel_exists") {
      return "A channel with that name already exists. Choose it from the list, or pick another name.";
    }
    if (err.code === "not_set_up") return "Set up HR first.";
    if (err.code === "not_a_channel") {
      return "Choose a public channel. Private channels and direct messages can't be the workers channel.";
    }
    if (err.status === 403) {
      return "You can't create channels here. Choose an existing channel, or ask an admin.";
    }
  }
  return errorMessage(err);
}

/** "Workers channel" (D-05, D-27, PD-22): pick a live public channel or create one; once set, its name and Change. */
export function WorkersChannelView({
  current,
  channels,
  saving,
  error,
  onPick,
  onCreate,
}: CardProps & {
  current: string | null;
  channels: readonly WorkersChannelOption[];
  onPick: (conversationId: string) => void;
  onCreate: (name: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [pick, setPick] = useState("");
  const [name, setName] = useState("workers");
  const offered = channels.filter(
    (c) => c.kind === "channel" && c.visibility === "public" && c.archivedAt === null && c.name,
  );
  const chosen = current ? channels.find((c) => c.id === current) : undefined;
  const showPicker = current === null || editing;

  return (
    <HrSection
      title="Workers channel"
      description={WORKERS_CHANNEL_LINE}
      testId="hr-workers-channel"
      action={
        showPicker ? null : (
          <Button variant="outline" className={TOUCH} onClick={() => setEditing(true)}>
            Change
          </Button>
        )
      }
    >
      {showPicker ? (
        <div className="grid gap-5">
          <div className="grid gap-2">
            <FormField id="hr-workers-pick" label="Existing channel" hint="Public channels only.">
              <select
                id="hr-workers-pick"
                value={pick}
                onChange={(e) => setPick(e.target.value)}
                aria-describedby={describedBy("hr-workers-pick", undefined, "Public channels only.")}
                className={NATIVE_SELECT}
              >
                <option value="">Choose a channel</option>
                {offered.map((c) => (
                  <option key={c.id} value={c.id}>
                    #{c.name}
                  </option>
                ))}
              </select>
            </FormField>
            <Button
              type="button"
              variant="outline"
              className={cn(TOUCH, "justify-self-start max-sm:w-full")}
              disabled={pick === "" || saving}
              onClick={() => onPick(pick)}
            >
              Use this channel
            </Button>
          </div>
          <form
            className="grid gap-2 border-t pt-4"
            onSubmit={(e) => {
              e.preventDefault();
              onCreate(name.trim());
            }}
          >
            <FormField id="hr-workers-name" label="New channel name" hint={NAME_HINT}>
              <Input
                id="hr-workers-name"
                value={name}
                maxLength={80}
                autoComplete="off"
                onChange={(e) => setName(e.target.value)}
                aria-describedby={describedBy("hr-workers-name", undefined, NAME_HINT)}
                className={TOUCH}
              />
            </FormField>
            <Button
              type="submit"
              data-testid="hr-workers-create"
              className={cn(TOUCH, "justify-self-end max-sm:w-full")}
              disabled={name.trim() === "" || saving}
            >
              {saving ? <Spinner /> : null}
              Create workers channel
            </Button>
          </form>
          <InlineError error={error} />
          {editing ? (
            <button
              type="button"
              className="min-h-11 justify-self-start text-muted-foreground text-sm underline-offset-4 hover:underline sm:min-h-0"
              onClick={() => setEditing(false)}
            >
              Keep the current channel
            </button>
          ) : null}
        </div>
      ) : (
        <div className="grid gap-2">
          <p className="text-sm" data-testid="hr-workers-current">
            <span className="text-muted-foreground">Channel: </span>
            <span className="font-medium">
              {chosen?.name ? `#${chosen.name}` : "a channel you can't see"}
            </span>
          </p>
          <InlineError error={error} />
        </div>
      )}
    </HrSection>
  );
}

export const CLOCK_FROM_LINE =
  "Before this date the month is calculated as before: no deductions or notices from the clock.";

/** PD-31: from when clock entries count for pay and notices; "Not started" until a manager starts it. */
export function ClockFromView({
  clockFrom,
  today,
  saving,
  error,
  onStart,
}: CardProps & { clockFrom: string | null; today: string; onStart: (date: string) => void }) {
  const [date, setDate] = useState("");
  const chosen = date === "" ? today : date;
  return (
    <HrSection
      title="Clock entries in pay"
      description="People can clock in and out from day one. Pay and notices use the clock only from this date."
      testId="hr-clock-from"
    >
      <div className="grid gap-4">
        <dl className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl bg-muted/40 px-3.5 py-2.5 text-sm">
          <dt className="text-muted-foreground">Count clock entries for pay and notices from</dt>
          <dd className="font-medium tabular-nums" data-testid="hr-clock-from-value">
            {clockFrom ? longDate(clockFrom) : <Badge variant="warning">Not started</Badge>}
          </dd>
        </dl>
        <p className="text-[13px] text-muted-foreground">{CLOCK_FROM_LINE}</p>
        {clockFrom ? (
          <InlineError error={error} />
        ) : (
          <form
            className="grid gap-3 sm:grid-cols-[minmax(0,16rem)_auto] sm:items-end sm:justify-between"
            onSubmit={(e) => {
              e.preventDefault();
              onStart(chosen);
            }}
          >
            <FormField id="hr-clock-from" label="Start counting from" hint="Empty: today.">
              <Input
                id="hr-clock-from"
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                aria-describedby={describedBy("hr-clock-from", undefined, "Empty: today.")}
                className={TOUCH}
              />
            </FormField>
            <Button
              type="submit"
              data-testid="hr-clock-from-start"
              className={cn(TOUCH, "max-sm:w-full")}
              disabled={saving}
            >
              {saving ? <Spinner /> : null}
              {chosen === today ? "Start today" : `Start on ${longDate(chosen)}`}
            </Button>
            <div className="sm:col-span-2">
              <InlineError error={error} />
            </div>
          </form>
        )}
      </div>
    </HrSection>
  );
}

/** The three time cards together (each with its own save state). */
export function TimeSettingsView({
  settings,
  calendars,
  channels,
  today,
  time,
  channel,
  clock,
}: {
  settings: HrSettings;
  calendars: readonly HrCalendar[];
  channels: readonly WorkersChannelOption[];
  today: string;
  time: CardProps & { onSave: (patch: HrSettingsPatch) => Promise<HrSettings> };
  channel: CardProps & { onPick: (conversationId: string) => void; onCreate: (name: string) => void };
  clock: CardProps & { onStart: (date: string) => void };
}) {
  return (
    <>
      <TimeCardView settings={settings} calendars={calendars} {...time} />
      <WorkersChannelView
        key={settings.workersConversationId ?? "none"}
        current={settings.workersConversationId ?? null}
        channels={channels}
        {...channel}
      />
      <ClockFromView clockFrom={settings.clockFrom ?? null} today={today} {...clock} />
    </>
  );
}

/** Managers only (D-06): members and organizations not set up get nothing; the API refuses their writes anyway. */
export function TimeSettings() {
  const access = useHrAccess();
  const manager = access.data?.manager ?? false;
  const ready = manager && (access.data?.setUp ?? false);
  const settings = useHrSettings(ready);
  const calendars = useCalendars(ready);
  const channels = useChannels();
  const time = usePatchHrSettings();
  const pick = usePatchHrSettings();
  const clock = usePatchHrSettings();
  const create = useCreateWorkersChannel();

  if (!ready) return null;
  if (settings.isPending) return <Skeleton className="h-72 rounded-2xl" />;
  // The pay run card above already reports a failed settings read.
  if (settings.isError) return null;

  const channelError = pick.isError
    ? workersChannelErrorText(pick.error)
    : create.isError
      ? workersChannelErrorText(create.error)
      : null;
  return (
    <TimeSettingsView
      settings={settings.data}
      calendars={calendars.data ?? []}
      channels={channels.data?.channels ?? []}
      today={todayIn(settings.data.timeZone)}
      time={{
        saving: time.isPending,
        error: time.isError ? errorMessage(time.error) : null,
        onSave: (body) => time.mutateAsync(body),
      }}
      channel={{
        saving: pick.isPending || create.isPending,
        error: channelError,
        onPick: (workersConversationId) => {
          create.reset();
          pick.mutate(
            { workersConversationId },
            { onSuccess: () => toast.success("Workers channel set. The HR agent was added to it.") },
          );
        },
        onCreate: (name) => {
          pick.reset();
          create.mutate(name, {
            onSuccess: () => toast.success(`#${name.toLowerCase()} created with the HR agent`),
          });
        },
      }}
      clock={{
        saving: clock.isPending,
        error: clock.isError ? errorMessage(clock.error) : null,
        onStart: (clockFrom) =>
          clock.mutate({ clockFrom }, { onSuccess: () => toast.success("Clock entries now count for pay") }),
      }}
    />
  );
}
