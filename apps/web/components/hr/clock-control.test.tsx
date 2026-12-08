import type { HrClockView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ClockControlView, type ClockControlViewProps, type ClockPlacement } from "./clock-control";

/**
 * 07.20-04 (D-02, PD-25, PD-26, PD-30): the clock control is a pure view of `GET /hr/clock`. Old-school friendly:
 * a status pill in words and colour, one big state-aware primary button, a red Clock out, labelled controls only.
 * The browser only displays the server's totals plus a display-only tick (D-20).
 */

type Available = Extract<HrClockView, { available: true }>;

const base: Available = {
  available: true,
  reason: null,
  status: "off",
  since: null,
  day: { date: "2026-12-07", workedSeconds: 0, breakSeconds: 0, firstIn: null, lastOut: null },
  serverNow: "2026-12-07T13:14:00.000Z",
  breakTypes: ["Break"],
  unclosed: null,
};

const working: Available = {
  ...base,
  status: "working",
  since: "2026-12-07T09:02:00.000Z",
  day: {
    date: "2026-12-07",
    workedSeconds: 4 * 3600 + 12 * 60,
    breakSeconds: 30 * 60,
    firstIn: "2026-12-07T09:02:00.000Z",
    lastOut: null,
  },
};

const noop = () => {};

const render = (
  view: HrClockView,
  opts: Partial<ClockControlViewProps> & { placement?: ClockPlacement } = {},
) =>
  renderToStaticMarkup(
    <ClockControlView
      view={view}
      placement={opts.placement ?? "rail"}
      pending={opts.pending ?? false}
      elapsedSeconds={opts.elapsedSeconds ?? 0}
      timeZone="UTC"
      breakType={opts.breakType ?? null}
      announcement={opts.announcement ?? ""}
      onTap={noop}
      onBreakType={noop}
    />,
  );

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

/** The `<button …>label</button>` elements of the markup, as `[attributes, visible text]`. */
const buttons = (markup: string) =>
  [...markup.matchAll(/<button([^>]*)>(.*?)<\/button>/g)].map((m) => [m[1] ?? "", text(m[2] ?? "")] as const);

describe("ClockControlView", () => {
  it("off: a Not working pill, a big Clock in, the empty times line and no Clock out", () => {
    const m = render(base, { placement: "sheet" });
    const t = text(m);
    expect(t).toContain("Not working");
    expect(t).toContain("In --:-- · Breaks 0:00 · Out --:--");
    expect(t).not.toContain("Clock out");
    const [primary] = buttons(m);
    expect(primary?.[1]).toBe("Clock in");
    expect(primary?.[0]).toContain("h-12");
    const rail = buttons(render(base))[0];
    expect(rail?.[0]).toContain("h-10");
  });

  it("working since 09:02: a Working pill, a timer, Pause, a red Clock out and the times line; one type, no select", () => {
    const m = render(working);
    const t = text(m);
    expect(t).toContain("Working");
    expect(m).toMatch(/role="timer"/);
    expect(m).not.toMatch(/role="timer"[^>]*aria-live|aria-live[^>]*role="timer"/);
    expect(t).toContain("4:12:00");
    expect(buttons(m).map(([, label]) => label)).toEqual(["Pause", "Clock out"]);
    expect(buttons(m)[1]?.[0]).toMatch(/destructive|red/);
    expect(t).toContain("In 09:02 · Breaks 0:30 · Out --:--");
    expect(m).not.toContain("Break type");
  });

  it("with Break, Meal and Personal a labelled Break type select appears", () => {
    const m = render({ ...working, breakTypes: ["Break", "Meal", "Personal"] });
    expect(text(m)).toContain("Break type");
    expect(m).toMatch(/<label[^>]*for="([^"]+)"[^>]*>Break type<\/label>/);
    const id = /<label[^>]*for="([^"]+)"/.exec(m)?.[1];
    expect(m).toContain(`<select id="${id}"`);
    for (const t of ["Break", "Meal", "Personal"]) expect(m).toContain(`>${t}</option>`);
  });

  it("on break: On break and Resume; every action button has visible text", () => {
    const m = render({ ...working, status: "on_break", since: "2026-12-07T12:00:00.000Z" });
    expect(text(m)).toContain("On break");
    const all = buttons(m);
    expect(all.map(([, label]) => label)).toEqual(["Resume", "Clock out"]);
    for (const [, label] of all) expect(label.length).toBeGreaterThan(2);
  });

  it("an unclosed day shows the Fix it banner linking to that day", () => {
    const m = render({ ...base, unclosed: { date: "2026-12-06" } });
    expect(text(m)).toContain("You didn't clock out on Sun 6 Dec — Fix it");
    expect(m).toContain('href="/hr/me/time?fix=2026-12-06"');
  });

  it("collapsed: a coloured dot, 4:12, a screen-reader state and a Clock button", () => {
    const m = render(working, { placement: "collapsed" });
    const t = text(m);
    expect(t).toContain("4:12");
    expect(t).toContain("Working, 4 h 12 min");
    expect(m).toMatch(/class="sr-only"[^>]*>Working, 4 h 12 min/);
    const [trigger] = buttons(m);
    expect(trigger?.[1]).toContain("Clock");
    expect(m).toMatch(/bg-emerald/);
  });

  it("renders nothing for a clock that is not available", () => {
    expect(render({ available: false, reason: "no_record" })).toBe("");
    expect(render({ available: false, reason: "not_set_up" }, { placement: "sheet" })).toBe("");
  });

  it("the live tick adds to the server's worked time while working, never while off", () => {
    expect(text(render(working, { elapsedSeconds: 65 }))).toContain("4:13:05");
    expect(text(render(base, { elapsedSeconds: 65 }))).toContain("0:00:00");
  });

  it("announces a state change once, politely", () => {
    const m = render(working, { announcement: "Clocked in at 09:02" });
    expect(m).toMatch(/aria-live="polite"[^>]*>Clocked in at 09:02</);
  });
  it("a pending tap disables both buttons and keeps their labels", () => {
    for (const placement of ["rail", "sheet"] as const) {
      const all = buttons(render(working, { pending: true, placement }));
      expect(all.map(([, label]) => label)).toEqual(["Pause", "Clock out"]);
      for (const [attrs] of all) expect(attrs).toMatch(/\sdisabled(=""|\s|$)/);
    }
    for (const [attrs] of buttons(render(working))) expect(attrs).not.toMatch(/\sdisabled(=""|\s|$)/);
  });
});
