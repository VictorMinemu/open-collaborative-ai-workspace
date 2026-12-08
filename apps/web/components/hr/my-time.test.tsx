import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MyHrNavView } from "./my-hr-nav";
import { MyTimeView, type MyTimeViewProps } from "./my-time";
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

  it("never offers a next week past the current one", () => {
    const m = render();
    const tag = (label: string) => new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`).exec(m)?.[0] ?? "";
    expect(tag("Next week")).toMatch(/ disabled=""/);
    expect(tag("Previous week")).not.toMatch(/ disabled=""/);
    const earlier = render({ data: { ...myTime, week: { ...myTime.week, start: "2026-11-23" } } });
    expect(/<button[^>]*aria-label="Next week"[^>]*>/.exec(earlier)?.[0]).not.toMatch(/ disabled=""/);
  });
});
