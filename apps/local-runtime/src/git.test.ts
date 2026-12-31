import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  changedFiles,
  ensureSessionWorktree,
  readWorkingCopy,
  repoInfo,
  resolveDiffCheckout,
  sanitizeRemoteUrl,
  unifiedPatch,
} from "./git.js";

let repo: string;
const git = (...args: string[]) =>
  execFileSync(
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
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: "0" },
    },
  );

beforeAll(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "ocw-git-")));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
  writeFileSync(join(repo, "gone.txt"), "bye\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  // Fake credential, assembled at runtime so secret scanners do not flag the fixture.
  const fakeToken = ["ghp", "x".repeat(36)].join("_");
  git("remote", "add", "origin", `https://bob:${fakeToken}@github.com/acme/app.git`);
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("git adapter", () => {
  it("reports repo info without credentials", async () => {
    const info = await repoInfo(repo);
    expect(info).toMatchObject({
      isRepo: true,
      branch: "main",
      remote: "https://github.com/acme/app.git",
    });
    expect(info.headSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("lists changed files repo-relative with line counts", async () => {
    writeFileSync(join(repo, "a.txt"), "one\nTWO\nthree\n");
    unlinkSync(join(repo, "gone.txt"));
    writeFileSync(join(repo, "new.ts"), "export const x = 1;\nexport const y = 2;\n");
    const files = await changedFiles(repo);
    expect(files).toEqual([
      { path: "a.txt", status: "modified", additions: 2, deletions: 1 },
      { path: "gone.txt", status: "deleted", additions: 0, deletions: 1 },
      { path: "new.ts", status: "untracked", additions: 2, deletions: 0 },
    ]);
  });

  it("produces a unified patch including untracked files, without absolute paths", async () => {
    const { patch, truncated } = await unifiedPatch(repo);
    expect(truncated).toBe(false);
    expect(patch).toContain("diff --git a/a.txt b/a.txt");
    expect(patch).toContain("+TWO");
    expect(patch).toContain("b/new.ts");
    expect(patch).not.toContain(repo);
  });

  it("caps the patch size", async () => {
    writeFileSync(join(repo, "big.txt"), `${"x".repeat(100)}\n`.repeat(2000));
    const { patch, truncated } = await unifiedPatch(repo, 10 * 1024);
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(patch)).toBeLessThan(11 * 1024);
  });

  it("creates an idempotent per-session worktree on its own branch, excluded locally", async () => {
    const wt = await ensureSessionWorktree(repo, "0190f3c2-aaaa-bbbb-cccc-123456789abc");
    expect(wt).toMatchObject({ branch: "ocw/0190f3c2-aaaa-bbbb-cccc-123456789abc", created: true });
    expect(wt.path).toBe(join(repo, ".ocw-worktrees", "0190f3c2-aaaa-bbbb-cccc-123456789abc"));
    expect(existsSync(join(wt.path, "a.txt"))).toBe(true);
    expect(git("-C", wt.path, "branch", "--show-current").trim()).toBe(
      "ocw/0190f3c2-aaaa-bbbb-cccc-123456789abc",
    );
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toContain("/.ocw-worktrees/");
    expect((await changedFiles(repo)).some((f) => f.path.startsWith(".ocw-worktrees"))).toBe(false);
    expect(
      (await ensureSessionWorktree(repo, "0190f3c2-aaaa-bbbb-cccc-123456789abc", wt.identity)).created,
    ).toBe(false);
    await expect(ensureSessionWorktree(repo, "../escape")).rejects.toThrow();
  });

  it("strips credentials from remote URLs", () => {
    expect(sanitizeRemoteUrl("https://x-access-token:abc123@github.com/a/b")).toBe("https://github.com/a/b");
    expect(sanitizeRemoteUrl("git@github.com:a/b.git")).toBe("git@github.com:a/b.git");
  });
});

describe("isolated checkout ownership", () => {
  let top: string;
  let base: string;
  const sessionId = "0190f3c2-aaaa-4bbb-8ccc-123456789abc";
  const run = (...args: string[]) => git("-C", top, ...args).trim();
  const target = () => join(top, ".ocw-worktrees", sessionId);

  beforeEach(() => {
    top = realpathSync(mkdtempSync(join(tmpdir(), "ocw-selected-")));
    run("init", "-q", "-b", "main");
    writeFileSync(join(top, "note"), "approved");
    run("add", "note");
    run("commit", "-qm", "base");
    base = run("rev-parse", "HEAD");
  });
  afterEach(() => {
    rmSync(top, { force: true, recursive: true });
  });

  it.each(["sha1", "sha256"])(
    "uses the %s empty tree and current revision for status and patch",
    async (format) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "ocw-projection-")));
      const local = (...args: string[]) => git("-C", dir, ...args).trim();
      try {
        local("init", "-q", "-b", "main", `--object-format=${format}`);
        writeFileSync(join(dir, "tracked"), "initial\n");
        local("add", "tracked");
        const unborn = await readWorkingCopy(dir);
        expect(unborn).toMatchObject({
          branch: "main",
          headSha: null,
          dirty: true,
          files: [{ path: "tracked", status: "added", additions: 1 }],
        });
        expect(unborn.patch).toContain("+initial");
        local("commit", "-qm", "first");
        local("checkout", "--detach", "-q", "HEAD");
        const clean = await readWorkingCopy(dir);
        expect(clean).toMatchObject({
          branch: null,
          headSha: local("rev-parse", "HEAD"),
          dirty: false,
          files: [],
          patch: "",
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("retries a moving HEAD and uses the same revision for the final status, counts and patch", async () => {
    writeFileSync(join(top, "note"), "at second\n");
    let checks = 0;
    const result = await readWorkingCopy(top, async () => {
      if (++checks !== 2) return;
      run("add", "note");
      run("commit", "-qm", "B");
      writeFileSync(join(top, "note"), "after second\n");
    });
    expect(result.headSha).not.toBe(base);
    expect(result).toMatchObject({
      headSha: run("rev-parse", "HEAD"),
      dirty: true,
      files: [{ path: "note", status: "modified", additions: 1, deletions: 1 }],
    });
    expect(result.patch).toContain("-at second");
    expect(result.patch).toContain("+after second");
    expect(result.patch).not.toContain("-approved");
  });

  it("returns unavailable after bounded retries when each observation races another commit", async () => {
    let checks = 0;
    await expect(
      readWorkingCopy(top, async () => {
        checks++;
        if (checks > 12) throw new Error("too many probes");
        run("commit", "--allow-empty", "-qm", "new");
      }),
    ).rejects.toThrow("checkout_unavailable");
    expect(checks).toBeGreaterThan(1);
    expect(checks).toBeLessThanOrEqual(12);
  });

  it("reports staged and unstaged work with both rename paths, deletions, binary and nested untracked files", async () => {
    writeFileSync(join(top, "remove.txt"), "gone\n");
    writeFileSync(join(top, "edit.txt"), "before\n");
    run("add", ".");
    run("commit", "-qm", "tracked");
    run("mv", "note", "renamed note");
    run("rm", "-q", "remove.txt");
    writeFileSync(join(top, "edit.txt"), "staged\n");
    run("add", "edit.txt");
    writeFileSync(join(top, "edit.txt"), "after\n");
    mkdirSync(join(top, "nested"));
    writeFileSync(join(top, "nested", "新.txt"), "added\n");
    writeFileSync(join(top, "binary"), Buffer.from([0, 65, 66]));
    const result = await readWorkingCopy(join(top, "nested"));
    expect(result).toMatchObject({
      dirty: true,
      truncated: false,
      branch: "main",
      headSha: run("rev-parse", "HEAD"),
    });
    expect(result.files).toEqual(
      expect.arrayContaining([
        { path: "renamed note", oldPath: "note", status: "renamed", additions: 0, deletions: 0 },
        { path: "remove.txt", status: "deleted", additions: 0, deletions: 1 },
        { path: "edit.txt", status: "modified", additions: 1, deletions: 1 },
        { path: "nested/新.txt", status: "untracked", additions: 1, deletions: 0 },
        { path: "binary", status: "untracked", additions: 0, deletions: 0 },
      ]),
    );
    expect(result.patch).toContain("rename from note");
    expect(result.patch).toContain("rename to renamed note");
    expect(result.patch).toContain("b/nested/新.txt");
    expect(result.patch).toContain("+after");
    expect(result.patch).not.toContain("+staged");
    expect(result.patch).toContain("Binary files");
    expect(result.patch).not.toContain(top);
  });

  it("caps cumulative untracked reads and keeps a dirty, truncated observation", async () => {
    for (let index = 0; index < 6; index++)
      writeFileSync(join(top, `blob-${index}`), Buffer.alloc(2 * 1024 * 1024));
    const result = await readWorkingCopy(top);
    expect(result).toMatchObject({ dirty: true, truncated: true });
    expect(result.files.length).toBe(4);
    expect(result.patch).toContain("Binary files");
  });
  it("a malicious rename cannot escape through the second patch path", async () => {
    run("mv", "note", "%2e%2e%2foutside");
    writeFileSync(join(top, "readme"), "another change\n");
    const result = await readWorkingCopy(top);
    expect(result).toMatchObject({ dirty: true, truncated: true, patch: "", files: [{ path: "readme" }] });
    expect(JSON.stringify(result)).not.toContain("outside");
  });

  it("reports a currently unresolved index independently from the immutable checkout", async () => {
    run("checkout", "-qb", "other");
    writeFileSync(join(top, "note"), "other\n");
    run("commit", "-qam", "other");
    run("checkout", "-q", "main");
    writeFileSync(join(top, "note"), "main\n");
    run("commit", "-qam", "current");
    const current = run("rev-parse", "HEAD");
    expect(() => run("merge", "-q", "other")).toThrow();
    const result = await readWorkingCopy(top);
    expect(current).not.toBe(base);
    expect(result).toMatchObject({
      headSha: current,
      dirty: true,
      conflict: true,
      files: [{ status: "unmerged", path: "note" }],
    });
    run("add", "note");
    expect(await readWorkingCopy(top)).toMatchObject({ dirty: true, conflict: false });
  });

  it("omits an unsafe rename from the change list and from the whole patch", async () => {
    const secret = ["ghp", "X".repeat(48)].join("_");
    run("mv", "note", secret);
    const result = await readWorkingCopy(top);
    expect(result).toMatchObject({ dirty: true, truncated: true, files: [], patch: "" });
    expect(JSON.stringify(result).includes(secret)).toBe(false);
  });

  it("never follows or exports an untracked link outside the selected root", async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "ocw-outside-")));
    try {
      const name = join(outside, "external");
      writeFileSync(name, "external-only-line\nsecond line\n");
      symlinkSync(name, join(top, "link"));
      const result = await readWorkingCopy(top);
      expect(result.dirty).toBe(true);
      expect(result.truncated).toBe(true);
      expect(result.files).toEqual([]);
      expect(result.patch).toBe("");
      expect(JSON.stringify(result)).not.toContain("external-only-line");
      expect(JSON.stringify(result)).not.toContain(outside);
    } finally {
      rmSync(outside, { force: true, recursive: true });
    }
  });
  it("sanitizes credentials and absolute roots before byte truncation without disclosing the remote", async () => {
    const token = ["ghp", "Q".repeat(8192)].join("_");
    run("remote", "add", "origin", `https://fixture:${token}@private.invalid/repo`);
    writeFileSync(join(top, "note"), `${token}\n${top}/note\n`);
    const result = await readWorkingCopy(top, undefined, 512);
    expect(result.dirty).toBe(true);
    expect(result.truncated).toBe(false);
    expect(result.patch).toContain("[REDACTED");
    for (const secret of [top, token.slice(0, 32), "private.invalid"])
      expect(JSON.stringify(result)).not.toContain(secret);
  });
  it("keeps a line boundary for oversized UTF-8 without exposing a partial secret", async () => {
    const token = ["ghp", "S".repeat(100)].join("_");
    writeFileSync(join(top, "new"), `${"🙂😀界\n".repeat(1000)}${token}\n`);
    const result = await readWorkingCopy(top, undefined, 559);
    expect(result).toMatchObject({ dirty: true, truncated: true });
    expect(Buffer.byteLength(result.patch)).toBeLessThanOrEqual(559);
    expect(result.patch).not.toContain("�");
    expect(result.patch.endsWith("\n")).toBe(true);
  });

  it("selects two full identities sharing a prefix under one repository without touching a dirty parent", async () => {
    const second = "0190f3c2-aaaa-4bbb-8ccc-123456789abd";
    const nested = join(top, "sub");
    mkdirSync(nested);
    writeFileSync(join(top, "note"), "private change");
    const [left, right] = await Promise.all([
      ensureSessionWorktree(nested, sessionId),
      ensureSessionWorktree(top, second),
    ]);
    expect(left.branch).toBe(`ocw/${sessionId}`);
    expect(right.branch).toBe(`ocw/${second}`);
    expect(left.identity).not.toEqual(right.identity);
    for (const selected of [left, right]) {
      expect(selected.headSha).toBe(base);
      expect(run("-C", selected.path, "rev-parse", "HEAD")).toBe(base);
      expect(readFileSync(join(selected.path, "note"), "utf8")).toBe("approved");
    }
    expect(readFileSync(join(top, "note"), "utf8")).toBe("private change");
    expect(
      readFileSync(join(top, ".git", "info", "exclude"), "utf8").match(/^\/\.ocw-worktrees\/$/gm),
    ).toHaveLength(1);
    await expect(ensureSessionWorktree(top, second, left.identity)).rejects.toThrow("checkout_unavailable");
  });

  it.each(["planted", "linked", "redirected", "marked", "registered", "branch", "stale"])(
    "refuses a %s target and preserves local content",
    async (kind) => {
      const outside = join(top, "personal");
      mkdirSync(outside);
      writeFileSync(join(outside, "keep"), "private");
      const parent = join(top, ".ocw-worktrees");
      if (kind === "redirected")
        symlinkSync(outside, parent, process.platform === "win32" ? "junction" : "dir");
      else mkdirSync(parent);
      if (kind === "linked")
        symlinkSync(outside, target(), process.platform === "win32" ? "junction" : "dir");
      if (kind === "planted" || kind === "marked") {
        mkdirSync(target());
        if (kind === "marked") mkdirSync(join(target(), ".git"));
      }
      if (kind === "registered" || kind === "stale") {
        run("worktree", "add", "--detach", "-q", target(), base);
        if (kind === "stale") renameSync(target(), join(outside, "moved"));
      }
      if (kind === "branch") run("branch", `ocw/${sessionId}`, base);
      await expect(ensureSessionWorktree(top, sessionId)).rejects.toThrow("checkout_unavailable");
      expect(readFileSync(join(outside, "keep"), "utf8")).toBe("private");
      expect(existsSync(join(outside, sessionId))).toBe(false);
      if (kind === "registered") expect(run("-C", target(), "rev-parse", "HEAD")).toBe(base);
      if (kind === "marked") expect(existsSync(join(target(), ".git"))).toBe(true);
    },
  );

  it("will not write through a linked exclude file or take a pre-existing branch", async () => {
    const exclude = join(top, ".git", "info", "exclude");
    const personal = join(top, "personal");
    writeFileSync(personal, "untouched");
    rmSync(exclude, { force: true });
    symlinkSync(personal, exclude, "file");
    await expect(ensureSessionWorktree(top, sessionId)).rejects.toThrow("checkout_unavailable");
    expect(readFileSync(personal, "utf8")).toBe("untouched");
    expect(existsSync(target())).toBe(false);
  });

  it.each(["marker", "administration"])("refuses redirected %s metadata before writing", async (kind) => {
    const metadata = join(top, ".git");
    const other = join(top, "personal");
    mkdirSync(other);
    if (kind === "marker") {
      renameSync(metadata, join(other, "old"));
      symlinkSync(join(other, "old"), metadata, process.platform === "win32" ? "junction" : "dir");
    } else symlinkSync(other, join(metadata, "worktrees"), process.platform === "win32" ? "junction" : "dir");
    await expect(ensureSessionWorktree(top, sessionId)).rejects.toThrow("checkout_unavailable");
    expect(existsSync(target())).toBe(false);
    expect(existsSync(join(other, sessionId))).toBe(false);
  });

  it("retains an older branch only with a matching physical binding", async () => {
    const copy = await ensureSessionWorktree(top, sessionId);
    const branch = "ocw/0190f3c2aaaa";
    run("-C", copy.path, "branch", "-m", branch);
    await expect(ensureSessionWorktree(top, sessionId)).rejects.toThrow("checkout_unavailable");
    const held = { ...copy.identity, branch };
    const opened = await ensureSessionWorktree(top, sessionId, held);
    expect(opened).toMatchObject({ created: false, branch, headSha: base });
    // Another folder on the same disk is proof. On another disk, whatever is there or missing, nothing is (ADR-0199).
    const elsewhere = { ...held, root: "1:2" };
    const another = { ...held, root: held.common };
    await expect(ensureSessionWorktree(top, sessionId, another)).rejects.toThrow("checkout_gone");
    await expect(ensureSessionWorktree(top, sessionId, elsewhere)).rejects.toThrow("checkout_unavailable");
    rmSync(copy.path, { recursive: true });
    await expect(ensureSessionWorktree(top, sessionId, held)).rejects.toThrow("checkout_gone");
    await expect(ensureSessionWorktree(top, sessionId, elsewhere)).rejects.toThrow("checkout_unavailable");
  });

  it("requires verified ownership on reopen and rejects a moved ref before launch", async () => {
    const copy = await ensureSessionWorktree(top, sessionId);
    await expect(ensureSessionWorktree(top, sessionId)).rejects.toThrow("checkout_unavailable");
    run("-C", copy.path, "commit", "--allow-empty", "-qm", "later");
    await expect(copy.assertSelected()).rejects.toThrow("checkout_unavailable");
    const resumed = await ensureSessionWorktree(top, sessionId, copy.identity);
    expect(resumed.created).toBe(false);
    expect(resumed.headSha).not.toBe(base);
    run("-C", copy.path, "switch", "-qc", "unrelated");
    await expect(resumed.assertSelected()).rejects.toThrow("checkout_unavailable");
    await expect(ensureSessionWorktree(top, sessionId)).rejects.toThrow("checkout_unavailable");
    expect(run("-C", copy.path, "branch", "--show-current")).toBe("unrelated");
  });

  it.each(["switched", "renamed"])(
    "ADR-0206: reopens its own copy on the branch its agent %s to, and leaves it there",
    async (how) => {
      const copy = await ensureSessionWorktree(top, sessionId);
      if (how === "switched") run("-C", copy.path, "switch", "-qc", "feat/work");
      else run("-C", copy.path, "branch", "-m", "feat/work");
      run("-C", copy.path, "commit", "--allow-empty", "-qm", "later");
      const head = run("-C", copy.path, "rev-parse", "HEAD");
      const again = await ensureSessionWorktree(top, sessionId, copy.identity);
      expect(again).toMatchObject({
        created: false,
        headSha: head,
        path: copy.path,
        identity: copy.identity,
      });
      await again.assertSelected();
      expect(run("-C", copy.path, "branch", "--show-current")).toBe("feat/work");
      // The proof is the folder, never the branch: another copy on that branch is not this session's.
      for (const part of ["root", "admin", "common"] as const)
        await expect(
          ensureSessionWorktree(top, sessionId, { ...copy.identity, [part]: "1:2" }),
        ).rejects.toThrow("checkout_unavailable");
      const tree = { cwd: copy.identity.root, root: copy.identity.root, git: true };
      expect(await resolveDiffCheckout(top, tree, copy.identity)).toBe(copy.path);
    },
  );

  it("never executes repository checkout hooks, even when the selected ref changes later", async () => {
    const file = join(top, ".git", "hooks", "post-checkout");
    writeFileSync(file, "#!/bin/sh\nprintf hook >ran-hook\n", { mode: 0o700 });
    const selected = await ensureSessionWorktree(top, sessionId);
    expect(existsSync(join(selected.path, "ran-hook"))).toBe(false);
    run("commit", "--allow-empty", "-qm", "new base");
    expect(selected.headSha).toBe(base);
    expect(run("-C", selected.path, "rev-parse", "HEAD")).toBe(base);
  });
});

describe("git adapter on a folder without git, and on a repository with no commit", () => {
  let plain: string;
  let fresh: string;
  beforeAll(() => {
    plain = realpathSync(mkdtempSync(join(tmpdir(), "ocw-nogit-")));
    writeFileSync(join(plain, "notes.md"), "hello\n");
    fresh = realpathSync(mkdtempSync(join(tmpdir(), "ocw-unborn-")));
    git("-C", fresh, "init", "-q", "-b", "main");
  });
  afterAll(() => {
    rmSync(plain, { recursive: true, force: true });
    rmSync(fresh, { recursive: true, force: true });
  });

  it("repoInfo reports no git instead of failing", async () => {
    expect(await repoInfo(plain)).toEqual({
      isRepo: false,
      branch: null,
      headSha: null,
      remote: null,
      defaultBranch: null,
    });
  });

  it("an isolated worktree on a folder without git is refused with a clear message, creating nothing", async () => {
    await expect(ensureSessionWorktree(plain, "0190f3c2-aaaa-bbbb-cccc-123456789abc")).rejects.toThrow(
      "this project has no git repository; isolated worktrees need git",
    );
    expect(existsSync(join(plain, ".ocw-worktrees"))).toBe(false);
    expect(existsSync(join(plain, ".git"))).toBe(false);
  });

  it("repoInfo on an unborn branch: the branch is known, there is no head", async () => {
    expect(await repoInfo(fresh)).toMatchObject({
      isRepo: true,
      branch: "main",
      defaultBranch: "main",
      headSha: null,
    });
  });

  it("an isolated worktree on a repository with no commit is refused clearly and leaves nothing behind", async () => {
    await expect(ensureSessionWorktree(fresh, "0190f3c2-dddd-eeee-ffff-123456789abc")).rejects.toThrow(
      /no commits yet/,
    );
    expect(existsSync(join(fresh, ".ocw-worktrees"))).toBe(false);
  });
});
