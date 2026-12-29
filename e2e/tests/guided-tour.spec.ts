import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, BASE_URL, expectChannelLanding, openAs, SAM } from "../support/actors";
import { freshPersonalAgent, reviewScreen, samApi, screenChecks, tagOf } from "../support/agent-section";
import { captureReview } from "../support/layout";
import { resetTour, tourState } from "../support/tour";

/**
 * Phase 35 (D-08, D-11, D-12; POS-01, POS-07, POS-08; UI-SPEC § 4, § 5): the guided tour started from the user menu.
 * The phone case is the spike the plan asked for first (35-RESEARCH Pitfall 1, A2): the nav drawer is a modal Base UI
 * Dialog that makes the page inert, so the tour renders its layer inside the drawer, and the coachmark there must hold
 * focus, keep Tab inside itself, pass axe with no `aria-hidden-focus`, and swallow taps on its dimmed area. The tour's
 * outcome is the server's (`PUT /me/tour`), read back from `GET /me`. Plan 08 added the spotlight geometry, the end
 * status line, focus return, browser Back and the re-run from another page.
 */

test.describe.configure({ mode: "serial" });

const COACHMARK = '[data-testid="tour-coachmark"]';
const IN_DRAWER = `[data-mobile-nav] [data-tour-slot] ${COACHMARK}`;

/**
 * Sam with a personal agent whose interview has ended, and a known stored tour state to move away from. The tour only
 * matters after the interview (35-CONTEXT D-16..D-18). The owner cannot skip it (D-16), so the agent comes from
 * `freshPersonalAgent`, which ends the interview in the ephemeral database by default (35-16's `endInterview`).
 */
async function samWithAgent(): Promise<{ api: APIRequestContext; samId: string }> {
  const { sam: api, samId } = await samApi();
  await freshPersonalAgent(SAM, samId);
  const res = await api.put("/api/v1/me/tour", { data: { state: "done" } });
  expect(res.ok(), "reset the stored tour state").toBe(true);
  return { api, samId };
}

/** The caller's stored tour outcome (`GET /me`, read through the shared `tourState`). */
async function storedTour(api: APIRequestContext): Promise<string | null> {
  return (await tourState(api))?.state ?? null;
}

/** Whether the focused element sits inside the coachmark. */
const focusInCoachmark = (page: Page) =>
  page.evaluate((sel) => !!document.activeElement?.closest(sel), COACHMARK);

/**
 * 35-08 (UI-SPEC § 4.2): the spotlight cuts out the anchor's box grown by 8 px, give or take the 4 px grid, and kept 4 px
 * inside the viewport so its ring is never cut at an edge. Polled: the hole is re-measured a frame after a change.
 */
async function expectSpotlightAround(page: Page, testId: string): Promise<void> {
  const anchor = page.getByTestId(testId).filter({ visible: true }).first();
  await expect
    .poll(async () => {
      const a = await anchor.boundingBox();
      const s = await page.getByTestId("tour-spotlight").boundingBox();
      const view = page.viewportSize();
      if (!a || !s || !view) return "not measured";
      const want = {
        left: Math.max(4, a.x - 8),
        top: Math.max(4, a.y - 8),
        right: Math.min(view.width - 4, a.x + a.width + 8),
        bottom: Math.min(view.height - 4, a.y + a.height + 8),
      };
      const got = { left: s.x, top: s.y, right: s.x + s.width, bottom: s.y + s.height };
      const close = (["left", "top", "right", "bottom"] as const).every(
        (k) => Math.abs(got[k] - want[k]) <= 4,
      );
      return close ? "around" : JSON.stringify({ want, got });
    }, `the spotlight sits around ${testId}`)
    .toBe("around");
}

/** 35-08 (UI-SPEC § 4.4): the status line says how the tour ended and the user-menu trigger that launched it has focus. */
async function expectEnded(page: Page, sentence: string): Promise<void> {
  await expect(page.getByTestId("tour-status")).toHaveText(sentence);
  await expect(page.getByRole("status").filter({ hasText: sentence })).toHaveCount(1);
  await expect(page.getByTestId("user-menu").filter({ visible: true }).first()).toBeFocused();
}

/** Phone, the spike: step 1 inside the modal drawer holds focus, passes axe and swallows taps; Esc stores skipped. */
async function phoneFirstStep(browser: Browser, project: string): Promise<void> {
  const { api } = await samWithAgent();
  const sam = await openAs(browser, SAM, project);
  try {
    const { page } = sam;
    await page.goto(`${BASE_URL}/agent`);
    await expect(page.getByTestId("mobile-nav-trigger")).toBeVisible();
    const url = page.url();

    // ---- The top bar's user menu: "Take the tour" after Settings, before Sign out
    await page.getByTestId("user-menu").click();
    const item = page.getByTestId("user-menu-tour");
    await expect(item).toHaveText("Take the tour");
    const items = await page.getByRole("menuitem").allInnerTexts();
    const at = items.findIndex((t) => t.includes("Take the tour"));
    expect(items[at - 1], "after Settings").toContain("Settings");
    expect(items[at + 1], "before Sign out").toContain("Sign out");
    await item.click();

    // ---- The drawer opens and step 1's coachmark is inside it, with Next focused
    const drawer = page.getByRole("dialog", { name: "Navigation" });
    await expect(drawer).toBeVisible();
    const card = page.locator(IN_DRAWER);
    await expect(card).toHaveAttribute("data-step", "alter");
    await expect(card).toHaveAttribute("aria-modal", "true");
    await expect(card).toHaveAccessibleName("Your Alter");
    await expect(card.getByTestId("tour-next")).toBeFocused();
    await expect(card.getByTestId("tour-back")).toHaveCount(0);
    // ---- 35-08: the spotlight sits on the real drawer entry, its ring inside the drawer's edge
    await expectSpotlightAround(page, "nav-agent");

    // ---- Tab and Shift+Tab stay inside the coachmark
    for (const key of ["Tab", "Tab", "Tab", "Shift+Tab"]) {
      await page.keyboard.press(key);
      expect(await focusInCoachmark(page), `${key} keeps focus in the coachmark`).toBe(true);
    }
    await card.getByTestId("tour-next").focus();

    await expectNoSeriousA11y(page, "[data-mobile-nav]", { failOn: ["aria-hidden-focus"] });
    await captureReview(page, "0035-tour-drawer-390");

    // ---- A tap on the dimmed area does nothing: no navigation, the drawer and the step stay
    await page.getByTestId("tour-scrim").click({ position: { x: 40, y: 140 } });
    await expect(page).toHaveURL(url);
    await expect(drawer).toBeVisible();
    await expect(card).toHaveAttribute("data-step", "alter");

    // ---- Esc ends the tour as skipped: the coachmark goes, the drawer closes, the server stores it
    await page.keyboard.press("Escape");
    await expect(page.locator(COACHMARK)).toHaveCount(0);
    await expect(drawer).toBeHidden();
    await expect.poll(() => storedTour(api)).toBe("skipped");
    // ---- 35-08: the end is announced, and focus goes back to the top bar's user menu that launched it
    await expectEnded(page, "Tour skipped. You can take it again from your user menu.");
  } finally {
    await sam.context.close();
    await api.dispose();
  }
}

/** Opens the user menu (the top bar's on a phone, the rail's from 768 px) and taps "Take the tour". */
async function takeTheTour(page: Page): Promise<void> {
  await page.getByTestId("user-menu").filter({ visible: true }).first().click({ timeout: 15_000 });
  await page.getByTestId("user-menu-tour").click({ timeout: 15_000 });
}

/** Phone: Search (a page step) closes the drawer, Back reopens it, Done on the last step stores done. */
async function phoneWalk(browser: Browser, project: string): Promise<void> {
  const { api } = await samWithAgent();
  expect((await api.put("/api/v1/me/tour", { data: { state: "skipped" } })).ok()).toBe(true);
  const sam = await openAs(browser, SAM, project);
  try {
    const { page } = sam;
    await page.goto(`${BASE_URL}/agent`);
    await expect(page.getByTestId("mobile-nav-trigger")).toBeVisible();
    await takeTheTour(page);

    const drawer = page.getByRole("dialog", { name: "Navigation" });
    const card = page.locator(COACHMARK);
    await expect(page.locator(IN_DRAWER)).toHaveAttribute("data-step", "alter");

    // ---- Next through the drawer steps until Search, the first step in the page
    let previous = "alter";
    for (let i = 0; i < 9; i += 1) {
      const id = (await card.getAttribute("data-step")) ?? "";
      if (id === "search") break;
      previous = id;
      await expect(page.locator(IN_DRAWER)).toBeVisible();
      await card.getByTestId("tour-next").click();
      await expect(card).not.toHaveAttribute("data-step", id);
    }
    await expect(card).toHaveAttribute("data-step", "search");
    await expect(drawer).toBeHidden();
    await expect(page.locator(`[data-mobile-nav] ${COACHMARK}`)).toHaveCount(0);
    await expect(card).toHaveAttribute("data-form", "card");
    await expect(card.getByTestId("tour-next")).toBeFocused();
    await expectNoSeriousA11y(page, COACHMARK, { failOn: ["aria-hidden-focus"] });
    await captureReview(page, "0035-tour-sheet-390");

    // ---- Back from Search reopens the drawer on the step before it
    await card.getByTestId("tour-back").click();
    await expect(drawer).toBeVisible();
    await expect(page.locator(IN_DRAWER)).toHaveAttribute("data-step", previous);
    await expect(page.locator(IN_DRAWER).getByTestId("tour-next")).toBeFocused();
    await expect(page.locator(IN_DRAWER).getByTestId("tour-back")).toHaveAccessibleName("Back");

    // ---- Next to the end: Settings is the last step, Done stores done
    await page.locator(IN_DRAWER).getByTestId("tour-next").click();
    await expect(card).toHaveAttribute("data-step", "search");
    await card.getByTestId("tour-next").click();
    await expect(card).toHaveAttribute("data-step", "settings");
    await expect(card.getByTestId("tour-skip")).toHaveCount(0);
    await expect(card.getByTestId("tour-done")).toBeFocused();
    await card.getByTestId("tour-done").click();
    await expect(card).toHaveCount(0);
    await expect.poll(() => storedTour(api)).toBe("done");
    await expectEnded(page, "Tour finished.");
  } finally {
    await sam.context.close();
    await api.dispose();
  }
}

/** Desktop: the popover beside the rail entry, focus kept inside, → moves, Esc stores skipped. */
async function desktopFirstStep(browser: Browser, project: string): Promise<void> {
  const { api } = await samWithAgent();
  const sam = await openAs(browser, SAM, project);
  try {
    const { page } = sam;
    await page.goto(`${BASE_URL}/agent`);
    await expect(page.getByTestId("nav-agent")).toBeVisible();
    await takeTheTour(page);

    const card = page.locator(COACHMARK);
    await expect(card).toHaveAttribute("data-step", "alter");
    await expect(card).toHaveAttribute("data-form", "popover");
    await expect(card).toHaveAccessibleName("Your Alter");
    await expect(card.getByTestId("tour-next")).toBeFocused();
    const anchor = await page.getByTestId("nav-agent").boundingBox();
    const box = await card.boundingBox();
    expect(box?.x ?? 0, "the popover sits to the right of the rail entry").toBeGreaterThanOrEqual(
      (anchor?.x ?? 0) + (anchor?.width ?? Number.POSITIVE_INFINITY),
    );
    await expectSpotlightAround(page, "nav-agent");
    await captureReview(page, "0035-tour-popover-1440");
    for (const key of ["Tab", "Tab", "Shift+Tab"]) {
      await page.keyboard.press(key);
      expect(await focusInCoachmark(page), `${key} keeps focus in the coachmark`).toBe(true);
    }
    await expectNoSeriousA11y(page, COACHMARK);

    // ---- A click on the dimmed area does nothing
    const url = page.url();
    await page.getByTestId("tour-scrim").click({ position: { x: 900, y: 400 } });
    await expect(page).toHaveURL(url);
    await expect(card).toHaveAttribute("data-step", "alter");

    // ---- 35-08: the spotlight follows its anchor when the window changes size
    await page.setViewportSize({ width: 1280, height: 800 });
    await expectSpotlightAround(page, "nav-agent");
    await expect(card).toHaveAttribute("data-step", "alter");

    // ---- → is Next; Esc ends as skipped
    await card.getByTestId("tour-next").focus();
    await page.keyboard.press("ArrowRight");
    await expect(card).not.toHaveAttribute("data-step", "alter");
    await expect(card).toContainText(/^2 of \d/);
    await expect(card.getByTestId("tour-next")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
    await expect.poll(() => storedTour(api)).toBe("skipped");
    // ---- 35-08: the end is announced, and focus goes back to the rail's user menu that launched it
    await expectEnded(page, "Tour skipped. You can take it again from your user menu.");
  } finally {
    await sam.context.close();
    await api.dispose();
  }
}

/** Desktop: Next through every step (each a popover by its real element) and Done on the last one stores done. */
async function desktopWalk(browser: Browser, project: string): Promise<void> {
  const { api } = await samWithAgent();
  expect((await api.put("/api/v1/me/tour", { data: { state: "skipped" } })).ok()).toBe(true);
  const sam = await openAs(browser, SAM, project);
  try {
    const { page } = sam;
    await page.goto(`${BASE_URL}/agent`);
    await expect(page.getByTestId("nav-agent")).toBeVisible();
    await takeTheTour(page);
    const card = page.locator(COACHMARK);
    await expect(card).toHaveAttribute("data-step", "alter");
    for (let i = 0; i < 9; i += 1) {
      if ((await card.getByTestId("tour-done").count()) > 0) break;
      const id = (await card.getAttribute("data-step")) ?? "";
      await expect(card).toHaveAttribute("data-form", "popover");
      await card.getByTestId("tour-next").click();
      await expect(card).not.toHaveAttribute("data-step", id);
    }
    await expect(card).toHaveAttribute("data-step", "settings");
    await expect(card.getByTestId("tour-skip")).toHaveCount(0);
    await expect(card.getByTestId("tour-done")).toBeFocused();
    await card.getByTestId("tour-done").click();
    await expect(card).toHaveCount(0);
    await expect.poll(() => storedTour(api)).toBe("done");
    await expectEnded(page, "Tour finished.");
  } finally {
    await sam.context.close();
    await api.dispose();
  }
}

test("the tour starts from the user menu: step 1 holds focus, the dimmed area does nothing, Esc stores skipped", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  if (info.project.name === "mobile") await phoneFirstStep(browser, info.project.name);
  else await desktopFirstStep(browser, info.project.name);
});

test("the tour walks to its last step across the drawer and the page; Done stores done", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  if (info.project.name === "mobile") await phoneWalk(browser, info.project.name);
  else await desktopWalk(browser, info.project.name);
});

/**
 * 35-08 (UI-SPEC § 4.1, § 4.4): a re-run from a page without the tour's Agent entries (Settings) first goes to `/agent`
 * and starts at step 1; browser Back during the tour ends it as skipped.
 */
async function reRunFromSettings(browser: Browser, project: string): Promise<void> {
  const { api } = await samWithAgent();
  const sam = await openAs(browser, SAM, project);
  try {
    const { page } = sam;
    await page.goto(`${BASE_URL}/settings/profile`);
    await expect(page.getByTestId("user-menu").filter({ visible: true }).first()).toBeVisible();
    await takeTheTour(page);

    await expect(page).toHaveURL(/\/agent(?:[/?#]|$)/);
    const card = page.locator(project === "mobile" ? IN_DRAWER : COACHMARK);
    await expect(card).toHaveAttribute("data-step", "alter");
    await expect(card).toContainText(/^1 of \d/);
    await expect(card.getByTestId("tour-next")).toBeFocused();
    await expectSpotlightAround(page, "nav-agent");

    // ---- Back during the tour: the tour ends as skipped, on the page Back went to
    await page.goBack();
    await expect(page.locator(COACHMARK)).toHaveCount(0);
    await expect(page).toHaveURL(/\/settings\/profile/);
    await expect.poll(() => storedTour(api)).toBe("skipped");
    await expect(page.getByTestId("tour-status")).toHaveText(
      "Tour skipped. You can take it again from your user menu.",
    );
  } finally {
    await sam.context.close();
    await api.dispose();
  }
}

test("a re-run from Settings starts on /agent at step 1, and browser Back ends it as skipped", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  await reRunFromSettings(browser, info.project.name);
});

// ---------------------------------------------------------------- 35-14: the tour review

/** The coachmark's count line ("2 of 9", "2 de 9"): the first paragraph of the card. */
const countLine = (card: Locator) => card.locator("p").first();

/** Reads "1 of N" (or "1 de N") on the first step and answers N. */
async function totalOf(card: Locator, word = "of"): Promise<number> {
  await expect(countLine(card)).toHaveText(new RegExp(`^1 ${word} \\d+$`));
  const text = (await countLine(card).textContent()) ?? "";
  return Number(text.split(" ").at(-1));
}

/** `openAs` with extra context options (a browser language, reduced motion), signed in through the same form. */
async function openWith(
  browser: Browser,
  user: Actor,
  project: string,
  extra: { locale?: string; reducedMotion?: "reduce" } = {},
): Promise<{ context: BrowserContext; page: Page }> {
  const mobile = project === "mobile";
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
    ...(extra.locale ? { locale: extra.locale } : {}),
    ...(extra.reducedMotion ? { reducedMotion: extra.reducedMotion } : {}),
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

/** `/agent` with the shell's user menu showing (the rail's from 768 px, the top bar's below). */
async function openAgentHome(page: Page): Promise<void> {
  await page.goto(`${BASE_URL}/agent`);
  await expect(page).not.toHaveURL(/\/welcome(?:[?#]|$)/);
  await expect(page.getByTestId("user-menu").filter({ visible: true }).first()).toBeVisible();
}

/** Starts the tour from the user menu on `/agent` and answers the coachmark (inside the drawer on a phone). */
async function startOnAgent(page: Page, project: string): Promise<Locator> {
  await openAgentHome(page);
  await takeTheTour(page);
  const card = page.locator(project === "mobile" ? IN_DRAWER : COACHMARK);
  await expect(card).toHaveAttribute("data-step", "alter");
  return page.locator(COACHMARK);
}

/** Next on the current step, waiting until another step shows. Answers the new step id. */
async function next(card: Locator): Promise<string> {
  const id = (await card.getAttribute("data-step")) ?? "";
  // Bounded: an inert (leaving) card never takes the click, and an unbounded click would hang until the test timeout.
  await card.getByTestId("tour-next").click({ timeout: 15_000 });
  await expect(card).not.toHaveAttribute("data-step", id);
  await expect(card).toHaveAttribute("data-step", /.+/);
  return (await card.getAttribute("data-step")) ?? "";
}

/** Whether the focused element sits inside the open phone drawer. */
const focusInDrawer = (page: Page) =>
  page.evaluate(() => !!document.activeElement?.closest("[data-mobile-nav]"));

test.describe("review", () => {
  test("the user menu and the first step pass review in the phone drawer and as the desktop popover", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const project = info.project.name;
    const mobile = project === "mobile";
    const { api, samId } = await samWithAgent();
    await resetTour(samId);
    try {
      // ---- The user menu open with "Ver tutorial" (a Spanish browser), at 360 on a phone and 1440 on desktop
      const es = await openWith(browser, SAM, project, { locale: "es-ES" });
      try {
        const { page } = es;
        if (mobile) await page.setViewportSize({ width: 360, height: 780 });
        await openAgentHome(page);
        await page.getByTestId("user-menu").filter({ visible: true }).first().click();
        await expect(page.getByTestId("user-menu-tour")).toHaveText("Ver tutorial");
        await expectNoSeriousA11y(page, '[role="menu"]');
        await expect.soft(page.getByRole("menuitem").filter({ hasText: "Ver tutorial" })).toHaveCount(1);
        await captureReview(page, `0035-tour-menu-${mobile ? "360" : "1440"}`);
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("user-menu-tour")).toHaveCount(0);
      } finally {
        await es.context.close();
      }

      // ---- Step 1, Your Alter: in the drawer on a phone, the popover beside the rail entry on desktop
      const sam = await openAs(browser, SAM, project);
      try {
        const { page } = sam;
        const card = await startOnAgent(page, project);
        await expect(card).toHaveAttribute("data-form", mobile ? "card" : "popover");
        await expect(card.getByTestId("tour-next")).toBeFocused();
        await expectSpotlightAround(page, "nav-agent");
        await reviewScreen(page, "0035-tour-alter", { root: "body", touch: COACHMARK });
        if (mobile) {
          await page.setViewportSize({ width: 360, height: 780 });
          await expect(page.locator(IN_DRAWER)).toHaveAttribute("data-step", "alter");
          await expectSpotlightAround(page, "nav-agent");
          for (const theme of ["light", "dark"] as const) {
            await page.emulateMedia({ colorScheme: theme });
            await screenChecks(page, `0035-tour-alter-360 (${theme})`, { root: "body", touch: COACHMARK });
          }
          await captureReview(page, "0035-tour-alter-360");
        }
        // The review never stored anything: the tour is still running and the state still empty.
        expect(await storedTour(api)).toBeNull();
        await page.keyboard.press("Escape");
        await expect.poll(() => storedTour(api)).toBe("skipped");
      } finally {
        await sam.context.close();
      }
    } finally {
      await api.dispose();
    }
  });

  test("every step passes axe in both themes, counts its place and focuses its primary button", async ({
    browser,
  }, info) => {
    test.setTimeout(360_000);
    const project = info.project.name;
    const mobile = project === "mobile";
    const { api } = await samWithAgent();
    const sam = await openAs(browser, SAM, project);
    try {
      const { page } = sam;
      const card = await startOnAgent(page, project);
      const total = await totalOf(card);
      const seen: string[] = [];
      for (let n = 1; n <= total; n += 1) {
        await expect(countLine(card)).toHaveText(`${n} of ${total}`);
        const id = (await card.getAttribute("data-step")) ?? "";
        seen.push(id);
        const last = n === total;
        await expect(card.getByTestId(last ? "tour-done" : "tour-next")).toBeFocused();
        await expect(card.getByTestId("tour-back")).toHaveCount(n === 1 ? 0 : 1);
        await expect(card).toHaveAttribute("data-form", mobile ? "card" : "popover");
        for (const theme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme: theme });
          await screenChecks(page, `step ${n} ${id} (${theme})`, { root: "body", touch: COACHMARK });
        }
        await page.emulateMedia({ colorScheme: "light" });
        if (id === "tools" || id === "settings") {
          await captureReview(page, `0035-tour-${id}-${tagOf(project)}`);
          if (mobile) {
            await page.setViewportSize({ width: 360, height: 780 });
            await expect(card).toHaveAttribute("data-step", id);
            await screenChecks(page, `step ${n} ${id} at 360`, { root: "body", touch: COACHMARK });
            await captureReview(page, `0035-tour-${id}-360`);
            await page.setViewportSize({ width: 390, height: 844 });
            await expect(card).toHaveAttribute("data-step", id);
          }
        }
        if (!last) await next(card);
      }
      expect(seen[0]).toBe("alter");
      expect(seen.at(-1)).toBe("settings");
      expect(seen, "tools is one of the steps").toContain("tools");
      expect(new Set(seen).size, "no step shows twice").toBe(seen.length);
      await card.getByTestId("tour-done").click();
      await expect.poll(() => storedTour(api)).toBe("done");
    } finally {
      await sam.context.close();
      await api.dispose();
    }
  });

  test("the keyboard drives the tour: focus stays inside, the arrows move, Done and Escape store the outcome", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const project = info.project.name;
    const mobile = project === "mobile";
    const { api } = await samWithAgent();
    const sam = await openAs(browser, SAM, project);
    try {
      const { page } = sam;
      const card = await startOnAgent(page, project);
      const total = await totalOf(card);
      await expect(card.getByTestId("tour-next")).toBeFocused();
      await expect(card.getByTestId("tour-back"), "step 1 has no Back").toHaveCount(0);

      // ---- Tab and Shift+Tab, ten times each, never leave the coachmark (nor, on a phone, the drawer)
      for (const key of ["Tab", "Shift+Tab"]) {
        for (let i = 0; i < 10; i += 1) {
          await page.keyboard.press(key);
          expect(await focusInCoachmark(page), `${key} #${i + 1} keeps focus in the coachmark`).toBe(true);
          if (mobile)
            expect(await focusInDrawer(page), `${key} #${i + 1} keeps focus in the drawer`).toBe(true);
        }
      }

      // ---- ← on step 1 does nothing; → and ← move one step
      await card.getByTestId("tour-next").focus();
      await page.keyboard.press("ArrowLeft");
      await expect(card).toHaveAttribute("data-step", "alter");
      await expect(countLine(card)).toHaveText(`1 of ${total}`);
      await page.keyboard.press("ArrowRight");
      await expect(countLine(card)).toHaveText(`2 of ${total}`);
      await expect(card).not.toHaveAttribute("data-step", "alter");
      await expect(card.getByTestId("tour-next")).toBeFocused();
      await page.keyboard.press("ArrowLeft");
      await expect(countLine(card)).toHaveText(`1 of ${total}`);
      await expect(card).toHaveAttribute("data-step", "alter");
      await expect(card.getByTestId("tour-next")).toBeFocused();

      // ---- → to the last step: Done, no Skip, Done focused
      for (let n = 2; n <= total; n += 1) {
        await page.keyboard.press("ArrowRight");
        await expect(countLine(card)).toHaveText(`${n} of ${total}`);
        await expect(card.getByTestId(n === total ? "tour-done" : "tour-next")).toBeFocused();
      }
      await expect(card).toHaveAttribute("data-step", "settings");
      await expect(card.getByTestId("tour-skip")).toHaveCount(0);
      await expect(card.getByTestId("tour-done")).toHaveText("Done");
      for (const key of ["Tab", "Shift+Tab", "Tab"]) {
        await page.keyboard.press(key);
        expect(await focusInCoachmark(page), `${key} on the last step stays in the coachmark`).toBe(true);
      }
      await card.getByTestId("tour-done").focus();
      await page.keyboard.press("Enter");
      await expect(card).toHaveCount(0);
      await expect.poll(() => storedTour(api)).toBe("done");
      await expectEnded(page, "Tour finished.");

      // ---- A re-run, then Escape: skipped, and focus back on the user menu
      await takeTheTour(page);
      await expect(card).toHaveAttribute("data-step", "alter");
      await expect(card.getByTestId("tour-next")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(card).toHaveCount(0);
      await expect.poll(() => storedTour(api)).toBe("skipped");
      await expectEnded(page, "Tour skipped. You can take it again from your user menu.");
    } finally {
      await sam.context.close();
      await api.dispose();
    }
  });

  test("under reduced motion no coachmark, scrim or spotlight animates", async ({ browser }, info) => {
    test.setTimeout(180_000);
    const project = info.project.name;
    const { api } = await samWithAgent();
    const sam = await openWith(browser, SAM, project, { reducedMotion: "reduce" });
    try {
      const { page } = sam;
      expect(await page.evaluate(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(
        true,
      );
      const running = () =>
        page.evaluate(() =>
          [
            ...document.querySelectorAll(
              '[data-testid="tour-coachmark"], [data-testid="tour-spotlight"], [data-testid="tour-scrim"]',
            ),
          ].flatMap((el) =>
            el
              .getAnimations({ subtree: true })
              .map((a) => `${el.getAttribute("data-testid")}: ${a.constructor.name}`),
          ),
        );
      const card = await startOnAgent(page, project);
      expect(await running(), "step 1 appears without motion").toEqual([]);
      // Every step, the drawer → page hand-over on a phone included: checked on the frame right after Next.
      for (let i = 0; i < 12; i += 1) {
        if ((await card.getByTestId("tour-done").count()) > 0) break;
        const id = (await card.getAttribute("data-step")) ?? "";
        await card.getByTestId("tour-next").click();
        await expect(card).not.toHaveAttribute("data-step", id);
        expect(await running(), `right after Next from ${id}`).toEqual([]);
      }
      await expect(card).toHaveAttribute("data-step", "settings");
      await card.getByTestId("tour-done").click();
      await expect.poll(() => storedTour(api)).toBe("done");
    } finally {
      await sam.context.close();
      await api.dispose();
    }
  });
});
