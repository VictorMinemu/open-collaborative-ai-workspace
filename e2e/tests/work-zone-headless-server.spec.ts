import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type APIRequestContext, type Browser, expect, type Page } from "@playwright/test";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { type HeadlessDevice, type HeadlessServer, startHeadlessServer } from "../support/headless-server";
import { test } from "../support/keys-test";
import {
  closeSurface,
  newSessionChip,
  openNewSession,
  openSurface,
  pickAgentModel,
  pickFolder,
  startSession,
  typeFirstPrompt,
} from "../support/new-session";
import { followPairingLink } from "../support/pairing";
import { releaseFixtureCheckout } from "../support/work-zone-device";
import { opensOnAskFirst, restoreStartMode } from "../support/work-zone-preferences";
import {
  authorizeProjectLaunch,
  createTeamProject,
  linkRepo,
  removeTeamProject,
  shareDevice,
  type TeamProject,
} from "../support/work-zone-projects";
import { ADMIN, API_URL } from "./env";

/**
 * Phase 07.12 end-to-end tracer (PD-02, HSR-01, HSR-02, HSR-03, HSR-05, HSR-06): everything an owner does to turn a
 * machine into a shared Work Zone server, on the real API and web with the bundle the API serves. A scratch HOME runs
 * the workspace's own `install.sh` (`curl … | sh`, a fake npm links the workspace's Claude Agent SDK), then
 * `ocw-runtime setup --yes --service none` prints a link the owner approves in Settings › Devices, and the installed
 * daemon (no desktop app, no checkout sources) comes online with its repository. The owner shares the device with Sam
 * and links the repository to a team project Sam belongs to; Sam runs a session through each (New session through
 * `support/new-session.ts`, 07.22). The doctor's JSON and `remove-project` close the run; with the device's only folder
 * gone, a member who may create is offered "Create your first project", never a console command, which stays in
 * Settings › Devices for admins (07.22 D-12). PD-19: scratch HOME and PATH, fake npm, fake runtime, updates off, no
 * service.
 */

// Keep the single-use approval screen and terminal review out of saved artifacts.
test.use({ trace: "off", screenshot: "off", video: "off" });
test.describe.configure({ mode: "serial" });

const REPO_ROOT = join(import.meta.dirname, "..", "..");
let deviceName: string;
let projectName: string;
let teamName: string;
/** A standard member of the team project's department (D-01, D-02): may create there, has no folder of her own. */
const HANA: Actor = {
  name: "Hana Headless",
  email: "hana-headless@ocw.test",
  password: "hana-e2e-password-123",
};
/** `DOCTOR_CHECK_IDS` of apps/local-runtime/src/doctor.ts (the order `--json` readers rely on). */
const DOCTOR_CHECK_IDS = [
  "node",
  "runtime",
  "pairing",
  "server",
  "daemon",
  "service",
  "claude-code",
  "codex",
  "runtimes",
  "browser",
  "git",
  "projects",
  "project-creation",
  "updates",
  "service-env",
];

interface DoctorJson {
  account: string;
  device: string | null;
  checks: Array<{ id: string; status: "ok" | "warn" | "fail"; summary: string; fix: string | null }>;
  link: string | null;
  counts: { ok: number; warn: number; fail: number };
  checkedAt: string;
}

let adminApi: APIRequestContext;
let samId = "";
let server: HeadlessServer | null = null;
let device: HeadlessDevice | null = null;
let team: TeamProject | null = null;
const sessionIds: string[] = [];

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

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

/**
 * Sam fills the open New session dialog (Claude Code, Ask first: the cap of a default share), starts the session,
 * allows the one write the fake runtime asks for and waits for its answer; returns the session id.
 */
async function runSamsSession(page: Page, prompt: string): Promise<string> {
  await pickAgentModel(page, "claude-code");
  await expect(newSessionChip(page, "mode")).toContainText("Ask first");
  await typeFirstPrompt(page, prompt);
  const sessionId = await startSession(page);
  sessionIds.push(sessionId);
  await expect(page.getByTestId("assistant-message").first()).toContainText("I'll start by reading", {
    timeout: 30_000,
  });
  const banner = page.getByTestId("approval-banner");
  await expect(banner).toBeVisible({ timeout: 30_000 });
  await expect(banner).toContainText("notes/ocw-change-1.md");
  await banner.getByTestId("approve-once").click();
  await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout: 30_000 });
  await expect(page.getByTestId("assistant-message").last()).toContainText("Done. I created");
  return sessionId;
}

async function asSam(browser: Browser) {
  return openAs(browser, SAM, test.info().project.name);
}

test.beforeAll(async ({ privateOutput }) => {
  void privateOutput;
  const tag = test.info().project.name === "mobile" ? "390" : "1440";
  deviceName = `E2E headless ${tag}`;
  projectName = `headless-repo-${tag}`;
  teamName = `Headless team project ${tag}`;
  test.setTimeout(180_000);
  // The API serves apps/local-runtime/dist (PD-05) and caches a verified load until it restarts: build it before
  // anything asks for it, as an owner's workspace image does.
  execFileSync(process.execPath, ["apps/local-runtime/scripts/build-bundle.mjs"], {
    cwd: REPO_ROOT,
    stdio: "pipe",
  });
  adminApi = await apiAs(ADMIN);
  samId = await ensureMember(adminApi, SAM, "developer");
  // Sam's sessions here start from the dialog on Ask first (07.13.1.1.3: it follows his last mode otherwise).
  const samApi = await apiAs(SAM);
  await opensOnAskFirst(samApi);
  await samApi.dispose();
});

test.afterAll(async ({ privateOutput }) => {
  void privateOutput;
  if (!adminApi) return;
  for (const id of sessionIds) {
    await adminApi.post(`/api/v1/work-sessions/${id}/archive`, { data: {} }).catch(() => undefined);
  }
  if (team) await removeTeamProject(adminApi, team).catch(() => undefined);
  await server?.stop();
  // Sam's start mode goes back to the shipped defaults for every later spec (review IN-02).
  const samApi = await apiAs(SAM);
  await restoreStartMode(samApi).catch(() => undefined);
  await samApi.dispose();
  await adminApi.dispose();
});

test("install.sh from the workspace, setup --yes --service none, approval in the web, the bundled daemon online", async ({
  page,
}) => {
  test.setTimeout(240_000);
  server = await startHeadlessServer(adminApi, {
    name: deviceName,
    projectName: projectName,
    apiUrl: API_URL,
  });

  // ---- the install: the bundle the API serves, verified, with the SDK beside it from the (fake) npm
  const versionRes = await adminApi.get("/api/v1/runtime/version");
  expect(versionRes.ok(), "GET /api/v1/runtime/version").toBe(true);
  const version = (await versionRes.json()) as { version: string; sha256: string };
  expect(server.installOutput).toContain(
    `Installed ocw-runtime ${version.version} (${version.sha256.slice(0, 12)}).`,
  );
  expect(existsSync(server.shim), "~/.local/bin/ocw-runtime").toBe(true);
  const installed = readFileSync(join(server.ocwHome, "runtime", "current", "ocw-runtime.mjs"));
  expect(sha256(installed)).toBe(version.sha256);
  const record = JSON.parse(readFileSync(join(server.ocwHome, "runtime", "install.json"), "utf8")) as Record<
    string,
    string
  >;
  expect(Object.keys(record).sort()).toEqual(["installedAt", "nodePath", "serverUrl", "sha256", "version"]);
  expect(record).toMatchObject({ serverUrl: API_URL, version: version.version, sha256: version.sha256 });
  const npmCalls = server.npmCalls();
  expect(npmCalls).toHaveLength(1);
  // `npm ci` from the lockfile install.sh wrote (the whole tree pinned with integrity, review ME-03).
  expect(npmCalls[0]?.slice(0, 2)).toEqual(["ci", "--prefix"]);
  expect(npmCalls[0]).toEqual(expect.arrayContaining(["--omit=optional", "--ignore-scripts"]));
  const lock = JSON.parse(
    readFileSync(join(server.ocwHome, "runtime", "current", "npm-shrinkwrap.json"), "utf8"),
  ) as { packages: Record<string, { version?: string; integrity?: string }> };
  expect(lock.packages["node_modules/@anthropic-ai/claude-agent-sdk"]?.integrity).toMatch(/^sha512-/);

  // ---- setup prints the link; the owner approves it in Settings › Devices
  const prompt = await server.pairing;
  expect(prompt.url === `${BASE_URL}/settings/devices?pair=${prompt.code}`).toBe(true);
  await signIn(page);
  await followPairingLink(page, prompt.url);
  const review = page.getByTestId("pair-approve-dialog");
  await expect(review.getByTestId("pair-key-review")).toBeVisible({ timeout: 15000 });
  expect((await review.getByTestId("pair-request-code").textContent()) === prompt.code).toBe(true);
  expect((await review.getByTestId("pair-candidate-key").textContent()) === prompt.checksum).toBe(true);
  await expect(review.getByTestId("pair-request-name")).toHaveValue(deviceName);
  await expect(review.getByTestId("pair-organization")).toContainText(ADMIN.orgName);
  await expect(review.getByTestId("pair-machine")).toContainText(deviceName);
  await expect.poll(() => page.url() === `${BASE_URL}/settings/devices`).toBe(true);
  await review.getByTestId("pair-approve").click();
  await expect(review.getByTestId("pair-approved")).toBeVisible();
  expect(await server.setupDone, server.setupOutput()).toBe(0);
  expect(server.setupOutput()).toBe("paired registered manual settings share complete");

  // Require a real disconnect and a second signed link before either collaborative session.
  const first = await server.start();
  device = await server.restart();
  expect(device.deviceId === first.deviceId && device.projectId === first.projectId).toBe(true);
  const list = await adminApi.get("/api/v1/devices");
  const { devices } = (await list.json()) as { devices: { name: string; id: string }[] };
  expect(devices.filter((d) => d.name === deviceName).length).toBe(1);
  expect(devices.some((d) => d.id === first.deviceId)).toBe(true);
  await page.goto("/settings/devices");
  const card = page.getByTestId("device-card").filter({ hasText: deviceName });
  await expect(card).toHaveAttribute("data-status", "online", { timeout: 15_000 });
});

test("the owner shares the device with Sam; Sam runs a session on it from the Work Zone", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  expect(device, "the headless device is online").not.toBeNull();
  if (!device) return;
  await shareDevice(adminApi, device.deviceId, samId);
  await authorizeProjectLaunch(adminApi, device, "claude-code", "default");
  const sam = await asSam(browser);
  try {
    await openNewSession(sam.page);
    await pickFolder(sam.page, projectName);
    const id = await runSamsSession(sam.page, "Add a short CONTRIBUTING guide for new teammates");
    const requester = await apiAs(SAM);
    try {
      await releaseFixtureCheckout(requester, id, device.deviceId);
    } finally {
      await requester.dispose();
    }
  } finally {
    await sam.context.close();
  }
});

test("a team project with the device's repository: Sam starts a session from the project", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  expect(device, "the headless device is online").not.toBeNull();
  if (!device) return;
  team = await createTeamProject(adminApi, { name: teamName, members: [{ userId: samId }] });
  await linkRepo(adminApi, team.unitId, device.projectId);
  const sam = await asSam(browser);
  const samApi = await apiAs(SAM);
  try {
    await sam.page.goto(`${BASE_URL}/work-zone/projects/${team.unitId}`);
    const project = sam.page.getByTestId("project-page");
    await expect(project.getByRole("heading", { level: 1 })).toHaveText(teamName, { timeout: 30_000 });
    // An empty Sessions tab also offers New session. Exercise the named project's header action.
    const header = project.locator("header").filter({
      has: sam.page.getByRole("heading", { name: teamName, level: 1, exact: true }),
    });
    const start = header.getByTestId("project-new-session");
    await expect(start).toHaveAccessibleName("New session");
    await expect(start).toBeEnabled();
    await start.click();
    const dialog = sam.page.getByTestId("new-session-dialog");
    await expect(dialog).toBeVisible();
    // The project's one folder is chosen: the chip names the project, its surface marks the device's folder.
    await expect(newSessionChip(sam.page, "folder")).toContainText(teamName, { timeout: 15_000 });
    const folders = await openSurface(sam.page, "folder");
    await expect(folders.locator('[data-testid="project-option"][aria-selected="true"]')).toContainText(
      projectName,
    );
    await closeSurface(sam.page, "folder");
    const sessionId = await runSamsSession(sam.page, "Write release notes for the team");
    const res = await samApi.get(`/api/v1/work-sessions/${sessionId}`);
    expect(res.ok(), "Sam reads the session").toBe(true);
    const body = (await res.json()) as { session: { teamProject?: { id: string } | null } };
    expect(body.session.teamProject?.id).toBe(team.unitId);
  } finally {
    await samApi.dispose();
    await sam.context.close();
  }
});

test("doctor --json on the device: pairing, server and daemon ok, no service, nothing secret or absolute", async () => {
  expect(server, "the headless server is installed").not.toBeNull();
  if (!server) return;
  const r = await server.cli(["doctor", "--json"]);
  const report = JSON.parse(r.stdout) as DoctorJson;
  expect(report.checks.map((c) => c.id)).toEqual(DOCTOR_CHECK_IDS);
  const status = Object.fromEntries(report.checks.map((c) => [c.id, c.status]));
  expect(status).toMatchObject({
    runtime: "ok",
    pairing: "ok",
    server: "ok",
    daemon: "ok",
    service: "warn",
    // 07.13: the Work Zone browser is off by default (nobody ran `ocw-runtime browser on` here): ok, with the line
    // that turns it on.
    browser: "ok",
    projects: "ok",
  });
  expect(report.checks.find((c) => c.id === "browser")).toMatchObject({
    summary: "Browser: off on this device",
    fix: "To let Work Zone sessions use a browser here: `ocw-runtime browser on`",
  });
  // Exit 1 on any fail (the fake runtimes may count as signed out: `runtimes` is then a fail), else 0.
  expect(r.code).toBe(report.counts.fail > 0 ? 1 : 0);
  expect(report.device).toBeNull();
  expect(report.link).toBeNull();
  expect(existsSync(join(server.ocwHome, "device-token"))).toBe(false);
  expect(
    [
      deviceName,
      API_URL,
      BASE_URL,
      "ocwd_",
      "ocwb_",
      "Key checksum",
      "Direct link",
      server.home,
      server.root,
    ].some((value) => r.stdout.includes(value)),
  ).toBe(false);
  expect(report.checks.find((c) => c.id === "projects")?.summary).toContain(`${projectName} (~/`);
});

test("remove-project while the daemon runs: the API stops listing the repository", async () => {
  expect(server && device, "the headless device is online").toBeTruthy();
  if (!server || !device) return;
  const projectId = device.projectId;
  const r = await server.cli(["remove-project", projectName]);
  expect(r.code, r.stderr).toBe(0);
  expect(r.stdout).toContain(`Removed "${projectName}"`);
  await expect
    .poll(
      async () => {
        const projects = (await (await adminApi.get("/api/v1/projects")).json()) as {
          projects: Array<{ id: string; available: boolean }>;
        };
        return projects.projects.find((p) => p.id === projectId)?.available ?? false;
      },
      { timeout: 30_000, message: `${projectName} is removed` },
    )
    .toBe(false);
});

test("with no folder left, a member who may create is offered Create your first project, never the console command", async ({
  browser,
  page,
}) => {
  test.setTimeout(120_000);
  expect(device && team, "the headless device and the team project exist").toBeTruthy();
  if (!device || !team) return;
  // Hana (standard, D-02) belongs to the team project's department, so she may create there (D-01), and sees the
  // headless device, whose only folder `remove-project` just removed: a device, no folder.
  const hanaId = await ensureMember(adminApi, HANA, "standard");
  const joined = await adminApi.post(`/api/v1/units/${team.parentId}/members`, {
    data: { userId: hanaId, role: "member" },
  });
  expect(joined.ok() || joined.status() === 409, `add Hana: ${await joined.text()}`).toBe(true);
  await shareDevice(adminApi, device.deviceId, hanaId);
  const hana = await openAs(browser, HANA, test.info().project.name);
  try {
    await hana.page.goto(`${BASE_URL}/work-zone`);
    await expect(hana.page.getByText("Create your first project", { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    // D-12: no console command on a member's screen, and no New session without a folder to start on.
    await expect(hana.page.getByText(/ocw-runtime/)).toHaveCount(0);
    await expect(hana.page.getByTestId("new-session")).toHaveCount(0);
    await hana.page.getByTestId("create-first-project").click();
    await expect(hana.page.getByTestId("new-project-dialog")).toBeVisible();
  } finally {
    await hana.context.close();
  }

  // The console path stays documented for admins: Settings › Devices › Add a device › Server.
  await signIn(page);
  await page.goto("/settings/devices?add=server");
  const add = page.getByTestId("add-device-dialog");
  await expect(add.getByTestId("add-device-tab-server")).toHaveAttribute("aria-selected", "true");
  await expect(add.getByTestId("server-setup-command")).toContainText("ocw-runtime setup");
});
