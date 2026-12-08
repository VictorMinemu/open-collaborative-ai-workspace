"use client";

import {
  formatMinor,
  type HrMonthPersonRow,
  type HrMonthSummary,
  type HrMonthView,
  type HrPayRoute,
  type Totals,
} from "@ocw/contracts";
import { AlertTriangle, CalendarClock, FileSpreadsheet, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage, isApiError } from "@/lib/api";
import { getRuntimeConfig } from "@/lib/config";
import {
  anomalyText,
  currentPeriodIn,
  deltaItems,
  payByLabel,
  peopleCount,
  periodLabel,
  totalsLine,
  totalsParts,
} from "@/lib/hr-format";
import {
  useBuildHrMonth,
  useHrAccess,
  useHrMonth,
  useHrMonthProgress,
  useHrMonths,
  useHrRoutes,
  useHrSettings,
  useReopenHrMonth,
} from "@/lib/hr-queries";
import { cn } from "@/lib/utils";
import { ConfirmMonthDialog } from "./confirm-month-dialog";
import { HrSection, NATIVE_SELECT, TOUCH } from "./hr-section";
import { ManualRateDialog } from "./manual-rate-dialog";
import { MonthProgressView, ReopenMonthDialog } from "./month-progress";
import { MonthStepper } from "./month-stepper";
import { MonthPeopleTable, MonthRouteTable } from "./month-table";
import { ManagersOnly } from "./people-directory";

/**
 * HR › Month (07.19-18; D-05, D-07, D-09, D-11, D-38; HRC-09, HRC-06): the pay run as Gusto/Deel/Factorial show it.
 * A stepper of statuses, a KPI strip, one table per route with subtotals and breakdowns, and a sticky footer with ONE
 * primary button. Confirm is the card's own decision. Every number is the API's: pay totals come from `GET /hr/months`
 * (the server's sum), route subtotals and fundings from the month view; the browser adds nothing up.
 */

export type MonthPrimary = "confirm" | "build" | "none";

/** Confirm while the month's confirm request is pending; Build again for a draft or a request no longer pending. */
export function primaryActionOf(view: Pick<HrMonthView, "status" | "approval">): MonthPrimary {
  if (view.status === "confirmed" || view.status === "paying" || view.status === "closed") return "none";
  if (view.status === "proposed" && view.approval?.status === "pending") return "confirm";
  return "build";
}

export interface MonthRunProps {
  view: HrMonthView;
  /** The server's pay totals of this build (`GET /hr/months`); null while they are re-read. */
  totals: Totals | null;
  months: readonly HrMonthSummary[];
  routes: readonly HrPayRoute[];
  timeZone: string | undefined;
  fxDeviationPercent: string;
  building: boolean;
  onPeriod: (period: string) => void;
  onConfirm: () => void;
  onBuild: () => void;
  onEnterRate: (routeId: string) => void;
  /** Shown above the tables once the month is confirmed (funding and payouts progress). */
  progress?: ReactNode;
}

/** The "vs last month" cell: "New", "No change" or the signed difference per currency, over 10 % highlighted. */
export function DeltaCell({ row }: { row: HrMonthPersonRow }) {
  const items = deltaItems(row.totals, row.previous);
  if (items === null) return <span className="text-muted-foreground text-[13px]">New</span>;
  return (
    <span className="inline-grid justify-items-end gap-0.5">
      {items.map((d) => (
        <span
          key={d.currency}
          className={cn(
            "inline-flex items-center gap-1.5 text-[13px] tabular-nums",
            d.highlight ? "font-medium text-amber-800 dark:text-amber-300" : "text-muted-foreground",
          )}
        >
          {d.text}
          {d.highlight ? <Badge variant="warning">Changed</Badge> : null}
        </span>
      ))}
    </span>
  );
}

const DELTA_COLUMN = { header: "vs last month", cell: (row: HrMonthPersonRow) => <DeltaCell row={row} /> };

/** Every attention item in words with its one fix: a link (person, settings) or "Enter rate" (D-07). */
function AttentionList({
  view,
  routes,
  fxDeviationPercent,
  onEnterRate,
}: {
  view: HrMonthView;
  routes: readonly HrPayRoute[];
  fxDeviationPercent: string;
  onEnterRate: (routeId: string) => void;
}) {
  const names = new Map<string, string>();
  for (const r of view.routes) for (const p of r.people) names.set(p.personId, p.displayName);
  for (const p of view.unrouted) names.set(p.personId, p.displayName);
  for (const p of view.withoutTerms) names.set(p.personId, p.displayName);
  const routeNames = new Map(routes.map((r) => [r.id, r.name]));
  for (const r of view.routes) routeNames.set(r.routeId, r.name);
  const ctx = {
    personName: (id: string) => names.get(id) ?? "Unknown person",
    routeName: (id: string) => routeNames.get(id) ?? "a route",
    dueSteps: view.dueSteps,
    fxDeviationPercent,
  };
  const seen = new Set<string>();
  const items = view.anomalies
    .map((a) => ({ a, out: anomalyText(a, ctx) }))
    .filter(({ out }) => {
      if (seen.has(out.text)) return false;
      seen.add(out.text);
      return true;
    });
  if (items.length === 0) return null;
  return (
    <HrSection
      title={items.length === 1 ? "1 thing needs attention" : `${items.length} things need attention`}
      description="Fix these before you confirm, then build again. The HR agent asks people for what is missing."
      testId="hr-month-attention"
      className="border-amber-300/70 dark:border-amber-400/30"
      bodyClassName="p-0 sm:p-0"
    >
      <ul className="divide-y">
        {items.map(({ a, out }, i) => (
          <li
            // biome-ignore lint/suspicious/noArrayIndexKey: anomalies carry no id; texts are deduplicated above
            key={i}
            className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5"
          >
            <p className="flex min-w-0 items-start gap-2 text-sm">
              <AlertTriangle
                aria-hidden
                className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
              />
              <span>{out.text}</span>
            </p>
            {out.fix.kind === "rate" ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={cn(TOUCH, "max-sm:w-full")}
                onClick={() => a.routeId && onEnterRate(a.routeId)}
              >
                {out.fix.label}
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                className={cn(TOUCH, "max-sm:w-full")}
                render={<Link href={out.fix.href} />}
              >
                {out.fix.label}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </HrSection>
  );
}

/** The pay run's period picker: every built month plus the given one, newest first. */
function PeriodPicker({
  period,
  months,
  onPeriod,
}: {
  period: string;
  months: readonly HrMonthSummary[];
  onPeriod: (period: string) => void;
}) {
  const periods = [...new Set([period, ...months.map((m) => m.period)])].sort().reverse();
  return (
    <div className="flex min-w-0 items-center gap-2">
      <label htmlFor="hr-month-period" className="shrink-0 font-medium text-sm">
        Pay run
      </label>
      <select
        id="hr-month-period"
        value={period}
        onChange={(e) => onPeriod(e.target.value)}
        className={cn(NATIVE_SELECT, "w-auto min-w-40")}
      >
        {periods.map((p) => (
          <option key={p} value={p}>
            {periodLabel(p)}
          </option>
        ))}
      </select>
    </div>
  );
}

function Kpi({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("min-w-0 rounded-xl border bg-card px-3.5 py-3 shadow-xs", className)}>
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="mt-1 font-semibold text-[15px] tabular-nums tracking-tight">{children}</dd>
    </div>
  );
}

/** Period, pay by, headcount, pay totals per currency and funding per route (each as the API gave it). */
function KpiStrip({ view, totals }: { view: HrMonthView; totals: Totals | null }) {
  const payBy = view.routes.length ? Math.min(...view.routes.map((r) => r.payByDay)) : null;
  const funded = view.routes.filter((r) => r.funding !== null);
  return (
    <dl data-testid="hr-month-kpis" className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
      <Kpi label="Period">{periodLabel(view.period)}</Kpi>
      <Kpi label="Pay by">{payBy === null ? "—" : payByLabel(view.period, payBy)}</Kpi>
      <Kpi label="Headcount">{peopleCount(view.headcount)}</Kpi>
      <Kpi label="Total pay" className={funded.length ? undefined : "col-span-2 sm:col-span-1 lg:col-span-2"}>
        {totals === null ? (
          "…"
        ) : (
          <span className="grid gap-0.5">
            {(totalsParts(totals).length ? totalsParts(totals) : ["Nothing to pay"]).map((t) => (
              <span key={t}>{t}</span>
            ))}
          </span>
        )}
      </Kpi>
      {funded.length ? (
        <Kpi label="Funding" className="col-span-2 sm:col-span-1">
          <span className="grid gap-0.5">
            {funded.map((r) =>
              r.funding ? (
                <span key={r.routeId}>
                  {formatMinor(r.funding.totalMinor, r.funding.currency)}
                  {funded.length > 1 ? (
                    <span className="font-normal text-muted-foreground text-xs"> {r.name}</span>
                  ) : null}
                </span>
              ) : null,
            )}
          </span>
        </Kpi>
      ) : null}
    </dl>
  );
}

/** The sticky footer: the total and ONE primary button (Confirm month, or Build again). */
function MonthFooter({
  primary,
  totals,
  building,
  onConfirm,
  onBuild,
}: {
  primary: MonthPrimary;
  totals: Totals | null;
  building: boolean;
  onConfirm: () => void;
  onBuild: () => void;
}) {
  return (
    <div
      data-testid="hr-month-footer"
      className="sticky bottom-0 z-10 -mx-4 border-t bg-background/95 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur supports-[backdrop-filter]:bg-background/80 sm:mx-0 sm:rounded-2xl sm:border sm:px-5 sm:shadow-lg"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="min-w-0 text-sm">
          <span className="text-muted-foreground">Total </span>
          <span className="font-semibold tabular-nums">{totals === null ? "…" : totalsLine(totals)}</span>
        </p>
        {building ? (
          <p className="flex items-center gap-2 text-muted-foreground text-sm" role="status">
            <Spinner /> Building the pay run…
          </p>
        ) : primary === "confirm" ? (
          <Button
            type="button"
            data-primary="true"
            className={cn(TOUCH, "max-sm:w-full")}
            onClick={onConfirm}
            disabled={totals === null}
          >
            Confirm month
          </Button>
        ) : (
          <Button type="button" data-primary="true" className={cn(TOUCH, "max-sm:w-full")} onClick={onBuild}>
            <RefreshCw aria-hidden />
            Build again
          </Button>
        )}
      </div>
    </div>
  );
}

/** The API route a month's workbook downloads from (07.21 D-26, PD-13): the browser follows it with its cookie. */
export function monthExportUrl(period: string): string {
  return `${getRuntimeConfig().apiUrl}/api/v1/hr/months/${encodeURIComponent(period)}/export.xlsx`;
}

/** "Export to Excel" (07.21 D-26, D-28): a plain download link styled as an outline button, 44 px on phones. */
function ExportLink({ period }: { period: string }) {
  return (
    <a
      href={monthExportUrl(period)}
      download
      data-testid="hr-month-export"
      className={buttonVariants({ variant: "outline", size: "sm", className: cn(TOUCH, "max-sm:w-full") })}
    >
      <FileSpreadsheet aria-hidden />
      Export to Excel
    </a>
  );
}

/** The Month tab once a month exists for the period (presentational; tested with static markup). */
export function MonthRunView(p: MonthRunProps) {
  const { view } = p;
  const primary = primaryActionOf(view);
  const open = primary !== "none";
  return (
    <div className="grid gap-4" data-testid="hr-month-run">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <PeriodPicker period={view.period} months={p.months} onPeriod={p.onPeriod} />
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <MonthStepper status={view.status} />
          {view.builtAt !== null || view.imported ? <ExportLink period={view.period} /> : null}
        </div>
      </div>
      <KpiStrip view={view} totals={p.totals} />
      {open ? (
        <AttentionList
          view={view}
          routes={p.routes}
          fxDeviationPercent={p.fxDeviationPercent}
          onEnterRate={p.onEnterRate}
        />
      ) : null}
      {open && primary === "confirm" && !p.building ? (
        <div className="-mt-1 flex justify-end">
          <Button type="button" variant="ghost" size="sm" className={TOUCH} onClick={p.onBuild}>
            <RefreshCw aria-hidden />
            Rebuild with the latest data
          </Button>
        </div>
      ) : null}
      {!open ? p.progress : null}
      {!open ? (
        <div className="mt-2 flex items-center gap-2">
          <h2 className="font-semibold text-[15px] tracking-tight">What was confirmed</h2>
          <Badge variant="outline">Read only</Badge>
        </div>
      ) : null}
      {view.routes.map((route) => (
        <MonthRouteTable
          key={route.routeId}
          route={route}
          period={view.period}
          extra={DELTA_COLUMN}
          fundingAction={
            open && route.fundingStatus === "rate_missing" ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={TOUCH}
                onClick={() => p.onEnterRate(route.routeId)}
              >
                Enter rate
              </Button>
            ) : undefined
          }
        />
      ))}
      {view.unrouted.length ? (
        <HrSection
          title="Not on a route"
          description="These people have pay but no route to pay them. Give them a route, then build again."
          testId="hr-month-unrouted"
          bodyClassName="p-0 sm:p-0"
        >
          <MonthPeopleTable
            caption="People without a route"
            routeKey="unrouted"
            people={view.unrouted}
            extra={DELTA_COLUMN}
          />
        </HrSection>
      ) : null}
      {view.routes.length === 0 && view.unrouted.length === 0 ? (
        <HrSection title="Nobody to pay" testId="hr-month-nobody">
          <p className="text-muted-foreground text-sm">
            This pay run has no lines. Add people with pay terms, then build again.
          </p>
        </HrSection>
      ) : null}
      {open ? (
        <MonthFooter
          primary={primary}
          totals={p.totals}
          building={p.building}
          onConfirm={p.onConfirm}
          onBuild={p.onBuild}
        />
      ) : null}
    </div>
  );
}

/** No month for the period yet: one primary "Build <period>". */
export function MonthEmptyView({
  period,
  months,
  building,
  onBuild,
  onPeriod,
}: {
  period: string;
  months: readonly HrMonthSummary[];
  building: boolean;
  onBuild: () => void;
  onPeriod: (period: string) => void;
}) {
  return (
    <div className="grid gap-4" data-testid="hr-month-empty">
      <PeriodPicker period={period} months={months} onPeriod={onPeriod} />
      <div className="flex flex-col items-center gap-3 rounded-2xl border bg-card px-6 py-12 text-center shadow-xs">
        <CalendarClock aria-hidden className="size-8 text-muted-foreground" />
        <div className="grid gap-1">
          <p className="font-semibold">No pay run for {periodLabel(period)} yet</p>
          <p className="max-w-md text-muted-foreground text-sm">
            The HR agent builds it on the calculation day. You can build it now to review it early.
          </p>
        </div>
        {building ? (
          <p className="flex items-center gap-2 text-muted-foreground text-sm" role="status">
            <Spinner /> Building the pay run…
          </p>
        ) : (
          <Button type="button" data-primary="true" className={cn(TOUCH, "max-sm:w-full")} onClick={onBuild}>
            Build {periodLabel(period)}
          </Button>
        )}
      </div>
    </div>
  );
}

function MonthSkeleton() {
  return (
    <div aria-busy className="grid gap-4" data-testid="hr-month-loading">
      <div className="flex justify-between gap-3">
        <Skeleton className="h-9 w-56" />
        <Skeleton className="h-6 w-72 max-sm:hidden" />
      </div>
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
        {[0, 1, 2, 3, 4].map((i) => (
          <Skeleton key={i} className="h-16 rounded-xl" />
        ))}
      </div>
      <Skeleton className="h-56 rounded-2xl" />
    </div>
  );
}

/** How long the tab re-reads the month after asking for a build before it stops waiting. */
const BUILD_WAIT_MS = 120_000;

/** The Month tab's container: which period, its view and the server's totals, Build and Confirm. */
export function MonthRun({ period: requested }: { period?: string }) {
  const router = useRouter();
  const access = useHrAccess();
  const manager = access.data?.manager ?? false;
  const settings = useHrSettings(manager);
  const months = useHrMonths(manager);
  const routes = useHrRoutes(manager);
  const timeZone = settings.data?.timeZone;

  const fallback =
    months.data?.[0]?.period ??
    (settings.data || settings.isError ? currentPeriodIn(timeZone, new Date()) : null);
  const period = requested ?? fallback;

  // After Build (or a manual rate), the tab re-reads the month until a newer build lands.
  const [waiting, setWaiting] = useState<{ period: string; buildSeq: number; until: number } | null>(null);
  const awaiting = waiting !== null && waiting.period === period;
  const month = useHrMonth(period ?? "", { enabled: manager && period !== null, poll: awaiting });
  const view = month.data;
  const draftRunning = view?.status === "draft";

  const refetchMonths = months.refetch;
  const refetchMonth = month.refetch;
  useEffect(() => {
    if (!waiting) return;
    const landed = view && view.period === waiting.period && view.buildSeq > waiting.buildSeq;
    if (landed || Date.now() > waiting.until) {
      setWaiting(null);
      void refetchMonths();
    }
  }, [view, waiting, refetchMonths]);

  // The totals are the server's sum of the same build; when the list and the view disagree, re-read the older one.
  const summary = view ? months.data?.find((m) => m.id === view.id) : undefined;
  const totals = summary && view && summary.buildSeq === view.buildSeq ? summary.totals : null;
  const lag =
    !view || months.isFetching
      ? "none"
      : !summary || summary.buildSeq < view.buildSeq
        ? "list"
        : summary.buildSeq > view.buildSeq
          ? "view"
          : "none";
  // Once per disagreement (a list that never catches up must not loop).
  const syncKey = `${lag}:${view?.id}:${view?.buildSeq}:${summary?.buildSeq}`;
  const synced = useRef("");
  useEffect(() => {
    if (lag === "none" || synced.current === syncKey) return;
    synced.current = syncKey;
    if (lag === "list") void refetchMonths();
    else void refetchMonth();
  }, [lag, syncKey, refetchMonths, refetchMonth]);

  const build = useBuildHrMonth();
  const [confirming, setConfirming] = useState(false);
  const [rateRouteId, setRateRouteId] = useState<string | null>(null);
  const rateRoute = rateRouteId ? (routes.data?.find((r) => r.id === rateRouteId) ?? null) : null;
  const settled = view !== undefined && primaryActionOf(view) === "none";
  const progress = useHrMonthProgress(period ?? "", manager && period !== null && settled);
  const reopen = useReopenHrMonth();
  const [reopenOpen, setReopenOpen] = useState(false);

  if (access.isPending) return <MonthSkeleton />;
  if (!manager)
    return <ManagersOnly what="Only HR managers see the pay run. Your own payments are in My HR." />;
  if (period === null || months.isPending) return <MonthSkeleton />;

  const onPeriod = (p: string) => router.replace(`/hr/month?period=${p}`);
  const startBuild = () =>
    build.mutate(period, {
      onSuccess: () =>
        setWaiting({ period, buildSeq: view?.buildSeq ?? -1, until: Date.now() + BUILD_WAIT_MS }),
      onError: (err) => toast.error(errorMessage(err)),
    });
  const building = build.isPending || awaiting || (draftRunning && view?.builtAt === null);

  if (month.isPending) return <MonthSkeleton />;
  if (month.isError && isApiError(month.error, 404)) {
    return (
      <MonthEmptyView
        period={period}
        months={months.data ?? []}
        building={building}
        onBuild={startBuild}
        onPeriod={onPeriod}
      />
    );
  }
  if (!view) {
    return (
      <div className="rounded-2xl border bg-card">
        <ServerUnreachable
          title="Couldn't load the pay run"
          onRetry={() => void month.refetch()}
          retrying={month.isFetching}
        />
      </div>
    );
  }

  return (
    <>
      <MonthRunView
        view={view}
        totals={totals}
        months={months.data ?? []}
        routes={routes.data ?? []}
        timeZone={timeZone}
        fxDeviationPercent={settings.data?.fxDeviationPercent ?? "5"}
        building={building}
        onPeriod={onPeriod}
        onConfirm={() => setConfirming(true)}
        onBuild={startBuild}
        onEnterRate={setRateRouteId}
        progress={
          progress.data ? (
            <MonthProgressView
              progress={progress.data}
              timeZone={timeZone}
              reopening={reopen.isPending}
              onReopen={() => setReopenOpen(true)}
              onEnterRate={setRateRouteId}
            />
          ) : progress.isError ? (
            <div className="rounded-2xl border bg-card">
              <ServerUnreachable
                title="Couldn't load the payments"
                onRetry={() => void progress.refetch()}
                retrying={progress.isFetching}
              />
            </div>
          ) : (
            <Skeleton className="h-40 rounded-2xl" />
          )
        }
      />
      <ReopenMonthDialog
        open={reopenOpen}
        period={view.period}
        pending={reopen.isPending}
        error={reopen.error}
        onOpenChange={(o) => {
          if (!o) reopen.reset();
          setReopenOpen(o);
        }}
        onConfirm={() =>
          reopen.mutate(view.id, {
            onSuccess: () => {
              setReopenOpen(false);
              toast.success(`${periodLabel(view.period)} reopened. The pay run is being rebuilt.`);
              setWaiting({ period: view.period, buildSeq: view.buildSeq, until: Date.now() + BUILD_WAIT_MS });
            },
          })
        }
      />
      {totals ? (
        <ConfirmMonthDialog open={confirming} onOpenChange={setConfirming} view={view} totals={totals} />
      ) : null}
      <ManualRateDialog
        route={rateRoute}
        period={view.period}
        onOpenChange={(o) => {
          if (!o) setRateRouteId(null);
        }}
        onSaved={(result) => {
          if (result.rebuildQueued) {
            toast.success("Rate saved. The pay run is being rebuilt with it.");
            setWaiting({ period: view.period, buildSeq: view.buildSeq, until: Date.now() + BUILD_WAIT_MS });
          } else {
            toast.success("Rate saved.");
          }
        }}
      />
    </>
  );
}
