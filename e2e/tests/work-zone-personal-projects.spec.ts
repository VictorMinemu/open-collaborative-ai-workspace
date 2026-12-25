import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { test } from "../support/keys-test";
import {
  openNewSession,
  pickAgentModel,
  pickFolder,
  startSession,
  typeFirstPrompt,
} from "../support/new-session";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN, shot } from "./env";

/**
 * ADR-0106: personal projects on a member's own devices, end to end with the REAL daemon in fake-runtime mode. Sam (a
 * developer in no team) has two computers online, "Sam laptop" and "Sam studio", each with a projects folder. From the
 * web Sam opens New project: Team defaults to Personal and Where names both computers. Sam creates "Side quest" on the
 * studio (not the laptop), the folder appears under the studio's projects folder in `personal/`, and Sam starts a
 * session in it from New session. The admin sees neither the folder nor the session.
 */

test.use({ trace: "off", screenshot: "off", video: "off" });
test.describe.configure({ mode: "serial" });

/** The dialog screenshot, in the review folder when set and always in the caller's folder (`OCW_PERSONAL_SHOTS`). */
async function dialogShot(page: Page, name: string) {
  await shot(page, name);
  const dir = process.env.OCW_PERSONAL_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(dir, `${name}.png`), animations: "disabled" });
}

test("Personal projects: create on my other computer from the web, start a session there, nobody else sees it", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const mobile = info.project.name === "mobile";
  const tag = mobile ? "390" : "1440";
  const run = `${tag}-${Date.now().toString(36).slice(-5)}`;
  const adminApi = await apiAs(ADMIN);
  await ensureMember(adminApi, SAM, "developer");
  const samApi = await apiAs(SAM);
  const rootA = mkdtempSync(join(tmpdir(), "ocw-e2e-personal-a-"));
  const rootB = mkdtempSync(join(tmpdir(), "ocw-e2e-personal-b-"));
  const laptopName = `Sam laptop ${run}`;
  const studioName = `Sam studio ${run}`;
  const projectName = `Side quest ${run}`;
  let laptop: FakeDeviceHandle | null = null;
  let studio: FakeDeviceHandle | null = null;
  let sam: Awaited<ReturnType<typeof openAs>> | null = null;
  let sessionId: string | null = null;

  try {
    laptop = await startFakeDevice(samApi, {
      name: laptopName,
      projectName: `sam-laptop-${run}`,
      host: "desktop",
      projectsRoot: rootA,
    });
    studio = await startFakeDevice(samApi, {
      name: studioName,
      projectName: `sam-studio-${run}`,
      host: "desktop",
      projectsRoot: rootB,
    });
    await expect
      .poll(
        async () => {
          const res = await samApi.get("/api/v1/work-projects/creation-targets");
          const body = (await res.json()) as { devices: Array<{ deviceId: string; ready: boolean }> };
          return [laptop!.deviceId, studio!.deviceId].every((id) =>
            body.devices.some((d) => d.deviceId === id && d.ready),
          );
        },
        { timeout: 30_000, message: "both of Sam's computers can create projects" },
      )
      .toBe(true);

    // ---- New project: Team = Personal (Sam is in no team), Where names both of Sam's computers
    sam = await openAs(browser, SAM, info.project.name);
    const page = sam.page;
    await page.goto(`${BASE_URL}/work-zone/projects`);
    await page.getByTestId("new-project").filter({ visible: true }).first().click();
    const dialog = page.getByTestId("new-project-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("new-project-parent")).toContainText("Personal", { timeout: 15_000 });
    await expect(dialog).toContainText("Only you can see its sessions until you share it.");
    const where = dialog.getByRole("radiogroup", { name: "Where" });
    const laptopRow = where.locator(`[data-testid="where-row"][data-device-id="${laptop.deviceId}"]`);
    const studioRow = where.locator(`[data-testid="where-row"][data-device-id="${studio.deviceId}"]`);
    await expect(laptopRow).toContainText(laptopName);
    await expect(studioRow).toContainText(studioName);
    await expect(studioRow).toContainText("Your computer · Online");
    await dialog.getByLabel("Name").fill(projectName);
    await studioRow.click();
    await expect(studioRow).toHaveAttribute("aria-checked", "true");
    await expect(dialog.getByTestId("new-project-preview")).toContainText(`Personal / side-quest`);
    await dialogShot(page, `personal-project-dialog-${tag}`);

    // The Team picker offers Personal first.
    await dialog.getByTestId("new-project-parent").click();
    await expect(page.getByTestId("new-project-parent-personal")).toBeVisible();
    await dialogShot(page, `personal-project-team-picker-${tag}`);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();

    await dialog.getByTestId("new-project-submit").click();
    const created = dialog.getByTestId("new-project-created");
    await expect(created).toBeVisible({ timeout: 30_000 });
    await expect(created).toContainText(`${projectName} is ready`);
    await expect(created).toContainText(`on ${studioName}`);
    await expect(dialog.getByTestId("new-project-open")).toHaveCount(0);
    await dialogShot(page, `personal-project-created-${tag}`);
    await page.keyboard.press("Escape");

    // The folder is on the studio, in its Personal folder; never on the laptop.
    const slug = `side-quest-${run}`.toLowerCase();
    expect(existsSync(join(rootB, "personal", slug))).toBe(true);
    expect(existsSync(join(rootA, "personal"))).toBe(false);
    const personal = (await (await samApi.get("/api/v1/work-projects")).json()) as {
      personalRepos: Array<{ projectId: string; name: string; deviceId: string }>;
    };
    const folder = personal.personalRepos.find((r) => r.name === projectName);
    expect(folder?.deviceId).toBe(studio.deviceId);

    // ---- the sidebar lists it under Personal (desktop: the sidebar is visible)
    if (!mobile) {
      await page.goto(`${BASE_URL}/work-zone`);
      await expect(page.getByTestId("personal-section")).toContainText(projectName, { timeout: 15_000 });
    }

    // ---- New session on the studio, in the new folder, from the browser
    await openNewSession(page);
    await pickFolder(page, projectName);
    await expect(page.getByTestId("chip-where")).toContainText(studioName);
    await pickAgentModel(page, "claude-code");
    await typeFirstPrompt(page, "Sketch a README for this side project");
    sessionId = await startSession(page);
    await expect(page.getByTestId("assistant-message").first()).toContainText("I'll start by reading", {
      timeout: 30_000,
    });

    // ---- the admin sees neither the folder nor the session
    const adminIndex = (await (await adminApi.get("/api/v1/work-projects")).json()) as {
      personalRepos: Array<{ projectId: string }>;
    };
    expect(adminIndex.personalRepos.some((r) => r.projectId === folder?.projectId)).toBe(false);
    const adminProjects = (await (await adminApi.get("/api/v1/projects")).json()) as {
      projects: Array<{ id: string }>;
    };
    expect(adminProjects.projects.some((p) => p.id === folder?.projectId)).toBe(false);
    expect([403, 404]).toContain((await adminApi.get(`/api/v1/work-sessions/${sessionId}`)).status());
  } finally {
    await sam?.context.close();
    if (sessionId) await samApi.post(`/api/v1/work-sessions/${sessionId}/archive`, { data: {} });
    await laptop?.stop();
    await studio?.stop();
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
    await samApi.dispose();
    await adminApi.dispose();
  }
});
