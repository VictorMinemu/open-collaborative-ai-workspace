import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { Id, isMcpWrite } from "@ocw/contracts";
import { ocwHome } from "../config.js";
import type { ControlRequest } from "../control-socket.js";
import type {
  ConnectorBridgeHandle,
  ConnectorBridgeSnapshot,
  ConnectorShim,
  WorkspaceMcpHandle,
  WorkspaceMcpSnapshot,
  WorkspaceShim,
} from "../runtime.js";

/** The two local shims that hold a capability file: each has its own folder, and neither reads the other's. */
type Family = "workspace" | "connectors";

const HEX = /^[a-f0-9]{64}$/;
const prefix = (home: string, family: Family) => join(home, "run", `${family}-mcp`);
const fileName = (name: string) => name.endsWith(".cap") && Id.safeParse(name.slice(0, -4)).success;
const digest = (value: string) => createHash("sha256").update(value).digest();
const projectKey = (id: string) => digest(id).toString("hex");
const unavailable = (family: Family = "workspace") =>
  Error(family === "workspace" ? "Workspace tools unavailable." : "Connector tools unavailable.");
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
async function checkParents(home: string, family: Family, session: string, create = false) {
  const run = join(home, "run");
  if (create) await mkdir(run, { recursive: true, mode: 0o700 });
  if (!(await lstat(run)).isDirectory()) throw unavailable();
  await privateDir(prefix(home, family), create);
  await privateDir(join(prefix(home, family), session), create);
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
export function connectorShimEnv(home: string, shim: ConnectorShim): Record<string, string> {
  return {
    OCW_HOME: home,
    OCW_CONNECTORS_SESSION: shim.session,
    OCW_CONNECTORS_PROJECT: shim.project,
    OCW_CONNECTORS_DIGEST: shim.digest,
    OCW_CONNECTORS_TOKEN_FILE: shim.tokenFile,
  };
}

async function readCapability(
  env: NodeJS.ProcessEnv,
  family: Family,
  given: { session: string | undefined; project: string | undefined; path: string | undefined },
) {
  const home = ocwHome(env),
    session = Id.parse(given.session),
    { project, path } = given;
  if (
    !project ||
    !HEX.test(project) ||
    !path ||
    !isAbsolute(path) ||
    !fileName(basename(path)) ||
    path !== join(prefix(home, family), session, basename(path))
  )
    throw unavailable();
  await checkParents(home, family, session);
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
    return { session, project, token };
  } finally {
    await file.close();
  }
}
export async function readWorkspaceShim(env: NodeJS.ProcessEnv) {
  try {
    const generation = Id.parse(env.OCW_WORKSPACE_GENERATION);
    const capability = await readCapability(env, "workspace", {
      session: env.OCW_WORKSPACE_SESSION,
      project: env.OCW_WORKSPACE_PROJECT,
      path: env.OCW_WORKSPACE_TOKEN_FILE,
    });
    return { ...capability, generation };
  } catch {
    throw unavailable();
  }
}
export async function readConnectorShim(env: NodeJS.ProcessEnv) {
  try {
    const digest = env.OCW_CONNECTORS_DIGEST;
    if (!digest || !HEX.test(digest)) throw unavailable();
    const capability = await readCapability(env, "connectors", {
      session: env.OCW_CONNECTORS_SESSION,
      project: env.OCW_CONNECTORS_PROJECT,
      path: env.OCW_CONNECTORS_TOKEN_FILE,
    });
    return { ...capability, digest };
  } catch {
    throw unavailable("connectors");
  }
}

interface ShimFile {
  session: string;
  project: string;
  tokenFile: string;
  close(): Promise<void>;
}
interface ShimSource<Snapshot> {
  snapshot(): Snapshot | null;
  onChange(listener: () => void): () => void;
}
interface Link<Snapshot, Shim, Handle> {
  shim: Shim;
  digest: Buffer;
  snapshot: Snapshot;
  handle: Handle;
  life: AbortController;
  /** Whether the grant this capability was issued for still stands. */
  stands: () => boolean;
}
type ShimRequest = Extract<ControlRequest, { token: string; project: string }>;

/** The path carries no authority. The daemon binds one capability digest to the
 * launching project and immutable grant, and withdraws it before replacing a process.
 * Like the other shims, it relies on a private OS account and the daemon's local socket. */
abstract class ShimRegistry<
  Snapshot extends object,
  Shim extends ShimFile,
  Handle extends ShimSource<Snapshot> & { shim?(): Promise<Shim | null> },
> {
  protected readonly active = new Map<string, Link<Snapshot, Shim, Handle>>();
  private readonly tickets = new Map<string, string>();
  private readonly cleaning = new Set<Promise<void>>();
  constructor(
    private readonly home: string,
    private readonly projectFor: (id: string) => string | null,
  ) {}
  protected abstract readonly family: Family;
  /** What this family's capability names of the grant, beside the session and the project. */
  protected abstract describe(file: ShimFile, snapshot: Snapshot, life: AbortSignal): Shim;
  /** Asked again on every request and every change of the grant. */
  protected abstract standing(handle: Handle, snapshot: Snapshot): () => boolean;

  handle(session: string, localId: string, source: Handle): Handle {
    return { ...source, shim: () => this.issue(session, localId, source) };
  }
  private async issue(session: string, localId: string, handle: Handle): Promise<Shim | null> {
    const snapshot = handle.snapshot();
    if (!snapshot || !Id.safeParse(session).success || !localId || this.projectFor(session) !== localId)
      return null;
    const stands = this.standing(handle, snapshot);
    const ticket = randomUUID();
    this.tickets.set(session, ticket);
    await this.active.get(session)?.shim.close();
    const tokenFile = join(prefix(this.home, this.family), session, `${ticket}.cap`);
    const token = randomBytes(32).toString("hex");
    let created = false;
    try {
      await checkParents(this.home, this.family, session, true);
      const file = await open(tokenFile, "wx", 0o600);
      created = true;
      try {
        await file.writeFile(`${token}\n`);
      } finally {
        await file.close();
      }
      if (this.tickets.get(session) !== ticket || !stands() || this.projectFor(session) !== localId)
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
      const shim = this.describe(
        { session, project: projectKey(localId), tokenFile, close },
        snapshot,
        life.signal,
      );
      const unsubscribe = handle.onChange(() => {
        if (!stands()) void close();
      });
      this.active.set(session, { shim, digest: digest(token), snapshot, handle, life, stands });
      return shim;
    } catch {
      if (this.tickets.get(session) === ticket) this.tickets.delete(session);
      if (created) await this.remove(session, tokenFile);
      return null;
    }
  }
  private async remove(session: string, path: string) {
    try {
      await checkParents(this.home, this.family, session);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) return;
      await unlink(path);
      await rmdir(dirname(path));
    } catch {
      /* An unrelated or replaced entry is never removed recursively. */
    }
  }
  /** The live capability behind a request, or null. `live` stays true only while everything it named still holds. */
  protected authorize(req: ShimRequest, named: (shim: Shim) => boolean, signal?: AbortSignal) {
    const record = this.active.get(req.session),
      project = this.projectFor(req.session);
    const live = () =>
      record?.stands() === true &&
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
      !named(record.shim) ||
      !HEX.test(req.token) ||
      !timingSafeEqual(record.digest, digest(req.token))
    )
      return null;
    const { life } = record;
    return { record, live, signal: signal ? AbortSignal.any([life.signal, signal]) : life.signal };
  }
  async sweep() {
    try {
      const run = join(this.home, "run");
      if (!(await lstat(run)).isDirectory()) return;
      await privateDir(prefix(this.home, this.family), false);
      for (const session of await readdir(prefix(this.home, this.family))) {
        if (!Id.safeParse(session).success || this.active.has(session)) continue;
        try {
          await checkParents(this.home, this.family, session);
          const dir = join(prefix(this.home, this.family), session);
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

/** The `ocw` bridge: a capability belongs to one immutable grant, so it ends with its prompt. */
export class WorkspaceShimRegistry extends ShimRegistry<
  WorkspaceMcpSnapshot,
  WorkspaceShim,
  WorkspaceMcpHandle
> {
  protected readonly family = "workspace";
  protected describe(file: ShimFile, { generation }: WorkspaceMcpSnapshot): WorkspaceShim {
    return { ...file, generation };
  }
  protected standing(handle: WorkspaceMcpHandle, snapshot: WorkspaceMcpSnapshot) {
    return () => handle.snapshot() === snapshot;
  }
  async control(req: ControlRequest, signal?: AbortSignal) {
    if (req.cmd !== "workspaceToolList" && req.cmd !== "workspaceToolCall") return null;
    const access = this.authorize(req, (shim) => shim.generation === req.generation, signal);
    if (!access) return req.cmd === "workspaceToolList" ? [] : { status: "unavailable" };
    const { snapshot } = access.record;
    if (req.cmd === "workspaceToolList") return snapshot.scopes;
    const result = await snapshot.invoke(req.call, access.signal);
    return access.live() ? result : { status: isMcpWrite(req.call) ? "unknown" : "unavailable" };
  }
}

/**
 * The connector bridge (07.42-09, ADR-0117 §1). A capability belongs to one author's tool set (the grant's digest), so
 * the same process serves that author's next prompts. It gives no right of its own: each list and call needs the live
 * grant, with that digest, and runs under that grant's generation. It is withdrawn at once when a grant with another
 * digest arrives, when a running prompt loses its grant, and when a prompt comes without one: what such a prompt left
 * running never meets the next grant.
 */
export class ConnectorShimRegistry extends ShimRegistry<
  ConnectorBridgeSnapshot,
  ConnectorShim,
  ConnectorBridgeHandle
> {
  protected readonly family = "connectors";
  /** Capabilities whose process asked for its tools when no grant was live. Codex asks once per process. */
  private readonly missed = new WeakSet<ConnectorShim>();
  protected describe(file: ShimFile, { digest }: ConnectorBridgeSnapshot, life: AbortSignal): ConnectorShim {
    const shim: ConnectorShim = {
      ...file,
      digest,
      usable: () => !life.aborted && !this.missed.has(shim),
    };
    return shim;
  }
  protected standing(handle: ConnectorBridgeHandle, { digest }: ConnectorBridgeSnapshot) {
    const cuts = handle.cuts();
    return () => {
      // No grant is only the pause between two prompts of the same author: anything else in between is a cut. It keeps
      // the process, it allows nothing: `control` needs the live grant for a list as for a call.
      const now = handle.snapshot();
      return handle.cuts() === cuts && (now === null || now.digest === digest);
    };
  }
  async control(req: ControlRequest, signal?: AbortSignal) {
    if (req.cmd !== "connectorToolList" && req.cmd !== "connectorToolCall") return null;
    const access = this.authorize(req, (shim) => shim.digest === req.digest, signal);
    const grant = () => (access?.live() ? access.record.handle.snapshot() : null);
    const snapshot = grant();
    if (req.cmd === "connectorToolList") {
      if (access && !snapshot) this.missed.add(access.record.shim);
      return snapshot?.tools ?? [];
    }
    if (!access || !snapshot) return { status: "unavailable" };
    const result = await snapshot.invoke(req.name, req.arguments, access.signal);
    if (grant() === snapshot) return result;
    const readOnly = snapshot.tools.find((tool) => tool.name === req.name)?.readOnly;
    return { status: readOnly === false ? "unknown" : "unavailable" };
  }
}
