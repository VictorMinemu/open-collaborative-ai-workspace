import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { ensureUnit, ensureUnitRole } from "../support/approvals";
import { test } from "../support/keys-test";
import {
  openNewSession,
  pickAgentModel,
  pickFolder,
  startSession,
  typeFirstPrompt,
} from "../support/new-session";
import { unfoldWorkZone } from "../support/sidebar";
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
      await unfoldWorkZone(page);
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

/**
 * ADR-0128: New project creates the folder by default and can use one that already exists. Sam has a project of their
 * own in `~/dev/garden notes` on the studio. From the web Sam looks through the studio's folders, chooses it and starts
 * a session in it; nothing is written in the folder. Then the same choice in the desktop app, whose own folder picker
 * answers with the runtime's reference (the picker itself is the system's: here it answers for it).
 */
test("Personal projects: use a folder I already have, from the web and in the desktop app", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const mobile = info.project.name === "mobile";
  const tag = mobile ? "390" : "1440";
  const run = `${tag}-${Date.now().toString(36).slice(-5)}`;
  const adminApi = await apiAs(ADMIN);
  await ensureMember(adminApi, SAM, "developer");
  const samApi = await apiAs(SAM);
  const root = mkdtempSync(join(tmpdir(), "ocw-e2e-choose-root-"));
  const home = mkdtempSync(join(tmpdir(), "ocw-e2e-choose-home-"));
  const garden = `garden notes ${run}`;
  mkdirSync(join(home, "dev", garden), { recursive: true });
  writeFileSync(join(home, "dev", garden, "notes.txt"), "tomatoes\n");
  for (const d of ["Accounts 2026", "music", ".ssh"]) mkdirSync(join(home, d));
  mkdirSync(join(home, "dev", `shop ${run}`));
  const studioName = `Sam studio ${run}`;
  let studio: FakeDeviceHandle | null = null;
  let sam: Awaited<ReturnType<typeof openAs>> | null = null;
  let sessionId: string | null = null;

  const foldersIn = async (into?: string) => {
    const res = await samApi.get(`/api/v1/devices/${studio!.deviceId}/folders${into ? `?in=${into}` : ""}`);
    expect(res.status()).toBe(200);
    return ((await res.json()) as { folders: Array<{ id: string; name: string }> }).folders;
  };

  try {
    studio = await startFakeDevice(samApi, {
      name: studioName,
      projectName: `sam-choose-${run}`,
      host: "desktop",
      projectsRoot: root,
      env: { HOME: home },
    });
    await expect
      .poll(
        async () => {
          const res = await samApi.get("/api/v1/work-projects/creation-targets");
          const body = (await res.json()) as {
            devices: Array<{ deviceId: string; ready: boolean; folders: boolean }>;
          };
          return body.devices.some((d) => d.deviceId === studio!.deviceId && d.ready && d.folders);
        },
        { timeout: 30_000, message: "Sam's studio offers its folders" },
      )
      .toBe(true);

    sam = await openAs(browser, SAM, info.project.name);
    const page = sam.page;
    const openDialog = async () => {
      await page.goto(`${BASE_URL}/work-zone/projects`);
      await page.getByTestId("new-project").filter({ visible: true }).first().click();
      const dialog = page.getByTestId("new-project-dialog");
      await expect(dialog.getByTestId("new-project-parent")).toContainText("Personal", { timeout: 15_000 });
      await dialog.locator(`[data-testid="where-row"][data-device-id="${studio!.deviceId}"]`).click();
      return dialog;
    };

    // ---- the default is still a new folder; the other choice is one tap away
    const dialog = await openDialog();
    await expect(dialog.getByTestId("new-project-folder-new")).toHaveAttribute("aria-checked", "true");
    await dialogShot(page, `choose-folder-default-${tag}`);
    await dialog.getByTestId("new-project-folder-existing").click();
    const folders = dialog.getByTestId("new-project-folder-browser");
    await expect(folders.getByTestId("folder-row")).toHaveText(["Accounts 2026", "dev", "music"], {
      timeout: 15_000,
    });
    await expect(folders.getByTestId("folder-use")).toBeDisabled();
    await dialogShot(page, `choose-folder-home-${tag}`);
    // Create without a folder says what is missing and goes there.
    await dialog.getByLabel("Name").fill("Anything");
    await dialog.getByTestId("new-project-submit").click();
    await expect(dialog.getByTestId("new-project-folder-error")).toHaveText("Choose a folder");
    await dialog.getByLabel("Name").fill("");

    await folders.getByTestId("folder-row").filter({ hasText: "dev" }).click();
    await folders.getByTestId("folder-row").filter({ hasText: garden }).click();
    await expect(folders).toContainText("No folders inside.");
    await dialogShot(page, `choose-folder-inside-${tag}`);
    await folders.getByTestId("folder-back").click();
    await folders.getByTestId("folder-row").filter({ hasText: garden }).click();
    await folders.getByTestId("folder-use").click();
    await expect(dialog.getByTestId("new-project-folder-chosen")).toContainText(garden);
    await expect(dialog.getByLabel("Name")).toHaveValue(garden);
    await expect(dialog.getByTestId("new-project-preview")).toContainText(
      `Uses «${garden}» on ${studioName}. Its files stay as they are.`,
    );
    await dialogShot(page, `choose-folder-chosen-${tag}`);
    await dialog.getByTestId("new-project-submit").click();
    const created = dialog.getByTestId("new-project-created");
    await expect(created).toContainText(`${garden} is ready`, { timeout: 30_000 });
    await expect(created).toContainText(`«${garden}» on ${studioName}`);
    await dialogShot(page, `choose-folder-created-${tag}`);
    await page.keyboard.press("Escape");
    expect(readdirSync(join(home, "dev", garden))).toEqual(["notes.txt"]);
    expect(readdirSync(root)).toEqual([]);

    // ---- a session works in it, and it can't be chosen twice
    await openNewSession(page);
    await pickFolder(page, garden);
    await pickAgentModel(page, "claude-code");
    await typeFirstPrompt(page, "Read my notes");
    sessionId = await startSession(page);
    await expect(page.getByTestId("assistant-message").first()).toContainText("I'll start by reading", {
      timeout: 30_000,
    });
    const again = await openDialog();
    await again.getByTestId("new-project-folder-existing").click();
    await again.getByTestId("folder-row").filter({ hasText: "dev" }).click();
    const taken = again.getByTestId("folder-row").filter({ hasText: garden });
    await expect(taken).toContainText("Already a project");
    await taken.click();
    await expect(again.getByTestId("folder-use")).toBeDisabled();

    // ---- in the desktop app of that computer: its own picker, no list
    const dev = (await foldersIn()).find((f) => f.name === "dev")!;
    const shop = (await foldersIn(dev.id)).find((f) => f.name.startsWith("shop"))!;
    await page.addInitScript(
      ({ folder, name, device }) => {
        const answers = [
          { ok: false, reason: "canceled" },
          { ok: false, reason: "refused" },
          { ok: true, folder, name },
        ];
        const bridge: Record<string, unknown> = {
          isDesktop: true,
          status: async () => ({ state: "online", label: "Online", paired: true }),
          listProjects: async () => [],
          onStatus: () => () => undefined,
          chooseProjectFolder: async (id: string) =>
            id === device ? answers.shift() : { ok: false, reason: "other_device" },
        };
        Object.defineProperty(window, "ocwDesktop", { value: bridge });
      },
      { folder: shop.id, name: shop.name, device: studio.deviceId },
    );
    const native = await openDialog();
    await native.getByTestId("new-project-folder-existing").click();
    await expect(native.getByTestId("new-project-folder-browser")).toHaveCount(0);
    const pick = native.getByTestId("new-project-folder-pick");
    await dialogShot(page, `choose-folder-desktop-${tag}`);
    await pick.click(); // cancelled: nothing changes
    await expect(pick).toBeEnabled();
    await expect(native.getByTestId("new-project-folder-error")).toHaveCount(0);
    await pick.click();
    await expect(native.getByTestId("new-project-folder-error")).toContainText("can't be a project");
    await pick.click();
    await expect(native.getByTestId("new-project-folder-chosen")).toContainText(shop.name);
    await native.getByTestId("new-project-submit").click();
    await expect(native.getByTestId("new-project-created")).toContainText(`${shop.name} is ready`, {
      timeout: 30_000,
    });

    // ---- nobody else looks through Sam's computer
    expect((await adminApi.get(`/api/v1/devices/${studio.deviceId}/folders`)).status()).toBe(404);
  } finally {
    await sam?.context.close();
    if (sessionId) await samApi.post(`/api/v1/work-sessions/${sessionId}/archive`, { data: {} });
    await studio?.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    await samApi.dispose();
    await adminApi.dispose();
  }
});

const VERA: Actor = { name: "Vera Lind", email: "vera@ocw.test", password: "vera-e2e-password-123" };

/**
 * ADR-0132: a folder put in a team by mistake is not stuck. Vera leads a team and still gets Personal
 * by default. Vera puts a folder in the team, archives it, finds it again under Archived, deletes it, adds the same
 * folder as a personal project and removes that one too. The files stay where they are the whole time.
 */
test("Personal projects: Personal is the default in a team too, and a project can be deleted and added again", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const mobile = info.project.name === "mobile";
  const tag = mobile ? "390" : "1440";
  const run = `${tag}-${Date.now().toString(36).slice(-5)}`;
  const adminApi = await apiAs(ADMIN);
  const veraId = await ensureMember(adminApi, VERA, "lead");
  const veraApi = await apiAs(VERA);
  const root = mkdtempSync(join(tmpdir(), "ocw-e2e-delete-root-"));
  const home = mkdtempSync(join(tmpdir(), "ocw-e2e-delete-home-"));
  const folder = `launch plan ${run}`;
  mkdirSync(join(home, folder));
  writeFileSync(join(home, folder, "plan.txt"), "ship it\n");
  const teamName = `Marketing ${run}`;
  const studioName = `Vera studio ${run}`;
  let teamId: string | null = null;
  let departmentId: string | null = null;
  let studio: FakeDeviceHandle | null = null;
  let vera: Awaited<ReturnType<typeof openAs>> | null = null;

  try {
    departmentId = await ensureUnit(adminApi, "department", `Growth ${run}`, null);
    teamId = await ensureUnit(adminApi, "team", teamName, departmentId);
    await ensureUnitRole(adminApi, teamId, veraId, "lead");
    studio = await startFakeDevice(veraApi, {
      name: studioName,
      projectName: `vera-delete-${run}`,
      host: "desktop",
      projectsRoot: root,
      env: { HOME: home },
    });
    await expect
      .poll(
        async () => {
          const res = await veraApi.get("/api/v1/work-projects/creation-targets");
          const body = (await res.json()) as {
            devices: Array<{ deviceId: string; ready: boolean; folders: boolean }>;
          };
          return body.devices.some((d) => d.deviceId === studio!.deviceId && d.ready && d.folders);
        },
        { timeout: 30_000, message: "Vera's studio offers its folders" },
      )
      .toBe(true);

    vera = await openAs(browser, VERA, info.project.name);
    const page = vera.page;
    /** New project with Vera's own folder chosen; the caller decides the team and creates it. */
    const chooseFolder = async () => {
      await page.goto(`${BASE_URL}/work-zone/projects`);
      await page.getByTestId("new-project").filter({ visible: true }).first().click();
      const dialog = page.getByTestId("new-project-dialog");
      await expect(dialog.getByTestId("new-project-parent")).toContainText("Personal", { timeout: 15_000 });
      await dialog.locator(`[data-testid="where-row"][data-device-id="${studio!.deviceId}"]`).click();
      await dialog.getByTestId("new-project-folder-existing").click();
      const row = dialog.getByTestId("folder-row").filter({ hasText: folder });
      await expect(row).toBeVisible({ timeout: 15_000 });
      await expect(row).not.toContainText("Already a project");
      await row.click();
      await dialog.getByTestId("folder-use").click();
      await expect(dialog.getByTestId("new-project-folder-chosen")).toContainText(folder);
      return dialog;
    };

    // ---- Personal although Vera is in a team; the team is a choice
    const inTeam = await chooseFolder();
    await inTeam.getByTestId("new-project-parent").click();
    await page.getByTestId("new-project-parent-option").filter({ hasText: teamName }).click();
    await expect(inTeam.getByTestId("new-project-parent")).toContainText(teamName);
    await inTeam.getByTestId("new-project-submit").click();
    await expect(inTeam.getByTestId("new-project-created")).toContainText(`${folder} is ready`, {
      timeout: 30_000,
    });
    await page.keyboard.press("Escape");

    // ---- archived: it leaves the list, and stays reachable under Archived
    const index = (await (await veraApi.get("/api/v1/work-projects")).json()) as {
      teamProjects: Array<{ id: string; name: string }>;
    };
    const project = index.teamProjects.find((p) => p.name === folder)!;
    await page.goto(`${BASE_URL}/work-zone/projects/${project.id}?tab=settings`);
    await expect(page.getByTestId("project-delete")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("project-delete").scrollIntoViewIfNeeded();
    await dialogShot(page, `delete-project-settings-${tag}`);
    await page.getByTestId("project-archive").click();
    await expect(page.getByTestId("project-archived-banner")).toBeVisible({ timeout: 15_000 });
    await page.goto(`${BASE_URL}/work-zone/projects`);
    const archivedRow = page.getByTestId(`archived-row-${project.id}`);
    await expect(archivedRow).toContainText(folder, { timeout: 15_000 });
    await archivedRow.scrollIntoViewIfNeeded();
    await dialogShot(page, `delete-project-archived-${tag}`);

    // ---- deleted from there; Cancel changes nothing
    await archivedRow.click();
    await page.getByTestId("project-delete").click();
    const confirm = page.getByTestId("confirm-delete-dialog");
    await expect(confirm).toContainText(`Delete ${folder}?`);
    await dialogShot(page, `delete-project-confirm-${tag}`);
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toBeHidden();
    await page.getByTestId("project-delete").click();
    await confirm.getByTestId("confirm-delete").click();
    await expect(page).toHaveURL(/\/work-zone\/projects$/, { timeout: 15_000 });
    await expect(page.getByTestId("new-project").filter({ visible: true }).first()).toBeVisible();
    await expect(archivedRow).toHaveCount(0);
    expect(readdirSync(join(home, folder))).toEqual(["plan.txt"]);

    // ---- the same folder again, now personal
    const personal = await chooseFolder();
    await personal.getByTestId("new-project-submit").click();
    await expect(personal.getByTestId("new-project-created")).toContainText(`${folder} is ready`, {
      timeout: 30_000,
    });
    await page.keyboard.press("Escape");

    // ---- and a personal one can be removed as well
    await page.goto(`${BASE_URL}/work-zone/projects`);
    const remove = page.getByRole("button", { name: `Remove ${folder} from Tandem` });
    await remove.scrollIntoViewIfNeeded();
    await dialogShot(page, `delete-personal-row-${tag}`);
    await remove.click();
    await expect(confirm).toContainText(`Remove ${folder} from Tandem?`);
    await dialogShot(page, `delete-personal-confirm-${tag}`);
    await confirm.getByTestId("confirm-delete").click();
    await expect(remove).toHaveCount(0, { timeout: 15_000 });
    await chooseFolder();
    expect(readdirSync(join(home, folder))).toEqual(["plan.txt"]);
  } finally {
    await vera?.context.close();
    await studio?.stop();
    for (const id of [teamId, departmentId]) if (id) await adminApi.delete(`/api/v1/units/${id}`);
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    await veraApi.dispose();
    await adminApi.dispose();
  }
});
