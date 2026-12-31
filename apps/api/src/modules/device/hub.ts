import { randomUUID } from "node:crypto";
import { CommandUndeliverableError } from "../../lib/device-command";

export { CommandUndeliverableError } from "../../lib/device-command";

import {
  type AccountLoginFrame,
  type AccountPoolPreview,
  AccountSourcesFrame,
  type AccountsSyncFrame,
  type AccountUsageFrame,
  type AckFrame,
  type AssistantResend,
  type BrowserEventFrame,
  type BrowserFocusFrame,
  BrowserServerFrame,
  type BrowserSignInLoadFrame,
  type CapabilitiesFrame,
  type CommandKind,
  type ConnectorBridgeCapability,
  type ConnectorBridgeGrant,
  type ConnectorCallFrame,
  ConnectorResultFrame,
  ConnectorRevokeFrame,
  canonicalJson,
  DEVICE_LINK_MAX_COMMAND_FRAME_BYTES,
  type DeviceTerminalReport,
  type DiffResultFrame,
  DiffResultFrame as DiffResultFrameSchema,
  type EventFrame,
  EventTypes,
  FolderCommand,
  FoldersListResult,
  type FoldersListResultFrame,
  type HelloFrame,
  Id,
  type ModelProxyCredential,
  offersPromptOrigin,
  type PermissionMode,
  type ProjectCreateResultFrame,
  type PromptHostFileRefs,
  PromptReferencePayload,
  RUNTIME_COMPATIBILITY_MANIFEST,
  RuntimeCatalog,
  type RuntimeCompatibilityManifest,
  type RuntimeId,
  RuntimeInfo,
  type RuntimeMaintenanceFrame,
  type RuntimeUpdateRunFrame,
  type RuntimeUpdatesLevel,
  type ServerToDeviceFrame,
  type SessionAccountLimitedFrame,
  SessionArtifactAck,
  SessionArtifactCommandFrame,
  SessionArtifactPublishPayload,
  type SessionChildFrame,
  SessionChildResultFrame,
  type SessionRenameFrame,
  SessionRenameResultFrame,
  type SessionSettleFrame,
  SessionSettleResultFrame,
  type SessionSkillsAppliedFrame,
  stripImageData,
  supportsFolderCommand,
  TerminalFrame,
  type TerminalReportFrame,
  type TitleResultFrame,
  type WorkspaceMcpCallFrame,
  type WorkspaceMcpCapability,
  type WorkspaceMcpGrant,
  WorkspaceMcpResultFrame,
  WorkspaceMcpRevokeFrame,
} from "@ocw/contracts";
import { deviceCommands, devices, type TenantDb, type Tx, tenantOf, workSessions } from "@ocw/db";
import {
  type CheckoutConflict,
  DEVICE_CHECKOUT_VERSION,
  DEVICE_EVENT_RECEIPTS_VERSION,
  DEVICE_PARK_VERSION,
  DEVICE_PROMPT_FILE_REFS_VERSION,
  DEVICE_RESUME_MAX_SESSIONS,
  DEVICE_SESSION_ARTIFACTS_VERSION,
  DEVICE_SESSION_EDITOR_VERSION,
  DEVICE_SESSION_FILES_VERSION,
  offersSessionEditor,
  type ParkFrame,
  ResumeAckFrame,
  type ResumeCursor,
  type ResumeFrame,
  type SessionEditorClaimFrame,
  type SessionFilesQueryFrame,
  type SessionFilesResultFrame,
} from "@ocw/protocol";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { WebSocket } from "ws";
import { z } from "zod";
import type { Core } from "../../core";
import type { RedisBus } from "../../lib/redis";
import type { AuditService } from "../audit";
import type { PermissionService } from "../organization";
import type { RealtimeService } from "../realtime";
import {
  assertCurrentDeviceAuthority,
  assertLockedSocketCurrent,
  DeviceAuthorityLost,
  lockLiveDevice,
  type VerifiedDeviceSocket,
} from "./auth";
import { canonicalPromptIds, deliveryFields, isEarlierDelivery, withDeliveryIds } from "./delivery-id";
import {
  type MaintenanceDeps,
  onRuntimeMaintenance,
  onRuntimeUpdateAck,
  onRuntimeUpdateRun,
} from "./maintenance";
import {
  consumeSessionEditorIntent,
  lookupSessionFiles,
  SessionFileSocket,
  type SessionFileTarget,
  sessionFileBinding,
  sessionFileTarget,
} from "./session-files";

/** The authenticated device behind a Device Link socket (from the bearer token lookup). */
export interface DeviceRef {
  deviceId: string;
  organizationId: string;
  ownerUserId: string;
  /** The original verified JWT deadline, in milliseconds. */
  expiresAt?: number;
  binding?: Readonly<{ generation: number; connectionId: string; keyId: string }>;
}

export type DeviceCommandRow = typeof deviceCommands.$inferSelect;

/** The binding is server-only and lives for exactly one authenticated connection. */
function boundDiffTarget(device: DeviceRef, command: DeviceCommandRow) {
  const { payload } = command;
  if (payload.diffConnectionId !== (device.binding?.connectionId ?? null)) return false;
  if (payload.diffViewerId === undefined) return true;
  return (
    !!device.binding &&
    typeof payload.diffViewerId === "string" &&
    payload.diffGeneration === device.binding.generation &&
    payload.diffOwnerId === device.ownerUserId &&
    payload.diffKeyId === device.binding.keyId
  );
}

interface CommandGuard {
  reference?: {
    sessionId: string;
    projectId: string;
    checkoutGeneration: string;
    proof: string;
    hostFileRefs: PromptHostFileRefs;
    identity: string;
    revision: number;
    validate(): Promise<boolean>;
  };
  artifact?: { actorId: string | null; authorize(): Promise<boolean>; current(): boolean };
  eligible: boolean;
  allowed(tx: Tx, mode: PermissionMode | undefined): Promise<boolean>;
  deny(tx: Tx, reason?: string): Promise<DeviceCommandRow | undefined>;
}

// Both timestamps are transaction time. Compare in PostgreSQL to preserve full precision
// when the same prompt is dispatched again after a restart or account switch.
function endedAttempt(completedOnly = false) {
  return sql`exists (
    select 1 from app.work_prompts p
    where p.organization_id=${deviceCommands.organizationId} and p.work_session_id=${deviceCommands.workSessionId}
      and p.id::text=${deviceCommands.payload}->>'promptId' and p.dispatched_at=${deviceCommands.createdAt}
      and ${completedOnly ? sql`p.status='completed'` : sql`p.status in ('completed','failed','cancelled')`}
  )`;
}
type CheckoutStart = { version: typeof DEVICE_CHECKOUT_VERSION; startCommandId: string };

/**
 * Implemented by the work-session module (registered with `hub.setSessionHandler`). Called sequentially per
 * device socket, in frame order.
 */
export interface DeviceSessionHandler {
  onFileAccessChanged?(device: DeviceRef, sessionIds: string[]): void;
  onFileResume?(device: VerifiedDeviceSocket, sessionIds: string[]): Promise<void>;
  /** A device said hello: reconcile its sessions with `hello.sessions` (the ones alive on the device). */
  onHello(
    device: VerifiedDeviceSocket,
    hello: HelloFrame & Pick<ResumeFrame, "retained" | "retainedThrough" | "checkouts">,
    current?: () => boolean,
    defer?: (id: string, replay: DeferredReplay) => void,
  ): Promise<ResumeCursor[]>;
  /** A signed park shares the device transaction. Abrupt loss follows the grace period. */
  onOffline(device: DeviceRef, parkTx?: Tx): Promise<void>;
  /** An unacknowledged Stage may have a worker even without a Work Zone session. */
  onFolderServiceUnavailable?(device: VerifiedDeviceSocket): Promise<void>;
  /** The device said again which agents it has and what they can do. */
  onRuntimesReported?(device: DeviceRef): void;
  /** Returns the committed high-water mark only for an admitted sequenced event. */
  onEvent(
    device: VerifiedDeviceSocket,
    frame: EventFrame,
    current?: () => boolean,
    grant?: CheckoutStart,
    requestReplay?: (request: AssistantResend) => void,
    replaying?: boolean,
    /** The prompt of the event as the device wrote it (`eventDeliveryId`). */
    deliveryId?: string,
  ): Promise<number | undefined>;
  /** Settle a typed refusal and its session atomically, in session-first lock order. */
  onCheckoutConflict?(
    device: VerifiedDeviceSocket,
    sessionId: string,
    grant: CheckoutStart,
    result: CheckoutConflict,
    current: () => boolean,
  ): Promise<boolean>;
  onUsageReceipt?(
    device: VerifiedDeviceSocket,
    receipt: import("@ocw/contracts").RuntimeUsageReceipt,
  ): Promise<boolean>;
  /**
   * 07.18 (D-07, D-08, PD-05): the device's runtime says a session's account reached its limit (or its sign-in failed),
   * before the turn's `prompt.completed`. The handler decides whether the frame may act at all (the session is this
   * device's and uses that account) and re-runs the turn on the next account.
   */
  onAccountLimited?(device: VerifiedDeviceSocket, frame: SessionAccountLimitedFrame): Promise<void>;
  /**
   * 07.27-31 (D-37, D-47): the device applied (or could not load) a session's skills bundle. The handler acts only for
   * a session of this very device and the bundle that session currently plans; anything else is ignored.
   */
  onSkillsApplied?(device: VerifiedDeviceSocket, frame: SessionSkillsAppliedFrame): Promise<void>;
  /**
   * A command's outcome: the device's ack (`origin: "device"`), or the hub failing it before it was sent
   * (`origin: "hub"`, 06.1: `error` is then the reason, e.g. `image_unavailable`; never device-supplied text).
   */
  onCommandResult(
    device: VerifiedDeviceSocket,
    command: DeviceCommandRow,
    ok: boolean,
    error: string | null,
    origin?: "device" | "hub",
    receiptTx?: Tx,
  ): Promise<void>;
  /** A matching publication receipt has committed with its device command. */
  onArtifactAccepted?(organizationId: string, actorId: string, transferId: string): Promise<void>;
  /** The session owner verifies the live generation and locks the session before the command. */
  onApprovalRetired?(
    tx: Tx,
    device: VerifiedDeviceSocket,
    commandId: string,
    proof: NonNullable<AckFrame["retired"]>,
  ): Promise<boolean>;
  /** Validate against a locked command and its session before a private reply may leave the receiving API. */
  onDiffResult(
    tx: Tx,
    device: VerifiedDeviceSocket,
    command: DeviceCommandRow,
    frame: DiffResultFrame,
  ): Promise<DiffResultFrame | null>;
  /** A `title.result` answering this device's own `session.title` command (`command`), before its ack (P-15). */
  onTitleResult(
    device: VerifiedDeviceSocket,
    command: DeviceCommandRow,
    frame: TitleResultFrame,
  ): Promise<void>;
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
  prepareCommand?(tx: Tx, device: VerifiedDeviceSocket, command: DeviceCommandRow): Promise<unknown>;
  /** Every prompt and every admitted command carries a final guard bound to the original row. */
  admissionGuard?(
    device: VerifiedDeviceSocket,
    command: DeviceCommandRow,
    plan: unknown,
  ): CommandGuard | undefined;
  /** Recheck stored authority after the last asynchronous grant, including on redelivery.
   * The session handler never receives the hydrated payload or its credentials. */
  modeForSend?(
    device: VerifiedDeviceSocket,
    command: DeviceCommandRow,
    current: () => boolean,
  ): Promise<PermissionMode>;
  /**
   * 06.1 (P-03), step 2, AFTER the transaction committed (object storage reads and image work never hold a database
   * transaction): the payload actually sent. Never written back. Throw `CommandUndeliverableError` to fail the
   * command visibly instead of sending it.
   */
  hydrateCommand?(
    device: VerifiedDeviceSocket,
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
  onAccountsSync?(device: VerifiedDeviceSocket, frame: AccountsSyncFrame): Promise<void>;
  /** A usage reading for one pool account or slot. */
  onAccountUsage?(device: VerifiedDeviceSocket, frame: AccountUsageFrame): Promise<void>;
  /** Progress of an `account.login` command (device code, then completed or failed). */
  onAccountLogin?(device: VerifiedDeviceSocket, frame: AccountLoginFrame): Promise<void>;
  /** The outcome of an `account.login` or `account.logout` command (the device's ack). */
  onAccountCommandResult?(
    device: VerifiedDeviceSocket,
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
  onProjectCreateResult?(device: VerifiedDeviceSocket, frame: ProjectCreateResultFrame): Promise<void>;
  /**
   * The outcome of a `project.create` command: the device's ack (`origin: "device"`), or the hub failing it before it
   * was sent (`origin: "hub"`: `error` is then the hub's reason, e.g. `frame_too_large`; never device text).
   */
  onProjectCommandResult?(
    device: VerifiedDeviceSocket,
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
  onBrowserEvent?(device: VerifiedDeviceSocket, frame: BrowserEventFrame): Promise<void>;
  onBinary?(device: VerifiedDeviceSocket, bytes: Buffer): void | Promise<void>;
  onFocus?(device: VerifiedDeviceSocket, frame: BrowserFocusFrame): Promise<void>;
  onSignInLoad?(
    device: VerifiedDeviceSocket,
    frame: BrowserSignInLoadFrame,
    reply: (frame: BrowserServerFrame) => SendResult,
  ): Promise<void>;
  onHello?(
    device: VerifiedDeviceSocket,
    hello: HelloFrame,
    reply: (frame: BrowserServerFrame) => SendResult,
  ): Promise<void>;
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
    device: VerifiedDeviceSocket,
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
    device: VerifiedDeviceSocket,
    frame: SessionSettleFrame,
    reply: (frame: SessionSettleResultFrame) => SendResult,
    /** When the link received the frame (`Date.now()`), before it waited behind earlier frames (IN-03). */
    receivedAt?: number,
  ): Promise<void>;
  /** ADR-0158: the agent's child-session tools; answered with `session.child.result`. Same contract. */
  onSessionChild?(
    device: VerifiedDeviceSocket,
    frame: SessionChildFrame,
    reply: (frame: SessionChildResultFrame) => SendResult,
    receivedAt?: number,
  ): Promise<void>;
}

/**
 * ADR-0203: the frames of the owner's terminals, registered with `hub.setTerminalHandler` by the work-terminal module.
 * `onOutput` runs outside the JSON chain, in the order the bytes came; never log or store them.
 */
export interface DeviceTerminalHandler {
  onHello(device: VerifiedDeviceSocket, report: DeviceTerminalReport): Promise<void>;
  onReport(device: VerifiedDeviceSocket, frame: TerminalReportFrame): Promise<void>;
  onOutput(device: VerifiedDeviceSocket, bytes: Buffer): void;
  /** The device's own switch or component changed. */
  onChanged(device: VerifiedDeviceSocket): Promise<void>;
}

export interface EnqueueCommand {
  /** Pre-generated id (e.g. to subscribe to a diff result before the command is delivered). */
  id?: string;
  deviceId: string;
  workSessionId: string | null;
  kind: CommandKind;
  payload: Record<string, unknown>;
}

/** Private and ephemeral. A relay is never reused on a replacement socket. */
export interface DeviceWorkspaceRelay {
  offer(
    id: string,
    runtime: RuntimeId,
  ): { supported: boolean; current: { promptId: string; grant: WorkspaceMcpGrant } | null } | null;
  grant(command: DeviceCommandRow): Promise<WorkspaceMcpGrant | undefined>;
  dispatchWorkspaceMcp(frame: WorkspaceMcpCallFrame, receivedAt: number): void | Promise<void>;
  capabilities(value: WorkspaceMcpCapability | undefined): void;
  retire(sessionId: string, notify?: boolean, promptId?: string): void;
  close(): void;
}
export type DeviceWorkspaceFactory = (
  device: VerifiedDeviceSocket,
  hello: HelloFrame,
  current: () => boolean,
  send: (reply: WorkspaceMcpResultFrame | WorkspaceMcpRevokeFrame) => void,
) => DeviceWorkspaceRelay;
/**
 * 07.42-06 (ADR-0117 §1): the `ocw_connectors` bridge of one link, the workspace relay's sibling with its own lease. The
 * part of it the hub drives; declared here because the `work-connectors` module imports this one.
 */
export interface DeviceConnectorsRelay {
  grant(command: DeviceCommandRow): Promise<ConnectorBridgeGrant | undefined>;
  dispatch(frame: ConnectorCallFrame, receivedAt: number): void | Promise<void>;
  capabilities(value: ConnectorBridgeCapability | undefined): void;
  retire(sessionId: string, notify?: boolean, promptId?: string): void;
  close(): void;
}
export type DeviceConnectorsFactory = (
  device: VerifiedDeviceSocket,
  hello: HelloFrame,
  current: () => boolean,
  send: (frame: ConnectorResultFrame | ConnectorRevokeFrame) => void,
) => DeviceConnectorsRelay;
interface DeferredReplay {
  /** An older peer can report outstanding events without an explicit end. */
  through: number | undefined;
  finish: () => Promise<void>;
}
/** Prompts of one connection whose writing is remembered: far more than a computer runs at once. */
const MAX_DELIVERY_IDS = 1000;

interface LocalLink {
  /** ADR-0203: announced at hello; the frames wait here so keystrokes keep their order through the row check. */
  terminals?: { queue: TerminalFrame[]; sending: boolean };
  /** Bounded to the declared inventory of this signed connection. */
  deferred?: Map<string, DeferredReplay>;
  files?: SessionFileSocket;
  editor?: { pending: number };
  workspace?: DeviceWorkspaceRelay;
  connectors?: DeviceConnectorsRelay;
  device: VerifiedDeviceSocket;
  socket: WebSocket;
  /** Only this socket may confirm its staged hello. Consumed before the first reconciliation await. */
  pendingHello?: HelloFrame;
  eventReceipts: boolean;
  controlTargets: boolean;
  /** How this device wrote the prompts it asked about (`delivery-id.ts`): an answer has to repeat it. */
  deliveryIds: Map<string, string>;
  terminalOutput: boolean;
  /** Per authenticated socket. Never let a later event hide a missing prefix on resume. */
  assistantGaps?: Map<string, AssistantResend>;
  /** A one-use offer issued on this signed connection. */
  parkRequestId?: string;
  /** Created after echoing the offer. Only starts actually sent on this link are eligible. */
  checkoutStarts?: Map<string, string>;
  /** Live hints scoped to this checkout negotiation. A hint can block a launch but never admit a writer. */
  checkoutWriters?: Map<string, { projectId: string; committed: boolean }>;
  /** A positive command ack can precede the diff. Only this exact socket can finish that dispatch. */
  diffs: Map<string, { sessionId: string; expires: number; viewer: boolean }>;
  /** Initialization can send configuration and browser controls. Only ready links can replay commands. */
  phase: "handshake" | "initializing" | "ready" | "parking" | "parked";
  filesReady?: boolean;
  /** One outstanding continuation per durable command on this specific connection. */
  checkingFiles?: Set<string>;
  /** Serializes command delivery for this device. */
  sending: Promise<void>;
  stopListening: () => Promise<void>;
  /** 07.13 (PD-20): the device's hello carried `browser`; only then may a browser frame be sent on this link. */
  browser: boolean;
  /** 07.18.1 (D-02): the device's hello carried `modelProxy`; only then may a proxy account go to this device. */
  modelProxy: boolean;
  /** ADR-0135: the device's hello carried `personalSetup`; an older daemon may refuse a prompt with that key. */
  personalSetup: boolean;
  /** ADR-0186: the device's hello carried `readOnly`; an older daemon would run such a session as an ordinary one. */
  readOnly: boolean;
  scratch: boolean;
  folders: HelloFrame["folders"];
  folderLinkId: string;
  folderRevisions: Map<string, number>;
}

function folderHandshake(hello: HelloFrame): LocalLink["folders"] {
  const { device, folders } = hello;
  if (device.host === "desktop" && folders?.source) return { source: folders.source };
  if (device.host !== "service" || (!folders?.service && !folders?.recovery)) return undefined;
  // Protocol 1 services can always finish an existing Stop. Creating or
  // executing a copy additionally needs isolation and a model proxy.
  if (!folders.service || !hello.isolatedServer || hello.fullAccessOptIn || !hello.modelProxy)
    return { recovery: 1 };
  return { service: folders.service, ...(folders.recovery ? { recovery: folders.recovery } : {}) };
}

/** Only a new hello may expand authority. A catalog-only update does not
 * repeat the folder report. An explicitly invalid report parses to undefined
 * but still withdraws the feature. Preserve shutdown on qualified recovery links. */
function narrowFolderCapabilities(
  before: LocalLink["folders"],
  frame: CapabilitiesFrame,
): LocalLink["folders"] {
  if (!before) return undefined;
  const reported = Object.hasOwn(frame, "folders");
  if (before.source) {
    if (!reported) return before;
    if (!frame.folders?.source) return undefined;
    return before.source.write && !frame.folders.source.write
      ? { source: { version: 1, write: false } }
      : before;
  }
  if (
    before.service &&
    !frame.fullAccessOptIn &&
    frame.isolatedServer === true &&
    (!reported || before.service.runtimes.every((id) => frame.folders?.service?.runtimes.includes(id)))
  )
    return before;
  if (reported && !frame.folders?.recovery && !frame.folders?.service) return undefined;
  return before.service ? { recovery: 1 } : before;
}

/** Notify current and negotiating links only after the new key has committed.
 * Every receiver compares the previous generation so late notices leave the new link intact. */
export async function retireDeviceGeneration(
  { bus, log }: Pick<DeviceHubOptions, "bus" | "log">,
  old: { deviceId: string; generation: number; connectionId: string | null },
) {
  const msg: ControlMessage = {
    op: "replaced",
    generation: old.generation + 1,
    connectionId: old.connectionId,
  };
  try {
    await bus.publish(deviceChannel(old.deviceId), JSON.stringify(msg));
  } catch {
    log.warn({ deviceId: old.deviceId }, "device generation notification failed");
  }
}

const deviceChannel = (deviceId: string) => `ocw:device:${deviceId}`;
type DiffReply = DiffResultFrame | "unavailable" | null;
const diffChannel = (requestId: string) => `ocw:diff:${requestId}`;
/** ADR-0128: folder names pass through here to the one waiting request; they are never stored. */
const foldersChannel = (requestId: string) => `ocw:folders:${requestId}`;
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
const PROJECT_COMMAND_KINDS: ReadonlySet<string> = new Set<CommandKind>([
  "project.create",
  "scratch.convert",
]);
const isProjectCommand = (row: Pick<DeviceCommandRow, "kind">) => PROJECT_COMMAND_KINDS.has(row.kind);
const isSessionReceipt = (row: Pick<DeviceCommandRow, "kind" | "workSessionId">) =>
  row.workSessionId !== null &&
  row.kind !== "runtime.update" &&
  row.kind !== "folder.command" &&
  row.kind !== "diff.request" &&
  row.kind !== "session.artifact.publish" &&
  !isFileCommand(row) &&
  !isAccountCommand(row) &&
  !isProjectCommand(row);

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
 * `forget` (ADR-0132): tell the device which folders their owner removed from OCW.
 */
type ControlMessage =
  | { op: "flush" }
  | { op: "replaced"; connectionId: string | null; generation: number }
  | { op: "close"; code: number; reason: string }
  | { op: "config" }
  | { op: "browser"; frame: BrowserServerFrame }
  | { op: "terminal"; frame: TerminalFrame }
  | { op: "sources" }
  | { op: "forget"; localIds: string[] };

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

/** Terminal frames waiting for one row check, at most. */
const TERMINAL_QUEUE_MAX = 512;

const terminalColumns = (report: DeviceTerminalReport | undefined) => ({
  terminalVersion: report?.version ?? null,
  terminalAvailable: report?.available ?? false,
  terminalOptIn: report?.optIn ?? false,
});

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
  private readonly pending = new Map<WebSocket, DeviceRef>();
  private readonly reconcileTimer: NodeJS.Timeout;
  private reconciling = false;
  private readonly socketOwners = new WeakMap<WebSocket, string>();
  private readonly offlineTimers = new Map<string, NodeJS.Timeout>();
  private handler: DeviceSessionHandler | null = null;
  private accounts: DeviceAccountHandler | null = null;
  private browsers: DeviceBrowserHandler | null = null;
  private sessionTools: DeviceSessionToolHandler | null = null;
  terminalHandler: DeviceTerminalHandler | null = null;
  private workspaceFactory: DeviceWorkspaceFactory | null = null;
  private connectorsFactory: DeviceConnectorsFactory | null = null;
  private projects: DeviceProjectHandler | null = null;
  private readyListener: ((device: VerifiedDeviceSocket) => Promise<void>) | null = null;
  readonly offlineGraceMs: number;
  private readonly maxFrameBytes: number;
  /** What session start and the device DTO decide compatibility with (07.11 D-04, PD-12, PD-13). */
  readonly runtimeManifest: RuntimeCompatibilityManifest;
  private policySource: RuntimePolicySource | null = null;
  private sourcesProvider: AccountSourcesProvider | null = null;
  private readonly maintenance: MaintenanceDeps;
  private readonly sourcesTimer: NodeJS.Timeout;

  private readonly diffTimeoutMs = 20_000;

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
    // A lost pub/sub notification can leave a silent link open. One bounded
    // scan per tenant closes it. Every actual effect still takes its own lock.
    this.reconcileTimer = setInterval(() => {
      if (!this.reconciling && (this.links.size || this.pending.size)) void this.reconcileConnections();
    }, 2500);
    this.reconcileTimer.unref();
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

  /** ADR-0203: where the frames of the owner's terminals go (the work-terminal module). */
  setTerminalHandler(handler: DeviceTerminalHandler): void {
    this.terminalHandler = handler;
  }

  /** The computers of an organization that hold their link here and can have terminals. */
  terminalDevices(organizationId: string): VerifiedDeviceSocket[] {
    return [...this.links.values()]
      .filter((l) => l.terminals && l.device.organizationId === organizationId)
      .map((l) => l.device);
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

  setWorkspaceMcp(factory: DeviceWorkspaceFactory) {
    this.workspaceFactory = factory;
  }
  workspaceOffer(deviceId: string, sessionId: string, runtime: RuntimeId) {
    const link = this.links.get(deviceId);
    if (link?.pendingHello) return null;
    const offer = link?.workspace?.offer(sessionId, runtime);
    return link && offer ? { device: link.device, ...offer } : null;
  }
  workspaceOn(deviceId: string, socket: WebSocket) {
    const link = this.links.get(deviceId);
    return link?.socket === socket ? link.workspace : undefined;
  }

  /** 07.42-06 (ADR-0117): the connector bridge of every link opened from now on. */
  setConnectorBridge(factory: DeviceConnectorsFactory) {
    this.connectorsFactory = factory;
  }
  connectorsOn(deviceId: string, socket: WebSocket) {
    const link = this.links.get(deviceId);
    return link?.socket === socket ? link.connectors : undefined;
  }

  get sessionToolHandler(): DeviceSessionToolHandler | null {
    return this.sessionTools;
  }

  /** ADR-0185: told once per link, after its hello was applied and what waited for the device was sent. */
  onDeviceReady(listener: (device: VerifiedDeviceSocket) => Promise<void>): void {
    this.readyListener = listener;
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
    const delivery = await deliveryFields(tx, cmd);
    const [row] = await tx
      .insert(deviceCommands)
      .values({
        ...(cmd.id ? { id: cmd.id } : {}),
        organizationId: ctx.organizationId,
        deviceId: cmd.deviceId,
        workSessionId: cmd.workSessionId,
        kind: cmd.kind,
        // Keep the authenticated settings author for replay. Never forward this private field.
        payload:
          cmd.kind === "session.configure" &&
          (cmd.payload.reason === "user" || cmd.payload.reason === "slash_command")
            ? { ...cmd.payload, configurationAuthorId: ctx.userId }
            : { ...cmd.payload, ...delivery },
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

  /** The caller holds the session lock. A runtime event cannot stand in for
   * the separate durable receipt of the launch or a delivered ordinary turn.
   * A refusal before execution still follows the existing failure policy. */
  async readyForPrompt(tx: Tx, deviceId: string, sessionId: string): Promise<boolean> {
    const session = and(
      eq(deviceCommands.organizationId, tenantOf(tx).organizationId),
      eq(deviceCommands.deviceId, deviceId),
      eq(deviceCommands.workSessionId, sessionId),
    );
    const [start] = await tx
      .select({ status: deviceCommands.status, receipt: deviceCommands.ackedAt })
      .from(deviceCommands)
      .where(and(session, eq(deviceCommands.kind, "session.start")))
      .orderBy(desc(deviceCommands.createdAt), desc(deviceCommands.id))
      .limit(1);
    if (start?.status !== "acked" || !start.receipt) return false;
    const [pending] = await tx
      .select({ id: deviceCommands.id })
      .from(deviceCommands)
      .where(
        and(
          session,
          eq(deviceCommands.kind, "prompt"),
          // Only a joined instruction shares the parent's receipt. A steer
          // started as its own turn owns this command's execution grant.
          or(
            sql`${deviceCommands.payload}->>'delivery' is distinct from 'steer'`,
            sql`exists (select 1 from app.work_prompts p
                 where p.organization_id=${deviceCommands.organizationId} and p.work_session_id=${deviceCommands.workSessionId}
                  and p.id::text=${deviceCommands.payload}->>'promptId' and p.dispatched_at=${deviceCommands.createdAt}
                  and p.execution_grant->>'id'=${deviceCommands.id}::text)`,
          ),
          or(
            inArray(deviceCommands.status, ["pending", "sent"]),
            isNull(deviceCommands.ackedAt),
            // A completed turn followed by a refusal is contradictory evidence.
            // Disregard a superseded attempt of a subsequently requeued prompt.
            and(eq(deviceCommands.status, "failed"), endedAttempt(true)),
          ),
        ),
      )
      .limit(1);
    return !pending;
  }

  /**
   * ADR-0210: starts that a connected device has had for a while without an answer are sent once more, with the same id.
   * A runtime that still works on one only answers it on this delivery, and one that had answered says the same again.
   */
  async resendStarts(organizationId: string, minutes: number): Promise<number> {
    const { rows } = await this.opts.db.withTenant({ organizationId, userId: null }, (tx) =>
      tx.execute<{ device_id: string }>(sql`
        update app.device_commands c set status='pending'
          from app.work_sessions s, app.devices d
         where c.organization_id=${organizationId}::uuid and c.kind='session.start' and c.status='sent'
           and c.error is null and c.sent_at<now()-make_interval(mins=>${minutes})
           and s.organization_id=c.organization_id and s.id=c.work_session_id and s.status='provisioning'
           and d.organization_id=c.organization_id and d.id=c.device_id and d.status='online' and d.revoked_at is null
        returning c.device_id`),
    );
    for (const id of new Set(rows.map((row) => row.device_id))) await this.requestFlush(id);
    return rows.length;
  }

  /** Ask the instance holding the device socket (maybe this one) to send pending commands. */
  async requestFlush(deviceId: string): Promise<void> {
    if (this.links.has(deviceId)) return this.flush(deviceId, false);
    await this.publishControl(deviceId, { op: "flush" });
  }

  /** Track the upgrade before issuing a challenge. A pending connection
   * has no command or reply authority and cannot supersede the live link. */
  watchPending(device: DeviceRef, socket: WebSocket): () => void {
    this.pending.set(socket, device);
    let cancel: (() => Promise<void>) | undefined;
    const forget = () => {
      this.pending.delete(socket);
      const stop = cancel;
      cancel = undefined;
      void stop?.().catch(() => {});
    };
    socket.once("close", forget);
    void this.opts.bus
      .subscribe(deviceChannel(device.deviceId), (raw) => {
        if (!this.pending.has(socket)) return;
        let msg: ControlMessage;
        try {
          msg = JSON.parse(raw) as ControlMessage;
        } catch {
          return;
        }
        if (
          msg.op === "close" ||
          (msg.op === "replaced" && (device.binding?.generation ?? 0) < msg.generation)
        )
          socket.close(4403, "device rejected");
      })
      .then((stop) => {
        cancel = stop;
        if (!this.pending.has(socket)) forget();
      })
      .catch(() => {
        this.opts.log.warn({ deviceId: device.deviceId }, "pending device notification unavailable");
      });
    return forget;
  }

  private async reconcileConnections(): Promise<void> {
    this.reconciling = true;
    try {
      const tenants = new Map<string, Map<WebSocket, DeviceRef>>();
      const add = (socket: WebSocket, d: DeviceRef) => {
        const sockets = tenants.get(d.organizationId) ?? new Map<WebSocket, DeviceRef>();
        sockets.set(socket, d);
        tenants.set(d.organizationId, sockets);
      };
      for (const [socket, d] of this.pending) add(socket, d);
      for (const { device, socket } of this.links.values()) add(socket, device);
      for (const [organizationId, sockets] of tenants) {
        const ids = [...new Set([...sockets.values()].map((d) => d.deviceId))];
        const live = new Map<
          string,
          { owner: string; generation: number; key: string | null; connection: string | null }
        >();
        try {
          for (let offset = 0; offset < ids.length; offset += 256) {
            const rows = await this.opts.db.withTenant({ organizationId, userId: null }, (tx) =>
              tx
                .select({
                  id: devices.id,
                  owner: devices.ownerUserId,
                  generation: devices.keyGeneration,
                  key: devices.keyFingerprint,
                  connection: devices.currentConnectionId,
                })
                .from(devices)
                .where(
                  and(
                    eq(devices.organizationId, organizationId),
                    inArray(devices.id, ids.slice(offset, offset + 256)),
                    isNull(devices.revokedAt),
                  ),
                ),
            );
            for (const row of rows) live.set(row.id, row);
          }
        } catch {
          this.opts.log.warn({ organizationId }, "device reconciliation deferred");
          continue;
        }
        for (const [socket, d] of sockets) {
          if (socket.readyState !== 1) continue;
          const row = live.get(d.deviceId);
          if (
            !row ||
            row.owner !== d.ownerUserId ||
            row.generation !== (d.binding?.generation ?? 0) ||
            row.key !== (d.binding?.keyId ?? null)
          ) {
            socket.close(4403, "device rejected");
          } else if (
            d.binding &&
            this.links.get(d.deviceId)?.socket === socket &&
            row.connection !== d.binding.connectionId
          ) {
            // This socket may have claimed the row since the batched read.
            // Confirm under lock before retiring a possibly newer connection.
            await this.withCurrentSocket(d, socket);
          }
        }
      }
    } finally {
      this.reconciling = false;
    }
  }

  /** A successful revocation always reaches local peers. Other replicas
   * reconcile against the committed row even if publication fails. */
  async disconnect(deviceId: string, code: number, reason: string): Promise<void> {
    this.links.get(deviceId)?.socket.close(code, reason);
    for (const [socket, d] of this.pending) if (d.deviceId === deviceId) socket.close(code, reason);
    try {
      await this.publishControl(deviceId, { op: "close", code, reason });
    } catch {
      this.opts.log.warn({ deviceId }, "device revocation notification failed");
    }
  }

  /** Bind both sides of a private read to the same current owner, key and connection across API replicas. */
  async diffTarget(tx: Tx, perms: PermissionService, deviceId: string) {
    const live = await lockLiveDevice(tx, perms, deviceId);
    if (!live?.connectionId) return null;
    return {
      deviceId,
      ownerUserId: live.ownerUserId,
      connectionId: live.connectionId,
      generation: live.generation,
      keyId: live.keyId,
    };
  }

  sessionFileBinding(
    tx: Tx,
    perms: PermissionService,
    where: Pick<SessionFileTarget, "deviceId" | "projectId" | "sessionId">,
  ) {
    return sessionFileBinding(this.opts.bus, tx, perms, where);
  }

  awaitingFileResume(deviceId: string) {
    const link = this.links.get(deviceId);
    return !!link && !link.filesReady;
  }

  sessionFileTarget(
    tx: Tx,
    perms: PermissionService,
    where: Pick<SessionFileTarget, "deviceId" | "projectId" | "sessionId">,
  ) {
    return sessionFileTarget(this.opts.bus, tx, perms, where);
  }

  /** A command may use only this process's ready socket and its confirmed checkout. */
  liveArtifactTarget(device: DeviceRef, sessionId: string, requesterId: string) {
    const link = this.links.get(device.deviceId);
    return link?.device === device ? (link.files?.artifactTarget(sessionId, requesterId) ?? null) : null;
  }

  private pendingFileRequests = 0;
  async lookupSessionFiles(
    perms: PermissionService,
    target: SessionFileTarget,
    query: SessionFilesQueryFrame["query"],
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ) {
    if (this.pendingFileRequests >= 32) return null;
    this.pendingFileRequests++;
    try {
      return await lookupSessionFiles(this.opts, perms, target, query, options);
    } finally {
      this.pendingFileRequests--;
    }
  }

  /** Called only by the owning service's committed admission or confirmed live inventory. */
  async confirmSessionFiles(device: DeviceRef, sessionId: string, projectId: string, generation: string) {
    const link = this.links.get(device.deviceId);
    if (link?.device !== device || !this.isCurrentSocket(device.deviceId, link.socket)) return;
    await link.files?.confirm(sessionId, projectId, generation).catch(() => link.files?.close());
  }

  /** Never hold the ordered handler while waiting for the host to validate its
   * file. This request has no command row, replay, relay to a replacement or cursor. */
  onSessionEditorClaim(
    core: Core,
    perms: PermissionService,
    device: VerifiedDeviceSocket,
    socket: WebSocket,
    frame: SessionEditorClaimFrame,
  ): boolean {
    const link = this.links.get(device.deviceId);
    const current = () =>
      link?.device === device &&
      link.socket === socket &&
      link.phase === "ready" &&
      this.links.get(device.deviceId) === link &&
      this.isCurrentSocket(device.deviceId, socket);
    const editor = link?.editor;
    if (!editor || !current()) return false;
    const { type: _, ...claim } = frame;
    const reply = (accepted: boolean) =>
      this.withCurrentSocket(device, socket, () => {
        if (current()) this.send(socket, { ...claim, type: "session.editor.receipt", accepted });
      });
    if (editor.pending >= 4) return false;
    editor.pending++;
    void consumeSessionEditorIntent({ core, hub: this, perms }, device, claim)
      .then(reply, () => reply(false))
      .finally(() => {
        editor.pending--;
      });
    return true;
  }

  onSessionFilesResult(device: VerifiedDeviceSocket, socket: WebSocket, frame: SessionFilesResultFrame) {
    const link = this.links.get(device.deviceId);
    if (link?.device === device && link.phase === "ready" && this.isCurrentSocket(device.deviceId, socket))
      link.files?.result(frame);
  }

  /** Subscribe before enqueue, and unsubscribe even when authorization or enqueue fails. */
  async waitForDiff(requestId: string, sessionId: string) {
    const { promise, resolve } = Promise.withResolvers<DiffReply>();
    const stop = await this.opts.bus.subscribe(diffChannel(requestId), (msg) => {
      if (msg === "unavailable") return resolve("unavailable");
      let value: unknown;
      try {
        value = JSON.parse(msg);
      } catch {
        return;
      }
      const result = DiffResultFrameSchema.safeParse(value);
      if (result.success && result.data.requestId === requestId && result.data.sessionId === sessionId)
        resolve(result.data);
    });
    return {
      wait: async () => {
        const timeout = setTimeout(() => resolve(null), this.diffTimeoutMs);
        try {
          return await promise;
        } finally {
          clearTimeout(timeout);
        }
      },
      close: stop,
    };
  }

  /** ADR-0128: subscribe before enqueueing `folders.list`; `wait` answers null when the device did not. */
  async waitForFolders(requestId: string) {
    const { promise, resolve } = Promise.withResolvers<FoldersListResult | null>();
    const close = await this.opts.bus.subscribe(foldersChannel(requestId), (msg) => {
      try {
        const result = FoldersListResult.safeParse(JSON.parse(msg));
        if (result.success) resolve(result.data);
      } catch {
        // Not an answer: keep waiting.
      }
    });
    return {
      wait: async (timeoutMs: number) => {
        const timeout = setTimeout(() => resolve(null), timeoutMs);
        try {
          return await promise;
        } finally {
          clearTimeout(timeout);
        }
      },
      close,
    };
  }

  /** ADR-0128: only the answer to an open `folders.list` of this very device reaches the waiting request. */
  async onFoldersListResult(device: VerifiedDeviceSocket, frame: FoldersListResultFrame): Promise<void> {
    const [command] = await this.opts.db.withTenant(
      { organizationId: device.organizationId, userId: null },
      async (tx) => {
        await assertCurrentDeviceAuthority(tx, device);
        return tx
          .select({ id: deviceCommands.id })
          .from(deviceCommands)
          .where(
            and(
              eq(deviceCommands.id, frame.requestId),
              eq(deviceCommands.deviceId, device.deviceId),
              eq(deviceCommands.kind, "folders.list"),
              inArray(deviceCommands.status, ["pending", "sent"]),
            ),
          );
      },
    );
    if (command) await this.publishFolders(command.id, frame.result);
  }

  private async publishFolders(requestId: string, result: FoldersListResult): Promise<void> {
    await this.opts.bus.publish(foldersChannel(requestId), JSON.stringify(result));
  }

  private cancelDiff(link: LocalLink, id: string) {
    const pending = link.diffs.get(id);
    link.diffs.delete(id);
    if (pending?.viewer) void this.opts.bus.publish(diffChannel(id), "unavailable").catch(() => undefined);
  }

  private cancelDiffs(link: LocalLink) {
    for (const id of link.diffs.keys()) this.cancelDiff(link, id);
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

  /** The caller still locks the device and project and resolves the requesting actor. Return no writer ids. */
  checkoutConnection(deviceId: string) {
    const link = this.links.get(deviceId);
    if (!link?.device.binding || !link.checkoutStarts || !link.checkoutWriters || link.phase !== "ready")
      return null;
    const writers = link.checkoutWriters;
    const current = () => this.links.get(deviceId) === link && this.isReadySocket(deviceId, link.socket);
    if (!current()) return null;
    return {
      device: link.device,
      binding: link.device.binding,
      current,
      check: (tx: Tx) => this.lockCurrentSocket(tx, link.device, link.socket),
      occupied: (projectId: string) => {
        for (const writer of writers.values())
          if (writer.projectId === projectId) return { committed: writer.committed };
        return null;
      },
    };
  }

  /** Restore only the sessions the current signed peer reported as still alive on resume. */
  restoreCheckout(device: DeviceRef, sessionId: string, projectId: string, committed: boolean) {
    const link = this.links.get(device.deviceId);
    if (link?.device === device) link.checkoutWriters?.set(sessionId, { projectId, committed });
  }

  folderConnection(deviceId: string) {
    const link = this.links.get(deviceId);
    if (link?.socket.readyState !== 1 || link.pendingHello || !link.folders) return null;
    const capabilities = link.folders;
    const current = () => this.isCurrentSocket(deviceId, link.socket) && link.folders === capabilities;
    return {
      id: link.folderLinkId,
      confirmed: (folderId: string, revision: number) =>
        current() && link.folderRevisions.get(folderId) === revision,
      confirm: (folderId: string, revision: number) => {
        if (current() && revision > (link.folderRevisions.get(folderId) ?? 0))
          link.folderRevisions.set(folderId, revision);
      },
      capabilities,
      proxy: link.modelProxy,
      current,
    };
  }

  isCurrentSocket(deviceId: string, socket: WebSocket) {
    const phase = this.links.get(deviceId)?.phase;
    return phase !== "parking" && phase !== "parked" && this.ownsSocket(deviceId, socket);
  }

  /** Every frame of a device passes here first: from now on its prompts have the platform's ids (`delivery-id.ts`). */
  readPromptIds(device: DeviceRef, socket: WebSocket, frame: unknown): void {
    const named = canonicalPromptIds(frame);
    const link = this.links.get(device.deviceId);
    if (!named || link?.socket !== socket) return;
    link.deliveryIds.delete(named.promptId);
    if (named.promptId === named.asDelivered) return;
    if (link.deliveryIds.size >= MAX_DELIVERY_IDS)
      link.deliveryIds.delete(link.deliveryIds.keys().next().value!);
    link.deliveryIds.set(named.promptId, named.asDelivered);
  }

  /** Proof remains valid for the park transaction after dispatch has been fenced. */
  ownsSocket(deviceId: string, socket: WebSocket) {
    const link = this.links.get(deviceId);
    if (link?.socket !== socket || socket.readyState !== 1) return false;
    if (link.device.expiresAt !== undefined && Date.now() >= link.device.expiresAt) {
      socket.close(4401, "credential expired");
      return false;
    }
    return true;
  }

  /** Redis shortens handover. Only the locked identity can authorize a bound socket's effect. */
  async lockCurrentSocket(tx: Tx, device: DeviceRef, socket: WebSocket): Promise<boolean> {
    if (!this.isCurrentSocket(device.deviceId, socket) || this.links.get(device.deviceId)?.device !== device)
      return false;
    try {
      await assertCurrentDeviceAuthority(tx, device, "socket");
      return this.isCurrentSocket(device.deviceId, socket);
    } catch (err) {
      if (!(err instanceof DeviceAuthorityLost)) throw err;
      socket.close(err.code, "device authority lost");
      return false;
    }
  }

  /** Perform a synchronous write under a short lock. Never await a network response inside it. */
  async withCurrentSocket(
    device: DeviceRef,
    socket: WebSocket,
    write?: (() => SendResult) | (() => void),
    issuing?: DeviceCommandRow,
    fence?: {
      current?(): boolean;
      artifact?: CommandGuard["artifact"];
      allowed(tx: Tx): Promise<boolean>;
      deny(tx: Tx): Promise<void>;
    },
  ): Promise<boolean> {
    if (!this.isCurrentSocket(device.deviceId, socket)) return false;
    try {
      const authorized = await this.opts.db.withTenant(
        {
          organizationId: device.organizationId,
          userId: issuing?.kind === "session.artifact.publish" ? (fence?.artifact?.actorId ?? null) : null,
        },
        async (tx) => {
          if (!(await this.lockCurrentSocket(tx, device, socket))) return false;
          // Serialize an actual launch/turn write and its sent marker with a fast peer's ack.
          // A command still being hydrated must not accept a receipt or a prompt event.
          if (issuing) {
            // Lock order is device, session, authority and then the command. No remote work here.
            const allowed = !fence || (await fence.allowed(tx));
            const [current] = await tx
              .select({ id: deviceCommands.id, ...(fence ? { payload: deviceCommands.payload } : {}) })
              .from(deviceCommands)
              .where(
                and(
                  eq(deviceCommands.id, issuing.id),
                  eq(deviceCommands.deviceId, device.deviceId),
                  eq(deviceCommands.kind, issuing.kind),
                  issuing.workSessionId ? eq(deviceCommands.workSessionId, issuing.workSessionId) : undefined,
                  eq(deviceCommands.status, issuing.status),
                  issuing.kind === "prompt" ? sql`not ${endedAttempt()}` : undefined,
                ),
              )
              .for("update");
            if (!current || !this.isCurrentSocket(device.deviceId, socket)) return true;
            assertLockedSocketCurrent(device);
            if (
              fence &&
              (!allowed ||
                (fence.current && !fence.current()) ||
                (fence.artifact && !fence.artifact.current()) ||
                canonicalJson(current.payload) !== canonicalJson(issuing.payload))
            ) {
              await fence.deny(tx);
              return true;
            }
          }
          const result = write?.();
          if (issuing?.status === "pending" && result === "sent")
            await tx
              .update(deviceCommands)
              .set({ status: "sent", sentAt: sql`now()` })
              .where(eq(deviceCommands.id, issuing.id));
          return true;
        },
      );
      return authorized && this.isCurrentSocket(device.deviceId, socket);
    } catch (err) {
      if (err instanceof DeviceAuthorityLost) socket.close(err.code, "device authority lost");
      else socket.close(1011, "device authorization unavailable");
      return false;
    }
  }

  isReadySocket(deviceId: string, socket: WebSocket) {
    return this.isCurrentSocket(deviceId, socket) && this.links.get(deviceId)?.phase !== "handshake";
  }

  controlTargets(deviceId: string) {
    const link = this.links.get(deviceId);
    return !!link?.controlTargets && link.phase === "ready" && this.isCurrentSocket(deviceId, link.socket);
  }

  /** ADR-0135: whether the device connected here can load its owner's own agent setup. */
  loadsPersonalSetup(deviceId: string): boolean {
    return this.links.get(deviceId)?.personalSetup === true;
  }

  /** ADR-0186: whether the device connected here holds a read-only session to reading. */
  runsReadOnly(deviceId: string): boolean {
    return this.links.get(deviceId)?.readOnly === true;
  }

  isConnectedHere(deviceId: string, expected?: { connectionId: string; generation: number }): boolean {
    const link = this.links.get(deviceId);
    return (
      !!link &&
      this.isReadySocket(deviceId, link.socket) &&
      (!expected ||
        (link.device.binding?.connectionId === expected.connectionId &&
          link.device.binding.generation === expected.generation))
    );
  }

  /**
   * 07.13 (PD-16, P7), 07.13.1.1 (PD-09), 07.13.1.1.2 (D-06): a frame answering a request on `socket` (the
   * `browser.signin.state`, `session.rename.result`, `session.settle.result` or `session.child.result` reply), sent on
   * that socket only: validated with its own schema (throws otherwise) and size-checked like every frame. Never queued,
   * never published, never logged (a sign-in state is the only frame carrying a storage state).
   */
  replyOn(
    socket: WebSocket,
    frame: BrowserServerFrame | SessionRenameResultFrame | SessionSettleResultFrame | SessionChildResultFrame,
  ): SendResult {
    const parsed =
      frame.type === "session.rename.result"
        ? SessionRenameResultFrame.parse(frame)
        : frame.type === "session.settle.result"
          ? SessionSettleResultFrame.parse(frame)
          : frame.type === "session.child.result"
            ? SessionChildResultFrame.parse(frame)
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

  private async sendBrowserLocal(link: LocalLink, frame: BrowserServerFrame): Promise<BrowserSendResult> {
    if (!this.isReadySocket(link.device.deviceId, link.socket)) return "closed";
    if (!link.browser) return "unsupported";
    let result: BrowserSendResult = "closed";
    await this.withCurrentSocket(link.device, link.socket, () => {
      result = this.send(link.socket, frame);
    });
    return result;
  }

  /**
   * ADR-0203: one terminal frame to the device, wherever its link is. Ephemeral like a browser frame: never queued in
   * the database, never logged (it carries what a person typed). One to a device that announced no terminals is dropped.
   */
  async sendTerminalFrame(deviceId: string, frame: TerminalFrame): Promise<void> {
    const parsed = TerminalFrame.parse(frame);
    const local = this.links.get(deviceId);
    if (local) this.sendTerminalLocal(local, parsed);
    else await this.publishControl(deviceId, { op: "terminal", frame: parsed });
  }

  private sendTerminalLocal(link: LocalLink, frame: TerminalFrame): void {
    const t = link.terminals;
    if (!t || t.queue.length >= TERMINAL_QUEUE_MAX || !this.isReadySocket(link.device.deviceId, link.socket))
      return;
    t.queue.push(frame);
    if (t.sending) return;
    t.sending = true;
    void (async () => {
      try {
        while (t.queue.length)
          if (
            !(await this.withCurrentSocket(link.device, link.socket, () => {
              for (const f of t.queue.splice(0)) this.send(link.socket, f);
            }))
          )
            break;
      } catch (err) {
        this.opts.log.warn(
          { deviceId: link.device.deviceId, error: (err as Error | undefined)?.name },
          "terminal frame not sent",
        );
      } finally {
        t.queue.length = 0;
        t.sending = false;
      }
    })();
  }

  // ------------------------------------------------------------------ link lifecycle (used by link.ts)

  /** Register a socket after a valid hello. Replaces (closes) an older socket of the same device. */
  async attach(
    device: VerifiedDeviceSocket,
    socket: WebSocket,
    hello: HelloFrame,
    previousConnection?: string | null,
  ): Promise<void> {
    const timer = this.offlineTimers.get(device.deviceId);
    if (timer) clearTimeout(timer);
    this.offlineTimers.delete(device.deviceId);

    const previous = this.links.get(device.deviceId);
    const link: LocalLink = {
      device,
      socket,
      phase: "handshake",
      diffs: new Map(),
      ...(device.binding && hello.checkout === DEVICE_CHECKOUT_VERSION ? { checkoutWriters: new Map() } : {}),
      ...(hello.resume ? { pendingHello: hello } : {}),
      ...(device.binding && hello.park === DEVICE_PARK_VERSION ? { parkRequestId: randomUUID() } : {}),
      eventReceipts: !!hello.resume && hello.eventReceipts === DEVICE_EVENT_RECEIPTS_VERSION,
      controlTargets: !!device.binding && hello.controlTargets === 1,
      deliveryIds: new Map(),
      terminalOutput: !!(
        device.binding &&
        hello.controlTargets &&
        hello.resume &&
        hello.eventReceipts &&
        hello.terminalOutput
      ),
      ...(device.binding &&
      hello.controlTargets &&
      hello.resume &&
      hello.eventReceipts &&
      hello.assistantSegments
        ? { assistantGaps: new Map<string, AssistantResend>() }
        : {}),
      sending: Promise.resolve(),
      stopListening: async () => {},
      browser: hello.browser !== undefined,
      ...(device.binding && hello.terminals ? { terminals: { queue: [], sending: false } } : {}),
      modelProxy: hello.modelProxy !== undefined,
      personalSetup: hello.personalSetup !== undefined,
      readOnly: hello.readOnly !== undefined,
      scratch: hello.scratch === true && hello.device.host === "service",
      folderLinkId: randomUUID(),
      folderRevisions: new Map(),
      folders: folderHandshake(hello),
    };
    // Reserve the new socket before awaiting cleanup. A later hello must
    // always be able to replace this one, even during a slow unsubscribe.
    this.links.set(device.deviceId, link);
    this.socketOwners.set(socket, device.deviceId);
    if (device.binding) {
      // Target precisely the connection superseded under the row lock. Delivery can be reordered across replicas.
      void this.publishControl(device.deviceId, {
        op: "replaced",
        connectionId: previousConnection ?? null,
        generation: device.binding.generation,
      }).catch(() => {
        this.opts.log.warn({ deviceId: device.deviceId }, "device handover notification failed");
      });
    }
    if (previous && previous.socket !== socket) {
      this.cancelDiffs(previous);
      previous.files?.close();
      previous.workspace?.close();
      previous.connectors?.close();
      if (device.binding && previous.device.binding?.generation !== device.binding.generation)
        previous.socket.close(4403, "device identity replaced");
      else previous.socket.close(4409, "replaced by a newer connection");
      await previous.stopListening().catch(() => {});
      if (!this.isCurrentSocket(device.deviceId, socket)) return;
    }
    // An answer names the prompt as the device wrote it in the question.
    const asDelivered = <F extends ServerToDeviceFrame>(frame: F): F => {
      const id =
        "promptId" in frame && typeof frame.promptId === "string" && link.deliveryIds.get(frame.promptId);
      return id ? { ...frame, promptId: id } : frame;
    };
    if (this.workspaceFactory) {
      const current = () => this.isReadySocket(device.deviceId, socket);
      link.workspace = this.workspaceFactory(device, hello, current, (frame) => {
        if (!current()) return;
        const parsed =
          frame.type === "workspace.mcp.result"
            ? WorkspaceMcpResultFrame.safeParse(frame)
            : WorkspaceMcpRevokeFrame.safeParse(frame);
        // The workspace relay has already locked and checked the device and
        // prompt. Queue the frame synchronously before that transaction exits.
        if (parsed.success && current()) this.send(socket, asDelivered(parsed.data));
      });
    }
    if (this.connectorsFactory) {
      const current = () => this.isReadySocket(device.deviceId, socket);
      link.connectors = this.connectorsFactory(device, hello, current, (frame) => {
        if (!current()) return;
        // The strict schemas refuse any extra key, so nothing but an answer or a revocation leaves here.
        const parsed =
          frame.type === "connector.result"
            ? ConnectorResultFrame.safeParse(frame)
            : ConnectorRevokeFrame.safeParse(frame);
        if (parsed.success && current()) this.send(socket, asDelivered(parsed.data));
      });
    }
    link.stopListening = await this.opts.bus.subscribe(deviceChannel(device.deviceId), (msg) => {
      if (this.links.get(device.deviceId) !== link) return;
      let control: ControlMessage;
      try {
        control = JSON.parse(msg) as ControlMessage;
      } catch {
        return;
      }
      if (control.op === "flush") void this.flush(device.deviceId, false);
      else if (control.op === "replaced") {
        if (!device.binding || device.binding.generation < control.generation)
          socket.close(4403, "device identity replaced");
        else if (device.binding.connectionId === control.connectionId)
          socket.close(4409, "replaced by a newer connection");
      } else if (control.op === "close") socket.close(control.code, control.reason);
      else if (control.op === "config") void this.sendRuntimeConfig(link);
      else if (control.op === "sources") void this.sendAccountSources(link);
      else if (control.op === "forget")
        void this.withCurrentSocket(device, socket, () =>
          this.send(socket, { type: "projects.ack", projects: [], forget: control.localIds }),
        ).catch(() => this.opts.log.warn({ deviceId: device.deviceId }, "removed folders not announced"));
      else if (control.op === "browser") {
        // Re-checked here: only a well-formed browser frame, and only to a device that announced a browser (PD-20).
        const frame = BrowserServerFrame.safeParse(control.frame);
        if (frame.success) void this.sendBrowserLocal(link, frame.data);
      } else if (control.op === "terminal") {
        const frame = TerminalFrame.safeParse(control.frame);
        if (frame.success) this.sendTerminalLocal(link, frame.data);
      }
    });

    if (!this.isCurrentSocket(device.deviceId, socket)) {
      await link.stopListening().catch(() => {});
      return;
    }
    // The ordered handler must return so it can read the next frame. An unconfirmed
    // hello cannot publish presence, change capabilities or decide which sessions survived.
    if (hello.resume) {
      // Revocation could have committed between the authenticated upgrade and subscription.
      // Wait out a concurrent writer before disclosing the welcome on this socket.
      const [live] = await this.opts.db.withTenant(
        { organizationId: device.organizationId, userId: null },
        (tx) => tx.select({ id: devices.id }).from(devices).where(liveDevice(device)).for("share"),
      );
      if (!this.isCurrentSocket(device.deviceId, socket)) return;
      if (!live) {
        socket.close(4403, "device revoked");
        return;
      }
      await this.withCurrentSocket(device, socket, () => this.welcome(link, hello));
      return;
    }
    await this.initialize(link, hello);
  }

  private welcome(link: LocalLink, hello: HelloFrame): void {
    const { device, socket } = link;
    const checkout = hello.checkout === DEVICE_CHECKOUT_VERSION;
    if (
      checkout &&
      device.binding &&
      link.eventReceipts &&
      hello.sessionFiles === DEVICE_SESSION_FILES_VERSION
    ) {
      link.files = new SessionFileSocket(
        this.opts.bus,
        device,
        hello.promptFileRefs === DEVICE_PROMPT_FILE_REFS_VERSION,
        hello.resume === 1 && hello.sessionArtifacts === DEVICE_SESSION_ARTIFACTS_VERSION,
        () => link.phase === "ready" && this.isCurrentSocket(device.deviceId, socket),
        (action) => this.withCurrentSocket(device, socket, action),
        (frame) => this.send(socket, frame) === "sent",
        (ids) => this.handler?.onFileAccessChanged?.(device, ids),
      );
    }
    if (link.files && offersSessionEditor(hello)) link.editor = { pending: 0 };
    const sent = this.send(socket, {
      type: "welcome",
      ...(checkout ? { checkout: DEVICE_CHECKOUT_VERSION } : {}),
      ...(link.files ? { sessionFiles: DEVICE_SESSION_FILES_VERSION } : {}),
      ...(link.editor ? { sessionEditor: DEVICE_SESSION_EDITOR_VERSION } : {}),
      ...(link.files?.sessionArtifacts ? { sessionArtifacts: DEVICE_SESSION_ARTIFACTS_VERSION } : {}),
      ...(link.files?.promptFileRefs ? { promptFileRefs: DEVICE_PROMPT_FILE_REFS_VERSION } : {}),
      drain: 1,
      ...(hello.resume ? { resume: hello.resume } : {}),
      ...(offersPromptOrigin(hello) ? { promptOrigin: 1 as const } : {}),
      ...(link.controlTargets ? { controlTargets: 1 as const } : {}),
      ...(link.assistantGaps ? { assistantSegments: 1 as const } : {}),
      ...(link.terminalOutput ? { terminalOutput: 1 as const } : {}),
      ...(link.eventReceipts && hello.promptReceipts ? { promptReceipts: 1 as const } : {}),
      ...(device.binding && link.eventReceipts && hello.replayBoundary ? { replayBoundary: 1 as const } : {}),
      ...(link.eventReceipts ? { eventReceipts: DEVICE_EVENT_RECEIPTS_VERSION } : {}),
      ...(link.parkRequestId
        ? { park: { version: DEVICE_PARK_VERSION, requestId: link.parkRequestId } }
        : {}),
      deviceId: device.deviceId,
      organizationId: device.organizationId,
      ...(link.folders ? { folderLinkId: link.folderLinkId } : {}),
    });
    if (sent !== "sent") socket.close(1011, "welcome failed");
    else if (checkout && this.isCurrentSocket(device.deviceId, socket)) link.checkoutStarts = new Map();
  }

  /** Runs in socket order. Fence all other writers before waiting for the device or any session lock. */
  async park(device: VerifiedDeviceSocket, socket: WebSocket, frame: ParkFrame): Promise<boolean> {
    const link = this.links.get(device.deviceId);
    const handler = this.handler;
    if (
      !device.binding ||
      !handler ||
      link?.device !== device ||
      link.phase !== "ready" ||
      link.parkRequestId !== frame.requestId ||
      !this.isCurrentSocket(device.deviceId, socket)
    )
      return false;

    delete link.parkRequestId;
    link.phase = "parking";
    link.files?.close();
    const tenant = { organizationId: device.organizationId, userId: null };
    try {
      await this.opts.db.withTenant(tenant, async (tx) => {
        await assertCurrentDeviceAuthority(tx, device, "socket", "update");
        const [changed] = await tx
          .update(devices)
          .set({ status: "offline" })
          .where(and(liveDevice(device), eq(devices.status, "online")))
          .returning({ id: devices.id });
        if (!changed) throw new DeviceAuthorityLost(4409);
        await this.publishOffline(tx, device);
        await handler.onOffline(device, tx);
        await assertCurrentDeviceAuthority(tx, device, "socket", "update");
      });
      // Hold the committed connection id through a fresh authority check. A replacement that
      // wins between transactions must never receive or authorize the old receipt.
      await this.opts.db.withTenant(tenant, async (tx) => {
        await assertCurrentDeviceAuthority(tx, device, "socket", "update");
        const [retired] = await tx
          .update(devices)
          .set({ currentConnectionId: null })
          .where(and(liveDevice(device), eq(devices.status, "offline")))
          .returning({ id: devices.id });
        if (!retired) throw new DeviceAuthorityLost(4409);
        if (this.send(socket, { type: "park.ack", requestId: frame.requestId }) !== "sent")
          throw new Error("Park acknowledgement unavailable");
      });
      link.phase = "parked";
      socket.close(1000, "parked");
    } catch (err) {
      socket.close(err instanceof DeviceAuthorityLost ? err.code : 1011, "park failed");
    }
    return true;
  }

  async resume(device: VerifiedDeviceSocket, socket: WebSocket, frame: ResumeFrame): Promise<void> {
    const link = this.links.get(device.deviceId);
    if (!link || !this.isCurrentSocket(device.deviceId, socket)) return;
    const hello = link.pendingHello;
    if (
      !hello ||
      (frame.retained !== undefined && !link.eventReceipts) ||
      (frame.retainedThrough !== undefined &&
        (!hello.replayBoundary || !device.binding || !link.eventReceipts)) ||
      (hello.replayBoundary && device.binding && frame.retained?.length && !frame.retainedThrough) ||
      (frame.checkouts !== undefined && !link.files)
    ) {
      socket.close(4426, "unexpected resume");
      return;
    }
    delete link.pendingHello;
    // Omission explicitly supersedes the hello snapshot too. It does not report an empty device.
    await this.initialize(link, {
      ...hello,
      sessions: frame.sessions,
      retained: frame.retained,
      retainedThrough: frame.retainedThrough,
      ...(frame.checkouts ? { checkouts: frame.checkouts } : {}),
    });
  }

  private async initialize(
    link: LocalLink,
    hello: HelloFrame & Pick<ResumeFrame, "retained" | "retainedThrough" | "checkouts">,
  ): Promise<void> {
    const { device, socket } = link;
    const current = () => this.isCurrentSocket(device.deviceId, socket);
    const runtimes = hello.runtimes;
    const tenant = { organizationId: device.organizationId, userId: null };
    const previousHost = await this.opts.db.withTenant(tenant, async (tx) => {
      await assertCurrentDeviceAuthority(tx, device, "socket", "update");
      const [before] = await tx
        .select({ status: devices.status, host: devices.hostKind })
        .from(devices)
        .where(liveDevice(device))
        .for("update");
      if (!current()) return;
      if (!before) {
        socket.close(4403, "device revoked");
        return;
      }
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
          usageReceipts: hello.usageReceipts ?? null,
          // 07.13 (D-19, PD-20): from the device's own hello only; absent (an older daemon) = no browser, and the API
          // never sends that device a browser grant or frame. The opt-in is its owner's local switch (D-10).
          folderCapabilities: link.folders ?? null,
          browserVersion: hello.browser?.version ?? null,
          browserOptIn: hello.browser?.optIn ?? false,
          // ADR-0203: likewise only from the device's own hello.
          ...terminalColumns(device.binding ? hello.terminals : undefined),
          // ADR-0045: likewise only from the device's own hello; null never gets a prompt file.
          promptFilesVersion: hello.promptFiles ?? null,
          // 07.27 (D-23): likewise only from the device's own hello; null (an older daemon) never gets a `skills` field,
          // and the session view reads it as "Update the runtime to use skills".
          skillsVersion: hello.skills ?? null,
          // ADR-0186: likewise. A start is refused where it is null, and never sent where the link did not announce it.
          readOnlyVersion: hello.readOnly ?? null,
          // 07.22 (D-04): likewise only from the device's own hello; null never gets a `project.create`. Whether a root
          // is set up, never which one (principle 7).
          ...projectCreateColumns(hello.projectCreate),
          // ADR-0128: likewise only from the device's own hello.
          projectFoldersSupported: hello.projectCreate !== undefined && hello.projectFolders !== undefined,
          supportsScratch: hello.scratch === true && hello.device.host === "service",
        })
        .where(eq(devices.id, device.deviceId));
      await this.opts.realtime.appendEvent(tx, `org:${device.organizationId}`, EventTypes.deviceUpdated, {
        deviceId: device.deviceId,
        status: "online",
        changed: before.status !== "online",
      });
      if (!current()) throw new Error("Device link replaced");
      return before.host;
    });
    if (!current()) return;
    if (!hello.resume) {
      // Existing peers become ready on welcome and expect configuration immediately after it.
      await this.withCurrentSocket(device, socket, () => this.welcome(link, hello));
      if (!current()) return;
      await this.sendInitialization(link);
      if (!current()) return;
    }
    if ((previousHost === "service" || hello.device.host === "service") && !link.folders?.service) {
      await this.handler?.onFolderServiceUnavailable?.(device);
      if (!current()) return;
    }
    if (!(await this.withCurrentSocket(device, socket))) return;
    const cursors = await this.handler?.onHello(device, hello, current, (id, wait) => {
      link.deferred ??= new Map();
      link.deferred.set(id, wait);
    });
    if (!current()) return;
    if (hello.resume) {
      // A sent turn can finish across a broken link even when the author no
      // longer has permission to run it. Request its original result by ID.
      // No work, payload or grant is delivered by this part of resume.
      const promptReceipts =
        link.eventReceipts && hello.promptReceipts && hello.sessions?.length
          ? await this.pendingPromptReceipts(device, hello.sessions)
          : [];
      if (!current()) return;
      const reply = ResumeAckFrame.safeParse({
        ...(promptReceipts.length ? { promptReceipts } : {}),
        type: "resume.ack",
        ...(link.eventReceipts ? { cursors: cursors ?? [] } : {}),
      });
      if (!reply.success) {
        socket.close(1011, "resume failed");
        return;
      }
      if (
        !(await this.withCurrentSocket(device, socket, () => {
          if (this.send(socket, reply.data) !== "sent") socket.close(1011, "resume failed");
        }))
      )
        return;
      await this.sendInitialization(link);
      if (!current()) return;
    }
    // 07.13 review MD-01: the device's browser pages, reconciled with what this hello says it holds. A failure leaves
    // the rows as they were (the next hello reconciles them again); logged by its error name only.
    await this.browsers
      ?.onHello?.(device, hello, (frame) => {
        if (!current() || this.links.get(device.deviceId) !== link || !link.browser) return "closed";
        return this.replyOn(socket, frame);
      })
      .catch((err: unknown) =>
        this.opts.log.warn(
          { deviceId: device.deviceId, error: (err as Error | undefined)?.name },
          "browser pages reconcile failed",
        ),
      );
    if (link.terminals && hello.terminals)
      await this.terminalHandler
        ?.onHello(device, hello.terminals)
        .catch((err: unknown) =>
          this.opts.log.warn(
            { deviceId: device.deviceId, error: (err as Error | undefined)?.name },
            "terminals reconcile failed",
          ),
        );
    // Commands committed by reconciliation itself are included in this
    // first pass. An older hello must never start a replay on its replacement.
    if (!current() || !(await this.withCurrentSocket(device, socket))) return;
    link.phase = "ready";
    await link.files?.ready().catch(() => link.files?.close());
    if (!current()) return;
    // Redeliver everything not acked yet (at-least-once), then anything new.
    link.filesReady = true;
    await this.flush(device.deviceId, true);
    void this.readyListener?.(device).catch((err: unknown) =>
      this.opts.log.warn(
        { deviceId: device.deviceId, error: (err as Error | undefined)?.name },
        "device ready listener failed",
      ),
    );
    // The resume ACK, inventory and initial replay precede all waiting-prompt lookups.
    const sessions = hello.sessions;
    if (sessions?.length)
      setImmediate(() => {
        if (current())
          void this.handler?.onFileResume?.(device, sessions).catch(() => {
            this.opts.log.warn({ deviceId: device.deviceId }, "work session file resume unavailable");
          });
      });
  }

  private async pendingPromptReceipts(device: VerifiedDeviceSocket, sessions: string[]) {
    const { organizationId, deviceId, ownerUserId, binding } = device;
    return this.opts.db.withTenant({ organizationId, userId: null }, async (tx) => {
      await assertCurrentDeviceAuthority(tx, device);
      return tx
        .select({
          sessionId: deviceCommands.workSessionId,
          commandId: deviceCommands.id,
          promptId: sql<string>`coalesce(${deviceCommands.payload}->>'deliveryId',${deviceCommands.payload}->>'promptId')`,
        })
        .from(deviceCommands)
        .where(
          and(
            eq(deviceCommands.organizationId, organizationId),
            eq(deviceCommands.deviceId, deviceId),
            eq(deviceCommands.kind, "prompt"),
            eq(deviceCommands.status, "sent"),
            isNull(deviceCommands.ackedAt),
            inArray(deviceCommands.workSessionId, sessions),
            // A legacy peer (ADR-0104) has generation 0, as every unbound row does.
            sql`${deviceCommands.payload} #>> '{promptAuthority,generation}' = ${String(binding?.generation ?? 0)}`,
            sql`${deviceCommands.payload} #>> '{promptAuthority,deviceOwner}' = ${ownerUserId}`,
            sql`exists (
          select 1 from app.work_prompts p
          where p.organization_id=${deviceCommands.organizationId} and p.work_session_id=${deviceCommands.workSessionId}
            and p.id::text=${deviceCommands.payload}->>'promptId' and p.dispatched_at=${deviceCommands.createdAt}
        )`,
          ),
        )
        .orderBy(desc(deviceCommands.createdAt), desc(deviceCommands.id))
        .limit(DEVICE_RESUME_MAX_SESSIONS);
    });
  }

  private async sendInitialization(link: LocalLink): Promise<void> {
    link.phase = "initializing";
    await this.sendRuntimeConfig(link);
    await this.sendAccountSources(link);
  }

  /** Socket closed: start the grace timer; mark offline only if the device did not come back. */
  detach(device: VerifiedDeviceSocket, socket: WebSocket): void {
    const link = this.links.get(device.deviceId);
    if (!link || link.socket !== socket) return;
    this.links.delete(device.deviceId);
    this.cancelDiffs(link);
    link.files?.close();
    link.workspace?.close();
    link.connectors?.close();
    void link.stopListening().catch(() => {});
    if (link.phase === "parked") return;
    const disconnectedAt = new Date();
    const timer = setTimeout(() => {
      if (this.offlineTimers.get(device.deviceId) !== timer || this.links.has(device.deviceId)) return;
      this.offlineTimers.delete(device.deviceId);
      void this.markOffline(device, disconnectedAt).catch((err) =>
        this.opts.log.error({ err }, "device offline transition failed"),
      );
    }, this.offlineGraceMs);
    timer.unref();
    this.offlineTimers.set(device.deviceId, timer);
  }

  async touch(device: VerifiedDeviceSocket): Promise<void> {
    await this.opts.db.withTenant({ organizationId: device.organizationId, userId: null }, async (tx) => {
      await assertCurrentDeviceAuthority(tx, device, "socket", "update");
      return tx.update(devices).set({ lastSeenAt: sql`now()` }).where(liveDevice(device));
    });
  }

  /**
   * P-05: store what the device's runtimes offer and its owner's local full-access opt-in. Written only from the
   * authenticated device socket; no user route can set either column (T-03.2-01-07). 07.16 (D-19, PD-18): the
   * isolated-server mark likewise, honoured only for a device whose hello said it is a `service` host (absent = off).
   */
  async onCapabilities(device: VerifiedDeviceSocket, frame: CapabilitiesFrame): Promise<void> {
    const link = this.links.get(device.deviceId);
    if (!link || link.device !== device || !this.isCurrentSocket(device.deviceId, link.socket)) return;
    const wasService = !!link.folders?.service;
    const folders = narrowFolderCapabilities(link?.folders, frame);
    const reduced = link?.folders !== folders;
    if (link && reduced) {
      // Invalidate previously captured claims synchronously, before a send
      // or a delayed authorization check can observe stale consent.
      link.folders = folders;
      link.folderRevisions.clear();
    }
    const optedOut = await this.opts.db.withTenant(
      { organizationId: device.organizationId, userId: null },
      async (tx) => {
        await assertCurrentDeviceAuthority(tx, device, "socket", "update");
        const [before] = await tx
          .select({
            optIn: devices.fullAccessOptIn,
            hostKind: devices.hostKind,
            isolated: devices.isolatedServer,
            catalogs: devices.runtimeCatalog,
          })
          .from(devices)
          .where(liveDevice(device))
          .for("update");
        if (!before || !link || !this.isCurrentSocket(device.deviceId, link.socket)) return false;
        const isolatedServer = before.hostKind === "service" && frame.isolatedServer === true;
        const rows = await tx
          .update(devices)
          .set({
            runtimeCatalog: frame.catalogs,
            ...(frame.runtimeInfo ? { runtimeInfo: frame.runtimeInfo } : {}),
            ...(reduced ? { folderCapabilities: folders ?? null } : {}),
            fullAccessOptIn: frame.fullAccessOptIn,
            isolatedServer,
            // 07.13 (PD-20): the owner's local browser opt-in, re-sent when it changes; absent leaves it as it was.
            ...(frame.browser ? { browserOptIn: frame.browser.optIn } : {}),
            ...(device.binding && frame.terminals ? terminalColumns(frame.terminals) : {}),
            // 07.22 (R1): the project creation report again (root or git changed); absent leaves it as it was.
            ...(frame.projectCreate ? projectCreateColumns(frame.projectCreate) : {}),
          })
          .where(eq(devices.id, device.deviceId))
          .returning({ status: devices.status, runtimeInfo: devices.runtimeInfo });
        const kept = await this.catalogsLeftOut(tx, device.deviceId, {
          reported: frame.catalogs,
          stored: before.catalogs,
          runtimeInfo: rows[0]!.runtimeInfo,
        });
        if (kept.length > 0)
          await tx
            .update(devices)
            .set({ runtimeCatalog: [...frame.catalogs, ...kept] })
            .where(eq(devices.id, device.deviceId));
        await this.opts.realtime.appendEvent(tx, `org:${device.organizationId}`, EventTypes.deviceUpdated, {
          deviceId: device.deviceId,
          status: rows[0]!.status,
          changed: true,
        });
        // The isolated mark turning off lowers what bot sessions on it may run (07.16-10, through their agent layer);
        // the same sweep as a Full access opt-out, human sessions are unaffected by this term.
        if (!this.isCurrentSocket(device.deviceId, link.socket)) throw new Error("Device link replaced");
        return reduced || (before.optIn && !frame.fullAccessOptIn) || (before.isolated && !isolatedServer);
      },
    );
    // Before a session exists, the only durable reference may be Stage.
    // Existing sessions go through the usual opt-out authorization sweep.
    if (wasService && !folders?.service && this.links.get(device.deviceId) === link)
      await this.handler?.onFolderServiceUnavailable?.(device);
    if (device.binding && frame.terminals) await this.terminalHandler?.onChanged(device);
    if (optedOut) await this.handler?.onAccessChanged(device, "device_opt_out");
    if (frame.runtimeInfo) this.handler?.onRuntimesReported?.(device);
  }

  /**
   * The stored catalogs of the runtimes a report leaves out although they can still run there. Leaving one out does
   * not say that it offers nothing: a device that works with the company's accounts cannot read a catalog until it has
   * the API's `account.sources`, so its first report after a restart names none, and what is decided meanwhile (a
   * session's mode, its model) would be decided on nothing. What the device allows is never kept: the opt-in and each
   * runtime's supported modes come from this report, and the device enforces both itself.
   */
  private async catalogsLeftOut(
    tx: Tx,
    deviceId: string,
    row: { reported: readonly RuntimeCatalog[]; stored: unknown; runtimeInfo: unknown },
  ): Promise<RuntimeCatalog[]> {
    const missing = z
      .array(RuntimeCatalog)
      .catch([])
      .parse(row.stored)
      .filter((c) => !row.reported.some((r) => r.runtime === c.runtime));
    if (missing.length === 0) return [];
    const infos = z.array(RuntimeInfo).catch([]).parse(row.runtimeInfo);
    const sources = (await this.accountSourcesFor(tx, [deviceId]))?.get(deviceId);
    return missing.filter((catalog) => {
      const info = infos.find((i) => i.id === catalog.runtime);
      if (!info?.installed || info.unavailable) return false;
      const source = sources?.[catalog.runtime];
      // An account of the company that only waits for its limit to end still serves the runtime.
      const served = source?.source === "pool" || (source?.source === "none" && source.resetsAt !== null);
      return info.loggedIn || served;
    });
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

  /**
   * ADR-0132: these folders left OCW (`projects.forgotten_at` is committed). Best effort: a device that is away, or
   * that missed it, hears it again in the ack of its next `projects.sync`.
   */
  async forgetProjects(deviceId: string, localIds: string[]): Promise<void> {
    await this.publishControl(deviceId, { op: "forget", localIds }).catch(() =>
      this.opts.log.warn({ deviceId }, "removed folders not announced"),
    );
  }

  /** 07.11 (PD-03, PD-06): the device's maintenance snapshot; written only from its authenticated socket. */
  async onRuntimeMaintenance(device: VerifiedDeviceSocket, frame: RuntimeMaintenanceFrame): Promise<void> {
    await this.opts.db.withTenant({ organizationId: device.organizationId, userId: null }, async (tx) => {
      await assertCurrentDeviceAuthority(tx, device, "socket", "update");
      return onRuntimeMaintenance(tx, this.maintenance, device, frame);
    });
  }

  /** 07.11 (PD-04, PD-06): one update run step of the device; idempotent by its run id. */
  async onRuntimeUpdateRun(device: VerifiedDeviceSocket, frame: RuntimeUpdateRunFrame): Promise<void> {
    await this.opts.db.withTenant({ organizationId: device.organizationId, userId: null }, async (tx) => {
      await assertCurrentDeviceAuthority(tx, device, "socket", "update");
      return onRuntimeUpdateRun(tx, this.maintenance, device, frame);
    });
  }

  /** The end of an earlier delivery says nothing about the turn that runs now, nor about its tools. */
  async isEarlierDelivery(
    device: VerifiedDeviceSocket,
    workSessionId: string,
    promptId: string,
    asDelivered = promptId,
  ): Promise<boolean> {
    return this.opts.db.withTenant({ organizationId: device.organizationId, userId: null }, (tx) =>
      isEarlierDelivery(tx, { deviceId: device.deviceId, workSessionId }, promptId, asDelivered),
    );
  }

  /** This method runs on the ordered link chain. A send failure must leave the event replayable. */
  async onEvent(
    device: VerifiedDeviceSocket,
    frame: EventFrame,
    socket: WebSocket,
    deliveryId?: string,
  ): Promise<void> {
    const current = () => this.isReadySocket(device.deviceId, socket);
    if (!current()) return;
    const link = this.links.get(device.deviceId);
    const receipts = link?.eventReceipts;
    const startCommandId =
      frame.event.type === "session.started" ? link?.checkoutStarts?.get(frame.sessionId) : undefined;
    const grant = startCommandId
      ? ({ version: DEVICE_CHECKOUT_VERSION, startCommandId } as const)
      : undefined;
    if (
      frame.event.type === "session.started" &&
      frame.event.checkout &&
      (!grant || (frame.event.checkoutGeneration && !link?.files))
    )
      return;
    if (frame.event.type === "command.output") {
      if (!link?.terminalOutput || frame.localSeq !== undefined) return;
    } else if (receipts && frame.localSeq === undefined && frame.event.type !== "assistant.delta") return;
    let localSeq: number | undefined;
    try {
      const admitted = () =>
        current() && (!startCommandId || link?.checkoutStarts?.get(frame.sessionId) === startCommandId);
      const gaps = link?.assistantGaps;
      const missing = gaps?.get(frame.sessionId);
      const event = frame.event;
      if (
        missing &&
        (event.type !== "assistant.segment" ||
          missing.attemptId !== event.attemptId ||
          missing.messageId !== event.messageId ||
          missing.start !== event.start)
      )
        return;
      const held = link?.deferred?.get(frame.sessionId);
      if (
        held &&
        (frame.localSeq === undefined || (held.through !== undefined && frame.localSeq > held.through))
      )
        return;
      let replay: AssistantResend | undefined;
      localSeq = await this.handler?.onEvent(
        device,
        frame,
        admitted,
        grant,
        gaps
          ? (request) => {
              replay = request;
            }
          : undefined,
        !!held,
        deliveryId,
      );
      const resend = replay;
      if (resend && gaps && current()) {
        gaps.set(frame.sessionId, resend);
        await this.withCurrentSocket(device, socket, () => {
          if (this.send(socket, resend) !== "sent") socket.close(1011, "assistant replay request failed");
        });
        return;
      }
      if (localSeq !== undefined && missing) gaps?.delete(frame.sessionId);
      if (
        startCommandId &&
        localSeq !== undefined &&
        frame.event.type === "session.started" &&
        link?.checkoutStarts?.get(frame.sessionId) === startCommandId
      ) {
        link.checkoutStarts.delete(frame.sessionId);
        const writer = link.checkoutWriters?.get(frame.sessionId);
        if (writer) writer.committed = frame.event.checkout?.kind === "commit";
      }
      if (
        localSeq !== undefined &&
        frame.event.type === "session.state" &&
        (frame.event.status === "completed" || frame.event.status === "failed")
      ) {
        link?.checkoutWriters?.delete(frame.sessionId);
        link?.files?.retire([frame.sessionId]);
        link?.deferred?.delete(frame.sessionId);
      } else if (held && localSeq !== undefined && localSeq === held.through && current()) {
        // Only a committed event can close this replay. A terminal report above
        // never falls through to the missing-runtime relaunch path.
        await held.finish();
        link?.deferred?.delete(frame.sessionId);
      }
    } catch (error) {
      // A later sequence must not hide a failed write when the daemon can replay it.
      if (error instanceof DeviceAuthorityLost) socket.close(error.code, "device authority lost");
      else if (receipts && current()) socket.close(1011, "event write failed");
      throw error;
    }
    if (receipts && localSeq !== undefined && current()) {
      const receipt = { type: "event.ack" as const, sessionId: frame.sessionId, localSeq };
      await this.withCurrentSocket(device, socket, () => {
        if (this.send(socket, receipt) !== "sent") socket.close(1011, "event receipt failed");
      });
    }
  }

  async onCheckoutConflict(
    device: VerifiedDeviceSocket,
    commandId: string,
    result: CheckoutConflict,
    socket: WebSocket,
  ): Promise<void> {
    const link = this.links.get(device.deviceId);
    // An unbound legacy peer may report a base but cannot authorize a new writer.
    if (!device.binding || link?.device !== device || !this.isReadySocket(device.deviceId, socket)) return;
    const starts = link.checkoutStarts;
    if (!starts) return;
    for (const [sessionId, startCommandId] of starts) {
      if (commandId !== startCommandId) continue;
      const current = () =>
        this.links.get(device.deviceId) === link &&
        this.isReadySocket(device.deviceId, socket) &&
        starts.get(sessionId) === startCommandId;
      const grant = { version: DEVICE_CHECKOUT_VERSION, startCommandId } as const;
      if (await this.handler?.onCheckoutConflict?.(device, sessionId, grant, result, current)) {
        if (current()) {
          starts.delete(sessionId);
          link.checkoutWriters?.delete(sessionId);
        }
      }
      return;
    }
  }

  async onAck(device: VerifiedDeviceSocket, frame: AckFrame, socket: WebSocket): Promise<void> {
    if (frame.checkoutConflict) return;
    const current = () => this.isReadySocket(device.deviceId, socket);
    if (!current() || !Id.safeParse(frame.commandId).success) return;
    const ok = frame.ok !== false;
    let artifactActor: string | null = null;
    // Choose the error policy from a locked, persisted command. The device cannot select it.
    let error: string | null = null;
    const row = await this.opts.db.withTenant(
      { organizationId: device.organizationId, userId: null },
      async (tx) => {
        if (!(await this.lockCurrentSocket(tx, device, socket))) return null;
        const unsettled = and(
          eq(deviceCommands.id, frame.commandId),
          eq(deviceCommands.deviceId, device.deviceId),
          inArray(deviceCommands.status, ["pending", "sent"]),
        );
        // A bare acknowledgement never confirms teardown. Commit the receipt, retirement
        // and replacement launch together so reconnect cannot lose the stop.
        if (frame.retired) {
          if (
            frame.ok !== true ||
            frame.retired.deviceGeneration !== (device.binding?.generation ?? 0) ||
            !(await this.handler?.onApprovalRetired?.(tx, device, frame.commandId, frame.retired))
          )
            return null;
          const [receipt] = await tx
            .update(deviceCommands)
            .set({ status: "acked", ackedAt: sql`clock_timestamp()`, error: null })
            .where(
              and(
                unsettled,
                eq(deviceCommands.status, "sent"),
                eq(deviceCommands.kind, "session.stop"),
                eq(deviceCommands.workSessionId, frame.retired.sessionId),
              ),
            )
            .returning();
          if (!receipt || !current() || !(await this.lockCurrentSocket(tx, device, socket)))
            throw Error("Device retirement changed");
          return receipt;
        }
        // Acquire the session before the command, matching dispatch. Peek only at the
        // target here, then recheck it under the command lock before accepting a receipt.
        const [target] = await tx
          .select({ kind: deviceCommands.kind, workSessionId: deviceCommands.workSessionId })
          .from(deviceCommands)
          .where(unsettled);
        if (!target || !current()) return null;
        if (target.workSessionId && isSessionReceipt(target)) {
          await tx
            .select({ id: workSessions.id })
            .from(workSessions)
            .where(and(eq(workSessions.id, target.workSessionId), eq(workSessions.deviceId, device.deviceId)))
            .for("update");
        }
        const [saved] = await tx
          .select({
            kind: deviceCommands.kind,
            payload: deviceCommands.payload,
            status: deviceCommands.status,
            workSessionId: deviceCommands.workSessionId,
          })
          .from(deviceCommands)
          .where(unsettled)
          .for("update");
        if (
          !saved ||
          saved.kind !== target.kind ||
          saved.workSessionId !== target.workSessionId ||
          !current() ||
          !(await this.lockCurrentSocket(tx, device, socket))
        )
          return null;
        if (saved.kind === "session.stop" && saved.payload.retireApprovalGeneration !== undefined)
          return null;
        if (
          (saved.kind === "prompt" ||
            saved.kind === "approval.resolve" ||
            saved.kind === "session.start" ||
            (saved.kind === "interrupt" && saved.payload.controlTarget)) &&
          saved.status !== "sent"
        )
          return null;
        if (frame.artifactReceipt && saved.kind !== "session.artifact.publish") return null;
        if (saved.kind === "session.artifact.publish") {
          // A bare ACK is never a publication. A positive result also needs
          // the verified candidate and receipt in the publisher's transaction.
          const receipt = SessionArtifactAck.safeParse(frame).data;
          const payload = SessionArtifactPublishPayload.safeParse(saved.payload).data;
          if (
            !device.binding ||
            !receipt ||
            saved.status !== "sent" ||
            !payload ||
            payload.transferId !== frame.commandId ||
            this.liveArtifactTarget(device, payload.sessionId, device.ownerUserId)?.checkoutGeneration !==
              payload.checkoutGeneration
          )
            return null;
          const { generation, connectionId } = device.binding;
          if (receipt.ok) {
            const result = await tx.execute<{ actor: string | null }>(
              sql`select app.settle_session_artifact(${frame.commandId},${device.deviceId},${generation},${connectionId},
                ${payload.checkoutGeneration},${receipt.artifactReceipt.receiptId}) as actor`,
            );
            artifactActor = result.rows[0]?.actor ?? null;
            if (!artifactActor) return null;
          } else {
            const live = await tx.execute<{ actor_id: string }>(
              sql`select * from app.session_artifact_device_binding(${frame.commandId},${device.deviceId},${generation},${connectionId},${payload.checkoutGeneration})`,
            );
            artifactActor = live.rows[0]?.actor_id ?? null;
            if (!artifactActor) return null;
            error = receipt.error;
          }
        } else if (saved.kind === "folder.command") {
          const link = this.folderConnection(device.deviceId);
          const cmd = FolderCommand.safeParse(saved.payload);
          if (
            !link ||
            !cmd.success ||
            !supportsFolderCommand(link.capabilities, cmd.data, device.deviceId, link.proxy)
          )
            return null;
          // Recovery commands retire only when the matching durable receipt
          // commits. Keep them eligible for replay on a fresh device link.
          if (["stop", "handoff", "release", "cleanup", "forget"].includes(cmd.data.action)) return null;
          error = ok ? null : "folder_unavailable";
        } else if (saved.kind === "diff.request") {
          error = ok ? null : "checkout_unavailable";
        } else if (
          !ok &&
          saved.kind === "prompt" &&
          (saved.payload.promptAuthority as { reference?: unknown } | undefined)?.reference
        ) {
          // Raw diagnostics can repeat a selected name. Match the daemon's path-free refusal.
          error = "prompt_reference_unavailable";
        } else if (!ok) error = stripImageData(frame.error ?? "command failed").slice(0, 2000);
        const [updated] = await tx
          .update(deviceCommands)
          .set({ status: ok ? "acked" : "failed", error, ackedAt: sql`now()` })
          .where(unsettled)
          .returning();
        // UPDATE can wait even after the row lock. Roll back instead of consuming a replacement's replay.
        if (!current()) throw new Error("Device link replaced");
        if (artifactActor && updated && !ok)
          await this.opts.audit.record(tx, {
            actorKind: "device",
            actorId: device.deviceId,
            userId: artifactActor,
            deviceId: device.deviceId,
            sessionId: updated.workSessionId,
            action: "work_session.artifact_published",
            result: "denied",
            resourceType: "session_artifact_transfer",
            resourceId: updated.id,
          });
        if (artifactActor && (!updated || !(await this.lockCurrentSocket(tx, device, socket))))
          throw new Error("Artifact device changed");
        // 07.11 (PD-08): a device-level `runtime.update` is answered here, in the same transaction; no session has it.
        if (updated?.kind === "runtime.update") {
          await onRuntimeUpdateAck(tx, this.maintenance, device, updated, ok, error);
          if (!current()) throw new Error("Device link replaced");
        }
        if (updated && isSessionReceipt(updated)) {
          // A replacement replays sent commands only. Its predecessor must never
          // settle a receipt without applying the corresponding queue transition.
          if (!this.handler) throw new Error("Missing session handler");
          await this.handler.onCommandResult(device, updated, ok, error, "device", tx);
          if (!current() || !(await this.lockCurrentSocket(tx, device, socket)))
            throw new Error("Device link replaced");
        }
        return updated ?? null;
      },
    );
    // A repeated ack (redelivered command the daemon had already executed) changes nothing.
    if (!row || row.kind === "runtime.update") return;
    if (row.kind === "session.artifact.publish") {
      if (ok && artifactActor)
        await this.handler?.onArtifactAccepted?.(row.organizationId, artifactActor, row.id);
      return;
    }
    if (row.kind === "diff.request") {
      const link = this.links.get(device.deviceId);
      if (!ok && link?.socket === socket) this.cancelDiff(link, row.id);
      return;
    }
    if (ok && row.kind === "session.stop" && row.workSessionId && current()) {
      this.links.get(device.deviceId)?.checkoutWriters?.delete(row.workSessionId);
      if (frame.retired) return;
    }
    if (!ok && row.kind === "session.start" && row.workSessionId && current()) {
      const link = this.links.get(device.deviceId);
      if (link?.checkoutStarts?.get(row.workSessionId) === row.id) {
        link.checkoutStarts.delete(row.workSessionId);
        link.checkoutWriters?.delete(row.workSessionId);
      }
    }
    if (row.kind === "folder.command") {
      if (!ok && row.payload.action === "stage")
        await this.handler?.onCommandResult(device, row, false, error);
      return;
    }
    // ADR-0128: the list itself came first; a refusal ends the wait at once.
    if (row.kind === "folders.list") {
      if (!ok) await this.publishFolders(row.id, { ok: false, reason: "failed" });
      return;
    }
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
  }

  /** 07.17.1.1 (PD-18): the outcome of a file command, for `waitForFileAck` on any instance. */
  private async publishFileAck(transferId: string, ack: FileCommandAck): Promise<void> {
    await this.opts.bus.publish(fileChannel(transferId), JSON.stringify(ack));
  }

  async onDiffResult(device: VerifiedDeviceSocket, frame: DiffResultFrame): Promise<void> {
    const link = this.links.get(device.deviceId);
    if (link?.device !== device || !this.isReadySocket(device.deviceId, link.socket)) return;
    const pending = link.diffs.get(frame.requestId);
    if (!pending) return;
    // Reserve the first answer synchronously. No second delivery or new socket can claim this slot.
    link.diffs.delete(frame.requestId);
    const current = () => this.isReadySocket(device.deviceId, link.socket) && Date.now() < pending.expires;
    let answer: DiffResultFrame | null = null;
    try {
      answer = await this.opts.db.withTenant(
        { organizationId: device.organizationId, userId: null },
        async (tx) => {
          if (!current() || !(await this.lockCurrentSocket(tx, device, link.socket))) return null;
          const [command] = await tx
            .update(deviceCommands)
            .set({ status: "acked", ackedAt: sql`now()` })
            .where(
              and(
                eq(deviceCommands.id, frame.requestId),
                eq(deviceCommands.organizationId, device.organizationId),
                eq(deviceCommands.deviceId, device.deviceId),
                eq(deviceCommands.kind, "diff.request"),
                eq(deviceCommands.workSessionId, pending.sessionId),
                inArray(deviceCommands.status, ["pending", "sent", "acked"]),
              ),
            )
            .returning();
          if (
            !command ||
            !current() ||
            !boundDiffTarget(device, command) ||
            (frame.sessionId !== undefined && frame.sessionId !== pending.sessionId)
          )
            return null;
          const result = await this.handler?.onDiffResult(tx, device, command, frame);
          await assertCurrentDeviceAuthority(tx, device);
          if (!current()) throw new Error("Diff dispatch expired");
          return result ?? null;
        },
      );
    } finally {
      if (pending.viewer)
        await this.opts.bus.publish(
          diffChannel(frame.requestId),
          answer && current() ? JSON.stringify(answer) : "unavailable",
        );
    }
  }

  /** Only a `session.title` command of this same device is answered; anything else is dropped (T-03.2-12-02). */
  async onTitleResult(device: VerifiedDeviceSocket, frame: TitleResultFrame): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(frame.requestId)) return;
    const [cmd] = await this.opts.db.withTenant(
      { organizationId: device.organizationId, userId: null },
      async (tx) => {
        await assertCurrentDeviceAuthority(tx, device);
        return tx
          .select()
          .from(deviceCommands)
          .where(
            and(
              eq(deviceCommands.id, frame.requestId),
              eq(deviceCommands.deviceId, device.deviceId),
              eq(deviceCommands.kind, "session.title"),
            ),
          );
      },
    );
    if (!cmd) return;
    await this.handler?.onTitleResult(device, cmd, frame);
  }

  async closeAll(): Promise<void> {
    clearInterval(this.sourcesTimer);
    clearInterval(this.reconcileTimer);
    for (const socket of this.pending.keys()) socket.close(1012, "server restarting");
    this.pending.clear();
    for (const t of this.offlineTimers.values()) clearTimeout(t);
    this.offlineTimers.clear();
    for (const link of this.links.values()) {
      link.files?.close();
      link.workspace?.close();
      link.connectors?.close();
      await link.stopListening().catch(() => {});
      link.socket.close(1012, "server restarting");
    }
    this.links.clear();
  }

  // ------------------------------------------------------------------ internals

  /** Every frame to a device goes through here: serialized once and refused above `maxFrameBytes` (P-01). */
  private send(socket: WebSocket, frame: ServerToDeviceFrame): SendResult {
    const owner = this.socketOwners.get(socket);
    if (frame.type === "park.ack") {
      if (!owner || this.links.get(owner)?.phase !== "parking" || !this.ownsSocket(owner, socket))
        return "closed";
    } else if (owner && !this.isCurrentSocket(owner, socket)) return "closed";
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
    if (!this.isReadySocket(device.deviceId, socket)) return;
    try {
      const policy = await this.opts.db.withTenant(
        { organizationId: device.organizationId, userId: null },
        (tx) => this.runtimePolicy(tx),
      );
      if (this.links.get(device.deviceId) !== link) return;
      await this.withCurrentSocket(device, socket, () => {
        this.send(socket, { type: "runtime.config", policy, manifest: this.runtimeManifest });
      });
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
    if (!this.isReadySocket(device.deviceId, socket)) return;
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
      await this.withCurrentSocket(device, socket, () =>
        this.send(
          socket,
          AccountSourcesFrame.parse({
            type: "account.sources",
            runtimes,
            catalog: catalogs?.["claude-code"] ?? null,
            catalogs,
          }),
        ),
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
   * transaction marks what was sent and what failed. Launches and prompts are marked together with each socket
   * write to serialize their acknowledgements. Failures reach the handler only after commit.
   */
  private flush(
    deviceId: string,
    includeSent: boolean,
    checked?: { id: string; status: DeviceCommandRow["status"]; key: string; accepted: boolean },
  ): Promise<void> {
    const link = this.links.get(deviceId);
    // A commit or a bus notification can race welcome. The initial replay
    // reads all pending rows, including these. Waiting here would deadlock an
    // onHello handler that enqueued a command in its own transaction.
    if (link?.phase !== "ready" || !link.filesReady) return Promise.resolve();
    const none: DeviceCommandRow[] = [];
    const run = async (): Promise<DeviceCommandRow[]> => {
      if (this.links.get(deviceId) !== link) return none;
      const { device, socket } = link;
      const tenant = { organizationId: device.organizationId, userId: null };
      const handler = this.handler;
      const failures: DeviceCommandRow[] = [];
      let cursor: string | undefined;
      for (;;) {
        if (this.links.get(deviceId) !== link) return failures;
        const batch = await this.opts.db.withTenant(tenant, async (tx) => {
          if (!(await this.lockCurrentSocket(tx, device, socket))) return [];
          const rows = await tx
            .select()
            .from(deviceCommands)
            .where(
              and(
                eq(deviceCommands.deviceId, deviceId),
                checked
                  ? and(eq(deviceCommands.id, checked.id), eq(deviceCommands.status, checked.status))
                  : undefined,
                // Compare both order columns at database precision, including sub-millisecond timestamps.
                cursor
                  ? sql`(${deviceCommands.createdAt},${deviceCommands.id})>(select created_at,id from ${deviceCommands} where id=${cursor})`
                  : undefined,
                inArray(deviceCommands.status, includeSent ? ["pending", "sent"] : ["pending"]),
                // Missing inventory leaves session work untouched, including
                // retries. Allow retirement and the separate folder protocol.
                sql`(${deviceCommands.kind} in ('session.stop','folder.command','scratch.delete')
                  or not exists (select 1 from app.work_sessions s
                    where s.organization_id=${deviceCommands.organizationId}
                      and s.device_id=${deviceCommands.deviceId}
                      and s.id=${deviceCommands.workSessionId} and s.status='host_offline'))`,
                // An uncertain command stays open only for a real late receipt.
                includeSent
                  ? sql`not (${deviceCommands.status}='sent' and ${deviceCommands.error} is not distinct from 'access_revoked')`
                  : undefined,
                // A turn may have finished before a disconnect dropped its command result.
                // Keep it unsettled for a genuine late receipt. Never repeat the turn or
                // manufacture a refusal because its original send is no longer executable.
                includeSent
                  ? sql`not (${deviceCommands.status}='sent' and ${deviceCommands.kind}='prompt' and ${endedAttempt()})`
                  : undefined,
                link.scratch
                  ? undefined
                  : sql`${deviceCommands.kind} not in ('scratch.create','scratch.convert','scratch.delete')`,
              ),
            )
            .orderBy(asc(deviceCommands.createdAt), asc(deviceCommands.id))
            .limit(500);
          const out: Array<{ row: DeviceCommandRow; plan: unknown }> = [];
          for (const row of rows)
            out.push({
              row,
              plan:
                row.kind === "folder.command" ? undefined : await handler?.prepareCommand?.(tx, device, row),
            });
          return out;
        });
        if (batch.length === 0) return failures;
        cursor = batch.at(-1)!.row.id;

        const sent: string[] = [];
        const failed: Array<{ id: string; reason: string }> = [];
        for (const { row, plan } of batch) {
          if (!this.isCurrentSocket(deviceId, socket)) break;
          // A downgraded peer can neither execute an issued stop again nor
          // collect its result. Keep it pending for a later capable connection.
          const boundStop = row.kind === "interrupt" && !!row.payload.controlTarget;
          if (boundStop && row.status === "sent" && !link.controlTargets) continue;
          let payload = row.payload;
          const guard = handler?.admissionGuard?.(device, row, plan);
          // Never fall through to unchecked delivery on a reduced or older assembly.
          if (row.kind === "session.artifact.publish" && !guard?.artifact) continue;
          let mode: PermissionMode | undefined;
          const retire = () => {
            if (!row.workSessionId) return;
            for (const relay of [link.workspace, link.connectors]) {
              if (row.kind === "prompt" && typeof row.payload.promptId === "string")
                relay?.retire(row.workSessionId, false, row.payload.promptId);
              else if (row.kind === "session.start") relay?.retire(row.workSessionId, true);
            }
          };
          const sentPrompt = row.kind === "prompt" && row.status === "sent";
          let refusal: string | undefined;
          const deny = async (tx: Tx) => {
            if (!guard && sentPrompt) {
              // A direct writer can lose access after the runtime has started.
              // withCurrentSocket holds the original sent row. Retire replay,
              // but only a real receipt can settle the outstanding command.
              await tx
                .update(deviceCommands)
                .set({ error: "access_revoked" })
                .where(eq(deviceCommands.id, row.id));
              return;
            }
            const failedRow = await guard?.deny(tx, refusal);
            if (failedRow)
              tenantOf(tx).afterCommit(() => {
                failures.push(failedRow);
              });
          };
          const refuse = () =>
            this.withCurrentSocket(device, socket, undefined, row, {
              allowed: async () => false,
              deny,
            });
          // Include settings, grants and file operations in the same protected
          // delivery path. A stale scope must not open any private resources.
          if (guard && (!guard.eligible || (guard.artifact && !(await guard.artifact.authorize())))) {
            retire();
            if (!(await refuse())) break;
            continue;
          }
          const reference = guard?.reference;
          const currentFiles = () =>
            !!reference &&
            row.workSessionId === reference.sessionId &&
            !!link.files?.matchesPrompt(
              reference.sessionId,
              reference.projectId,
              reference.checkoutGeneration,
              reference.proof,
            ) &&
            reference.hostFileRefs.every((file) => Date.parse(file.expiresAt) > Date.now());
          if (reference || checked) {
            const key = reference && [reference.identity, reference.revision, reference.proof].join(":");
            if (
              !reference ||
              !key ||
              !currentFiles() ||
              (checked && (!checked.accepted || key !== checked.key))
            ) {
              retire();
              if (!(await refuse())) break;
              continue;
            }
            if (!checked) {
              // A live host reply can only resume this one row on this exact socket.
              // Do not hold the ordered delivery chain, a transaction or the attach barrier.
              link.checkingFiles ??= new Set();
              const pending = link.checkingFiles;
              if (!pending.has(row.id)) {
                pending.add(row.id);
                setImmediate(() => {
                  void reference
                    .validate()
                    .catch(() => false)
                    .then(async (accepted) => {
                      if (this.links.get(deviceId) === link)
                        await this.flush(deviceId, includeSent, {
                          id: row.id,
                          status: row.status,
                          key,
                          accepted,
                        });
                    })
                    .finally(() => pending.delete(row.id))
                    .catch(() => {
                      this.opts.log.warn({ commandId: row.id }, "prompt file relay unavailable");
                    });
                });
              }
              continue;
            }
          }
          if (plan !== undefined && handler?.hydrateCommand) {
            try {
              payload = await handler.hydrateCommand(device, row, plan);
            } catch (err) {
              // A replacement may already have delivered this row. A stale
              // read failure cannot close it or report it to the session.
              if (!this.isCurrentSocket(deviceId, socket)) break;
              const reason = err instanceof CommandUndeliverableError ? err.reason : "command_unavailable";
              if ((guard || sentPrompt) && reason === "access_revoked") {
                retire();
                if (!(await refuse())) break;
                continue;
              }
              // Ids and the reason only: an error from storage or image work never reaches the log with data.
              this.opts.log.warn(
                { commandId: row.id, kind: row.kind, reason },
                "device command could not be prepared; failed",
              );
              failed.push({ id: row.id, reason });
              continue;
            }
          }
          if (!this.isCurrentSocket(deviceId, socket)) break;
          if (row.kind === "folder.command") {
            const command = FolderCommand.safeParse(payload);
            if (
              !command.success ||
              !supportsFolderCommand(link.folders, command.data, deviceId, link.modelProxy)
            )
              continue;
            payload = command.data;
          }
          if (this.links.get(deviceId) !== link) break;
          if ((link.workspace || link.connectors) && row.workSessionId) {
            if ((row.kind === "interrupt" && !boundStop) || row.kind === "session.stop") {
              link.workspace?.retire(row.workSessionId, true);
              link.connectors?.retire(row.workSessionId, true);
            }
            if (row.kind === "prompt" || row.kind === "session.start") {
              try {
                const workspaceMcp = await link.workspace?.grant(row);
                if (this.links.get(deviceId) !== link) break;
                if (workspaceMcp) payload = { ...payload, workspaceMcp };
                // Absent when the device has no bridge, or when its tools could not be prepared: the prompt still goes.
                // It throws only where the workspace grant does, on a lost link or changed capabilities.
                const grant = await link.connectors?.grant(row);
                if (this.links.get(deviceId) !== link) break;
                if (grant) payload = { ...payload, connectors: grant };
              } catch {
                // The first grant may be live already, for a command that will not be sent.
                retire();
                failed.push({ id: row.id, reason: "command_unavailable" });
                continue;
              }
            }
          }
          const settings =
            row.kind === "session.configure"
              ? (row.payload.settings as Record<string, unknown> | undefined)
              : undefined;
          // Retain the actor and operation only on the server. A replay after a lost
          // acknowledgement asks solely for evidence, never a second interruption.
          if (row.kind === "interrupt" && row.payload.policyStop === true && !link.controlTargets)
            payload = {};
          if (row.kind === "interrupt" && row.payload.controlTarget) {
            const {
              interruptActorId: _actor,
              replacementPromptId: _replacement,
              operationId: _operation,
              ...wire
            } = payload;
            payload = row.status === "sent" ? { ...wire, receiptOnly: true } : wire;
          }
          // A negotiated peer can match a delayed control to its original turn.
          // Keep the controller, permission decision and account private.
          if (row.kind === "prompt" && link.controlTargets && row.payload.delivery !== "steer") {
            const authority = row.payload.promptAuthority as { grantId?: unknown } | undefined;
            if (typeof authority?.grantId === "string")
              payload = {
                ...payload,
                controlTarget: { promptId: row.payload.promptId, attemptId: authority.grantId },
              };
          }
          if (row.kind === "prompt" && "promptAuthority" in payload) {
            payload = { ...payload };
            delete payload.promptAuthority;
          }
          if (row.kind === "prompt" || row.kind === "interrupt") payload = withDeliveryIds(payload);
          // The original server-side service decision stays private on initial send and replay.
          if (row.kind === "scratch.create") payload = { scratchId: row.payload.scratchId };
          if (row.kind === "session.configure" && "configurationAuthorId" in payload) {
            payload = { ...payload };
            delete payload.configurationAuthorId;
          }
          if (
            handler?.modeForSend &&
            (row.kind === "prompt" || row.kind === "session.start" || settings?.permissionMode !== undefined)
          ) {
            const current = () => this.isCurrentSocket(deviceId, socket);
            try {
              mode = await handler.modeForSend(device, row, current);
              if (!current()) break;
              payload = settings
                ? { ...payload, settings: { ...settings, permissionMode: mode } }
                : { ...payload, permissionMode: mode };
            } catch (err) {
              if (!current()) break;
              retire();
              const reason = err instanceof CommandUndeliverableError ? err.reason : "command_unavailable";
              if (
                (guard || sentPrompt) &&
                (reason === "access_revoked" ||
                  reason === "mode_not_allowed" ||
                  reason === "bot_not_allowed" ||
                  reason === "folder_closed")
              ) {
                refusal = reason;
                if (!(await refuse())) break;
                continue;
              }
              failed.push({ id: row.id, reason });
              continue;
            }
          }
          if (reference) {
            const nested = PromptReferencePayload.safeParse({
              promptFileRefs: DEVICE_PROMPT_FILE_REFS_VERSION,
              checkoutGeneration: reference.checkoutGeneration,
              hostFileRefs: reference.hostFileRefs,
              prompt: payload,
            });
            if (!nested.success || !currentFiles()) {
              retire();
              if (!(await refuse())) break;
              continue;
            }
            payload = nested.data;
          }
          // Older queue probes can still be delivered but never authorize a result.
          const diff =
            row.kind === "diff.request" && row.workSessionId !== null && "diffConnectionId" in row.payload;
          const expires = diff ? Date.parse(row.createdAt) + this.diffTimeoutMs : 0;
          if (row.kind === "diff.request") {
            if (
              diff &&
              (!boundDiffTarget(device, row) || !Number.isFinite(expires) || expires <= Date.now())
            ) {
              failed.push({ id: row.id, reason: "command_unavailable" });
              continue;
            }
            // The user and socket binding stay on the server. Send only the daemon's command schema.
            payload =
              typeof row.payload.projectLocalId === "string"
                ? { projectLocalId: row.payload.projectLocalId }
                : {};
          }
          const checkout =
            row.kind === "session.start" &&
            link.checkoutStarts &&
            typeof row.payload.checkoutProjectId === "string";
          // Strip the stored binding even if no hydration plan ran. A replay to an
          // older peer must never inherit the extension from an earlier send.
          if (row.kind === "session.start" && ("checkoutProjectId" in payload || "checkout" in payload)) {
            const { checkoutProjectId: _binding, checkout: _previous, ...wire } = payload;
            payload = checkout ? { ...wire, checkout: DEVICE_CHECKOUT_VERSION } : wire;
          }
          const command = {
            type: "command" as const,
            id: row.id,
            kind: row.kind,
            sessionId: row.workSessionId ?? "00000000-0000-0000-0000-000000000000",
            payload,
          };
          if (
            row.kind === "session.artifact.publish" &&
            (!link.files?.sessionArtifacts ||
              !SessionArtifactCommandFrame.safeParse(command).success ||
              canonicalJson(row.payload) !== canonicalJson(payload))
          ) {
            if (!(await refuse())) break;
            continue;
          }
          let result: SendResult | undefined;
          const issuing =
            row.kind === "session.start" ||
            row.kind === "prompt" ||
            (row.kind === "session.stop" && row.payload.retireApprovalGeneration !== undefined) ||
            guard
              ? row
              : undefined;
          if (
            !(await this.withCurrentSocket(
              device,
              socket,
              () => {
                if (boundStop && row.status === "pending" && row.workSessionId) {
                  link.workspace?.retire(row.workSessionId, true);
                  link.connectors?.retire(row.workSessionId, true);
                }
                result = this.send(socket, command);
                // Publish the grant before yielding after send. A local peer can answer while the
                // socket authorization transaction is returning to its caller.
                if (
                  result === "sent" &&
                  row.workSessionId &&
                  (row.kind === "session.stop" || (row.kind === "session.start" && row.status === "pending"))
                )
                  link.files?.retire([row.workSessionId]);
                if (result === "sent" && link.checkoutStarts && row.workSessionId) {
                  if (checkout) {
                    link.checkoutStarts.set(row.workSessionId, row.id);
                    if (row.payload.worktree !== true && typeof row.payload.checkoutProjectId === "string")
                      link.checkoutWriters?.set(row.workSessionId, {
                        projectId: row.payload.checkoutProjectId,
                        committed: false,
                      });
                  } else if (row.kind === "session.start" || row.kind === "session.stop")
                    link.checkoutStarts.delete(row.workSessionId);
                }
                if (result === "sent" && diff && row.workSessionId) {
                  for (const [id, pending] of link.diffs)
                    if (pending.expires <= Date.now()) this.cancelDiff(link, id);
                  link.diffs.set(row.id, {
                    sessionId: row.workSessionId,
                    expires,
                    viewer: typeof row.payload.diffViewerId === "string",
                  });
                }
                return result;
              },
              issuing,
              guard
                ? {
                    artifact: guard.artifact,
                    allowed: (tx) => guard.allowed(tx, mode),
                    deny,
                    ...(reference ? { current: currentFiles } : {}),
                  }
                : undefined,
            ))
          ) {
            if (guard) retire();
            break;
          }
          if (result === undefined) {
            if (guard) retire();
            continue;
          }
          if (result === "closed") break;
          // Never resent: a frame over the limit would close the link and loop on redelivery.
          if (result === "too_large") failed.push({ id: row.id, reason: "frame_too_large" });
          else if (!issuing) sent.push(row.id);
        }
        if (sent.length || failed.length)
          failures.push(
            ...(await this.opts.db.withTenant(tenant, async (tx) => {
              if (!(await this.lockCurrentSocket(tx, device, socket))) return [];
              if (sent.length > 0) {
                await tx
                  .update(deviceCommands)
                  .set({ status: "sent", sentAt: sql`now()` })
                  .where(and(inArray(deviceCommands.id, sent), eq(deviceCommands.status, "pending")));
              }
              const out: DeviceCommandRow[] = [];
              for (const f of failed) {
                if (!this.isCurrentSocket(deviceId, socket)) break;
                const [row] = await tx
                  .update(deviceCommands)
                  .set({ status: "failed", error: f.reason, ackedAt: sql`now()` })
                  .where(
                    and(eq(deviceCommands.id, f.id), inArray(deviceCommands.status, ["pending", "sent"])),
                  )
                  .returning();
                if (row) out.push(row);
              }
              return out;
            })),
          );
        if (batch.length < 500) return failures;
      }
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

  private async reportUndelivered(device: VerifiedDeviceSocket, rows: DeviceCommandRow[]): Promise<void> {
    for (const row of rows) {
      try {
        if (row.kind === "folder.command" || row.kind === "session.artifact.publish") continue;
        if (row.kind === "diff.request") {
          if (typeof row.payload.diffViewerId === "string")
            await this.opts.bus.publish(diffChannel(row.id), "unavailable");
          continue;
        }
        if (row.kind === "runtime.update") {
          await this.opts.db.withTenant(
            { organizationId: device.organizationId, userId: null },
            async (tx) => {
              await assertCurrentDeviceAuthority(tx, device, "socket", "update");
              return onRuntimeUpdateAck(tx, this.maintenance, device, row, false, row.error);
            },
          );
          continue;
        }
        if (row.kind === "folders.list") {
          await this.publishFolders(row.id, { ok: false, reason: "failed" });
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

  private async publishOffline(tx: Tx, device: DeviceRef): Promise<void> {
    await this.opts.realtime.appendEvent(tx, `org:${device.organizationId}`, EventTypes.deviceUpdated, {
      deviceId: device.deviceId,
      status: "offline",
      changed: true,
    });
  }

  private async markOffline(device: DeviceRef, disconnectedAt: Date): Promise<void> {
    if (this.links.has(device.deviceId)) return;
    const changed = await this.opts.db.withTenant(
      { organizationId: device.organizationId, userId: null },
      async (tx) => {
        const rows = await tx
          .update(devices)
          .set({ status: "offline", currentConnectionId: null })
          .where(
            and(
              liveDevice(device),
              eq(devices.status, "online"),
              // Signed links have an exact connection id. Legacy peers still depend on their heartbeat.
              device.binding ? undefined : lt(devices.lastSeenAt, disconnectedAt.toISOString()),
            ),
          )
          .returning({ id: devices.id });
        if (rows.length > 0) await this.publishOffline(tx, device);
        if (!rows.length && device.binding) {
          // A peer can disappear after its claim but before confirming resume.
          await tx.update(devices).set({ currentConnectionId: null }).where(liveDevice(device));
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

/** Same tenant, active device and owner as the authenticated upgrade. */
function liveDevice(device: DeviceRef, requireConnection = true) {
  return and(
    eq(devices.id, device.deviceId),
    eq(devices.ownerUserId, device.ownerUserId),
    ...(device.binding
      ? [
          eq(devices.identityState, "bound"),
          eq(devices.keyGeneration, device.binding.generation),
          eq(devices.keyFingerprint, device.binding.keyId),
          requireConnection ? eq(devices.currentConnectionId, device.binding.connectionId) : undefined,
        ]
      : [eq(devices.identityState, "unbound")]),
    isNull(devices.revokedAt),
  );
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
