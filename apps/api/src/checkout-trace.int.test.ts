import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import {
  WORK_SESSION_GRAINS as G,
  LOCAL_CONTROL_PROOF_MS,
  type PromptPayload,
  type ResumeCursor,
  WorkSessionDetail,
} from "@ocw/contracts";
import type { LocalControlAuthority } from "@ocw/contracts/local-control-proof";
import { sql } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { compareContinuity } from "../../desktop/e2e/support/desktop-continuity";
import { authenticatedControlRequest, controlSocketPath } from "../../desktop/src/main/control-client";
import { DesktopOwnership, pidfilePath } from "../../desktop/src/main/pidfile";
import { bindPower } from "../../desktop/src/main/power";
import { DaemonSupervisor } from "../../desktop/src/main/supervisor";
import {
  Daemon,
  type EventSink,
  FakeRuntime,
  repoInfo,
  type StartSessionOptions,
} from "../../local-runtime/src/index";
import { type PairingReview, pairByDeviceCode } from "../../local-runtime/src/pair";
import { testControlHost } from "../../local-runtime/src/testing-control";
import { testDeviceSupervisor } from "../../local-runtime/src/testing-signed-device";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "./testing";
import { eventually, FakeDevice } from "./testing-device";
import { approveTestDevice } from "./testing-device-grant";
import { grantSessionActions } from "./testing-work-session-core";
import { grantWorkHost, invite, pairDevice, setAudience, settled, shareDevice } from "./testing-workzone";

class RecordingRuntime extends FakeRuntime {
  readonly launches: Array<{ mode: string; original: boolean; pid: number }> = [];
  approvalSession?: string;
  readonly turns: Array<{ id: string; mode: string | undefined; pid: number }> = [];
  readonly sinks = new Map<string, EventSink>();
  readonly directories = new Map<string, string>();
  readonly launch = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();
  readonly holds: Array<PromiseWithResolvers<void>> = [];
  constructor(
    private readonly original: string,
    adapter: "claude-code" | "codex" = "claude-code",
  ) {
    super(adapter, 0);
  }
  override async start(options: StartSessionOptions, sink: EventSink) {
    const info = await repoInfo(options.cwd);
    appendFileSync(join(options.cwd, "launches"), "1");
    this.directories.set(options.sessionId, realpathSync(options.cwd));
    this.launches.push({
      mode: options.permissionMode,
      original: info.headSha === this.original,
      pid: process.pid,
    });
    if (this.launches.length === 1) {
      this.launch.resolve();
      await this.release.promise;
    }
    this.sinks.set(options.sessionId, sink);
    await super.start(options, sink);
  }
  override async prompt(sessionId: string, prompt: PromptPayload) {
    const emit = this.sinks.get(sessionId)!;
    this.turns.push({ id: prompt.promptId, mode: prompt.permissionMode, pid: process.pid });
    if (sessionId === this.approvalSession) return super.prompt(sessionId, prompt);
    emit({ type: "prompt.started", promptId: prompt.promptId });
    await this.holds[this.turns.length - 1]?.promise;
    emit({ type: "assistant.message", messageId: randomUUID(), text: "Synthetic answer" });
    emit({ type: "prompt.completed", promptId: prompt.promptId, usage: { inputTokens: 7, outputTokens: 3 } });
  }
}

let stack: TestStack;
let owner: TestClient;
let member: TestClient;
let organizationId: string;
let memberId: string;
let ownerId: string;
let home: string;
let project: string;
let git: (...args: string[]) => string;
let projectId: string;
let deviceId: string;
let runtime: RecordingRuntime;
let daemon: Daemon;

beforeAll(() => {
  testControlHost().install();
});

// One disposable enrollment per stack. Each lookup and decision consumes
// the ordinary owner's shared pairing budget. No policy is disabled here.
beforeEach(async () => {
  stack = await startTestStack({ useListenerOrigin: true });
  expect(stack.env.OCW_PUBLIC_API_URL).toBe(stack.baseUrl);
  owner = new TestClient(stack.baseUrl);
  const setup = await owner.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Workspace owner",
    email: "operator@example.test",
    password: "a-test-only-password",
    orgName: "Checkout fixture",
  });
  expect(setup.status).toBe(200);
  organizationId = (setup.body!.organization as { id: string }).id;
  ownerId = (setup.body!.user as { id: string }).id;
  ({ client: member, userId: memberId } = await invite(
    stack,
    owner,
    "author@example.test",
    "Author",
    "developer",
  ));
}, 180_000);

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-trace-")));
  project = join(home, `work-${randomUUID()}`);
  mkdirSync(project);
  git = (...args: string[]) =>
    execFileSync(
      process.env.OCW_TEST_FOLDER_GIT ?? "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=workspace@example.test",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      {
        cwd: project,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: devNull,
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    ).trim();
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  runtime = new RecordingRuntime(git("rev-parse", "HEAD"));
});

// The manually bound peer below needs no second device. Other cases use the signed daemon.
async function startDaemon(desktop?: LocalControlAuthority, alias?: string) {
  const profile = join(home, "profile");
  const authority = testDeviceSupervisor(stack.baseUrl);
  const name = "Checkout peer";
  let decide: Promise<void> | undefined;
  const options = {
    home: profile,
    serverUrl: stack.baseUrl,
    authority,
    name,
    onReview: ({ userCode }: PairingReview) => {
      decide = approveTestDevice(owner, userCode, name).then(() => undefined);
      void decide.catch(() => {});
    },
    out() {},
    warn() {},
    sleep: async (ms: number) => {
      if (!decide) throw new Error("Pairing review unavailable");
      await decide;
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
  };
  const paired = await pairByDeviceCode(options);
  deviceId = paired.deviceId;
  daemon = await Daemon.create({
    home: profile,
    env: {
      CODEX_HOME: join(home, "codex"),
      ...(desktop ? { OCW_RUNTIME_HOST: "desktop", OCW_APP_VERSION: "1.0.0" } : {}),
    },
    authority,
    config: { serverUrl: stack.baseUrl, deviceId, deviceKeyRef: authority.context.reference },
    controlSocket: desktop ? controlSocketPath(profile) : false,
    runtimes: [runtime],
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    link: { backoffMinMs: 50, backoffMaxMs: 100 },
  });
  if (desktop) {
    // Inject only the launch material in this test process. The real listener, proof
    // and supervisor read the private receipt and check the current installation.
    const launch = (daemon as unknown as { management: LocalControlAuthority }).management;
    Object.assign(launch, desktop);
    writeFileSync(
      pidfilePath(profile),
      JSON.stringify({
        phase: "daemon",
        pid: process.pid,
        instanceId: desktop.instanceId,
        startedAt: new Date().toISOString(),
      }),
      { flag: "wx", mode: 0o600 },
    );
  }
  const local = await daemon.registry.add(project);
  const nested = alias && (await daemon.registry.add(alias, `alias-${local.name}`));
  await daemon.start();
  projectId = await eventually(async () => {
    const response = await owner.request("GET", "/api/v1/projects");
    const projects = response.body?.projects as Array<{ id: string; name: string }>;
    return projects.find((p) => p.name === local.name)?.id;
  });
  await shareDevice(owner, deviceId, memberId, "plan");
  if (nested)
    return eventually(async () => {
      const list = await owner.request("GET", "/api/v1/projects");
      const rows = list.body?.projects as { id: string; name: string }[];
      return rows.find((p) => p.name === nested.name)?.id;
    });
  return undefined;
}

afterEach(async () => {
  runtime?.release.resolve();
  for (const held of runtime?.holds ?? []) held.resolve();
  try {
    await daemon?.stop();
  } finally {
    vi.restoreAllMocks();
    try {
      await stack?.stop();
    } finally {
      if (home) rmSync(home, { recursive: true, force: true });
    }
  }
});

async function state(id: string, tenant = organizationId) {
  return stack.built.core.db.withTenant({ organizationId: tenant, userId: null }, async (tx) => {
    const { rows } =
      await tx.execute(sql`select status,permission_mode,last_error,checkout_admission as admission,last_local_seq::text as cursor,
   (select jsonb_agg(payload->'event' order by seq) from app.stream_events where stream_id='ws:'||s.id and payload->'event'->>'type'='session.started') as starts,
   (select count(*)::int from app.stream_events where stream_id='ws:'||s.id and payload->'event'->>'type'='assistant.message') as messages,
   (select count(*)::int from app.ai_usage_records where work_session_id=s.id and kind='work_zone') as usage
   from app.work_sessions s where id=${id}`);
    return rows[0];
  });
}
// The signed link reports a failed start, while the user's session waits for an explicit choice.
async function expectParkedCheckout(
  id: string,
  admission: "pending" | "committed",
  refusedBy: "server" | "runtime" = "server",
) {
  const parked = await eventually(() =>
    stack.built.core.db.withTenant({ organizationId, userId: null }, async (tx) => {
      const { rows } = await tx.execute(sql`select s.status,s.checkout_conflict as conflict,
        c.id as command_id,c.status as command_status,c.error as command_error,c.sent_at,
        (select count(*)::int from app.device_commands where work_session_id=s.id and kind='session.start') as attempts
        from app.work_sessions s join app.device_commands c on c.work_session_id=s.id
        and c.id::text=(s.checkout_conflict->>'startCommandId') and c.kind='session.start'
        where s.id=${id}`);
      return rows[0];
    }),
  );
  expect(parked).toEqual({
    status: "provisioning",
    conflict: {
      startCommandId: parked.command_id,
      choices: admission === "committed" ? ["copy", "retry", "cancel"] : ["retry", "cancel"],
    },
    command_id: expect.any(String),
    command_status: "failed",
    command_error: "checkout_busy",
    sent_at: refusedBy === "runtime" ? expect.any(String) : null,
    attempts: 1,
  });
  expect(await state(id)).toMatchObject({ last_error: null, starts: null, messages: 0, usage: 0 });
}

async function start(client = member) {
  const response = await client.request("POST", "/api/v1/work-sessions", {
    projectId,
    runtime: runtime.id,
    ...(client === owner ? { permissionMode: "plan" } : {}),
    title: "Synthetic session",
  });
  expect(response.status).toBe(200);
  return response.body!.id as string;
}
// Each author must be allowed to queue before the host disconnects.
// Device access is still withdrawn separately before the pending turn runs.
async function allowQueuedTurns() {
  for (const author of [ownerId, memberId]) await grantSessionActions(owner, author, [G.QUEUE]);
}

async function prompt(sessionId: string, client = member) {
  const response = await client.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, {
    body: "Synthetic work",
  });
  expect(response.status).toBe(200);
  return response.body!.id as string;
}

it("admits one bound checkout through the negotiated paired socket and redacts the public event", async () => {
  const pair = await pairDevice(stack, owner, "Bound checkout");
  const peer = await FakeDevice.openPaired(stack.baseUrl, pair.token);
  try {
    peer.send({
      type: "hello",
      protocolVersion: 1,
      checkout: 1,
      device: { name: "Fixture", platform: "linux" },
      runtimes: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
    });
    const welcome = await peer.next((f) => f.type === "welcome");
    expect(welcome).toMatchObject({ checkout: 1, deviceId: pair.deviceId, organizationId });
    const name = "Bound checkout project";
    const projectLocalId = "lp_bound";
    peer.send({
      type: "projects.sync",
      projects: [{ localId: projectLocalId, name, gitRemote: null, defaultBranch: "main" }],
    });
    await peer.next((f) => f.type === "projects.ack");
    const projects = (await owner.request("GET", "/api/v1/projects")).body!.projects as {
      name: string;
      id: string;
    }[];
    const response = await owner.request("POST", "/api/v1/work-sessions", {
      projectId: projects.find((p) => p.name === name)!.id,
      runtime: "claude-code",
    });
    expect(response.status).toBe(200);
    const sessionId = response.body!.id as string;
    const cmd = await peer.command("session.start", sessionId);
    expect(cmd.payload.checkout).toBe(1);
    const { bindCheckout } = await import("../../local-runtime/src/checkout-binding");
    const pinned = await bindCheckout(
      {
        home,
        project,
        projectLocalId,
        serverUrl: stack.baseUrl,
        owner: `${organizationId}/${pair.deviceId}`,
        sessionId,
        commandId: cmd.id,
        worktree: false,
        resume: false,
        negotiated: true,
        capture: true,
      },
      () => !peer.closed,
    );
    try {
      expect(pinned.report).toEqual({
        startCommandId: cmd.id,
        checkout: { kind: "commit", baseSha: (await repoInfo(project)).headSha },
      });
      peer.event(sessionId, { type: "session.started", runtime: "claude-code", ...pinned.report }, 1);
      peer.ack(cmd.id);
      peer.event(sessionId, { type: "session.started", runtime: "claude-code", ...pinned.report }, 2);
      const requestId = randomUUID();
      peer.send({ type: "drain", requestId });
      expect(await peer.next((f) => f.type === "drain.ack" || f.type === "error")).toEqual({
        type: "drain.ack",
        requestId,
      });
      expect(await state(sessionId)).toMatchObject({
        admission: pinned.admission,
        starts: [{ type: "session.started", runtime: "claude-code" }],
      });
      expect(await state(sessionId, randomUUID())).toBeUndefined();
    } finally {
      await pinned.lease.release();
    }
  } finally {
    await peer.close();
  }
}, 30_000);

it("uses the daemon's initial commit before adapter changes and publishes only the ordinary start", async () => {
  await startDaemon();
  const baseSha = git("rev-parse", "HEAD");
  const sessionId = await start(owner);
  await runtime.launch.promise;
  expect(runtime.launches).toEqual([{ mode: "plan", original: true, pid: process.pid }]);
  git("commit", "--allow-empty", "-qm", "B");
  expect(git("rev-parse", "HEAD")).not.toBe(baseSha);
  runtime.release.resolve();
  await eventually(async () => (await state(sessionId))?.status === "idle");
  const saved = await state(sessionId);
  expect(saved?.admission).toEqual({ kind: "commit", baseSha });
  expect(saved?.starts).toEqual([
    {
      type: "session.started",
      runtime: "claude-code",
      runtimeSessionId: `fake-${sessionId}`,
      runtimeVersion: "fake",
      permissionMode: "plan",
    },
  ]);
  expect(await state(sessionId, randomUUID())).toBeUndefined();
  const view = await owner.request("GET", `/api/v1/work-sessions/${sessionId}`);
  expect(view.status).toBe(200);
  const visible = JSON.stringify(view.body);
  for (const internal of ["startCommandId", "checkoutAdmission", baseSha, home, project])
    expect(visible.includes(internal)).toBe(false);
}, 30_000);

it("admits one capped launch and prompt while a second session competes for the checkout", async () => {
  await startDaemon();
  await grantWorkHost(stack, owner, { deviceId, projectId, runtime: "claude-code", maxMode: "plan" });
  const sessionId = await start();
  await runtime.launch.promise;
  const contender = await start();
  // A writer still launching cannot offer a copy of an unconfirmed revision.
  await expectParkedCheckout(contender, "pending");
  expect(runtime.launches).toHaveLength(1);
  expect(readFileSync(join(project, "launches"), "utf8")).toBe("1");
  expect(runtime.launches[0]).toEqual({ mode: "plan", original: true, pid: process.pid });
  runtime.release.resolve();
  // This member can prompt but cannot queue. The idle event can arrive before the
  // separate launch receipt that authorizes immediate dispatch.
  await eventually(() =>
    stack.built.core.db.withTenant({ organizationId, userId: null }, async (tx) => {
      const { rows } = await tx.execute(
        sql`select status from app.work_sessions where id=${sessionId} for update`,
      );
      return rows[0]?.status === "idle" && stack.built.deviceHub.readyForPrompt(tx, deviceId, sessionId);
    }),
  );
  const id = await prompt(sessionId);
  await eventually(async () => (await state(sessionId))?.usage === 1);
  expect(await state(sessionId)).toMatchObject({ permission_mode: "plan", messages: 1, usage: 1 });
  expect(runtime.turns).toEqual([{ id, mode: "plan", pid: process.pid }]);
  expect(await state(sessionId, randomUUID())).toBeUndefined();
}, 30_000);

it("reattaches the same writer after a lost receipt and rechecks queued authors before delivery", async () => {
  await startDaemon();
  const hub = stack.built.deviceHub;
  const handler = hub.sessionHandler!;
  const first = Promise.withResolvers<void>(),
    second = Promise.withResolvers<void>();
  runtime.holds.push(first, second);
  runtime.release.resolve();
  const sessionId = await start(owner);
  await eventually(async () => (await state(sessionId))?.status === "idle");
  await allowQueuedTurns();
  await setAudience(owner, sessionId, { kind: "people", userIds: [memberId] });
  await settled(stack, organizationId);

  const resumed = Promise.withResolvers<void>();
  const resume = hub.resume.bind(hub);
  const inventory: string[][] = [];
  vi.spyOn(hub, "resume").mockImplementationOnce(async (...args) => {
    inventory.push(args[2].sessions ?? []);
    await resumed.promise;
    return resume(...args);
  });
  const deliveries: string[] = [];
  const handle = daemon.handleCommand.bind(daemon);
  vi.spyOn(daemon, "handleCommand").mockImplementation((...args) => {
    if (args[0].kind === "prompt") deliveries.push(args[0].id);
    return handle(...args);
  });
  const reconcile = vi.spyOn(handler, "onHello");
  const arrived = vi.spyOn(hub, "onEvent");
  const write = handler.onEvent.bind(handler);
  const lost = Promise.withResolvers<number>();
  let cut = false;
  vi.spyOn(handler, "onEvent").mockImplementation(async (...args) => {
    const committed = await write(...args);
    if (args[1].event.type === "prompt.started" && !cut && committed !== undefined) {
      cut = true;
      arrived.mock.calls.at(-1)![2].terminate();
      lost.resolve(committed);
    }
    return committed;
  });
  let id: string, seq: number, follow: string;
  try {
    id = await prompt(sessionId);
    seq = await lost.promise;
    follow = await prompt(sessionId, owner);
    await eventually(async () => inventory.length === 1);
    expect(inventory).toEqual([[sessionId]]);
    expect(runtime.turns).toHaveLength(1);
  } finally {
    resumed.resolve();
  }
  await eventually(async () => deliveries.length >= 2);
  expect(deliveries[1]).toBe(deliveries[0]);
  expect(await reconcile.mock.results[0]?.value).toContainEqual({ sessionId, localSeq: seq });
  expect(arrived.mock.calls.filter(([, frame]) => frame.localSeq === seq)).toHaveLength(1);
  const stale = arrived.mock.calls.find(([, frame]) => frame.localSeq === seq)![2];
  stale.emit(
    "message",
    Buffer.from(
      JSON.stringify({
        type: "event",
        sessionId,
        localSeq: seq + 1,
        event: { type: "session.state", status: "failed" },
      }),
    ),
    false,
  );
  await grantWorkHost(stack, owner, { deviceId, projectId, runtime: "claude-code", maxMode: "plan" });
  const contender = await start();
  await expectParkedCheckout(contender, "committed");
  expect((await state(sessionId))?.status).toBe("running");
  expect(runtime.launches).toHaveLength(1);
  first.resolve();
  await eventually(async () => runtime.turns.length === 2);
  expect(await state(sessionId)).toMatchObject({ messages: 1, usage: 1 });
  const blocked = await prompt(sessionId);
  const revoked = await owner.request("DELETE", `/api/v1/devices/${deviceId}/grants/user/${memberId}`);
  expect(revoked.status).toBe(200);
  await settled(stack, organizationId);
  second.resolve();
  await eventually(async () => (await state(sessionId))?.usage === 2);
  const results = () =>
    stack.built.core.db.withTenant({ organizationId, userId: null }, async (tx) => {
      const { rows } = await tx.execute(sql`select status, permission_mode,
      (select count(*)::int from app.device_commands where work_session_id=${sessionId} and kind='prompt' and status='acked') as acknowledged,
      (select count(*)::int from app.stream_events where stream_id='ws:'||${sessionId}::text and payload->'event'->>'type'='prompt.started') as starts
      from app.work_prompts where id=${blocked}`);
      return rows[0];
    });
  // The second receipt may commit before the queue rejects the withdrawn author.
  await eventually(async () => {
    const row = await results();
    return row?.acknowledged === 2 && row.status === "failed";
  });
  expect(await results()).toEqual({ status: "failed", permission_mode: null, acknowledged: 2, starts: 2 });
  expect(await state(sessionId)).toMatchObject({ messages: 2, usage: 2 });
  expect(deliveries).toHaveLength(3);
  expect(runtime.turns).toEqual([id, follow].map((id) => ({ id, mode: "plan", pid: process.pid })));
  expect(readFileSync(join(project, "launches"), "utf8")).toBe("1");
}, 30_000);

it.each([
  ["claude-code", "owner"],
  ["codex", "owner"],
  ["claude-code", "member"],
  ["codex", "member"],
] as const)(
  "parks one supervised %s writer and restores its queue and a separate approval on the original lease (%s running)",
  async (adapter, author) => {
    runtime = new RecordingRuntime(git("rev-parse", "HEAD"), adapter);
    expect(runtime.id).toBe(adapter);
    // Distinct registrations via a directory alias still share the same Git root.
    const nested = join(project, "nested"),
      alias = join(home, "alias");
    mkdirSync(nested);
    symlinkSync(nested, alias, process.platform === "win32" ? "junction" : "dir");
    const instanceId = randomUUID();
    const credential = {
      kind: "desktop-control-v1" as const,
      installationId: randomUUID(),
      generation: 1,
      token: randomBytes(32).toString("hex"),
    };
    const control = () => credential;
    const profile = join(home, "profile");
    const aliasId = await startDaemon({ instanceId, control }, alias);
    expect(aliasId).toBeTruthy();
    expect(aliasId === projectId).toBe(false);
    const monitor = new EventEmitter();
    const scope = () => ({
      installationId: credential.installationId,
      generation: credential.generation,
      deviceGeneration: 1,
      appVersion: "1.0.0",
      deviceId,
    });
    async function shell() {
      const supervisor = new DaemonSupervisor({
        ownership: new DesktopOwnership({ home: profile, scope, control }),
        spawn: () => {
          throw new Error("Unexpected replacement");
        },
        requestStop: async () => {
          throw new Error("Unexpected shutdown");
        },
      });
      await supervisor.start();
      expect(supervisor.instanceId).toBe(instanceId);
      expect(supervisor.pid).toBe(process.pid);
      const retire = bindPower(monitor, supervisor, {
        enabled: () => true,
        request: (command, signal) =>
          authenticatedControlRequest({ control, instanceId: command.instanceId })(
            controlSocketPath(profile),
            command,
            LOCAL_CONTROL_PROOF_MS,
            signal,
          ),
        refresh: () => void supervisor.poll(),
        recover: () => {
          throw new Error("Unexpected launch");
        },
      });
      return {
        supervisor,
        close() {
          retire();
          supervisor.detach();
        },
      };
    }
    async function detail(id: string) {
      const r = await owner.request("GET", `/api/v1/work-sessions/${id}`);
      expect(r.status).toBe(200);
      return WorkSessionDetail.parse(r.body);
    }
    let app = await shell();
    const held = Promise.withResolvers<void>();
    runtime.holds.push(held);
    runtime.release.resolve();
    try {
      const baseSha = git("rev-parse", "HEAD");
      const active = await start(owner);
      await eventually(async () => (await state(active))?.status === "idle");
      await allowQueuedTurns();
      await setAudience(owner, active, { kind: "people", userIds: [memberId] });
      await settled(stack, organizationId);
      const other = await owner.request("POST", "/api/v1/work-sessions", {
        projectId: aliasId,
        runtime: adapter,
        title: "Approval fixture",
        permissionMode: "default",
      });
      expect(other.status).toBe(200);
      const waiting = other.body!.id as string;
      await eventually(async () => !!(await detail(waiting)).session.checkoutConflict);
      await expectParkedCheckout(waiting, "committed", "runtime");
      const offer = (await detail(waiting)).session.checkoutConflict!;
      expect(offer.choices).toEqual(["copy", "retry", "cancel"]);
      expect(runtime.launches).toHaveLength(1);
      expect(readFileSync(join(project, "launches"), "utf8")).toBe("1");
      const choose = () =>
        owner.request("POST", `/api/v1/work-sessions/${waiting}/checkout`, {
          attemptId: offer.attemptId,
          choice: "copy",
        });
      const choices = await Promise.all([choose(), choose()]);
      expect(choices.map((result) => result.status).sort()).toEqual([200, 409]);
      await eventually(async () => (await state(waiting))?.status === "idle");
      const copy = runtime.directories.get(waiting)!;
      expect(realpathSync(copy) === join(project, ".ocw-worktrees", waiting)).toBe(true);
      expect(statSync(copy).ino === statSync(project).ino).toBe(false);
      expect(git("-C", copy, "branch", "--show-current") === `ocw/${waiting}`).toBe(true);
      expect(git("-C", copy, "rev-parse", "HEAD") === baseSha).toBe(true);
      expect((await detail(waiting)).session.worktree).toBe(true);
      runtime.approvalSession = waiting;
      // Withdrawal must reject the queued prompt without replaying an
      // already dispatched turn, even when the same member wrote both.
      const first = await prompt(active, author === "member" ? member : owner);
      await eventually(async () => runtime.turns.length > 0 && (await state(active))?.status === "running");
      expect(runtime.turns[0]).toMatchObject({ id: first, mode: "plan" });
      git("commit", "--allow-empty", "-qm", "later");
      const later = git("rev-parse", "HEAD");
      expect(later === baseSha).toBe(false);
      const diffPath = `/api/v1/work-sessions/${active}/diff`;
      expect((await owner.request("GET", diffPath)).status).toBe(404);
      await grantSessionActions(owner, ownerId, [G.DIFF_VIEW]);
      expect((await member.request("GET", diffPath)).status).toBe(404);
      const readDiff = async () => {
        const response = await owner.request("GET", diffPath);
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ baseState: "commit", baseSha, headSha: later });
        expect(JSON.stringify(response.body).includes(home)).toBe(false);
        return response.body!;
      };
      await readDiff();
      const second = await prompt(waiting, owner);
      await eventually(async () => (await state(waiting))?.status === "waiting_approval");
      const approvalId = (await detail(waiting)).approvals[0]!.id;
      const conflict = await start(owner);
      await expectParkedCheckout(conflict, "committed");
      const original = await detail(active);
      const hub = stack.built.deviceHub;
      const previous = hub.checkoutConnection(deviceId);
      expect(previous?.current()).toBe(true);
      const parked = vi.spyOn(hub, "park");
      const resumed = vi.spyOn(hub, "resume");
      const states = vi.spyOn(hub.sessionHandler!, "onHello");
      monitor.emit("suspend");
      monitor.emit("suspend");
      await eventually(async () => (await state(active))?.status === "host_offline");
      expect(parked).toHaveBeenCalledOnce();
      expect((await detail(waiting)).session.status).toBe("host_offline");
      expect(previous?.current()).toBe(false);
      const prior = await Promise.all(
        [active, waiting].map(async (sessionId) => ({
          sessionId,
          localSeq: Number((await state(sessionId))?.cursor),
        })),
      );
      const originalOwner = {
        pid: app.supervisor.pid,
        instance: app.supervisor.instanceId,
        device: original.session.deviceId,
        session: original.session.id,
        waiting,
        approval: approvalId,
        mode: original.session.permissionMode,
        base: baseSha,
      };
      await app.supervisor.poll();
      expect(app.supervisor.report?.connected).toBe(false);
      app.close();
      const revoked = await prompt(active, member);
      const follow = await prompt(active, owner);
      const removed = await owner.request("DELETE", `/api/v1/devices/${deviceId}/grants/user/${memberId}`);
      expect(removed.status).toBe(200);
      await settled(stack, organizationId);
      const withdrawn = await member.request("POST", `/api/v1/work-sessions/${active}/prompts`, {
        body: "Refuse after withdrawal",
      });
      expect([403, 404]).toContain(withdrawn.status);
      expect(runtime.turns.map((turn) => turn.id)).toEqual([first, second]);
      app = await shell();
      expect(app.supervisor.report?.connected).toBe(false);
      monitor.emit("resume");
      monitor.emit("resume");
      await eventually(async () => daemon.isConnected && (await state(active))?.status === "running");
      await app.supervisor.poll();
      expect(app.supervisor.report?.connected).toBe(true);
      expect(resumed).toHaveBeenCalledOnce();
      expect(resumed.mock.calls[0]![2].sessions?.slice().sort()).toEqual([active, waiting].sort());
      expect(states).toHaveBeenCalledOnce();
      const floors: ResumeCursor[] = await states.mock.results[0]!.value;
      // The server returns a zero cursor for the unsent checkout request.
      // Only the two admitted sessions belong to the live device inventory.
      expect(floors).toHaveLength(3);
      expect(floors).toEqual(expect.arrayContaining([...prior, { sessionId: conflict, localSeq: 0 }]));
      // The client receives resume.ack before the server finishes restoring
      // runtime configuration and marking this link ready for dispatch.
      await resumed.mock.results[0]!.value;
      expect(hub.checkoutConnection(deviceId)?.occupied(projectId)?.committed).toBe(true);
      expect(previous?.current()).toBe(false);
      const current = await detail(active);
      const approved = await detail(waiting);
      const updated = await readDiff();
      for (const sessionId of [active, waiting]) {
        expect(floors).toContainEqual({ sessionId, localSeq: expect.any(Number) });
        expect(await state(sessionId)).toMatchObject({
          last_error: null,
          admission: { kind: "commit", baseSha },
        });
      }
      expect((await detail(waiting)).session.status).toBe("waiting_approval");
      expect((await detail(waiting)).approvals).toMatchObject([{ id: approvalId, status: "pending" }]);
      await expectParkedCheckout(conflict, "committed");
      expect(runtime.turns).toHaveLength(2);
      const decide = `/api/v1/work-sessions/${waiting}/approvals/${approvalId}`;
      expect((await owner.request("POST", decide, { decision: "deny" })).status).toBe(200);
      expect((await owner.request("POST", decide, { decision: "once" })).status).toBe(409);
      held.resolve();
      await expect
        .poll(
          async () => ({
            activeUsage: (await state(active))?.usage,
            waitingUsage: (await state(waiting))?.usage,
            turns: runtime.turns.length,
            activeStatus: (await detail(active)).prompts.map((p) => p.status),
            waitingStatus: (await detail(waiting)).prompts.map((p) => p.status),
          }),
          { timeout: 8000 },
        )
        .toEqual({
          activeUsage: 2,
          waitingUsage: 1,
          turns: 3,
          activeStatus: ["completed", "failed", "completed"],
          waitingStatus: ["completed"],
        });
      const final = await detail(active);
      let acknowledgedActive = 0;
      expect(final.prompts).toMatchObject([
        { id: first, authorUserId: author === "member" ? memberId : ownerId, status: "completed" },
        { id: revoked, authorUserId: memberId, status: "failed" },
        { id: follow, authorUserId: ownerId, status: "completed" },
      ]);
      expect(final.events.slice(0, original.events.length)).toEqual(original.events);
      for (const [id, expected] of [
        [active, [first, follow]],
        [waiting, [second]],
      ] as const) {
        const { events } = await detail(id);
        const seq = events.map((e) => e.seq);
        expect(seq).toEqual([...new Set(seq)].sort((a, b) => a - b));
        for (const type of ["prompt.started", "prompt.completed"] as const) {
          expect(events.flatMap(({ event }) => (event.type === type ? [event.promptId] : []))).toEqual(
            expected,
          );
        }
        const acknowledged = () =>
          stack.built.core.db.withTenant({ organizationId, userId: null }, async (tx) => {
            const { rows } = await tx.execute(sql`select count(*)::int as count from app.device_commands
          where work_session_id=${id} and kind='prompt' and status='acked'`);
            return rows[0]!.count;
          });
        await eventually(async () => (await acknowledged()) === expected.length);
        if (id === active) acknowledgedActive = Number(await acknowledged());
        expect(await state(id, randomUUID())).toBeUndefined();
        expect((await state(id))?.admission).toEqual({ kind: "commit", baseSha });
      }
      expect(runtime.turns.map((t) => t.id)).toEqual([first, second, follow]);
      expect(runtime.launches).toHaveLength(2);
      expect(runtime.launches.every((l) => l.original && l.pid === process.pid)).toBe(true);
      expect(runtime.turns.every((t) => t.pid === process.pid)).toBe(true);
      expect(readFileSync(join(project, "launches"), "utf8")).toBe("1");
      expect(resumed).toHaveBeenCalledOnce();
      expect(git("-C", copy, "rev-parse", "HEAD") === baseSha).toBe(true);
      const restored = {
        pid: app.supervisor.pid,
        instance: app.supervisor.instanceId,
        device: current.session.deviceId,
        session: current.session.id,
        waiting: approved.session.id,
        approval: approved.approvals[0]?.id,
        mode: current.session.permissionMode,
        base: updated.baseSha,
      };
      const memo = (daemon as unknown as { commandOutcomes: Map<string, unknown> }).commandOutcomes;
      expect(memo.size).toBeGreaterThan(0);
      const live = hub.checkoutConnection(deviceId);
      const commands = vi.spyOn(daemon, "handleCommand");
      expect((await owner.request("DELETE", `/api/v1/devices/${deviceId}`)).status).toBe(200);
      const blocked = await owner.request("POST", "/api/v1/work-sessions", { projectId, runtime: adapter });
      expect(blocked.status).toBe(403);
      await eventually(async () => !daemon.isConnected && (await daemon.status()).paired === false);
      await daemon.stop();
      expect(live?.current()).toBe(false);
      expect(hub.checkoutConnection(deviceId)).toBeNull();
      expect(memo.size).toBe(0);
      monitor.emit("resume");
      await settled(stack, organizationId);
      expect(runtime.turns.map((t) => t.id)).toEqual([first, second, follow]);
      expect(resumed).toHaveBeenCalledOnce();
      const summary = compareContinuity({
        runtime: adapter,
        start: originalOwner,
        restored,
        head: updated.headSha,
        status: current.session.status,
        approval: approved.approvals[0]?.status,
        inventory: resumed.mock.calls[0]![2].sessions,
        prior,
        resumed: floors.filter((row) => row.sessionId !== conflict),
        competing: {
          choices: offer.choices,
          copied: approved.session.worktree,
          originalLaunches: readFileSync(join(project, "launches"), "utf8").length,
          copyLaunches: readFileSync(join(copy, "launches"), "utf8").length,
        },
        queue: final.prompts.map((p) => p.id),
        executed: runtime.turns.filter((t) => t.id !== second).map((t) => t.id),
        completed: final.prompts.filter((p) => p.status === "completed").map((p) => p.id),
        acknowledged: acknowledgedActive,
        seq: final.events.map((event) => event.seq),
        rejected: final.prompts.find((p) => p.status === "failed")?.id,
        retired: {
          memberDenied: [403, 404].includes(withdrawn.status),
          deviceDenied: blocked.status === 403,
          staleDispatches: commands.mock.calls.filter(
            ([cmd]) => cmd.kind === "prompt" || cmd.kind === "session.start",
          ).length,
          cachedCommands: memo.size,
        },
      });
      expect(summary).toEqual({
        runtime: adapter,
        writers: 1,
        copies: 1,
        completed: 2,
        rejected: 1,
        approvals: 1,
      });
    } finally {
      held.resolve();
      app.close();
    }
  },
  45_000,
);
