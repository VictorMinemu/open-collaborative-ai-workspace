import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { WorkSessionDiff } from "../../packages/contracts/src/work-session";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, openAs, userIdOf } from "../support/actors";
import { test } from "../support/keys-test";
import { expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import { heldRead } from "../support/work-zone-access";
import { grantSessionAction } from "../support/work-zone-actions";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN, API_URL, shot } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
const timeout = 30_000;
const extra = "review notes.md";
const notes = (marker: string) =>
  [marker, "line ".repeat(80), ...Array.from({ length: 46 }, (_, i) => `Entry ${i + 1}`)].join("\n");

async function layout(page: Page, mode: "unified" | "split", width: number) {
  const table = page.getByTestId("patch-table");
  await expect(table).toHaveAttribute("data-layout", mode);
  await expectNoSidewaysScroll(page);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await expectNoSeriousA11y(page, '[data-testid="changes-panel"]', { requireAxe: true });
    await shot(page, `wz-changes-${mode}-${width}-${colorScheme}`);
  }
}

async function firstVisible(region: Locator) {
  return region.evaluate((node) => {
    const top = node.getBoundingClientRect().top;
    return Array.from(node.querySelectorAll("[data-new-line]"))
      .find((row) => row.getBoundingClientRect().bottom > top + 1)
      ?.getAttribute("data-new-line");
  });
}

test("one authorized patch keeps its file and line across layouts", async ({ browser }, info) => {
  test.setTimeout(180_000);
  const mobile = info.project.name === "mobile";
  const width = mobile ? 390 : 1440;
  const height = mobile ? 844 : 900;
  const tag = randomUUID().slice(0, 8);
  const admin = await apiAs(ADMIN);
  const { context, page } = await openAs(browser, ADMIN, info.project.name);
  const root = mkdtempSync(join(tmpdir(), "ocw-changes-"));
  let device: FakeDeviceHandle | undefined;
  let session: string | undefined;
  let rule: string | undefined;
  try {
    mkdirSync(join(root, "tmp"));
    rule = await grantSessionAction(admin, await userIdOf(admin), G.DIFF_VIEW);
    device = await startFakeDevice(admin, {
      fixtureRoot: root,
      name: `Review ${tag}`,
      projectName: `review-${tag}`,
    });
    const created = await admin.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "plan",
        title: "Compare changes",
      },
    });
    expect(created.status()).toBe(200);
    session = (await created.json()).id as string;
    const path = `/api/v1/work-sessions/${session}`;
    const roots = readdirSync(join(root, "tmp")).filter((name) => name.startsWith("ocw-e2e-repo-"));
    expect(roots.length).toBe(1);
    const repo = join(root, "tmp", roots[0]!, device.projectName);
    writeFileSync(join(repo, "README.md"), `# ${device.projectName}\n\nUpdated heading\nSecond detail\n`);
    writeFileSync(join(repo, extra), notes("Initial sample"), { flag: "wx", mode: 0o600 });
    let reads = 0;
    page.on("request", (request) => {
      if (request.method() === "GET" && new URL(request.url()).pathname === `${path}/diff`) reads++;
    });
    await page.goto(`${BASE_URL}/work-zone/${session}`);
    await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout });
    const observe = async (body: string) => {
      const request = await admin.post(`${path}/prompts`, { data: { operationId: randomUUID(), body } });
      expect(request.status()).toBe(200);
      await expect(page.getByTestId("assistant-message").filter({ hasText: body })).toHaveCount(1, {
        timeout,
      });
      await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout });
    };
    // The initial automatic observation warms the same scoped query used by the card.
    await observe("Review the sample");
    await expect(page.getByTestId("changes-card").filter({ hasText: extra })).toHaveCount(1, { timeout });
    const open = page.getByTestId("session-header").getByTestId(/^(?:tab|open|bar)-changes$/u);
    if (mobile) await open.tap();
    else await open.press("Enter");
    const panel = page.getByTestId("changes-panel");
    await expect(panel.getByTestId("changed-file")).toHaveCount(2, { timeout });
    const unified = panel.getByRole("radio", { name: "Unified", exact: true });
    const split = panel.getByRole("radio", { name: "Side by side", exact: true });
    const selected = panel.getByTestId("file-diff");
    await expect(unified).toBeChecked();
    await expect(selected).toContainText("Updated heading");
    await expect(selected).toContainText("Second detail");
    await expectTouchTargets(page, panel);
    const initialReads = reads;
    expect(initialReads).toBeGreaterThan(0);
    await layout(page, "unified", width);
    await unified.press("ArrowRight");
    await expect(split).toBeChecked();
    await expect(selected.locator('[data-old-line="3"][data-new-line="3"]')).toHaveCount(1);
    await expect(selected.locator('[data-new-line="4"] [data-empty="old"]')).toHaveCount(1);
    await layout(page, "split", width);
    const link = panel.getByRole("link", { name: /review notes/u });
    await link.press("Enter");
    const region = panel.getByRole("region", { name: `Patch for ${extra}` });
    await expect(link).toHaveAttribute("aria-current", "location");
    await expect(panel.getByRole("button", { name: extra, exact: true })).toBeFocused();
    await expect(region).toContainText("Initial sample");
    await region.focus();
    await region.press("ArrowRight");
    await expect.poll(() => region.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
    await region.evaluate((node) => {
      node.scrollTop = 240;
    });
    const line = await firstVisible(region);
    expect(Number(line)).toBeGreaterThan(2);
    await unified.check();
    await expect(unified).toBeChecked();
    await expect.poll(() => firstVisible(region)).toBe(line);
    await expect(link).toHaveAttribute("aria-current", "location");
    expect(reads).toBe(initialReads);

    // Replacing just the first line keeps the path, status and exact line totals.
    const summary = () => panel.getByTestId("changed-file").allTextContents();
    const totals = await summary();
    writeFileSync(join(repo, extra), notes("Revised sample"));
    await observe("Compare the same totals");
    await expect(region).toContainText("Revised sample", { timeout });
    await expect(region).not.toContainText("Initial sample");
    await expect(link).toHaveAttribute("aria-current", "location");
    expect(Number(JSON.stringify(await summary()) === JSON.stringify(totals))).toBe(1);
    expect(reads).toBe(initialReads + 1);

    await page.setViewportSize({ width: 320, height });
    const previous = await page.evaluate(() => {
      const root = document.documentElement.style;
      const prior = root.fontSize;
      root.fontSize = "200%";
      return prior;
    });
    // A dock-to-sheet remount has its own access check.
    await expect(link).toBeVisible({ timeout });
    await link.press("Enter");
    await expect(region).toContainText("Revised sample");
    const afterResize = reads;
    for (const choice of [split, unified]) {
      await choice.check();
      await expectNoSidewaysScroll(page);
      await expect(region).toBeVisible();
    }
    expect(reads).toBe(afterResize);
    await page.evaluate((size) => {
      document.documentElement.style.fontSize = size;
    }, previous);
    await page.setViewportSize({ width, height });
    await expect(link).toBeVisible({ timeout });
    await link.press("Enter");
    await expect(region).toContainText("Revised sample");

    // A removed selection must not transfer to a file with a matching prefix.
    const replacement = `${extra}.bak`;
    unlinkSync(join(repo, extra));
    writeFileSync(join(repo, replacement), notes("Different file"), { flag: "wx", mode: 0o600 });
    await observe("Review the replacement");
    const newer = panel.getByRole("link", { name: /review notes\.md\.bak/u });
    await expect(newer).toBeVisible({ timeout });
    await expect(region).toHaveCount(0);
    await expect(newer).not.toHaveAttribute("aria-current", "location");
    await expect(selected).toContainText("README.md");
    await expect(panel).not.toContainText("Revised sample");
    await newer.press("Enter");
    await expect(selected).toContainText("Different file");

    // Hold the real authorized response through loss of only the diff permission.
    const delayed = await heldRead(page, `${API_URL}${path}/diff`, (body) => {
      const data = WorkSessionDiff.safeParse(body).data;
      return !!data?.files.some((file) => file.path === replacement) && data.patch.includes("Different file");
    });
    try {
      await panel.getByTestId("refresh-diff").click();
      await delayed.ready();
      await expect(selected).toHaveCount(0);
      expect((await admin.delete(`/api/v1/permission-rules/${rule}`)).status()).toBe(200);
      rule = undefined;
      await expect(open).toHaveCount(0, { timeout });
      await expect(panel).toHaveCount(0, { timeout });
    } finally {
      const released = await delayed.release();
      expect(released.delivered + released.cancelled).toBe(released.held);
    }
    expect((await admin.get(`${path}/diff`)).status()).toBe(404);
    await expect(page.getByTestId("session-view")).toBeVisible();
    await expect(page.getByTestId("file-diff")).toHaveCount(0);
    await expect(page.getByTestId("changed-file")).toHaveCount(0);
    await expect(page.getByTestId("session-view")).not.toContainText("Different file");
    await expect(page.getByTestId("session-view")).not.toContainText(replacement);
  } finally {
    await context.close();
    if (session)
      expect
        .soft((await admin.post(`/api/v1/work-sessions/${session}/archive`, { data: {} })).status())
        .toBe(200);
    if (rule) expect.soft((await admin.delete(`/api/v1/permission-rules/${rule}`)).status()).toBe(200);
    try {
      await device?.stop({ requireRevoke: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
      await admin.dispose();
    }
  }
});
