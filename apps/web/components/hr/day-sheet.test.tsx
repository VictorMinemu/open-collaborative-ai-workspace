import type { HrTimeDayView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DaySheetView, type DaySheetViewProps, DecisionButtonsView, type DecisionState } from "./day-sheet";
import { correction, dayView, TID } from "./time-fixtures";

/** 07.20-11 (D-21, D-33, PD-25, PD-27): one day's punches and its full change log, for the person and for managers. */

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();

const noop = () => {};
const ready: DecisionState = { kind: "ready", busy: false, error: null, onDecide: noop };

const pendingDay: HrTimeDayView = {
  ...dayView,
  corrections: [
    correction({
      id: TID(210),
      status: "pending",
      step: "manager",
      approvalId: TID(300),
      createdAt: "2026-12-02T09:00:00.000Z",
      reason: "Left at six",
    }),
    ...dayView.corrections,
  ],
};

const base = (p: Partial<DaySheetViewProps> = {}): DaySheetViewProps => ({
  view: dayView,
  mode: "own",
  tab: "punches",
  onTab: noop,
  onCorrect: noop,
  onCancel: noop,
  cancelling: null,
  viewerId: TID(2),
  decision: () => <DecisionButtonsView state={ready} />,
  ...p,
});

const render = (p: Partial<DaySheetViewProps> = {}) => renderToStaticMarkup(<DaySheetView {...base(p)} />);
const buttonLabels = (m: string) =>
  [...m.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((x) => text(x[1] ?? ""));

describe("DaySheetView", () => {
  it("is titled by the day and has Punches and History tabs", () => {
    const m = render();
    expect(text(m)).toContain("Mon 30 Nov");
    expect(m).toMatch(/role="tab"[^>]*>[\s\S]*?Punches/);
    expect(m).toMatch(/role="tab"[^>]*>[\s\S]*?History/);
  });

  it("lists the punches with time, kind and source in text; a voided one struck through as replaced", () => {
    const m = render();
    const t = text(m);
    expect(t).toContain("09:02 · In · Sidebar");
    expect(t).toContain("18:00 · Out · Correction");
    expect(t).toContain("08:40 · In · Sidebar (replaced)");
    expect(m).toMatch(/line-through[^>]*>[\s\S]*?08:40/);
    // Source icons sit beside their words and are hidden from screen readers.
    expect(m).toMatch(/<svg[^>]*aria-hidden="true"/);
  });

  it("History shows old → new, who, when, how and the reason as a quote, newest first", () => {
    const m = render({ view: pendingDay, tab: "history" });
    const t = text(m);
    expect(t).toContain("Out: none → 18:00");
    expect(t).toContain("Ana Ruiz · 1 Dec 09:15 · from the panel");
    expect(m).toMatch(/<blockquote[^>]*>[\s\S]*?Forgot to clock out/);
    const list = text(m.slice(m.indexOf('data-testid="hr-day-history"')));
    expect(list.indexOf("Left at six")).toBeGreaterThanOrEqual(0);
    expect(list.indexOf("Left at six")).toBeLessThan(list.indexOf("Forgot to clock out"));
  });

  it("renders a reason as plain text, never as markup", () => {
    const view = { ...dayView, corrections: [correction({ reason: "<b>late</b>" })] };
    const m = render({ view, tab: "history" });
    expect(m).not.toContain("<b>late</b>");
    expect(m).toContain("&lt;b&gt;late&lt;/b&gt;");
  });

  it("own mode offers Fix this day; a pending own fix says who it waits for and can be cancelled", () => {
    expect(buttonLabels(render())).toContain("Fix this day");
    const m = render({ view: pendingDay });
    const t = text(m);
    expect(t).toContain("Waiting for an HR manager");
    expect(buttonLabels(m)).toContain("Cancel request");
    expect(buttonLabels(m)).not.toContain("Approve");
  });

  it("own mode: a manager's pending correction of the day has no Cancel request (07.20 ME-01)", () => {
    const view = {
      ...pendingDay,
      corrections: pendingDay.corrections.map((c) =>
        c.status === "pending"
          ? { ...c, requestedBy: { userId: TID(9), agentId: null, label: "Ada Fernhill" } }
          : c,
      ),
    };
    const m = render({ view });
    expect(text(m)).toContain("Waiting for an HR manager");
    expect(buttonLabels(m)).not.toContain("Cancel request");
  });

  it("manager mode offers Correct and, on a fix waiting for a manager, Approve and Reject", () => {
    const m = render({ view: pendingDay, mode: "manager" });
    const labels = buttonLabels(m);
    expect(labels).toContain("Correct");
    expect(labels).toContain("Approve");
    expect(labels).toContain("Reject");
    expect(labels).not.toContain("Cancel request");
    expect(labels).not.toContain("Fix this day");
    expect(text(m)).toContain("Ana Ruiz");
  });

  it("no correct button when the API says the day can't be corrected", () => {
    const labels = buttonLabels(render({ view: { ...dayView, canCorrect: false } }));
    expect(labels).not.toContain("Fix this day");
  });
});

describe("DecisionButtonsView", () => {
  it("waits for the approval to load, then offers both decisions", () => {
    const loading = renderToStaticMarkup(<DecisionButtonsView state={{ kind: "loading" }} />);
    for (const tag of loading.match(/<button[^>]*>/g) ?? []) expect(tag).toMatch(/disabled=""/);
    expect(buttonLabels(renderToStaticMarkup(<DecisionButtonsView state={ready} />))).toEqual([
      "Approve",
      "Reject",
    ]);
  });

  it("says when someone else decides, and shows a refusal in words", () => {
    const other = renderToStaticMarkup(<DecisionButtonsView state={{ kind: "not_yours" }} />);
    expect(text(other)).toContain("Another HR manager decides this one.");
    expect(other).not.toContain("<button");
    const failed = renderToStaticMarkup(
      <DecisionButtonsView state={{ ...ready, error: "This request was already decided." }} />,
    );
    expect(failed).toMatch(/role="alert"[^>]*>This request was already decided\./);
  });
});

describe("DaySheetView on phones and screen readers", () => {
  it("every button is at least 44 px tall and every icon is hidden beside its words", () => {
    for (const mode of ["own", "manager"] as const) {
      const m = render({
        mode,
        view: {
          ...dayView,
          corrections: [correction({ status: "pending", step: "manager", approvalId: TID(300) })],
        },
      });
      for (const tag of m.match(/<button\b[^>]*>/g) ?? []) expect(tag).toMatch(/\b(min-h-11|h-11|size-11)\b/);
      for (const svg of m.match(/<svg[^>]*>/g) ?? []) expect(svg).toContain('aria-hidden="true"');
    }
  });

  it("an empty day says so in both tabs", () => {
    const empty = { ...dayView, punches: [], corrections: [] };
    expect(text(render({ view: empty }))).toContain("No punches on this day.");
    expect(text(render({ view: empty, tab: "history" }))).toContain("No changes to this day.");
  });

  it("the status of each change is a word, not only a colour", () => {
    const view = {
      ...dayView,
      corrections: [
        correction({
          id: TID(220),
          status: "rejected",
          decidedBy: { userId: TID(5), label: "Bea Gil" },
          decidedAt: "2026-12-01T09:00:00.000Z",
        }),
        correction({ id: TID(221) }),
      ],
    };
    const t = text(render({ view, tab: "history" }));
    expect(t).toContain("Rejected");
    expect(t).toContain("Rejected by Bea Gil · 1 Dec 10:00");
    expect(t).toContain("Applied");
  });
});
