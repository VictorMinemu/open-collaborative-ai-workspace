import type { HrClockView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ClockControlView, type ClockControlViewProps, type ClockPlacement } from "./clock-control";

/** The clock displays the server's totals plus a display-only tick (D-20). */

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
      announcement={opts.announcement ?? ""}
      onTap={noop}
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
  it("offers Clock in without blank times or a menu before the first shift", () => {
    const m = render(base, { placement: "sheet" });
    expect(text(m)).toContain("Not working");
    expect(text(m)).not.toContain("--:--");
    expect(buttons(m).map(([, label]) => label)).toEqual(["Clock in"]);
    expect(buttons(m)[0]?.[0]).toContain("max-lg:h-11");
  });

  it("shows the timer and an explicit End control while keeping Clock out inside the details", () => {
    const m = render(working);
    expect(text(m)).toContain("Working");
    expect(m).toMatch(/role="timer"/);
    expect(m).not.toMatch(/role="timer"[^>]*aria-live|aria-live[^>]*role="timer"/);
    expect(text(m)).toContain("4:12:00");
    expect(text(m)).not.toMatch(/Clock out|In 09:02|Breaks/);
    expect(buttons(m)[0]?.[1]).toBe("Pause");
    expect(buttons(m)[0]?.[0]).not.toContain("aria-haspopup");
    expect(buttons(m)[1]?.[1]).toBe("End");
    expect(buttons(m)[1]?.[0]).toContain('aria-label="End shift and view time details"');
    expect(buttons(m)[1]?.[0]).toContain('aria-expanded="false"');
  });

  it("offers break types only when Pause is opened", () => {
    const m = render({ ...working, breakTypes: ["Break", "Meal", "Personal"] });
    expect(m).not.toContain("<select");
    expect(buttons(m)[0]?.[1]).toBe("Pause");
    expect(buttons(m)[0]?.[0]).toContain('aria-haspopup="menu"');
  });

  it("keeps Resume direct and the worked total steady during a break", () => {
    const m = render({ ...working, status: "on_break" }, { elapsedSeconds: 65 });
    expect(text(m)).toContain("On break");
    expect(text(m)).toContain("4:12:00");
    expect(buttons(m).map(([, label]) => label)).toEqual(["Resume", "End"]);
    expect(m).not.toContain('data-testid="hr-clock-out"');
    expect(buttons(m)[0]?.[0]).not.toContain("aria-haspopup");
  });

  it("retains today's details after clocking out", () => {
    const m = render({ ...base, day: { ...working.day, lastOut: "2026-12-07T14:00:00Z" } });
    expect(buttons(m)[0]?.[1]).toBe("Clock in");
    expect(buttons(m)[1]?.[0]).toContain('aria-label="Time details"');
    expect(text(m)).toContain("4:12:00");
  });

  it("an unclosed day shows the Fix it banner linking to that day", () => {
    const m = render({ ...base, unclosed: { date: "2026-12-06" } });
    expect(text(m)).toContain("You didn't clock out on Sun 6 Dec — Fix it");
    expect(m).toContain('href="/hr/me/time?fix=2026-12-06"');
  });

  it("collapsed: a coloured clock, 4:12, a screen-reader state and a Clock button", () => {
    const m = render(working, { placement: "collapsed" });
    const t = text(m);
    expect(t).toContain("4:12");
    expect(t).toContain("Working, 4 h 12 min");
    expect(m).toMatch(/class="sr-only"[^>]*>Clock. Working, 4 h 12 min/);
    const [trigger] = buttons(m);
    expect(trigger?.[1]).toContain("Clock");
    expect(m).toMatch(/text-emerald/);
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
  it("prevents a second punch while a tap is pending", () => {
    for (const placement of ["rail", "sheet"] as const) {
      for (const view of [base, working, { ...working, breakTypes: ["Break", "Meal"] }]) {
        expect(buttons(render(view, { pending: true, placement }))[0]?.[0]).toMatch(/\sdisabled(=""|\s|$)/);
        expect(buttons(render(view, { placement }))[0]?.[0]).not.toMatch(/\sdisabled(=""|\s|$)/);
      }
    }
  });
});
