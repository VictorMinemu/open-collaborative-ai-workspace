"use client";

import {
  HR_RAISE_LEAD_DAYS_DEFAULT,
  type HrGroup,
  type HrPayRoute,
  type HrSettings,
  type HrSettingsPatch,
} from "@ocw/contracts";
import { Bot, Lock, Pencil, Plus } from "lucide-react";
import Link from "next/link";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { useAgents } from "@/lib/bots-queries";
import {
  commissionLabel,
  fxSourceLabel,
  instantLabel,
  routeKindLabel,
  timePolicyLabel,
} from "@/lib/hr-format";
import {
  useHrAccess,
  useHrGroups,
  useHrRoutes,
  useHrSettings,
  usePatchHrSettings,
  useSetupHr,
} from "@/lib/hr-queries";
import { useMembers } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { AbsencePoliciesCard } from "./absence-policies-card";
import { CalendarsCard } from "./calendars-card";
import { GroupDialog } from "./group-dialog";
import { HrManagersCard } from "./hr-managers-card";
import { HR_TABLE, HrEmptyLine, HrSection, NATIVE_SELECT, TOUCH } from "./hr-section";
import { ProfileFieldsCard } from "./profile-fields-card";
import { RouteDialog } from "./route-dialog";
import { TimeSettings } from "./time-settings";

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
        <HrManagersCard canManage={access.data.canManageManagers} />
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
      <RoutesAndGroups />
      <HrManagersCard canManage={access.data.canManageManagers} />
      {/* 07.20-17: time, workers channel, clock start, holidays and time-off policies (managers only, like this panel). */}
      <TimeSettings />
      <CalendarsCard />
      <AbsencePoliciesCard />
      {/* 07.21-11 (D-21): what HR collects about each person. */}
      <ProfileFieldsCard />
    </div>
  );
}

type Editing<T> = { open: false } | { open: true; item: T | undefined };

/** Pay routes and groups (D-04, D-05): plain tables, one Add/Edit dialog each. */
function RoutesAndGroups() {
  const routes = useHrRoutes();
  const groups = useHrGroups();
  const members = useMembers();
  const [route, setRoute] = useState<Editing<HrPayRoute>>({ open: false });
  const [group, setGroup] = useState<Editing<HrGroup>>({ open: false });

  const all = members.data?.members ?? [];
  const names = new Map(all.map((m) => [m.userId, m.displayName]));
  const memberName = (id: string | null) => (id === null ? null : (names.get(id) ?? "A former member"));
  const pickable = all
    .filter((m) => m.status === "active")
    .map((m) => ({ userId: m.userId, displayName: m.displayName }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));

  return (
    <>
      {routes.isPending ? (
        <Skeleton className="h-48 rounded-2xl" />
      ) : routes.isError ? (
        <LoadError what="pay routes" onRetry={() => void routes.refetch()} retrying={routes.isFetching} />
      ) : (
        <PayRoutesTable
          routes={routes.data}
          memberName={memberName}
          onAdd={() => setRoute({ open: true, item: undefined })}
          onEdit={(item) => setRoute({ open: true, item })}
        />
      )}
      {groups.isPending ? (
        <Skeleton className="h-48 rounded-2xl" />
      ) : groups.isError ? (
        <LoadError what="groups" onRetry={() => void groups.refetch()} retrying={groups.isFetching} />
      ) : (
        <GroupsTable
          groups={groups.data}
          routes={routes.data ?? []}
          onAdd={() => setGroup({ open: true, item: undefined })}
          onEdit={(item) => setGroup({ open: true, item })}
        />
      )}
      <RouteDialog
        open={route.open}
        onOpenChange={(open) => setRoute(open && route.open ? route : { open: false })}
        route={route.open ? route.item : undefined}
        members={pickable}
      />
      <GroupDialog
        open={group.open}
        onOpenChange={(open) => setGroup(open && group.open ? group : { open: false })}
        group={group.open ? group.item : undefined}
        routes={routes.data ?? []}
      />
    </>
  );
}

function LoadError({ what, onRetry, retrying }: { what: string; onRetry: () => void; retrying: boolean }) {
  return (
    <div className="rounded-2xl border bg-card">
      <ServerUnreachable title={`Couldn't load the ${what}`} onRetry={onRetry} retrying={retrying} />
    </div>
  );
}

const dash = (v: string | null) => v ?? "—";

function ArchivedBadge({ at }: { at: string | null }) {
  return at ? <Badge variant="outline">Archived</Badge> : null;
}

function EditButton({ name, onClick }: { name: string; onClick: () => void }) {
  return (
    <Button variant="outline" size="sm" className="max-sm:h-11 max-sm:px-4" onClick={onClick}>
      <Pencil />
      Edit<span className="sr-only"> {name}</span>
    </Button>
  );
}

/** "Pay routes": a plain captioned table from `sm`, stacked items on phones (no sideways scroll at 390 px). */
export function PayRoutesTable({
  routes,
  memberName,
  onAdd,
  onEdit,
}: {
  routes: readonly HrPayRoute[];
  memberName: (userId: string | null) => string | null;
  onAdd: () => void;
  onEdit: (route: HrPayRoute) => void;
}) {
  return (
    <HrSection
      title="Pay routes"
      description="Who pays, through whom, in which currency and by which day."
      testId="hr-routes"
      bodyClassName="p-0 sm:p-0"
      action={
        <Button variant="outline" className={TOUCH} onClick={onAdd}>
          <Plus />
          Add route
        </Button>
      }
    >
      {routes.length === 0 ? (
        <HrEmptyLine>No pay routes yet. Add the first one.</HrEmptyLine>
      ) : (
        <>
          <div className={cn(HR_TABLE.wrap, "overflow-x-auto")}>
            <table className={HR_TABLE.table}>
              <caption className="sr-only">Pay routes</caption>
              <thead className={HR_TABLE.head}>
                <tr>
                  {[
                    "Name",
                    "Kind",
                    "Payer",
                    "Intermediary",
                    "Pays in",
                    "Funds in",
                    "FX",
                    "Commission",
                    "Pay by",
                  ].map((h) => (
                    <th key={h} scope="col" className={HR_TABLE.th}>
                      {h}
                    </th>
                  ))}
                  <th scope="col" className={HR_TABLE.th}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className={HR_TABLE.body}>
                {routes.map((r) => (
                  <tr
                    key={r.id}
                    data-testid="hr-route-row"
                    className={cn(r.archivedAt && "text-muted-foreground")}
                  >
                    <th scope="row" className={cn(HR_TABLE.td, "text-left font-medium")}>
                      <span className="flex flex-wrap items-center gap-1.5">
                        {r.name}
                        <ArchivedBadge at={r.archivedAt} />
                      </span>
                    </th>
                    <td className={HR_TABLE.td}>{routeKindLabel(r.kind)}</td>
                    <td className={HR_TABLE.td}>{dash(memberName(r.payerUserId))}</td>
                    <td className={HR_TABLE.td}>{dash(memberName(r.intermediaryUserId))}</td>
                    <td className={HR_TABLE.td}>{r.payCurrency}</td>
                    <td className={HR_TABLE.td}>{dash(r.fundingCurrency)}</td>
                    <td className={HR_TABLE.td}>{r.fxSource ? fxSourceLabel(r.fxSource) : "—"}</td>
                    <td className={cn(HR_TABLE.td, "tabular-nums")}>{commissionLabel(r)}</td>
                    <td className={cn(HR_TABLE.td, "whitespace-nowrap")}>Day {r.payByDay}</td>
                    <td className={cn(HR_TABLE.td, "text-right")}>
                      <EditButton name={r.name} onClick={() => onEdit(r)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className={HR_TABLE.stacked} data-testid="hr-routes-stacked">
            {routes.map((r) => (
              <li key={r.id} className="grid gap-1.5 px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="font-medium text-sm">{r.name}</span>
                    <Badge variant="secondary">{routeKindLabel(r.kind)}</Badge>
                    <ArchivedBadge at={r.archivedAt} />
                  </span>
                  <EditButton name={r.name} onClick={() => onEdit(r)} />
                </div>
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-muted-foreground text-xs">
                  <dt>Payer</dt>
                  <dd className="text-foreground">{dash(memberName(r.payerUserId))}</dd>
                  {r.kind === "via_intermediary" ? (
                    <>
                      <dt>Intermediary</dt>
                      <dd className="text-foreground">{dash(memberName(r.intermediaryUserId))}</dd>
                    </>
                  ) : null}
                  <dt>Pays in</dt>
                  <dd className="text-foreground">
                    {r.payCurrency}
                    {r.fundingCurrency
                      ? ` · funds in ${r.fundingCurrency}${r.fxSource ? ` (${fxSourceLabel(r.fxSource)})` : ""}`
                      : ""}
                  </dd>
                  {r.fundingCurrency ? (
                    <>
                      <dt>Commission</dt>
                      <dd className="text-foreground tabular-nums">{commissionLabel(r)}</dd>
                    </>
                  ) : null}
                  <dt>Pay by</dt>
                  <dd className="text-foreground">Day {r.payByDay}</dd>
                </dl>
              </li>
            ))}
          </ul>
        </>
      )}
    </HrSection>
  );
}

function levelsLabel(group: HrGroup): string {
  if (group.ladder.length === 0) return "—";
  return group.ladder.map((l) => (l.requiresApproval ? `${l.name} (needs approval)` : l.name)).join(" → ");
}

/** "Groups": a plain captioned table from `sm`, stacked items on phones. */
export function GroupsTable({
  groups,
  routes,
  onAdd,
  onEdit,
}: {
  groups: readonly HrGroup[];
  routes: readonly HrPayRoute[];
  onAdd: () => void;
  onEdit: (group: HrGroup) => void;
}) {
  const routeName = (id: string | null) => (id ? (routes.find((r) => r.id === id)?.name ?? "—") : "—");
  return (
    <HrSection
      title="Groups"
      description="Default route, time policy, currency and levels for the people in each group."
      testId="hr-groups"
      bodyClassName="p-0 sm:p-0"
      action={
        <Button variant="outline" className={TOUCH} onClick={onAdd}>
          <Plus />
          Add group
        </Button>
      }
    >
      {groups.length === 0 ? (
        <HrEmptyLine>No groups yet. Add the first one.</HrEmptyLine>
      ) : (
        <>
          <div className={HR_TABLE.wrap}>
            <table className={HR_TABLE.table}>
              <caption className="sr-only">Groups</caption>
              <thead className={HR_TABLE.head}>
                <tr>
                  {["Name", "Default route", "Time policy", "Currency", "Levels"].map((h) => (
                    <th key={h} scope="col" className={HR_TABLE.th}>
                      {h}
                    </th>
                  ))}
                  <th scope="col" className={HR_TABLE.th}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className={HR_TABLE.body}>
                {groups.map((g) => (
                  <tr
                    key={g.id}
                    data-testid="hr-group-row"
                    className={cn(g.archivedAt && "text-muted-foreground")}
                  >
                    <th scope="row" className={cn(HR_TABLE.td, "text-left font-medium")}>
                      <span className="flex flex-wrap items-center gap-1.5">
                        {g.name}
                        <ArchivedBadge at={g.archivedAt} />
                      </span>
                    </th>
                    <td className={HR_TABLE.td}>{routeName(g.defaultRouteId)}</td>
                    <td className={HR_TABLE.td}>{timePolicyLabel(g.timePolicy)}</td>
                    <td className={HR_TABLE.td}>{g.currency}</td>
                    <td className={HR_TABLE.td}>{levelsLabel(g)}</td>
                    <td className={cn(HR_TABLE.td, "text-right")}>
                      <EditButton name={g.name} onClick={() => onEdit(g)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className={HR_TABLE.stacked} data-testid="hr-groups-stacked">
            {groups.map((g) => (
              <li key={g.id} className="grid gap-1.5 px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="font-medium text-sm">{g.name}</span>
                    <Badge variant="secondary">{g.currency}</Badge>
                    <ArchivedBadge at={g.archivedAt} />
                  </span>
                  <EditButton name={g.name} onClick={() => onEdit(g)} />
                </div>
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-muted-foreground text-xs">
                  <dt>Default route</dt>
                  <dd className="text-foreground">{routeName(g.defaultRouteId)}</dd>
                  <dt>Time policy</dt>
                  <dd className="text-foreground">{timePolicyLabel(g.timePolicy)}</dd>
                  <dt>Levels</dt>
                  <dd className="text-foreground">{levelsLabel(g)}</dd>
                </dl>
              </li>
            ))}
          </ul>
        </>
      )}
    </HrSection>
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
  chaseTime: string;
  /** 07.21 (D-41, HRO-05): days before the calc day the agent proposes due raises. */
  raiseLeadDays: string;
}

/** A 07.20 row without `raiseLeadDays` means the API's default. */
const leadDaysOf = (s: HrSettings) => s.raiseLeadDays ?? HR_RAISE_LEAD_DAYS_DEFAULT;

const draftOf = (s: HrSettings): CalendarDraft => ({
  calcDay: String(s.calcDay),
  calcTime: s.calcTime,
  timeZone: s.timeZone,
  chaseDay: String(s.chaseDay),
  chaseTime: s.chaseTime,
  raiseLeadDays: String(leadDaysOf(s)),
});

/**
 * Only the fields that changed, or null. Days are sent as typed (an empty or out-of-range day reaches the API, whose
 * message is the one shown): the browser never second-guesses the contract.
 */
export function calendarPatch(settings: HrSettings, draft: CalendarDraft): HrSettingsPatch | null {
  const out: Partial<Record<keyof CalendarDraft, string | number>> = {};
  const calcDay = Number(draft.calcDay.trim() || 0);
  const chaseDay = Number(draft.chaseDay.trim() || 0);
  const raiseLeadDays = Number(draft.raiseLeadDays.trim() || 0);
  if (calcDay !== settings.calcDay) out.calcDay = calcDay;
  if (draft.calcTime !== settings.calcTime) out.calcTime = draft.calcTime;
  if (draft.timeZone !== settings.timeZone) out.timeZone = draft.timeZone;
  if (chaseDay !== settings.chaseDay) out.chaseDay = chaseDay;
  if (draft.chaseTime !== settings.chaseTime) out.chaseTime = draft.chaseTime;
  if (raiseLeadDays !== leadDaysOf(settings)) out.raiseLeadDays = raiseLeadDays;
  return Object.keys(out).length > 0 ? (out as HrSettingsPatch) : null;
}

function zoneOptions(current: string): string[] {
  const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  return zones.includes(current) ? zones : [current, ...zones];
}

/**
 * The Agenda (07.19 D-28, 07.21 D-28, D-41): when the month is built, when unmarked payments are chased and how early
 * raises are proposed; labelled fields, the next run read only, one Save.
 */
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
  const chaseHint =
    "The agent reminds payers and intermediaries of anything not marked. Day 29–31 means the last day in short months.";
  const raiseHint =
    "0 to 27. Raise steps that need approval become proposals this many days before the calc day.";
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <HrSection
        title="Agenda"
        description="When the month is built, when unmarked payments are chased and when raises are proposed."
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
            <FormField id="hr-calc-time" label="Calculation time">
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
            <FormField id="hr-chase-time" label="Chase time">
              <Input
                id="hr-chase-time"
                type="time"
                value={draft.chaseTime}
                onChange={(e) => set({ chaseTime: e.target.value })}
                className={TOUCH}
              />
            </FormField>
            <FormField
              id="hr-raise-lead-days"
              label="Propose raises (days before the calc day)"
              hint={raiseHint}
            >
              <Input
                id="hr-raise-lead-days"
                type="number"
                inputMode="numeric"
                min={0}
                max={27}
                value={draft.raiseLeadDays}
                onChange={(e) => set({ raiseLeadDays: e.target.value })}
                aria-describedby={describedBy("hr-raise-lead-days", undefined, raiseHint)}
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
