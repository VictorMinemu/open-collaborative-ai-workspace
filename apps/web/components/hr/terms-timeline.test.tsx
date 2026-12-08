import type { HrRaiseRule, HrTerms } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { firstOfNextMonth } from "@/lib/hr-people";
import { RaiseRulesList, raiseRuleLine, TermsTimeline, timelineRows } from "./terms-timeline";

/** 07.19 (D-03, HRC-03, PD-04): a person's terms as an effective-dated, append-only timeline. */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const TODAY = "2026-12-07";
const MANAGER = ID(900);
const AGENT = ID(950);

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const terms = (n: number, t: Partial<HrTerms>): HrTerms => ({
  id: ID(n),
  personId: ID(100),
  effectiveFrom: "2025-06-01",
  basis: "monthly",
  amountMinor: 100000,
  currency: "USD",
  perKmMinor: null,
  routeId: null,
  paidVacations: false,
  paidHolidays: false,
  timePolicy: null,
  reason: "",
  corrects: null,
  fromRaiseRuleId: null,
  raiseStepOn: null,
  createdBy: MANAGER,
  createdByAgentId: null,
  createdAt: "2025-06-01T09:00:00.000Z",
  ...t,
});

const timeline = [
  terms(3, {
    effectiveFrom: "2027-03-01",
    amountMinor: 130000,
    reason: "Yearly review",
    createdAt: "2026-12-01T09:00:00.000Z",
  }),
  terms(1, { effectiveFrom: "2025-06-01", amountMinor: 100000, reason: "Start" }),
  terms(2, {
    effectiveFrom: "2026-01-11",
    amountMinor: 120000,
    reason: "Promotion",
    createdBy: null,
    createdByAgentId: AGENT,
    createdAt: "2026-01-05T09:00:00.000Z",
  }),
];

const nameOf = (row: Pick<HrTerms, "createdBy" | "createdByAgentId">) =>
  row.createdByAgentId === AGENT ? "HR agent" : row.createdBy === MANAGER ? "Morgan Manager" : "—";

describe("timelineRows", () => {
  it("orders rows by effective date and marks the one in force today as current", () => {
    const rows = timelineRows(timeline, TODAY, nameOf);
    expect(rows.map((r) => [r.effectiveFrom, r.amount, r.state, r.changedBy])).toEqual([
      ["1 Jun 2025", "1,000.00 USD", "past", "Morgan Manager"],
      ["11 Jan 2026", "1,200.00 USD", "current", "HR agent"],
      ["1 Mar 2027", "1,300.00 USD", "scheduled", "Morgan Manager"],
    ]);
  });

  it("strikes a corrected row and puts its correction right below it", () => {
    const corrected = [
      ...timeline,
      terms(4, {
        effectiveFrom: "2026-01-11",
        amountMinor: 121000,
        corrects: ID(2),
        reason: "Typo",
        createdAt: "2026-02-01T09:00:00.000Z",
      }),
    ];
    const rows = timelineRows(corrected, TODAY, nameOf);
    expect(rows.map((r) => [r.id, r.state])).toEqual([
      [ID(1), "past"],
      [ID(2), "corrected"],
      [ID(4), "current"],
      [ID(3), "scheduled"],
    ]);
  });

  it("writes invoice terms without an amount and per-unit terms with their per-km rate", () => {
    const [invoice, unit] = timelineRows(
      [
        terms(5, { basis: "invoice", amountMinor: null, currency: "EUR" }),
        terms(6, {
          effectiveFrom: "2026-02-01",
          basis: "per_unit",
          amountMinor: 250,
          perKmMinor: 30,
          currency: "EUR",
        }),
      ],
      TODAY,
      nameOf,
    );
    expect([invoice?.basis, invoice?.amount]).toEqual(["By invoice", "—"]);
    expect([unit?.basis, unit?.amount]).toEqual(["Per unit", "2.50 EUR + 0.30 EUR per km"]);
  });
});

describe("TermsTimeline", () => {
  const html = renderToStaticMarkup(<TermsTimeline rows={timelineRows(timeline, TODAY, nameOf)} />);

  it("is a plain table with the five columns", () => {
    const heads = [...html.matchAll(/<th scope="col"[^>]*>([\s\S]*?)<\/th>/g)].map((m) => text(m[1] ?? ""));
    expect(heads).toEqual(["Effective from", "Basis", "Amount", "Reason", "Changed by"]);
    expect(html).toContain("<caption");
  });

  it("highlights the current row with the word Current and labels the scheduled one", () => {
    const current = html.match(/<tr[^>]*data-state="current"[^>]*>([\s\S]*?)<\/tr>/);
    expect(current?.[0]).toMatch(/class="[^"]*bg-primary\/[^"]*"/);
    expect(text(current?.[1] ?? "")).toContain("Current");
    expect(text(current?.[1] ?? "")).toContain("1,200.00 USD");
    const scheduled = html.match(/<tr[^>]*data-state="scheduled"[^>]*>([\s\S]*?)<\/tr>/);
    expect(text(scheduled?.[1] ?? "")).toContain("Scheduled");
  });

  it("strikes a corrected row through and says Corrected", () => {
    const withFix = renderToStaticMarkup(
      <TermsTimeline
        rows={timelineRows(
          [...timeline, terms(4, { effectiveFrom: "2026-01-11", amountMinor: 121000, corrects: ID(2) })],
          TODAY,
          nameOf,
        )}
      />,
    );
    const corrected = withFix.match(/<tr[^>]*data-state="corrected"[^>]*>([\s\S]*?)<\/tr>/);
    expect(text(corrected?.[1] ?? "")).toContain("Corrected");
    expect(corrected?.[1]).toContain("line-through");
  });

  it("has a stacked list for phones and an empty line", () => {
    expect(html).toContain("sm:hidden");
    const empty = renderToStaticMarkup(<TermsTimeline rows={[]} />);
    expect(text(empty)).toContain("No terms yet. Add the first change to set this person's pay.");
  });
});

const rule = (n: number, r: Partial<HrRaiseRule>): HrRaiseRule => ({
  id: ID(n),
  personId: null,
  groupId: ID(1),
  kind: "after_months",
  months: 6,
  onDate: null,
  amountMinor: 130000,
  deltaMinor: null,
  currency: "USD",
  levelName: "Senior",
  requiresApproval: true,
  supersedes: null,
  disabled: false,
  createdAt: "2025-06-01T09:00:00.000Z",
  ...r,
});

describe("raise rules", () => {
  it("reads each rule in one line", () => {
    expect(raiseRuleLine(rule(1, {}))).toBe("After 6 months: 1,300.00 USD — needs approval");
    expect(
      raiseRuleLine(
        rule(2, {
          kind: "every_months",
          months: 12,
          amountMinor: null,
          deltaMinor: 5000,
          requiresApproval: false,
        }),
      ),
    ).toBe("Every 12 months: +50.00 USD");
    expect(
      raiseRuleLine(
        rule(3, { kind: "on_date", months: null, onDate: "2027-01-01", requiresApproval: false }),
      ),
    ).toBe("On 1 Jan 2027: 1,300.00 USD");
    expect(raiseRuleLine(rule(4, { months: 1, requiresApproval: false }))).toBe(
      "After 1 month: 1,300.00 USD",
    );
  });

  it("lists rules with the group's ladder level names under the table", () => {
    const html = renderToStaticMarkup(
      <RaiseRulesList
        rules={[rule(1, {}), rule(2, { personId: ID(100), groupId: null, levelName: null, months: 3 })]}
        groupName={(id) => (id === ID(1) ? "LatAm" : null)}
      />,
    );
    const t = text(html);
    expect(t).toContain("Raise rules");
    expect(t).toContain("Senior");
    expect(t).toContain("After 6 months: 1,300.00 USD — needs approval");
    expect(t).toContain("From group LatAm");
    expect(t).toContain("This person only");
  });

  it("says when there are none", () => {
    expect(text(renderToStaticMarkup(<RaiseRulesList rules={[]} groupName={() => null} />))).toContain(
      "No raise rules.",
    );
  });
});

describe("firstOfNextMonth", () => {
  it("is the default date of a scheduled change", () => {
    expect(firstOfNextMonth(TODAY)).toBe("2027-01-01");
    expect(firstOfNextMonth("2027-01-31")).toBe("2027-02-01");
  });
});
