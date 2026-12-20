"use client";

import {
  APPROVAL_ACTION_LABELS,
  type ApprovalGroup,
  ApprovalReliability,
  ApprovalStatistics,
} from "@ocw/contracts";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { usePersonalAgents } from "@/lib/agent-queries";
import { api } from "@/lib/api";
import { AdaptiveMine } from "./adaptive-mine";
import { shortToolName } from "./tool-call-view";

const selectStyle =
  "max-w-full rounded-md border bg-background px-2 py-1.5 text-sm outline-offset-2 focus-visible:outline-ring max-lg:min-h-11";
const groups = {
  action: "Action",
  tool: "Tool",
  bot: "Agent",
  work_zone: "Work Zone",
} as const satisfies Record<ApprovalGroup, string>;

export function ObservationPeriod({ daysLeft }: { daysLeft: number }) {
  return (
    <div
      className="grid gap-1 border-l-2 border-primary pl-3 text-[13px] leading-5 text-muted-foreground"
      data-testid="approval-observation"
    >
      <p className="font-medium text-foreground">Simulation only</p>
      <p>
        {daysLeft > 0
          ? `${daysLeft} ${daysLeft === 1 ? "day" : "days"} left in the 14-day simulation. Predictions never authorize a call.`
          : "The simulation period has ended. Actions still follow your approval rules."}
      </p>
    </div>
  );
}

export function ReliabilityRows({ items }: { items: ApprovalReliability["items"] }) {
  if (!items.length)
    return (
      <p className="py-5 text-sm text-muted-foreground">Decide a request to see how it turned out here.</p>
    );
  return (
    <ul className="divide-y" data-testid="approval-outcomes">
      {items.map((item) => (
        <li key={item.action} className="grid gap-2 py-4">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h3 className="font-medium text-sm">{APPROVAL_ACTION_LABELS[item.action]}</h3>
            <span className="font-semibold text-[15px] tabular-nums">
              {item.good} of {item.cases}
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
            <div
              className="h-full rounded-full bg-primary"
              style={{ width: `${item.cases ? (100 * item.good) / item.cases : 0}%` }}
            />
          </div>
          <p className="text-[13px] text-muted-foreground">Approved without changes, completed and kept.</p>
          <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
            <span>{item.rejected} rejected</span>
            <span>{item.edited} edited</span>
            <span>{item.failed} failed</span>
            <span>{item.undone} undone</span>
            <span>{item.negative} thumbs down</span>
            <span>{item.positive} thumbs up</span>
          </p>
          {item.predicted > 0 ? (
            <p className="text-xs text-muted-foreground">
              The simulation would have approved {item.predicted}.
            </p>
          ) : null}
          {item.advisoryReason ? (
            <p className="text-[13px] font-medium leading-5">
              Past incidents still require review.{" "}
              {item.advisoryReason === "external_feedback"
                ? "You undid an external action or gave it a thumbs down."
                : "At least two approved calls failed in a recent group of twenty."}
            </p>
          ) : null}
          {item.recommend && !item.advisoryReason ? (
            <p className="text-[13px] font-medium">
              Consider asking an admin about fewer checks for eligible repeats. Your rules stay in effect.
            </p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function FailedRead({ retry }: { retry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
      Couldn’t load the results.
      <Button variant="outline" size="sm" className="max-lg:min-h-11" onClick={retry}>
        Retry
      </Button>
    </div>
  );
}

export function MyReliability() {
  const mine = usePersonalAgents();
  const [agentId, setAgentId] = useState("");
  const report = useQuery({
    queryKey: ["approvals", "reliability", agentId],
    queryFn: ({ signal }) =>
      api.get(`/api/v1/me/approval-reliability${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ""}`, {
        schema: ApprovalReliability,
        signal,
      }),
    retry: false,
  });
  return (
    <section className="grid gap-4" data-testid="my-approval-reliability">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold text-base">How your agents did</h2>
        {!!mine.data?.bots.length && (
          <select
            className={selectStyle}
            aria-label="Filter by agent"
            value={agentId}
            onChange={(e) => setAgentId(e.currentTarget.value)}
          >
            <option value="">All my requests</option>
            {mine.data.bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        )}
      </div>
      <p className="text-sm leading-5 text-muted-foreground">
        A good result means the action ran successfully as approved, with no thumbs down or undo. Actions
        still waiting to run don’t count as good results.
      </p>
      {report.isPending ? (
        <Skeleton className="h-24" />
      ) : report.isError ? (
        <FailedRead retry={() => void report.refetch()} />
      ) : (
        <>
          <ReliabilityRows items={report.data.items} />
          <ObservationPeriod daysLeft={report.data.daysLeft} />
        </>
      )}
      <details className="text-[13px] leading-5 text-muted-foreground">
        <summary className="cursor-pointer font-medium text-foreground max-lg:min-h-11 max-lg:py-3">
          How suggestions work
        </summary>
        <p className="mt-2">
          Suggestions need at least 30 cases across 10 days and two approvers. Recent results count more. A
          decision in under two seconds counts half as much. We suggest fewer checks only when the lower
          confidence bound reaches 95%.
        </p>
      </details>
      <Link
        className="flex items-center justify-self-start py-2 text-sm font-medium text-primary hover:underline max-lg:min-h-11"
        href="/approvals?box=requested"
      >
        Review my requests and report changes
      </Link>
      <AdaptiveMine bots={mine.data?.bots ?? []} />
    </section>
  );
}

const columns = ["Approved", "Rejected", "Edited", "Avg. time", "Failed", "Would approve"] as const;

export function StatisticsRows({
  items,
  group,
}: {
  items: ApprovalStatistics["items"];
  group: ApprovalGroup;
}) {
  const rows = items.filter((row) => row.group === group);
  if (!rows.length)
    return <p className="py-4 text-sm text-muted-foreground">No decisions in this group yet.</p>;
  return (
    <section
      aria-label={`Outcomes by ${groups[group]}`}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users must be able to scroll a wide table.
      tabIndex={0}
      className="min-w-0 overflow-x-auto outline-offset-2 focus-visible:outline-ring"
    >
      <table className="w-full border-collapse text-right text-[13px] tabular-nums max-lg:block max-lg:text-left">
        <caption className="sr-only">Approval outcomes by {groups[group]}</caption>
        <thead className="max-lg:sr-only">
          <tr className="text-xs text-muted-foreground">
            {[groups[group], ...columns].map((label) => (
              <th
                key={label}
                scope="col"
                className="whitespace-nowrap p-2 font-medium first:pl-0 first:text-left last:pr-0"
              >
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="max-lg:block">
          {rows.map((r) => (
            <tr
              key={r.agentId ?? r.label}
              className="border-t max-lg:grid max-lg:grid-cols-3 max-lg:gap-y-3 max-lg:py-3"
            >
              <th
                scope="row"
                className="min-w-28 py-3 pr-3 text-left font-medium [overflow-wrap:anywhere] max-lg:col-span-3 max-lg:py-0 lg:max-w-60"
              >
                {group === "tool" ? shortToolName(r.label) : r.label}
              </th>
              {[
                r.approved,
                r.rejected,
                r.edited,
                `${(r.averageDecisionMs / 1000).toFixed(1)} s`,
                r.failed,
                r.predicted,
              ].map((value, index) => (
                <td
                  key={columns[index]}
                  className="align-top last:pr-0 lg:whitespace-nowrap lg:px-2 lg:align-middle"
                >
                  <span aria-hidden="true" className="block text-xs text-muted-foreground lg:hidden">
                    {columns[index]}
                  </span>
                  {value}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function AdminReport() {
  const [group, setGroup] = useState<ApprovalGroup>("action");
  const report = useQuery({
    queryKey: ["approvals", "statistics"],
    queryFn: ({ signal }) => api.get("/api/v1/approval-statistics", { schema: ApprovalStatistics, signal }),
    retry: false,
  });
  if (report.isPending) return <Skeleton className="h-24" />;
  if (report.isError) return <FailedRead retry={() => void report.refetch()} />;
  return (
    <div className="grid min-w-0 gap-3 pt-3">
      <ObservationPeriod daysLeft={report.data.daysLeft} />
      <label className="flex items-center gap-2 text-sm">
        Group by
        <select
          className={selectStyle}
          value={group}
          onChange={(e) => setGroup(e.currentTarget.value as ApprovalGroup)}
        >
          {Object.entries(groups).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <StatisticsRows items={report.data.items} group={group} />
      <p className="text-xs leading-5 text-muted-foreground">
        {group === "work_zone"
          ? "Only sessions you can read are counted. Failed means the prompt failed after approval. Edits and simulations don’t apply."
          : "Failed counts errors after approval. Would approve is a simulation. Personal agents are grouped together. No individual scores are shown."}
      </p>
    </div>
  );
}

export function ApprovalStatisticsPanel() {
  const [open, setOpen] = useState(false);
  return (
    <section className="min-w-0 border-y py-1">
      <button
        type="button"
        data-testid="approval-statistics"
        aria-expanded={open}
        className="flex min-h-11 w-full items-center gap-2 text-left text-sm font-medium"
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronRight className={open ? "size-4 rotate-90" : "size-4"} /> Approval statistics
      </button>
      {open ? <AdminReport /> : null}
    </section>
  );
}
