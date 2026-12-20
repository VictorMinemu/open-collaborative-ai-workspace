import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { gitVersionSupportsClone } from "../project-clone.js";
import { hermeticGitEnv } from "../project-create.js";
import { captureFolderBaseline } from "./capture.js";
import type * as GitBinariesModule from "./git-binaries.js";
import { readGitMetadata, trustedGit, verifyGitVersion } from "./git-source.js";
import { nativeFixture } from "./native-fixture.js";

// The real owner, mode, version and object readers are common to the
// installed and explicitly qualified suites. Only the search list differs.
vi.mock("./git-binaries.js", async (importOriginal) => {
  const supplied = process.env.OCW_TEST_FOLDER_GIT;
  if (!supplied) return importOriginal<typeof GitBinariesModule>();
  if (!(await import("node:path")).isAbsolute(supplied))
    throw new Error("The test Git binary must be absolute.");
  return { trustedGitBinaries: [supplied] };
});
const directory = await realpath(await mkdtemp(join(tmpdir(), "ocw-git-test-")));
const qualified = await trustedGit(directory, Date.now() + 10000).catch((error: unknown) => {
  if ((error as { code?: string }).code !== "unsupported") throw error;
  return null;
});
const mandatory = process.env.OCW_TEST_FOLDER_GIT !== undefined || process.env.OCW_REQUIRE_FOLDER_GIT === "1";
const positive = it.runIf(!!qualified || mandatory);

// The metadata policy runs even on machines without a supported Git.
async function metadata() {
  if (qualified) return repo();
  const f = await nativeFixture();
  const store = join(f.root, ".git");
  await mkdir(join(store, "objects", "ab"), { recursive: true });
  await writeFile(join(store, "objects", "ab", "1".repeat(38)), "inert");
  await writeFile(join(store, "config"), "[core]\nrepositoryformatversion = 0\n");
  await writeFile(join(store, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(store, "index"), "inert");
  return { ...f, store };
}
async function repo() {
  if (!qualified)
    throw new Error("A real qualified Git binary is required. Set OCW_TEST_FOLDER_GIT to its absolute path.");
  const git = qualified.bin;
  const f = await nativeFixture();
  const { root, vault } = f;
  const run = (...args: string[]) =>
    execFileSync(git, args, {
      cwd: root,
      env: hermeticGitEnv(vault),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  run("init", "-q", "--template=", "-b", "main");
  const text = "One synthetic saved line.\n";
  await writeFile(join(root, "draft.txt"), text, { mode: 0o644 });
  run("add", "--", "draft.txt");
  const tree = run("write-tree");
  const store = join(root, ".git");
  // Construct two immutable synthetic fixtures without any git commit command
  // or user configuration. The index and both local refs are disposable.
  const object = async (message: string) => {
    const identity = "Fixture <fixture@example.test> 1730000000 +0000";
    const body = `tree ${tree}\nauthor ${identity}\ncommitter ${identity}\n\n${message}\n`;
    const bytes = Buffer.from("commit " + Buffer.byteLength(body) + "\0" + body);
    const id = createHash("sha1").update(bytes).digest("hex");
    const prefix = join(store, "objects", id.slice(0, 2));
    await mkdir(prefix, { recursive: true });
    await writeFile(join(prefix, id.slice(2)), deflateSync(bytes), { mode: 0o444, flag: "wx" });
    return id;
  };
  const first = await object("first"),
    second = await object("second");
  const head = join(store, "refs", "heads", "main");
  await writeFile(head, first + "\n");
  await writeFile(join(store, "refs", "tags", "v1"), first + "\n");
  return { ...f, store, head, first, second, text, run };
}
it("confines local object metadata, rejects alternate stores, replacement refs, hooks and unsafe gitdirs before invoking Git", async () => {
  const { store, fs, root, base } = await metadata();
  expect((await readGitMetadata(fs)).files.some((f) => f.path === "index")).toBe(true);
  for (const [name, value] of [
    ["objects/info/alternates", "other"],
    ["refs/replace/aaa", "other"],
    ["hooks/pre-commit", "other"],
    ["modules/child/config", "other"],
    ["objects/pack/copy.promisor", "other"],
  ] as const) {
    const at = join(store, name);
    await mkdir(join(at, ".."), { recursive: true });
    await writeFile(at, value);
    await expect(readGitMetadata(fs)).rejects.toThrow();
    const clear =
      name === "refs/replace/aaa"
        ? join(store, "refs", "replace")
        : name === "modules/child/config"
          ? join(store, "modules")
          : at;
    await rename(clear, join(base, "moved-" + name.replaceAll("/", "-")));
    expect((await readGitMetadata(fs)).files.length).toBeGreaterThan(1);
  }
  const objects = join(store, "objects");
  await rename(objects, join(base, "other-objects"));
  await symlink(join(base, "other-objects"), objects);
  await expect(readGitMetadata(fs)).rejects.toThrow();
  await rename(store, join(base, "gitdir"));
  await writeFile(join(root, ".git"), "gitdir: ../gitdir");
  await expect(readGitMetadata(fs)).rejects.toThrow();
});
it("never loads source Git configuration or executes a filter, even on a clean-looking tree", async () => {
  const { fs, store } = await metadata();
  const config = join(store, "config");
  const original = await readFile(config);
  for (const setting of [
    '[filter "setup"]\nclean = outside',
    "[include]\npath = sibling",
    "[core]\nfsmonitor = outside",
    "[extensions]\npartialClone = remote",
    "[core]\nworktree = sibling",
  ]) {
    await writeFile(config, original.toString() + "\n" + setting + "\n");
    await expect(readGitMetadata(fs)).rejects.toThrow();
  }
});
it("refuses an unqualified installed version without switching to archive mode", async () => {
  const { fs, base } = await metadata();
  const source = { kind: "git" as const, ref: "HEAD" };
  expect(() => verifyGitVersion("git version 2.54.0")).toThrow();
  if (!qualified)
    await expect(captureFolderBaseline(fs, source, { scratch: base })).rejects.toThrow("unsupported");
});
positive(
  "qualifies a real fixed Git version and captures branch, tag and pinned object without filters or metadata",
  async () => {
    const { fs, base, first, run, text } = await repo();
    expect(
      gitVersionSupportsClone(run("--version")),
      "Positive Git qualification needs a fixed version from the repository matrix",
    ).toBe(true);
    for (const ref of ["HEAD", "refs/heads/main", "refs/tags/v1", first]) {
      const answer = await captureFolderBaseline(fs, { kind: "git", ref }, { scratch: base });
      expect(answer.manifest.commit).toBe(first);
      expect(answer.files.map((x) => x.path)).toEqual(["draft.txt"]);
      expect(answer.files[0]?.bytes.toString()).toBe(text);
      expect(answer.image.includes(".git")).toBe(false);
    }
  },
);
positive("refuses a changing ref, untracked files, raw line-ending changes and a staged edit", async () => {
  const { root, fs, base, first, second, head, text, run } = await repo();
  const capture = (between?: () => Promise<void>) =>
    captureFolderBaseline(fs, { kind: "git", ref: "HEAD" }, { between, scratch: base });
  expect((await capture()).manifest.commit).toBe(first);
  await expect(capture(() => writeFile(head, second + "\n"))).rejects.toThrow();
  await writeFile(head, first + "\n");
  const file = join(root, "draft.txt");
  await writeFile(file, text.replace("\n", "\r\n"));
  await expect(capture()).rejects.toThrow();
  run("add", "--", "draft.txt");
  await writeFile(file, text);
  await expect(capture()).rejects.toThrow();
  run("add", "--", "draft.txt");
  await writeFile(join(root, "extra.txt"), text);
  await expect(capture()).rejects.toThrow();
});
