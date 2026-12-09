import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, openAs } from "../support/actors";
import {
  captureReview,
  expectNoSidewaysScroll,
  expectTouchTargets,
  unnamedControls,
} from "../support/layout";
import {
  acceptInviteFresh,
  createProjectAs,
  removeProject,
  setupTeams,
  type TeamsWorld,
  teamsTag,
  unitMembers,
  waitCreationTarget,
} from "../support/teams";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { shareDevice } from "../support/work-zone-projects";
import { ADMIN } from "./env";

/**
 * Teams and project people end to end (Phase 07.22-27; D-03, D-13, D-14, D-15, D-20, P5; WZE-05, WZE-06) on the real
 * API and web, at 1440 (desktop) and 390 (mobile), light and dark. Each project has its own world (`setupTeams`):
 * "Sales <tag>" › "Marketing <tag>" led by Lea Park with Sia Gómez in it, "Support <tag>" with no lead, and Leo Ruiz and
 * Mia Chen in the organization only. Fictional names and emails only.
 * - Teams (D-13): Lea opens Teams from the navigation: "Your teams" holds Marketing, "All teams" Support with "No lead
 *   yet"; a member of an organization without teams reads the member's empty state (the units list is routed empty,
 *   screenshot-only state).
 * - Team page (D-03): Lea opens Marketing; its menu offers no Rename or Delete for the team itself; New sub-team creates
 *   "Content <tag>" inside it, listed under Sub-teams and opening `/teams/<child>`; Add people adds Leo and Mia in one
 *   action ("Add 2 people").
 * - Invite (D-14): Lea creates a Standard invite link for a fresh address; the invitee joins in their own browser and
 *   is then in Marketing's People.
 * - Read-only (P5): Sia's view of Marketing names Lea for adding and inviting people and has neither control.
 * - Project page (D-15, D-20): on a server shared with her, Sia creates "Portal <tag>" in Marketing (the creation API);
 *   as its creator she has Add people and Add team (one menu button on phones) and adds Leo; Lea, the team's lead, is
 *   the project's lead; Leo's Settings tab reads "Only Lea Park <tag> and admins change these settings."; Mia, not in
 *   the project, gets the no-access page, the same as for an id that does not exist, naming no person or project.
 * Every reviewed screen passes axe in both themes, names every control, never scrolls sideways and keeps 44 px targets
 * on phones; the review screenshots are `0722-*-<390|1440>`.
 */
test.describe.configure({ mode: "serial" });

let admin: APIRequestContext;
let siaApi: APIRequestContext;
let world: TeamsWorld;
let tag: "1440" | "390" = "1440";
let mobile = false;
let device: FakeDeviceHandle | null = null;
let projectsRoot = "";
let portalId = "";
const contexts: BrowserContext[] = [];

async function open(browser: Browser, user: Actor): Promise<Page> {
  const { context, page } = await openAs(browser, user, test.info().project.name);
  contexts.push(context);
  return page;
}

/**
 * The screen's invariants: axe (no serious or critical finding) on `root` in light and dark, every control named, no
 * sideways scroll, and 44 px targets on phones under each of `touch` (default: `root`).
 */
async function pageChecks(
  page: Page,
  root: string,
  name: string,
  touch: readonly (string | Locator)[] = [root],
): Promise<void> {
  await expectNoSeriousA11y(page, root);
  await page.emulateMedia({ colorScheme: "dark" });
  await expectNoSeriousA11y(page, root);
  await page.emulateMedia({ colorScheme: "light" });
  expect(await unnamedControls(page), `${name}: unnamed controls`).toEqual([]);
  await expectNoSidewaysScroll(page, name);
  for (const t of touch) await expectTouchTargets(page, t);
}

/** Opens a main navigation entry (through the drawer on phones). */
async function navigate(page: Page, id: string): Promise<void> {
  if (mobile) {
    await page.getByTestId("mobile-nav-trigger").click();
    const drawer = page.getByRole("dialog", { name: "Navigation" });
    await expect(drawer).toBeVisible();
    await drawer.getByTestId(`nav-${id}`).click();
    await expect(drawer).toBeHidden();
    return;
  }
  await page.getByTestId(`nav-${id}`).filter({ visible: true }).first().click();
}

/** Opens `/teams/<unitId>` and waits until its People list shows `person`. */
async function openTeam(page: Page, unitId: string, person: string): Promise<Locator> {
  await page.goto(`${BASE_URL}/teams/${unitId}`);
  const team = page.getByTestId("team-page");
  await expect(team).toHaveAttribute("data-unit-id", unitId, { timeout: 30_000 });
  await expect(team.getByTestId("unit-members")).toContainText(person, { timeout: 30_000 });
  return team;
}

/** Ticks `person` in an open Add people dialog after searching for `query`. */
async function choose(dialog: Locator, query: string, userId: string): Promise<void> {
  await dialog.getByTestId("add-people-search").fill(query);
  const row = dialog.locator(`[data-testid="add-person"][data-user-id="${userId}"]`);
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(row).toHaveAttribute("aria-checked", "true");
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const project = test.info().project.name;
  mobile = project === "mobile";
  tag = teamsTag(project);
  admin = await apiAs(ADMIN);
  world = await setupTeams(admin, tag);
  siaApi = await apiAs(world.sia);
});

test.afterAll(async () => {
  if (portalId) await removeProject(admin, portalId, world.marketingId).catch(() => undefined);
  await device?.stop();
  if (projectsRoot) rmSync(projectsRoot, { recursive: true, force: true });
  for (const c of contexts) await c.close().catch(() => undefined);
  for (const api of [siaApi, admin]) await api?.dispose();
});

test("a lead finds their team in Teams, creates a sub-team inside it and adds two people at once", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const { names, lea, leo, mia } = world;

  // ---- Teams from the navigation: Your teams (Marketing), All teams (Support, "No lead yet")
  const page = await open(browser, lea);
  await navigate(page, "teams");
  await expect(page).toHaveURL(/\/teams$/, { timeout: 30_000 });
  const teams = page.getByTestId("teams-page");
  await expect(teams).toBeVisible({ timeout: 30_000 });
  const mine = teams.getByTestId("team-group-mine");
  const all = teams.getByTestId("team-group-all");
  await expect(mine).toContainText("Your teams", { timeout: 30_000 });
  await expect(all).toContainText("All teams");
  const marketingRow = mine.locator(`[data-testid="team-row"][data-unit-id="${world.marketingId}"]`);
  await expect(marketingRow).toContainText(names.marketing);
  await expect(marketingRow).toContainText(lea.name);
  const supportRow = all.locator(`[data-testid="team-row"][data-unit-id="${world.supportId}"]`);
  await expect(supportRow).toContainText(names.support);
  await expect(supportRow).toContainText("No lead yet");
  await expect(mine.locator(`[data-unit-id="${world.supportId}"]`)).toHaveCount(0);
  await pageChecks(page, '[data-testid="teams-page"]', "teams");
  await captureReview(page, `0722-teams-${tag}`);

  // ---- A member of an organization without teams (screenshot-only state: the units list is routed empty)
  const siaPage = await open(browser, world.sia);
  const empty = (url: URL) => url.pathname === "/api/v1/units";
  await siaPage.route(empty, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ units: [], lastSeq: 0 }),
    }),
  );
  await siaPage.goto(`${BASE_URL}/teams`);
  const emptyTeams = siaPage.getByTestId("teams-page");
  await expect(emptyTeams).toContainText("No teams yet", { timeout: 30_000 });
  await expect(emptyTeams).toContainText("An admin sets up teams. Once you're added to one, it shows here.");
  await expect(emptyTeams.getByTestId("new-team")).toHaveCount(0);
  await pageChecks(siaPage, '[data-testid="teams-page"]', "teams empty");
  await captureReview(siaPage, `0722-teams-empty-${tag}`);
  await siaPage.unroute(empty);

  // ---- Lea opens Marketing: People with Add people, Sub-teams with New sub-team, Invite
  await marketingRow.click();
  const team = page.getByTestId("team-page");
  await expect(team).toHaveAttribute("data-unit-id", world.marketingId, { timeout: 30_000 });
  await expect(team.getByTestId("unit-members")).toContainText(world.sia.name, { timeout: 30_000 });
  await expect(team.getByTestId("add-people")).toBeVisible();
  await expect(team.getByTestId("new-sub-team")).toBeVisible();
  await expect(team.getByTestId("team-invite")).toBeVisible();
  await expect(team.getByTestId("team-org-settings")).toHaveCount(0);
  await pageChecks(page, '[data-testid="team-page"]', "team page");
  await captureReview(page, `0722-team-page-${tag}`);

  // ---- D-03: the lead creates inside the team, but never renames or deletes the team itself
  await team.getByTestId("unit-menu").click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /Add team/ })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /Rename/ })).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: /Move/ })).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: /Delete/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  // ---- New sub-team "Content <tag>": created inside Marketing, it opens its own team page
  await team.getByTestId("new-sub-team").click();
  const create = page.getByTestId("unit-dialog");
  await expect(create).toBeVisible();
  await create.locator("#unit-name").fill(names.content);
  await create.getByTestId("unit-dialog-submit").click();
  await expect(create).toBeHidden({ timeout: 30_000 });
  await expect(page).not.toHaveURL(new RegExp(`/teams/${world.marketingId}$`), { timeout: 30_000 });
  await expect(page).toHaveURL(/\/teams\/[0-9a-f-]{36}$/);
  const contentId = new URL(page.url()).pathname.split("/").pop() ?? "";
  await expect(page.getByTestId("team-page")).toHaveAttribute("data-unit-id", contentId, { timeout: 30_000 });
  await expect(page.getByTestId("team-page")).toContainText(names.content);
  const marketing = await openTeam(page, world.marketingId, world.sia.name);
  const child = marketing.getByTestId("team-sub-teams").locator(`[data-unit-id="${contentId}"]`);
  await expect(child).toContainText(names.content);
  await expect(child).toHaveAttribute("href", `/teams/${contentId}`);

  // ---- Add people: Leo and Mia in one action ("Add 2 people")
  await marketing.getByTestId("add-people").click();
  const dialog = page.getByTestId("add-people-dialog");
  await expect(dialog).toBeVisible();
  await choose(dialog, leo.name, leo.id);
  await choose(dialog, mia.name, mia.id);
  // Both chosen people stay chosen; a search matching both shows them side by side for the review.
  await dialog.getByTestId("add-people-search").fill(tag);
  await expect(dialog.locator('[data-testid="add-person"][aria-checked="true"]')).toHaveCount(2);
  const submit = dialog.getByTestId("add-people-submit");
  await expect(submit).toHaveText(/Add 2 people/);
  await expect(submit).toBeEnabled();
  await pageChecks(page, '[data-testid="add-people-dialog"]', "add people");
  await captureReview(page, `0722-add-people-${tag}`);
  await submit.click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
  const people = marketing.getByTestId("unit-members");
  await expect(people).toContainText(leo.name, { timeout: 30_000 });
  await expect(people).toContainText(mia.name);
  const ids = (await unitMembers(admin, world.marketingId)).map((m) => m.userId);
  expect(ids, "Leo and Mia are in Marketing").toEqual(expect.arrayContaining([leo.id, mia.id]));
});

test("an invite link brings someone new into the team, and a member is told whom to ask", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const { names, lea, sia } = world;
  const runId = `${tag}-${Date.now().toString(36)}`;
  const nora = {
    name: `Nora Quinn ${tag}`,
    email: `nora+${runId}@example.test`,
    password: "nora-teams-e2e-password-123",
  };

  // ---- Lea: Invite → email, Standard → Create invite link → the link to share
  const page = await open(browser, lea);
  const team = await openTeam(page, world.marketingId, sia.name);
  await team.getByTestId("team-invite").click();
  const dialog = page.getByTestId("invite-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(`Invite someone to ${names.marketing}`);
  await dialog.locator("#invite-email").fill(nora.email);
  await expect(dialog.getByTestId("invite-role")).toContainText("Standard");
  await dialog.getByRole("button", { name: "Create invite link" }).click();
  const callout = dialog.getByTestId("invite-link-callout");
  await expect(callout).toBeVisible({ timeout: 30_000 });
  await expect(callout).toContainText(nora.email);
  const link = await callout.getByTestId("invite-link").inputValue();
  expect(link, "an invitation link").toContain("/invite/");
  await pageChecks(page, '[data-testid="invite-dialog"]', "invite");
  await captureReview(page, `0722-invite-${tag}`);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // ---- The invitee joins in their own browser and is in Marketing (the invitation carried the team)
  contexts.push(await acceptInviteFresh(browser, link, nora, mobile));
  await expect
    .poll(
      async () => (await unitMembers(admin, world.marketingId)).some((m) => m.displayName === nora.name),
      {
        timeout: 30_000,
        message: "the invitee is a member of Marketing",
      },
    )
    .toBe(true);
  await page.reload();
  await expect(page.getByTestId("unit-members")).toContainText(nora.name, { timeout: 30_000 });

  // ---- P5: Sia (standard member) is told whom to ask, with no add or invite control
  const siaPage = await open(browser, sia);
  const readOnly = await openTeam(siaPage, world.marketingId, nora.name);
  const people = readOnly.getByTestId("unit-members");
  await expect(people).toContainText(`Ask ${lea.name} to add people.`);
  await expect(people).toContainText(`Ask ${lea.name} to invite someone new.`);
  await expect(readOnly.getByTestId("add-people")).toHaveCount(0);
  await expect(readOnly.getByTestId("team-invite")).toHaveCount(0);
  await expect(readOnly.getByTestId("new-sub-team")).toHaveCount(0);
  await expect(readOnly.getByTestId("unit-menu")).toHaveCount(0);
  await pageChecks(siaPage, '[data-testid="team-page"]', "team page read-only");
  await captureReview(siaPage, `0722-team-page-readonly-${tag}`);
});

test("a project's creator adds people and teams, others are told whom to ask, and outsiders learn nothing", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const { names, lea, sia, leo, mia } = world;

  // ---- A server with a projects folder, shared with Sia; Sia creates "Portal <tag>" in Marketing (D-07)
  projectsRoot = mkdtempSync(join(tmpdir(), "ocw-e2e-teams-projects-"));
  device = await startFakeDevice(admin, {
    name: `Teams server ${tag}`,
    projectName: `teams-scratch-${tag}`,
    host: "service",
    projectsRoot,
  });
  await shareDevice(admin, device.deviceId, sia.id);
  await waitCreationTarget(siaApi, device.deviceId);
  portalId = await createProjectAs(siaApi, {
    name: names.project,
    parentId: world.marketingId,
    deviceId: device.deviceId,
  });
  // The team's lead leads the project too (a standard creator joins it as a member, D-13).
  const asLead = await admin.post(`/api/v1/units/${portalId}/members`, {
    data: { userId: lea.id, role: "lead" },
  });
  expect(asLead.ok(), `Lea leads ${names.project}: ${asLead.status()}`).toBe(true);

  // ---- D-15: the creator has Add people and Add team (one 44 px menu button on phones)
  const page = await open(browser, sia);
  await page.goto(`${BASE_URL}/work-zone/projects/${portalId}`);
  const project = page.getByTestId("project-page");
  await expect(project).toBeVisible({ timeout: 30_000 });
  await expect(project).toContainText(names.project);
  if (mobile) {
    await expect(project.getByTestId("project-add-menu")).toBeVisible({ timeout: 30_000 });
    await expect(project.getByTestId("project-add-menu")).toHaveAccessibleName("Add people or teams");
  } else {
    await expect(project.getByTestId("project-add-people")).toBeVisible({ timeout: 30_000 });
    await expect(project.getByTestId("project-add-team")).toBeVisible();
  }
  await pageChecks(page, '[data-testid="project-page"]', "project actions");
  const openAddPeople = async () => {
    if (mobile) {
      await page.getByRole("menuitem", { name: "Add people" }).click();
    } else {
      await project.getByTestId("project-add-people").click();
    }
  };
  if (mobile) {
    await project.getByTestId("project-add-menu").click();
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem", { name: "Add people" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Add team" })).toBeVisible();
    await captureReview(page, `0722-project-actions-${tag}`);
  } else {
    await captureReview(page, `0722-project-actions-${tag}`);
  }

  // ---- Sia adds Leo to the project (the plan-18 dialog with the project sentence)
  await openAddPeople();
  const dialog = page.getByTestId("add-people-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(`They also see ${names.project}'s sessions.`);
  await choose(dialog, leo.name, leo.id);
  await expect(dialog.getByTestId("add-people-submit")).toHaveText(/Add 1 person/);
  await dialog.getByTestId("add-people-submit").click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
  await expect
    .poll(async () => (await unitMembers(admin, portalId)).some((m) => m.userId === leo.id), {
      timeout: 30_000,
      message: "Leo is in the project",
    })
    .toBe(true);

  // ---- P5: Leo, in the project but not its lead or creator, reads whom to ask by name
  const leoPage = await open(browser, leo);
  await leoPage.goto(`${BASE_URL}/work-zone/projects/${portalId}?tab=settings`);
  const leoProject = leoPage.getByTestId("project-page");
  await expect(leoProject).toHaveAttribute("data-tab", "settings", { timeout: 30_000 });
  await expect(leoProject.getByTestId("project-settings-readonly")).toHaveText(
    `Only ${lea.name} and admins change these settings.`,
    { timeout: 30_000 },
  );
  await expect(leoProject.getByTestId("project-add-people")).toHaveCount(0);
  await expect(leoProject.getByTestId("project-add-team")).toHaveCount(0);
  await expect(leoProject.getByTestId("project-add-menu")).toHaveCount(0);
  await pageChecks(leoPage, '[data-testid="project-page"]', "project read-only");
  await captureReview(leoPage, `0722-project-readonly-${tag}`);

  // ---- D-20 backstop: Mia (in Marketing, not in the project) gets the page an unknown id gets, naming nobody
  const miaApi = await apiAs(mia);
  const unknown = randomUUID();
  try {
    expect((await miaApi.get(`/api/v1/work-projects/${portalId}`)).status(), "the project, to Mia").toBe(404);
    expect((await miaApi.get(`/api/v1/work-projects/${unknown}`)).status(), "an unknown id, to Mia").toBe(
      404,
    );
  } finally {
    await miaApi.dispose();
  }
  const miaPage = await open(browser, mia);
  const noAccessText = async (id: string) => {
    await miaPage.goto(`${BASE_URL}/work-zone/projects/${id}`);
    const box = miaPage.getByTestId("project-no-access");
    await expect(box).toBeVisible({ timeout: 30_000 });
    await expect(box).toContainText("You're not in this project");
    return (await box.innerText()).trim();
  };
  const forProject = await noAccessText(portalId);
  const pageText = await miaPage.locator("body").innerText();
  for (const secret of [names.project, lea.name, sia.name]) {
    expect(pageText, `the no-access page does not name "${secret}"`).not.toContain(secret);
  }
  await pageChecks(miaPage, '[data-testid="project-no-access"]', "project no access");
  const forUnknown = await noAccessText(unknown);
  expect(forProject, "the no-access page reads the same as an unknown id's").toBe(forUnknown);
});
