import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AUTOMATION_LIMITS, type Automation, type AutomationRun, AutomationRunReason } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@/lib/api";
import {
  automationErrorText,
  automationKeys,
  baseVersionAfter,
  cronToSchedule,
  defaultSchedule,
  expectedTurnsPerDay,
  INTERVAL_MINUTES,
  intervalOptions,
  nextRelative,
  rowOpenTarget,
  runOpenHref,
  runReasonSentence,
  runsPerDayOfSchedule,
  runsPerDayPrefill,
  SCHEDULE_PRESETS,
  type ScheduleValue,
  scheduleSummary,
  scheduleToCron,
  yourTimeSuffix,
} from "@/lib/automation-queries";
import { ActionStep } from "./action-step";
import {
  AutomationEditorSheet,
  blank,
  createRequestOf,
  DailyLimitWarning,
  dmDeliveryForSave,
  dmDeliveryOf,
  editorSectionsOf,
  newFormStart,
  prefillValues,
  triggerOf,
  withBotKind,
} from "./automation-editor-sheet";
import { AutomationListRows, splitEnded } from "./automations-list";
import { EndsOnField, endsOnError, lastRunDay } from "./ends-on-field";
import { defaultOnce, OnceFields, onceError, onceErrors } from "./once-fields";
import { RunHistory } from "./run-history";
import { NextRuns } from "./schedule-builder";
import { conversationOptionLabel, EMPTY_TARGET, TargetPicker } from "./target-picker";
import { TriggerStep } from "./trigger-step";
import { WhenKind } from "./when-kind";

/**
 * The editor sheet renders in place in node (no portal), honouring `open`; only 07.26-09's prefill cases render it.
 */
vi.mock("@/components/ui/sheet", () => {
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? children : null),
    SheetContent: ({ children, ...rest }: { children?: ReactNode; "data-testid"?: string }) => (
      <div data-testid={rest["data-testid"]}>{children}</div>
    ),
    SheetTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    SheetDescription: Box,
    SheetClose: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  };
});

/**
 * The automations UI (07.6-15, AUTO-01, D-07, UI-SPEC Surface 2): the editor's presets ↔ cron, the words of schedules,
 * the next runs the API previews across DST in Madrid and Sydney, targets and their reasons, refusals in words, and the
 * run history's lines. Static markup in node; the browser flows are in e2e/tests/automations.spec.ts.
 */

const ID = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e5f";
const CONV = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e60";
const ME = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e61";

const sched = (patch: Partial<ScheduleValue>): ScheduleValue => ({
  ...defaultSchedule("Europe/Madrid"),
  ...patch,
});

function render(node: ReactNode, seed?: (qc: QueryClient) => void): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["me"], { user: { id: ME, name: "Víctor Ruiz" }, organization: { id: ID } });
  seed?.(qc);
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

/** Visible text of the markup (tags removed, entities decoded for the few we use). */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

describe("the editor's base version after its own Pause / Resume (07.6 review C ME-04)", () => {
  it("advances when the form was loaded from the version the action changed, never over a version saved meanwhile", () => {
    // Loaded at 4, Resume answers 5: a later save sends 5 (no false 409, no lost edits).
    expect(baseVersionAfter(4, 4, 5)).toBe(5);
    // Loaded at 3 while the server was at 4 (changed meanwhile): the base stays, so the save is still a real 409.
    expect(baseVersionAfter(3, 4, 5)).toBe(3);
    // Nothing loaded yet: nothing to advance.
    expect(baseVersionAfter(null, 4, 5)).toBeNull();
  });
});

describe("where a row opens (07.6 review C LO-03)", () => {
  const ME = "01a11635-d6e7-7c87-9f17-0000000000a1";
  const LENA = "01a11635-d6e7-7c87-9f17-0000000000a2";
  const row = (actionKind: "agent_turn" | "digest", runAs: string) => ({
    id: "01a11635-d6e7-7c87-9f17-0000000000c1",
    actionKind,
    runAs: { id: runAs },
  });
  it("my digest opens my Settings › Digest; Lena's digest opens its runs, never my own settings", () => {
    expect(rowOpenTarget(row("digest", ME), ME)).toEqual({ kind: "digest_settings" });
    expect(rowOpenTarget(row("digest", LENA), ME)).toEqual({
      kind: "editor",
      id: "01a11635-d6e7-7c87-9f17-0000000000c1",
      tab: "runs",
    });
    expect(rowOpenTarget(row("agent_turn", LENA), ME)).toEqual({
      kind: "editor",
      id: "01a11635-d6e7-7c87-9f17-0000000000c1",
    });
  });
});

describe("schedule presets ↔ cron (UI-SPEC Surface 2)", () => {
  it("every preset makes its cron", () => {
    expect(scheduleToCron(sched({ preset: "hourly", minute: "15" }))).toBe("15 * * * *");
    expect(scheduleToCron(sched({ preset: "hourly", minute: "00" }))).toBe("0 * * * *");
    expect(scheduleToCron(sched({ preset: "daily", time: "08:30" }))).toBe("30 8 * * *");
    expect(scheduleToCron(sched({ preset: "weekdays", time: "09:00" }))).toBe("0 9 * * 1-5");
    expect(scheduleToCron(sched({ preset: "weekly", time: "17:00", days: [5] }))).toBe("0 17 * * 5");
    expect(scheduleToCron(sched({ preset: "weekly", time: "09:00", days: [4, 1, 4] }))).toBe("0 9 * * 1,4");
    expect(scheduleToCron(sched({ preset: "weekly", time: "12:00", days: [0, 6] }))).toBe("0 12 * * 0,6");
    expect(scheduleToCron(sched({ preset: "monthly", time: "18:00", monthDay: "3" }))).toBe("0 18 3 * *");
    expect(scheduleToCron(sched({ preset: "monthly", time: "23:45", monthDay: "L" }))).toBe("45 23 L * *");
    expect(scheduleToCron(sched({ preset: "custom", cron: " */30 9-17 * * 1-5 " }))).toBe(
      "*/30 9-17 * * 1-5",
    );
  });

  it("a missing day or time makes no cron (the editor says which)", () => {
    expect(scheduleToCron(sched({ preset: "weekly", days: [] }))).toBe(null);
    expect(scheduleToCron(sched({ preset: "daily", time: "" }))).toBe(null);
    expect(scheduleToCron(sched({ preset: "custom", cron: "  " }))).toBe(null);
  });

  it("every preset's cron opens as that preset again", () => {
    const cases: Array<[string, Partial<ScheduleValue>]> = [
      ["15 * * * *", { preset: "hourly", minute: "15" }],
      ["30 8 * * *", { preset: "daily", time: "08:30" }],
      ["0 9 * * 1-5", { preset: "weekdays", time: "09:00" }],
      ["0 17 * * 5", { preset: "weekly", time: "17:00", days: [5] }],
      ["0 9 * * 1,4", { preset: "weekly", time: "09:00", days: [1, 4] }],
      ["0 0 * * 7", { preset: "weekly", time: "00:00", days: [0] }],
      ["0 18 3 * *", { preset: "monthly", time: "18:00", monthDay: "3" }],
      ["45 23 L * *", { preset: "monthly", time: "23:45", monthDay: "L" }],
    ];
    for (const [cron, expected] of cases) {
      const v = cronToSchedule(cron, "Europe/Madrid");
      expect(v, cron).toMatchObject({ ...expected, timeZone: "Europe/Madrid" });
      if (cron !== "0 0 * * 7") expect(scheduleToCron(v), cron).toBe(cron);
    }
  });

  it("a cron no preset makes (a bot's proposal may carry one) opens as Custom with that cron", () => {
    for (const cron of [
      "*/20 * * * *",
      "7 * * * *",
      "0 9 29 * *",
      "0 9 * 1 *",
      "0 9-17 * * 1-5",
      "nonsense",
    ]) {
      const v = cronToSchedule(cron, "UTC");
      expect(v.preset, cron).toBe("custom");
      expect(v.cron, cron).toBe(cron);
      expect(scheduleToCron(v), cron).toBe(cron);
    }
  });

  it("a new automation starts every week on Friday at 17:00 in the browser's zone", () => {
    const v = defaultSchedule("Europe/Madrid");
    expect(scheduleToCron(v)).toBe("0 17 * * 5");
    expect(v.timeZone).toBe("Europe/Madrid");
  });
});

describe("every few minutes (07.17, D-01, PD-04, PD-19)", () => {
  it("the preset list starts with Every few minutes; the intervals are 5, 10, 15 and 30", () => {
    expect(SCHEDULE_PRESETS[0]).toEqual({ value: "every_minutes", label: "Every few minutes" });
    expect(SCHEDULE_PRESETS.map((p) => p.value)).toEqual([
      "every_minutes",
      "hourly",
      "daily",
      "weekdays",
      "weekly",
      "monthly",
      "custom",
    ]);
    expect([...INTERVAL_MINUTES]).toEqual([5, 10, 15, 30]);
  });

  it("every N minutes makes */N and a stored */N opens as that preset; */7 and */20 stay Custom", () => {
    expect(scheduleToCron(sched({ preset: "every_minutes", everyMinutes: 10 }))).toBe("*/10 * * * *");
    for (const n of INTERVAL_MINUTES) {
      const v = cronToSchedule(`*/${n} * * * *`, "Europe/Madrid");
      expect(v, String(n)).toMatchObject({
        preset: "every_minutes",
        everyMinutes: n,
        timeZone: "Europe/Madrid",
      });
      expect(scheduleToCron(v)).toBe(`*/${n} * * * *`);
    }
    for (const cron of ["*/7 * * * *", "*/20 * * * *", "*/10 9-17 * * *", "*/10 * * * 1-5"]) {
      expect(cronToSchedule(cron, "UTC").preset, cron).toBe("custom");
    }
    // A new automation keeps its weekly default; 10 minutes is the interval the preset starts with.
    expect(defaultSchedule("UTC")).toMatchObject({ preset: "weekly", everyMinutes: 10 });
  });

  it("intervals below the workspace minimum are disabled and say why", () => {
    expect(intervalOptions(10)).toEqual([
      { value: 5, label: "Every 5 minutes · Below your workspace's minimum (10 min)", disabled: true },
      { value: 10, label: "Every 10 minutes", disabled: false },
      { value: 15, label: "Every 15 minutes", disabled: false },
      { value: 30, label: "Every 30 minutes", disabled: false },
    ]);
    expect(intervalOptions(undefined).filter((o) => o.disabled)).toEqual([]);
  });

  it("the schedule builder shows the interval select for Every few minutes, and no time field", () => {
    const html = render(
      <TriggerStep
        form={{
          triggerKind: "schedule",
          schedule: sched({ preset: "every_minutes", everyMinutes: 10 }),
          setTriggerKind: () => undefined,
          setSchedule: () => undefined,
          scheduleErrors: {},
          preview: { state: "idle" },
          disabled: false,
          minMinutes: 10,
        }}
        canWebhook
        lastSave={null}
        mode="new"
      />,
    );
    expect(html).toContain('data-testid="schedule-interval"');
    expect(text(/data-testid="schedule-interval"[\s\S]*?<\/button>/.exec(html)?.[0] ?? "")).toContain(
      "Every 10 minutes",
    );
    expect(html).not.toContain('data-testid="schedule-time"');
  });

  it("runs a day of each schedule; picking an interval pre-fills min(cap, floor(1440 / N)), never otherwise", () => {
    expect(runsPerDayOfSchedule(sched({ preset: "every_minutes", everyMinutes: 10 }))).toBe(144);
    expect(runsPerDayOfSchedule(sched({ preset: "every_minutes", everyMinutes: 5 }))).toBe(288);
    expect(runsPerDayOfSchedule(sched({ preset: "hourly" }))).toBe(24);
    for (const preset of ["daily", "weekdays", "weekly", "monthly"] as const) {
      expect(runsPerDayOfSchedule(sched({ preset })), preset).toBe(1);
    }
    expect(runsPerDayOfSchedule(sched({ preset: "custom", cron: "*/7 * * * *" }))).toBeNull();

    const weekly = sched({ preset: "weekly" });
    const ten = sched({ preset: "every_minutes", everyMinutes: 10 });
    expect(runsPerDayPrefill(weekly, ten, 288)).toBe(144);
    expect(runsPerDayPrefill(weekly, ten, 96)).toBe(96);
    expect(runsPerDayPrefill(ten, { ...ten, everyMinutes: 30 }, 288)).toBe(48);
    // Same interval (the zone changed), or a preset that is not an interval: the stored runs a day stay.
    expect(runsPerDayPrefill(ten, { ...ten, timeZone: "UTC" }, 288)).toBeNull();
    expect(runsPerDayPrefill(ten, weekly, 288)).toBeNull();
  });

  it("the frequency message reads the workspace's minimum, with 5 minutes as the only fallback", () => {
    expect(AUTOMATION_LIMITS.minScheduleMinutesDefault).toBe(5);
    const msg = (minMinutes?: number) =>
      text(
        render(
          <NextRuns
            preview={{ state: "error", code: "schedule_too_frequent" }}
            timeZone="UTC"
            {...(minMinutes !== undefined ? { minMinutes } : {})}
          />,
        ),
      );
    expect(msg()).toContain("Runs can be at most every 5 minutes in this workspace.");
    expect(msg(20)).toContain("Runs can be at most every 20 minutes in this workspace.");
    const ctx = { bot: "Scout", conversation: "#sales" };
    expect(automationErrorText(new ApiRequestError(400, "schedule_too_frequent", "x"), ctx)).toBe(
      "Runs can be at most every 5 minutes in this workspace.",
    );
  });
});

describe("the bot's daily limit before saving (07.17, D-11, PD-19)", () => {
  const ten = sched({ preset: "every_minutes", everyMinutes: 10 });

  it("expected turns a day: the schedule's runs within runs a day, plus the fan-out", () => {
    expect(expectedTurnsPerDay({ schedule: ten, maxRunsPerDay: 144, fanOutPerDay: 0 })).toBe(144);
    expect(expectedTurnsPerDay({ schedule: ten, maxRunsPerDay: 96, fanOutPerDay: 0 })).toBe(96);
    expect(
      expectedTurnsPerDay({ schedule: sched({ preset: "weekly" }), maxRunsPerDay: 24, fanOutPerDay: 0 }),
    ).toBe(1);
    const custom = sched({ preset: "custom", cron: "*/7 * * * *" });
    expect(expectedTurnsPerDay({ schedule: custom, maxRunsPerDay: 50, fanOutPerDay: 0 })).toBe(50);
    expect(expectedTurnsPerDay({ schedule: ten, maxRunsPerDay: 144, fanOutPerDay: 100 })).toBe(244);
    // A webhook or mail trigger has no schedule: runs a day is the bound.
    expect(expectedTurnsPerDay({ schedule: null, maxRunsPerDay: 30, fanOutPerDay: 0 })).toBe(30);
  });

  it("over the bot's limit: an amber status callout naming the bot, its limit and the expected turns", () => {
    const html = render(<DailyLimitWarning botName="Scout" dailyLimit={100} expected={144} />);
    expect(html).toContain('data-testid="automation-daily-limit-warning"');
    expect(html).toContain('role="status"');
    expect(html).toMatch(/dark:text-amber-/);
    expect(text(html)).toBe(
      "Scout can take 100 turns a day. This automation can use up to 144. Raise the bot's daily limit in its sheet, or runs stop when it is reached.",
    );
  });

  it("within the limit, or a bot with no limit: no callout", () => {
    expect(render(<DailyLimitWarning botName="Scout" dailyLimit={200} expected={144} />)).toBe("");
    expect(render(<DailyLimitWarning botName="Scout" dailyLimit={144} expected={144} />)).toBe("");
    expect(render(<DailyLimitWarning botName="Scout" dailyLimit={null} expected={144} />)).toBe("");
    expect(render(<DailyLimitWarning botName="Scout" dailyLimit={undefined} expected={144} />)).toBe("");
    expect(render(<DailyLimitWarning botName="Scout" dailyLimit={100} expected={null} />)).toBe("");
  });
});

describe("scheduleSummary (UI-SPEC § Copy › Trigger summaries)", () => {
  it("words every preset as the list, the card and the editor show it", () => {
    expect(scheduleSummary("15 * * * *")).toBe("Every hour at :15");
    expect(scheduleSummary("30 8 * * *")).toBe("Every day at 8:30 AM");
    expect(scheduleSummary("0 9 * * 1-5")).toBe("Weekdays at 9:00 AM");
    expect(scheduleSummary("0 17 * * 5")).toBe("Fridays at 5:00 PM");
    expect(scheduleSummary("0 9 * * 1,4")).toBe("Mondays and Thursdays at 9:00 AM");
    expect(scheduleSummary("0 18 3 * *")).toBe("Monthly on day 3 at 6:00 PM");
    expect(scheduleSummary("45 23 L * *")).toBe("Monthly on the last day at 11:45 PM");
    expect(scheduleSummary("*/7 * * * *")).toBe("Custom schedule (*/7 * * * *)");
  });
});

describe("NextRuns: the API preview in the automation's zone (DST, R13)", () => {
  const runs = (next: string[], timeZone: string, browserZone: string) =>
    text(render(<NextRuns preview={{ state: "ok", next }} timeZone={timeZone} browserZone={browserZone} />));

  it("Europe/Madrid across 2026-03-29: 02:30 does not exist that day, so the run is at 03:30", () => {
    const html = runs(
      ["2026-03-28T01:30:00.000Z", "2026-03-29T01:30:00.000Z", "2026-03-30T00:30:00.000Z"],
      "Europe/Madrid",
      "Europe/Madrid",
    );
    expect(html).toContain("Sat, Mar 28, 2:30 AM");
    expect(html).toContain("Sun, Mar 29, 3:30 AM");
    expect(html).toContain("Mon, Mar 30, 2:30 AM");
    expect(html).not.toContain("your time");
  });

  it("Europe/Madrid across 2026-10-25: Fridays at 5:00 PM keep their wall time when the offset changes", () => {
    const html = runs(
      ["2026-10-23T15:00:00.000Z", "2026-10-30T16:00:00.000Z", "2026-11-06T16:00:00.000Z"],
      "Europe/Madrid",
      "Europe/Madrid",
    );
    expect(html).toContain("Fri, Oct 23, 5:00 PM");
    expect(html).toContain("Fri, Oct 30, 5:00 PM");
    expect(html).toContain("Fri, Nov 6, 5:00 PM");
  });

  it("Australia/Sydney (DST ends 2026-04-05) seen from Madrid and New York adds the browser's time", () => {
    const next = ["2026-04-02T22:00:00.000Z", "2026-04-05T23:00:00.000Z", "2026-04-06T23:00:00.000Z"];
    // 09:00 in Sydney: +11 before 2026-04-05, +10 after; Madrid is on the same day, New York on the day before.
    const madrid = runs(next, "Australia/Sydney", "Europe/Madrid");
    expect(madrid).toContain("Fri, Apr 3, 9:00 AM (12:00 AM your time)");
    expect(madrid).toContain("Mon, Apr 6, 9:00 AM (1:00 AM your time)");
    expect(madrid).toContain("Tue, Apr 7, 9:00 AM (1:00 AM your time)");
    const newYork = runs(next, "Australia/Sydney", "America/New_York");
    expect(newYork).toContain("Fri, Apr 3, 9:00 AM (Thu, 6:00 PM your time)");
    expect(newYork).toContain("Mon, Apr 6, 9:00 AM (Sun, 7:00 PM your time)");
  });

  it("the browser's time is the wall time when the day is the same, with the weekday when it is not", () => {
    expect(yourTimeSuffix("2026-10-23T15:00:00.000Z", "Europe/Madrid", "Europe/London")).toBe(
      " (4:00 PM your time)",
    );
    expect(yourTimeSuffix("2026-10-23T15:00:00.000Z", "Europe/Madrid", "Europe/Madrid")).toBe("");
    expect(yourTimeSuffix("2026-10-23T23:30:00.000Z", "Europe/Madrid", "America/New_York")).toBe(
      " (Fri, 7:30 PM your time)",
    );
  });

  it("loading shows three skeleton chips; a refused schedule shows its sentence", () => {
    const loading = render(<NextRuns preview={{ state: "loading" }} timeZone="UTC" />);
    expect(loading.match(/data-slot="skeleton"/g) ?? []).toHaveLength(3);
    const often = text(
      render(
        <NextRuns
          preview={{ state: "error", code: "schedule_too_frequent", minMinutes: 5 }}
          timeZone="UTC"
          minMinutes={10}
        />,
      ),
    );
    // The preview's own answer wins over the options' minimum.
    expect(often).toContain("Runs can be at most every 5 minutes in this workspace.");
    const invalid = text(
      render(<NextRuns preview={{ state: "error", code: "invalid_cron" }} timeZone="UTC" />),
    );
    expect(invalid).toContain("That schedule isn't valid");
  });

  it("the list's next run: minutes, hours, a weekday within the week, a date later", () => {
    const now = Date.parse("2026-10-20T10:00:00.000Z");
    expect(nextRelative("2026-10-20T10:12:00.000Z", "Europe/Madrid", now)).toBe("in 12 min");
    expect(nextRelative("2026-10-20T13:00:00.000Z", "Europe/Madrid", now)).toBe("in 3 h");
    expect(nextRelative("2026-10-23T15:00:00.000Z", "Europe/Madrid", now)).toBe("Fri");
    expect(nextRelative("2026-11-23T15:00:00.000Z", "Europe/Madrid", now)).toBe("Nov 23");
  });
});

describe("targets (D-07, R2): disabled options keep their reason in their text", () => {
  const conv = (
    disabledReason: "agent_not_member" | "target_not_postable" | null,
    layout: "text" | "board" = "text",
  ) => ({
    conversationId: CONV,
    name: layout === "board" ? "orders" : "sales",
    layout,
    disabledReason,
    columns: [],
  });

  it("names the channel, and why the bot or the person cannot use it", () => {
    expect(conversationOptionLabel(conv(null), "Scout")).toBe("#sales");
    expect(conversationOptionLabel(conv("agent_not_member"), "Scout")).toBe("#sales · Scout isn't a member");
    expect(conversationOptionLabel(conv("target_not_postable"), "Scout")).toBe(
      "#sales · you can't post here",
    );
    expect(conversationOptionLabel(conv(null, "board"), "Scout")).toBe("orders");
  });

  it("a personal agent delivers only to its chats: Channel and Board are disabled and say why", () => {
    const html = render(
      <TargetPicker
        agent={{ id: ID, displayName: "Nova", personal: true }}
        value={{ ...EMPTY_TARGET, kind: "channel" }}
        onChange={() => undefined}
        errors={{}}
      />,
    );
    for (const kind of ["channel", "board"]) {
      const card = new RegExp(`data-testid="target-kind-${kind}"[\\s\\S]*?</label>`).exec(html)?.[0] ?? "";
      expect(card, kind).toContain("disabled");
      expect(text(card), kind).toContain("Personal agents deliver only to their chats.");
    }
    const dm = /<label[^>]*data-testid="target-kind-dm"[\s\S]*?<\/label>/.exec(html)?.[0] ?? "";
    expect(dm).not.toMatch(/<input[^>]*disabled/);
    expect(text(dm)).toBe("Agent chats");
    expect(text(html)).not.toContain("Direct message");
  });

  it("a team bot keeps Direct message and its note, with no delivery choice", () => {
    const html = render(
      <TargetPicker
        agent={{ id: ID, displayName: "Scout", personal: false }}
        value={{ ...EMPTY_TARGET, kind: "dm" }}
        onChange={() => undefined}
        errors={{}}
        automationName="Morning summary"
        dmDelivery="new_chat"
        onDmDeliveryChange={() => undefined}
      />,
    );
    const dm = /<label[^>]*data-testid="target-kind-dm"[\s\S]*?<\/label>/.exec(html)?.[0] ?? "";
    expect(text(dm)).toBe("Direct message");
    expect(html).not.toContain("target-dm-delivery");
    expect(html).toContain('data-testid="target-dm"');
    expect(text(html)).toContain("Delivered in your direct messages with Scout.");
  });

  it("a team bot offers all three", () => {
    const html = render(
      <TargetPicker
        agent={{ id: ID, displayName: "Scout", personal: false }}
        value={{ ...EMPTY_TARGET, kind: "channel" }}
        onChange={() => undefined}
        errors={{}}
      />,
    );
    expect(html.match(/<input[^>]*type="radio"[^>]*disabled/g) ?? []).toHaveLength(0);
    expect(text(html)).toContain("Each run starts a thread; Scout answers in it.");
  });
});

describe("where a personal agent's runs go (07.23 D-03, D-15, R12, UI-SPEC § 9.5)", () => {
  const picker = (props: { dmDelivery: "new_chat" | "same"; automationName?: string; disabled?: boolean }) =>
    render(
      <TargetPicker
        agent={{ id: ID, displayName: "Nova", personal: true }}
        value={{ ...EMPTY_TARGET, kind: "dm" }}
        onChange={() => undefined}
        errors={{}}
        automationName={props.automationName ?? ""}
        dmDelivery={props.dmDelivery}
        onDmDeliveryChange={() => undefined}
        disabled={props.disabled}
      />,
    );
  const group = (html: string) =>
    /<fieldset[^>]*data-testid="target-dm-delivery"[\s\S]*?<\/fieldset>/.exec(html)?.[0] ?? "";
  const option = (html: string, value: string) =>
    new RegExp(`<label[^>]*data-value="${value}"[\\s\\S]*?</label>`).exec(group(html))?.[0] ?? "";

  it("the Agent chats card replaces the DM note with two native radio cards, A new chat each run first and checked", () => {
    const html = picker({ dmDelivery: "new_chat", automationName: "Morning summary" });
    expect(html).not.toContain('data-testid="target-dm"');
    const g = group(html);
    // A native radio group: one fieldset with its legend, radios sharing one name.
    expect(g).toContain("<legend");
    expect(new Set([...g.matchAll(/name="([^"]+)"/g)].map((m) => m[1])).size).toBe(1);
    expect(text(g)).toMatch(/^Where each run goes A new chat each run/);
    expect([...g.matchAll(/data-value="([a-z_]+)"/g)].map((m) => m[1])).toEqual(["new_chat", "same"]);
    const fresh = option(html, "new_chat");
    const same = option(html, "same");
    for (const card of [fresh, same]) {
      expect(card).toContain("max-md:min-h-11");
      expect(card).toMatch(/<input[^>]*type="radio"/);
    }
    expect(fresh).toMatch(/<input[^>]*checked/);
    expect(fresh).toContain("border-primary/50");
    expect(same).not.toMatch(/<input[^>]*checked/);
    expect(text(fresh)).toBe(
      "A new chat each run Each run opens its own chat in My Alter, titled «Morning summary».",
    );
    expect(text(same)).toBe("Always the same chat Every run goes to your first chat with Nova.");
  });

  it("with no name yet the hint says the chat takes the automation's name", () => {
    const html = picker({ dmDelivery: "new_chat", automationName: "   " });
    expect(text(option(html, "new_chat"))).toContain(
      "Each run opens its own chat in My Alter, titled with this automation's name.",
    );
  });

  it("an automation that always goes to the same chat shows that choice; read-only disables both", () => {
    const html = picker({ dmDelivery: "same", automationName: "Morning summary" });
    expect(option(html, "same")).toMatch(/<input[^>]*checked/);
    expect(option(html, "new_chat")).not.toMatch(/<input[^>]*checked/);
    const ro = group(picker({ dmDelivery: "same", disabled: true }));
    expect(ro.match(/<input[^>]*disabled/g) ?? []).toHaveLength(2);
  });

  it("the form starts new automations on a new chat each run; stored ones keep their choice, absent = same", () => {
    expect(dmDeliveryOf(null)).toBe("new_chat");
    expect(dmDeliveryOf({ dmDelivery: "same" })).toBe("same");
    expect(dmDeliveryOf({ dmDelivery: "new_chat" })).toBe("new_chat");
    expect(dmDeliveryOf({})).toBe("same");
  });

  it("the save sends dmDelivery only for a personal agent's DM target of a bot turn", () => {
    const base = { personal: true, agentTurn: true, targetKind: "dm" as const, value: "new_chat" as const };
    // Create: the choice travels whenever it applies.
    expect(dmDeliveryForSave({ ...base, stored: null })).toBe("new_chat");
    expect(dmDeliveryForSave({ ...base, value: "same", stored: null })).toBe("same");
    // A team bot, a channel or board target, a digest: never.
    expect(dmDeliveryForSave({ ...base, personal: false, stored: null })).toBeUndefined();
    expect(dmDeliveryForSave({ ...base, targetKind: "channel", stored: null })).toBeUndefined();
    expect(dmDeliveryForSave({ ...base, targetKind: "board", stored: null })).toBeUndefined();
    expect(dmDeliveryForSave({ ...base, agentTurn: false, stored: null })).toBeUndefined();
    // Update: only a changed choice, or with a new bot or target (the API keeps the stored one otherwise).
    expect(dmDeliveryForSave({ ...base, stored: { dmDelivery: "same", retargeted: false } })).toBe(
      "new_chat",
    );
    expect(
      dmDeliveryForSave({ ...base, stored: { dmDelivery: "new_chat", retargeted: false } }),
    ).toBeUndefined();
    expect(dmDeliveryForSave({ ...base, stored: { dmDelivery: "new_chat", retargeted: true } })).toBe(
      "new_chat",
    );
    expect(
      dmDeliveryForSave({ ...base, personal: false, stored: { dmDelivery: "same", retargeted: true } }),
    ).toBeUndefined();
  });
});

describe("TriggerStep (D-02, D-07)", () => {
  const form = {
    triggerKind: "schedule" as const,
    schedule: defaultSchedule("Europe/Madrid"),
    setTriggerKind: () => undefined,
    setSchedule: () => undefined,
    scheduleErrors: {},
    preview: { state: "idle" as const },
    disabled: false,
  };

  it("Webhook is disabled with its reason without automation.webhook; Schedule and Mail are offered", () => {
    const html = render(<TriggerStep form={form} canWebhook={false} lastSave={null} mode="new" />);
    const webhook = /data-testid="trigger-kind-webhook"[\s\S]*?<\/label>/.exec(html)?.[0] ?? "";
    expect(webhook).toMatch(/<input[^>]*disabled/);
    expect(text(webhook)).toContain("Only team leads and admins can create webhooks.");
    const schedule = /data-testid="trigger-kind-schedule"[\s\S]*?<\/label>/.exec(html)?.[0] ?? "";
    expect(schedule).not.toMatch(/<input[^>]*disabled/);
    expect(html).toContain('data-testid="schedule-builder"');
  });

  it("with the right, Webhook is offered with its hint", () => {
    const html = render(<TriggerStep form={form} canWebhook lastSave={null} mode="new" />);
    const webhook = /data-testid="trigger-kind-webhook"[\s\S]*?<\/label>/.exec(html)?.[0] ?? "";
    expect(webhook).not.toMatch(/<input[^>]*disabled/);
    expect(text(webhook)).toContain("When another app sends an event");
  });

  it("the day chips are native checkboxes named with the full day", () => {
    const html = render(<TriggerStep form={form} canWebhook lastSave={null} mode="new" />);
    for (const day of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]) {
      expect(html).toContain(`aria-label="${day}"`);
    }
    expect(html).toMatch(/aria-label="Friday"[^>]*checked=""|checked=""[^>]*aria-label="Friday"/);
  });
});

describe("refusals in words (UI-SPEC § Copy › API errors)", () => {
  const ctx = { bot: "Scout", conversation: "#sales" };
  const err = (code: string, details?: unknown) => new ApiRequestError(400, code, "x", details);
  it("every code has its fixed sentence; unknown codes never show the code", () => {
    expect(automationErrorText(err("automation_cap", { max: 10 }), ctx)).toBe(
      "You've reached 10 automations. Delete one to add another.",
    );
    expect(automationErrorText(err("watch_too_often", { max: 30 }), ctx)).toContain("30 turns a day");
    expect(automationErrorText(err("schedule_too_frequent", { minMinutes: 5 }), ctx)).toBe(
      "Runs can be at most every 5 minutes in this workspace.",
    );
    expect(automationErrorText(err("agent_not_member"), ctx)).toBe(
      "Scout isn't a member of #sales. Add it from Bots first.",
    );
    expect(automationErrorText(err("target_not_postable"), ctx)).toBe("You can't post in #sales.");
    expect(automationErrorText(err("personal_bot_target"), ctx)).toBe(
      "Personal agents deliver only to their chats.",
    );
    expect(automationErrorText(err("agent_unavailable"), ctx)).toBe(
      "Scout isn't available right now. Pick another bot.",
    );
    expect(automationErrorText(err("not_allowed"), ctx)).toBe("You can't create automations. Ask an admin.");
    expect(automationErrorText(err("webhook_not_allowed"), ctx)).toBe(
      "Only team leads and admins can create webhooks.",
    );
    expect(automationErrorText(err("something_new"), ctx)).toBe("Couldn't save the automation. Try again.");
    // 07.24 (D-13, D-14, D-23, D-26).
    expect(automationErrorText(err("once_too_soon"), ctx)).toBe("Pick a time at least 5 minutes from now.");
    expect(automationErrorText(err("once_too_far"), ctx)).toBe("Pick a date within a year.");
    expect(automationErrorText(err("ends_before_first_run"), ctx)).toBe("Pick a day after the first run.");
    expect(automationErrorText(new ApiRequestError(409, "reminder_cap", "x", { max: 100 }), ctx)).toBe(
      "You have 100 active reminders and tasks for Scout. Cancel one to add another.",
    );
    expect(automationErrorText(new ApiRequestError(409, "automation_ended", "x"), ctx)).toBe(
      "This automation has ended. Create a new one.",
    );
  });
});

// ---------------------------------------------------------------- run history

function automation(over: Partial<Automation> = {}): Automation {
  return {
    id: ID,
    name: "Weekly sales report",
    actionKind: "agent_turn",
    agent: { id: ID, displayName: "Scout", personal: false },
    runAs: { id: ME, displayName: "Víctor Ruiz" },
    instructions: "Summarise the week.",
    trigger: {
      kind: "schedule",
      schedule: { cron: "0 17 * * 5", timeZone: "Europe/Madrid" },
      webhook: null,
      mailbox: null,
    },
    target: { kind: "channel", conversationId: CONV, label: "#sales" },
    inbound: null,
    maxRunsPerDay: 24,
    status: "active",
    pausedBy: null,
    pausedAt: null,
    consecutiveFailures: 0,
    nextRunAt: "2026-10-30T16:00:00.000Z",
    lastRun: null,
    inboundToday: 0,
    version: 1,
    createdAt: "2026-10-01T10:00:00.000Z",
    updatedAt: "2026-10-01T10:00:00.000Z",
    viewerCan: ["edit", "run", "pause", "delete"],
    ...over,
  };
}

const runId = (n: number) => `0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4${String(n).padStart(3, "0")}`;

function run(n: number, over: Partial<AutomationRun> = {}): AutomationRun {
  return {
    id: runId(n),
    trigger: "schedule",
    status: "answered",
    reason: null,
    scheduledFor: "2026-10-23T15:00:00.000Z",
    createdAt: "2026-10-23T15:00:01.000Z",
    answeredAt: "2026-10-23T15:00:41.000Z",
    tainted: false,
    anchor: { conversationId: CONV, messageId: runId(900 + n), threadRootId: runId(900 + n) },
    ...over,
  };
}

function renderRuns(runs: AutomationRun[], highlight: string | null = null, a = automation()) {
  return render(<RunHistory automation={a} highlight={highlight} />, (qc) =>
    qc.setQueryData(automationKeys.runs(a.id), { pages: [{ runs, nextCursor: null }], pageParams: [null] }),
  );
}

describe("RunHistory (UI-SPEC Surface 2 › Runs tab)", () => {
  it("each run: time in the automation's zone, trigger, result and how long the bot took, with Open to the anchor", () => {
    const html = renderRuns([run(1)]);
    const t = text(html);
    expect(t).toContain("Fri, Oct 23, 5:00 PM");
    expect(t).toContain("Scheduled");
    expect(t).toContain("Done");
    expect(t).toContain("Answered in 40 s");
    expect(html).toContain(`href="/chat/${CONV}?thread=${runId(901)}&amp;m=${runId(901)}"`);
    expect(html).toContain('aria-label="Open run in #sales"');
    expect(html).toContain('aria-label="Run history"');
  });

  it("webhook and mail runs carry the Outside content badge; skipped runs have no Open", () => {
    const html = renderRuns([
      run(1, { trigger: "webhook", status: "no_reply", reason: "no_reply", answeredAt: null, tainted: true }),
      run(2, { trigger: "mail", status: "answered" }),
      run(3, {
        trigger: "manual",
        status: "skipped",
        reason: "agent_not_member",
        anchor: null,
        answeredAt: null,
      }),
    ]);
    expect(html.match(/data-testid="run-outside"/g) ?? []).toHaveLength(2);
    expect(text(html)).toContain("Scout didn't answer within 15 minutes.");
    expect(text(html)).toContain("Scout isn't a member of #sales any more.");
    expect(text(html)).toContain("Run now");
    expect(html.match(/data-testid="run-open"/g) ?? []).toHaveLength(2);
  });

  it("every run reason has a sentence, without a code", () => {
    const runs = AutomationRunReason.options.map((reason, i) =>
      run(i + 1, { status: "failed", reason, answeredAt: null }),
    );
    const t = text(renderRuns(runs));
    for (const reason of AutomationRunReason.options) {
      const sentence = runReasonSentence(reason, { bot: "Scout", conversation: "#sales", maxRunsPerDay: 24 });
      expect(sentence, reason).not.toContain("_");
      expect(sentence.length, reason).toBeGreaterThan(5);
      expect(t, reason).toContain(sentence);
    }
    expect(
      runReasonSentence("nothing_new", { bot: "Scout", conversation: "your DM", maxRunsPerDay: 1 }),
    ).toBe("Nothing new.");
  });

  it("?run= rings and makes focusable the run it names", () => {
    const html = renderRuns([run(1), run(2)], runId(2));
    const row = new RegExp(`<li[^>]*data-run-id="${runId(2)}"[^>]*>`).exec(html)?.[0] ?? "";
    expect(row).toContain("data-highlighted");
    expect(row).toContain("ring-2");
    expect(row).toContain('tabindex="-1"');
    const other = new RegExp(`<li[^>]*data-run-id="${runId(1)}"[^>]*>`).exec(html)?.[0] ?? "";
    expect(other).not.toContain("data-highlighted");
  });

  it("no runs: when the first one is, or that inbound runs start when something arrives", () => {
    expect(text(renderRuns([]))).toContain("No runs yet. The first one is Fri, Oct 30, 5:00 PM.");
    const hook = automation({
      trigger: { kind: "webhook", schedule: null, webhook: null, mailbox: null },
      nextRunAt: null,
    });
    expect(text(renderRuns([], null, hook))).toContain("No runs yet. They start when something arrives.");
  });

  it("a DM run opens the DM", () => {
    const dm = automation({ target: { kind: "dm", label: "Your DM with Scout" } });
    expect(runOpenHref(run(1), dm)).toBe(`/chat/dm/${CONV}?m=${runId(901)}`);
  });
});

// ---------------------------------------------------------------- 07.24: Remind me, Once and Ends on

describe("Remind me, Once and Ends on (07.24 D-13, D-14, D-16; UI-SPEC § 8.1, § 8.2)", () => {
  const MADRID = "Europe/Madrid";
  // Wednesday 10 December 2025, 11:41 in Madrid.
  const NOW = new Date("2025-12-10T10:41:00Z");
  const ONCE = { date: "2025-12-16", time: "09:00", timeZone: MADRID };
  const form = {
    triggerKind: "schedule" as const,
    schedule: defaultSchedule(MADRID),
    setTriggerKind: () => undefined,
    setSchedule: () => undefined,
    scheduleErrors: {},
    preview: { state: "idle" as const },
    disabled: false,
  };

  it("a reminder shows Action, Basics, When and its one line; never Deliver to, fan-out, people, Runs as or Limits", () => {
    const reminder = editorSectionsOf({
      action: "reminder",
      personal: true,
      triggerKind: "schedule",
      whenKind: "once",
      targetKind: "dm",
    });
    expect(reminder).toEqual(["action", "basics", "when", "reminder_line"]);
    for (const hidden of ["deliver", "fan_out", "escalation", "run_as", "limits"] as const) {
      expect(reminder).not.toContain(hidden);
    }
    expect(
      editorSectionsOf({
        action: "agent_turn",
        personal: true,
        triggerKind: "schedule",
        whenKind: "once",
        targetKind: "dm",
      }),
    ).toEqual(["action", "basics", "when", "deliver", "escalation", "run_as", "limits"]);
  });

  it("team bots never get the Action section (a reminder is a personal notice); their sections stay as before", () => {
    for (const action of ["agent_turn", "reminder"] as const) {
      expect(
        editorSectionsOf({
          action,
          personal: false,
          triggerKind: "schedule",
          whenKind: "repeats",
          targetKind: "channel",
        }),
      ).not.toContain("action");
    }
    expect(
      editorSectionsOf({
        action: "agent_turn",
        personal: false,
        triggerKind: "schedule",
        whenKind: "repeats",
        targetKind: "channel",
      }),
    ).toEqual(["basics", "when", "deliver", "fan_out", "escalation", "run_as", "limits"]);
    // A digest (read-only for a manager) keeps its sections: no people to mention.
    expect(
      editorSectionsOf({
        action: "digest",
        personal: true,
        triggerKind: "schedule",
        whenKind: "repeats",
        targetKind: "dm",
      }),
    ).toEqual(["basics", "when", "deliver", "run_as", "limits"]);
  });

  it("ActionStep: two native radio cards, Remind me and Have the agent do it, with the agent's name in the hints", () => {
    const html = render(<ActionStep value="reminder" onChange={() => undefined} agentName="Nova" />);
    const group = /<fieldset[^>]*data-testid="automation-action"[\s\S]*?<\/fieldset>/.exec(html)?.[0] ?? "";
    expect(group).toContain("<legend");
    expect([...group.matchAll(/data-value="([a-z_]+)"/g)].map((m) => m[1])).toEqual([
      "reminder",
      "agent_turn",
    ]);
    const card = (v: string) =>
      new RegExp(`<label[^>]*data-value="${v}"[\\s\\S]*?</label>`).exec(group)?.[0] ?? "";
    expect(text(card("reminder"))).toBe("Remind me A notice at the time you choose. Nova doesn't run.");
    expect(text(card("agent_turn"))).toBe(
      "Have the agent do it Nova follows your instructions at the time you choose.",
    );
    expect(card("reminder")).toMatch(/<input[^>]*checked/);
    expect(card("reminder")).toContain("max-md:min-h-11");
  });

  it("ActionStep on an existing automation shows only its own card, read-only, with how to change it", () => {
    const html = render(<ActionStep value="agent_turn" onChange={() => undefined} agentName="Nova" locked />);
    expect([...html.matchAll(/data-value="([a-z_]+)"/g)].map((m) => m[1])).toEqual(["agent_turn"]);
    expect(html).toContain('aria-disabled="true"');
    expect(html).toMatch(/<input[^>]*disabled/);
    expect(text(html)).toContain("Create a new one to change this.");
  });

  it("a reminder's request: the note, a once trigger, the person's DM, and no instructions, target choice, fan-out, people or model", () => {
    const body = createRequestOf({
      name: "  Call the accountant ",
      agentId: ID,
      instructions: "should never travel",
      action: "reminder",
      reminderNote: "  Bring the invoices ",
      trigger: triggerOf({
        triggerKind: "schedule",
        whenKind: "once",
        once: ONCE,
        schedule: defaultSchedule(MADRID),
        endsOn: "",
        mailbox: { vaultItemId: "", host: "", port: "", folder: "", pollIntervalMinutes: "" } as never,
      }) as never,
      target: { kind: "channel", conversationId: CONV },
      maxRunsPerDay: 1,
      inbound: null,
      fromApprovalId: null,
      fanOut: { enabled: true, perRun: 5, perDay: 20 } as never,
      escalation: [{ kind: "user", id: ME }] as never,
      personal: true,
      dmDelivery: "new_chat",
    });
    expect(body).toStrictEqual({
      name: "Call the accountant",
      agentId: ID,
      instructions: "",
      actionKind: "reminder",
      reminderNote: "Bring the invoices",
      trigger: { kind: "schedule", schedule: { kind: "once", runAt: "2025-12-16T09:00", timeZone: MADRID } },
      target: { kind: "dm" },
      maxRunsPerDay: 1,
    });
    for (const key of ["fanOut", "escalation", "dmDelivery", "model", "inbound"])
      expect(body).not.toHaveProperty(key);
    // An empty note is not sent.
    expect(
      createRequestOf({
        name: "Stretch",
        agentId: ID,
        instructions: "",
        action: "reminder",
        reminderNote: "   ",
        trigger: {
          kind: "schedule",
          schedule: { kind: "once", runAt: "2025-12-16T09:00", timeZone: MADRID },
        },
        target: { kind: "dm" },
        maxRunsPerDay: 1,
        inbound: null,
        fromApprovalId: null,
        personal: true,
        dmDelivery: "new_chat",
      }),
    ).not.toHaveProperty("reminderNote");
  });

  it("a team bot's untouched schedule form sends exactly the 07.23 body (Repeats, no end date, the bot's model)", () => {
    const schedule = sched({ preset: "weekly", time: "17:00", days: [5] });
    const trigger = triggerOf({
      triggerKind: "schedule",
      whenKind: "repeats",
      schedule,
      once: defaultOnce(MADRID, NOW),
      endsOn: "",
      mailbox: undefined as never,
    });
    const body = createRequestOf({
      name: " Weekly sales report ",
      agentId: ID,
      instructions: " Summarise the week. ",
      action: "agent_turn",
      reminderNote: "",
      trigger: trigger as never,
      target: { kind: "channel", conversationId: CONV },
      maxRunsPerDay: 24,
      inbound: null,
      fromApprovalId: null,
      personal: false,
      dmDelivery: "new_chat",
    });
    // The literal today's submit() builds (07.23), key for key: no kind, endsOn, model or actionKind.
    expect(body).toStrictEqual({
      name: "Weekly sales report",
      agentId: ID,
      instructions: "Summarise the week.",
      trigger: { kind: "schedule", schedule: { cron: "0 17 * * 5", timeZone: "Europe/Madrid" } },
      target: { kind: "channel", conversationId: CONV },
      maxRunsPerDay: 24,
    });
    expect(JSON.stringify(body)).toBe(
      JSON.stringify({
        name: "Weekly sales report",
        agentId: ID,
        instructions: "Summarise the week.",
        trigger: { kind: "schedule", schedule: { cron: "0 17 * * 5", timeZone: "Europe/Madrid" } },
        target: { kind: "channel", conversationId: CONV },
        maxRunsPerDay: 24,
      }),
    );
  });

  it("Repeats with an end date adds endsOn to the cron schedule, and only then", () => {
    const base = {
      triggerKind: "schedule" as const,
      whenKind: "repeats" as const,
      schedule: sched({ preset: "weekdays", time: "08:00" }),
      once: ONCE,
      mailbox: undefined as never,
    };
    expect(triggerOf({ ...base, endsOn: "2025-12-31" })).toStrictEqual({
      kind: "schedule",
      schedule: { cron: "0 8 * * 1-5", timeZone: MADRID, endsOn: "2025-12-31" },
    });
    expect(triggerOf({ ...base, endsOn: "" })).toStrictEqual({
      kind: "schedule",
      schedule: { cron: "0 8 * * 1-5", timeZone: MADRID },
    });
  });

  it("a personal agent's task keeps its delivery choice and adds no action kind", () => {
    const body = createRequestOf({
      name: "Morning summary",
      agentId: ID,
      instructions: "Summarise my day.",
      action: "agent_turn",
      reminderNote: "",
      trigger: { kind: "schedule", schedule: { kind: "once", runAt: "2025-12-16T09:00", timeZone: MADRID } },
      target: { kind: "dm" },
      maxRunsPerDay: 1,
      inbound: null,
      fromApprovalId: null,
      personal: true,
      dmDelivery: "new_chat",
    });
    expect(body).toStrictEqual({
      name: "Morning summary",
      agentId: ID,
      instructions: "Summarise my day.",
      trigger: { kind: "schedule", schedule: { kind: "once", runAt: "2025-12-16T09:00", timeZone: MADRID } },
      target: { kind: "dm" },
      maxRunsPerDay: 1,
      dmDelivery: "new_chat",
    });
  });

  it("withBotKind: a personal agent delivers to the person's DM; a team bot never reminds and never targets a DM", () => {
    const dm = { ...EMPTY_TARGET, kind: "dm" as const };
    const channel = { ...EMPTY_TARGET, kind: "channel" as const, conversationId: CONV };
    const v = { action: "reminder" as const, target: dm };
    expect(withBotKind(v, { personal: true })).toBe(v);
    expect(
      withBotKind({ action: "agent_turn" as const, target: channel }, { personal: true }).target,
    ).toEqual(dm);
    expect(withBotKind(v, { personal: false })).toEqual({ action: "agent_turn", target: EMPTY_TARGET });
    const team = { action: "agent_turn" as const, target: channel };
    expect(withBotKind(team, { personal: false })).toBe(team);
  });

  it("WhenKind: Once, Repeats and Before a date (07.24-38) as a segmented native radio group", () => {
    const html = render(<WhenKind value="once" onChange={() => undefined} />);
    expect(html).toContain('data-testid="when-kind"');
    expect([...html.matchAll(/data-value="([a-z_]+)"/g)].map((m) => m[1])).toEqual([
      "once",
      "repeats",
      "board_date",
    ]);
    expect(html).toMatch(/<input[^>]*value="once"[^>]*checked|<input[^>]*checked[^>]*value="once"/);
    expect(html).toContain("max-md:h-11");
    expect(text(html)).toContain("Once");
    expect(text(html)).toContain("Repeats");
  });

  it("OnceFields: date, time and zone, with the sentence of when it runs (a reminder reminds you)", () => {
    const html = render(<OnceFields value={ONCE} onChange={() => undefined} errors={{}} now={NOW} />);
    expect(html).toContain('data-testid="once-fields"');
    expect(html).toMatch(
      /<input[^>]*type="date"[^>]*data-testid="once-date"|data-testid="once-date"[^>]*type="date"/,
    );
    expect(html).toMatch(
      /<input[^>]*type="time"[^>]*data-testid="once-time"|data-testid="once-time"[^>]*type="time"/,
    );
    expect(html).toContain('data-testid="once-zone"');
    const preview = /data-testid="once-preview"[^>]*>([^<]*)</.exec(html)?.[1];
    expect(preview).toBe("Runs once on Tue 16 Dec at 09:00.");
    const reminder = render(
      <OnceFields value={ONCE} onChange={() => undefined} errors={{}} now={NOW} reminder />,
    );
    expect(/data-testid="once-preview"[^>]*>([^<]*)</.exec(reminder)?.[1]).toBe(
      "Reminds you once on Tue 16 Dec at 09:00.",
    );
    // Another year says which.
    const later = render(
      <OnceFields value={{ ...ONCE, date: "2026-02-03" }} onChange={() => undefined} errors={{}} now={NOW} />,
    );
    expect(/data-testid="once-preview"[^>]*>([^<]*)</.exec(later)?.[1]).toBe(
      "Runs once on Tue 3 Feb 2026 at 09:00.",
    );
    // A field error is announced where it belongs.
    const bad = render(
      <OnceFields
        value={ONCE}
        onChange={() => undefined}
        errors={{ time: "Pick a time at least 5 minutes from now." }}
        now={NOW}
      />,
    );
    expect(bad).toMatch(/role="alert"[^>]*>Pick a time at least 5 minutes from now\./);
  });

  it("onceError: at least 5 minutes ahead and within a year, read in the chosen zone", () => {
    // 11:41 in Madrid now.
    expect(onceError("2025-12-10", "11:45", MADRID, NOW)).toBe("Pick a time at least 5 minutes from now.");
    expect(onceError("2025-12-09", "09:00", MADRID, NOW)).toBe("Pick a time at least 5 minutes from now.");
    expect(onceError("2025-12-10", "11:46", MADRID, NOW)).toBeNull();
    expect(onceError("2026-12-11", "11:41", MADRID, NOW)).toBe("Pick a date within a year.");
    expect(onceError("2026-12-10", "11:41", MADRID, NOW)).toBeNull();
    // 11:45 in New York is hours ahead of 11:41 in Madrid.
    expect(onceError("2025-12-10", "11:45", "America/New_York", NOW)).toBeNull();
  });

  it("onceErrors: each problem under its own field", () => {
    expect(onceErrors({ date: "", time: "09:00", timeZone: MADRID }, NOW)).toEqual({ date: "Pick a date" });
    expect(onceErrors({ date: "2025-12-16", time: "", timeZone: MADRID }, NOW)).toEqual({
      time: "Enter a time",
    });
    expect(onceErrors({ ...ONCE, timeZone: "Mars/Olympus" }, NOW)).toEqual({
      timeZone: "Pick a time zone from the list",
    });
    expect(onceErrors({ date: "2025-12-10", time: "11:45", timeZone: MADRID }, NOW)).toEqual({
      time: "Pick a time at least 5 minutes from now.",
    });
    expect(onceErrors({ date: "2027-01-10", time: "09:00", timeZone: MADRID }, NOW)).toEqual({
      date: "Pick a date within a year.",
    });
    expect(onceErrors(ONCE, NOW)).toEqual({});
  });

  it("a new Once starts tomorrow at 09:00 in the person's zone", () => {
    expect(defaultOnce(MADRID, NOW)).toEqual({ date: "2025-12-11", time: "09:00", timeZone: MADRID });
    // 00:30 on the 11th in Madrid is still the 10th in UTC: tomorrow is the 12th there.
    expect(defaultOnce(MADRID, new Date("2025-12-10T23:30:00Z"))).toEqual({
      date: "2025-12-12",
      time: "09:00",
      timeZone: MADRID,
    });
  });

  it("EndsOnField: optional, with its hint, Clear when set and the day of the last run", () => {
    const empty = render(<EndsOnField value="" onChange={() => undefined} lastRun={null} now={NOW} />);
    expect(empty).toContain('data-testid="ends-on"');
    expect(empty).toMatch(/<input[^>]*type="date"/);
    expect(text(empty)).toContain("Ends on (optional)");
    expect(text(empty)).toContain("The last run is on or before this day.");
    expect(empty).not.toContain('data-testid="ends-on-clear"');
    expect(empty).not.toContain("Last run on");
    const set = render(
      <EndsOnField value="2026-02-03" onChange={() => undefined} lastRun="2026-01-30" now={NOW} />,
    );
    expect(set).toContain('data-testid="ends-on-clear"');
    expect(text(set)).toContain("Last run on Fri 30 Jan 2026.");
    const bad = render(
      <EndsOnField
        value="2025-12-01"
        onChange={() => undefined}
        lastRun={null}
        now={NOW}
        error="Pick a day after the first run."
      />,
    );
    expect(bad).toMatch(/role="alert"[^>]*>Pick a day after the first run\./);
  });

  it("endsOnError: the end day may be the first run's day, never before it", () => {
    expect(endsOnError("2025-12-09", "2025-12-12")).toBe("Pick a day after the first run.");
    expect(endsOnError("2025-12-12", "2025-12-12")).toBeNull();
    expect(endsOnError("2026-01-31", "2025-12-12")).toBeNull();
    expect(endsOnError("", "2025-12-12")).toBeNull();
  });

  it("lastRunDay: the last day on or before the end date the preset runs on", () => {
    expect(lastRunDay(sched({ preset: "weekly", days: [5] }), "2026-02-03")).toBe("2026-01-30");
    expect(lastRunDay(sched({ preset: "weekdays" }), "2026-02-01")).toBe("2026-01-30");
    expect(lastRunDay(sched({ preset: "daily" }), "2026-02-01")).toBe("2026-02-01");
    expect(lastRunDay(sched({ preset: "hourly" }), "2026-02-01")).toBe("2026-02-01");
    expect(lastRunDay(sched({ preset: "monthly", monthDay: "3" }), "2026-02-02")).toBe("2026-01-03");
    expect(lastRunDay(sched({ preset: "monthly", monthDay: "L" }), "2026-02-27")).toBe("2026-01-31");
    expect(lastRunDay(sched({ preset: "custom", cron: "0 9 * * 1" }), "2026-02-01")).toBeNull();
  });

  it("TriggerStep: When kind under the Schedule card; Once shows its fields, Repeats the builder and Ends on", () => {
    const once = render(
      <TriggerStep
        form={{ ...form, whenKind: "once", once: ONCE, setWhenKind: () => undefined, now: NOW }}
        canWebhook
        lastSave={null}
        mode="new"
      />,
    );
    expect(once).toContain('data-testid="when-kind"');
    expect(once).toContain('data-testid="once-fields"');
    expect(once).not.toContain('data-testid="schedule-builder"');
    expect(once).not.toContain('data-testid="ends-on"');
    const repeats = render(
      <TriggerStep
        form={{
          ...form,
          whenKind: "repeats",
          once: ONCE,
          setWhenKind: () => undefined,
          endsOn: "",
          now: NOW,
        }}
        canWebhook
        lastSave={null}
        mode="new"
      />,
    );
    expect(repeats).toContain('data-testid="schedule-builder"');
    expect(repeats).toContain('data-testid="ends-on"');
    expect(repeats).not.toContain('data-testid="once-fields"');
  });

  it("TriggerStep for a reminder offers only the schedule kinds: no Webhook or Mail cards", () => {
    const html = render(
      <TriggerStep
        form={{
          ...form,
          whenKind: "once",
          once: ONCE,
          setWhenKind: () => undefined,
          reminder: true,
          now: NOW,
        }}
        canWebhook
        lastSave={null}
        mode="new"
      />,
    );
    expect(html).not.toContain('data-testid="trigger-kind-webhook"');
    expect(html).not.toContain('data-testid="trigger-kind-mail"');
    expect(/data-testid="once-preview"[^>]*>([^<]*)</.exec(html)?.[1]).toBe(
      "Reminds you once on Tue 16 Dec at 09:00.",
    );
  });
});

// ---------------------------------------------------------------- 07.24: the list's Ended group and words

describe("Bots › Automations: Ended group, Reminder badge and the new words (07.24 D-26, UI-SPEC § 8.5, R15)", () => {
  const rowId = (n: number) => `0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d5${String(n).padStart(3, "0")}`;
  const active = automation({ id: rowId(1), name: "Weekly sales report" });
  const reminder = automation({
    id: rowId(2),
    name: "Call the accountant",
    actionKind: "reminder",
    instructions: "",
    agent: { id: ID, displayName: "Nova", personal: true },
    target: { kind: "dm", label: "Your DM with Nova" },
    trigger: { kind: "schedule", schedule: null, webhook: null, mailbox: null },
    schedule: { kind: "once", runAt: "2026-12-16T09:00", timeZone: "Europe/Madrid" },
    endedAt: null,
    nextRunAt: "2026-12-16T08:00:00.000Z",
  });
  const endedA = automation({
    id: rowId(3),
    name: "Old digest of leads",
    endedAt: "2026-11-02T10:00:00.000Z",
    endReason: "end_date",
    nextRunAt: null,
    viewerCan: ["delete"],
  });
  const endedB = automation({
    id: rowId(4),
    name: "Pay the rent",
    endedAt: "2026-11-20T10:00:00.000Z",
    endReason: "once",
    nextRunAt: null,
    viewerCan: ["delete"],
  });
  const rows = [endedA, active, reminder, endedB];
  const list = (defaultShowEnded = false) =>
    render(
      <AutomationListRows
        rows={rows}
        me={ME}
        everyone={false}
        fresh={null}
        onOpen={() => undefined}
        onRuns={() => undefined}
        defaultShowEnded={defaultShowEnded}
      />,
    );
  const names = (html: string) =>
    [...html.matchAll(/data-testid="automation-name"[^>]*>([^<]*)</g)].map((m) => m[1]);

  it("splitEnded keeps the active rows in their order and puts the ended ones apart, the latest first", () => {
    expect(splitEnded(rows)).toEqual({ active: [active, reminder], ended: [endedB, endedA] });
    // An older server sends no endedAt: nothing is ended.
    const { endedAt: _e, ...old } = active;
    expect(splitEnded([old as Automation]).ended).toEqual([]);
  });

  it("collapsed: the active rows, then one Show 2 ended button, and no ended row", () => {
    const html = list();
    expect(names(html)).toEqual(["Weekly sales report", "Call the accountant"]);
    const toggles = html.match(/data-testid="automations-ended-toggle"/g) ?? [];
    expect(toggles).toHaveLength(1);
    const toggle =
      /<button[^>]*data-testid="automations-ended-toggle"[\s\S]*?<\/button>/.exec(html)?.[0] ?? "";
    expect(text(toggle)).toBe("Show 2 ended");
    expect(toggle).toContain('aria-expanded="false"');
    expect(toggle).toContain("max-md:h-11");
    expect(html.indexOf("automations-ended-toggle")).toBeGreaterThan(html.indexOf("Call the accountant"));
    expect(html).not.toContain("Pay the rent");
  });

  it("expanded: Hide ended, then the ended rows marked Ended without Run now, Pause or Resume", () => {
    const html = list(true);
    expect(names(html)).toEqual([
      "Weekly sales report",
      "Call the accountant",
      "Pay the rent",
      "Old digest of leads",
    ]);
    const toggle =
      /<button[^>]*data-testid="automations-ended-toggle"[\s\S]*?<\/button>/.exec(html)?.[0] ?? "";
    expect(text(toggle)).toBe("Hide ended");
    expect(toggle).toContain('aria-expanded="true"');
    const ended = new RegExp(`<li[^>]*data-automation-id="${rowId(4)}"[\\s\\S]*?</li>`).exec(html)?.[0] ?? "";
    expect(ended).toContain("data-ended");
    expect(text(ended)).toContain("Ended");
    expect(text(ended)).not.toContain("Active");
  });

  it("a reminder carries the Reminder badge and its once in words, in the person's zone; a digest keeps Digest", () => {
    // The person lives in Madrid: 09:00 there, whatever zone this machine runs in.
    const html = render(
      <AutomationListRows
        rows={rows}
        me={ME}
        everyone={false}
        fresh={null}
        onOpen={() => undefined}
        onRuns={() => undefined}
      />,
      (qc) =>
        qc.setQueryData(["me"], {
          user: { id: ME, name: "Víctor Ruiz" },
          organization: { id: ID },
          timeZone: "Europe/Madrid",
        }),
    );
    const row = new RegExp(`<li[^>]*data-automation-id="${rowId(2)}"[\\s\\S]*?</li>`).exec(html)?.[0] ?? "";
    expect(text(row)).toContain("Call the accountant Reminder");
    expect(row).toMatch(/Once on Wed 16 Dec( 2026)?, 09:00/);
    const digest = render(
      <AutomationListRows
        rows={[automation({ actionKind: "digest", name: "Daily digest" })]}
        me={ME}
        everyone={false}
        fresh={null}
        onOpen={() => undefined}
        onRuns={() => undefined}
      />,
    );
    expect(text(digest)).toContain("Daily digest Digest");
    expect(text(digest)).not.toContain("Reminder");
  });

  it("a repeating row with an end day says until when", () => {
    const html = render(
      <AutomationListRows
        rows={[
          automation({
            schedule: { kind: "cron", cron: "0 17 * * 5", timeZone: "Europe/Madrid", endsOn: "2026-12-31" },
          }),
        ]}
        me={ME}
        everyone={false}
        fresh={null}
        onOpen={() => undefined}
        onRuns={() => undefined}
      />,
    );
    expect(text(html)).toMatch(/Fridays at 5:00 PM · until 31 Dec( 2026)?/);
  });
});

/**
 * 07.26-09 Task 3 (D-18; UI-SPEC § 4.11, R12): an imported routine opens the existing editor as a new automation filled
 * in for the person to review: the agent fixed, Have the agent do it, the routine's name (≤ 80), its cron when the form's
 * own validator accepts it, else the default Repeats and the old schedule as a line under When. Nothing is sent until
 * the person presses Create automation.
 */
describe("a prefilled automation from an imported routine (07.26 D-18, R12)", () => {
  const NOVA = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e70";
  const ZONE = "Europe/Madrid";
  const base = () => blank({ zone: ZONE, agentId: NOVA });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prefill sets name, cron or the old-schedule line, instructions, Action = agent run with fixedAgentId", () => {
    const v = prefillValues(base(), {
      name: "Weekly report",
      cron: "0 9 * * 1",
      instructions: "Summarise the week's sales.",
    });
    expect(v.name).toBe("Weekly report");
    expect(v.agentId).toBe(NOVA);
    expect(v.instructions).toBe("Summarise the week's sales.");
    expect(v.action).toBe("agent_turn");
    expect(v.triggerKind).toBe("schedule");
    expect(v.whenKind).toBe("repeats");
    expect(v.schedule).toEqual(cronToSchedule("0 9 * * 1", ZONE));
    expect(scheduleToCron(v.schedule)).toBe("0 9 * * 1");
    expect(v.oldSchedule).toBeUndefined();
  });

  it("a cron no preset produces still carries over, as Custom", () => {
    const v = prefillValues(base(), { name: "Odd", cron: "15 7 1,15 * *", instructions: "x" });
    expect(v.schedule.preset).toBe("custom");
    expect(scheduleToCron(v.schedule)).toBe("15 7 1,15 * *");
    expect(v.oldSchedule).toBeUndefined();
  });

  it("only a schedule text keeps the form's default Repeats and the old-schedule line", () => {
    const v = prefillValues(base(), {
      name: "Monday digest",
      scheduleText: "every Monday morning",
      instructions: "Send me the digest.",
    });
    expect(v.whenKind).toBe("repeats");
    expect(v.schedule).toEqual(base().schedule);
    expect(v.oldSchedule).toBe("every Monday morning");
  });

  it("an invalid cron falls back to the old-schedule line with the cron text", () => {
    for (const cron of ["every monday", "0 9 * *", "0 9 * * 1 2026", "x y z w v"]) {
      const v = prefillValues(base(), { name: "Bad", cron, instructions: "x" });
      expect(v.schedule, cron).toEqual(base().schedule);
      expect(v.oldSchedule, cron).toBe(cron);
    }
    // A schedule text wins over a bad cron for the line (it is what the person wrote).
    expect(
      prefillValues(base(), { name: "Bad", cron: "nope", scheduleText: "weekdays at 8", instructions: "x" })
        .oldSchedule,
    ).toBe("weekdays at 8");
  });

  it("a name over 80 characters is cut", () => {
    const v = prefillValues(base(), { name: "n".repeat(120), instructions: "x" });
    expect(v.name).toBe("n".repeat(80));
    expect(v.oldSchedule).toBeUndefined();
  });

  it("the new form starts from the prefill only for a new form, else from the presets", () => {
    const p = { name: "Weekly report", cron: "0 9 * * 1", instructions: "Go." };
    expect(newFormStart({ zone: ZONE, fixedAgentId: NOVA, prefill: p })).toEqual(prefillValues(base(), p));
    expect(newFormStart({ zone: ZONE, fixedAgentId: NOVA })).toEqual(base());
  });

  function sheet(prefill?: Parameters<typeof prefillValues>[1]) {
    return render(
      <AutomationEditorSheet
        open
        id={null}
        draftId={null}
        tab="settings"
        runId={null}
        onTab={() => {}}
        onClose={() => {}}
        onCreated={() => {}}
        onOpenRuns={() => {}}
        fixedAgentId={NOVA}
        prefill={prefill}
      />,
      (qc) => {
        qc.setQueryData(automationKeys.options, {
          canCreate: true,
          canWebhook: false,
          bots: [{ id: NOVA, displayName: "Nova", personal: true, unitName: null, ready: true }],
          caps: {
            maxAutomationsPerUser: 20,
            used: 0,
            minScheduleMinutes: 5,
            maxInboundPerHour: 60,
            maxRunsPerDayCap: 48,
          },
          botDailyLimit: {},
        });
      },
    );
  }

  it("the rendered sheet shows the prefill from its first render, with the old-schedule line under When", () => {
    const html = sheet({
      name: "Monday digest",
      scheduleText: "every Monday morning",
      instructions: "Send me the digest.",
    });
    expect(html).toContain("New automation");
    expect(html).toMatch(
      /data-testid="automation-name-input"[^>]*value="Monday digest"|value="Monday digest"[^>]*data-testid="automation-name-input"/,
    );
    expect(html).toMatch(/data-testid="automation-instructions"[^>]*>Send me the digest\.</);
    const line = /<p[^>]*data-testid="automation-old-schedule"[^>]*>[\s\S]*?<\/p>/.exec(html)?.[0] ?? "";
    expect(text(line)).toBe("The old schedule was: “every Monday morning”. Set it here.");
    expect(line).toContain("text-[12px]");
    expect(line).toContain("text-muted-foreground");
    expect(html.indexOf('data-testid="automation-old-schedule"')).toBeGreaterThan(html.indexOf(">When<"));
  });

  it("without a prefill (or with a valid cron) there is no old-schedule line", () => {
    expect(sheet()).not.toContain("automation-old-schedule");
    expect(sheet({ name: "Weekly report", cron: "0 9 * * 1", instructions: "Go." })).not.toContain(
      "automation-old-schedule",
    );
  });

  it("nothing is saved until the person saves: opening sends no request", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    sheet({ name: "Weekly report", cron: "0 9 * * 1", instructions: "Go." });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("an edit or a proposal ignores the prefill", () => {
    const source = readFileSync(join(__dirname, "automation-editor-sheet.tsx"), "utf8");
    // The prefill reaches only the blank (new) branch of the reset effect and the new form's first state.
    expect(source).toMatch(/source === "blank"\s*\?\s*newFormStart\(/);
    expect(source).toMatch(/!id && !draftId && prefill/);
  });
});
