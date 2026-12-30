import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, ensureMember, openAs, SAM } from "../support/actors";
import { captureReview, expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN } from "./env";

/**
 * Terminals (ADR-0203) from the sidebar to a real shell on the owner's computer and back: open, type, reload, lose the
 * network, exit, restart, rename, close; nobody else sees any of it; and the organization's switch ends them.
 */

const allow = async (api: APIRequestContext, allowTerminals: boolean) => {
  const res = await api.put("/api/v1/work-zone-policy", { data: { allowTerminals } });
  expect(res.ok(), await res.text()).toBe(true);
};
const listed = async (api: APIRequestContext) => {
  const res = await api.get("/api/v1/work-terminals");
  return res.ok() ? ((await res.json()) as { terminals: unknown[]; devices: unknown[] }) : null;
};
const output = (page: Page) => page.getByTestId("terminal-screen").first().locator(".xterm-rows");
const rows = (page: Page) => page.getByTestId("terminal-row");

async function sidebar(page: Page, mobile: boolean) {
  const list = page.getByTestId("session-list");
  await expect(page.getByTestId("mobile-nav-trigger").or(list).first()).toBeVisible({ timeout: 30_000 });
  if (mobile && !(await list.isVisible())) await page.getByTestId("mobile-nav-trigger").click();
  await expect(list).toBeVisible();
  return list;
}

test("the owner works in a terminal of their own computer, and nobody else sees it", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const mobile = info.project.name === "mobile";
  const owner = await apiAs(ADMIN);
  await ensureMember(owner, SAM, "developer");
  const sam = await apiAs(SAM);
  let device: FakeDeviceHandle | undefined;
  const { page, context } = await openAs(browser, ADMIN, info.project.name);
  page.setDefaultTimeout(20_000);
  try {
    await allow(owner, false);
    device = await startFakeDevice(owner, {
      name: "Ana's MacBook",
      projectName: `terminal-${info.project.name}`,
      env: { OCW_ALLOW_TERMINAL: "1" },
    });
    const created = await owner.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "default",
        title: "Fix the login redirect",
        prompt: "Look at the login redirect",
      },
    });
    expect(created.ok(), await created.text()).toBe(true);

    // ---- off for the organization: the menu says nothing of terminals
    await page.goto("/work-zone");
    const list = await sidebar(page, mobile);
    const repo = list.getByTestId(`repo-row-${device.projectId}`);
    await repo.hover();
    await repo.getByTestId("repo-actions").click();
    await expect(page.getByTestId("repo-share").or(page.getByTestId("repo-share-reason"))).toBeVisible();
    await expect(page.getByTestId("new-terminal")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // ---- on: the open page hears it, and a terminal opens in the project's folder
    await allow(owner, true);
    await repo.hover();
    await repo.getByTestId("repo-actions").click();
    await page.getByTestId("new-terminal").click();
    await page.waitForURL(/\/work-zone\/terminal\//);
    await expect(page.getByTestId("terminal-pane")).toHaveAttribute("data-connection", "open", {
      timeout: 30_000,
    });
    await page.getByTestId("terminal-screen").click();
    await page.keyboard.type("PS1='$ '; clear; printf '\\033[32m%s\\033[0m %s\\n' ready $((40+2))\n");
    await expect(output(page)).toContainText("ready 42");

    // Its keys work in a program, and the bar says one is running.
    await page.keyboard.type("cat\n");
    await expect(page.getByTestId("terminal-state")).toHaveText("Running");
    await page.keyboard.type("typed into cat\n");
    await expect(output(page)).toContainText(/typed into cat.*typed into cat/);
    if (mobile) {
      const keys = page.getByTestId("terminal-keys");
      await expect(keys).toBeVisible();
      await captureReview(page, "terminal-phone");
      await keys.getByRole("button", { name: "Control" }).click();
      await expect(keys.getByRole("button", { name: "Control" })).toHaveAttribute("aria-pressed", "true");
      await page.keyboard.type("c");
      await expect(keys.getByRole("button", { name: "Control" })).toHaveAttribute("aria-pressed", "false");
      await expectTouchTargets(page, '[data-testid="terminal-keys"]');
    } else {
      await page.keyboard.press("Control+c");
    }
    await expect(page.getByTestId("terminal-state")).toHaveText("Ready");
    await expectNoSidewaysScroll(page);
    await expectNoSeriousA11y(page, '[data-testid="app-shell"]');

    // ---- a reload, and a lost network, come back to the same screen
    await page.reload();
    await expect(output(page)).toContainText("ready 42", { timeout: 30_000 });
    await expect(output(page)).toContainText("typed into cat");
    await context.setOffline(true);
    await context.setOffline(false);
    await expect(page.getByTestId("terminal-pane")).toHaveAttribute("data-connection", "open", {
      timeout: 60_000,
    });
    await page.getByTestId("terminal-screen").click();
    await page.keyboard.type("echo back $((20+3))\n");
    await expect(output(page)).toContainText("back 23");

    // ---- its row: beside the project's sessions, with a name of its own
    await sidebar(page, mobile);
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toHaveAttribute("aria-current", "page");
    if (mobile) await page.keyboard.press("Escape");
    await page.getByTestId("terminal-menu").click();
    await page.getByRole("menuitem", { name: "Rename…" }).click();
    await page.getByRole("textbox", { name: "Name" }).fill("Dev server");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("heading", { name: "Dev server" })).toBeVisible();

    // ---- one more, from the session; on a wide screen, side by side
    if (mobile) {
      await page.getByTestId("terminal-new").click();
      await expect.poll(async () => (await listed(owner))?.terminals.length).toBe(2);
      await sidebar(page, mobile);
      await expect(rows(page)).toHaveCount(2);
      await rows(page).last().scrollIntoViewIfNeeded();
      await captureReview(page, "terminal-phone-list");
      await rows(page).filter({ hasText: "Dev server" }).click();
      await expect(page.getByRole("heading", { name: "Dev server" })).toBeVisible();
    } else {
      await page.getByTestId("terminal-split").click();
      await page.getByTestId("terminal-split-new").click();
      await expect(page.getByTestId("terminal-pane")).toHaveCount(2);
      const second = page.getByTestId("terminal-pane").nth(1);
      await expect(second).toHaveAttribute("data-connection", "open", { timeout: 30_000 });
      await second.getByTestId("terminal-screen").click();
      await page.keyboard.type("PS1='$ '; clear; git status\n");
      await expect(second.locator(".xterm-rows")).toContainText("On branch");
      await expect(rows(page)).toHaveCount(2);
      await captureReview(page, "terminal-desktop");
      // Search in the first one.
      const first = page.getByTestId("terminal-pane").first();
      await first.getByTestId("terminal-search").click();
      await first.getByLabel("Search the output").fill("ready 42");
      await expect(first.getByRole("status").filter({ hasText: "of" })).toHaveText(/\d+ of \d+/);
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: /^Hide / }).click();
      await expect(page.getByTestId("terminal-pane")).toHaveCount(1);
    }

    // ---- nobody else: no list, no page, no row
    expect(await listed(sam)).toEqual({ terminals: [], devices: [] });
    const other = await openAs(browser, SAM, info.project.name);
    await other.page.goto(new URL(page.url()).pathname);
    await expect(other.page.getByText("This terminal is closed")).toBeVisible({ timeout: 30_000 });
    await sidebar(other.page, mobile);
    await expect(rows(other.page)).toHaveCount(0);
    await other.context.close();

    // ---- it exits with its code, and starts again
    await page.getByTestId("terminal-screen").click();
    await page.keyboard.type("exit 3\n");
    await expect(page.getByTestId("terminal-exited")).toContainText("Exited with code 3");
    await captureReview(page, `terminal-exited-${info.project.name}`);
    await page.getByTestId("terminal-restart").click();
    await expect(page.getByTestId("terminal-exited")).toHaveCount(0);
    await expect(page.getByTestId("terminal-state")).toHaveText("Ready");
    await page.getByTestId("terminal-screen").click();
    await page.keyboard.type("echo again $((1+1))\n");
    await expect(output(page)).toContainText("again 2");

    // ---- closing one that works asks first
    await page.keyboard.type("sleep 300\n");
    await expect(page.getByTestId("terminal-state")).toHaveText("Running");
    await page.getByTestId("terminal-menu").click();
    await page.getByTestId("close-terminal").click();
    await expect(page.getByTestId("close-terminal-dialog")).toBeVisible();
    await page.getByTestId("close-terminal-confirm").click();
    await expect.poll(async () => (await listed(owner))?.terminals.length).toBe(1);
    await expect(page.getByTestId("terminal-pane")).toHaveCount(1);

    // ---- from a session, and its output into a message the person still has to send
    const { id: sessionId } = (await created.json()) as { id: string };
    await page.goto(`/work-zone/${sessionId}`);
    await page.getByRole("button", { name: "Session actions", exact: true }).click();
    await page.getByTestId("new-terminal").click();
    await page.waitForURL(/\/work-zone\/terminal\//);
    await expect(page.getByTestId("terminal-pane")).toHaveAttribute("data-connection", "open", {
      timeout: 30_000,
    });
    await page.getByTestId("terminal-screen").click();
    await page.keyboard.type("echo from the shell $((6*7))\n");
    await expect(output(page)).toContainText("from the shell 42");
    await page.getByTestId("terminal-menu").click();
    await page.getByRole("menuitem", { name: "Select all" }).click();
    await page.getByTestId("terminal-selection").getByRole("button", { name: "Add to message" }).click();
    await page.waitForURL(new RegExp(sessionId));
    await expect(page.getByTestId("composer")).toHaveValue(/```[\s\S]*from the shell 42[\s\S]*```/);
    await page.goBack();
    await expect(page.getByTestId("terminal-pane")).toHaveCount(1);

    // ---- the organization's switch ends the rest at once
    await allow(owner, false);
    await expect(page.getByText("This terminal is closed")).toBeVisible({ timeout: 20_000 });
    expect(await listed(owner)).toEqual({ terminals: [], devices: [] });
  } finally {
    await allow(owner, false).catch(() => {});
    await context.close();
    await device?.stop();
    await owner.dispose();
    await sam.dispose();
  }
});
