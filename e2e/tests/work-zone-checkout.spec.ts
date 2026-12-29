import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Page,
  type Route,
  test,
} from "@playwright/test";
import { ProjectList } from "../../packages/contracts/src/device";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { WORK_PROMPT_LOCAL_DIR } from "../../packages/contracts/src/work-prompt-files";
import {
  WorkCheckoutDecision,
  WorkSession,
  WorkSessionDetail,
} from "../../packages/contracts/src/work-session";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, openAs, userIdOf } from "../support/actors";
import { expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import {
  newSessionDialog,
  openNewSession,
  pickAgentModel,
  pickFolder,
  pickMode,
  typeFirstPrompt,
} from "../support/new-session";
import { grantSessionAction } from "../support/work-zone-actions";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN } from "./env";

const sessions = "/api/v1/work-sessions";
const choice = '[data-testid="checkout-choice"]';
const separate = "Work in a separate copy";
const mode = "Edit without asking";
const body = "Check the uploaded brief and leave a note.";
const filename = "brief.pdf";
const brief = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);
const timeout = 30_000;

async function detail(api: APIRequestContext, id: string) {
  const res = await api.get(`${sessions}/${id}`);
  expect(res.status()).toBe(200);
  return WorkSessionDetail.parse(await res.json());
}

async function submit(page: Page, created: Set<string>) {
  const reply = page.waitForResponse(
    (res) => new URL(res.url()).pathname === sessions && res.request().method() === "POST",
  );
  await newSessionDialog(page).getByTestId("start-session").click();
  const res = await reply;
  expect(res.status()).toBe(200);
  const request = WorkSession.parse(await res.json());
  created.add(request.id);
  return request;
}

async function inspectChoice(page: Page, original: WorkSession, repo: string) {
  const panel = page.locator(choice);
  const copy = panel.getByRole("button", { name: separate, exact: true });
  await expect(copy).toBeEnabled({ timeout });
  await expect(panel).toHaveAccessibleName("This folder is in use");
  const html = await panel.innerHTML();
  for (const hidden of [original.id, original.title, repo]) expect(html.includes(hidden)).toBe(false);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
      .toBe(colorScheme === "dark");
    await expectNoSidewaysScroll(page, "checkout choice");
    await expectTouchTargets(page, panel);
    await expectNoSeriousA11y(page, choice, { requireAxe: true });
  }
  expect(await copy.evaluate((el) => getComputedStyle(el).transitionProperty)).toBe("none");
}

// Hold both browser requests at the network boundary, then let the real API arbitrate the race.
async function confirmTogether(pages: Page[], id: string, attemptId: string) {
  const url = `**${sessions}/${id}/checkout`;
  const waiting = Promise.withResolvers<void>();
  const attempts: WorkCheckoutDecision[] = [];
  async function rendezvous(route: Route) {
    if (route.request().method() !== "POST") return route.continue();
    attempts.push(WorkCheckoutDecision.parse(route.request().postDataJSON()));
    if (attempts.length === pages.length) waiting.resolve();
    await waiting.promise;
    await route.continue();
  }
  for (const page of pages) {
    await page.route(url, rendezvous);
    await expect(page.locator(choice).getByRole("button", { name: separate })).toBeEnabled({ timeout });
  }
  try {
    const confirmations = await Promise.all(
      pages.map(async (page) => {
        const response = page.waitForResponse(
          (res) =>
            new URL(res.url()).pathname === `${sessions}/${id}/checkout` && res.request().method() === "POST",
          { timeout },
        );
        const button = page.locator(choice).getByRole("button", { name: separate });
        await button.press("Enter");
        return (await response).status();
      }),
    );
    expect(confirmations.sort()).toEqual([200, 409]);
    expect(attempts).toHaveLength(2);
    expect(attempts.every((a) => a.choice === "copy" && a.attemptId === attemptId)).toBe(true);
  } finally {
    waiting.resolve();
    for (const page of pages) await page.unroute(url, rendezvous);
  }
}

/** Read Git only inside the test's own disposable repository, with no user configuration. */
function git(cwd: string, ...args: string[]) {
  return execFileSync(process.env.OCW_TEST_FOLDER_GIT ?? "git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: devNull,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    },
  }).trim();
}
function treeCount(repo: string) {
  return git(repo, "worktree", "list", "--porcelain", "-z")
    .split("\0")
    .filter((v) => v.startsWith("worktree ")).length;
}

test("one late checkout choice survives reconnect and starts one separate copy across two windows", async ({
  browser,
}, info) => {
  test.setTimeout(300_000);
  const run = `${info.project.name}-${Date.now().toString(36)}`;
  const root = mkdtempSync(join(tmpdir(), "cz-"));
  const tmp = join(root, "tmp");
  mkdirSync(tmp, { mode: 0o700 });
  let context: BrowserContext | undefined;
  const api = await apiAs(ADMIN);
  const sessionsToClose = new Set<string>();
  const devices: FakeDeviceHandle[] = [];
  const rules: string[] = [];
  try {
    // The second folder can be busy by the time the attached prompt arrives.
    const sender = await userIdOf(api);
    for (const action of [G.FILES_VIEW, G.FILES_SHARE, G.QUEUE]) {
      rules.push(await grantSessionAction(api, sender, action));
    }
    const first = await startFakeDevice(api, {
      fixtureRoot: root,
      name: `First ${run}`,
      projectName: `source-${run}`,
    });
    devices.push(first);
    const repos = readdirSync(tmp).filter((name) => name.startsWith("ocw-e2e-repo-"));
    expect(repos).toHaveLength(1);
    const repo = realpathSync(join(tmp, repos[0]!, first.projectName));
    const initial = git(repo, "rev-parse", "HEAD");
    // Separate signed devices see different project ids. Only the physical checkout can reject the second one.
    const other = await startFakeDevice(api, {
      fixtureRoot: root,
      name: `Second ${run}`,
      projectName: `spare-${run}`,
    });
    devices.push(other);
    const alias = `alias-${run}`;
    await other.runtimeCli(["add-project", repo, "--name", alias]);
    const aliasId = async () => {
      const response = await api.get("/api/v1/projects");
      const list = ProjectList.parse(await response.json());
      return list.projects.find((p) => p.deviceId === other.deviceId && p.name === alias && p.available)?.id;
    };
    await expect.poll(aliasId, { timeout }).toBeTruthy();

    const start = await api.post(sessions, {
      data: {
        projectId: first.projectId,
        title: `Private writer ${run}`,
        runtime: "claude-code",
        permissionMode: "acceptEdits",
        visibility: { kind: "owner" },
      },
    });
    expect(start.status()).toBe(200);
    const original = WorkSession.parse(await start.json());
    sessionsToClose.add(original.id);
    await expect.poll(async () => (await detail(api, original.id)).session.status, { timeout }).toBe("idle");
    const signed = await openAs(browser, ADMIN, info.project.name);
    context = signed.context;
    const page = signed.page;
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "light" });
    let uploads = 0,
      creates = 0,
      queued = 0;
    context.on("request", (request) => {
      if (request.method() !== "POST") return;
      const path = new URL(request.url()).pathname;
      if (path === sessions) creates++;
      if (/^\/api\/v1\/conversations\/[0-9a-f-]{36}\/attachments$/u.test(path)) uploads++;
      if (/^\/api\/v1\/work-sessions\/[0-9a-f-]{36}\/prompts$/u.test(path)) queued++;
    });

    const dialog = await openNewSession(page);
    await pickFolder(page, first.projectName);
    await pickAgentModel(page, "claude-code");
    await pickMode(page, mode);
    await typeFirstPrompt(page, body);
    const parked = await submit(page, sessionsToClose);
    expect(parked.checkoutConflict?.choices).toEqual(["copy", "retry", "cancel"]);
    const heading = dialog.getByRole("heading", { name: "This folder is in use" });
    await expect(heading).toBeFocused({ timeout });
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: separate })).toBeFocused();
    await inspectChoice(page, original, repo);
    expect(treeCount(repo)).toBe(1);

    // Drop only the response to a real cancellation. The dialog must read the result before restoring the draft.
    let cancelled = 0;
    await page.route(`**${sessions}/${parked.id}/checkout`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch({ maxRedirects: 0 });
      if (response.status() === 200) cancelled++;
      await route.abort("connectionreset");
    });
    await dialog.getByRole("button", { name: "Cancel request" }).press("Enter");
    await expect(dialog.getByTestId("first-prompt")).toBeFocused({ timeout });
    expect(cancelled).toBe(1);
    await expect(dialog.getByTestId("first-prompt")).toHaveValue(body);
    await expect(dialog.getByTestId("chip-folder")).toContainText(first.projectName);
    await expect(dialog.getByTestId("chip-mode")).toContainText(mode);
    expect((await detail(api, parked.id)).prompts.map((p) => p.status)).toEqual(["cancelled"]);
    expect(treeCount(repo)).toBe(1);

    await pickFolder(page, alias);
    await pickMode(page, mode);
    await dialog
      .getByTestId("first-prompt-attach-file")
      .setInputFiles({ name: filename, mimeType: "application/pdf", buffer: brief });
    await expect(dialog.getByText(filename, { exact: true })).toBeVisible();
    // Drop the committed response, just as for Cancel. A read of the exact operation must resolve it.
    let lost: string | undefined;
    await page.route(`**${sessions}/*/prompts`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch({ maxRedirects: 0 });
      if (response.status() === 200) {
        const id: unknown = route.request().postDataJSON().operationId;
        if (typeof id === "string") lost = id;
      }
      await route.abort("connectionreset");
    });
    const late = await submit(page, sessionsToClose);
    expect(late.projectId === (await aliasId())).toBe(true);
    expect(late.checkoutConflict).toBeUndefined();
    await expect(page).toHaveURL(`${BASE_URL}/work-zone/${late.id}`, { timeout });
    await inspectChoice(page, original, repo);
    const before = await detail(api, late.id);
    const firstAttempt = before.session.checkoutConflict?.attemptId;
    expect(firstAttempt).toBeTruthy();
    expect(before.prompts).toHaveLength(1);
    const prompt = before.prompts[0]!;
    expect(lost).toBeTruthy();
    expect(prompt.operationId === lost).toBe(true);
    expect(prompt.body).toBe(body);
    expect(prompt.status).toBe("queued");
    expect(prompt.attachments.map((a) => a.filename)).toEqual([filename]);
    expect(treeCount(repo)).toBe(1);

    await other.shutdown();
    await expect
      .poll(async () => (await detail(api, late.id)).session.checkoutConflict === undefined, { timeout })
      .toBe(true);
    await expect(page.locator(choice)).toBeHidden({ timeout });
    expect((await detail(api, original.id)).session.status).toBe("idle");
    await other.restart();
    await expect
      .poll(async () => (await detail(api, late.id)).session.checkoutConflict?.attemptId, { timeout })
      .toBeTruthy();
    const fresh = (await detail(api, late.id)).session.checkoutConflict!;
    expect(fresh.attemptId !== firstAttempt).toBe(true);
    const stale = await api.post(`${sessions}/${late.id}/checkout`, {
      data: { attemptId: firstAttempt, choice: "copy" },
    });
    expect(stale.status()).toBe(409);
    await expect(page.locator(choice)).toBeVisible({ timeout });
    await page.reload();
    await expect(page.locator(choice)).toBeVisible({ timeout });
    const second = await context.newPage();
    await second.emulateMedia({ reducedMotion: "reduce", colorScheme: "light" });
    await second.goto(page.url());
    await confirmTogether([page, second], late.id, fresh.attemptId);

    for (const open of [page, second]) await expect(open.locator(choice)).toBeHidden({ timeout });
    await expect
      .poll(
        async () => {
          const current = await detail(api, late.id);
          return [current.session.status, current.prompts.find((row) => row.id === prompt.id)?.status];
        },
        { timeout: 60_000 },
      )
      .toEqual(["idle", "completed"]);
    const after = await detail(api, late.id);
    expect(after.session.worktree).toBe(true);
    expect(after.session.permissionMode).toBe("acceptEdits");
    expect(after.session.deviceId === other.deviceId).toBe(true);
    expect(after.session.checkoutConflict).toBeUndefined();
    expect(after.prompts).toHaveLength(1);
    expect(after.prompts[0]?.id === prompt.id).toBe(true);
    expect(after.prompts[0]?.status).toBe("completed");
    expect(after.prompts[0]?.attachments.map((a) => a.id)).toEqual(prompt.attachments.map((a) => a.id));
    expect(after.events.filter(({ event }) => event.type === "prompt.started")).toHaveLength(1);
    expect({ uploads, creates, queued }).toEqual({ uploads: 1, creates: 2, queued: 1 });
    expect(treeCount(repo)).toBe(2);
    const copy = join(repo, ".ocw-worktrees", late.id);
    expect(existsSync(copy)).toBe(true);
    expect(realpathSync(copy) === copy && statSync(copy).ino !== statSync(repo).ino).toBe(true);
    expect(git(copy, "branch", "--show-current") === `ocw/${late.id}`).toBe(true);
    expect(git(copy, "rev-parse", "HEAD") === initial).toBe(true);
    const uploadsDir = join(copy, WORK_PROMPT_LOCAL_DIR);
    expect(readdirSync(uploadsDir)).toEqual([filename]);
    expect(readFileSync(join(uploadsDir, filename)).equals(brief)).toBe(true);
    expect(readdirSync(join(copy, "notes"))).toEqual(["ocw-change-1.md"]);
    expect(readFileSync(join(copy, "notes", "ocw-change-1.md"), "utf8")).toContain(body);
    expect(existsSync(join(repo, WORK_PROMPT_LOCAL_DIR, filename))).toBe(false);
    expect(existsSync(join(repo, "notes"))).toBe(false);
    expect(git(repo, "branch", "--show-current")).toBe("main");
    expect(git(repo, "rev-parse", "HEAD") === initial).toBe(true);
    const untouched = await detail(api, original.id);
    expect(untouched.session.status).toBe("idle");
    expect(untouched.session.deviceOnline).toBe(true);
    expect(untouched.prompts).toHaveLength(0);
  } finally {
    await context?.close();
    for (const id of [...sessionsToClose].reverse())
      await api.post(`${sessions}/${id}/archive`, { data: {} }).catch(() => null);
    for (const device of devices.reverse()) {
      await device.shutdown();
      await device.stop();
    }
    for (const id of rules.reverse()) {
      expect((await api.delete(`/api/v1/permission-rules/${id}`)).ok()).toBe(true);
    }
    await api.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
