import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MyHrNavView } from "./my-hr-nav";
import {
  EMPTY_WEEK_LINE,
  MyTimeNoRecordView,
  MyTimeView,
  type MyTimeViewProps,
  NO_TIME_RECORD_LINE,
} from "./my-time";
import { myTime } from "./time-fixtures";

/** 07.20-11 (D-33, PD-25): My time renders only `GET /hr/time/mine`; the browser adds no minutes up. */

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const noop = () => {};
const base: MyTimeViewProps = {
  data: myTime,
  onFix: noop,
  onOpenDay: noop,
  onWeek: noop,
  onCancel: noop,
  cancelling: null,
  viewerId: myTime.pending[0]!.requestedBy.userId,
};

const render = (p: Partial<MyTimeViewProps> = {}) => renderToStaticMarkup(<MyTimeView {...base} {...p} />);

describe("MyHrNav", () => {
  it("links Pay and My time, the current one marked", () => {
    const m = renderToStaticMarkup(<MyHrNavView hasRecord pathname="/hr/me/time" />);
    expect(m).toMatch(/<a[^>]*href="\/hr\/me"[^>]*>Pay<\/a>/);
    expect(m).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/hr\/me\/time"[^>]*>My time<\/a>/);
    expect(m).not.toMatch(/aria-current="page"[^>]*href="\/hr\/me"[^/]/);
    const pay = renderToStaticMarkup(<MyHrNavView hasRecord pathname="/hr/me" />);
    expect(pay).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/hr\/me"[^>]*>Pay<\/a>/);
    expect(m).toContain("min-h-11");
  });

  it("renders nothing without an HR record", () => {
    expect(renderToStaticMarkup(<MyHrNavView hasRecord={false} pathname="/hr/me" />)).toBe("");
  });
});

describe("MyTimeView", () => {
  it("shows today in words with the server's worked time", () => {
    const t = text(render());
    expect(t).toContain("Today");
    expect(t).toContain("Fri 4 Dec");
    expect(t).toContain("Clocked in");
    expect(t).toContain("4 h 12 min");
    expect(t).toContain("In 09:02 · Breaks 30 min · Out --:--");
  });

  it("lays the week out as a table: a caption, row headers, worked and expected, tags in text, the total", () => {
    const m = render();
    const t = text(m);
    expect(m).toMatch(/<caption[^>]*>[^<]*30 Nov – 6 Dec 2026/);
    expect(m.match(/<th scope="row"/g)?.length).toBe(7);
    expect(t).toContain("Mon 30 Nov");
    expect(t).toContain("3 h");
    expect(t).toContain("8 h 58 min");
    expect(t).toContain("8 h");
    expect(t).toContain("Missing out");
    expect(t).toContain("Open");
    expect(t).toContain("Fix requested");
    expect(t).toContain("Corrected");
    expect(t).toContain("32 h 10 min of 40 h");
  });

  it("every day row opens that day's sheet", () => {
    const m = render();
    for (const d of myTime.week.days) {
      expect(m).toMatch(
        new RegExp(`<button[^>]*data-testid="hr-time-open-${d.date}"[^>]*aria-haspopup="dialog"`),
      );
    }
  });

  it("lists the unclosed days with a Fix button", () => {
    const m = render();
    const t = text(m);
    expect(t).toContain("Mon 30 Nov — no clock-out");
    expect(m).toMatch(/<button[^>]*data-testid="hr-time-fix-2026-11-30"[^>]*>[\s\S]*?Fix<\/button>/);
  });

  it("shows the last entries with their source and the pending corrections", () => {
    const t = text(render());
    expect(t).toContain("Last entries");
    expect(t).toContain("Fri 4 Dec · 09:02 · In · Sidebar");
    expect(t).toContain("Tue 1 Dec · 18:00 · Out · Correction");
    expect(t).toContain("Waiting for an HR manager");
    expect(t).toContain("In: 08:50 → 08:30");
    expect(t).toContain("Cancel request");
  });

  it("a manager's pending correction of the day is shown without Cancel request (07.20 ME-01)", () => {
    const managers = myTime.pending.map((c) => ({
      ...c,
      requestedBy: { userId: "0190f1a0-0000-7000-8000-0000000000ee", agentId: null, label: "Ada Fernhill" },
    }));
    const t = text(render({ data: { ...myTime, pending: managers } }));
    expect(t).toContain("In: 08:50 → 08:30");
    expect(t).not.toContain("Cancel request");
    expect(t).toContain("Asked by Ada Fernhill");
    // The daily check's proposal (nobody asked) stays the person's to withdraw.
    const job = myTime.pending.map((c) => ({ ...c, requestedBy: { ...c.requestedBy, userId: null } }));
    expect(text(render({ data: { ...myTime, pending: job } }))).toContain("Cancel request");
  });

  it("never offers a next week past the current one", () => {
    const m = render();
    const tag = (label: string) => new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`).exec(m)?.[0] ?? "";
    expect(tag("Next week")).toMatch(/ disabled=""/);
    expect(tag("Previous week")).not.toMatch(/ disabled=""/);
    const earlier = render({ data: { ...myTime, week: { ...myTime.week, start: "2026-11-23" } } });
    expect(/<button[^>]*aria-label="Next week"[^>]*>/.exec(earlier)?.[0]).not.toMatch(/ disabled=""/);
  });

  it("phones: the week scrolls inside its own box with a sticky day column, never the page", () => {
    const m = render();
    expect(m).toMatch(/<div class="[^"]*overflow-x-auto[^"]*"><table/);
    expect(m.match(/<th scope="row" class="[^"]*sticky left-0[^"]*"/g)?.length).toBe(7);
    expect(m).toMatch(/<th scope="col" class="[^"]*sticky left-0/);
  });

  it("phones: every button and link is at least 44 px tall", () => {
    const m = render();
    const targets = m.match(/<(button|a)\b[^>]*>/g) ?? [];
    expect(targets.length).toBeGreaterThan(10);
    for (const tag of targets) expect(tag).toMatch(/\b(min-h-11|h-11|size-11)\b/);
  });

  it("status tags are words beside their colour; icons are hidden next to their text", () => {
    const m = render();
    expect(m).toMatch(/data-testid="hr-time-tag-missing_out"[^>]*>Missing out</);
    expect(m).toMatch(/data-testid="hr-time-tag-open"[^>]*>Open</);
    expect(m).toMatch(/data-testid="hr-time-tag-corrected"[^>]*>Corrected</);
    for (const svg of m.match(/<svg[^>]*>/g) ?? []) expect(svg).toContain('aria-hidden="true"');
    for (const tag of m.match(/<button[^>]*>(?:\s*<svg[^>]*>[\s\S]*?<\/svg>\s*)<\/button>/g) ?? []) {
      expect(tag).toMatch(/aria-label="[^"]+"/);
    }
  });

  it("an empty week says how to start, and still lists the days", () => {
    const empty = {
      ...myTime,
      today: {
        ...myTime.today,
        state: "empty" as const,
        firstIn: null,
        workedMinutes: 0,
        breakMinutes: 0,
        events: [],
      },
      week: {
        ...myTime.week,
        days: myTime.week.days.map((d) => ({ ...d, workedMinutes: 0, open: false, closed: false })),
        workedMinutes: 0,
      },
      unclosed: [],
      recent: [],
      pending: [],
    };
    const t = text(render({ data: empty }));
    expect(t).toContain(EMPTY_WEEK_LINE);
    expect(EMPTY_WEEK_LINE).toBe("No clock entries this week yet. Use Clock in above your name.");
    expect(t).toContain("Not clocked in yet");
    expect(t).toContain("No entries yet.");
    expect(t).toContain("No fixes waiting.");
    expect(t).not.toContain("days to fix");
  });
});

describe("MyTimeNoRecordView", () => {
  it("says there is no HR record yet and offers no Fix", () => {
    const m = renderToStaticMarkup(<MyTimeNoRecordView />);
    expect(text(m)).toContain(NO_TIME_RECORD_LINE);
    expect(NO_TIME_RECORD_LINE).toBe("You don't have an HR record yet. Ask an HR manager.");
    expect(m).not.toContain("Fix");
    expect(m).not.toContain("<button");
  });
});
