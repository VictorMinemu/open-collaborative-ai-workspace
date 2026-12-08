import type { HrCalendar, HrSettings } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ClockFromView,
  TimeCardView,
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
