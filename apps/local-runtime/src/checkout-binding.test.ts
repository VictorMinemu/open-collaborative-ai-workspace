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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reserveCheckout } from "./checkout.js";

/** Shows some folders on another disk, and stands in for the system's names of volumes. */
const disks = vi.hoisted(() => ({
  elsewhere: [] as string[],
  device: null as bigint | null,
  name: null as string | null,
  failing: false,
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const lstat = async (path: string, options?: { bigint: true }) => {
    const entry = await fs.lstat(path, options);
    if (!disks.elsewhere.includes(path) || typeof entry.dev !== "bigint") return entry;
    return Object.create(entry, { dev: { value: entry.dev + 7n } });
  };
  return { ...fs, lstat };
});
vi.mock("./volume.js", async (original) => ({
  ...(await original<typeof import("./volume.js")>()),
  volumeName: async () => {
    if (disks.failing) throw new Error("no answer");
    return disks.name;
  },
  volumeDevice: async () => disks.device,
}));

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
afterEach(() => {
  Object.assign(disks, { elsewhere: [], device: null, name: null, failing: false });
  rmSync(home, { recursive: true, force: true });
});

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
  const names = readdirSync(dir).filter((name) => !name.endsWith(".volumes"));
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
  await expect(bind({ capture: false, worktree: true })).rejects.toThrow(/^checkout_gone$/);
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
  await expect(bind()).rejects.toThrow(/^checkout_gone$/);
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

describe.skipIf(process.platform === "win32")("after a restart that renumbered the disks (ADR-0199)", () => {
  /** The record as it would read had the disk had another number when it was written. */
  function renumber() {
    const path = file();
    const { dev } = statSync(project, { bigint: true });
    const text = readFileSync(path, "utf8");
    writeFileSync(path, text.replaceAll(`"${dev}:`, `"${dev + 1n}:`));
    expect(readFileSync(path, "utf8")).not.toBe(text);
    rmSync(`${path}.volumes`, { force: true });
  }
  const volumes = () => JSON.parse(readFileSync(`${file()}.volumes`, "utf8"));

  it.each([false, true])(
    "keeps an existing session (own copy: %s), and again the next time",
    async (worktree) => {
      const baseSha = initial();
      const first = await bind({ worktree });
      await first.lease.release();
      renumber();
      const { readCheckout } = await import("./checkout-binding.js");
      const history = await readCheckout(request(), () => true);
      expect(history.tree).toEqual(first.lease.physical);
      expect(existsSync(`${file()}.volumes`)).toBe(false);
      const stored = readFileSync(file(), "utf8");
      for (let restart = 0; restart < 2; restart++) {
        const next = await bind({ worktree, resume: true, capture: false, commandId: randomUUID() });
        try {
          expect(next.cwd).toBe(first.cwd);
          expect(next.admission).toEqual({ kind: "commit", baseSha });
          await next.assertBound();
        } finally {
          await next.lease.release();
        }
        const { dev } = statSync(project, { bigint: true });
        expect(volumes().volumes).toEqual([{ device: String(dev + 1n), name: "home" }]);
        expect(readFileSync(file(), "utf8")).toBe(stored);
      }
    },
  );

  it("finishes an interrupted copy", async () => {
    initial();
    const path = join(project, ".ocw-worktrees", sessionId);
    await expect(bind({ worktree: true }, () => !existsSync(join(path, ".git")))).rejects.toThrow();
    renumber();
    const retry = await bind({ worktree: true });
    expect(retry.cwd).toBe(path);
    expect(retry.linked?.created).toBe(false);
    await retry.lease.release();
  });

  it("refuses a folder with the same inode on another disk", async () => {
    const first = await bind();
    await first.lease.release();
    renumber();
    disks.elsewhere = [project];
    // Which disk it was is not written anywhere, so nothing shows that the folder is gone.
    await expect(bind({ resume: true, capture: false })).rejects.toThrow(/^checkout_unavailable$/);
    expect(existsSync(`${file()}.volumes`)).toBe(false);
  });

  it("refuses an older record when another of its disks had the number the home disk has now", async () => {
    initial();
    const first = await bind({ worktree: true });
    await first.lease.release();
    renumber();
    const { readCheckout } = await import("./checkout-binding.js");
    await readCheckout(request(), () => true);
    const { dev } = statSync(project, { bigint: true });
    const record = JSON.parse(readFileSync(file(), "utf8"));
    record.linked.common = `${dev}:1`;
    writeFileSync(file(), JSON.stringify(record));
    await expect(readCheckout(request(), () => true)).rejects.toThrow(/^checkout_unavailable$/);
  });

  /** The records on one disk and the project on another. */
  function apart() {
    mkdirSync(join(home, "checkout-bindings"), { mode: 0o700 });
    disks.elsewhere = [join(home, "checkout-bindings")];
    disks.name = "apple:01234567-89AB-CDEF-0123-456789ABCDEF";
  }
  const again = async () => {
    const next = await bind({ resume: true, capture: false, commandId: randomUUID() });
    await next.lease.release();
  };

  it("names the project's own disk, but writes nothing while the system does not answer", async () => {
    apart();
    disks.failing = true;
    const first = await bind();
    await first.lease.release();
    expect(existsSync(`${file()}.volumes`)).toBe(false);
    disks.failing = false;
    await again();
    const { dev } = statSync(project, { bigint: true });
    expect(volumes().volumes).toEqual([{ device: String(dev), name: disks.name }]);
  });

  it("does not take a newer folder on another disk, even with an older record's number and inode", async () => {
    apart();
    const first = await bind();
    await first.lease.release();
    rmSync(`${file()}.volumes`);
    const { ino } = statSync(project, { bigint: true });
    renameSync(project, join(home, "prior"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    mkdirSync(project);
    const now = statSync(project, { bigint: true }).ino;
    writeFileSync(file(), readFileSync(file(), "utf8").replaceAll(`:${ino}"`, `:${now}"`));
    await expect(bind({ resume: true, capture: false })).rejects.toThrow(/^checkout_unavailable$/);
  });

  it("never ties the top folder of a disk to it from an older record", async () => {
    apart();
    const first = await bind();
    await first.lease.release();
    rmSync(`${file()}.volumes`);
    disks.elsewhere.push(home);
    await again();
    expect(existsSync(`${file()}.volumes`)).toBe(false);
  });

  it("refuses a folder made after the record, even with the recorded inode", async () => {
    const first = await bind();
    await first.lease.release();
    const { ino } = statSync(project, { bigint: true });
    renameSync(project, join(home, "prior"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    mkdirSync(project);
    const now = statSync(project, { bigint: true }).ino;
    writeFileSync(file(), readFileSync(file(), "utf8").replaceAll(`:${ino}"`, `:${now}"`));
    renumber();
    await expect(bind({ resume: true, capture: false })).rejects.toThrow(/^checkout_unavailable$/);
  });

  it("does not say gone when only a bare number says which disk it was", async () => {
    const first = await bind();
    await first.lease.release();
    const text = readFileSync(`${file()}.volumes`, "utf8");
    rmSync(`${file()}.volumes`);
    renameSync(project, join(home, "prior"));
    mkdirSync(project);
    await expect(bind({ resume: true, capture: false })).rejects.toThrow(/^checkout_unavailable$/);
    writeFileSync(`${file()}.volumes`, text, { mode: 0o600 });
    await expect(bind({ resume: true, capture: false })).rejects.toThrow(/^checkout_gone$/);
  });

  it("tells a disk that is not connected from another folder in its place", async () => {
    const { dev } = statSync(project, { bigint: true });
    disks.name = "apple:01234567-89AB-CDEF-0123-456789ABCDEF";
    const first = await bind();
    await first.lease.release();
    // The project was on a disk of its own: named, and since then numbered again.
    writeFileSync(
      `${file()}.volumes`,
      JSON.stringify({ ...volumes(), volumes: [{ device: String(dev), name: disks.name }] }),
    );
    await expect(bind({ resume: true, capture: false })).rejects.toThrow(/^checkout_unavailable$/);
    // Connected but not mounted: at that path there is a folder of another disk.
    disks.device = dev + 3n;
    await expect(bind({ resume: true, capture: false })).rejects.toThrow(/^checkout_unavailable$/);
    disks.device = dev;
    const next = await bind({ resume: true, capture: false });
    await next.lease.release();
    // Mounted, and the folder is another one.
    renameSync(project, join(home, "prior"));
    mkdirSync(project);
    await expect(bind({ resume: true, capture: false })).rejects.toThrow(/^checkout_gone$/);
  });

  it.each(["record", "store"])("refuses volumes written for another %s", async (field) => {
    const first = await bind();
    await first.lease.release();
    const other = field === "record" ? "0".repeat(64) : "1";
    writeFileSync(`${file()}.volumes`, JSON.stringify({ ...volumes(), [field]: other }));
    await expect(bind({ resume: true, capture: false })).rejects.toThrow(/^checkout_unavailable$/);
  });
});
