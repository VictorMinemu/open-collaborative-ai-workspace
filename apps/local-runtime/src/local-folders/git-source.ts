// Never point Git at a user-selected directory. Inspect its storage with the
// same pinned native handles used for file reads and copy only bounded, inert
// object data and refs to a private read-only source for plumbing commands.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  canonicalJson,
  FolderGitId,
  FolderGitRef,
  folderPathRefusal,
  FOLDER_LIMITS as L,
} from "@ocw/contracts";
import { gitVersionSupportsClone } from "../project-clone.js";
import { hermeticGitEnv, NULL_DEVICE } from "../project-create.js";
import { trustedGitBinaries } from "./git-binaries.js";
import { inventory } from "./inventory.js";
import type { ImageFile } from "./manifest.js";
import { FolderFault, type FolderVolume, sha256 } from "./native.js";
import { privateDirectory } from "./state.js";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function requireSafe(value: unknown): asserts value {
  if (!value) throw new FolderFault("conflict");
}
export function verifyGitVersion(version: string) {
  if (!gitVersionSupportsClone(version)) throw new FolderFault("unsupported");
}
const gitFile =
  /^(?:HEAD|index|packed-refs|config|objects\/[0-9a-f]{2}\/(?:[0-9a-f]{38}|[0-9a-f]{62})|objects\/pack\/pack-(?:[0-9a-f]{40}|[0-9a-f]{64})\.(?:pack|idx))$/;
const reference = /^refs\/(?:heads|tags)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const skip = /^(?:description|COMMIT_EDITMSG|ORIG_HEAD|FETCH_HEAD|info\/exclude|hooks\/[a-z0-9-]+\.sample)$/;
function allowedDir(path: string) {
  return (
    /^(?:refs|refs\/heads|refs\/tags|objects|objects\/info|objects\/pack|objects\/[0-9a-f]{2}|hooks|info|logs|branches)$/.test(
      path,
    ) ||
    (reference.test(path) && FolderGitRef.safeParse(path).success)
  );
}
function verifyConfig(data: Buffer) {
  // Nothing from the config is copied, including URLs, aliases or identities.
  // Reject extensions whose absence could change the selected tree or index.
  const lines = utf8.decode(data).split(/\r?\n/u);
  let section = "";
  for (const line of lines) {
    const item = line.trim();
    if (!item || item.startsWith("#") || item.startsWith(";")) continue;
    requireSafe(!item.endsWith("\\"));
    const group = /^\[([a-z]+)(?: "[^"\r\n]*")?\]$/i.exec(item);
    if (group) {
      section = group[1]!.toLowerCase();
      requireSafe(
        [
          "core",
          "user",
          "branch",
          "remote",
          "push",
          "pull",
          "init",
          "fetch",
          "tag",
          "gc",
          "merge",
          "credential",
        ].includes(section),
      );
      continue;
    }
    requireSafe(section);
    const pair = /^([\w-]+)\s*=\s*(.*)$/.exec(item);
    requireSafe(pair);
    const key = pair[1]!.toLowerCase();
    const value = pair[2]!.toLowerCase();
    requireSafe(
      !/promisor|partialclone|insteadof|hookspath|worktree|fsmonitor|alternates|attributesfile|sparsecheckout|autocrlf|filter|sshcommand|gpg|splitindex|untrackedcache/.test(
        key,
      ),
    );
    if (section === "core") {
      requireSafe(
        [
          "repositoryformatversion",
          "filemode",
          "bare",
          "logallrefupdates",
          "ignorecase",
          "precomposeunicode",
          "symlinks",
        ].includes(key),
      );
      if (key === "repositoryformatversion") requireSafe(value === "0");
      if (key === "bare") requireSafe(value === "false");
    }
  }
}
export async function readGitMetadata(fs: FolderVolume, deadline = Date.now() + L.scanMs) {
  let nodes = 0,
    bytes = 0;
  const files: Array<{ path: string; bytes: Buffer }> = [];
  const proofs: string[] = [];
  async function walk(parent: string) {
    if (Date.now() > deadline) throw new FolderFault("limit");
    const path = parent ? ".git/" + parent : ".git";
    const list = await inventory(fs, path, L.nodes - nodes);
    nodes += list.entries.length;
    proofs.push(list.digest);
    for (const entry of list.entries) {
      const name = parent ? parent + "/" + entry.name : entry.name;
      if (entry.directory) {
        requireSafe(allowedDir(name));
        // Reflogs are neither refs nor objects and are never copied or followed.
        if (name !== "logs") await walk(name);
        continue;
      }
      if (skip.test(name)) continue;
      requireSafe(gitFile.test(name) || (reference.test(name) && FolderGitRef.safeParse(name).success));
      const f = await fs.read(".git/" + name, L.file);
      bytes += f.bytes.length;
      if (bytes > L.archive || Date.now() > deadline) throw new FolderFault("limit");
      proofs.push(sha256(canonicalJson([name, f.identity, f.parent, sha256(f.bytes)])));
      if (name === "config") {
        verifyConfig(f.bytes);
        continue;
      }
      if (name === "HEAD" || reference.test(name)) {
        const ref = utf8.decode(f.bytes).trim();
        requireSafe(
          FolderGitId.safeParse(ref).success ||
            (name === "HEAD" &&
              ref.startsWith("ref: refs/heads/") &&
              FolderGitRef.safeParse(ref.slice(5)).success),
        );
      }
      if (name === "packed-refs") {
        for (const line of utf8.decode(f.bytes).split("\n")) {
          if (!line || line.startsWith("#")) continue;
          if (line.startsWith("^")) {
            requireSafe(FolderGitId.safeParse(line.slice(1)).success);
            continue;
          }
          const [id, ref, ...rest] = line.split(" ");
          requireSafe(
            !rest.length &&
              FolderGitId.safeParse(id).success &&
              ref &&
              reference.test(ref) &&
              FolderGitRef.safeParse(ref).success,
          );
        }
      }
      files.push({ path: name, bytes: f.bytes });
    }
  }
  await walk("");
  requireSafe(
    files.some((f) => f.path === "HEAD") &&
      files.some((f) => f.path === "index") &&
      files.some((f) => f.path.startsWith("objects/")),
  );
  return { files, digest: sha256(canonicalJson(proofs)) };
}

const baseArgs = [
  "--no-pager",
  "--no-replace-objects",
  "-c",
  "core.hooksPath=" + NULL_DEVICE,
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.attributesFile=" + NULL_DEVICE,
  "-c",
  "core.autocrlf=false",
  "-c",
  "protocol.allow=never",
  "-c",
  "submodule.recurse=false",
  "-c",
  "fetch.recurseSubmodules=false",
];
function gitReader(bin: string, dir: string, deadline: number) {
  const clean = hermeticGitEnv(dir);
  const env: NodeJS.ProcessEnv = {
    LANG: "C",
    LC_ALL: "C",
    PATH: dirname(bin),
    HOME: dir,
    XDG_CONFIG_HOME: dir,
    GIT_CONFIG_NOSYSTEM: clean.GIT_CONFIG_NOSYSTEM,
    GIT_CONFIG_GLOBAL: clean.GIT_CONFIG_GLOBAL,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: dirname(dir),
    GIT_DIR: join(dir, ".git"),
    GIT_WORK_TREE: dir,
    GIT_INDEX_FILE: join(dir, ".git", "index"),
    GIT_OBJECT_DIRECTORY: join(dir, ".git", "objects"),
  };
  return async (args: string[], input = "", maxBuffer: number = 2 * L.file) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new FolderFault("limit");
    return new Promise<Buffer>((resolve, reject) => {
      const cmd = execFile(
        bin,
        [...baseArgs, ...args],
        { cwd: dir, env, encoding: "buffer", windowsHide: true, timeout, maxBuffer, killSignal: "SIGKILL" },
        (error, out) => {
          if (error) return reject(new FolderFault("conflict"));
          resolve(out);
        },
      );
      cmd.stdin?.on("error", () => {});
      cmd.stdin?.end(input);
    });
  };
}
export async function trustedGit(dir: string, deadline: number) {
  for (const path of trustedGitBinaries) {
    try {
      const bin = await realpath(path);
      const s = await lstat(bin);
      if (
        !s.isFile() ||
        !(s.mode & 0o111) ||
        s.mode & 0o6022 ||
        (s.uid !== 0 && s.uid !== process.getuid?.())
      )
        continue;
      const run = gitReader(bin, dir, deadline);
      verifyGitVersion(utf8.decode(await run(["--version"])));
      return { bin, run };
    } catch {
      /* An unqualified installation cannot select a revision. */
    }
  }
  throw new FolderFault("unsupported");
}
const hashObject = (type: string, b: Buffer, n: number) =>
  createHash(n === 64 ? "sha256" : "sha1")
    .update(type + " " + b.length + "\0")
    .update(b)
    .digest("hex");
function records(data: Buffer) {
  const out = utf8.decode(data).split("\0");
  requireSafe(out.pop() === "");
  return out;
}
export async function selectGitBaseline(
  fs: FolderVolume,
  ref: string,
  scratch: string,
  files: ImageFile[],
  privateNames: string[],
  deadline: number,
) {
  requireSafe(FolderGitRef.safeParse(ref).success && privateNames.length === 1 && privateNames[0] === ".git");
  const temp = await mkdtemp(join(await privateDirectory(scratch), "objects-"));
  try {
    const { run } = await trustedGit(temp, deadline);
    const metadata = await readGitMetadata(fs, deadline);
    const db = join(temp, ".git");
    await mkdir(join(db, "objects"), { recursive: true, mode: 0o700 });
    await mkdir(join(db, "refs"), { mode: 0o700 });
    for (const item of metadata.files) {
      const target = join(db, item.path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, item.bytes, { mode: 0o400, flag: "wx" });
    }
    const selected = utf8
      .decode(await run(["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]))
      .trim();
    requireSafe(FolderGitId.safeParse(selected).success);
    const commitBytes = await run(["cat-file", "commit", selected], "", L.file);
    requireSafe(hashObject("commit", commitBytes, selected.length) === selected);
    const tree = records(await run(["ls-tree", "-r", "-z", "--full-tree", selected]));
    const index = records(await run(["ls-files", "-z", "--stage"]));
    requireSafe(tree.length === index.length && index.length === files.length);
    const entries = new Map(files.map((f) => [f.path, f]));
    const ids: string[] = [];
    const expected: Buffer[] = [];
    let max = 0;
    for (const [n, line] of tree.entries()) {
      const entry = /^(100644|100755) blob ([a-f0-9]{40,64})\t(.+)$/.exec(line);
      requireSafe(entry);
      const [, mode, id, name] = entry;
      requireSafe(name && id && id.length === selected.length && !folderPathRefusal(name));
      requireSafe(index[n] === mode + " " + id + " 0\t" + name);
      const file = entries.get(name);
      requireSafe(file && ((file.mode & 0o100) !== 0) === (mode === "100755"));
      requireSafe(hashObject("blob", file.bytes, id.length) === id);
      entries.delete(name);
      ids.push(id);
      expected.push(Buffer.from(`${id} blob ${file.bytes.length}\n`), file.bytes, Buffer.of(10));
      max += file.bytes.length + 128;
    }
    requireSafe(!entries.size);
    if (ids.length) {
      const raw = await run(["cat-file", "--batch"], ids.join("\n") + "\n", max);
      requireSafe(raw.equals(Buffer.concat(expected)));
    }
    await fs.check();
    return { commit: selected, digest: metadata.digest };
  } finally {
    // Exclusively daemon-generated names inside this one private temporary directory.
    await rm(temp, { recursive: true, force: false });
  }
}
