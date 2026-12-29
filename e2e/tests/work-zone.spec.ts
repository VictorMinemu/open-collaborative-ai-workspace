import { type APIRequestContext, expect, type Page } from "@playwright/test";
// The catalog is code (ADR-0024): Work Zone is turned off for Sam with exactly the deny rows it lists.
import { MODULE_CATALOG } from "../../packages/contracts/src/module-access.ts";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { apiAs, ensureMember, openAs, SAM, userIdOf } from "../support/actors";
import { test } from "../support/keys-test";
import {
  openNewSession,
  pickAgentModel,
  pickFolder,
  startSession,
  typeFirstPrompt,
} from "../support/new-session";
import { inDetails, openPhonePanel } from "../support/session-controls";
import { unfoldWorkZone } from "../support/sidebar";
import { grantPromptAction, grantSessionAction } from "../support/work-zone-actions";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { opensOnAskFirst, restoreStartMode } from "../support/work-zone-preferences";
import {
  createTeamProject,
  linkRepo,
  removeTeamProject,
  type TeamProject,
} from "../support/work-zone-projects";
import { ADMIN, API_URL, shot } from "./env";

/**
 * Work Zone end to end with the REAL local-runtime daemon process (apps/local-runtime) in fake-runtime mode
 * with signed device approval and a scratch repo. Start a session from the web, queue a second prompt,
 * approve a tool and check the cards and diff.
 */

test.use({ trace: "off", screenshot: "off", video: "off" });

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

test.describe.configure({ mode: "serial" });

test("Work Zone: pair a device, run a session, approve, review changes", async ({ page, browser }, info) => {
  test.setTimeout(180_000);
  const tag = info.project.name === "mobile" ? "390" : "1440";
  const mobile = info.project.name === "mobile";
  // A retry gets its own device name, so a device the failed attempt left behind never collides (strict mode).
  const deviceName = `E2E Mac ${tag}${info.retry ? ` retry ${info.retry}` : ""}`;
  const projectName = `acme-web-${tag}`;
  let device: FakeDeviceHandle | undefined;
  let adminApi: APIRequestContext | null = null;
  /** The deny rows that turned Work Zone off for Sam (deleted in cleanup, so Work Zone is back on for him). */
  const samDenyRules: string[] = [];
  let queueRule: string | undefined;
  let diffRule: string | undefined;
  let team: TeamProject | null = null;
  /** The admin's start mode was set to Ask first for this test: put the shipped defaults back (review IN-02). */
  let startModeSet = false;
  // Cleanup never throws from `finally` (that would replace the body's error: a stuck click was once reported as a
  // hung cleanup request); its failures fail the test after a passing body.
  const cleanupErrors: unknown[] = [];
  const tidy = async (step: () => Promise<unknown>) => {
    try {
      await step();
    } catch (e) {
      cleanupErrors.push(e);
    }
  };

  try {
    await signIn(page);

    // Inspect the empty form before enrolling the isolated runtime with owner approval.
    await page.goto("/settings/devices");
    await page.getByTestId("add-device").click();
    const adding = page.getByTestId("add-device-dialog");
    await expect(adding.getByTestId("pair-code-input")).toBeVisible();
    await expect(adding.getByTestId("pairing-code")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(adding).toBeHidden();
    adminApi = await apiAs(ADMIN);
    const adminId = await userIdOf(adminApi);
    queueRule = await grantPromptAction(adminApi, adminId, G.QUEUE);
    diffRule = await grantSessionAction(adminApi, adminId, G.DIFF_VIEW);
    device = await startFakeDevice(adminApi, { name: deviceName, projectName });

    const card = page.getByTestId("device-card").filter({ hasText: deviceName });
    await expect(card).toBeVisible({ timeout: 30000 });
    await expect(card).toContainText(deviceName);
    await expect(card).toHaveAttribute("data-status", "online");
    await expect(card).toContainText("Claude Code");
    await shot(page, `workzone-devices-${tag}`);

    // ---- new session (the dialog opens on Ask first, so the fake asks before writing: 07.13.1.1.3, 07.22 D-11)
    const prefsApi = await apiAs(ADMIN);
    await opensOnAskFirst(prefsApi);
    startModeSet = true;
    await prefsApi.dispose();
    const dialog = await openNewSession(page);
    await pickFolder(page, projectName);
    await pickAgentModel(page, "claude-code");
    await expect(dialog.getByTestId("chip-mode")).toContainText("Ask first", { timeout: 15_000 });
    await typeFirstPrompt(page, "Add a short CONTRIBUTING guide for new teammates");
    await shot(page, `workzone-new-session-${tag}`);
    await startSession(page);
    const sessionUrl = page.url();

    // ---- the agent reads, then asks before writing; meanwhile a second prompt joins the queue
    const banner = page.getByTestId("approval-banner");
    await expect(banner).toBeVisible({ timeout: 30_000 });
    await expect(banner).toContainText("notes/ocw-change-1.md");
    // The approval can name the proposed write. The shared timeline carries only tool metadata.
    const verbose = page.getByRole("radio", { name: "Verbose", exact: true });
    await inDetails(page, async () => {
      await verbose.click();
      await expect(verbose).toBeChecked();
    });
    const readCard = page.getByTestId("tool-card").filter({ hasText: "Read", visible: true }).first();
    await expect(readCard).toBeVisible();
    await expect(readCard).toContainText("Read");
    await expect(readCard).toContainText("Tool started");
    await expect(page.getByTestId("tool-card").filter({ hasText: "README.md" })).toHaveCount(0);
    const normal = page.getByRole("radio", { name: "Normal", exact: true });
    await inDetails(page, async () => {
      await normal.click();
      await expect(normal).toBeChecked();
    });
    await page.getByTestId("composer").fill("Then add a changelog entry for the guide");
    const queuePost = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        /^\/api\/v1\/work-sessions\/[^/]+\/prompts$/.test(new URL(request.url()).pathname),
    );
    await page.getByTestId("send-prompt").click();
    const { operationId, requestedMode } = (await queuePost).postDataJSON();
    expect(operationId).toEqual(expect.any(String));
    expect(requestedMode).toBe("queue");
    // 07.13.1.1.6 (D-01): the queued prompt shows in the chat itself (no "Queued" toast that could sit on the decisions).
    await expect(
      page.getByTestId("timeline-queued").filter({ hasText: "Then add a changelog entry for the guide" }),
    ).toBeVisible();
    await expect(page.getByText("Queued #1")).toHaveCount(0);
    await shot(page, `workzone-session-approval-${tag}`);

    // Reconnect during the approval. Only the one durable queue entry may return.
    await page.reload();
    await expect(banner).toBeVisible();
    await expect(
      page.getByTestId("timeline-queued").filter({ hasText: "Then add a changelog entry for the guide" }),
    ).toHaveCount(1);
    await banner.getByTestId("approve-once").click();
    await expect(page.getByTestId("approval-line").first()).toHaveAttribute("data-status", "approved");

    // Second prompt runs only after the first completes, then asks again: allow for the whole session.
    await expect(banner).toBeVisible({ timeout: 30_000 });
    await expect(banner).toContainText("notes/ocw-change-2.md");
    await banner.getByTestId("allow-session").click();
    await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", {
      timeout: 30_000,
    });
    await expect(page.getByTestId("prompt-bubble")).toHaveCount(2);
    await expect(page.getByTestId("assistant-message").last()).toContainText("Done");
    await shot(page, `workzone-session-${tag}`);

    // ---- who is watching (RT-04, 03-03): Sam opens the session; each sees the other in the header
    const samId = await ensureMember(adminApi, SAM, "developer");
    // D-06 (07.9): a session on a personal repository is the device owner's; Sam follows it as a member of the team
    // project the repository is linked to (the admin creates the project and links the repository from their device).
    const { devices } = (await (await adminApi.get("/api/v1/devices")).json()) as {
      devices: Array<{ id: string; name: string; status: string }>;
    };
    const enrolled = device.deviceId;
    const deviceId = devices.find(
      (d) => d.id === enrolled && d.name === deviceName && d.status === "online",
    )?.id;
    expect(deviceId === device.deviceId).toBe(true);
    const { projects } = (await (await adminApi.get("/api/v1/projects")).json()) as {
      projects: Array<{ id: string; deviceId: string; name: string }>;
    };
    const repoId = projects.find((p) => p.deviceId === deviceId && p.name === projectName)?.id;
    expect(repoId === device.projectId).toBe(true);
    team = await createTeamProject(adminApi, { name: `Acme Web ${tag}`, members: [{ userId: samId }] });
    await linkRepo(adminApi, team.unitId, repoId as string);
    const viewers = (p: Page) => p.getByTestId("session-header").getByTestId("session-viewers");
    const samOnAdmin = viewers(page).locator(`[data-testid="presence-avatar"][data-user-id="${samId}"]`);
    const sam = await openAs(browser, SAM, info.project.name);
    try {
      await sam.page.goto(sessionUrl);
      await expect(sam.page.getByTestId("session-view")).toBeVisible();
      await expect(samOnAdmin).toHaveAttribute("data-state", "online", { timeout: 3000 });
      await expect(
        viewers(sam.page).locator(`[data-testid="presence-avatar"][data-user-id="${adminId}"]`),
      ).toHaveAttribute("data-state", "online", { timeout: 3000 });
      // Never yourself; Sam is not listed as "not here" while watching.
      await expect(
        viewers(page).locator(`[data-testid="presence-avatar"][data-user-id="${adminId}"]`),
      ).toHaveCount(0);
      await expect(viewers(page).getByTestId("session-participant-absent")).toHaveCount(0);
      await expect(viewers(page).getByTestId("presence-stack")).toHaveAttribute(
        "aria-label",
        "1 watching now",
      );
      // At 390 the stack must not push the header actions off-screen.
      const box = await page
        .getByTestId("session-header")
        .getByRole("button", { name: "Session actions", exact: true })
        .boundingBox();
      expect(box && box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
      await shot(page, `workzone-presence-${tag}`);
      await page.emulateMedia({ colorScheme: "dark" });
      await shot(page, `workzone-presence-${tag}-dark`);
      await page.emulateMedia({ colorScheme: "light" });

      // ---- losing access while watching (RT-01, 03-06): the admin turns Work Zone off for Sam with the module's
      // catalog deny rules (07.22 D-02: every role has Work Zone now, so a role change no longer takes it away); Sam's
      // open session says so within 3 s and its stream has stopped.
      for (const permission of MODULE_CATALOG.work_zone.patterns) {
        const rule = await adminApi.post("/api/v1/permission-rules", {
          data: { scopeUnitId: null, subjectKind: "user", subjectId: samId, permission, effect: "deny" },
        });
        expect(rule.ok(), `deny ${permission} for Sam: ${rule.status()}`).toBe(true);
        samDenyRules.push(((await rule.json()) as { id: string }).id);
      }
      const lost = sam.page.getByTestId("session-access-lost");
      await expect(lost).toBeVisible({ timeout: 3000 });
      await expect(lost).toContainText("You no longer have access to this session");
      await expect(lost.getByRole("link", { name: "Back to Work Zone" })).toBeVisible();
      await expect(sam.page.getByTestId("session-view")).toHaveCount(0);
      // The lost session also leaves Sam's session list (desktop shows the Work Zone sidebar).
      const sessionPath = new URL(sessionUrl).pathname;
      if (!mobile) await expect(sam.page.locator(`a[href="${sessionPath}"]`)).toHaveCount(0);
      await shot(sam.page, `access-lost-session-${tag}`);
      await sam.page.emulateMedia({ colorScheme: "dark" });
      await shot(sam.page, `access-lost-session-${tag}-dark`);
    } finally {
      await sam.context.close();
    }
    // Sam closed the session: gone from the admin's header within 3 s.
    await expect(samOnAdmin).toHaveCount(0, { timeout: 3000 });
    await expect(viewers(page).getByTestId("presence-stack")).toHaveCount(0);

    // ---- changes from the device
    if (mobile) await openPhonePanel(page, "changes");
    else await page.getByTestId("tab-changes").click();
    await expect(page.getByTestId("changed-file")).toHaveCount(2, { timeout: 20_000 });
    await expect(page.getByTestId("file-diff").first()).toContainText("CONTRIBUTING");
    await shot(page, `workzone-changes-${tag}`);

    // ---- session list
    if (mobile) {
      await page.goto(sessionUrl);
      await page.getByTestId("mobile-nav-trigger").click();
      await unfoldWorkZone(page);
      await expect(page.getByTestId("session-row").first()).toBeVisible();
      await shot(page, `workzone-session-list-${tag}`);
    } else {
      await page.emulateMedia({ colorScheme: "dark" });
      await page.goto(sessionUrl);
      await expect(page.getByTestId("assistant-message").last()).toContainText("Done");
      await shot(page, `workzone-session-dark-${tag}`);
      await page.emulateMedia({ colorScheme: "light" });
    }
  } finally {
    // Every cleanup request has its own short timeout: a cleanup step can never eat the test's budget.
    const CLEANUP_TIMEOUT = 10_000;
    const origin = new URL(page.url()).origin;
    // Work Zone is back on for Sam for the next specs and runs, whatever happened above.
    if (adminApi) {
      const api = adminApi;
      for (const id of [queueRule, diffRule]) {
        if (!id) continue;
        await tidy(async () => {
          const res = await api.delete(`/api/v1/permission-rules/${id}`, { timeout: CLEANUP_TIMEOUT });
          expect(res.ok(), "remove the individual Work Zone permission").toBe(true);
        });
      }
      for (const id of samDenyRules) {
        await tidy(async () => {
          const res = await api.delete(`/api/v1/permission-rules/${id}`, { timeout: CLEANUP_TIMEOUT });
          expect(res.ok(), `delete Sam's Work Zone deny rule ${id}`).toBe(true);
        });
      }
      if (team) {
        const project = team;
        await tidy(() => removeTeamProject(api, project));
      }
    }
    if (startModeSet) {
      await tidy(async () => {
        const prefsApi = await apiAs(ADMIN);
        try {
          await restoreStartMode(prefsApi);
        } finally {
          await prefsApi.dispose();
        }
      });
    }
    const target = device;
    if (target) await tidy(() => target.shutdown());
    // Archive the e2e session so repeated runs do not clutter the demo workspace.
    const sid = /\/work-zone\/([0-9a-f-]{36})/.exec(page.url())?.[1];
    if (sid) {
      await tidy(() =>
        page.request.post(`${API_URL}/api/v1/work-sessions/${sid}/archive`, {
          headers: { origin },
          data: {},
          timeout: CLEANUP_TIMEOUT,
        }),
      );
    }
    if (target) await tidy(() => target.stop({ requireRevoke: true }));
    const owner = adminApi;
    if (owner) await tidy(() => owner.dispose());
  }
  // Reached only when the body passed.
  if (cleanupErrors.length > 0) throw cleanupErrors[0];
});
