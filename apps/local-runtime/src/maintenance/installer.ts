// ADR-0134: install a Claude Code or Codex that is not on this device, with the vendor's own installer, so nobody has
// to open a terminal before the first session. The result is the vendor's normal per-user install (`native`,
// `codex_standalone`), which the 07.11 updater already keeps up to date.
//
// Which script runs is fixed here (never named by the server, D-05): the vendor's https URL, redirects only inside the
// vendor's domains. The scripts check the sha256 of what they download, and get the exact version this device checked
// against the compatibility manifest. Same child rules as an update: no shell string, own process group, filtered
// environment, time limit, sanitised output, never `sudo`.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type RuntimeId, RuntimeVersion } from "@ocw/contracts";
import { defaultExec } from "../claude/detect.js";
import { type InstallResolution, isInstallable } from "./install-method.js";
import {
  failed,
  type HeldInstallLock,
  InstallLock,
  KILL_GRACE_MS,
  probeVersion,
  progressReporter,
  type RunResult,
  type RunUpdateOptions,
  runChild,
  STDIO_GRACE_MS,
  sanitizeUpdateOutput,
  updateChildEnv,
} from "./runner.js";

/** Each CLI is a 150 to 200 MB download: a slow line gets twenty minutes. */
export const INSTALL_TIMEOUT_MS = 20 * 60 * 1000;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_SCRIPT_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;

interface OfficialInstaller {
  /** Without its extension: `.sh`, or `.ps1` on Windows. */
  url: string;
  /** The vendor's domains a redirect may lead to (each with its subdomains). */
  domains: readonly string[];
}

const INSTALLERS: Readonly<Record<RuntimeId, OfficialInstaller>> = {
  "claude-code": {
    url: "https://claude.ai/install",
    domains: ["claude.ai", "claude.com", "anthropic.com"],
  },
  codex: { url: "https://chatgpt.com/codex/install", domains: ["chatgpt.com", "openai.com"] },
};

function vendorUrl(url: URL, domains: readonly string[]): boolean {
  return (
    url.protocol === "https:" && domains.some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`))
  );
}

/** The vendor's install script, or null when it cannot be had (offline, blocked, a page instead of a script). */
export async function fetchInstallScript(
  runtime: RuntimeId,
  platform: NodeJS.Platform,
  fetchFn: typeof fetch = fetch,
): Promise<string | null> {
  const { url: start, domains } = INSTALLERS[runtime];
  const windows = platform === "win32";
  try {
    const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    let url = new URL(`${start}.${windows ? "ps1" : "sh"}`);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!vendorUrl(url, domains)) return null;
      const res = await fetchFn(url.toString(), { redirect: "manual", signal });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (location) {
        await res.body?.cancel();
        url = new URL(location, url);
        continue;
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        return null;
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > MAX_SCRIPT_BYTES) return null;
        chunks.push(chunk);
      }
      const script = Buffer.concat(chunks).toString("utf8");
      const looksRight = windows ? /\S/.test(script) && !/^\s*</.test(script) : script.startsWith("#!");
      return looksRight ? script : null;
    }
    return null;
  } catch {
    return null;
  }
}

/** How the saved script is run for `candidate`. */
function installCommand(
  runtime: RuntimeId,
  candidate: string,
  script: string,
  windows: boolean,
  env: NodeJS.ProcessEnv,
): { file: string; args: string[]; env: Record<string, string> } {
  // Claude's script takes the version as its argument; Codex's reads the environment, and must not ask anything.
  const args = runtime === "claude-code" ? [script, candidate] : [script];
  const extra: Record<string, string> =
    runtime === "codex" ? { CODEX_RELEASE: candidate, CODEX_NON_INTERACTIVE: "1" } : {};
  if (windows) {
    const root = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
    return {
      file: join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ...args],
      env: extra,
    };
  }
  const shell = runtime === "claude-code" ? "bash" : "sh";
  return { file: existsSync(`/bin/${shell}`) ? `/bin/${shell}` : shell, args, env: extra };
}

export interface InstallerOptions extends RunUpdateOptions {
  /** Finds the CLI again, before (installed meanwhile?) and after the script. */
  reResolve: () => InstallResolution;
  platform?: NodeJS.Platform;
  fetchFn?: typeof fetch;
}

/** Installs `candidate` of the missing `resolution.runtime`, under the install root's lock like an update. */
export async function runInstall(opts: InstallerOptions): Promise<RunResult> {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const exec = opts.exec ?? defaultExec;
  const windows = (opts.platform ?? process.platform) === "win32";
  const { runtime, installRoot } = opts.resolution;
  if (!isInstallable(opts.resolution) || !installRoot || !RuntimeVersion.safeParse(opts.candidate).success) {
    return failed(null, "", "this CLI cannot be installed here");
  }
  let lock: HeldInstallLock | undefined = opts.lock;
  if (!lock) {
    const taken = await new InstallLock(opts.lockDir).acquire(installRoot);
    if (taken === "busy") return failed(null, "", "another install is in progress");
    lock = taken;
  }
  const held = lock;
  let dir: string | null = null;
  try {
    // Under the lock: the person, or another daemon, may have installed it since the check.
    const before = opts.reResolve();
    if (before.binPath) {
      const version = await probeVersion(before.binPath, exec);
      if (version === null) return failed(null, "", "could not read the version of the installed CLI");
      return { outcome: "unchanged", fromVersion: version, toVersion: version, output: "" };
    }
    const progress = progressReporter(opts.onProgress, home, opts.now ?? Date.now);
    progress("Downloading the official installer");
    const script = await fetchInstallScript(runtime, windows ? "win32" : "linux", opts.fetchFn);
    if (script === null) return failed(null, "", "could not download the official installer");
    dir = await mkdtemp(join(env.TMPDIR || tmpdir(), "ocw-install-"));
    const file = join(dir, windows ? "install.ps1" : "install.sh");
    await writeFile(file, script, { mode: 0o600 });
    const command = installCommand(runtime, opts.candidate, file, windows, env);
    const child = await runChild(
      opts.spawnFn ?? spawn,
      command.file,
      command.args,
      updateChildEnv(env, { ...command.env, [windows ? "USERPROFILE" : "HOME"]: home }),
      home,
      {
        timeoutMs: opts.timeoutMs ?? INSTALL_TIMEOUT_MS,
        killGraceMs: opts.killGraceMs ?? KILL_GRACE_MS,
        stdioGraceMs: opts.stdioGraceMs ?? STDIO_GRACE_MS,
      },
      progress,
      (pid) => {
        held.recordInstaller(pid).catch(() => undefined);
      },
    );
    const output = sanitizeUpdateOutput(child.raw, [dir], home);
    if (child.spawnError) return failed(null, output, "the installer could not be started");
    if (child.timedOut) return failed(null, output, "the install timed out");
    if (child.code !== 0) {
      return failed(null, output, `the installer exited with code ${child.code ?? "unknown"}`);
    }
    const after = opts.reResolve();
    if (!after.binPath) return failed(null, output, "the installer ended but the CLI was not found");
    const toVersion = await probeVersion(after.binPath, exec);
    if (toVersion === null) return failed(null, output, "the installed CLI does not run on this device");
    return { outcome: "succeeded", fromVersion: null, toVersion, output };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    if (!opts.lock) await held.release();
  }
}
