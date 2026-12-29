import { type APIRequestContext, type Browser, expect, type Page } from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, openAs, SAM, userIdOf } from "../support/actors";
import {
  answeredChat,
  exchange,
  freshPersonalAgent,
  screenChecks,
  startCell,
  tagOf,
} from "../support/agent-section";
import { ALEX, freshChannel, postAs } from "../support/chat";
import { test } from "../support/keys-test";
import { ADMIN, shot } from "./env";

/**
 * ADR-0163, how the app looks: a person's choice is on the page at once, on every computer they sign in to and on the
 * first frame of the next load; a company's default reaches who chose nothing; who chooses nothing in a company that
 * chose nothing has the app as it always was. Each test gives everything back, so no other spec sees a changed app.
 */

test.describe.configure({ mode: "serial" });

const NOTHING = { theme: null, accent: null, font: null, textSize: null, chatStyle: null, clock: null };
const OWN = ["data-font", "data-text-size", "data-accent", "data-chat-side", "data-chat-bubbles"];

const look = (page: Page) =>
  page.evaluate((names) => {
    const root = document.documentElement;
    return {
      ...Object.fromEntries(names.filter((n) => root.hasAttribute(n)).map((n) => [n, root.getAttribute(n)])),
      theme: root.classList.contains("dark") ? "dark" : "light",
    };
  }, OWN);
const pick = (page: Page, id: string) => page.locator(`label:has([data-testid="appearance-${id}"])`).click();

async function setMine(api: APIRequestContext, data: Record<string, unknown>) {
  const res = await api.put("/api/v1/me/appearance", { data });
  expect(res.ok(), `my look: ${res.status()} ${await res.text()}`).toBe(true);
}
/** What the server keeps as the person's own. */
const mine = async (api: APIRequestContext) => (await (await api.get("/api/v1/me")).json()).appearance.person;
async function setCompany(admin: APIRequestContext, data: Record<string, unknown>) {
  const res = await admin.put("/api/v1/organization/appearance", { data });
  expect(res.ok(), `company look: ${res.status()} ${await res.text()}`).toBe(true);
}

let admin: APIRequestContext;
let sam: APIRequestContext;
let alex: APIRequestContext;

test.beforeAll(async () => {
  admin = await apiAs(ADMIN);
  await ensureMember(admin, SAM, "developer");
  await ensureMember(admin, ALEX, "developer");
  sam = await apiAs(SAM);
  alex = await apiAs(ALEX);
});
test.afterAll(async () => {
  await setMine(sam, NOTHING);
  await setCompany(admin, NOTHING);
  await Promise.all([admin.dispose(), sam.dispose(), alex.dispose()]);
});

test("a person's look applies at once, follows them, and is there before the server answers", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const project = info.project.name;
  await setMine(sam, NOTHING);
  const first = await openAs(browser, SAM, project);
  const { page } = first;
  expect(await look(page)).toEqual({ theme: "light" });

  await page.goto(`${BASE_URL}/settings/appearance`);
  await expect(page.getByRole("radiogroup", { name: "Theme" })).toBeVisible();
  await screenChecks(page, "appearance", { root: '[data-testid="appearance-theme"]' });
  await shot(page, `22-settings-appearance-${tagOf(project)}`);

  await pick(page, "theme-dark");
  await pick(page, "accent-teal");
  await pick(page, "font-atkinson");
  await pick(page, "textSize-large");
  await pick(page, "chatStyle-sides_bubbles");
  await pick(page, "clock-h24");
  const chosen = {
    "data-font": "atkinson",
    "data-text-size": "large",
    "data-accent": "",
    "data-chat-side": "sides",
    "data-chat-bubbles": "on",
    theme: "dark",
  };
  await expect.poll(() => look(page)).toEqual(chosen);
  await expect
    .poll(() => mine(sam))
    .toEqual({
      theme: "dark",
      accent: "#0f766e",
      font: "atkinson",
      textSize: "large",
      chatStyle: "sides_bubbles",
      clock: "h24",
    });
  await screenChecks(page, "appearance, large text, dark", { root: '[data-testid="appearance-font"]' });
  await page.getByTestId("appearance-theme").scrollIntoViewIfNeeded();
  await shot(page, `22-settings-appearance-chosen-${tagOf(project)}-dark`);

  // The next load paints it before `/me` answers: hold the answer and look at the page.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/v1/me", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`${BASE_URL}/settings/appearance`, { waitUntil: "domcontentloaded" });
  expect(await look(page)).toEqual(chosen);
  release();
  await expect(page.getByTestId("appearance-font-reset")).toBeVisible();
  expect(await look(page)).toEqual(chosen);

  // Another computer: nothing kept there, the same look.
  const second = await openAs(browser, SAM, project);
  await expect.poll(() => look(second.page)).toEqual(chosen);
  await second.context.close();

  // Given back one by one: the app as it was.
  for (const key of ["theme", "accent", "font", "textSize", "chatStyle", "clock"])
    await page.getByTestId(`appearance-${key}-reset`).click();
  await expect.poll(() => look(page)).toEqual({ theme: "light" });
  await expect.poll(() => mine(sam)).toEqual(NOTHING);
  await first.context.close();
});

test("the theme a browser had before looks were kept survives a refused save, and small text never zooms a phone", async ({
  browser,
}, info) => {
  const project = info.project.name;
  await setMine(sam, NOTHING);
  const { page, context } = await openAs(browser, SAM, project);
  await page.route("**/api/v1/me/appearance", (route) => route.fulfill({ status: 503, json: {} }));
  await page.evaluate(() => {
    localStorage.removeItem("ocw.appearance");
    localStorage.setItem("theme", "dark");
  });
  const refused = page.waitForResponse((r) => r.url().endsWith("/me/appearance") && r.status() === 503);
  await page.goto(`${BASE_URL}/settings/appearance`);
  await refused;
  await expect(page.getByTestId("appearance-theme")).toBeVisible();
  expect(await look(page)).toEqual({ theme: "dark" });
  expect(await mine(sam)).toEqual(NOTHING);

  await page.unroute("**/api/v1/me/appearance");
  await page.reload();
  await expect.poll(() => mine(sam)).toEqual({ ...NOTHING, theme: "dark" });
  expect(await look(page)).toEqual({ theme: "dark" });

  await pick(page, "textSize-small");
  await expect.poll(() => look(page)).toEqual({ theme: "dark", "data-text-size": "small" });
  if (project === "mobile")
    expect(
      await page
        .locator("main input[type=text], main input:not([type])")
        .first()
        .evaluate((el) => getComputedStyle(el).fontSize),
    ).toBe("16px");
  await setMine(sam, NOTHING);
  await context.close();
});

test("an admin's default reaches who chose nothing, never who chose; a member can neither see nor set it", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const project = info.project.name;
  await setCompany(admin, NOTHING);
  await setMine(alex, NOTHING);
  await setMine(sam, { ...NOTHING, font: "nunito" });

  const { context, page } = await openAs(browser, ADMIN, project);
  await page.goto(`${BASE_URL}/settings/company-appearance`);
  await expect(page.getByTestId("company-appearance-save")).toBeDisabled();
  await page.getByTestId("appearance-accent-hex").fill("#FFCC00");
  await page.getByTestId("appearance-accent-apply").click();
  await pick(page, "font-inter");
  // Nothing moves until it is saved.
  expect(await look(page)).toEqual({ theme: "light" });
  await screenChecks(page, "company appearance", { root: '[data-testid="appearance-accent"]' });
  await shot(page, `22-company-appearance-${tagOf(project)}`);
  await page.getByTestId("company-appearance-save").click();
  await expect.poll(() => look(page)).toEqual({ "data-font": "inter", "data-accent": "", theme: "light" });
  await context.close();

  const a = await openAs(browser, ALEX, project);
  await expect.poll(() => look(a.page)).toEqual({ "data-font": "inter", "data-accent": "", theme: "light" });
  expect((await alex.get("/api/v1/organization/appearance")).status()).toBe(403);
  expect((await alex.put("/api/v1/organization/appearance", { data: { font: "geist" } })).status()).toBe(403);
  await a.context.close();
  const s = await openAs(browser, SAM, project);
  await expect.poll(() => look(s.page)).toEqual({ "data-font": "nunito", "data-accent": "", theme: "light" });
  await s.context.close();
  await setCompany(admin, NOTHING);
  await setMine(sam, NOTHING);
});

/** The same page in each style, with the choice made as another computer would: on the server, then a load. */
async function eachStyle(browser: Browser, project: string, path: string, name: string) {
  for (const chatStyle of ["standard", "column", "column_bubbles", "sides", "sides_bubbles"]) {
    await setMine(sam, { ...NOTHING, chatStyle: chatStyle === "standard" ? null : chatStyle });
    const { context, page } = await openAs(browser, SAM, project);
    await page.goto(`${BASE_URL}${path}`);
    await expect(page.locator("[data-chat-own]").first()).toBeVisible();
    await screenChecks(page, `${name} ${chatStyle}`, { root: '[data-testid="message"]', touch: false });
    for (const own of await page.locator('[data-chat-own] > [data-chat-body="said"]').all()) {
      // In a channel my picture changes sides with me; with an agent only the message moves.
      const right = await own.evaluate((el, channel) => {
        const row = (el.parentElement ?? el).getBoundingClientRect();
        const box = el.getBoundingClientRect();
        const picture = el.parentElement?.firstElementChild?.getBoundingClientRect();
        return channel ? (picture?.left ?? 0) > box.left : row.right - box.right < box.left - row.left;
      }, name === "channel");
      const expected = chatStyle.startsWith("sides") || (chatStyle === "standard" && name === "agent");
      expect(right, `${name} ${chatStyle}: my message on the right`).toBe(expected);
    }
    await shot(page, `22-${name}-${chatStyle}-${tagOf(project)}`);
    await page.emulateMedia({ colorScheme: "dark" });
    await shot(page, `22-${name}-${chatStyle}-${tagOf(project)}-dark`);
    await context.close();
  }
}

test("each chat style in a channel and with an agent, and the largest text", async ({ browser }, info) => {
  test.setTimeout(240_000);
  const project = info.project.name;
  const channel = await freshChannel(admin, [sam, alex], "looks");
  await postAs(alex, channel.id, "The supplier moved the delivery to Thursday. Can you check the order?");
  await postAs(sam, channel.id, "Yes, on it.");
  await postAs(sam, channel.id, "It is **order 4417**, two pallets:\n\n- 40 boxes of gloves\n- 12 of masks");
  await postAs(alex, channel.id, "Great, thank you.");
  await eachStyle(browser, project, `/chat/${channel.id}`, "channel");

  const cell = await startCell();
  try {
    const agent = await freshPersonalAgent(SAM, await userIdOf(sam));
    const chat = await answeredChat(cell, sam, agent.id, "Summarise the order for Thursday");
    await exchange(sam, chat, "And who receives it?");
    await eachStyle(browser, project, `/agent/${agent.id}/c/${chat}`, "agent");

    await setMine(sam, { ...NOTHING, textSize: "extra_large", font: "source_serif", clock: "h24" });
    const { context, page } = await openAs(browser, SAM, project);
    for (const [path, name] of [
      [`/chat/${channel.id}`, "channel"],
      [`/agent/${agent.id}/c/${chat}`, "agent"],
      ["/settings/appearance", "settings"],
    ] as const) {
      await page.goto(`${BASE_URL}${path}`);
      await expect(page.getByTestId("app-shell")).toBeVisible();
      await page.waitForTimeout(800);
      await screenChecks(page, `largest text ${name}`, { root: "h1", touch: false });
      await shot(page, `22-extra-large-${name}-${tagOf(project)}`);
    }
    await context.close();
  } finally {
    await cell.stop();
  }
});
