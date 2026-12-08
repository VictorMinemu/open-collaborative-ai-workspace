"use client";

import {
  HR_CURRENCIES,
  type HrCalendar,
  type HrCurrency,
  type HrGroup,
  type HrGroupCreate,
  type HrGroupPatch,
  type HrLadderLevel,
  type HrPayRoute,
  type HrTimePolicy,
} from "@ocw/contracts";
import { Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { useCalendars } from "@/lib/hr-absence-queries";
import { timePolicyLabel } from "@/lib/hr-format";
import { type SaveGroupInput, useSaveHrGroup } from "@/lib/hr-queries";
import { NATIVE_SELECT, TOUCH } from "./hr-section";

/** The contract's ladder cap (D-32). */
export const LADDER_MAX = 10;

const POLICIES: readonly HrTimePolicy[] = ["monitor", "deduct"];
const CURRENCIES = Object.keys(HR_CURRENCIES) as HrCurrency[];

export interface GroupDraft {
  name: string;
  defaultRouteId: string | null;
  timePolicy: HrTimePolicy;
  currency: HrCurrency;
  ladder: HrLadderLevel[];
}

const draftOf = (g: HrGroup | undefined): GroupDraft => ({
  name: g?.name ?? "",
  defaultRouteId: g?.defaultRouteId ?? null,
  timePolicy: g?.timePolicy ?? "monitor",
  currency: g?.currency ?? "EUR",
  ladder: g?.ladder.map((l) => ({ ...l })) ?? [],
});

/** The create body: names trimmed, empty levels dropped. The API checks uniqueness and the cap again. */
export function groupBody(d: GroupDraft): HrGroupCreate {
  return {
    name: d.name.trim(),
    defaultRouteId: d.defaultRouteId,
    timePolicy: d.timePolicy,
    currency: d.currency,
    ladder: d.ladder
      .map((l) => ({ name: l.name.trim(), requiresApproval: l.requiresApproval }))
      .filter((l) => l.name !== ""),
  };
}

/** Only what changed against the stored group. */
export function groupPatch(group: HrGroup, body: HrGroupCreate, archived: boolean): HrGroupPatch | null {
  const out: Record<string, unknown> = {};
  if (body.name !== group.name) out.name = body.name;
  if (body.defaultRouteId !== group.defaultRouteId) out.defaultRouteId = body.defaultRouteId;
  if (body.timePolicy !== group.timePolicy) out.timePolicy = body.timePolicy;
  if (body.currency !== group.currency) out.currency = body.currency;
  if (JSON.stringify(body.ladder) !== JSON.stringify(group.ladder)) out.ladder = body.ladder;
  if (archived !== (group.archivedAt !== null)) out.archived = archived;
  return Object.keys(out).length > 0 ? (out as HrGroupPatch) : null;
}

/** 07.20 (D-23, PD-16, PD-17): a group's working week, hours per day and holiday calendar, as typed. */
export interface ScheduleDraft {
  /** ISO weekdays, 1 = Monday … 7 = Sunday. */
  workDays: number[];
  hours: string;
  minutes: string;
  calendarId: string | null;
}

export const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

/** The stored schedule, or the database defaults (Mon–Fri, 8 h, no calendar) for a new group. */
export function scheduleDraftOf(g: HrGroup | undefined): ScheduleDraft {
  const daily = g?.dailyMinutes ?? 480;
  return {
    workDays: [...(g?.workDays ?? [1, 2, 3, 4, 5])],
    hours: String(Math.floor(daily / 60)),
    minutes: String(daily % 60),
    calendarId: g?.calendarId ?? null,
  };
}

type ScheduleFields = { workDays: number[]; dailyMinutes: number; calendarId: string | null };

/** The schedule fields to send, or a refusal in words (no working day, hours that aren't a time of day). */
export function scheduleBody(
  d: ScheduleDraft,
): { ok: true; body: ScheduleFields } | { ok: false; error: string } {
  if (d.workDays.length === 0) return { ok: false, error: "Pick at least one working day." };
  const hours = d.hours.trim() || "0";
  const minutes = d.minutes.trim() || "0";
  if (!/^\d{1,2}$/.test(hours) || !/^\d{1,2}$/.test(minutes) || Number(minutes) > 59) {
    return { ok: false, error: "Hours per day must be whole hours and minutes, like 8 and 0." };
  }
  const dailyMinutes = Number(hours) * 60 + Number(minutes);
  if (dailyMinutes < 1 || dailyMinutes > 1440) {
    return { ok: false, error: "Hours per day must be between 1 minute and 24 hours." };
  }
  return {
    ok: true,
    body: {
      workDays: [...new Set(d.workDays)].sort((a, b) => a - b),
      dailyMinutes,
      calendarId: d.calendarId,
    },
  };
}

/** Only the schedule fields that changed against the stored group. */
export function schedulePatch(group: HrGroup, body: ScheduleFields): Partial<ScheduleFields> {
  const stored = scheduleBody(scheduleDraftOf(group));
  const before = stored.ok ? stored.body : null;
  const out: Partial<ScheduleFields> = {};
  if (JSON.stringify(body.workDays) !== JSON.stringify(before?.workDays)) out.workDays = body.workDays;
  if (body.dailyMinutes !== before?.dailyMinutes) out.dailyMinutes = body.dailyMinutes;
  if (body.calendarId !== (group.calendarId ?? null)) out.calendarId = body.calendarId;
  return out;
}

/**
 * A group's fields (D-04, D-32), testable in node: name, default route (live routes, plus the current one), time
 * policy, currency and the ladder (level names in order, "Needs approval" per level, at most 10).
 */
export function GroupForm({
  group,
  routes,
  calendars = [],
  saving,
  error,
  onSubmit,
  onCancel,
}: {
  group?: HrGroup | undefined;
  routes: readonly HrPayRoute[];
  /** 07.20: the organization's holiday calendars (archived ones only when the group still uses one). */
  calendars?: readonly HrCalendar[];
  saving: boolean;
  error: string | null;
  onSubmit: (input: SaveGroupInput | null) => void;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState<GroupDraft>(() => draftOf(group));
  const [archived, setArchived] = useState(group?.archivedAt != null);
  const [schedule, setSchedule] = useState<ScheduleDraft>(() => scheduleDraftOf(group));
  const [localError, setLocalError] = useState<string | null>(null);
  const set = (p: Partial<GroupDraft>) => setDraft((d) => ({ ...d, ...p }));
  const setSched = (p: Partial<ScheduleDraft>) => {
    setLocalError(null);
    setSchedule((s) => ({ ...s, ...p }));
  };
  const offeredCalendars = calendars.filter((c) => c.archivedAt === null || c.id === schedule.calendarId);
  const shown = localError ?? error;
  const setLevel = (i: number, p: Partial<HrLadderLevel>) =>
    setDraft((d) => ({ ...d, ladder: d.ladder.map((l, j) => (j === i ? { ...l, ...p } : l)) }));
  const offered = routes.filter((r) => r.archivedAt === null || r.id === draft.defaultRouteId);

  function submit() {
    const body = groupBody(draft);
    const sched = scheduleBody(schedule);
    if (!sched.ok) return setLocalError(sched.error);
    if (!group) return onSubmit({ id: null, body: { ...body, ...sched.body } });
    const patch = { ...groupPatch(group, body, archived), ...schedulePatch(group, sched.body) };
    onSubmit(Object.keys(patch).length > 0 ? { id: group.id, body: patch as HrGroupPatch } : null);
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <FormField id="hr-group-name" label="Name">
        <Input
          id="hr-group-name"
          value={draft.name}
          maxLength={80}
          required
          onChange={(e) => set({ name: e.target.value })}
          className={TOUCH}
        />
      </FormField>
      <FormField id="hr-group-route" label="Default route" hint="New people in this group are paid this way.">
        <select
          id="hr-group-route"
          value={draft.defaultRouteId ?? ""}
          onChange={(e) => set({ defaultRouteId: e.target.value || null })}
          className={NATIVE_SELECT}
        >
          <option value="">None</option>
          {offered.map((r) => (
            <option key={r.id} value={r.id}>
              {r.archivedAt ? `${r.name} (archived)` : r.name}
            </option>
          ))}
        </select>
      </FormField>
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField id="hr-group-policy" label="Time policy">
          <select
            id="hr-group-policy"
            value={draft.timePolicy}
            onChange={(e) => set({ timePolicy: e.target.value as HrTimePolicy })}
            className={NATIVE_SELECT}
          >
            {POLICIES.map((p) => (
              <option key={p} value={p}>
                {timePolicyLabel(p)}
              </option>
            ))}
          </select>
        </FormField>
        <FormField id="hr-group-currency" label="Currency">
          <select
            id="hr-group-currency"
            value={draft.currency}
            onChange={(e) => set({ currency: e.target.value as HrCurrency })}
            className={NATIVE_SELECT}
          >
            {CURRENCIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </FormField>
      </div>
      <fieldset className="grid gap-2" aria-describedby="hr-group-days-hint">
        <legend className="font-medium text-sm">Working days</legend>
        <p id="hr-group-days-hint" className="text-[13px] text-muted-foreground">
          Used to spot missing days and, on 'deduct' groups, to deduct them.
        </p>
        <div className="grid grid-cols-4 gap-2 sm:grid-cols-7">
          {WEEKDAY_LABELS.map((label, i) => {
            const day = i + 1;
            return (
              <label
                key={label}
                htmlFor={`hr-group-day-${day}`}
                title={WEEKDAY_NAMES[i]}
                className="flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-lg border bg-background px-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5 sm:min-h-9"
              >
                <input
                  id={`hr-group-day-${day}`}
                  type="checkbox"
                  checked={schedule.workDays.includes(day)}
                  onChange={(e) =>
                    setSched({
                      workDays: e.target.checked
                        ? [...schedule.workDays, day]
                        : schedule.workDays.filter((d) => d !== day),
                    })
                  }
                  className="size-4 shrink-0 accent-primary"
                />
                {label}
              </label>
            );
          })}
        </div>
      </fieldset>
      <fieldset className="grid gap-2">
        <legend className="font-medium text-sm">Hours per day</legend>
        <p className="text-[13px] text-muted-foreground">
          Expected on each working day. Weekly hours in a person's terms replace it for that person.
        </p>
        <div className="grid grid-cols-2 gap-4 sm:max-w-xs">
          <FormField id="hr-group-daily-hours" label="Hours">
            <Input
              id="hr-group-daily-hours"
              type="number"
              inputMode="numeric"
              min={0}
              max={24}
              value={schedule.hours}
              onChange={(e) => setSched({ hours: e.target.value })}
              className={TOUCH}
            />
          </FormField>
          <FormField id="hr-group-daily-minutes" label="Minutes">
            <Input
              id="hr-group-daily-minutes"
              type="number"
              inputMode="numeric"
              min={0}
              max={59}
              step={5}
              value={schedule.minutes}
              onChange={(e) => setSched({ minutes: e.target.value })}
              className={TOUCH}
            />
          </FormField>
        </div>
      </fieldset>
      <FormField
        id="hr-group-calendar"
        label="Holiday calendar"
        hint="Its holidays are days off for this group. None: the organization's default calendar."
      >
        <select
          id="hr-group-calendar"
          value={schedule.calendarId ?? ""}
          onChange={(e) => setSched({ calendarId: e.target.value || null })}
          className={NATIVE_SELECT}
        >
          <option value="">None</option>
          {offeredCalendars.map((c) => (
            <option key={c.id} value={c.id}>
              {c.archivedAt ? `${c.name} (archived)` : c.name}
            </option>
          ))}
        </select>
      </FormField>
      <fieldset className="grid gap-2">
        <legend className="font-medium text-sm">Levels</legend>
        <p className="text-[13px] text-muted-foreground">
          From the first level to the top. A level that needs approval is never applied without a manager.
        </p>
        {draft.ladder.length > 0 ? (
          <ol className="grid gap-2">
            {draft.ladder.map((level, i) => (
              <li
                // Levels have no id; the position is their identity while editing.
                // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited in place, never reordered
                key={i}
                data-testid="hr-ladder-level"
                className="grid gap-2 rounded-xl border bg-background p-2.5 sm:grid-cols-[1fr_auto_auto] sm:items-center"
              >
                <Input
                  aria-label={`Level ${i + 1} name`}
                  value={level.name}
                  maxLength={40}
                  onChange={(e) => setLevel(i, { name: e.target.value })}
                  className={TOUCH}
                />
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={level.requiresApproval}
                    onChange={(e) => setLevel(i, { requiresApproval: e.target.checked })}
                    className="size-4 shrink-0 accent-primary"
                  />
                  Needs approval
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  className={TOUCH}
                  onClick={() => set({ ladder: draft.ladder.filter((_, j) => j !== i) })}
                >
                  Remove<span className="sr-only"> level {i + 1}</span>
                </Button>
              </li>
            ))}
          </ol>
        ) : null}
        <Button
          type="button"
          variant="outline"
          className={`${TOUCH} justify-self-start`}
          disabled={draft.ladder.length >= LADDER_MAX}
          onClick={() => set({ ladder: [...draft.ladder, { name: "", requiresApproval: false }] })}
        >
          <Plus />
          Add level
        </Button>
      </fieldset>
      {group ? (
        <label htmlFor="hr-archive-group" className="flex cursor-pointer items-start gap-3 text-sm">
          <input
            id="hr-archive-group"
            type="checkbox"
            checked={archived}
            onChange={(e) => setArchived(e.target.checked)}
            className="mt-0.5 size-4 shrink-0 accent-primary"
          />
          <span>
            Archived
            <span className="block text-muted-foreground text-xs">
              People keep it; it is not offered for new people. Nothing is deleted.
            </span>
          </span>
        </label>
      ) : null}
      {shown ? (
        <p role="alert" className="text-[13px] text-destructive">
          {shown}
        </p>
      ) : null}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        {onCancel ? (
          <Button type="button" variant="outline" className={TOUCH} onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
        <Button type="submit" className={TOUCH} disabled={saving}>
          {saving ? <Spinner /> : null}
          {group ? "Save group" : "Add group"}
        </Button>
      </div>
    </form>
  );
}

/** Add or edit a group in a dialog; the API's refusal stays inline and the dialog stays open. */
export function GroupDialog({
  open,
  onOpenChange,
  group,
  routes,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  group: HrGroup | undefined;
  routes: readonly HrPayRoute[];
}) {
  const save = useSaveHrGroup();
  const calendars = useCalendars(open);
  const close = () => {
    save.reset();
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{group ? "Edit group" : "Add group"}</DialogTitle>
          <DialogDescription>
            Groups set the default route, time policy, currency, working week and levels.
          </DialogDescription>
        </DialogHeader>
        <GroupForm
          key={group?.id ?? "new"}
          group={group}
          routes={routes}
          calendars={calendars.data ?? []}
          saving={save.isPending}
          error={save.isError ? errorMessage(save.error) : null}
          onCancel={close}
          onSubmit={(input) => {
            if (!input) return close();
            save.mutate(input, {
              onSuccess: () => {
                toast.success(group ? "Group saved" : "Group added");
                close();
              },
            });
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
