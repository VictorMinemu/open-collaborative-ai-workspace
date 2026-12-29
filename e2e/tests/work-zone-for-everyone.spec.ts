import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import {
  CreateWorkSessionRequest,
  WorkAdmissionList,
  WorkPrompt,
  WorkSessionDetail,
  WorkSessionDraft,
} from "../../packages/contracts/src/work-session";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, openAs } from "../support/actors";
import { png } from "../support/files";
import { test } from "../support/keys-test";
import {
  captureReview,
  expectNoSidewaysScroll,
  expectTouchTargets,
  unnamedControls,
} from "../support/layout";
import {
  closeSurface,
  newSessionChip,
  newSessionDialog,
  openNewSession,
  openSurface,
  typeFirstPrompt,
} from "../support/new-session";
import { asSuperuser } from "../support/superuser";
import { grantSessionAction } from "../support/work-zone-actions";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import {
  archiveProject,
  captureApiJson,
  cloneHosts,
  commitAuthors,
  createProjectOnDevice,
  denyWorkZone,
  type Everyone,
  expectNoOldWords,
  expectNoPaths,
  folderParts,
  occupyFolder,
  projectUnit,
  removeEveryone,
  scanForOldWords,
  setCloneHosts,
  setDeviceProjectCreate,
  setupEveryone,
} from "../support/work-zone-everyone";
import { ADMIN } from "./env";

/**
 * Work Zone for everyone, end to end (Phase 07.22-26; D-01 … D-12, D-17, D-18, D-20; WZE-06 and the browser proof of
 * WZE-01 … WZE-04) on the real API, web and daemon (`startFakeDevice` in fake-runtime mode), at 1440 (desktop) and 390
 * (mobile), light and dark.
 * - Create (D-01, D-04, D-05, D-07, D-08): Sia, a STANDARD member of "Marketing <run>", opens Work Zone, sees "Create your
 *   first project" and creates "Spring campaign" for her own preselected team on the company server (a `service` daemon
 *   with a temp projects folder, shared with the organization). The dialog has exactly Name, Team and Where; the preview
 *   reads what will be made; a folder someone else left in the team folder makes the device add "-2", which the ready
 *   panel explains. On disk: `<root>/<team folder>/spring-campaign-2` with one commit by OCW. Her lead Lea gets the
 *   notice; the audit row carries ids only.
 * - First session (D-10, D-11, D-12, ADR-0045): "Start a session" opens New session on the new folder; Sia types the task,
 *   attaches two files and starts; the first turn shows both reached the device. The account problem line (a held pool
 *   preview) and the no-folder state (Noa, of "Design <run>", with no folder) are captured too.
 * - Keyboard (desktop): the declared tab orders, Enter / Shift+Enter, arrows inside surfaces and Escape order.
 * - Refusals and admin switches (D-02, D-06, D-17, D-18, D-20): Git URL errors (host not listed, sign-in details, an
 *   allowed site that does not resolve to a public address), the copying progress (a held creation), Settings › Devices
 *   (set up and on; a second computer not set up), creation switched off ("No computer can create projects right now."),
 *   Settings › Work Zone policy's allowed sites with an add error, Lea archiving the project, and a Work Zone module deny
 *   on the team.
 * Backstops on every screen: no absolute path, `~` or managed root in page text, names or captured API JSON; no retired
 * word on member screens; axe clean in both themes; no unnamed control; no sideways scroll; 44 px targets on phones.
 * Screenshots `0722-*-<390|1440>` (and `-dark`) through `captureReview`. Fictional names only; one run suffix per project
 * (desktop and mobile share one database in CI). Clone success is the daemon integration test's (D-18).
 */
test.describe.configure({ mode: "serial" });

/** A minimal one-page PDF (the server sniffs the %PDF magic); ADR-0045: it is copied into the session's folder. */
const PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);
const CHART = png(48, 32, (x, y) => [40 + x * 3, 90 + y * 4, 200]);
const PROJECT = "Spring campaign";
const SLUG = "spring-campaign";
const TASK = "Write the landing page for the spring campaign";

let admin: APIRequestContext;
let siaApi: APIRequestContext;
let everyone: Everyone | null = null;
let desktop: FakeDeviceHandle | null = null;
let desktopRoot = "";
let spare: FakeDeviceHandle | null = null;
let spareDir = "";
let mobile = false;
let tag: "1440" | "390" = "1440";
let teamFolder = "";
let projectId = "";
let savedHosts: string[] | null = null;
let workZoneDenied = false;
const fileRules: string[] = [];
const projectUnits: string[] = [];
const contexts: BrowserContext[] = [];
/** Sia's page and the API JSON it received (kept across the serial tests). */
let sia: { page: Page; captured: string[] } | null = null;

const E = () => {
  if (!everyone) throw new Error("setup did not run");
  return everyone;
};
const roots = () => [E().root, E().realRoot, E().server.ocwHome, desktopRoot, desktop?.ocwHome ?? ""];
const marketing = () => E().marketing.name;

async function open(browser: Browser, user: Actor): Promise<{ page: Page; captured: string[] }> {
  const { context, page } = await openAs(browser, user, test.info().project.name);
  contexts.push(context);
  return { page, captured: captureApiJson(page) };
}

/**
 * The screen's invariants: axe (no serious or critical finding) on `root` in light and dark, every control named, no
 * sideways scroll, 44 px targets on phones under `root`, and no path anywhere the browser got.
 */
async function pageChecks(
  page: Page,
  captured: readonly string[],
  root: string,
  name: string,
): Promise<void> {
  await expectNoSeriousA11y(page, root);
  await page.emulateMedia({ colorScheme: "dark" });
  await expectNoSeriousA11y(page, root);
  await page.emulateMedia({ colorScheme: "light" });
  expect.soft(await unnamedControls(page), `${name}: unnamed controls`).toEqual([]);
  await expectNoSidewaysScroll(page, name);
  await expectTouchTargets(page, root);
  await expectNoPaths(page, captured, roots(), name);
}

/** The main navigation's Work Zone entry count: the rail on desktop, the drawer on phones (closed again). */
async function workZoneNav(page: Page): Promise<number> {
  if (!mobile) {
    await expect(page.getByTestId("nav-chat").filter({ visible: true })).toBeVisible();
    return page.getByTestId("nav-work-zone").filter({ visible: true }).count();
  }
  await page.getByTestId("mobile-nav-trigger").click();
  await expect(page.getByTestId("nav-chat").filter({ visible: true })).toBeVisible();
  const n = await page.getByTestId("nav-work-zone").filter({ visible: true }).count();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("nav-chat").filter({ visible: true })).toHaveCount(0);
  return n;
}

/** The Work Zone sidebar's "+" (New session): a column on desktop, the navigation drawer on phones. */
async function sidebarNewSession(page: Page): Promise<void> {
  const plus = page.getByTestId("sidebar-new-session").filter({ visible: true });
  if (mobile && (await plus.count()) === 0) await page.getByTestId("mobile-nav-trigger").click();
  await plus.first().click();
}

/** The New project dialog opened from the Work Zone projects index. */
async function openNewProject(page: Page): Promise<Locator> {
  await page.goto(`${BASE_URL}/work-zone/projects`);
  await page.getByTestId("new-project").filter({ visible: true }).first().click();
  const dialog = page.getByTestId("new-project-dialog");
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByTestId("new-project-where").or(dialog.getByText("No computer can create")),
  ).toBeVisible({
    timeout: 15_000,
  });
  return dialog;
}

/** The visible preview sentence ("Creates «…» on …"), as screen readers get it once it settles. */
const previewOf = (dialog: Locator) => dialog.getByTestId("new-project-preview").locator(".sr-only");

/** The focused element: its test id, else its text. */
const focused = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    return el?.getAttribute("data-testid") ?? el?.innerText.trim() ?? "";
  });

/** The focused row of the surface `testId` (its `data-surface-item`, described by test id and text), or null. */
const surfaceItemFocused = (page: Page, testId: string) =>
  page.evaluate((id) => {
    const el = document.activeElement as HTMLElement | null;
    if (!el?.hasAttribute("data-surface-item") || !el.closest(`[data-testid="${id}"]`)) return null;
    return `${el.getAttribute("data-testid") ?? ""}:${el.getAttribute("data-value") ?? ""}:${el.innerText.trim()}`;
  }, testId);

test.beforeAll(async ({ privateOutput }) => {
  void privateOutput;
  test.setTimeout(240_000);
  const project = test.info().project.name;
  mobile = project === "mobile";
  tag = mobile ? "390" : "1440";
  const run = `${tag === "390" ? "m" : "d"}${Date.now().toString(36).slice(-5)}`;
  admin = await apiAs(ADMIN);
  everyone = await setupEveryone(admin, tag, run);
  siaApi = await apiAs(E().sia);
  for (const action of [G.FILES_VIEW, G.FILES_SHARE]) {
    fileRules.push(await grantSessionAction(admin, E().sia.id, action));
  }

  // The admin's own desktop computer with a projects folder: "My computer" in the admin's Where (D-05).
  desktopRoot = mkdtempSync(join(tmpdir(), "ocw-e2e-mine-"));
  desktop = await startFakeDevice(admin, {
    name: `Admin laptop ${run}`,
    projectName: `wze-mine-${run}`,
    host: "desktop",
    projectsRoot: desktopRoot,
    // Its git answers a patched release too, so both computers offer "Start from a Git URL" (see setupEveryone).
    env: { PATH: `${E().gitShim}:${process.env.PATH ?? ""}` },
  });

  // An earlier project of the team, archived (D-17: out of every member's lists), gives Marketing its team folder on the
  // server; a folder someone else then leaves there under the new project's name makes the device suffix it (D-04).
  const kickoff = await createProjectOnDevice(admin, {
    name: `Kickoff ${run}`,
    parentId: E().marketing.id,
    deviceId: E().server.deviceId,
  });
  if (kickoff.unitId) projectUnits.push(kickoff.unitId);
  teamFolder = folderParts(kickoff).team;
  await archiveProject(admin, kickoff.unitId ?? "");
  occupyFolder(E().realRoot, teamFolder, SLUG);
});

test.afterAll(async ({ privateOutput }) => {
  void privateOutput;
  test.setTimeout(120_000);
  if (workZoneDenied && everyone)
    await denyWorkZone(admin, everyone.marketing.id, false).catch(() => undefined);
  if (savedHosts) await setCloneHosts(admin, savedHosts).catch(() => undefined);
  if (everyone) await setDeviceProjectCreate(admin, everyone.server.deviceId, true).catch(() => undefined);
  for (const c of contexts) await c.close().catch(() => undefined);
  // The run's sessions are archived before its devices go: the server is shared with everyone, and sessions on a revoked
  // device stay visible to its former grantees as history (ADR-0030), so any member of a later spec would still see them.
  const runDevices = new Set(
    [everyone?.server.deviceId, desktop?.deviceId, spare?.deviceId].filter((id): id is string => !!id),
  );
  for (const api of [siaApi, admin]) {
    const res = await api?.get("/api/v1/work-sessions").catch(() => null);
    if (!res?.ok()) continue;
    const { sessions } = (await res.json()) as { sessions: Array<{ id: string; deviceId: string }> };
    for (const s of sessions.filter((x) => runDevices.has(x.deviceId))) {
      await api.post(`/api/v1/work-sessions/${s.id}/archive`, { data: {} }).catch(() => undefined);
    }
  }
  await spare?.stop().catch(() => undefined);
  await desktop?.stop().catch(() => undefined);
  if (spareDir) rmSync(spareDir, { recursive: true, force: true });
  if (desktopRoot) rmSync(desktopRoot, { recursive: true, force: true });
  for (const id of fileRules.splice(0)) {
    expect((await admin.delete(`/api/v1/permission-rules/${id}`)).status()).toBe(200);
  }
  await removeEveryone(admin, everyone, projectUnits).catch((err: unknown) => {
    console.log(`[work-zone-for-everyone] cleanup: ${String(err)}`);
  });
  for (const api of [siaApi, admin]) await api?.dispose();
});

test("a standard member creates a project for her team on the company server, without a console", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const e = E();
  // Lea is signed in before the creation: the notice arrives live on her `user:` stream (D-01).
  const lea = await open(browser, e.lea);
  sia = await open(browser, e.sia);
  const { page, captured } = sia;

  // ---- Work Zone is in a standard member's navigation (D-02); the home offers the first project (D-12)
  expect(await workZoneNav(page), "Work Zone is in Sia's navigation").toBe(1);
  await page.goto(`${BASE_URL}/work-zone`);
  await expect(page.getByText("Create your first project")).toBeVisible({ timeout: 30_000 });
  const createFirst = page.getByTestId("create-first-project");
  await expect(createFirst).toBeVisible();
  await expect(page.getByText(/ocw-runtime/)).toHaveCount(0);
  await expectNoOldWords(page, "work zone home");
  await pageChecks(page, captured, "main", "work zone home");
  await captureReview(page, `0722-work-zone-home-empty-${tag}`);

  // ---- New project: exactly Name, Team (her own, preselected) and Where (the server; no "My computer": she has none)
  await createFirst.click();
  const dialog = page.getByTestId("new-project-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Name")).toBeFocused();
  await expect(dialog.getByTestId("new-project-parent")).toContainText(marketing(), { timeout: 15_000 });
  await expect(dialog.getByTestId("new-project-parent")).toHaveAccessibleName("Team");
  const where = dialog.getByRole("radiogroup", { name: "Where" });
  await expect(where).toBeVisible({ timeout: 15_000 });
  await expect(dialog.getByRole("textbox")).toHaveCount(1);
  await expect(dialog.getByRole("combobox")).toHaveCount(1);
  await expect(dialog.getByRole("radiogroup")).toHaveCount(1);
  await expect(dialog.getByTestId("new-project-git-url")).toHaveCount(0);
  const rows = where.getByTestId("where-row");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(e.serverName);
  await expect(rows.first()).toContainText("Server · Online");
  await expect(rows.first()).toHaveAttribute("aria-checked", "true");
  await expect(where.getByText("Your computer")).toHaveCount(0);

  // ---- "Start from a Git URL" with an https address: the Name takes the repository's name, the preview says "Copies"
  await dialog.getByTestId("new-project-git-toggle").click();
  const url = dialog.getByTestId("new-project-git-url");
  await url.fill("https://github.com/acme/site");
  await url.press("Tab");
  await expect(dialog.getByLabel("Name")).toHaveValue("site");
  await expect(previewOf(dialog)).toHaveText(
    `Copies acme/site into «${marketing()} / site» on ${e.serverName}`,
  );
  await expect(dialog.getByText("Public repositories from github.com")).toBeVisible();
  await expectNoOldWords(page, "new project, git", '[data-testid="new-project-dialog"]', { git: true });
  await pageChecks(page, captured, '[data-testid="new-project-dialog"]', "new project, git");
  await captureReview(page, `0722-new-project-git-${tag}`);
  await dialog.getByTestId("new-project-git-toggle").click();
  await expect(dialog.getByTestId("new-project-git-url")).toHaveCount(0);

  // ---- the name and the live line of what will be made (D-05)
  await dialog.getByLabel("Name").fill(PROJECT);
  await expect(previewOf(dialog)).toHaveText(`Creates «${marketing()} / ${SLUG}» on ${e.serverName}`);
  await expectNoOldWords(page, "new project", '[data-testid="new-project-dialog"]');
  await pageChecks(page, captured, '[data-testid="new-project-dialog"]', "new project");
  await captureReview(page, `0722-new-project-${tag}`);

  // ---- Create: the ready panel names the folder the device used and why it is suffixed (D-04, D-07). Lea's notice is a
  // toast that lives a few seconds: it is watched for from the moment Create is pressed (D-01).
  const leaNotice = expect(
    lea.page
      .locator("[data-sonner-toast]")
      .filter({ hasText: `${e.sia.name} created ${PROJECT} in ${marketing()}` }),
  )
    .toBeVisible({ timeout: 90_000 })
    .then(
      () => null,
      (err: unknown) => err,
    );
  await dialog.getByTestId("new-project-submit").click();
  const created = dialog.getByTestId("new-project-created");
  await expect(created).toBeVisible({ timeout: 60_000 });
  await expect(created.getByRole("heading")).toHaveText(`${PROJECT} is ready`);
  await expect(created).toContainText(`«${marketing()} / ${SLUG}-2» on ${e.serverName}`);
  await expect(created).toContainText(`(The name was taken, so we used ${SLUG}-2.)`);
  await expect(created.getByTestId("new-project-start-session")).toBeFocused();
  await expectNoOldWords(page, "new project created", '[data-testid="new-project-dialog"]');
  await pageChecks(page, captured, '[data-testid="new-project-dialog"]', "new project created");
  await captureReview(page, `0722-new-project-created-${tag}`);

  // ---- on the server's disk: one git repository with one commit by the fixed OCW identity (D-06), next to the folder
  // someone else left there (never adopted)
  const folder = join(e.realRoot, teamFolder, `${SLUG}-2`);
  expect(commitAuthors(folder)).toEqual(["Tandem <ocw@localhost.invalid>"]);
  expect(existsSync(join(e.realRoot, teamFolder, SLUG, "KEEP.txt")), "the other folder is untouched").toBe(
    true,
  );
  expect(existsSync(join(e.realRoot, teamFolder, SLUG, ".git")), "the other folder is never adopted").toBe(
    false,
  );

  // ---- the team project exists, linked to its folder, and Sia's own project page lists it
  const unit = await projectUnit(admin, e.marketing.id, PROJECT);
  expect(unit, `${PROJECT} is a team project of ${marketing()}`).toBeTruthy();
  projectId = unit?.id ?? "";
  projectUnits.push(projectId);
  const tab = await page.context().newPage();
  const tabCaptured = captureApiJson(tab);
  await tab.goto(`${BASE_URL}/work-zone/projects/${projectId}?tab=settings`);
  const repos = tab.getByTestId("project-repos");
  await expect(repos).toContainText(PROJECT, { timeout: 30_000 });
  await expect(repos).toContainText(e.serverName);
  await expectNoOldWords(tab, "project page");
  await expectNoPaths(tab, tabCaptured, roots(), "project page");
  await tab.close();

  // ---- Lea, the team's lead, was told by name (D-01)
  expect(await leaNotice, "Lea sees the notice").toBeNull();

  // ---- the audit names ids and the source kind, never the folder or a path (D-08)
  const { rows: audits } = await asSuperuser<{ action: string; metadata: Record<string, unknown> }>(
    `select action, metadata from app.audit_events
      where (action = 'work_project.created' and resource_id = $1)
         or (action = 'work_project.creation_requested' and metadata->>'parentId' = $2 and actor_id = $3)
      order by occurred_at`,
    [projectId, e.marketing.id, e.sia.id],
  );
  const createdRow = audits.find((a) => a.action === "work_project.created");
  expect(createdRow?.metadata).toMatchObject({
    unitId: projectId,
    parentId: e.marketing.id,
    deviceId: e.server.deviceId,
    source: "empty",
  });
  expect(audits.some((a) => a.action === "work_project.creation_requested")).toBe(true);
  const auditText = JSON.stringify(audits);
  for (const needle of [e.root, e.realRoot, teamFolder, `${SLUG}-2`, "/Users/", "/home/", "~/"]) {
    expect(auditText, `the audit never carries ${needle}`).not.toContain(needle);
  }
});

async function requestServerStart(page: Page, submit: () => Promise<void>, prompt?: string) {
  const e = E();
  const dialog = newSessionDialog(page);
  const launch = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/v1/work-sessions",
  );
  await submit();
  const reply = await launch;
  expect(reply.status()).toBe(202);
  const submitted = CreateWorkSessionRequest.parse(reply.request().postDataJSON());
  expect(submitted.prompt).toBe(prompt);
  const draft = WorkSessionDraft.parse(await reply.json());
  expect(draft.state).toBe("pending");
  await expect(dialog.getByTestId("launch-request")).toContainText("Waiting for the device owner");
  await expect(page.getByTestId("session-view")).toHaveCount(0);

  // Sharing the company server makes it visible. Its owner approves only this start.
  const pending = await admin.get("/api/v1/work-admissions");
  expect(pending.status()).toBe(200);
  const { requests } = WorkAdmissionList.parse(await pending.json());
  const review = requests.find((request) => request.requestId === draft.requestId);
  if (!review) throw new Error("The server owner has no matching admission");
  expect(review).toMatchObject({
    deviceId: e.server.deviceId,
    requesterId: e.sia.id,
    projectId: submitted.projectId,
    runtime: submitted.runtime,
    permissionMode: "default",
    revision: draft.revision,
  });
  const accepted = await admin.post(`/api/v1/work-admissions/${review.requestId}/decision`, {
    data: { decision: "accept", expectedRevision: review.revision },
  });
  expect(accepted.status()).toBe(200);
  await expect(page).toHaveURL(`${BASE_URL}/work-zone/${draft.sessionId}`, { timeout: 15_000 });
  return draft;
}

test("the first session starts by typing, with two files, through four plain chips", async ({ browser }) => {
  test.setTimeout(240_000);
  const e = E();
  if (!sia) throw new Error("the first test did not run");
  const { page, captured } = sia;

  // ---- "Start a session" from the ready panel: New session on the new folder (D-10)
  await page.getByTestId("new-project-start-session").click();
  const dialog = newSessionDialog(page);
  await expect(dialog).toBeVisible();
  await expect(newSessionChip(page, "folder")).toContainText(PROJECT, { timeout: 15_000 });
  await expect(newSessionChip(page, "where")).toContainText(e.serverName);
  await expect(newSessionChip(page, "mode")).toContainText("Ask first");
  await expect(newSessionChip(page, "model")).toBeVisible();
  await expect(dialog.getByTestId("first-prompt")).toBeFocused();
  await typeFirstPrompt(page, TASK);
  await dialog.getByTestId("first-prompt-attach-file").setInputFiles([
    { name: "chart.png", mimeType: "image/png", buffer: CHART },
    { name: "brief.pdf", mimeType: "application/pdf", buffer: PDF },
  ]);
  await expect(dialog.getByTestId("attachment-item")).toHaveCount(2);
  await expect(dialog.getByTestId("new-session-visibility")).toBeVisible();
  await expect(dialog.getByTestId("new-session-account")).toHaveCount(0);
  // None of the retired words (Supervised, Isolated worktree, Reasoning effort, repository, Account: pool…) (D-11)
  expect(
    await scanForOldWords(page, '[data-testid="new-session-dialog"]'),
    "new session: no retired word",
  ).toEqual([]);
  await pageChecks(page, captured, '[data-testid="new-session-dialog"]', "new session");
  await captureReview(page, `0722-new-session-${tag}`);

  // ---- the Folder, Model and Permissions surfaces, in plain words (D-11)
  const folderSurface = await openSurface(page, "folder");
  // The device registers the folder under the project's name; its row names the computer it is on.
  await expect(folderSurface.getByTestId("folder-option")).toHaveCount(1);
  await expect(folderSurface.getByTestId("folder-option")).toContainText(PROJECT);
  await expect(folderSurface.getByTestId("folder-option")).toContainText(e.serverName);
  await expectNoOldWords(page, "folder surface", '[data-testid="surface-folder"]');
  await pageChecks(page, captured, '[data-testid="surface-folder"]', "folder surface");
  await captureReview(page, `0722-new-session-folder-${tag}`);
  await closeSurface(page, "folder");

  const modelSurface = await openSurface(page, "model");
  await expect(modelSurface.getByRole("group", { name: "Claude Code", exact: true })).toBeVisible();
  await expectNoOldWords(page, "model surface", '[data-testid="surface-model"]');
  await pageChecks(page, captured, '[data-testid="surface-model"]', "model surface");
  await captureReview(page, `0722-new-session-model-${tag}`);
  await closeSurface(page, "model");

  const modeSurface = await openSurface(page, "mode");
  for (const label of ["Ask first", "Edit without asking", "Plan only"]) {
    await expect(modeSurface.getByRole("option", { name: new RegExp(`^${label}`) })).toBeVisible();
  }
  const full = modeSurface.locator('[data-testid="mode-option"][data-value="fullAccess"]');
  await expect(full).toHaveAttribute("aria-disabled", "true");
  await expect(full).toContainText("Full access");
  await expectNoOldWords(page, "permissions surface", '[data-testid="surface-mode"]');
  await pageChecks(page, captured, '[data-testid="surface-mode"]', "permissions surface");
  await captureReview(page, `0722-new-session-mode-${tag}`);
  await closeSurface(page, "mode");

  // ---- Start: the first turn carries the prompt and both files reach the device (ADR-0045)
  const start = dialog.getByTestId("start-session");
  await expect(start).toBeEnabled({ timeout: 15_000 });
  const draft = await requestServerStart(page, () => start.click());
  // Admission opens the remote session. The requester reviews the local draft before sending files.
  const path = `/api/v1/work-sessions/${draft.sessionId}`;
  const before = await siaApi.get(path);
  expect(before.status()).toBe(200);
  expect(WorkSessionDetail.parse(await before.json()).prompts).toHaveLength(0);
  const composer = page.getByTestId("composer-form");
  await expect(composer.getByTestId("composer")).toHaveValue(TASK);
  await expect(composer.getByTestId("attachment-item")).toHaveCount(2);
  const send = composer.getByTestId("send-prompt");
  await expect(send).toBeEnabled({ timeout: 15_000 });
  const sent = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === `${path}/prompts`,
  );
  await send.click();
  const posted = await sent;
  expect(posted.status()).toBe(200);
  const created = WorkPrompt.parse(await posted.json());
  expect(created.workSessionId === draft.sessionId && created.authorUserId === e.sia.id).toBe(true);
  const detail = await siaApi.get(path);
  expect(detail.status()).toBe(200);
  const { session, prompts } = WorkSessionDetail.parse(await detail.json());
  expect(session.id === draft.sessionId && session.createdBy === e.sia.id).toBe(true);
  expect(prompts).toHaveLength(1);
  const [first] = prompts;
  expect(first?.id === created.id).toBe(true);
  expect(first?.authorUserId === e.sia.id && first.body === TASK).toBe(true);
  expect(first?.attachments).toHaveLength(2);
  expect(first?.status).not.toBe("cancelled");
  expect(first?.status).not.toBe("failed");
  await expect(page.getByTestId("session-view")).toBeVisible({ timeout: 15_000 });
  const bubble = page.getByTestId("prompt-bubble").filter({ hasText: TASK });
  await expect(bubble).toBeVisible({ timeout: 30_000 });
  await expect(bubble.getByTestId("attachment-image")).toHaveCount(1);
  await expect(bubble.getByTestId("file-card")).toContainText("brief.pdf");
  const banner = page.getByTestId("approval-banner");
  const answer = page.getByTestId("assistant-message").filter({ hasText: "Images: 1" });
  await expect(banner.or(answer).first()).toBeVisible({ timeout: 60_000 });
  if (await banner.isVisible()) await banner.getByTestId("approve-once").click();
  await expect(answer.last()).toContainText("Images: 1 (image/png)", { timeout: 60_000 });
  await expect(answer.last()).toContainText(`Files: OCW-Uploads/brief.pdf (${PDF.length} bytes)`);
  expect(
    existsSync(join(e.realRoot, teamFolder, `${SLUG}-2`, "OCW-Uploads", "brief.pdf")),
    "the PDF is in the new folder's working tree",
  ).toBe(true);
  await expectNoPaths(page, captured, roots(), "session page");

  // ---- the account line, only on a problem (D-11): a held pool preview says no shared account is free
  const resetsAt = new Date(Date.now() + 90 * 60_000).toISOString();
  await page.route("**/api/v1/account-pool/preview**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        "claude-code": { source: "none", resetsAt },
        codex: { source: "none", resetsAt: null },
      }),
    }),
  );
  try {
    await openNewSession(page);
    const account = newSessionDialog(page).getByTestId("new-session-account");
    await expect(account).toContainText(/No shared (Claude Code|Codex) account is free right now/);
    await expectNoOldWords(page, "new session, account", '[data-testid="new-session-dialog"]');
    await pageChecks(page, captured, '[data-testid="new-session-dialog"]', "new session, account");
    await captureReview(page, `0722-new-session-account-${tag}`);
    await page.keyboard.press("Escape");
    await expect(newSessionDialog(page)).toBeHidden();
  } finally {
    await page.unroute("**/api/v1/account-pool/preview**");
  }

  // ---- no folder yet (D-12): Noa, of Design, has a computer to use and no folder: New session offers the first project
  const noa = await open(browser, e.noa);
  await noa.page.goto(`${BASE_URL}/work-zone`);
  await expect(noa.page.getByTestId("create-first-project")).toBeVisible({ timeout: 30_000 });
  await sidebarNewSession(noa.page);
  const empty = newSessionDialog(noa.page).getByTestId("new-session-empty");
  await expect(empty).toBeVisible({ timeout: 15_000 });
  await expect(empty).toContainText("Create your first project");
  await expect(empty.getByTestId("new-session-create-project")).toBeVisible();
  await expect(newSessionDialog(noa.page).getByText(/ocw-runtime/)).toHaveCount(0);
  await expectNoOldWords(noa.page, "new session, no folder", '[data-testid="new-session-dialog"]');
  await pageChecks(noa.page, noa.captured, '[data-testid="new-session-dialog"]', "new session, no folder");
  await captureReview(noa.page, `0722-new-session-empty-${tag}`);
});

test("keyboard: both dialogs follow their tab order, Enter, arrows and Escape", async ({ browser }) => {
  test.skip(mobile, "the keyboard backstop runs on the desktop project");
  test.setTimeout(180_000);
  if (!sia) throw new Error("the first test did not run");
  const { page } = sia;

  // ---- New session: focus in the prompt, then attach → (dictate) → four chips → Visible to → Cancel → Start
  await openNewSession(page);
  const dialog = newSessionDialog(page);
  const prompt = dialog.getByTestId("first-prompt");
  await expect(prompt).toBeFocused();
  const dictate = (await dialog.getByTestId("first-prompt-dictate").filter({ visible: true }).count()) > 0;
  const order = [
    "first-prompt-attach",
    ...(dictate ? ["first-prompt-dictate"] : []),
    "chip-folder",
    "chip-where",
    "chip-mode",
    "chip-model",
    "new-session-visibility-change",
    "Cancel",
    "start-session",
  ];
  const walked: string[] = [];
  for (let i = 0; i < order.length; i++) {
    await page.keyboard.press("Tab");
    walked.push(await focused(page));
  }
  expect(walked, "New session tab order").toEqual(order);

  // Shift+Enter breaks the line; Enter would start (checked last)
  await prompt.focus();
  await page.keyboard.type("Line one");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("Line two");
  await expect(prompt).toHaveValue("Line one\nLine two");

  // Permissions: Enter opens; arrows only move focus (Full access is never chosen by arrowing); Escape closes the
  // surface first, back on its chip, then the dialog
  await newSessionChip(page, "mode").focus();
  await page.keyboard.press("Enter");
  const modes = page.getByTestId("surface-mode");
  await expect(modes).toBeVisible();
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowDown");
  expect(await surfaceItemFocused(page, "surface-mode"), "arrows move focus in Permissions").not.toBeNull();
  await expect(modes.locator('[data-testid="mode-option"][data-value="fullAccess"]')).toHaveAttribute(
    "aria-selected",
    "false",
  );
  await expect(modes.locator('[data-testid="mode-option"][data-value="default"]')).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.keyboard.press("Escape");
  await expect(modes).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(newSessionChip(page, "mode")).toBeFocused();
  await expect(newSessionChip(page, "mode")).toContainText("Ask first");

  // Model: Enter on the chip opens it; arrows move between its rows; Escape closes it
  await newSessionChip(page, "model").focus();
  await page.keyboard.press("Enter");
  const models = page.getByTestId("surface-model");
  await expect(models).toBeVisible();
  // The device's model list loads after the surface opens; arrows move between rows once there are rows.
  await expect(models.getByTestId("model-option").first()).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press("ArrowDown");
  const first = await surfaceItemFocused(page, "surface-model");
  await page.keyboard.press("ArrowDown");
  const second = await surfaceItemFocused(page, "surface-model");
  expect(first, "arrows focus the Model surface's rows").not.toBeNull();
  expect(second, "ArrowDown moves to the next row").not.toBe(first);
  await page.keyboard.press("Escape");
  await expect(models).toBeHidden();
  await expect(newSessionChip(page, "model")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // Enter in the prompt starts the session
  await openNewSession(page);
  const body = "Keyboard start";
  await expect(prompt).toBeFocused();
  await page.keyboard.type(body);
  const draft = await requestServerStart(page, () => page.keyboard.press("Enter"), body);
  const started = await siaApi.get(`/api/v1/work-sessions/${draft.sessionId}`);
  expect(started.status()).toBe(200);
  const { prompts } = WorkSessionDetail.parse(await started.json());
  expect(prompts).toHaveLength(1);
  expect(prompts[0]?.body === body && prompts[0]?.authorUserId === E().sia.id).toBe(true);

  // ---- New project (the admin, who has a server and "My computer"): Name → Team → Where (one stop, arrows select) →
  // which folder → Start from a Git URL → Cancel → Create project; Enter in Name submits
  const a = await open(browser, ADMIN);
  const np = await openNewProject(a.page);
  const name = np.getByLabel("Name");
  await expect(name).toBeFocused();
  await a.page.keyboard.press("Enter");
  await expect(np.getByText("Enter a name")).toBeVisible();
  await expect(name).toBeFocused();
  await a.page.keyboard.press("Tab");
  expect(await focused(a.page)).toBe("new-project-parent");
  await a.page.keyboard.press("Tab");
  expect(await focused(a.page)).toBe("where-row");
  const before = await a.page.evaluate(() => document.activeElement?.getAttribute("data-device-id"));
  await a.page.keyboard.press("ArrowDown");
  expect(await focused(a.page)).toBe("where-row");
  const after = await a.page.evaluate(() => document.activeElement?.getAttribute("data-device-id"));
  expect(after, "ArrowDown moves to the next computer").not.toBe(before);
  await expect(np.locator(`[data-testid="where-row"][data-device-id="${after}"]`)).toHaveAttribute(
    "aria-checked",
    "true",
  );
  // On an own computer: a new folder or one that exists (ADR-0128), one stop.
  await a.page.keyboard.press("Tab");
  expect(await focused(a.page)).toBe("new-project-folder-new");
  await a.page.keyboard.press("Tab");
  expect(await focused(a.page)).toBe("new-project-git-toggle");
  await a.page.keyboard.press("Tab");
  expect(await focused(a.page)).toBe("Cancel");
  await a.page.keyboard.press("Tab");
  expect(await focused(a.page)).toBe("new-project-submit");
  await a.page.keyboard.press("Escape");
  await expect(np).toBeHidden();
});

test("clone refusals, admin switches, archive and the Work Zone off switch", async ({ browser }) => {
  test.setTimeout(300_000);
  const e = E();
  if (!sia) throw new Error("the first test did not run");
  const { page, captured } = sia;

  // ---- Git URL refusals in the browser: a site not on the list, sign-in details (client checks, D-06)
  let dialog = await openNewProject(page);
  await dialog.getByLabel("Name").fill("Site copy");
  await dialog.getByTestId("new-project-git-toggle").click();
  const url = dialog.getByTestId("new-project-git-url");
  await url.fill("https://example.org/a/b");
  await url.press("Tab");
  const urlError = dialog.locator("#project-git-url-error");
  await expect(urlError).toHaveText("example.org isn't on your organization's list of allowed sites.");
  await expect(url).toHaveAttribute("aria-invalid", "true");
  await expectNoOldWords(page, "new project, error", '[data-testid="new-project-dialog"]', { git: true });
  await pageChecks(page, captured, '[data-testid="new-project-dialog"]', "new project, error");
  await captureReview(page, `0722-new-project-error-${tag}`);
  await url.fill("https://u@github.com/a/b");
  await url.press("Tab");
  await expect(urlError).toHaveText(
    "Remove the sign-in details from the address. Only public repositories can be copied.",
  );
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // ---- an allowed site whose name does not resolve to a public address: the API refuses it (D-06, D-18)
  savedHosts = await cloneHosts(admin);
  const unresolvable = `ocw-unresolvable-${e.run}.test`;
  await setCloneHosts(admin, [...savedHosts, unresolvable]);
  dialog = await openNewProject(page);
  await dialog.getByLabel("Name").fill("Site copy");
  await dialog.getByTestId("new-project-git-toggle").click();
  await dialog.getByTestId("new-project-git-url").fill(`https://${unresolvable}/acme/site`);
  await dialog.getByTestId("new-project-submit").click();
  await expect(dialog.locator("#project-git-url-error")).toHaveText(
    "This address can't be reached from your organization's computers. Use a public repository.",
    { timeout: 30_000 },
  );
  await expect(dialog.getByLabel("Name")).toHaveValue("Site copy");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await setCloneHosts(admin, savedHosts);
  savedHosts = null;

  // ---- the copying progress (a screenshot-only state: the creation is held as cloning; nothing reaches a device)
  const now = Date.now();
  const held = {
    id: "00000000-0000-4000-8000-0000000c1001",
    state: "pending",
    phase: "cloning",
    name: "site",
    parentId: e.marketing.id,
    deviceId: e.server.deviceId,
    sourceKind: "clone",
    cloneHost: "github.com",
    error: null,
    unitId: null,
    folderId: null,
    folder: null,
    suffixed: false,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 15 * 60_000).toISOString(),
  };
  const json = { status: 202, contentType: "application/json", body: JSON.stringify(held) };
  await page.route("**/api/v1/work-projects/creations**", (route) =>
    route.request().method() === "POST" ? route.fulfill(json) : route.fulfill({ ...json, status: 200 }),
  );
  try {
    dialog = await openNewProject(page);
    await dialog.getByTestId("new-project-git-toggle").click();
    await dialog.getByTestId("new-project-git-url").fill("https://github.com/acme/site");
    await dialog.getByTestId("new-project-git-url").press("Tab");
    await dialog.getByTestId("new-project-submit").click();
    const progress = dialog.getByTestId("new-project-progress");
    await expect(progress).toContainText("Copying from github.com…", { timeout: 15_000 });
    await expect(progress).toContainText(/0:1\d/, { timeout: 20_000 });
    // The footer's Close (the copy goes on without the dialog), beside the dialog's own corner X.
    await expect(dialog.locator('[data-slot="button"]').filter({ hasText: /^Close$/u })).toBeVisible();
    await pageChecks(page, captured, '[data-testid="new-project-dialog"]', "new project, progress");
    await captureReview(page, `0722-new-project-progress-${tag}`);
  } finally {
    await page.unroute("**/api/v1/work-projects/creations**");
  }
  await page.goto(`${BASE_URL}/work-zone`);

  // ---- the admin's Where: the server and their own computer, each by name (D-05, ADR-0106)
  const a = await open(browser, ADMIN);
  dialog = await openNewProject(a.page);
  const labels = await dialog.getByTestId("where-row").allInnerTexts();
  expect(
    labels.findIndex((l) => l.includes(e.serverName)),
    "the server is listed",
  ).toBeGreaterThanOrEqual(0);
  expect(
    labels.findIndex((l) => l.includes("Your computer")),
    "the admin's own computer is listed by name",
  ).toBeGreaterThanOrEqual(0);
  await a.page.keyboard.press("Escape");

  // ---- Settings › Devices: "Members can create projects here", set up and on for the server; a second computer whose
  // projects folder is not usable reads "not set up" with the switch disabled (D-04)
  spareDir = mkdtempSync(join(tmpdir(), "ocw-e2e-spare-"));
  const notAFolder = join(spareDir, "not-a-folder");
  writeFileSync(notAFolder, "a file, not a folder\n");
  spare = await startFakeDevice(admin, {
    name: `Spare laptop ${e.run}`,
    projectName: `wze-spare-${e.run}`,
    host: "desktop",
    projectsRoot: notAFolder,
  });
  await a.page.goto(`${BASE_URL}/settings/devices`);
  const serverCard = a.page.getByTestId("device-card").filter({ hasText: e.serverName });
  const spareCard = a.page.getByTestId("device-card").filter({ hasText: `Spare laptop ${e.run}` });
  const serverFact = serverCard.getByTestId("device-projects");
  await expect(serverFact).toContainText("Members can create projects here", { timeout: 30_000 });
  await expect(serverFact).toContainText("Projects folder: set up");
  await expect(serverFact.getByTestId("device-projects-switch")).toHaveAttribute("aria-checked", "true");
  const spareFact = spareCard.getByTestId("device-projects");
  await expect(spareFact).toContainText("Projects folder: not set up", { timeout: 30_000 });
  await expect(spareFact.getByTestId("device-projects-switch")).toBeDisabled();
  await expect(spareFact).toContainText("Set up a projects folder first");
  await serverCard.scrollIntoViewIfNeeded();
  await pageChecks(a.page, a.captured, '[data-testid="device-list"]', "settings devices");
  await captureReview(a.page, `0722-devices-${tag}`);

  // ---- creation off on the server: the member's dialog says no computer can create; the admin's says why (D-20)
  await serverFact.getByTestId("device-projects-switch").click();
  await expect(serverFact.getByTestId("device-projects-switch")).toHaveAttribute("aria-checked", "false");
  dialog = await openNewProject(page);
  await expect(dialog.getByText("No computer can create projects right now.")).toBeVisible();
  await expect(dialog.getByText("Ask an admin to turn on project creation on a server.")).toBeVisible();
  await expect(dialog.getByTestId("new-project-submit")).toBeDisabled();
  await page.keyboard.press("Escape");
  await setDeviceProjectCreate(admin, desktop?.deviceId ?? "", false);
  try {
    dialog = await openNewProject(a.page);
    // Their own computers stay listed, each with why it can't (ADR-0106); the server is theirs too.
    const off = dialog.locator(`[data-testid="where-row"][data-device-id="${desktop?.deviceId}"]`);
    await expect(off).toContainText("Creating projects is turned off on it");
    await expect(off).toBeDisabled();
    await expect(dialog.getByTestId("where-row").filter({ hasText: e.serverName })).toBeDisabled();
    await expect(dialog.getByTestId("new-project-submit")).toBeDisabled();
    await pageChecks(a.page, a.captured, '[data-testid="new-project-dialog"]', "new project, none");
    await captureReview(a.page, `0722-new-project-none-${tag}`);
    await a.page.keyboard.press("Escape");
  } finally {
    await setDeviceProjectCreate(admin, desktop?.deviceId ?? "", true);
    await setDeviceProjectCreate(admin, e.server.deviceId, true);
  }

  // ---- Settings › Work Zone policy: the allowed sites, and a site with a path refused under the field (D-06)
  await a.page.goto(`${BASE_URL}/settings/work-zone-policy#clone-hosts`);
  const hostsCard = a.page.getByTestId("clone-hosts");
  await expect(hostsCard).toContainText("Allowed sites for Git copies", { timeout: 30_000 });
  await expect(hostsCard).toContainText("github.com");
  await hostsCard.getByTestId("clone-host-input").fill("github.com/acme");
  await hostsCard.getByTestId("clone-host-input").press("Enter");
  await expect(hostsCard).toContainText("Enter a site like git.example.com, without a path.");
  await hostsCard.scrollIntoViewIfNeeded();
  await pageChecks(a.page, a.captured, '[data-testid="clone-hosts"]', "clone hosts");
  await captureReview(a.page, `0722-clone-hosts-${tag}`);

  // ---- Lea archives the project from its Settings: it leaves Sia's lists and her New session folders (D-17)
  const lea = await open(browser, e.lea);
  await lea.page.goto(`${BASE_URL}/work-zone/projects/${projectId}?tab=settings`);
  await lea.page.getByTestId("project-archive").click();
  await expect(
    lea.page.locator("[data-sonner-toast]").filter({ hasText: `${PROJECT} archived` }),
  ).toBeVisible({
    timeout: 15_000,
  });
  await page.goto(`${BASE_URL}/work-zone/projects`);
  await expect(page.getByTestId("projects-index")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId(`project-row-${projectId}`)).toHaveCount(0);
  const folders = (await (await siaApi.get("/api/v1/projects")).json()) as {
    projects: Array<{ teamProject?: { id: string } | null; available: boolean }>;
  };
  expect(folders.projects.filter((p) => p.teamProject?.id === projectId)).toEqual([]);
  await page.goto(`${BASE_URL}/work-zone`);
  await expect(page.getByTestId("create-first-project")).toBeVisible({ timeout: 30_000 });

  // ---- Work Zone off for Marketing (a module deny, ADR-0024): Sia loses the entry and the route says so (D-02)
  workZoneDenied = true;
  await denyWorkZone(admin, e.marketing.id, true);
  try {
    await page.goto(`${BASE_URL}/chat`);
    await expect.poll(() => workZoneNav(page), { timeout: 15_000 }).toBe(0);
    await page.goto(`${BASE_URL}/work-zone`);
    const off = page.getByTestId("module-off");
    await expect(off).toBeVisible({ timeout: 15_000 });
    await expect(off).toHaveAttribute("data-module", "work_zone");
  } finally {
    await denyWorkZone(admin, e.marketing.id, false);
    workZoneDenied = false;
  }
  await expectNoPaths(page, captured, roots(), "member pages");
});
