import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { type KeyObject, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import type { APIRequestContext } from "@playwright/test";
import type { ServiceControlProvider } from "../../apps/local-runtime/src/control-secret.js";
import { protectedSignerSlots, type ServiceKeyState } from "../../apps/local-runtime/src/device-key-store.js";
import type { DeviceSigner } from "../../apps/local-runtime/src/device-signer.js";
import type { PairingAuthority } from "../../apps/local-runtime/src/pair.js";
import { testControlHost } from "../../apps/local-runtime/src/testing-control.js";

const controls = new WeakMap<PairingAuthority, ServiceControlProvider>();

/**
 * A Work Zone server set up the way an owner does it (07.12-09, PD-02, PD-19): the workspace's own install script
 * (`curl -fsSL <api>/api/v1/runtime/install.sh | sh`) installs the bundle the API serves into a scratch HOME, then the
 * INSTALLED `ocw-runtime setup --yes --service none` pairs it by device code (the spec approves the printed link in
 * Settings › Devices) and registers a scratch repository. The supervisor holds a disposable test key in memory.
 * The service itself runs only the installed bundle, with signatures requested over a private pipe.
 *
 * PD-19, nothing here reaches the developer's machine:
 *   - every child gets an explicit env (never this process's: no inherited `OCW_*`, never the real HOME) with a scratch
 *     `HOME` (`OCW_HOME` = `<HOME>/.ocw`), `OCW_RUNTIME_FAKE=1` and `OCW_RUNTIME_UPDATES=off`;
 *   - `PATH` is a scratch bin (a `node` link to this node and an `npm` that runs `fake-npm.mjs`), the scratch
 *     `~/.local/bin`, `/usr/bin` and `/bin`: no real npm, no real Claude Code or Codex, no developer bin directory;
 *   - `--service none`: no service manager is touched.
 * This file imports nothing from Playwright at runtime, so its unit test runs under vitest.
 */

const REPO_ROOT = join(import.meta.dirname, "..", "..");
/** The fake `npm` (`e2e/support/fake-npm.mjs`). */
export const FAKE_NPM = join(import.meta.dirname, "fake-npm.mjs");
/** The workspace's Claude Agent SDK the fake npm links beside the installed bundle. */
export const WORKSPACE_SDK = join(
  REPO_ROOT,
  "apps",
  "local-runtime",
  "node_modules",
  "@anthropic-ai",
  "claude-agent-sdk",
);
/** macOS caps a Unix socket path at 104 bytes; the daemon's control socket is `<OCW_HOME>/runtime.sock`. */
const MAX_SOCKET_PATH = 100;

/** The test supervisor retains the private device signing key. Each CLI launch,
 * including an idle restart, gets a fresh anonymous pipe for public device handles,
 * signing requests and the independent, disposable management credential. */
function fixtureOrigin(server: string) {
  const url = new URL(server);
  if (
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Expected the local test workspace");
  return url.origin;
}

export function fixtureAuthority(server: string): PairingAuthority {
  const context = {
    origin: fixtureOrigin(server),
    clientId: "ocw-runtime",
    manager: "none" as const,
    uid: process.getuid?.() ?? -1,
    account: userInfo().username,
    reference: randomUUID(),
  };
  const keys = new Map<string, KeyObject>();
  const slots = protectedSignerSlots((_scope, id) => ({
    async save(key) {
      if (keys.has(id)) throw new Error("Duplicate slot");
      keys.set(id, key);
    },
    async load() {
      const key = keys.get(id);
      if (!key) throw new Error("Missing slot");
      return key;
    },
  }));
  let state: ServiceKeyState | null = null;
  const authorized = (id: string, fingerprint: string) =>
    keys.has(id) &&
    [state?.active, state?.pending].some((s) => s?.id === id && s.fingerprint === fingerprint);
  return {
    context,
    provider: {
      ...slots,
      attest: async () => ({
        manager: context.manager,
        account: context.account,
        uid: context.uid,
        kind: "restricted-signer",
        isolation: "restricted-helper",
      }),
      read: async () => structuredClone(state),
      async replace(_, revision, next, retire) {
        if (revision !== (state?.revision ?? null) || !isDeepStrictEqual(next.context, context)) return false;
        state = structuredClone(next);
        if (retire && retire !== state.active?.id && retire !== state.pending?.id) keys.delete(retire);
        return true;
      },
      authorize: (_, id, fingerprint) => authorized(id, fingerprint),
    },
  };
}

// The device signer interface is synchronous. Bounded, single-flight requests run on
// descriptor 3. Only the fixture bootstrap knows the protocol, never the production CLI.
const fixtureBootstrap = String.raw`
import {readSync,writeSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {dirname,resolve} from "node:path";
const pause=new Int32Array(new SharedArrayBuffer(4));
function call(...fields){
  const request=Buffer.from(JSON.stringify(fields)+"\n");
  const response=Buffer.alloc(32768);
  const deadline=Date.now()+10000;
  let written=0, read=0;
  while(Date.now()<deadline&&request.length<=response.length&&read<response.length){
    try{
      if(written<request.length){
        written+=writeSync(3,request,written,request.length-written);
        continue;
      }
      const count=readSync(3,response,read,response.length-read,null);
      if(!count)break;
      read+=count;
      if(response[read-1]===10){
        const result=JSON.parse(response.toString("utf8",0,read));
        if(result.ok===true)return result.value;
        break;
      }
    }catch(error){
      if(error?.code!=="EAGAIN"&&error?.code!=="EINTR")break;
      Atomics.wait(pause,0,0,2);
    }
  }
  throw new Error("Fixture signer unavailable");
}
const signer=(method,id,fingerprint)=>{
  const pub=call(method,id,fingerprint);
  const issue=(purpose,...args)=>call(purpose,id,pub.fingerprint,...args);
  return {...pub,signEnrollment:c=>issue("enrollment",c),signRecovery:c=>issue("recovery",c),
    signExchange:c=>issue("exchange",c),signSocket:(c,jwt)=>issue("socket",c,jwt)};
};
const provider={
  attest:async()=>call("attest"),
  create:async(_,id)=>signer("create",id),
  open:async(_,id,fingerprint)=>signer("open",id,fingerprint),
  authorize:(_,id,fingerprint)=>call("authorize",id,fingerprint),
  read:async()=>call("read"),
  replace:async(_,revision,state,retire)=>call("replace",revision,state,retire),
};
const entry=process.argv[1];
if(entry.endsWith("/src/cli.ts"))process.argv[1]=resolve(dirname(entry),"../bin/ocw-runtime");
const runtime=await import(pathToFileURL(entry).href);
runtime.registerPairingAuthority(async input=>({context:call("context",input),provider}));
runtime.registerServiceControlProvider(async home=>home===process.env.OCW_HOME ? {
  attest:provider.attest,
  readControl:async scope=>call("controlRead",scope),
  replaceControl:async(scope,before,next)=>call("controlReplace",scope,before,next),
  authorizeControl:(scope,revision)=>call("controlCurrent",scope,revision),
} : null);
`;

export function spawnFixtureRuntime(
  authority: PairingAuthority,
  options: {
    home: string;
    env: NodeJS.ProcessEnv;
    args: string[];
    controlProvider?: ServiceControlProvider;
    bundle?: string;
    cwd?: string;
  },
) {
  const { home, env, args, bundle, cwd } = options;
  const { context, provider } = authority;
  const control = options.controlProvider ?? controls.get(authority) ?? testControlHost().provider;
  controls.set(authority, control);
  if (fixtureOrigin(context.origin) !== context.origin || env.OCW_HOME !== home)
    throw new Error("Invalid fixture scope");
  const entry = bundle ?? join(REPO_ROOT, "apps", "local-runtime", "src", "cli.ts");
  const child = spawn(
    process.execPath,
    [...(bundle ? [] : ["--import", "tsx"]), "--input-type=module", "-e", fixtureBootstrap, entry, ...args],
    { env, cwd: cwd ?? REPO_ROOT, stdio: ["ignore", "pipe", "pipe", "pipe"] },
  );
  const pipe = child.stdio[3] as Duplex;
  const handles = new Map<string, DeviceSigner>();
  const refuse = (): never => {
    throw new Error("Fixture request refused");
  };
  async function dispatch(fields: unknown) {
    if (!Array.isArray(fields)) return refuse();
    const [method, id, key, challenge, jwt] = fields;
    if (method === "context") {
      if (
        id?.home !== home ||
        id.origin !== context.origin ||
        (id.reference && id.reference !== context.reference)
      )
        return refuse();
      return context;
    }
    if (method === "attest") return provider.attest();
    if (method === "controlRead") return control.readControl(id);
    if (method === "controlReplace") return control.replaceControl(id, key, challenge);
    if (method === "controlCurrent") return control.authorizeControl(id, key);
    if (method === "read") return provider.read(context);
    if (method === "replace") return provider.replace(context, id, key, challenge ?? undefined);
    if (typeof id !== "string") return refuse();
    if (method === "create" || method === "open") {
      const signer =
        method === "create" ? await provider.create(context, id) : await provider.open(context, id, key);
      handles.set(id, signer);
      return { publicKey: signer.publicKey, fingerprint: signer.fingerprint };
    }
    const signer = handles.get(id);
    if (!signer || signer.fingerprint !== key || !provider.authorize(context, id, key)) return refuse();
    switch (method) {
      case "authorize":
        return true;
      case "enrollment":
        return signer.signEnrollment(challenge);
      case "recovery":
        return signer.signRecovery(challenge);
      case "exchange":
        return signer.signExchange(challenge);
      case "socket":
        return signer.signSocket(challenge, jwt);
      default:
        return refuse();
    }
  }
  let buffered = "",
    busy = false;
  pipe.setEncoding("utf8");
  pipe.on("error", () => pipe.destroy());
  pipe.on("data", (chunk: string) => {
    buffered += chunk;
    if (busy || buffered.length > 32768) return pipe.destroy();
    if (!buffered.endsWith("\n")) return;
    busy = true;
    const line = buffered;
    buffered = "";
    void Promise.resolve()
      .then(() => dispatch(JSON.parse(line)))
      .then(
        (value) => ({ ok: true, value }),
        () => ({ ok: false }),
      )
      .then((response) => {
        busy = false;
        pipe.write(`${JSON.stringify(response)}\n`);
      })
      .catch(() => pipe.destroy());
  });
  return child;
}

export interface PairingPrompt {
  /** `<web>/settings/devices?pair=XXXX-XXXX` (`verificationUriComplete`). */
  url: string;
  code: string;
  checksum: string;
}

/** The checksum alone: the line the CLI prints for a person ends with a note. Empty when it is not one. */
export const checksumOf = (line: string) =>
  /^Key checksum ([a-f0-9]{64})(?: \(optional extra check\))?$/.exec(line)?.[1] ?? "";

/** A partial, redirected or mismatched prompt never supplies an approval URL. */
export function parsePairingPrompt(stdout: string): PairingPrompt | null {
  const url =
    /^Direct link (https?:\/\/[^\s]+\/settings\/devices\?pair=([0-9A-Z]{4}-[0-9A-Z]{4}))\r?\n/m.exec(stdout);
  const code = /^User code ([0-9A-Z]{4}-[0-9A-Z]{4})\r?\n/m.exec(stdout)?.[1];
  const checksum = /^Key checksum ([a-f0-9]{64})(?: \(optional extra check\))?\r?\n/m.exec(stdout)?.[1];
  if (!url?.[1] || !checksum || !code || url[2] !== code) return null;
  try {
    const origin = fixtureOrigin(url[1].split("?")[0] ?? "");
    if (url[1] !== `${origin}/settings/devices?pair=${code}`) return null;
    return { url: url[1], code, checksum };
  } catch {
    return null;
  }
}

/** Only the owner interaction can read a live prompt. Never forward arbitrary child text
 * to a test reporter on success, cancellation, refusal or early exit. */
export function setupProgress() {
  let pending = "",
    partial = "",
    prompt: PairingPrompt | null = null,
    finished = false;
  const steps: string[] = [];
  return {
    receive(chunk: string) {
      if (finished) return;
      if (!prompt) {
        pending = (pending + chunk).slice(-8192);
        prompt = parsePairingPrompt(pending);
        if (prompt) pending = "";
      }
      const lines = (partial + chunk).split("\n");
      partial = (lines.pop() ?? "").slice(-1024);
      for (const raw of lines) {
        const line = raw.trimEnd();
        if (line === "Paired with a protected device key.") steps.push("paired");
        else if (line.startsWith('Registered "')) steps.push("registered");
        else if (line.startsWith("No service installed")) steps.push("manual");
        else if (line.startsWith("Settings › Devices: ")) steps.push("settings");
        else if (line === "Share it with members and teams there.") steps.push("share");
      }
    },
    prompt: () => prompt,
    finish(code: number) {
      if (finished) return;
      pending = partial = "";
      prompt = null;
      finished = true;
      steps.push(code === 0 ? "complete" : "failed");
    },
    output: () => steps.join(" "),
  };
}

export function observeSetup(child: ChildProcess) {
  const progress = setupProgress();
  const prompt = Promise.withResolvers<PairingPrompt>();
  void prompt.promise.catch(() => undefined);
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    progress.receive(chunk);
    const current = progress.prompt();
    if (current) prompt.resolve(current);
  });
  child.stderr?.resume();
  const setupDone = new Promise<number>((resolve) => {
    const finish = (code: number | null) => {
      progress.finish(code ?? 128);
      prompt.reject(new Error("Device setup ended before review."));
      resolve(code ?? 128);
    };
    child.once("error", () => finish(null));
    child.once("close", finish);
  });
  return { pairing: prompt.promise, setupDone, setupOutput: progress.output };
}

export interface HeadlessDevice {
  deviceId: string;
  projectId: string;
}

/** Collect only the fixture command's stdout. Failed commands have a fixed diagnostic. */
export function readFixtureCli(proc: ChildProcess): Promise<CliResult> {
  return new Promise<CliResult>((resolve, reject) => {
    let stdout = "";
    proc.stderr?.resume();
    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    const timeout = setTimeout(() => proc.kill("SIGKILL"), 60_000);
    proc.once("error", () => {
      clearTimeout(timeout);
      reject(new Error("Fixture CLI could not start."));
    });
    proc.once("close", (code) => {
      clearTimeout(timeout);
      resolve({ code, stdout, stderr: code === 0 ? "" : "Fixture CLI failed." });
    });
  });
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface HeadlessServer {
  /** The scratch root holding everything below (removed by `stop()`). */
  root: string;
  /** The scratch `HOME`. */
  home: string;
  /** `<HOME>/.ocw`. */
  ocwHome: string;
  /** `<HOME>/.local/bin/ocw-runtime`, the launcher install.sh wrote. */
  shim: string;
  /** The scratch git repository setup registered (`<HOME>/src/<projectName>`). */
  repo: string;
  /** What install.sh printed (stdout and stderr). */
  installOutput: string;
  /** The live terminal review. Never include these fields in diagnostic output. */
  pairing: Promise<PairingPrompt>;
  /** Setup's exit code. */
  setupDone: Promise<number>;
  /** Fixed steps only. */
  setupOutput(): string;
  /** Each fake npm call's arguments. */
  npmCalls(): string[][];
  /** Starts the installed `ocw-runtime run` and waits until the device is online with its project available. */
  start(): Promise<HeadlessDevice>;
  restart(): Promise<HeadlessDevice>;
  /** Runs the installed `ocw-runtime <args>` with the device's env; resolves on any exit code. */
  cli(args: string[]): Promise<CliResult>;
  /** SIGTERM the daemon (and a setup still waiting), revoke the device, remove the scratch directories. */
  stop(): Promise<void>;
}

/** Single-quotes a value for `sh`. */
const shq = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

async function poll<T>(
  what: string,
  probe: () => Promise<T | null>,
  { timeoutMs = 30_000, intervalMs = 500 } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe().catch(() => null);
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error(`${what}: not within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Installs the runtime from `apiUrl`'s install script into a scratch HOME (rejects when the script fails), then starts
 * `ocw-runtime setup --yes --server <apiUrl> --name <name> --project <repo> --service none`, which waits for the
 * owner's approval of the live terminal request. `adminApi` (the owner, signed in) finds the device and revokes it in `stop()`.
 */
export async function startHeadlessServer(
  adminApi: APIRequestContext,
  opts: { name: string; projectName: string; apiUrl?: string },
): Promise<HeadlessServer> {
  const apiUrl = opts.apiUrl ?? process.env.OCW_E2E_API_URL ?? "http://localhost:4000";
  const authority = fixtureAuthority(apiUrl);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-hs-")));
  const home = join(root, "home");
  const ocwHome = join(home, ".ocw");
  const localBin = join(home, ".local", "bin");
  const shim = join(localBin, "ocw-runtime");
  const bin = join(root, "bin");
  const repo = join(home, "src", opts.projectName);
  if (join(ocwHome, "runtime.sock").length > MAX_SOCKET_PATH) {
    rmSync(root, { recursive: true, force: true });
    throw new Error("The fixture needs a shorter temporary root for its control socket.");
  }

  let setup: ChildProcess | null = null;
  let daemon: ChildProcess | null = null;
  let deviceId: string | null = null;
  const stop = async () => {
    const children = [setup, daemon].filter((c): c is ChildProcess => c !== null);
    setup = null;
    daemon = null;
    for (const child of children) child.kill("SIGTERM");
    await Promise.all(children.map((c) => waitForExit(c, 12_000)));
    const saved = (await authority.provider
      .read(authority.context)
      .catch(() => null)) as ServiceKeyState | null;
    deviceId ??= saved?.active?.recovery.deviceId ?? null;
    if (deviceId) await adminApi.delete(`/api/v1/devices/${deviceId}`).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  };

  try {
    // ---- the scratch machine: a bin with node and the fake npm, a HOME, a git repository inside it
    mkdirSync(bin, { recursive: true });
    mkdirSync(repo, { recursive: true });
    symlinkSync(process.execPath, join(bin, "node"));
    writeFileSync(
      join(bin, "npm"),
      `#!/bin/sh\n# fake npm (07.12-09, PD-19)\nexec ${shq(process.execPath)} ${shq(FAKE_NPM)} "$@"\n`,
    );
    chmodSync(join(bin, "npm"), 0o755);
    writeFileSync(
      join(repo, "README.md"),
      `# ${opts.projectName}\n\nScratch repository for an end-to-end test.\n`,
    );
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, stdio: "ignore", env: { PATH: "/usr/bin:/bin", HOME: home } });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("-c", "user.email=e2e@ocw.test", "-c", "user.name=E2E", "commit", "-qm", "init");

    const env: NodeJS.ProcessEnv = {
      HOME: home,
      OCW_HOME: ocwHome,
      PATH: [bin, localBin, "/usr/bin", "/bin"].join(":"),
      TMPDIR: root,
      OCW_RUNTIME_FAKE: "1",
      OCW_RUNTIME_FAKE_DELAY_MS: "120",
      OCW_RUNTIME_UPDATES: "off",
    };

    // ---- curl … | sh, exactly the command Settings › Devices shows
    const installOutput = await new Promise<string>((resolve, reject) => {
      execFile(
        "/bin/sh",
        ["-c", `curl -fsSL ${shq(`${apiUrl}/api/v1/runtime/install.sh`)} | sh`],
        { env, cwd: home, timeout: 120_000 },
        (err, stdout, stderr) => {
          const text = `${stdout}${stderr}`;
          if (err) reject(new Error("Fixture runtime installation failed."));
          else resolve(text);
        },
      );
    });
    if (!existsSync(shim)) throw new Error("The fixture launcher is missing.");
    // Exercise the launcher, then embed the very same installed bundle with the private signer.
    execFileSync(shim, ["--version"], { env, cwd: home, stdio: "ignore", timeout: 30000 });
    const bundle = join(ocwHome, "runtime", "current", "ocw-runtime.mjs");
    const launch = (args: string[]) =>
      spawnFixtureRuntime(authority, { args, env, home: ocwHome, bundle, cwd: home });
    const child = launch([
      "setup",
      "--yes",
      "--server",
      apiUrl,
      "--name",
      opts.name,
      "--project",
      repo,
      "--service",
      "none",
    ]);
    setup = child;
    const observed = observeSetup(child);
    const setupDone = observed.setupDone.then((code) => {
      if (setup === child) setup = null;
      return code;
    });

    const listProjects = async () =>
      (await (await adminApi.get("/api/v1/projects")).json()) as {
        projects: Array<{ id: string; deviceId: string; name: string; available: boolean }>;
      };

    const statusOf = async (id: string) => {
      const result = await adminApi.get("/api/v1/devices");
      if (!result.ok()) return null;
      const { devices } = (await result.json()) as { devices: { id: string; status: string }[] };
      return devices.find((d) => d.id === id)?.status ?? null;
    };
    const start = async (): Promise<HeadlessDevice> => {
      if ((await setupDone) !== 0) throw new Error("Protected device setup failed.");
      const record = JSON.parse(readFileSync(join(ocwHome, "runtime.json"), "utf8")) as {
        deviceId?: string;
        organizationId?: string;
        deviceKeyRef?: string;
        serverUrl?: string;
      };
      if (
        !record.deviceId ||
        !record.organizationId ||
        record.deviceKeyRef !== authority.context.reference ||
        record.serverUrl !== apiUrl ||
        existsSync(join(ocwHome, "device-token")) ||
        (deviceId && record.deviceId !== deviceId)
      )
        throw new Error("The protected device registration changed.");
      if (daemon) throw new Error("The fixture daemon is already running.");
      const id = record.deviceId;
      deviceId = id;
      const proc = launch(["run"]);
      proc.stdout?.resume();
      proc.stderr?.resume();
      daemon = proc;
      return poll("Protected fixture with its project", async () => {
        if (proc.exitCode !== null || (await statusOf(id)) !== "online") return null;
        const project = (await listProjects()).projects.find(
          (p) => p.deviceId === id && p.name === opts.projectName && p.available,
        );
        return project ? { deviceId: id, projectId: project.id } : null;
      });
    };

    const restart = async () => {
      if (!deviceId || !daemon) throw new Error("The fixture daemon is not running.");
      const id = deviceId;
      daemon.kill("SIGTERM");
      await waitForExit(daemon, 12000);
      if (daemon.exitCode !== 0) throw new Error("The fixture daemon did not shut down cleanly.");
      daemon = null;
      await poll("The previous signed link closed", async () =>
        (await statusOf(id)) === "offline" ? true : null,
      );
      return start();
    };

    const cli = (args: string[]) => readFixtureCli(launch(args));

    const npmCalls = () => {
      const file = join(ocwHome, "runtime", "versions", "fake-npm.log");
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
    };

    return {
      root,
      home,
      ocwHome,
      shim,
      repo,
      installOutput,
      pairing: observed.pairing,
      setupDone,
      setupOutput: observed.setupOutput,
      restart,
      npmCalls,
      start,
      cli,
      stop,
    };
  } catch (err) {
    await stop();
    throw err;
  }
}
