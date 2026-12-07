"use client";

import type { HrSettings, HrSettingsPatch } from "@ocw/contracts";
import { Bot, Lock } from "lucide-react";
import Link from "next/link";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Button } from "@/components/ui/button";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { useAgents } from "@/lib/bots-queries";
import { instantLabel } from "@/lib/hr-format";
import { useHrAccess, useHrSettings, usePatchHrSettings, useSetupHr } from "@/lib/hr-queries";
import { cn } from "@/lib/utils";
import { HrSection } from "./hr-section";

/** 44 px on phones, the desktop density from `sm`. */
export const TOUCH = "h-11 sm:h-9";

/** A native select styled like `ui/input` (labelled by `<label for>`; the OS picker on phones). */
export const NATIVE_SELECT = cn(
  "flex w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm shadow-xs outline-none transition-[color,box-shadow,border-color] dark:bg-input/25",
  "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-50",
  "aria-invalid:border-destructive",
  TOUCH,
);

/**
 * HR › Settings (07.19 D-04, D-25, D-29, D-37): set HR up in one click, then the pay run calendar. The API decides and
 * validates everything; its refusals are shown where they happened.
 */
export function HrSettingsPanel() {
  const access = useHrAccess();
  const manager = access.data?.manager ?? false;
  const setUp = access.data?.setUp ?? false;
  const settings = useHrSettings(manager && setUp);
  const setup = useSetupHr();
  const patch = usePatchHrSettings();
  const agents = useAgents();

  if (access.isPending) return <SettingsSkeleton />;
  if (access.isError) {
    return (
      <ServerUnreachable
        title="Couldn't load HR settings"
        onRetry={() => void access.refetch()}
        retrying={access.isFetching}
      />
    );
  }
  if (!manager) {
    return (
      <div className="rounded-2xl border bg-card shadow-xs">
        <EmptyState
          icon={Lock}
          title="HR managers only"
          description="Only HR managers can change HR settings. Your own record is in My HR."
          className="py-12"
        >
          <Button variant="outline" render={<Link href="/hr/me" />}>
            Open My HR
          </Button>
        </EmptyState>
      </div>
    );
  }

  const runSetup = (preset: boolean) =>
    setup.mutate(preset ? { preset: "A" } : {}, {
      onSuccess: () => toast.success("HR is set up"),
    });

  if (!setUp) {
    return (
      <div className="grid gap-4">
        <SetupHrCard
          busy={setup.isPending}
          error={setup.isError ? errorMessage(setup.error) : null}
          onSetup={runSetup}
        />
      </div>
    );
  }

  const agentId = settings.data?.agentId ?? null;
  const handle = agents.data?.agents.find((a) => a.id === agentId)?.username ?? null;
  return (
    <div className="grid gap-4" data-testid="hr-settings">
      {settings.isPending ? (
        <Skeleton className="h-72 rounded-2xl" />
      ) : settings.isError ? (
        <div className="rounded-2xl border bg-card">
          <ServerUnreachable
            title="Couldn't load the pay run calendar"
            onRetry={() => void settings.refetch()}
            retrying={settings.isFetching}
          />
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-3 rounded-2xl border bg-card px-4 py-3.5 shadow-xs sm:flex-row sm:items-center sm:justify-between sm:px-5">
            <HrAgentLine agentId={agentId} handle={handle} />
            {agentId ? null : (
              <Button
                variant="outline"
                className={TOUCH}
                disabled={setup.isPending}
                onClick={() => runSetup(false)}
              >
                {setup.isPending ? <Spinner /> : null}
                Recreate the HR agent
              </Button>
            )}
          </div>
          <PayCalendarForm
            settings={settings.data}
            saving={patch.isPending}
            error={patch.isError ? errorMessage(patch.error) : null}
            onSave={(body) => patch.mutateAsync(body)}
          />
        </>
      )}
    </div>
  );
}

function SettingsSkeleton() {
  return (
    <div aria-busy className="grid gap-4" data-testid="hr-settings-loading">
      <Skeleton className="h-14 rounded-2xl" />
      <Skeleton className="h-72 rounded-2xl" />
    </div>
  );
}

/** Not set up yet: one card, one primary button (D-29, D-32). Preset A is configuration only. */
export function SetupHrCard({
  busy,
  error,
  onSetup,
}: {
  busy: boolean;
  error: string | null;
  onSetup: (preset: boolean) => void;
}) {
  const [preset, setPreset] = useState(true);
  const id = useId();
  return (
    <HrSection title="Set up HR" description="Creates the HR agent and the HR settings." testId="hr-setup">
      <div className="grid gap-4">
        <label
          htmlFor={id}
          className="flex cursor-pointer items-start gap-3 rounded-xl border bg-background p-3.5 text-sm"
        >
          <input
            id={id}
            type="checkbox"
            checked={preset}
            onChange={(e) => setPreset(e.target.checked)}
            data-testid="hr-setup-preset"
            className="mt-0.5 size-4 shrink-0 accent-primary"
          />
          <span className="min-w-0">
            Use preset A (LatAm via provider in USD, Spain direct in EUR, pay run on the 24th)
            <span className="mt-0.5 block text-muted-foreground text-xs">
              Groups, pay routes and days only. You add the people and their amounts.
            </span>
          </span>
        </label>
        {error ? (
          <p role="alert" className="text-[13px] text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end">
          <Button
            data-testid="hr-setup-submit"
            className={cn(TOUCH, "max-sm:w-full")}
            disabled={busy}
            onClick={() => onSetup(preset)}
          >
            {busy ? <Spinner /> : null}
            Set up HR
          </Button>
        </div>
      </div>
    </HrSection>
  );
}

/** "HR agent: @hr" linking to its bot page; a removed agent is said plainly. */
export function HrAgentLine({ agentId, handle }: { agentId: string | null; handle: string | null }) {
  return (
    <p className="flex min-w-0 items-center gap-2 text-sm" data-testid="hr-agent-line">
      <Bot aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0">
        <span className="font-medium">HR agent: </span>
        {agentId ? (
          <Link
            href={`/bots/${agentId}`}
            className="font-medium text-primary underline-offset-4 hover:underline"
          >
            {handle ? `@${handle}` : "Open its page"}
          </Link>
        ) : (
          <span className="text-muted-foreground">removed. Recreate it to answer questions again.</span>
        )}
      </span>
    </p>
  );
}

export interface CalendarDraft {
  calcDay: string;
  calcTime: string;
  timeZone: string;
  chaseDay: string;
}

const draftOf = (s: HrSettings): CalendarDraft => ({
  calcDay: String(s.calcDay),
  calcTime: s.calcTime,
  timeZone: s.timeZone,
  chaseDay: String(s.chaseDay),
});

/**
 * Only the fields that changed, or null. Days are sent as typed (an empty or out-of-range day reaches the API, whose
 * message is the one shown): the browser never second-guesses the contract.
 */
export function calendarPatch(settings: HrSettings, draft: CalendarDraft): HrSettingsPatch | null {
  const out: Partial<Record<keyof CalendarDraft, string | number>> = {};
  const calcDay = Number(draft.calcDay.trim() || 0);
  const chaseDay = Number(draft.chaseDay.trim() || 0);
  if (calcDay !== settings.calcDay) out.calcDay = calcDay;
  if (draft.calcTime !== settings.calcTime) out.calcTime = draft.calcTime;
  if (draft.timeZone !== settings.timeZone) out.timeZone = draft.timeZone;
  if (chaseDay !== settings.chaseDay) out.chaseDay = chaseDay;
  return Object.keys(out).length > 0 ? (out as HrSettingsPatch) : null;
}

function zoneOptions(current: string): string[] {
  const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  return zones.includes(current) ? zones : [current, ...zones];
}

/** The pay run calendar (D-28): labelled fields, the next run read only, one Save. */
export function PayCalendarForm({
  settings,
  saving,
  error,
  onSave,
}: {
  settings: HrSettings;
  saving: boolean;
  error: string | null;
  onSave: (patch: HrSettingsPatch) => Promise<HrSettings>;
}) {
  const [base, setBase] = useState(settings);
  const [draft, setDraft] = useState<CalendarDraft>(() => draftOf(settings));
  // Newer saved settings replace an untouched draft; edits in progress stay.
  if (settings !== base) {
    setBase(settings);
    if (calendarPatch(base, draft) === null) setDraft(draftOf(settings));
  }
  const zones = useMemo(() => zoneOptions(draft.timeZone), [draft.timeZone]);
  const patch = calendarPatch(settings, draft);
  const set = (p: Partial<CalendarDraft>) => setDraft((d) => ({ ...d, ...p }));

  async function submit() {
    if (!patch) return;
    try {
      const saved = await onSave(patch);
      setBase(saved);
      setDraft(draftOf(saved));
      toast.success("Saved");
    } catch {
      // The mutation's error is shown inline under the fields.
    }
  }

  const calcHint = "1 to 28. The HR agent builds the month that day.";
  const chaseHint = "When the agent asks for missing hours or invoices.";
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <HrSection
        title="Pay run calendar"
        description="When the month is built and when missing data is chased."
        testId="hr-calendar"
      >
        <div className="grid gap-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField id="hr-calc-day" label="Calculation day" hint={calcHint}>
              <Input
                id="hr-calc-day"
                type="number"
                inputMode="numeric"
                min={1}
                max={28}
                value={draft.calcDay}
                onChange={(e) => set({ calcDay: e.target.value })}
                aria-describedby={describedBy("hr-calc-day", undefined, calcHint)}
                className={TOUCH}
              />
            </FormField>
            <FormField id="hr-calc-time" label="Time">
              <Input
                id="hr-calc-time"
                type="time"
                value={draft.calcTime}
                onChange={(e) => set({ calcTime: e.target.value })}
                className={TOUCH}
              />
            </FormField>
            <FormField id="hr-time-zone" label="Time zone">
              <select
                id="hr-time-zone"
                value={draft.timeZone}
                onChange={(e) => set({ timeZone: e.target.value })}
                className={NATIVE_SELECT}
              >
                {zones.map((z) => (
                  <option key={z} value={z}>
                    {z}
                  </option>
                ))}
              </select>
            </FormField>
            <FormField id="hr-chase-day" label="Chase day" hint={chaseHint}>
              <Input
                id="hr-chase-day"
                type="number"
                inputMode="numeric"
                min={1}
                max={31}
                value={draft.chaseDay}
                onChange={(e) => set({ chaseDay: e.target.value })}
                aria-describedby={describedBy("hr-chase-day", undefined, chaseHint)}
                className={TOUCH}
              />
            </FormField>
          </div>
          <dl className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-xl bg-muted/40 px-3.5 py-2.5 text-sm">
            <dt className="text-muted-foreground">Next pay run</dt>
            <dd className="font-medium tabular-nums" data-testid="hr-next-run">
              {settings.nextRunAt ? instantLabel(settings.nextRunAt, settings.timeZone) : "Not scheduled"}
            </dd>
          </dl>
          {error ? (
            <p role="alert" className="text-[13px] text-destructive">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end">
            <Button
              type="submit"
              data-testid="hr-calendar-save"
              className={cn(TOUCH, "max-sm:w-full")}
              disabled={!patch || saving}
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
