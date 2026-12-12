import {
  type AccountLoginFrame,
  type AccountPoolPreview,
  AccountSourcesFrame,
  type AccountsSyncFrame,
  type AccountUsageFrame,
  type AckFrame,
  type BrowserEventFrame,
  type BrowserFocusFrame,
  BrowserServerFrame,
  type BrowserSignInLoadFrame,
  type CapabilitiesFrame,
  type CommandKind,
  DEVICE_LINK_MAX_COMMAND_FRAME_BYTES,
  type DiffResultFrame,
  DiffResultFrame as DiffResultFrameSchema,
  type EventFrame,
  EventTypes,
  type HelloFrame,
  type ModelProxyCredential,
  type ProjectCreateResultFrame,
  RUNTIME_COMPATIBILITY_MANIFEST,
  type RuntimeCompatibilityManifest,
  type RuntimeId,
  type RuntimeMaintenanceFrame,
  type RuntimeUpdateRunFrame,
  type RuntimeUpdatesLevel,
  type ServerToDeviceFrame,
  type SessionAccountLimitedFrame,
  type SessionRenameFrame,
  SessionRenameResultFrame,
  type SessionSettleFrame,
  SessionSettleResultFrame,
  type SessionSkillsAppliedFrame,
  stripImageData,
  type TitleResultFrame,
} from "@ocw/contracts";
import { deviceCommands, devices, type TenantDb, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { WebSocket } from "ws";
import type { RedisBus } from "../../lib/redis";
import type { AuditService } from "../audit";
import type { RealtimeService } from "../realtime";
import {
  type MaintenanceDeps,
  onRuntimeMaintenance,
  onRuntimeUpdateAck,
  onRuntimeUpdateRun,
} from "./maintenance";

/** The authenticated device behind a Device Link socket (from the bearer token lookup). */
export interface DeviceRef {
  deviceId: string;
  organizationId: string;
  ownerUserId: string;
}

export type DeviceCommandRow = typeof deviceCommands.$inferSelect;

/**
 * Implemented by the work-session module (registered with `hub.setSessionHandler`). Called sequentially per
 * device socket, in frame order.
 */
export interface DeviceSessionHandler {
  /** A device said hello: reconcile its sessions with `hello.sessions` (the ones alive on the device). */
  onHello(device: DeviceRef, hello: HelloFrame): Promise<void>;
  /** The device stayed disconnected past the grace period. */
  onOffline(device: DeviceRef): Promise<void>;
  onEvent(device: DeviceRef, frame: EventFrame): Promise<void>;
  /**
   * 07.18 (D-07, D-08, PD-05): the device's runtime says a session's account reached its limit (or its sign-in failed),
   * before the turn's `prompt.completed`. The handler decides whether the frame may act at all (the session is this
   * device's and uses that account) and re-runs the turn on the next account.
   */
  onAccountLimited?(device: DeviceRef, frame: SessionAccountLimitedFrame): Promise<void>;
  /**
   * 07.27-31 (D-37, D-47): the device applied (or could not load) a session's skills bundle. The handler acts only for
   * a session of this very device and the bundle that session currently plans; anything else is ignored.
   */
  onSkillsApplied?(device: DeviceRef, frame: SessionSkillsAppliedFrame): Promise<void>;
  /**
   * A command's outcome: the device's ack (`origin: "device"`), or the hub failing it before it was sent
   * (`origin: "hub"`, 06.1: `error` is then the reason, e.g. `image_unavailable`; never device-supplied text).
   */
  onCommandResult(
    device: DeviceRef,
    command: DeviceCommandRow,
    ok: boolean,
    error: string | null,
    origin?: "device" | "hub",
  ): Promise<void>;
  /** A `diff.result` for a session's `diff.request` (also relayed to any waiting requester). */
  onDiffResult(device: DeviceRef, workSessionId: string, frame: DiffResultFrame): Promise<void>;
  /** A `title.result` answering this device's own `session.title` command (`command`), before its ack (P-15). */
  onTitleResult(device: DeviceRef, command: DeviceCommandRow, frame: TitleResultFrame): Promise<void>;
  /**
   * Who may use the device, or what it allows, changed (ADR-0012): re-check its live sessions — downgrade them
   * (`session.configure`) or stop the ones whose creator lost access. Called after a device opt-out and by the
   * grant routes (Plan 05).
   */
  onAccessChanged(
    device: { deviceId: string; organizationId: string },
    reason: "policy" | "access_changed" | "device_opt_out",
  ): Promise<void>;
  /**
   * 06.1 (P-03), step 1 of a flush, INSIDE its transaction: database work only (e.g. which stored part of each image
   * a prompt sends). Returns a plan for `hydrateCommand`, or undefined when the stored payload is sent as is.
   */
  prepareCommand?(tx: Tx, device: DeviceRef, command: DeviceCommandRow): Promise<unknown>;
  /**
   * 06.1 (P-03), step 2, AFTER the transaction committed (object storage reads and image work never hold a database
   * transaction): the payload actually sent. Never written back. Throw `CommandUndeliverableError` to fail the
   * command visibly instead of sending it.
   */
  hydrateCommand?(
    device: DeviceRef,
    command: DeviceCommandRow,
    plan: unknown,
  ): Promise<Record<string, unknown>>;
}

/**
 * 07.18 (D-02, D-09, PD-09, PD-10): the device's account frames, registered with `hub.setAccountHandler` by the
 * account-pool module. Every method is optional: a frame without its method is ignored. Called sequentially per device
 * socket, in frame order, with the device the link authenticated (never an organization the frame names).
 */
export interface DeviceAccountHandler {
  /** The device's Codex slots (latest wins). */
  onAccountsSync?(device: DeviceRef, frame: AccountsSyncFrame): Promise<void>;
  /** A usage reading for one pool account or slot. */
  onAccountUsage?(device: DeviceRef, frame: AccountUsageFrame): Promise<void>;
  /** Progress of an `account.login` command (device code, then completed or failed). */
  onAccountLogin?(device: DeviceRef, frame: AccountLoginFrame): Promise<void>;
  /** The outcome of an `account.login` or `account.logout` command (the device's ack). */
  onAccountCommandResult?(
    device: DeviceRef,
    command: DeviceCommandRow,
    ok: boolean,
    error: string | null,
  ): Promise<void>;
}

/**
 * 07.22 (D-07, D-21): the device's project creation frames, registered with `hub.setProjectHandler` by the work-session
 * module. Every method is optional: a frame without its method is ignored. Called sequentially per device socket, in
 * frame order, with the device the link authenticated (never an organization the frame names), so a device's
 * `project.create.result` is always handled before the ack that follows it.
 */
export interface DeviceProjectHandler {
  /** The folder a `project.create` command created; the handler accepts it only for a pending creation of `device`. */
  onProjectCreateResult?(device: DeviceRef, frame: ProjectCreateResultFrame): Promise<void>;
  /**
   * The outcome of a `project.create` command: the device's ack (`origin: "device"`), or the hub failing it before it
   * was sent (`origin: "hub"`: `error` is then the hub's reason, e.g. `frame_too_large`; never device text).
   */
  onProjectCommandResult?(
    device: DeviceRef,
    command: DeviceCommandRow,
    ok: boolean,
    error: string | null,
    origin: "device" | "hub",
  ): Promise<void>;
}

/**
 * 07.13 (D-14, D-15, D-20, D-24, PD-12, PD-16, PD-25): the device's Work Zone browser frames, registered with
 * `hub.setBrowserHandler` by the work-browser module. Every method is optional: a frame without its method is ignored.
 * Called with the device the link authenticated (never an organization the frame names).
 *
 * - `onBrowserEvent`, `onFocus` and `onSignInLoad` run on the link's JSON chain, in frame order.
 * - `onBinary` (a live JPEG frame) runs OFF that chain: it is called as the bytes arrive and never awaited, so a stream
 *   of frames never delays an `ack` (research Pattern 6). It must not throw synchronously for long work; a rejected
 *   promise is logged by its error name only. Never log the bytes.
 * - `onSignInLoad`'s `reply` sends on the socket the request came on only (P7), never through Redis, and says whether
 *   it was sent (MD-01: a reply on a socket that closed meanwhile is not, and the handler undoes what it recorded).
 * - `onHello` (MD-01) runs once the device's link is registered, after the session handler's: the device's pages are
 *   reconciled with what its hello says it holds.
 */
export interface DeviceBrowserHandler {
  onBrowserEvent?(device: DeviceRef, frame: BrowserEventFrame): Promise<void>;
  onBinary?(device: DeviceRef, bytes: Buffer): void | Promise<void>;
  onFocus?(device: DeviceRef, frame: BrowserFocusFrame): Promise<void>;
  onSignInLoad?(
    device: DeviceRef,
    frame: BrowserSignInLoadFrame,
    reply: (frame: BrowserServerFrame) => SendResult,
  ): Promise<void>;
  onHello?(device: DeviceRef, hello: HelloFrame): Promise<void>;
}

/**
 * 07.13.1.1 (D-07, D-14, PD-09): the session tools' request frames (`ocw_session`), registered with
 * `hub.setSessionToolHandler` by the work-session module. Every method is optional: a frame without its method is
 * ignored. Called sequentially per device socket, in frame order, with the device the link authenticated (never an
 * organization the frame names). `reply` sends on the socket the request came on only, never through Redis or the
 * command queue, and says whether it was sent.
 */
export interface DeviceSessionToolHandler {
  onSessionRename?(
    device: DeviceRef,
    frame: SessionRenameFrame,
    reply: (frame: SessionRenameResultFrame) => SendResult,
    /** When the link received the frame (`Date.now()`), before it waited behind earlier frames (IN-03). */
    receivedAt?: number,
  ): Promise<void>;
  /**
   * 07.13.1.1.2 (D-06): the agent's `ocw_session` › `settle`; answered with `session.settle.result` through `reply`, on
   * the requesting socket only. Same contract as `onSessionRename`.
   */
  onSessionSettle?(
    device: DeviceRef,
    frame: SessionSettleFrame,
    reply: (frame: SessionSettleResultFrame) => SendResult,
    /** When the link received the frame (`Date.now()`), before it waited behind earlier frames (IN-03). */
    receivedAt?: number,
  ): Promise<void>;
}

/**
 * A command that cannot be delivered (06.1): marked `failed` with `reason` as its error and reported to
 * `onCommandResult(…, false, reason)`; the link stays up. The message must never carry payload data.
 */
export class CommandUndeliverableError extends Error {
  constructor(
    readonly reason: string,
    message = reason,
  ) {
    super(message);
  }
}

export interface EnqueueCommand {
  /** Pre-generated id (e.g. to subscribe to a diff result before the command is delivered). */
  id?: string;
  deviceId: string;
  workSessionId: string | null;
  kind: CommandKind;
  payload: Record<string, unknown>;
}

interface LocalLink {
  device: DeviceRef;
  socket: WebSocket;
  /** Serializes command delivery for this device. */
  sending: Promise<void>;
  stopListening: () => Promise<void>;
  /** 07.13 (PD-20): the device's hello carried `browser`; only then may a browser frame be sent on this link. */
  browser: boolean;
  /** 07.18.1 (D-02): the device's hello carried `modelProxy`; only then may a proxy account go to this device. */
  modelProxy: boolean;
}

const deviceChannel = (deviceId: string) => `ocw:device:${deviceId}`;
const diffChannel = (requestId: string) => `ocw:diff:${requestId}`;
/** 07.17.1.1 (PD-18): where the ack of a bot file transfer's command is published (the transfer id is the command id). */
/** The Redis channel a file command's ack is published on (exported for tests). */
export const fileAckChannel = (transferId: string) => `ocw:file:${transferId}`;
const fileChannel = fileAckChannel;
/** The two command kinds of a bot's file move: their ack goes to the waiting route, never to the session handler. */
const FILE_COMMAND_KINDS: ReadonlySet<string> = new Set<CommandKind>([
  "session.file.write",
  "session.file.read",
]);
const isFileCommand = (row: Pick<DeviceCommandRow, "kind">) => FILE_COMMAND_KINDS.has(row.kind);
/** 07.18: the device-level account commands: their ack goes to the account handler, never to the session handler. */
const ACCOUNT_COMMAND_KINDS: ReadonlySet<string> = new Set<CommandKind>(["account.login", "account.logout"]);
const isAccountCommand = (row: Pick<DeviceCommandRow, "kind">) => ACCOUNT_COMMAND_KINDS.has(row.kind);
/** 07.22: the device-level project commands: their ack goes to the project handler, never to the session handler. */
const PROJECT_COMMAND_KINDS: ReadonlySet<string> = new Set<CommandKind>(["project.create"]);
const isProjectCommand = (row: Pick<DeviceCommandRow, "kind">) => PROJECT_COMMAND_KINDS.has(row.kind);

/** The outcome of a file command as the waiting route reads it: the device's ack, or the hub's failure reason. */
export interface FileCommandAck {
  ok: boolean;
  error: string | null;
}

/** A live subscription to one file command's ack (`DeviceHub.subscribeFileAck`, review WR-02). */
export interface FileAckWaiter {
  /** The ack, null on timeout or abort; releases the subscription. */
  wait(timeoutMs: number): Promise<FileCommandAck | null>;
  /** Drop the subscription without waiting (idempotent). */
  release(): Promise<void>;
}

/**
 * `config` (07.11, PD-03): re-send `runtime.config` to the device (the org's runtime updates level changed).
 * `browser` (07.13, PD-12): forward one ephemeral browser frame to the device's socket (`sendBrowserFrame`).
 * `sources` (07.18.1, D-12): re-send `account.sources` to a proxy device (its organization's pool changed).
 */
type ControlMessage =
  | { op: "flush" }
  | { op: "close"; code: number; reason: string }
  | { op: "config" }
  | { op: "browser"; frame: BrowserServerFrame }
  | { op: "sources" };

/**
 * What `sendBrowserFrame` did: sent on this instance's link (or refused there: `closed`, `too_large`, `unsupported`
 * for a device whose hello carried no `browser`), or `published` for the instance that holds the link (which applies
 * the same checks; a device connected nowhere drops it).
 */
export type BrowserSendResult = SendResult | "published" | "unsupported";

/** Reads the organization's runtime updates level inside its tenant transaction (07.11, D-02). */
export type RuntimePolicySource = (tx: Tx) => Promise<RuntimeUpdatesLevel>;

/**
 * 07.18.1 (D-12): where each runtime of each listed device gets its account, computed in the caller's tenant
 * transaction by the account-pool module's one rule (`previewAccountSourcesForDevices`). A device of another
 * organization (RLS) or an unknown id is absent from the map.
 */
export type AccountSourcesProvider = (
  tx: Tx,
  deviceIds: readonly string[],
  now: Date,
) => Promise<Map<string, AccountPoolPreview>>;

/** 07.18.1: how often every local proxy link gets a fresh `account.sources` (and catalog credential): 30 minutes. */
export const ACCOUNT_SOURCES_REFRESH_MS = 30 * 60_000;

/** Signs the device-scoped catalog credential of `account.sources` (the identity service, ADR-0057 D-04). */
export interface CatalogCredentialSigner {
  signModelProxyToken(input: {
    use: "catalog";
    subject: string;
    deviceId: string;
    organizationId: string;
    runtime: RuntimeId;
  }): Promise<ModelProxyCredential>;
}

export interface DeviceHubOptions {
  db: TenantDb;
  bus: RedisBus;
  realtime: RealtimeService;
  /** Audit rows of the device's own reports (07.11 runtime maintenance, PD-06), written in their transaction. */
  audit: AuditService;
  log: FastifyBaseLogger;
  /** How long a device may stay disconnected before it is marked offline (default 10 s). */
  offlineGraceMs?: number;
  /**
   * The largest frame sent to a device (default DEVICE_LINK_MAX_COMMAND_FRAME_BYTES, the daemon's `maxPayload`).
   * Tests only lower it; it is never read from the environment.
   */
  maxFrameBytes?: number;
  /**
   * The compatibility manifest the Control Plane decides with (default RUNTIME_COMPATIBILITY_MANIFEST, the bundled
   * copy). Tests only; it is never read from the environment (07.11 PD-12).
   */
  runtimeManifest?: RuntimeCompatibilityManifest;
  /**
   * 07.17.1 (PD-15): the one dist store of the device module (`RuntimeDistStore`), the only reader of the build this
   * workspace serves. Absent → `servedRuntime()` is null.
   */
  runtimeDist?: { served(): Promise<{ version: string; build: string } | null> };
  /** 07.18.1 (D-04): signs the catalog credential of `account.sources`; absent → the frame carries `catalog: null`. */
  proxyTokens?: CatalogCredentialSigner;
  /** How often `account.sources` is re-sent to every local proxy link (default ACCOUNT_SOURCES_REFRESH_MS). Tests only. */
  accountSourcesRefreshMs?: number;
}

/**
 * 06.1 (P-01, Pitfall 2): whether a serialized frame fits `limit` UTF-8 bytes. A frame above the daemon's
 * `maxPayload` closes the link (1009) and redelivery would loop, so the hub never sends one.
 */
export function frameFits(serialized: string, limit: number): boolean {
  // A UTF-16 code unit is 1 to 3 UTF-8 bytes: decide without measuring when the length alone settles it.
  if (serialized.length > limit) return false;
  if (serialized.length * 3 <= limit) return true;
  return Buffer.byteLength(serialized, "utf8") <= limit;
}

/** What sending one frame on a local socket did. */
export type SendResult = "sent" | "closed" | "too_large";

/** 07.17.1 PD-27: why `supersedeCommands` closed a command (a restarted daemon never got to run it). */
export const COMMAND_SUPERSEDED_RESTART = "superseded: the device restarted";

/**
 * Device Link hub: owns the live device sockets of this API instance, the persistent command queue
 * (at-least-once, redelivered in order on reconnect) and presence (online/offline with a grace period).
 * Cross-instance delivery goes through Redis: enqueue → after commit publish `flush` on the device channel →
 * whichever instance holds the socket sends the pending commands.
 */
export class DeviceHub {
  private readonly links = new Map<string, LocalLink>();
  private readonly offlineTimers = new Map<string, NodeJS.Timeout>();
  private handler: DeviceSessionHandler | null = null;
  private accounts: DeviceAccountHandler | null = null;
  private browsers: DeviceBrowserHandler | null = null;
  private sessionTools: DeviceSessionToolHandler | null = null;
  private projects: DeviceProjectHandler | null = null;
  readonly offlineGraceMs: number;
  private readonly maxFrameBytes: number;
  /** What session start and the device DTO decide compatibility with (07.11 D-04, PD-12, PD-13). */
  readonly runtimeManifest: RuntimeCompatibilityManifest;
  private policySource: RuntimePolicySource | null = null;
  private sourcesProvider: AccountSourcesProvider | null = null;
  private readonly maintenance: MaintenanceDeps;
  private readonly sourcesTimer: NodeJS.Timeout;

  constructor(private readonly opts: DeviceHubOptions) {
    this.offlineGraceMs = opts.offlineGraceMs ?? 10_000;
    this.maxFrameBytes = opts.maxFrameBytes ?? DEVICE_LINK_MAX_COMMAND_FRAME_BYTES;
    this.runtimeManifest = opts.runtimeManifest ?? RUNTIME_COMPATIBILITY_MANIFEST;
    this.maintenance = {
      audit: opts.audit,
      realtime: opts.realtime,
      runtimePolicy: (tx) => this.runtimePolicy(tx),
    };
    // 07.18.1: the catalog credential lasts 12 h; a proxy device always holds a fresh one and the current answer.
    this.sourcesTimer = setInterval(() => {
      for (const link of this.links.values()) void this.sendAccountSources(link);
    }, opts.accountSourcesRefreshMs ?? ACCOUNT_SOURCES_REFRESH_MS);
    this.sourcesTimer.unref();
  }

  /**
   * 07.17.1 (PD-05, PD-15): the build this workspace serves now (`{ version, build }`, build = 12 hex), read from the
   * device module's one dist store; null when no verified bundle is served or no store was given.
   */
  async servedRuntime(): Promise<{ version: string; build: string } | null> {
    return (await this.opts.runtimeDist?.served()) ?? null;
  }

  setSessionHandler(handler: DeviceSessionHandler): void {
    this.handler = handler;
  }

  /** 07.18: where the device's account frames and the acks of its `account.*` commands go (the account-pool module). */
  setAccountHandler(handler: DeviceAccountHandler): void {
    this.accounts = handler;
  }

  get accountHandler(): DeviceAccountHandler | null {
    return this.accounts;
  }

  /** 07.13: where the device's Work Zone browser frames go (the work-browser module). */
  setBrowserHandler(handler: DeviceBrowserHandler): void {
    this.browsers = handler;
  }

  get browserHandler(): DeviceBrowserHandler | null {
    return this.browsers;
  }

  /** 07.13.1.1: where the device's session tool requests go (`session.rename`, `session.settle`: the work-session module). */
  setSessionToolHandler(handler: DeviceSessionToolHandler): void {
    this.sessionTools = handler;
  }

  get sessionToolHandler(): DeviceSessionToolHandler | null {
    return this.sessionTools;
  }

  /** 07.22: where the device's project creation frames and the acks of its `project.create` commands go. */
  setProjectHandler(handler: DeviceProjectHandler): void {
    this.projects = handler;
  }

  get projectHandler(): DeviceProjectHandler | null {
    return this.projects;
  }

  /**
   * 07.11 (D-02): where the organization's runtime updates level comes from. The work-session module registers its
   * Work Zone policy here, so the device module never imports its internals.
   */
  setRuntimePolicySource(source: RuntimePolicySource): void {
    this.policySource = source;
  }

  /**
   * 07.18.1 (D-12): the account-pool module's preview of what serves each runtime of a device (late binding like
   * `setAccountHandler`, so the device module never imports the account-pool module).
   */
  setAccountSourcesProvider(provider: AccountSourcesProvider): void {
    this.sourcesProvider = provider;
  }

  /** The preview of every listed device, read in `tx` (its tenant); null until the account-pool module registered. */
  async accountSourcesFor(
    tx: Tx,
    deviceIds: readonly string[],
    now = new Date(),
  ): Promise<Map<string, AccountPoolPreview> | null> {
    return this.sourcesProvider ? this.sourcesProvider(tx, deviceIds, now) : null;
  }

  /** The organization's runtime updates level, read in `tx` (its tenant); `automatic` (the default) until registered. */
  async runtimePolicy(tx: Tx): Promise<RuntimeUpdatesLevel> {
    return this.policySource ? this.policySource(tx) : "automatic";
  }

  get sessionHandler(): DeviceSessionHandler | null {
    return this.handler;
  }

  /** Persist a command in the caller's transaction; it is delivered after COMMIT. Returns its id. */
  async enqueue(tx: Tx, cmd: EnqueueCommand): Promise<string> {
    const ctx = tenantOf(tx);
    const [row] = await tx
      .insert(deviceCommands)
      .values({
        ...(cmd.id ? { id: cmd.id } : {}),
        organizationId: ctx.organizationId,
        deviceId: cmd.deviceId,
        workSessionId: cmd.workSessionId,
        kind: cmd.kind,
        payload: cmd.payload,
      })
      .returning({ id: deviceCommands.id });
    ctx.afterCommit(() => this.requestFlush(cmd.deviceId));
    return row!.id;
  }

  /**
   * 07.17.1 PD-27: close commands of this device the daemon never acked, in the caller's transaction, so they are never
   * redelivered: `failed` with `COMMAND_SUPERSEDED_RESTART`, and no `onCommandResult` (the caller already decided what
   * replaces them, e.g. a prompt re-queued after a daemon restart). Acked or already closed commands are left alone.
   * Returns the ids it closed. `reason` is the stored error (07.22-12: an expired project creation names its own).
   */
  async supersedeCommands(
    tx: Tx,
    deviceId: string,
    commandIds: readonly string[],
    reason: string = COMMAND_SUPERSEDED_RESTART,
  ): Promise<string[]> {
    if (commandIds.length === 0) return [];
    const rows = await tx
      .update(deviceCommands)
      .set({ status: "failed", error: reason, ackedAt: sql`now()` })
      .where(
        and(
          eq(deviceCommands.deviceId, deviceId),
          inArray(deviceCommands.id, [...commandIds]),
          inArray(deviceCommands.status, ["pending", "sent"]),
        ),
      )
      .returning({ id: deviceCommands.id });
    return rows.map((r) => r.id);
  }

  /** Ask the instance holding the device socket (maybe this one) to send pending commands. */
  async requestFlush(deviceId: string): Promise<void> {
    if (this.links.has(deviceId)) return this.flush(deviceId, false);
    await this.publishControl(deviceId, { op: "flush" });
  }

  /** Close the device's socket wherever it is connected (revocation). */
  async disconnect(deviceId: string, code: number, reason: string): Promise<void> {
    const local = this.links.get(deviceId);
    if (local) local.socket.close(code, reason);
    else await this.publishControl(deviceId, { op: "close", code, reason });
  }

  /** Wait for the `diff.result` answering command `requestId` (published by whichever instance got it). */
  async waitForDiff(requestId: string, timeoutMs: number): Promise<DiffResultFrame | null> {
    let stop: (() => Promise<void>) | null = null;
    try {
      return await new Promise<DiffResultFrame | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), timeoutMs);
        void this.opts.bus
          .subscribe(diffChannel(requestId), (msg) => {
            const parsed = DiffResultFrameSchema.safeParse(JSON.parse(msg));
            if (!parsed.success) return;
            clearTimeout(timer);
            resolve(parsed.data);
          })
          .then((unsub) => {
            stop = unsub;
          });
      });
    } finally {
      await (stop as (() => Promise<void>) | null)?.();
    }
  }

  /**
   * 07.17.1.1 (PD-18, review WR-02): subscribe to the ack of the file command `transferId`, published by whichever
   * instance received it (or by the hub when it could not deliver the command). Resolves only once the subscription is
   * live, so the caller enqueues the command AFTER awaiting it and a device that answers at once is never missed. The
   * first well-formed ack is kept until `wait` reads it. `wait` resolves it, null on timeout, at once once `signal`
   * aborted, or at once when the subscription failed (the caller then reads the command row); the subscription is
   * released after `wait` and on abort.
   */
  async subscribeFileAck(transferId: string, signal?: AbortSignal): Promise<FileAckWaiter> {
    let got: FileCommandAck | null = null;
    let settle: ((value: FileCommandAck | null) => void) | null = null;
    let released = false;
    const unsubscribe = signal?.aborted
      ? null
      : await this.opts.bus
          .subscribe(fileChannel(transferId), (msg) => {
            const parsed = parseFileAck(msg);
            if (!parsed || got) return;
            got = parsed;
            settle?.(parsed);
          })
          .catch(() => null);
    const release = async () => {
      if (released) return;
      released = true;
      await unsubscribe?.().catch(() => undefined);
    };
    const onAbort = () => {
      settle?.(null);
      void release();
    };
    if (signal?.aborted) void release();
    else signal?.addEventListener("abort", onAbort, { once: true });
    return {
      wait: async (timeoutMs) => {
        try {
          if (got) return got;
          if (released || !unsubscribe) return null;
          return await new Promise<FileCommandAck | null>((resolve) => {
            const timer = setTimeout(() => done(null), timeoutMs);
            const done = (value: FileCommandAck | null) => {
              clearTimeout(timer);
              settle = null;
              resolve(value);
            };
            settle = done;
          });
        } finally {
          signal?.removeEventListener("abort", onAbort);
          await release();
        }
      },
      release,
    };
  }

  /**
   * `subscribeFileAck` then `wait` (07.17.1.1 PD-18): the timeout runs from the moment the subscription is live. The
   * route subscribes before it enqueues (review WR-02); this one-call form is for callers that enqueue nothing after.
   */
  async waitForFileAck(
    transferId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<FileCommandAck | null> {
    if (signal?.aborted) return null;
    const waiter = await this.subscribeFileAck(transferId, signal);
    return waiter.wait(timeoutMs);
  }

  isConnectedHere(deviceId: string): boolean {
    return this.links.has(deviceId);
  }

  /**
   * 07.13 (PD-16, P7), 07.13.1.1 (PD-09), 07.13.1.1.2 (D-06): a frame answering a request on `socket` (the
   * `browser.signin.state`, `session.rename.result` or `session.settle.result` reply), sent on that socket only:
   * validated with its own schema (throws otherwise) and size-checked like every frame. Never queued, never published,
   * never logged (a sign-in state is the only frame carrying a storage state).
   */
  replyOn(
    socket: WebSocket,
    frame: BrowserServerFrame | SessionRenameResultFrame | SessionSettleResultFrame,
  ): SendResult {
    const parsed =
      frame.type === "session.rename.result"
        ? SessionRenameResultFrame.parse(frame)
        : frame.type === "session.settle.result"
          ? SessionSettleResultFrame.parse(frame)
          : BrowserServerFrame.parse(frame);
    return this.send(socket, parsed);
  }

  /**
   * 07.13 (D-15, D-33, PD-12, PD-20): one browser frame to the device, wherever its link is. Validated as a
   * `BrowserServerFrame` first (throws otherwise, nothing is sent). Sent on this instance's link when it holds it, else
   * published on the device's control channel for the instance that does. Ephemeral like `runtime.config`: never
   * written to `device_commands`, never redelivered (a device that is offline simply misses it) and never logged (an
   * input frame carries what a person typed). The documented exception (D-33): a published frame crosses Redis.
   * A device whose hello carried no `browser` never receives one (an older daemon would fail to parse it).
   */
  async sendBrowserFrame(deviceId: string, frame: BrowserServerFrame): Promise<BrowserSendResult> {
    const parsed = BrowserServerFrame.parse(frame);
    const local = this.links.get(deviceId);
    if (local) return this.sendBrowserLocal(local, parsed);
    await this.publishControl(deviceId, { op: "browser", frame: parsed });
    return "published";
  }

  private sendBrowserLocal(link: LocalLink, frame: BrowserServerFrame): BrowserSendResult {
    if (!link.browser) return "unsupported";
    return this.send(link.socket, frame);
  }

  // ------------------------------------------------------------------ link lifecycle (used by link.ts)

  /** Register a socket after a valid hello. Replaces (closes) an older socket of the same device. */
  async attach(device: DeviceRef, socket: WebSocket, hello: HelloFrame): Promise<void> {
    const timer = this.offlineTimers.get(device.deviceId);
    if (timer) clearTimeout(timer);
    this.offlineTimers.delete(device.deviceId);

    const previous = this.links.get(device.deviceId);
    if (previous && previous.socket !== socket) {
      this.links.delete(device.deviceId);
      await previous.stopListening().catch(() => {});
      previous.socket.close(4409, "replaced by a newer connection");
    }

    const link: LocalLink = {
      device,
      socket,
      sending: Promise.resolve(),
      stopListening: async () => {},
      browser: hello.browser !== undefined,
      modelProxy: hello.modelProxy !== undefined,
    };
    this.links.set(device.deviceId, link);
    link.stopListening = await this.opts.bus.subscribe(deviceChannel(device.deviceId), (msg) => {
      if (this.links.get(device.deviceId) !== link) return;
      let control: ControlMessage;
      try {
        control = JSON.parse(msg) as ControlMessage;
      } catch {
        return;
      }
      if (control.op === "flush") void this.flush(device.deviceId, false);
      else if (control.op === "close") socket.close(control.code, control.reason);
      else if (control.op === "config") void this.sendRuntimeConfig(link);
      else if (control.op === "sources") void this.sendAccountSources(link);
      else if (control.op === "browser") {
        // Re-checked here: only a well-formed browser frame, and only to a device that announced a browser (PD-20).
        const frame = BrowserServerFrame.safeParse(control.frame);
        if (frame.success) this.sendBrowserLocal(link, frame.data);
      }
    });

    const runtimes = hello.runtimes;
    await this.opts.db.withTenant({ organizationId: device.organizationId, userId: null }, async (tx) => {
      const [before] = await tx
        .select({ status: devices.status })
        .from(devices)
        .where(eq(devices.id, device.deviceId));
      await tx
        .update(devices)
        .set({
          status: "online",
          lastSeenAt: sql`now()`,
          runtimeInfo: runtimes,
          daemonVersion: hello.device.daemonVersion ?? hello.device.appVersion ?? null,
          platform: hello.device.platform,
          // ADR-0012: only the device itself reports its owner's local opt-in (absent = off, older daemons).
          fullAccessOptIn: hello.fullAccessOptIn ?? false,
          // 07.16 (D-19, PD-18): reported by the device only, like the Full access opt-in; honoured only for headless
          // service daemons (a desktop or unknown host reporting the mark is stored as false).
          hostKind: hello.device.host ?? null,
          isolatedServer: hello.device.host === "service" && hello.isolatedServer === true,
          // 07.18 (PD-04): written only from the device's own hello; a daemon without pool support stores null and
          // never gets a pool account.
          accountPoolVersion: hello.accountPool ?? null,
          // 07.18.1 (D-02, ADR-0057): written only from the device's own hello; null (an older daemon) keeps the 07.18
          // path, so that device never gets a proxy account or a `server_chatgpt` one.
          modelProxyVersion: hello.modelProxy ?? null,
          // 07.13 (D-19, PD-20): from the device's own hello only; absent (an older daemon) = no browser, and the API
          // never sends that device a browser grant or frame. The opt-in is its owner's local switch (D-10).
          browserVersion: hello.browser?.version ?? null,
          browserOptIn: hello.browser?.optIn ?? false,
          // ADR-0045: likewise only from the device's own hello; null never gets a prompt file.
          promptFilesVersion: hello.promptFiles ?? null,
          // 07.27 (D-23): likewise only from the device's own hello; null (an older daemon) never gets a `skills` field,
          // and the session view reads it as "Update the runtime to use skills".
          skillsVersion: hello.skills ?? null,
          // 07.22 (D-04): likewise only from the device's own hello; null never gets a `project.create`. Whether a root
          // is set up, never which one (principle 7).
          ...projectCreateColumns(hello.projectCreate),
        })
        .where(eq(devices.id, device.deviceId));
      await this.opts.realtime.appendEvent(tx, `org:${device.organizationId}`, EventTypes.deviceUpdated, {
        deviceId: device.deviceId,
        status: "online",
        changed: before?.status !== "online",
      });
    });
    this.send(socket, { type: "welcome", deviceId: device.deviceId, organizationId: device.organizationId });
    // 07.11 (PD-03, D-10): the org's level and the manifest, so the device never stays at its `notify` fallback here.
    await this.sendRuntimeConfig(link);
    // 07.18.1 (D-12): what serves each runtime here, and a catalog credential (a proxy device only).
    await this.sendAccountSources(link);
    await this.handler?.onHello(device, hello);
    // 07.13 review MD-01: the device's browser pages, reconciled with what this hello says it holds. A failure leaves
    // the rows as they were (the next hello reconciles them again); logged by its error name only.
    await this.browsers
      ?.onHello?.(device, hello)
      .catch((err: unknown) =>
        this.opts.log.warn(
          { deviceId: device.deviceId, error: (err as Error | undefined)?.name },
          "browser pages reconcile failed",
        ),
      );
    // Redeliver everything not acked yet (at-least-once), then anything new.
    await this.flush(device.deviceId, true);
  }

  /** Socket closed: start the grace timer; mark offline only if the device did not come back. */
  detach(device: DeviceRef, socket: WebSocket): void {
    const link = this.links.get(device.deviceId);
    if (!link || link.socket !== socket) return;
    this.links.delete(device.deviceId);
    void link.stopListening().catch(() => {});
    const disconnectedAt = new Date();
    const timer = setTimeout(() => {
      this.offlineTimers.delete(device.deviceId);
      void this.markOffline(device, disconnectedAt).catch((err) =>
        this.opts.log.error({ err }, "device offline transition failed"),
      );
    }, this.offlineGraceMs);
    timer.unref();
    this.offlineTimers.set(device.deviceId, timer);
  }

  async touch(device: DeviceRef): Promise<void> {
    await this.opts.db.withTenant({ organizationId: device.organizationId, userId: null }, (tx) =>
      tx.update(devices).set({ lastSeenAt: sql`now()` }).where(eq(devices.id, device.deviceId)),
    );
  }

  /**
   * P-05: store what the device's runtimes offer and its owner's local full-access opt-in. Written only from the
   * authenticated device socket; no user route can set either column (T-03.2-01-07). 07.16 (D-19, PD-18): the
   * isolated-server mark likewise, honoured only for a device whose hello said it is a `service` host (absent = off).
   */
  async onCapabilities(device: DeviceRef, frame: CapabilitiesFrame): Promise<void> {
    const optedOut = await this.opts.db.withTenant(
      { organizationId: device.organizationId, userId: null },
      async (tx) => {
        const [before] = await tx
          .select({
            optIn: devices.fullAccessOptIn,
            hostKind: devices.hostKind,
            isolated: devices.isolatedServer,
          })
          .from(devices)
          .where(eq(devices.id, device.deviceId))
          .for("update");
        if (!before) return false;
        const isolatedServer = before.hostKind === "service" && frame.isolatedServer === true;
        const rows = await tx
          .update(devices)
          .set({
            runtimeCatalog: frame.catalogs,
            fullAccessOptIn: frame.fullAccessOptIn,
            isolatedServer,
            // 07.13 (PD-20): the owner's local browser opt-in, re-sent when it changes; absent leaves it as it was.
            ...(frame.browser ? { browserOptIn: frame.browser.optIn } : {}),
            // 07.22 (R1): the project creation report again (root or git changed); absent leaves it as it was.
            ...(frame.projectCreate ? projectCreateColumns(frame.projectCreate) : {}),
          })
          .where(eq(devices.id, device.deviceId))
          .returning({ status: devices.status });
        await this.opts.realtime.appendEvent(tx, `org:${device.organizationId}`, EventTypes.deviceUpdated, {
          deviceId: device.deviceId,
          status: rows[0]!.status,
          changed: true,
        });
        // The isolated mark turning off lowers what bot sessions on it may run (07.16-10, through their agent layer);
        // the same sweep as a Full access opt-out, human sessions are unaffected by this term.
        return (before.optIn && !frame.fullAccessOptIn) || (before.isolated && !isolatedServer);
      },
    );
    // ADR-0012: the owner turned Full access (07.16: or the isolated mark) off on the device: its live sessions are
    // re-authorized now.
    if (optedOut) await this.handler?.onAccessChanged(device, "device_opt_out");
  }

  /**
   * 07.11 (PD-03, D-02): the organization's runtime updates level changed; every online device of that organization
   * (listed inside its tenant) gets a fresh `runtime.config` from whichever API instance holds its socket.
   */
  async pushRuntimeConfig(organizationId: string): Promise<void> {
    const online = await this.opts.db.withTenant({ organizationId, userId: null }, (tx) =>
      tx
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.status, "online"), isNull(devices.revokedAt))),
    );
    for (const { id } of online) await this.publishControl(id, { op: "config" });
  }

  /**
   * 07.18.1 (D-12): the organization's pool changed; every online device of it that announced the model proxy (listed
   * inside its tenant) gets a fresh `account.sources` from whichever API instance holds its socket.
   */
  async pushAccountSources(organizationId: string): Promise<void> {
    const online = await this.opts.db.withTenant({ organizationId, userId: null }, (tx) =>
      tx
        .select({ id: devices.id })
        .from(devices)
        .where(
          and(eq(devices.status, "online"), isNull(devices.revokedAt), isNotNull(devices.modelProxyVersion)),
        ),
    );
    for (const { id } of online) await this.publishControl(id, { op: "sources" });
  }

  /** 07.11 (PD-03, PD-06): the device's maintenance snapshot; written only from its authenticated socket. */
  async onRuntimeMaintenance(device: DeviceRef, frame: RuntimeMaintenanceFrame): Promise<void> {
    await this.opts.db.withTenant({ organizationId: device.organizationId, userId: null }, (tx) =>
      onRuntimeMaintenance(tx, this.maintenance, device, frame),
    );
  }

  /** 07.11 (PD-04, PD-06): one update run step of the device; idempotent by its run id. */
  async onRuntimeUpdateRun(device: DeviceRef, frame: RuntimeUpdateRunFrame): Promise<void> {
    await this.opts.db.withTenant({ organizationId: device.organizationId, userId: null }, (tx) =>
      onRuntimeUpdateRun(tx, this.maintenance, device, frame),
    );
  }

  async onAck(device: DeviceRef, frame: AckFrame): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(frame.commandId)) return;
    const ok = frame.ok !== false;
    // P-11: an error may echo an image back (a data URL, a base64 run); it is stored and shown without it.
    const error = ok ? null : stripImageData(frame.error ?? "command failed").slice(0, 2000);
    const row = await this.opts.db.withTenant(
      { organizationId: device.organizationId, userId: null },
      async (tx) => {
        const [updated] = await tx
          .update(deviceCommands)
          .set({ status: ok ? "acked" : "failed", error, ackedAt: sql`now()` })
          .where(
            and(
              eq(deviceCommands.id, frame.commandId),
              eq(deviceCommands.deviceId, device.deviceId),
              inArray(deviceCommands.status, ["pending", "sent"]),
            ),
          )
          .returning();
        // 07.11 (PD-08): a device-level `runtime.update` is answered here, in the same transaction; no session has it.
        if (updated?.kind === "runtime.update") {
          await onRuntimeUpdateAck(tx, this.maintenance, device, updated, ok, error);
        }
        return updated ?? null;
      },
    );
    // A repeated ack (redelivered command the daemon had already executed) changes nothing.
    if (!row || row.kind === "runtime.update") return;
    // 07.17.1.1 (PD-18): a file command's ack goes to the route waiting for it; no session state changes with it.
    if (isFileCommand(row)) return this.publishFileAck(row.id, { ok, error });
    // 07.18: a device-level account command (a Codex slot's sign-in or sign-out) has no session.
    if (isAccountCommand(row)) {
      await this.accounts?.onAccountCommandResult?.(device, row, ok, error);
      return;
    }
    // 07.22: a device-level project creation has no session either.
    if (isProjectCommand(row)) {
      await this.projects?.onProjectCommandResult?.(device, row, ok, error, "device");
      return;
    }
    await this.handler?.onCommandResult(device, row, ok, error);
  }

  /** 07.17.1.1 (PD-18): the outcome of a file command, for `waitForFileAck` on any instance. */
  private async publishFileAck(transferId: string, ack: FileCommandAck): Promise<void> {
    await this.opts.bus.publish(fileChannel(transferId), JSON.stringify(ack));
  }

  async onDiffResult(device: DeviceRef, frame: DiffResultFrame): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(frame.requestId)) return;
    // Only relay answers to commands this device was actually asked for.
    const [cmd] = await this.opts.db.withTenant(
      { organizationId: device.organizationId, userId: null },
      (tx) =>
        tx
          .select({ id: deviceCommands.id, workSessionId: deviceCommands.workSessionId })
          .from(deviceCommands)
          .where(
            and(
              eq(deviceCommands.id, frame.requestId),
              eq(deviceCommands.deviceId, device.deviceId),
              eq(deviceCommands.kind, "diff.request"),
            ),
          ),
    );
    if (!cmd) return;
    await this.opts.bus.publish(diffChannel(frame.requestId), JSON.stringify(frame));
    if (cmd.workSessionId) await this.handler?.onDiffResult(device, cmd.workSessionId, frame);
  }

  /** Only a `session.title` command of this same device is answered; anything else is dropped (T-03.2-12-02). */
  async onTitleResult(device: DeviceRef, frame: TitleResultFrame): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(frame.requestId)) return;
    const [cmd] = await this.opts.db.withTenant(
      { organizationId: device.organizationId, userId: null },
      (tx) =>
        tx
          .select()
          .from(deviceCommands)
          .where(
            and(
              eq(deviceCommands.id, frame.requestId),
              eq(deviceCommands.deviceId, device.deviceId),
              eq(deviceCommands.kind, "session.title"),
            ),
          ),
    );
    if (!cmd) return;
    await this.handler?.onTitleResult(device, cmd, frame);
  }

  async closeAll(): Promise<void> {
    clearInterval(this.sourcesTimer);
    for (const t of this.offlineTimers.values()) clearTimeout(t);
    this.offlineTimers.clear();
    for (const link of this.links.values()) {
      await link.stopListening().catch(() => {});
      link.socket.close(1012, "server restarting");
    }
    this.links.clear();
  }

  // ------------------------------------------------------------------ internals

  /** Every frame to a device goes through here: serialized once and refused above `maxFrameBytes` (P-01). */
  private send(socket: WebSocket, frame: ServerToDeviceFrame): SendResult {
    if (socket.readyState !== socket.OPEN) return "closed";
    const serialized = JSON.stringify(frame);
    if (!frameFits(serialized, this.maxFrameBytes)) {
      this.opts.log.warn(
        {
          type: frame.type,
          ...(frame.type === "command" ? { commandId: frame.id, kind: frame.kind } : {}),
          bytes: Buffer.byteLength(serialized, "utf8"),
          limit: this.maxFrameBytes,
        },
        "device frame too large; not sent",
      );
      return "too_large";
    }
    socket.send(serialized);
    return "sent";
  }

  /**
   * 07.11 (PD-03): `runtime.config` to one local link: the org's level (read in its tenant) and the manifest. Never
   * queued (latest wins); it names no command, path or version (D-05). A failure is logged and the link stays up.
   */
  private async sendRuntimeConfig(link: LocalLink): Promise<void> {
    const { device, socket } = link;
    try {
      const policy = await this.opts.db.withTenant(
        { organizationId: device.organizationId, userId: null },
        (tx) => this.runtimePolicy(tx),
      );
      if (this.links.get(device.deviceId) !== link) return;
      this.send(socket, { type: "runtime.config", policy, manifest: this.runtimeManifest });
    } catch (err) {
      this.opts.log.error({ err, deviceId: device.deviceId }, "runtime config could not be sent");
    }
  }

  /**
   * 07.18.1 (D-12, D-04): `account.sources` to one local link, only when its hello carried `modelProxy` (an older daemon
   * would fail to parse it): the preview read in the device's tenant and one catalog credential per runtime (`use:
   * catalog`, `sub` = the device). Review pool CR-01: the proxy checks the runtime of every credential, catalog ones
   * included, against the route's provider (and picks the catalog account from it), so Codex's catalog needs its own
   * `rt: "codex"` credential; `catalog` stays Claude Code's for a daemon that reads only that field. Ephemeral: never
   * queued, latest wins. A failure is logged by its error name only (never the frame).
   */
  private async sendAccountSources(link: LocalLink): Promise<void> {
    if (!link.modelProxy || !this.sourcesProvider) return;
    const { device, socket } = link;
    try {
      const provider = this.sourcesProvider;
      const sources = await this.opts.db.withTenant(
        { organizationId: device.organizationId, userId: null },
        (tx) => provider(tx, [device.deviceId], new Date()),
      );
      const runtimes = sources.get(device.deviceId);
      if (!runtimes || this.links.get(device.deviceId) !== link) return;
      const tokens = this.opts.proxyTokens;
      const sign = (runtime: RuntimeId) =>
        tokens!.signModelProxyToken({
          use: "catalog",
          subject: device.deviceId,
          deviceId: device.deviceId,
          organizationId: device.organizationId,
          runtime,
        });
      const catalogs = tokens
        ? { "claude-code": await sign("claude-code"), codex: await sign("codex") }
        : null;
      if (this.links.get(device.deviceId) !== link) return;
      this.send(
        socket,
        AccountSourcesFrame.parse({
          type: "account.sources",
          runtimes,
          catalog: catalogs?.["claude-code"] ?? null,
          catalogs,
        }),
      );
    } catch (err) {
      this.opts.log.warn(
        { deviceId: device.deviceId, error: (err as Error | undefined)?.name },
        "account sources could not be sent",
      );
    }
  }

  private async publishControl(deviceId: string, msg: ControlMessage): Promise<void> {
    await this.opts.bus.publish(deviceChannel(deviceId), JSON.stringify(msg));
  }

  /**
   * Send pending (and, on reconnect, already-sent but unacked) commands in creation order: select → hydrate → send →
   * mark (06.1, P-03). The first transaction only selects the commands and lets the session handler prepare them
   * (database work); hydration (object storage, image work) and sending happen after it committed; a second short
   * transaction marks what was sent and what failed; failures reach the handler only after that commit.
   */
  private flush(deviceId: string, includeSent: boolean): Promise<void> {
    const link = this.links.get(deviceId);
    if (!link) return Promise.resolve();
    const none: DeviceCommandRow[] = [];
    const run = async (): Promise<DeviceCommandRow[]> => {
      if (this.links.get(deviceId) !== link) return none;
      const { device, socket } = link;
      const tenant = { organizationId: device.organizationId, userId: null };
      const handler = this.handler;
      const batch = await this.opts.db.withTenant(tenant, async (tx) => {
        const rows = await tx
          .select()
          .from(deviceCommands)
          .where(
            and(
              eq(deviceCommands.deviceId, deviceId),
              inArray(deviceCommands.status, includeSent ? ["pending", "sent"] : ["pending"]),
            ),
          )
          .orderBy(asc(deviceCommands.createdAt), asc(deviceCommands.id))
          .limit(500);
        const out: Array<{ row: DeviceCommandRow; plan: unknown }> = [];
        for (const row of rows) out.push({ row, plan: await handler?.prepareCommand?.(tx, device, row) });
        return out;
      });
      if (batch.length === 0) return none;

      const sent: string[] = [];
      const failed: Array<{ id: string; reason: string }> = [];
      for (const { row, plan } of batch) {
        let payload = row.payload;
        if (plan !== undefined && handler?.hydrateCommand) {
          try {
            payload = await handler.hydrateCommand(device, row, plan);
          } catch (err) {
            const reason = err instanceof CommandUndeliverableError ? err.reason : "command_unavailable";
            // Ids and the reason only: an error from storage or image work never reaches the log with data.
            this.opts.log.warn(
              { commandId: row.id, kind: row.kind, reason },
              "device command could not be prepared; failed",
            );
            failed.push({ id: row.id, reason });
            continue;
          }
        }
        const result = this.send(socket, {
          type: "command",
          id: row.id,
          kind: row.kind,
          sessionId: row.workSessionId ?? "00000000-0000-0000-0000-000000000000",
          payload,
        });
        if (result === "closed") break;
        // Never resent: a frame over the limit would close the link and loop on redelivery.
        if (result === "too_large") failed.push({ id: row.id, reason: "frame_too_large" });
        else sent.push(row.id);
      }
      if (sent.length === 0 && failed.length === 0) return none;

      return this.opts.db.withTenant(tenant, async (tx) => {
        if (sent.length > 0) {
          await tx
            .update(deviceCommands)
            .set({ status: "sent", sentAt: sql`now()` })
            .where(and(inArray(deviceCommands.id, sent), eq(deviceCommands.status, "pending")));
        }
        const out: DeviceCommandRow[] = [];
        for (const f of failed) {
          const [row] = await tx
            .update(deviceCommands)
            .set({ status: "failed", error: f.reason, ackedAt: sql`now()` })
            .where(and(eq(deviceCommands.id, f.id), inArray(deviceCommands.status, ["pending", "sent"])))
            .returning();
          if (row) out.push(row);
        }
        return out;
      });
    };
    const done = link.sending.then(run, run);
    link.sending = done.then(
      () => undefined,
      (err) => {
        this.opts.log.error({ err }, "device command flush failed");
      },
    );
    // Pitfall 8: failures reach the handler (which locks the session) only after the marking transaction committed,
    // and outside this device's delivery chain: the handler may enqueue the next command, whose flush waits for it.
    void done.then(
      (failedRows) => this.reportUndelivered(link.device, failedRows),
      () => {},
    );
    return link.sending;
  }

  private async reportUndelivered(device: DeviceRef, rows: DeviceCommandRow[]): Promise<void> {
    for (const row of rows) {
      try {
        if (row.kind === "runtime.update") {
          await this.opts.db.withTenant({ organizationId: device.organizationId, userId: null }, (tx) =>
            onRuntimeUpdateAck(tx, this.maintenance, device, row, false, row.error),
          );
          continue;
        }
        if (isFileCommand(row)) {
          await this.publishFileAck(row.id, { ok: false, error: row.error });
          continue;
        }
        if (isProjectCommand(row)) {
          await this.projects?.onProjectCommandResult?.(device, row, false, row.error, "hub");
          continue;
        }
        await this.handler?.onCommandResult(device, row, false, row.error, "hub");
      } catch (err) {
        this.opts.log.error({ err, commandId: row.id }, "device command failure handling failed");
      }
    }
  }

  private async markOffline(device: DeviceRef, disconnectedAt: Date): Promise<void> {
    if (this.links.has(device.deviceId)) return;
    const changed = await this.opts.db.withTenant(
      { organizationId: device.organizationId, userId: null },
      async (tx) => {
        const rows = await tx
          .update(devices)
          .set({ status: "offline" })
          .where(
            and(
              eq(devices.id, device.deviceId),
              eq(devices.status, "online"),
              // Reconnected to another instance meanwhile (hello bumps last_seen_at): stay online.
              lt(devices.lastSeenAt, disconnectedAt.toISOString()),
            ),
          )
          .returning({ id: devices.id });
        if (rows.length > 0) {
          await this.opts.realtime.appendEvent(tx, `org:${device.organizationId}`, EventTypes.deviceUpdated, {
            deviceId: device.deviceId,
            status: "offline",
            changed: true,
          });
        }
        return rows.length > 0;
      },
    );
    if (changed) await this.handler?.onOffline(device);
  }
}

/**
 * 07.22 (D-04, R1): the device columns a project creation report sets, from the device's own hello or capabilities
 * only (never a web route). Absent (an older daemon's hello) = no capability.
 */
function projectCreateColumns(report: HelloFrame["projectCreate"]) {
  return {
    projectCreateVersion: report?.version ?? null,
    projectRootConfigured: report?.root ?? false,
    projectCloneSupported: report?.clone ?? false,
  };
}

/** A published file ack (07.17.1.1), or null for anything else on the channel. */
function parseFileAck(msg: string): FileCommandAck | null {
  try {
    const v = JSON.parse(msg) as { ok?: unknown; error?: unknown };
    if (typeof v.ok !== "boolean") return null;
    return { ok: v.ok, error: typeof v.error === "string" ? v.error : null };
  } catch {
    return null;
  }
}
