import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { RuntimeId } from "@ocw/contracts";
import {
  type CommandFrame,
  type FolderCapabilities,
  FolderCommand,
  type FolderExecution,
  type FolderGeneration,
  type RuntimeInfo,
  type ServerToDeviceFrame,
} from "@ocw/contracts";
import type { LocalProject } from "../config.js";
import { type AgentRuntime, type ProxyCredential, runtimeReport } from "../runtime.js";
import { bundledFolderHelper } from "./artifact.js";
import type { FolderBusy } from "./busy.js";
import { cleanupFolderGeneration } from "./cleanup.js";
import { type FolderBinding, FolderDispatch, folderFrame } from "./dispatch.js";
import { FolderExecutor, quiesceExecution } from "./executor.js";
import { watchAuthority } from "./expiry.js";
import { probeFolderIsolation, type QualifiedHost } from "./isolation.js";
import { FolderFault, type FolderHelper } from "./native.js";
import type { FolderRelay } from "./relay.js";
import { handoffFolder } from "./result.js";
import { requestFolderApi } from "./runtime.js";
import { FolderStages, fenceKey, stageFolderGeneration } from "./stage.js";
import { closeLocally, stopFolderGeneration } from "./stop.js";
import { inspectAdapter } from "./worker-client.js";

type Welcome = Extract<ServerToDeviceFrame, { type: "welcome" }>;
interface ServiceOptions {
  home: string;
  isCurrentBearer: (value: string) => boolean;
  serverUrl: string;
  connected: () => boolean;
  jwt: () => Promise<string>;
  busy: FolderBusy;
  eligible: boolean;
  retired: (id: string, local: boolean) => void;
  allowed: () => boolean;
}
function requireGrant<T>(v: T | null | undefined | false): T {
  if (!v) throw new FolderFault("denied");
  return v;
}

/** Once a daemon has handled private copies its home must never be
 * downgraded to a normal adapter host by deleting an opt-in flag. */
export async function containsPrivateService(home: string) {
  try {
    await lstat(join(home, "folder-service"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export class FolderServiceRuntime {
  private link?: FolderRelay;
  private dispatch?: FolderDispatch;
  private executors = new Map<string, FolderExecutor>();
  private watches = new Map<string, () => void>();
  detect(adapters?: ReadonlyMap<RuntimeId, AgentRuntime>): RuntimeInfo[] {
    const proof = this.proof;
    if (!proof || !this.opts.allowed()) return [];
    return proof.runtimes.flatMap((id) => {
      const adapter = adapters?.get(id);
      if (!adapter) return [];
      const info = { id, installed: true, loggedIn: false, version: proof.versions[id] ?? null };
      return [runtimeReport(adapter, info, { fullAccessOptIn: false, folder: true })];
    });
  }
  async catalog(id: RuntimeId, credential: ProxyCredential) {
    const proof = requireGrant(this.opts.allowed() && this.proof);
    return inspectAdapter(this.opts.home, proof.kernel, await proof.verify(id), credential);
  }
  executor(binding: FolderBinding, base: AgentRuntime) {
    const proof = requireGrant(this.opts.allowed() && this.proof);
    const g = binding.generation;
    const adapter = new FolderExecutor(binding, proof, this.opts.home, base, () => {
      void this.halt(g).catch(() => {});
    });
    this.executors.set(g.sessionId, adapter);
    return adapter;
  }
  private watch(binding: FolderBinding) {
    const g = binding.generation,
      id = g.sessionId;
    if (this.watches.has(id)) return;
    this.watches.set(
      id,
      watchAuthority({
        remaining: () => binding.remaining,
        refresh: async () => {
          if (!this.opts.allowed()) throw new FolderFault("denied");
          const live = this.link;
          if (!live?.current()) return false;
          const renewed = await live.request("execution/" + id + "/renew", { generation: g });
          if (!live.current()) return false;
          await binding.renew(renewed);
          return true;
        },
        notify: async () => this.executors.get(id)?.renew(),
        expired: () => {
          void this.halt(g).catch(() => {});
        },
      }),
    );
  }
  private async drain(g: FolderGeneration, local = false) {
    if (g.phase === "preparation") return true;
    const dispatch = requireGrant(this.dispatch),
      id = g.sessionId;
    this.watches.get(id)?.();
    this.watches.delete(id);
    await this.executors.get(id)?.stop(id);
    if (!(await quiesceExecution(dispatch.stages.journal, g))) return false;
    this.executors.delete(id);
    await dispatch.retire(g);
    this.opts.retired(id, local);
    return true;
  }
  async halt(g: FolderExecution) {
    const stages = requireGrant(this.dispatch).stages;
    await closeLocally(stages, g, () => this.drain(g, true));
    this.opts.busy.release(g.preparationId);
  }
  async shutdown() {
    this.disconnect();
    for (const id of [...this.watches.keys()]) {
      const binding = this.dispatch?.get(id);
      if (binding) await this.halt(binding.generation);
    }
  }
  private device?: string;
  private ready: Promise<void> = Promise.resolve();
  private constructor(
    private opts: ServiceOptions,
    private helper: FolderHelper | undefined,
    private proof?: QualifiedHost,
  ) {}
  static async create(opts: ServiceOptions) {
    const helper = await bundledFolderHelper().catch(() => null);
    const proof = helper && opts.eligible ? await probeFolderIsolation(opts.home).catch(() => null) : null;
    return new FolderServiceRuntime(opts, helper ?? undefined, proof?.ready ? proof : undefined);
  }
  capabilities(infos: readonly RuntimeInfo[], proxy: boolean): FolderCapabilities | undefined {
    const runtimes = this.proof?.runtimes.filter((r) =>
      infos.some((i) => i.id === r && i.installed && i.version === this.proof?.versions[r]),
    );
    if (!this.helper) return;
    if (!proxy || !runtimes?.length) return { recovery: 1 };
    return {
      recovery: 1,
      service: { version: 1, isolated: true, supervised: true, proxyOnly: true, runtimes },
    };
  }
  welcome(frame: Welcome) {
    this.disconnect();
    const { organizationId, deviceId: serviceDeviceId, folderLinkId: linkId } = frame;
    if (!linkId || !this.helper) return;
    const device = organizationId + "/" + serviceDeviceId;
    if (this.device && this.device !== device) return;
    this.device = device;
    if (!this.dispatch) {
      const stages = new FolderStages(this.opts.home, this.helper, { organizationId, serviceDeviceId });
      this.dispatch = new FolderDispatch(stages);
      this.ready = stages.initialize();
      void this.ready.catch(() => this.disconnect());
    }
    const current = () => this.link === connection && this.opts.connected();
    const jwt = async () => {
      if (!current()) throw new FolderFault("offline");
      const token = await this.opts.jwt();
      if (!current() || !token || !this.opts.isCurrentBearer(token)) throw new FolderFault("offline");
      return token;
    };
    const connection: FolderRelay = {
      serverUrl: this.opts.serverUrl,
      jwt,
      current,
      linkId,
      request: async (route, body) => {
        const response = await requestFolderApi(this.opts.serverUrl, await jwt(), linkId, route, body);
        if (!current()) throw new FolderFault("offline");
        return response;
      },
    };
    this.link = connection;
  }
  disconnect() {
    this.link = undefined;
  }
  async handle(id: string, raw: unknown) {
    await this.ready;
    const link = requireGrant(this.link);
    const stages = requireGrant(this.dispatch).stages;
    const cmd = FolderCommand.parse(raw);
    if (cmd.operationId !== id || !link.current() || !("generation" in cmd)) return false;
    const g = cmd.generation;
    return this.opts.busy.track(async () => {
      try {
        if (cmd.action === "stop") return await stopFolderGeneration(stages, link, cmd, () => this.drain(g));
        if (cmd.action === "handoff") return await handoffFolder(stages, link, cmd, () => this.drain(g));
        if (cmd.action === "cleanup")
          return await cleanupFolderGeneration(stages, link, cmd, () =>
            g.phase === "execution" ? quiesceExecution(stages.journal, g) : Promise.resolve(true),
          );
        if (cmd.action === "stage") {
          const proof = requireGrant(this.opts.allowed() && this.proof);
          return await stageFolderGeneration(stages, link, { ...cmd, action: "stage" }, proof);
        }
        return false;
      } finally {
        // A transport replay cannot make a retired generation busy again.
        await stages.serialize(g, async () => {
          const held = await stages.fence.read(fenceKey(g));
          if (
            held &&
            held.preparationId === g.preparationId &&
            (held.status === "active" || held.status === "closing")
          )
            this.opts.busy.hold(g.preparationId);
          else this.opts.busy.release(g.preparationId);
        });
      }
    });
  }
  get(id: string) {
    return this.dispatch?.get(id);
  }
  async authorize(cmd: CommandFrame) {
    await this.ready;
    const link = requireGrant(this.link);
    const proof = requireGrant(this.opts.allowed() && this.proof);
    if (!folderFrame(cmd) || !link.current()) throw new FolderFault("denied");
    const check = async (id: string, generation: FolderExecution) =>
      link.request("execution/" + id + "/grant", { generation });
    const binding = await requireGrant(this.dispatch).authorize(cmd, check);
    this.watch(binding);
    await proof.verify(binding.permit.runtime);
    if (!link.current()) throw new FolderFault("offline");
    await binding.assertCurrent();
    return binding;
  }
  project(binding: FolderBinding): LocalProject {
    binding.check();
    return {
      localId: "folder:" + binding.generation.preparationId,
      path: binding.root,
      name: "Private folder",
      gitRemote: null,
      defaultBranch: null,
      git: false,
      addedAt: new Date().toISOString(),
    };
  }
}
