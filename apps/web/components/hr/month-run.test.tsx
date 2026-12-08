import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  CHANGED_LINE,
  confirmDecision,
  confirmFailedLine,
  confirmMonthSentence,
} from "./confirm-month-dialog";
import { ManualRateForm, manualRateBody } from "./manual-rate-dialog";
import {
  anaRow,
  benRow,
  DANI,
  HASH,
  ID,
  PROVIDER,
  proposedSummary,
  proposedView,
  providerRoute,
  routeRow,
  spainRoute,
  text,
} from "./month-fixtures";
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
    expect(kpi).toContain("Funding 7,640.94 EUR");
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

  it("offers ONE Export to Excel link to the API's file for a month with output, 44 px on phones (07.21 D-26, D-28)", () => {
    const html = render({ view: { ...proposedView, period: "2032-03", status: "confirmed" } });
    const links = [...html.matchAll(/<a [^>]*data-testid="hr-month-export"[^>]*>[\s\S]*?<\/a>/g)].map(
      (m) => m[0],
    );
    expect(links).toHaveLength(1);
    const link = links[0]!;
    expect(text(link)).toBe("Export to Excel");
    expect(link).toMatch(/href="[^"]*\/api\/v1\/hr\/months\/2032-03\/export\.xlsx"/);
    expect(link).toMatch(/ download=""/);
    expect(link).toContain("h-11");
    expect(link).not.toContain("data-primary");
    // An imported month (no build, D-25) exports its history too.
    const imported = render({
      view: { ...proposedView, period: "2031-11", status: "closed", builtAt: null, imported: true },
    });
    expect(imported).toMatch(/href="[^"]*\/api\/v1\/hr\/months\/2031-11\/export\.xlsx"/);
  });

  it("offers no export for a draft with nothing built", () => {
    const html = render({ view: { ...proposedView, status: "draft", builtAt: null, approval: null } });
    expect(html).not.toContain("export.xlsx");
    expect(html).not.toContain("Export to Excel");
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

  it("says why a Confirm the server refused to apply, and nothing for a confirmed month (07.19 CR-01, WR-07)", () => {
    expect(confirmFailedLine({ status: "applied", resultCode: null })).toBeNull();
    expect(confirmFailedLine({ status: "failed", resultCode: "month_stale" })).toBe(
      "The pay run's data changed since it was built. It is being rebuilt now; check it again, then confirm.",
    );
    expect(confirmFailedLine({ status: "failed", resultCode: "month_rebuilt" })).toBe(CHANGED_LINE);
    expect(confirmFailedLine({ status: "failed", resultCode: "unrouted_lines" })).toBe(
      "Some people have pay but no route. Give them a route, then build again.",
    );
    expect(confirmFailedLine({ status: "failed", resultCode: "currency_mismatch" })).toContain("currency");
    expect(confirmFailedLine({ status: "failed", resultCode: null })).toBe(
      "The pay run couldn't be confirmed. Build it again, then confirm.",
    );
  });
});

describe("attention items and last month's difference", () => {
  const withIssues = {
    ...proposedView,
    anomalies: [
      { code: "fx_missing" as const, personId: null, routeId: PROVIDER },
      { code: "no_terms" as const, personId: DANI, routeId: null },
    ],
    withoutTerms: [{ personId: DANI, displayName: "Dani Mora" }],
  };

  it("lists each attention item in words with a link or button to fix it", () => {
    const html = render({ view: withIssues });
    const box = html.match(/data-testid="hr-month-attention"[\s\S]*?<\/section>/)?.[0] ?? "";
    const t = text(box);
    expect(t).toContain("2 things need attention");
    expect(t).toContain("Exchange rate missing for Provider — the payer was asked");
    expect(t).toContain("No pay terms: Dani Mora");
    expect(box).toMatch(/<button[^>]*>[\s\S]*?Enter rate/);
    expect(box).toContain(`href="/hr/people/${DANI}?tab=terms"`);
  });

  it("shows no attention box when nothing needs attention, or once the month is confirmed", () => {
    expect(render()).not.toContain("hr-month-attention");
    expect(render({ view: { ...withIssues, status: "confirmed" } })).not.toContain("hr-month-attention");
  });

  it("shows vs last month per person: New, a plain difference, and a highlighted change over 10 %", () => {
    const jumped = {
      ...proposedView,
      routes: [{ ...providerRoute, people: [{ ...anaRow, previous: { USD: 350000 } }, benRow] }, spainRoute],
    };
    const html = render({ view: jumped });
    expect(html).toContain("vs last month");
    const t = text(html);
    expect(t).toContain("+700.00 USD");
    expect(t).toContain("Changed");
    expect(t).toContain("New");
    expect(t).toContain("+40.00 EUR");
    // Carla's +2.7 % is not highlighted: one "Changed" per layout (table and phone rows) for Ana only.
    expect(html.match(/>Changed</g)?.length).toBe(2);
  });
});

describe("ManualRateForm", () => {
  const route = routeRow(PROVIDER, "Provider");
  const form = (error: string | null = null) =>
    renderToStaticMarkup(
      <ManualRateForm
        route={route}
        period="2026-12"
        saving={false}
        error={error}
        onSubmit={noop}
        onCancel={noop}
      />,
    );

  it("fixes From and To to the route and labels every field", () => {
    const html = form();
    const t = text(html);
    expect(t).toContain("From USD");
    expect(t).toContain("To EUR");
    for (const id of ["hr-rate-value", "hr-rate-at", "hr-rate-evidence"]) {
      expect(html).toMatch(new RegExp(`<label[^>]*for="${id}"`));
    }
    expect(t).toContain("Evidence link");
    expect(t).toContain("Rate date and time");
  });

  it("builds the route's rate for the month, with an https evidence link required", () => {
    const ok = manualRateBody(
      { rate: "0.9199", at: "2026-12-26T09:00", evidence: "https://example.com/rate" },
      route,
      "2026-12",
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.body).toMatchObject({
        base: "USD",
        quote: "EUR",
        rate: "0.9199",
        evidenceUrl: "https://example.com/rate",
        routeId: PROVIDER,
        period: "2026-12",
      });
      expect(ok.body.rateAt).toMatch(/^2026-12-2\dT\d\d:\d\d:00\.000Z$/);
    }
    const at = "2026-12-26T09:00";
    expect(manualRateBody({ rate: "0.92", at, evidence: "http://x.test" }, route, "2026-12")).toEqual({
      ok: false,
      error: "The evidence link must start with https://",
    });
    expect(manualRateBody({ rate: "", at, evidence: "https://x.test" }, route, "2026-12")).toEqual({
      ok: false,
      error: "Enter the rate, for example 0.9199",
    });
    expect(manualRateBody({ rate: "0.92", at: "", evidence: "https://x.test" }, route, "2026-12")).toEqual({
      ok: false,
      error: "Enter the rate's date and time",
    });
  });
});
