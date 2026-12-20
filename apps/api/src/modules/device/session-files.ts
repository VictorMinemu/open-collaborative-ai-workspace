import { randomUUID } from "node:crypto";
import {
  canonicalFileName,
  WORK_SESSION_GRAINS as G,
  Id,
  type SessionFileSelection,
  type WorkSessionEditorChallenge,
  WorkSessionEditorRequest,
  type WorkspaceViewer,
  workspaceViewerKey,
} from "@ocw/contracts";
import { devices, type TenantCtx, type TenantDb, type Tx, tenantOf } from "@ocw/db";
import {
  CheckoutGeneration,
  SESSION_FILE_LOOKUP_LIMITS as limits,
  SessionEditorClaimFrame,
  SessionFilesQueryFrame,
  SessionFilesResultFrame,
} from "@ocw/protocol";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { safeEqual, sha256Hex } from "../../lib/crypto";
import type { RedisBus } from "../../lib/redis";
import type { PermissionService } from "../organization";
import { decideWorkSessionFileAccess, resolveHostFileSelection } from "../work-session";
import {
  assertCurrentDeviceAuthority,
  isVerifiedDeviceSocket,
  lockLiveDevice,
  type SignedDeviceSocket,
  type VerifiedDeviceSocket,
} from "./auth";
import type { DeviceHub } from "./hub";
import { currentDeviceRelay, DeviceRelay, deviceRelay } from "./relay";

// Connection-specific channels carry live messages only. Redis keys contain no filenames or queries.
const inbox = (connection: string) => `ocw:session-files:request:${connection}`;
const reply = (requestId: string) => `ocw:session-files:reply:${requestId}`;
const bindingKey = (connection: string, id: string) => `ocw:session-files:live:${connection}:${id}`;
const Binding = z.strictObject({
  organizationId: Id,
  deviceId: Id,
  projectId: Id,
  sessionId: Id,
  checkoutGeneration: CheckoutGeneration,
  promptFileRefs: z.boolean(),
  sessionArtifacts: z.literal(true).optional(),
  proof: DeviceRelay,
});
type Binding = z.infer<typeof Binding>;
const Target = Binding.extend({ requesterId: Id });
export type SessionFileTarget = z.infer<typeof Target>;
const Request = z.strictObject({ target: Target, frame: SessionFilesQueryFrame });
type Request = z.infer<typeof Request>;
const Response = z.strictObject({ frame: SessionFilesResultFrame, proof: DeviceRelay });
type Result = SessionFilesResultFrame["result"];
type Pending = { request: Request; timer: NodeJS.Timeout; claimed: boolean; sent: boolean };
const MAX_PENDING = 4;
const active = (deadline: string) => Date.parse(deadline) > Date.now();
const same = (a: Binding, b: Binding) => scope(a) === scope(b) && a.proof.h === b.proof.h;
const scope = (b: Omit<Binding, "proof">) =>
  JSON.stringify([
    "session-files",
    b.organizationId,
    b.deviceId,
    b.projectId,
    b.sessionId,
    b.checkoutGeneration,
    b.promptFileRefs,
    ...(b.sessionArtifacts ? ["session.artifact.publish"] : []),
  ]);
const receipt = (r: Request, result: Result) =>
  JSON.stringify([scope(r.target), r.target.requesterId, r.frame, result]);
function matches(request: SessionFilesQueryFrame, result: SessionFilesResultFrame) {
  if (
    !active(request.deadline) ||
    result.requestId !== request.requestId ||
    result.sessionId !== request.sessionId ||
    result.checkoutGeneration !== request.checkoutGeneration ||
    request.deadline !== result.deadline
  )
    return false;
  if (!result.result.ok) return true;
  const { query } = request;
  const { files, truncated } = result.result;
  const now = Date.now();
  if (files.some((f) => Date.parse(f.expiresAt) <= now || Date.parse(f.expiresAt) > now + limits.selectionMs))
    return false;
  if (query.kind === "validate") {
    const file = files[0];
    return (
      !truncated &&
      files.length === 1 &&
      !!file &&
      file.path === query.selection.path &&
      file.identity === query.selection.identity &&
      file.expiresAt === query.selection.expiresAt
    );
  }
  const prefix = canonicalFileName(query.prefix);
  return (
    new Set(files.map((f) => f.path)).size === files.length &&
    files.every((f) => canonicalFileName(f.path).startsWith(prefix))
  );
}

/** A transient projection is a hint until the current signing identity and connection have been checked. */
export async function sessionFileTarget(
  bus: RedisBus,
  tx: Tx,
  perms: PermissionService,
  where: Pick<Binding, "deviceId" | "sessionId" | "projectId">,
): Promise<SessionFileTarget | null> {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const binding = await sessionFileBinding(bus, tx, perms, where);
  return binding ? { ...binding, requesterId: userId } : null;
}

/** The system arbiter needs a signed lease to compare. It cannot issue a lookup without a user. */
export async function sessionFileBinding(
  bus: RedisBus,
  tx: Tx,
  perms: PermissionService,
  where: Pick<Binding, "deviceId" | "sessionId" | "projectId">,
): Promise<Binding | null> {
  const { organizationId } = tenantOf(tx);
  const device = await lockLiveDevice(tx, perms, where.deviceId);
  if (!device?.connectionId) return null;
  let value: Binding;
  try {
    const raw = await bus.pub.get(bindingKey(device.connectionId, where.sessionId));
    if (!raw) return null;
    value = Binding.parse(JSON.parse(raw));
  } catch {
    return null;
  }
  if (
    value.organizationId !== organizationId ||
    value.sessionId !== where.sessionId ||
    value.deviceId !== where.deviceId ||
    value.projectId !== where.projectId ||
    value.proof.c !== device.connectionId ||
    value.proof.d !== device.deviceId ||
    !(await currentDeviceRelay(tx, perms, scope(value), value.proof))
  )
    return null;
  return value;
}

/** Same process and remote callers use the same private request and reply path. No tenant transaction
 * or ordered device callback is held while the daemon searches. */
export async function lookupSessionFiles(
  deps: { db: TenantDb; bus: RedisBus },
  perms: PermissionService,
  target: SessionFileTarget,
  query: SessionFilesQueryFrame["query"],
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Result | null> {
  const { bus, db } = deps;
  const duration = Math.min(
    options.timeoutMs ?? limits.deadlineMs,
    limits.deadlineMs,
    target.proof.e - Date.now(),
  );
  if (!Number.isFinite(duration) || duration <= 0 || options.signal?.aborted) return null;
  const requestId = randomUUID();
  const deadline = new Date(Date.now() + duration).toISOString();
  const request = Request.safeParse({
    target,
    frame: {
      type: "session.files.query",
      requestId,
      sessionId: target.sessionId,
      checkoutGeneration: target.checkoutGeneration,
      deadline,
      query,
    },
  });
  if (!request.success) return null;
  const { promise, resolve } = Promise.withResolvers<z.infer<typeof Response> | null>();
  const cancelled = Promise.withResolvers<null>();
  const cancel = () => cancelled.resolve(null);
  const within = <T>(operation: Promise<T>) => Promise.race([operation, cancelled.promise]);
  const timer = setTimeout(cancel, duration);
  const tenant = { organizationId: target.organizationId, userId: target.requesterId };
  const current = async (response?: z.infer<typeof Response>) =>
    db.withTenant(tenant, async (tx) => {
      const proof = response?.proof;
      const live = await sessionFileTarget(bus, tx, perms, target);
      return (
        !!live &&
        same(live, target) &&
        (!response ||
          (proof &&
            proof.c === target.proof.c &&
            proof.d === target.deviceId &&
            (await currentDeviceRelay(tx, perms, receipt(request.data, response.frame.result), proof))))
      );
    });
  let subscription: Promise<() => Promise<void>> | undefined;
  let sent = false;
  let completed = false;
  options.signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (!(await within(current())) || !active(deadline) || options.signal?.aborted) return null;
    subscription = bus.subscribe(reply(requestId), (raw) => {
      if (raw === "null") return cancel();
      if (raw.length > limits.maxBytes + 512 || !active(deadline)) return;
      try {
        const result = Response.safeParse(JSON.parse(raw));
        if (result.success && matches(request.data.frame, result.data.frame)) resolve(result.data);
      } catch {
        /* Discard malformed private replies. */
      }
    });
    if (!(await within(subscription)) || !active(deadline) || options.signal?.aborted) return null;
    sent = true;
    if (!(await within(bus.pub.publish(inbox(target.proof.c), JSON.stringify(request.data))))) return null;
    const result = await within(promise);
    if (
      !result ||
      options.signal?.aborted ||
      !(await within(current(result))) ||
      !active(deadline) ||
      options.signal?.aborted
    )
      return null;
    completed = true;
    return result.frame.result;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
    if (sent && !completed)
      void bus.publish(inbox(target.proof.c), JSON.stringify({ cancel: requestId })).catch(() => {});
    // A delayed subscription still has to detach, even if cancellation already released the caller.
    void subscription?.then((stop) => stop()).catch(() => {});
  }
}

/** One instance per verified socket. Stage resume observations until the handshake is fully committed. */
export class SessionFileSocket {
  private readonly bindings = new Map<string, Binding>();
  private readonly pending = new Map<string, Pending>();
  private unsubscribe?: () => Promise<void>;
  private closed = false;
  private checking = 0;

  constructor(
    private readonly bus: RedisBus,
    private readonly device: SignedDeviceSocket,
    readonly promptFileRefs: boolean,
    readonly sessionArtifacts: boolean,
    private readonly current: () => boolean,
    private readonly authorize: (action: () => void) => Promise<boolean>,
    private readonly send: (frame: SessionFilesQueryFrame) => boolean,
    private readonly changed: (ids: string[]) => void,
  ) {}

  async ready() {
    if (this.closed || !this.current()) return;
    const off = await this.bus.subscribe(inbox(this.device.binding.connectionId), (raw) => this.receive(raw));
    if (this.closed || !this.current()) return off();
    this.unsubscribe = off;
    const entries = [...this.bindings.values()];
    for (let i = 0; i < entries.length; i += 32)
      await Promise.all(entries.slice(i, i + 32).map((value) => this.expose(value)));
    if (entries.length && !this.closed) this.changed(entries.map((value) => value.sessionId));
  }

  artifactTarget(sessionId: string, requesterId: string): SessionFileTarget | null {
    const lease = this.bindings.get(sessionId);
    if (!lease?.sessionArtifacts || this.closed || !this.current() || lease.proof.e <= Date.now())
      return null;
    return { ...lease, requesterId };
  }

  async confirm(sessionId: string, projectId: string, checkoutGeneration: string) {
    if (this.closed || this.bindings.has(sessionId)) return;
    const entry = {
      organizationId: this.device.organizationId,
      deviceId: this.device.deviceId,
      sessionId,
      projectId,
      checkoutGeneration,
      promptFileRefs: this.promptFileRefs,
      ...(this.sessionArtifacts ? { sessionArtifacts: true as const } : {}),
    };
    const proof = deviceRelay(this.device, scope(entry));
    if (!proof) return;
    const value = { ...entry, proof };
    this.bindings.set(sessionId, value);
    if (this.unsubscribe) {
      await this.expose(value);
      this.changed([sessionId]);
    }
  }

  /** Synchronous final check in the socket authorization transaction. A retired lease cannot send. */
  matchesPrompt(sessionId: string, projectId: string, checkoutGeneration: string, proof: string) {
    const lease = this.bindings.get(sessionId);
    return (
      !!lease &&
      !this.closed &&
      !!this.unsubscribe &&
      this.current() &&
      lease.promptFileRefs &&
      lease.projectId === projectId &&
      lease.checkoutGeneration === checkoutGeneration &&
      lease.proof.h === proof &&
      lease.proof.e > Date.now()
    );
  }

  private async expose(value: Binding) {
    const remaining = value.proof.e - Date.now();
    if (remaining <= 0 || !this.current() || this.closed) return;
    const key = bindingKey(value.proof.c, value.sessionId);
    await this.bus.pub.set(key, JSON.stringify(value), { expiration: { type: "PX", value: remaining } });
    if (this.closed || !this.current() || this.bindings.get(value.sessionId) !== value)
      await this.bus.pub.del(key);
  }

  private receive(raw: string) {
    if (this.closed || !this.current() || raw.length > limits.maxBytes) return;
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    const stop = z.strictObject({ cancel: Id }).safeParse(data);
    if (stop.success) return this.finish(stop.data.cancel);
    const parsed = Request.safeParse(data);
    if (!parsed.success) return;
    const { target, frame } = parsed.data;
    const { requestId, sessionId, checkoutGeneration, deadline } = frame;
    const lease = this.bindings.get(sessionId);
    const wait = Date.parse(deadline) - Date.now();
    if (
      !lease ||
      !same(lease, target) ||
      checkoutGeneration !== lease.checkoutGeneration ||
      this.pending.has(requestId) ||
      wait <= 0 ||
      wait > limits.deadlineMs
    )
      return;
    if (this.pending.size >= MAX_PENDING || this.checking >= MAX_PENDING) {
      void this.bus.publish(reply(requestId), "null").catch(() => {});
      return;
    }
    const work = {
      request: parsed.data,
      timer: setTimeout(() => this.finish(requestId), wait),
      claimed: false,
      sent: false,
    };
    this.pending.set(requestId, work);
    this.checking++;
    void this.authorize(() => {
      if (this.pending.get(requestId) === work && this.current() && active(deadline))
        work.sent = this.send(frame);
    })
      .catch(() => false)
      .finally(() => {
        this.checking--;
        if (!work.sent) this.finish(requestId);
      });
  }

  /** Claim synchronously before starting a bounded independent authority check. No events or acks here. */
  result(frame: SessionFilesResultFrame) {
    const work = this.pending.get(frame.requestId);
    if (!work?.sent || work.claimed || this.closed || !this.current() || !matches(work.request.frame, frame))
      return;
    if (this.checking >= MAX_PENDING * 2) return this.finish(frame.requestId);
    work.claimed = true;
    this.checking++;
    let proof: DeviceRelay | null = null;
    void this.authorize(() => {
      if (this.pending.get(frame.requestId) === work && this.current() && active(frame.deadline))
        proof = deviceRelay(this.device, receipt(work.request, frame.result));
    })
      .catch(() => false)
      .then((allowed) => {
        this.checking--;
        if (this.pending.get(frame.requestId) === work)
          this.finish(
            frame.requestId,
            allowed && proof && this.current() && active(frame.deadline) ? { frame, proof } : undefined,
          );
      });
  }

  private finish(requestId: string, data?: z.infer<typeof Response>) {
    const item = this.pending.get(requestId);
    if (!item) return;
    clearTimeout(item.timer);
    this.pending.delete(requestId);
    void this.bus.publish(reply(requestId), JSON.stringify(data ?? null)).catch(() => {});
  }

  retire(ids: string[]) {
    const keys: string[] = [];
    const removed: string[] = [];
    for (const id of ids) {
      if (!this.bindings.delete(id)) continue;
      keys.push(bindingKey(this.device.binding.connectionId, id));
      removed.push(id);
    }
    for (const [id, pending] of this.pending)
      if (!this.bindings.has(pending.request.frame.sessionId)) this.finish(id);
    if (keys.length)
      void this.bus.pub
        .del(keys)
        .catch(() => {})
        .finally(() => this.changed(removed));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.retire([...this.bindings.keys()]);
    void this.unsubscribe?.().catch(() => {});
  }
}

/** One short-lived editor intention. This private relay never queues a command,
 * emits a receipt, or accepts a prompt-origin confirmation. */
type EditorDeps = { core: Core; hub: DeviceHub; perms: PermissionService };
const editorKey = (id: string) => `ocw:session-editor:pending:${id}`;
const editorDigest = z.string().regex(/^[a-f0-9]{64}$/);
const [availability] = WorkSessionEditorRequest.options;
const EditorClaim = SessionEditorClaimFrame.omit({ type: true });
const EditorIntent = z.strictObject({
  claim: EditorClaim,
  loginId: Id,
  workspaceHash: editorDigest,
  target: Target,
  handle: availability.shape.handle,
  expiresAt: z.int().positive(),
});
const editorWorkspace = (core: Core) => sha256Hex(new URL(core.env.OCW_PUBLIC_API_URL).origin);
const viewerDigest = (operationId: string, viewer: WorkspaceViewer) =>
  sha256Hex(JSON.stringify(["ocw.session.editor.viewer.v1", operationId, workspaceViewerKey(viewer)]));
const selectionDigest = (operationId: string, target: SessionFileTarget, file: SessionFileSelection) =>
  sha256Hex(
    JSON.stringify([
      "ocw.session.editor.file.v1",
      operationId,
      target.sessionId,
      target.checkoutGeneration,
      file.path,
      file.identity,
      file.expiresAt,
    ]),
  );

async function editorAuthorized(
  tx: Tx,
  { core, perms }: EditorDeps,
  target: SessionFileTarget,
  viewer: WorkspaceViewer,
) {
  if (viewer.organizationId !== target.organizationId || viewer.userId !== target.requesterId) return false;
  const live = await sessionFileTarget(core.bus, tx, perms, target);
  if (!live || !same(live, target) || live.requesterId !== viewer.userId) return false;
  const [device] = await tx
    .select({ owner: devices.ownerUserId, host: devices.hostKind })
    .from(devices)
    .where(eq(devices.id, target.deviceId));
  if (!device || device.owner !== viewer.userId || device.host !== "desktop") return false;
  const allowed = await decideWorkSessionFileAccess(
    tx,
    { kind: "user", userId: viewer.userId },
    G.FILES_VIEW,
    target.sessionId,
    { kind: "checkout", perms },
  );
  return (
    !!allowed &&
    allowed.projectId === target.projectId &&
    allowed.deviceId === target.deviceId &&
    (await core.identity.isSessionActive(viewer.sessionId, viewer))
  );
}

export async function issueSessionEditorIntent(
  deps: EditorDeps,
  actor: TenantCtx,
  input: WorkSessionEditorRequest,
  resolved: { target: SessionFileTarget; selection: SessionFileSelection },
  signal: AbortSignal,
): Promise<WorkSessionEditorChallenge | null> {
  const { core } = deps;
  const { target, selection } = resolved;
  if (
    !actor.userId ||
    !actor.sessionId ||
    input.checkoutGeneration !== target.checkoutGeneration ||
    signal.aborted
  )
    return null;
  const viewer = { organizationId: actor.organizationId, userId: actor.userId, sessionId: actor.sessionId };
  const { kind, operationId, editor, handle } = input;
  const expiresAt = Math.min(Date.now() + 30_000, Date.parse(selection.expiresAt), target.proof.e);
  const challengeId = randomUUID();
  const record = EditorIntent.parse({
    claim: {
      challengeId,
      operationId,
      kind,
      editor,
      sessionId: target.sessionId,
      checkoutGeneration: target.checkoutGeneration,
      viewerDigest: viewerDigest(operationId, viewer),
      selectionDigest: selectionDigest(operationId, target, selection),
    },
    loginId: viewer.sessionId,
    workspaceHash: editorWorkspace(core),
    target,
    handle,
    expiresAt,
  });
  const issued = await core.db.withTenant(actor, async (tx) => {
    const eligible = await editorAuthorized(tx, deps, target, viewer);
    const remaining = expiresAt - Date.now();
    const saved =
      eligible &&
      !signal.aborted &&
      remaining > 0 &&
      (await core.bus.pub.set(editorKey(challengeId), JSON.stringify(record), {
        condition: "NX",
        expiration: { type: "PX", value: remaining },
      })) === "OK";
    await core.audit.record(tx, {
      action: "work_session.editor_intent",
      resourceType: "work_session",
      resourceId: target.sessionId,
      deviceId: target.deviceId,
      sessionId: target.sessionId,
      result: saved ? "success" : "denied",
    });
    return saved;
  });
  return issued && !signal.aborted && expiresAt > Date.now() ? { challengeId, operationId, expiresAt } : null;
}

const CONSUME_EDITOR =
  "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) end return 0";

/** The caller must dispatch off the ordered frame reader, then reply under fresh
 * authority on the original socket only. A match here is never itself a launch. */
export async function consumeSessionEditorIntent(
  deps: EditorDeps,
  device: VerifiedDeviceSocket,
  value: unknown,
): Promise<boolean> {
  if (!isVerifiedDeviceSocket(device)) return false;
  const parsed = EditorClaim.safeParse(value);
  if (!parsed.success) return false;
  const claim = parsed.data;
  const { core } = deps;
  const key = editorKey(claim.challengeId);
  try {
    const raw = await core.bus.pub.get(key);
    if (!raw || raw.length > 8192) return false;
    const {
      claim: expected,
      target,
      loginId,
      workspaceHash,
      expiresAt,
      handle,
    } = EditorIntent.parse(JSON.parse(raw));
    const actor = { organizationId: device.organizationId, userId: device.ownerUserId, sessionId: loginId };
    if (
      !safeEqual(JSON.stringify(claim), JSON.stringify(expected)) ||
      target.deviceId !== device.deviceId ||
      target.organizationId !== device.organizationId ||
      target.requesterId !== device.ownerUserId ||
      !device.binding ||
      target.proof.g !== device.binding.generation ||
      target.proof.c !== device.binding.connectionId ||
      target.sessionId !== claim.sessionId ||
      target.checkoutGeneration !== claim.checkoutGeneration ||
      workspaceHash !== editorWorkspace(core) ||
      claim.viewerDigest !== viewerDigest(claim.operationId, actor) ||
      expiresAt <= Date.now()
    )
      return false;
    await core.db.withTenant(actor, (tx) => assertCurrentDeviceAuthority(tx, device));
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) return false;
    // Never wait for a file over the link with a database transaction or a session lock held.
    const resolved = (await core.identity.isSessionActive(loginId, actor))
      ? await resolveHostFileSelection(
          deps,
          actor,
          claim.sessionId,
          { handle, checkoutGeneration: claim.checkoutGeneration },
          { signal: AbortSignal.timeout(remaining) },
        )
      : null;
    return await core.db.withTenant(actor, async (tx) => {
      await assertCurrentDeviceAuthority(tx, device);
      const valid =
        !!resolved &&
        same(resolved.target, target) &&
        selectionDigest(claim.operationId, target, resolved.selection) === claim.selectionDigest &&
        (await editorAuthorized(tx, deps, target, actor));
      // Spend a matching claim even when the file or the person's authority changed during the wait.
      const consumed = await core.bus.pub.eval(CONSUME_EDITOR, { keys: [key], arguments: [raw] });
      const accepted = valid && consumed === 1 && expiresAt > Date.now();
      await core.audit.record(tx, {
        action: "work_session.editor_claim",
        actorKind: "device",
        actorId: device.deviceId,
        userId: device.ownerUserId,
        deviceId: device.deviceId,
        sessionId: target.sessionId,
        resourceType: "work_session",
        resourceId: target.sessionId,
        result: accepted ? "success" : "denied",
      });
      await assertCurrentDeviceAuthority(tx, device);
      return accepted && expiresAt > Date.now();
    });
  } catch {
    return false;
  }
}
