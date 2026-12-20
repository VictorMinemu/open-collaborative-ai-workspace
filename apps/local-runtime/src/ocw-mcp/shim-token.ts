import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { Id, isMcpWrite } from "@ocw/contracts";
import { ocwHome } from "../config.js";
import type { ControlRequest } from "../control-socket.js";
import type { WorkspaceMcpHandle, WorkspaceMcpSnapshot, WorkspaceShim } from "../runtime.js";

const HEX = /^[a-f0-9]{64}$/;
const prefix = (home: string) => join(home, "run", "workspace-mcp");
const fileName = (name: string) => name.endsWith(".cap") && Id.safeParse(name.slice(0, -4)).success;
const digest = (value: string) => createHash("sha256").update(value).digest();
const projectKey = (id: string) => digest(id).toString("hex");
const unavailable = () => Error("Workspace tools unavailable.");
async function privateDir(path: string, create: boolean) {
  if (create)
    await mkdir(path, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw unavailable();
    });
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    (process.getuid && stat.uid !== process.getuid()) ||
    (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
  )
    throw unavailable();
}
async function checkParents(home: string, session: string, create = false) {
  const run = join(home, "run");
  if (create) await mkdir(run, { recursive: true, mode: 0o700 });
  if (!(await lstat(run)).isDirectory()) throw unavailable();
  await privateDir(prefix(home), create);
  await privateDir(join(prefix(home), session), create);
}

export function workspaceShimEnv(home: string, shim: WorkspaceShim): Record<string, string> {
  return {
    OCW_HOME: home,
    OCW_WORKSPACE_SESSION: shim.session,
    OCW_WORKSPACE_PROJECT: shim.project,
    OCW_WORKSPACE_GENERATION: shim.generation,
    OCW_WORKSPACE_TOKEN_FILE: shim.tokenFile,
  };
}
export async function readWorkspaceShim(env: NodeJS.ProcessEnv) {
  try {
    const home = ocwHome(env),
      session = Id.parse(env.OCW_WORKSPACE_SESSION),
      generation = Id.parse(env.OCW_WORKSPACE_GENERATION),
      project = env.OCW_WORKSPACE_PROJECT,
      path = env.OCW_WORKSPACE_TOKEN_FILE;
    if (
      !project ||
      !HEX.test(project) ||
      !path ||
      !isAbsolute(path) ||
      !fileName(basename(path)) ||
      path !== join(prefix(home), session, basename(path))
    )
      throw unavailable();
    await checkParents(home, session);
    const file = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.size !== 65 ||
        stat.nlink !== 1 ||
        (process.getuid && stat.uid !== process.getuid()) ||
        (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600)
      )
        throw unavailable();
      const token = (await file.readFile("utf8")).trim();
      if (!HEX.test(token)) throw unavailable();
      return { session, generation, project, token };
    } finally {
      await file.close();
    }
  } catch {
    throw unavailable();
  }
}

interface Link {
  shim: WorkspaceShim;
  digest: Buffer;
  snapshot: WorkspaceMcpSnapshot;
  handle: WorkspaceMcpHandle;
  life: AbortController;
}

/** The path carries no authority. The daemon binds one capability digest to the
 * launching project and immutable grant, and withdraws it before replacing a process.
 * Like the other shims, it relies on a private OS account and the daemon's local socket. */
export class WorkspaceShimRegistry {
  private readonly active = new Map<string, Link>();
  private readonly tickets = new Map<string, string>();
  private readonly cleaning = new Set<Promise<void>>();
  constructor(
    private readonly home: string,
    private readonly projectFor: (id: string) => string | null,
  ) {}
  handle(session: string, localId: string, source: WorkspaceMcpHandle): WorkspaceMcpHandle {
    return { ...source, shim: () => this.issue(session, localId, source) };
  }
  private async issue(
    session: string,
    localId: string,
    handle: WorkspaceMcpHandle,
  ): Promise<WorkspaceShim | null> {
    const snapshot = handle.snapshot();
    if (!snapshot || !Id.safeParse(session).success || !localId || this.projectFor(session) !== localId)
      return null;
    const ticket = randomUUID();
    this.tickets.set(session, ticket);
    await this.active.get(session)?.shim.close();
    const tokenFile = join(prefix(this.home), session, `${ticket}.cap`);
    const token = randomBytes(32).toString("hex");
    let created = false;
    try {
      await checkParents(this.home, session, true);
      const file = await open(tokenFile, "wx", 0o600);
      created = true;
      try {
        await file.writeFile(`${token}\n`);
      } finally {
        await file.close();
      }
      if (
        this.tickets.get(session) !== ticket ||
        handle.snapshot() !== snapshot ||
        this.projectFor(session) !== localId
      )
        throw unavailable();
      const life = new AbortController();
      let cleanup: Promise<void> | undefined;
      const close = () => {
        if (cleanup) return cleanup;
        life.abort();
        unsubscribe();
        if (this.active.get(session)?.shim === shim) this.active.delete(session);
        if (this.tickets.get(session) === ticket) this.tickets.delete(session);
        cleanup = this.remove(session, tokenFile);
        this.cleaning.add(cleanup);
        void cleanup.then(() => this.cleaning.delete(cleanup!));
        return cleanup;
      };
      const shim: WorkspaceShim = {
        session,
        project: projectKey(localId),
        generation: snapshot.generation,
        tokenFile,
        close,
      };
      const unsubscribe = handle.onChange(() => {
        if (handle.snapshot() !== snapshot) void close();
      });
      this.active.set(session, { shim, digest: digest(token), snapshot, handle, life });
      return shim;
    } catch {
      if (this.tickets.get(session) === ticket) this.tickets.delete(session);
      if (created) await this.remove(session, tokenFile);
      return null;
    }
  }
  private async remove(session: string, path: string) {
    try {
      await checkParents(this.home, session);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) return;
      await unlink(path);
      await rmdir(dirname(path));
    } catch {
      /* An unrelated or replaced entry is never removed recursively. */
    }
  }
  async control(req: ControlRequest, signal?: AbortSignal) {
    if (req.cmd !== "workspaceToolList" && req.cmd !== "workspaceToolCall") return null;
    const record = this.active.get(req.session),
      project = this.projectFor(req.session);
    const live = () =>
      record !== undefined &&
      record.handle.snapshot() === record.snapshot &&
      this.active.get(req.session) === record &&
      !record.life.signal.aborted &&
      !signal?.aborted &&
      project !== null &&
      this.projectFor(req.session) === project;
    if (
      !record ||
      !project ||
      !live() ||
      record.shim.project !== req.project ||
      projectKey(project) !== req.project ||
      record.shim.generation !== req.generation ||
      !HEX.test(req.token) ||
      !timingSafeEqual(record.digest, digest(req.token))
    )
      return req.cmd === "workspaceToolList" ? [] : { status: "unavailable" };
    if (req.cmd === "workspaceToolList") return record.snapshot.scopes;
    const combined = signal ? AbortSignal.any([record.life.signal, signal]) : record.life.signal;
    const result = await record.snapshot.invoke(req.call, combined);
    return live() ? result : { status: isMcpWrite(req.call) ? "unknown" : "unavailable" };
  }
  async sweep() {
    try {
      const run = join(this.home, "run");
      if (!(await lstat(run)).isDirectory()) return;
      await privateDir(prefix(this.home), false);
      for (const session of await readdir(prefix(this.home))) {
        if (!Id.safeParse(session).success || this.active.has(session)) continue;
        try {
          await checkParents(this.home, session);
          const dir = join(prefix(this.home), session);
          for (const file of await readdir(dir))
            if (fileName(file)) await this.remove(session, join(dir, file));
        } catch {
          /* Only known, private session directories belong to the daemon. */
        }
      }
    } catch {
      /* No existing run directory. */
    }
  }
  async stop() {
    this.tickets.clear();
    await Promise.all([...this.active.values()].map(({ shim }) => shim.close()));
    await Promise.all(this.cleaning);
  }
}
