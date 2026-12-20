import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, realpath, rename } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  type ApprovalDecision,
  FOLDER_LIMITS,
  FolderExecution,
  type PromptPayload,
  type RuntimeId,
  type SessionSettingsPatch,
  sameFolderGeneration,
} from "@ocw/contracts";
import { z } from "zod";
import type {
  AgentRuntime,
  EventSink,
  RuntimeAccount,
  RuntimeCapabilities,
  SessionSkillsDelivery,
  StartSessionOptions,
} from "../runtime.js";
import type { FolderBinding } from "./dispatch.js";
import type { QualifiedHost } from "./isolation.js";
import { stopFolderGroup } from "./linux.js";
import { FolderFault } from "./native.js";
import { loadState, privateDirectory, saveState } from "./state.js";
import { FolderWorker } from "./worker-client.js";

const ProcessRecord = z.strictObject({
  generation: FolderExecution,
  identity: z.string().regex(/^\d+\.\d+\.\d+\.\d+$/),
});
const record = (g: FolderExecution) => "process-" + g.preparationId + ".json";
function allow(ok: unknown): asserts ok {
  if (!ok) throw new FolderFault("denied");
}
/** Called after the durable fence and after draining the registration
 * critical section. No launch occurs before persisting the group identity. */
export async function quiesceExecution(journal: string, g: FolderExecution) {
  const held = await loadState(journal, record(g), ProcessRecord);
  if (!held) return true;
  if (!sameFolderGeneration(held.generation, g)) return false;
  return stopFolderGroup(g.preparationId, held.identity);
}

/** Only verified, daemon-fetched platform bundles reach the mount. The
 * worker sees a read-only directory containing this session's active bundle. */
class FolderSkills {
  private current?: string;
  constructor(
    readonly mount: string,
    private retired: string,
  ) {}
  async set(bundle: SessionSkillsDelivery | null) {
    const key = bundle && basename(bundle.dir);
    if (key) allow(/^[0-9a-f]{12}$/.test(key) && bundle && (await realpath(bundle.dir)) === bundle.dir);
    if (this.current && this.current !== key) {
      await rename(join(this.mount, this.current), join(this.retired, "revoked-" + randomUUID()));
      this.current = undefined;
    }
    if (!bundle || !key) return null;
    if (this.current !== key) {
      const temp = await privateDirectory(join(this.retired, "skills-" + randomUUID()));
      let files = 0,
        bytes = 0;
      const copy = async (from: string, to: string, depth: number) => {
        allow(depth <= 32);
        for (const entry of await readdir(from, { withFileTypes: true })) {
          allow(++files <= FOLDER_LIMITS.nodes && entry.name !== "." && entry.name !== "..");
          const src = join(from, entry.name),
            dest = join(to, entry.name);
          const st = await lstat(src);
          if (st.isDirectory()) {
            await mkdir(dest, { mode: 0o700 });
            await copy(src, dest, depth + 1);
          } else {
            bytes += st.size;
            allow(st.isFile() && st.nlink === 1 && bytes <= FOLDER_LIMITS.archive);
            await copyFile(src, dest, constants.COPYFILE_EXCL);
          }
        }
      };
      await copy(bundle.dir, temp, 0);
      await rename(temp, join(this.mount, key));
      this.current = key;
    }
    return { key, names: [...bundle.names] };
  }
}

/** One facade per generation. No adapter code is executed on the host for
 * a reserved session. The private worker receives only validated fields. */
export class FolderExecutor implements AgentRuntime {
  readonly id: RuntimeId;
  readonly capabilities: RuntimeCapabilities;
  private worker?: FolderWorker;
  private skills?: FolderSkills;
  private ref?: string;
  private pending = new Set<string>();
  private failed = false;
  constructor(
    private binding: FolderBinding,
    private proof: QualifiedHost,
    private home: string,
    base: AgentRuntime,
    private lost: () => void,
  ) {
    this.id = binding.permit.runtime;
    allow(base.id === this.id);
    this.capabilities = {
      ...base.capabilities,
      supportsResume: false,
      supportsImages: false,
      supportsAccounts: ["proxy"],
      supportsPermissionModes: base.capabilities.supportsPermissionModes.filter(
        (mode) => mode !== "fullAccess" && mode !== "auto",
      ),
    };
  }
  detect() {
    return Promise.resolve({
      id: this.id,
      installed: true,
      version: this.proof.versions[this.id] ?? null,
      loggedIn: false,
    });
  }
  private forSession(id: string) {
    this.binding.check();
    allow(!this.failed && id === this.binding.generation.sessionId && this.worker);
    return this.worker;
  }
  private fail() {
    if (this.failed) return;
    this.failed = true;
    this.lost();
  }
  private proxy(account: RuntimeAccount | null | undefined) {
    allow(
      account?.kind === "proxy" &&
        (!this.ref || this.ref === account.ref) &&
        Date.parse(account.expiresAt) > Date.now(),
    );
    this.ref = account.ref;
    return account;
  }
  start(options: StartSessionOptions, sink: EventSink) {
    const binding = this.binding,
      g = binding.generation;
    return binding
      .serialize(async () => {
        const { sessionId: id, permissionMode, model, contextWindow, effort } = options;
        allow(
          !this.worker &&
            id === g.sessionId &&
            model === binding.permit.model &&
            options.cwd === binding.root &&
            this.capabilities.supportsPermissionModes.includes(permissionMode) &&
            !options.resumeRuntimeSessionId &&
            !options.fastMode &&
            !options.browser &&
            !options.sessionTools,
        );
        const proxy = this.proxy(options.account);
        const placement = await this.proof.verify(this.id);
        const mount = await privateDirectory(join(binding.journal, "skills-" + g.preparationId));
        this.skills = new FolderSkills(mount, binding.journal);
        const skills = await this.skills.set(options.skills ?? null);
        const group = await this.proof.kernel.create(g.preparationId);
        await saveState(
          binding.journal,
          record(g),
          ProcessRecord.parse({ generation: g, identity: group.identity }),
        );
        this.worker = await FolderWorker.start({
          kernel: this.proof.kernel,
          group,
          placement,
          home: this.home,
          work: binding.root,
          skills: mount,
          check: () => binding.assertCurrent(),
          remaining: () => binding.remaining,
          lost: () => this.fail(),
          event: (event) => {
            if (event.type === "approval.requested") this.pending.add(event.approvalId);
            if (event.type === "approval.resolved") this.pending.delete(event.approvalId);
            sink(event);
          },
        });
        this.worker.relay.grant(proxy, "session");
        await this.worker.ask({
          op: "start",
          options: {
            id,
            model,
            permissionMode,
            contextWindow,
            effort,
            lifetime: Date.parse(proxy.expiresAt) - Date.now(),
            ...(skills ? { skills } : {}),
          },
        });
      })
      .catch((error) => {
        this.fail();
        throw error;
      });
  }
  private async submit(id: string, op: "prompt" | "steer", p: PromptPayload) {
    const { text, promptId, permissionMode, delivery } = p;
    allow(
      !p.files &&
        !p.images &&
        !p.browser &&
        !p.sessionTools &&
        permissionMode !== "auto" &&
        permissionMode !== "fullAccess",
    );
    await this.forSession(id).ask({ op, prompt: { text, promptId, permissionMode, delivery } });
  }
  prompt(id: string, p: PromptPayload) {
    return this.submit(id, "prompt", p);
  }
  steer(id: string, p: PromptPayload) {
    return this.submit(id, "steer", p);
  }
  async configure(id: string, settings: SessionSettingsPatch) {
    await this.forSession(id).ask({ op: "configure", settings });
  }
  async interrupt(id: string) {
    await this.forSession(id).ask({ op: "interrupt" });
  }
  async useAccount(id: string, account: RuntimeAccount | null) {
    const proxy = this.proxy(account),
      channel = this.forSession(id);
    channel.relay.grant(proxy, "session");
    await channel.ask({ op: "account", lifetime: Date.parse(proxy.expiresAt) - Date.now() });
  }
  async setSkills(id: string, bundle: SessionSkillsDelivery | null) {
    const worker = this.forSession(id);
    allow(this.skills);
    await worker.ask({ op: "skills", skills: await this.skills.set(bundle) });
  }
  async resolveOnce(id: string, approvalId: string, decision: ApprovalDecision, comment?: string) {
    if (decision === "session" || !this.pending.delete(approvalId)) return false;
    await this.forSession(id).ask({ op: "approval", answer: { approvalId, decision, comment } });
    return true;
  }
  resolveApproval(_id: string, _approvalId: string, _decision: ApprovalDecision) {
    return false;
  }
  activeTurns() {
    return this.worker ? 1 : 0;
  }
  async retireIdle() {
    return 0;
  }
  async renew() {
    if (this.worker) await this.worker.ask({ op: "renew" });
  }
  async stop(id: string) {
    allow(id === this.binding.generation.sessionId);
    this.failed = true;
    await this.worker?.close();
    this.pending.clear();
  }
  stopAll() {
    return this.stop(this.binding.generation.sessionId);
  }
}
