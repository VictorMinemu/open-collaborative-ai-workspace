import type { HrMonthlyInputs, HrMonthSummary } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { inputsKindOf } from "@/lib/hr-people";
import {
  defaultInputsPeriod,
  draftOfInputs,
  INPUTS_CLOSED_LINE,
  InputsForm,
  inputsBody,
  inputsErrorText,
  inputsPeriods,
} from "./inputs-form";

/** 07.19 (D-06, D-22, PD-06): month inputs for people paid by day, hour, unit or invoice. */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const TODAY = "2026-12-07";

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const labelFor = (html: string, id: string) =>
  text(html.match(new RegExp(`<label[^>]*for="${id}"[^>]*>([\\s\\S]*?)</label>`))?.[1] ?? "");

const month = (period: string, status: HrMonthSummary["status"]): HrMonthSummary => ({
  id: ID(Number(period.replace("-", ""))),
  period,
  status,
  buildSeq: 1,
  confirmationSeq: status === "draft" || status === "proposed" ? 0 : 1,
  builtAt: null,
  confirmedAt: null,
  headcount: 3,
  totals: {},
});

const inputs = (i: Partial<HrMonthlyInputs>): HrMonthlyInputs => ({
  personId: ID(100),
  period: "2026-11",
  days: [],
  hours: [],
  units: [],
  absences: [],
  missedDays: null,
  invoice: null,
  ...i,
});

describe("inputsKindOf", () => {
  it("shows Inputs for people paid by day, hour, unit or invoice, and for invoice routes without terms", () => {
    expect(inputsKindOf("daily", null)).toBe("daily");
    expect(inputsKindOf("per_unit", "direct")).toBe("per_unit");
    expect(inputsKindOf("invoice", null)).toBe("invoice");
    expect(inputsKindOf("monthly", "invoice")).toBeNull();
    expect(inputsKindOf(null, "invoice")).toBe("invoice");
    expect(inputsKindOf(null, "direct")).toBeNull();
  });
});

describe("periods", () => {
  const months = [month("2026-11", "proposed"), month("2026-10", "closed")];

  it("default to the open month, else today's month", () => {
    expect(defaultInputsPeriod(months, TODAY)).toBe("2026-11");
    expect(defaultInputsPeriod([month("2026-11", "confirmed")], TODAY)).toBe("2026-12");
  });

  it("list built months and the current and previous calendar months, newest first, marking confirmed ones", () => {
    expect(inputsPeriods(months, TODAY)).toEqual([
      { period: "2026-12", label: "December 2026", closed: false },
      { period: "2026-11", label: "November 2026", closed: false },
      { period: "2026-10", label: "October 2026 · Confirmed", closed: true },
    ]);
  });
});

describe("inputsBody", () => {
  const loaded = inputs({ hours: [{ from: "2026-11-01", to: "2026-11-30", quantity: "10" }] });

  it("sends the shown sections as typed strings and keeps the others as loaded", () => {
    const draft = draftOfInputs(inputs({}), "EUR");
    draft.days = [{ from: "2026-11-01", to: "2026-11-15", quantity: "10", km: "" }];
    draft.absences = [{ date: "2026-11-20", kind: "vacation" }];
    draft.missedDays = "1.5";
    expect(inputsBody(draft, "daily", loaded, "2026-11")).toEqual({
      ok: true,
      body: {
        days: [{ from: "2026-11-01", to: "2026-11-15", quantity: "10" }],
        hours: [{ from: "2026-11-01", to: "2026-11-30", quantity: "10" }],
        units: [],
        absences: [{ date: "2026-11-20", kind: "vacation" }],
        missedDays: "1.5",
        invoice: null,
      },
    });
  });

  it("carries km for units and parses an invoice amount without floats", () => {
    const units = draftOfInputs(inputs({}), "EUR");
    units.units = [{ from: "2026-11-02", to: "2026-11-02", quantity: "3", km: "42.5" }];
    const built = inputsBody(units, "per_unit", inputs({}), "2026-11");
    expect(built.ok && built.body.units).toEqual([
      { from: "2026-11-02", to: "2026-11-02", quantity: "3", km: "42.5" },
    ]);

    const invoice = draftOfInputs(inputs({}), "EUR");
    invoice.invoice = { amount: "1234.56", currency: "EUR", note: "Invoice 12", attachmentId: null };
    const sent = inputsBody(invoice, "invoice", inputs({}), "2026-11");
    expect(sent.ok && sent.body.invoice).toEqual({
      amountMinor: 123456,
      currency: "EUR",
      attachmentId: null,
      note: "Invoice 12",
    });
  });

  it("refuses bad quantities, dates outside the month, repeated absences and bad amounts in plain words", () => {
    const bad = draftOfInputs(inputs({}), "EUR");
    bad.days = [{ from: "2026-11-01", to: "2026-11-02", quantity: "7,5", km: "" }];
    expect(inputsBody(bad, "daily", inputs({}), "2026-11")).toEqual({
      ok: false,
      error: "Days must be a number like 22 or 7.5.",
    });
    bad.days = [{ from: "2026-11-05", to: "2026-11-02", quantity: "2", km: "" }];
    expect(inputsBody(bad, "daily", inputs({}), "2026-11")).toEqual({
      ok: false,
      error: "Each row needs From and To in November 2026, with To on or after From.",
    });
    bad.days = [{ from: "2026-12-01", to: "2026-12-02", quantity: "2", km: "" }];
    expect(inputsBody(bad, "daily", inputs({}), "2026-11").ok).toBe(false);
    bad.days = [];
    bad.absences = [
      { date: "2026-11-03", kind: "sick" },
      { date: "2026-11-03", kind: "vacation" },
    ];
    expect(inputsBody(bad, "daily", inputs({}), "2026-11")).toEqual({
      ok: false,
      error: "One absence per day.",
    });
    const money = draftOfInputs(inputs({}), "EUR");
    money.invoice = { amount: "12.345", currency: "EUR", note: "", attachmentId: null };
    expect(inputsBody(money, "invoice", inputs({}), "2026-11")).toEqual({
      ok: false,
      error: "Amount must be an amount like 1240.00 EUR.",
    });
  });
});

describe("inputsErrorText", () => {
  it("explains a confirmed month in the panel's words", () => {
    expect(inputsErrorText(new ApiRequestError(409, "month_closed", "Month closed"))).toBe(
      INPUTS_CLOSED_LINE,
    );
    expect(INPUTS_CLOSED_LINE).toBe("This month is confirmed. Changes go to next month as an adjustment.");
    expect(
      inputsErrorText(new ApiRequestError(400, "date_outside_period", "Every date must fall in 2026-11")),
    ).toBe("Every date must fall in 2026-11");
  });
});

const periods = inputsPeriods([month("2026-11", "proposed")], TODAY);

const render = (kind: Parameters<typeof InputsForm>[0]["kind"], loaded: HrMonthlyInputs, readOnly = false) =>
  renderToStaticMarkup(
    <InputsForm
      kind={kind}
      period="2026-11"
      periods={periods}
      loaded={loaded}
      currency="EUR"
      readOnly={readOnly}
      saving={false}
      error={null}
      onPeriodChange={() => {}}
      onSave={() => {}}
    />,
  );

describe("InputsForm", () => {
  it("daily: From · To · Days rows, Add row, paid absences and missed days, all labelled", () => {
    const html = render(
      "daily",
      inputs({
        days: [{ from: "2026-11-01", to: "2026-11-15", quantity: "10" }],
        absences: [{ date: "2026-11-20", kind: "vacation" }],
      }),
    );
    expect(labelFor(html, "hr-inputs-period")).toBe("Month");
    expect(labelFor(html, "hr-in-days-0-from")).toBe("From");
    expect(labelFor(html, "hr-in-days-0-to")).toBe("To");
    expect(labelFor(html, "hr-in-days-0-quantity")).toBe("Days");
    expect(labelFor(html, "hr-in-absence-0-date")).toBe("Date");
    expect(labelFor(html, "hr-in-absence-0-kind")).toBe("Kind");
    expect(labelFor(html, "hr-in-missed")).toBe("Missed days");
    const t = text(html);
    expect(t).toContain("Add row");
    expect(t).toContain("Add absence");
    expect(html).toContain('min="2026-11-01"');
    expect(html).toContain('max="2026-11-30"');
    const submits = [...html.matchAll(/<button[^>]*type="submit"[^>]*>([\s\S]*?)<\/button>/g)];
    expect(submits).toHaveLength(1);
    expect(text(submits[0]?.[1] ?? "")).toBe("Save inputs");
  });

  it("hourly: From · To · Hours; per unit: From · To · Units · Km", () => {
    const hourly = render(
      "hourly",
      inputs({ hours: [{ from: "2026-11-01", to: "2026-11-30", quantity: "112" }] }),
    );
    expect(labelFor(hourly, "hr-in-hours-0-quantity")).toBe("Hours");
    expect(hourly).not.toContain("hr-in-missed");
    const unit = render(
      "per_unit",
      inputs({ units: [{ from: "2026-11-02", to: "2026-11-02", quantity: "3", km: "42.5" }] }),
    );
    expect(labelFor(unit, "hr-in-units-0-quantity")).toBe("Units");
    expect(labelFor(unit, "hr-in-units-0-km")).toBe("Km");
  });

  it("invoice: Amount, Currency, Note and the proposed invoice file as a read-only link", () => {
    const html = render(
      "invoice",
      inputs({
        invoice: { amountMinor: 123456, currency: "EUR", attachmentId: ID(700), note: "Invoice 12" },
      }),
    );
    expect(labelFor(html, "hr-in-invoice-amount")).toBe("Amount");
    expect(labelFor(html, "hr-in-invoice-currency")).toBe("Currency");
    expect(labelFor(html, "hr-in-invoice-note")).toBe("Note");
    expect(html).toMatch(/value="1234.56"/);
    expect(html).toContain(`href="/api/v1/attachments/${ID(700)}/download"`);
    expect(text(html)).toContain("Invoice file");
  });

  it("a confirmed month is read-only, says why, and has no Save", () => {
    const html = render(
      "daily",
      inputs({ days: [{ from: "2026-11-01", to: "2026-11-15", quantity: "10" }], missedDays: "1" }),
      true,
    );
    const t = text(html);
    expect(t).toContain(INPUTS_CLOSED_LINE);
    expect(t).toContain("1 Nov 2026 – 15 Nov 2026");
    expect(t).toContain("10 days");
    expect(html).not.toContain('type="submit"');
    expect(html).not.toContain("hr-in-days-0-from");
  });

  it("shows the API's refusal inline", () => {
    const html = renderToStaticMarkup(
      <InputsForm
        kind="daily"
        period="2026-11"
        periods={periods}
        loaded={inputs({})}
        currency="EUR"
        readOnly={false}
        saving={false}
        error={INPUTS_CLOSED_LINE}
        onPeriodChange={() => {}}
        onSave={() => {}}
      />,
    );
    expect(html).toMatch(/role="alert"[^>]*>This month is confirmed/);
  });
});
