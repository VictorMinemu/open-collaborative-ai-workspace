import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Where a Work Zone session keeps its controls. A wide screen shows them all: the header, the composer's row of menus
 * and the strip below it. A phone (below 768 px) keeps one bar on top and one row to write in; the rest is in two
 * sheets, "Session actions" (⋯) and "Prompt options" (+). These helpers open the right one and do nothing on a wide
 * screen, so a spec says what it wants to reach, not where it is.
 */
const PHONE = 768;
type Tab = "queue" | "changes" | "activity" | "browser" | "people" | "context";
const OPENER: Record<Tab, string> = {
  queue: "open-queue",
  changes: "open-changes",
  activity: "open-activity",
  browser: "open-browser",
  people: "session-people-button",
  context: "session-usage",
};

export const onPhone = (page: Page) => (page.viewportSize()?.width ?? PHONE) < PHONE;

/** The header's controls: on a phone, the bar and the sheet it opens. */
export const sessionHeader = (page: Page): Locator =>
  onPhone(page)
    ? page.locator('[data-testid="session-header"], [data-testid="session-details"]')
    : page.getByTestId("session-header");

/** The phone's ⋯ (it has the focus back when a panel closes) or the wide header's menu button. */
export const sessionActions = (page: Page): Locator =>
  page.getByTestId("session-header").getByRole("button", { name: "Session actions", exact: true });

/** What says "a turn runs" and stops it: the bar above the wide composer, the Stop in the phone's own row. */
export const workingControl = (page: Page): Locator =>
  onPhone(page) ? page.getByTestId("composer-form").getByTestId("interrupt") : page.getByTestId("agent-bar");

const details = (page: Page) => page.getByTestId("session-details");
const options = (page: Page) => page.getByTestId("composer-options");

/** A sheet on its way out still shows for a moment: only an open one counts (Base UI's own state attribute). */
const isOpen = (sheet: Locator) => sheet.and(sheet.page().locator("[data-open]")).isVisible();

/** Shows the session's details, panels, audience, view and actions. */
export async function showDetails(page: Page): Promise<void> {
  if (!onPhone(page) || (await isOpen(details(page)))) return;
  await expect(details(page)).toHaveCount(0);
  await sessionActions(page).click();
  await expect(details(page)).toBeVisible();
}

export async function hideDetails(page: Page): Promise<void> {
  if (!onPhone(page) || !(await isOpen(details(page)))) return;
  await page.keyboard.press("Escape");
  await expect(details(page)).toHaveCount(0);
}

/** Runs `look` with the session's details on screen and leaves the page as it was. */
export async function inDetails(page: Page, look: () => Promise<unknown>): Promise<void> {
  await showDetails(page);
  await look();
  await hideDetails(page);
}

/** Shows model, thinking, permissions, files and the checkout strip. */
export async function showOptions(page: Page): Promise<void> {
  if (!onPhone(page) || (await isOpen(options(page)))) return;
  await expect(options(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Prompt options", exact: true }).click();
  await expect(options(page)).toBeVisible();
}

export async function hideOptions(page: Page): Promise<void> {
  if (!onPhone(page) || !(await isOpen(options(page)))) return;
  await page.keyboard.press("Escape");
  await expect(options(page)).toHaveCount(0);
}

export async function inOptions(page: Page, look: () => Promise<unknown>): Promise<void> {
  await showOptions(page);
  await look();
  await hideOptions(page);
}

/** On a phone, opens a panel from the session's sheet. The wide header has a button for each. */
export async function openPhonePanel(page: Page, tab: Tab): Promise<void> {
  await showDetails(page);
  await details(page).getByTestId(OPENER[tab]).click();
  await expect(details(page)).toHaveCount(0);
  await expect(page.getByTestId("session-panel")).toHaveAttribute("data-panel", tab);
}
