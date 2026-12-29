import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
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
 * outcome is the server's (`PUT /me/tour`), read back from `GET /me`. Plan 08 extends this spec (spotlight, scroll,
 * status line, focus return, browser Back).
 */

test.describe.configure({ mode: "serial" });

const COACHMARK = '[data-testid="tour-coachmark"]';
const IN_DRAWER = `[data-mobile-nav] [data-tour-slot] ${COACHMARK}`;

/** Sam with a personal agent whose interview is skipped, and a known stored tour state to move away from. */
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

test("phone: the tour starts from the user menu with its first step inside the drawer, holds focus, and Esc stores skipped", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "mobile", "the drawer is the phone navigation");
  test.setTimeout(120_000);
  const { api } = await samWithAgent();
  const sam = await openAs(browser, SAM, info.project.name);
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
  } finally {
    await sam.context.close();
    await api.dispose();
  }
});
