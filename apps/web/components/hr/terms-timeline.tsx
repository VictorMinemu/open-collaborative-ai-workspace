import { formatMinor, type HrRaiseRule, type HrTerms } from "@ocw/contracts";
import { Badge } from "@/components/ui/badge";
import { dateLabel } from "@/lib/hr-format";
import { basisName, correctedIds, currentTermsOf, termsOrder } from "@/lib/hr-people";
import { cn } from "@/lib/utils";
import { HR_TABLE, HrEmptyLine } from "./hr-section";

export const NO_TERMS_LINE = "No terms yet. Add the first change to set this person's pay.";

/** "past": an earlier row; "current": in force today; "scheduled": starts later; "corrected": replaced by a fix. */
export type TimelineState = "past" | "current" | "scheduled" | "corrected";

export interface TimelineRow {
  id: string;
  /** "11 Jan 2026". */
  effectiveFrom: string;
  basis: string;
  /** "1,200.00 USD", "2.50 EUR + 0.30 EUR per km", or "—" for invoice terms. */
  amount: string;
  reason: string;
  changedBy: string;
  state: TimelineState;
  /** Benefits worth a word: "Paid vacations", "Paid holidays". */
  extras: string[];
}

function amountOf(t: HrTerms): string {
  if (t.amountMinor === null) return "—";
  const base = formatMinor(t.amountMinor, t.currency);
  return t.perKmMinor !== null ? `${base} + ${formatMinor(t.perKmMinor, t.currency)} per km` : base;
}

/**
 * The timeline in words (D-03, display only): rows in the engine's order with each correction placed right below the
 * row it corrects; "current" is the latest row in force today among rows not corrected (the engine's rule).
 */
export function timelineRows(
  terms: readonly HrTerms[],
  today: string,
  changedBy: (row: Pick<HrTerms, "createdBy" | "createdByAgentId">) => string,
): TimelineRow[] {
  const corrected = correctedIds(terms);
  const current = currentTermsOf(terms, today);
  const sorted = [...terms].sort(termsOrder);
  const fixes = new Map<string, HrTerms[]>();
  for (const t of sorted) {
    if (t.corrects && terms.some((o) => o.id === t.corrects)) {
      fixes.set(t.corrects, [...(fixes.get(t.corrects) ?? []), t]);
    }
  }
  const ordered: HrTerms[] = [];
  const place = (t: HrTerms) => {
    ordered.push(t);
    for (const fix of fixes.get(t.id) ?? []) place(fix);
  };
  for (const t of sorted) if (!(t.corrects && fixes.get(t.corrects)?.includes(t))) place(t);

  return ordered.map((t) => ({
    id: t.id,
    effectiveFrom: dateLabel(t.effectiveFrom),
    basis: basisName(t.basis),
    amount: amountOf(t),
    reason: t.reason || (t.fromRaiseRuleId ? "Approved raise step" : "—"),
    changedBy: changedBy(t),
    state: corrected.has(t.id)
      ? "corrected"
      : t.id === current?.id
        ? "current"
        : t.effectiveFrom > today
          ? "scheduled"
          : "past",
    extras: [t.paidVacations ? "Paid vacations" : null, t.paidHolidays ? "Paid holidays" : null].filter(
      (x): x is string => x !== null,
    ),
  }));
}

const STATE_BADGE: Partial<
  Record<TimelineState, { label: string; variant: "brand" | "warning" | "outline" }>
> = {
  current: { label: "Current", variant: "brand" },
  scheduled: { label: "Scheduled", variant: "warning" },
  corrected: { label: "Corrected", variant: "outline" },
};

function StateBadge({ state }: { state: TimelineState }) {
  const badge = STATE_BADGE[state];
  return badge ? <Badge variant={badge.variant}>{badge.label}</Badge> : null;
}

const rowTone = (state: TimelineState) =>
  cn(
    state === "current" && "bg-primary/[0.06] dark:bg-primary/10",
    state === "corrected" && "text-muted-foreground",
  );
const strike = (state: TimelineState) =>
  state === "corrected" ? "line-through decoration-muted-foreground/70" : null;

/**
 * Terms (07.19 D-03, HRC-03; Hibob/BambooHR): an effective-dated table, Effective from · Basis · Amount · Reason ·
 * Changed by, the row in force highlighted and labelled "Current". Rows are only ever appended (Add change).
 */
export function TermsTimeline({ rows }: { rows: readonly TimelineRow[] }) {
  if (rows.length === 0) return <HrEmptyLine testId="hr-terms-empty">{NO_TERMS_LINE}</HrEmptyLine>;
  return (
    <>
      <div className={HR_TABLE.wrap}>
        <table className={HR_TABLE.table} data-testid="hr-terms-table">
          <caption className="sr-only">Terms history, oldest first</caption>
          <thead className={HR_TABLE.head}>
            <tr>
              {["Effective from", "Basis", "Amount", "Reason", "Changed by"].map((h) => (
                <th key={h} scope="col" className={HR_TABLE.th}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className={HR_TABLE.body}>
            {rows.map((r) => (
              <tr key={r.id} data-state={r.state} data-testid="hr-terms-row" className={rowTone(r.state)}>
                <th scope="row" className={cn(HR_TABLE.td, "whitespace-nowrap text-left font-medium")}>
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className={cn(strike(r.state))}>{r.effectiveFrom}</span>
                    <StateBadge state={r.state} />
                  </span>
                </th>
                <td className={cn(HR_TABLE.td, strike(r.state))}>{r.basis}</td>
                <td className={cn(HR_TABLE.td, "tabular-nums", strike(r.state))}>
                  {r.amount}
                  {r.extras.length > 0 ? (
                    <span className="block text-muted-foreground text-xs">{r.extras.join(" · ")}</span>
                  ) : null}
                </td>
                <td className={cn(HR_TABLE.td, strike(r.state))}>{r.reason}</td>
                <td className={HR_TABLE.td}>{r.changedBy}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ol className={HR_TABLE.stacked} data-testid="hr-terms-stacked">
        {rows.map((r) => (
          <li key={r.id} data-state={r.state} className={cn("grid gap-1 px-4 py-3", rowTone(r.state))}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className={cn("font-medium text-sm", strike(r.state))}>{r.effectiveFrom}</span>
              <StateBadge state={r.state} />
            </div>
            <p className={cn("text-sm tabular-nums", strike(r.state))}>
              {r.amount === "—" ? r.basis : `${r.amount} · ${r.basis}`}
            </p>
            {r.extras.length > 0 ? (
              <p className="text-muted-foreground text-xs">{r.extras.join(" · ")}</p>
            ) : null}
            <p className="text-muted-foreground text-xs">
              {r.reason === "—" ? "" : `${r.reason} · `}
              {r.changedBy}
            </p>
          </li>
        ))}
      </ol>
    </>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "After 6 months: 1,300.00 USD — needs approval", "Every 12 months: +50.00 USD", "On 1 Jan 2027: 1,300.00 USD". */
export function raiseRuleLine(rule: HrRaiseRule): string {
  const amount = rule.amountMinor === null ? "—" : formatMinor(rule.amountMinor, rule.currency);
  const head =
    rule.kind === "after_months"
      ? `After ${plural(rule.months ?? 0, "month")}: ${amount}`
      : rule.kind === "every_months"
        ? `Every ${plural(rule.months ?? 0, "month")}: +${rule.deltaMinor === null ? "—" : formatMinor(rule.deltaMinor, rule.currency)}`
        : `On ${rule.onDate ? dateLabel(rule.onDate) : "—"}: ${amount}`;
  return rule.requiresApproval ? `${head} — needs approval` : head;
}

/** The person's effective raise rules (PD-04) under the terms table: ladder level, the rule, and where it comes from. */
export function RaiseRulesList({
  rules,
  groupName,
}: {
  rules: readonly HrRaiseRule[];
  groupName: (groupId: string) => string | null;
}) {
  const live = rules.filter((r) => !r.disabled);
  return (
    <div className="grid gap-2 border-t px-4 py-3.5 sm:px-5" data-testid="hr-raise-rules">
      <h3 className="font-medium text-sm">Raise rules</h3>
      {live.length === 0 ? (
        <p className="text-muted-foreground text-sm">No raise rules.</p>
      ) : (
        <ul className="grid gap-2">
          {live.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
              {r.levelName ? <Badge variant="secondary">{r.levelName}</Badge> : null}
              <span className="tabular-nums">{raiseRuleLine(r)}</span>
              <span className="text-muted-foreground text-xs">
                {r.groupId ? `From group ${groupName(r.groupId) ?? "(archived)"}` : "This person only"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
