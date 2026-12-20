import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  type TestInfo,
  test,
} from "@playwright/test";
import type { MessagingAccount, MessagingAccounts } from "../../packages/contracts/src/messaging";
import { ADMIN, API_URL } from "../tests/env";
import { type Actor, apiAs, BASE_URL, ensureMember } from "./actors";
import { assertMessagingRun, type BotFixture, evidenceName, peer, type State } from "./messaging-control";

export const root = "/api/v1/messaging";
export const settings = BASE_URL + "/settings/messaging";
export const inbox = BASE_URL + "/messaging";
export const button = (scope: Page | Locator, name: string) =>
  scope.getByRole("button", { name, exact: true });
export const step = test.step;
const unique = () => randomUUID().slice(0, 8);
export function start(info: TestInfo) {
  assertMessagingRun(process.env);
  if (
    info.project.use.trace !== "off" ||
    info.project.use.screenshot !== "off" ||
    info.project.use.video !== "off" ||
    !["desktop", "mobile"].includes(info.project.name)
  )
    throw Error("Private fixtures require disposable browser contexts");
  test.setTimeout(240_000);
}
export async function member(admin: APIRequestContext, role = "standard") {
  const id = unique();
  const actor = {
    name: "Operator " + id,
    email: `operator-${id}@ocw.test`,
    password: randomBytes(24).toString("hex"),
  };
  const userId = await ensureMember(admin, actor, role);
  return { ...actor, userId };
}
export async function session(browser: Browser, info: TestInfo, api: APIRequestContext) {
  const context = await browser.newContext({
    baseURL: BASE_URL,
    viewport: info.project.use.viewport,
    isMobile: info.project.name === "mobile",
    hasTouch: info.project.name === "mobile",
    deviceScaleFactor: info.project.name === "mobile" ? 2 : 1,
    reducedMotion: "reduce",
    storageState: await api.storageState(),
    serviceWorkers: "block",
    acceptDownloads: false,
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return [API_URL, BASE_URL].includes(url.origin) ? route.continue() : route.abort("blockedbyclient");
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  return { page, context };
}
export async function account(admin: APIRequestContext, id: string) {
  const result = await admin.get(root + "/accounts");
  expect(result.ok()).toBe(true);
  const selected = ((await result.json()) as MessagingAccounts).accounts.find((a) => a.id === id);
  if (!selected) throw Error("Fixture account unavailable");
  return selected;
}
export async function ready(
  admin: APIRequestContext,
  id: string,
  status: MessagingAccount["status"] = "connected",
) {
  await expect.poll(async () => (await account(admin, id)).status, { timeout: 20_000 }).toBe(status);
}
export async function noOverflow(page: Page) {
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
    ),
  ).toBe(true);
}
export async function capture(
  page: Page,
  info: TestInfo,
  stem: State,
  area: Locator,
  accountIds?: readonly string[],
) {
  assertMessagingRun(process.env);
  const dir = process.env.OCW_MESSAGING_EVIDENCE_DIR;
  if (!dir) throw Error("Missing review directory");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await expect(page.locator("canvas:visible")).toHaveCount(0);
  await expect(area).toBeVisible();
  await noOverflow(page);
  // Opt in only a reviewed surface. Never capture the shell, transcript, user identities, drafts or secrets.
  const exclude = accountIds
    ?.map((id) => {
      if (!/^[0-9a-f-]{36}$/.test(id)) throw Error("Unexpected account selector");
      return `:not(:has(> #account-${id}))`;
    })
    .join("");
  const scope = exclude ? `li:has(> [id^="account-"])${exclude} {display:none!important}` : "";
  // Refuse the capture before encoding if even a synthetic private field is exposed.
  const unsafe = await area.evaluate((node) => {
    const privateValue =
      /PRIVATE_CANARY|\S+@(lid|s\.whatsapp\.net|ocw\.test)|\d{4,}:[a-zA-Z0-9_-]{30,}|Operator [a-f0-9]{8}|\b(?:ticket|tickets)\b/i;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const option = text.parentElement?.closest("option");
      if (option && !option.selected) continue;
      if (privateValue.test(text.textContent ?? "")) return true;
    }
    return false;
  });
  if (unsafe) throw Error("Private review state");
  const style = `${scope} [data-private-content], [data-private-content] *, input[type=password], textarea, [contenteditable], [autocomplete=email], canvas, img, video {visibility:hidden!important}`;
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${theme}\\b`));
    await area.scrollIntoViewIfNeeded();
    const buffer = await area.screenshot({
      animations: "disabled",
      caret: "hide",
      type: "png",
      scale: "css",
      style,
    });
    if (buffer.length < 2500) throw Error("Empty review state");
    await writeFile(join(dir, evidenceName(stem, info.project.name, theme)), buffer, { mode: 0o600 });
  }
  await page.emulateMedia({ colorScheme: "light" });
}
export async function connect(page: Page, bot: Pick<BotFixture, "token">, rotate = false) {
  const field = page.getByLabel("Bot token", { exact: true });
  await field.fill(bot.token);
  const request = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/telegram"),
  );
  await button(page, rotate ? "Rotate token" : "Connect bot").click();
  const response = await request;
  await expect(field).toHaveValue("");
  expect((await response.text()).includes(bot.token)).toBe(false);
  return response.status();
}
export async function openPair(page: Page) {
  const risk = page.getByRole("checkbox", { name: /control this number/ });
  const action = page.getByRole("button", { name: /^(Link number|Link again|Request new code)$/ });
  await expect(action).toBeDisabled();
  await risk.check();
  await action.click();
  const dialog = page.getByRole("dialog", { name: "Link number" });
  await expect(dialog.getByText(/fresh code is ready/)).toBeVisible({ timeout: 15_000 });
  await expect(dialog.locator("canvas")).toHaveCount(1);
  return dialog;
}
export async function disconnect(page: Page, revoke = true) {
  const label = revoke ? "Revoke access" : "Disconnect";
  await button(page, label).click();
  const dialog = page.getByRole("dialog", { name: new RegExp(label) });
  await expect(button(dialog, "Cancel")).toBeFocused();
  await button(dialog, label).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Disconnected", { exact: true })).toBeVisible({ timeout: 10_000 });
}
export async function fixture(browser: Browser, info: TestInfo) {
  start(info);
  const admin = await apiAs(ADMIN);
  const accounts: string[] = [],
    contexts: BrowserContext[] = [],
    clients = [admin];
  async function as(actor: Actor = ADMIN) {
    const api = actor === ADMIN ? admin : await apiAs(actor);
    if (api !== admin) clients.push(api);
    const { context, page } = await session(browser, info, api);
    contexts.push(context);
    return { api, page, context };
  }
  const { page } = await as();
  async function create(provider: "whatsapp" | "telegram", mode: "shared" | "public" = "shared") {
    const label = (provider === "whatsapp" ? "Reception " : "Information ") + unique();
    await button(page, "Add account").click();
    await page.getByLabel("Account label", { exact: true }).fill(label);
    await page.getByRole("combobox", { name: "Provider" }).selectOption(provider);
    await page.getByRole("combobox", { name: "Mode", exact: true }).selectOption(mode);
    const saved = page.waitForResponse(
      (r) => r.request().method() === "POST" && r.url().endsWith(root + "/accounts"),
    );
    await button(page, "Create account").click();
    const result = await saved;
    expect(result.status()).toBe(201);
    const id = ((await result.json()) as MessagingAccount).id;
    accounts.push(id);
    await expect(page.getByRole("heading", { name: label })).toBeVisible();
    await expect(button(page, "Save retention")).toBeDisabled();
    await page.getByRole("combobox", { name: "Keep messages for" }).selectOption("7");
    await page.getByRole("checkbox", { name: /I understand how message expiry/ }).check();
    await button(page, "Save retention").click();
    await expect(page.getByText("Message retention · 7 days")).toBeVisible({ timeout: 10_000 });
    return { id, label };
  }
  async function linked(provider: "whatsapp" | "telegram", mode: "shared" | "public" = "shared") {
    await page.goto(settings);
    const a = await create(provider, mode);
    if (provider === "whatsapp") {
      await openPair(page);
      await peer.events(a.id, ["open"]);
      await ready(admin, a.id);
      await expect(page.getByText(/linked device is connected/)).toBeVisible({ timeout: 12_000 });
      return { ...a, peerId: a.id };
    }
    const bot = await peer.bot();
    expect(await connect(page, bot)).toBe(200);
    await ready(admin, a.id);
    await expect(page.getByText("Polling is active.")).toBeVisible({ timeout: 12_000 });
    return { ...a, peerId: bot.id };
  }
  async function close() {
    for (const context of contexts) await context.close();
    try {
      for (const id of accounts) {
        const row = await account(admin, id);
        if (row.enabled || row.canReconnect || row.status === "pairing" || row.status === "syncing") {
          const result = await admin.post(`${root}/accounts/${id}/disconnect`, {
            data: { expectedRevision: row.revision, revoke: true },
          });
          expect(result.ok()).toBe(true);
        }
      }
    } finally {
      for (const api of clients) await api.dispose();
    }
  }
  return { admin, as, page, create, linked, close };
}
