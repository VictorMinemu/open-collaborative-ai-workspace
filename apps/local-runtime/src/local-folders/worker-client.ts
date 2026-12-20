import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, realpath, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  PINNED_RUNTIME_VERSIONS,
  type RuntimeCatalog,
  type RuntimeId,
  type SessionEvent,
} from "@ocw/contracts";
import type { ProxyCredential } from "../runtime.js";
import { folderEvent } from "./boundary.js";
import { type GenerationGroup, type LinuxFolderKernel, trustedExecutable } from "./linux.js";
import { FolderModelRelay } from "./model-relay.js";
import { FolderFault } from "./native.js";
import { privateDirectory } from "./state.js";
import {
  sendWorkerFrame,
  type WorkerOp,
  WorkerRequest,
  WorkerResponse,
  workerFrames,
} from "./worker-wire.js";

type Installation = { bundle: string; dependencies: string; cli: string };
export type QualifiedInstallation = Installation & { identity: string; runtime: RuntimeId };
type Reply = Extract<WorkerResponse, { type: "result" }>;

/** Only an installed runtime and a fixed, read-only system CLI qualify.
 * Never load an executable from an environment variable or a copied tree. */
export async function installation(runtime: RuntimeId): Promise<QualifiedInstallation> {
  const bundle = await realpath(import.meta.filename);
  if (basename(bundle) !== "ocw-runtime.mjs") throw new FolderFault("unsupported");
  const dependencies = join(dirname(bundle), "node_modules");
  const cli = await trustedExecutable("/usr/lib/ocw-adapters/" + runtime);
  const identity: string[] = [];
  for (const name of [bundle, dependencies, cli]) {
    const s = await lstat(name, { bigint: true });
    if (
      (name === dependencies ? !s.isDirectory() : !s.isFile()) ||
      s.mode & 0o6022n ||
      (await realpath(name)) !== name ||
      (Number(s.uid) !== 0 && Number(s.uid) !== process.getuid?.())
    )
      throw new FolderFault("unsupported");
    identity.push([s.dev, s.ino, s.ctimeNs, s.size].join("."));
  }
  return { runtime, bundle, dependencies, cli, identity: identity.join("/") };
}

export interface WorkerContext {
  kernel: LinuxFolderKernel;
  group: GenerationGroup;
  placement: QualifiedInstallation;
  home: string;
  work: string;
  skills?: string;
  check: () => Promise<void>;
  remaining: () => number;
  event?: (e: SessionEvent) => void;
  lost?: () => void;
}
export class FolderWorker {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<string, { resolve: (value: Reply) => void; reject: (error: unknown) => void }>();
  private closed = false;
  private constructor(
    private ctx: WorkerContext,
    readonly relay: FolderModelRelay,
  ) {}
  static async start(ctx: WorkerContext) {
    const relay = await FolderModelRelay.open(ctx.home, ctx.placement.runtime, ctx.check);
    const channel = new FolderWorker(ctx, relay);
    try {
      const runner = { ...ctx.placement, socket: relay.path, skills: ctx.skills };
      const child = await ctx.kernel.spawn(ctx.group, { work: ctx.work, runner }, ctx.check);
      channel.child = child;
      child.stderr.resume();
      child.stdin.on("error", () => channel.lost());
      child.once("exit", () => channel.lost());
      void channel.receive(child).catch(() => channel.lost());
      const { version } = await channel.ask({ op: "open", runtime: ctx.placement.runtime });
      if (version !== PINNED_RUNTIME_VERSIONS[ctx.placement.runtime].cli)
        throw new FolderFault("unsupported");
      return channel;
    } catch (error) {
      await channel.close();
      throw error;
    }
  }
  private async receive(child: ChildProcessWithoutNullStreams) {
    for await (const value of workerFrames(child.stdout)) {
      if (this.closed) return;
      const frame = WorkerResponse.parse(value);
      if (frame.type === "event") {
        await this.ctx.check();
        const event = folderEvent(frame.event);
        if (frame.event.type === "approval.requested" && event.type !== "approval.requested")
          throw new FolderFault("denied");
        this.ctx.event?.(event);
      } else {
        const pending = this.pending.get(frame.requestId);
        if (!pending) throw new FolderFault("invalid");
        if (frame.ok) pending.resolve(frame);
        else pending.reject(new FolderFault("denied"));
      }
    }
    this.lost();
  }
  private lost() {
    if (this.closed) return;
    this.ctx.lost?.();
    void this.close();
  }
  async ask(action: WorkerOp): Promise<Reply> {
    const child = this.child;
    await this.ctx.check();
    if (this.closed || !child || this.pending.size >= 24) throw new FolderFault("denied");
    const requestId = randomUUID();
    const frame = WorkerRequest.parse({ requestId, action, ttl: Math.floor(this.ctx.remaining()) });
    const waiting = Promise.withResolvers<Reply>();
    this.pending.set(requestId, waiting);
    const timer = setTimeout(
      () => waiting.reject(new FolderFault("expired")),
      action.op === "skills" ? 600000 : 30000,
    );
    try {
      const [result] = await Promise.all([waiting.promise, sendWorkerFrame(child.stdin, frame)]);
      await this.ctx.check();
      return result;
    } finally {
      clearTimeout(timer);
      this.pending.delete(requestId);
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new FolderFault("stale"));
    this.pending.clear();
    this.child?.stdin.end();
    await this.relay.close();
  }
}

/** The startup proof and read-only model catalog each run in a fresh
 * namespace. No ambient login, device slot or ordinary host adapter. */
export async function inspectAdapter(
  home: string,
  kernel: LinuxFolderKernel,
  placement: QualifiedInstallation,
  credential?: ProxyCredential,
): Promise<RuntimeCatalog | null> {
  const group = await kernel.create(randomUUID());
  let worker: FolderWorker | undefined;
  try {
    const work = await mkdtemp(join(await privateDirectory(home), "check-"));
    const check = async () => {
      const current = await installation(placement.runtime);
      if (current.cli !== placement.cli || current.identity !== placement.identity)
        throw new FolderFault("stale");
    };
    worker = await FolderWorker.start({
      kernel,
      group,
      placement,
      home,
      work,
      check,
      remaining: () => 60000,
    });
    if (!credential) {
      // Exercise actual adapter initialization without an account grant,
      // imported files, user input or a generation request.
      await worker.ask({ op: "qualify" });
      return null;
    }
    worker.relay.grant(credential, "catalog");
    const { catalog } = await worker.ask({
      op: "catalog",
      lifetime: Date.parse(credential.expiresAt) - Date.now(),
    });
    if (catalog?.runtime !== placement.runtime) throw new FolderFault("invalid");
    return catalog;
  } finally {
    await worker?.close();
    await finishInspection(kernel, group);
  }
}

async function finishInspection(kernel: LinuxFolderKernel, group: GenerationGroup) {
  if (!(await kernel.stop(group))) throw new FolderFault("busy");
  await rmdir(group.path);
}
