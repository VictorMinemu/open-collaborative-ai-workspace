import { type ChildProcess, execFileSync } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { type APIRequestContext, expect, test } from "@playwright/test";
import { toWebSocketUrl } from "../../apps/local-runtime/src/config.ts";
import { exchangeDeviceKey, serviceDeviceKeys } from "../../apps/local-runtime/src/device-key-store.ts";
import { DeviceLink, type DeviceLinkOptions } from "../../apps/local-runtime/src/device-link.ts";
import { type PairingAuthority, pairByDeviceCode } from "../../apps/local-runtime/src/pair.ts";
import { Id } from "../../packages/contracts/src/common.ts";
import {
  type DeviceToServerFrame,
  type EventFrame,
  SESSION_FILE_LOOKUP_LIMITS as limits,
  PromptCommandPayload,
  PromptPayload,
  SessionFileSelection,
  type SessionFilesQueryFrame,
  SessionFilesResultFrame,
  SessionStartPayload,
} from "../../packages/contracts/src/device-link.ts";
import { canonicalFileName } from "../../packages/contracts/src/work-session-files.ts";
import { approveFixtureRequest } from "./device-review";
import { enrollFixtureDesktop } from "./work-zone-desktop";

export { reviewedFixtureRequest } from "./device-review";

import { API_URL } from "../tests/env";
import { checksumOf, fixtureAuthority, readFixtureCli, spawnFixtureRuntime } from "./headless-server";
import { asSuperuser } from "./superuser";
import { browserEnv, deviceBrowsersRoot } from "./work-zone-browser";
import { connectorPeer, type RuntimeControls } from "./work-zone-connectors";

/** Keep the signed host identity for sharing and one-time launch review. */
export async function startReplayDevice(owner: APIRequestContext, tag: string) {
  return withReplayBarriers((dir) =>
    startFakeDevice(owner, {
      name: `Replay ${tag}`,
      projectName: `replay-${tag}`,
      env: { OCW_RUNTIME_FAKE_REPLAY_DIR: dir },
    }),
  );
}

/** Local barriers for one disposable signed peer. No path or control flag enters a prompt. */
export async function withReplayBarriers(
  start: (dir: string) => Promise<Pick<FakeDeviceHandle, "deviceId" | "projectId" | "projectName" | "stop">>,
) {
  const dir = mkdtempSync(join(tmpdir(), "ocw-replay-"));
  const release = (step: "advance" | "window" | "complete", turn: number) =>
    writeFileSync(join(dir, `${step}-${turn}`), "", { flag: "wx", mode: 0o600 });
  const remove = () => rmSync(dir, { recursive: true, force: true });
  try {
    const device = await start(dir);
    return {
      deviceId: device.deviceId,
      projectId: device.projectId,
      projectName: device.projectName,
      advance(turn: number, longWindow = false) {
        if (longWindow) release("window", turn);
        release("advance", turn);
      },
      complete: (turn: number) => release("complete", turn),
      stop: () => device.stop({ requireRevoke: true }).finally(remove),
    };
  } catch (error) {
    remove();
    throw error;
  }
}

/** Idle sessions still hold their checkout. Observe the real stop before the next writer. */
export async function releaseFixtureCheckout(owner: APIRequestContext, sessionId: string, deviceId: string) {
  const archived = await owner.post(`/api/v1/work-sessions/${sessionId}/archive`, { data: {} });
  expect(archived.status(), "the session owner archives the finished session").toBe(200);
  await expect
    .poll(
      async () => {
        const result = await asSuperuser<{ stopped: boolean }>(
          "select exists (select 1 from app.device_commands where work_session_id=$1 and device_id=$2 and kind='session.stop' and status='acked') as stopped",
          [sessionId, deviceId],
        );
        return result.rows[0]?.stopped === true;
      },
      { message: "the same device released the checkout", timeout: 15_000 },
    )
    .toBe(true);
}

/**
 * A REAL local-runtime daemon (apps/local-runtime) in fake-runtime mode (OCW_RUNTIME_FAKE=1: no model, no
 * login), paired through the API as the signed-in owner of `adminApi`, with one scratch git repo registered.
 * Used by the Work Zone controls specs (Phase 03.2); `stop()` kills the daemon, revokes the device and removes
 * the temp dirs.
 * Runtime CLI updates (07.11, PD-19): every device runs with `OCW_RUNTIME_UPDATES=off` unless the spec's `env`
 * overrides it; only the runtime-updates specs do, together with a scratch `HOME` and `PATH`
 * (`e2e/support/runtime-updates.ts`), so no spec's daemon ever touches a real CLI.
 * 07.16-21: `extraProjects` registers more scratch repositories on the same device (their ids in `extraProjectIds`),
 * and `startIsolatedServer` runs the daemon as a headless service (`OCW_RUNTIME_HOST=service`) and turns the
 * isolated-server mark on with the device's own CLI (`ocw-runtime isolated-server on`, D-19).
 * 07.13-22: `browser: true` turns the Work Zone browser on for the daemon (the owner's opt-in, `OCW_ALLOW_BROWSER`)
 * with a browsers root of its own that links the pinned build pre-seeded in the shared cache (`work-zone-browser.ts`).
 * 07.22-24: `projectsRoot` gives the daemon a projects folder (`OCW_PROJECTS_ROOT`, project creation, D-04) and `host`
 * says how it runs (`OCW_RUNTIME_HOST`: a `service` server or the `desktop` app). Both pass through as given (a spec
 * may point `projectsRoot` at something that is not a folder), and the caller removes any folder it made.
 */

/** The `README.md` every scratch repository is created with (07.17.1.1-14: a bot downloads it byte for byte). */
export const scratchReadme = (projectName: string) =>
  `# ${projectName}\n\nScratch repository for an end-to-end test.\n`;

export interface FakeDeviceHandle {
  /** Present only on a controlled signed inventory peer. */
  files?: ReturnType<typeof createFileFixture>;
  terminal?: ReturnType<typeof terminalFixture>["controls"];
  /** 07.42-17: present only on `connectorPeer`: what its Claude Code does next. */
  runtime?: RuntimeControls;
  deviceId: string;
  projectId: string;
  projectName: string;
  /** The ids of `opts.extraProjects` by name (07.16-21: a bot profile lists two projects of one device). */
  extraProjectIds: Record<string, string>;
  /** The device's scratch `OCW_HOME` (control socket and public configuration). */
  ocwHome: string;
  /**
   * Runs `ocw-runtime <args>` with the device's env (its `OCW_HOME`) and resolves with stdout; rejects on a non-zero
   * exit. Asynchronous on purpose: a stub the spec serves from its own process (a fake registry) must keep answering
   * while the CLI waits for the daemon.
   */
  runtimeCli(args: string[]): Promise<string>;
  /**
   * Stop the daemon gracefully (SIGTERM) WITHOUT revoking the device: its runtimes report every session as ended
   * ("completed"), so the sessions stay listed (a revoked host hides them). `stop()` still cleans up afterwards.
   */
  shutdown(): Promise<void>;
  /** Start the daemon again after `shutdown()` and wait until the device is online (07.5-12: offline → back). */
  restart(): Promise<void>;
  /** Remove the scratch project on the device (`ocw-runtime remove-project`) and wait until the API stops listing it. */
  removeProject(): Promise<void>;
  /** Check that the child itself observed revocation, before fixture teardown. */
  exited(): boolean;
  stop(options?: { requireRevoke?: boolean }): Promise<void>;
}

/** What decides the daemon's environment (see `fakeDeviceEnv`). */
export interface FakeDeviceEnvOptions {
  env?: Record<string, string>;
  /** Compatibility fixture only. Production capability negotiation is unchanged. */
  workspacePeer?: "legacy";
  /** 07.13-22: the real local browser (the pinned headless shell) for this device's sessions. */
  browser?: boolean;
  /** 07.22-24: the device's projects folder (`OCW_PROJECTS_ROOT`); unset = project creation not set up. */
  projectsRoot?: string;
  /** 07.22-24: how the daemon runs (`OCW_RUNTIME_HOST`); unset = as the daemon decides by itself. */
  host?: "service" | "desktop";
}

/** Keep only the local process and fixture options a synthetic runtime actually needs.
 * An ambient account, provider token or loader must never supply fixture authority. */
const fixtureOptions = new Set([
  "HOME",
  "PATH",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "VITEST",
  "CODEX_HOME",
  "OCW_HOME",
  "OCW_RUNTIME_HOST",
  "OCW_RUNTIME_UPDATES",
  "OCW_RUNTIME_REGISTRY_URL",
  "OCW_ALLOW_BROWSER",
  "OCW_ALLOW_TERMINAL",
  "OCW_BROWSERS_DIR",
  "OCW_BROWSER_SANDBOX",
  "OCW_ALLOW_FULL_ACCESS",
  "OCW_PROJECTS_ROOT",
  "OCW_TEST_FOLDER_GIT",
]);
export function fakeDeviceEnv(
  base: NodeJS.ProcessEnv,
  home: string,
  opts: FakeDeviceEnvOptions,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    OCW_RUNTIME_FAKE: "1",
    OCW_RUNTIME_FAKE_DELAY_MS: "120",
    // 07.11 (PD-19): runtime CLI updates off unless the spec overrides it (before `...opts.env`).
    OCW_RUNTIME_UPDATES: "off",
    // 07.13-22: the owner's browser opt-in and a browsers root of the device's own (before `...opts.env`).
    ...(opts.browser ? browserEnv(deviceBrowsersRoot(home)) : {}),
    ...opts.env,
    ...(opts.projectsRoot !== undefined ? { OCW_PROJECTS_ROOT: opts.projectsRoot } : {}),
    ...(opts.host !== undefined ? { OCW_RUNTIME_HOST: opts.host } : {}),
    OCW_HOME: home,
  };
  if (opts.workspacePeer === "legacy") env.OCW_RUNTIME_FAKE_LEGACY_WORKSPACE = "1";
  else delete env.OCW_RUNTIME_FAKE_LEGACY_WORKSPACE;
  for (const key of Object.keys(env))
    if (!fixtureOptions.has(key) && !/^OCW_RUNTIME_FAKE(?:_[A-Z_]+)?$/.test(key)) delete env[key];
  return env;
}

// macOS limits Unix sockets to 103 bytes. A deeply nested checkout may need an exclusive,
// single-character directory just for the control socket and the daemon's private config.
function deviceHome(root?: string) {
  if (!root) return mkdtempSync(join(tmpdir(), "ocw-e2e-home-"));
  if (process.platform !== "darwin" || Buffer.byteLength(join(root, "dXXXXXX", "runtime.sock")) <= 103)
    return mkdtempSync(join(root, "d"));
  for (const leaf of "abcdefghijklmnopqrstuvwxyz0123456789") {
    const path = join(root, leaf);
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
    writeFileSync(join(path, ".gitignore"), "*\n");
    return path;
  }
  throw new Error("No short directory available for a test device");
}

/** Use the signed-in owner's actual review and decision endpoints. The terminal and the
 * issuer still perform normal polling, challenge completion and protected key promotion. */
async function signedFixtureEnrollment(
  owner: APIRequestContext,
  home: string,
  name: string,
  authority: PairingAuthority,
) {
  const controller = new AbortController();
  let code = "",
    checksum = "";
  let approval: Promise<boolean> | undefined;
  function approve() {
    return approveFixtureRequest(owner, { code, name, checksum }, () => !controller.signal.aborted);
  }
  const out = (line: string) => {
    if (line.startsWith("User code ")) code = line.slice("User code ".length);
    if (line.startsWith("Key checksum ")) checksum = checksumOf(line);
    if (!approval && line.startsWith("Waiting for approval")) {
      approval = approve()
        .catch(() => false)
        .then((ok) => {
          if (!ok) controller.abort();
          return ok;
        });
    }
  };
  try {
    const paired = await pairByDeviceCode({
      home,
      name,
      serverUrl: API_URL,
      authority,
      signal: controller.signal,
      out,
      warn: () => undefined,
    });
    if (!(await approval) || paired.deviceKeyRef !== authority.context.reference || paired.generation !== 1)
      throw new Error();
    return paired.deviceId;
  } catch {
    throw new Error("Protected fixture enrollment failed");
  } finally {
    controller.abort();
  }
}

export function createScratchRepo(repoParent: string, name: string) {
  const dir = join(repoParent, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "README.md"), scratchReadme(name));
  // Git can otherwise reinitialize and commit to the caller's linked checkout
  // even when cwd points inside this fixture.
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: repoParent,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, stdio: "ignore" });
  git("init", "--template=", "-q", "-b", "main");
  git("add", "--", "README.md");
  git("-c", "user.email=e2e@ocw.test", "-c", "user.name=E2E", "commit", "-qm", "init");
  return dir;
}

export interface UsageFixturePeer {
  ready(
    send: (frame: Extract<DeviceToServerFrame, { type: "event" | "usage.receipt" | "capabilities" }>) => void,
  ): void;
  started(sessionId: string): void;
  accept(kind: "prompt" | "session.configure", payload: unknown, ack: (ok: boolean) => void): void;
  received(id: string, accepted: boolean): void;
  disconnected(): void;
}

type FileOffer = { sessionFiles: boolean; promptFileRefs: boolean };
type FileFixtureOptions = FileOffer & { paths: readonly string[]; capturePrompts?: true };

/** One synthetic turn on a negotiated Device Link. Only the API's stable
 * target is retained. Every displayed byte comes from these fixed fixtures. */
function terminalFixture() {
  let target: { socket: DeviceLink; sessionId: string; attemptId: string; promptId: string } | undefined;
  let selected = false;
  let seq = 2; // session.started and session.state
  let commandId = randomUUID();
  let offset = 0;
  let chunks = 0;
  let stage = 0;
  const current = () => {
    if (!selected || !target?.socket.connected) throw Error("Terminal peer unavailable");
    return target;
  };
  function record(event: EventFrame["event"]) {
    const { socket, sessionId } = current();
    socket.send({ type: "event", sessionId, localSeq: ++seq, event });
  }
  function start() {
    const { attemptId } = current();
    commandId = randomUUID();
    offset = 0;
    record({ type: "command.started", commandId, attemptId, origin: "claude-code", summary: "Sample" });
  }
  function output(text: string, truncated = false) {
    const { socket, sessionId, attemptId } = current();
    socket.send({
      type: "event",
      sessionId,
      event: {
        type: "command.output",
        commandId,
        attemptId,
        origin: "claude-code",
        stream: "stdout",
        offset,
        text,
        truncated,
      },
    });
    offset += Buffer.byteLength(text);
    chunks++;
  }
  function complete() {
    record({
      type: "command.completed",
      commandId,
      attemptId: current().attemptId,
      origin: "claude-code",
      exitCode: 0,
    });
  }
  function advance(expected: number) {
    if (stage !== expected) throw Error("Unexpected terminal stage");
    stage++;
  }
  return {
    negotiate: (available: boolean) => {
      selected = available;
      if (!available) target = undefined;
    },
    accept(socket: DeviceLink, sessionId: string, payload: unknown, ack: (ok: boolean) => void) {
      const prompt = PromptPayload.safeParse(payload).data;
      if (
        !selected ||
        target ||
        stage ||
        !prompt?.controlTarget ||
        prompt.promptId !== prompt.controlTarget.promptId ||
        prompt.delivery === "steer" ||
        prompt.images?.length ||
        prompt.files?.length
      )
        return ack(false);
      target = { socket, sessionId, ...prompt.controlTarget };
      ack(true);
      const toolUseId = randomUUID();
      record({ type: "prompt.started", promptId: target.promptId });
      record({ type: "tool.started", toolUseId, name: "Read", summary: "Synthetic tool" });
      record({
        type: "tool.completed",
        toolUseId,
        ok: true,
        summary: "Complete",
        output: "Generic result canary",
      });
      start();
      stage = 1;
    },
    controls: {
      ready: () => stage === 1 && target?.socket.connected === true,
      pending: () => current().socket.queuedFrames,
      counts: () => ({ durable: seq, chunks }),
      first() {
        advance(1);
        output("Preview 🌱\n\x1b]8;;https://example.invalid");
        output("\x1b");
        output("\\Plain label\x1b]8;;\x07 <input>\n");
        for (let n = 1; n <= 48; n++) output(`Preview line ${n}\n`);
      },
      extend() {
        advance(2);
        for (let n = 49; n <= 112; n++) output(`Preview line ${n}\n`);
      },
      complete() {
        advance(3);
        output("Preview complete", true);
        complete();
      },
      next() {
        advance(4);
        start();
        output("Second preview\n");
        for (let n = 1; n <= 24; n++) output(`Detail ${n}\n`);
      },
      more() {
        advance(5);
        for (let n = 25; n <= 64; n++) output(`Detail ${n}\n`);
      },
      finish() {
        advance(6);
        output("Withdrawn preview");
        complete();
        record({
          type: "prompt.completed",
          promptId: current().promptId,
          usage: { inputTokens: 0, outputTokens: 0 },
        });
        record({ type: "session.state", status: "idle" });
      },
    },
  };
}

/** A controlled inventory peer, or an explicitly requested synthetic terminal peer.
 * Both use one signed local project and refuse unrelated deliveries. */
export function createFileFixture(
  options: FileFixtureOptions &
    Pick<DeviceLinkOptions, "url" | "getSignedCredential"> & {
      name: string;
      projectName: string;
      localId: string;
      terminalPeer?: true;
      usagePeer?: UsageFixturePeer;
    },
) {
  const url = new URL(options.url);
  if (
    url.protocol !== "ws:" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    url.pathname !== "/runtime/ws"
  )
    throw Error("Expected a local file fixture");
  const usage = options.usagePeer;
  if (
    (options.terminalPeer || usage) &&
    (options.sessionFiles ||
      options.promptFileRefs ||
      options.paths.length ||
      options.capturePrompts ||
      (options.terminalPeer && usage))
  )
    throw Error("Choose one fixture capability");
  const terminal = options.terminalPeer ? terminalFixture() : undefined;
  const files = new Map<string, string>();
  const pathOf = SessionFileSelection.shape.path;
  for (const path of options.paths) files.set(pathOf.parse(path), randomUUID());
  const key = randomBytes(32);
  let offer: FileOffer = options;
  let lease: { sessionId: string; checkoutGeneration: string; commandId: string } | undefined;
  let link: DeviceLink | undefined;
  let disabled = false;
  let negotiated = false;
  let held: (() => void) | undefined;
  let barrier: ReturnType<typeof Promise.withResolvers<boolean>> | undefined;
  // Opt-in signed prompt receipts keep no payload, image or transfer URL.
  const receipts = new Map<string, string>();
  let deliveries = 0;
  let active: string | undefined;
  let seq = 2;
  let references = false;
  const digest = (text: string, paths: readonly string[], images: number, uploads: number) =>
    createHmac("sha256", key)
      .update(JSON.stringify([text, paths, images, uploads]))
      .digest("hex");
  const emit = (event: EventFrame["event"]) => {
    if (!lease || !link?.connected) throw Error("No active signed checkout");
    link.send({ type: "event", sessionId: lease.sessionId, localSeq: ++seq, event });
  };
  const prompts = options.capturePrompts
    ? {
        count: () => receipts.size,
        deliveries: () => deliveries,
        matches: (id: string, text: string, paths: readonly string[], images: number, uploads = 0) =>
          receipts.get(id) === digest(text, paths, images, uploads),
        complete() {
          if (!active) throw Error("No synthetic prompt in progress");
          const promptId = active;
          active = undefined;
          emit({ type: "prompt.completed", promptId, usage: { inputTokens: 2, outputTokens: 1 } });
        },
      }
    : undefined;
  const identityFor = (path: string, sessionId: string, generation: string, expiresAt: string) => {
    const file = files.get(path);
    return file
      ? createHmac("sha256", key)
          .update(JSON.stringify([file, path, sessionId, generation, expiresAt]))
          .digest("base64url")
      : undefined;
  };
  function acceptPrompt(sessionId: string, input: unknown, ack: (ok: boolean) => void) {
    deliveries++;
    const batch = PromptCommandPayload.safeParse(input).data;
    if (!batch || !lease || lease.sessionId !== sessionId || active) return ack(false);
    const ref = "hostFileRefs" in batch ? batch : undefined;
    if (
      ref &&
      (!negotiated ||
        !references ||
        disabled ||
        ref.checkoutGeneration !== lease.checkoutGeneration ||
        ref.hostFileRefs.some(
          ({ path, identity, expiresAt }) =>
            Date.parse(expiresAt) <= Date.now() ||
            identityFor(path, sessionId, ref.checkoutGeneration, expiresAt) !== identity,
        ))
    )
      return ack(false);
    const prompt = "prompt" in batch ? batch.prompt : batch;
    if (prompt.delivery === "steer" || receipts.has(prompt.promptId)) return ack(false);
    active = prompt.promptId;
    receipts.set(
      active,
      digest(
        prompt.text,
        ref?.hostFileRefs.map((file) => file.path) ?? [],
        prompt.images?.length ?? 0,
        prompt.files?.length ?? 0,
      ),
    );
    ack(true);
    emit({ type: "prompt.started", promptId: active });
  }
  const clear = () => {
    references = false;
    negotiated = false;
    usage?.disconnected();
    terminal?.negotiate(false);
    held = undefined;
    barrier?.resolve(false);
    barrier = undefined;
  };
  const answer = (socket: DeviceLink, frame: SessionFilesQueryFrame) => {
    const { requestId, sessionId, checkoutGeneration, deadline, query } = frame;
    if (link !== socket || !socket.connected || !negotiated || Date.parse(deadline) <= Date.now()) return;
    const head = {
      type: "session.files.result",
      requestId,
      sessionId,
      checkoutGeneration,
      deadline,
    } as const;
    const refuse = () => socket.send({ ...head, result: { ok: false, reason: "unavailable" } });
    if (disabled || lease?.sessionId !== sessionId || lease.checkoutGeneration !== checkoutGeneration)
      return refuse();
    const expiresAt =
      query.kind === "validate"
        ? query.selection.expiresAt
        : new Date(Date.now() + limits.selectionMs).toISOString();
    if (Date.parse(expiresAt) <= Date.now()) return refuse();
    const paths =
      query.kind === "validate"
        ? [query.selection.path]
        : [...files.keys()]
            .filter((path) => canonicalFileName(path).startsWith(canonicalFileName(query.prefix)))
            .sort();
    const selected: SessionFileSelection[] = [];
    for (const path of paths.slice(0, limits.maxFiles)) {
      const identity = identityFor(path, sessionId, checkoutGeneration, expiresAt);
      if (!identity) return refuse();
      if (query.kind === "validate" && query.selection.identity !== identity) return refuse();
      selected.push({ path, identity, expiresAt });
    }
    const output = SessionFilesResultFrame.safeParse({
      ...head,
      result: { ok: true, files: selected, truncated: paths.length > selected.length },
    });
    if (output.success) socket.send(output.data);
    else refuse();
  };

  async function disconnect() {
    const prior = link;
    link = undefined;
    clear();
    await prior?.stop();
  }
  async function start() {
    if (link) throw Error("File fixture already running");
    const ready = Promise.withResolvers<void>();
    const socket: DeviceLink = new DeviceLink({
      url: options.url,
      getSignedCredential: options.getSignedCredential,
      onOpenFrames: () => [
        {
          type: "hello",
          protocolVersion: 1,
          checkout: 1,
          eventReceipts: 1,
          resume: 1,
          ...(terminal ? { controlTargets: 1 as const, terminalOutput: 1 as const } : {}),
          ...(usage
            ? { usageReceipts: { version: 1, "claude-code": "aggregate", codex: "partial" } as const }
            : {}),
          ...(prompts ? { promptFiles: 1 as const, controlTargets: 1 as const } : {}),
          ...(offer.sessionFiles ? { sessionFiles: 1 as const } : {}),
          ...(offer.sessionFiles && offer.promptFileRefs ? { promptFileRefs: 1 as const } : {}),
          device: { name: options.name, platform: "linux" },
          runtimes: [
            {
              id: "claude-code",
              installed: true,
              version: "2.1.287",
              loggedIn: true,
              ...(prompts ? { steer: 1 as const } : {}),
            },
          ],
        },
        {
          type: "projects.sync",
          projects: [
            { name: options.projectName, localId: options.localId, gitRemote: null, defaultBranch: "main" },
          ],
        },
      ],
      onResumeSessions: () => (lease ? [lease.sessionId] : []),
      onResumeCheckouts: () =>
        lease ? [{ sessionId: lease.sessionId, checkoutGeneration: lease.checkoutGeneration }] : [],
      onReady: () => {
        usage?.ready((frame) => {
          if (link === socket) socket.send(frame);
        });
        ready.resolve();
      },
      onDisconnect: clear,
      onRevoked: () => {
        clear();
        ready.reject(Error("File fixture revoked"));
      },
      onServerFrame: (frame) => {
        if (frame.type === "usage.ack") usage?.received(frame.id, frame.accepted);
        if (frame.type === "welcome") {
          negotiated = frame.sessionFiles === 1;
          references = offer.sessionFiles && offer.promptFileRefs && frame.promptFileRefs === 1;
          terminal?.negotiate(
            frame.controlTargets === 1 && frame.eventReceipts === 1 && frame.terminalOutput === 1,
          );
        }
        if (frame.type !== "session.files.query" || !negotiated) return;
        const deliver = () => answer(socket, frame);
        if (barrier) {
          held = deliver;
          barrier.resolve(true);
          barrier = undefined;
        } else deliver();
      },
      onCommand: (command, reply, current) => {
        if (!current() || link !== socket) return;
        const { id, kind, sessionId } = command;
        const ack = (ok: boolean) =>
          reply({ type: "ack", commandId: id, ok, ...(!ok ? { error: "unavailable" } : {}) });
        if (
          usage &&
          (kind === "prompt" || kind === "session.configure") &&
          lease?.sessionId === sessionId &&
          !command.folderExecution &&
          Id.safeParse(id).success
        )
          return usage.accept(kind, command.payload, ack);
        if (prompts && kind === "prompt" && !command.folderExecution && Id.safeParse(id).success)
          return acceptPrompt(sessionId, command.payload, ack);
        if (
          terminal &&
          kind === "prompt" &&
          lease?.sessionId === sessionId &&
          !command.folderExecution &&
          Id.safeParse(id).success
        )
          return terminal.accept(socket, sessionId, command.payload, ack);
        if (kind === "session.stop" && lease?.sessionId === sessionId) {
          terminal?.negotiate(false);
          lease = undefined;
          return ack(true);
        }
        if (
          kind !== "session.start" ||
          !Id.safeParse(sessionId).success ||
          !Id.safeParse(id).success ||
          command.folderExecution
        )
          return ack(false);
        const payload = SessionStartPayload.safeParse(command.payload);
        if (
          !payload.success ||
          payload.data.checkout !== 1 ||
          payload.data.projectLocalId !== options.localId ||
          payload.data.runtime !== "claude-code" ||
          payload.data.resumeRuntimeSessionId ||
          payload.data.worktree
        )
          return ack(false);
        if (lease) return ack(lease.commandId === id && lease.sessionId === sessionId);
        lease = { sessionId, commandId: id, checkoutGeneration: randomUUID() };
        socket.send({
          type: "event",
          sessionId,
          localSeq: 1,
          event: {
            type: "session.started",
            runtime: payload.data.runtime,
            runtimeSessionId: randomUUID(),
            startCommandId: id,
            checkout: { kind: "commit", baseSha: "a".repeat(40) },
            ...(negotiated ? { checkoutGeneration: lease.checkoutGeneration } : {}),
          },
        });
        socket.send({
          type: "event",
          sessionId,
          localSeq: 2,
          event: { type: "session.state", status: "idle" },
        });
        usage?.started(sessionId);
        ack(true);
      },
    });
    link = socket;
    const timer = setTimeout(() => ready.reject(Error("File fixture did not connect")), 10_000);
    socket.start();
    try {
      await ready.promise;
    } catch (error) {
      await disconnect();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  async function reconnect(next: FileOffer = offer) {
    await disconnect();
    offer = next;
    await start();
  }
  return {
    start,
    disconnect,
    reconnect,
    terminal: terminal?.controls,
    prompts,
    connected: () => link?.connected === true,
    holdNext() {
      if (!link?.connected || !negotiated || held || barrier) throw Error("File fixture is not ready");
      barrier = Promise.withResolvers<boolean>();
      return barrier.promise;
    },
    release() {
      const deliver = held;
      held = undefined;
      deliver?.();
    },
    deny(value: boolean) {
      disabled = value;
    },
    rename(before: string, after: string) {
      if (!files.has(before) || files.has(after) || !pathOf.safeParse(after).success)
        throw Error("Invalid fixture rename");
      files.delete(before);
      files.set(after, randomUUID());
    },
    async replaceCheckout(sessionId: string) {
      if (!lease || lease.sessionId !== sessionId) throw Error("Unknown fixture session");
      lease = { ...lease, checkoutGeneration: randomUUID() };
      await reconnect();
    },
  };
}

export async function startFakeDevice(
  adminApi: APIRequestContext,
  opts: FakeDeviceEnvOptions & {
    /** Override the parent of the disposable device fixtures in an isolated checkout. */
    fixtureRoot?: string;
    name: string;
    projectName: string;
    extraProjects?: string[];
    filePeer?: FileFixtureOptions;
    terminalPeer?: true;
    usagePeer?: UsageFixturePeer;
    /** 07.42-17: a device with the connector bridge, whose runtime does what the spec says. */
    connectorPeer?: true;
  },
): Promise<FakeDeviceHandle> {
  if (
    (opts.filePeer || opts.terminalPeer || opts.usagePeer || opts.connectorPeer) &&
    ([opts.filePeer, opts.terminalPeer, opts.usagePeer, opts.connectorPeer].filter(Boolean).length > 1 ||
      opts.host === "desktop" ||
      opts.env?.OCW_RUNTIME_HOST === "desktop" ||
      opts.extraProjects?.length)
  )
    throw Error("Use a single registered project on a signed service fixture");
  const home = deviceHome(opts.fixtureRoot);
  const repoParent = mkdtempSync(
    join(opts.fixtureRoot ? join(opts.fixtureRoot, "tmp") : tmpdir(), "ocw-e2e-repo-"),
  );
  const repo = createScratchRepo(repoParent, opts.projectName);
  const extraRepos = (opts.extraProjects ?? []).map((name) => ({
    name,
    dir: createScratchRepo(repoParent, name),
  }));

  const env = fakeDeviceEnv({ ...process.env, HOME: home, CODEX_HOME: join(home, ".codex") }, home, opts);
  let daemon: ChildProcess | null = null;
  let files: ReturnType<typeof createFileFixture> | undefined;
  let bridge: ReturnType<typeof connectorPeer> | undefined;
  const found: { deviceId?: string; projectId?: string; extra: Record<string, string> } = { extra: {} };
  const shutdown = async () => {
    const peer = files ?? bridge;
    if (peer) return peer.disconnect();
    const proc = daemon;
    daemon = null;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      proc.once("exit", () => resolve());
      proc.kill("SIGTERM");
    });
  };
  const cleanup = async (options?: { requireRevoke?: boolean }) => {
    try {
      await shutdown();
      if (found.deviceId) {
        const response = await adminApi
          .delete(`/api/v1/devices/${found.deviceId}`, { timeout: 10_000 })
          .catch(() => undefined);
        if (options?.requireRevoke && !response?.ok()) throw new Error("Fixture revocation failed");
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(repoParent, { recursive: true, force: true });
    }
  };

  try {
    const authority = fixtureAuthority(API_URL);
    const desktop =
      env.OCW_RUNTIME_HOST === "desktop"
        ? await test.step("Enroll the disposable desktop", () =>
            enrollFixtureDesktop(adminApi, home, opts.name))
        : undefined;
    found.deviceId =
      desktop?.deviceId ?? (await signedFixtureEnrollment(adminApi, home, opts.name, authority));
    const start = async () => {
      if (desktop)
        return test.step("Launch the desktop runtime with its private controller", () => desktop.start(env));
      const child = spawnFixtureRuntime(authority, { home, env, args: ["run"] });
      child.stdout?.resume();
      child.stderr?.resume();
      return child;
    };
    // Local CLI commands use only this fixture's disposable control provider.
    const runtimeCli = async (args: string[]) => {
      const result = await readFixtureCli(spawnFixtureRuntime(authority, { home, env, args }));
      if (result.code !== 0) throw new Error("Fixture runtime command failed.");
      return result.stdout;
    };
    const added = desktop
      ? await test.step("Register a repository on the desktop", () => runtimeCli(["add-project", repo]))
      : await runtimeCli(["add-project", repo]);
    const localId = (() => {
      try {
        return (JSON.parse(added) as { localId?: string }).localId ?? null;
      } catch {
        return null;
      }
    })();
    for (const extra of extraRepos) {
      await runtimeCli(["add-project", extra.dir]);
    }
    if (opts.filePeer || opts.terminalPeer || opts.usagePeer || opts.connectorPeer) {
      if (!localId || desktop) throw Error("Missing signed project registration");
      const keys = serviceDeviceKeys(authority.context, authority.provider);
      const config = { serverUrl: API_URL, deviceId: found.deviceId };
      const host = {
        name: opts.name,
        projectName: opts.projectName,
        localId,
        url: toWebSocketUrl(API_URL),
        getSignedCredential: (signal: AbortSignal) => exchangeDeviceKey(config, keys, signal),
      };
      if (opts.connectorPeer) bridge = connectorPeer(host);
      else
        files = createFileFixture({
          ...(opts.filePeer ?? {
            sessionFiles: false,
            promptFileRefs: false,
            paths: [],
            ...(opts.usagePeer ? { usagePeer: opts.usagePeer } : { terminalPeer: true as const }),
          }),
          ...host,
        });
      await (files ?? bridge)?.start();
    } else daemon = await start();

    await expect
      .poll(
        async () => {
          const devices = (await (await adminApi.get("/api/v1/devices")).json()) as {
            devices: Array<{ id: string; name: string; status: string }>;
          };
          const d = devices.devices.find(
            (x) => x.id === found.deviceId && x.name === opts.name && x.status === "online",
          );
          if (!d) return false;
          const projects = (await (await adminApi.get("/api/v1/projects")).json()) as {
            projects: Array<{ id: string; deviceId: string; name: string; available: boolean }>;
          };
          const idOf = (name: string) =>
            projects.projects.find((p) => p.deviceId === d.id && p.name === name && p.available)?.id;
          found.projectId = idOf(opts.projectName);
          for (const extra of extraRepos) {
            const id = idOf(extra.name);
            if (id) found.extra[extra.name] = id;
          }
          return found.projectId !== undefined && Object.keys(found.extra).length === extraRepos.length;
        },
        { timeout: 30_000, message: `${opts.name} comes online with ${opts.projectName}` },
      )
      .toBe(true);

    if (!found.deviceId || !found.projectId) throw new Error(`${opts.name} did not register its project`);
    const deviceId = found.deviceId;
    const projectId = found.projectId;
    const statusOf = async () => {
      const devices = (await (await adminApi.get("/api/v1/devices")).json()) as {
        devices: Array<{ id: string; status: string }>;
      };
      return devices.devices.find((d) => d.id === deviceId)?.status ?? "missing";
    };
    const restart = async () => {
      if ((daemon && daemon.exitCode === null) || (files ?? bridge)?.connected()) return;
      if (files) await files.reconnect();
      else if (bridge) await bridge.reconnect();
      else daemon = await start();
      await expect
        .poll(statusOf, { timeout: 30_000, message: `${opts.name} comes back online` })
        .toBe("online");
    };
    const removeProject = async () => {
      if (files || bridge) throw Error("The signed fixture has one fixed project");
      if (!localId) throw new Error("the scratch project's local id is unknown");
      await runtimeCli(["remove-project", localId]);
      await expect
        .poll(
          async () => {
            const projects = (await (await adminApi.get("/api/v1/projects")).json()) as {
              projects: Array<{ id: string; available: boolean }>;
            };
            return projects.projects.find((p) => p.id === projectId)?.available ?? false;
          },
          { timeout: 30_000, message: `${opts.projectName} is removed` },
        )
        .toBe(false);
    };
    return {
      deviceId,
      projectId,
      projectName: opts.projectName,
      extraProjectIds: { ...found.extra },
      ocwHome: home,
      runtimeCli,
      shutdown,
      ...(bridge ? { runtime: bridge.controls } : {}),
      ...(files?.terminal ? { terminal: files.terminal } : files && !opts.usagePeer ? { files } : {}),
      exited: () =>
        (files ?? bridge)
          ? !(files ?? bridge)?.connected()
          : daemon !== null && (daemon.exitCode !== null || daemon.signalCode !== null),
      restart,
      removeProject,
      stop: cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * A fake device that runs as a headless service (`OCW_RUNTIME_HOST=service`) with the isolated-server mark turned on
 * locally (`ocw-runtime isolated-server on`, which the running daemon reloads and reports), as an admin's build server
 * would be (07.16 D-19, PD-18). Resolves once `GET /devices` lists it as a service host with the mark.
 */
export async function startIsolatedServer(
  adminApi: APIRequestContext,
  opts: { name: string; projectName: string; extraProjects?: string[]; env?: Record<string, string> },
): Promise<FakeDeviceHandle> {
  const device = await startFakeDevice(adminApi, {
    ...opts,
    env: { ...opts.env, OCW_RUNTIME_HOST: "service" },
  });
  try {
    await device.runtimeCli(["isolated-server", "on"]);
    await expect
      .poll(
        async () => {
          const { devices } = (await (await adminApi.get("/api/v1/devices")).json()) as {
            devices: Array<{ id: string; hostKind?: string | null; isolatedServer?: boolean }>;
          };
          const d = devices.find((x) => x.id === device.deviceId);
          return d ? { hostKind: d.hostKind ?? null, isolatedServer: d.isolatedServer === true } : null;
        },
        { timeout: 30_000, message: `${opts.name} reports a service host with the isolated-server mark` },
      )
      .toEqual({ hostKind: "service", isolatedServer: true });
  } catch (err) {
    await device.stop();
    throw err;
  }
  return device;
}
