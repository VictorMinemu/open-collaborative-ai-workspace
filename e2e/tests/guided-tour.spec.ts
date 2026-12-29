import { type APIRequestContext, type Browser, expect, type Page, test } from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { BASE_URL, openAs, SAM } from "../support/actors";
import { freshPersonalAgent, samApi } from "../support/agent-section";
import { captureReview } from "../support/layout";
import { skipInterview } from "../support/skills";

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
 * matters after the interview (35-CONTEXT D-16..D-18): the interview's end is reached here through the owner's skip
 * route until the shared seed helper exists; once the server refuses an owner skip, swap `skipInterview` for it.
 */
async function samWithAgent(): Promise<{ api: APIRequestContext }> {
  const { sam: api, samId } = await samApi();
  const agent = await freshPersonalAgent(SAM, samId);
  await skipInterview(api, agent.id);
  const res = await api.put("/api/v1/me/tour", { data: { state: "done" } });
  expect(res.ok(), "reset the stored tour state").toBe(true);
  return { api };
}

async function storedTour(api: APIRequestContext): Promise<string | null> {
  const me = (await (await api.get("/api/v1/me")).json()) as { tour?: { state: string } | null };
  return me.tour?.state ?? null;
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
  await page.getByTestId("user-menu").filter({ visible: true }).first().click();
  await page.getByTestId("user-menu-tour").click();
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
