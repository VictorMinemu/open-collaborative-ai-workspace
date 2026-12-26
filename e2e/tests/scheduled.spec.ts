import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, SAM } from "../support/actors";
import {
  type AgentRef,
  clearAllAutomations,
  exchange,
  freshNamedAgent,
  reviewScreen,
  startCell,
} from "../support/agent-section";
import { fixedEntry, inboxItem } from "../support/approvals-notices";
import { addBot, waitBotReady } from "../support/automations";
import { cellToken, freshTeamBot } from "../support/bot-tools";
import type { FakeCellPlugin } from "../support/fake-cell-plugin";
import {
  agentReminder,
  boardWithDateField,
  boardWithoutDateField,
  channelOf,
  configureAnthropic,
  HAIKU,
  localDay,
  localTime,
  modelPerAutomationOn,
  openNew,
  openScheduled,
  pick,
  SONNET,
  scheduledRow,
  seedEndedAutomation,
  setTimeZone,
  zoneContext,
} from "../support/scheduled";
import { startFakeDevice } from "../support/work-zone-device";
import { ADMIN } from "./env";

/**
 * Scheduled end to end (07.24, AGS2-04, AGS2-05; D-13…D-20, D-26, D-34). On the real stack with the fake cell, at 390
 * and 1440: Sam opens his personal agent's Jobs page from Tools, creates a reminder through the
 * editor the page opens and cancels it (the tracer); Nova creates a reminder with `ocw_reminder_create` and proposes a
 * task Sam approves from Approvals; Sam cancels one and finds it under Done; Sam sets a Before a date task on a board's
 * date field (the board is only the source: each card opens a new chat with him); a team bot's automation runs once
 * from Bots › Automations while its untouched Repeats form saves exactly the 07.23 body; and with the browser in New
 * York while Sam's zone is Madrid, the profile offers the device's zone and every time reads in Madrid with
 * " (Madrid)". Every request is the browser's own or the fake cell's plugin body: the API decides owners, proposals,
 * cancels and boards. Browsers run in Madrid (`zoneContext`) unless a journey says otherwise, so times are exact.
 */

test.describe.configure({ mode: "serial" });

const MADRID = "Europe/Madrid";
const NEW_YORK = "America/New_York";

let admin: APIRequestContext;
let sam: APIRequestContext;
let samId: string;

test.beforeAll(async () => {
  expect(cellToken(), "OCW_CELL_TOKEN is configured").not.toBe("");
  admin = await apiAs(ADMIN);
  samId = await ensureMember(admin, SAM, "developer");
  sam = await apiAs(SAM);
  // D-18: Sam's own zone is Madrid; every journey reads times there.
  await setTimeZone(sam, MADRID);
});

test.afterAll(async () => {
  await sam?.dispose();
  await admin?.dispose();
});

const mobileOf = (project: string) => project === "mobile";

/** Every automation gone, and Sam's only personal agent recreated as Nova (no chats or reminders from earlier runs). */
async function freshNova(): Promise<AgentRef> {
  await clearAllAutomations();
  return freshNamedAgent(sam, samId, "Nova", "rose");
}

/** Clicks one option of the editor's When kind (a native radio group in the segmented look). */
async function whenKind(editor: Locator, value: "once" | "repeats" | "board_date"): Promise<void> {
  await editor.locator(`[data-testid="when-kind"] label[data-value="${value}"]`).click();
  await expect(editor.locator(`[data-testid="when-kind"] input[value="${value}"]`)).toBeChecked();
}

/** Presses the editor's create button and returns the new automation's id (201). */
async function submitCreate(page: Page, editor: Locator, label: string): Promise<string> {
  const submit = editor.getByTestId("automation-submit");
  await expect(submit).toHaveText(label);
  const created = page.waitForResponse(
    (r) => r.url().endsWith("/api/v1/automations") && r.request().method() === "POST",
  );
  await submit.click();
  const res = await created;
  expect(res.status(), await res.text()).toBe(201);
  await expect(editor).toBeHidden();
  return ((await res.json()) as { automation: { id: string } }).automation.id;
}

/** Cancel… from the row menu, confirmed: the row leaves Upcoming with the success toast. */
async function cancelFromMenu(page: Page, row: Locator, name: string, kind: "reminder" | "task") {
  await row.getByTestId("scheduled-row-menu").click();
  await page.getByTestId("scheduled-menu-cancel").click();
  const dialog = page.getByTestId("scheduled-cancel-dialog");
  await expect(dialog).toContainText(`Cancel “${name}”?`);
  await expect(dialog).toContainText("It won't run again and moves to Done.");
  await expect(dialog.getByTestId("scheduled-cancel-keep")).toBeFocused();
  await expect(dialog.getByTestId("scheduled-cancel-confirm")).toHaveText(`Cancel ${kind}`);
  await dialog.getByTestId("scheduled-cancel-confirm").click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(`Cancelled “${name}”.`)).toBeVisible();
  await expect(row).toHaveCount(0);
}

const CANCELLED_ON = /Cancelled on (Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} [A-Z][a-z]{2}/;

test("tracer: Sam creates a reminder from his agent's Jobs page and cancels it", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const mobile = mobileOf(info.project.name);
  const agent = await freshNova();
  const name = `Call the accountant ${randomUUID().slice(0, 6)}`;

  const { context, page } = await zoneContext(browser, MADRID, { project: info.project.name });
  try {
    // ---- Tools opens the agent's Jobs page, empty
    await page.goto(`${BASE_URL}/agent/${agent.id}`);
    // A wide screen opens the agent's newest chat first (07.23); the entry is pressed once that has happened.
    if (!mobile) await expect(page).toHaveURL(new RegExp(`/agent/${agent.id}/c/`), { timeout: 15_000 });
    const entry = fixedEntry(page, "scheduled");
    await expect(entry).toBeHidden();
    await page.getByTestId("agent-more-tools").click();
    await expect(entry).toHaveAccessibleName("Jobs", { timeout: 15_000 });
    await entry.click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/scheduled`);
    await expect(page.getByTestId("agent-page")).toHaveAttribute("data-page", "scheduled");
    if (!mobile) await expect(fixedEntry(page, "scheduled")).toHaveAttribute("aria-current", "page");
    const empty = page.getByTestId("scheduled-empty");
    await expect(empty).toContainText("Nothing scheduled");

    // ---- New reminder opens the editor preset: Remind me, Once, tomorrow 09:00
    const editor = await openNew(page, "reminder");
    await expect(editor.getByTestId("automation-editor-title")).toHaveText("New reminder");
    await expect(editor.locator('[data-testid="automation-action"] input[value="reminder"]')).toBeChecked();
    await expect(editor.locator('[data-testid="when-kind"] input[value="once"]')).toBeChecked();
    await expect(editor.getByTestId("once-time")).toHaveValue("09:00");
    await editor.getByTestId("automation-name-input").fill(name);
    const id = await submitCreate(page, editor, "Create reminder");

    // ---- One reminder under Upcoming, next run tomorrow at 09:00 in Sam's zone
    const row = scheduledRow(page, id);
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute("data-kind", "reminder");
    await expect(row).toHaveAttribute("data-schedule", "once");
    await expect(row).not.toHaveAttribute("data-ended", /.*/);
    await expect(row).toContainText(name);
    await expect(row).toContainText("Reminder · Once");
    await expect(row.getByTestId("scheduled-row-when")).toHaveText("Tomorrow, 09:00");

    // ---- Cancel… from the row menu, confirmed
    await cancelFromMenu(page, row, name, "reminder");
    await expect(page.getByTestId("scheduled-empty")).toContainText("Nothing scheduled");

    // ---- Done lists it, ended, with why
    await page.getByTestId("scheduled-tabs").getByRole("tab", { name: "Done" }).click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/scheduled?tab=done`);
    const done = scheduledRow(page, id);
    await expect(done).toBeVisible();
    await expect(done).toHaveAttribute("data-ended", "true");
    await expect(done).toContainText("Ended");
    await expect(done).toContainText(CANCELLED_ON);
  } finally {
    await context.close();
  }
});

test("Nova sets a reminder and proposes a task with ocw_reminder_create; Sam approves the task and cancels the reminder", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const agent = await freshNova();
  const tag = randomUUID().slice(0, 6);
  const reminderName = `Call the accountant ${tag}`;
  const taskName = `Morning summary ${tag}`;
  const tomorrow = localDay(MADRID, 1);
  const cell: FakeCellPlugin = await startCell();
  const { context, page } = await zoneContext(browser, MADRID, { project: info.project.name });
  try {
    const say = (body: string) => exchange(sam, agent.dmId, body);
    // ---- (a) a notice reminder: created at once, as Sam's, for tomorrow at 10:00 in his zone
    const notice = await agentReminder(say, cell, agent.id, {
      kind: "notice",
      name: reminderName,
      note: "Ask about the Q4 invoice.",
      when: { kind: "once", runAt: `${tomorrow}T10:00`, timeZone: MADRID },
    });
    expect(notice.status).toBe("created");
    const reminderId = notice.automationId as string;
    // ---- (b) an agent run: only a proposal, Sam decides it
    const task = await agentReminder(say, cell, agent.id, {
      kind: "agent_run",
      name: taskName,
      prompt: "Summarise what needs me today.",
      when: { cron: "0 8 * * 1-5", timeZone: MADRID },
    });
    expect(task.status).toBe("proposed");
    const approvalId = task.approvalId as string;

    await openScheduled(page, agent.id);
    const reminder = scheduledRow(page, reminderId);
    await expect(reminder).toHaveAttribute("data-kind", "reminder");
    await expect(reminder).toHaveAttribute("data-schedule", "once");
    await expect(reminder).toContainText(reminderName);
    await expect(reminder).toContainText("Reminder · Once");
    await expect(reminder.getByTestId("scheduled-row-when")).toHaveText("Tomorrow, 10:00");
    // Nothing is scheduled for the proposal until Sam approves it.
    await expect(page.getByTestId("scheduled-row").filter({ hasText: taskName })).toHaveCount(0);

    // ---- Approvals: the proposal is an Automation item, created in place once Sam confirms
    await page.goto(`${BASE_URL}/agent/approvals`);
    const item = inboxItem(page, approvalId);
    await expect(item).toBeVisible({ timeout: 20_000 });
    await expect(item).toHaveAttribute("data-kind", "automation.create");
    await item.getByTestId("approval-item-approve").click();
    const confirm = page.getByTestId("approval-item-confirm");
    await expect(confirm).toContainText(`Create “${taskName}”?`);
    await confirm.getByTestId("approval-item-confirm-submit").click();
    await expect(confirm).toBeHidden();
    await expect(item).toHaveCount(0);

    // ---- The task is now under Upcoming, beside the reminder
    await openScheduled(page, agent.id);
    const taskRow = page.getByTestId("scheduled-row").filter({ hasText: taskName });
    await expect(taskRow).toHaveCount(1, { timeout: 15_000 });
    await expect(taskRow).toHaveAttribute("data-kind", "task");
    await expect(taskRow).toHaveAttribute("data-schedule", "repeats");
    await expect(taskRow).toContainText("Task · ");

    // ---- (c) Cancel… on the reminder: it moves to Done, cancelled today
    await cancelFromMenu(page, scheduledRow(page, reminderId), reminderName, "reminder");
    await expect(taskRow).toBeVisible();
    await page.getByTestId("scheduled-tabs").getByRole("tab", { name: "Done" }).click();
    const done = scheduledRow(page, reminderId);
    await expect(done).toHaveAttribute("data-ended", "true");
    await expect(done).toContainText(CANCELLED_ON);
    await expect(page.getByTestId("scheduled-row").filter({ hasText: taskName })).toHaveCount(0);
  } finally {
    await context.close();
    await cell.stop();
  }
});

test("Sam sets a Before a date task on a board's date field; each card opens a new chat with him", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const agent = await freshNova();
  const board = await boardWithDateField(admin, "inspections", [sam]);
  const name = `Pre-report check ${randomUUID().slice(0, 6)}`;
  const { context, page } = await zoneContext(browser, MADRID, { project: info.project.name });
  try {
    await openScheduled(page, agent.id);
    const editor = await openNew(page, "task");
    await expect(editor.getByTestId("automation-editor-title")).toHaveText("New task");
    await editor.getByTestId("automation-name-input").fill(name);
    await editor
      .getByTestId("automation-instructions")
      .fill("Check the inspection's paperwork and tell me what is missing.");
    await whenKind(editor, "board_date");
    const fields = editor.getByTestId("board-date-fields");
    await pick(page, fields.getByTestId("board-date-board"), board.name);
    await pick(page, fields.getByTestId("board-date-field"), board.fieldLabel);
    await fields.getByTestId("board-date-offset").fill("5");
    await fields.getByTestId("board-date-time").fill("09:00");
    await expect(fields.getByTestId("board-date-zone")).toHaveValue(MADRID);
    await expect(fields.getByTestId("board-date-preview")).toContainText(
      `Every day at 09:00, Nova checks «${board.name}» for cards whose «${board.fieldLabel}» is in 5 days and runs once for each card.`,
    );
    // D-34: the board is only the source; Deliver to gives way to one line and no target is picked.
    await expect(editor.getByTestId("automation-board-date-line")).toHaveText(
      "Each card opens a new chat with you.",
    );
    await expect(editor.getByTestId("target-picker")).toHaveCount(0);
    await expect(editor.getByTestId("automation-model")).toHaveCount(0);
    const id = await submitCreate(page, editor, "Create task");

    const row = scheduledRow(page, id);
    await expect(row).toHaveAttribute("data-kind", "task");
    await expect(row).toHaveAttribute("data-schedule", "board_date");
    await expect(row.getByTestId("scheduled-row-summary")).toContainText(
      `Task · 5 days before «${board.fieldLabel}» · ${board.name}`,
    );
  } finally {
    await context.close();
  }
});

test("a team bot's automation runs once from Bots › Automations; its untouched Repeats form saves the 07.23 body", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  await clearAllAutomations();
  const cell = await startCell();
  const tag = randomUUID().slice(0, 6);
  const { context, page } = await zoneContext(browser, MADRID, { project: info.project.name, user: ADMIN });
  try {
    await setTimeZone(admin, MADRID);
    const botId = await freshTeamBot(admin, "Ledger");
    await waitBotReady(admin, botId);
    const ops = await channelOf(admin, "ops-desk");
    await addBot(admin, ops.id, botId);
    const intake = await boardWithoutDateField(admin, "intake");
    await addBot(admin, intake.id, botId);
    const tomorrow = localDay(MADRID, 1);

    // ---- (e) Schedule → Once, with its preview, into a channel; no Model section and no forced-chat note
    await page.goto(`${BASE_URL}/bots/automations?new=1`);
    let editor = page.getByTestId("automation-editor");
    await expect(editor.getByTestId("automation-editor-title")).toHaveText("New automation");
    const once = `Quarter close ${tag}`;
    await editor.getByTestId("automation-name-input").fill(once);
    await pick(page, editor.getByTestId("automation-bot"), "Ledger");
    await editor.getByTestId("automation-instructions").fill("Post the quarter-close checklist.");
    await expect(editor.locator('[data-testid="when-kind"] input[value="repeats"]')).toBeChecked();
    await whenKind(editor, "once");
    await editor.getByTestId("once-date").fill(tomorrow);
    await editor.getByTestId("once-time").fill("09:00");
    await expect(editor.getByTestId("once-zone")).toHaveValue(MADRID);
    await expect(editor.getByTestId("once-preview")).toHaveText(
      /^Runs once on (Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} [A-Z][a-z]{2} at 09:00\.$/,
    );
    await pick(page, editor.getByTestId("target-channel"), `#${ops.name}`);
    await expect(editor.getByTestId("automation-model")).toHaveCount(0);
    await expect(editor.getByTestId("automation-model-note")).toHaveCount(0);

    // ---- Before a date on a board without date fields: the Date field is disabled with its hint (D-17)
    await whenKind(editor, "board_date");
    const fields = editor.getByTestId("board-date-fields");
    await pick(page, fields.getByTestId("board-date-board"), new RegExp(`^#?${intake.name}$`));
    await expect(fields.getByTestId("board-date-field")).toBeDisabled();
    await expect(fields).toContainText("This board has no date fields. Add one in the board's fields.");
    await whenKind(editor, "once");
    await editor.getByTestId("once-date").fill(tomorrow);
    await editor.getByTestId("once-time").fill("09:00");
    await expect(editor.getByTestId("target-channel")).toContainText(ops.name);

    const created = page.waitForRequest(
      (r) => r.url().endsWith("/api/v1/automations") && r.method() === "POST",
    );
    const onceId = await submitCreate(page, editor, "Create automation");
    const body = (await created).postDataJSON() as { trigger: { schedule: Record<string, unknown> } };
    expect(body.trigger.schedule).toEqual({ kind: "once", runAt: `${tomorrow}T09:00`, timeZone: MADRID });
    const onceRow = page.locator(`[data-testid="automation-row"]`).filter({ hasText: once });
    await expect(onceRow.getByTestId("automation-when")).toHaveText(/^Once on .+, 09:00$/);
    expect(onceId).not.toBe("");

    // ---- The untouched Repeats form: exactly the 07.23 schedule body, no kind, no end, no model, no delivery
    await page.goto(`${BASE_URL}/bots/automations?new=1`);
    editor = page.getByTestId("automation-editor");
    await expect(editor.getByTestId("automation-editor-title")).toHaveText("New automation");
    const repeats = `Weekly close ${tag}`;
    await editor.getByTestId("automation-name-input").fill(repeats);
    await pick(page, editor.getByTestId("automation-bot"), "Ledger");
    await editor.getByTestId("automation-instructions").fill("Post the weekly close.");
    await pick(page, editor.getByTestId("target-channel"), `#${ops.name}`);
    const sent = page.waitForRequest((r) => r.url().endsWith("/api/v1/automations") && r.method() === "POST");
    await submitCreate(page, editor, "Create automation");
    const repeatBody = (await sent).postDataJSON() as Record<string, unknown> & {
      trigger: { kind: string; schedule: Record<string, unknown> };
    };
    expect(Object.keys(repeatBody.trigger.schedule).sort()).toEqual(["cron", "timeZone"]);
    expect(repeatBody.trigger.schedule.timeZone).toBe(MADRID);
    for (const key of ["model", "dmDelivery", "actionKind", "reminderNote"]) {
      expect(repeatBody, `no ${key}`).not.toHaveProperty(key);
    }
    const repeatRow = page.locator(`[data-testid="automation-row"]`).filter({ hasText: repeats });
    await expect(repeatRow.getByTestId("automation-when")).toHaveText("Fridays at 5:00 PM");
  } finally {
    await context.close();
    await cell.stop();
  }
});

test("with the browser in New York and Sam's zone Madrid, the profile, the Once form and the list read Madrid", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const agent = await freshNova();
  await setTimeZone(sam, MADRID);
  const tomorrow = localDay(MADRID, 1);
  const created = await sam.post("/api/v1/automations", {
    data: {
      name: "Call the accountant",
      agentId: agent.id,
      actionKind: "reminder",
      instructions: "",
      trigger: { kind: "schedule", schedule: { kind: "once", runAt: `${tomorrow}T10:00`, timeZone: MADRID } },
      target: { kind: "dm" },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const id = ((await created.json()) as { automation: { id: string } }).automation.id;

  const { context, page } = await zoneContext(browser, NEW_YORK, { project: info.project.name });
  try {
    // ---- The profile keeps Madrid and offers the device's zone (D-32)
    await page.goto(`${BASE_URL}/settings/profile`);
    await expect(page.getByTestId("profile-time-zone")).toHaveValue(MADRID, { timeout: 20_000 });
    await expect(page.getByTestId("profile-time-zone-device")).toHaveText(
      `Use this device's time zone (${NEW_YORK})`,
    );

    // ---- The list reads Madrid times with the city (B4)
    await openScheduled(page, agent.id);
    await expect(scheduledRow(page, id).getByTestId("scheduled-row-when")).toHaveText(
      "Tomorrow, 10:00 (Madrid)",
    );

    // ---- A new reminder's Once form starts in Sam's zone, not the browser's (D-18)
    const editor = await openNew(page, "reminder");
    await expect(editor.getByTestId("once-zone")).toHaveValue(MADRID);
    await expect(editor.getByTestId("once-time")).toHaveValue("09:00");
    await expect(editor.getByTestId("once-preview")).toHaveText(
      /^Reminds you once on (Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} [A-Z][a-z]{2} at 09:00\.$/,
    );
    // Stored zones are never moved by the browser's: still Madrid on the server.
    const me = (await (await sam.get("/api/v1/me")).json()) as { timeZone: string | null };
    expect(me.timeZone).toBe(MADRID);
  } finally {
    await context.close();
  }
});

// ---------------------------------------------------------------- the twelve review screens (AGS2-06)

/**
 * UI-SPEC § Screenshots to take, the scheduling rows: each test seeds exactly what its screens show (through the API as
 * Sam or the admin, or the browser's own editor), then `reviewScreen` checks axe, names, sideways scroll and (below
 * 1024) 44 px targets under `touch` in light and dark, and saves `<name>-<390|1440>[-dark].png`.
 */
test.describe("screens", () => {
  /** One automation of `api`, created through `POST /automations` (201); its id. */
  async function create(api: APIRequestContext, data: Record<string, unknown>): Promise<string> {
    const res = await api.post("/api/v1/automations", { data });
    expect(res.status(), `create ${String(data.name)}: ${await res.text()}`).toBe(201);
    return ((await res.json()) as { automation: { id: string } }).automation.id;
  }

  const reminderBody = (agentId: string, name: string, runAt: string, note?: string) => ({
    name,
    agentId,
    actionKind: "reminder",
    instructions: "",
    ...(note ? { reminderNote: note } : {}),
    trigger: { kind: "schedule", schedule: { kind: "once", runAt, timeZone: MADRID } },
    target: { kind: "dm" },
  });

  const taskBody = (agentId: string, name: string, schedule: Record<string, unknown>) => ({
    name,
    agentId,
    instructions: "Summarise what needs me today.",
    trigger: { kind: "schedule", schedule: { timeZone: MADRID, ...schedule } },
    target: { kind: "dm" },
    dmDelivery: "new_chat",
  });

  test("0724-scheduled: empty, Upcoming, the row menu, Cancel and Done", async ({ browser }, info) => {
    test.setTimeout(300_000);
    const agent = await freshNova();
    const board = await boardWithDateField(admin, "inspections", [sam]);
    const withModel = await modelPerAutomationOn(sam);
    if (withModel) await configureAnthropic(admin, [SONNET.modelId, HAIKU.modelId]);
    const { context, page } = await zoneContext(browser, MADRID, { project: info.project.name });
    try {
      // ---- Nothing scheduled, with both buttons
      await openScheduled(page, agent.id);
      const empty = page.getByTestId("scheduled-empty");
      await expect(empty.getByTestId("scheduled-new-reminder")).toBeVisible();
      await expect(empty.getByTestId("scheduled-new-task")).toBeVisible();
      await reviewScreen(page, "0724-scheduled-empty");

      // ---- Upcoming: a once reminder, a repeating task until a day with its model, a before-a-date task, a paused one
      await create(sam, reminderBody(agent.id, "Call the accountant", `${localDay(MADRID, 2)}T09:00`));
      const morning = await create(sam, {
        ...taskBody(agent.id, "Morning summary", { cron: "0 8 * * 1-5", endsOn: localDay(MADRID, 50) }),
        ...(withModel ? { model: HAIKU } : {}),
      });
      await create(sam, {
        name: "Pre-report check",
        agentId: agent.id,
        instructions: "Check the inspection's paperwork and tell me what is missing.",
        trigger: {
          kind: "schedule",
          schedule: {
            kind: "board_date",
            fieldKey: board.fieldKey,
            offsetDays: 5,
            time: "09:00",
            timeZone: MADRID,
          },
        },
        target: { kind: "board", conversationId: board.id },
      });
      const weekly = await create(sam, taskBody(agent.id, "Weekly review", { cron: "0 17 * * 5" }));
      const paused = await sam.post(`/api/v1/automations/${weekly}/pause`);
      expect(paused.ok(), `pause: ${paused.status()}`).toBe(true);

      await openScheduled(page, agent.id);
      await expect(page.getByTestId("scheduled-row")).toHaveCount(4);
      const summary = scheduledRow(page, morning).getByTestId("scheduled-row-summary");
      await expect(summary).toContainText("Task · Weekdays at 8:00 AM · until ");
      if (withModel) await expect(summary).toContainText("Haiku");
      await expect(page.getByTestId("scheduled-row").filter({ hasText: "Pre-report check" })).toContainText(
        `5 days before «${board.fieldLabel}» · ${board.name}`,
      );
      await expect(scheduledRow(page, weekly)).toContainText("Paused");
      await reviewScreen(page, "0724-scheduled");

      // ---- The row menu of the repeating task (a sheet at 390)
      await scheduledRow(page, morning).getByTestId("scheduled-row-menu").click();
      const menu = page.getByTestId("scheduled-row-menu-content");
      await expect(menu).toBeVisible();
      for (const item of ["edit", "runs", "pause", "cancel"]) {
        await expect(page.getByTestId(`scheduled-menu-${item}`)).toBeVisible();
      }
      await reviewScreen(page, "0724-scheduled-menu", { touch: menu });

      // ---- Cancel… asks first; Keep it leaves it scheduled
      await page.getByTestId("scheduled-menu-cancel").click();
      const dialog = page.getByTestId("scheduled-cancel-dialog");
      await expect(dialog).toContainText("Cancel “Morning summary”?");
      await expect(dialog.getByTestId("scheduled-cancel-keep")).toBeFocused();
      await reviewScreen(page, "0724-scheduled-cancel", { touch: dialog });
      await dialog.getByTestId("scheduled-cancel-keep").click();
      await expect(dialog).toBeHidden();
      await expect(scheduledRow(page, morning)).toBeVisible();

      // ---- Done: ran once, ended on its day, cancelled (the real route) and missed (D-26)
      const day = 86_400_000;
      const now = Date.now();
      await seedEndedAutomation(sam, {
        body: reminderBody(agent.id, "Renew the parking permit", `${localDay(MADRID, 1)}T09:00`),
        endReason: "once",
        endedAt: new Date(now - 2 * day),
        pastRunOnceAt: new Date(now - 2 * day),
      });
      await seedEndedAutomation(sam, {
        body: taskBody(agent.id, "Daily stand-up notes", {
          cron: "0 9 * * 1-5",
          endsOn: localDay(MADRID, 7),
        }),
        endReason: "end_date",
        endedAt: new Date(now - 5 * day),
        pastEndsOn: localDay(MADRID, -6),
      });
      const dinner = await create(
        sam,
        reminderBody(agent.id, "Book the team dinner", `${localDay(MADRID, 3)}T18:00`),
      );
      const cancelled = await sam.post(`/api/v1/automations/${dinner}/cancel`);
      expect(cancelled.ok(), `cancel: ${cancelled.status()}`).toBe(true);
      await seedEndedAutomation(sam, {
        body: reminderBody(
          agent.id,
          "Pay the electricity bill",
          `${localDay(MADRID, 0, new Date(now + 10 * 60_000))}T${localTime(MADRID, 10)}`,
        ),
        endReason: "missed",
        endedAt: new Date(now - day + 7 * 3_600_000),
        pastRunOnceAt: new Date(now - day),
      });
      await openScheduled(page, agent.id, "done");
      const done = page.getByTestId("scheduled-row");
      await expect(done).toHaveCount(4);
      await expect(done.filter({ hasText: "Renew the parking permit" })).toContainText("Ran once on ");
      await expect(done.filter({ hasText: "Daily stand-up notes" })).toContainText("Ended on ");
      await expect(done.filter({ hasText: "Book the team dinner" })).toContainText(CANCELLED_ON);
      await expect(done.filter({ hasText: "Pay the electricity bill" })).toContainText(
        /Missed on .+: the server wasn't running at \d{2}:\d{2}\./,
      );
      await reviewScreen(page, "0724-scheduled-done");
    } finally {
      await context.close();
    }
  });

  test("0724-form: New reminder, Repeats with Ends on and a model, Before a date", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const agent = await freshNova();
    const board = await boardWithDateField(admin, "inspections", [sam]);
    const withModel = await modelPerAutomationOn(sam);
    if (withModel) await configureAnthropic(admin, [SONNET.modelId, HAIKU.modelId]);
    const { context, page } = await zoneContext(browser, MADRID, { project: info.project.name });
    try {
      // ---- New reminder: Remind me + Once with its preview
      await openScheduled(page, agent.id);
      let editor = await openNew(page, "reminder");
      await editor.getByTestId("automation-name-input").fill("Call the accountant");
      await editor.getByTestId("automation-reminder-note").fill("Ask about the Q4 invoice.");
      await expect(editor.getByTestId("once-preview")).toHaveText(/^Reminds you once on .+ at 09:00\.$/);
      await expect(editor.getByTestId("automation-reminder-line")).toBeVisible();
      await editor.getByTestId("once-preview").scrollIntoViewIfNeeded();
      await reviewScreen(page, "0724-form-reminder", { touch: editor });

      // ---- New task: Repeats + Ends on (+ a model of its own, which forces a new chat each run)
      await openScheduled(page, agent.id);
      editor = await openNew(page, "task");
      await editor.getByTestId("automation-name-input").fill("Morning summary");
      await editor.getByTestId("automation-instructions").fill("Summarise what needs me today.");
      await whenKind(editor, "repeats");
      await editor.getByTestId("ends-on-input").fill(localDay(MADRID, 50));
      await expect(editor.getByTestId("ends-on-last")).toContainText("Last run on ");
      if (withModel) {
        await pick(page, editor.getByTestId("automation-model-select"), /Haiku/);
        await expect(editor.getByTestId("automation-model-note")).toHaveText(
          "A model of its own needs its own chat, so each run opens a new chat.",
        );
      } else {
        await expect(editor.getByTestId("automation-model")).toHaveCount(0);
      }
      await editor.getByTestId("ends-on").scrollIntoViewIfNeeded();
      await reviewScreen(page, "0724-form-repeats", { touch: editor });

      // ---- New task: Before a date on the board's date field; the board is only the source (D-34)
      await openScheduled(page, agent.id);
      editor = await openNew(page, "task");
      await editor.getByTestId("automation-name-input").fill("Pre-report check");
      await editor
        .getByTestId("automation-instructions")
        .fill("Check the inspection's paperwork and tell me what is missing.");
      await whenKind(editor, "board_date");
      const fields = editor.getByTestId("board-date-fields");
      await pick(page, fields.getByTestId("board-date-board"), board.name);
      await pick(page, fields.getByTestId("board-date-field"), board.fieldLabel);
      await fields.getByTestId("board-date-offset").fill("5");
      await fields.getByTestId("board-date-time").fill("09:00");
      await expect(fields.getByTestId("board-date-preview")).toContainText(
        "is in 5 days and runs once for each card.",
      );
      const line = editor.getByTestId("automation-board-date-line");
      await line.scrollIntoViewIfNeeded();
      await expect(line).toHaveText("Each card opens a new chat with you.");
      await expect(line).toBeVisible();
      await reviewScreen(page, "0724-form-board-date", { touch: editor });
    } finally {
      await context.close();
    }
  });

  test("0724-form-model-refused: a saved model the admin no longer allows", async ({ browser }, info) => {
    test.setTimeout(180_000);
    test.skip(!(await modelPerAutomationOn(sam)), "D-24 hidden branch: no Model section");
    const agent = await freshNova();
    await configureAnthropic(admin, [SONNET.modelId, HAIKU.modelId]);
    const id = await create(sam, {
      ...taskBody(agent.id, "Morning summary", { cron: "0 8 * * 1-5" }),
      model: HAIKU,
    });
    // The admin narrows the catalog: Haiku is no longer allowed for bots.
    await configureAnthropic(admin, [SONNET.modelId]);
    const { context, page } = await zoneContext(browser, MADRID, { project: info.project.name });
    try {
      await openScheduled(page, agent.id);
      await scheduledRow(page, id).getByTestId("scheduled-row-open").click();
      const editor = page.getByTestId("automation-editor");
      await expect(editor).toBeVisible();
      const model = editor.getByTestId("automation-model");
      await expect(model.getByTestId("automation-model-select")).toContainText("(no longer allowed)");
      await expect(model).toContainText("Pick another model or use the agent's model.");
      await model.scrollIntoViewIfNeeded();
      await reviewScreen(page, "0724-form-model-refused", { touch: editor });
    } finally {
      await context.close();
      await configureAnthropic(admin, [SONNET.modelId, HAIKU.modelId]);
    }
  });

  test("0724-form-team-once and 0724-form-board-date-empty: a team bot's form", async ({ browser }, info) => {
    test.setTimeout(240_000);
    await clearAllAutomations();
    const cell = await startCell();
    const { context, page } = await zoneContext(browser, MADRID, { project: info.project.name, user: ADMIN });
    try {
      await setTimeZone(admin, MADRID);
      const botId = await freshTeamBot(admin, "Ledger");
      await waitBotReady(admin, botId);
      const ops = await channelOf(admin, "ops-desk");
      await addBot(admin, ops.id, botId);
      const intake = await boardWithoutDateField(admin, "intake");
      await addBot(admin, intake.id, botId);

      // ---- Schedule → Once with date, time and preview, the bot's own model, a channel target, no forced-chat note
      await page.goto(`${BASE_URL}/bots/automations?new=1`);
      const editor = page.getByTestId("automation-editor");
      await editor.getByTestId("automation-name-input").fill("Quarter close");
      await pick(page, editor.getByTestId("automation-bot"), "Ledger");
      await editor.getByTestId("automation-instructions").fill("Post the quarter-close checklist.");
      await whenKind(editor, "once");
      await editor.getByTestId("once-date").fill(localDay(MADRID, 1));
      await editor.getByTestId("once-time").fill("09:00");
      await pick(page, editor.getByTestId("target-channel"), `#${ops.name}`);
      await expect(editor.getByTestId("once-preview")).toHaveText(/^Runs once on .+ at 09:00\.$/);
      await expect(editor.getByTestId("automation-model-note")).toHaveCount(0);
      await editor.getByTestId("once-fields").scrollIntoViewIfNeeded();
      await reviewScreen(page, "0724-form-team-once", { touch: editor });

      // ---- Before a date on a board with no date fields: the Date field is disabled with its hint
      await whenKind(editor, "board_date");
      const fields = editor.getByTestId("board-date-fields");
      await pick(page, fields.getByTestId("board-date-board"), new RegExp(`^#?${intake.name}$`));
      await expect(fields.getByTestId("board-date-field")).toBeDisabled();
      await expect(fields).toContainText("This board has no date fields. Add one in the board's fields.");
      // The mention hint follows the board it posts on, not the channel picked for Once (fixed in 07.24-41).
      await expect(editor).toContainText(`They get a notification only if they can read ${intake.name}.`);
      await fields.scrollIntoViewIfNeeded();
      await reviewScreen(page, "0724-form-board-date-empty", { touch: editor });
    } finally {
      await context.close();
      await cell.stop();
    }
  });

  test("0724-profile-time-zone: the device's zone offered in a browser elsewhere", async ({
    browser,
  }, info) => {
    test.setTimeout(120_000);
    await setTimeZone(sam, MADRID);
    // `timezoneId`: the browser runs in New York while Sam's stored zone is Madrid.
    const { context, page } = await zoneContext(browser, NEW_YORK, { project: info.project.name });
    try {
      await page.goto(`${BASE_URL}/settings/profile`);
      const section = page.locator("#time-zone");
      await expect(page.getByTestId("profile-time-zone")).toHaveValue(MADRID, { timeout: 20_000 });
      const device = page.getByTestId("profile-time-zone-device");
      await expect(device).toHaveText(`Use this device's time zone (${NEW_YORK})`);
      // The whole section in view, its device button included, at both widths.
      await section.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await reviewScreen(page, "0724-profile-time-zone", { touch: section });
    } finally {
      await context.close();
    }
  });
});

test("the agent edits the existing Bogotá review after the owner's approval", async ({ browser }, info) => {
  test.setTimeout(180_000);
  const agent = await freshNova();
  const cell = await startCell();
  const { context, page } = await zoneContext(browser, "America/Bogota", { project: info.project.name });
  try {
    const original = "Compare the decisions and the implementation.";
    const instructions =
      "Check access to both sources first. Report only pending decisions and discrepancies with evidence links. Code alone does not prove completion.";
    const schedule = { cron: "0 18 * * *", timeZone: "America/Bogota" };
    const created = await sam.post("/api/v1/automations", {
      data: {
        name: "Plaud and GitHub",
        agentId: agent.id,
        instructions: original,
        trigger: { kind: "schedule", schedule },
        target: { kind: "dm" },
      },
    });
    expect(created.status()).toBe(201);
    const { automation } = await created.json();
    const call = async (args: Record<string, unknown>) => {
      const start = cell.workspaceRequests.length;
      await exchange(
        sam,
        agent.dmId,
        `Update my existing review [[call ocw_automation_manage ${JSON.stringify(args)}]]`,
      );
      await expect.poll(() => cell.workspaceRequests.length).toBeGreaterThan(start);
      const reply = cell.workspaceRequests[start];
      expect(reply?.status).toBe(200);
      expect(reply?.body?.ok).toBe(true);
      return reply?.body;
    };
    const current = await call({ action: "get", automationId: automation.id });
    expect(current?.item).toMatchObject({ version: automation.version, instructions: original });
    const result = await call({
      action: "update",
      automationId: automation.id,
      expectedVersion: automation.version,
      instructions,
    });
    expect(result?.status).toBe("proposed");
    const read = async () => (await sam.get(`/api/v1/automations/${automation.id}`)).json();
    expect((await read()).instructions).toBe(original);
    await page.goto(`${BASE_URL}/agent/approvals`);
    const item = inboxItem(page, String(result?.approvalId));
    await item.getByTestId("approval-item-open").click({ timeout: 20000 });
    const review = page.getByTestId("schedule-review");
    await expect(review).toContainText(instructions, { timeout: 15000 });
    await expect(review).toContainText(original);
    await expect(review).toContainText("America/Bogota");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await review.getByRole("button", { name: "Apply changes" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Apply changes" }).click();
    await expect.poll(read).toMatchObject({
      id: automation.id,
      version: automation.version + 1,
      instructions,
      trigger: { schedule },
    });
    await expect(review).toContainText("Schedule updated");
  } finally {
    await context.close();
    await cell.stop();
  }
});

test("the agent reads an existing Work Zone session and changes it after the owner's approval", async ({
  browser,
}, info) => {
  test.setTimeout(300_000);
  const tag = `${mobileOf(info.project.name) ? "390" : "1440"}-${Date.now().toString(36)}`;
  const agent = await freshNova();
  const cell = await startCell();
  const device = await startFakeDevice(sam, { name: `E2E Govern ${tag}`, projectName: `govern-${tag}` });
  const { context, page } = await zoneContext(browser, MADRID, { project: info.project.name });
  page.setDefaultTimeout(20_000);
  let sessionId = "";
  try {
    const first = `Add a CHANGELOG entry ${tag}`;
    const created = await sam.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "acceptEdits",
        title: `Totals ${tag}`,
        prompt: first,
      },
    });
    expect(created.ok(), await created.text()).toBe(true);
    sessionId = ((await created.json()) as { id: string }).id;
    const detail = async () =>
      (await (await sam.get(`/api/v1/work-sessions/${sessionId}`)).json()) as {
        session: { title: string; status: string };
        prompts: Array<{ body: string; status: string }>;
      };
    // A new session reads idle before its first prompt starts: the prompt says when its turn is over.
    const finished = async (body: string) => {
      const state = async () => {
        const { session, prompts } = await detail();
        return [session.status, prompts.find((p) => p.body === body)?.status];
      };
      await expect.poll(state, { timeout: 60_000 }).toEqual(["idle", "completed"]);
    };
    await finished(first);

    const call = async (tool: string, args: Record<string, unknown>) => {
      const start = cell.workspaceRequests.length;
      await exchange(sam, agent.dmId, `Look after my session [[call ${tool} ${JSON.stringify(args)}]]`);
      await expect.poll(() => cell.workspaceRequests.length).toBeGreaterThan(start);
      const reply = cell.workspaceRequests[start];
      expect(reply?.status).toBe(200);
      expect(reply?.body, JSON.stringify(reply?.body)).toMatchObject({ ok: true });
      return reply?.body;
    };
    const list = await call("ocw_work_zone_read", { action: "list", search: tag });
    expect(list?.sessions).toEqual([
      expect.objectContaining({ workSessionId: sessionId, title: `Totals ${tag}`, status: "idle" }),
    ]);
    const read = await call("ocw_work_zone_read", { action: "get", workSessionId: sessionId });
    expect(read?.can).toEqual(expect.arrayContaining(["prompt", "rename", "archive"]));
    expect(JSON.stringify(read)).not.toContain("/tmp/");

    // ---- a prompt: nothing reaches the session until Sam approves exactly this text
    const text = `Now add a regression test ${tag}`;
    const asked = await call("ocw_work_zone_control", { action: "prompt", workSessionId: sessionId, text });
    expect(asked?.status).toBe("proposed");
    expect((await detail()).prompts.map((p) => p.body)).toEqual([first]);
    await page.goto(`${BASE_URL}/agent/approvals`);
    const item = inboxItem(page, String(asked?.approvalId));
    await expect(item).toContainText("Work Zone", { timeout: 20_000 });
    await item.getByTestId("approval-item-open").click();
    const review = page.getByTestId("session-change-review");
    await expect(review).toContainText(text, { timeout: 15_000 });
    await expect(review).toContainText(`govern-${tag}`);
    await reviewScreen(page, "adr0129-session-prompt-review", { touch: review });
    await review.getByRole("button", { name: "Send prompt" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Send prompt" }).click();
    await expect(review).toContainText("Prompt sent to the session");
    await finished(text);

    // ---- a short change is approved on its card in the chat; a refused one changes nothing
    const rename = await call("ocw_work_zone_control", {
      action: "rename",
      workSessionId: sessionId,
      title: `Invoices ${tag}`,
    });
    await page.goto(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`);
    const card = page.locator(`[data-testid="agent-card"]`).filter({ hasText: `Invoices ${tag}` });
    await expect(card).toHaveCount(1, { timeout: 20_000 });
    await card.scrollIntoViewIfNeeded();
    await reviewScreen(page, "adr0129-session-rename-card", { touch: card });
    expect(rename?.status).toBe("proposed");
    expect((await detail()).session.title).toBe(`Totals ${tag}`);
    await card.getByTestId("agent-card-approve").click();
    const confirm = page.getByTestId("agent-card-confirm");
    await expect(confirm).toContainText("runs once with your permissions");
    await confirm.getByTestId("agent-card-confirm-submit").click();
    await expect.poll(async () => (await detail()).session.title).toBe(`Invoices ${tag}`);
  } finally {
    if (sessionId) await sam.post(`/api/v1/work-sessions/${sessionId}/archive`, { data: {} });
    await context.close();
    await device.stop();
    await cell.stop();
  }
});
