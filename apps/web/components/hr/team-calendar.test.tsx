import { type HrAbsenceCalendar, type HrAbsenceType, periodDays } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TeamCalendarView, type TeamCalendarViewProps } from "./team-calendar";

/**
 * 07.20-13 (D-06, D-33): the managers' month team calendar, people × days, from `GET /hr/absences/calendar` only.
 * Pending hatched with the word "Pending", approved solid with the type, holidays shaded and named. Sample names only.
 */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const CAL = ID(90);

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const noop = () => {};

const TYPES: HrAbsenceType[] = [
  { key: "vacation", label: "Vacation", paid: "terms", builtIn: true, archivedAt: null },
];

const march: HrAbsenceCalendar = {
  month: "2031-03",
  days: periodDays("2031-03"),
  people: [
    {
      personId: ID(1),
      displayName: "Ana Ruiz",
      calendarId: CAL,
      entries: [
        {
          absenceId: ID(10),
          typeKey: "vacation",
          from: "2031-03-03",
          to: "2031-03-05",
          halfStart: false,
          halfEnd: true,
          status: "requested",
        },
      ],
    },
    {
      personId: ID(2),
      displayName: "Ben Ortiz",
      calendarId: CAL,
      entries: [
        {
          absenceId: ID(11),
          typeKey: "vacation",
          from: "2031-02-27",
          to: "2031-03-04",
          halfStart: false,
          halfEnd: false,
          status: "approved",
        },
      ],
    },
    { personId: ID(3), displayName: "Carla Diaz", calendarId: CAL, entries: [] },
  ],
  holidays: [{ calendarId: CAL, date: "2031-03-19", name: "Saint Joseph" }],
};

const base: TeamCalendarViewProps = {
  data: march,
  types: TYPES,
  groups: [{ id: ID(50), name: "Engineering" }],
  groupId: null,
  today: null,
  onGroup: noop,
  onMonth: noop,
};

const render = (p: Partial<TeamCalendarViewProps> = {}) =>
  renderToStaticMarkup(<TeamCalendarView {...base} {...p} />);

const rowOf = (m: string, name: string) => {
  const rows = m.match(/<tr[^>]*>.*?<\/tr>/g) ?? [];
  return rows.find((r) => r.includes(name)) ?? "";
};

describe("TeamCalendarView", () => {
  it("is a table captioned with the month, one column per day", () => {
    const m = render();
    expect(m).toMatch(/<caption[^>]*>[^<]*March 2031/);
    expect(m.match(/<th scope="col"/g)?.length).toBe(32);
    expect(m).toMatch(/<th scope="col"[^>]*>.*?Mon.*?3.*?<\/th>/);
    expect(text(m)).toContain("Mon 3");
  });

  it("one row per person with a sticky name header", () => {
    const m = render();
    const heads = m.match(/<th scope="row"[^>]*>/g) ?? [];
    expect(heads.length).toBe(3);
    for (const h of heads) expect(h).toContain("sticky");
    expect(text(m)).toContain("Carla Diaz");
  });

  it("pending reads Pending (hatched), approved the type (solid), half days ½", () => {
    const m = render();
    const ana = rowOf(m, "Ana Ruiz");
    expect(ana.match(/Pending/g)?.length).toBeGreaterThanOrEqual(3);
    expect(ana).toContain("repeating-linear-gradient");
    expect(ana).toContain("½");
    const ben = rowOf(m, "Ben Ortiz");
    expect(ben).toContain("Vacation");
    expect(ben).not.toContain("Pending");
    expect(ben).not.toContain("repeating-linear-gradient");
  });

  it("clips a range to the month: Ben is away on 1-4 March, not before", () => {
    const ben = rowOf(render(), "Ben Ortiz");
    expect(ben.match(/data-day="2031-03-0[1-4]"[^>]*data-status="approved"/g)?.length).toBe(4);
    expect(ben).not.toMatch(/data-day="2031-03-05"[^>]*data-status/);
  });

  it("holidays are shaded and named for screen readers", () => {
    const carla = rowOf(render(), "Carla Diaz");
    expect(carla).toMatch(/data-day="2031-03-19"[^>]*data-holiday="true"/);
    expect(text(carla)).toContain("Holiday: Saint Joseph");
  });

  it("has month navigation and a labelled group filter; the table scrolls inside its own box", () => {
    const m = render();
    expect(m).toMatch(/<button[^>]*aria-label="Previous month"/);
    expect(m).toMatch(/<button[^>]*aria-label="Next month"/);
    expect(m).toMatch(/<label[^>]*for="[^"]+"[^>]*>Group<\/label>/);
    expect(m).toMatch(/<option[^>]*value=""[^>]*>Everyone<\/option>/);
    expect(m).toMatch(/<option[^>]*value="[^"]+"[^>]*>Engineering<\/option>/);
    expect(m).toMatch(/class="[^"]*overflow-x-auto[^"]*"[^>]*>\s*<table/);
  });

  it("an empty month says nobody is away", () => {
    const empty = { ...march, people: march.people.map((p) => ({ ...p, entries: [] })) };
    expect(text(render({ data: empty }))).toContain("Nobody is away in March 2031.");
    expect(text(render())).not.toContain("Nobody is away");
  });

  it("explains the colours in words", () => {
    const t = text(render());
    expect(t).toContain("Approved");
    expect(t).toContain("Pending");
    expect(t).toContain("Holiday");
  });

  it("every button is 44 px on phones and icons are hidden from screen readers", () => {
    const m = render();
    for (const b of m.match(/<button[^>]*>/g) ?? []) expect(b).toMatch(/h-11|size-11/);
    for (const svg of m.match(/<svg[^>]*>/g) ?? []) expect(svg).toContain('aria-hidden="true"');
  });
});
