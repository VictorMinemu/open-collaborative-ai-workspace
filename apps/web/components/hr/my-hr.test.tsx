import type { HrMe, HrMyPayment, HrPerson, HrTerms } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { receiptImageUrl, receiptPath, receivedAnswer } from "@/lib/hr-receipt-queries";
import { type MyHrAsk, type MyHrReceipts, MyHrView, NO_RECORD_LINE, receiptErrorText } from "./my-hr";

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
  amountMinor: 118000,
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
  amountMinor: 118000,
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

const render = (data: HrMe, ask: MyHrAsk = ready, receipts?: MyHrReceipts) =>
  renderToStaticMarkup(<MyHrView me={data} ask={ask} receipts={receipts} timeZone="UTC" />);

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
    expect(t).toContain("1,180.00 USD a month");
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
    expect(text(table)).toContain("1,180.00 USD");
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

/** 07.21-15 (D-04, D-24, D-28, PD-14): the recipient answers a paid payment from My HR; the API decides `canAnswer`. */
describe("MyHrView receipts", () => {
  const jan = (p: Partial<HrMyPayment>) =>
    payment({
      payoutId: ID(20),
      monthId: ID(21),
      period: "2032-01",
      paidAt: "2032-01-27T10:00:00.000Z",
      ...p,
    });
  const withPayments = (...payments: HrMyPayment[]): HrMe => ({ ...me, payments });
  const buttons = (html: string) =>
    [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => ({
      attrs: m[1] ?? "",
      label: text(m[2] ?? ""),
    }));

  it('a paid payment waiting for the answer asks "Did you receive it?" with Yes and There is a problem', () => {
    const html = render(withPayments(jan({ receiptStatus: null, receivedAt: null, canAnswer: true })));
    const t = text(html);
    expect(t).toContain("Did you receive it?");
    const answer = buttons(html).filter((b) => b.label === "Yes" || b.label === "There is a problem");
    // Once in the table, once in the stacked list for phones.
    expect(answer.map((b) => b.label)).toEqual(["Yes", "There is a problem", "Yes", "There is a problem"]);
    for (const b of answer) {
      expect(b.attrs).toContain("h-11");
      const describedById = /aria-describedby="([^"]+)"/.exec(b.attrs)?.[1];
      expect(describedById).toBeTruthy();
      const target = new RegExp(`id="${describedById}"[^>]*>([^<]*)<`).exec(html)?.[1] ?? "";
      expect(target).toContain("January 2032");
      expect(target).toContain("1,180.00 USD");
    }
    expect([...html.matchAll(/<th scope="col"[^>]*>([^<]*)</g)].map((m) => m[1])).toEqual([
      "Period",
      "Amount",
      "Status",
      "Paid on",
      "Receipt",
    ]);
  });

  it("an answered payment says when it was received, or that a problem was reported with a way back", () => {
    const received = text(
      render(
        withPayments(
          jan({ receiptStatus: "received", receivedAt: "2032-01-28T09:00:00.000Z", canAnswer: false }),
        ),
      ),
    );
    expect(received).toContain("Received on 28 Jan 2032");
    expect(received).not.toContain("Did you receive it?");

    const problemHtml = render(
      withPayments(jan({ receiptStatus: "problem", receivedAt: null, canAnswer: true })),
    );
    expect(text(problemHtml)).toContain("Problem reported");
    expect(buttons(problemHtml).map((b) => b.label)).toContain("It arrived after all");
    expect(buttons(problemHtml).map((b) => b.label)).not.toContain("Yes");
  });

  it("a pending payment, or one the API says can't be answered, shows nothing to answer", () => {
    const html = render(
      withPayments(
        jan({ status: "pending", paidAt: null, receiptStatus: null, receivedAt: null, canAnswer: false }),
        jan({ payoutId: ID(22), receiptStatus: null, receivedAt: null, canAnswer: false }),
      ),
    );
    expect(text(html)).not.toContain("Did you receive it?");
    expect(buttons(html).map((b) => b.label)).not.toContain("Yes");
  });

  it("a 07.20-shaped payment (no receipt keys) renders exactly as before", () => {
    expect(render(me)).toBe(
      render(me, ready, { busyId: null, error: null, onYes: () => {}, onProblem: () => {} }),
    );
    expect(render(me)).not.toContain("Receipt");
  });

  it("shows the answer's refusal next to that payment", () => {
    const html = render(
      withPayments(jan({ receiptStatus: null, receivedAt: null, canAnswer: true })),
      ready,
      {
        busyId: null,
        error: { payoutId: ID(20), text: "This payment was already confirmed." },
        onYes: () => {},
        onProblem: () => {},
      },
    );
    expect(html).toMatch(/role="alert"[^>]*>This payment was already confirmed\./);
  });

  it("Yes answers POST /hr/payouts/:id/receipt { outcome: received }; the photo is read through the HR route", () => {
    expect(receiptPath(ID(20))).toBe(`/api/v1/hr/payouts/${ID(20)}/receipt`);
    expect(receivedAnswer).toEqual({ outcome: "received" });
    expect(receiptImageUrl(ID(20))).toMatch(new RegExp(`/api/v1/hr/payouts/${ID(20)}/receipt-image$`));
    expect(receiptErrorText(new ApiRequestError(409, "already_received", "x"))).toBe(
      "This payment was already confirmed.",
    );
    expect(receiptErrorText(new ApiRequestError(409, "not_paid", "x"))).toBe(
      "This payment isn't marked paid yet.",
    );
  });
});
