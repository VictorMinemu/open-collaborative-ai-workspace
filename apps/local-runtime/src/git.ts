// Git adapter. Uses the `git` binary via execFile (no shell). Everything returned is repo-relative.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { appendFile, lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { devNull } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  CHECKOUT_GONE,
  DIFF_FILE_LIMIT,
  DiffFile,
  NO_GIT_WORKTREE_MESSAGE,
  safeDiffHeaders,
} from "@ocw/contracts";
import { reserveCheckout, withCheckoutAllocation } from "./checkout.js";
import { sanitizeDiffPatch } from "./diff-frame.js";
import { redact } from "./sanitize.js";

export const PATCH_MAX_BYTES = 500 * 1024;
const WORKTREE_DIR = ".ocw-worktrees";

export class GitError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
  ) {
    super(message);
    this.name = "GitError";
  }
}

interface GitRun {
  stdout: string;
  code: number;
}

function git(
  cwd: string,
  args: string[],
  opts: { allowCodes?: number[]; maxBuffer?: number; allocation?: boolean } = {},
): Promise<GitRun> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      opts.allocation
        ? [
            "--no-pager",
            "--no-replace-objects",
            "-c",
            `core.hooksPath=${devNull}`,
            "-c",
            "core.fsmonitor=false",
            "-c",
            "protocol.allow=never",
            "-c",
            "submodule.recurse=false",
            ...args,
          ]
        : args,
      {
        cwd,
        maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
        windowsHide: true,
        ...(opts.allocation ? { timeout: 30_000 } : {}),
        env: opts.allocation
          ? {
              PATH: process.env.PATH,
              SystemRoot: process.env.SystemRoot,
              LC_ALL: "C",
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: devNull,
              GIT_TERMINAL_PROMPT: "0",
              GIT_OPTIONAL_LOCKS: "0",
              GIT_NO_LAZY_FETCH: "1",
              GIT_ALLOW_PROTOCOL: "",
              GIT_ATTR_NOSYSTEM: "1",
            }
          : { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
      },
      (err, stdout, stderr) => {
        const errCode = (err as { code?: unknown } | null)?.code;
        const code = !err ? 0 : typeof errCode === "number" ? errCode : -1;
        if (code === 0 || opts.allowCodes?.includes(code)) {
          resolve({ stdout: String(stdout), code });
          return;
        }
        if (opts.allocation) {
          reject(unavailable());
          return;
        }
        // stderr may contain absolute paths; callers sanitise before anything leaves the device.
        reject(new GitError(`git ${args[0]} failed: ${String(stderr).trim() || String(err)}`, code));
      },
    );
  });
}

async function gitOrNull(cwd: string, args: string[]): Promise<string | null> {
  try {
    const out = (await git(cwd, args)).stdout.trim();
    return out || null;
  } catch {
    return null;
  }
}

/** Strip credentials from a remote URL (`https://user:token@host/x` -> `https://host/x`). */
export function sanitizeRemoteUrl(url: string | null): string | null {
  if (!url) return null;
  return redact(url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/\s]+@/i, "$1"));
}

export interface RepoInfo {
  isRepo: boolean;
  branch: string | null;
  headSha: string | null;
  remote: string | null;
  defaultBranch: string | null;
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  return (await gitOrNull(cwd, ["rev-parse", "--is-inside-work-tree"])) === "true";
}

/** Refs and settings only. Never `git status`: a repository's own `core.fsmonitor` and filters name programs it runs. */
export async function repoInfo(cwd: string): Promise<RepoInfo> {
  if (!(await isGitRepo(cwd))) {
    return { isRepo: false, branch: null, headSha: null, remote: null, defaultBranch: null };
  }
  const [branch, headSha, remote, originHead] = await Promise.all([
    gitOrNull(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]),
    gitOrNull(cwd, ["rev-parse", "--verify", "-q", "HEAD"]),
    gitOrNull(cwd, ["remote", "get-url", "origin"]),
    gitOrNull(cwd, ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]),
  ]);
  const defaultBranch = originHead ? originHead.replace(/^origin\//, "") : branch;
  return {
    isRepo: true,
    branch,
    headSha,
    remote: sanitizeRemoteUrl(remote),
    defaultBranch,
  };
}

// Git knows the empty tree for its own object format without writing an object.
async function captureHead(top: string) {
  const ref = await plumbing(top, ["symbolic-ref", "-q", "HEAD"], [1]);
  const headSha = await plumbing(top, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], [1]);
  if (ref !== null && !ref.startsWith("refs/heads/")) throw unavailable();
  const branch = ref?.slice("refs/heads/".length) ?? null;
  if (headSha !== null) {
    if (!sha.test(headSha)) throw unavailable();
    return { branch, headSha, comparison: headSha };
  }
  if (!ref || (await plumbing(top, ["show-ref", "--verify", "--quiet", ref], [1])) !== null)
    throw unavailable();
  const format = await plumbing(top, ["rev-parse", "--show-object-format"]);
  if (format !== "sha1" && format !== "sha256") throw unavailable();
  return { branch, headSha, comparison: createHash(format).update("tree 0\0").digest("hex") };
}

const diffArgs = ["--no-color", "--no-ext-diff", "--no-textconv", "-M", "--src-prefix=a/", "--dst-prefix=b/"];
async function status(top: string) {
  return (
    await git(top, ["-c", "status.renames=true", "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
      allocation: true,
    })
  ).stdout;
}

/** Both projections describe working-copy changes against the observed HEAD.
 * The immutable session base is separate and never changes the Git comparison. */
export async function readWorkingCopy(cwd: string, check?: () => Promise<void>, maxBytes = PATCH_MAX_BYTES) {
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      await check?.();
      const top = await canonical(cwd, "--show-toplevel");
      if (
        await plumbing(
          top.path,
          ["config", "--name-only", "--get-regexp", "^filter\\..*\\.(process|clean)$"],
          [1],
        )
      )
        throw unavailable();
      const before = await captureHead(top.path);
      const raw = await status(top.path);
      const tracked = (
        await git(
          top.path,
          [
            "-c",
            "core.quotePath=false",
            "diff",
            ...diffArgs,
            "--numstat",
            "-z",
            "-p",
            before.comparison,
            "--",
          ],
          { allocation: true },
        )
      ).stdout;
      await check?.();
      const changes = await projectChanges(top.path, raw, tracked, maxBytes);
      const finalStatus = await status(top.path);
      const after = await captureHead(top.path);
      const present = await canonical(cwd, "--show-toplevel");
      if (present.id !== top.id || present.path !== top.path) throw unavailable();
      if (raw !== finalStatus || before.branch !== after.branch || before.comparison !== after.comparison)
        continue;
      return { branch: before.branch, headSha: before.headSha, dirty: raw.length > 0, ...changes };
    }
  } catch {
    // A plumbing error and a changed registration have the same path-free answer.
  }
  throw unavailable();
}

export async function changedFiles(cwd: string): Promise<DiffFile[]> {
  return (await readWorkingCopy(cwd)).files;
}

export async function unifiedPatch(cwd: string, maxBytes = PATCH_MAX_BYTES) {
  const { patch, truncated } = await readWorkingCopy(cwd, undefined, maxBytes);
  return { patch, truncated };
}

const STATUS_MAP: Record<string, DiffFile["status"]> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "modified",
  U: "unmerged",
};

interface NumStat {
  additions: number;
  deletions: number;
}

function parseNumstatZ(out: string): Map<string, NumStat> {
  // Format with -z: "<add>\t<del>\t<path>\0" or for renames "<add>\t<del>\t\0<old>\0<new>\0".
  const map = new Map<string, NumStat>();
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec) continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(rec);
    if (!m) continue;
    const additions = m[1] === "-" ? 0 : Number(m[1]);
    const deletions = m[2] === "-" ? 0 : Number(m[2]);
    let path = m[3] ?? "";
    if (path === "") {
      // rename: next two entries are old and new paths
      i += 2;
      path = parts[i] ?? "";
    }
    map.set(path, { additions, deletions });
  }
  return map;
}

/** Read only the regular untracked file proved by the status entry. Neither
 * enumeration nor patch construction follows a symlink or a second hard link. */
async function untrackedFile(top: string, name: string, budget: { bytes: bigint }) {
  const path = join(top, name);
  const parent = dirname(path);
  if ((await realpath(parent)) !== parent) return null;
  const entry = await lstat(path, { bigint: true });
  if (
    !entry.isFile() ||
    entry.nlink !== 1n ||
    entry.ino === 0n ||
    entry.size > 2n * 1024n * 1024n ||
    entry.size > budget.bytes
  )
    return null;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const same = (item: typeof entry) =>
      item.isFile() &&
      item.dev === entry.dev &&
      item.ino === entry.ino &&
      item.nlink === 1n &&
      item.ctimeNs === entry.ctimeNs &&
      item.size === entry.size;
    if (!same(await handle.stat({ bigint: true })) || (await realpath(path)) !== path) return null;
    budget.bytes -= entry.size;
    const bytes = Buffer.alloc(Number(entry.size));
    for (let offset = 0; offset < bytes.length; ) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    if (
      !same(await handle.stat({ bigint: true })) ||
      !same(await lstat(path, { bigint: true })) ||
      (await realpath(path)) !== path
    )
      return null;
    const text = bytes.toString("utf8");
    return {
      binary: bytes.includes(0) || text.includes("\uFFFD"),
      text,
      executable: !!(entry.mode & 0o111n),
    };
  } finally {
    await handle.close();
  }
}

function statusFiles(raw: string, counts: string) {
  const numstat = parseNumstatZ(counts);
  const files: DiffFile[] = [];
  const entries = raw.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    if (entry.length < 4 || entry[2] !== " ") throw unavailable();
    const x = entry[0]!,
      y = entry[1]!;
    if (x === "!" && y === "!") continue;
    const code = x === "U" || y === "U" || (x === y && (x === "D" || x === "A")) ? "U" : x === " " ? y : x;
    const status = code === "?" ? "untracked" : STATUS_MAP[code];
    if (!status) throw unavailable();
    const path = entry.slice(3);
    const file: DiffFile = { path, status, ...(numstat.get(path) ?? { additions: 0, deletions: 0 }) };
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const oldPath = entries[++i];
      if (!oldPath) throw unavailable();
      file.oldPath = oldPath;
    }
    files.push(file);
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function untrackedPatch(file: DiffFile, data: NonNullable<Awaited<ReturnType<typeof untrackedFile>>>) {
  const { path } = file;
  const mode = data.executable ? "100755" : "100644";
  const header = `diff --git a/${path} b/${path}\nnew file mode ${mode}\n`;
  if (data.binary) return `${header}Binary files /dev/null and b/${path} differ\n`;
  if (!data.text) return header;
  const newline = data.text.endsWith("\n");
  for (const c of data.text) if (c === "\n") file.additions++;
  if (!newline) file.additions++;
  const body = (newline ? data.text.slice(0, -1) : data.text).replaceAll("\n", "\n+");
  const count = file.additions === 1 ? "" : `,${file.additions}`;
  const end = newline ? "" : "\\ No newline at end of file\n";
  return `${header}--- /dev/null\n+++ b/${path}\n@@ -0,0 +1${count} @@\n+${body}\n${end}`;
}

async function projectChanges(top: string, raw: string, tracked: string, maxBytes: number) {
  // --numstat -z -p uses a double NUL to separate rows and patch. One Git
  // process computes both against the exact current revision.
  const boundary = tracked.indexOf("\0\0");
  if (tracked && boundary < 0) throw unavailable();
  const rows = statusFiles(raw, tracked.slice(0, boundary));
  const files: DiffFile[] = [];
  let truncated = false;
  const parts: string[] = [];
  let remaining = maxBytes;
  const add = (text: string) => {
    const sanitized = sanitizeDiffPatch(text, [top]);
    const bytes = Buffer.from(sanitized);
    if (bytes.length <= remaining) {
      parts.push(sanitized);
      remaining -= bytes.length;
    } else {
      const end = bytes.subarray(0, remaining).lastIndexOf(10);
      if (end >= 0) parts.push(bytes.subarray(0, end + 1).toString("utf8"));
      remaining = 0;
      truncated = true;
    }
  };
  const patch = tracked ? tracked.slice(boundary + 2) : "";
  let discardPatch = !safeDiffHeaders(patch);
  if (!discardPatch && patch) add(patch);
  // Bound aggregate local input as well as output. Thousands of new binary
  // files can have tiny headers but still cost gigabytes to inspect.
  const budget = { bytes: 8n * 1024n * 1024n };
  for (const file of rows) {
    if (!DiffFile.safeParse(file).success) {
      discardPatch = true;
      truncated = true;
      continue;
    }
    if (files.length === DIFF_FILE_LIMIT) {
      truncated = true;
      break;
    }
    if (file.status === "untracked") {
      const data = await untrackedFile(top, file.path, budget);
      if (!data) {
        truncated = true;
        continue;
      }
      const text = untrackedPatch(file, data);
      if (!safeDiffHeaders(text)) discardPatch = true;
      if (!discardPatch) add(text);
    }
    files.push(file);
  }
  return {
    files,
    conflict: rows.some((file) => file.status === "unmerged"),
    patch: discardPatch ? "" : parts.join(""),
    truncated: truncated || discardPatch,
  };
}

export { NO_GIT_WORKTREE_MESSAGE };

/** Ownership proof returned by a verified allocation. These physical IDs stay on this device. */
export interface LinkedTree {
  sessionId: string;
  branch: string;
  common: string;
  root: string;
  admin: string;
}

export interface WorktreeResult {
  path: string;
  branch: string;
  created: boolean;
  headSha: string;
  identity: LinkedTree;
  assertSelected(): Promise<void>;
}

type Allocation = Pick<WorktreeResult, "identity" | "headSha">;
export interface WorktreeJournal {
  authorize(): void;
  load(): Promise<Allocation | null>;
  save(allocation: Allocation, locked: () => Promise<void>): Promise<void>;
}

const unavailable = () => new GitError("checkout_unavailable", null);
const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const selectedBranch = (id: string) => `ocw/${id}`;

// The allocation may only consult this repository. Never inherit a caller's repository,
// transport, helper, hook or credential settings, and never relay a diagnostic to the API.
async function plumbing(cwd: string, args: string[], allowCodes: number[] = []) {
  const result = await git(cwd, args, { allowCodes, allocation: true, maxBuffer: 2 * 1024 * 1024 });
  return result.code === 0 ? result.stdout.replace(/\r?\n$/, "") : null;
}

async function directoryId(path: string) {
  const item = await lstat(path, { bigint: true });
  if (!item.isDirectory() || !item.ino || (await realpath(path)) !== path) throw unavailable();
  return `${item.dev}:${item.ino}`;
}

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw unavailable();
  }
}

async function canonical(cwd: string, ...args: string[]) {
  const raw = await plumbing(cwd, ["rev-parse", "--path-format=absolute", ...args]);
  if (!raw || !isAbsolute(raw)) throw unavailable();
  const path = resolve(raw);
  return { path, id: await directoryId(path) };
}

async function registration(top: string, target: string) {
  const list = await plumbing(top, ["worktree", "list", "--porcelain", "-z"]);
  if (!list) throw unavailable();
  const matches = list
    .split("\0\0")
    .map((block) => block.split("\0"))
    .filter(([name]) => name?.startsWith("worktree ") && resolve(name.slice("worktree ".length)) === target);
  if (matches.length > 1) throw unavailable();
  const [entry] = matches;
  if (!entry) return null;
  if (entry.some((field) => /^(?:locked|prunable|bare)(?: |$)/.test(field))) throw unavailable();
  return entry;
}

async function checkRepository(top: string, common: string) {
  const marker = join(top, ".git");
  const entry = await lstat(marker);
  if (entry.isDirectory()) {
    if (marker !== common) throw unavailable();
  } else if (entry.isFile() && entry.nlink === 1) {
    const admin = await canonical(top, "--git-dir");
    if (dirname(admin.path) !== join(common, "worktrees")) throw unavailable();
  } else throw unavailable();
  const shared = join(common, "worktrees");
  if (await exists(shared)) await directoryId(shared);
  if (!(await registration(top, top))) throw unavailable();
}

async function inspectLinked(
  top: string,
  common: string,
  path: string,
  sessionId: string,
  branch: string,
  expected?: LinkedTree,
) {
  const root = await directoryId(path);
  const marker = await lstat(join(path, ".git"));
  if (!marker.isFile() || marker.nlink !== 1) throw unavailable();
  const admin = await canonical(path, "--git-dir");
  if (dirname(admin.path) !== join(common, "worktrees")) throw unavailable();
  const repo = await canonical(path, "--git-common-dir");
  const selected = await canonical(path, "--show-toplevel");
  if (repo.path !== common || selected.path !== path || selected.id !== root) throw unavailable();
  const identity = { sessionId, branch, common: repo.id, root, admin: admin.id };
  if (
    expected &&
    (expected.sessionId !== sessionId ||
      expected.branch !== branch ||
      expected.common !== identity.common ||
      expected.root !== root ||
      expected.admin !== admin.id)
  )
    throw unavailable();
  const record = await registration(top, path);
  const headSha = await plumbing(path, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], [1]);
  const ref = await plumbing(path, ["symbolic-ref", "-q", "HEAD"], [1]);
  if (!record || !headSha || !sha.test(headSha) || !record.includes(`HEAD ${headSha}`)) throw unavailable();
  if (ref === null) {
    // A previously owned tree may have been detached by its runtime. Never adopt another.
    if (
      !expected ||
      !record.includes("detached") ||
      (await plumbing(top, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], [1])) === null
    )
      throw unavailable();
    // ADR-0206: the agent of a session may move its own tree to another branch. Its physical identity, checked
    // above, is the proof; without one, only the session's branch will do.
  } else if ((!expected && ref !== `refs/heads/${branch}`) || !record.includes(`branch ${ref}`))
    throw unavailable();
  return { identity, headSha, ref };
}

/** Resolve only the bound checkout. Even a detached tree must retain its
 * recorded root, Git administrative directory and registration. */
export async function resolveDiffCheckout(
  project: string,
  tree: { cwd: string; root: string; git: boolean },
  linked?: LinkedTree | null,
) {
  let cwd = project;
  if (linked) {
    if (!tree.git || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/.test(linked.sessionId)) throw unavailable();
    const top = await canonical(project, "--show-toplevel");
    const common = await canonical(project, "--git-common-dir");
    await checkRepository(top.path, common.path);
    const dir = join(top.path, WORKTREE_DIR);
    await directoryId(dir);
    cwd = join(dir, linked.sessionId);
    const branch = linked.branch;
    if (
      branch !== selectedBranch(linked.sessionId) &&
      branch !== selectedBranch(linked.sessionId.replaceAll("-", "").slice(0, 12))
    )
      throw unavailable();
    await inspectLinked(top.path, common.path, cwd, linked.sessionId, branch, linked);
  }
  if ((await directoryId(cwd)) !== tree.cwd) throw unavailable();
  if (tree.git) {
    const top = await canonical(cwd, "--show-toplevel");
    if (top.id !== tree.root) throw unavailable();
    if (!linked) await checkRepository(top.path, (await canonical(cwd, "--git-common-dir")).path);
  } else if (
    tree.root !== tree.cwd ||
    (await plumbing(cwd, ["rev-parse", "--is-inside-work-tree"], [128])) !== null
  )
    throw unavailable();
  return cwd;
}

/** Allocate at one immutable commit, or reopen only the physical tree in an existing binding. */
export async function ensureSessionWorktree(
  repo: string,
  sessionId: string,
  expected?: LinkedTree,
  journal?: WorktreeJournal,
): Promise<WorktreeResult> {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/.test(sessionId)) throw unavailable();
  try {
    await directoryId(repo);
    if ((await plumbing(repo, ["rev-parse", "--is-inside-work-tree"], [128])) !== "true")
      throw new GitError(NO_GIT_WORKTREE_MESSAGE, null);
    const top = await canonical(repo, "--show-toplevel");
    const common = await canonical(repo, "--git-common-dir");
    await checkRepository(top.path, common.path);
    const parent = join(top.path, WORKTREE_DIR);
    const path = join(parent, sessionId);
    const branch = expected?.branch ?? selectedBranch(sessionId);
    if (
      branch !== selectedBranch(sessionId) &&
      branch !== selectedBranch(sessionId.replaceAll("-", "").slice(0, 12))
    )
      throw unavailable();
    // ADR-0199: the copy of an existing session is never allocated again. Another folder in its place is not it. If the
    // place where it was is on another disk now, a disk may not be mounted there, so nothing is proven.
    if (expected) {
      const copy = (await exists(path)) ? await directoryId(path) : null;
      if ((copy ?? top.id).split(":")[0] !== expected.root.split(":")[0]) throw unavailable();
      if (copy !== expected.root) throw new GitError(CHECKOUT_GONE, null);
    }
    return await withCheckoutAllocation(common.path, async (check) => {
      const current = async () => {
        await check();
        if (
          (await canonical(repo, "--show-toplevel")).id !== top.id ||
          (await canonical(repo, "--git-common-dir")).id !== common.id
        )
          throw unavailable();
      };
      await current();
      const pending = await journal?.load();
      const owned = expected ?? pending?.identity;
      journal?.authorize();
      let initial: string | null = null;
      if (!owned) {
        initial = await plumbing(top.path, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], [1]);
        if (!initial)
          throw new GitError(
            "the repository has no commits yet; make a first commit to use an isolated worktree, or start without one",
            null,
          );
        if (
          !sha.test(initial) ||
          (await exists(path)) ||
          (await registration(top.path, path)) ||
          (await plumbing(top.path, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], [1])) !==
            null
        )
          throw unavailable();
        // A repository-defined checkout filter would execute on the device before adapter admission.
        if (
          await plumbing(
            top.path,
            ["config", "--name-only", "--get-regexp", "^filter\\..*\\.(process|smudge|clean)$"],
            [1],
          )
        )
          throw unavailable();
        journal?.authorize();
        if (!(await exists(parent))) await mkdir(parent, { mode: 0o700 });
        const parentId = await directoryId(parent);
        await excludeWorktreeDir(common.path);
        await current();
        await checkRepository(top.path, common.path);
        if ((await directoryId(parent)) !== parentId || (await exists(path))) throw unavailable();
        journal?.authorize();
        await plumbing(top.path, [
          "worktree",
          "add",
          "--quiet",
          "--no-track",
          "-b",
          branch,
          "--",
          path,
          initial,
        ]);
      }
      await current();
      await directoryId(parent);
      const selected = await inspectLinked(top.path, common.path, path, sessionId, branch, owned);
      if (initial && initial !== selected.headSha) throw unavailable();
      // Only Git's own successful, verified allocation establishes ownership. A pending
      // copy has never run an adapter, so even a detached HEAD must wait for review.
      if (pending && (pending.headSha !== selected.headSha || selected.ref !== `refs/heads/${branch}`))
        throw unavailable();
      if (initial && journal)
        await journal.save({ identity: selected.identity, headSha: selected.headSha }, current);
      const assertSelected = async () => {
        try {
          if ((await directoryId(top.path)) !== top.id) throw unavailable();
          await checkRepository(top.path, common.path);
          const now = await inspectLinked(top.path, common.path, path, sessionId, branch, selected.identity);
          if (now.headSha !== selected.headSha || now.ref !== selected.ref) throw unavailable();
        } catch {
          throw unavailable();
        }
      };
      return {
        path,
        branch,
        created: !owned,
        headSha: selected.headSha,
        identity: selected.identity,
        assertSelected,
      };
    });
  } catch (error) {
    if (
      error instanceof GitError &&
      (error.message === NO_GIT_WORKTREE_MESSAGE ||
        error.message === CHECKOUT_GONE ||
        error.message.startsWith("the repository has no commits yet"))
    )
      throw error;
    throw unavailable();
  }
}

/** Cleanup requires an owned, clean, idle checkout. Git refuses dirty or locked trees. */
export async function removeSessionWorktree(
  repo: string,
  sessionId: string,
  owner?: LinkedTree,
): Promise<void> {
  if (!owner) throw unavailable();
  const selected = await ensureSessionWorktree(repo, sessionId, owner);
  const common = await canonical(repo, "--git-common-dir");
  await withCheckoutAllocation(common.path, async (check) => {
    const lease = await reserveCheckout(selected.path);
    try {
      await selected.assertSelected();
      await check();
      await lease.assertCurrent();
      await plumbing(repo, ["worktree", "remove", "--", selected.path]);
    } finally {
      await lease.release();
    }
  });
}

/**
 * ADR-0045: keeps a prompt's uploads (`<cwd>/OCW-Uploads/`, `WORK_PROMPT_LOCAL_DIR`) out of every commit the runtime
 * makes, without touching the tracked `.gitignore`: when `cwd` is inside a git work tree, the repository's own
 * `info/exclude` (resolved by git, `rev-parse --git-path info/exclude`, so a linked worktree's goes to the common git
 * dir) gets the line `/<prefix>OCW-Uploads/` once, anchored at the work tree's top (`<prefix>` = `cwd` below it).
 * Idempotent. A project without git: nothing to do. Returns whether the line is (now) present.
 */
export async function excludePromptUploads(cwd: string, uploadsDir: string): Promise<boolean> {
  if (!(await isGitRepo(cwd))) return false;
  const prefix = (await git(cwd, ["rev-parse", "--show-prefix"])).stdout.trim();
  const raw = (await git(cwd, ["rev-parse", "--git-path", "info/exclude"])).stdout.trim();
  const exclude = isAbsolute(raw) ? raw : join(cwd, raw);
  const line = `/${prefix}${uploadsDir.replace(/\/+$/, "")}/`;
  let current = "";
  try {
    current = await readFile(exclude, "utf8");
  } catch {
    await mkdir(dirname(exclude), { recursive: true });
  }
  if (current.split(/\r?\n/).some((l) => l.trim() === line)) return true;
  await appendFile(exclude, `${current && !current.endsWith("\n") ? "\n" : ""}${line}\n`);
  return true;
}

async function excludeWorktreeDir(common: string): Promise<void> {
  const info = join(common, "info");
  if (!(await exists(info))) await mkdir(info, { mode: 0o700 });
  const parent = await directoryId(info);
  const exclude = join(info, "exclude");
  if ((await exists(exclude)) && !(await lstat(exclude)).isFile()) throw unavailable();
  const handle = await open(
    exclude,
    constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  try {
    const entry = await handle.stat({ bigint: true });
    const named = await lstat(exclude, { bigint: true });
    if (
      !entry.isFile() ||
      entry.nlink !== 1n ||
      entry.size > 1048576n ||
      entry.dev !== named.dev ||
      entry.ino !== named.ino ||
      (await directoryId(info)) !== parent
    )
      throw unavailable();
    const current = await handle.readFile("utf8");
    if (!current.split("\n").some((line) => line.trim() === `/${WORKTREE_DIR}/`))
      await handle.appendFile(`${current && !current.endsWith("\n") ? "\n" : ""}/${WORKTREE_DIR}/\n`);
  } finally {
    await handle.close();
  }
}
