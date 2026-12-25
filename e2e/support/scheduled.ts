import { randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import { type Actor, BASE_URL, expectChannelLanding, SAM } from "./actors";
import { FAKE_URL } from "./bot-tools";
import type { FakeCellPlugin, TurnToolRequest } from "./fake-cell-plugin";
import { asSuperuser } from "./superuser";

/**
 * Helpers for the 07.24 Scheduled, automation form and time-zone specs (plan 41, e2e/tests/scheduled.spec.ts; AGS2-04,
 * AGS2-05, AGS2-06). Every reminder and task is created the way people and agents create them: the REST API as the
 * signed-in person, the browser's own editor, or the agent's `ocw_reminder_create` through the fake cell (the real API
 * decides). The one direct write is `seedEndedAutomation`: the end of an automation the API itself created, for the
 * Done reasons no quick path reaches (ran once, end date passed, missed), as the e2e superuser on the isolated database.
 */

/** Whether `GET /automations/options` says the Model field is shown (D-24: the spike's branch, decided at run time). */
export async function modelPerAutomationOn(api: APIRequestContext): Promise<boolean> {
  const res = await api.get("/api/v1/automations/options");
  expect(res.ok(), `automation options: ${res.status()}`).toBe(true);
  return ((await res.json()) as { modelPerAutomation?: boolean }).modelPerAutomation === true;
}

/** Why an automation ended (D-26): `cancelled` goes through the real cancel route, never through this seed. */
export type SeededEndReason = "once" | "end_date" | "missed";

/**
 * An automation created through `POST /automations` as `api` (the API decides it as for anyone), then ended: only its
 * end columns change (`ended_at`, `end_reason`, and `next_run_at` cleared, which the table's check requires of an ended
 * row), on that one row of that organization, in one statement as the e2e superuser (the `seedRuns` way). The API only
 * takes future instants, so `pastRunOnceAt` / `pastEndsOn` move a one-off's instant or a repeat's last day into the past
 * in the same statement, which keeps the Done row's dates consistent with how it ended. Returns its id.
 */
export async function seedEndedAutomation(
  api: APIRequestContext,
  input: {
    body: Record<string, unknown>;
    endReason: SeededEndReason;
    endedAt: Date;
    pastRunOnceAt?: Date;
    pastEndsOn?: string;
  },
): Promise<string> {
  const created = await api.post("/api/v1/automations", { data: input.body });
  expect(created.status(), `create ${String(input.body.name)}: ${await created.text()}`).toBe(201);
  const id = ((await created.json()) as { automation: { id: string } }).automation.id;
  const me = await api.get("/api/v1/me");
  expect(me.ok(), "me").toBe(true);
  const orgId = ((await me.json()) as { organization: { id: string } }).organization.id;
  const res = await asSuperuser(
    `update app.automations set ended_at = $3, end_reason = $4, next_run_at = null,
        run_once_at = coalesce($5::timestamptz, run_once_at), ends_on = coalesce($6::date, ends_on)
      where id = $1 and organization_id = $2 and ended_at is null`,
    [
      id,
      orgId,
      input.endedAt.toISOString(),
      input.endReason,
      input.pastRunOnceAt?.toISOString() ?? null,
      input.pastEndsOn ?? null,
    ],
  );
  expect(res.rowCount, `end ${id}`).toBe(1);
  return id;
}

/** A board with one date field (its template's), readable by `members`. */
export interface DateBoard {
  id: string;
  name: string;
  fieldKey: string;
  fieldLabel: string;
}

const DATE_FIELD = { key: "inspection_date", label: "Inspection date" } as const;

/**
 * A board channel named `name` with an «Inspection date» date field, made the product's way: an organization-wide
 * record template with that field (`POST /record-templates`, `unit.manage`, so `api` is an admin) and a public board
 * created from it, which every `members` context joins. Reused when `api` already has a board of that name with the
 * field (the desktop and phone passes of one run share it).
 */
export async function boardWithDateField(
  api: APIRequestContext,
  name: string,
  members: APIRequestContext[] = [],
): Promise<DateBoard> {
  let id = await channelNamed(api, name);
  if (!id) {
    const template = await api.post("/api/v1/record-templates", {
      data: {
        unitId: null,
        name: `${name} ${randomUUID().slice(0, 6)}`,
        description: "Inspections and their dates",
        fields: [{ ...DATE_FIELD, type: "date", required: false }],
      },
    });
    expect(template.ok(), `template for ${name}: ${template.status()} ${await template.text()}`).toBe(true);
    const templateId = ((await template.json()) as { id: string }).id;
    const res = await api.post("/api/v1/channels", {
      data: { name, visibility: "public", layout: "board", templateId },
    });
    expect(res.ok(), `create board ${name}: ${res.status()} ${await res.text()}`).toBe(true);
    id = ((await res.json()) as { id: string }).id;
  }
  for (const m of members) {
    const joined = await m.post(`/api/v1/channels/${id}/join`);
    expect(joined.ok(), `join ${name}`).toBe(true);
  }
  return { id, name, fieldKey: DATE_FIELD.key, fieldLabel: DATE_FIELD.label };
}

/** A board channel named `name` with no date field (the default columns, no template), reused when it exists. */
export async function boardWithoutDateField(
  api: APIRequestContext,
  name: string,
): Promise<{ id: string; name: string }> {
  const existing = await channelNamed(api, name);
  if (existing) return { id: existing, name };
  const res = await api.post("/api/v1/channels", { data: { name, visibility: "public", layout: "board" } });
  expect(res.ok(), `create board ${name}: ${res.status()} ${await res.text()}`).toBe(true);
  return { id: ((await res.json()) as { id: string }).id, name };
}

/** A plain channel named `name`, reused when it exists. */
export async function channelOf(api: APIRequestContext, name: string): Promise<{ id: string; name: string }> {
  const existing = await channelNamed(api, name);
  if (existing) return { id: existing, name };
  const res = await api.post("/api/v1/channels", { data: { name, visibility: "public" } });
  expect(res.ok(), `create channel ${name}: ${res.status()} ${await res.text()}`).toBe(true);
  return { id: ((await res.json()) as { id: string }).id, name };
}

async function channelNamed(api: APIRequestContext, name: string): Promise<string | null> {
  const res = await api.get("/api/v1/channels");
  expect(res.ok(), `channels: ${res.status()}`).toBe(true);
  const { channels } = (await res.json()) as { channels: Array<{ id: string; name: string | null }> };
  return channels.find((c) => c.name === name)?.id ?? null;
}

/**
 * A browser context in `timezoneId` (Playwright's emulated zone: what `Intl` reports to the page) signed in as `user`
 * through the login form, sized like the project (desktop 1440×900, mobile 390×844 with touch), like `openAs`.
 */
export async function zoneContext(
  browser: Browser,
  timezoneId: string,
  opts: { project: string; user?: Actor },
): Promise<{ context: BrowserContext; page: Page }> {
  const mobile = opts.project === "mobile";
  const user = opts.user ?? SAM;
  const context = await browser.newContext({
    timezoneId,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
  });
  const page = await context.newPage();
  await page.goto(`${BASE_URL}/login?next=/chat`);
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password", { exact: true }).fill(user.password);
  await page
    .getByTestId("login-form")
    .getByRole("button", { name: /sign in|log in/i })
    .click();
  await expectChannelLanding(page);
  return { context, page };
}

/** Stores the person's zone (`PUT /me/time-zone`, D-18). */
export async function setTimeZone(api: APIRequestContext, timeZone: string): Promise<void> {
  const res = await api.put("/api/v1/me/time-zone", { data: { timeZone } });
  expect(res.ok(), `time zone ${timeZone}: ${res.status()} ${await res.text()}`).toBe(true);
}

/** The fake model's Anthropic models for bots (D-15: a second model to choose), `allowed` as the admin sets them. */
export const HAIKU = { provider: "anthropic", modelId: "claude-haiku-4-5" } as const;
export const SONNET = { provider: "anthropic", modelId: "claude-sonnet-5-5" } as const;

/** Anthropic on the fake model with `allowed` models (idempotent: the admin's own `POST /model-providers`). */
export async function configureAnthropic(admin: APIRequestContext, allowed: string[]): Promise<void> {
  expect(FAKE_URL, "OCW_E2E_FAKE_URL (the fake model)").not.toBe("");
  const res = await admin.post("/api/v1/model-providers", {
    data: {
      provider: "anthropic",
      apiKey: "sk-ant-e2e-fake-key-not-real-0000",
      baseUrl: FAKE_URL,
      allowedModels: allowed,
      enabled: true,
    },
  });
  expect(res.ok(), `configure Anthropic: ${res.status()} ${await res.text()}`).toBe(true);
}

/** `YYYY-MM-DD` of `at` plus `days` in `zone`. */
export function localDay(zone: string, days = 0, at = new Date()): string {
  const shifted = new Date(at.getTime() + days * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(shifted);
}

/** `HH:MM` of `at` plus `minutes` in `zone` (24-hour clock). */
export function localTime(zone: string, minutes = 0, at = new Date()): string {
  const shifted = new Date(at.getTime() + minutes * 60_000);
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(shifted)
    .replace(/^24/, "00");
}

/**
 * The agent's `ocw_reminder_create` (D-19): Sam's message in `chatId` carries `[[call ocw_reminder_create {…}]]`, the fake
 * cell posts exactly the plugin's body to `POST /agent-channel/v1/reminders` and the API decides. Returns the API's answer
 * to the cell (`created` with the automation id, or `proposed` with the approval id).
 */
export async function agentReminder(
  send: (body: string) => Promise<void>,
  cell: FakeCellPlugin,
  agentId: string,
  args: Record<string, unknown>,
): Promise<{ status: "created" | "proposed"; automationId?: string; approvalId?: string }> {
  const from = cell.reminderRequests.length;
  await send(`Remind me, please [[call ocw_reminder_create ${JSON.stringify(args)}]]`);
  let found: TurnToolRequest | undefined;
  await expect
    .poll(
      () => {
        found = cell.reminderRequests
          .slice(from)
          .find((r) => r.path === "/reminders" && r.sent.agentId === agentId);
        return found !== undefined;
      },
      { timeout: 20_000, message: "the fake cell's ocw_reminder_create" },
    )
    .toBe(true);
  const request = found as TurnToolRequest;
  expect(request.status, `ocw_reminder_create: ${JSON.stringify(request.body)}`).toBe(200);
  expect(request.body?.ok, `ocw_reminder_create: ${JSON.stringify(request.body)}`).toBe(true);
  return request.body as unknown as {
    status: "created" | "proposed";
    automationId?: string;
    approvalId?: string;
  };
}

/** One Scheduled row by its automation id. */
export function scheduledRow(page: Page, id: string): Locator {
  return page.locator(`[data-testid="scheduled-row"][data-automation-id="${id}"]`);
}

/** Opens `/agent/<id>/scheduled` (Upcoming, or Done with `tab`) and waits for its list or its empty state. */
export async function openScheduled(page: Page, agentId: string, tab?: "done"): Promise<void> {
  await page.goto(`${BASE_URL}/agent/${agentId}/scheduled${tab ? `?tab=${tab}` : ""}`);
  await expect(page.getByTestId("agent-page")).toHaveAttribute("data-page", "scheduled", { timeout: 20_000 });
  await expect(page.getByTestId("scheduled-list").or(page.getByTestId("scheduled-empty"))).toBeVisible({
    timeout: 20_000,
  });
}

/**
 * New reminder / New task from the Scheduled page the way the screen offers it: the empty state's buttons, the band's
 * buttons from 640 px, or the `+` menu below (UI-SPEC § 7.1). Returns the editor sheet.
 */
export async function openNew(page: Page, kind: "reminder" | "task"): Promise<Locator> {
  const empty = page.getByTestId("scheduled-empty");
  if (await empty.isVisible()) {
    await empty.getByTestId(`scheduled-new-${kind}`).click();
  } else if ((page.viewportSize()?.width ?? 1440) < 640) {
    await page.getByTestId("scheduled-new").click();
    await page.getByTestId(`scheduled-new-${kind}-item`).click();
  } else {
    await page.getByTestId(`scheduled-new-${kind}`).click();
  }
  const editor = page.getByTestId("automation-editor");
  await expect(editor).toBeVisible();
  return editor;
}

/** Picks `option` from the Base UI select `trigger`. */
export async function pick(page: Page, trigger: Locator, option: string | RegExp): Promise<void> {
  await trigger.click();
  await page.getByRole("option", { name: option, exact: typeof option === "string" }).click();
  await expect(page.getByRole("listbox")).toHaveCount(0);
}
