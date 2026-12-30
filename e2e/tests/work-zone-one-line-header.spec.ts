import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, openAs } from "../support/actors";
import { expectNoSidewaysScroll } from "../support/layout";
import { hideDetails, openPanel, sessionActions, showDetails } from "../support/session-controls";
import { asSuperuser } from "../support/superuser";
import { startFakeDevice } from "../support/work-zone-device";
import { ADMIN } from "./env";

/**
 * The session header is one line at every width and nothing of it covers the conversation. Measured in a real browser,
 * which is what a markup test cannot do: heights, overlaps, touch targets, and a phone with its keyboard open.
 */
const TITLE =
  "Sign in to Work Zone from the desktop app and keep the session after a restart, with the new consent screen, for every person of the company on their own computer";
const TEXT =
  "Please review how the sign-in flow keeps its state between restarts. Check the cookie, the device key and the redirect, explain what fails today and then propose the smallest change that fixes it.";
const PHONES = [
  [360, 740],
  [390, 844],
  // A phone with its keyboard open.
  [390, 480],
] as const;
const WIDE = [
  [768, 1024],
  [850, 900],
  [1440, 900],
] as const;
const timeout = 60_000;

/** The one line, the conversation under it, and every control outside the conversation that lies over it. */
const geometry = (page: Page) =>
  page.evaluate(() => {
    const header = document.querySelector('[data-testid="session-header"]') as HTMLElement;
    const scroller = document.querySelector('[data-testid="session-scroller"]') as HTMLElement;
    const line = header.getBoundingClientRect();
    const area = scroller.getBoundingClientRect();
    const covering = [...document.querySelectorAll<HTMLElement>("button, a, input, select, [role=radio]")]
      // The app's own short notices (toasts) come and go over any page: they are not the session's.
      .filter((el) => !scroller.contains(el) && !el.closest("[data-sonner-toaster]"))
      .filter((el) => el.checkVisibility({ visibilityProperty: true }))
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return (
          Math.min(r.right, area.right) - Math.max(r.left, area.left) > 1 &&
          Math.min(r.bottom, area.bottom) - Math.max(r.top, area.top) > 1
        );
      })
      .map((el) => el.getAttribute("aria-label") ?? el.textContent);
    // Nothing inside the conversation may stay over the text while it scrolls either.
    const pinned = [...scroller.querySelectorAll<HTMLElement>("*")]
      .filter((el) => ["sticky", "fixed"].includes(getComputedStyle(el).position))
      .map((el) => el.dataset.testid ?? el.className);
    const title = document.querySelector('[data-testid="session-title"]') as HTMLElement;
    return {
      height: line.height,
      top: line.top,
      overlap: line.bottom - area.top,
      share: area.height / innerHeight,
      covering,
      pinned,
      truncated: title.scrollWidth > title.clientWidth,
    };
  });

test("the session header is one line that never covers the conversation", async ({ browser }, info) => {
  test.setTimeout(300_000);
  const phone = info.project.name === "mobile";
  const api = await apiAs(ADMIN);
  const device = await startFakeDevice(api, {
    name: `One line ${info.project.name}`,
    projectName: `one-line-${info.project.name}`,
  });
  const { page, context } = await openAs(browser, ADMIN, info.project.name);
  const post = async (path: string, data: object) => {
    const r = await api.post(`/api/v1/work-sessions${path}`, { data });
    expect(r.ok(), await r.text()).toBe(true);
    return r.json() as Promise<{ id: string }>;
  };
  const status = async (id: string) => {
    const r = await api.get(`/api/v1/work-sessions/${id}`);
    return ((await r.json()) as { session: { status: string } }).session.status;
  };
  const state = page.getByTestId("session-header").getByTestId("session-status");
  /** One line, over nothing, at each of this project's sizes. */
  const holds = async (label: string) => {
    for (const [width, height] of phone ? PHONES : WIDE) {
      await page.setViewportSize({ width, height });
      const at = `${label} at ${width}×${height}`;
      await expect.poll(async () => (await geometry(page)).height, { message: at }).toBeLessThanOrEqual(49);
      const g = await geometry(page);
      expect(g.top, at).toBeGreaterThanOrEqual(0);
      expect(g.overlap, `${at}: header over the conversation`).toBeLessThanOrEqual(0.5);
      expect(g.covering, `${at}: controls over the conversation`).toEqual([]);
      expect(g.pinned, `${at}: pinned over the text`).toEqual([]);
      expect(g.truncated, `${at}: a long title is cut, never wrapped`).toBe(true);
      await expectNoSidewaysScroll(page, at);
      const more = await sessionActions(page).boundingBox();
      if (width < 1024) {
        expect(more?.width, at).toBeGreaterThanOrEqual(43.5);
        expect(more?.height, at).toBeGreaterThanOrEqual(43.5);
      }
    }
  };
  try {
    const { id } = await post("", {
      projectId: device.projectId,
      runtime: "claude-code",
      permissionMode: "plan",
      title: TITLE,
    });
    for (let i = 0; i < 4; i++) {
      await expect.poll(() => status(id), { timeout }).toBe("idle");
      await post(`/${id}/prompts`, { operationId: randomUUID(), body: `${i + 1}. ${TEXT}` });
      await expect.poll(() => status(id), { timeout }).not.toBe("idle");
    }
    await expect.poll(() => status(id), { timeout }).toBe("idle");
    await page.goto(`/work-zone/${id}`);
    await expect(page.getByTestId("prompt-bubble")).toHaveCount(4, { timeout });
    // Reading earlier turns, where something floating over the text would show.
    await page.getByTestId("session-scroller").evaluate((el) => {
      el.scrollTop = el.scrollHeight / 2;
    });
    await expect(state).toHaveCount(0);
    await holds("ready");
    if (phone) {
      await page.setViewportSize({ width: 390, height: 844 });
      expect((await geometry(page)).share, "conversation's share of the screen").toBeGreaterThan(0.75);
      await page.getByRole("button", { name: "Go to the latest message" }).click();
      await expect(page.getByRole("button", { name: "Go to the latest message" })).toHaveCount(0);
      await expect(page.getByTestId("prompt-bubble").last()).toBeInViewport();
    }

    // ---- the rest is behind ⋯, by keyboard: the whole title, the view, the panels; focus comes back to ⋯
    const more = sessionActions(page);
    await more.focus();
    await page.keyboard.press("Enter");
    const details = page.getByTestId("session-details");
    await expect(details).toBeVisible();
    const heading = details.getByRole("heading", { name: TITLE, exact: true });
    await expect(heading).toBeInViewport({ ratio: 1 });
    expect(await heading.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      await expectNoSeriousA11y(page, '[data-testid="session-details"]', { requireAxe: true });
    }
    await details.getByRole("radio", { name: "Normal", exact: true }).press("ArrowRight");
    await expect(details.getByRole("radio", { name: "Verbose", exact: true })).toBeChecked();
    await page.keyboard.press("Escape");
    await expect(details).toHaveCount(0);
    await expect(more).toBeFocused();
    await openPanel(page, "activity");
    await expect(page.getByTestId("session-panel").locator(":focus")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("session-panel")).toHaveCount(0);
    await expect(more).toBeFocused();
    await showDetails(page);
    await details.getByTestId("session-rename").press("Enter");
    await expect(page.getByTestId("rename-input")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("rename-input")).toHaveCount(0);
    await hideDetails(page);

    // ---- what needs somebody says so in the line itself
    const settings = await api.patch(`/api/v1/work-sessions/${id}/settings`, {
      data: { permissionMode: "default" },
    });
    expect(settings.ok(), await settings.text()).toBe(true);
    await post(`/${id}/prompts`, { operationId: randomUUID(), body: "Now write the guide." });
    await expect(state).toHaveText("Needs approval", { timeout });
    await holds("waiting for approval");
    // A second session in the same folder waits for a choice.
    const second = await post("", {
      projectId: device.projectId,
      runtime: "claude-code",
      permissionMode: "default",
      title: TITLE,
      prompt: TEXT,
    });
    await page.goto(`/work-zone/${second.id}`);
    await expect(page.getByTestId("checkout-choice")).toBeVisible({ timeout });
    await expect(state).toHaveText("Folder in use");
    await page.goto(`/work-zone/${id}`);
    await page.getByTestId("approve-once").click();
    await expect.poll(() => status(id), { timeout }).toBe("idle");
    await expect(state).toHaveCount(0, { timeout });
    // Two states a fake device cannot be asked for: the page reads them as the API tells them.
    await asSuperuser("update app.work_sessions set status='failed', last_error=$2 where id=$1", [
      id,
      "The device could not start this session.",
    ]);
    await page.reload();
    await expect(state).toHaveText("Failed", { timeout });
    await expect(page.getByRole("alert").filter({ hasText: "could not start" })).toBeInViewport();
    await holds("failed");
    await asSuperuser(
      "update app.work_sessions set status='host_offline', last_error=null, offline_since=now() - interval '2 hours' where id=$1",
      [id],
    );
    await page.reload();
    await expect(state).toContainText("Host offline", { timeout });
    await holds("offline");
    await showDetails(page);
    await expect(details).toContainText("Offline since");
  } finally {
    await context.close();
    await device.stop();
    await api.dispose();
  }
});
