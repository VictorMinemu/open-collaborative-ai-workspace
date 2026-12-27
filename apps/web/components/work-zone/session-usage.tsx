"use client";

import type { WorkSession, WorkSessionUsage } from "@ocw/contracts";
import { ChartColumn } from "lucide-react";
import type { ReactNode } from "react";
import { formatCostMicros } from "@/lib/ai-format";
import { usagePending } from "@/lib/use-live-session";
import { cn } from "@/lib/utils";
import { RUNTIMES } from "./meta";

type Source = {
  session: Pick<WorkSession, "runtime" | "settings"> & Partial<Pick<WorkSession, "status">>;
  usage: WorkSessionUsage | undefined;
};
type Cost = NonNullable<WorkSessionUsage["yourCost"]>;
const tokens = new Intl.NumberFormat("en-US");
const coverage: Record<Cost["coverage"][number], string> = {
  measured: "Measured usage",
  estimated: "Estimated usage",
  pending: "Pending receipts",
  partial: "Incomplete records",
  aggregate: "Aggregate receipt",
  historical: "Historical records",
  self_hosted: "Self-hosted model",
  subscription: "Subscription",
  synthetic: "Test usage",
  in_doubt: "Unconfirmed usage",
  unavailable: "Amount unavailable",
  unknown: "Unpriced usage",
};

function amounts(cost: Cost) {
  const values: string[] = [];
  if (cost.costMicrosUsd !== null) values.push(`${formatCostMicros(cost.costMicrosUsd, false)} measured`);
  if (cost.estimatedMicrosUsd !== null)
    values.push(`${formatCostMicros(cost.estimatedMicrosUsd, false)} estimated`);
  if (values.length) return values.join(" · ");
  if (cost.coverage.includes("pending")) return "Pending";
  if (cost.coverage.includes("subscription")) return "Subscription";
  if (cost.coverage.includes("self_hosted")) return "Self-hosted";
  if (cost.coverage.includes("unknown")) return "Unpriced";
  return "Unavailable";
}

// These are cumulative counts. Cached input and reasoning are subsets. There is
// no authorized live occupancy in a session receipt or the effective window.
function summary({ session, usage }: Source) {
  const window = session.settings.effective?.contextWindow;
  const cost = usage?.yourCost;
  const counted = usage && usage.completeness !== "unavailable" && usage.completeness !== "empty";
  const total = counted ? BigInt(usage.inputTokens) + BigInt(usage.outputTokens) : null;
  const pending = usagePending(usage);
  const showCount = total !== null && (!pending || total > 0);
  return {
    count: showCount
      ? `${tokens.format(total)} tokens`
      : pending
        ? "Usage pending"
        : usage?.completeness === "empty"
          ? "No usage yet"
          : "Usage unavailable",
    observed: showCount ? usage : undefined,
    cost: cost ? amounts(cost) : null,
    window: window ? tokens.format(window) : null,
    status: pending
      ? "Receipts pending"
      : usage?.completeness === "partial"
        ? "Incomplete records"
        : usage?.completeness === "aggregate"
          ? "Aggregate receipt"
          : usage?.completeness === "recorded"
            ? "Recorded usage"
            : null,
  };
}

export function SessionUsageIndicator({
  session,
  usage,
  open,
  onOpen,
  className,
}: Source & {
  open: boolean;
  onOpen: (trigger: HTMLButtonElement) => void;
  className?: string;
}) {
  const view = summary({ session, usage });
  return (
    <button
      type="button"
      data-testid="session-usage"
      aria-expanded={open}
      onClick={(event) => onOpen(event.currentTarget)}
      className={cn(
        "inline-flex min-h-[44px] max-w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg px-2 py-1 text-left text-xs text-muted-foreground tabular-nums [overflow-wrap:anywhere] hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-expanded:bg-accent aria-expanded:text-foreground",
        className,
      )}
    >
      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
        <ChartColumn aria-hidden className="size-4 shrink-0" />
        Context
      </span>
      <span className="font-medium text-foreground">{view.count}</span>
      {session.status === "failed" && !session.settings.effective ? null : (
        <span>{view.window ? `${view.window} window` : "Window unknown"}</span>
      )}
      {session.settings.pending ? <span>Settings pending</span> : null}
      {view.cost !== null ? <span>Your cost {view.cost}</span> : null}
      {view.observed && (usage?.completeness === "partial" || usagePending(usage)) ? (
        <span>{view.status}</span>
      ) : null}
    </button>
  );
}

function Row({ label, children, subset = false }: { label: string; children: ReactNode; subset?: boolean }) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-1">
      <dt className={subset ? "pl-3 text-xs text-muted-foreground" : "text-muted-foreground"}>{label}</dt>
      <dd className="min-w-0 font-medium tabular-nums">{children}</dd>
    </div>
  );
}

/** A late settlement can remove the retry while it holds focus. Move to
 * the retained keyboard scroll target before the browser falls back to body. */
export function usageRetryRef(button: HTMLButtonElement | null) {
  if (!button) return;
  return () => {
    if (button.ownerDocument.activeElement === button)
      button.closest<HTMLElement>('[role="region"]')?.focus({ preventScroll: true });
  };
}

export function SessionUsagePanel({ session, usage, onRetry }: Source & { onRetry?: () => void }) {
  const { effective, requested, pending } = session.settings;
  const { count, observed, cost, window, status } = summary({ session, usage });
  return (
    <div data-testid="context-panel" className="grid min-w-0 gap-5 text-sm [overflow-wrap:anywhere]">
      <section aria-label="Session tokens">
        <h3 className="text-sm font-semibold">Session tokens</h3>
        <p className="mt-1 text-lg font-medium tabular-nums">{count}</p>
        {status ? <p className="text-xs text-muted-foreground">{status}</p> : null}
        {onRetry && usagePending(usage) ? (
          <button
            ref={usageRetryRef}
            type="button"
            className="mt-2 min-h-[44px] rounded-lg border px-3 py-2 text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
            onClick={onRetry}
          >
            Refresh usage
          </button>
        ) : null}
        {observed ? (
          <>
            <dl className="mt-2">
              <Row label="Input">{tokens.format(observed.inputTokens)}</Row>
              <Row label="Cached input" subset>
                {tokens.format(observed.cachedInputTokens)}
              </Row>
              <Row label="Output">{tokens.format(observed.outputTokens)}</Row>
              <Row label="Reasoning" subset>
                {tokens.format(observed.reasoningTokens)}
              </Row>
            </dl>
            <p className="mt-1 text-xs text-muted-foreground">
              Input includes cached tokens. Output includes reasoning tokens.
            </p>
          </>
        ) : null}
      </section>
      <section className="border-t pt-4" aria-label="Runtime settings">
        <h3 className="text-sm font-semibold">Runtime settings</h3>
        <dl className="mt-2">
          <Row label="Runtime">{RUNTIMES[session.runtime].label}</Row>
          <Row label="Active model">{effective?.model?.trim() || "Unknown"}</Row>
          <Row label="Context window">{window ? `${window} tokens` : "Unknown"}</Row>
        </dl>
        <p className="mt-1 text-xs text-muted-foreground">
          Live context use is unavailable. The session count covers all recorded turns.
        </p>
        {pending ? (
          <div className="mt-3 rounded-lg bg-muted px-3 py-2">
            <p className="font-medium">Pending runtime confirmation</p>
            <dl>
              {requested.model !== undefined ? (
                <Row label="Requested model">{requested.model ?? "Runtime default"}</Row>
              ) : null}
              {requested.contextWindow !== undefined ? (
                <Row label="Requested window">
                  {requested.contextWindow === null
                    ? "Runtime default"
                    : `${tokens.format(requested.contextWindow)} tokens`}
                </Row>
              ) : null}
            </dl>
          </div>
        ) : null}
      </section>
      <section className="border-t pt-4">
        {cost !== null && usage?.yourCost ? (
          <>
            <h3 className="text-sm font-semibold">Your cost</h3>
            <p className="mt-1 font-medium tabular-nums">{cost}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Only your usage in this session. Amounts in USD.
            </p>
            <ul className="mt-2 flex flex-wrap gap-1.5">
              {usage.yourCost.coverage.map((item) => (
                <li key={item} className="rounded-sm bg-muted px-2 py-1 text-xs">
                  {coverage[item]}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">Cost is unavailable for this account.</p>
        )}
      </section>
    </div>
  );
}
