import { expect, type Locator, type Page } from "@playwright/test";
import { BASE_URL } from "./actors";

/**
 * The New session dialog "What are we working on?" (Phase 07.22, D-10, D-11; UI-SPEC § 1 and § Test ids, R14),
 * driven the way a person does: one prompt box, then one row of four prefilled chips (Folder · Where it runs ·
 * Permission mode · Model). Each chip opens its surface below it on a desktop (a popover) and as a bottom sheet on a
 * phone; both carry the same `surface-*` test id and both live outside the dialog's DOM (portalled), so surfaces are
 * found on the page. Every spec that starts a session from the web goes through these helpers, so the next change of
 * the dialog is one file. Words are the plain ones (Ask first, Edit without asking, Automatic, Full access, Plan only;
 * How hard to think; Work in a separate copy).
 */

export type NewSessionChip = "folder" | "where" | "mode" | "model";
export type NewSessionAgent = "claude-code" | "codex";

/** The agents' names as the Model surface heads their groups (the `RUNTIMES` labels). */
const AGENT_LABELS: Readonly<Record<NewSessionAgent, string>> = {
  "claude-code": "Claude Code",
  codex: "Codex",
};

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The dialog (open or not). */
export const newSessionDialog = (page: Page): Locator => page.getByTestId("new-session-dialog");

/** A chip of the summary row. */
export const newSessionChip = (page: Page, chip: NewSessionChip): Locator =>
  newSessionDialog(page).getByTestId(`chip-${chip}`);

/** A chip's surface (popover on a desktop, bottom sheet on a phone). */
export const newSessionSurface = (page: Page, chip: NewSessionChip): Locator =>
  page.getByTestId(`surface-${chip}`);

/**
 * Opens Work Zone and its New session dialog, and waits until the chip row has replaced its loading shape (the
 * folders are in). Resolves with the dialog.
 */
export async function openNewSession(page: Page): Promise<Locator> {
  await page.goto(`${BASE_URL}/work-zone`);
  await page.getByTestId("new-session").click();
  const dialog = newSessionDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("chip-folder")).toBeVisible({ timeout: 15_000 });
  await expect(dialog.getByTestId("chip-model")).toBeVisible();
  return dialog;
}

/** Opens a chip's surface and resolves with it once it is shown. */
export async function openSurface(page: Page, chip: NewSessionChip): Promise<Locator> {
  const surface = newSessionSurface(page, chip);
  await newSessionChip(page, chip).click();
  await expect(surface).toBeVisible();
  return surface;
}

/** Closes a surface that is open (not one already closing itself) with Escape; the dialog stays open. */
export async function closeSurface(page: Page, chip: NewSessionChip): Promise<void> {
  const surface = newSessionSurface(page, chip);
  if (!(await surface.isVisible())) return;
  await page.keyboard.press("Escape");
  await expect(surface).toBeHidden();
  await expect(newSessionDialog(page)).toBeVisible();
}

/**
 * Chooses the folder named `name` in the Folder surface (`chip-folder` → `folder-option`). With more folders than the
 * surface lists unsearched, the name goes into its search first. The surface closes on the pick.
 */
export async function pickFolder(page: Page, name: string): Promise<void> {
  const surface = await openSurface(page, "folder");
  const search = surface.getByRole("textbox", { name: "Search folders" });
  if (await search.isVisible()) await search.fill(name);
  const option = surface
    .getByTestId("folder-option")
    .filter({ has: page.getByText(name, { exact: true }) })
    .getByTestId("project-option");
  await expect(option, `the folder ${name} is listed`).toBeVisible({ timeout: 15_000 });
  await option.click();
  await expect(surface).toBeHidden();
}

/**
 * Chooses the agent and its model in the Model surface (`chip-model` → `model-option`), and the effort under How hard
 * to think (`effort-option`) when given. `model` is a catalog id ("sonnet") or "default" (the agent's own default,
 * the default); an older model is reached through "Older models". The surface stays open after a model that lists
 * efforts, so it is closed here when no effort is given.
 */
export async function pickAgentModel(
  page: Page,
  agent: NewSessionAgent,
  model = "default",
  effort?: string,
): Promise<void> {
  const surface = await openSurface(page, "model");
  const group = surface.getByRole("group", { name: AGENT_LABELS[agent], exact: true });
  const option = surface.locator(
    `[data-testid="model-option"][data-runtime="${agent}"][data-value="${model}"]`,
  );
  const older = group.getByRole("button", { name: "Older models" });
  // The agent's catalog on the chosen device may still be loading: wait for the row or the fold that hides it.
  await expect(option.or(older).first(), `${AGENT_LABELS[agent]} lists ${model} on this device`).toBeVisible({
    timeout: 15_000,
  });
  if (!(await option.isVisible())) await older.click();
  await option.click();
  // A model with efforts keeps the surface open on How hard to think; any other pick closes it, through an exit
  // transition during which an Escape would reach the dialog itself. Wait until it is one or the other.
  const efforts = surface.getByRole("group", { name: "How hard to think" });
  const state = async () =>
    (await surface.isVisible()) ? ((await efforts.isVisible()) ? "efforts" : "closing") : "closed";
  await expect.poll(state, { message: "the Model surface settles after the pick" }).not.toBe("closing");
  if (effort !== undefined) {
    await efforts.locator(`[data-testid="effort-option"][data-value="${effort}"]`).click();
    await expect(surface).toBeHidden();
  } else if ((await state()) === "efforts") {
    await closeSurface(page, "model");
  }
}

/**
 * Chooses a permission mode by its plain label in the Permissions surface (`chip-mode` → `mode-option`): "Ask first",
 * "Edit without asking", "Automatic", "Full access" or "Plan only". A refused mode fails here with its reason rather
 * than being clicked in vain.
 */
export async function pickMode(page: Page, label: string): Promise<void> {
  const surface = await openSurface(page, "mode");
  const option = surface.getByRole("option", { name: new RegExp(`^${escapeRegExp(label)}`) });
  await expect(option, `${label} is offered`).toHaveAttribute("aria-disabled", "false", { timeout: 15_000 });
  await option.click();
  await expect(surface).toBeHidden();
  await expect(newSessionChip(page, "mode")).toContainText(label);
}

/** Turns Work in a separate copy on or off (`separate-copy`, inside the Folder surface; only a Git folder has it). */
export async function setSeparateCopy(page: Page, on: boolean): Promise<void> {
  const surface = await openSurface(page, "folder");
  const toggle = surface.getByTestId("separate-copy").getByRole("switch");
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute("aria-checked")) !== String(on)) await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", String(on));
  await closeSurface(page, "folder");
}

/** Types the first prompt ("What are we working on?"); Enter is not pressed (it would start). */
export async function typeFirstPrompt(page: Page, text: string): Promise<void> {
  await newSessionDialog(page).getByTestId("first-prompt").fill(text);
}

/** Presses Start session once it may be pressed, waits for the session page and resolves with the session's id. */
export async function startSession(page: Page): Promise<string> {
  const start = newSessionDialog(page).getByTestId("start-session");
  await expect(start).toBeEnabled({ timeout: 15_000 });
  await start.click();
  await expect(page).toHaveURL(/\/work-zone\/[0-9a-f-]{36}$/, { timeout: 15_000 });
  return new URL(page.url()).pathname.split("/").pop() ?? "";
}
