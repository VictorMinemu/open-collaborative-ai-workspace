import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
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
 * Sharing a personal project from where its owner works (ADR-0127), with the REAL daemon in fake-runtime mode: from its
 * row in the sidebar (mouse, keyboard and phone) and from the Share panel of one of its sessions. The people it reaches:
 * Robin, in a team inside the department it is shared with, and Kai, named in person. `work-zone-folder-sharing.spec.ts`
 * covers the Projects page, starting without asking and removing someone.
 */

test.use({ trace: "off", screenshot: "off", video: "off" });

const ROBIN: Actor = { name: "Robin Vale", email: "robin@ocw.test", password: "robin-e2e-password-123" };
const KAI: Actor = { name: "Kai Moreno", email: "kai-share@ocw.test", password: "kai-e2e-password-123" };
const timeout = 20_000;

let admin: APIRequestContext;
let sam: APIRequestContext;
let robin: APIRequestContext;
let kai: APIRequestContext;
let laptop: FakeDeviceHandle;
let root = "";
let mobile = false;
let tag = "";
const dept = { id: "", name: "" };
let teamId = "";
let kaiId = "";
/** The private personal project (`projects.personal`) and an ordinary folder of the same computer. */
const personal = { id: "", name: "" };
const ordinary = { id: "", name: "" };
const sessions: string[] = [];

async function post<R>(api: APIRequestContext, path: string, data: unknown): Promise<R> {
  const r = await api.post(path, { data });
  expect(r.ok(), `${path}: ${r.status()} ${await r.text()}`).toBe(true);
  return (await r.json()) as R;
}

test.beforeAll(async () => {
  test.setTimeout(180_000);
  mobile = test.info().project.name === "mobile";
  tag = mobile ? "390" : "1440";
  const run = `${tag}-${Date.now().toString(36).slice(-5)}`;
  admin = await apiAs(ADMIN);
  await ensureMember(admin, SAM, "developer");
  const robinId = await ensureMember(admin, ROBIN, "developer");
  kaiId = await ensureMember(admin, KAI, "developer");
  sam = await apiAs(SAM);
  robin = await apiAs(ROBIN);
  kai = await apiAs(KAI);
  dept.name = `Design ${run}`;
  dept.id = (
    await post<{ id: string }>(admin, "/api/v1/units", {
      kind: "department",
      name: dept.name,
      parentId: null,
    })
  ).id;
  teamId = (
    await post<{ id: string }>(admin, "/api/v1/units", {
      kind: "team",
      name: `Brand ${run}`,
      parentId: dept.id,
    })
  ).id;
  await post(admin, `/api/v1/units/${teamId}/members`, { userId: robinId, role: "member" });

  root = mkdtempSync(join(tmpdir(), "ocw-e2e-share-personal-"));
  ordinary.name = `notes-${run}`;
  laptop = await startFakeDevice(sam, {
    name: `Sam laptop ${run}`,
    projectName: ordinary.name,
    host: "desktop",
    projectsRoot: root,
  });
  ordinary.id = laptop.projectId;
  personal.name = `Garden app ${run}`;
  await expect
    .poll(
      async () =>
        (
          await sam.post("/api/v1/work-projects/creations", {
            data: {
              name: personal.name,
              parentId: null,
              deviceId: laptop.deviceId,
              source: { kind: "empty" },
            },
          })
        ).status(),
      { timeout: 30_000, message: "Sam's laptop creates the personal project" },
    )
    .toBe(202);
  await expect
    .poll(
      async () => {
        const { personalRepos } = (await (await sam.get("/api/v1/work-projects")).json()) as {
          personalRepos: Array<{ projectId: string; name: string }>;
        };
        personal.id = personalRepos.find((r) => r.name === personal.name)?.projectId ?? "";
        return personal.id !== "";
      },
      { timeout: 30_000, message: "the personal project is listed" },
    )
    .toBe(true);
});

test.afterAll(async () => {
  for (const id of sessions) await sam.post(`/api/v1/work-sessions/${id}/archive`, { data: {} });
  await laptop?.stop();
  for (const id of [teamId, dept.id]) if (id) await admin.delete(`/api/v1/units/${id}`);
  rmSync(root, { recursive: true, force: true });
  for (const api of [admin, sam, robin, kai]) await api?.dispose();
});

/** The sidebar; on a phone it lives in the navigation drawer. */
async function openSidebar(page: Page): Promise<Locator> {
  const list = page.getByTestId("session-list");
  if (mobile && !(await list.isVisible())) await page.getByTestId("mobile-nav-trigger").click();
  await expect(list).toBeVisible({ timeout });
  await unfoldWorkZone(page);
  return list;
}

const rowIn = (list: Locator, id: string) => list.getByTestId(`repo-row-${id}`);
const dialogOf = (page: Page) => page.getByTestId("share-folder-dialog");

async function shareWith(page: Page, principal: { id: string; search: string }) {
  const dialog = dialogOf(page);
  await dialog.getByTestId("add-grant-search").fill(principal.search);
  await dialog.locator(`[data-testid="grant-option"][data-principal-id="${principal.id}"]`).click();
  await expect(dialog.locator(`[data-testid="grant-row"][data-principal-id="${principal.id}"]`)).toBeVisible({
    timeout,
  });
}

test("the people a personal project reaches: a team inside the department, and a person by name", async () => {
  const grant = (id: string, kind: "unit" | "user", principal: string) =>
    sam.put(`/api/v1/projects/${id}/grants/${kind}/${principal}`, { data: { maxMode: "default" } });
  const unshare = (id: string, kind: "unit" | "user", principal: string) =>
    sam.delete(`/api/v1/projects/${id}/grants/${kind}/${principal}`);
  const listed = async (api: APIRequestContext) =>
    (
      (await (await api.get("/api/v1/work-projects")).json()) as {
        personalRepos: Array<{ projectId: string }>;
      }
    ).personalRepos.map((r) => r.projectId);

  for (const folder of [personal, ordinary]) {
    expect((await grant(folder.id, "unit", dept.id)).status()).toBe(200);
    expect(await listed(robin)).toContain(folder.id);
    expect(await listed(kai)).not.toContain(folder.id);
    expect((await grant(folder.id, "user", kaiId)).status()).toBe(200);
    expect(await listed(kai)).toContain(folder.id);
    expect((await unshare(folder.id, "unit", dept.id)).status()).toBe(200);
    expect((await unshare(folder.id, "user", kaiId)).status()).toBe(200);
    expect(await listed(robin)).not.toContain(folder.id);
    expect(await listed(kai)).not.toContain(folder.id);
  }
});

test("Sam shares it with a department from its row in the sidebar, and Robin works in it", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const theirs = await openAs(browser, ROBIN, info.project.name);
  const mine = await openAs(browser, SAM, info.project.name);
  try {
    // Robin has the Work Zone open already: the folder arrives by itself.
    await theirs.page.goto(`${BASE_URL}/work-zone`);
    const robinList = await openSidebar(theirs.page);
    await expect(rowIn(robinList, personal.id)).toHaveCount(0);

    const page = mine.page;
    await page.goto(`${BASE_URL}/work-zone`);
    const list = await openSidebar(page);
    const row = rowIn(list, personal.id);
    await expect(row).toBeVisible({ timeout });
    await expect(row.getByTestId("repo-shared")).toHaveCount(0);
    const dots = list.getByRole("button", { name: `Project actions for ${personal.name}`, exact: true });
    if (!mobile) await row.hover();
    await dots.click();
    const share = page.getByRole("menuitem", { name: "Share…" });
    await expect(share).toBeVisible();
    await expectNoSeriousA11y(page, '[role="menu"]');
    await shot(page, `share-personal-row-menu-${tag}`);
    await share.click();

    const dialog = dialogOf(page);
    await expect(dialog).toContainText(`Share ${personal.name}`, { timeout });
    await shareWith(page, { id: dept.id, search: dept.name });
    await expect(dialog.getByTestId("folder-start-switch")).toHaveAttribute("aria-checked", "false", {
      timeout,
    });
    if (mobile) await expectTouchTargets(page, dialog);
    await expectNoSidewaysScroll(page);
    await shot(page, `share-personal-dialog-${tag}`);
    await dialog.getByTestId("folder-start-switch").click();
    await expect(dialog.getByTestId("folder-start-switch")).toHaveAttribute("aria-checked", "true", {
      timeout,
    });
    await expect(dialog.getByTestId("folder-start-switch")).toBeEnabled();
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(dialog).toBeHidden();

    await expect(rowIn(await openSidebar(page), personal.id)).toContainText("Shared with 1", { timeout });
    await shot(page, `share-personal-row-shared-${tag}`);

    // ---- Robin: under Personal, with whose it is, and why Robin cannot share it on
    await openSidebar(theirs.page);
    const robinRow = rowIn(robinList, personal.id);
    await expect(robinRow).toContainText(`Shared by ${SAM.name}`, { timeout });
    if (!mobile) await robinRow.hover();
    await robinList
      .getByRole("button", { name: `Project actions for ${personal.name}`, exact: true })
      .click();
    await expect(theirs.page.getByRole("menuitem", { name: "Share…" })).toHaveCount(0);
    await expect(theirs.page.getByTestId("repo-share-reason")).toContainText(`Only ${SAM.name} can share it`);
    await shot(theirs.page, `share-personal-robin-${tag}`);
    await theirs.page.keyboard.press("Escape");
    await openNewSession(theirs.page);
    await pickFolder(theirs.page, personal.name);
    await pickAgentModel(theirs.page, "claude-code");
    await typeFirstPrompt(theirs.page, "Plan the watering schedule");
    sessions.push(await startSession(theirs.page));
    await expect(theirs.page.getByTestId("assistant-message").first()).toBeVisible({ timeout: 30_000 });
  } finally {
    await theirs.context.close();
    await mine.context.close();
  }
});

test("Sam shares an ordinary folder with one person by keyboard, or with a right-click", async ({
  browser,
}, info) => {
  test.skip(mobile, "a phone has neither; its button is in the test above");
  const { context, page } = await openAs(browser, SAM, info.project.name);
  try {
    await page.goto(`${BASE_URL}/work-zone`);
    const list = await openSidebar(page);
    const dots = list.getByRole("button", { name: `Project actions for ${ordinary.name}`, exact: true });
    await dots.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem", { name: "Share…" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialogOf(page)).toContainText(`Share ${ordinary.name}`, { timeout });
    await shareWith(page, { id: kaiId, search: KAI.name });
    await page.keyboard.press("Escape");
    await expect(dialogOf(page)).toBeHidden();
    const row = rowIn(list, ordinary.id);
    await expect(row).toContainText("Shared with 1", { timeout });
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Share…" }).click();
    await expect(dialogOf(page)).toContainText(KAI.name, { timeout });
  } finally {
    await context.close();
  }
});

test("the Share panel of one of its sessions leads to sharing the project", async ({ browser }, info) => {
  test.setTimeout(60_000);
  const s = await post<{ id: string }>(sam, "/api/v1/work-sessions", {
    projectId: personal.id,
    runtime: "claude-code",
    permissionMode: "plan",
    title: `Beds ${tag}`,
  });
  sessions.push(s.id);
  const { context, page } = await openAs(browser, SAM, info.project.name);
  try {
    await page.goto(`${BASE_URL}/work-zone/${s.id}`);
    await expect(page.getByTestId("session-title").first()).toBeVisible({ timeout });
    const chip = page.getByTestId("visibility-chip");
    if (mobile) await page.getByRole("button", { name: "Session actions", exact: true }).click();
    await chip.click();
    const panel = page.getByTestId("visibility-panel");
    await expect(panel.getByTestId("visibility-option-teams")).toContainText(
      "Share the project to add a team",
      {
        timeout,
      },
    );
    await expectNoSeriousA11y(page, '[data-testid="visibility-panel"]');
    await shot(page, `share-personal-session-panel-${tag}`);
    await panel.getByRole("button", { name: `Share ${personal.name}…` }).click();
    await expect(dialogOf(page)).toContainText(`Share ${personal.name}`, { timeout });
    await expect(panel).toBeHidden();
    await expect(dialogOf(page).getByTestId("add-grant-search")).toBeVisible();
    // The closing panel leaves the focus in the dialog, not behind it.
    await expect(dialogOf(page).locator(":focus")).toHaveCount(1);
  } finally {
    await context.close();
  }
});
