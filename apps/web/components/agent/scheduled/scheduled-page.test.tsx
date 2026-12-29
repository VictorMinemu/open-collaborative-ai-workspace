import {
  scheduleSummary as cronSentence,
  type MeResponse,
  type ScheduledItem,
  type ScheduledList,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as ApiModule from "@/lib/api";
import { ApiRequestError } from "@/lib/api";
import { queryKeys } from "@/lib/queries";
import { isEndedError, type ScheduledTab, scheduledKeys } from "@/lib/scheduled-queries";
import { ScheduledPage, scheduledTabOf, scheduledTaskOf } from "./scheduled-page";
import {
  doneReason,
  reasonLine,
  ScheduledRow,
  type ScheduledRowContext,
  scheduledSummary,
  scheduledWhen,
} from "./scheduled-row";
import { scheduledMenuItems } from "./scheduled-row-menu";

const nav = vi.hoisted(() => ({ search: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/agent/0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f/scheduled",
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

/**
 * The Scheduled page (07.24 D-18, D-20, D-26; UI-SPEC § 7.3-7.5): next runs in the person's zone (B4: the city when the
 * device runs elsewhere), why Done items ended, each row's summary and reason line, the menu per state and tab, and the
 * page states, rendered to static markup from a seeded query cache as the web project's component tests do.
 */

/** 11:41 in Madrid on Wednesday 10 December 2025. */
const NOW = new Date("2025-12-10T10:41:00.000Z");
const MADRID = "Europe/Madrid";
const NEW_YORK = "America/New_York";
const AGENT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;

function item(n: number, over: Partial<ScheduledItem> = {}): ScheduledItem {
  return {
    id: id(n),
    actionKind: "reminder",
    name: `Call the accountant ${n}`,
    reminderNote: null,
    schedule: { kind: "once", runAt: "2025-12-16T09:00", timeZone: MADRID },
    target: { kind: "dm", label: "Your first chat with Nova" },
    nextRunAt: "2025-12-16T08:00:00.000Z",
    endedAt: null,
    endReason: null,
    status: "active",
    canCancel: true,
    ...over,
  };
}

const MODELS: Record<string, string> = { "openai/gpt-5.2": "GPT-5.2" };
const ctx = (over: Partial<ScheduledRowContext> = {}): ScheduledRowContext => ({
  personZone: MADRID,
  deviceZone: MADRID,
  now: NOW,
  modelLabel: (m) => MODELS[`${m.provider}/${m.modelId}`] ?? m.modelId,
  ...over,
});

function client(): QueryClient {
  // `retryOnMount: false`: a seeded error stays an error on this first render instead of reading as a new load.
  return new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
}

function renderRow(i: ScheduledItem, tab: "upcoming" | "done" = "upcoming", c = ctx()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client()}>
      <ul>
        <ScheduledRow item={i} tab={tab} ctx={c} onOpen={() => {}} onRuns={() => {}} />
      </ul>
    </QueryClientProvider>,
  );
}

type Seed = { data: ScheduledItem[] } | { error: true } | { pending: true };

function renderPage(tab: ScheduledTab, seed: Seed): string {
  nav.search = tab === "upcoming" ? "" : `tab=${tab}`;
  const qc = client();
  qc.setQueryData(queryKeys.me, { user: { id: id(900) }, timeZone: MADRID } as unknown as MeResponse);
  if ("data" in seed) qc.setQueryData<ScheduledList>(scheduledKeys.tab(AGENT, tab), { items: seed.data });
  if ("error" in seed) {
    qc.getQueryCache()
      .build(qc, { queryKey: scheduledKeys.tab(AGENT, tab) })
      .setState({ status: "error", error: new Error("boom"), fetchStatus: "idle", data: undefined });
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <ScheduledPage agent={{ id: AGENT, name: "Nova" }} backHref={null} />
    </QueryClientProvider>,
  );
}

const count = (html: string, needle: string) => html.split(needle).length - 1;
/** The text of the first element carrying `testId`. */
const textOf = (html: string, testId: string) =>
  new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`).exec(html)?.[1]?.replaceAll("&#x27;", "'");

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});
afterEach(() => {
  nav.search = "";
});

describe("scheduledWhen: the next run in the person's zone (D-18, B4)", () => {
  it("reads Today, Tomorrow or the date, at the person's time of day", () => {
    expect(scheduledWhen("2025-12-10T15:00:00.000Z", MADRID, MADRID, NOW)).toBe("Today, 16:00");
    expect(scheduledWhen("2025-12-11T08:00:00.000Z", MADRID, MADRID, NOW)).toBe("Tomorrow, 09:00");
    expect(scheduledWhen("2025-12-16T08:00:00.000Z", MADRID, MADRID, NOW)).toBe("Tue 16 Dec, 09:00");
    expect(scheduledWhen("2026-02-03T08:00:00.000Z", MADRID, MADRID, NOW)).toBe("Tue 3 Feb 2026, 09:00");
  });

  it("adds the person's city when the device runs in another zone", () => {
    expect(scheduledWhen("2025-12-10T15:00:00.000Z", MADRID, NEW_YORK, NOW)).toBe("Today, 16:00 (Madrid)");
    expect(scheduledWhen("2025-12-16T08:00:00.000Z", MADRID, NEW_YORK, NOW)).toBe(
      "Tue 16 Dec, 09:00 (Madrid)",
    );
    // The day is the person's: 23:30 in Madrid is still today there, whatever the device says.
    expect(scheduledWhen("2025-12-10T22:30:00.000Z", MADRID, NEW_YORK, NOW)).toBe("Today, 23:30 (Madrid)");
  });
});

describe("doneReason: why it ended (D-26)", () => {
  const ended = (endReason: ScheduledItem["endReason"], endedAt: string, over: Partial<ScheduledItem> = {}) =>
    item(1, { endedAt, endReason, nextRunAt: null, canCancel: false, ...over });

  it("dates each reason in the person's zone", () => {
    expect(doneReason(ended("once", "2025-12-09T08:00:30.000Z"), MADRID, { now: NOW })).toBe(
      "Ran once on Tue 9 Dec",
    );
    expect(
      doneReason(
        ended("end_date", "2025-12-01T07:00:00.000Z", {
          schedule: { cron: "0 8 * * *", timeZone: MADRID, endsOn: "2025-11-30" },
        }),
        MADRID,
        { now: NOW },
      ),
    ).toBe("Ended on Mon 1 Dec");
    expect(doneReason(ended("cancelled", "2025-12-10T09:30:00.000Z"), MADRID, { now: NOW })).toBe(
      "Cancelled on Wed 10 Dec",
    );
    // 23:30 UTC on the 9th is already the 10th in Madrid.
    expect(doneReason(ended("cancelled", "2025-12-09T23:30:00.000Z"), MADRID, { now: NOW })).toBe(
      "Cancelled on Wed 10 Dec",
    );
  });

  it("a missed once says when it was due", () => {
    const missed = ended("missed", "2025-12-08T15:10:00.000Z", {
      schedule: { kind: "once", runAt: "2025-12-08T09:00", timeZone: MADRID },
    });
    expect(doneReason(missed, MADRID, { now: NOW })).toBe(
      "Missed on Mon 8 Dec: the server wasn't running at 09:00.",
    );
    expect(doneReason(missed, MADRID, { now: NOW, deviceZone: NEW_YORK })).toBe(
      "Missed on Mon 8 Dec: the server wasn't running at 09:00 (Madrid).",
    );
  });

  it("is empty for an item that has not ended", () => {
    expect(doneReason(item(1), MADRID, { now: NOW })).toBe("");
  });
});

describe("ScheduledRow (UI-SPEC § 7.3)", () => {
  it("a reminder once: its data attributes, Reminder · Once and its next run", () => {
    const html = renderRow(item(1));
    expect(html).toContain('data-testid="scheduled-row"');
    expect(html).toContain(`data-automation-id="${id(1)}"`);
    expect(html).toContain('data-kind="reminder"');
    expect(html).toContain('data-schedule="once"');
    expect(html).not.toContain("data-ended");
    expect(textOf(html, "scheduled-row-summary")).toBe("Reminder · Once");
    expect(textOf(html, "scheduled-row-when")).toBe("Tue 16 Dec, 09:00");
    expect(html).toContain('aria-label="Call the accountant 1, Reminder, Once, next Tue 16 Dec, 09:00"');
    expect(html).toContain('aria-label="Options for Call the accountant 1"');
    expect(html).toContain('data-testid="scheduled-row-menu"');
    expect(html).not.toContain("scheduled-row-attention");
  });

  it("a repeating task with an end date and a model: Task · {cron sentence} · until {date} · {model label}", () => {
    const task = item(2, {
      actionKind: "agent_turn",
      name: "Morning summary",
      schedule: { cron: "0 8 * * 1-5", timeZone: MADRID, endsOn: "2026-01-31" },
      nextRunAt: "2025-12-11T07:00:00.000Z",
      model: { provider: "openai", modelId: "gpt-5.2" },
    });
    const html = renderRow(task);
    expect(html).toContain('data-kind="task"');
    expect(html).toContain('data-schedule="repeats"');
    expect(textOf(html, "scheduled-row-summary")).toBe(
      `Task · ${cronSentence("0 8 * * 1-5")} · until 31 Jan 2026 · GPT-5.2`,
    );
    expect(textOf(html, "scheduled-row-when")).toBe("Tomorrow, 08:00");
    // A model the catalog no longer lists reads as its id.
    const gone = renderRow({ ...task, model: { provider: "openai", modelId: "gpt-4.1" } });
    expect(textOf(gone, "scheduled-row-summary")).toMatch(/ · gpt-4\.1$/);
  });

  it("a board date task and a once task use their own icons' schedule kinds", () => {
    const board = renderRow(
      item(3, {
        actionKind: "agent_turn",
        schedule: {
          kind: "board_date",
          fieldKey: "inspection",
          offsetDays: 5,
          time: "09:00",
          timeZone: MADRID,
        },
        target: { kind: "board", conversationId: id(70), label: "Inspections" },
      }),
      "upcoming",
      ctx({ fieldLabel: () => "Inspection date" }),
    );
    expect(board).toContain('data-schedule="board_date"');
    expect(textOf(board, "scheduled-row-summary")).toBe(
      "Task · 5 days before «Inspection date» · Inspections",
    );
    expect(renderRow(item(4, { actionKind: "agent_turn" }))).toContain('data-kind="task"');
  });

  it("a paused row shows Paused instead of the time; needs attention says why", () => {
    const paused = renderRow(
      item(5, {
        actionKind: "agent_turn",
        schedule: { cron: "0 3 * * 1", timeZone: MADRID },
        status: "paused",
      }),
    );
    expect(paused).toContain('data-testid="automation-status"');
    expect(paused).toContain(">Paused<");
    expect(paused).not.toContain('data-testid="scheduled-row-when"');
    expect(paused).toMatch(/aria-label="Call the accountant 5, Task, [^"]+, paused"/);

    const attention = renderRow(
      item(6, {
        actionKind: "agent_turn",
        schedule: { cron: "30 1 * * *", timeZone: MADRID },
        status: "needs_attention",
      }),
    );
    expect(attention).toContain("Needs attention");
    expect(textOf(attention, "scheduled-row-attention")).toBe("Paused after 3 failed runs.");
  });

  it("a run skipped for its model says so (D-15: nothing falls back silently)", () => {
    const skipped = item(7, {
      actionKind: "agent_turn",
      schedule: { cron: "0 8 * * *", timeZone: MADRID },
      lastRun: { status: "skipped", reason: "model_not_allowed", at: "2025-12-10T07:00:00.000Z" },
    });
    expect(reasonLine(skipped)).toBe(
      "Last run skipped: its model is no longer allowed. Edit it to pick another.",
    );
    expect(textOf(renderRow(skipped), "scheduled-row-attention")).toBe(
      "Last run skipped: its model is no longer allowed. Edit it to pick another.",
    );
    const other = { status: "skipped", reason: "runs_per_day", at: "2025-12-10T07:00:00.000Z" } as const;
    expect(reasonLine({ ...skipped, lastRun: other })).toBeNull();
  });

  it("opens a recurring job's own history without treating each run as another job", () => {
    const lastRun = { status: "failed", at: "2025-12-10T08:00:00.000Z", reason: null } as const;
    const job = item(26, {
      actionKind: "agent_turn",
      schedule: { cron: "0 9 * * *", timeZone: MADRID },
      lastRun,
    });
    const html = renderRow(job);
    expect(html).toContain(
      'aria-label="Last run · Failed, Today, 09:00. Run history for Call the accountant 26"',
    );
    expect(html).toContain('data-testid="scheduled-row-history"');
    expect(renderRow({ ...job, actionKind: "reminder" })).not.toContain(
      'data-testid="scheduled-row-history"',
    );
    expect(renderRow({ ...job, lastRun: null })).not.toContain('data-testid="scheduled-row-history"');
  });

  it("a Done row: the end time, Ended and the reason", () => {
    const done = item(8, {
      endedAt: "2025-12-10T09:30:00.000Z",
      endReason: "cancelled",
      nextRunAt: null,
      canCancel: false,
    });
    const html = renderRow(done, "done");
    expect(html).toContain('data-ended="true"');
    expect(textOf(html, "scheduled-row-ended")).toBe("Ended");
    expect(textOf(html, "scheduled-row-when")).toBe("Today, 10:30");
    expect(textOf(html, "scheduled-row-reason")).toBe("Cancelled on Wed 10 Dec");
    expect(html).toContain(
      'aria-label="Call the accountant 8, Reminder, Once, ended, Cancelled on Wed 10 Dec"',
    );
  });

  it("times add the person's city when the device is elsewhere", () => {
    const html = renderRow(item(9), "upcoming", ctx({ deviceZone: NEW_YORK }));
    expect(textOf(html, "scheduled-row-when")).toBe("Tue 16 Dec, 09:00 (Madrid)");
  });

  it("summaries name the kind and the schedule", () => {
    expect(scheduledSummary(item(10), ctx())).toBe("Reminder · Once");
  });
});

describe("ScheduledRowMenu items (UI-SPEC § 7.4)", () => {
  const repeating = item(11, {
    actionKind: "agent_turn",
    schedule: { cron: "0 8 * * 1-5", timeZone: MADRID },
  });

  it("an upcoming repeating task: Edit…, Run history, Pause, Cancel…", () => {
    expect(scheduledMenuItems(repeating, "upcoming")).toEqual(["edit", "runs", "pause", "cancel"]);
    expect(scheduledMenuItems({ ...repeating, status: "paused" }, "upcoming")).toEqual([
      "edit",
      "runs",
      "resume",
      "cancel",
    ]);
    expect(scheduledMenuItems({ ...repeating, status: "needs_attention" }, "upcoming")).toEqual([
      "edit",
      "runs",
      "resume",
      "cancel",
    ]);
  });

  it("an upcoming reminder once: Edit… and Cancel… only", () => {
    expect(scheduledMenuItems(item(12), "upcoming")).toEqual(["edit", "cancel"]);
  });

  it("Done: Run history (tasks) and Delete…", () => {
    expect(scheduledMenuItems({ ...repeating, canCancel: false }, "done")).toEqual(["runs", "delete"]);
    expect(scheduledMenuItems({ ...item(13), canCancel: false }, "done")).toEqual(["delete"]);
  });
});

describe("ScheduledPage states (UI-SPEC § 7.5)", () => {
  it("empty Upcoming: Nothing scheduled with New reminder and New task inside the empty state", () => {
    const html = renderPage("upcoming", { data: [] });
    expect(html).toContain('data-page="scheduled"');
    expect(html.match(/<h1[^>]*>(.*?)<\/h1>/)?.[1]).toContain(">Jobs<");
    expect(html).toContain('aria-label="Jobs"');
    const empty = html.slice(html.indexOf('data-testid="scheduled-empty"'));
    expect(empty).toContain("Nothing scheduled");
    expect(empty).toContain("Ask Nova to remind you, or set a reminder or a task here.");
    expect(empty).toContain('data-testid="scheduled-new-reminder"');
    expect(empty).toContain('data-testid="scheduled-new-task"');
    // One place per thing: the band holds no second pair.
    expect(count(html, 'data-testid="scheduled-new-reminder"')).toBe(1);
    expect(count(html, 'data-testid="scheduled-new-task"')).toBe(1);
    expect(html).not.toContain('data-testid="scheduled-new"');
  });

  it("empty Done: Nothing has ended yet.", () => {
    const html = renderPage("done", { data: [] });
    expect(textOf(html, "scheduled-empty")).toBe("Nothing has ended yet.");
    expect(html).toContain('data-testid="scheduled-new-reminder"');
  });

  it("loading: 4 skeleton rows", () => {
    const html = renderPage("upcoming", { pending: true });
    const loading = html.slice(html.indexOf('data-testid="scheduled-loading"'));
    expect(count(loading, "data-skeleton")).toBe(4);
  });

  it("error: Couldn't load your scheduled items. with Try again", () => {
    const html = renderPage("upcoming", { error: true });
    const error = html.slice(html.indexOf('data-testid="scheduled-error"'));
    expect(error).toContain("Couldn&#x27;t load your scheduled items.");
    expect(error).toContain("Try again");
  });

  it("populated: the rows in the API's order, the band's New task and New reminder, the footer", () => {
    const html = renderPage("upcoming", {
      data: [item(20), item(21, { actionKind: "agent_turn", status: "paused" })],
    });
    expect([...html.matchAll(/data-automation-id="([^"]+)"/g)].map((m) => m[1])).toEqual([id(20), id(21)]);
    expect(count(html, 'data-testid="scheduled-new-reminder"')).toBe(1);
    expect(count(html, 'data-testid="scheduled-new-task"')).toBe(1);
    // Below 640 the pair folds into one "New" button.
    expect(html).toContain('aria-label="New"');
    expect(html).toContain("Webhook and mail automations are in Bots › Automations.");
    expect(html).toContain('href="/bots/automations"');
    expect(html).toContain('data-testid="scheduled-tabs"');
  });

  it("offers a recurring filter only for mixed schedules and keeps identical titles separate", () => {
    const recurring = item(22, {
      name: "Brief",
      actionKind: "agent_turn",
      schedule: { cron: "0 9 * * *", timeZone: MADRID },
    });
    const once = item(23, { name: "Brief" });
    const mixed = renderPage("upcoming", { data: [once, recurring] });
    expect(mixed).toContain('data-testid="scheduled-recurring"');
    expect(mixed).toContain('aria-pressed="false"');
    expect(count(mixed, 'data-testid="scheduled-row"')).toBe(2);
    expect(renderPage("upcoming", { data: [once] })).not.toContain('data-testid="scheduled-recurring"');
    expect(renderPage("upcoming", { data: [recurring] })).not.toContain('data-testid="scheduled-recurring"');
  });

  it("?tab= is the tab; anything else is Upcoming", () => {
    expect(scheduledTabOf("done")).toBe("done");
    expect(scheduledTabOf("upcoming")).toBe("upcoming");
    expect(scheduledTabOf("all")).toBe("upcoming");
    expect(scheduledTabOf(null)).toBe("upcoming");
  });
});

describe("Cancel's stale answer (T-0724-37-T)", () => {
  it("409 automation_ended reads as already ended, nothing else does", () => {
    expect(isEndedError(new ApiRequestError(409, "automation_ended", "ended"))).toBe(true);
    expect(isEndedError(new ApiRequestError(409, "version", "changed"))).toBe(false);
    expect(isEndedError(new ApiRequestError(404, "not_found", "gone"))).toBe(false);
    expect(isEndedError(new Error("boom"))).toBe(false);
  });
});

it("a Files deep link opens only an item of the selected agent and tab", () => {
  const id = "01a11635-d6e7-7c87-9f17-0000000000f1";
  expect(scheduledTaskOf(id, [{ id }])).toBe(id);
  expect(scheduledTaskOf(id, [])).toBeNull();
  expect(scheduledTaskOf(null, [{ id }])).toBeNull();
});

it("ADR-0157: a watch says what it is and its limits in its row", () => {
  const watch = item(77, {
    actionKind: "agent_turn",
    name: "Important mail",
    schedule: { cron: "0 9-18 * * 1-5", timeZone: MADRID },
    watch: { quiet: { from: "21:00", to: "08:00" }, alertsPerDay: 3, summaryAt: "08:30" },
  });
  expect(scheduledSummary(watch, ctx())).toMatch(
    /^Watch · .+ · Up to 3 alerts a day · summary at 8:30 AM · quiet 9:00 PM to 8:00 AM$/,
  );
  expect(scheduledSummary({ ...watch, watch: null }, ctx())).toMatch(/^Task · /);
});
