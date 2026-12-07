import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { confirmDecision, confirmMonthSentence } from "./confirm-month-dialog";
import { HASH, ID, proposedSummary, proposedView, text } from "./month-fixtures";
import { MonthEmptyView, type MonthRunProps, MonthRunView, primaryActionOf } from "./month-run";
import { MonthStepper } from "./month-stepper";

/** 07.19-18 (D-05, D-09, D-11, HRC-09, HRC-06): the Month tab, a manager's pay run. */

const noop = () => {};
const base: MonthRunProps = {
  view: proposedView,
  totals: proposedSummary.totals,
  months: [proposedSummary],
  routes: [],
  timeZone: "Europe/Madrid",
  fxDeviationPercent: "5",
  building: false,
  onPeriod: noop,
  onConfirm: noop,
  onBuild: noop,
  onEnterRate: noop,
};
const render = (p: Partial<MonthRunProps> = {}) => renderToStaticMarkup(<MonthRunView {...base} {...p} />);

describe("MonthStepper", () => {
  it("walks Draft → In review → Confirmed → Paid and marks the current step", () => {
    const html = renderToStaticMarkup(<MonthStepper status="proposed" />);
    expect(text(html)).toMatch(/Draft.*In review.*Confirmed.*Paid/);
    expect(html).toMatch(/aria-current="step"[^>]*>[\s\S]*?In review/);
    expect(renderToStaticMarkup(<MonthStepper status="paying" />)).toMatch(
      /aria-current="step"[^>]*>[\s\S]*?Confirmed/,
    );
    expect(renderToStaticMarkup(<MonthStepper status="closed" />)).toMatch(
      /aria-current="step"[^>]*>[\s\S]*?Paid/,
    );
  });
});

describe("MonthRunView", () => {
  it("shows the KPI strip: period, pay by, people, totals per currency and funding", () => {
    const html = render();
    const kpi = text(html.match(/data-testid="hr-month-kpis"[\s\S]*?<\/dl>/)?.[0] ?? "");
    expect(kpi).toContain("December 2026");
    expect(kpi).toContain("Pay by 28 Dec");
    expect(kpi).toContain("3 people");
    expect(kpi).toContain("8,264.50 USD");
    expect(kpi).toContain("1,540.00 EUR");
    expect(kpi).toContain("Funding 2,482.56 EUR");
  });

  it("renders one table per route, in the view's order", () => {
    const html = render();
    const captions = [...html.matchAll(/<caption[^>]*>([\s\S]*?)<\/caption>/g)].map((m) => text(m[1] ?? ""));
    expect(captions).toEqual(["Provider · Via intermediary", "Spain direct · Direct"]);
  });

  it("has a sticky footer with the total and ONE primary Confirm month", () => {
    const html = render();
    const footer = html.match(/data-testid="hr-month-footer"[\s\S]*$/)?.[0] ?? "";
    expect(footer).toMatch(/class="[^"]*sticky[^"]*bottom-0/);
    expect(text(footer)).toContain("8,264.50 USD · 1,540.00 EUR");
    expect(footer.match(/Confirm month/g)?.length).toBe(1);
    expect(html.match(/data-primary="true"/g)?.length).toBe(1);
  });

  it("offers Build again instead of Confirm once the confirm request is no longer pending", () => {
    for (const status of ["denied", "expired", "failed"] as const) {
      const html = render({ view: { ...proposedView, approval: { id: ID(60), actionHash: HASH, status } } });
      expect(html).not.toContain("Confirm month");
      expect(html).toMatch(/data-primary="true"[^>]*>[\s\S]*?Build again/);
    }
    expect(primaryActionOf({ ...proposedView, approval: null })).toBe("build");
    expect(primaryActionOf(proposedView)).toBe("confirm");
    expect(primaryActionOf({ ...proposedView, status: "confirmed" })).toBe("none");
  });

  it("is read-only once confirmed: no Confirm, no Build again", () => {
    const html = render({ view: { ...proposedView, status: "confirmed", confirmationSeq: 1 } });
    expect(html).not.toContain("Confirm month");
    expect(html).not.toContain("Build again");
    expect(html).not.toContain('data-testid="hr-month-footer"');
  });

  it("says a build is running instead of offering a button while one is", () => {
    const html = render({ building: true });
    expect(text(html)).toContain("Building the pay run");
    expect(html).not.toContain("Confirm month");
  });
});

describe("MonthEmptyView", () => {
  it("offers to build the period when it has no month", () => {
    const html = renderToStaticMarkup(
      <MonthEmptyView period="2026-12" months={[]} building={false} onBuild={noop} onPeriod={noop} />,
    );
    expect(text(html)).toContain("No pay run for December 2026 yet");
    expect(html).toMatch(/data-primary="true"[^>]*>[\s\S]*?Build December 2026/);
  });
});

describe("confirm month dialog", () => {
  it("names the period, the headcount and the totals", () => {
    expect(confirmMonthSentence("2026-12", 3, { USD: 826450, EUR: 154000 })).toBe(
      "Confirm the December 2026 pay run for 3 people: 8,264.50 USD and 1,540.00 EUR. Payers will be told what to send.",
    );
    expect(confirmMonthSentence("2027-01", 1, { USD: 100000 })).toBe(
      "Confirm the January 2027 pay run for 1 person: 1,000.00 USD. Payers will be told what to send.",
    );
  });

  it("decides the view's own approval with its action hash (T-07.19-18-01)", () => {
    expect(confirmDecision({ id: ID(60), actionHash: HASH })).toEqual({
      id: ID(60),
      actionHash: HASH,
      outcome: "approved",
    });
  });
});
