import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reserveCheckout } from "./checkout.js";

let home: string;
let project: string;
let sessionId: string;
let owner: string;
let commandId: string;
const serverUrl = "https://device.example.test";
const projectLocalId = "lp_fixture";

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-binding-")));
  project = join(home, "project");
  mkdirSync(project);
  sessionId = randomUUID();
  owner = `${randomUUID()}/${randomUUID()}`;
  commandId = randomUUID();
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function git(...args: string[]) {
  return execFileSync(
    process.env.OCW_TEST_FOLDER_GIT ?? "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    {
      cwd: project,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: "0" },
    },
  ).trim();
}
function request() {
  return {
    home,
    serverUrl,
    owner,
    project,
    projectLocalId,
    sessionId,
    commandId,
    worktree: false,
    resume: false,
    negotiated: true,
    capture: true,
  };
}
async function bind(changes: Partial<ReturnType<typeof request>> = {}, current = () => true) {
  const { bindCheckout } = await import("./checkout-binding.js");
  return bindCheckout({ ...request(), ...changes }, current);
}
function file() {
  const dir = join(home, "checkout-bindings");
  const names = readdirSync(dir);
  expect(names).toHaveLength(1);
  return join(dir, names[0]!);
}
function initial(format = "sha1") {
  git("init", "-q", "-b", "main", `--object-format=${format}`);
  git("commit", "--allow-empty", "-qm", "A");
  return git("rev-parse", "HEAD");
}

it.each(["sha1", "sha256"])(
  "keeps the admitted %s commit after newer commits and detached HEAD",
  async (format) => {
    const baseSha = initial(format);
    const first = await bind();
    try {
      expect(first.admission).toEqual({ kind: "commit", baseSha });
      expect(first.report).toEqual({ startCommandId: commandId, checkout: first.admission });
      if (process.platform !== "win32") {
        expect(statSync(file()).mode & 0o077).toBe(0);
        expect(statSync(join(home, "checkout-bindings")).mode & 0o077).toBe(0);
      }
      const stored = readFileSync(file(), "utf8");
      for (const local of [home, project, serverUrl, owner, projectLocalId])
        expect(stored.includes(local)).toBe(false);
      await expect(bind()).rejects.toThrow("checkout_busy");
    } finally {
      await first.lease.release();
    }
    git("commit", "--allow-empty", "-qm", "B");
    git("switch", "--detach", "-q");
    const next = await bind({ commandId: randomUUID(), capture: false });
    try {
      expect(next.admission).toEqual({ kind: "commit", baseSha });
      expect(next.lease.revision).toEqual({ kind: "commit", sha: git("rev-parse", "HEAD") });
      expect(next.report).toBeUndefined();
    } finally {
      await next.lease.release();
    }
  },
);

it.each(["unborn", "non_git"])("records %s without substituting a later commit", async (kind) => {
  if (kind === "unborn") git("init", "-q", "-b", "main");
  const first = await bind();
  expect(first.admission).toEqual({ kind });
  await first.lease.release();
  if (kind === "unborn") git("commit", "--allow-empty", "-qm", "first");
  const resumed = await bind({ resume: true, capture: false, commandId: randomUUID() });
  expect(resumed.admission).toEqual({ kind });
  expect(resumed.report).toBeUndefined();
  await resumed.lease.release();
});

it("does not invent a base for a legacy session or a historical resume", async () => {
  initial();
  const older = await bind({ capture: false, negotiated: false });
  expect(older.admission).toBeNull();
  await older.lease.release();
  const resumed = await bind({ commandId: randomUUID() });
  expect(resumed.admission).toBeNull();
  expect(resumed.report).toBeUndefined();
  await resumed.lease.release();
  sessionId = randomUUID();
  const unknown = await bind({ resume: true, capture: false });
  expect(unknown.admission).toBeNull();
  await unknown.lease.release();
  sessionId = randomUUID();
  await expect(bind({ worktree: true, resume: true, capture: false })).rejects.toThrow(
    "checkout_unavailable",
  );
  expect(existsSync(join(project, ".ocw-worktrees"))).toBe(false);
});

it("reopens the verified linked tree without a runtime id, including after detach, and refuses parent substitution", async () => {
  const baseSha = initial();
  const first = await bind({ worktree: true });
  const path = first.cwd;
  expect(path).toBe(join(project, ".ocw-worktrees", sessionId));
  await first.lease.release();
  git("-C", path, "commit", "--allow-empty", "-qm", "B");
  git("-C", path, "switch", "--detach", "-q");
  const next = await bind({ commandId: randomUUID(), capture: false, worktree: true });
  expect(next.cwd).toBe(path);
  expect(next.admission).toEqual({ kind: "commit", baseSha });
  expect(next.report).toBeUndefined();
  await next.lease.release();
  // ADR-0206: the agent left the session's own branch for another one.
  git("-C", path, "switch", "-qc", "feat/work");
  git("-C", path, "commit", "--allow-empty", "-qm", "C");
  const moved = await bind({ commandId: randomUUID(), capture: false, worktree: true });
  expect(moved.cwd).toBe(path);
  expect(moved.admission).toEqual({ kind: "commit", baseSha });
  await moved.lease.release();
  await expect(bind({ capture: false })).rejects.toThrow("checkout_unavailable");
  renameSync(path, join(project, "moved"));
  await expect(bind({ capture: false, worktree: true })).rejects.toThrow("checkout_unavailable");
  expect(existsSync(path)).toBe(false);
  expect(git("rev-parse", "HEAD")).toBe(baseSha);
});

it("recovers the allocated copy after the connection retires before publication", async () => {
  const baseSha = initial();
  const path = join(project, ".ocw-worktrees", sessionId);
  const { readCheckout } = await import("./checkout-binding.js");
  await expect(bind({ worktree: true }, () => !existsSync(join(path, ".git")))).rejects.toThrow(
    "checkout_unavailable",
  );
  await expect(readCheckout(request(), () => true)).rejects.toThrow("checkout_unavailable");
  const root = statSync(path, { bigint: true }).ino;
  writeFileSync(join(path, "notes"), "unfinished");
  git("commit", "--allow-empty", "-qm", "B");
  const retry = await bind({ worktree: true });
  try {
    expect(retry.linked?.created).toBe(false);
    expect(retry.cwd).toBe(path);
    expect(statSync(retry.cwd, { bigint: true }).ino).toBe(root);
    expect(retry.report).toEqual({ startCommandId: commandId, checkout: { kind: "commit", baseSha } });
    expect(readFileSync(join(path, "notes"), "utf8")).toBe("unfinished");
    expect(git("worktree", "list", "--porcelain").split("branch refs/heads/ocw/")).toHaveLength(2);
    await retry.assertBound();
    await expect(reserveCheckout(path)).rejects.toThrow("checkout_busy");
  } finally {
    await retry.lease.release();
  }
});

it("keeps an interrupted allocation private to its original start and registration", async () => {
  initial();
  const path = join(project, ".ocw-worktrees", sessionId);
  await expect(bind({ worktree: true }, () => !existsSync(join(path, ".git")))).rejects.toThrow(
    "checkout_unavailable",
  );
  const receipt = file();
  if (process.platform !== "win32") expect(statSync(receipt).mode & 0o077).toBe(0);
  const stored = readFileSync(receipt, "utf8");
  for (const value of [home, project, serverUrl, owner, projectLocalId]) expect(stored).not.toContain(value);
  for (const changes of [
    { commandId: randomUUID() },
    { owner: `${randomUUID()}/${randomUUID()}` },
    { projectLocalId: "different" },
    { serverUrl: "https://different.example.test" },
    { worktree: false },
    { resume: true, capture: false },
  ])
    await expect(bind({ worktree: true, ...changes })).rejects.toThrow("checkout_unavailable");
  expect(readFileSync(receipt, "utf8")).toBe(stored);
  const retry = await bind({ worktree: true });
  await retry.lease.release();
  expect(existsSync(receipt)).toBe(false);
});

it("leaves an independently created copy alone even when its branch and commit match", async () => {
  initial();
  const path = join(project, ".ocw-worktrees", sessionId);
  git("worktree", "add", "-q", "-b", `ocw/${sessionId}`, "--", path, "HEAD");
  writeFileSync(join(path, "notes"), "personal");
  await expect(bind({ worktree: true })).rejects.toThrow("checkout_unavailable");
  expect(readFileSync(join(path, "notes"), "utf8")).toBe("personal");
  expect(git("-C", path, "branch", "--show-current")).toBe(`ocw/${sessionId}`);
});

it("does not reset a commit made to an interrupted copy before the first admission", async () => {
  initial();
  const path = join(project, ".ocw-worktrees", sessionId);
  await expect(bind({ worktree: true }, () => !existsSync(join(path, ".git")))).rejects.toThrow(
    "checkout_unavailable",
  );
  git("-C", path, "commit", "--allow-empty", "-qm", "intervening change");
  await expect(bind({ worktree: true })).rejects.toThrow("checkout_unavailable");
  expect(git("-C", path, "log", "-1", "--format=%s")).toBe("intervening change");
});

it("refuses a record replaced while the native checkout lease is being acquired", async () => {
  initial();
  const first = await bind();
  await first.lease.release();
  const target = file();
  const prior = join(home, "prior");
  const manager = await import("./checkout.js");
  const acquire = manager.reserveCheckout;
  const swap = vi.spyOn(manager, "reserveCheckout").mockImplementationOnce(async (cwd) => {
    const lease = await acquire(cwd);
    renameSync(target, prior);
    writeFileSync(target, "{}", { mode: 0o600 });
    return lease;
  });
  try {
    const refusal = bind().then(async (selected) => {
      await selected.lease.release();
      return true;
    });
    await expect(refusal).rejects.toThrow("checkout_unavailable");
    expect(readFileSync(target, "utf8")).toBe("{}");
    expect(existsSync(prior)).toBe(true);
  } finally {
    swap.mockRestore();
  }
  const lease = await reserveCheckout(project);
  await lease.release();
});
it("rejects a different deployment, device, tenant, project, session record or physical root", async () => {
  initial();
  const prior = await bind();
  await prior.lease.release();
  for (const changes of [
    { serverUrl: "https://other.example.test" },
    { serverUrl: `${serverUrl}/other` },
    { owner: `${owner.split("/")[0]}/${randomUUID()}` },
    { owner: `${randomUUID()}/${owner.split("/")[1]}` },
    { projectLocalId: "other" },
    { worktree: true },
  ])
    await expect(bind(changes)).rejects.toThrow("checkout_unavailable");
  renameSync(project, join(home, "prior"));
  mkdirSync(project);
  initial();
  await expect(bind()).rejects.toThrow("checkout_unavailable");
  const lease = await reserveCheckout(project);
  await lease.release();
});

it.each([
  "symlink",
  "hardlink",
  "corrupt",
  "overlong",
  "directory",
  process.platform === "win32" ? "device" : "public",
])("refuses a %s record without altering the target or leaving a writer", async (kind) => {
  const first = await bind();
  await first.lease.release();
  const path = file();
  const privateFile = join(home, "personal");
  writeFileSync(privateFile, "private");
  if (kind === "corrupt") writeFileSync(path, "{}");
  if (kind === "overlong") writeFileSync(path, "x".repeat(8192));
  if (kind === "public") chmodSync(path, 0o644);
  if (kind === "device") owner = `${randomUUID()}/${randomUUID()}`;
  if (kind === "hardlink") linkSync(path, join(home, "other"));
  if (kind === "symlink") {
    rmSync(path);
    symlinkSync(privateFile, path, "file");
  }
  if (kind === "directory") {
    const dir = join(home, "checkout-bindings");
    const other = join(home, "moved");
    renameSync(dir, other);
    symlinkSync(other, dir, process.platform === "win32" ? "junction" : "dir");
  }
  await expect(bind()).rejects.toThrow("checkout_unavailable");
  expect(readFileSync(privateFile, "utf8")).toBe("private");
  const lease = await reserveCheckout(project);
  await lease.release();
});
