import type { PersonalUsage, UsageBudget } from "@ocw/contracts";
import { CircleAlert } from "lucide-react";
import { dollars, integer } from "./usage-breakdown";

const label: Record<UsageBudget["kind"], string> = {
  org_cost: "Organization key cost",
  org_requests: "Organization requests",
  plan_requests: "ChatGPT plan requests",
};
const statuses = {
  active: "",
  no_budget: "No budget",
  unmeasured: "Measurement unavailable",
  disabled: "Disabled",
  exhausted: "Limit reached",
};
function Budget({ b }: { b: UsageBudget }) {
  const value = (n: string) =>
    b.kind === "org_cost" ? dollars(n) + " USD" : integer(n) + (n === "1" ? " request" : " requests");
  return (
    <div className="grid min-w-0 gap-1 border-t py-3 sm:grid-cols-[minmax(0,1fr)_auto]">
      <dt className="text-sm">{label[b.kind]}</dt>
      <dd className="text-sm font-medium tabular-nums [overflow-wrap:anywhere]">
        {b.used !== null && value(b.used)}
        {b.used !== null && b.limit !== null && " of "}
        {b.used !== null && b.limit !== null && value(b.limit)}
        {b.state !== "active" && (
          <span className="block text-muted-foreground sm:text-right">{statuses[b.state]}</span>
        )}
      </dd>
      {b.band && (
        <dd className="flex items-center gap-2 text-sm font-medium sm:col-span-2">
          <CircleAlert aria-hidden className="size-4 shrink-0" />
          At least {b.band}% of today's budget used
        </dd>
      )}
    </div>
  );
}
export function UsageBudgets({ today }: { today: PersonalUsage["today"] }) {
  return (
    <section aria-label="Daily limits">
      <h2 className="font-semibold">Today's limits</h2>
      <p className="mb-3 mt-1 text-xs text-muted-foreground">{today.day} UTC · Resets at 00:00 UTC</p>
      <dl>
        {today.limits.map((b) => (
          <Budget key={b.kind} b={b} />
        ))}
      </dl>
    </section>
  );
}
