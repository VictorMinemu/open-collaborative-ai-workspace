import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
// The inventory is code (WZC-06): whether Claude Code offers Auto is read from it, as work-zone-controls.spec does.
import { isExposed } from "../../packages/contracts/src/runtime-controls/index.ts";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import {
  captureReview,
  expectNoSidewaysScroll,
  expectTouchTargets,
  unnamedControls,
} from "../support/layout";
import {
  closeSurface,
  openNewSession,
  openSurface,
  pickAgentModel,
  pickFolder,
  startSession,
} from "../support/new-session";
import { showOptions } from "../support/session-controls";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN } from "./env";

/**
 * The mode new Work Zone sessions start in (Phase 07.13.1.1.3, D-04, D-05, D-08; WZP-03, WZP-04; ADR-0050) end to end
 * on the real API, web and local-runtime daemon in fake-runtime mode, at 1440 and 390, light and dark. Wren (a
 * developer, this spec's own actor) owns a device that opted in to Full access, in an organization that allows it:
 * - Settings › Work Zone sits in her account settings (current page on desktop) with the five modes in the composer's
 *   order; turning "Start in the last mode I used" off and choosing Full access each save at once ("Saved"), and the
 *   API answers `fullAccess` with remembering off. The New session dialog on her repository then opens on Full access:
 *   the Permission mode chip names it in the warning tone (07.22: `data-tone="warning"`, the old pill), Full access is
 *   the chosen row of the Permissions surface, no "isn't available here" note, and the session the API creates is
 *   `fullAccess` (D-04, D-05);
 * - remembering on reads "Last used: Full access"; changing that session's mode to Automatic (Edit without asking where
 *   the inventory hides Automatic) from the composer's permission menu is recorded by the API as her last mode,
 *   Settings reads it, and the next New session dialog opens on it (D-03, D-04).
 * Mode words are 07.22's plain ones (D-11): Ask first, Edit without asking, Automatic, Full access, Plan only.
 * Each check reads the API as well as the page. The settings page passes axe in light and dark, names every control,
 * never scrolls sideways and keeps 44 px targets on phones; the review screenshots are `07131113-*` (D-08). `afterAll`
 * archives the spec's sessions, stops the device, restores the organization's `allowFullAccess` as it was and puts
 * Wren's preferences back to the defaults (T-07.13.1.1.3-02-05).
 */

test.describe.configure({ mode: "serial" });

const WREN: Actor = { name: "Wren Mode", email: "wren-wzp@ocw.test", password: "wren-e2e-password-123" };

const MODE_LABELS = ["Ask first", "Edit without asking", "Automatic", "Full access", "Plan only"];
/**
 * The mode the composer change moves to: Automatic where the inventory exposes it for Claude Code, else Edit without
 * asking.
 */
const AUTO = isExposed("claude-code", "mode.auto")
  ? { value: "auto", label: "Automatic" }
  : { value: "acceptEdits", label: "Edit without asking" };

type Prefs = { defaultPermissionMode: string; rememberLastMode: boolean; lastPermissionMode: string | null };

let admin: APIRequestContext;
let wren: APIRequestContext;
let tag = "";
let run = "";
let mobile = false;
let device: FakeDeviceHandle | null = null;
let projectName = "";
/** The organization's Full access switch as it was before this spec (restored in `afterAll`). */
let fullAccessBefore: boolean | null = null;
const contexts: BrowserContext[] = [];
const sessionIds: string[] = [];

async function open(browser: Browser): Promise<Page> {
  const { context, page } = await openAs(browser, WREN, test.info().project.name);
  contexts.push(context);
  return page;
}

async function prefsOf(api: APIRequestContext): Promise<Prefs> {
  const res = await api.get("/api/v1/me/work-zone-preferences");
  expect(res.ok(), `GET /me/work-zone-preferences: ${res.status()}`).toBe(true);
  return (await res.json()) as Prefs;
}

/** A toast `text` is on screen. Before a second change, `waitOutToasts` first (review IN-06). */
async function expectToast(page: Page, text: string): Promise<void> {
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: text }).first()).toBeVisible({
    timeout: 10_000,
  });
}

/**
 * Let every toast close before the next change (the pointer moved off: Sonner pauses a hovered toast), so the next
 * `expectToast` can only pass on that change's own toast, never on the previous change's "Saved".
 */
async function waitOutToasts(page: Page): Promise<void> {
  await page.mouse.move(0, 0);
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 15_000 });
}

/** Settings › Work Zone, loaded (the form, not its skeleton). */
async function openSettings(page: Page): Promise<Locator> {
  await page.goto(`${BASE_URL}/settings/work-zone`);
  const card = page.getByTestId("wz-prefs-card");
  await expect(card.getByRole("radiogroup", { name: "Default permission mode" })).toBeVisible({
    timeout: 30_000,
  });
  return card;
}

/** A mode of the Settings › Work Zone form (`wz-prefs-mode-<value>`, ids unchanged by 07.22). */
const prefsMode = (card: Locator, value: string) => card.getByTestId(`wz-prefs-mode-${value}`);

/** The New session dialog on Wren's repository with Claude Code (the shared helper, 07.22-24). */
async function openOnRepository(page: Page): Promise<Locator> {
  const dialog = await openNewSession(page);
  await pickFolder(page, projectName);
  await pickAgentModel(page, "claude-code");
  return dialog;
}

/** A row of the Permissions surface (open). */
const modeRow = (surface: Locator, value: string) =>
  surface.locator(`[data-testid="mode-option"][data-value="${value}"]`);

test.beforeAll(async () => {
  test.setTimeout(180_000);
  mobile = test.info().project.name === "mobile";
  tag = mobile ? "390" : "1440";
  run = `${tag}-${Date.now().toString(36)}`;
  admin = await apiAs(ADMIN);
  await ensureMember(admin, WREN, "developer");
  wren = await apiAs(WREN);
  const policy = await admin.get("/api/v1/work-zone-policy");
  expect(policy.ok(), `GET /work-zone-policy: ${policy.status()}`).toBe(true);
  fullAccessBefore = ((await policy.json()) as { allowFullAccess: boolean }).allowFullAccess;
  const allow = await admin.put("/api/v1/work-zone-policy", { data: { allowFullAccess: true } });
  expect(allow.ok(), await allow.text()).toBe(true);
  // A clean start for a retry: Wren's preferences are the defaults until the settings page changes them.
  const reset = await wren.put("/api/v1/me/work-zone-preferences", {
    data: { defaultPermissionMode: "default", rememberLastMode: true },
  });
  expect(reset.status(), await reset.text()).toBe(200);
  projectName = `wzp-${run}`;
  device = await startFakeDevice(wren, {
    name: `E2E Start mode ${run}`,
    projectName,
    env: { OCW_ALLOW_FULL_ACCESS: "1" },
  });
  await expect
    .poll(
      async () => {
        const { devices } = (await (await wren.get("/api/v1/devices")).json()) as {
          devices: Array<{ id: string; fullAccessOptIn: boolean }>;
        };
        return devices.find((d) => d.id === device?.deviceId)?.fullAccessOptIn;
      },
      { timeout: 15_000, message: "the device reports its Full access opt-in" },
    )
    .toBe(true);
});

test.afterAll(async () => {
  for (const c of contexts) await c.close().catch(() => undefined);
  for (const id of sessionIds) {
    for (const api of [wren, admin]) {
      const res = await api?.post(`/api/v1/work-sessions/${id}/archive`, { data: {} }).catch(() => null);
      if (res?.ok()) break;
    }
  }
  await device?.stop().catch(() => undefined);
  if (fullAccessBefore !== null) {
    await admin
      ?.put("/api/v1/work-zone-policy", { data: { allowFullAccess: fullAccessBefore } })
      .catch(() => undefined);
  }
  await wren
    ?.put("/api/v1/me/work-zone-preferences", {
      data: { defaultPermissionMode: "default", rememberLastMode: true },
    })
    .catch(() => undefined);
  await wren?.dispose();
  await admin?.dispose();
});

test("Settings › Work Zone sets Full access as the default, and the New session dialog opens on it", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const page = await open(browser);
  const card = await openSettings(page);
  if (!mobile) {
    const entry = page.getByTestId("settings-nav-work-zone").filter({ visible: true }).first();
    await expect(entry).toBeVisible();
    await expect(entry).toHaveAttribute("aria-current", "page");
  }

  // ---- the five modes in the composer's order, Ask first checked; Full access says what still decides it
  const radios = card.getByRole("radio");
  await expect(radios).toHaveCount(5);
  for (const [i, label] of MODE_LABELS.entries()) await expect(radios.nth(i)).toContainText(label);
  await expect(prefsMode(card, "default")).toHaveAttribute("aria-checked", "true");
  await expect(prefsMode(card, "fullAccess")).toContainText(
    "Changes files and runs commands without asking. Only on a computer set aside for this. Your organization and each device must still allow it.",
  );
  // A retry keeps the mode the failed attempt recorded (only the API writes it), so the line follows the API.
  const before = await prefsOf(wren);
  await expect(card.getByTestId("wz-prefs-last-used")).toHaveText(
    before.lastPermissionMode ? /^Last used: / : "Not used yet",
  );

  // ---- remembering off, then Full access: each change saves at once
  const remember = card.getByRole("switch", { name: "Start in the last mode I used" });
  await expect(remember).toHaveAttribute("aria-checked", "true");
  await remember.click();
  await expectToast(page, "Saved");
  await expect(remember).toHaveAttribute("aria-checked", "false");
  await waitOutToasts(page);
  await prefsMode(card, "fullAccess").click();
  await expectToast(page, "Saved");
  await expect(prefsMode(card, "fullAccess")).toHaveAttribute("aria-checked", "true");
  await expect(prefsMode(card, "default")).toHaveAttribute("aria-checked", "false");
  await expect
    .poll(() => prefsOf(wren))
    .toMatchObject({ defaultPermissionMode: "fullAccess", rememberLastMode: false });

  // ---- the page: axe in both themes, every control named, no sideways scroll, 44 px targets on phones
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expectNoSeriousA11y(page, '[data-testid="wz-prefs-card"]');
  await page.emulateMedia({ colorScheme: "dark" });
  await expectNoSeriousA11y(page, '[data-testid="wz-prefs-card"]');
  await page.emulateMedia({ colorScheme: "light" });
  expect(await unnamedControls(page), "settings work zone: unnamed controls").toEqual([]);
  await expectNoSidewaysScroll(page, "settings work zone");
  await expectTouchTargets(page, '[data-testid="wz-prefs-card"]');
  await captureReview(page, `07131113-settings-work-zone-${tag}`);

  // ---- the dialog opens on Full access, in the chip's warning tone and with no note
  const dialog = await openOnRepository(page);
  const chipMode = dialog.getByTestId("chip-mode");
  await expect(chipMode).toContainText("Full access", { timeout: 15_000 });
  await expect(chipMode).toHaveAttribute("data-tone", "warning");
  const modes = await openSurface(page, "mode");
  await expect(modeRow(modes, "fullAccess")).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
  await expect(page.getByTestId("new-session-mode-note")).toHaveCount(0);
  await modeRow(modes, "fullAccess").scrollIntoViewIfNeeded();
  await captureReview(page, `07131113-new-session-full-access-${tag}`);
  await closeSurface(page, "mode");

  // ---- Start: the API created the session in Full access
  const id = await startSession(page);
  sessionIds.push(id);
  const detail = (await (await wren.get(`/api/v1/work-sessions/${id}`)).json()) as {
    session: { permissionMode: string };
  };
  expect(detail.session.permissionMode).toBe("fullAccess");
});

test("Start in the last mode I used: a mode changed in a session is where the next dialog opens", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const sessionId = sessionIds[0];
  test.skip(!sessionId, "needs the Full access session of the test above");
  const page = await open(browser);

  // ---- remembering on: the last mode is the Full access start above
  const card = await openSettings(page);
  const remember = card.getByRole("switch", { name: "Start in the last mode I used" });
  await expect(remember).toHaveAttribute("aria-checked", "false");
  await remember.click();
  await expectToast(page, "Saved");
  await expect(remember).toHaveAttribute("aria-checked", "true");
  await expect(card.getByTestId("wz-prefs-last-used")).toHaveText("Last used: Full access");
  await expect
    .poll(() => prefsOf(wren))
    .toMatchObject({ rememberLastMode: true, lastPermissionMode: "fullAccess" });

  // ---- the composer's permission menu moves the session to Automatic; the API records it as her last mode
  await page.goto(`${BASE_URL}/work-zone/${sessionId}`);
  await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout: 30_000 });
  await showOptions(page);
  const chip = page.getByTestId("permission-chip");
  await expect(chip).toContainText("Full access", { timeout: 15_000 });
  await chip.click();
  const menu = page.getByTestId("permission-menu");
  await expect(menu).toBeVisible();
  await menu.locator(`[data-testid="permission-option"][data-value="${AUTO.value}"]`).click();
  await expect(menu).toBeHidden();
  await expect(chip).toContainText(AUTO.label, { timeout: 10_000 });
  await expect
    .poll(() => prefsOf(wren), { timeout: 10_000 })
    .toMatchObject({ lastPermissionMode: AUTO.value });

  // ---- Settings reads it
  const again = await openSettings(page);
  await expect(again.getByTestId("wz-prefs-last-used")).toHaveText(`Last used: ${AUTO.label}`);

  // ---- the next dialog opens on it; closed without starting
  const dialog = await openOnRepository(page);
  const chipMode = dialog.getByTestId("chip-mode");
  await expect(chipMode).toContainText(AUTO.label, { timeout: 15_000 });
  await expect(chipMode).not.toHaveAttribute("data-tone", "warning");
  const modes = await openSurface(page, "mode");
  await expect(modeRow(modes, AUTO.value)).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
  await expect(page.getByTestId("new-session-mode-note")).toHaveCount(0);
  await closeSurface(page, "mode");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});
