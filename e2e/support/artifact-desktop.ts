// Shared only by the private Compose runner and its guarded Electron case.
// Keep this entry loadable by Node, without initializing Electron or a provider.
import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type { APIRequestContext, Browser, Page } from "@playwright/test";
import { assertPackageMode } from "../../apps/desktop/scripts/workspace-artifact.ts";
import type { SessionEvent } from "../../packages/contracts/src/session-events.ts";
import type { WorkPrompt, WorkSession } from "../../packages/contracts/src/work-session.ts";
import {
  artifactActors,
  bindArtifactProject,
  type Defer,
  ok,
  withArtifactResources,
} from "./artifact-actors.ts";
import { type ArtifactProfile, assertArtifactProof, readProofFile } from "./artifact-proof.ts";

const repo = resolve(import.meta.dirname, "../..");
const runtime = join(repo, "apps/local-runtime");
const desktop = join(repo, "apps/desktop");
const local = createRequire(join(desktop, "package.json"));
const validDigest = /^[a-f0-9]{64}$/u;
function check(value: unknown): asserts value {
  if (!value) throw new Error("Invalid private desktop rehearsal");
}
function digest(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}
function fileDigest(path: string) {
  check(lstatSync(path).isFile() && realpathSync(path) === path);
  return digest(readFileSync(path));
}
export function electronBinary() {
  check(["darwin", "linux"].includes(process.platform));
  return join(
    realpathSync(dirname(local.resolve("electron/package.json"))),
    "dist",
    process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron",
  );
}
function directoryDigest(base: string, modules?: string) {
  check(realpathSync(base) === base && lstatSync(base).isDirectory());
  const hash = createHash("sha256");
  function visit(path: string) {
    for (const item of readdirSync(path).sort()) {
      const child = join(path, item);
      const info = lstatSync(child);
      if (info.isDirectory()) visit(child);
      else if (modules && child === join(base, "node_modules")) {
        check(info.isSymbolicLink() && realpathSync(child) === realpathSync(modules));
        hash.update("node_modules\0").update(fileDigest(join(repo, "pnpm-lock.yaml")));
      } else
        hash
          .update(child.slice(base.length + 1))
          .update("\0")
          .update(fileDigest(child))
          .update("\0");
    }
  }
  visit(base);
  return hash.digest("hex");
}

type Stack = {
  origin: string;
  project: string;
  ca: string;
  revision: string;
  api: string;
  web: string;
  garage: string;
};
export function measureBuild(root: string, binary: string, stack: Stack) {
  const { origin, project, ca, revision, api, web, garage } = stack;
  const url = new URL(origin);
  check(
    url.origin === origin &&
      url.hostname === "localhost" &&
      url.protocol === "https:" &&
      Number(url.port) >= 1024,
  );
  check(
    /^ocw-gate-[a-z0-9][a-z0-9-]*$/u.test(project) &&
      ca &&
      [revision, api, web, garage].every((d) => validDigest.test(d)),
  );
  const app = join(root, "bundle", "desktop");
  const daemon = join(root, "bundle", "local-runtime");
  // Hash a closed tree before reading metadata. A product package or proof
  // executable must never stand in for this source-built development launch.
  const renderer = directoryDigest(app);
  const runtimeDigest = directoryDigest(daemon, join(runtime, "node_modules"));
  check(JSON.parse(readFileSync(join(app, "package.json"), "utf8")).main === "dist/main/index.cjs");
  check(
    JSON.parse(readFileSync(join(app, "dist", "main", "build-flags.json"), "utf8")).releaseBuild === false,
  );
  assertPackageMode(readFileSync(join(app, "dist", "main", "index.cjs")), "ordinary");
  check(lstatSync(join(app, "dist", "renderer", "workspace", "index.html")).isFile());
  const manifest = JSON.parse(readFileSync(join(daemon, "manifest.json"), "utf8"));
  const bundle = join(daemon, "ocw-runtime.mjs");
  check(
    manifest.file === "ocw-runtime.mjs" &&
      lstatSync(bundle).size === manifest.bytes &&
      fileDigest(bundle) === manifest.sha256 &&
      fileDigest(join(daemon, "npm-shrinkwrap.json")) === manifest.externalLockSha256,
  );
  return {
    origin,
    project,
    revision,
    api,
    web,
    garage,
    ca: digest(ca),
    electron: fileDigest(binary),
    renderer,
    daemon: runtimeDigest,
    adapter: digest(
      fileDigest(join(runtime, "src/fake/fake-runtime.ts")) +
        fileDigest(join(repo, "e2e/support/artifact-desktop.ts")),
    ),
  };
}
type Build = ReturnType<typeof measureBuild>;
export const sealBuild = (build: Build) => digest(JSON.stringify(build));
type Profile = "desktop" | "compose";
export function assertBuild(
  build: Build,
  env: NodeJS.ProcessEnv = process.env,
  profile: Profile = "desktop",
) {
  const proof = assertArtifactProof(profile, env);
  check(
    sealBuild(build) === proof.build &&
      build.origin === env.OCW_E2E_BASE_URL &&
      build.revision === proof.revision,
  );
  check(build.ca === digest(readProofFile(join(proof.root, "proof", "ca.pem"))));
  return proof;
}

// An exclusive private directory is also the lease. Refuse to follow a
// replacement at teardown, even in a failed or interrupted rehearsal.
export function claimDirectory(path: string) {
  check(realpathSync(dirname(path)) === dirname(path));
  mkdirSync(path, { mode: 0o700 });
  const owned = lstatSync(path);
  function verify() {
    const now = lstatSync(path);
    check(
      now.isDirectory() &&
        realpathSync(path) === path &&
        now.dev === owned.dev &&
        now.ino === owned.ino &&
        now.uid === process.getuid?.() &&
        (now.mode & 0o077) === 0,
    );
  }
  verify();
  return () => {
    verify();
    rmSync(path, { recursive: true });
  };
}
export function claimDesktop(
  build: Build,
  env: NodeJS.ProcessEnv = process.env,
  profile: Profile = "desktop",
) {
  const { root, run } = assertBuild(build, env, profile);
  const base = join(root, "desktop-lease");
  const close = claimDirectory(base);
  try {
    const dirs = {
      home: join(base, "home"),
      profile: join(base, "profile"),
      ocw: join(base, "ocw"),
      peer: join(base, "peer"),
      project: join(base, "notes-" + run.slice(0, 12)),
    };
    for (const dir of Object.values(dirs)) mkdirSync(dir, { mode: 0o700 });
    return { ...dirs, close };
  } catch (error) {
    close();
    throw error;
  }
}
export function assertReady(state: {
  owner: string;
  controller: string;
  organization: string;
  controllerOrganization: string;
  device: string;
  project: string;
  devices: string[];
  projects: string[];
  generation: number;
}) {
  check(state.owner && state.controller && state.owner !== state.controller);
  check(state.organization && state.organization === state.controllerOrganization);
  check(
    state.device && state.generation === 1 && state.devices.length === 1 && state.devices[0] === state.device,
  );
  check(state.project && state.projects.length === 1 && state.projects[0] === state.project);
}

type Credentials = { email: string; password: string };
type Lease = ReturnType<typeof claimDesktop>;
async function openDesktop(
  build: Build,
  lease: Lease,
  owner: Credentials,
  id: string,
  defer: Defer,
  mode: Profile,
) {
  const { root, pin } = assertBuild(build, process.env, mode);
  const { _electron, expect } = await import("@playwright/test");
  const { installedSignIn, installedPath, packageResources, trackDesktopProcess, runtimeCommand } =
    await import("../../apps/desktop/e2e/support/workspace-application.ts");
  const { pidfilePath, readPidfile } = await import("../../apps/desktop/src/main/pidfile.ts");
  const appPath = join(root, "bundle", "desktop");
  const binary = electronBinary();
  const { profile, ocw, home } = lease;
  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    OCW_HOME: ocw,
    OCW_DESKTOP_USER_DATA: profile,
    OCW_RUNTIME_UPDATES: "off",
    TMPDIR: home,
    TEMP: home,
    TMP: home,
    LANG: "en_US.UTF-8",
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    NODE_EXTRA_CA_CERTS: join(root, "proof", "ca.pem"),
  };
  if (process.platform === "linux") {
    for (const key of ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
  }
  writeFileSync(
    join(profile, "update-check.json"),
    JSON.stringify({ checkedAt: new Date().toISOString(), version: null, url: null }),
    { flag: "wx", mode: 0o600 },
  );
  writeFileSync(join(profile, "desktop.json"), JSON.stringify({ version: 1, quickChatShortcut: "off" }), {
    flag: "wx",
    mode: 0o600,
  });
  const application = await _electron.launch({
    cwd: appPath,
    executablePath: binary,
    env,
    timeout: 45_000,
    args: [
      "--disable-background-networking",
      "--disable-component-update",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
      "--ignore-certificate-errors-spki-list=" + pin,
      ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
      appPath,
    ],
  });
  const tracked = trackDesktopProcess(application);
  const pidfile = pidfilePath(ocw);
  let verified = false;
  defer(async () => {
    try {
      if (verified && tracked.active() && readPidfile(pidfile)) {
        await expect
          .poll(() => runtimeCommand(application, "Stop runtime", true), { timeout: 15_000 })
          .toBe(true);
        await expect.poll(() => !readPidfile(pidfile), { timeout: 15_000 }).toBe(true);
      }
    } finally {
      await tracked.close();
      check(!readPidfile(pidfile) && (tracked.child.exitCode !== null || tracked.child.signalCode !== null));
    }
  });
  const info = await application.evaluate(({ app }) => ({
    packaged: app.isPackaged,
    dir: app.getAppPath(),
    profile: app.getPath("userData"),
    exe: process.execPath,
    version: process.versions.electron,
    runtime: process.env.OCW_HOME,
  }));
  check(
    !info.packaged &&
      info.dir === appPath &&
      info.profile === profile &&
      realpathSync(info.exe) === binary &&
      info.runtime === ocw &&
      info.version === local("electron/package.json").version,
  );
  verified = true;
  const start = await application.firstWindow();
  await start.fill("#web-url", build.origin);
  await start.click("summary");
  await start.fill("#api-url", build.origin);
  await start.click("#server-submit");
  await start.click("#pair-skip");
  const next = application.waitForEvent("window");
  await start.click("#open-workspace");
  const page = await next;
  await expect(page).toHaveURL("ocw-app://workspace/login", { timeout: 30_000 });
  await packageResources(page);
  await installedSignIn(page, owner);
  await installedPath(page, "/work-zone");
  await expect(page.getByTestId("workspace-status")).toHaveAttribute("data-state", "open", {
    timeout: 30_000,
  });
  check(await page.evaluate((id) => history.state?.viewer?.split(".")[1] === id, id));
  // The ordinary app can start its own unpaired supervisor at onboarding.
  // Park it before enrolling the sole signed recording peer.
  if (readPidfile(pidfile)) {
    await expect.poll(() => runtimeCommand(application, "Stop runtime", true), deadline).toBe(true);
    await expect.poll(() => !readPidfile(pidfile), deadline).toBe(true);
  }
  return {
    page,
    application,
    assertParked() {
      check(tracked.active() && !readPidfile(pidfile));
    },
  };
}
type Checkpoint = {
  viewer: string;
  login: string;
  session: string;
  device: string;
  project: string;
  attempt: string;
  first: string;
  next: string;
  approval: string;
  seq: number;
};
export function assertRejoined(before: Checkpoint, after: Checkpoint) {
  for (const key of [
    "viewer",
    "login",
    "session",
    "device",
    "project",
    "attempt",
    "first",
    "next",
    "approval",
  ] as const)
    check(before[key] && before[key] === after[key]);
  check(before.seq > 0 && after.seq >= before.seq);
}

// No prompt text chooses a file, an operation or a barrier. Only this worker
// owns these transitions, and only the signed Daemon forwards the events.
export async function createRecordingAdapter(project: string) {
  const { FakeRuntime } = await import("../../apps/local-runtime/src/fake/fake-runtime.ts");
  type Runtime = InstanceType<typeof FakeRuntime>;
  type Start = Parameters<Runtime["start"]>;
  const owned = lstatSync(project);
  const file = "artifact.txt";
  const target = join(project, file);
  const bytes = Buffer.from("Approved rehearsal result.\n");
  const verify = () => {
    const now = lstatSync(project);
    check(
      realpathSync(project) === project &&
        now.isDirectory() &&
        now.dev === owned.dev &&
        now.ino === owned.ino,
    );
  };
  verify();
  class Recording extends FakeRuntime {
    private sink?: Start[1];
    private active?: string;
    private first?: string;
    private next?: string;
    private pending?: string;
    private closed = false;
    private complete = false;
    private running?: string;
    private digest?: string;
    private sharedMessage?: string;
    private sharedDone = false;
    private accepted: string[] = [];
    private control?: { prompt?: string; approval?: string; denied?: boolean };
    armDenial() {
      verify();
      check(this.complete && this.digest && !this.closed && !this.running && !this.control);
      this.control = {};
    }
    get denialRequest() {
      return this.control?.approval;
    }
    verifyDenial(prompt: string, approval: string) {
      verify();
      check(this.control?.denied && this.control.prompt === prompt && this.control.approval === approval);
      check(!this.running && !this.pending && fileDigest(target) === this.digest);
      check(!lstatSync(join(project, "control.txt"), { throwIfNoEntry: false }));
    }
    get dispatches() {
      return this.accepted.slice();
    }
    startSharedStream(first: string) {
      check(!this.closed && this.sink && first && first === this.first && first === this.running);
      check(!this.sharedMessage && !this.pending);
      this.sharedMessage = randomUUID();
      this.sink({
        type: "assistant.delta",
        messageId: this.sharedMessage,
        text: "Checking the notes together.",
      });
      return this.sharedMessage;
    }
    finishSharedStream(first: string) {
      check(!this.closed && this.sink && first && first === this.first && first === this.running);
      check(this.sharedMessage && !this.sharedDone && !this.pending);
      this.sharedDone = true;
      this.sink({
        type: "assistant.message",
        messageId: this.sharedMessage,
        text: "Checking the notes together.",
      });
    }
    get session() {
      return this.active;
    }
    get resultDigest() {
      return this.digest;
    }
    get finished() {
      return this.complete;
    }
    get stopped() {
      return this.closed;
    }

    override activeTurns() {
      return this.running ? 1 : 0;
    }
    override async retireIdle() {
      return this.running ? 0 : super.retireIdle();
    }
    override async interrupt(session: string) {
      if (session !== this.active || !this.running || !this.sink) return;
      const promptId = this.running;
      const pending = this.pending;
      this.pending = undefined;
      if (pending) this.sink({ type: "approval.resolved", approvalId: pending, decision: "deny" });
      this.finish(promptId, false, true);
    }
    override async start(info: Start[0], emit: Start[1]) {
      verify();
      check(
        !this.closed &&
          !this.active &&
          info.sessionId &&
          info.permissionMode === "default" &&
          !info.account &&
          realpathSync(info.cwd) === project,
      );
      this.active = info.sessionId;
      this.sink = emit;
      await super.start(info, emit);
    }
    override async prompt(session: string, prompt: Parameters<Runtime["prompt"]>[1]) {
      verify();
      const id = prompt.promptId;
      check(!this.closed && session === this.active && id && this.sink && prompt.delivery !== "steer");
      if (this.complete) {
        check(this.control && !this.control.prompt && !this.accepted.includes(id) && !this.running);
        this.control.prompt = id;
      } else if (this.first) check(this.digest && id === this.next && id !== this.first);
      else {
        check(!prompt.permissionMode || prompt.permissionMode === "default");
        this.first = id;
      }
      check(!this.running);
      this.accepted.push(id);
      this.running = id;
      this.sink({ type: "prompt.started", promptId: id });
      this.sink({ type: "session.state", status: "running" });
      if (this.control?.prompt === id) {
        const approvalId = randomUUID();
        this.control.approval = this.pending = approvalId;
        this.sink({
          type: "approval.requested",
          approvalId,
          tool: "Write",
          summary: "Write the control result.",
          paths: ["control.txt"],
        });
        if (this.pending === approvalId) this.sink({ type: "session.state", status: "waiting_approval" });
      } else if (id === this.first) {
        this.sink({ type: "assistant.message", messageId: randomUUID(), text: "Reviewing the notes." });
      } else {
        this.complete = true;
        this.finish(id, false);
      }
    }
    requestApproval(first: string, next: string) {
      check(
        !this.closed &&
          this.sink &&
          this.first === first &&
          this.running === first &&
          !this.next &&
          (!this.sharedMessage || this.sharedDone) &&
          first !== next &&
          next,
      );
      this.next = next;
      const id = randomUUID();
      this.pending = id;
      this.sink({
        type: "approval.requested",
        approvalId: id,
        tool: "Write",
        summary: "Write the rehearsal result.",
        paths: [file],
      });
      if (this.pending === id) this.sink({ type: "session.state", status: "waiting_approval" });
      return id;
    }
    override resolveApproval(
      session: string,
      id: string,
      decision: Parameters<Runtime["resolveApproval"]>[2],
    ) {
      if (
        this.closed ||
        session !== this.active ||
        !id ||
        id !== this.pending ||
        (decision !== "once" && decision !== "deny")
      )
        return false;
      this.pending = undefined;
      check(this.sink && this.first);
      this.sink({ type: "approval.resolved", approvalId: id, decision });
      this.sink({ type: "session.state", status: "running" });
      if (this.control?.approval === id) {
        verify();
        check(this.control.prompt);
        this.control.denied = decision === "deny";
        if (!this.control.denied)
          writeFileSync(join(project, "control.txt"), bytes, { flag: "wx", mode: 0o600 });
        this.finish(this.control.prompt, this.control.denied);
        return true;
      }
      if (decision === "once") {
        verify();
        writeFileSync(target, bytes, { flag: "wx", mode: 0o600 });
        check(fileDigest(target) === digest(bytes));
        this.digest = digest(bytes);
        this.sink({ type: "assistant.message", messageId: randomUUID(), text: "The result is ready." });
      }
      this.finish(this.first, decision === "deny");
      return true;
    }
    private finish(promptId: string, isError: boolean, interrupted = false) {
      check(this.sink && promptId === this.running);
      this.running = undefined;
      this.sink({
        type: "prompt.completed",
        promptId,
        usage: { inputTokens: 0, outputTokens: 0 },
        ...(isError ? { isError } : {}),
        ...(interrupted ? { interrupted } : {}),
      });
      this.sink({ type: "session.state", status: "idle" });
    }
    override async stop(session: string) {
      if (session === this.active) {
        await this.interrupt(session);
        this.closed = true;
        this.pending = undefined;
      }
      await super.stop(session);
    }
  }
  return new Recording("claude-code", 0, { findExecutable: () => null });
}

type SignedPair = {
  owner: { api: APIRequestContext; me: { user: { id: string }; organization: { id: string } } };
  controller: { me: { user: { id: string }; organization: { id: string } } };
  runtime: () => Promise<unknown>;
};

async function signedHost(build: Build, lease: Lease, pair: SignedPair, tag: string, defer: Defer) {
  const { origin } = build;
  const { owner, controller: alex } = pair;
  const { expect } = await import("@playwright/test");
  const { DeviceList, ProjectList } = await import("../../packages/contracts/src/device.ts");
  const { pairByDeviceCode } = await import("../../apps/local-runtime/src/pair.ts");
  const { testDeviceSupervisor } = await import("../../apps/local-runtime/src/testing-signed-device.ts");
  // The daemon runs under Node. Keep its Node-only transport implementations
  // out of the browser type graph, as in desktop-continuity.
  type Peer = {
    registry: { add(path: string): Promise<{ name: string }> };
    start(): Promise<void>;
    stop(): Promise<void>;
    isConnected: boolean;
  };
  const { Daemon }: { Daemon: { create(options: unknown): Promise<Peer> } } = await import(
    new URL("../../apps/local-runtime/src/daemon.ts", import.meta.url).href
  );
  const { approveFixtureRequest } = await import("./device-review.ts");
  const name = "Recording " + tag;
  const authority = testDeviceSupervisor(origin);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
  let approved: Promise<boolean> | undefined;
  const pairing = {
    home: lease.peer,
    name,
    serverUrl: origin,
    authority,
    signal,
    out: () => {},
    warn: () => {},
    onReview({ userCode, fingerprint }: { userCode: string; fingerprint: string }) {
      check(!approved);
      approved = approveFixtureRequest(
        owner.api,
        { name, code: userCode, checksum: fingerprint },
        () => !signal.aborted,
      )
        .catch(() => false)
        .then((allowed) => {
          if (!allowed) controller.abort();
          return allowed;
        });
    },
  };
  const paired = await pairByDeviceCode(pairing).finally(() => controller.abort());
  const { deviceId, generation } = paired;
  defer(async () => {
    await ok(await owner.api.delete("/api/v1/devices/" + deviceId));
  });
  check(
    (await approved) &&
      generation === 1 &&
      paired.deviceKeyRef === authority.context.reference &&
      paired.organizationId === owner.me.organization.id,
  );
  const adapter = await pair.runtime();
  check(adapter);
  const daemon = await Daemon.create({
    home: lease.peer,
    authority,
    env: {
      HOME: lease.home,
      CODEX_HOME: join(lease.home, "codex"),
      OCW_RUNTIME_UPDATES: "off",
      OCW_RUNTIME_HOST: "desktop",
    },
    config: { serverUrl: origin, deviceId, deviceKeyRef: authority.context.reference },
    controlSocket: false,
    artifactCa: Buffer.from(readProofFile(join(dirname(dirname(lease.peer)), "proof", "ca.pem"))),
    runtimes: [adapter],
    logger: { info() {}, debug() {}, warn() {}, error() {} },
    link: { backoffMinMs: 50, backoffMaxMs: 100 },
  });
  defer(async () => {
    await daemon.stop();
    check(!daemon.isConnected);
  });
  const registered = await daemon.registry.add(lease.project);
  await daemon.start();
  const projects = async () =>
    ProjectList.parse(await ok(await owner.api.get("/api/v1/projects"))).projects.filter(
      (p) => p.deviceId === deviceId && p.available,
    );
  const devices = async () =>
    DeviceList.parse(await ok(await owner.api.get("/api/v1/devices"))).devices.filter(
      (d) => d.ownerUserId === owner.me.user.id && !d.revokedAt && d.status === "online",
    );
  await expect
    .poll(
      async () => daemon.isConnected && (await projects()).length === 1 && (await devices()).length === 1,
      { timeout: 30_000 },
    )
    .toBe(true);
  const host = (await devices())[0];
  const project = (await projects())[0];
  check(
    project && project.name === registered.name && host && host.name === name && host.hostKind === "desktop",
  );
  check(
    host.runtimes.length === 1 &&
      host.runtimes[0]?.id === "claude-code" &&
      host.runtimes[0].version === "fake" &&
      host.runtimes[0].loggedIn,
  );
  const verify = async () => {
    check(daemon.isConnected);
    assertReady({
      owner: owner.me.user.id,
      controller: alex.me.user.id,
      organization: owner.me.organization.id,
      controllerOrganization: alex.me.organization.id,
      device: deviceId,
      project: project.id,
      generation,
      devices: (await devices()).map((d) => d.id),
      projects: (await projects()).map((p) => p.id),
    });
  };
  await verify();
  return { deviceId, deviceName: name, project, verify };
}
type FileSetup = { profile: ArtifactProfile; admin: APIRequestContext; defer: Defer };

// Private rehearsal setup only. Keep revision checks and exact named permissions
// on the normal audited routes. Never take over a later administrator's change.
export async function prepareArtifactStorage({ profile, admin, defer }: FileSetup) {
  assertArtifactProof(profile);
  const { WorkZonePolicyView } = await import("../../packages/contracts/src/work-zone-policy.ts");
  const path = "/api/v1/work-zone-policy";
  const before = WorkZonePolicyView.parse(await ok(await admin.get(path)));
  check(before.artifactPolicyRevision && before.artifactStorageMode);
  const update = async (mode: "disabled" | "encrypted_only", revision: number) =>
    WorkZonePolicyView.parse(
      await ok(
        await admin.put(path, {
          data: { artifactStorageMode: mode, expectedArtifactPolicyRevision: revision },
        }),
      ),
    );
  const policy =
    before.artifactStorageMode === "disabled"
      ? await update("encrypted_only", before.artifactPolicyRevision)
      : before;
  const ownedRevision = before.artifactPolicyRevision + 1;
  let changed = before.artifactStorageMode === "disabled";
  const restore = async () => {
    if (!changed) return;
    const after = await update("disabled", ownedRevision);
    check(after.artifactStorageMode === "disabled" && after.artifactPolicyRevision === ownedRevision + 1);
    changed = false;
  };
  defer(restore);
  check(policy.artifactStorageMode === "enabled" || policy.artifactStorageMode === "encrypted_only");
  if (changed)
    check(policy.artifactStorageMode === "encrypted_only" && policy.artifactPolicyRevision === ownedRevision);
  return { policy, restore };
}

type FileGrain =
  | "work_session.files_view"
  | "work_session.files_request"
  | "work_session.files_share"
  | "work_session.files_download";
export async function grantArtifactFiles({
  profile,
  admin,
  defer,
  subjectId,
  unitId,
  permissions,
}: FileSetup & {
  subjectId: string;
  unitId: string;
  permissions: readonly FileGrain[];
}) {
  assertArtifactProof(profile);
  const { Id } = await import("../../packages/contracts/src/common.ts");
  const { PermissionRule } = await import("../../packages/contracts/src/organization.ts");
  const { WORK_SESSION_GRAINS: G } = await import("../../packages/contracts/src/permissions.ts");
  const grains = new Set<FileGrain>([G.FILES_VIEW, G.FILES_REQUEST, G.FILES_SHARE, G.FILES_DOWNLOAD]);
  check(
    Id.safeParse(subjectId).success &&
      Id.safeParse(unitId).success &&
      permissions.length &&
      permissions.every((action) => grains.has(action)) &&
      new Set(permissions).size === permissions.length,
  );
  const rules = [];
  const releases: (() => Promise<void>)[] = [];
  for (const permission of permissions) {
    const data = { effect: "allow", permission, subjectKind: "user", subjectId, scopeUnitId: unitId };
    const saved = PermissionRule.parse(await ok(await admin.post("/api/v1/permission-rules", { data })));
    let held = true;
    const remove = async () => {
      if (!held) return;
      await ok(await admin.delete("/api/v1/permission-rules/" + saved.id));
      held = false;
    };
    defer(remove);
    releases.push(remove);
    check(
      saved.subjectId === subjectId &&
        saved.subjectKind === "user" &&
        saved.scopeUnitId === unitId &&
        saved.tool === null &&
        saved.pathPrefix === null &&
        saved.effect === "allow" &&
        saved.permission === permission,
    );
    rules.push(saved);
  }
  return {
    rules,
    revoke: async () => {
      for (const release of releases) await release();
    },
  };
}

export type Scene = {
  unitId: string;
  page: Page;
  team: Awaited<ReturnType<typeof artifactActors>>;
  host: Awaited<ReturnType<typeof signedHost>> & {
    recorder: Awaited<ReturnType<typeof createRecordingAdapter>>;
  };
  defer: Defer;
};
type Receipt = { seq: number; event: SessionEvent };
type TurnIds = Pick<Checkpoint, "first" | "next" | "approval">;

// A locally accepted command is not a completion. Require the persisted,
// ordered events in an authorized session detail response.
export function assertTerminalReceipts(events: Receipt[], ids: TurnIds) {
  const receipts: string[] = [];
  let previous = 0;
  for (const { seq, event } of events) {
    check(seq > previous);
    previous = seq;
    switch (event.type) {
      case "prompt.started":
      case "prompt.completed":
        if (event.type === "prompt.completed") check(!event.interrupted && !event.isError);
        receipts.push(event.type + ":" + event.promptId);
        break;
      case "approval.requested":
      case "approval.resolved":
        if (event.type === "approval.resolved") check(event.decision === "once");
        receipts.push(event.type + ":" + event.approvalId);
        break;
    }
  }
  check(
    receipts.join(" ") ===
      [
        "prompt.started:" + ids.first,
        "approval.requested:" + ids.approval,
        "approval.resolved:" + ids.approval,
        "prompt.completed:" + ids.first,
        "prompt.started:" + ids.next,
        "prompt.completed:" + ids.next,
      ].join(" "),
  );
}

const deadline = { timeout: 30_000 };
async function observeController(page: Page, session: string) {
  const { ServerFrame } = await import("../../packages/contracts/src/realtime.ts");
  const seen = { joins: 0, closes: 0 };
  page.on("websocket", (socket) => {
    let subscribed = false;
    socket.on("framereceived", ({ payload }) => {
      if (subscribed || typeof payload !== "string" || !payload.startsWith("{")) return;
      const frame = ServerFrame.safeParse(JSON.parse(payload)).data;
      if (frame?.op === "subscribed" && frame.topic === "ws:" + session) {
        subscribed = true;
        seen.joins++;
      }
    });
    socket.on("close", () => {
      if (subscribed) seen.closes++;
    });
  });
  return seen;
}

type FirstView = {
  session: Pick<WorkSession, "id" | "status">;
  prompts: Pick<WorkPrompt, "id" | "workSessionId" | "status" | "authorUserId" | "attemptId">[];
};

export async function waitForFirstWriter(
  host: {
    recorder: {
      readonly session: string | undefined;
      readonly dispatches: readonly string[];
      readonly stopped: boolean;
      readonly finished: boolean;
      activeTurns(): number;
    };
    verify(): Promise<void>;
  },
  read: () => Promise<FirstView>,
  session: string,
  owner: string,
) {
  const { expect } = await import("@playwright/test");
  // Dispatch marks the session running before the signed host receives
  // the command. Wait for the matching prompt.started projection as well.
  const { recorder } = host;
  let firstId: string | undefined;
  let attempt: string | undefined;
  await expect
    .poll(async () => {
      const view = await read();
      check(
        view.session.id === session &&
          recorder.session === session &&
          !recorder.stopped &&
          !recorder.finished,
      );
      const dispatches = recorder.dispatches;
      const writers = recorder.activeTurns();
      check(view.prompts.length <= 1 && dispatches.length <= 1 && writers <= 1);
      const prompt = view.prompts[0];
      if (!prompt) return false;
      check(prompt.workSessionId === session && prompt.authorUserId === owner);
      firstId ??= prompt.id;
      check(firstId === prompt.id && (!dispatches.length || dispatches[0] === firstId));
      if (
        view.session.status !== "running" ||
        prompt.status !== "running" ||
        writers !== 1 ||
        dispatches.length !== 1
      )
        return false;
      check(prompt.attemptId);
      attempt = prompt.attemptId;
      return true;
    }, deadline)
    .toBe(true);
  check(firstId && attempt);
  await host.verify();
  check(
    recorder.session === session &&
      recorder.activeTurns() === 1 &&
      recorder.dispatches.length === 1 &&
      recorder.dispatches[0] === firstId,
  );
  return { firstId, attempt };
}

export async function queueDesktopTurn({ page, team, host, defer }: Scene) {
  const { expect } = await import("@playwright/test");
  const { MeResponse } = await import("../../packages/contracts/src/identity.ts");
  const { WORK_SESSION_GRAINS: G } = await import("../../packages/contracts/src/permissions.ts");
  const { WorkSessionDetail, WorkSessionParticipant, WorkPrompt } = await import(
    "../../packages/contracts/src/work-session.ts"
  );
  const { newSessionDialog, pickFolder, pickAgentModel, pickMode, typeFirstPrompt } = await import(
    "./new-session.ts"
  );
  const { owner, alex, approver, nonReader, origin } = team;
  const { recorder, deviceId, project } = host;
  const { workspaceViewerKey } = await import("../../packages/contracts/src/desktop-operations.ts");
  const desktopLogin = await page.evaluate(() => history.state?.viewer?.split(".")[0]);
  check(
    desktopLogin && ![owner.me.sessionId, alex.me.sessionId, approver.me.sessionId].includes(desktopLogin),
  );
  const viewer = workspaceViewerKey({
    sessionId: desktopLogin,
    userId: owner.me.user.id,
    organizationId: owner.me.organization.id,
  });
  check(await page.evaluate((key) => history.state?.viewer === key, viewer));
  await page.getByTestId("new-session").click();
  const dialog = newSessionDialog(page);
  await expect(dialog.getByTestId("chip-folder")).toBeVisible(deadline);
  await pickFolder(page, project.name);
  const steps = ["A1"];
  await pickAgentModel(page, "claude-code");
  await pickMode(page, "Ask first");
  await typeFirstPrompt(page, "Review the notes.");
  await expect(dialog.getByTestId("start-session")).toBeEnabled(deadline);
  await dialog.getByTestId("start-session").click();
  await expect.poll(() => Boolean(recorder.session), deadline).toBe(true);
  const session = recorder.session;
  check(session);
  const path = "/api/v1/work-sessions/" + session;
  const url = origin + "/work-zone/" + session;
  const detail = async (api: APIRequestContext) => {
    const view = WorkSessionDetail.parse(
      await ok(await api.get(origin + path, { headers: { origin }, maxRedirects: 0 })),
    );
    const s = view.session;
    check(
      s.id === session &&
        s.deviceId === deviceId &&
        s.deviceOnline &&
        s.projectId === project.id &&
        s.createdBy === owner.me.user.id,
    );
    check(s.runtime === "claude-code" && s.permissionMode === "default" && !s.worktree);
    return view;
  };
  defer(async () => {
    await ok(await owner.api.post(path + "/archive", { data: {} }));
    await expect.poll(() => recorder.stopped, deadline).toBe(true);
  });
  await expect.poll(() => page.evaluate(() => history.state?.href), deadline).toBe("/work-zone/" + session);
  const initialWriter = await waitForFirstWriter(host, () => detail(owner.api), session, owner.me.user.id);
  steps.push("A2");
  const assignment = WorkSessionParticipant.parse(
    await ok(
      await owner.api.put(path + "/participants/" + alex.me.user.id + "/template", {
        data: { template: "collaborator", expectedRevision: 0 },
      }),
    ),
  );
  check(
    assignment.sessionId === session &&
      assignment.userId === alex.me.user.id &&
      assignment.revision === 1 &&
      assignment.template === "collaborator",
  );
  check((await nonReader.api.get(path)).status() === 404);
  const seen = await observeController(alex.page, session);
  await alex.page.goto(url);
  await expect.poll(() => seen.joins, deadline).toBeGreaterThan(0);
  for (const client of [page, alex.page]) {
    await expect(client.getByTestId("session-view")).toHaveAttribute("data-status", "running", deadline);
    await expect(client.getByTestId("assistant-message")).toContainText("Reviewing the notes.", deadline);
  }
  const initial = await detail(alex.context.request);
  check(
    initial.viewerCan?.includes(G.QUEUE) &&
      initial.viewerCan.includes(G.PROMPT) &&
      initial.viewerCan.includes(G.FILES_VIEW) &&
      !initial.viewerCan.includes(G.FILES_DOWNLOAD),
  );
  const first = initial.prompts[0];
  check(
    initial.prompts.length === 1 && first?.status === "running" && first.authorUserId === owner.me.user.id,
  );
  const firstOwner = (await detail(owner.api)).prompts[0];
  check(firstOwner?.attemptId && firstOwner.id === first.id && firstOwner.status === "running");
  check(firstOwner.id === initialWriter.firstId && firstOwner.attemptId === initialWriter.attempt);
  check(!first.attemptId || first.attemptId === firstOwner.attemptId);
  check(recorder.activeTurns() === 1 && recorder.dispatches[0] === first.id);
  steps.push("A3");
  const clients = [page, alex.page];
  const documents = await Promise.all(clients.map((client) => client.evaluateHandle(() => document)));
  const message = recorder.startSharedStream(first.id);
  for (const client of clients) {
    const streaming = client
      .getByTestId("assistant-message")
      .filter({ has: client.getByTestId("streaming-caret") });
    await expect(streaming).toHaveText("Checking the notes together.", deadline);
    await expect(streaming.getByTestId("streaming-caret")).toBeVisible(deadline);
  }
  recorder.finishSharedStream(first.id);
  const answer = (client: Page) =>
    client.getByTestId("assistant-message").filter({ hasText: "Checking the notes together." });
  for (const client of clients) {
    await expect(answer(client)).toHaveCount(1, deadline);
    await expect(answer(client).getByTestId("streaming-caret")).toHaveCount(0, deadline);
  }
  steps.push("A4");
  await alex.page.getByTestId("composer").fill("Check the result.");
  const [response] = await Promise.all([
    alex.page.waitForResponse(
      (r) => r.url() === origin + path + "/prompts" && r.request().method() === "POST",
      deadline,
    ),
    alex.page.getByTestId("send-prompt").press("Enter"),
  ]);
  check(response.status() === 200);
  const next = WorkPrompt.parse(await response.json());
  check(next.status === "queued" && next.authorUserId === alex.me.user.id && next.workSessionId === session);
  check(next.requestedMode === "queue" && !next.dispatchedAt && next.id !== first.id);
  for (const client of clients) {
    await expect(client.getByTestId("timeline-queued")).toHaveCount(1, deadline);
    await expect(client.getByTestId("timeline-queued")).toHaveAttribute("data-prompt-id", next.id, deadline);
    await expect(client.getByTestId("session-view")).toHaveAttribute("data-status", "running", deadline);
  }
  async function checkpoint(approval: string) {
    const me = MeResponse.parse(
      await ok(await alex.context.request.get(origin + "/api/v1/me", { maxRedirects: 0 })),
    );
    const view = await detail(alex.context.request);
    const [current, queued] = view.prompts;
    check(me.user.id === alex.me.user.id && me.sessionId === alex.me.sessionId);
    // The detail route withholds execution targets from controllers who
    // cannot steer or interrupt. Bind that same public prompt to the active
    // owner's target without granting the collaborator either permission.
    const authoritative = (await detail(owner.api)).prompts[0];
    check(
      authoritative?.status === "running" && authoritative.id === firstOwner?.id && authoritative.attemptId,
    );
    check(authoritative.attemptId === firstOwner.attemptId);
    check(
      current?.status === "running" &&
        current.id === authoritative.id &&
        (!current.attemptId || current.attemptId === authoritative.attemptId) &&
        queued?.status === "queued" &&
        queued.id === next.id,
    );
    check(
      view.prompts.length === 2 &&
        queued.authorUserId === me.user.id &&
        !queued.dispatchedAt &&
        view.session.queuedCount === 1,
    );
    return {
      viewer: me.user.id,
      login: me.sessionId,
      device: view.session.deviceId,
      project: view.session.projectId,
      session: view.session.id,
      attempt: authoritative.attemptId,
      first: current.id,
      next: queued.id,
      approval,
      seq: view.lastSeq,
    };
  }
  const before = await checkpoint("");
  async function pending(client: Page, api: APIRequestContext) {
    const view = await detail(api);
    const [active, queued] = view.prompts;
    check(view.prompts.length === 2 && view.session.status === "running");
    check(active?.status === "running" && active.id === before.first);
    check(!active.attemptId || active.attemptId === before.attempt);
    check(queued?.status === "queued" && queued.id === before.next);
    const started = view.events.filter(({ event }) => event.type === "prompt.started");
    const answers = view.events.filter(
      ({ event }) => event.type === "assistant.message" && event.messageId === message,
    );
    const start = started[0];
    const shared = answers[0];
    check(
      started.length === 1 && start?.event.type === "prompt.started" && start.event.promptId === active.id,
    );
    check(answers.length === 1 && shared?.event.type === "assistant.message");
    check(!shared.event.attemptId || shared.event.attemptId === before.attempt);
    await expect(answer(client)).toHaveAttribute("data-answer-seq", String(shared.seq), deadline);
    return {
      session: view.session.id,
      device: view.session.deviceId,
      attempt: active.attemptId ?? shared.event.attemptId ?? before.attempt,
      first: active.id,
      next: queued.id,
      firstAuthor: active.authorUserId,
      nextAuthor: queued.authorUserId,
      queued: view.session.queuedCount,
      dispatched: queued.dispatchedAt !== null,
      messageSeq: shared.seq,
      firstSeq: start.seq,
    };
  }
  const desktop = await pending(page, owner.api);
  const web = await pending(alex.page, alex.context.request);
  for (const doc of documents) {
    check(await doc.evaluate((same) => same === document));
    await doc.dispose();
  }
  check(!seen.closes && (await page.evaluate((key) => history.state?.viewer === key, viewer)));
  await host.verify();
  const live = {
    owner: owner.me.user.id,
    controller: alex.me.user.id,
    desktop,
    web,
    dispatches: recorder.dispatches,
    writers: recorder.activeTurns(),
  };
  return { before, checkpoint, detail, first, next, seen, path, url, session, live, steps };
}

export type QueuedTurn = Awaited<ReturnType<typeof queueDesktopTurn>>;

export async function approveDesktopTurn(
  { team, host }: Scene,
  turn: QueuedTurn,
  beforeDecision?: (approval: string) => Promise<void>,
) {
  const { expect } = await import("@playwright/test");
  const { alex, owner, approver, origin } = team;
  const { recorder } = host;
  const { before, checkpoint, detail, first, next, seen, path, url } = turn;
  const { joins, closes } = seen;
  await alex.context.setOffline(true);
  try {
    await expect.poll(() => seen.closes, deadline).toBeGreaterThan(closes);
    await host.verify();
    before.approval = recorder.requestApproval(first.id, next.id);
    await approver.page.goto(url);
    await expect(approver.page.getByTestId("approve-once")).toBeEnabled(deadline);
    const view = await detail(approver.context.request);
    const pending = view.approvals[0];
    check(
      view.approvals.length === 1 &&
        pending?.id === before.approval &&
        pending.canDecide &&
        pending.status === "pending" &&
        pending.request.tool === "Write" &&
        pending.request.paths.length === 1 &&
        pending.request.paths[0] === "artifact.txt",
    );
    check(view.prompts[0]?.attemptId === before.attempt && !recorder.resultDigest);
    await expect(alex.page.getByTestId("approval-banner")).toHaveCount(0);
  } finally {
    await alex.context.setOffline(false);
  }
  await expect.poll(() => seen.joins, deadline).toBeGreaterThan(joins);
  await expect(alex.page.getByTestId("approval-banner")).toBeVisible(deadline);
  await expect(alex.page.getByTestId("approve-once")).toHaveCount(0);
  const recovered = await detail(alex.context.request);
  const pending = recovered.approvals[0];
  check(
    pending &&
      recovered.approvals.length === 1 &&
      pending.status === "pending" &&
      !pending.canDecide &&
      !pending.request.paths.length,
  );
  const after = await checkpoint(pending.id);
  assertRejoined(before, after);
  check(after.seq > before.seq && !recorder.resultDigest);
  if (beforeDecision) await beforeDecision(pending.id);
  await host.verify();
  const [decision] = await Promise.all([
    approver.page.waitForResponse(
      (r) => r.request().method() === "POST" && r.url() === origin + path + "/approvals/" + before.approval,
      deadline,
    ),
    approver.page.getByTestId("approve-once").press("Enter"),
  ]);
  check(decision.status() === 200);
  const { WorkApproval } = await import("../../packages/contracts/src/work-session.ts");
  const resolved = WorkApproval.parse(await decision.json());
  check(
    resolved.workSessionId === turn.session &&
      resolved.id === before.approval &&
      resolved.status === "approved",
  );
  check(resolved.decision === "once" && resolved.decidedBy === owner.me.user.id);
  await expect
    .poll(async () => {
      const view = await detail(owner.api);
      return (
        view.session.status === "idle" &&
        view.prompts.length === 2 &&
        view.prompts.every((p) => p.status === "completed")
      );
    }, deadline)
    .toBe(true);
  for (const reader of [owner.api, alex.context.request]) {
    const view = await detail(reader);
    const approval = view.approvals[0];
    check(
      view.session.queuedCount === 0 && view.prompts[0]?.id === first.id && view.prompts[1]?.id === next.id,
    );
    check(
      approval?.id === before.approval &&
        approval.status === "approved" &&
        approval.decision === "once" &&
        approval.decidedBy === owner.me.user.id,
    );
    assertTerminalReceipts(view.events, before);
  }
  check(recorder.finished && recorder.resultDigest && !recorder.stopped);
  await host.verify();
  return resolved.decidedBy;
}

async function shareRecordedFile({ page, team, host }: Scene) {
  const { expect } = await import("@playwright/test");
  const { SessionArtifactList } = await import("../../packages/contracts/src/session-artifacts.ts");
  const { recorder } = host;
  const { owner, alex, origin } = team;
  check(recorder.finished && recorder.session && recorder.resultDigest);
  const name = "artifact.txt";
  const path = "/api/v1/work-sessions/" + recorder.session + "/artifacts";
  const list = async () => SessionArtifactList.parse(await ok(await owner.api.get(path)));
  check((await list()).items.length === 0);
  const open = async (client: Page) => {
    const panel = client.getByTestId("session-panel");
    if (!(await panel.count()))
      await client
        .getByTestId("session-header")
        .getByTestId(/^(?:tab|open)-queue$/u)
        .press("Enter", deadline);
    await panel.getByRole("tab", { name: "Files", exact: true }).press("Enter", deadline);
    await expect(panel).toHaveAttribute("data-panel", "files", deadline);
    return panel.getByRole("region", { name: "Session files", exact: true });
  };
  const files = await open(page);
  const checkout = page.getByTestId("files-panel");
  await checkout.getByRole("searchbox").fill(name, deadline);
  await checkout.getByRole("button", { name, exact: true }).press("Enter", deadline);
  await checkout.getByRole("button", { name: "Share file", exact: true }).press("Enter", deadline);
  const recipient = checkout.getByRole("checkbox", { name: new RegExp(alex.me.user.id, "u") });
  await expect(recipient).not.toBeChecked();
  await recipient.press("Space");
  await expect(recipient).toBeChecked();
  check((await list()).items.length === 0);
  await checkout.getByRole("button", { name: "Confirm share", exact: true }).press("Enter", deadline);
  await expect(files.getByRole("heading", { name, exact: true })).toBeVisible(deadline);
  const { items } = await list();
  const item = items[0];
  const share = item?.shares?.find((s) => s.recipientId === alex.me.user.id);
  check(
    items.length === 1 &&
      item?.filename === name &&
      item.canShare &&
      item.canDownload &&
      share?.state === "active",
  );
  const other = await open(alex.page);
  await expect(other.getByRole("heading", { name, exact: true })).toBeVisible(deadline);
  await expect(other.getByRole("button", { name: "Download", exact: true })).toHaveCount(0);
  for (const region of [files, other]) {
    // The list refreshes after the share; a press while it is busy reaches a disabled button.
    const preview = region.getByRole("button", { name: "Preview", exact: true });
    await expect(preview).toBeEnabled(deadline);
    await preview.press("Enter", deadline);
    const close = region.getByRole("button", { name: "Close preview", exact: true });
    await expect(close).toBeFocused(deadline);
    // This fixture is deliberately shorter than the derivative disclosure limit.
    await expect(region.locator("pre")).toHaveText(
      `Short document (${item.sizeBytes} bytes). Contents omitted.`,
      deadline,
    );
    if (region === files) await close.press("Escape");
  }
  const request = async (action: "preview" | "download") => {
    const reply = await alex.context.request.post(origin + path + "/" + item.artifactId + "/links", {
      headers: { origin },
      maxRedirects: 0,
      data: { action, version: item.version },
    });
    try {
      return reply.status();
    } finally {
      await reply.dispose();
    }
  };
  check((await request("download")) === 404);
  await files.getByText("Manage access", { exact: true }).press("Enter", deadline);
  await files.getByRole("combobox").selectOption(alex.me.user.id);
  await files.getByRole("button", { name: "Revoke access", exact: true }).press("Enter", deadline);
  await expect
    .poll(async () => {
      const current = (await list()).items.find(
        (i) => i.artifactId === item.artifactId && i.version === item.version,
      );
      return (
        current?.shares?.some(
          (s) => s.shareId === share.shareId && s.generation === share.generation && s.state === "revoked",
        ) ?? false
      );
    }, deadline)
    .toBe(true);
  await expect(other.locator("pre")).toHaveCount(0, deadline);
  await expect(other.getByRole("heading", { name, exact: true })).toHaveCount(0, deadline);
  return (await request("preview")) === 404;
}

async function checkNativeSave(
  { page, host, defer }: Scene,
  application: Awaited<ReturnType<typeof openDesktop>>["application"],
  home: string,
) {
  assertArtifactProof("desktop");
  const { expect } = await import("@playwright/test");
  const dir = join(home, "private-downloads");
  defer(claimDirectory(dir));
  const first = join(dir, "saved.txt");
  const second = join(dir, "cancelled.txt");
  const primary = await application.browserWindow(page);
  const id: number = await primary.evaluate((win) => win.id);
  // The test owns just the dialog response in this verified, unpackaged
  // process. Publication, IPC and authorization all run in the real app.
  const chooser = await application.evaluateHandle(
    ({ app, BrowserWindow, dialog }, target) => {
      const win = BrowserWindow.fromId(target.id);
      if (app.isPackaged || !win || win.webContents.getURL() !== "ocw-app://workspace/login")
        throw new Error("Invalid rehearsal window");
      let count = 0;
      let released = false;
      const pause = Promise.withResolvers<void>();
      const original = dialog.showSaveDialog;
      Object.assign(dialog, {
        showSaveDialog: async (parent: unknown, options?: { title?: string; defaultPath?: string }) => {
          if (
            parent !== win ||
            win.isDestroyed() ||
            win.webContents.getURL() !== "ocw-app://workspace/login" ||
            options?.title !== "Save a workspace file" ||
            options.defaultPath !== "artifact.txt" ||
            ++count > 2
          )
            throw new Error("Unexpected save dialog");
          if (count === 1) return { canceled: false, filePath: target.first };
          await pause.promise;
          released = true;
          return { canceled: false, filePath: target.second };
        },
      });
      return {
        count: () => count,
        release: async () => {
          if (count !== 2 || !win.isDestroyed()) throw new Error("Window still active");
          pause.resolve();
          await new Promise<void>((resolve) => setImmediate(resolve));
          return released;
        },
        restore: () => {
          dialog.showSaveDialog = original;
          pause.resolve();
        },
      };
    },
    { id, first, second },
  );
  try {
    const files = page.getByRole("region", { name: "Session files", exact: true });
    const download = files.getByRole("button", { name: "Download", exact: true });
    await expect(download).toBeEnabled(deadline);
    await download.press("Enter", deadline);
    await expect.poll(() => chooser.evaluate((dialog) => dialog.count()), deadline).toBe(1);
    await expect(files.getByRole("status")).toHaveText("Download started.", deadline);
    check(readdirSync(dir).join() === "saved.txt" && (lstatSync(first).mode & 0o777) === 0o600);
    const savedDigestMatchesHost = fileDigest(first) === host.recorder.resultDigest;
    await download.press("Enter", deadline);
    await expect.poll(() => chooser.evaluate((dialog) => dialog.count()), deadline).toBe(2);
    await Promise.all([page.waitForEvent("close", deadline), primary.evaluate((win) => win.destroy())]);
    check(await chooser.evaluate((dialog) => dialog.release()));
    const closedWindowLeftNoFile =
      page.isClosed() &&
      readdirSync(dir).join() === "saved.txt" &&
      fileDigest(first) === host.recorder.resultDigest;
    return { savedDigestMatchesHost, closedWindowLeftNoFile };
  } finally {
    await chooser.evaluate((dialog) => dialog.restore());
    await chooser.dispose();
    await primary.dispose();
  }
}

async function withVerifiedLease<T>(
  profile: Profile,
  run: (manifest: Build, lease: Lease, defer: Defer) => Promise<T>,
) {
  const proof = assertArtifactProof(profile);
  const root = proof.root;
  const manifest = JSON.parse(readProofFile(join(root, "proof", "bundle.json"))) as Build;
  const ca = readProofFile(join(root, "proof", "ca.pem"));
  const verify = () =>
    assertBuild(measureBuild(root, electronBinary(), { ...manifest, ca }), process.env, profile);
  assertBuild(manifest, process.env, profile);
  verify();
  const { verifyArtifactTls } = await import(
    new URL("../../scripts/gate/artifact-tls.mjs", import.meta.url).href
  );
  check((await verifyArtifactTls(manifest.origin, ca)) === proof.pin);
  return withArtifactResources(async (defer) => {
    const lease = claimDesktop(manifest, process.env, profile);
    defer(lease.close);
    const result = await run(manifest, lease, defer);
    verify();
    return result;
  });
}

// Scenario B keeps both of its existing chat logins. It gets exactly the
// signed host and project under the same sealed bundle and exclusive lease.
export async function withComposeHost<T>(
  pair: SignedPair,
  run: (
    host: Awaited<ReturnType<typeof signedHost>> & {
      file: string;
      sizeBytes: number;
      sha256: string;
    },
    defer: Defer,
  ) => Promise<T>,
) {
  return withVerifiedLease("compose", async (manifest, lease, defer) => {
    const file = "artifact.txt";
    const target = join(lease.project, file);
    writeFileSync(target, "Reviewed project result.\n", { flag: "wx", mode: 0o600 });
    const bytes = readFileSync(target);
    const sha256 = digest(bytes);
    const host = await signedHost(manifest, lease, pair, randomUUID().slice(0, 12), defer);
    const result = await run({ ...host, file, sizeBytes: bytes.length, sha256 }, defer);
    check(fileDigest(target) === sha256);
    return result;
  });
}

async function verifiedDesktop<T>(
  browser: Browser,
  profile: Profile,
  width: 390 | 1440,
  run: (scene: Scene, shell: Awaited<ReturnType<typeof openDesktop>>, home: string) => Promise<T>,
) {
  return withVerifiedLease(profile, async (manifest, lease, defer) => {
    const team = await artifactActors(browser, defer, profile, width);
    const shell = await openDesktop(manifest, lease, team.owner.user, team.owner.me.user.id, defer, profile);
    shell.assertParked();
    const recorder = await createRecordingAdapter(lease.project);
    const pair = { owner: team.owner, controller: team.alex, runtime: async () => recorder };
    const host = { ...(await signedHost(manifest, lease, pair, team.tag, defer)), recorder };
    const unitId = await bindArtifactProject(team, host.deviceId, host.project.id, defer);
    await host.verify();
    const result = await run({ team, host, page: shell.page, defer, unitId }, shell, lease.home);
    shell.assertParked();
    return result;
  });
}

export async function withArtifactDesktop<T>(
  browser: Browser,
  profile: Profile,
  width: 390 | 1440,
  run: (scene: Scene) => Promise<T>,
) {
  return verifiedDesktop(browser, profile, width, (scene) => run(scene));
}

export async function runArtifactDesktop(browser: Browser) {
  return verifiedDesktop(browser, "desktop", 1440, async (scene, shell, home) => {
    const { WORK_SESSION_GRAINS: G } = await import("../../packages/contracts/src/permissions.ts");
    const setup = { profile: "desktop" as const, admin: scene.team.admin, defer: scene.defer };
    await prepareArtifactStorage(setup);
    await grantArtifactFiles({
      ...setup,
      subjectId: scene.team.owner.me.user.id,
      unitId: scene.unitId,
      permissions: [G.FILES_VIEW, G.FILES_REQUEST, G.FILES_SHARE, G.FILES_DOWNLOAD],
    });
    const { assertLiveQueue } = await import("./scenario-a.ts");
    const turn = await queueDesktopTurn(scene);
    assertLiveQueue(turn.live);
    await approveDesktopTurn(scene, turn);
    const revokedPreviewDenied = await shareRecordedFile(scene);
    const saved = await checkNativeSave(scene, shell.application, home);
    await scene.host.verify();
    return { ...saved, revokedPreviewDenied, sameLiveTurn: true };
  });
}
