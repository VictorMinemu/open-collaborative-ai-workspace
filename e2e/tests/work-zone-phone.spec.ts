import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, openAs } from "../support/actors";
import { captureReview, expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import { grantPromptAction } from "../support/work-zone-actions";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN } from "./env";

/**
 * A session on a phone is a conversation first: one bar on top, one row to write in, and the transcript in between.
 * Measured on a short browser viewport (380 × 532 is what a phone browser leaves with its own bars on screen).
 */
test("on a phone the conversation owns the screen, working and idle", async ({ browser }, info) => {
  test.skip(info.project.name !== "mobile", "phone layout");
  test.setTimeout(180_000);
  const owner = await apiAs(ADMIN);
  const dir = mkdtempSync(join(tmpdir(), "ocw-e2e-phone-"));
  const release = join(dir, "release");
  let device: FakeDeviceHandle | undefined;
  let sessionId: string | undefined;
  // A role alone cannot queue behind a running turn, nor steer it. Steer has a row of its own only over a written text.
  const me = (await (await owner.get("/api/v1/me")).json()) as { user: { id: string } };
  const rules = [
    await grantPromptAction(owner, me.user.id, G.QUEUE),
    await grantPromptAction(owner, me.user.id, G.STEER),
  ];
  const { page, context } = await openAs(browser, ADMIN, info.project.name);
  await page.setViewportSize({ width: 380, height: 532 });
  try {
    device = await startFakeDevice(owner, {
      name: "E2E Phone",
      projectName: "a-project-with-a-long-name",
      env: { OCW_RUNTIME_FAKE_HOLD_FILE: release },
    });
    const created = await owner.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "default",
        title: "Session copies build and a title that does not fit",
        prompt: "Add a short CONTRIBUTING guide for new teammates",
      },
    });
    expect(created.ok(), await created.text()).toBe(true);
    sessionId = ((await created.json()) as { id: string }).id;
    await page.goto(`/work-zone/${sessionId}`);
    const view = page.getByTestId("session-view");
    await expect(view).toHaveAttribute("data-status", "running", { timeout: 30_000 });

    const share = async () => {
      const box = await page.getByTestId("session-scroller").boundingBox();
      return (box?.height ?? 0) / 532;
    };
    // ---- working: Stop takes Send's place while there is nothing to send
    await expect(page.getByTestId("composer-form").getByTestId("interrupt")).toBeVisible();
    await expect(page.getByTestId("composer-steer")).toHaveCount(0);
    await captureReview(page, "wz-phone-working");
    expect(await share(), "transcript share while working").toBeGreaterThanOrEqual(0.75);
    await expectNoSidewaysScroll(page);
    await expectTouchTargets(page, '[data-testid="app-shell"]');
    await expectNoSeriousA11y(page, '[data-testid="app-shell"]');

    // Text brings the queue button back and says what will happen.
    await page.getByTestId("composer").fill("And a changelog entry");
    await expect(page.getByTestId("send-prompt")).toBeEnabled();
    await expect(page.getByTestId("steer-send")).toBeEnabled();
    await expect(page.getByTestId("composer-form").getByTestId("interrupt")).toHaveCount(0);
    await captureReview(page, "wz-phone-typing");
    expect(await share(), "transcript share while typing").toBeGreaterThanOrEqual(0.6);
    await page.getByTestId("composer").fill("");

    // ---- everything the bar no longer shows is one tap away
    await page.getByRole("button", { name: "Session actions" }).click();
    const details = page.getByTestId("session-details");
    await expect(details).toBeVisible();
    await expect(details.getByTestId("session-host")).toContainText("E2E Phone");
    await expect(details.getByTestId("session-runtime")).toHaveText("Claude Code");
    await expect(details.getByTestId("session-usage")).toBeVisible();
    await captureReview(page, "wz-phone-details");
    await details.getByText("Verbose", { exact: true }).click();
    await expect(details.getByRole("radio", { name: "Verbose" })).toBeChecked();
    await details.getByTestId("open-queue").click();
    await expect(details).toHaveCount(0);
    await expect(page.getByTestId("session-panel")).toHaveAttribute("data-panel", "queue");
    await page.getByRole("button", { name: "Close panel" }).click();

    await page.getByRole("button", { name: "Session actions" }).click();
    await details.getByTestId("visibility-chip").click();
    await expect(page.getByTestId("visibility-sheet")).toBeVisible();
    await page.getByTestId("visibility-sheet").getByRole("button", { name: "Close" }).click();
    await expect(page.getByTestId("visibility-sheet")).toHaveCount(0);

    // ---- model, effort, permissions and files behind +
    await page.getByRole("button", { name: "Prompt options" }).click();
    const options = page.getByTestId("composer-options");
    await expect(options.getByTestId("permission-chip")).toHaveText("Ask first");
    await captureReview(page, "wz-phone-options");
    await options.getByTestId("permission-chip").click();
    await expect(page.getByTestId("permission-menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(options).toHaveCount(0);

    // ---- a question and its answers fit on the screen with the composer
    writeFileSync(release, "");
    const banner = page.getByTestId("approval-banner");
    await expect(banner).toBeVisible({ timeout: 30_000 });
    await expect(banner.getByTestId("approve-once")).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("composer")).toBeInViewport({ ratio: 1 });
    await captureReview(page, "wz-phone-approval");
    await banner.getByTestId("approve-once").click();
    await expect(view).toHaveAttribute("data-status", "idle", { timeout: 60_000 });
    await expect(page.getByTestId("send-prompt")).toBeVisible();
    await captureReview(page, "wz-phone-idle");
    expect(await share(), "transcript share when idle").toBeGreaterThanOrEqual(0.75);
  } finally {
    await context.close();
    if (sessionId)
      await owner.post(`/api/v1/work-sessions/${sessionId}/archive`, { data: {} }).catch(() => {});
    for (const rule of rules) await owner.delete(`/api/v1/permission-rules/${rule}`).catch(() => {});
    await device?.stop();
    rmSync(dir, { recursive: true, force: true });
    await owner.dispose();
  }
});
