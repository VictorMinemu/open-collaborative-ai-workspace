import type { HrAbsencePolicy, HrCalendar, HrGroup, HrSettings } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { hrKeys } from "@/lib/hr-queries";
import {
  AbsencePoliciesCard,
  AbsencePoliciesCardView,
  newTypeKey,
  policyDraftOf,
  policyPut,
} from "./absence-policies-card";
import { CalendarsCard, CalendarsCardView, pasteResultText } from "./calendars-card";
import { GroupForm, scheduleBody, scheduleDraftOf, schedulePatch } from "./group-dialog";
import { emptyPersonDraft, PersonForm, personRequest } from "./person-dialog";
import { AddChangeForm, emptyTermsDraft, termsBody } from "./terms-dialog";
import {
  ClockFromView,
  TimeCardView,
  TimeSettings,
  TimeSettingsView,
  timeDraftOf,
  timePatch,
  WorkersChannelView,
  workersChannelErrorText,
} from "./time-settings";

/** 07.20-17 (D-05, D-24, D-27, PD-22, PD-30, PD-31): HR › Settings for time, the workers channel and the start date. */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const settings: HrSettings = {
  agentId: ID(1),
  timeZone: "Europe/Madrid",
  calcDay: 24,
  calcTime: "09:00",
  chaseDay: 29,
  chaseTime: "09:00",
  fxDeviationPercent: "5",
  managersConversationId: null,
  preset: "A",
  nextRunAt: null,
  timeCheckTime: "09:00",
  breakTypes: ["Break", "Meal", "Personal"],
  minWorkedMinutes: 240,
  weeklyDeviationPercent: 15,
  longDayMinutes: 720,
  longBreakMinutes: 120,
  calendarId: null,
  workersConversationId: null,
  clockFrom: null,
};

const calendars: HrCalendar[] = [
  { id: ID(20), name: "Spain", archivedAt: null, holidayCount: 12 },
  { id: ID(21), name: "LatAm", archivedAt: null, holidayCount: 0 },
  { id: ID(22), name: "Old", archivedAt: "2026-01-01T00:00:00.000Z", holidayCount: 3 },
];

const channels = [
  { id: ID(30), name: "general", kind: "channel", visibility: "public", archivedAt: null },
  { id: ID(31), name: "workers", kind: "channel", visibility: "public", archivedAt: null },
  { id: ID(32), name: "secret", kind: "channel", visibility: "private", archivedAt: null },
  { id: ID(33), name: "gone", kind: "channel", visibility: "public", archivedAt: "2026-01-01T00:00:00.000Z" },
] as const;

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const labelFor = (html: string, id: string) =>
  text(html.match(new RegExp(`<label[^>]*for="${id}"[^>]*>([\\s\\S]*?)</label>`))?.[1] ?? "");

const buttons = (html: string) =>
  [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => text(m[1] ?? ""));
const buttonTags = (html: string) => [...html.matchAll(/<button[^>]*>/g)].map((m) => m[0]);

const noop = async () => settings;

describe("TimeCardView", () => {
  const html = renderToStaticMarkup(
    <TimeCardView settings={settings} calendars={calendars} saving={false} error={null} onSave={noop} />,
  );

  it("labels the morning check time and shows 09:00", () => {
    expect(labelFor(html, "hr-time-check")).toBe("Ask about unclosed days at");
    expect(html).toMatch(
      /<input[^>]*id="hr-time-check"[^>]*type="time"|<input[^>]*type="time"[^>]*id="hr-time-check"/,
    );
    expect(html).toMatch(/id="hr-time-check"[^>]*value="09:00"|value="09:00"[^>]*id="hr-time-check"/);
  });

  it("lists the break types as labelled inputs and says when the choice appears", () => {
    const t = text(html);
    expect(t).toContain("Break types");
    expect(t).toContain("The break-type choice appears only with two or more");
    expect(html).toMatch(
      /aria-label="Break type 1"[^>]*value="Break"|value="Break"[^>]*aria-label="Break type 1"/,
    );
    expect(html.match(/aria-label="Break type \d"/g)).toHaveLength(3);
    expect(buttons(html)).toContain("Add break type");
    expect(buttons(html)).toContain("Remove break type 1");
  });

  it("states each threshold in words with the current values", () => {
    const t = text(html);
    expect(t).toContain("Weekly hours differ by more than 15 %");
    expect(t).toContain("Day longer than 12 h");
    expect(t).toContain("Break longer than 2 h");
    expect(t).toContain("A day counts as worked from 4 h");
    expect(labelFor(html, "hr-time-weekly")).toBeTruthy();
    expect(labelFor(html, "hr-time-long-day")).toBeTruthy();
    expect(labelFor(html, "hr-time-long-break")).toBeTruthy();
    expect(labelFor(html, "hr-time-min-worked")).toBeTruthy();
  });

  it("offers live calendars as the default holiday calendar, with None", () => {
    expect(labelFor(html, "hr-time-calendar")).toBe("Default holiday calendar");
    const select = html.match(/<select[^>]*id="hr-time-calendar"[\s\S]*?<\/select>/)?.[0] ?? "";
    expect(text(select)).toContain("None");
    expect(text(select)).toContain("Spain");
    expect(text(select)).toContain("LatAm");
    expect(text(select)).not.toContain("Old");
  });

  it("notes the HR agent's daily reply limit as a configuration setting on its page", () => {
    const t = text(html);
    expect(t).toMatch(/daily limit/i);
    expect(t).toContain("300");
    expect(html).toContain(`href="/bots/${ID(1)}"`);
  });

  it("has one primary Save and shows the API's refusal inline", () => {
    const save = buttonTags(html).filter((b) => b.includes('type="submit"'));
    expect(save).toHaveLength(1);
    expect(buttons(html)).toContain("Save");
    const refused = renderToStaticMarkup(
      <TimeCardView
        settings={settings}
        calendars={calendars}
        saving={false}
        error="calendar_not_found"
        onSave={noop}
      />,
    );
    expect(refused).toMatch(/role="alert"[^>]*>calendar_not_found/);
  });

  it("stops adding break types at six", () => {
    const six = renderToStaticMarkup(
      <TimeCardView
        settings={{ ...settings, breakTypes: ["A", "B", "C", "D", "E", "F"] }}
        calendars={calendars}
        saving={false}
        error={null}
        onSave={noop}
      />,
    );
    const add = buttonTags(six).find((_, i) => buttons(six)[i] === "Add break type");
    expect(add).toContain('disabled=""');
  });
});

describe("timePatch", () => {
  const draft = timeDraftOf(settings);

  it("is null when nothing changed", () => {
    expect(timePatch(settings, draft)).toEqual({ ok: true, patch: null });
  });

  it("sends only what changed, hours as minutes", () => {
    expect(
      timePatch(settings, {
        ...draft,
        timeCheckTime: "08:30",
        longDayHours: "10.5",
        minWorkedHours: "3,5",
        calendarId: ID(20),
      }),
    ).toEqual({
      ok: true,
      patch: { timeCheckTime: "08:30", longDayMinutes: 630, minWorkedMinutes: 210, calendarId: ID(20) },
    });
    expect(timePatch(settings, { ...draft, breakTypes: [" Break ", "Lunch"] })).toEqual({
      ok: true,
      patch: { breakTypes: ["Break", "Lunch"] },
    });
  });

  it("refuses in words: seven break types, an empty label, duplicates, a non-number", () => {
    expect(timePatch(settings, { ...draft, breakTypes: ["A", "B", "C", "D", "E", "F", "G"] })).toEqual({
      ok: false,
      error: "At most six break types. Remove one.",
    });
    expect(timePatch(settings, { ...draft, breakTypes: ["Break", "  "] })).toEqual({
      ok: false,
      error: "Break type 2 needs a name.",
    });
    expect(timePatch(settings, { ...draft, breakTypes: ["Meal", "meal"] })).toEqual({
      ok: false,
      error: "Each break type needs a different name.",
    });
    expect(timePatch(settings, { ...draft, breakTypes: [] })).toEqual({
      ok: false,
      error: "Keep at least one break type.",
    });
    expect(timePatch(settings, { ...draft, longBreakHours: "two" })).toEqual({
      ok: false,
      error: "Break longer than must be a number of hours, like 2.",
    });
    expect(timePatch(settings, { ...draft, weeklyDeviationPercent: "12.5" })).toEqual({
      ok: false,
      error: "Weekly difference must be a whole percent, like 15.",
    });
  });

  it("fills the defaults when a 07.19 row has no time fields", () => {
    const { timeCheckTime: _t, breakTypes: _b, longDayMinutes: _l, ...old } = settings;
    const d = timeDraftOf(old);
    expect(d.timeCheckTime).toBe("09:00");
    expect(d.breakTypes).toEqual(["Break", "Meal", "Personal"]);
    expect(d.longDayHours).toBe("12");
  });
});

describe("WorkersChannelView", () => {
  const render = (current: string | null, error: string | null = null) =>
    renderToStaticMarkup(
      <WorkersChannelView
        current={current}
        channels={channels}
        saving={false}
        error={error}
        onPick={() => {}}
        onCreate={() => {}}
      />,
    );

  it("says in one sentence what the channel is for", () => {
    expect(text(render(null))).toContain(
      "The HR agent asks here whether someone is around when they forgot to clock out. It never posts hours, pay or reasons.",
    );
  });

  it("offers live public channels only, and Create workers channel named workers", () => {
    const html = render(null);
    expect(labelFor(html, "hr-workers-pick")).toBe("Existing channel");
    const select = html.match(/<select[^>]*id="hr-workers-pick"[\s\S]*?<\/select>/)?.[0] ?? "";
    expect(text(select)).toContain("#general");
    expect(text(select)).toContain("#workers");
    expect(text(select)).not.toContain("secret");
    expect(text(select)).not.toContain("gone");
    expect(labelFor(html, "hr-workers-name")).toBe("New channel name");
    expect(html).toMatch(/id="hr-workers-name"[^>]*value="workers"|value="workers"[^>]*id="hr-workers-name"/);
    expect(buttons(html)).toContain("Create workers channel");
    expect(buttons(html)).toContain("Use this channel");
  });

  it("once set, shows the channel's name with Change", () => {
    const html = render(ID(31));
    expect(text(html)).toContain("#workers");
    expect(buttons(html)).toEqual(["Change"]);
    expect(html).not.toContain('id="hr-workers-pick"');
  });

  it("shows the refusal inline", () => {
    expect(render(null, "A channel with that name already exists.")).toMatch(
      /role="alert"[^>]*>A channel with that name already exists\./,
    );
  });
});

describe("workersChannelErrorText", () => {
  const err = (status: number, code: string) => Object.assign(new Error(code), { status, code });

  it("explains the API's refusals in words", async () => {
    const { ApiRequestError } = await import("@/lib/api");
    expect(workersChannelErrorText(new ApiRequestError(409, "channel_exists", "x"))).toContain(
      "A channel with that name already exists",
    );
    expect(workersChannelErrorText(new ApiRequestError(403, "forbidden", "x"))).toContain(
      "You can't create channels",
    );
    expect(workersChannelErrorText(new ApiRequestError(409, "not_set_up", "x"))).toContain("Set up HR first");
    expect(workersChannelErrorText(new ApiRequestError(400, "not_a_channel", "x"))).toContain(
      "Choose a public channel",
    );
    expect(workersChannelErrorText(err(500, "boom"))).toBeTruthy();
  });
});

describe("ClockFromView", () => {
  it("while not started: Not started, a date field, Start today and the one line", () => {
    const html = renderToStaticMarkup(
      <ClockFromView clockFrom={null} today="2027-01-04" saving={false} error={null} onStart={() => {}} />,
    );
    const t = text(html);
    expect(t).toContain("Count clock entries for pay and notices from");
    expect(t).toContain("Not started");
    expect(t).toContain(
      "Before this date the month is calculated as before: no deductions or notices from the clock.",
    );
    expect(labelFor(html, "hr-clock-from")).toBe("Start counting from");
    expect(html).toMatch(/<input[^>]*type="date"/);
    expect(buttons(html)).toEqual(["Start today"]);
  });

  it("once set, the date and the line, no button", () => {
    const html = renderToStaticMarkup(
      <ClockFromView
        clockFrom="2027-01-04"
        today="2027-02-01"
        saving={false}
        error={null}
        onStart={() => {}}
      />,
    );
    const t = text(html);
    expect(t).toContain("Mon 4 Jan 2027");
    expect(t).not.toContain("Not started");
    expect(t).toContain("Before this date the month is calculated as before");
    expect(buttons(html)).toEqual([]);
  });
});

describe("TimeSettingsView", () => {
  it("renders the Time, Workers channel and clock cards together", () => {
    const html = renderToStaticMarkup(
      <TimeSettingsView
        settings={settings}
        calendars={calendars}
        channels={channels}
        today="2027-01-04"
        time={{ saving: false, error: null, onSave: noop }}
        channel={{ saving: false, error: null, onPick: () => {}, onCreate: () => {} }}
        clock={{ saving: false, error: null, onStart: () => {} }}
      />,
    );
    expect(html).toContain('data-testid="hr-time-settings"');
    expect(html).toContain('data-testid="hr-workers-channel"');
    expect(html).toContain('data-testid="hr-clock-from"');
    expect(text(html)).toContain("Workers channel");
  });
});

// ── Task 2: working weeks, zones and weekly hours (D-22, D-23, PD-16, PD-28) ─────────────────────────────────────────

const group = (p: Partial<HrGroup> = {}): HrGroup => ({
  id: ID(40),
  name: "Spain",
  defaultRouteId: null,
  timePolicy: "deduct",
  currency: "EUR",
  ladder: [],
  archivedAt: null,
  workDays: [1, 2, 3, 4, 5],
  dailyMinutes: 480,
  calendarId: null,
  ...p,
});

describe("GroupForm schedule", () => {
  const render = (g?: HrGroup) =>
    renderToStaticMarkup(
      <GroupForm
        group={g}
        routes={[]}
        calendars={calendars}
        saving={false}
        error={null}
        onSubmit={() => {}}
      />,
    );
  const checked = (html: string, id: string) =>
    new RegExp(`<input[^>]*id="${id}"[^>]*checked=""|<input[^>]*checked=""[^>]*id="${id}"`).test(html);

  it("seven labelled working-day checkboxes, Mon–Fri by default", () => {
    const html = render();
    expect(text(html)).toContain("Working days");
    const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    days.forEach((d, i) => {
      expect(labelFor(html, `hr-group-day-${i + 1}`)).toBe(d);
    });
    expect(days.map((_, i) => checked(html, `hr-group-day-${i + 1}`))).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
      false,
    ]);
    expect(text(html)).toContain("Used to spot missing days and, on 'deduct' groups, to deduct them");
  });

  it("hours per day as hours and minutes, 8 h by default", () => {
    const html = render();
    expect(text(html)).toContain("Hours per day");
    expect(labelFor(html, "hr-group-daily-hours")).toBe("Hours");
    expect(labelFor(html, "hr-group-daily-minutes")).toBe("Minutes");
    expect(html).toMatch(/id="hr-group-daily-hours"[^>]*value="8"|value="8"[^>]*id="hr-group-daily-hours"/);
    expect(html).toMatch(
      /id="hr-group-daily-minutes"[^>]*value="0"|value="0"[^>]*id="hr-group-daily-minutes"/,
    );
  });

  it("a holiday calendar select with None and the live calendars, the group's selected", () => {
    const html = render(group({ calendarId: ID(20), workDays: [1, 2, 3, 4, 5, 6], dailyMinutes: 450 }));
    expect(labelFor(html, "hr-group-calendar")).toBe("Holiday calendar");
    expect(html).toContain(`<option value="${ID(20)}" selected="">Spain</option>`);
    expect(text(html.match(/<select[^>]*id="hr-group-calendar"[\s\S]*?<\/select>/)?.[0] ?? "")).toContain(
      "None",
    );
    expect(checked(html, "hr-group-day-6")).toBe(true);
    expect(html).toMatch(/id="hr-group-daily-hours"[^>]*value="7"|value="7"[^>]*id="hr-group-daily-hours"/);
    expect(html).toMatch(
      /id="hr-group-daily-minutes"[^>]*value="30"|value="30"[^>]*id="hr-group-daily-minutes"/,
    );
  });

  it("scheduleBody sends workDays ascending, dailyMinutes and calendarId; refuses in words", () => {
    expect(scheduleBody({ workDays: [5, 1, 3], hours: "7", minutes: "30", calendarId: ID(20) })).toEqual({
      ok: true,
      body: { workDays: [1, 3, 5], dailyMinutes: 450, calendarId: ID(20) },
    });
    expect(scheduleBody({ workDays: [], hours: "8", minutes: "0", calendarId: null })).toEqual({
      ok: false,
      error: "Pick at least one working day.",
    });
    expect(scheduleBody({ workDays: [1], hours: "0", minutes: "0", calendarId: null })).toEqual({
      ok: false,
      error: "Hours per day must be between 1 minute and 24 hours.",
    });
    expect(scheduleBody({ workDays: [1], hours: "eight", minutes: "0", calendarId: null })).toEqual({
      ok: false,
      error: "Hours per day must be whole hours and minutes, like 8 and 0.",
    });
  });

  it("schedulePatch sends only what changed against the stored group", () => {
    const g = group();
    const same = scheduleBody(scheduleDraftOf(g));
    expect(same.ok && schedulePatch(g, same.body)).toEqual({});
    const changed = scheduleBody({ ...scheduleDraftOf(g), workDays: [1, 2, 3, 4], calendarId: ID(21) });
    expect(changed.ok && schedulePatch(g, changed.body)).toEqual({
      workDays: [1, 2, 3, 4],
      calendarId: ID(21),
    });
  });
});

describe("PersonForm time zone", () => {
  it("offers the organization's zone by default, named", () => {
    const html = renderToStaticMarkup(
      <PersonForm
        members={[]}
        groups={[]}
        routes={[]}
        orgTimeZone="Europe/Madrid"
        saving={false}
        error={null}
        onSubmit={() => {}}
      />,
    );
    expect(labelFor(html, "hr-person-zone")).toBe("Time zone");
    expect(html).toContain('<option value="" selected="">Same as the organization (Europe/Madrid)</option>');
    expect(text(html)).toContain("morning check");
  });

  it("personRequest sends timeZone only when one is chosen", () => {
    const base = { ...emptyPersonDraft(), displayName: "Dana Placeholder" };
    const plain = personRequest(base);
    expect(plain.ok && "timeZone" in plain.person).toBe(false);
    const zoned = personRequest({ ...base, timeZone: "America/Bogota" });
    expect(zoned.ok && zoned.person.timeZone).toBe("America/Bogota");
  });
});

describe("Terms weekly hours", () => {
  const draft = emptyTermsDraft({ effectiveFrom: "2027-01-01", amount: "1000" });

  it("Add change has an optional, labelled Weekly hours field that says what it affects", () => {
    const html = renderToStaticMarkup(
      <AddChangeForm
        routes={[]}
        today="2026-12-07"
        initialCurrency="EUR"
        saving={false}
        error={null}
        onSubmit={() => {}}
      />,
    );
    expect(labelFor(html, "hr-terms-weekly")).toBe("Weekly hours (if different from the group)");
    expect(text(html)).toContain("Spread over the group's working days");
  });

  it("termsBody: empty sends nothing for the field; hours become minutes; a non-number is refused", () => {
    const empty = termsBody(draft);
    expect(empty.ok && "weeklyMinutes" in empty.body).toBe(false);
    const set = termsBody({ ...draft, weeklyHours: "37,5" });
    expect(set.ok && set.body.weeklyMinutes).toBe(2250);
    expect(termsBody({ ...draft, weeklyHours: "lots" })).toEqual({
      ok: false,
      error: "Weekly hours must be a number of hours, like 37.5.",
    });
  });
});

// ── Task 3: holidays with paste, time-off policies with Not set (D-29, D-30, D-41, D-44, PD-13) ──────────────────────

const holidays = [
  { id: ID(60), calendarId: ID(20), date: "2027-01-06", name: "Epiphany" },
  { id: ID(61), calendarId: ID(20), date: "2027-03-19", name: "Saint Joseph" },
];

describe("CalendarsCardView", () => {
  const render = (p: Partial<Parameters<typeof CalendarsCardView>[0]> = {}) =>
    renderToStaticMarkup(
      <CalendarsCardView
        calendars={calendars}
        selectedId={ID(20)}
        holidays={holidays}
        thisYear={2027}
        busy={false}
        error={null}
        pasteResult={null}
        onSelect={() => {}}
        onAddCalendar={() => {}}
        onAdd={() => {}}
        onPaste={() => {}}
        onRemove={() => {}}
        {...p}
      />,
    );

  it("lists live calendars with their holiday count, the selected one pressed", () => {
    const html = render();
    const t = text(html);
    expect(t).toContain("Spain · 12 holidays");
    expect(t).toContain("LatAm · 0 holidays");
    expect(t).not.toContain("Old");
    expect(html).toMatch(/aria-pressed="true"[^>]*>[\s\S]*?Spain/);
  });

  it("lists the selected calendar's holidays with Remove", () => {
    const html = render();
    expect(text(html)).toContain("Wed 6 Jan 2027 · Epiphany");
    expect(text(html)).toContain("Fri 19 Mar 2027 · Saint Joseph");
    expect(buttons(html)).toContain("Remove Epiphany on Wed 6 Jan 2027");
  });

  it("adds one holiday with a date and a name, one primary Add holiday", () => {
    const html = render();
    expect(labelFor(html, "hr-holiday-date")).toBe("Date");
    expect(labelFor(html, "hr-holiday-name")).toBe("Name");
    expect(buttons(html)).toContain("Add holiday");
    expect(html.match(/data-variant="default"|data-primary="true"/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  it("pastes a list with the format hint and per-line feedback", () => {
    const html = render({ pasteResult: { added: 12, skipped: 1, errors: [{ line: 4, reason: "date" }] } });
    expect(labelFor(html, "hr-holiday-paste")).toBe("Paste holidays");
    expect(html).toMatch(/<textarea[^>]*id="hr-holiday-paste"/);
    expect(text(html)).toContain("One per line: 2027-01-06 Epiphany or 06/01/2027 Epiphany");
    expect(text(html)).toContain("Added 12, skipped 1 (already there), 1 line not understood: line 4");
    expect(buttons(html)).toContain("Add pasted holidays");
  });

  it("offers a new calendar, and says when there is none", () => {
    const html = render({ calendars: [], selectedId: null, holidays: undefined });
    expect(text(html)).toContain("No holiday calendars yet");
    expect(labelFor(html, "hr-calendar-name")).toBe("New calendar");
    expect(buttons(html)).toContain("Add calendar");
  });
});

describe("pasteResultText", () => {
  it("says what was added, skipped and refused, line by line", () => {
    expect(pasteResultText({ added: 3, skipped: 0, errors: [] })).toBe("Added 3.");
    expect(
      pasteResultText({
        added: 1,
        skipped: 2,
        errors: [
          { line: 4, reason: "date" },
          { line: 7, reason: "date" },
          { line: 9, reason: "duplicate" },
        ],
      }),
    ).toBe(
      "Added 1, skipped 2 (already there), 2 lines not understood: lines 4, 7, 1 repeated date: line 9.",
    );
    expect(pasteResultText({ added: 0, skipped: 0, errors: [{ line: 101, reason: "too_many" }] })).toBe(
      "Nothing added: paste at most 100 lines at a time.",
    );
  });
});

const types = [
  { key: "vacation", label: "Vacation", paid: "terms" as const, builtIn: true, archivedAt: null },
  { key: "unpaid", label: "Unpaid leave", paid: false, builtIn: true, archivedAt: null },
  { key: "training", label: "Training", paid: true, builtIn: false, archivedAt: null },
  { key: "old_type", label: "Old type", paid: true, builtIn: false, archivedAt: "2026-01-01T00:00:00.000Z" },
];
const policy = (p: Partial<HrAbsencePolicy>): HrAbsencePolicy => ({
  id: ID(70),
  typeKey: "vacation",
  groupId: null,
  daysPerYearHalves: null,
  accrual: "upfront",
  carryOverCapHalves: null,
  yearStartMonth: 1,
  reducesMonthly: true,
  ...p,
});
const policies = [
  policy({}),
  policy({ id: ID(71), groupId: ID(40), daysPerYearHalves: 44, carryOverCapHalves: 10 }),
  policy({ id: ID(72), typeKey: "unpaid", accrual: "monthly" }),
];
const groups = [group(), group({ id: ID(41), name: "LatAm" })];

describe("AbsencePoliciesCardView", () => {
  const render = (p: Partial<Parameters<typeof AbsencePoliciesCardView>[0]> = {}) =>
    renderToStaticMarkup(
      <AbsencePoliciesCardView
        types={types}
        groups={groups}
        policies={policies}
        saving={false}
        error={null}
        onSave={() => {}}
        typeSaving={false}
        typeError={null}
        onAddType={() => {}}
        {...p}
      />,
    );

  it("one row per live type × Whole organization and each group", () => {
    const html = render();
    const t = text(html);
    expect(t).toContain("Vacation");
    expect(t).toContain("Unpaid leave");
    expect(t).toContain("Training");
    expect(t).not.toContain("Old type");
    expect(t).toContain("Whole organization");
    expect(html.match(/data-testid="hr-policy-row"/g)).toHaveLength(9);
  });

  it("Not set is a warning badge that says what people see", () => {
    const html = render();
    expect(text(html)).toContain("Not set — people see 'Not set' and the HR agent asks you");
    expect(html).toMatch(/data-testid="hr-policy-not-set"/);
  });

  it("a set policy reads in words; a group without its own follows the organization", () => {
    const t = text(render());
    expect(t).toContain(
      "22 days a year · given all at once · carry over up to 5 days · year starts in January",
    );
    expect(t).toContain("Same as the whole organization");
  });

  it("editing shows days, how they are given, carry-over, the year start and, for unpaid leave, monthly pay", () => {
    const html = render({ initialEdit: { typeKey: "unpaid", groupId: null } });
    expect(labelFor(html, "hr-policy-days")).toBe("Days a year");
    expect(labelFor(html, "hr-policy-accrual")).toBe("Given");
    expect(text(html)).toContain("All at once");
    expect(text(html)).toContain("Month by month");
    expect(labelFor(html, "hr-policy-carry")).toBe("Carry over up to (days)");
    expect(labelFor(html, "hr-policy-year-start")).toBe("Year starts in");
    expect(labelFor(html, "hr-policy-reduces")).toContain("Reduces monthly pay");
    const vacation = render({ initialEdit: { typeKey: "vacation", groupId: null } });
    expect(vacation).not.toContain('id="hr-policy-reduces"');
  });

  it("adds an organization type with a label and paid yes/no", () => {
    const html = render();
    expect(labelFor(html, "hr-type-label")).toBe("New type");
    expect(labelFor(html, "hr-type-paid")).toBe("Paid");
    expect(buttons(html)).toContain("Add a type");
  });
});

describe("policyPut", () => {
  const vacationOrg = policy({});

  it("sends days as halves, empty days as Not set, empty carry-over as no cap", () => {
    const d = policyDraftOf(vacationOrg);
    expect(policyPut("vacation", null, { ...d, days: "22.5", carry: "" })).toEqual({
      ok: true,
      body: {
        typeKey: "vacation",
        groupId: null,
        daysPerYearHalves: 45,
        accrual: "upfront",
        carryOverCapHalves: null,
        yearStartMonth: 1,
        reducesMonthly: true,
      },
    });
    const unset = policyPut("vacation", ID(40), { ...d, days: "", carry: "5" });
    expect(unset.ok && unset.body).toMatchObject({
      groupId: ID(40),
      daysPerYearHalves: null,
      carryOverCapHalves: 10,
    });
  });

  it("refuses what isn't whole or half days, in words", () => {
    const d = policyDraftOf(vacationOrg);
    expect(policyPut("vacation", null, { ...d, days: "22.3" })).toEqual({
      ok: false,
      error: "Days a year must be whole or half days, like 22 or 22.5.",
    });
    expect(policyPut("vacation", null, { ...d, days: "22", carry: "x" })).toEqual({
      ok: false,
      error: "Carry over must be whole or half days, like 5, or empty for no limit.",
    });
  });
});

describe("newTypeKey", () => {
  it("derives a free key from the label", () => {
    expect(newTypeKey("Parental leave", [])).toBe("parental_leave");
    expect(newTypeKey("Vacation", ["vacation"])).toBe("vacation_2");
    expect(newTypeKey("2024", [])).toBe("t_2024");
  });
});

describe("managers only", () => {
  const asMember = (node: ReactNode) => {
    const qc = new QueryClient();
    qc.setQueryData(hrKeys.access, {
      setUp: true,
      manager: false,
      operator: false,
      hasRecord: true,
      agentId: ID(1),
      canManageManagers: false,
    });
    return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
  };

  it("members see none of the time, holiday or policy cards", () => {
    expect(asMember(<TimeSettings />)).toBe("");
    expect(asMember(<CalendarsCard />)).toBe("");
    expect(asMember(<AbsencePoliciesCard />)).toBe("");
  });
});
