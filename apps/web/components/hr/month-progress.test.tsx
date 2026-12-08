import type { HrFundingProgress, HrMonthProgress } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { confirmedProgress, ID, PROVIDER, proposedSummary, proposedView, text } from "./month-fixtures";
import {
  canReopen,
  fundingLines,
  MonthProgressView,
  payoutStatusText,
  REOPEN_BLOCKED_LINE,
  reopenErrorText,
  reopenSentence,
} from "./month-progress";
import { MonthRunView } from "./month-run";

/** 07.19-18 (D-05, D-38, PD-13): after Confirm, managers follow the money per route and reopen only while it is safe. */

const TZ = "Europe/Madrid";
const noop = () => {};
const render = (progress: HrMonthProgress = confirmedProgress) =>
  renderToStaticMarkup(
    <MonthProgressView
      progress={progress}
      timeZone={TZ}
      onReopen={noop}
      onEnterRate={noop}
      reopening={false}
    />,
  );

const funding = (f: Partial<HrFundingProgress>): HrFundingProgress => ({
  id: ID(80),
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

const allPending: HrMonthProgress = {
  ...confirmedProgress,
  status: "confirmed",
  routes: confirmedProgress.routes.map((r) => ({
    ...r,
    funding: r.funding ? { ...r.funding, status: "pending", sentAt: null } : null,
    payouts: r.payouts.map((p) => ({ ...p, status: "pending", paidAt: null, problemNote: null })),
    done: 0,
  })),
};

describe("MonthProgressView", () => {
  it("shows per route the funding first, then the payouts with x of n paid", () => {
    const html = render();
    const t = text(html);
    expect(t).toContain("Sent ✓ 7,357.69 EUR on 26 Dec");
    expect(t).toContain("Payouts — 1 of 2 paid");
    expect(t).toContain("Payouts — 0 of 1 paid");
    expect(t).toContain("Ana Ruiz");
    expect(t).toContain("Paid 27 Dec");
    expect(t).toContain("Pending");
    expect(t).toContain("Problem: IBAN rejected");
  });

  it("never puts the funding in the payouts table (D-05)", () => {
    const html = render();
    const provider = html.match(
      new RegExp(`data-testid="hr-progress-route-${PROVIDER}"[\\s\\S]*?</section>`),
    )?.[0];
    expect(provider).toBeDefined();
    const fundingAt = provider?.indexOf('data-testid="hr-progress-funding"') ?? -1;
    const tableAt = provider?.indexOf("<table") ?? -1;
    expect(fundingAt).toBeGreaterThan(-1);
    expect(fundingAt).toBeLessThan(tableAt);
    const table = provider?.match(/<table[\s\S]*?<\/table>/)?.[0] ?? "";
    expect(text(table)).not.toContain("7,357.69 EUR");
  });

  it("has no funding card on a route without one", () => {
    const spain = {
      ...confirmedProgress,
      routes: [confirmedProgress.routes[1] ?? confirmedProgress.routes[0]],
    };
    expect(render(spain as HrMonthProgress)).not.toContain("hr-progress-funding");
  });

  it("offers Reopen only while nothing is marked", () => {
    expect(canReopen(confirmedProgress)).toBe(false);
    expect(render()).not.toContain("Reopen");
    expect(canReopen(allPending)).toBe(true);
    expect(render(allPending)).toMatch(/<button[^>]*>[\s\S]*?Reopen/);
    expect(canReopen({ ...allPending, status: "closed" })).toBe(false);
    const awaiting = {
      ...allPending,
      routes: allPending.routes.map((r) => ({
        ...r,
        funding: r.funding ? { ...r.funding, status: "awaiting_rate" as const } : null,
      })),
    };
    expect(canReopen(awaiting)).toBe(true);
  });

  it("names the reopen and why a 409 refuses it", () => {
    expect(reopenSentence("2026-12")).toBe(
      "Reopen December 2026? Payers' instructions are withdrawn and a new card is posted.",
    );
    expect(reopenErrorText(new ApiRequestError(409, "month_has_payments", "x"))).toBe(REOPEN_BLOCKED_LINE);
    expect(REOPEN_BLOCKED_LINE).toBe("Money has already moved for this month, so it can't be reopened.");
    expect(reopenErrorText(new ApiRequestError(500, "internal", "Boom"))).toBe("Boom");
  });

  it("stacks the payouts on phones", () => {
    expect(render()).toMatch(/<ul[^>]*class="[^"]*sm:hidden/);
  });
});

describe("fundingLines and payoutStatusText", () => {
  it("states each funding step in words with the API's amounts", () => {
    expect(fundingLines(funding({}), TZ)).toEqual(["Waiting for the payer to send 7,357.69 EUR"]);
    expect(fundingLines(funding({ status: "sent", sentAt: "2026-12-26T10:00:00.000Z" }), TZ)).toEqual([
      "Sent ✓ 7,357.69 EUR on 26 Dec",
      "Waiting for the intermediary to confirm it arrived",
    ]);
    expect(
      fundingLines(
        funding({
          status: "received",
          sentAt: "2026-12-26T10:00:00.000Z",
          receivedAt: "2026-12-27T08:00:00.000Z",
        }),
        TZ,
      ),
    ).toEqual(["Sent ✓ 7,357.69 EUR on 26 Dec", "Received ✓ on 27 Dec"]);
    expect(
      fundingLines(
        funding({
          status: "awaiting_rate",
          counterValueMinor: null,
          commissionMinor: null,
          totalMinor: null,
        }),
        TZ,
      ),
    ).toEqual(["Waiting for a rate"]);
    expect(fundingLines(funding({ status: "problem", problemNote: "Bank holiday" }), TZ)).toEqual([
      "Problem: Bank holiday",
    ]);
  });

  it("states each payout", () => {
    const p = confirmedProgress.routes[0]?.payouts ?? [];
    expect(p.map((x) => payoutStatusText(x, TZ))).toEqual(["Paid 27 Dec", "Pending"]);
    expect(payoutStatusText({ ...(p[0] ?? ({} as never)), status: "void", paidAt: null }, TZ)).toBe(
      "Cancelled",
    );
  });

  it("offers Enter rate on a funding waiting for its rate", () => {
    const waiting = {
      ...allPending,
      routes: allPending.routes.map((r) => ({
        ...r,
        funding: r.funding ? funding({ status: "awaiting_rate", totalMinor: null }) : null,
      })),
    };
    expect(render(waiting)).toMatch(/<button[^>]*>[\s\S]*?Enter rate/);
  });
});

describe("a confirmed month in the Month tab", () => {
  it("is read-only with the progress shown and no Confirm", () => {
    const html = renderToStaticMarkup(
      <MonthRunView
        view={{ ...proposedView, status: "paying", confirmationSeq: 1 }}
        totals={proposedSummary.totals}
        months={[proposedSummary]}
        routes={[]}
        timeZone={TZ}
        fxDeviationPercent="5"
        building={false}
        onPeriod={noop}
        onConfirm={noop}
        onBuild={noop}
        onEnterRate={noop}
        progress={
          <MonthProgressView
            progress={confirmedProgress}
            timeZone={TZ}
            onReopen={noop}
            onEnterRate={noop}
            reopening={false}
          />
        }
      />,
    );
    expect(text(html)).toContain("Payouts — 1 of 2 paid");
    expect(html).not.toContain("Confirm month");
    expect(html).not.toContain("Build again");
    expect(html).not.toContain("hr-month-attention");
    // The progress sits above the route tables.
    expect(html.indexOf("Payouts — 1 of 2 paid")).toBeLessThan(html.indexOf("<caption"));
  });
});
