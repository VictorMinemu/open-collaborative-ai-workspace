import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { contrastOf, expectNoSeriousA11y } from "../support/a11y";
import { apiAs, userIdOf } from "../support/actors";
import { test } from "../support/keys-test";
import { expectNoSidewaysScroll } from "../support/layout";
import {
  hideDetails,
  hideOptions,
  onPhone,
  sessionActions,
  sessionHeader,
  showDetails,
  showOptions,
  workingControl,
} from "../support/session-controls";
import { resetWorkZone, unfoldWorkZone } from "../support/sidebar";
import { grantSessionAction } from "../support/work-zone-actions";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN, API_URL, shot } from "./env";

/**
 * The Work Zone session screen follows the owner's reference layout (`reference/ref-4-layout.png`, D-17), built
 * from today's data only, with the REAL daemon in fake-runtime mode:
 * - sidebar (07.10): the session as a one-line row under its repository in Personal ("Working Ns" / "Needs
 *   approval", title; branch and diff stat in its hover detail), a "Settled" section, collapsed by default, with
 *   "Show N more", and a search box with grouped results (Sessions 10 then "Show all N", Repositories);
 * - stream: completed turns collapse behind "Worked for …" (items stay in the DOM), grouped tool calls, the final
 *   message with its time and a copy button, and a "N changed files +a −b · Open diff" card;
 * - the "1 agent working · View · Stop" bar above the composer and the project and branch above the worktree and diff totals.
 */

test.describe.configure({ mode: "serial" });

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(ADMIN.email);
  await page.getByLabel("Password", { exact: true }).fill(ADMIN.password);
  await page
    .getByTestId("login-form")
    .getByRole("button", { name: /sign in|log in/i })
    .click();
  await expect(page).toHaveURL(/\/agent/);
}

async function bothThemes(page: Page, name: string) {
  await shot(page, name);
  await page.emulateMedia({ colorScheme: "dark" });
  await shot(page, `${name}-dark`);
  await page.emulateMedia({ colorScheme: "light" });
}

interface Listed {
  id: string;
  title: string;
  status: string;
}

test("Work Zone layout (ref-4): sidebar rows and groups, collapsible turns, changes card, agent bar and footer strip", async ({
  page,
}, info) => {
  test.setTimeout(300_000);
  const mobile = info.project.name === "mobile";
  const tag = mobile ? "390" : "1440";
  const adminApi = await apiAs(ADMIN);
  let device: FakeDeviceHandle | null = null;
  let settledDevice: FakeDeviceHandle | null = null;
  const sessionIds: string[] = [];
  let diffRule: string | undefined;
  // The fake holds the live turn in "Working" until this file exists (OCW_RUNTIME_FAKE_HOLD_FILE): under load the
  // page can load after a timed turn already asked for approval, so the spec releases it once it has seen "Working".
  const holdDir = mkdtempSync(join(tmpdir(), "ocw-e2e-hold-"));
  const release = join(holdDir, "release");

  /** The session list lives in the navigation drawer on a phone. */
  const openSidebar = async () => {
    if (mobile) await page.getByTestId("mobile-nav-trigger").click();
    await expect(page.getByTestId("session-list")).toBeVisible();
    await unfoldWorkZone(page);
  };
  const closeSidebar = async () => {
    if (!mobile) return;
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("session-list")).toBeHidden();
  };

  try {
    const viewerId = await userIdOf(adminApi);
    diffRule = await grantSessionAction(adminApi, viewerId, G.DIFF_VIEW);
    // ---- 12 settled sessions, on a device that then goes offline
    settledDevice = await startFakeDevice(adminApi, {
      name: `E2E Settled ${tag}`,
      projectName: `settled-${tag}`,
    });
    for (let i = 1; i <= 12; i++) {
      const r = await adminApi.post("/api/v1/work-sessions", {
        data: {
          projectId: settledDevice.projectId,
          // Each live session needs a distinct checkout before the device can settle all twelve.
          worktree: true,
          runtime: "claude-code",
          permissionMode: "plan",
          title: `Settled ${tag} #${i}`,
        },
      });
      expect(r.ok(), await r.text()).toBe(true);
      sessionIds.push(((await r.json()) as { id: string }).id);
    }
    const settledIds = [...sessionIds];
    const listed = async () =>
      ((await (await adminApi.get("/api/v1/work-sessions")).json()) as { sessions: Listed[] }).sessions;
    await expect
      .poll(
        async () => (await listed()).filter((s) => settledIds.includes(s.id) && s.status === "idle").length,
        {
          timeout: 30_000,
          message: "the settled sessions start",
        },
      )
      .toBe(12);
    for (const id of settledIds) {
      const settled = await adminApi.post(`/api/v1/work-sessions/${id}/settle`, { data: {} });
      expect(settled.ok(), await settled.text()).toBe(true);
    }
    await settledDevice.shutdown();

    // ---- the live session: Ask first, so the fake asks before writing; held in "Working" until the spec has seen it
    device = await startFakeDevice(adminApi, {
      name: `E2E Layout ${tag}`,
      projectName: `layout-${tag}`,
      env: { OCW_RUNTIME_FAKE_DELAY_MS: "900", OCW_RUNTIME_FAKE_HOLD_FILE: release },
    });
    const created = await adminApi.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "default",
        title: `Layout ${tag}`,
        prompt: "Add a short CONTRIBUTING guide for new teammates",
      },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const sessionId = ((await created.json()) as { id: string }).id;
    sessionIds.push(sessionId);

    await signIn(page);
    // The sections a person folds follow them to every device (ADR-0159): start from a known sidebar.
    await resetWorkZone(page);
    await page.goto(`/work-zone/${sessionId}`);
    const view = page.getByTestId("session-view");
    await expect(view).toBeVisible();

    // ---- sidebar row while the device works (07.10): the admin's own repository under Personal names the project
    // (the old row's badge and project line), the one-line sub-row under it says "Working Ns" and the title
    await openSidebar();
    const repo = page.getByTestId(`repo-row-${device.projectId}`);
    await expect(repo).toContainText(`layout-${tag}`, { timeout: 30_000 });
    const row = page
      .getByRole("list", { name: `Active sessions in layout-${tag}`, exact: true })
      .getByTestId("session-row")
      .filter({ hasText: `Layout ${tag}` });
    await expect(row).toBeVisible();
    await expect(row.getByTestId("row-status")).toHaveText(/^Working \d+[sm]$/, { timeout: 30_000 });
    await expect(row.getByTestId("row-title")).toHaveText(`Layout ${tag}`);
    await closeSidebar();

    // ---- the agent bar floats above the composer while the runtime works; the composer has no stop button
    // (a phone has its Stop in the composer's own row instead)
    const bar = workingControl(page);
    await expect(bar).toBeVisible();
    if (!mobile) {
      await expect(bar).toContainText("1 agent working");
      await expect(page.getByTestId("composer-controls").getByTestId("interrupt")).toHaveCount(0);
    }
    // Seen working: let the fake ask for approval.
    writeFileSync(release, "");

    // ---- approval: the row reads "Needs approval" in the warning tone
    const banner = page.getByTestId("approval-banner");
    await expect(banner).toBeVisible({ timeout: 30_000 });
    if (!mobile) await expect(bar).toContainText("Waiting for approval");
    if (mobile) {
      // A notification under the pointer can stay open and block the next navigation tap.
      const trigger = page.getByTestId("mobile-nav-trigger");
      await expect(trigger).toBeVisible();
      await expect
        .poll(() =>
          trigger.evaluate((button) => {
            const { x, y, width, height } = button.getBoundingClientRect();
            const hit = document.elementFromPoint(x + width / 2, y + height / 2);
            return { toast: Boolean(hit?.closest("[data-sonner-toast]")), reachable: button.contains(hit) };
          }),
        )
        .toEqual({ toast: false, reachable: true });
    }
    await openSidebar();
    await expect(row.getByTestId("row-status")).toHaveText("Needs approval");
    await expect(row.getByTestId("row-status")).toHaveAttribute("data-tone", "warning");
    await closeSidebar();
    // WINDOWS #197: the header's "Needs approval" chip meets AA (4.5:1) in light and dark (shown from `sm` up).
    if (!mobile) {
      const chip = page.getByTestId("session-status");
      await expect(chip).toHaveAttribute("data-status", "waiting_approval");
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        expect(await contrastOf(chip), `Needs approval chip, ${scheme}`).toBeGreaterThanOrEqual(4.5);
        await expectNoSeriousA11y(page, '[data-testid="session-status"]');
      }
      await page.emulateMedia({ colorScheme: "light" });
    }
    await banner.getByTestId("approve-once").click();
    await expect(view).toHaveAttribute("data-status", "idle", { timeout: 60_000 });
    await expect(bar).toHaveCount(0);

    // ---- after the turn: branch and diff stat in the row's hover detail (07.10 X4) and in the footer strip
    await openSidebar();
    await expect(row).toHaveAttribute(
      "title",
      new RegExp(`^Layout ${tag} · Claude Code · main · \\+\\d+ −\\d+$`),
      {
        timeout: 20_000,
      },
    );
    await expect(row.getByTestId("row-status")).not.toContainText("Working");

    // ---- Settled (07.10-04): a section at the end, collapsed by default (open it first), 10 rows then
    // "Show N more" (the viewer's whole scope, so N is not ours alone), then every one of the 12 and "Show fewer"
    const settled = page.getByTestId("settled-group");
    await expect(settled).toBeVisible();
    await expect(settled.getByTestId("settled-toggle")).toHaveAttribute("aria-expanded", "false");
    await expect(settled.getByTestId("session-row")).toHaveCount(0);
    await settled.getByTestId("settled-toggle").click();
    await expect(settled.getByTestId("session-row")).toHaveCount(10);
    await expect(settled.getByTestId("settled-more")).toHaveText(/^Show \d+ more$/);
    await settled.getByTestId("settled-more").click();
    for (let i = 1; i <= 12; i++)
      await expect(
        settled.getByTestId("row-title").getByText(`Settled ${tag} #${i}`, { exact: true }),
      ).toHaveCount(1);
    await expect(settled.getByTestId("settled-more")).toHaveText("Show fewer");
    await settled.getByTestId("settled-toggle").click();
    await expect(settled.getByTestId("session-row")).toHaveCount(0);
    await settled.getByTestId("settled-toggle").click();
    await expect(settled.getByTestId("session-row").first()).toBeVisible();

    // ---- search (07.10-04): grouped results replace the tree; the 12 settled sessions page in the Sessions group as
    // 10 then "Show all 12"; the repository's name finds the repository row and its session
    const search = page.getByTestId("session-search");
    await search.fill(`Settled ${tag}`);
    const results = page.getByTestId("sidebar-search-results");
    const found = results.getByTestId("search-group-sessions");
    await expect(results.getByTestId("session-row").filter({ hasText: `Layout ${tag}` })).toHaveCount(0);
    await expect(found.getByTestId("session-row")).toHaveCount(10);
    await expect(found.getByTestId("search-more-sessions")).toHaveText("Show all 12");
    await bothThemes(page, `wz-session-sidebar-${tag}`);
    await found.getByTestId("search-more-sessions").click();
    await expect(found.getByTestId("session-row")).toHaveCount(12);
    await search.fill(`layout-${tag}`);
    await expect(results.getByTestId(`repo-row-${device.projectId}`)).toContainText(`layout-${tag}`);
    await expect(results.getByTestId("session-row")).toHaveCount(1);
    await expect(results.getByTestId("session-row")).toContainText(`Layout ${tag}`);
    await search.fill("");
    if (!mobile) await bothThemes(page, `wz-session-sidebar-active-${tag}`);
    await closeSidebar();

    // ---- second turn, allowed for the whole session
    await page.getByTestId("composer").fill("Then add a changelog entry for the guide");
    await page.getByTestId("send-prompt").click();
    await expect(banner).toBeVisible({ timeout: 30_000 });
    await banner.getByTestId("allow-session").click();
    await expect(view).toHaveAttribute("data-status", "idle", { timeout: 60_000 });

    // ---- stream: both turns collapse behind "Worked for …"; the final answers stay visible with time + copy
    const summaries = page.getByTestId("turn-summary");
    await expect(summaries).toHaveCount(2);
    for (const i of [0, 1]) await expect(summaries.nth(i)).toHaveText(/^Worked for (\d+m )?\d+s/);
    await expect(page.getByTestId("prompt-bubble")).toHaveCount(2);
    // 07.13.1.1.6 review IN-06 (D-04): the agent's notes between tool runs stay visible below the fold; only work folds.
    const intro = page.getByTestId("assistant-message").filter({ hasText: "start by reading" });
    await expect(intro).toHaveCount(2);
    await expect(intro.first()).toBeVisible();
    await expect(page.getByTestId("assistant-message").last()).toContainText("Done");
    await expect(page.getByTestId("assistant-message").last()).toBeVisible();
    await expect(page.getByTestId("copy-message")).toHaveCount(2);
    await expect(page.getByTestId("message-time").last()).toHaveText(/^\d{2}:\d{2}$/);
    // Collapsed turns keep their tool cards in the DOM.
    await expect(page.getByTestId("tool-card")).toHaveCount(4);
    const group = page.getByTestId("tool-group").first();
    await expect(group).toBeHidden();
    await summaries.first().click();
    await expect(group).toBeVisible();
    await expect(group).toContainText("Read 1 file, edited 1 file");
    await summaries.first().click();
    await expect(group).toBeHidden();
    await expect(intro.first()).toBeVisible();

    // ---- the changes card after the latest turn; Open diff opens the existing Changes panel
    const card = page.getByTestId("changes-card");
    await expect(card).toHaveCount(1);
    await expect(card).toContainText("2 changed files", { timeout: 20_000 });
    await expect(card).toContainText("notes");
    await expect(page.getByTestId("full-access-badge")).toHaveCount(0);
    await bothThemes(page, `wz-session-stream-${tag}`);
    await card.getByTestId("open-diff").click();
    await expect(page.getByTestId("file-diff").first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("changed-file")).toHaveCount(2);
    if (mobile) {
      await page.keyboard.press("Escape");
    } else {
      await bothThemes(page, `wz-session-diff-${tag}`);
      await page.getByTestId("tab-changes").click();
    }
    await expect(page.getByTestId("file-diff")).toHaveCount(0);

    // The header owns the branch. The footer retains checkout type and diff totals.
    const footer = page.getByTestId("session-footer");
    const header = sessionHeader(page);
    const branch = header.getByTestId("session-branch");
    await showOptions(page);
    await expect(footer).toContainText("Local");
    await expect(footer).not.toContainText("main");
    await expect(footer.getByTestId("footer-diffstat")).toHaveText(/^\+\d+ −\d+$/);
    await hideOptions(page);
    await showDetails(page);
    await expect(branch).toHaveText("main");
    await expect(branch).toHaveAttribute("title", "main");
    await expect(header.getByTestId("session-project")).toHaveText(`layout-${tag}`);
    await expect(header.getByTestId("session-host")).toContainText(`E2E Layout ${tag}`);
    await expect(header.getByTestId("session-host").getByRole("img", { name: "Online" })).toBeVisible();
    await expect(header.getByTestId("session-runtime")).toHaveText("Claude Code");
    if (!mobile)
      await expect(header.getByRole("region", { name: "Session details", exact: true })).toBeVisible();
    await expect(header.getByTestId("session-model")).toHaveText("opus");
    await expect(header.getByTestId("session-model")).toHaveAttribute("title", "opus");
    await expect(header.getByTestId("session-mode")).toHaveText("Ask first");
    await expect(header.getByTestId("queue-count")).toHaveText("0");
    await expect(header.getByTestId("session-share")).toContainText("Share");
    await hideDetails(page);
    const controls = () =>
      onPhone(page)
        ? [
            sessionActions(page),
            page.getByRole("button", { name: "Prompt options", exact: true }),
            page.getByTestId("send-prompt"),
          ]
        : [
            header.getByTestId("visibility-chip"),
            header.getByRole("button", { name: "Queue", exact: true }),
            sessionActions(page),
            page.getByTestId("send-prompt"),
          ];
    for (const control of controls()) await expect(control).toBeInViewport();
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await expectNoSeriousA11y(page, '[data-testid="session-header"]', { requireAxe: true });
      await expectNoSidewaysScroll(page);
    }
    await page.emulateMedia({ colorScheme: "light" });
    await bothThemes(page, `wz-session-idle-${tag}`);
    const size = page.viewportSize();
    if (!size) throw Error("Expected a fixed viewport");
    await page.setViewportSize({ width: 320, height: size.height });
    await expect(page.getByRole("button", { name: "Prompt options", exact: true })).toBeVisible();
    const previous = await page.evaluate(() => {
      const style = document.documentElement.style;
      const original = style.fontSize;
      style.fontSize = "200%";
      return original;
    });
    await expectNoSidewaysScroll(page);
    for (const control of controls()) await expect(control).toBeInViewport();
    await page.evaluate((size) => {
      document.documentElement.style.fontSize = size;
    }, previous);
    await page.setViewportSize(size);
    await expect(mobile ? sessionActions(page) : header.getByTestId("tab-queue")).toBeVisible();

    // An open panel must lose its contents when the viewer loses access to changes alone.
    await card.getByTestId("open-diff").click();
    await expect(page.getByTestId("file-diff").first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("changed-file")).toHaveCount(2);
    expect((await adminApi.delete(`/api/v1/permission-rules/${diffRule}`)).ok()).toBe(true);
    diffRule = undefined;
    await expect(page.getByText("You can’t view changes in this session.", { exact: true })).toBeVisible();
    await expect(page.getByTestId("file-diff")).toHaveCount(0);
    await expect(page.getByTestId("changed-file")).toHaveCount(0);
    await expect(page.getByTestId("session-panel")).toHaveCount(0);
    await expect(header.getByTestId("session-title")).toBeFocused();
    await showDetails(page);
    await expect(branch).toHaveCount(0);
    await hideDetails(page);
    await showOptions(page);
    await expect(footer).not.toContainText("main");
    await expect(footer.getByTestId("footer-diffstat")).toHaveCount(0);
    await hideOptions(page);
    expect((await adminApi.get(`/api/v1/work-sessions/${sessionId}/diff`)).status()).toBe(404);
    diffRule = await grantSessionAction(adminApi, viewerId, G.DIFF_VIEW);
    if (mobile) await card.getByTestId("open-diff").tap({ timeout: 20_000 });
    await expect(page.getByTestId("file-diff").first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("changed-file")).toHaveCount(2);
    if (mobile) await page.keyboard.press("Escape");
    else await page.getByTestId("tab-changes").click();
    await expect(page.getByTestId("file-diff")).toHaveCount(0);
    await showDetails(page);
    await expect(branch).toHaveText("main");
    await hideDetails(page);

    // ---- a third turn: the bar's Stop interrupts it (same permission and mutation as before)
    await page.getByTestId("composer").fill("And a short FAQ");
    await page.getByTestId("send-prompt").click();
    await expect(bar).toBeVisible({ timeout: 30_000 });
    if (!mobile) await expect(bar).toContainText("1 agent working", { timeout: 30_000 });
    await bothThemes(page, `wz-session-running-${tag}`);
    if (mobile) await bar.click();
    else {
      await bar.getByRole("button", { name: "View" }).click();
      await bar.getByTestId("interrupt").click();
    }
    await expect(view).toHaveAttribute("data-status", "idle", { timeout: 30_000 });
    await expect(bar).toHaveCount(0);
    await expect(summaries).toHaveCount(3);
    await expect(summaries.nth(2)).toContainText("Interrupted");
    const detail = (await (await adminApi.get(`/api/v1/work-sessions/${sessionId}`)).json()) as {
      prompts: Array<{ body: string; status: string }>;
    };
    expect(detail.prompts.find((p) => p.body === "And a short FAQ")?.status).toBe("cancelled");
  } finally {
    for (const id of sessionIds) {
      await adminApi
        .post(`${API_URL}/api/v1/work-sessions/${id}/archive`, { data: {} })
        .catch(() => undefined);
    }
    await device?.stop();
    await settledDevice?.stop();
    if (diffRule) {
      expect((await adminApi.delete(`/api/v1/permission-rules/${diffRule}`)).ok()).toBe(true);
    }
    await adminApi.dispose();
    rmSync(holdDir, { recursive: true, force: true });
  }
});
