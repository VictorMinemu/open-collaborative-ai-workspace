// 07.22-13 (D-06, Pitfalls 3, 4 and 6): the device copies a member's Git repository into a temporary folder of its
// managed root. The device trusts nothing the API decided: it re-checks the URL's shape, decides the host against the
// payload's allowed hosts with the same `@ocw/egress-policy` rules as the API, resolves the name once, decides EVERY
// answer and pins git to the first one (curl's resolve override), with redirects off, so neither a DNS answer that
// changed since the API looked (rebinding) nor a redirect can make this device reach a private, loopback, link-local or
// metadata address. Git runs hermetically (`hermeticGitEnv` plus `-c` overrides that always win): no credential
// helper, askpass, netrc, global or system config, hooks, template or submodules, so a server's own git credentials can
// never serve a member's copy. A size watchdog and the deadline kill git's whole process group and remove the folder.
// Failures are fixed codes; git's output goes only to the local log, sanitised.

import { execFile, spawn } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import { lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCloneUrlShape } from "@ocw/contracts";
import {
  decideAddress,
  decideHost,
  type EgressDecision,
  type EgressTarget,
  normalizeHost,
} from "@ocw/egress-policy";
import type { Logger } from "./logger.js";
import { hermeticGitEnv, NULL_DEVICE, ProjectCreateError } from "./project-create.js";
import { sanitizeString } from "./sanitize.js";

/**
 * The first release of each maintained git line with the November 2026 fixes (CVE-2026-111760, CVE-2026-113408). A
 * plain, non-recursive clone reaches CVE-2026-111760 and no configuration neutralises it, so a device copies only with
 * one of these or anything newer; lines before 2.50 never got the fix. The other clone CVEs since 2.39 are neutralised
 * by the hermetic settings below and are fixed in these releases anyway. Per-CVE reasoning:
 * .planning/phases/07.22-work-zone-for-everyone-and-teams-in-view/07.22-CLONE-GIT-VERSION.md (ADR-0058).
 */
export const CLONE_GIT_FIXED_RELEASES = [
  [2, 50, 2],
  [2, 51, 3],
  [2, 52, 1],
  [2, 53, 1],
  [2, 54, 1],
  [2, 55, 1],
  [2, 56, 1],
] as const;

/** The release the doctor names: the newest line's fixed release. */
export const MIN_CLONE_GIT_VERSION = CLONE_GIT_FIXED_RELEASES[
  CLONE_GIT_FIXED_RELEASES.length - 1
] as readonly [number, number, number];

/**
 * Whether `git --version` output names a git that may copy (`git version 2.56.1`, `… (Apple Git-157)`,
 * `….windows.1`): a fixed release of its line or later, or a line newer than every listed one. Distro builds with
 * backported fixes keep their old version string and stay off; the version is all a device can check.
 */
export function gitVersionSupportsClone(versionText: string | null | undefined): boolean {
  const m = /^git version (\d+)\.(\d+)\.(\d+)/.exec((versionText ?? "").trim());
  if (!m) return false;
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [lastMajor, lastMinor] = MIN_CLONE_GIT_VERSION;
  if (major !== lastMajor) return major > lastMajor;
  if (minor > lastMinor) return true;
  const line = CLONE_GIT_FIXED_RELEASES.find(([, min]) => min === minor);
  return line !== undefined && patch >= line[2];
}

/** `git --version` of the git on `env`'s PATH (C locale, nothing else inherited), or null when git does not run. */
export function gitVersionText(env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["--version"],
      { env: { PATH: env.PATH ?? "", LANG: "C", LC_ALL: "C" }, timeout: 10_000, windowsHide: true },
      (err, stdout) => resolve(err ? null : String(stdout).trim()),
    );
  });
}

/** One DNS answer. */
export interface LookupAnswer {
  address: string;
  family: number;
}

/**
 * What a clone may be given besides its options. Production passes nothing (or only `log`); the rest are test-only
 * constructor parameters (never environment variables), so a test can reach a local server without loosening the
 * production rules.
 */
export interface CloneDeps {
  /** Resolves a host to all its addresses (default: the system resolver, `all: true`). */
  lookup?: (host: string) => Promise<LookupAnswer[]>;
  /**
   * Test-only: replaces the address decision (`decideAddress`) on each answer, and admits the exact `host:port`
   * entries on a non-default port. Production decides with `@ocw/egress-policy` and no private hosts.
   */
  addressPolicy?: {
    privateHosts: readonly string[];
    decide: (target: EgressTarget & { address: string }) => EgressDecision;
  };
  /** Test-only: extra `-c key=value` pairs placed BEFORE the fixed ones, so they can never override them. */
  extraGitConfig?: ReadonlyArray<readonly [string, string]>;
  /** How often the size watchdog measures the folder (default 500 ms). */
  pollMs?: number;
  /** Where failure details go, sanitised (never the wire). */
  log?: Logger;
}

export interface CloneOptions {
  /** The payload's URL (shape-checked again here). */
  url: string;
  /** The organization's allowed Git sites, as the payload carries them. */
  allowedHosts: readonly string[];
  /** An empty folder git clones into; removed on every failure. */
  tmpDir: string;
  /** How long git may run before its process group is killed (`clone_timeout`). */
  deadlineMs: number;
  /** The most bytes the copy may take on disk (`clone_too_large`). */
  maxBytes: number;
}

/** The most entries the size walk visits; more counts as too large (a bounded walk, never an unbounded one). */
const SIZE_WALK_MAX_ENTRIES = 200_000;
/** The most bytes of git's stderr kept for the local log. */
const STDERR_MAX = 16 * 1024;

/** The bytes under `dir` (regular files, links not followed); Infinity past the entry bound. */
async function folderBytes(dir: string): Promise<number> {
  let total = 0;
  let seen = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue; // a pack file renamed meanwhile: the next poll sees it
    }
    for (const e of entries) {
      if (++seen > SIZE_WALK_MAX_ENTRIES) return Number.POSITIVE_INFINITY;
      const p = join(current, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile())
        total += await lstat(p).then(
          (s) => s.size,
          () => 0,
        );
    }
  }
  return total;
}

/** The fixed code for git's (C-locale) output; the text itself never leaves the device. */
export function cloneErrorCode(
  stderr: string,
): "clone_auth_required" | "clone_not_found" | "clone_redirect" | "clone_failed" {
  if (/returned error: 30[0-8]\b|redirect/i.test(stderr)) return "clone_redirect";
  if (
    /returned error: 40[13]\b|Authentication failed|could not read (Username|Password)|terminal prompts disabled/i.test(
      stderr,
    )
  )
    return "clone_auth_required";
  if (/returned error: 404\b|fatal: repository .* not found/i.test(stderr)) return "clone_not_found";
  return "clone_failed";
}

/** The host and address as git's resolve override takes them (`HOST:PORT:ADDRESS`, an IPv6 address in brackets). */
function resolveEntry(host: string, port: number, address: string): string {
  return `${host}:${port}:${isIP(address) === 6 ? `[${address}]` : address}`;
}

/** Re-checks the URL and every DNS answer; the address git is pinned to. Throws `clone_refused`. */
async function validatedTarget(
  opts: CloneOptions,
  deps: CloneDeps,
): Promise<{ host: string; port: number; address: string }> {
  const shape = checkCloneUrlShape(opts.url);
  if (!shape.ok) throw new ProjectCreateError("clone_refused");
  const host = normalizeHost(shape.host);
  const policy = {
    mode: "allowlist" as const,
    allowHosts: opts.allowedHosts,
    privateHosts: deps.addressPolicy?.privateHosts ?? [],
  };
  if (!decideHost({ ...policy, host, port: shape.port }).allowed)
    throw new ProjectCreateError("clone_refused");
  // An IP literal is refused by the allowed-host grammar already; a name is resolved once, here.
  const lookup = deps.lookup ?? ((h: string) => dnsLookup(h, { all: true, verbatim: true }));
  let answers: LookupAnswer[];
  try {
    answers = await lookup(host);
  } catch {
    throw new ProjectCreateError("clone_failed");
  }
  if (answers.length === 0) throw new ProjectCreateError("clone_failed");
  for (const a of answers) {
    const target = { host, port: shape.port, address: a.address };
    const decision = deps.addressPolicy
      ? deps.addressPolicy.decide(target)
      : decideAddress({ ...policy, ...target });
    if (!decision.allowed) throw new ProjectCreateError("clone_refused");
  }
  return { host, port: shape.port, address: normalizeHost((answers[0] as LookupAnswer).address) };
}

/** git's argv for one pinned, hermetic, shallow copy into `tmpDir` (exported for its unit test). */
export function cloneArgs(
  target: { host: string; port: number; address: string },
  url: string,
  tmpDir: string,
  extra: CloneDeps["extraGitConfig"],
): string[] {
  const config: Array<readonly [string, string]> = [
    ...(extra ?? []),
    ["credential.helper", ""],
    ["core.askPass", ""],
    ["protocol.allow", "never"],
    ["protocol.https.allow", "always"],
    ["protocol.file.allow", "never"],
    ["http.followRedirects", "false"],
    ["transfer.fsckObjects", "true"],
    ["fetch.fsckObjects", "true"],
    // CVE-2025-48385: never fetch bundles a server advertises (off by default; pinned so no config can turn it on).
    ["transfer.bundleURI", "false"],
    ["submodule.recurse", "false"],
    ["core.hooksPath", NULL_DEVICE],
    ["http.curloptResolve", resolveEntry(target.host, target.port, target.address)],
  ];
  return [
    ...config.flatMap(([k, v]) => ["-c", `${k}=${v}`]),
    "clone",
    "--quiet",
    "--no-recurse-submodules",
    "--template=",
    "--single-branch",
    "--depth",
    "1",
    "--",
    url,
    tmpDir,
  ];
}

type Ended =
  | { kind: "exit"; code: number | null; stderr: string }
  | { kind: "killed"; reason: "timeout" | "too_large" };

/** Runs git in its own process group, killed whole at the deadline or the size cap. */
function runClone(
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  opts: CloneOptions,
  pollMs: number,
): Promise<Ended> {
  return new Promise((resolve, reject) => {
    const posix = process.platform !== "win32";
    const child = spawn("git", args, {
      cwd,
      env,
      detached: posix,
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    let killed: "timeout" | "too_large" | null = null;
    let measuring = false;
    const killTree = (reason: "timeout" | "too_large") => {
      if (killed) return;
      killed = reason;
      try {
        if (posix && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const deadline = setTimeout(() => killTree("timeout"), opts.deadlineMs);
    const watchdog = setInterval(() => {
      if (measuring || killed) return;
      measuring = true;
      void folderBytes(opts.tmpDir)
        .then((bytes) => {
          if (bytes > opts.maxBytes) killTree("too_large");
        })
        .finally(() => {
          measuring = false;
        });
    }, pollMs);
    const done = () => {
      clearTimeout(deadline);
      clearInterval(watchdog);
    };
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < STDERR_MAX) stderr += chunk.slice(0, STDERR_MAX - stderr.length);
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      done();
      reject(err.code === "ENOENT" ? new ProjectCreateError("git_missing") : err);
    });
    child.on("close", (code) => {
      done();
      resolve(killed ? { kind: "killed", reason: killed } : { kind: "exit", code, stderr });
    });
  });
}

/**
 * Copies `opts.url` into `opts.tmpDir` (which must exist and be empty): re-validated, resolved, pinned, hermetic,
 * shallow, bounded. Throws `ProjectCreateError` with a fixed code and removes `tmpDir` on every failure.
 */
export async function cloneIntoTemp(opts: CloneOptions, deps: CloneDeps = {}): Promise<void> {
  let scratch: string | null = null;
  try {
    const target = await validatedTarget(opts, deps);
    scratch = await mkdtemp(join(tmpdir(), "ocw-git-home-"));
    const args = cloneArgs(target, opts.url, opts.tmpDir, deps.extraGitConfig);
    const ended = await runClone(args, hermeticGitEnv(scratch), scratch, opts, deps.pollMs ?? 500);
    if (ended.kind === "killed") {
      throw new ProjectCreateError(ended.reason === "timeout" ? "clone_timeout" : "clone_too_large");
    }
    if (ended.code !== 0) {
      const code = cloneErrorCode(ended.stderr);
      deps.log?.warn("git copy failed", {
        code,
        error: sanitizeString(ended.stderr.trim(), [opts.tmpDir, scratch]),
      });
      throw new ProjectCreateError(code);
    }
    // A copy that finished between two polls is measured once more.
    if ((await folderBytes(opts.tmpDir)) > opts.maxBytes) throw new ProjectCreateError("clone_too_large");
  } catch (err) {
    await rm(opts.tmpDir, { recursive: true, force: true }).catch(() => undefined);
    if (err instanceof ProjectCreateError) throw err;
    deps.log?.warn("git copy failed", {
      code: "clone_failed",
      error: sanitizeString(err instanceof Error ? err.message : String(err), [opts.tmpDir]),
    });
    throw new ProjectCreateError("clone_failed");
  } finally {
    if (scratch !== null) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}
