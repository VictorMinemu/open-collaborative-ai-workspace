"use client";

import { PersonalUsageQuery, usageActivities, usageBackends } from "@ocw/contracts";
import { ChartNoAxesColumn } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePersonalUsage } from "@/lib/ai-usage-queries";
import { isApiError } from "@/lib/api";
import { useMe } from "@/lib/queries";
import { AgentPagePane } from "./agent-page-pane";
import { activityName, backendName, UsageBreakdown, UsageSummary } from "./usage-breakdown";
import { UsageBudgets } from "./usage-budgets";

const presets = { today: "Today", week: "This week", month: "This month", custom: "Custom" };
const iso = (d: Date) => d.toISOString().slice(0, 10);
const shift = (d: string, n: number) => {
  const ms = Date.parse(d);
  return Number.isFinite(ms) ? iso(new Date(ms + n * 86_400_000)) : "";
};
export function usagePeriod(period: Exclude<keyof typeof presets, "custom">, now: Date) {
  const first = new Date(now);
  if (period === "week") first.setUTCDate(now.getUTCDate() - ((now.getUTCDay() + 6) % 7));
  if (period === "month") first.setUTCDate(1);
  return { from: iso(first), until: shift(iso(now), 1) };
}
const field =
  "min-h-11 min-w-0 w-full rounded-md border bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring";
type Props = { backHref: string | null };
export function PersonalUsagePage({ backHref }: Props) {
  const me = useMe({ enabled: false });
  if (me.isError || !me.data)
    return (
      <AgentPagePane page="usage" icon={ChartNoAxesColumn} title="Your usage" status="" backHref={backHref}>
        <p role="status">Sign in to see your usage.</p>
      </AgentPagePane>
    );
  const { user, organization } = me.data;
  return (
    <MemberUsage
      key={`${organization.id}/${user.id}`}
      org={organization.id}
      user={user.id}
      backHref={backHref}
    />
  );
}
function MemberUsage({ org, user, backHref }: Props & { org: string; user: string }) {
  const [today, setToday] = useState(() => iso(new Date()));
  useEffect(() => {
    const update = () => setToday(iso(new Date()));
    const timer = setInterval(update, 30_000);
    window.addEventListener("focus", update);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", update);
    };
  }, []);
  const [period, setPeriod] = useState<keyof typeof presets>("today");
  const [from, setFrom] = useState(today),
    [end, setEnd] = useState(today);
  const [activity, setActivity] = useState(""),
    [backend, setBackend] = useState("");
  const [model, setModel] = useState(""),
    [provider, setProvider] = useState("");
  const range = period === "custom" ? { from, until: shift(end, 1) } : usagePeriod(period, new Date(today));
  const parsed = PersonalUsageQuery.safeParse({
    ...range,
    activity: activity || undefined,
    backend: backend || undefined,
    model: model || undefined,
    provider: provider || undefined,
  });
  const result = usePersonalUsage(org, user, parsed.data ?? null);
  const report = parsed.success && !result.isError ? result.data : undefined;
  const unauthorized = isApiError(result.error) && [401, 403].includes(result.error.status);
  const filterInvalid =
    !parsed.success && parsed.error.issues.some((i) => ["model", "provider"].includes(String(i.path[0])));
  const clear = () => {
    setActivity("");
    setBackend("");
    setProvider("");
    setModel("");
  };
  const message = !parsed.success
    ? filterInvalid
      ? "Enter a valid model or provider name."
      : "Choose a date range of 1 to 90 days."
    : unauthorized
      ? "You no longer have access to this report."
      : result.isError
        ? "Usage could not be loaded."
        : result.isFetching
          ? "Loading usage…"
          : report?.groups.length
            ? `${report.groups.length} results`
            : "No usage in this period.";
  return (
    <AgentPagePane
      page="usage"
      title="Your usage"
      icon={ChartNoAxesColumn}
      backHref={backHref}
      status={message}
    >
      <div className="space-y-6">
        <section aria-label="Usage filters" className="space-y-3">
          <div role="group" aria-label="Period" className="flex flex-wrap gap-1">
            {(Object.keys(presets) as (keyof typeof presets)[]).map((key) => (
              <Button
                key={key}
                type="button"
                aria-pressed={period === key}
                className="min-h-11"
                variant={period === key ? "secondary" : "ghost"}
                onClick={() => setPeriod(key)}
              >
                {presets[key]}
              </Button>
            ))}
          </div>
          {period === "custom" ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <label htmlFor="usage-from" className="grid gap-1 text-sm">
                Start date in UTC
                <Input
                  id="usage-from"
                  className="min-h-11"
                  type="date"
                  value={from}
                  max={today}
                  onChange={(e) => setFrom(e.target.value)}
                />
              </label>
              <label htmlFor="usage-to" className="grid gap-1 text-sm">
                End date in UTC
                <Input
                  id="usage-to"
                  className="min-h-11"
                  type="date"
                  value={end}
                  max={today}
                  onChange={(e) => setEnd(e.target.value)}
                />
              </label>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              {range.from} through {shift(range.until, -1)} UTC
            </p>
          )}
          <div className="grid min-w-0 grid-cols-1 gap-3 text-sm sm:grid-cols-2">
            <label className="grid min-w-0 gap-1">
              Activity
              <select className={field} value={activity} onChange={(e) => setActivity(e.target.value)}>
                <option value="">All activities</option>
                {usageActivities.map((a) => (
                  <option key={a} value={a}>
                    {activityName[a]}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid min-w-0 gap-1">
              Backend
              <select className={field} value={backend} onChange={(e) => setBackend(e.target.value)}>
                <option value="">All backends</option>
                {usageBackends.map((a) => (
                  <option key={a} value={a}>
                    {backendName[a]}
                  </option>
                ))}
              </select>
            </label>
            <label htmlFor="usage-provider" className="grid min-w-0 gap-1">
              Provider
              <Input
                id="usage-provider"
                className="min-h-11"
                placeholder="All providers"
                autoComplete="off"
                value={provider}
                onChange={(e) => setProvider(e.target.value.trim())}
              />
            </label>
            <label htmlFor="usage-model" className="grid min-w-0 gap-1">
              Model
              <Input
                id="usage-model"
                className="min-h-11"
                placeholder="All models"
                autoComplete="off"
                value={model}
                onChange={(e) => setModel(e.target.value.trim())}
              />
            </label>
          </div>
          {(activity || backend || provider || model) && (
            <Button type="button" variant="outline" className="min-h-11" onClick={clear}>
              Clear filters
            </Button>
          )}
        </section>
        {report ? (
          <>
            <UsageSummary total={report.total} />
            {report.groups.length ? (
              <UsageBreakdown groups={report.groups} />
            ) : (
              <p className="text-sm text-muted-foreground">{message}</p>
            )}
            <UsageBudgets today={report.today} />
          </>
        ) : (
          <div className="space-y-3 text-sm">
            <p>{message}</p>
            {result.isError && !unauthorized && (
              <Button variant="outline" className="min-h-11" onClick={() => void result.refetch()}>
                Retry
              </Button>
            )}
          </div>
        )}
      </div>
    </AgentPagePane>
  );
}
