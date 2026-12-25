import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type APIRequestContext, expect } from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { test } from "../support/keys-test";
import { expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import {
  newSessionChip,
  openNewSession,
  pickAgentModel,
  pickFolder,
  startSession,
  typeFirstPrompt,
} from "../support/new-session";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN, shot } from "./env";

/**
 * ADR-0127: sharing a personal project, end to end with the REAL daemon in fake-runtime mode. Sam creates a personal
 * project on their computer from the browser, shares it with Robin and lets Robin start without asking. Robin finds it
 * under "Shared with you", starts a session on Sam's computer and sees nothing else of that computer. Sam opens Robin's
 * session from the browser too. Sam removes Robin: the folder and the session are gone for Robin.
 */

test.use({ trace: "off", screenshot: "off", video: "off" });
test.describe.configure({ mode: "serial" });

const ROBIN = { name: "Robin Vale", email: "robin@ocw.test", password: "robin-e2e-password-123" };
const timeout = 20_000;

const folderIds = async (api: APIRequestContext) =>
  ((await (await api.get("/api/v1/projects")).json()) as { projects: Array<{ id: string }> }).projects.map(
    (p) => p.id,
  );

test("A personal project shared from the browser: Robin works in it on Sam's computer until Sam removes them", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const mobile = info.project.name === "mobile";
  const tag = mobile ? "390" : "1440";
  const run = `${tag}-${Date.now().toString(36).slice(-5)}`;
  const adminApi = await apiAs(ADMIN);
  await ensureMember(adminApi, SAM, "developer");
  const robinId = await ensureMember(adminApi, ROBIN, "developer");
  const samApi = await apiAs(SAM);
  const robinApi = await apiAs(ROBIN);
  const root = mkdtempSync(join(tmpdir(), "ocw-e2e-share-"));
  const laptopName = `Sam laptop ${run}`;
  const otherFolder = `sam-own-${run}`;
  const projectName = `Garden app ${run}`;
  let laptop: FakeDeviceHandle | null = null;
  let sam: Awaited<ReturnType<typeof openAs>> | null = null;
  let robin: Awaited<ReturnType<typeof openAs>> | null = null;

  try {
    laptop = await startFakeDevice(samApi, {
      name: laptopName,
      projectName: otherFolder,
      host: "desktop",
      projectsRoot: root,
    });
    const deviceId = laptop.deviceId;
    await expect
      .poll(
        async () => {
          const res = await samApi.get("/api/v1/work-projects/creation-targets");
          const body = (await res.json()) as { devices: Array<{ deviceId: string; ready: boolean }> };
          return body.devices.some((d) => d.deviceId === deviceId && d.ready);
        },
        { timeout: 30_000, message: "Sam's computer can create projects" },
      )
      .toBe(true);

    // ---- Sam creates the project, then shares it from the panel that says it is ready
    sam = await openAs(browser, SAM, info.project.name);
    const page = sam.page;
    await page.goto(`${BASE_URL}/work-zone/projects`);
    await page.getByTestId("new-project").filter({ visible: true }).first().click();
    const creating = page.getByTestId("new-project-dialog");
    await expect(creating.getByTestId("new-project-parent")).toContainText("Personal", { timeout });
    await creating.getByLabel("Name").fill(projectName);
    await creating.locator(`[data-testid="where-row"][data-device-id="${deviceId}"]`).click();
    await creating.getByTestId("new-project-submit").click();
    await expect(creating.getByTestId("new-project-created")).toBeVisible({ timeout: 30_000 });
    await shot(page, `share-folder-created-${tag}`);
    await creating.getByTestId("new-project-share").click();

    const share = page.getByTestId("share-folder-dialog");
    await expect(share).toContainText(`Share ${projectName}`, { timeout });
    await expect(share).toContainText(`Sessions run on ${laptopName}`);
    await share.getByTestId("add-grant-search").fill("robin");
    await shot(page, `share-folder-search-${tag}`);
    await share.locator(`[data-testid="grant-option"][data-principal-id="${robinId}"]`).click();
    const row = share.locator(`[data-testid="grant-row"][data-principal-id="${robinId}"]`);
    await expect(row).toContainText(ROBIN.name, { timeout });
    await expect(row.getByTestId("grant-mode")).toContainText("Ask first");

    // Nobody starts on Sam's computer without Sam until Sam says so here.
    const start = share.getByTestId("folder-start-switch");
    await expect(start).toHaveAttribute("aria-checked", "false", { timeout });
    await expect(share).toContainText("You approve each new session");
    await start.click();
    await expect(start).toHaveAttribute("aria-checked", "true", { timeout });
    await expect(share).toContainText("New sessions start right away");
    await expect(start).toBeEnabled();
    await expectNoSidewaysScroll(page);
    if (mobile) await expectTouchTargets(page, share);
    await shot(page, `share-folder-dialog-${tag}`);
    await share.getByRole("button", { name: "Done" }).click();

    const { personalRepos } = (await (await samApi.get("/api/v1/work-projects")).json()) as {
      personalRepos: Array<{ projectId: string; name: string }>;
    };
    const idOf = (name: string) => personalRepos.find((r) => r.name === name)?.projectId ?? "";
    const folderId = idOf(projectName);
    const own = page.getByTestId(`personal-row-${folderId}`);
    await expect(own).toContainText("Shared with 1", { timeout });
    await expectNoSidewaysScroll(page);
    await shot(page, `share-folder-index-owner-${tag}`);

    // ---- Robin sees that folder only, and works in it at once
    expect(await folderIds(robinApi)).toContain(folderId);
    expect(await folderIds(robinApi)).not.toContain(idOf(otherFolder));
    expect(await folderIds(adminApi)).not.toContain(folderId);
    robin = await openAs(browser, ROBIN, info.project.name);
    const theirs = robin.page;
    await theirs.goto(`${BASE_URL}/work-zone/projects`);
    const shared = theirs.getByTestId("shared-folders");
    await expect(shared).toContainText(projectName, { timeout });
    await expect(shared).toContainText(`Shared by ${SAM.name}`);
    await expect(shared).not.toContainText(otherFolder);
    await expect(shared.getByTestId("share-folder")).toHaveCount(0);
    await expectNoSidewaysScroll(theirs);
    await shot(theirs, `share-folder-index-robin-${tag}`);
    await theirs.goto(`${BASE_URL}/work-zone`);
    await openNewSession(theirs);
    await pickFolder(theirs, projectName);
    await expect(newSessionChip(theirs, "where")).toContainText(laptopName);
    await pickAgentModel(theirs, "claude-code");
    await typeFirstPrompt(theirs, "Plan the watering schedule");
    await expect(theirs.getByTestId("new-session-visibility")).toContainText(
      `Everyone who can use ${projectName}`,
    );
    await shot(theirs, `share-folder-new-session-${tag}`);
    const sessionId = await startSession(theirs);
    await expect(theirs.getByTestId("assistant-message").first()).toContainText("I'll start by reading", {
      timeout: 30_000,
    });
    await shot(theirs, `share-folder-session-${tag}`);

    // ---- Sam follows it from the browser; the admin sees neither
    await page.goto(`${BASE_URL}/work-zone/${sessionId}`);
    await expect(page.getByTestId("assistant-message").first()).toContainText("I'll start by reading", {
      timeout,
    });
    expect([403, 404]).toContain((await adminApi.get(`/api/v1/work-sessions/${sessionId}`)).status());

    // ---- Sam removes Robin: folder and session are gone for them, live
    await page.goto(`${BASE_URL}/work-zone/projects`);
    await page.getByRole("button", { name: `Share ${projectName}`, exact: true }).click();
    await row.getByTestId("grant-remove").click();
    await page.getByTestId("confirm-remove-grant").click();
    await expect(row).toHaveCount(0, { timeout });
    await expect.poll(() => folderIds(robinApi), { timeout }).not.toContain(folderId);
    await expect
      .poll(async () => (await robinApi.get(`/api/v1/work-sessions/${sessionId}`)).status(), { timeout })
      .not.toBe(200);
    await theirs.goto(`${BASE_URL}/work-zone/projects`);
    await expect(theirs.getByTestId("projects-index-body")).toBeVisible({ timeout });
    await expect(theirs.getByTestId("shared-folders")).toHaveCount(0, { timeout });
    await samApi.post(`/api/v1/work-sessions/${sessionId}/archive`, { data: {} });
  } finally {
    await robin?.context.close();
    await sam?.context.close();
    await laptop?.stop();
    rmSync(root, { recursive: true, force: true });
    await robinApi.dispose();
    await samApi.dispose();
    await adminApi.dispose();
  }
});
