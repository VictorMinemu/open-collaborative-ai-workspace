import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import { SESSION_SETTLED_TEXT } from "../../packages/contracts/src/work-session-tools.ts";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { test } from "../support/keys-test";
import {
  captureReview,
  expectNoSidewaysScroll,
  expectTouchTargets,
  unnamedControls,
} from "../support/layout";
import { sessionActions, showDetails } from "../support/session-controls";
import { resetWorkZone } from "../support/sidebar";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { startSessionAs, waitIdle } from "../support/work-zone-owners";
import {
  authorizeProjectLaunch,
  createTeamProject,
  linkRepo,
  removeTeamProject,
  shareDevice,
  type TeamProject,
} from "../support/work-zone-projects";
import { ADMIN } from "./env";

/**
 * Settle Work Zone sessions (Phase 07.13.1.1.2, D-02 … D-06, D-10; WZT-01, WZT-03, WZT-04, WZT-05) end to end on the
 * real API, web and local-runtime daemon in fake-runtime mode, at 1440 and 390, light and dark. Pia starts `project`
 * sessions on a device shared with her and Ana, in a team project both belong to; then:
 * - desktop: Pia right-clicks her session's row in the sidebar › Settle: the toast "Session settled", the row leaves its
 *   project and shows in Settled in her sidebar and, without a reload, in Ana's; the API's `settledAt` is set. Pia's ⋯
 *   on the Settled row › Move back to active: "Session moved back to active", the row is active again for both (D-04,
 *   D-05);
 * - keyboard (desktop): Shift+F10 on a focused row opens its menu with the first item focused; Escape returns focus to
 *   the row; ArrowDown from that row reaches the next row link, never its ⋯ (D-05);
 * - phone: the ⋯ shows without hover and is at least 44 px; its menu's items are 44 px; Settle moves the row to Settled;
 *   the header's ⋯ offers Move back to active and brings it back (D-05);
 * - the open session: its row leaves the project before the API answers and only Settled lists it, the conversation
 *   stays, focus stays in the sidebar; Move back to active is as immediate and a refusal puts the row back;
 * - the agent: the fake runtime's `session settle {}` line runs `ocw_session_settle`; the row stays active while the
 *   turn runs and is in Settled for Ana once it ends, with the API's sentence in the timeline; Pia's next prompt brings
 *   it back with `settledAt` cleared (D-03, D-06).
 * Each check reads the second person's page or the API, never only the clicker's (T-07.13.1.1.2-05-01). Every surface
 * (the open row menu, the sidebar with Settled open) passes axe in light and dark, names every control, never scrolls
 * sideways and keeps 44 px targets on phones; the review screenshots are `07131112-*` (D-10). `afterAll` archives every
 * session, stops and revokes the device and removes the team project and its memberships (T-07.13.1.1.2-05-03).
 */

test.describe.configure({ mode: "serial" });

const ANA: Actor = { name: "Ana Settle", email: "ana-wzs@ocw.test", password: "ana-e2e-password-123" };
const PIA: Actor = { name: "Pia Settle", email: "pia-wzs@ocw.test", password: "pia-e2e-password-123" };

const SETTLED_TOAST = "Session settled";
const UNSETTLED_TOAST = "Session moved back to active";

let admin: APIRequestContext;
let ana: APIRequestContext;
let pia: APIRequestContext;
let tag = "";
let run = "";
let mobile = false;
let device: FakeDeviceHandle | null = null;
let project: TeamProject | null = null;
let projectName = "";
const contexts: BrowserContext[] = [];
const sessionIds: string[] = [];
/** The run's sessions: the one settled by hand, its neighbour in the arrow order, the one the agent settles. */
const S = { main: "", second: "", agent: "" };
const T = { main: "", second: "", agent: "" };

async function open(browser: Browser, who: Actor): Promise<Page> {
  const { context, page } = await openAs(browser, who, test.info().project.name);
  contexts.push(context);
  await resetWorkZone(page);
  return page;
}

/** `settledAt` as `api`'s person reads it (D-01: the same for every reader). */
async function settledAt(api: APIRequestContext, id: string): Promise<string | null> {
  const res = await api.get(`/api/v1/work-sessions/${id}`);
  expect(res.ok(), `GET session ${id}: ${res.status()}`).toBe(true);
  return ((await res.json()) as { session: { settledAt?: string | null } }).session.settledAt ?? null;
}

/** The Work Zone sidebar; on a phone it lives in the navigation drawer, opened here when it is closed. */
async function sidebar(page: Page): Promise<Locator> {
  const list = page.getByTestId("session-list");
  if (mobile && !(await list.isVisible())) await page.getByTestId("mobile-nav-trigger").click();
  await expect(list).toBeVisible({ timeout: 30_000 });
  return list;
}

async function goHome(page: Page): Promise<Locator> {
  await page.goto(`${BASE_URL}/work-zone`);
  const list = page.getByTestId("session-list");
  await expect(page.getByTestId("mobile-nav-trigger").or(list).first()).toBeVisible({ timeout: 30_000 });
  return sidebar(page);
}

/** The session's row under the team project (its active sub-rows). */
const activeRow = (list: Locator, title: string) =>
  list
    .getByRole("list", { name: `Active sessions in ${projectName}` })
    .getByTestId("session-row")
    .filter({ has: list.page().getByTestId("row-title").getByText(title, { exact: true }) });

/** The Settled section, opened (it is collapsed by default) and paged out, once the session shows up in it. */
async function settledGroup(list: Locator): Promise<Locator> {
  const group = list.getByTestId("settled-group");
  await expect(group).toBeVisible({ timeout: 15_000 });
  const toggle = group.getByTestId("settled-toggle");
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const more = group.getByTestId("settled-more");
  if ((await more.count()) > 0 && (await more.getAttribute("aria-expanded")) === "false") await more.click();
  return group;
}

const settledRow = (group: Locator, title: string) =>
  group
    .getByTestId("session-row")
    .filter({ has: group.page().getByTestId("row-title").getByText(title, { exact: true }) });

/** The row's ⋯: the shared menu's trigger beside the link, in the row's own group. */
const dotsOf = (row: Locator, title: string) =>
  row
    .locator("xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group/row ')][1]")
    .getByRole("button", { name: `Session actions for ${title}`, exact: true });

/** Expects the session in Settled (and not under its project) in `page`'s sidebar, live. */
async function expectSettled(page: Page, title: string): Promise<void> {
  const list = await sidebar(page);
  await expect(activeRow(list, title)).toHaveCount(0, { timeout: 15_000 });
  await expect(settledRow(await settledGroup(list), title)).toBeVisible({ timeout: 15_000 });
}

/** Expects the session back under its project (and out of Settled) in `page`'s sidebar, live. */
async function expectActive(page: Page, title: string): Promise<void> {
  const list = await sidebar(page);
  await expect(activeRow(list, title)).toBeVisible({ timeout: 15_000 });
  await expect(settledRow(list.getByTestId("settled-group"), title)).toHaveCount(0, { timeout: 15_000 });
}

async function expectToast(page: Page, text: string): Promise<void> {
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: text })).toBeVisible({
    timeout: 10_000,
  });
}

/** The open menu; on a phone every item in it is a 44 px row (measured once the open transition settled). */
async function openMenu(page: Page): Promise<Locator> {
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  if (mobile) {
    for (const item of await menu.getByRole("menuitem").all()) {
      await expect
        .poll(async () => (await item.boundingBox())?.height ?? 0, {
          message: `menu item ${await item.textContent()}`,
          timeout: 2_000,
        })
        .toBeGreaterThanOrEqual(43.5);
    }
  }
  return menu;
}

/** axe light and dark, named controls, no sideways scroll and 44 px targets below 1024 on `selector`. */
async function checkSurface(page: Page, selector: string, label: string): Promise<void> {
  await expectNoSeriousA11y(page, selector);
  await page.emulateMedia({ colorScheme: "dark" });
  await expectNoSeriousA11y(page, selector);
  await page.emulateMedia({ colorScheme: "light" });
  expect(await unnamedControls(page), `${label}: unnamed controls`).toEqual([]);
  await expectNoSidewaysScroll(page, label);
  await expectTouchTargets(page, selector);
}

async function sendPrompt(page: Page, text: string): Promise<void> {
  await page.getByTestId("composer").fill(text);
  await page.getByTestId("send-prompt").click();
}

async function goSession(page: Page, id: string): Promise<void> {
  await page.goto(`${BASE_URL}/work-zone/${id}`);
  await expect(page.getByTestId("session-view")).toBeVisible({ timeout: 30_000 });
}

async function idle(page: Page): Promise<void> {
  await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout: 45_000 });
}

test.beforeAll(async ({ privateOutput: _privateOutput }) => {
  test.setTimeout(300_000);
  mobile = test.info().project.name === "mobile";
  tag = mobile ? "390" : "1440";
  run = `${tag}-${Date.now().toString(36)}`;
  admin = await apiAs(ADMIN);
  const anaId = await ensureMember(admin, ANA, "lead");
  const piaId = await ensureMember(admin, PIA, "developer");
  ana = await apiAs(ANA);
  pia = await apiAs(PIA);
  // A slower fake turn (about 3 s instead of 1 s), so the agent's turn is seen running before it ends (D-02).
  device = await startFakeDevice(admin, {
    name: `E2E Settle device ${run}`,
    projectName: `wzs-${run}`,
    env: { OCW_RUNTIME_FAKE_DELAY_MS: "400" },
  });
  for (const userId of [anaId, piaId]) await shareDevice(admin, device.deviceId, userId, "default");
  projectName = `Settle ${run}`;
  project = await createTeamProject(admin, {
    name: projectName,
    members: [
      { userId: anaId, role: "lead" },
      { userId: piaId, role: "member" },
    ],
  });
  await linkRepo(admin, project.unitId, device.projectId);
  await authorizeProjectLaunch(admin, device, "claude-code", "plan");
  T.main = `Ship the settle menu ${run}`;
  T.second = `Tidy the sidebar ${run}`;
  for (const key of ["main", "second"] as const) {
    S[key] = await startSessionAs(pia, device.projectId, {
      title: T[key],
      worktree: key === "second",
      visibility: { kind: "project" },
    });
    sessionIds.push(S[key]);
  }
  for (const id of sessionIds) await waitIdle(pia, id);
});

test.afterAll(async ({ privateOutput: _privateOutput }) => {
  for (const c of contexts) await c.close().catch(() => undefined);
  for (const id of sessionIds) {
    for (const api of [pia, admin]) {
      const res = await api?.post(`/api/v1/work-sessions/${id}/archive`, { data: {} }).catch(() => null);
      if (res?.ok()) break;
    }
  }
  if (project) await removeTeamProject(admin, project).catch(() => undefined);
  await device?.stop();
  await ana?.dispose();
  await pia?.dispose();
  await admin?.dispose();
});

test("right-click › Settle and ⋯ › Move back to active, live for the other person (desktop)", async ({
  browser,
}) => {
  test.skip(mobile, "the pointer journey; the phone's runs below");
  test.setTimeout(240_000);
  const piaPage = await open(browser, PIA);
  const anaPage = await open(browser, ANA);
  const piaList = await goHome(piaPage);
  const anaList = await goHome(anaPage);
  await expect(activeRow(piaList, T.main)).toBeVisible({ timeout: 15_000 });
  await expect(activeRow(anaList, T.main)).toBeVisible({ timeout: 15_000 });

  // ---- right-click on the row opens the shared menu at the pointer, with Settle
  await activeRow(piaList, T.main).click({ button: "right" });
  const menu = await openMenu(piaPage);
  await expect(menu.getByTestId("session-settle")).toBeVisible();
  await checkSurface(piaPage, '[role="menu"]', "row context menu");
  await captureReview(piaPage, `07131112-row-menu-${tag}`);
  await menu.getByTestId("session-settle").click();
  await expectToast(piaPage, SETTLED_TOAST);

  // ---- the row moves to Settled for Pia and, without a reload, for Ana; the API agrees
  await expectSettled(piaPage, T.main);
  await expectSettled(anaPage, T.main);
  expect(await settledAt(ana, S.main), "settledAt as Ana reads it").not.toBeNull();
  await checkSurface(anaPage, '[data-testid="session-list"]', "sidebar with Settled open");
  await captureReview(anaPage, `07131112-settled-${tag}`);

  // ---- Pia's ⋯ on the Settled row › Move back to active
  const settled = settledRow(await settledGroup(piaList), T.main);
  await settled.hover();
  const dots = dotsOf(settled, T.main);
  await expect(dots).toBeVisible();
  await dots.click();
  const back = await openMenu(piaPage);
  await back.getByTestId("session-unsettle").click();
  await expectToast(piaPage, UNSETTLED_TOAST);
  await expectActive(piaPage, T.main);
  await expectActive(anaPage, T.main);
  expect(await settledAt(ana, S.main), "settledAt cleared").toBeNull();
});

test("Shift+F10 opens a row's menu; the arrows skip its ⋯ (desktop)", async ({ browser }) => {
  test.skip(mobile, "a keyboard journey");
  test.setTimeout(120_000);
  const piaPage = await open(browser, PIA);
  const list = await goHome(piaPage);
  const rows = list
    .getByRole("list", { name: `Active sessions in ${projectName}` })
    .getByTestId("session-row");
  await expect(rows).toHaveCount(2, { timeout: 15_000 });
  const first = rows.nth(0);
  await first.focus();
  await piaPage.keyboard.press("Shift+F10");
  const menu = await openMenu(piaPage);
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  // One menu per key press: the browser's keyboard `contextmenu` never opens a second one.
  await expect(piaPage.getByRole("menu")).toHaveCount(1);
  await piaPage.keyboard.press("Escape");
  await expect(piaPage.getByRole("menu")).toHaveCount(0);
  await expect(first).toBeFocused();
  // The ⋯ sits between the two links in the DOM; ArrowDown goes straight to the next row link.
  await piaPage.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toBeFocused();
  await expect(piaPage.locator(":focus")).not.toHaveAttribute("data-row-actions", /.*/);
  // Tab, not the arrows, reaches the row's ⋯.
  await piaPage.keyboard.press("Tab");
  await expect(piaPage.locator(":focus")).toHaveAttribute("data-row-actions", "");
});

test("on a phone the ⋯ is always there, 44 px; Settle, then the header brings it back", async ({
  browser,
}) => {
  test.skip(!mobile, "the touch journey; the desktop's runs above");
  test.setTimeout(240_000);
  const piaPage = await open(browser, PIA);
  const anaPage = await open(browser, ANA);
  const piaList = await goHome(piaPage);
  await goHome(anaPage);
  const row = activeRow(piaList, T.main);
  await expect(row).toBeVisible({ timeout: 15_000 });

  // ---- the ⋯ shows without hover, 44 × 44, and the row's text stops before it (nothing scrolls sideways)
  const dots = dotsOf(row, T.main);
  await expect(dots).toBeVisible();
  await expect(dots).toHaveCSS("opacity", "1");
  const box = await dots.boundingBox();
  expect(box?.width ?? 0, "⋯ width").toBeGreaterThanOrEqual(43.5);
  expect(box?.height ?? 0, "⋯ height").toBeGreaterThanOrEqual(43.5);
  await checkSurface(piaPage, '[data-testid="session-list"]', "sidebar rows on a phone");

  // ---- its menu, every item 44 px; Settle
  await dots.click();
  const menu = await openMenu(piaPage);
  await checkSurface(piaPage, '[role="menu"]', "row menu on a phone");
  await captureReview(piaPage, `07131112-row-menu-${tag}`);
  await menu.getByTestId("session-settle").click();
  await expectToast(piaPage, SETTLED_TOAST);
  await expectSettled(piaPage, T.main);
  await expectSettled(anaPage, T.main);
  expect(await settledAt(ana, S.main), "settledAt as Ana reads it").not.toBeNull();
  await checkSurface(anaPage, '[data-testid="session-list"]', "sidebar with Settled open on a phone");
  await captureReview(anaPage, `07131112-settled-${tag}`);

  // ---- the session's header ⋯ offers Move back to active and brings the row back
  await goSession(piaPage, S.main);
  if (mobile) await showDetails(piaPage);
  else await sessionActions(piaPage).click();
  const header = mobile ? piaPage.getByTestId("session-details") : await openMenu(piaPage);
  await expect(header.getByTestId("session-settle")).toHaveCount(0);
  await header.getByTestId("session-unsettle").click();
  await expectToast(piaPage, UNSETTLED_TOAST);
  await expect.poll(() => settledAt(ana, S.main), { timeout: 10_000 }).toBeNull();
  await expectActive(anaPage, T.main);
});

test("the open session leaves its project on the press, and a refusal puts it back", async ({ browser }) => {
  test.setTimeout(240_000);
  const page = await open(browser, PIA);
  await goSession(page, S.main);
  const list = await sidebar(page);
  const row = activeRow(list, T.main);
  await expect(row).toHaveAttribute("aria-current", "page", { timeout: 15_000 });
  /** Holds the next answer of the route until released; `refuse` answers 403 instead of asking the API. */
  const hold = async (path: "settle" | "unsettle", refuse = false) => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      `**/api/v1/work-sessions/${S.main}/${path}`,
      async (route) => {
        await gate;
        if (refuse)
          await route.fulfill({
            status: 403,
            json: { error: { code: "forbidden", message: "You can't settle this session" } },
          });
        else await route.continue();
      },
      { times: 1 },
    );
    return release;
  };
  const press = async (target: Locator, item: "session-settle" | "session-unsettle", keyboard: boolean) => {
    if (keyboard) {
      await target.focus();
      await page.keyboard.press("Shift+F10");
      const menu = await openMenu(page);
      await expect(menu.getByRole("menuitem").first()).toBeFocused();
      for (let i = 0; i < 8; i++) {
        if (await menu.getByTestId(item).evaluate((el) => el === document.activeElement)) break;
        await page.keyboard.press("ArrowDown");
      }
      await page.keyboard.press("Enter");
    } else {
      await target.hover();
      await dotsOf(target, T.main).click();
      await (await openMenu(page)).getByTestId(item).click();
    }
  };
  const focusInSidebar = () =>
    expect
      .poll(() => page.evaluate(() => !!document.activeElement?.closest('[data-testid="session-list"]')))
      .toBe(true);
  // A phone's row has no Shift+F10; its ⋯ is always there.
  for (const keyboard of mobile ? [false] : [true, false]) {
    // ---- settled: gone from the project while the API still thinks, only in Settled; the conversation stays
    let release = await hold("settle");
    await press(row, "session-settle", keyboard);
    await expect(row).toHaveCount(0, { timeout: 2_000 });
    await focusInSidebar();
    const group = await settledGroup(list);
    await expect(settledRow(group, T.main)).toHaveAttribute("aria-current", "page");
    expect(await settledAt(ana, S.main), "the API has not answered yet").toBeNull();
    release();
    await expectToast(page, SETTLED_TOAST);
    await expect(row).toHaveCount(0);
    expect(page.url()).toContain(S.main);
    await expect(page.getByTestId("session-view")).toBeAttached();
    if (!keyboard) await captureReview(page, `07131112-open-settled-${tag}`);

    // ---- and back, as immediately
    release = await hold("unsettle");
    await press(settledRow(group, T.main), "session-unsettle", keyboard);
    await expect(row).toBeVisible({ timeout: 2_000 });
    await focusInSidebar();
    release();
    await expectToast(page, UNSETTLED_TOAST);
    await expect(row).toBeVisible();
  }

  // ---- refused: the row leaves, then stands in its place again and the API's sentence shows
  const release = await hold("settle", true);
  await press(row, "session-settle", false);
  await expect(row).toHaveCount(0, { timeout: 2_000 });
  release();
  await expectToast(page, "You can't settle this session");
  await expect(row).toBeVisible();
  expect(await settledAt(ana, S.main)).toBeNull();
});

test("the session's agent settles it when asked; the next prompt brings it back", async ({ browser }) => {
  test.setTimeout(240_000);
  T.agent = `Finish the release notes ${run}`;
  S.agent = await startSessionAs(pia, device!.projectId, {
    title: T.agent,
    worktree: true,
    visibility: { kind: "project" },
  });
  sessionIds.push(S.agent);
  await waitIdle(pia, S.agent);
  const piaPage = await open(browser, PIA);
  const anaPage = await open(browser, ANA);
  await goSession(piaPage, S.agent);
  const anaList = await goHome(anaPage);
  await expect(activeRow(anaList, T.agent)).toBeVisible({ timeout: 15_000 });

  // ---- `session settle {}`. The fake settles at the very end of its turn, so "the row stays active while the turn
  // runs" cannot be told apart here from an unsettled idle row; that rule (work in progress wins, D-02) is covered by
  // `sidebar/model.test.ts` (review IN-05 removed an assertion that could not fail).
  await sendPrompt(piaPage, "Settle this session once the notes are done.\nsession settle {}");
  await expect(piaPage.getByTestId("session-view")).toHaveAttribute("data-status", "running", {
    timeout: 15_000,
  });
  const reply = piaPage
    .getByTestId("assistant-message")
    .filter({ hasText: "Session:" })
    .filter({ hasText: SESSION_SETTLED_TEXT });
  await expect(reply).toBeVisible({ timeout: 45_000 });
  await idle(piaPage);
  // That turn's card is in the timeline, folded into "Worked for …", so it is attached, not shown. The shared
  // timeline says the category and the outcome only, never the tool's own name.
  const tool = piaPage
    .locator("[data-turn]")
    .filter({ has: reply })
    .getByTestId("tool-card")
    .filter({ has: piaPage.getByText("Tool", { exact: true }) });
  await expect(tool).toHaveCount(1);
  await expect(tool.locator('[aria-label="Done"]')).toBeAttached();
  await expect(tool).not.toContainText("ocw_session_settle");

  // ---- once the turn ended: Settled for Ana, and the API agrees
  await expectSettled(anaPage, T.agent);
  expect(await settledAt(ana, S.agent), "settledAt after the agent's settle").not.toBeNull();
  await checkSurface(anaPage, '[data-testid="session-list"]', "the agent's settled session");
  await captureReview(anaPage, `07131112-agent-settled-${tag}`);

  // ---- Pia's next prompt reopens it (D-03)
  await sendPrompt(piaPage, "One more pass on the summary, please.");
  await expect.poll(() => settledAt(ana, S.agent), { timeout: 30_000 }).toBeNull();
  await idle(piaPage);
  await expectActive(anaPage, T.agent);
});
