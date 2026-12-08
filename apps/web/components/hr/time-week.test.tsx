import type { HrTimeCell, HrTimeWeek } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TID } from "./time-fixtures";
import { TimeWeekView, type TimeWeekViewProps } from "./time-week";

/**
 * 07.20-16 (D-06, D-33, PD-25): the managers' team week renders only `GET /hr/time/week`; every number is the
 * server's and every state is said in words. Sample names only.
 */

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const DAYS = [
  "2026-11-30",
  "2026-12-01",
  "2026-12-02",
  "2026-12-03",
  "2026-12-04",
  "2026-12-05",
  "2026-12-06",
];

const cell = (date: string, over: Partial<HrTimeCell> = {}): HrTimeCell => ({
  date,
  state: "worked",
  workedMinutes: 480,
  expectedMinutes: 480,
  anomalies: [],
  leave: null,
  holiday: null,
  corrected: false,
  review: false,
  ...over,
});

const off = (date: string): HrTimeCell =>
  cell(date, { state: "off", workedMinutes: null, expectedMinutes: 0 });

const ANA = TID(1);
const BEN = TID(2);

const data: HrTimeWeek = {
  start: "2026-11-30",
  today: "2026-12-04",
  days: DAYS,
  rows: [
    {
      personId: ANA,
      displayName: "Ana Ruiz",
      usesClock: true,
      cells: [
        cell(DAYS[0] as string, { workedMinutes: 485, corrected: true }),
        cell(DAYS[1] as string, { state: "missing_out", workedMinutes: 252, anomalies: ["unclosed_day"] }),
        cell(DAYS[2] as string, {
          state: "leave",
          workedMinutes: null,
          expectedMinutes: 0,
          leave: { typeKey: "vacation", label: "Vacation", half: false, status: "approved" },
        }),
        cell(DAYS[3] as string, {
          state: "holiday",
          workedMinutes: null,
          expectedMinutes: 0,
          holiday: "Founders Day",
        }),
        cell(DAYS[4] as string, { state: "working_now", workedMinutes: 62 }),
        off(DAYS[5] as string),
        off(DAYS[6] as string),
      ],
      totalMinutes: 1930,
      expectedMinutes: 2400,
      deviation: null,
    },
    {
      personId: BEN,
      displayName: "Ben Hollow",
      usesClock: true,
      cells: [
        cell(DAYS[0] as string, { state: "no_entry", workedMinutes: null, anomalies: ["no_entry"] }),
        cell(DAYS[1] as string, { workedMinutes: 790, anomalies: ["long_day"] }),
        cell(DAYS[2] as string, {
          state: "leave",
          workedMinutes: null,
          leave: { typeKey: "vacation", label: "Vacation", half: false, status: "requested" },
        }),
        cell(DAYS[3] as string, { review: true }),
        cell(DAYS[4] as string, { state: "on_break_now", workedMinutes: 125 }),
        off(DAYS[5] as string),
        off(DAYS[6] as string),
      ],
      totalMinutes: 1875,
      expectedMinutes: 2400,
      deviation: "hours_under",
    },
  ],
};

const noop = () => {};
const base: TimeWeekViewProps = {
  data,
  groups: [
    { id: TID(10), name: "LatAm" },
    { id: TID(11), name: "Spain" },
  ],
  groupId: null,
  only: null,
  personFiltered: false,
  thisWeek: "2026-11-30",
  onWeek: noop,
  onGroup: noop,
  onOnly: noop,
  onShowEveryone: noop,
  onOpen: noop,
};

const render = (p: Partial<TimeWeekViewProps> = {}) =>
  renderToStaticMarkup(<TimeWeekView {...base} {...p} />);
const buttons = (html: string) => [...html.matchAll(/<button [^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
const labelOf = (b: string) => /aria-label="([^"]*)"/.exec(b)?.[1] ?? null;

describe("TimeWeekView", () => {
  it("is a plain table: a caption, the days as column headers and sticky names as row headers", () => {
    const html = render();
    expect(html).toMatch(/<caption[^>]*>[^<]*Week of 30 Nov 2026/);
    const cols = [...html.matchAll(/<th[^>]*scope="col"[^>]*>([\s\S]*?)<\/th>/g)].map((m) =>
      text(m[1] ?? ""),
    );
    expect(cols).toEqual([
      "Person",
      "Mon 30 Nov",
      "Tue 1 Dec",
      "Wed 2 Dec",
      "Thu 3 Dec",
      expect.stringContaining("Fri 4 Dec"),
      "Sat 5 Dec",
      "Sun 6 Dec",
      "Total",
    ]);
    const names = [...html.matchAll(/<th[^>]*scope="row"[^>]*>[\s\S]*?<\/th>/g)].map((m) => m[0]);
    expect(names).toHaveLength(2);
    for (const n of names) expect(n).toContain("sticky");
    expect(text(names[0] ?? "")).toContain("Ana Ruiz");
  });

  it("cells are buttons with full accessible names, said in words", () => {
    const labels = buttons(render()).map(labelOf);
    expect(labels).toContain("Ana Ruiz, Mon 30 Nov: 8 h 05 min, corrected");
    expect(labels).toContain("Ana Ruiz, Tue 1 Dec: 4 h 12 min, missing clock-out");
    expect(labels).toContain("Ana Ruiz, Wed 2 Dec: Vacation");
    expect(labels).toContain("Ana Ruiz, Thu 3 Dec: Holiday: Founders Day");
    expect(labels).toContain("Ana Ruiz, Fri 4 Dec: 1 h 02 min so far, working now");
    expect(labels).toContain("Ana Ruiz, Sat 5 Dec: day off");
    expect(labels).toContain("Ben Hollow, Mon 30 Nov: no entry");
    expect(labels).toContain("Ben Hollow, Tue 1 Dec: 13 h 10 min, long day");
    expect(labels).toContain("Ben Hollow, Wed 2 Dec: Vacation, waiting for approval");
    expect(labels).toContain("Ben Hollow, Fri 4 Dec: 2 h 05 min so far, on a break now");
  });

  it("shows the states as visible tags beside their colour, and the totals against the expected", () => {
    const t = text(render());
    for (const tag of [
      "Missing out",
      "Leave",
      "Holiday",
      "Working now",
      "On break",
      "No entry",
      "Long day",
    ]) {
      expect(t).toContain(tag);
    }
    expect(t).toContain("Pending");
    expect(t).toContain("32 h 10 min / 40 h");
    expect(t).toContain("31 h 15 min / 40 h");
    expect(t).toContain("Under hours");
  });

  it("has the week navigator and labelled filters", () => {
    const html = render({ data: { ...data, start: "2026-11-23" } });
    const labels = buttons(html).map(labelOf);
    expect(labels).toContain("Previous week");
    expect(labels).toContain("Next week");
    expect(text(html)).toContain("This week");
    for (const name of ["Group", "Show"]) {
      const m = new RegExp(`<label[^>]*for="([^"]+)"[^>]*>${name}</label>`).exec(html);
      expect(m, name).not.toBeNull();
      expect(html).toContain(`<select id="${m?.[1]}"`);
    }
    expect(html).toContain("Missing clock-outs");
    expect(html).toContain("With anomalies");
  });
});

describe("TimeWeekView · corrections (D-21, Pitfall 12)", () => {
  const cellHtml = (html: string, personId: string, date: string) =>
    new RegExp(`<button[^>]*data-testid="hr-week-cell-${personId}-${date}"[^>]*>[\\s\\S]*?</button>`).exec(
      html,
    )?.[0] ?? "";

  it("a corrected cell shows Corrected; a cell whose fix waits for a manager shows Review", () => {
    const html = render();
    expect(text(cellHtml(html, ANA, "2026-11-30"))).toContain("Corrected");
    expect(text(cellHtml(html, BEN, "2026-12-03"))).toContain("Review");
    expect(text(cellHtml(html, BEN, "2026-12-03"))).not.toContain("Corrected");
    expect(labelOf(cellHtml(html, BEN, "2026-12-03"))).toBe(
      "Ben Hollow, Thu 3 Dec: 8 h, fix waiting for review",
    );
  });

  it("every day of every person is a button", () => {
    const html = render();
    expect([...html.matchAll(/<button[^>]*data-testid="hr-week-cell-/g)]).toHaveLength(14);
  });
});

describe("TimeWeekView · phones, large teams and empty weeks (D-06)", () => {
  it("scrolls inside its own box, never the page, and every control is 44 px on phones", () => {
    const html = render({ personFiltered: true });
    expect(html).toMatch(/<div[^>]*class="[^"]*overflow-x-auto[^"]*"[^>]*data-testid="hr-time-week-scroll"/);
    for (const b of buttons(html)) {
      expect(b, labelOf(b) ?? b.slice(0, 80)).toMatch(/min-h-11|size-11|h-11/);
    }
    for (const s of html.match(/<select [^>]*>/g) ?? []) expect(s).toContain("h-11");
    expect(text(html)).toContain("Show everyone");
    // Filters wrap on phones.
    expect(html).toContain("flex-wrap");
  });

  it("an empty week says so above the grid", () => {
    const empty: HrTimeWeek = {
      ...data,
      rows: data.rows.map((r) => ({
        ...r,
        cells: r.cells.map((c) => cell(c.date, { state: "off", workedMinutes: null })),
        totalMinutes: 0,
      })),
    };
    const t = text(render({ data: empty }));
    expect(t).toContain("No clock entries this week.");
    expect(t).not.toContain("Nobody in this group.");
  });

  it("a group with nobody in it says so, without a table", () => {
    const html = render({ data: { ...data, rows: [] }, groupId: TID(10) });
    expect(text(html)).toContain("Nobody in this group.");
    expect(html).not.toContain("<table");
    const filtered = text(render({ data: { ...data, rows: [] }, only: "missing" }));
    expect(filtered).toContain("Nobody with a missing clock-out this week.");
  });
});
