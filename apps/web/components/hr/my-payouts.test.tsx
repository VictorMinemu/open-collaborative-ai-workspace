import type { HrFundingProgress, HrMyPayouts, HrPayoutProgress } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { hrPayoutsHeading } from "@/components/chat/hr-card";
import { MyPayoutsView, myStepRows, NOTHING_TO_PAY_LINE, stepTitle } from "./my-payouts";

/**
 * 07.19-19 (D-05, D-31, HRC-09): My payouts lists, newest month first, the route steps the viewer pays or relays, with
 * the same rows and buttons as the chat card (`HrRowList`): the funding apart from the payouts, "x of n paid", and a
 * button only where `GET /hr/payouts/mine` names an open mark. Every name and amount is fictional.
 */

const TZ = "Europe/Madrid";
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const HASH = (c: string) => c.repeat(64);
const noop = () => {};
const actions = { pendingId: null, onMark: noop, onProblem: noop };

const funding = (f: Partial<HrFundingProgress> = {}): HrFundingProgress => ({
  id: ID(1),
  status: "pending",
  currency: "EUR",
  counterValueMinor: 732108,
  commissionMinor: 3661,
  totalMinor: 735769,
  sentAt: null,
  receivedAt: null,
  problemNote: null,
  ...f,
});

const payout = (n: number, p: Partial<HrPayoutProgress> = {}): HrPayoutProgress => ({
  id: ID(n),
  payeeLabel: `Person ${n}`,
  amountMinor: 118000,
  currency: "USD",
  status: "pending",
  paidAt: null,
  problemNote: null,
  ...p,
});

type Step = HrMyPayouts["steps"][number];
const step = (s: Partial<Step>): Step => ({
  monthId: ID(90),
  period: "2026-12",
  routeId: ID(91),
  routeName: "Provider",
  role: "payer",
  counterpartLabel: "Iris Relay",
  funding: null,
  payouts: [],
  approvals: [],
  ...s,
});

const render = (data: HrMyPayouts) =>
  renderToStaticMarkup(<MyPayoutsView data={data} timeZone={TZ} actions={actions} />);

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function rowOf(html: string, id: string): string {
  const start = html.indexOf(`data-row-id="${id}"`);
  expect(start, `row ${id}`).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf("<li", start), html.indexOf("</li>", start));
}

const buttonTexts = (html: string) =>
  (html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? []).map((b) => b.replace(/<[^>]+>/g, "").trim());

describe("My payouts", () => {
  it("a provider payer: 'December 2026 · Provider', the funding to send with Sent", () => {
    const f = funding();
    const html = render({
      steps: [
        step({
          funding: f,
          approvals: [{ kind: "funding_send", id: f.id, approvalId: ID(11), actionHash: HASH("a") }],
        }),
      ],
    });
    expect(stepTitle(step({}))).toBe("December 2026 · Provider");
    expect(text(html)).toContain("December 2026 · Provider");
    expect(text(html)).toContain("Send 7,357.69 EUR to Iris Relay");
    const row = rowOf(html, f.id);
    expect(row).toContain("Funding to Iris Relay");
    expect(row).toContain("7,357.69 EUR");
    expect(buttonTexts(row)).toEqual(["Sent", "There is a problem"]);
    expect(html).not.toContain('data-testid="hr-payouts"');
    expect(html).not.toContain(NOTHING_TO_PAY_LINE);
  });

  it("a direct payer: the payouts with Paid per open row and x of n paid", () => {
    const open = payout(2, { payeeLabel: "Sara Llull", amountMinor: 154000, currency: "EUR" });
    const paid = payout(3, {
      payeeLabel: "Saul Ibarra",
      amountMinor: 90000,
      currency: "EUR",
      status: "paid",
      paidAt: "2026-12-27T10:00:00.000Z",
    });
    const html = render({
      steps: [
        step({
          routeName: "Spain direct",
          counterpartLabel: null,
          payouts: [open, paid],
          approvals: [{ kind: "payout", id: open.id, approvalId: ID(12), actionHash: HASH("b") }],
        }),
      ],
    });
    expect(html).not.toContain('data-testid="hr-funding"');
    expect(text(html)).toContain("Payouts — 1 of 2 paid");
    expect(buttonTexts(rowOf(html, open.id))).toEqual(["Paid", "There is a problem"]);
    expect(rowOf(html, open.id)).toContain("1,540.00 EUR");
    expect(buttonTexts(rowOf(html, paid.id))).toEqual([]);
    expect(rowOf(html, paid.id)).toContain("Paid ✓ 27 Dec");
  });

  it("an intermediary: the funding to confirm with Received, then the payouts", () => {
    const f = funding({ status: "sent", sentAt: "2026-12-26T09:00:00.000Z" });
    const p = payout(4, { payeeLabel: "Lena Ortiz" });
    const html = render({
      steps: [
        step({
          role: "intermediary",
          counterpartLabel: "Avery Payer",
          funding: f,
          payouts: [p],
          approvals: [
            { kind: "funding_receive", id: f.id, approvalId: ID(13), actionHash: HASH("c") },
            { kind: "payout", id: p.id, approvalId: ID(14), actionHash: HASH("d") },
          ],
        }),
      ],
    });
    const fundingAt = html.indexOf('data-testid="hr-funding"');
    const payoutsAt = html.indexOf('data-testid="hr-payouts"');
    expect(fundingAt).toBeGreaterThan(-1);
    expect(payoutsAt).toBeGreaterThan(fundingAt);
    expect(rowOf(html, f.id)).toContain("Funding from Avery Payer");
    expect(buttonTexts(rowOf(html, f.id))).toEqual(["Received", "There is a problem"]);
    expect(buttonTexts(rowOf(html, p.id))).toEqual(["Paid", "There is a problem"]);
    expect(text(html)).toContain("Payouts — 0 of 1 paid");
  });

  it("rows without an open mark (another stage, or a withdrawn row) show statuses only", () => {
    const f = funding({ status: "sent", sentAt: "2026-12-26T09:00:00.000Z" });
    const rows = myStepRows(step({ funding: f }), TZ);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "funding_send", status: "done", approvalId: null });
    expect(rows[0]?.statusText).toBe("Sent ✓ 26 Dec");
    const waiting = myStepRows(
      step({ role: "intermediary", counterpartLabel: "Avery Payer", funding: funding() }),
      TZ,
    );
    expect(waiting[0]).toMatchObject({ kind: "funding_receive", status: "waiting" });
    const problem = myStepRows(
      step({ payouts: [payout(5, { status: "problem", problemNote: "Bank refused it" })] }),
      TZ,
    );
    expect(problem[0]?.statusText).toBe("Problem: Bank refused it");
    expect(hrPayoutsHeading(myStepRows(step({ payouts: [payout(6, { status: "void" })] }), TZ))).toBe(
      "Payouts — 0 of 0 paid",
    );
  });

  it("07.21-15: a paid payout says what its recipient answered, with their note on a problem", () => {
    const paidAt = "2026-12-27T09:00:00.000Z";
    const rows = myStepRows(
      step({
        payouts: [
          payout(7, { status: "paid", paidAt, receiptStatus: "received", receivedAt: paidAt }),
          payout(8, { status: "paid", paidAt, receiptStatus: "problem", receiptNote: "Only part arrived" }),
          payout(9, { status: "paid", paidAt, receiptStatus: "problem", receiptNote: null }),
          payout(10, { status: "paid", paidAt, receiptStatus: null }),
          payout(11, { status: "paid", paidAt }),
        ],
      }),
      TZ,
    );
    expect(rows.map((r) => r.statusText)).toEqual([
      "Paid ✓ 27 Dec · Received ✓",
      "Paid ✓ 27 Dec · Problem reported: “Only part arrived”",
      "Paid ✓ 27 Dec · Problem reported",
      "Paid ✓ 27 Dec",
      "Paid ✓ 27 Dec",
    ]);
    expect(rows.every((r) => r.status === "done")).toBe(true);
  });

  it("newest month first, as the API orders them", () => {
    const html = render({
      steps: [
        step({ period: "2027-01", routeId: ID(92), payouts: [payout(7)] }),
        step({ period: "2026-12", payouts: [payout(8)] }),
      ],
    });
    expect(html.indexOf("January 2027 · Provider")).toBeLessThan(html.indexOf("December 2026 · Provider"));
  });

  it("nothing to do says so, with and without past steps", () => {
    expect(text(render({ steps: [] }))).toContain(NOTHING_TO_PAY_LINE);
    const done = render({
      steps: [step({ payouts: [payout(9, { status: "paid", paidAt: "2026-12-27T10:00:00.000Z" })] })],
    });
    expect(text(done)).toContain(NOTHING_TO_PAY_LINE);
    expect(buttonTexts(done)).toEqual([]);
    expect(NOTHING_TO_PAY_LINE).toBe("Nothing to pay right now.");
  });

  it("phones: rows stack, buttons full width at 44 px, nothing scrolls sideways", () => {
    const p = payout(10);
    const html = render({
      steps: [
        step({
          payouts: [p],
          approvals: [{ kind: "payout", id: p.id, approvalId: ID(15), actionHash: HASH("e") }],
        }),
      ],
    });
    const row = rowOf(html, p.id);
    expect(row).toContain("flex-col");
    expect(row).toContain("sm:flex-row");
    expect(row).toContain("max-sm:w-full");
    expect(row).toContain("max-lg:h-11");
    expect(html).not.toMatch(/overflow-x-(auto|scroll)/);
    expect(html).not.toContain("<table");
  });
});
