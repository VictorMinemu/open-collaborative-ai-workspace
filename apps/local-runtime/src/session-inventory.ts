import { execFile } from "node:child_process";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, opendir, realpath } from "node:fs/promises";
import { devNull } from "node:os";
import { join } from "node:path";
import { canonicalFileName } from "@ocw/contracts";
import {
  SESSION_FILE_LOOKUP_LIMITS as limits,
  type PromptHostFileRefs,
  SessionFileSelection,
  SessionFilesQueryFrame,
  type SessionFilesResultFrame,
} from "@ocw/protocol";
import { type CheckoutBinding, isGitMarker } from "./checkout.js";
import { resolveSessionPath } from "./session-files.js";

type Query = SessionFilesQueryFrame["query"];
type Result = SessionFilesResultFrame["result"];
type Guard = { signal: AbortSignal; check(): void };
const unavailable = { ok: false, reason: "unavailable" } as const;
const MAX_ENTRIES = 1024;
const MAX_DIRECTORIES = 32;
const MAX_DEPTH = 8;
const MAX_CANDIDATES = 64;
// The three UUIDs, timestamp and fixed JSON fields are always shorter than this reserve.
const FILE_BYTES = limits.maxBytes - 512;

function eligible(path: string): boolean {
  return SessionFileSelection.shape.path.safeParse(path).success;
}

async function rootIsRepository(directory: string): Promise<boolean> {
  try {
    return await isGitMarker(directory);
  } catch {
    return true;
  }
}

async function exists(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Match the repository's exclusions, even for tracked files. Feed literal names over stdin only.
 * As in git.ts, disable hooks, host configuration, protocols and lazy object fetching. */
function ignored(root: string, paths: string[], signal: AbortSignal): Promise<Set<string>> {
  if (!paths.length) return Promise.resolve(new Set());
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      [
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
        "check-ignore",
        "--no-index",
        "--stdin",
        "-z",
      ],
      {
        cwd: root,
        signal,
        maxBuffer: 1024 * 1024,
        timeout: limits.deadlineMs,
        windowsHide: true,
        env: {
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
        },
      },
      (error, stdout, stderr) => {
        // Exit 1 means no name matched. A warning can mean Git skipped an unreadable ignore file.
        if ((error && error.code !== 1) || stderr || signal.aborted) return reject(unavailable);
        resolve(new Set(stdout.split("\0").filter(Boolean)));
      },
    );
    if (!child.stdin) return reject(unavailable);
    child.stdin.on("error", () => reject(unavailable));
    child.stdin.end(`${paths.join("\0")}\0`);
  });
}

/** Only a live, registered project lease gets an inventory. Store a key, never an index of names. */
export class SessionInventory {
  readonly generation = randomUUID();
  private readonly key = randomBytes(32);
  private readonly life = new AbortController();

  constructor(
    private readonly root: string,
    private readonly lease: Pick<CheckoutBinding, "revision" | "assertCurrent">,
  ) {}

  retire(): void {
    this.life.abort();
    this.key.fill(0);
  }

  /** Walk only plain directories in this tree. A nested checkout has its own audience.
   * Without Git we cannot evaluate ignore rules, so withhold the affected subtree. */
  private async directory(path: string, guard: Guard): Promise<boolean> {
    let directory = this.root;
    for (const part of ["", ...(path ? path.split("/") : [])]) {
      guard.check();
      if (part) directory = join(directory, part);
      const stat = await exists(directory);
      guard.check();
      if (!stat?.isDirectory() || stat.isSymbolicLink() || (await realpath(directory)) !== directory)
        return false;
      guard.check();
      // A nested `.git` of any kind keeps its own audience. At the root of a folder without Git, only a real
      // repository does: a sandbox's empty placeholders there must not hide the whole folder.
      if (
        part
          ? await exists(join(directory, ".git"))
          : this.lease.revision.kind === "non_git" && (await rootIsRepository(directory))
      )
        return false;
      guard.check();
      const rules = await exists(join(directory, ".gitignore"));
      guard.check();
      if (
        rules &&
        (this.lease.revision.kind === "non_git" ||
          !rules.isFile() ||
          rules.nlink !== 1 ||
          rules.size > 256 * 1024)
      )
        return false;
    }
    return true;
  }

  private async exclusions(paths: string[], guard: Guard) {
    guard.check();
    const denied =
      this.lease.revision.kind === "non_git"
        ? new Set<string>()
        : await ignored(this.root, paths, guard.signal);
    guard.check();
    return denied;
  }

  private async discover(prefix: string, guard: Guard) {
    const needle = canonicalFileName(prefix);
    const queue = [""];
    const paths: string[] = [];
    let count = 0;
    let truncated = false;
    for (let i = 0; i < queue.length; i++) {
      const relative = queue[i]!;
      if (!(await this.directory(relative, guard))) continue;
      const entries: string[] = [];
      guard.check();
      for await (const entry of await opendir(join(this.root, relative))) {
        guard.check();
        if (++count > MAX_ENTRIES) {
          truncated = true;
          break;
        }
        const path = relative ? `${relative}/${entry.name}` : entry.name;
        if (!eligible(path) || entry.isSymbolicLink()) continue;
        const folded = canonicalFileName(path);
        if (entry.isDirectory()) {
          if (folded.startsWith(needle) || needle.startsWith(`${folded}/`)) entries.push(`${path}/`);
        } else if (entry.isFile() && folded.startsWith(needle)) entries.push(path);
      }
      const denied = await this.exclusions(entries, guard);
      for (const entry of entries.sort()) {
        if (denied.has(entry)) continue;
        if (entry.endsWith("/")) {
          const dir = entry.slice(0, -1);
          if (queue.length >= MAX_DIRECTORIES || dir.split("/").length > MAX_DEPTH) truncated = true;
          else queue.push(dir);
        } else if (paths.length >= MAX_CANDIDATES) truncated = true;
        else paths.push(entry);
      }
      if (count > MAX_ENTRIES || paths.length === MAX_CANDIDATES) {
        if (i + 1 < queue.length) truncated = true;
        break;
      }
    }
    return { paths: paths.sort(), truncated };
  }

  /** Never open the file. The same checks bind a search result and a later exact validation. */
  private async selection(
    path: string,
    expiresAt: string,
    guard: Guard,
  ): Promise<SessionFileSelection | undefined> {
    const parts = path.split("/");
    if (!eligible(path) || parts.length > MAX_DEPTH + 1) return undefined;
    const parent = parts.slice(0, -1).join("/");
    if (!(await this.directory(parent, guard))) return undefined;
    guard.check();
    const real = await resolveSessionPath(this.root, path, { create: false, windows: true });
    guard.check();
    if (real.root !== this.root || real.relReal !== path || !eligible(real.relReal)) return undefined;
    const info = await lstat(real.target, { bigint: true });
    guard.check();
    if (!info.isFile() || info.nlink !== 1n) return undefined;
    return { path, identity: this.identity(path, expiresAt, info), expiresAt };
  }

  /** Compare the descriptor and its current name with the same proof minted at selection.
   * Even a different live reservation of the same directory cannot adopt this proof. */
  matchesOpenFile(
    root: string,
    lease: Pick<CheckoutBinding, "revision" | "assertCurrent">,
    file: SessionFileSelection,
    info: BigIntStats,
  ): boolean {
    if (
      this.life.signal.aborted ||
      this.root !== root ||
      this.lease !== lease ||
      !info.isFile() ||
      info.nlink !== 1n ||
      !(Date.parse(file.expiresAt) > Date.now())
    )
      return false;
    const actual = Buffer.from(this.identity(file.path, file.expiresAt, info));
    const expected = Buffer.from(file.identity);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  private identity(path: string, expiresAt: string, info: BigIntStats): string {
    return createHmac("sha256", this.key)
      .update(
        JSON.stringify([
          this.generation,
          path,
          expiresAt,
          String(info.dev),
          String(info.ino),
          String(info.birthtimeNs),
          String(info.ctimeNs),
          String(info.mtimeNs),
          String(info.size),
        ]),
      )
      .digest("base64url");
  }

  /** Recreate the local selection from the relative row. The server binds its
   * digest to the original handle before issuing an editor receipt. */
  async editorSelection(
    path: string,
    expiresAt: string,
    socket: AbortSignal,
    current: () => boolean,
  ): Promise<SessionFileSelection | undefined> {
    const signal = AbortSignal.any([socket, this.life.signal, AbortSignal.timeout(limits.deadlineMs)]);
    const guard: Guard = {
      signal,
      check: () => {
        if (signal.aborted || !current() || Date.parse(expiresAt) <= Date.now()) throw unavailable;
      },
    };
    guard.check();
    await this.lease.assertCurrent();
    guard.check();
    const selected = await this.selection(path, expiresAt, guard);
    if (!selected) return;
    const exact = await this.lookup({ kind: "validate", selection: selected }, signal, current);
    return exact.ok && exact.files.length === 1 ? exact.files[0] : undefined;
  }

  /** One short deadline for the whole selection. Recheck exclusions and identities together
   * so the first entry cannot go stale while the rest are awaiting a lease check. */
  async validatePromptFiles(
    files: PromptHostFileRefs,
    socket: AbortSignal,
    current: () => boolean,
  ): Promise<void> {
    const signal = AbortSignal.any([socket, this.life.signal, AbortSignal.timeout(limits.deadlineMs)]);
    const guard: Guard = {
      signal,
      check: () => {
        if (signal.aborted || !current() || files.some((file) => Date.parse(file.expiresAt) <= Date.now()))
          throw unavailable;
      },
    };
    guard.check();
    await this.lease.assertCurrent();
    guard.check();
    const excluded = await this.exclusions(
      files.map((file) => file.path),
      guard,
    );
    if (excluded.size) throw unavailable;
    await Promise.all(
      files.map(async (file) => {
        const selected = await this.selection(file.path, file.expiresAt, guard);
        if (!selected || !timingSafeEqual(Buffer.from(selected.identity), Buffer.from(file.identity)))
          throw unavailable;
      }),
    );
    guard.check();
  }

  async lookup(query: Query, socket: AbortSignal, current: () => boolean): Promise<Result> {
    const signal = AbortSignal.any([socket, this.life.signal]);
    const guard: Guard = {
      signal,
      check: () => {
        if (signal.aborted || !current()) throw unavailable;
      },
    };
    try {
      guard.check();
      if (!SessionFilesQueryFrame.shape.query.safeParse(query).success) return unavailable;
      await this.lease.assertCurrent();
      guard.check();
      const expected = query.kind === "validate" ? query.selection : undefined;
      const expiresAt = expected?.expiresAt ?? new Date(Date.now() + limits.selectionMs).toISOString();
      if (Date.parse(expiresAt) <= Date.now()) return unavailable;
      const candidates =
        query.kind === "search"
          ? await this.discover(query.prefix, guard)
          : { paths: [query.selection.path], truncated: false };
      let truncated = candidates.truncated;
      let bytes = 0;
      const files: SessionFileSelection[] = [];
      for (const path of candidates.paths) {
        if (files.length >= limits.maxFiles) {
          truncated = true;
          break;
        }
        const file = await this.selection(path, expiresAt, guard);
        if (!file) continue;
        bytes += Buffer.byteLength(JSON.stringify(file)) + 1;
        if (bytes > FILE_BYTES) {
          truncated = true;
          break;
        }
        files.push(file);
      }
      guard.check();
      if (
        expected &&
        (!files[0] || !timingSafeEqual(Buffer.from(expected.identity), Buffer.from(files[0].identity)))
      )
        return unavailable;
      await this.lease.assertCurrent();
      guard.check();
      const excluded = await this.exclusions(
        files.map((file) => file.path),
        guard,
      );
      if (excluded.size) return unavailable;
      // Ignore rules, the target or one of its parents may have changed while the lease was checked.
      for (const file of files) {
        if ((await this.selection(file.path, expiresAt, guard))?.identity !== file.identity)
          return unavailable;
      }
      guard.check();
      if (Date.parse(expiresAt) <= Date.now()) return unavailable;
      return { ok: true, files, truncated };
    } catch {
      return unavailable;
    }
  }
}
