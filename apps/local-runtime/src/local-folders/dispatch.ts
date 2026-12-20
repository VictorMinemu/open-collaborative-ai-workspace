import { performance } from "node:perf_hooks";
import {
  ApprovalResolvePayload,
  type CommandFrame,
  FOLDER_LIMITS,
  FolderExecution,
  FolderExecutionPermit,
  Id,
  IsoDateTime,
  POOL_PROVIDER_OF_RUNTIME,
  PromptPayload,
  SessionConfigurePayload,
  SessionStartPayload,
  sameFolderGeneration,
} from "@ocw/contracts";
import { z } from "zod";
import { FolderFault } from "./native.js";
import { type FolderStages, fenceKey } from "./stage.js";
import type { FolderLock } from "./writer.js";

const Envelope = z.object({ folderGeneration: FolderExecution, folderDeadline: IsoDateTime });
function requireCurrent(value: unknown): asserts value {
  if (!value) throw new FolderFault("stale");
}
export function folderFrame(cmd: CommandFrame) {
  const p = cmd.payload;
  return (
    !!cmd.folderExecution ||
    (!!p &&
      typeof p === "object" &&
      ("folderGeneration" in p ||
        "folderDeadline" in p ||
        ("projectLocalId" in p &&
          typeof p.projectLocalId === "string" &&
          p.projectLocalId.startsWith("folder:"))))
  );
}
type Check = (id: string, generation: FolderExecution) => Promise<unknown>;
/** Strictly separate the temporary lock, the in-memory authority and the
 * durable fence. An expired authority cannot be re-opened by a late refresh. */
export class FolderBinding {
  readonly generation: FolderExecution;
  private until: number;
  private monotonic: number;
  private retired = false;
  constructor(
    private stages: FolderStages,
    private lock: FolderLock,
    readonly root: string,
    readonly permit: FolderExecutionPermit,
  ) {
    this.generation = permit.generation;
    this.until = Date.parse(permit.deadline);
    this.monotonic = performance.now() + Math.min(FOLDER_LIMITS.executionMs, this.until - Date.now());
  }
  get remaining() {
    return Math.max(0, Math.min(this.until - Date.now(), this.monotonic - performance.now()));
  }
  check() {
    this.lock.assertHeld();
    requireCurrent(!this.retired && this.remaining > 0);
  }
  async assertCurrent() {
    this.check();
    const state = await this.stages.fence.assertActive(fenceKey(this.generation));
    requireCurrent(state.sessionId === this.generation.sessionId && state.deadline === this.until);
    this.check();
  }
  async renew(raw: unknown) {
    const next = FolderExecutionPermit.parse(raw);
    requireCurrent(
      sameFolderGeneration(next.generation, this.generation) &&
        next.runtime === this.permit.runtime &&
        next.model === this.permit.model,
    );
    const deadline = Date.parse(next.deadline);
    this.check();
    if (deadline <= this.until) return this.assertCurrent();
    await this.stages.fence.renew(fenceKey(this.generation), deadline);
    this.check();
    this.until = deadline;
    this.monotonic = performance.now() + Math.min(FOLDER_LIMITS.executionMs, deadline - Date.now());
  }
  get journal() {
    return this.stages.journal;
  }
  serialize<T>(work: () => Promise<T>) {
    return this.stages.serialize(this.generation, async () => {
      await this.assertCurrent();
      return work();
    });
  }
  async release() {
    if (this.retired) return;
    this.retired = true;
    await this.lock.release();
  }
}

function validate(cmd: CommandFrame, permit: FolderExecutionPermit) {
  const p = cmd.payload as Record<string, unknown>;
  requireCurrent(
    !(
      "browser" in p ||
      "sessionTools" in p ||
      "files" in p ||
      "images" in p ||
      "imageAttachmentIds" in p ||
      "apiKey" in p
    ),
  );
  const proxy = cmd.kind === "session.start" || (cmd.kind === "prompt" && p.delivery !== "steer");
  if (proxy) {
    const start = cmd.kind === "session.start";
    const account = start ? SessionStartPayload.parse(p).account : PromptPayload.parse(p).account;
    requireCurrent(
      account?.kind === "proxy" &&
        account.provider === POOL_PROVIDER_OF_RUNTIME[permit.runtime] &&
        Date.parse(account.expiresAt) > Date.now(),
    );
  } else requireCurrent(!("account" in p));
  switch (cmd.kind) {
    case "session.start": {
      const parsed = SessionStartPayload.parse(p);
      requireCurrent(
        parsed.runtime === permit.runtime &&
          parsed.model === permit.model &&
          parsed.projectLocalId === `folder:${permit.generation.preparationId}` &&
          !parsed.worktree &&
          !parsed.resumeRuntimeSessionId &&
          parsed.permissionMode !== "fullAccess" &&
          parsed.permissionMode !== "auto",
      );
      break;
    }
    case "prompt":
      requireCurrent(!["fullAccess", "auto"].includes(PromptPayload.parse(p).permissionMode ?? "default"));
      break;
    case "session.configure": {
      const patch = SessionConfigurePayload.parse(p).settings;
      requireCurrent(
        patch.permissionMode !== "fullAccess" &&
          patch.permissionMode !== "auto" &&
          (!patch.model || patch.model === permit.model),
      );
      break;
    }
    case "interrupt":
      break;
    case "approval.resolve":
      requireCurrent(ApprovalResolvePayload.parse(p).decision !== "session");
      break;
    default:
      throw new FolderFault("denied");
  }
}

/** Invoked inside inSessionOrder. The independent server query looks up the
 * addressed row using the live device link and command id. A previous start
 * persisted on disk must first be reconciled, never used for a cold launch. */
export class FolderDispatch {
  private readonly sessions = new Map<string, FolderBinding>();
  constructor(readonly stages: FolderStages) {}
  get(id: string) {
    return this.sessions.get(id);
  }
  async authorize(cmd: CommandFrame, check: Check) {
    const { folderGeneration: g, folderDeadline } = Envelope.parse(cmd.payload);
    const deadline = Date.parse(folderDeadline);
    requireCurrent(
      g.sessionId === cmd.sessionId &&
        (!cmd.folderExecution || sameFolderGeneration(cmd.folderExecution, g)) &&
        deadline > Date.now() &&
        deadline <= Date.now() + FOLDER_LIMITS.executionMs,
    );
    const permit = FolderExecutionPermit.parse(await check(Id.parse(cmd.id), g));
    requireCurrent(sameFolderGeneration(g, permit.generation) && Date.parse(permit.deadline) >= deadline);
    validate(cmd, permit);
    return this.stages.serialize(g, async () => {
      const record = await this.stages.examine(g);
      requireCurrent(
        record?.status === "staged" &&
          record.grant.runtime === permit.runtime &&
          record.grant.model === permit.model,
      );
      const active = this.get(cmd.sessionId);
      if (active) {
        requireCurrent(sameFolderGeneration(active.generation, g));
        await active.assertCurrent();
        return active;
      }
      requireCurrent(cmd.kind === "session.start");
      const { volume, root } = await this.stages.reopen(record);
      const lock = await volume.lock();
      try {
        await this.stages.fence.bind(fenceKey(g), g.sessionId, Date.parse(permit.deadline));
        const admitted = new FolderBinding(this.stages, lock, root, permit);
        await admitted.assertCurrent();
        this.sessions.set(cmd.sessionId, admitted);
        return admitted;
      } catch (e) {
        await lock.release();
        throw e;
      }
    });
  }
  async retire(g: FolderExecution) {
    const binding = this.sessions.get(g.sessionId);
    if (!binding) return;
    requireCurrent(sameFolderGeneration(g, binding.generation));
    await binding.release();
    this.sessions.delete(g.sessionId);
  }
}
