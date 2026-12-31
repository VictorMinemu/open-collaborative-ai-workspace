// This attaches only to a disposable development Electron build. The signed
// recording peer lives in this worker. Never inject adapters in the executable
// or score this as a protected installation, native power event or model call.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { devNull } from "node:os";
import { dirname, join } from "node:path";
import {
  type AckFrame,
  type CommandFrame,
  type EventFrame,
  WORK_SESSION_GRAINS as G,
  OrgUnit,
  ProjectList,
  type PromptPayload,
  type ResumeFrame,
  WorkProjectIndex,
  WorkSession,
  WorkSessionDetail,
  WorkSessionDiff,
} from "@ocw/contracts";
import { type ElectronApplication, _electron as electron, expect, type Page, test } from "@playwright/test";
import { pidfilePath, readPidfile } from "../src/main/pidfile";

import { compareContinuity } from "./support/desktop-continuity";
import {
  installedPath,
  installedSignIn,
  installedSignOut,
  packageResources,
  runtimeCommand,
  trackDesktopProcess,
} from "./support/workspace-application";

type Adapter = "claude-code" | "codex";
type Cursor = { sessionId: string; localSeq: number };
type Client = {
  request(method: string, path: string, data?: unknown): Promise<{ status: number; body: unknown }>;
};
type Handler = {
  onHello(...args: unknown[]): Promise<Cursor[]>;
  onEvent(peer: unknown, frame: EventFrame, ...args: unknown[]): Promise<number | undefined>;
  settled(): Promise<void>;
};
type Hub = {
  sessionHandler: Handler;
  resume(peer: unknown, socket: unknown, frame: ResumeFrame): Promise<void>;
  onAck(peer: unknown, frame: AckFrame, socket: unknown): Promise<void>;
};
type Stack = { baseUrl: string; built: { deviceHub: Hub; app: { server: Server } }; stop(): Promise<void> };
type Source = {
  startTestStack(opts: { useListenerOrigin: true }): Promise<Stack>;
  TestClient: new (base: string) => Client;
  TEST_SETUP_TOKEN: string;
};
type Sink = (event: unknown) => void;
type Runtime = {
  start(info: { sessionId: string; cwd: string; permissionMode: string }, emit: Sink): Promise<void>;
  prompt(session: string, prompt: PromptPayload): Promise<void>;
};
type Peer = {
  registry: { add(path: string, name?: string): Promise<{ name: string }> };
  start(): Promise<void>;
  stop(): Promise<void>;
  handleCommand(command: CommandFrame, ...args: unknown[]): Promise<void>;
  link: { suspend(): Promise<void>; resume(): void };
  isConnected: boolean;
  commandOutcomes: Map<string, unknown>;
  status(): Promise<{ paired: boolean }>;
};
// Import the local, server-only fixtures by URL so the desktop type graph
// contains neither a database driver nor the API implementation.
async function load() {
  const local: Source = await import(new URL("../../api/src/testing.ts", import.meta.url).href);
  const enrollment: { approveTestDevice(owner: Client, code: string, name: string): Promise<unknown> } =
    await import(new URL("../../api/src/testing-device-grant.ts", import.meta.url).href);
  const runtime: {
    Daemon: { create(input: unknown): Promise<Peer> };
    FakeRuntime: new (adapter: Adapter, delay: number) => Runtime;
  } = await import(new URL("../../local-runtime/src/index.ts", import.meta.url).href);
  const pairing: { pairByDeviceCode(input: unknown): Promise<{ deviceId: string }> } = await import(
    new URL("../../local-runtime/src/pair.ts", import.meta.url).href
  );
  const synthetic: { testDeviceSupervisor(origin: string): { context: { reference: string } } } =
    await import(new URL("../../local-runtime/src/testing-signed-device.ts", import.meta.url).href);
  return { ...local, ...enrollment, ...runtime, ...pairing, ...synthetic };
}

const sessions = "/api/v1/work-sessions";
const deadline = { timeout: 30000 };
const checks = Array<number>(27).fill(0);
const step = (value: number) => {
  checks[0] = value;
};
async function ok(client: Client, method: string, path: string, data?: unknown) {
  const result = await client.request(method, path, data);
  if (result.status !== 200) checks[6] = result.status;
  expect(result.status).toBe(200);
  return result.body;
}

// Keep the outer process in development mode. The application keeps its
// ordinary bundled entry, private profile, permissions and daemon startup.
function developmentShell(base: string, home: string, api: string) {
  const appPath = join(base, "desktop"),
    profile = join(home, "profile"),
    runtime = join(home, "runtime");
  const appHome = join(home, "app-home");
  for (const path of [profile, runtime, appHome]) mkdirSync(path, { mode: 0o700 });
  writeFileSync(
    join(profile, "update-check.json"),
    JSON.stringify({ checkedAt: new Date().toISOString(), version: null, url: null }),
    { flag: "wx", mode: 0o600 },
  );
  writeFileSync(join(profile, "desktop.json"), JSON.stringify({ version: 1, quickChatShortcut: "off" }), {
    flag: "wx",
    mode: 0o600,
  });
  const env: Record<string, string> = {
    HOME: appHome,
    USERPROFILE: appHome,
    OCW_HOME: runtime,
    OCW_DESKTOP_USER_DATA: profile,
    OCW_RUNTIME_UPDATES: "off",
    TMPDIR: appHome,
    TEMP: appHome,
    TMP: appHome,
    LANG: "en_US.UTF-8",
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  };
  if (process.platform === "linux")
    for (const key of ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
  const electronRoot = realpathSync(dirname(createRequire(import.meta.url).resolve("electron/package.json")));
  const executablePath = join(
    electronRoot,
    "dist",
    process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron",
  );
  const pidfile = pidfilePath(runtime);
  let current:
    | { application: ElectronApplication; child: ReturnType<typeof trackDesktopProcess>; verified: boolean }
    | undefined;
  const quit = async () => {
    await current?.child.close();
    current = undefined;
  };
  async function launch(initial: boolean) {
    if (current || realpathSync(executablePath) !== executablePath || realpathSync(appPath) !== appPath)
      throw Error();
    step(initial ? 101 : 201);
    const application = await electron.launch({
      executablePath,
      env,
      cwd: appPath,
      timeout: 45000,
      args: [
        "--disable-background-networking",
        "--disable-component-update",
        ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
        appPath,
      ],
    });
    current = { application, child: trackDesktopProcess(application), verified: false };
    const info = await application.evaluate(({ app }) => ({
      packaged: app.isPackaged,
      dir: app.getAppPath(),
      profile: app.getPath("userData"),
      exe: process.execPath,
      version: process.versions.electron,
      runtime: process.env.OCW_HOME,
    }));
    if (
      info.packaged ||
      info.dir !== appPath ||
      info.profile !== profile ||
      realpathSync(info.exe) !== executablePath ||
      info.runtime !== runtime ||
      info.version !== createRequire(import.meta.url)("electron/package.json").version
    )
      throw Error();
    current.verified = true;
    step(initial ? 102 : 202);
    let page = await application.firstWindow();
    if (initial) {
      await page.fill("#web-url", api);
      await page.click("summary");
      await page.fill("#api-url", api);
      await page.click("#server-submit");
      step(103);
      await page.click("#pair-skip");
      const next = application.waitForEvent("window");
      await page.click("#open-workspace");
      page = await next;
    }
    await expect(page).toHaveURL("ocw-app://workspace/login", deadline);
    await packageResources(page);
    step(initial ? 104 : 204);
    return { application, page };
  }
  return {
    launch,
    quit,
    async close() {
      try {
        if (current?.verified && current.child.active() && readPidfile(pidfile)) {
          const app = current.application;
          await expect.poll(() => runtimeCommand(app, "Stop runtime", true), deadline).toBe(true);
          await expect.poll(() => !readPidfile(pidfile), deadline).toBe(true);
        }
      } finally {
        await quit();
      }
    },
  };
}

function observe(hub: Hub) {
  const live = new Map<string, number>(),
    acks = new Set<string>();
  const wakes: Cursor[][] = [],
    reports: ResumeFrame[] = [];
  const h = hub.sessionHandler,
    onEvent = h.onEvent.bind(h),
    onHello = h.onHello.bind(h);
  const resume = hub.resume.bind(hub),
    onAck = hub.onAck.bind(hub);
  h.onEvent = async (peer, frame, ...args) => {
    const committed = await onEvent(peer, frame, ...args);
    if (committed !== undefined) live.set(frame.sessionId, committed);
    return committed;
  };
  h.onHello = async (...args) => {
    const cursors = await onHello(...args);
    wakes.push(cursors);
    return cursors;
  };
  hub.resume = async (peer, socket, frame) => {
    await resume(peer, socket, frame);
    reports.push(frame);
  };
  hub.onAck = async (peer, frame, socket) => {
    await onAck(peer, frame, socket);
    if (frame.ok !== false) acks.add(frame.commandId);
  };
  return { live, acks, wakes, reports };
}

// Count only installed calls at the loopback API, without recording viewer
// details or bodies. The separate member client observes the committed audience.
async function shareSession(
  page: Page,
  server: Server,
  id: string,
  owner: { email: string; password: string },
  member: { id: string; name: string; email: string; password: string; client: Client },
) {
  const session = `${sessions}/${id}`;
  const visibility = `${session}/visibility`;
  const search = `${visibility}/people?q=${encodeURIComponent(member.name)}`;
  const writes: number[] = [],
    searches: number[] = [],
    reviewsAtWrite: number[] = [];
  let reviews = 0,
    lookups = 0;
  const count = (req: IncomingMessage, res: ServerResponse) => {
    if (req.headers["x-ocw-workspace"] !== "installed") return;
    if (req.method === "PUT" && req.url === visibility) {
      reviewsAtWrite.push(reviews);
      res.once("finish", () => writes.push(res.statusCode));
    }
    if (req.method !== "GET") return;
    if (req.url === visibility)
      res.once("finish", () => {
        if (res.statusCode === 200) reviews++;
      });
    if (req.url === search) res.once("finish", () => searches.push(res.statusCode));
    if (req.url?.startsWith(`${visibility}/people`)) lookups++;
  };
  const chip = page.getByTestId("session-header").getByTestId("visibility-chip");
  const panel = page.getByTestId("visibility-panel");
  const shared = async () => {
    const view = WorkSessionDetail.parse(await ok(member.client, "GET", session));
    expect(view.session.visibility).toMatchObject({ kind: "people", activeCount: 1 });
    expect(view.viewerCan).not.toContain("work_session.visibility");
  };
  server.prependListener("request", count);
  try {
    step(301);
    await expect(page.getByTestId("session-share")).toContainText("Share", deadline);
    await chip.click();
    await expect(panel).toHaveAttribute("data-editable", "true", deadline);
    await panel.getByTestId("visibility-option-people").click();
    await panel.getByTestId("people-input").fill(member.name);
    await expect.poll(() => searches, deadline).toEqual([200]);
    const choice = panel.getByTestId(`people-option-${member.id}`);
    await expect(choice).toContainText(member.name, deadline);
    expect(reviewsAtWrite).toHaveLength(0);

    step(302);
    await choice.click();
    await expect(chip).toHaveAttribute("data-kind", "people", deadline);
    await expect(panel.getByTestId(`people-remove-${member.id}`)).toBeVisible(deadline);
    await expect.poll(() => writes, deadline).toEqual([200]);
    await shared();

    step(303);
    await panel.getByTestId("visibility-option-owner").click();
    await expect(chip).toHaveAttribute("data-kind", "owner", deadline);
    await expect.poll(() => writes, deadline).toEqual([200, 200]);
    expect((await member.client.request("GET", session)).status).toBe(404);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    const undo = page.locator("[data-sonner-toast]").getByRole("button", { name: "Undo", exact: true });
    await expect(undo).toBeVisible({ timeout: 3000 });

    step(304);
    const beforeUndo = reviews;
    await undo.click({ timeout: 3000 });
    await expect(chip).toHaveAttribute("data-kind", "people", deadline);
    await expect.poll(() => writes, deadline).toEqual([200, 200, 200]);
    expect(reviewsAtWrite[2]).toBeGreaterThan(beforeUndo);
    await shared();

    step(305);
    await installedSignOut(page);
    const beforeMember = lookups;
    await installedSignIn(page, member);
    await installedPath(page, `/work-zone/${id}`);
    await expect(chip).toHaveAccessibleName(/See who can see this session$/, deadline);
    await chip.click();
    await expect(panel).toHaveAttribute("data-editable", "false", deadline);
    await expect(panel.getByTestId("visibility-readonly-note")).toBeVisible();
    await expect(panel.getByRole("radio")).toHaveCount(0);
    await expect(panel.getByTestId("people-input")).toHaveCount(0);
    await expect(page.getByTestId("session-share")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    expect(lookups).toBe(beforeMember);
    expect(searches).toEqual([200]);
    expect(writes).toEqual([200, 200, 200]);
    expect(reviewsAtWrite).toHaveLength(3);
    step(306);
    await installedSignOut(page);
    await installedSignIn(page, owner);
  } finally {
    server.off("request", count);
  }
}

async function run(adapter: Adapter, modules: Awaited<ReturnType<typeof load>>, stack: Stack, home: string) {
  const {
    TestClient,
    TEST_SETUP_TOKEN,
    FakeRuntime,
    Daemon,
    testDeviceSupervisor,
    approveTestDevice,
    pairByDeviceCode,
  } = modules;
  const api = stack.baseUrl;
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(api) || new URL(api).origin !== api) throw Error();
  const owner = new TestClient(api),
    member = new TestClient(api);
  const user = { email: "owner@example.test", password: randomUUID() };
  await ok(owner, "POST", "/api/v1/setup", {
    ...user,
    token: TEST_SETUP_TOKEN,
    name: "Owner",
    orgName: "Continuity",
  });
  const department = OrgUnit.parse(
    await ok(owner, "POST", "/api/v1/units", { kind: "department", name: "Research", parentId: null }),
  );
  const author = { email: "member@example.test", name: "Author", password: randomUUID() };
  const invitation = (await ok(owner, "POST", "/api/v1/invitations", {
    email: author.email,
    role: "developer",
  })) as { id: string };
  await ok(member, "POST", `/api/v1/invitations/${invitation.id}/accept`, {
    name: author.name,
    password: author.password,
  });
  const {
    user: { id: memberId },
  } = (await ok(member, "GET", "/api/v1/me")) as { user: { id: string } };
  const {
    user: { id: ownerId },
  } = (await ok(owner, "GET", "/api/v1/me")) as { user: { id: string } };
  // Both people queue work while this fixture's device is parked. Removing
  // its grant below must still prevent the member from submitting again.
  for (const subjectId of [memberId, ownerId]) {
    const rule = { subjectKind: "user", subjectId, scopeUnitId: null, permission: G.QUEUE, effect: "allow" };
    expect(await ok(owner, "POST", "/api/v1/permission-rules", rule)).toMatchObject(rule);
  }

  step(4);
  const project = join(home, "Notes"),
    managedRoot = join(home, "managed"),
    alias = join(home, "Alias"),
    nested = join(project, "nested"),
    profile = join(home, "peer");
  mkdirSync(nested, { recursive: true, mode: 0o700 });
  mkdirSync(managedRoot, { mode: 0o700 });
  symlinkSync(nested, alias, "dir");
  const git = (...args: string[]) =>
    execFileSync(
      process.env.OCW_TEST_FOLDER_GIT ?? "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=owner@example.test",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      {
        cwd: project,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: devNull,
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    ).trim();
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const name = "Recording host";
  const authority = testDeviceSupervisor(api);
  let decision: Promise<unknown> | undefined;
  const { deviceId } = await pairByDeviceCode({
    home: profile,
    serverUrl: api,
    authority,
    name,
    out() {},
    warn() {},
    onReview({ userCode }: { userCode: string }) {
      decision = approveTestDevice(owner, userCode, name);
      void decision.catch(() => {});
    },
    async sleep(ms: number) {
      if (!decision) throw Error();
      await decision;
      await new Promise((r) => setTimeout(r, ms));
    },
  });
  const launches = new Map<string, string[]>(),
    executed: string[] = [],
    sinks = new Map<string, Sink>();
  const held = Promise.withResolvers<void>();
  let active = "";
  class Recording extends FakeRuntime {
    override async start(info: Parameters<Runtime["start"]>[0], emit: Sink) {
      const path = realpathSync(info.cwd);
      checks[4] = path === project ? 1 : 2;
      checks[5] = info.permissionMode === "plan" ? 1 : 2;
      launches.set(path, [...(launches.get(path) ?? []), info.sessionId]);
      if (path === project) {
        if (info.permissionMode !== "plan" || active) throw Error();
        active = info.sessionId;
      }
      sinks.set(info.sessionId, emit);
      await super.start(info, emit);
    }
    override async prompt(id: string, prompt: PromptPayload) {
      if (id !== active) return super.prompt(id, prompt);
      if (prompt.permissionMode !== "plan") throw Error();
      executed.push(prompt.promptId);
      const emit = sinks.get(id)!;
      emit({ type: "prompt.started", promptId: prompt.promptId });
      await held.promise;
      emit({ type: "assistant.message", messageId: randomUUID(), text: "Synthetic answer" });
      emit({
        type: "prompt.completed",
        promptId: prompt.promptId,
        usage: { inputTokens: 7, outputTokens: 3 },
      });
    }
  }
  step(5);
  const daemon = await Daemon.create({
    home: profile,
    env: {
      CODEX_HOME: join(home, "codex"),
      OCW_PROJECTS_ROOT: managedRoot,
      OCW_RUNTIME_UPDATES: "off",
      OCW_RUNTIME_HOST: "desktop",
    },
    authority,
    config: { serverUrl: api, deviceId, deviceKeyRef: authority.context.reference },
    controlSocket: false,
    runtimes: [new Recording(adapter, 0)],
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    link: { backoffMinMs: 50, backoffMaxMs: 100 },
  });
  const hub = stack.built.deviceHub,
    seen = observe(hub),
    commands = new Set<string>();
  let retired = false,
    staleDispatches = 0;
  const handle = daemon.handleCommand.bind(daemon);
  daemon.handleCommand = async (cmd, ...args) => {
    if (cmd.kind === "session.start") checks[2] = 1;
    if (cmd.kind === "prompt" && cmd.sessionId === active) {
      checks[3] = 1;
      commands.add(cmd.id);
    }
    if (retired && (cmd.kind === "prompt" || cmd.kind === "session.start")) staleDispatches++;
    await handle(cmd, ...args);
  };
  const detail = async (id: string) => WorkSessionDetail.parse(await ok(owner, "GET", `${sessions}/${id}`));
  const diff = async () => WorkSessionDiff.parse(await ok(owner, "GET", `${sessions}/${active}/diff`));
  const desktop = developmentShell(process.env.OCW_DEVELOPMENT_TEST_ROOT!, home, api);
  async function open(initial: boolean) {
    const shell = await desktop.launch(initial);
    await installedSignIn(shell.page, user);
    return shell;
  }
  try {
    const source = await daemon.registry.add(project);
    const other = await daemon.registry.add(alias, "Alias");
    await daemon.start();
    const folders = async () =>
      ProjectList.parse(await ok(owner, "GET", "/api/v1/projects")).projects.filter(
        (p) => p.deviceId === deviceId && p.available,
      );
    await expect.poll(async () => (await folders()).length, deadline).toBe(2);
    const aliasId = (await folders()).find((p) => p.name === other.name)!.id;
    const grant = `/api/v1/devices/${deviceId}/grants/user/${memberId}`;
    await ok(owner, "PUT", grant, { maxMode: "plan" });
    step(6);
    const { newSessionDialog, pickAgentModel, pickFolder, pickMode, typeFirstPrompt } = await import(
      "../../../e2e/support/new-session"
    );
    const first = await open(true);
    const shellPid = first.application.process().pid;
    await installedPath(first.page, "/work-zone");
    step(7);
    await first.page.getByTestId("new-session").click();
    const dialog = newSessionDialog(first.page);
    await expect(dialog.getByTestId("chip-folder")).toBeVisible(deadline);
    step(8);
    await pickFolder(first.page, source.name);
    await pickAgentModel(first.page, adapter);
    await pickMode(first.page, "Plan only");
    await typeFirstPrompt(first.page, "Review my notes");
    step(9);
    await expect(dialog.getByTestId("start-session")).toBeEnabled(deadline);
    step(90);
    await dialog.getByTestId("start-session").click();
    step(91);
    await expect.poll(() => !!active, deadline).toBe(true);
    step(92);
    await expect.poll(async () => (await detail(active)).session.status, deadline).toBe("running");
    step(93);
    await expect
      .poll(() => first.page.evaluate(() => history.state?.href), deadline)
      .toBe(`/work-zone/${active}`);
    step(94);
    const original = await detail(active);
    expect(original.session.runtime).toBe(adapter);
    expect(original.session.permissionMode).toBe("plan");
    expect((await owner.request("GET", `${sessions}/${active}/diff`)).status).toBe(404);
    const viewChanges = {
      subjectKind: "user",
      subjectId: ownerId,
      scopeUnitId: null,
      permission: G.DIFF_VIEW,
      effect: "allow",
    };
    expect(await ok(owner, "POST", "/api/v1/permission-rules", viewChanges)).toMatchObject(viewChanges);
    expect((await diff()).baseSha === base).toBe(true);
    step(10);
    await shareSession(first.page, stack.built.app.server, active, user, {
      ...author,
      id: memberId,
      client: member,
    });
    await hub.sessionHandler.settled();
    step(105);
    const otherSession = WorkSession.parse(
      await ok(owner, "POST", sessions, {
        projectId: aliasId,
        runtime: adapter,
        title: "Pending approval",
        permissionMode: "default",
      }),
    );
    step(106);
    const waiting = otherSession.id;
    await expect.poll(async () => !!(await detail(waiting)).session.checkoutConflict, deadline).toBe(true);
    const offer = (await detail(waiting)).session.checkoutConflict!;
    expect(offer.choices).toEqual(["copy", "retry", "cancel"]);
    expect(launches.size).toBe(1);
    step(107);
    await installedPath(first.page, `/work-zone/${waiting}`);
    const choice = first.page.getByTestId("checkout-choice");
    await expect(choice).toHaveAccessibleName("This folder is in use", deadline);
    step(11);
    await choice.getByRole("button", { name: "Work in a separate copy", exact: true }).click();
    await expect.poll(async () => (await detail(waiting)).session.status, deadline).toBe("idle");
    step(111);
    const copy = join(project, ".ocw-worktrees", waiting);
    expect(launches.get(copy)?.[0] === waiting).toBe(true);
    expect(git("-C", copy, "rev-parse", "HEAD") === base).toBe(true);
    git("commit", "--allow-empty", "-qm", "later");
    const head = git("rev-parse", "HEAD");
    step(112);
    const changed = await diff();
    expect(changed.headSha === head && changed.baseSha === base && head !== base).toBe(true);
    const submit = (client: Client, id: string) =>
      ok(client, "POST", `${sessions}/${id}/prompts`, { operationId: randomUUID(), body: "Synthetic work" });
    await submit(owner, waiting);
    step(12);
    await expect.poll(async () => (await detail(waiting)).session.status, deadline).toBe("waiting_approval");
    const approval = (await detail(waiting)).approvals[0]!;
    const lease = (detail: WorkSessionDetail, waiting: string, approval: string, base: unknown) => ({
      pid: process.pid,
      instance: authority.context.reference,
      device: detail.session.deviceId,
      session: detail.session.id,
      mode: detail.session.permissionMode,
      waiting,
      approval,
      base,
    });
    const start = lease(original, waiting, approval.id, changed.baseSha);
    seen.reports.length = 0;
    seen.wakes.length = 0;
    // Inject only the signed peer's park, leaving the normal API and all
    // renderer operations in place. The separate power spec owns OS wiring.
    step(13);
    await daemon.link.suspend();
    await expect.poll(async () => (await detail(active)).session.status, deadline).toBe("host_offline");
    expect((await detail(waiting)).session.status).toBe("host_offline");
    const prior = [active, waiting].map((sessionId) => ({ sessionId, localSeq: seen.live.get(sessionId) }));
    step(131);
    const queued = (await submit(member, active)) as { id: string };
    const follow = (await submit(owner, active)) as { id: string };

    // Server time and the exact queue must survive a real renderer reload.
    step(132);
    const parked = (await detail(active)).session;
    const since = "offlineSince" in parked ? parked.offlineSince : null;
    if (typeof since !== "string" || !Number.isFinite(Date.parse(since))) {
      throw Error("No offline time");
    }
    await installedPath(first.page, `/work-zone/${active}`);
    const parkedView = first.page.getByTestId("session-view");
    const status = parkedView.getByTestId("session-status");
    const parkedQueue = async () => {
      await expect(parkedView).toHaveAttribute("data-status", "host_offline", deadline);
      await expect(status).toHaveRole("status");
      await expect(status).toContainText("Host offline since ");
      await expect(status.locator("time")).toHaveAttribute("datetime", since);
      await expect(status.locator("time")).toBeVisible();
      await expect(status.locator("time")).toHaveText(/\d/);
      const entries = parkedView.getByTestId("timeline-queued");
      await expect(entries).toHaveCount(2, deadline);
      await expect(entries.nth(0)).toHaveAttribute("data-prompt-id", queued.id);
      await expect(entries.nth(1)).toHaveAttribute("data-prompt-id", follow.id);
    };
    step(133);
    await parkedQueue();
    step(134);
    await first.page.reload();
    await parkedQueue();
    step(135);
    expect((await detail(active)).session).toMatchObject({ status: "host_offline", offlineSince: since });
    expect(executed).toHaveLength(1);
    await ok(owner, "DELETE", grant);
    await hub.sessionHandler.settled();
    const refusal = await member.request("POST", `${sessions}/${active}/prompts`, {
      operationId: randomUUID(),
      body: "After withdrawal",
    });
    expect([403, 404]).toContain(refusal.status);
    expect(executed).toHaveLength(1);
    step(14);
    await desktop.quit();
    expect(daemon.isConnected).toBe(false);
    step(141);
    daemon.link.resume();
    await expect.poll(async () => (await detail(active)).session.status, deadline).toBe("running");
    await expect.poll(() => seen.reports.length, deadline).toBe(1);
    const second = await open(false);
    step(15);
    expect(second.application.process().pid !== shellPid).toBe(true);
    await installedPath(second.page, `/work-zone/${active}`);
    await expect(second.page.getByText("Review my notes", { exact: true }).first()).toBeVisible(deadline);
    step(151);
    const restored = await detail(active),
      pending = await detail(waiting);
    const restoredView = second.page.getByTestId("session-view");
    await expect(restoredView).toHaveAttribute("data-status", "running", deadline);
    await expect(restoredView.getByTestId("session-status").locator("time")).toHaveCount(0);
    await expect(restoredView).not.toContainText("Host offline since");
    expect(restored.session).toMatchObject({ offlineSince: null });
    const current = await diff();
    expect(current.headSha === head && current.baseSha === base).toBe(true);
    expect(pending.session.status).toBe("waiting_approval");
    expect(pending.approvals[0]?.id === approval.id).toBe(true);
    expect(seen.wakes).toHaveLength(1);
    step(16);
    await installedPath(second.page, `/work-zone/${waiting}`);
    await expect(restoredView).toHaveAttribute("data-status", "waiting_approval", deadline);
    const banner = restoredView.getByTestId("approval-banner");
    await expect(banner).toBeVisible(deadline);
    await banner.getByTestId("deny").click();
    await banner.getByTestId("confirm-deny").click();
    await expect(banner).toHaveCount(0, deadline);
    await expect(restoredView).toHaveAttribute("data-status", "idle", deadline);
    held.resolve();
    await expect
      .poll(async () => (await detail(active)).prompts.map((p) => p.status), deadline)
      .toEqual(["completed", "failed", "completed"]);
    await expect
      .poll(async () => (await detail(waiting)).prompts.map((p) => p.status), deadline)
      .toEqual(["completed"]);
    const decided = await detail(waiting);
    expect(decided.session).toMatchObject({ status: "idle", pendingApprovals: 0 });
    expect(decided.approvals).toMatchObject([
      { id: approval.id, workSessionId: waiting, decidedBy: ownerId, status: "denied", decision: "deny" },
    ]);
    expect(decided.events.filter(({ event }) => event.type === "approval.resolved")).toMatchObject([
      { event: { approvalId: approval.id, decision: "deny" } },
    ]);
    step(161);
    const final = await detail(active);
    expect(final.prompts[1]?.id === queued.id && final.prompts[2]?.id === follow.id).toBe(true);
    const acknowledged = () => [...commands].filter((id) => seen.acks.has(id)).length;
    await expect.poll(acknowledged, deadline).toBe(2);
    expect(daemon.commandOutcomes.size).toBeGreaterThan(0);

    // Use the restored owner's normal menu. The recording host is a desktop, so assignment is unavailable.
    step(162);
    const action = async (item: "rename" | "settle" | "unsettle" | "archive") => {
      await restoredView.getByRole("button", { name: "Session actions", exact: true }).click();
      const menu = second.page.getByTestId("session-details");
      await expect(menu.getByTestId(`session-${item}`)).toBeVisible(deadline);
      await expect(menu.getByTestId("session-assign")).toHaveCount(0);
      await menu.getByTestId(`session-${item}`).click();
    };
    await action("rename");
    const title = "Review complete";
    await second.page.getByTestId("rename-input").fill(title);
    await second.page.getByTestId("rename-save").click();
    await expect(restoredView.getByTestId("session-title")).toHaveText(title, deadline);
    expect((await detail(waiting)).session.title).toBe(title);
    step(163);
    const settled = async (shown: boolean) => {
      const more = restoredView.getByRole("button", { name: "Session actions", exact: true });
      const context = second.page.getByTestId("session-context");
      await expect(context).toHaveCount(0, deadline);
      await more.click();
      if (shown) await expect(context).toContainText("Settled", deadline);
      else await expect(context).not.toContainText("Settled", deadline);
      await second.page.keyboard.press("Escape");
      await expect(context).toHaveCount(0, deadline);
    };
    await action("settle");
    await settled(true);
    expect((await detail(waiting)).session.settledAt).toEqual(expect.any(String));
    await action("unsettle");
    await settled(false);
    expect((await detail(waiting)).session.settledAt).toBeNull();
    step(164);
    const archiveResponses: number[] = [];
    const observeArchive = (req: IncomingMessage, res: ServerResponse) => {
      if (
        req.method === "POST" &&
        req.url === `${sessions}/${waiting}/archive` &&
        req.headers["x-ocw-workspace"] === "installed"
      )
        res.once("finish", () => archiveResponses.push(res.statusCode));
    };
    const server = stack.built.app.server;
    server.prependListener("request", observeArchive);
    try {
      await action("archive");
      step(261);
      const archive = second.page.getByTestId("archive-session");
      await expect(archive).toBeVisible(deadline);
      expect(archiveResponses).toHaveLength(0);
      step(262);
      await archive.getByTestId("archive-session-submit").click();
      step(263);
      await expect.poll(() => archiveResponses.length, deadline).toBe(1);
      step(264);
      checks[7] = archiveResponses[0] ?? 0;
      expect(archiveResponses).toEqual([200]);
      step(265);
      await expect(archive).toBeHidden(deadline);
      step(266);
      await expect.poll(() => second.page.evaluate(() => history.state?.href), deadline).toBe("/work-zone");
      step(267);
      expect((await detail(waiting)).session.status).toBe("archived");
      expect(archiveResponses).toEqual([200]);
    } finally {
      server.off("request", observeArchive);
    }

    step(165);
    await installedPath(second.page, "/work-zone/projects");
    const index = second.page.getByTestId("projects-index");
    await index.getByTestId("new-project").click();
    const creation = second.page.getByTestId("new-project-dialog");
    await expect(creation.getByTestId("new-project-parent")).toContainText(department.name, deadline);
    const target = creation.getByTestId("where-row");
    await expect(target).toHaveAttribute("data-device-id", deviceId, deadline);
    await expect(target).toHaveAttribute("aria-checked", "true");
    const projectName = "Review workspace";
    await creation.getByLabel("Name", { exact: true }).fill(projectName);
    step(166);
    await creation.getByTestId("new-project-submit").click();
    await expect(creation.getByTestId("new-project-created")).toContainText(
      `${projectName} is ready`,
      deadline,
    );
    await second.page.keyboard.press("Escape");
    await expect(creation).toBeHidden(deadline);
    const projects = WorkProjectIndex.parse(await ok(owner, "GET", "/api/v1/work-projects"));
    const created = projects.teamProjects.filter(
      (p) => p.parent.id === department.id && p.name === projectName,
    );
    expect(created).toHaveLength(1);
    expect(created[0]?.repoCount).toBe(1);
    await expect(index.getByTestId(`project-row-${created[0]!.id}`)).toContainText(projectName, deadline);

    step(17);
    retired = true;
    await ok(owner, "DELETE", `/api/v1/devices/${deviceId}`);
    const blocked = await owner.request("POST", sessions, {
      projectId: original.session.projectId,
      runtime: adapter,
    });
    step(171);
    await expect.poll(async () => (await daemon.status()).paired, deadline).toBe(false);
    await daemon.stop();
    expect(seen.reports).toHaveLength(1);
    step(18);
    const result = compareContinuity({
      runtime: adapter,
      start,
      restored: lease(restored, pending.session.id, pending.approvals[0]!.id, current.baseSha),
      head: current.headSha,
      status: restored.session.status,
      approval: pending.approvals[0]?.status,
      inventory: seen.reports[0]!.sessions,
      prior,
      resumed: seen.wakes[0],
      competing: {
        choices: offer.choices,
        copied: pending.session.worktree,
        originalLaunches: launches.get(project)?.length,
        copyLaunches: launches.get(copy)?.length,
      },
      queue: final.prompts.map((p) => p.id),
      executed,
      completed: final.prompts.filter((p) => p.status === "completed").map((p) => p.id),
      acknowledged: acknowledged(),
      seq: final.events.map((e) => e.seq),
      rejected: queued.id,
      retired: {
        memberDenied: [403, 404].includes(refusal.status),
        deviceDenied: blocked.status === 403,
        staleDispatches,
        cachedCommands: daemon.commandOutcomes.size,
      },
    });
    expect(result).toEqual({
      runtime: adapter,
      writers: 1,
      copies: 1,
      completed: 2,
      rejected: 1,
      approvals: 1,
    });
  } finally {
    held.resolve();
    try {
      await daemon.stop();
    } finally {
      await desktop.close();
    }
  }
}

test("the ordinary development picker reopens one authorized checkout on each signed recording peer", async () => {
  test.setTimeout(240000);
  const root = process.env.OCW_DEVELOPMENT_TEST_ROOT;
  if (
    !root ||
    realpathSync(root) !== root ||
    process.env.OCW_CHMU_EVIDENCE !== "1" ||
    process.env.OCW_KEYS_PRIVATE !== "1" ||
    process.env.OCW_RELEASE_BUILD ||
    process.env.ELECTRON_OVERRIDE_DIST_PATH ||
    process.env.ELECTRON_RUN_AS_NODE ||
    process.env.OCW_PACKAGE_TEST_ROOT ||
    (process.platform !== "darwin" &&
      (process.platform !== "linux" || process.env.OCW_DESKTOP_ADOPTION_DISPOSABLE !== "1"))
  )
    throw Error("Disposable development build required");
  try {
    step(1);
    const modules = await load();
    for (const adapter of ["claude-code", "codex"] as const) {
      checks[1] = adapter === "claude-code" ? 1 : 2;
      step(2);
      const stack = await modules.startTestStack({ useListenerOrigin: true });
      try {
        step(3);
        const home = mkdtempSync(join(realpathSync("/tmp"), "ocw-wake-"));
        try {
          await run(adapter, modules, stack, home);
        } finally {
          // Keep an outstanding local owner and its private recovery state intact.
          if (!readPidfile(pidfilePath(join(home, "runtime"))))
            rmSync(home, { recursive: true, force: true });
        }
      } finally {
        await stack.stop();
      }
    }
  } catch {
    writeFileSync(join(root, "workspace-status.json"), JSON.stringify(checks), { mode: 0o600, flag: "wx" });
    throw Error("Desktop continuity unavailable");
  }
});
