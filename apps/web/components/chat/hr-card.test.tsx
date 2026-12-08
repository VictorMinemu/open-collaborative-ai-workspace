import type {
  AgentCard,
  AgentCardHrLink,
  AgentCardHrRow,
  ApprovalSummary,
  HrMarkProblemResult,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HrProblemForm, problemNoteError } from "@/components/hr/problem-dialog";
import { mergeCard, shownCard } from "@/lib/agent-cards";
import { hrKeys, hrMarkMutation, hrProblemMutation, hrProblemPath } from "@/lib/hr-queries";
import { AgentCardView } from "./agent-card";
import { hrPayoutsHeading, hrRowStatusText } from "./hr-card";

/**
 * 07.19-19 (D-05, D-39, PD-23, HRC-07): the pay-run step card in chat. The server composes `card.hr` (rows, statuses,
 * `canMark` per viewer); the web shows the funding and the payouts apart, a button per open row only when the viewer
 * may mark, and posts the existing approval decision (`POST /approvals/:id/decision`) with the row's own hash. "There
 * is a problem" asks for a note and posts the HR problem route. Static markup in node, through the one card renderer.
 * Every name and amount is fictional.
 */

const MESSAGE_ID = "01a11635-d6e7-7c87-9f17-b6b1dc048941";
const MONTH_ID = "0b8f5c2e-3a41-4d7e-9c55-7f1e2d3c4b5a";
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const HASH = (c: string) => c.repeat(64);

const fundingReceive: AgentCardHrRow = {
  kind: "funding_receive",
  id: ID(1),
  label: "Funding from Avery Payer",
  amountText: "7,640.94 EUR",
  status: "pending",
  approvalId: ID(11),
  actionHash: HASH("a"),
};
const paidPayout: AgentCardHrRow = {
  kind: "payout",
  id: ID(2),
  label: "Lena Ortiz",
  amountText: "1,240.00 USD",
  status: "done",
  approvalId: null,
  actionHash: null,
};
const openPayout: AgentCardHrRow = {
  kind: "payout",
  id: ID(3),
  label: "Luca Moreno",
  amountText: "7,024.50 USD",
  status: "pending",
  approvalId: ID(13),
  actionHash: HASH("b"),
};

function hrLink(over: Partial<AgentCardHrLink> = {}): AgentCardHrLink {
  return {
    monthId: MONTH_ID,
    period: "2026-12",
    routeName: "Provider",
    rows: [fundingReceive, paidPayout, openPayout],
    done: 1,
    total: 3,
    canMark: true,
    panelRoute: "/hr/payouts?period=2026-12",
    ...over,
  };
}

const SUMMARY =
  "Avery Payer sent you 7,640.94 EUR for December 2026. Please confirm you received it, then send: Lena Ortiz 1,240.00 USD, Luca Moreno 7,024.50 USD. Mark each one paid below.";

function hrCard(over: Partial<AgentCard> = {}, link: Partial<AgentCardHrLink> = {}): AgentCard {
  return {
    kind: "hr",
    title: "Funding and payouts · Provider · December 2026",
    fields: [
      { label: "Funding", value: "7,640.94 EUR from Avery Payer" },
      { label: "Payouts", value: "2 people: 8,264.50 USD" },
    ],
    status: "pending",
    actions: [{ kind: "open", label: "Open in panel", target: "/hr/payouts?period=2026-12" }],
    version: 2,
    decision: null,
    updatedAt: "2026-12-26T09:00:00.000Z",
    following: false,
    viewerCan: ["follow"],
    platformOwned: true,
    hr: hrLink(link),
    ...over,
  };
}

function render(card: AgentCard, summary = SUMMARY): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AgentCardView messageId={MESSAGE_ID} card={card} summary={summary} authorName="HR" />
    </QueryClientProvider>,
  );
}

/** The inner text of the first element with `testId` (tags stripped), or null. */
function textOf(html: string, testId: string): string | null {
  const open = new RegExp(`<(\\w+)\\b[^>]*data-testid="${testId}"[^>]*>`).exec(html);
  if (!open) return null;
  const tag = open[1] ?? "div";
  const start = open.index + open[0].length;
  let depth = 1;
  const re = new RegExp(`<${tag}\\b[^>]*>|</${tag}>`, "g");
  re.lastIndex = start;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[0].startsWith("</") ? -1 : 1;
    if (depth === 0)
      return html
        .slice(start, m.index)
        .replace(/<[^>]+>/g, "")
        .trim();
  }
  return null;
}

/** Each row's markup, by its `data-row-id`. */
function rowOf(html: string, id: string): string {
  const start = html.indexOf(`data-row-id="${id}"`);
  expect(start, `row ${id}`).toBeGreaterThan(-1);
  const open = html.lastIndexOf("<li", start);
  const end = html.indexOf("</li>", start);
  return html.slice(open, end);
}

const buttons = (html: string) => html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
const buttonText = (b: string) => b.replace(/<[^>]+>/g, "").trim();

describe("the hr step card (tracer, D-05, D-39, PD-23)", () => {
  it("renders Funding and Payouts apart, with a button per open row for the operator", () => {
    const html = render(hrCard());
    expect(html).toContain('data-kind="hr"');
    expect(html).toContain('data-testid="hr-card"');
    // The server's two fields are replaced by the rows (never shown twice).
    expect(html).not.toContain('data-testid="agent-card-fields"');

    expect(textOf(html, "hr-funding-heading")).toBe("Funding");
    expect(textOf(html, "hr-payouts-heading")).toBe("Payouts — 1 of 2 paid");
    // Funding comes first and is its own list, never mixed with the payouts.
    const funding = html.indexOf('data-testid="hr-funding"');
    const payouts = html.indexOf('data-testid="hr-payouts"');
    expect(funding).toBeGreaterThan(-1);
    expect(payouts).toBeGreaterThan(funding);
    expect(html.slice(funding, payouts)).not.toContain(openPayout.id);
    expect(html.slice(payouts)).not.toContain(`data-row-id="${fundingReceive.id}"`);

    const receive = rowOf(html, fundingReceive.id);
    expect(receive).toContain("Funding from Avery Payer");
    expect(receive).toContain("7,640.94 EUR");
    expect(buttons(receive).map(buttonText)).toEqual(["Received", "There is a problem"]);

    const open = rowOf(html, openPayout.id);
    expect(open).toContain("Luca Moreno");
    expect(open).toContain("7,024.50 USD");
    expect(buttons(open).map(buttonText)).toEqual(["Paid", "There is a problem"]);

    const done = rowOf(html, paidPayout.id);
    expect(done).toContain("Paid ✓");
    expect(buttons(done)).toHaveLength(0);
  });

  it("buttons are real buttons with text, 44 px below 1024 px, named after their row", () => {
    const html = render(hrCard());
    const open = buttons(rowOf(html, openPayout.id));
    expect(open).toHaveLength(2);
    for (const b of open) {
      expect(b).toMatch(/^<button\b[^>]*type="button"/);
      expect(b).toContain("max-lg:h-11");
      expect(buttonText(b).length).toBeGreaterThan(0);
    }
    expect(open[0]).toContain('aria-label="Paid: Luca Moreno, 7,024.50 USD"');
    expect(open[1]).toContain('aria-label="There is a problem: Luca Moreno, 7,024.50 USD"');
  });

  it("the server's sentence stays visible above the rows, once for screen readers", () => {
    const html = render(hrCard());
    expect(textOf(html, "hr-card-summary")).toBe(SUMMARY);
    expect(html).toMatch(
      /data-testid="hr-card-summary"[^>]*aria-hidden="true"|aria-hidden="true"[^>]*data-testid="hr-card-summary"/,
    );
    // The shell's screen reader description is still the summary.
    expect(html).toContain('class="sr-only"');
  });

  it("Open in panel goes to My payouts for the period", () => {
    const html = render(hrCard());
    expect(html).toMatch(/<a\b[^>]*href="\/hr\/payouts\?period=2026-12"[^>]*>[\s\S]*?Open in panel/);
  });

  it("canMark false: statuses only, no button anywhere; a void row reads Withdrawn", () => {
    const html = render(
      hrCard(
        {},
        {
          canMark: false,
          rows: [
            fundingReceive,
            paidPayout,
            { ...openPayout, status: "void", approvalId: null, actionHash: null },
          ],
        },
      ),
    );
    expect(html).not.toContain('data-testid="hr-mark"');
    expect(html).not.toContain('data-testid="hr-problem"');
    expect(rowOf(html, openPayout.id)).toContain("Withdrawn");
    expect(rowOf(html, fundingReceive.id)).toContain("To confirm");
    // A withdrawn payout is not counted.
    expect(textOf(html, "hr-payouts-heading")).toBe("Payouts — 1 of 1 paid");
  });

  it("a row without a request (waiting, or no hash) never shows a button, even for the operator", () => {
    const waiting: AgentCardHrRow = {
      ...fundingReceive,
      status: "waiting",
      approvalId: null,
      actionHash: null,
    };
    const html = render(hrCard({}, { rows: [waiting, openPayout] }));
    expect(buttons(rowOf(html, waiting.id))).toHaveLength(0);
    expect(rowOf(html, waiting.id)).toContain("Waiting for the payer to send it");
    expect(buttons(rowOf(html, openPayout.id)).map(buttonText)).toEqual(["Paid", "There is a problem"]);
  });

  it("a problem row says so and still offers its marks (a fresh request is open)", () => {
    const problem: AgentCardHrRow = {
      ...openPayout,
      status: "problem",
      approvalId: ID(23),
      actionHash: HASH("c"),
    };
    const html = render(hrCard({}, { rows: [problem] }));
    const row = rowOf(html, problem.id);
    expect(row).toContain("Problem reported");
    expect(buttons(row).map(buttonText)).toEqual(["Paid", "There is a problem"]);
    expect(html).not.toContain('data-testid="hr-funding"');
  });

  it("a payer's send card: one funding row with Sent; no payouts section", () => {
    const send: AgentCardHrRow = {
      ...fundingReceive,
      kind: "funding_send",
      label: "Funding to Iris Relay",
      approvalId: ID(31),
      actionHash: HASH("d"),
    };
    const html = render(hrCard({ title: "Funding to send · Provider · December 2026" }, { rows: [send] }));
    expect(buttons(rowOf(html, send.id)).map(buttonText)).toEqual(["Sent", "There is a problem"]);
    expect(html).not.toContain('data-testid="hr-payouts"');
    expect(hrRowStatusText({ ...send, status: "done" })).toBe("Sent ✓");
  });

  it("status words per kind", () => {
    expect(hrRowStatusText({ ...openPayout, status: "done" })).toBe("Paid ✓");
    expect(hrRowStatusText({ ...fundingReceive, status: "done" })).toBe("Received ✓");
    expect(hrRowStatusText({ ...openPayout, status: "pending" })).toBe("To pay");
    expect(hrRowStatusText({ ...openPayout, status: "void" })).toBe("Withdrawn");
    expect(hrRowStatusText({ ...fundingReceive, kind: "funding_send", status: "waiting" })).toBe(
      "Waiting for the exchange rate",
    );
    expect(hrPayoutsHeading([paidPayout, openPayout])).toBe("Payouts — 1 of 2 paid");
  });
});

describe("older payloads and the month card", () => {
  it("an hr card without card.hr renders as a generic card with its fields", () => {
    const { hr: _hr, ...older } = hrCard();
    const html = render(older);
    expect(html).toContain('data-kind="hr"');
    expect(html).toContain('data-testid="agent-card-fields"');
    expect(html).not.toContain('data-testid="hr-card"');
  });

  it("the month card (an approval link, no rows) keeps its approval footer, not the step body", () => {
    const { hr: _hr, ...base } = hrCard();
    const html = render({
      ...base,
      title: "December 2026 pay run",
      approval: {
        id: ID(41),
        status: "pending",
        actionHash: HASH("e"),
        requestedForUserId: null,
        warnings: [],
      },
    });
    expect(html).not.toContain('data-testid="hr-card"');
    expect(html).not.toContain('data-testid="hr-mark"');
  });
});

describe("live updates keep the viewer's canMark (realtime carries none, P-04)", () => {
  const live = (card: AgentCard): AgentCard => {
    const { viewerCan: _v, following: _f, ...rest } = card;
    return { ...rest, hr: rest.hr ? { ...rest.hr, canMark: false } : null };
  };

  it("mergeCard keeps the cached canMark when the update has no viewer fields", () => {
    const cached = hrCard();
    const update = live(hrCard({ version: 3, updatedAt: "2026-12-26T10:00:00.000Z" }, { done: 2 }));
    const merged = mergeCard(cached, update);
    expect(merged.hr?.canMark).toBe(true);
    expect(merged.hr?.done).toBe(2);
    expect(merged.version).toBe(3);
  });

  it("a REST snapshot (viewer fields present) is authoritative", () => {
    const merged = mergeCard(hrCard(), hrCard({ version: 3 }, { canMark: false }));
    expect(merged.hr?.canMark).toBe(false);
  });

  it("shownCard: a newer live list copy keeps the viewer copy's canMark", () => {
    const viewer = hrCard();
    const list = live(hrCard({ version: 3, updatedAt: "2026-12-26T10:00:00.000Z" }, { done: 2 }));
    const shown = shownCard(list, viewer);
    expect(shown.hr?.canMark).toBe(true);
    expect(shown.hr?.done).toBe(2);
  });
});

describe("marks and problems post the one decision path", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const summary = (over: Partial<ApprovalSummary> = {}): ApprovalSummary => ({
    id: ID(13),
    kind: "hr.payout_mark",
    mode: "server_apply",
    status: "approved",
    actionHash: HASH("b"),
    requestedBy: { agentId: null, userId: null, displayName: "HR" },
    createdAt: "2026-12-26T09:00:00.000Z",
    expiresAt: "2027-01-26T09:00:00.000Z",
    decidedAt: "2026-12-27T09:00:00.000Z",
    decidedBy: { id: ID(99), displayName: "Iris Relay" },
    decisionNote: null,
    resultCode: null,
    viewerCan: [],
    ...over,
  });

  it("Paid posts { outcome: approved, actionHash } to the row's approval, then refreshes the HR lists", async () => {
    const fetch = vi.fn(async () => json(200, summary()));
    vi.stubGlobal("fetch", fetch);
    const qc = new QueryClient();
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    const said: Array<[string, string]> = [];
    const options = hrMarkMutation(qc, { notify: (tone, text) => said.push([tone, text]) });
    const mutation = qc.getMutationCache().build(qc, options);
    await mutation.execute(openPayout);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(new RegExp(`/api/v1/approvals/${ID(13)}/decision$`));
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ outcome: "approved", actionHash: HASH("b") });
    expect(said).toEqual([["success", "Luca Moreno marked paid."]]);
    const keys = invalidate.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(hrKeys.myPayouts));
    expect(keys).toContain(JSON.stringify(hrKeys.months));
    // No optimistic update: the card changes when the server says so.
    expect(options.onMutate).toBeUndefined();
  });

  it("a changed row (409) says so; a failed apply is an error too", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json(409, { error: { code: "approval_action_changed", message: "Changed" } })),
    );
    const qc = new QueryClient();
    const said: Array<[string, string]> = [];
    const mutation = qc
      .getMutationCache()
      .build(qc, hrMarkMutation(qc, { notify: (tone, text) => said.push([tone, text]) }));
    await mutation.execute(openPayout).catch(() => {});
    expect(said).toEqual([["error", "This payment changed meanwhile. It now shows as it is."]]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json(200, summary({ status: "failed", resultCode: "gone" }))),
    );
    const said2: Array<[string, string]> = [];
    const m2 = qc
      .getMutationCache()
      .build(qc, hrMarkMutation(qc, { notify: (tone, text) => said2.push([tone, text]) }));
    await m2.execute(openPayout).catch(() => {});
    expect(said2).toEqual([["error", "This payment couldn't be marked. It now shows as it is."]]);
  });

  it("There is a problem posts the note to the payout's or the funding's problem route", async () => {
    expect(hrProblemPath(openPayout)).toBe(`/api/v1/hr/payouts/${openPayout.id}/problem`);
    expect(hrProblemPath(fundingReceive)).toBe(`/api/v1/hr/fundings/${fundingReceive.id}/problem`);
    expect(hrProblemPath({ ...fundingReceive, kind: "funding_send" })).toBe(
      `/api/v1/hr/fundings/${fundingReceive.id}/problem`,
    );
    const answer: HrMarkProblemResult = {
      id: openPayout.id,
      status: "problem",
      approvalId: ID(23),
      actionHash: HASH("c"),
    };
    const fetch = vi.fn(async () => json(200, answer));
    vi.stubGlobal("fetch", fetch);
    const qc = new QueryClient();
    const said: Array<[string, string]> = [];
    const mutation = qc
      .getMutationCache()
      .build(qc, hrProblemMutation(qc, { notify: (tone, text) => said.push([tone, text]) }));
    await mutation.execute({ row: openPayout, note: "The bank refused the transfer" });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(new RegExp(`/api/v1/hr/payouts/${openPayout.id}/problem$`));
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ note: "The bank refused the transfer" });
    expect(said).toEqual([["success", "Problem reported. The HR managers can see your note."]]);
  });

  it("the problem form asks for a required note, 44 px controls", () => {
    expect(problemNoteError("")).toBe("Say what happened, in a few words.");
    expect(problemNoteError("   ")).toBe("Say what happened, in a few words.");
    expect(problemNoteError("x".repeat(501))).toBe("Keep it under 500 characters.");
    expect(problemNoteError("The bank refused it")).toBeNull();
    const html = renderToStaticMarkup(
      <HrProblemForm row={openPayout} saving={false} error={null} onSubmit={() => {}} onCancel={() => {}} />,
    );
    expect(html).toMatch(/<label\b[^>]*for="hr-problem-note"[^>]*>What happened\?<\/label>/);
    expect(html).toMatch(/<textarea\b[^>]*id="hr-problem-note"[^>]*required=""/);
    expect(html).toContain('maxLength="500"');
    expect(html).toContain("Report problem");
    expect(html).toContain("h-11");
  });
});
