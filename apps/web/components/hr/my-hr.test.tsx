import type { HrMe, HrMyPayment, HrPerson, HrTerms } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type MyHrAsk, MyHrView, NO_RECORD_LINE } from "./my-hr";

/** 07.19 (D-01, Pitfall 9): My HR renders only `GET /hr/me`; amounts only through `formatMinor`. */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const person: HrPerson = {
  id: ID(1),
  userId: ID(2),
  displayName: "Sample Person",
  status: "active",
  startDate: "2026-01-01",
  endDate: null,
  groupIds: [],
  notes: "",
  createdAt: "2026-01-01T09:00:00.000Z",
};

const terms: HrTerms = {
  id: ID(3),
  personId: ID(1),
  effectiveFrom: "2026-01-01",
  basis: "monthly",
  amountMinor: 124000,
  currency: "USD",
  perKmMinor: null,
  routeId: null,
  paidVacations: true,
  paidHolidays: false,
  timePolicy: null,
  reason: "",
  corrects: null,
  fromRaiseRuleId: null,
  raiseStepOn: null,
  createdBy: null,
  createdByAgentId: null,
  createdAt: "2026-01-01T09:00:00.000Z",
};

const payment = (p: Partial<HrMyPayment>): HrMyPayment => ({
  payoutId: ID(10),
  monthId: ID(11),
  period: "2026-11",
  routeName: "Provider",
  amountMinor: 124000,
  currency: "USD",
  status: "paid",
  paidAt: "2026-11-27T10:00:00.000Z",
  ...p,
});

const me: HrMe = {
  person,
  currentTerms: terms,
  payments: [
    payment({}),
    payment({ payoutId: ID(12), monthId: ID(13), period: "2026-12", status: "pending", paidAt: null }),
  ],
};

const ready: MyHrAsk = { kind: "ready", busy: false, error: null, onAsk: () => {} };

const render = (data: HrMe, ask: MyHrAsk = ready) =>
  renderToStaticMarkup(<MyHrView me={data} ask={ask} timeZone="UTC" />);

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

describe("MyHrView", () => {
  it("shows the current terms in plain words", () => {
    const t = text(render(me));
    expect(t).toContain("Current terms");
    expect(t).toContain("1,240.00 USD a month");
    expect(t).toContain("Effective from 1 Jan 2026");
    expect(t).toContain("Paid vacations");
  });

  it("lists the last payments in a table with a caption and stacked rows for phones", () => {
    const html = render(me);
    const table = html.match(/<table[\s\S]*?<\/table>/)?.[0] ?? "";
    expect(table).toContain("<caption");
    expect([...table.matchAll(/<th scope="col"[^>]*>([^<]*)</g)].map((m) => m[1])).toEqual([
      "Period",
      "Amount",
      "Status",
      "Paid on",
    ]);
    expect(text(table)).toContain("November 2026");
    expect(text(table)).toContain("1,240.00 USD");
    expect(text(table)).toContain("27 Nov 2026");
    expect(text(table)).toContain("Pending");
    expect(html).toMatch(/<ul[^>]*data-testid="hr-me-payments-stacked"/);
  });

  it("offers one button that opens the HR agent's DM", () => {
    const html = render(me);
    expect(html).toMatch(/<button[^>]*data-testid="hr-ask-agent"[^>]*>[\s\S]*?Ask the HR agent/);
  });

  it("shows the refusal under the button when the DM cannot open", () => {
    const html = render(me, {
      kind: "ready",
      busy: false,
      error: "You can't use this bot.",
      onAsk: () => {},
    });
    expect(html).toMatch(/role="alert"[^>]*>You can&#x27;t use this bot\./);
  });

  it("says why in a plain sentence when there is no HR agent to ask", () => {
    const html = render(me, {
      kind: "unavailable",
      reason: "HR isn't set up yet, so there is no HR agent to ask.",
    });
    expect(html).not.toContain('data-testid="hr-ask-agent"');
    expect(text(html)).toContain("HR isn't set up yet, so there is no HR agent to ask.");
  });

  it("without a record: one sentence and no table", () => {
    const html = render({ person: null, currentTerms: null, payments: [] });
    expect(text(html)).toContain("You don't have an HR record yet. Ask an HR manager if you expect one.");
    expect(NO_RECORD_LINE).toBe("You don't have an HR record yet. Ask an HR manager if you expect one.");
    expect(html).not.toContain("<table");
  });

  it("a record without payments says so instead of an empty table", () => {
    const html = render({ ...me, payments: [] });
    expect(html).not.toContain("<table");
    expect(text(html)).toContain("No payments yet.");
  });
});
