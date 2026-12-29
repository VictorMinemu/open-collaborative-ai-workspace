import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Page } from "@playwright/test";
import type {
  MessagingInbox,
  MessagingProfile,
  MessagingThread,
} from "../../packages/contracts/src/messaging";
import { API_URL } from "../tests/env";
import { type Actor, BASE_URL } from "./actors";
import { FakeCellPlugin } from "./fake-cell-plugin";
import { endInterview } from "./interview-seed";
import { account, button, connect, inbox, member, ready, root, settings } from "./messaging";
import { assertMessagingRun, peer } from "./messaging-control";

export async function operator(admin: APIRequestContext) {
  const person = await member(admin);
  for (const permission of ["messaging.read", "messaging.reply"]) {
    const result = await admin.post("/api/v1/permission-rules", {
      data: { scopeUnitId: null, subjectKind: "user", subjectId: person.userId, permission, effect: "allow" },
    });
    expect(result.ok()).toBe(true);
  }
  return person;
}
export async function access(page: Page, users: Actor[]) {
  await page.getByText("Account access", { exact: true }).click();
  for (const user of users) {
    const target = page.getByRole("group", { name: user.name, exact: true });
    await target.getByRole("checkbox", { name: "Inbox and reply" }).check();
  }
  const saved = page.waitForResponse(
    (r) => r.request().method() === "PATCH" && r.url().includes(root + "/accounts/"),
  );
  await button(page, "Save access").click();
  expect((await saved).ok()).toBe(true);
  await expect(page.getByText("Paused", { exact: true })).toBeVisible();
  await page.getByText("Account access", { exact: true }).click();
}
export async function teamBot(admin: APIRequestContext) {
  const response = await admin.post("/api/v1/agents", {
    data: {
      name: "Reception " + randomUUID().slice(0, 8),
      description: "Ticket desk",
      instructions: "PRIVATE_CANARY",
      modelProvider: "mock",
      modelId: "mock-1",
    },
  });
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { id: string }).id;
}
export async function personalBot(api: APIRequestContext) {
  const created = await api.post("/api/v1/agents/personal", {
    data: { instructions: "PRIVATE_CANARY", modelProvider: "mock", modelId: "mock-1" },
  });
  expect(created.ok()).toBe(true);
  const id = ((await created.json()) as { agent: { id: string } }).agent.id;
  // Phase 35 (D-17): a normal agent, no running interview left behind (the owner cannot skip it).
  expect(await endInterview(id), "the personal bot's interview is ended").toBe("skipped");
  return id;
}
export async function cell() {
  assertMessagingRun(process.env);
  const token = process.env.OCW_CELL_TOKEN;
  if (!token) throw Error("Missing synthetic cell");
  const cell = new FakeCellPlugin({ apiUrl: API_URL, token, external: {}, autoAck: true });
  await cell.start();
  return cell;
}
export async function botConnection(page: Page, admin: APIRequestContext, id: string) {
  const bot = await peer.bot();
  expect(await connect(page, bot)).toBe(200);
  await ready(admin, id);
  await expect(page.getByText("Polling is active.")).toBeVisible({ timeout: 12_000 });
  return bot;
}
export async function selectAccount(page: Page, label: string) {
  await page.goto(settings);
  await page.getByRole("button", { name: new RegExp(label) }).click();
  await expect(page.getByRole("heading", { name: label })).toBeVisible();
}
export async function profile(
  page: Page,
  agentId: string,
  name: string,
  opts: {
    personal?: boolean;
    accountLimit?: number;
    contactLimit?: number;
    eur?: string;
    zone?: string;
    closed?: boolean;
  } = {},
) {
  await page.getByRole("button", { name: /^(Edit public profiles|Add public profile)$/ }).click();
  await page.getByRole("combobox", { name: "Bot", exact: true }).selectOption(agentId);
  await page.getByLabel("Public name", { exact: true }).fill(name);
  await page.getByLabel("Purpose", { exact: true }).fill("ticket information");
  await page
    .getByLabel("Public instructions", { exact: true })
    .fill("Ticket information is available at reception.");
  await page.getByLabel(/^Allowed topics/).fill("ticket, tickets, 1");
  await page.getByLabel("Language codes", { exact: true }).fill("en");
  await page
    .getByRole("combobox", { name: "Model with verified price" })
    .selectOption({ label: "mock · mock-1" });
  const zone = opts.zone ?? "Europe/Madrid";
  await page.getByLabel("IANA time zone", { exact: true }).fill(zone);
  // Current local hour stays well inside (or outside) the interval even across a UTC date boundary.
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: zone }).format(
      new Date(),
    ),
  );
  const local = (delta: number) => String((hour + delta) % 24).padStart(2, "0") + ":00";
  for (const day of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]) {
    await page.getByRole("checkbox", { name: day, exact: true }).check();
    await page.getByLabel(day + " start", { exact: true }).fill(local(5));
    await page.getByLabel(day + " end", { exact: true }).fill(local(opts.closed ? 7 : 4));
  }
  for (const kind of ["contact", "account"] as const) {
    await page
      .getByLabel("Replies per " + kind, { exact: true })
      .fill(String(kind === "account" ? (opts.accountLimit ?? 12) : (opts.contactLimit ?? 3)));
    await page.getByLabel("EUR per " + kind, { exact: true }).fill(opts.eur ?? "1.000000");
  }
  await expect(page.locator("#public-purpose :invalid")).toHaveCount(0);
  await expect(button(page, opts.personal ? "Request owner approval" : "Save public profile")).toBeEnabled();
  const saved = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/profiles"));
  await button(page, opts.personal ? "Request owner approval" : "Save public profile").click();
  const result = await saved;
  expect(result.ok()).toBe(true);
  const out = (await result.json()) as MessagingProfile;
  // The editor closes only after the write, then the panel reloads its authorized projection.
  await expect(page.locator("summary").filter({ hasText: name })).toBeVisible({ timeout: 20_000 });
  return out;
}
export async function consent(page: Page, label: string, approve = true) {
  await page.goto(BASE_URL + "/agent/public-replies");
  const panel = page
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: new RegExp(label) }) })
    .last();
  const changed = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().includes("/consents/"),
  );
  await button(panel, approve ? "Approve public replies" : "Withdraw approval").click();
  expect((await changed).ok()).toBe(true);
  // The summary row shows the status and the revision as separate items (the 261223-lm0 consent layout).
  await expect(panel.getByText(approve ? "Approved" : "Approval withdrawn", { exact: true })).toBeVisible();
  await expect(panel.getByText(/^Revision \d+$/u)).toBeVisible();
}
export async function enable(page: Page, admin: APIRequestContext, id: string) {
  const change = page.waitForResponse(
    (r) => r.request().method() === "PATCH" && r.url().endsWith("/automatic"),
  );
  await button(page, "Enable automatic replies").click();
  expect((await change).ok()).toBe(true);
  await expect(button(page, "Pause automatic replies")).toBeVisible();
  expect((await account(admin, id)).automatic).toBe(true);
}
export async function threads(api: APIRequestContext, id: string) {
  const res = await api.get(`${root}/threads?linkId=${id}`);
  expect(res.ok()).toBe(true);
  return ((await res.json()) as MessagingInbox).items;
}
export async function waitThread(
  api: APIRequestContext,
  id: string,
  check: (item: MessagingThread) => boolean,
) {
  let found: MessagingThread | undefined;
  await expect
    .poll(
      async () => {
        found = (await threads(api, id)).find(check);
        return !!found;
      },
      { timeout: 18_000 },
    )
    .toBe(true);
  if (!found) throw Error("Missing conversation");
  return found;
}
export async function openThread(page: Page, id: string) {
  await page.goto(inbox);
  await page.locator(`#thread-${id}`).click();
  await expect(button(page, "Back")).toBeFocused();
}
export async function chooseAssignment(page: Page, label: string, target?: string) {
  await button(page, label).click();
  const dialog = page.getByRole("dialog", { name: new RegExp(label) });
  await expect(button(dialog, "Cancel")).toBeFocused();
  if (target) await dialog.getByRole("combobox").selectOption(target);
  const confirm =
    label === "Assign"
      ? "assignment"
      : label === "Take over"
        ? "takeover"
        : label === "Release to bot"
          ? "release"
          : label.toLowerCase();
  return button(dialog, "Confirm " + confirm);
}
export async function assign(page: Page, label: string, target?: string) {
  const confirm = await chooseAssignment(page, label, target);
  const done = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/transfer"));
  await confirm.click();
  const result = await done;
  expect(result.ok()).toBe(true);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  return result.request();
}
