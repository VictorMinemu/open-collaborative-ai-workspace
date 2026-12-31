import { createHash, randomUUID } from "node:crypto";
import {
  type AccountSwitchReason,
  type AssistantResend,
  type AssistantSegment,
  ATTACHMENT_DEFAULT_MAX_BYTES,
  type Attachment,
  BACKGROUND_ENDED_MESSAGE,
  BOT_WORK_ZONE_LIMITS,
  CHECKOUT_BUSY,
  CHECKOUT_BUSY_MESSAGE,
  CONNECTOR_BRIDGE_SERVER,
  type CommandOutput,
  canonicalJson,
  type DiffResultFrame,
  DiffStat,
  EffectiveSessionSettings,
  EphemeralTypes,
  type EventFrame,
  EventTypes,
  FolderExecution as ExecutionProof,
  type FolderExecution,
  type FolderExecutionPermit,
  type HelloFrame,
  InterruptPayload,
  isFullAccessReport,
  MESSAGE_SKIPPED_MESSAGE,
  minMode,
  NO_GIT_WORKTREE_MESSAGE,
  onlyRelativePaths,
  PendingRuntime,
  PermissionMode,
  POOL_LIMITS,
  POOL_PROVIDER_OF_RUNTIME,
  PoolProvider,
  PROJECT_FOLDER_UNAVAILABLE,
  PROMPT_FILES_UPDATE_DEVICE,
  PromptControlTarget,
  type RuntimeId,
  RuntimeInfo,
  type RuntimeUsageReceipt,
  redactSecrets,
  SERVER_ONLY_SESSION_EVENTS,
  ServerSessionAction,
  type SessionAccount,
  type SessionAccountLimitedFrame,
  type SessionBrowserGrant,
  type SessionEvent,
  type SessionSkillsAppliedFrame,
  SessionTitle,
  type SessionToolsGrant,
  type SessionVisibilityKind,
  STOP_UNPROVEN_MESSAGE,
  sameFolderGeneration,
  sessionErrorSentence,
  steerSupported,
  TERMINAL_COMMAND_BYTES,
  type TeamProjectRef,
  TITLE_PROMPT_MAX_CHARS,
  TitleFailureCode,
  type TitleResultFrame,
  WORK_SESSION_GRAINS,
  type WorkApproval,
  type WorkBrowserApprovalRequest,
  type WorkCheckoutDecision,
  WorkPrompt,
  type WorkSession,
  type WorkSessionAgentRef,
  WorkSessionChanges,
  WorkSessionChangesInvalidated,
  WorkSessionEventPayload,
  type WorkSessionStatus,
  WorkSessionTerminal,
  type WorkSessionVisibilitySummary,
  type WorkZonePolicy,
} from "@ocw/contracts";
import {
  accountPoolAccounts,
  agents,
  attachments,
  auditEvents,
  conversations,
  deviceCommands,
  devices,
  memoryGrowthCompletions,
  orgMembers,
  orgUnits,
  projects,
  streamEvents,
  streams,
  type TenantDb,
  type Tx,
  tenantOf,
  workApprovals,
  workBrowsers,
  workProjectRepos,
  workPrompts,
  workSessionAllowances,
  workSessions,
} from "@ocw/db";
import {
  CheckoutAdmission,
  CheckoutConflict,
  DEVICE_CHECKOUT_VERSION,
  type ResumeCursor,
  type ResumeFrame,
} from "@ocw/protocol";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  min,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import { conflict, forbidden } from "../../lib/errors";
import type { Jobs } from "../../lib/jobs";
import type { NoticeWriter } from "../../lib/notices";
import type { PoolHealthEvents } from "../../lib/pool-health-events";
import {
  type AccountPoolPort,
  cooldownUntil,
  earliestPoolReset,
  markLimited,
  markNeedsSignIn,
  noAccountSentence,
  type PoolAccountRow,
  type StoredSessionAccount,
  storedSessionAccount,
  usableFor,
} from "../account-pool";
import { attachmentRowsForWorkPrompt, attachmentsForWorkPrompts, type ObjectStorage } from "../artifact";
import type { AuditService } from "../audit";
import {
  assertCurrentDeviceAuthority,
  CommandUndeliverableError,
  type DeviceCommandRow,
  type DeviceHub,
  type DeviceRef,
  type DeviceSessionHandler,
  isVerifiedDeviceSocket,
  lostDeviceAccess,
  nextDeliveryId,
  SENT_TOO_OFTEN,
} from "../device";
import type { IdentityService } from "../identity";
import type { FolderServices } from "../local-folders";
import { memberDirectory, type PermissionService, type ResourceFacts, uuidArray } from "../organization";
import type { RealtimeService } from "../realtime";
import { bundleForSession, type SessionBundle, withSessionCreator } from "../skills";
import {
  type CommandAdmission,
  commandAdmission,
  commandAdmissionCurrent,
  grandfatherSession,
  requestReattachment,
  sessionAdmission,
} from "./admission";
import {
  approvalActorState,
  confirmRetirement,
  pendingRetirement,
  reconcileAllowances,
  sameApprovalScope,
} from "./approval-expiry";
import { announceWorkApproval, workApprovalRecipients } from "./approval-notices";
import { ArtifactDelivery, prepareArtifactCommand } from "./artifact-command";
import { finalizeArtifact } from "./artifact-commit";
import { botLayerForSession } from "./bot-profile";
import { type BrowserAsker, browserGrantFor, browserRequestOf, browserStateOf } from "./browser-grant";
import { childAgents, sourceNote } from "./child-sessions";
import { type AgentControlsLayer, loadControlsContext, type SessionAgentLayer } from "./context";
import {
  CUT_PROMPT,
  dispatchText,
  endJoined,
  GAVE_UP_TEXT,
  holdPrompt,
  joinedText,
  keepsConversation,
  markedTurn,
  markTurn,
  pauseFor,
  pauseTurn,
  relaunch,
  sameDispatchText,
  tooSoon,
  WAITING,
  waitingOf,
} from "./continuity";
import {
  buildRuntimeControls,
  type ControlsContext,
  clampToControls,
  highestAvailableMode,
  pickSettings,
  requestedSettings,
  storedSettings,
  turnMode,
} from "./controls";
import { readableSessions } from "./device-sessions";
import { type SessionFactsRow, sessionFacts, sessionFactsForSessions, sessionResourceOf } from "./facts";
import { allowedPromptFiles } from "./file-authority";
import { assertFolderGeneration, folderApprovalPrompt, folderClosed, folderModeAllowed } from "./folder-gate";
import { announceDisconnect, announceFollowUpdate } from "./follow-notices";
import { recordCompletedFeedback } from "./growth-feedback";
import { lastMove, noteNewThread, ranSince, sessionHistory } from "./history-pack";
import { type ReferenceSnapshot, referenceSnapshot, validateReferences } from "./host-files";
import { hydratePromptImages, imageIdsOf, type PromptImagesPlan, preparePromptImages } from "./images";
import { closeLaunch, type LaunchContext, type LaunchDelivery, launchTurnAllowed } from "./launch-context";
import { retainedTurnAllowed } from "./mcp-audience";
import { namingRulesFor } from "./naming-rules";
import { eachBounded, OrgQueue, type OrgQueueOptions, type OrgTask } from "./org-queue";
import { loadWorkZonePolicy } from "./policy";
import {
  decidePromptFilesAtDispatch,
  finishPromptFiles,
  openPromptFileTransfers,
  type PromptFilesDispatchRefusal,
} from "./prompt-files";
import {
  attempt as promptAttempt,
  recordPromptTransition,
  settleInterrupts,
  transitionIdentity,
} from "./prompt-identity";
import type { ProposalStarts } from "./proposal-starts";
import { type PromptAuthor, publishQueue, queuedPromptOf, queueOrder, waitingFor } from "./queue-order";
import {
  askAgain,
  awaitsReturn,
  cutTurn,
  keptNote,
  nextReturn,
  noteStopped,
  RUNTIME_NOT_READY,
  ranUntilEnd,
  resumingOf,
  START_ANSWER_MINUTES,
  type StartWait,
  startFailureText,
  startRetry,
  turnOfDeadProcess,
} from "./restart";
import { canDeliverResults, enqueueResults } from "./results";
import { applySwitch } from "./runtime-switch";
import { resumeScratchDeletes, scratchRecap } from "./scratch";
import { authorMaySettle } from "./settle";
import {
  applySkillsAck,
  refreshSessionSkills,
  type SkillsRefreshDeps,
  type SkillsRefreshMode,
  skillsPending,
} from "./skills-refresh";
import { ACTIVE_STATES, AT_REST, IN_FLIGHT, mayTransition, UUID_RE } from "./states";
import { decideTitleRequest, heuristicTitle, loadTitleContext } from "./title";
import {
  type DeliverySource,
  loadViewerFieldsForRecipients,
  type SessionProject,
  type ShapeSource,
  withoutViewerFields,
  withViewerFields,
} from "./viewer-fields";

/** Frames published at once by the per-user delivery (one Redis round trip each, bounded concurrency). */
const PUBLISH_BATCH = 200;
/** Sessions decided per read of a delivery (one short system transaction each, never a snapshot of thousands). */
const DELIVER_BATCH = 50;
/**
 * Reads of one delivery at once (WINDOWS #311): the SQL rule per (session, member) is CPU in PostgreSQL, so batches run
 * on separate connections. With the queue's two organizations at once, background deliveries hold at most six of the
 * pool's ten connections.
 */
export const DELIVER_CONCURRENCY = 3;
/** Sessions re-checked per transaction of a sweep: short row locks, so the device's own events interleave. */
const SWEEP_CHUNK = 50;
/** Shutdown: how long the background queue may drain before what still waits is dropped (07.9 fan-out). */
export const BACKGROUND_DRAIN_MS = 5_000;

/** Why live sessions are re-checked (ADR-0012): a policy change, a member's access change, a device opt-out. */
export type ReauthorizeReason = "policy" | "access_changed" | "device_opt_out";

/**
 * 07.13.1.1 (D-05, D-13, PD-03): how one re-check runs. `interruptInFlight: false` lets a Full access turn in flight
 * finish (Assign to me never cuts a turn; the lower settings apply between turns). `cause` names what changed the
 * access in the audit rows only; the device keeps its closed `reason` (Pitfall 2).
 */
export interface ReauthorizeOptions {
  interruptInFlight?: boolean;
  cause?: "owner_changed";
}

/** What a sweep re-checks: every active session of the organization, or of one device (07.9 fan-out). */
interface SweepScope {
  reason: ReauthorizeReason;
  deviceId: string | null;
  /** The person whose change caused it (the admin who saved the policy): the actor of its audit rows. */
  actorUserId: string | null;
}

const UNAUTHORIZED_MODE_ERROR =
  "The device reported Full access without authorization; the session was stopped";

/** 06.1-02: why the hub failed a prompt before sending it, and the plain text the session shows. */
type UndeliveredReason = "image_unavailable" | "frame_too_large";
const UNDELIVERED_PROMPT = new Map<string, string>([
  ["image_unavailable", "An attached image is no longer available"],
  ["frame_too_large", "The images are too large to send to the device"],
]);

/** ADR-0045: what the session says when a queued prompt's files cannot go at dispatch (images keep 06.1's silence). */
const PROMPT_FILES_REFUSED_SENTENCE: Partial<Record<PromptFilesDispatchRefusal, string>> = {
  runtime_too_old: `${PROMPT_FILES_UPDATE_DEVICE} (Settings › Devices). The prompt was not run.`,
  file_too_large: "An attached file is over the size limit now. The prompt was not run.",
  file_unavailable: "An attached file is no longer available. The prompt was not run.",
};

/** 07.18 (PD-02): the hub-origin reason of a command whose pool token could not be opened at send time. */
const ACCOUNT_UNAVAILABLE = "account_unavailable";

/** ADR-0210: what the server itself may fail to prepare for a start, for now. Its other answers are decisions. */
const HUB_START_FAILURES: ReadonlySet<string> = new Set([ACCOUNT_UNAVAILABLE, "command_unavailable"]);

/**
 * 07.13.1.1.4 review WR-02: the `steered_into` a prompt keeps when it ends. A steer still `dispatched` never joined a
 * turn (it never ran, or its device refused it): it then reads as a prompt of its own, so the timeline and the queue
 * show it (failed or cancelled) instead of hiding it inside a turn it never joined. A joined steer (`running`) keeps it.
 */
const STEERED_INTO_AT_END = sql`case when ${workPrompts.status} = 'dispatched' then null else ${workPrompts.steeredInto} end`;

/** `ensureAccount`'s answer: the account a command names (undefined = no pool support, null = the device's login). */
export type AccountCheck =
  | { ok: true; account: StoredSessionAccount | null | undefined }
  /** `denied` = a right is missing, not an account; else `until` is the first reset, when one is known. */
  | { ok: false; message: string; denied?: true; until?: Date | null };

type StoredTokenAccount = Extract<StoredSessionAccount, { kind: "token" }>;
type StoredProxyAccount = Extract<StoredSessionAccount, { kind: "proxy" }>;

/**
 * The account part of a command plan (memory only): 07.18 a token account with its opened token (null = it would not
 * open), or 07.18.1 (D-02, D-04) a proxy account with what its credential binds (null = the session is not this
 * device's), the credential itself minted in `hydrateCommand` for the sent copy only.
 */
type CommandAccountPlan =
  | { kind: "token"; stored: StoredTokenAccount; token: string | null }
  | {
      kind: "proxy";
      stored: StoredProxyAccount;
      claims: {
        sessionId: string;
        deviceId: string;
        organizationId: string;
        runtime: RuntimeId;
        owner: string;
        epoch: string | null;
      } | null;
    };

/** What `prepareCommand` hands to `hydrateCommand` (memory only, never stored). */
interface CommandPlan {
  reference?: { snapshot: ReferenceSnapshot; text: string };
  launch?: LaunchDelivery;
  admission?: CommandAdmission;
  refusal?: string;
  recap?: string;
  folder?: FolderExecutionPermit | null;
  images: PromptImagesPlan | undefined;
  account: CommandAccountPlan | undefined;
  /** 07.13 (PD-09, PD-20): the turn's browser grant, decided at send time; undefined for a device without a browser. */
  browser?: SessionBrowserGrant;
  /** 07.13.1.1 (D-07, D-08, PD-10, PD-13): the turn's `ocw_session` grant, decided at send time (start and prompt). */
  sessionTools?: SessionToolsGrant;
  /** ADR-0135: the turn's author owns the device: it may use their own agent setup there. */
  personalSetup?: boolean;
}

/** The token account a stored `session.start` or `prompt` payload names (the API wrote it; checked anyway), or null. */
function tokenAccountOf(payload: Record<string, unknown>): StoredTokenAccount | null {
  const a = payload.account;
  if (typeof a !== "object" || a === null) return null;
  const { kind, accountId, label } = a as Record<string, unknown>;
  if (
    kind !== "token" ||
    typeof accountId !== "string" ||
    !UUID_RE.test(accountId) ||
    typeof label !== "string"
  ) {
    return null;
  }
  return { kind, accountId, label };
}

/**
 * 07.18.1 (D-02): the proxy account a stored `session.start` or `prompt` payload names (the API wrote it; checked the
 * same way as `tokenAccountOf`), or null. The stored form never holds a credential.
 */
function proxyAccountOf(payload: Record<string, unknown>): StoredProxyAccount | null {
  const a = payload.account;
  if (typeof a !== "object" || a === null) return null;
  const { kind, accountId, label, provider } = a as Record<string, unknown>;
  const parsed = PoolProvider.safeParse(provider);
  if (
    kind !== "proxy" ||
    typeof accountId !== "string" ||
    !UUID_RE.test(accountId) ||
    typeof label !== "string" ||
    !parsed.success
  ) {
    return null;
  }
  return { kind, accountId, label, provider: parsed.data };
}

import {
  bindExecution,
  type ExecutionGrant,
  issuedPromptJoin,
  matchesExecution,
  matchesExistingTurn,
  matchesIssuedAttempt,
  matchesIssuedCommand,
  PromptAuthority,
  receiveRuntimeUsage,
  reconcileLegacyUsage,
} from "./execution-grant";
export type SessionRow = typeof workSessions.$inferSelect;
type CheckoutStart = NonNullable<Parameters<DeviceSessionHandler["onEvent"]>[3]>;
type PromptRow = typeof workPrompts.$inferSelect;
type ApprovalRow = typeof workApprovals.$inferSelect;
type ApprovalTurn = { promptId: string; attemptId: string; deviceId: string; deviceGeneration: number };
function sameApprovalTurn(row: ApprovalRow, turn: ApprovalTurn | null) {
  return (
    !!turn &&
    row.promptId === turn.promptId &&
    row.attemptId === turn.attemptId &&
    row.deviceId === turn.deviceId &&
    row.deviceGeneration === turn.deviceGeneration &&
    row.tool === row.request.tool &&
    !!row.deadline &&
    Date.parse(row.deadline) > Date.now()
  );
}

/** Preserve tool pairing without keeping arbitrary provider identifiers, inputs or results. */
const toolNames = new Set([
  "Bash",
  "Read",
  "Write",
  "Edit",
  "Grep",
  "Glob",
  "WebSearch",
  "WebFetch",
  "Workspace",
]);
/**
 * 07.42-17 (ADR-0117 §3): the runtime's own row for a tool of the connector bridge, without service, tool or account. The
 * web leaves such rows out: the API's `connector.call` is the call's row.
 */
const CONNECTOR_CATEGORY = "Connector";
const isBridgeTool = (name: string) => name.startsWith(`mcp__${CONNECTOR_BRIDGE_SERVER}__`);
function toolKey(id: string) {
  return /^tool_[\da-f]{32}$/.test(id)
    ? id
    : `tool_${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;
}

/** A runtime may echo an earlier selection even on a later turn. A shared stream
 * cannot carry a private name, even when every current subscriber could read it. */
async function privateOutput(tx: Tx, sessionId: string) {
  const rows = await tx
    .select({ refs: workPrompts.hostFileRefs, status: workPrompts.status })
    .from(workPrompts)
    .where(
      and(
        eq(workPrompts.organizationId, tenantOf(tx).organizationId),
        eq(workPrompts.workSessionId, sessionId),
        isNotNull(workPrompts.hostFileRefs),
        isNotNull(workPrompts.permissionMode),
      ),
    );
  if (!rows.length) return null;
  const normalize = (s: string) => s.normalize("NFKC").toLowerCase();
  const names = new Set<string>();
  for (const { refs } of rows)
    for (const file of refs?.files ?? []) {
      const name = file.path.slice(file.path.lastIndexOf("/") + 1);
      names.add(normalize(name));
      names.add(normalize(encodeURIComponent(name)));
      names.add(normalize(file.identity));
    }
  return {
    active: rows.some(({ status }) => status === "running" || status === "dispatched"),
    matches: (value: string) => {
      const text = normalize(value);
      for (const name of names) if (text.includes(name)) return true;
      return false;
    },
  };
}

async function publicOutput(
  tx: Tx,
  sessionId: string,
  event: SessionEvent | AssistantSegment,
): Promise<SessionEvent | AssistantSegment | null> {
  if (
    ![
      "assistant.delta",
      "assistant.segment",
      "assistant.message",
      "assistant.thinking",
      "session.error",
      "file.changed",
      "command.output",
      "runtime.thread_reset",
    ].includes(event.type)
  )
    return event;
  const hidden = await privateOutput(tx, sessionId);
  if (!hidden) return event;
  const { active, matches } = hidden;
  switch (event.type) {
    // Independent fragments can spell a name across frame boundaries. Retain the
    // byte cursor but publish only the checked final message for these turns.
    case "assistant.delta":
      return active || matches(event.text) || matches(event.messageId) ? null : event;
    case "command.output":
      return active || matches(event.text) ? null : event;
    case "assistant.segment":
    case "assistant.message": {
      const messageId = matches(event.messageId) ? toolKey(event.messageId) : event.messageId;
      if (event.type === "assistant.segment")
        return {
          ...event,
          messageId,
          text: active || matches(event.text) ? " ".repeat(event.end - event.start) : event.text,
        };
      return { ...event, messageId, text: matches(event.text) ? "Output withheld." : event.text };
    }
    case "assistant.thinking":
      return matches(event.text) ? { ...event, text: "" } : event;
    case "file.changed":
      return matches(event.path)
        ? { type: "runtime.raw" as const, rawType: "unknown", data: { redacted: true } }
        : event;
    case "session.error":
      return matches(event.message) ? { ...event, message: "Operation unavailable." } : event;
    case "runtime.thread_reset":
      return matches(event.projectName) ? { ...event, projectName: "Project" } : event;
    default:
      return event;
  }
}

/**
 * No protected inputs on a stream or on a historical timeline read. `reported` = the event comes from a device now, and
 * says whether the session's prompt holds a grant of the bridge: only then is a tool the bridge's. Without it the event
 * was stored by this function before, and reads the same again.
 */
export function sharedSessionEvent(event: SessionEvent, reported?: { bridged: boolean }): SessionEvent {
  switch (event.type) {
    case "approval.requested":
      return {
        type: event.type,
        approvalId: event.approvalId,
        tool: "a tool",
        summary: "Waiting for an authorized participant.",
        paths: [],
      };
    case "command.started":
      return { ...event, summary: "Command started" };
    case "tool.started":
    case "tool.requested": {
      const connector = reported
        ? reported.bridged && isBridgeTool(event.name)
        : event.name === CONNECTOR_CATEGORY;
      const name = connector ? CONNECTOR_CATEGORY : toolNames.has(event.name) ? event.name : "Tool";
      return {
        type: event.type,
        toolUseId: toolKey(event.toolUseId),
        name,
        summary: event.type === "tool.started" ? "Tool started" : "Tool requested",
      };
    }
    case "tool.completed":
      return {
        type: event.type,
        toolUseId: toolKey(event.toolUseId),
        ok: event.ok,
        summary: event.ok ? "Tool completed" : "Tool failed",
      };
    case "runtime.raw":
    case "command.output":
      return { type: "runtime.raw", rawType: "unknown", data: { redacted: true } };
    default:
      return event;
  }
}

interface LiveCommand {
  sessionId: string;
  attemptId: string;
  offsets: Partial<Record<CommandOutput["stream"], number>>;
  bytes: number;
  truncated: boolean;
}

/** A sponsored turn keeps the person in user_id and identifies the bot that acted. */
function turnActor(userId: string, agentId?: string | null) {
  return { userId, ...(agentId ? { actorKind: "agent" as const, actorId: agentId, agentId } : {}) };
}

function turnAuthors(authorUserId: string, authorAgentId?: string | null) {
  return { authorUserId, ...(authorAgentId ? { authorAgentId, sponsorUserId: authorUserId } : {}) };
}

/** 07.13 (PD-10): `work_approvals.request` with the optional browser part (absent on every other approval). */
export type StoredApprovalRequest = ApprovalRow["request"] & {
  browser?: WorkBrowserApprovalRequest;
  /** ADR-0160: it is also about a path outside the project, which is never stored. */
  pathsLeftOut?: true;
};

export { ACTIVE_STATES, IN_FLIGHT } from "./states";

const detailColumns = {
  s: workSessions,
  projectName: projects.name,
  projectKind: projects.kind,
  projectExpires: projects.expiresAt,
  projectLocalId: projects.localId,
  deviceName: devices.name,
  deviceStatus: devices.status,
  deviceBrowserVersion: devices.browserVersion,
  deviceBrowserOptIn: devices.browserOptIn,
  deviceHostKind: devices.hostKind,
  deviceRuntimeInfo: devices.runtimeInfo,
  poolId: accountPoolAccounts.id,
  poolLabel: accountPoolAccounts.label,
  poolProvider: accountPoolAccounts.provider,
};

export const wsTopic = (sessionId: string) => `ws:${sessionId}`;

/** Sessions emitted in a transaction, by its tenant context (one per transaction or savepoint), awaiting delivery. */
const pendingDeliveries = new WeakMap<object, Set<string>>();
const iso = (v: string | null) => (v ? new Date(v).toISOString() : null);

export interface WorkSessionDeps {
  launch?: LaunchContext;
  launchCards?: (tx: Tx, ids: string[], seq?: number) => Promise<void>;
  artifacts?: Parameters<typeof prepareArtifactCommand>[1];
  folders?: () => FolderServices | undefined;
  db: TenantDb;
  realtime: RealtimeService;
  audit: AuditService;
  hub: DeviceHub;
  log: FastifyBaseLogger;
  /** The resolver: the per-turn author cap includes the author's `device.full_access` grain (P-07). */
  perms: PermissionService;
  /** Attachment storage (06.1): a prompt's image bytes are read from it at dispatch; null = not configured. */
  storage?: ObjectStorage | null;
  /** The background queue's bounds (07.9 fan-out); tests shorten the retries. */
  background?: Omit<OrgQueueOptions, "log">;
  /**
   * Phase 07.6 (AUTO-06, D-06): the job runtime. A session entering `completed` or `archived` enqueues its memory
   * summary job in the same transaction; the job decides (consent, linked team project, new work). Null = no jobs.
   */
  jobs?: Pick<Jobs, "sendInTx"> | null;
  notices?: NoticeWriter | undefined;
  /**
   * Phase 07.18 (D-02, D-05, PD-02, PD-06): the organization's account pool. A session on a pool-capable device starts
   * on an account the strategy chose, keeps it while it serves, and its device gets the token only in the frame sent.
   * Null = no pool (services built directly in unit tests): every session runs on its device's own login.
   */
  pool?: AccountPoolPort | null;
  /**
   * 07.18.1 review pool WR-01: told when a device's report changes a pool account's health, so the organization's
   * proxy devices hear a fresh `account.sources`. Absent = nobody listens.
   */
  poolHealth?: PoolHealthEvents | undefined;
  /**
   * Phase 07.18.1 (D-02, D-04, ADR-0057): mints the per-session model-proxy credential a proxy account carries in the
   * frame sent to its device (never stored). Null with a proxy account = the command fails `account_unavailable`; an
   * account credential is never sent instead.
   */
  proxyTokens?: Pick<IdentityService, "signModelProxyToken"> | null;
  /**
   * ADR-0045: the server's attachment ceiling (`OCW_ATTACHMENT_MAX_BYTES`); a prompt file's limit is the lower of it
   * and the organization's. Absent (services built directly in unit tests) = the chat default, 25 MiB.
   */
  serverFileMaxBytes?: number;
  /**
   * 07.27-13 (D-23): the skills module is wired, so `GET /api/v1/runtime/skills/:bundleId` serves bundles. Absent or
   * false (services built directly in unit tests) = no session gets a `skills` field.
   */
  skillBundles?: boolean;
}

// Keep the ingress guard in sync with both API-authored runtime events and
// server actions, which never belong to the adapter event union.
const serverOnlyEvents = new Set<string>([
  ...SERVER_ONLY_SESSION_EVENTS,
  ...ServerSessionAction.options.map((option) => option.shape.type.value),
]);

/**
 * Work session domain: DTOs, the shared prompt queue ARBITER (one execution authority: a prompt is
 * dispatched only when the previous one completed) and ingestion of device events. Every state change locks
 * the session row (`SELECT … FOR UPDATE`) first, so the arbiter, REST mutations and device events serialize.
 */
export class WorkSessionService implements DeviceSessionHandler {
  /**
   * Phase 07.9 fan-out (WINDOWS #311): the work that follows a commit (per-user delivery, the `removed` notices, the
   * re-authorization sweeps) runs here, ordered per organization, so the request returns right after its commit.
   */
  readonly background: OrgQueue;

  // The original verified socket object is the key. A reconnect cannot inherit live output.
  private readonly commands = new WeakMap<DeviceRef, Map<string, LiveCommand>>();

  constructor(private readonly deps: WorkSessionDeps) {
    this.background = new OrgQueue({ log: deps.log, ...deps.background });
    deps.realtime.registerEphemeralGuard("ws", EphemeralTypes.workSessionTerminal, async (auth, id, data) => {
      const frame = WorkSessionTerminal.safeParse(data);
      if (!frame.success || frame.data.sessionId !== id) return false;
      const { organizationId, userId } = auth;
      return deps.db.withTenant({ organizationId, userId }, async (tx) => {
        const [row] = await tx
          .select({
            id: workSessions.id,
            createdBy: workSessions.createdBy,
            deviceId: workSessions.deviceId,
            runtime: workSessions.runtime,
          })
          .from(workSessions)
          .where(and(eq(workSessions.id, id), eq(workSessions.organizationId, organizationId)));
        if (!row || row.runtime !== frame.data.origin) return false;
        const facts = await sessionFacts(tx, userId, row);
        const actor = { kind: "user", userId } as const;
        for (const action of [WORK_SESSION_GRAINS.VIEW, WORK_SESSION_GRAINS.TERMINAL_VIEW] as const)
          if (!(await deps.perms.decide(tx, actor, action, facts)).allowed) return false;
        return true;
      });
    });
  }

  /** ADR-0154: the proposals behind private requests to a device's owner (null without approvals). */
  proposalStarts: ProposalStarts | null = null;

  /** 07.18: the account pool `createWorkSession` selects from (null = no pool: the device's own login). */
  get pool(): AccountPoolPort | null {
    return this.deps.pool ?? null;
  }

  /** ADR-0045: the server's ceiling for one prompt file (`OCW_ATTACHMENT_MAX_BYTES`, else the chat default). */
  promptFileCeiling(): number {
    return this.deps.serverFileMaxBytes ?? ATTACHMENT_DEFAULT_MAX_BYTES;
  }

  /** Resolves once the background work of the organization (or of every organization) is done (tests, perf). */
  settled(organizationId?: string): Promise<void> {
    return this.background.whenIdle(organizationId);
  }

  /** Shutdown: drains the background queue for at most BACKGROUND_DRAIN_MS (see `OrgQueue.close`). */
  async close(): Promise<void> {
    const { drained, abandoned } = await this.background.close(BACKGROUND_DRAIN_MS);
    if (!drained) this.deps.log.warn({ abandoned }, "work session background queue abandoned at shutdown");
  }

  // ------------------------------------------------------------------ DTOs

  /**
   * The viewer-neutral DTOs (Phase 07.10, PD-03): no team project, no per-viewer field. A route that does not shape
   * its answer for its viewer (`withViewerFields`) answers less, never more (fail closed).
   */
  async sessions(tx: Tx, filter?: SQL): Promise<WorkSession[]> {
    return (await this.load(tx, filter, null)).map((r) => withoutViewerFields(r.dto));
  }

  async session(tx: Tx, id: string): Promise<WorkSession | null> {
    return (await this.sessions(tx, eq(workSessions.id, id)))[0] ?? null;
  }

  /**
   * One session with its team project (id, name, unit path) for the per-viewer shaping of the detail (Phase 07.10,
   * PD-04): the project travels beside the DTO, never inside it, until `withViewerFields` decides it for a viewer.
   */
  async sessionSource(tx: Tx, id: string): Promise<ShapeSource | null> {
    const [r] = await this.load(tx, eq(workSessions.id, id), null);
    return r ? { dto: r.dto, project: r.project, folderReserved: r.folderReserved } : null;
  }

  /**
   * The sessions `userId` has any audience fact on (Phase 07.9, D-09, Pitfall 8), each with its resolver facts built
   * from the same row by the one builder (`sessionResourceOf`): the list route then decides `work_session.read` on
   * those facts with `perms.filter`, exactly as the detail route decides one session. Rows outside every fact (no
   * creator, device owner, viewer, admin or lead fact) are dropped before any count or directory work. Each row also
   * carries its team project beside the DTO, for the route's per-viewer shaping (Phase 07.10, PD-04).
   */
  async readableSessions(
    tx: Tx,
    userId: string,
    filter?: SQL,
  ): Promise<Array<ShapeSource & { facts: ResourceFacts }>> {
    return (await this.load(tx, filter, userId)).map((r) => ({
      dto: r.dto,
      project: r.project,
      folderReserved: r.folderReserved,
      facts: sessionResourceOf(r.facts, userId),
    }));
  }

  /**
   * The DTO rows (+ the facts row when `userId` is given, narrowed to the sessions where the SQL rule names them).
   * Every DTO carries its audience summary (UI-SPEC R1); its team project travels beside it (`project`, with the unit
   * path) until a viewer's shaping decides whether to name it (Phase 07.10, PD-04). One batched call of
   * `app.work_session_visibility_summary`.
   */
  private async load(
    tx: Tx,
    filter: SQL | undefined,
    userId: string | null,
  ): Promise<
    Array<{
      folderReserved: boolean;
      dto: WorkSession;
      facts: SessionFactsRow;
      project: SessionProject | null;
    }>
  > {
    const rows = await readableSessions(tx, userId, (audience) =>
      tx
        .select({ ...detailColumns, ...audience })
        .from(workSessions)
        .innerJoin(projects, eq(projects.id, workSessions.projectId))
        .innerJoin(devices, eq(devices.id, workSessions.deviceId))
        .leftJoin(accountPoolAccounts, eq(accountPoolAccounts.id, workSessions.poolAccountId))
        .leftJoin(workProjectRepos, eq(workProjectRepos.projectId, workSessions.projectId))
        .leftJoin(orgUnits, eq(orgUnits.id, workProjectRepos.unitId))
        .where(filter)
        .orderBy(desc(workSessions.updatedAt)),
    );
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.s.id);
    // Batch by session, then issue each read in order on this transaction's single connection.
    const queued = await tx
      .select({ id: workPrompts.workSessionId, n: count(), waiting: WAITING, cut: CUT_PROMPT })
      .from(workPrompts)
      .where(and(inArray(workPrompts.workSessionId, ids), eq(workPrompts.status, "queued")))
      .groupBy(workPrompts.workSessionId);
    const pending = await tx
      .select({ id: workApprovals.workSessionId, n: count() })
      .from(workApprovals)
      .where(and(inArray(workApprovals.workSessionId, ids), eq(workApprovals.status, "pending")))
      .groupBy(workApprovals.workSessionId);
    const running = await tx
      .select({ id: workPrompts.workSessionId, since: min(workPrompts.dispatchedAt), cut: CUT_PROMPT })
      .from(workPrompts)
      .where(and(inArray(workPrompts.workSessionId, ids), inArray(workPrompts.status, IN_FLIGHT)))
      .groupBy(workPrompts.workSessionId);
    const dir = await memberDirectory(tx);
    const summaries = await visibilitySummaries(tx, ids);
    // 07.16 (D-06): the bots that started these sessions, by the same lookup as the prompts' bots.
    const starters = await agentRefs(
      tx,
      rows.flatMap((r) => (r.s.startedByAgentId ? [r.s.startedByAgentId] : [])),
    );
    // 07.13 (D-19): the browser state of every session from one policy read and one read of the open pages.
    const policy = await loadWorkZonePolicy(tx);
    const openBrowsers = await tx
      .select({ id: workBrowsers.workSessionId })
      .from(workBrowsers)
      .where(and(inArray(workBrowsers.workSessionId, ids), eq(workBrowsers.state, "open")));
    const live = new Set(openBrowsers.map((r) => r.id));
    const waiting = new Map(queued.map((r) => [r.id, waitingOf(r.waiting)]));
    const q = new Map(queued.map((r) => [r.id, Number(r.n)]));
    const p = new Map(pending.map((r) => [r.id, Number(r.n)]));
    const since = new Map(running.map((r) => [r.id, r.since]));
    const cut = new Map([...queued, ...running].flatMap((r) => (r.cut ? [[r.id, r.cut] as const] : [])));
    return rows.map(
      ({
        s,
        projectName,
        deviceName,
        projectKind,
        projectExpires,
        projectLocalId,
        deviceStatus,
        deviceRevoked,
        facts,
        deviceBrowserVersion,
        deviceBrowserOptIn,
        deviceHostKind,
        deviceRuntimeInfo,
        unitPath,
        poolId,
        poolLabel,
        poolProvider,
      }) => {
        const effective = EffectiveSessionSettings.safeParse(s.effectiveSettings);
        const diffStat = DiffStat.safeParse(s.diffStat);
        const summary = summaries.get(s.id);
        const dto: WorkSession = {
          id: s.id,
          conversationId: s.conversationId,
          // The UI requires a stable grouping id. A reserved copy has only
          // its session and must never expose a navigable project id.
          projectId: s.folderPreparationId ? s.id : s.projectId,
          projectName: s.folderPreparationId ? "Private folder" : projectName,
          deviceId: s.deviceId,
          scratch:
            projectKind === "scratch" && projectExpires
              ? { expiresAt: new Date(projectExpires).toISOString(), deviceName }
              : null,
          runtimeThreadReset:
            projectKind === "folder" && projectLocalId.startsWith("scratch_") && s.runtime === "claude-code",
          deviceName,
          deviceOnline: deviceStatus === "online" && !deviceRevoked,
          // 07.13.1.1 (PD-14): the device's self-reported host label, viewer-neutral (null = never reported).
          deviceHostKind,
          runtime: s.runtime,
          model: s.model,
          permissionMode: s.permissionMode,
          worktree: s.worktree,
          branch: s.folderPreparationId ? null : s.branch,
          status: s.status,
          offlineSince: iso(s.offlineSince),
          completedAt: iso(s.completedAt),
          title: s.title,
          titleSource: s.titleSource,
          pendingRuntime: PendingRuntime.nullable().catch(null).parse(s.pendingRuntime),
          parentSessionId: s.parentSessionId,
          readOnly: s.readOnly,
          // 07.13.1.1.2 (D-01, ADR-0049): one session-level state, viewer-neutral like the title (null = not settled).
          settledAt: iso(s.settledAt),
          createdBy: s.createdBy,
          createdByName: dir.get(s.createdBy)?.displayName ?? null,
          queuedCount: q.get(s.id) ?? 0,
          // ADR-0178: viewer-neutral (a reason, a time and a prompt id), so it rides the shared `ws:` stream as is.
          waiting: s.status === "archived" ? null : (waiting.get(s.id) ?? null),
          // ADR-0200: a state, a time, a fixed sentence and a prompt id: viewer-neutral too.
          resuming: resumingOf(s, cut.get(s.id) ?? null, waiting.get(s.id) != null),
          queueRevision: s.queueRevision,
          pendingApprovals: p.get(s.id) ?? 0,
          lastError: s.lastError && sessionErrorSentence(s.lastError),
          settings: {
            requested: requestedSettings(s),
            effective: effective.success ? effective.data : null,
            pending: s.settingsPending,
          },
          fullAccess:
            s.permissionMode === "fullAccess" ||
            (effective.success && isFullAccessReport(effective.data.permissionMode)),
          runningSince: iso(since.get(s.id) ?? null),
          diffStat: diffStat.success ? diffStat.data : null,
          visibility: summary?.visibility ?? {
            kind: s.visibility,
            activeCount: 0,
            differsFromDefault: false,
            firstTeamName: null,
          },
          createdAt: new Date(s.createdAt).toISOString(),
          updatedAt: new Date(s.updatedAt).toISOString(),
          startedByAgent: agentRefOf(s.startedByAgentId, starters),
          // 07.18 (D-11, PD-19): the account's label only; null = the device's own login.
          poolAccount:
            !s.folderPreparationId && poolId !== null && poolLabel !== null && poolProvider !== null
              ? { id: poolId, label: poolLabel, provider: poolProvider }
              : null,
          // 07.13 (D-19): viewer-neutral (no host, no member), so it rides the shared `ws:` stream as is.
          browser: browserStateOf({
            policy,
            device: {
              browserVersion: s.folderPreparationId ? null : deviceBrowserVersion,
              browserOptIn: !s.folderPreparationId && deviceBrowserOptIn,
            },
            open: live.has(s.id),
          }),
          // 07.13.1.1.4 (D-02, D-08): the device announced steer for the session's runtime. Viewer-neutral (a capability
          // of the device, no host, no member), so it rides the shared `ws:` stream as is.
          steerable: steerSupported(deviceRuntimeInfo, s.runtime),
        };
        return {
          dto,
          folderReserved: !!s.folderPreparationId,
          project:
            !s.folderPreparationId && summary?.teamProject
              ? { ...summary.teamProject, path: unitPath ?? [] }
              : null,
          facts,
        };
      },
    );
  }

  /** Bind even a bodyless human Stop to the current execution while the session
   * is locked. A replacement is a separate prompt and cannot run on stop alone. */
  async interrupt(
    tx: Tx,
    s: SessionRow,
    userId: string,
    expected?: { expectedActivePromptId: string; expectedAttemptId: string },
    replacement?: PromptRow,
  ) {
    if (s.status !== "running" && s.status !== "waiting_approval")
      throw conflict("Nothing is running", "not_running");
    const [current] = await tx
      .select()
      .from(workPrompts)
      .where(
        and(
          eq(workPrompts.organizationId, s.organizationId),
          eq(workPrompts.workSessionId, s.id),
          isNull(workPrompts.steeredInto),
          inArray(workPrompts.status, IN_FLIGHT),
        ),
      )
      .for("update");
    const attemptId = current && promptAttempt(current);
    if (
      !current ||
      !attemptId ||
      !current.executionGrant ||
      !(await matchesExistingTurn(tx, s, current, current.executionGrant)) ||
      (expected &&
        (expected.expectedActivePromptId.toLowerCase() !== current.id ||
          expected.expectedAttemptId.toLowerCase() !== attemptId))
    )
      throw conflict("The running turn changed.", "turn_changed");
    if (!this.controlTargets(s.deviceId))
      throw conflict("This device cannot target a running turn.", "interrupt_unsupported");
    const [prior] = await tx
      .select({ id: deviceCommands.id })
      .from(deviceCommands)
      .where(
        and(
          eq(deviceCommands.organizationId, s.organizationId),
          eq(deviceCommands.deviceId, s.deviceId),
          eq(deviceCommands.workSessionId, s.id),
          eq(deviceCommands.kind, "interrupt"),
          sql`${deviceCommands.payload} #>> '{controlTarget,attemptId}'=${attemptId}`,
          or(
            inArray(deviceCommands.status, ["pending", "sent"]),
            // One replacement for a turn. A plain Stop may follow: the second one ends the runtime (ADR-0207).
            replacement ? sql`${deviceCommands.payload} ? 'replacementPromptId'` : undefined,
          ),
        ),
      )
      .limit(1);
    if (prior) throw conflict("This turn already has a stop request.", "interrupt_pending");
    const controlTarget = { promptId: current.id, attemptId };
    const instruction = replacement
      ? { replacementPromptId: replacement.id, operationId: replacement.operationId }
      : {};
    const commandId = await this.deps.hub.enqueue(tx, {
      deviceId: s.deviceId,
      workSessionId: s.id,
      kind: "interrupt",
      payload: {
        ...(await this.folderFields(tx, s, userId)),
        controlTarget,
        interruptActorId: userId,
        ...instruction,
      },
    });
    await this.expireTurnApprovals(tx, s, current.id);
    await this.deps.audit.record(tx, {
      action: "work_session.interrupted",
      resourceType: "work_session",
      resourceId: s.id,
      sessionId: s.id,
      deviceId: s.deviceId,
      userId,
      metadata: { ...controlTarget, ...instruction, commandId, requestedMode: "interrupt" },
    });
  }

  private async expireTurnApprovals(tx: Tx, s: SessionRow, promptId?: string) {
    const cancelled = await tx
      .update(workApprovals)
      .set({
        status: "expired",
        decision: "expired",
        decidedAt: sql`now()`,
        comment: promptId ? "The turn was interrupted." : null,
      })
      .where(
        and(
          eq(workApprovals.organizationId, s.organizationId),
          eq(workApprovals.workSessionId, s.id),
          promptId ? eq(workApprovals.promptId, promptId) : undefined,
          eq(workApprovals.status, "pending"),
        ),
      )
      .returning();
    for (const approval of cancelled) {
      await this.deps.audit.record(tx, {
        action: "work_approval.expired",
        resourceType: "work_approval",
        resourceId: approval.id,
        deviceId: s.deviceId,
        sessionId: s.id,
        metadata: promptId ? { promptId, reason: "interrupt" } : { reason: "archive" },
      });
      await this.emitApproval(tx, approval);
    }
  }

  /** The original action and its recipient are rechecked before the physical
   * write. A sent command may only ask a negotiated peer for its own receipt. */
  private async interruptAllowed(tx: Tx, s: SessionRow, cmd: DeviceCommandRow) {
    const target = InterruptPayload.safeParse(cmd.payload);
    const actor = cmd.payload.interruptActorId;
    if (
      !target.success ||
      typeof actor !== "string" ||
      !UUID_RE.test(actor) ||
      cmd.deviceId !== s.deviceId ||
      !this.controlTargets(s.deviceId)
    )
      return false;
    if (cmd.status === "sent") return true;
    const { promptId, attemptId } = target.data.controlTarget;
    const [current] = await tx
      .select()
      .from(workPrompts)
      .where(
        and(
          eq(workPrompts.organizationId, s.organizationId),
          eq(workPrompts.workSessionId, s.id),
          eq(workPrompts.id, promptId),
          isNull(workPrompts.steeredInto),
        ),
      );
    if (
      !current?.executionGrant ||
      current.executionGrant.id !== attemptId ||
      !(await matchesExistingTurn(tx, s, current, current.executionGrant)) ||
      !(await this.allowedOnSession(tx, s, actor, "work_session.interrupt"))
    )
      return false;
    if (!IN_FLIGHT.includes(current.status)) return "ended";
    if (cmd.payload.replacementPromptId) {
      if (
        typeof cmd.payload.replacementPromptId !== "string" ||
        !UUID_RE.test(cmd.payload.replacementPromptId)
      )
        return false;
      const [row] = await tx
        .select()
        .from(workPrompts)
        .where(and(waitingFor(s.organizationId, s.id), eq(workPrompts.id, cmd.payload.replacementPromptId)));
      if (
        row?.requestedMode !== "interrupt" ||
        row.authorUserId !== actor ||
        row.operationId !== cmd.payload.operationId ||
        !current.permissionMode ||
        !(await this.controllerAllowed(tx, s, actor, "work_session.interrupt", current.permissionMode)) ||
        !(await this.authorTurn(tx, s, current, current.permissionMode)).ok ||
        !(await this.authorTurn(tx, s, row, current.permissionMode)).ok
      )
        return false;
    }
    return true;
  }

  private async stopping(tx: Tx, s: SessionRow, promptId?: string) {
    const [cmd] = await tx
      .select({ id: deviceCommands.id })
      .from(deviceCommands)
      .where(
        and(
          eq(deviceCommands.organizationId, s.organizationId),
          eq(deviceCommands.deviceId, s.deviceId),
          eq(deviceCommands.workSessionId, s.id),
          eq(deviceCommands.kind, "interrupt"),
          promptId
            ? and(
                sql`${deviceCommands.payload} #>> '{controlTarget,promptId}'=${promptId}`,
                sql`exists (select 1 from app.work_prompts active where active.organization_id=${s.organizationId}
                   and active.work_session_id=${s.id} and active.id=${promptId}
                   and active.execution_grant->>'id'=${deviceCommands.payload} #>> '{controlTarget,attemptId}')`,
              )
            : and(
                sql`${deviceCommands.payload} ? 'controlTarget'`,
                inArray(deviceCommands.status, ["pending", "sent"]),
              ),
        ),
      )
      .limit(1);
    return !!cmd;
  }

  controlTargets(deviceId: string) {
    return this.deps.hub.controlTargets(deviceId);
  }

  async prompts(
    tx: Tx,
    sessionId: string,
    viewerId = tenantOf(tx).userId,
    includeTarget = false,
  ): Promise<WorkPrompt[]> {
    const rows = await tx
      .select()
      .from(workPrompts)
      .where(eq(workPrompts.workSessionId, sessionId))
      .orderBy(...queueOrder());
    const dir = await memberDirectory(tx);
    const images = await attachmentsForWorkPrompts(
      tx,
      rows.map((r) => r.id),
    );
    const allowed =
      viewerId && viewerId === tenantOf(tx).userId && images.size
        ? await allowedPromptFiles(
            tx,
            { kind: "user", userId: viewerId },
            WORK_SESSION_GRAINS.FILES_VIEW,
            sessionId,
            [...images.values()].flatMap(({ inputs, results }) =>
              [...inputs, ...results].map((file) => file.id),
            ),
          )
        : new Set<string>();
    const bots = await promptAgents(tx, rows);
    return rows.map((r) => ({
      ...(includeTarget && r.status === "running" && !r.steeredInto
        ? { attemptId: promptAttempt(r) ?? undefined }
        : {}),
      ...toPrompt(
        r,
        dir.get(r.authorUserId)?.displayName ?? null,
        images.get(r.id)?.inputs.filter((file) => allowed.has(file.id)) ?? [],
        proposedByOf(r, bots),
        agentRefOf(r.authorAgentId, bots),
        images.get(r.id)?.results.filter((file) => allowed.has(file.id)),
      ),
    }));
  }

  async approvalTurn(tx: Tx, s: SessionRow, reconnect = false) {
    if (
      s.status !== "running" &&
      s.status !== "waiting_approval" &&
      !(reconnect && s.status === "host_offline")
    )
      return null;
    const [active, other] = await tx
      .select({ prompt: workPrompts, generation: devices.keyGeneration, identity: devices.identityState })
      .from(workPrompts)
      .innerJoin(
        devices,
        and(
          eq(devices.id, s.deviceId),
          eq(devices.organizationId, s.organizationId),
          isNull(devices.revokedAt),
        ),
      )
      .where(
        and(
          eq(workPrompts.organizationId, s.organizationId),
          eq(workPrompts.workSessionId, s.id),
          isNull(workPrompts.steeredInto),
          inArray(workPrompts.status, IN_FLIGHT),
        ),
      )
      .limit(2);
    const attemptId = active && promptAttempt(active.prompt);
    if (
      !active ||
      other ||
      // ADR-0108: an unbound (v0.6.8 token) device asks at generation 0, as 0.6.8 did. A bound device never does, and
      // its first binding moves the generation, so no approval asked before the upgrade can answer a turn after it.
      (!active.generation && active.identity !== "unbound") ||
      !attemptId ||
      !active.prompt.executionGrant ||
      !(await matchesExistingTurn(tx, s, active.prompt, active.prompt.executionGrant)) ||
      (await this.stopping(tx, s, active.prompt.id))
    )
      return null;
    return {
      promptId: active.prompt.id,
      attemptId,
      deviceId: s.deviceId,
      deviceGeneration: active.generation,
    };
  }

  /** Run with the session locked, including on inventory, policy changes and the periodic sweep.
   * A disconnect alone does not prove that the process holding a callback has gone away. */
  async reconcileApprovals(tx: Tx, s: SessionRow, gone = false) {
    const state = await reconcileAllowances(tx, this.deps, s, gone);
    const outstanding = await tx
      .select({ approval: workApprovals, command: deviceCommands })
      .from(workApprovals)
      .leftJoin(
        deviceCommands,
        and(
          eq(deviceCommands.organizationId, s.organizationId),
          eq(deviceCommands.workSessionId, s.id),
          eq(deviceCommands.deviceId, s.deviceId),
          eq(deviceCommands.kind, "approval.resolve"),
          eq(deviceCommands.id, workApprovals.decisionCommandId),
        ),
      )
      .where(
        and(
          eq(workApprovals.organizationId, s.organizationId),
          eq(workApprovals.workSessionId, s.id),
          or(eq(workApprovals.status, "pending"), inArray(deviceCommands.status, ["pending", "sent"])),
        ),
      );
    if (!outstanding.length) return state;
    const turn = gone || state.pending ? null : await this.approvalTurn(tx, s, true);
    let changed = false;
    for (const { approval, command } of outstanding) {
      const matches = sameApprovalTurn(approval, turn);
      if (
        command &&
        (!matches || (await approvalActorState(tx, this.deps.perms, s, approval)) === "revoked")
      ) {
        await this.deps.hub.supersedeCommands(tx, s.deviceId, [command.id], "approval_expired");
        changed = true;
      }
      if (approval.status !== "pending") continue;
      const [expired] = await tx
        .update(workApprovals)
        .set({ status: "expired", decision: "expired", decidedAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(workApprovals.organizationId, s.organizationId),
            eq(workApprovals.workSessionId, s.id),
            eq(workApprovals.id, approval.id),
            eq(workApprovals.status, "pending"),
            matches ? sql`${workApprovals.deadline}<=clock_timestamp()` : undefined,
          ),
        )
        .returning();
      if (!expired) continue;
      changed = true;
      await this.deps.audit.record(tx, {
        action: "work_approval.expired",
        actorKind: "system",
        resourceType: "work_approval",
        resourceId: expired.id,
        deviceId: s.deviceId,
        sessionId: s.id,
        metadata: { reason: state.pending ? "withdrawn" : gone ? "restart" : "expired" },
      });
      await this.emitApproval(tx, expired);
    }
    if (changed) {
      if (
        !gone &&
        !state.pending &&
        s.status === "waiting_approval" &&
        !(await this.hasPendingApprovals(tx, s.id))
      )
        await this.resumeTurnOrQueue(tx, s);
      else await this.emitSession(tx, s.id);
    }
    return state;
  }

  /** Process evidence and launch the replacement under the same locks as its receipt.
   * The device's generic ACK and terminal events cannot independently open this fence. */
  async onApprovalRetired(
    tx: Tx,
    device: DeviceRef,
    commandId: string,
    proof: { sessionId: string; deviceGeneration: number },
  ) {
    const s = await this.lock(tx, proof.sessionId);
    if (
      !s ||
      s.deviceId !== device.deviceId ||
      s.organizationId !== device.organizationId ||
      proof.deviceGeneration !== (device.binding?.generation ?? 0)
    )
      return false;
    const retirement = await pendingRetirement(tx, s);
    if (
      !retirement ||
      retirement.commandId !== commandId ||
      retirement.deviceGeneration !== proof.deviceGeneration
    )
      return false;
    const [stop] = await tx
      .select()
      .from(deviceCommands)
      .where(
        and(
          eq(deviceCommands.id, commandId),
          eq(deviceCommands.organizationId, s.organizationId),
          eq(deviceCommands.workSessionId, s.id),
          eq(deviceCommands.deviceId, s.deviceId),
          eq(deviceCommands.kind, "session.stop"),
          eq(deviceCommands.status, "sent"),
        ),
      )
      .for("update");
    if (!stop || stop.payload.retireApprovalGeneration !== proof.deviceGeneration) return false;
    await this.confirmRetired(tx, s, retirement, "command");
    if (ACTIVE_STATES.includes(s.status)) {
      await this.requeueUnstarted(tx, s);
      await this.failInFlight(tx, s, "The runtime was retired.");
      if (s.status !== "provisioning") await this.setStatus(tx, s, "host_offline");
      await this.restart(tx, s);
    }
    return true;
  }

  /** Check the committed authorization again after hydration and on the device echo.
   * The provider sees only the one-call decision, even for a session allowance. */
  private async approvalCommandAllowed(tx: Tx, s: SessionRow, cmd: DeviceCommandRow) {
    const approvalId = cmd.payload.approvalId;
    if (
      typeof approvalId !== "string" ||
      !UUID_RE.test(approvalId) ||
      cmd.kind !== "approval.resolve" ||
      cmd.workSessionId !== s.id ||
      cmd.deviceId !== s.deviceId ||
      cmd.organizationId !== s.organizationId ||
      cmd.status === "failed" ||
      cmd.error ||
      tenantOf(tx).userId !== null
    )
      return false;
    const { pending, live } = await reconcileAllowances(tx, this.deps, s);
    if (pending) return false;
    const [row] = await tx
      .select()
      .from(workApprovals)
      .where(
        and(
          eq(workApprovals.organizationId, s.organizationId),
          eq(workApprovals.workSessionId, s.id),
          eq(workApprovals.id, approvalId),
          eq(workApprovals.decisionCommandId, cmd.id),
          sql`${workApprovals.deadline}>clock_timestamp()`,
        ),
      );
    if (
      !row ||
      !sameApprovalTurn(row, await this.approvalTurn(tx, s)) ||
      (row.decision === "deny"
        ? cmd.payload.decision !== "deny" || row.status !== "denied"
        : (row.decision !== "once" && row.decision !== "session") ||
          cmd.payload.decision !== "once" ||
          row.status !== "approved") ||
      !(await this.approvalFilesAllowed(tx, s, row, row.decidedBy)) ||
      (await approvalActorState(tx, this.deps.perms, s, row)) !== "current"
    )
      return false;
    if (s.folderPreparationId && !(await this.commandExecution(tx, cmd))) return false;
    return row.decision !== "session" || live.some((source) => source.approval.id === row.id);
  }

  /** The private approval record can outlive both a grant and the audience at dispatch. */
  private async approvalFilesAllowed(tx: Tx, s: SessionRow, row: ApprovalRow, userId: string | null) {
    const hidden = await privateOutput(tx, s.id);
    if (!hidden?.matches(JSON.stringify(row.request))) return true;
    return (
      !!userId &&
      (
        await this.deps.perms.decide(
          tx,
          { kind: "user", userId },
          WORK_SESSION_GRAINS.FILES_VIEW,
          await sessionFacts(tx, userId, s),
        )
      ).allowed
    );
  }

  /** Only the current participant's detail read can include original tool context. */
  async approvals(tx: Tx, sessionId: string, viewerId: string): Promise<WorkApproval[]> {
    const rows = await tx
      .select()
      .from(workApprovals)
      .where(
        and(
          eq(workApprovals.organizationId, tenantOf(tx).organizationId),
          eq(workApprovals.workSessionId, sessionId),
        ),
      )
      .orderBy(asc(workApprovals.createdAt));
    const pending = rows.some((r) => r.status === "pending");
    const [s] = pending ? await tx.select().from(workSessions).where(eq(workSessions.id, sessionId)) : [];
    const turn = s && !(await pendingRetirement(tx, s)) ? await this.approvalTurn(tx, s) : null;
    const result: WorkApproval[] = [];
    for (const row of rows) {
      const eligible =
        viewerId === tenantOf(tx).userId &&
        row.status === "pending" &&
        sameApprovalTurn(row, turn) &&
        (!s?.folderPreparationId || s.createdBy === viewerId) &&
        (await workApprovalRecipients(tx, this.deps.perms, row.id, viewerId)).includes(viewerId) &&
        !!s &&
        (await this.approvalFilesAllowed(tx, s, row, viewerId));
      result.push(toApproval(row, null, eligible));
    }
    return result;
  }

  /** A session decision lives in the Control Plane. Each runtime gets only one authorized answer. */
  async decideApproval(
    tx: Tx,
    s: SessionRow,
    approval: ApprovalRow,
    userId: string,
    decision: "once" | "session" | "deny",
    comment?: string,
    sourceId?: string,
  ) {
    const caller = tenantOf(tx).userId;
    if (sourceId ? caller !== null || decision !== "once" : caller !== userId) return null;
    const state = await this.reconcileApprovals(tx, s);
    if (
      state.pending ||
      (sourceId &&
        !state.live.some(
          ({ grant, approval: source }) =>
            source.id === sourceId && grant.grantedBy === userId && sameApprovalScope(source, approval),
        ))
    )
      return null;
    const folder = await this.folderFields(tx, s, userId);
    const folderPromptId = s.folderPreparationId ? await folderApprovalPrompt(tx, s, approval) : null;
    if (s.folderPreparationId && (!folderPromptId || decision === "session")) throw folderClosed();
    if (
      approval.status !== "pending" ||
      !sameApprovalTurn(approval, await this.approvalTurn(tx, s)) ||
      !(await this.approvalFilesAllowed(tx, s, approval, userId))
    )
      return null;
    // ADR-0108: an unbound device's generation never moves, so it cannot retire a cached grant. "Allow for this
    // session" answers only this call there; the next call asks again.
    const decided = decision === "session" && approval.deviceGeneration === 0 ? "once" : decision;
    const [row] = await tx
      .update(workApprovals)
      .set({
        status: decided === "deny" ? "denied" : "approved",
        decision: decided,
        decidedBy: userId,
        comment: decision === "deny" && comment ? comment : null,
        decidedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(workApprovals.organizationId, s.organizationId),
          eq(workApprovals.workSessionId, s.id),
          eq(workApprovals.id, approval.id),
          eq(workApprovals.status, "pending"),
          sql`${workApprovals.deadline} > clock_timestamp()`,
        ),
      )
      .returning();
    if (!row) {
      await this.reconcileApprovals(tx, s);
      return null;
    }
    const decisionCommandId = await this.deps.hub.enqueue(tx, {
      deviceId: s.deviceId,
      workSessionId: s.id,
      kind: "approval.resolve",
      payload: {
        ...folder,
        ...(folderPromptId ? { folderPromptId } : {}),
        approvalId: row.id,
        decision: decision === "deny" ? "deny" : "once",
      },
    });
    await tx
      .update(workApprovals)
      .set({ decisionCommandId })
      .where(
        and(
          eq(workApprovals.organizationId, s.organizationId),
          eq(workApprovals.workSessionId, s.id),
          eq(workApprovals.id, row.id),
        ),
      );
    if (decided === "session") {
      await tx.insert(workSessionAllowances).values({
        organizationId: s.organizationId,
        workSessionId: s.id,
        deviceId: s.deviceId,
        deviceGeneration: row.deviceGeneration!,
        approvalId: row.id,
        grantedBy: userId,
        tool: row.request.tool,
      });
    }
    await this.deps.audit.record(tx, {
      action: "work_approval.resolved",
      resourceType: "work_approval",
      resourceId: row.id,
      sessionId: s.id,
      deviceId: s.deviceId,
      actorKind: "user",
      actorId: userId,
      userId,
      result: decision === "deny" ? "denied" : "success",
      metadata: { decision: decided, ...(sourceId ? { sourceId } : {}) },
    });
    await this.emitApproval(tx, row);
    await this.emitSession(tx, s.id);
    return toApproval(row, null);
  }

  // ------------------------------------------------------------------ realtime emitters

  // Only keep the IDs in batches being prepared, never a cached grant or viewer's DTO.
  private readonly preparingDeliveries = new Set<Set<string>>();

  /** An access change invalidates any older private projection before queuing a fresh read.
   * The hook is dropped on rollback. The durable invalidation is shared and carries IDs only. */
  async emitAccessChange(tx: Tx, sessionId: string): Promise<WorkSession | null> {
    tenantOf(tx).afterCommit(() => {
      for (const batch of this.preparingDeliveries) batch.delete(sessionId);
    });
    await this.deps.realtime.appendEvent(tx, wsTopic(sessionId), EventTypes.workSessionVisibilityChanged, {
      workSessionId: sessionId,
    });
    return this.emitSession(tx, sessionId);
  }

  /**
   * The session snapshot, durable on its own stream (`ws:<id>`, gated by the audience rule) and, for the session
   * lists, unstored on the `user:` topic of each person who may read it, after commit (Phase 07.9, D-08, P-08). Nothing
   * about a session is written on `org:`, which every member reads.
   */
  async emitSession(tx: Tx, sessionId: string): Promise<WorkSession | null> {
    const dto = await this.session(tx, sessionId);
    if (!dto) {
      // 07.9-12: the request's own, authorized change took the session out of the caller's audience (a project lead who
      // narrowed it past themself), so the audience backstop hides it from the rest of the caller's transaction. The
      // people who still read it get the snapshot from a system transaction once this one commits; the caller never
      // reads it. A session that is not there (or not in this tenant) emits nothing either way.
      if (tenantOf(tx).userId) this.emitAfterCommitAsSystem(tx, sessionId);
      return null;
    }
    await this.emitSessionSnapshot(tx, dto);
    return dto;
  }

  private async emitSessionSnapshot(tx: Tx, dto: WorkSession): Promise<void> {
    await this.appendSessionSnapshot(tx, dto);
    this.deliverAfterCommit(tx, dto.id);
  }

  private async appendSessionSnapshot(tx: Tx, dto: WorkSession): Promise<void> {
    const sessionId = dto.id;
    // The shared, durable stream carries the viewer-neutral DTO (Phase 07.10, PD-03).
    const seq = await this.deps.realtime.appendEvent(
      tx,
      wsTopic(sessionId),
      EventTypes.workSessionUpdated,
      withoutViewerFields(dto),
    );
    await this.deps.launchCards?.(tx, [sessionId], seq);
  }

  /**
   * The `ws:` snapshot of a session the caller just lost, appended by the system after commit, then delivered; queued
   * in order with the organization's other background work.
   */
  private emitAfterCommitAsSystem(tx: Tx, sessionId: string): void {
    const { organizationId } = tenantOf(tx);
    tenantOf(tx).afterCommit(() =>
      this.background.push(organizationId, {
        kind: "snapshot",
        ids: () => [sessionId],
        run: async () => {
          await this.deps.db.withTenant({ organizationId, userId: null }, async (sys) => {
            const dto = await this.session(sys, sessionId);
            if (dto) await this.appendSessionSnapshot(sys, dto);
          });
          await this.deliverNow(organizationId, [sessionId]);
        },
      }),
    );
  }

  /**
   * Coalesced per transaction (device paths and sweeps emit one session several times): the first emit of a transaction
   * registers one after-commit hook that queues the delivery of every session the transaction emitted. A rolled-back
   * transaction (or savepoint) drops it with its other after-commit hooks. The queue coalesces it further with a
   * delivery still waiting at its tail (07.9 fan-out); the delivery reads the session and its readers when it runs.
   */
  private deliverAfterCommit(tx: Tx, sessionId: string): void {
    const ctx = tenantOf(tx);
    const pending = pendingDeliveries.get(ctx);
    if (pending) {
      pending.add(sessionId);
      return;
    }
    const ids = new Set([sessionId]);
    pendingDeliveries.set(ctx, ids);
    ctx.afterCommit(() =>
      this.background.push(ctx.organizationId, this.deliveryTask(ctx.organizationId, ids)),
    );
  }

  /** A queued delivery of these sessions; absorbs a later delivery queued right behind it (tail coalescing). */
  private deliveryTask(organizationId: string, sessionIds: ReadonlySet<string>): OrgTask {
    const ids = new Set(sessionIds);
    return {
      kind: "deliver",
      ids: () => [...ids],
      run: () => this.deliverNow(organizationId, [...ids]),
      absorb: (next) => {
        if (next.kind !== "deliver") return false;
        for (const id of next.ids()) ids.add(id);
        return true;
      },
    };
  }

  /**
   * Tells the people an audience change removed (`work_session.removed` on their `user:` topic), after commit and in
   * order with the organization's deliveries: an update delivered before it is never followed by one for them, because
   * every later delivery reads the narrowed audience (07.9 fan-out).
   */
  notifyRemovedAfterCommit(tx: Tx, sessionId: string, userIds: readonly string[]): void {
    if (userIds.length === 0) return;
    const { organizationId } = tenantOf(tx);
    const gone = [...userIds];
    tenantOf(tx).afterCommit(() =>
      this.background.push(organizationId, {
        kind: "removed",
        ids: () => [sessionId],
        run: async () => {
          for (const uid of gone) {
            await this.deps.realtime.publishEphemeral(`user:${uid}`, EventTypes.workSessionRemoved, {
              id: sessionId,
            });
          }
        },
      }),
    );
  }

  /**
   * In the background queue, in a fresh read: each session's current DTO goes to the people the resolver lets read it,
   * decided exactly as the detail route decides one person (`work_session.read` on `sessionFactsForSessions`), each frame
   * shaped for its recipient (Phase 07.10, PD-03, PD-04: never one shared DTO naming a project to someone who may not
   * see it named). The resolver applies the same audience, role, module and deny rules as a detail read to
   * each active member with session facts. Unstored (no `user:` stream lock inside the domain
   * transaction, the 07.5-16 lock-order hazard): a missed frame is covered by the list's refetch. The DTO is read before
   * its readers, so a narrowing that commits in between can only remove recipients, never show the new DTO to someone
   * it removed. Throws: the queue retries (07.9 fan-out). Sessions are decided DELIVER_BATCH at a time, each batch in
   * its own read.
   *
   * 07.9-12 (WINDOWS #311, measured in list-perf.int.test.ts): the rule runs once per active member and session (the
   * reasons `work_session_viewers` adds for the panel cost four times more and are not needed here), and the frames are
   * published concurrently in bounded batches. Batching (pinned by delivery-batching.int.test.ts): a batch costs a fixed
   * number of round trips whatever its size (every member's facts on all its sessions in one query, the members' resolver
   * facts and the rules loaded once), and up to DELIVER_CONCURRENCY batches are read at once.
   */
  private async deliverNow(organizationId: string, sessionIds: readonly string[]): Promise<void> {
    const batches: Array<readonly string[]> = [];
    for (let i = 0; i < sessionIds.length; i += DELIVER_BATCH) {
      batches.push(sessionIds.slice(i, i + DELIVER_BATCH));
    }
    await eachBounded(batches, DELIVER_CONCURRENCY, (batch) => this.deliverBatch(organizationId, batch));
  }

  /** File access is viewer-specific. Invalidate detail only, never the shared stream. */
  onFileAccessChanged(device: DeviceRef, sessionIds: string[]) {
    this.background.push(device.organizationId, {
      kind: "fileAccess",
      ids: () => sessionIds,
      run: async () => {
        for (let i = 0; i < sessionIds.length; i += DELIVER_BATCH) {
          const batch = sessionIds.slice(i, i + DELIVER_BATCH);
          const recipients = await this.deps.db.withTenant(this.sys(device), async (tx) => {
            const sessions = await tx
              .select({
                id: workSessions.id,
                deviceId: workSessions.deviceId,
                createdBy: workSessions.createdBy,
              })
              .from(workSessions)
              .where(and(eq(workSessions.deviceId, device.deviceId), inArray(workSessions.id, batch)));
            const members = (
              await tx
                .select({ userId: orgMembers.userId })
                .from(orgMembers)
                .where(isNull(orgMembers.deactivatedAt))
            ).map((m) => m.userId);
            const facts = await sessionFactsForSessions(tx, sessions, members);
            const decider = await this.deps.perms.usersDecider(tx, members);
            return [...facts].flatMap(([sessionId, byUser]) =>
              decider
                .allowed([...byUser.keys()], "work_session.read", (id) => byUser.get(id)!)
                .map((userId) => ({ sessionId, userId })),
            );
          });
          await eachBounded(recipients, PUBLISH_BATCH, ({ sessionId, userId }) =>
            this.deps.realtime.publishEphemeral(`user:${userId}`, EventTypes.workSessionAccessChanged, {
              sessionId,
            }),
          );
        }
      },
    });
  }

  private async deliverBatch(organizationId: string, sessionIds: readonly string[]): Promise<void> {
    const current = new Set(sessionIds);
    this.preparingDeliveries.add(current);
    try {
      await this.deliverCurrentBatch(organizationId, sessionIds, current);
    } finally {
      this.preparingDeliveries.delete(current);
    }
  }

  private async deliverCurrentBatch(
    organizationId: string,
    sessionIds: readonly string[],
    current: ReadonlySet<string>,
  ): Promise<void> {
    const deliveries = await this.deps.db.withTenant({ organizationId, userId: null }, async (tx) => {
      // A different API process may commit a restriction while this worker is preparing frames.
      // Observe stream positions before any projection and check for later access changes in one batch.
      const positions = await tx
        .select({ topic: streams.id, seq: streams.lastSeq })
        .from(streams)
        .where(inArray(streams.id, sessionIds.map(wsTopic)));
      const initial = new Map(positions.map(({ topic, seq }) => [topic, seq]));
      const sources = await this.load(tx, inArray(workSessions.id, [...sessionIds]), null);
      if (sources.length === 0) return [];
      const active = await tx
        .select({ userId: orgMembers.userId })
        .from(orgMembers)
        .where(isNull(orgMembers.deactivatedAt));
      const members = active.map((m) => m.userId);
      // Every member's audience facts on every session of the batch (one query), then the members' resolver facts and
      // the rules (once): each session is decided in memory exactly as `usersAllowed` decides it.
      const factsBySession = await sessionFactsForSessions(
        tx,
        sources.map((s) => s.dto),
        members,
      );
      const decider = await this.deps.perms.usersDecider(tx, members);
      const out: DeliverySource[] = [];
      for (const { dto, project, folderReserved } of sources) {
        const facts = factsBySession.get(dto.id) ?? new Map<string, ResourceFacts>();
        const recipients = decider.allowed([...facts.keys()], "work_session.read", (userId) => {
          const f = facts.get(userId);
          if (!f) throw new Error("session facts missing for a candidate");
          return f;
        });
        out.push({ dto, project, recipients, facts, folderReserved });
      }
      // Phase 07.10 (PD-03, PD-04, PD-05): each recipient gets the session as they read it (its project named or
      // hidden, what in it waits on them), decided for the whole batch.
      const fields = await loadViewerFieldsForRecipients(tx, decider, out);
      // Read committed sees changes even if a subscriber notification is still in transit.
      // Ignore ordinary writes. Each access change queues its own fresh delivery after commit.
      const cursor = sources.map(({ dto }) => {
        const topic = wsTopic(dto.id);
        return sql`(${topic}::text, ${initial.get(topic) ?? 0}::bigint)`;
      });
      const changed = await tx.execute(sql`
        select c.topic from (values ${sql.join(cursor, sql`, `)}) as c(topic, seq)
        where exists (select from app.stream_events e where e.stream_id=c.topic
          and e.seq > c.seq and e.type=${EventTypes.workSessionVisibilityChanged})`);
      const stale = new Set(changed.rows.map((r) => r.topic));
      return out
        .filter(({ dto }) => !stale.has(wsTopic(dto.id)))
        .map(({ dto, recipients }) => ({
          frames: recipients.map((userId) => ({
            userId,
            dto: withViewerFields(dto, fields.get(dto.id)!.get(userId)!),
          })),
        }));
    });
    const frames = deliveries.flatMap((d) => d.frames);
    for (let i = 0; i < frames.length; i += PUBLISH_BATCH) {
      await Promise.all(
        frames
          .slice(i, i + PUBLISH_BATCH)
          .filter(({ dto }) => current.has(dto.id))
          .map(({ dto, userId }) =>
            this.deps.realtime.publishEphemeral(`user:${userId}`, EventTypes.workSessionUpdated, dto),
          ),
      );
    }
  }

  async emitPrompt(tx: Tx, row: PromptRow, queueRevision?: number): Promise<void> {
    const dir = await memberDirectory(tx);
    const bots = await promptAgents(tx, [row]);
    await this.deps.realtime.appendEvent(
      tx,
      wsTopic(row.workSessionId),
      EventTypes.promptUpdated,
      sharedPrompt({
        ...(queueRevision !== undefined ? { queueRevision } : {}),
        ...toPrompt(
          row,
          dir.get(row.authorUserId)?.displayName ?? null,
          [],
          proposedByOf(row, bots),
          agentRefOf(row.authorAgentId, bots),
        ),
      }),
    );
    if (row.sourceSessionId && ["completed", "failed", "cancelled"].includes(row.status))
      // ADR-0200: a failure may be the end of the process, whose turn goes on. The parent hears the end, not the cut.
      await this.syncChildResult(tx, row.organizationId, row.workSessionId, row.status === "failed" ? 10 : 0);
  }

  async emitApproval(tx: Tx, row: ApprovalRow): Promise<void> {
    await this.deps.realtime.appendEvent(
      tx,
      wsTopic(row.workSessionId),
      EventTypes.approvalUpdated,
      toApproval(row, null),
    );
    await announceWorkApproval(tx, this.deps, row);
  }

  // ------------------------------------------------------------------ state machine helpers

  async lock(tx: Tx, sessionId: string): Promise<SessionRow | null> {
    const [row] = await tx.select().from(workSessions).where(eq(workSessions.id, sessionId)).for("update");
    return row ?? null;
  }

  /**
   * 07.13.1.1.2 (D-03, ADR-0049): new work brings a settled session back. Called with the session LOCKED when a queued
   * prompt is dispatched for the first time (`tryDispatch`); never when it is queued (a refused or cancelled prompt did no
   * work), on a re-dispatch, or on the device's `prompt.started`, so a turn's own settle (which always follows its
   * dispatch) is not undone by a late event. No
   * audit (the prompt is audited) and no emit (the caller emits the session after its own change); `updated_at` is
   * left to the caller's write. Answers whether it cleared `settled_at`.
   */
  async reopen(tx: Tx, s: SessionRow): Promise<boolean> {
    const cleared = await tx
      .update(workSessions)
      .set({ settledAt: null })
      .where(and(eq(workSessions.id, s.id), isNotNull(workSessions.settledAt)))
      .returning({ id: workSessions.id });
    s.settledAt = null;
    return cleared.length > 0;
  }

  /** The locked Work Zone row chooses the binding. Admission is fenced in
   * the same transaction as prompt expiry and the terminal notification. */
  private async closeReserved(tx: Tx, s: SessionRow, reason: string) {
    if (!s.folderPreparationId) return;
    const close = this.deps.folders?.()?.closeBound;
    if (!close) throw Error("Missing folder supervisor");
    await close(tx, s, reason);
    const cancelled = await tx
      .update(workPrompts)
      .set({ status: "cancelled", runNext: false, completedAt: sql`now()` })
      .where(and(eq(workPrompts.workSessionId, s.id), eq(workPrompts.status, "queued")))
      .returning();
    for (const p of cancelled)
      await recordPromptTransition(tx, this.deps.audit, p, s.deviceId, {
        action: "cancelled",
        cause: "folder_closed",
      });
    await publishQueue(tx, this, s, cancelled);
  }

  async finishFolder(
    tx: Tx,
    s: SessionRow,
    reason: "owner" | "authority" | "offline" | "command" | "settings" | "missing",
  ) {
    if (!s.folderPreparationId) throw Error("Missing folder binding");
    await this.closeReserved(tx, s, reason);
    if (!ACTIVE_STATES.includes(s.status)) return;
    const message = "This folder session stopped. Check its return status.";
    await this.failInFlight(tx, s, message);
    await this.setStatus(
      tx,
      s,
      reason === "owner" ? "completed" : "failed",
      { lastError: reason === "owner" ? null : message },
      true,
    );
  }

  async setStatus(
    tx: Tx,
    s: SessionRow,
    status: WorkSessionStatus,
    extra: Partial<Pick<SessionRow, "lastError">> = {},
    folderClosed = false,
    source: "platform" | "device" | "retained" | "reopen" = "platform",
    disconnectId?: string,
  ): Promise<void> {
    const wasCompleted = s.status === "completed";
    const entered = s.status !== status;
    const left = s.status;
    if (entered && !mayTransition(s.status, status, source)) return;
    if (!entered && (s.status === "archived" || extra.lastError === undefined)) return;
    if (status === "archived") await this.expireTurnApprovals(tx, s);
    if (s.taintedAt && ["failed", "completed", "archived", "host_offline"].includes(status))
      await closeLaunch(tx, s.id);
    if (
      s.folderPreparationId &&
      !folderClosed &&
      ["failed", "completed", "archived", "host_offline"].includes(status)
    ) {
      await this.closeReserved(tx, s, status);
      await this.failInFlight(tx, s, "This folder session stopped.");
    }
    const [changed] = await tx
      .update(workSessions)
      .set({
        status,
        // ADR-0210: a computer that goes and comes back is no activity. The session keeps its time, and so its place.
        ...(source !== "reopen" && AT_REST.has(left) && AT_REST.has(status)
          ? {}
          : { updatedAt: sql`clock_timestamp()` }),
        // Provisioning after a park only schedules the replacement. A live
        // inventory or launch receipt establishes the actual return.
        ...(entered && status === "host_offline"
          ? { offlineSince: sql`coalesce(${workSessions.offlineSince},clock_timestamp())` }
          : status !== "host_offline" && status !== "provisioning"
            ? { offlineSince: null }
            : {}),
        ...(entered && status === "completed"
          ? { completedAt: sql`clock_timestamp()` }
          : source === "reopen"
            ? { completedAt: null }
            : {}),
        ...(s.checkoutConflict && !ACTIVE_STATES.includes(status) ? { checkoutConflict: null } : {}),
        // ADR-0200: it says why the session is not started. A lost link says nothing about that.
        ...(s.startWait && status !== "provisioning" && status !== "host_offline" ? { startWait: null } : {}),
        ...extra,
        ...(s.mcpGeneration && status !== "running" && status !== "waiting_approval"
          ? { mcpGeneration: null }
          : {}),
      })
      .where(
        and(
          eq(workSessions.organizationId, s.organizationId),
          eq(workSessions.id, s.id),
          eq(workSessions.status, s.status),
        ),
      )
      .returning({
        offlineSince: workSessions.offlineSince,
        completedAt: workSessions.completedAt,
        updatedAt: workSessions.updatedAt,
        startWait: workSessions.startWait,
      });
    if (!changed) throw Error("Session transition lost its lock");
    Object.assign(s, changed, extra);
    if (status !== "running" && status !== "waiting_approval") s.mcpGeneration = null;
    s.status = status;
    if (!ACTIVE_STATES.includes(status)) s.checkoutConflict = null;
    const fromDevice = source === "device" || source === "retained";
    const terminal = fromDevice && (status === "completed" || status === "failed");
    if (entered && (terminal || status === "host_offline")) {
      const sourceId = terminal ? randomUUID() : disconnectId;
      await this.deps.audit.record(tx, {
        action: `work_session.${status}`,
        resourceType: "work_session",
        resourceId: s.id,
        ...(fromDevice
          ? { actorKind: "device" as const, actorId: s.deviceId }
          : { actorKind: "system" as const }),
        sessionId: s.id,
        deviceId: s.deviceId,
        userId: s.createdBy,
        agentId: s.startedByAgentId,
        result: status === "failed" ? "error" : "success",
        metadata: sourceId ? { sourceId } : {},
      });
      if (terminal && sourceId && !s.readOnly)
        await announceFollowUpdate(tx, this.deps, s.id, sourceId, {
          event: status === "completed" ? "task_completed" : "task_failed",
        });
    }
    // Only the device's locked, newly completed session can mint a receipt. Archive
    // remains a summary trigger only. The worker independently checks consent.
    if (
      entered &&
      fromDevice &&
      status === "completed" &&
      this.deps.jobs &&
      !s.startedByAgentId &&
      !tenantOf(tx).userId
    ) {
      const feedback = await tx.execute(sql`select from app.work_prompts p where p.work_session_id=${s.id}
       and p.author_user_id=${s.createdBy} and p.applied_skill_version_id is not null and p.status='completed' limit 1`);
      if (feedback.rows.length) {
        const [receipt] = await tx
          .insert(memoryGrowthCompletions)
          .values({ organizationId: s.organizationId, workSessionId: s.id, lastLocalSeq: s.lastLocalSeq })
          .onConflictDoNothing()
          .returning({ id: memoryGrowthCompletions.id });
        if (
          receipt &&
          !(await this.deps.jobs.sendInTx(tx, "memory_growth.completed", {
            organizationId: s.organizationId,
            workSessionId: s.id,
            receiptId: receipt.id,
          }))
        )
          throw new Error("Completion receipt could not be queued");
      }
    }
    // 07.6 (AUTO-06, D-06, D-07): a finished session may feed its team project's memory. Ids only; the job checks the
    // owner's consent (button or automatic preference), the 07.9 link and whether anything is new.
    if (
      !s.folderPreparationId &&
      !s.mcpBound &&
      !s.readOnly &&
      entered &&
      // A completed session already scheduled this exact summary. Archiving
      // later must not enqueue it again, even after the first job is gone.
      (status === "completed" || (status === "archived" && !wasCompleted)) &&
      this.deps.jobs
    ) {
      await this.deps.jobs.sendInTx(
        tx,
        "work_session.summarize",
        { organizationId: s.organizationId, workSessionId: s.id, mode: "auto" },
        { singletonKey: `ws:${s.id}:${s.lastLocalSeq}` },
      );
    }
    // 07.16 (D-09, PD-16): a bot's session changed state; its card follows and the bot may be woken. The row flag is the
    // debounce of record (one pending wake per session): standard pg-boss queues do not dedupe by key (Pitfall 4). The
    // 3 s delay absorbs an `idle → running` flip of the same dispatch; the handler decides on the state it then reads.
    if (entered) await this.syncBotCard(tx, s);
    // ADR-0158: a child that ended without running what its parent asked still answers.
    if (entered && s.parentSessionId && ["failed", "completed", "archived"].includes(status))
      await this.syncChildResult(tx, s.organizationId, s.id);
    if (entered && status === "idle") await this.syncWaitingAnswers(tx, s);
    // ADR-0200: a start or a turn ended here, so the device may take back the next session that a restart cut.
    if (entered && (left === "provisioning" || left === "running")) this.offerReturns(tx, s);
    if (entered && !ACTIVE_STATES.includes(status)) this.freeFolder(tx, s);
    await this.emitSession(tx, s.id);
  }

  /** ADR-0200: after the commit, the device's distributor looks for what may come back now. */
  private offerReturns(tx: Tx, s: Pick<SessionRow, "organizationId" | "deviceId">) {
    const { organizationId, deviceId } = s;
    tenantOf(tx).afterCommit(() => this.queueReturns(organizationId, deviceId));
  }

  /** ADR-0210: no start waits for an answer that was lost. */
  askStartsAgain(organizationId: string) {
    return this.deps.hub.resendStarts(organizationId, START_ANSWER_MINUTES);
  }

  /** ADR-0200: one waiting look for each device is enough, whoever asked for it. */
  queueReturns(organizationId: string, deviceId: string) {
    this.background.push(organizationId, {
      kind: "returns",
      key: `returns:${deviceId}`,
      ids: () => [deviceId],
      run: () => this.runReturns(organizationId, deviceId),
    });
  }

  /** The distributor (`nextReturn`): one start or one turn at a time, each in its own transaction, while there is room. */
  private async runReturns(organizationId: string, deviceId: string) {
    const tried: string[] = [];
    for (;;) {
      const before = tried.length;
      try {
        const more = await this.deps.db.withTenant({ organizationId, userId: null }, async (tx) => {
          const next = await nextReturn(tx, deviceId, tried);
          if (!next) return false;
          tried.push(`${next.kind}:${next.id}`);
          const s = await this.lock(tx, next.id);
          if (s?.deviceId !== deviceId) return true;
          if (next.kind === "start") await this.startHeld(tx, s);
          else await this.tryDispatch(tx, s, undefined, undefined, true);
          return true;
        });
        if (!more) return;
      } catch (err) {
        // One session never holds up the others. When nothing could be chosen, the queue's own retry applies.
        if (tried.length === before) throw err;
        this.deps.log.warn(
          { deviceId, item: tried.at(-1), code: (err as { code?: unknown } | null)?.code ?? null },
          "a session could not come back",
        );
      }
    }
  }

  /**
   * ADR-0200: the LOCKED session has no process and waits for a start; `note` = what its person must know. ADR-0210: a
   * new connection may be a new computer or a new runtime, so what the last one refused is asked again at once.
   */
  private async holdStart(tx: Tx, s: SessionRow, note: string | null) {
    const lastError = note ?? keptNote(s);
    await this.setStartWait(tx, s, { count: 0, at: new Date().toISOString(), code: null });
    await this.setStatus(tx, s, "provisioning", { lastError });
    this.offerReturns(tx, s);
  }

  /** The LOCKED session's next try of a start that waits comes now. */
  async askNow(tx: Tx, s: SessionRow) {
    if (s.status !== "provisioning" || !s.startWait?.at) return;
    await this.setStartWait(tx, s, { ...s.startWait, at: new Date().toISOString() });
    this.offerReturns(tx, s);
  }

  private async setStartWait(tx: Tx, s: SessionRow, wait: StartWait) {
    s.startWait = wait;
    await tx.update(workSessions).set({ startWait: wait }).where(eq(workSessions.id, s.id));
  }

  /** The LOCKED session's start failed with `error`. Answers whether it waits and is tried again (`startRetry`). */
  private async retryStart(tx: Tx, s: SessionRow, error: string | null): Promise<boolean> {
    if (s.status !== "provisioning" && (s.status !== "idle" || (await this.hasInFlight(tx, s.id))))
      return false;
    const wait = startRetry(s, error);
    if (!wait) return false;
    await this.setStartWait(tx, s, wait);
    await this.setStatus(tx, s, "provisioning", { lastError: s.lastError });
    this.offerReturns(tx, s);
    // Sooner than the minute's scan, which finds the row whatever happens to this process meanwhile.
    const { organizationId, deviceId } = s;
    const soon = Date.parse(wait.at!) - Date.now();
    if (soon < 60_000)
      tenantOf(tx).afterCommit(() => {
        setTimeout(() => this.queueReturns(organizationId, deviceId), soon + 50).unref();
      });
    return true;
  }

  /** ADR-0210: whoever waits for a folder, or for its agent, on this device asks for it again. */
  private askAgain(organizationId: string, deviceId: string, waitedFor: "folder" | "runtime") {
    this.background.push(organizationId, {
      kind: "returns",
      key: `${waitedFor}:${deviceId}`,
      ids: () => [deviceId],
      run: async () => {
        const system = { organizationId, userId: null };
        await this.deps.db.withTenant(system, (tx) => askAgain(tx, deviceId, waitedFor));
        await this.runReturns(organizationId, deviceId);
      },
    });
  }

  private freeFolder(tx: Tx, s: Pick<SessionRow, "organizationId" | "deviceId">) {
    tenantOf(tx).afterCommit(() => this.askAgain(s.organizationId, s.deviceId, "folder"));
  }

  onRuntimesReported(device: DeviceRef) {
    this.askAgain(device.organizationId, device.deviceId, "runtime");
  }

  /** Starting an ended session again asks what its start asks (`restart`), or what waits in it would wait for ever. */
  async assertMayStart(tx: Tx, s: SessionRow) {
    if ((await sessionAdmission(tx, this.deps.perms, s, s.createdBy, s.permissionMode, true)) !== "allowed")
      throw forbidden(
        "This session cannot start again. The person who created it can no longer use its computer or project.",
        "host_admission_required",
      );
  }

  /**
   * ADR-0200: starts the LOCKED session if it waits for that. Whether its creator may still use the computer and the
   * project is decided again; the link's inventory decided it when the wait began.
   */
  async startHeld(tx: Tx, s: SessionRow): Promise<boolean> {
    if (s.status !== "provisioning" || !s.startWait?.at) return false;
    // The computer has just gone: that proves nothing about its conversations, and its next connection starts them.
    if (!(await this.hostOnline(tx, s))) return false;
    if ((await sessionAdmission(tx, this.deps.perms, s, s.createdBy, s.permissionMode, true)) !== "allowed") {
      await this.setStatus(tx, s, "host_offline");
      return false;
    }
    // A change of agent goes first: the one that is not ready may be the one that the person leaves.
    if (s.pendingRuntime && !s.checkoutConflict) await applySwitch(tx, this.deps, this, s, "ended");
    const note = s.lastError;
    const missing = await this.settleThread(tx, s);
    if (missing) {
      await this.retryStart(tx, s, missing);
      return false;
    }
    await this.restart(tx, s);
    if (s.startWait?.at) return false;
    if (note && !s.lastError) await this.setStatus(tx, s, s.status, { lastError: note });
    return true;
  }

  /** ADR-0158: a parent is free again; answers it could not take while it worked (no right to queue) are tried now. */
  private async syncWaitingAnswers(tx: Tx, parent: SessionRow) {
    const { rows } = await tx.execute<{ id: string }>(sql`
      select c.id from app.work_sessions c
       where c.organization_id=${parent.organizationId}::uuid and c.parent_session_id=${parent.id}::uuid
         and c.status<>'archived'
         and (select count(*) from app.work_prompts p where p.organization_id=c.organization_id
                and p.work_session_id=c.id and p.source_session_id=${parent.id}::uuid
                and (p.status in ('completed','failed','cancelled')
                  or (p.status='queued' and c.status in ('completed','failed'))))
           > (select count(*) from app.work_prompts p where p.organization_id=c.organization_id
                and p.work_session_id=${parent.id}::uuid and p.source_session_id=c.id)`);
    for (const { id } of rows) await this.syncChildResult(tx, parent.organizationId, id);
  }

  private async hostOnline(tx: Tx, s: SessionRow) {
    const [host] = await tx
      .select({ status: devices.status, revokedAt: devices.revokedAt })
      .from(devices)
      .where(and(eq(devices.organizationId, s.organizationId), eq(devices.id, s.deviceId)));
    return host?.status === "online" && !host.revokedAt;
  }

  /**
   * Whether the agent can run in the mode that the session's start will have there. The delivery of that start lowers Full
   * access that the computer's owner has withdrawn, so any lower mode of the agent will do (ADR-0210).
   */
  private modeOffered(s: SessionRow, can: RuntimeInfo["capabilities"], fullAccess: boolean) {
    const lowered = s.permissionMode === "fullAccess" && !fullAccess;
    return !!can?.supportsPermissionModes.some((m) =>
      lowered ? m !== "fullAccess" : m === s.permissionMode,
    );
  }

  /** ADR-0158: something the parent asked of this child may have ended. The job reads what is still to be answered. */
  private async syncChildResult(tx: Tx, organizationId: string, workSessionId: string, seconds = 0) {
    await this.deps.jobs?.sendInTx(
      tx,
      "work_session.child_result",
      { organizationId, workSessionId },
      seconds ? { startAfter: new Date(Date.now() + seconds * 1000) } : {},
    );
  }

  /**
   * 07.16 (D-12, PD-16): a bot's session changed what its live card shows (its state, or its mode or model without a
   * state change: code review WR-07): one pending `work_session.bot_sync` per session. The handler refreshes the card
   * only when its fields changed and wakes the bot only for a wake-worthy state not woken yet, so a settings change
   * alone never wakes it. A person's session does nothing, unless their assistant follows it (ADR-0160).
   */
  async syncBotCard(tx: Tx, s: Pick<SessionRow, "id" | "organizationId">): Promise<void> {
    if (!this.deps.jobs) return;
    const flipped = await tx.execute(sql`
      update app.bot_work_sessions set wake_pending = true
       where work_session_id = ${s.id} and not wake_pending
      returning 1`);
    if (flipped.rows.length > 0) {
      await this.deps.jobs.sendInTx(
        tx,
        "work_session.bot_sync",
        { organizationId: s.organizationId, workSessionId: s.id },
        { startAfter: new Date(Date.now() + 3_000) },
      );
    }
  }

  /** `session.start` payload for this session (resume when the runtime already has a session id). */
  folderGeneration(tx: Tx, s: SessionRow, actor?: string, expected?: FolderExecution) {
    return assertFolderGeneration(tx, this.deps.folders?.(), s, actor, expected);
  }

  async folderFields(tx: Tx, s: SessionRow, actor?: string) {
    const folderGeneration = await this.folderGeneration(tx, s, actor);
    return folderGeneration ? { folderGeneration } : {};
  }

  /** ADR-0158: what a change of agent works with, for the routes. */
  get runtimeSwitch(): WorkSessionDeps {
    return this.deps;
  }

  /** A queue drain, hello or proxy request must stop quietly at a closed
   * fence. Refusing to dispatch must not roll back the event that ended a turn. */
  async folderActive(tx: Tx, s: SessionRow) {
    return !s.folderPreparationId || !!(await this.deps.folders?.()?.execution?.(tx, s));
  }

  async startPayload(
    tx: Tx,
    s: SessionRow,
    folderGeneration?: FolderExecution,
    purpose: "admit" | "restart" = "admit",
  ): Promise<Record<string, unknown>> {
    if (s.folderPreparationId) {
      await this.folderGeneration(tx, s, s.createdBy, folderGeneration);
      const bound = ExecutionProof.safeParse(folderGeneration);
      if (
        !bound.success ||
        bound.data.preparationId !== s.folderPreparationId ||
        bound.data.ownerId !== s.createdBy ||
        bound.data.sessionId !== s.id ||
        bound.data.serviceDeviceId !== s.deviceId ||
        bound.data.organizationId !== s.organizationId
      )
        throw new Error("Folder execution is unavailable");
    } else if (folderGeneration) throw new Error("Unexpected folder binding");
    const [p] = await tx
      .select({ localId: projects.localId, kind: projects.kind })
      .from(projects)
      .where(eq(projects.id, s.projectId));
    const requested = requestedSettings(s);
    const account = await this.commandAccount(tx, s);
    if (folderGeneration && account?.kind !== "proxy")
      throw new Error("Folder workspace account unavailable");
    // ADR-0186: a session that only looks gets no skill, and holds no checkout that a restart could prove.
    const skills = s.readOnly ? null : await this.sessionSkills(tx, s);
    let resumeId = s.runtimeSessionId;
    // Codex allocates an id before the first turn creates its on-disk history.
    // Keep the OCW session and queue. Never discard a thread that may have run.
    const move = resumeId && s.runtime === "codex" ? await lastMove(tx, s.id) : null;
    // ADR-0158, ADR-0200: turns of an earlier conversation say nothing about this thread.
    if (move) {
      if (!(await ranSince(tx, s.id, move.seq))) resumeId = null;
    } else if (resumeId && s.runtime === "codex") {
      const [prior] = await tx
        .select({ id: workPrompts.id })
        .from(workPrompts)
        .where(
          and(
            eq(workPrompts.workSessionId, s.id),
            // Requeued turns keep their mode. Legacy completed turns may have no mode.
            or(ne(workPrompts.status, "queued"), isNotNull(workPrompts.permissionMode)),
          ),
        )
        .limit(1);
      if (!prior) resumeId = null;
    }
    return {
      // This server-only binding distinguishes a new admission from a pre-upgrade start or a restart.
      ...(s.readOnly ? { readOnly: true } : {}),
      ...(purpose === "admit" && !s.folderPreparationId && !s.readOnly && p?.kind === "folder"
        ? { checkoutProjectId: s.projectId }
        : {}),
      projectLocalId: p?.localId ?? "",
      ...(folderGeneration ? { folderGeneration } : {}),
      runtime: s.runtime,
      permissionMode: s.permissionMode,
      ...(s.model ? { model: s.model } : {}),
      ...(requested.effort ? { effort: requested.effort } : {}),
      ...(requested.fastMode ? { fastMode: true } : {}),
      ...(requested.contextWindow ? { contextWindow: requested.contextWindow } : {}),
      ...(s.worktree ? { worktree: true } : {}),
      ...(resumeId ? { resumeRuntimeSessionId: resumeId } : {}),
      // 07.18 (PD-02, PD-03): the stored form only (no token); absent for a device without pool support.
      ...(account !== undefined ? { account } : {}),
      // 07.27 (D-23): the skills bundle, by id, hash and names; absent for a device without skills support.
      ...(skills ? { skills } : {}),
    };
  }

  /**
   * 07.27-13 (D-07, D-21, D-23): the skills bundle a `session.start` of this session names, recorded on the session
   * (`work_sessions.skill_bundle_id`, the fact the session view reads) in the same transaction. Null, and the session's
   * bundle cleared, when the device never announced `hello.skills` (an older daemon's payload stays as it was), when no
   * bundle can be served (no storage, the skills module not wired) or when no skill applies. Built in a savepoint: a
   * storage or database failure while building it starts the session without skills (logged with ids only) instead of
   * failing the start or a device's reconnect.
   */
  private async sessionSkills(
    tx: Tx,
    s: Pick<
      SessionRow,
      "id" | "organizationId" | "deviceId" | "projectId" | "createdBy" | "startedByAgentId"
    > &
      Partial<Pick<SessionRow, "skillBundleId" | "skillBundleAppliedId">>,
  ): Promise<SessionBundle | null> {
    const storage = this.deps.skillBundles ? (this.deps.storage ?? null) : null;
    let bundle: SessionBundle | null = null;
    if (storage) {
      const [d] = await tx
        .select({ skills: devices.skillsVersion })
        .from(devices)
        .where(eq(devices.id, s.deviceId));
      if (d && d.skills !== null) {
        const [repo] = await tx
          .select({ unitId: workProjectRepos.unitId })
          .from(workProjectRepos)
          .where(eq(workProjectRepos.projectId, s.projectId))
          .limit(1);
        try {
          // 07.27-31: through the creator's lens, so a restart the system runs builds what her own start builds.
          bundle = await withSessionCreator(tx, s.createdBy, () =>
            tx.transaction((sp) =>
              bundleForSession(sp, storage, {
                organizationId: s.organizationId,
                sessionId: s.id,
                creatorUserId: s.createdBy,
                projectUnitId: repo?.unitId ?? null,
                startedByAgentId: s.startedByAgentId,
              }),
            ),
          );
        } catch (err) {
          this.deps.log.warn(
            { err, workSessionId: s.id, deviceId: s.deviceId, code: "skill_bundle_failed" },
            "session skills bundle not built",
          );
        }
      }
    }
    const bundleId = bundle?.bundleId ?? null;
    // 07.27-31 (D-47): a start is a fresh runtime, so nothing is applied until the device acks this start's bundle.
    await tx
      .update(workSessions)
      .set({ skillBundleId: bundleId, skillBundleAppliedId: null })
      .where(
        and(
          eq(workSessions.id, s.id),
          sql`(${workSessions.skillBundleId} is distinct from ${bundleId}::uuid or ${workSessions.skillBundleAppliedId} is not null)`,
        ),
      );
    if ("skillBundleId" in s) s.skillBundleId = bundleId;
    if ("skillBundleAppliedId" in s) s.skillBundleAppliedId = null;
    return bundle;
  }

  /**
   * The account a command of this session names (PD-03): undefined for a device without pool support (the key is
   * left out, so an older daemon sees today's payload), null for the device's own login, else the stored form.
   */
  private async commandAccount(
    tx: Tx,
    s: Pick<SessionRow, "deviceId" | "poolAccountId">,
  ): Promise<StoredSessionAccount | null | undefined> {
    if (!this.deps.pool) return undefined;
    const [d] = await tx
      .select({ version: devices.accountPoolVersion, modelProxy: devices.modelProxyVersion })
      .from(devices)
      .where(eq(devices.id, s.deviceId));
    if (!d || d.version === null) return undefined;
    if (s.poolAccountId === null) return null;
    const row = await this.deps.pool.get(tx, s.poolAccountId);
    // 07.18.1 (D-02): a device that announced the model proxy gets the proxy form, any other the 07.18 form.
    return row ? storedSessionAccount(row, { modelProxy: d.modelProxy !== null }) : null;
  }

  /** 07.27-31 (D-47): what the skills refresh needs; no storage when bundles are not served (`skillBundles`). */
  private skillsDeps(): SkillsRefreshDeps {
    return {
      hub: this.deps.hub,
      storage: this.deps.skillBundles ? (this.deps.storage ?? null) : null,
      log: this.deps.log,
      emitSession: (tx, sessionId) => this.emitSession(tx, sessionId),
    };
  }

  /** 07.27-31 (D-47): the LOCKED session's bundle re-decided (see `skills-refresh.ts` for the modes). */
  async refreshSkills(tx: Tx, s: SessionRow, mode: SkillsRefreshMode): Promise<{ changed: boolean }> {
    if (s.readOnly || (s.folderPreparationId && !(await this.folderActive(tx, s)))) return { changed: false };
    return refreshSessionSkills(tx, { ...this.skillsDeps(), ...(await this.folderFields(tx, s)) }, s, mode);
  }

  /** Restrict recovery to a person's own initial start, including after assignment. A proposal's session is one too
   * (ADR-0154): the approval its audit names is the Start its creator pressed. A proposer alone proves nothing. */
  async isPersonalCheckout(tx: Tx, s: SessionRow) {
    if (s.worktree || s.readOnly || s.folderPreparationId || s.startedByAgentId || s.mcpBound) return false;
    const [original] = await tx
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.organizationId, s.organizationId),
          eq(auditEvents.action, "work_session.created"),
          eq(auditEvents.sessionId, s.id),
          eq(auditEvents.deviceId, s.deviceId),
          eq(auditEvents.userId, s.createdBy),
          sql`${auditEvents.metadata}->>'projectId'=${s.projectId}`,
          sql`not (${auditEvents.metadata} ? 'startedByAgentId')`,
          sql`(${auditEvents.metadata} ? 'proposedByAgentId') = (${auditEvents.metadata} ? 'approvalId')`,
        ),
      )
      .limit(1);
    return !!original;
  }

  async parkCheckout(tx: Tx, s: SessionRow, startCommandId: string, committed: boolean) {
    s.checkoutConflict = {
      startCommandId,
      choices: committed ? ["copy", "retry", "cancel"] : ["retry", "cancel"],
    };
    await tx
      .update(workSessions)
      .set({ checkoutConflict: s.checkoutConflict })
      .where(eq(workSessions.id, s.id));
  }

  /** A live signed writer can be outside the requester's audience. The row check under the
   * project lock covers starts still queued for delivery. Neither check grants a physical lease.
   * ADR-0111: a folder the device reports without Git is shared, so it never has a writer. */
  async checkoutWriter(tx: Tx, projectId: string, deviceId: string) {
    const connection = this.deps.hub.checkoutConnection(deviceId);
    if (!connection) return null;
    const [project] = await tx
      .select({ git: projects.git })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.deviceId, deviceId)));
    if (project?.git === false) return null;
    const observed = connection.occupied(projectId);
    if (observed) return observed;
    const [writer] = await tx
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(
        and(
          eq(workSessions.projectId, projectId),
          eq(workSessions.deviceId, deviceId),
          eq(workSessions.worktree, false),
          eq(workSessions.readOnly, false),
          isNull(workSessions.folderPreparationId),
          isNull(workSessions.checkoutConflict),
          inArray(workSessions.status, ACTIVE_STATES),
        ),
      )
      .limit(1);
    return writer ? { committed: false } : null;
  }

  /** Reuse the arbiter's current author, attachment and model decisions before making a new writer.
   * A missing link is a loss of authority too. The original audit contains the ordered attachment ids.
   * A prompt an agent only proposed is its author's own: they approved that exact text (ADR-0026, ADR-0160). */
  async checkoutQueueReady(tx: Tx, s: SessionRow) {
    const queued = await tx
      .select()
      .from(workPrompts)
      .where(waitingFor(s.organizationId, s.id))
      .orderBy(...queueOrder())
      .for("update");
    for (const p of queued) {
      if (p.authorAgentId || !(await this.authorTurn(tx, s, p)).ok) return false;
      const [origin] = await tx
        .select({ files: sql<unknown>`${auditEvents.metadata}->'attachmentIds'` })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.action, "work_prompt.queued"),
            eq(auditEvents.sessionId, s.id),
            eq(auditEvents.resourceId, p.id),
            eq(auditEvents.userId, p.authorUserId),
          ),
        )
        .limit(1);
      if (!origin) return false;
      const files = await tx
        .select()
        .from(attachments)
        .where(and(eq(attachments.workPromptId, p.id), eq(attachments.workResult, false)))
        .orderBy(asc(attachments.workPromptPosition))
        .for("share");
      if (
        files.some(
          (file, i) =>
            file.uploaderId !== p.authorUserId ||
            file.status !== "ready" ||
            file.conversationId !== s.conversationId ||
            file.workPromptPosition !== i,
        ) ||
        JSON.stringify(files.map((f) => f.id)) !== JSON.stringify(origin.files ?? [])
      )
        return false;
      if (!(await decidePromptFilesAtDispatch(tx, s, p.id, files, this.promptFileCeiling())).ok) return false;
    }
    return !(await this.hasInFlight(tx, s.id));
  }

  /** Consume exactly the locked marker. The same session, conversation, prompts and files keep their ids. */
  async consumeCheckout(tx: Tx, s: SessionRow, choice: WorkCheckoutDecision["choice"]) {
    if (!s.checkoutConflict) return false;
    const [claimed] = await tx
      .update(workSessions)
      .set({ checkoutConflict: null, ...(choice === "copy" ? { worktree: true, branch: null } : {}) })
      .where(
        and(
          eq(workSessions.id, s.id),
          eq(workSessions.organizationId, s.organizationId),
          eq(workSessions.createdBy, s.createdBy),
          eq(workSessions.status, "provisioning"),
          eq(workSessions.checkoutConflict, s.checkoutConflict),
        ),
      )
      .returning();
    if (!claimed) return false;
    if (choice === "cancel") {
      const cancelled = await tx
        .update(workPrompts)
        .set({ status: "cancelled", runNext: false, completedAt: sql`now()` })
        .where(
          and(
            eq(workPrompts.workSessionId, s.id),
            eq(workPrompts.status, "queued"),
            eq(workPrompts.authorUserId, s.createdBy),
            isNull(workPrompts.authorAgentId),
          ),
        )
        .returning();
      for (const p of cancelled)
        await recordPromptTransition(tx, this.deps.audit, p, s.deviceId, {
          action: "cancelled",
          cause: "checkout_cancelled",
        });
      await publishQueue(tx, this, s, cancelled);
      await this.setStatus(tx, claimed, "completed");
    } else await this.restart(tx, claimed, "admit");
    return true;
  }

  /**
   * ADR-0210: the thread that the LOCKED session's next process resumes. The computer is connected, so waiting for another
   * connection would wait for ever: a thread that cannot be proven there is dropped, and the new one carries the history.
   * Answers what is only missing for now, if anything; then the thread stays.
   */
  private async settleThread(tx: Tx, s: SessionRow): Promise<string | null> {
    if (!s.runtimeSessionId || (await this.canResumeThread(tx, s))) return null;
    const [host] = await tx
      .select({
        info: devices.runtimeInfo,
        fullAccess: devices.fullAccessOptIn,
        removed: projects.removedAt,
      })
      .from(devices)
      .innerJoin(projects, eq(projects.id, s.projectId))
      .where(and(eq(devices.id, s.deviceId), eq(devices.organizationId, s.organizationId)));
    if (!host || host.removed) return PROJECT_FOLDER_UNAVAILABLE;
    const runtime = z
      .array(RuntimeInfo)
      .safeParse(host.info)
      .data?.find((r) => r.id === s.runtime);
    // An older runtime never says what its agent can do, so there is nothing to wait for.
    const can = runtime?.capabilities;
    if (
      !runtime?.installed ||
      runtime.unavailable ||
      (can && !(can.supportsResume && this.modeOffered(s, can, host.fullAccess)))
    )
      return RUNTIME_NOT_READY;
    await this.dropThread(tx, s);
    return null;
  }

  private async dropThread(tx: Tx, s: SessionRow) {
    await tx
      .update(workSessions)
      .set({ runtimeSessionId: null })
      .where(and(eq(workSessions.organizationId, s.organizationId), eq(workSessions.id, s.id)));
    s.runtimeSessionId = null;
  }

  /** A provider thread is only meaningful on its admitted project and adapter.
   * The device and session are locked, and the caller also rechecks live admission.
   * A legacy session without a recorded checkout cannot supply this evidence. */
  private async canResumeThread(tx: Tx, s: SessionRow): Promise<boolean> {
    if (s.checkoutConflict || !CheckoutAdmission.safeParse(s.checkoutAdmission).success) return false;
    const bound = await this.admittedProject(tx, s);
    const runtime = z
      .array(RuntimeInfo)
      .safeParse(bound?.info)
      .data?.find((r) => r.id === s.runtime);
    return (
      runtime?.installed === true &&
      !runtime.unavailable &&
      runtime.capabilities?.supportsResume === true &&
      this.modeOffered(s, runtime.capabilities, bound?.fullAccess === true)
    );
  }

  /** A historical, acknowledged admission matching the current project registration. */
  private async admittedProject(tx: Tx, s: SessionRow) {
    const [bound] = await tx
      .select({ info: devices.runtimeInfo, fullAccess: devices.fullAccessOptIn })
      .from(devices)
      .innerJoin(projects, eq(projects.deviceId, devices.id))
      .innerJoin(deviceCommands, eq(deviceCommands.deviceId, devices.id))
      .where(
        and(
          eq(devices.organizationId, s.organizationId),
          eq(devices.id, s.deviceId),
          eq(devices.status, "online"),
          isNull(devices.revokedAt),
          eq(projects.organizationId, s.organizationId),
          eq(projects.id, s.projectId),
          eq(projects.kind, "folder"),
          isNull(projects.removedAt),
          isNull(projects.folderPreparationId),
          eq(deviceCommands.organizationId, s.organizationId),
          eq(deviceCommands.workSessionId, s.id),
          eq(deviceCommands.kind, "session.start"),
          eq(deviceCommands.status, "acked"),
          sql`${deviceCommands.payload}->>'checkoutProjectId'=${projects.id}::text`,
          sql`${deviceCommands.payload}->>'projectLocalId'=${projects.localId}`,
          // ADR-0158: the project may have been admitted for the agent the session started on. The thread is always the
          // current agent's (a switch clears it), and that agent must have started here too.
          sql`exists (select 1 from app.device_commands own where own.organization_id=${s.organizationId}
            and own.work_session_id=${s.id} and own.device_id=${s.deviceId} and own.kind='session.start'
            and own.status='acked' and own.payload->>'runtime'=${s.runtime}
            and own.payload->>'projectLocalId'=${projects.localId})`,
          sql`coalesce(${deviceCommands.payload}->>'worktree','false')=${String(s.worktree)}`,
        ),
      )
      .limit(1);
    return bound;
  }

  /** (Re)attach the session to a runtime on its device (07.18: on an account that can serve, PD-06). */
  async restart(
    tx: Tx,
    s: SessionRow,
    purpose: "admit" | "restart" | "reopen" | "retry" = "restart",
  ): Promise<void> {
    const source = purpose === "reopen" ? "reopen" : "platform";
    if (s.status !== "provisioning" && !mayTransition(s.status, "provisioning", source)) return;
    // ADR-0158: no process holds the session here, so a waiting change of agent needs no fence of its own.
    // One that is refused now leaves its reason on the session.
    const refused =
      !!s.pendingRuntime && !s.checkoutConflict && !(await applySwitch(tx, this.deps, this, s, "ended"));
    if (s.checkoutConflict) return;
    // ADR-0210: nothing can be said of the conversation of a computer that is off, so it is kept until that is back.
    const away =
      purpose === "reopen" &&
      !!s.runtimeSessionId &&
      !s.folderPreparationId &&
      !(await this.hostOnline(tx, s));
    if ((await reconcileAllowances(tx, this.deps, s)).pending || away) {
      // The device still has to say that the last process is gone. A person who tries again waits for that too.
      if (purpose === "reopen") {
        await this.setStartWait(tx, s, { count: 0, at: new Date().toISOString(), code: null });
        await this.setStatus(tx, s, "provisioning", { lastError: null }, false, source);
      }
      return;
    }
    // A person's session that never ran starts for the first time now, so a busy folder offers the same choice.
    const first =
      purpose === "reopen" &&
      !s.runtimeSessionId &&
      !s.checkoutAdmission &&
      !(await this.everStarted(tx, s)) &&
      (await this.isPersonalCheckout(tx, s));
    if ((await sessionAdmission(tx, this.deps.perms, s, s.createdBy, s.permissionMode, true)) !== "allowed") {
      if (purpose === "admit")
        throw conflict("The host must authorize this session.", "host_admission_required");
      return;
    }
    if (
      (purpose === "reopen" || purpose === "retry") &&
      s.runtimeSessionId &&
      !(await this.canResumeThread(tx, s))
    ) {
      // An explicit reopen or a proven pre-execution refusal may start fresh.
      // Mere absence on a reconnect must keep its original thread parked.
      await tx
        .update(workSessions)
        .set({ runtimeSessionId: null })
        .where(and(eq(workSessions.organizationId, s.organizationId), eq(workSessions.id, s.id)));
      s.runtimeSessionId = null;
    }
    const grant = await this.folderGeneration(tx, s);
    const account = await this.ensureAccount(tx, s);
    if (grant && (!account.ok || account.account?.kind !== "proxy")) throw folderClosed();
    if (purpose === "admit" && !account.ok)
      throw conflict("The checkout is unavailable.", "checkout_unavailable");
    if (first) purpose = "admit";
    // Every start mints a new credential, so nothing is left to replace.
    if (s.relaunch) {
      await tx.update(workSessions).set({ relaunch: null }).where(eq(workSessions.id, s.id));
      s.relaunch = null;
    }
    const payload = await this.startPayload(tx, s, grant, purpose === "admit" ? "admit" : "restart");
    await this.deps.hub.enqueue(tx, {
      deviceId: s.deviceId,
      workSessionId: s.id,
      kind: "session.start",
      payload,
    });
    // ADR-0200: it is on its way. The failures in a row, and their reason, are kept for its answer.
    if (s.startWait) {
      await this.setStartWait(tx, s, { ...s.startWait, at: null });
    }
    if (!payload.resumeRuntimeSessionId) await this.inNewThread(tx, s);
    await this.setStatus(tx, s, "provisioning", refused ? {} : { lastError: null }, false, source);
  }

  /** ADR-0200: the new process does not know the conversation. Its next prompt carries the session's history, and a turn
   * that goes on carries its request again. */
  private async inNewThread(tx: Tx, s: SessionRow) {
    await noteNewThread(tx, this.deps, s);
    await tx
      .update(workPrompts)
      .set({ pause: sql`${workPrompts.pause} || '{"fresh":true}'::jsonb` })
      .where(
        and(
          eq(workPrompts.workSessionId, s.id),
          eq(workPrompts.status, "queued"),
          sql`(${workPrompts.pause}->>'continues')::boolean`,
        ),
      );
  }

  /** Do not replay an old command or overtake an unresolved turn after owner review. */
  async resumeAdmitted(tx: Tx, s: SessionRow, missingOn?: string) {
    // Assignment can change the bundle before the host authorizes reattachment.
    // The original configure could not be delivered. Resolve today's audience
    // again and keep the turn gate closed until the device confirms the bundle.
    if (s.status !== "host_offline" && skillsPending(s)) await this.refreshSkills(tx, s, "resend");
    if (s.status === "idle") {
      await this.tryDispatch(tx, s);
      return;
    }
    if (
      !missingOn ||
      s.status !== "host_offline" ||
      (await this.hasInFlight(tx, s.id)) ||
      (await this.hasPendingApprovals(tx, s.id))
    )
      return;
    // A missing, newer or disconnected link cannot inherit an older observation.
    const [current] = await tx
      .select({ id: devices.id })
      .from(devices)
      .where(
        and(
          eq(devices.id, s.deviceId),
          eq(devices.status, "online"),
          sql`encode(sha256(uuid_send(${devices.currentConnectionId})),'hex')=${missingOn}`,
        ),
      )
      .for("share");
    if (!current) return;
    const [pending] = await tx
      .select({ id: deviceCommands.id })
      .from(deviceCommands)
      .where(
        and(
          eq(deviceCommands.workSessionId, s.id),
          eq(deviceCommands.kind, "session.start"),
          inArray(deviceCommands.status, ["pending", "sent"]),
        ),
      )
      .limit(1);
    if (pending) return;
    // The owner's approval is the same chance as a reconnect.
    await this.setStartWait(tx, s, { count: 0, at: new Date().toISOString(), code: null });
    await this.setStatus(tx, s, "provisioning");
    await this.startHeld(tx, s);
  }

  /** Actor and sponsor decisions always resolve against separate live resources. */
  async promptPermission(
    tx: Tx,
    s: SessionRow,
    userId: string,
    agentId: string | null | undefined,
    action:
      | "work_session.prompt"
      | "work_session.queue"
      | "work_session.reorder_queue"
      | "work_session.archive",
    /** ADR-0176: whose queued message the decision is about, when it is about one. */
    queuedPrompt?: "own" | "other",
  ) {
    const human = await sessionFacts(tx, userId, s, undefined, { queuedPrompt });
    const principal = agentId
      ? { kind: "agent" as const, agentId, onBehalfOfUserId: userId }
      : { kind: "user" as const, userId };
    const target = agentId ? await sessionFacts(tx, userId, s, undefined, { agentId, queuedPrompt }) : human;
    // VIEW is independent of the original PROMPT grant.
    const view = await this.deps.perms.decide(tx, principal, "work_session.read", target, human);
    if (!view.allowed) return view;
    return this.deps.perms.decide(tx, principal, action, target, human);
  }

  /** A controller manipulating someone else's instruction still needs the
   * operation and the host in their own right, at the mode they would exercise. */
  async controllerAllowed(
    tx: Tx,
    s: SessionRow,
    userId: string,
    action:
      | "work_session.steer"
      | "work_session.queue"
      | "work_session.reorder_queue"
      | "work_session.interrupt",
    mode: PermissionMode,
    /** The queued message it is done to (ADR-0176); absent = a message of their own that is only now arriving. */
    prompt?: PromptAuthor,
  ) {
    if (
      (s.folderPreparationId && userId !== s.createdBy) ||
      (s.mcpBound && !(await retainedTurnAllowed(tx, this.deps.perms, s, userId))) ||
      (await sessionAdmission(tx, this.deps.perms, s, userId)) !== "allowed" ||
      !(await this.allowedOnSession(tx, s, userId, action, prompt && queuedPromptOf(prompt, userId)))
    )
      return false;
    const live = await loadControlsContext(tx, this.deps.perms, {
      deviceId: s.deviceId,
      runtime: s.runtime,
      projectId: s.projectId,
      userId,
      inSession: true,
    });
    return !!live && highestAvailableMode(live.ctx, s.model, mode) === mode;
  }

  /** Recheck the humans responsible for the current text and its placement.
   * Older edits that have since been replaced confer no authority. */
  private async controllersCurrent(tx: Tx, s: SessionRow, p: PromptRow, mode: PermissionMode) {
    const changes = await tx.execute<{ action: string; user_id: string | null }>(sql`
      select distinct on(action) action, user_id from app.audit_events
      where organization_id=${s.organizationId} and session_id=${s.id} and resource_id=${p.id}
        and resource_type='work_prompt' and result='success'
        and action in ('work_prompt.edited','work_prompt.reordered')
      order by action,occurred_at desc,id desc`);
    for (const change of changes.rows) {
      const grain =
        change.action === "work_prompt.edited" ? "work_session.queue" : "work_session.reorder_queue";
      if (!change.user_id || !(await this.controllerAllowed(tx, s, change.user_id, grain, mode, p)))
        return false;
    }
    return true;
  }

  /** Persist only the server's identifiers. A steer uses the active execution
   * grant without reserving a second billable attempt. */
  async promptAuthority(
    tx: Tx,
    s: SessionRow,
    p: PromptRow,
    grant: ExecutionGrant,
    steer?: { into: string; controller: string },
  ) {
    const [host] = await tx
      .select({ owner: devices.ownerUserId, generation: devices.keyGeneration })
      .from(devices)
      .where(eq(devices.id, s.deviceId));
    if (!host) throw new Error("Missing execution host");
    return {
      grantId: grant.id,
      ...(steer ? { version: p.version } : {}),
      sessionOwner: s.createdBy,
      deviceOwner: host.owner,
      generation: host.generation,
      projectId: s.projectId,
      accountId: s.poolAccountId,
      authorUserId: p.authorUserId,
      authorAgentId: p.authorAgentId,
      controller: steer?.controller ?? null,
      into: steer?.into ?? null,
    };
  }

  /** Only a first provisioning instruction and an immediately executable arrival
   * can lack QUEUE. Read the creation event under the tenant transaction. */
  async promptAction(tx: Tx, s: SessionRow, p: PromptRow, arriving?: string) {
    const [original] = await tx
      .select({ metadata: auditEvents.metadata })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.action, "work_prompt.queued"),
          eq(auditEvents.resourceId, p.id),
          eq(auditEvents.sessionId, s.id),
          eq(auditEvents.userId, p.authorUserId),
        ),
      )
      .limit(1);
    const mode = original?.metadata?.submission;
    if (mode === "immediate" && (arriving === p.id || p.permissionMode !== null))
      return WORK_SESSION_GRAINS.PROMPT;
    if (mode === undefined && original && p.createdAt === s.createdAt && p.authorUserId === s.createdBy)
      return WORK_SESSION_GRAINS.PROMPT;
    return WORK_SESSION_GRAINS.QUEUE;
  }

  private async allowedOnSession(
    tx: Tx,
    s: SessionRow,
    userId: string,
    action:
      | "work_session.prompt"
      | "work_session.configure"
      | "work_session.steer"
      | "work_session.interrupt"
      | "work_session.queue"
      | "work_session.reorder_queue",
    queuedPrompt?: "own" | "other",
  ) {
    const facts = await sessionFacts(tx, userId, s, undefined, { queuedPrompt });
    const live = await this.deps.perms.usersDecider(tx, [userId]);
    return (["work_session.read", action] as const).every(
      (permission) => live.allowed([userId], permission, () => facts).length === 1,
    );
  }

  /**
   * The per-author decision of one turn (P-07, D-04; 07.16 D-04, PD-07, Pitfall 10), with no write: the mode prompt `p`
   * runs in on session `s` (LOCKED), or why it may not run. The arbiter refuses and audits on `ok: false`; the steer route
   * (07.13.1.1.4 D-01) answers `author_not_allowed` and leaves the prompt queued. A steer must
   * be authorized for the exact mode already in flight, including gaps in the allowed set.
   */
  async authorTurn(
    tx: Tx,
    s: SessionRow,
    p: PromptRow,
    into?: PermissionMode,
    arriving?: string,
  ): Promise<
    | { ok: true; mode: PermissionMode; policy: WorkZonePolicy }
    | {
        ok: false;
        reason: "bot_not_allowed" | "access_revoked" | "mode_not_allowed";
        policy: WorkZonePolicy;
        awaitingReview?: true;
      }
  > {
    // P-07: re-checked on every turn: min(session mode, the author's cap = org policy ∩ device opt-in ∩ the
    // author's device cap (floor for unlisted controllers, nothing for revoked ones) ∩ grain ∩ catalog).
    const loaded = await loadWorkZonePolicy(tx);
    if (!(await launchTurnAllowed(tx, s, p, !!into)))
      return { ok: false, reason: "access_revoked", policy: loaded };
    if (
      s.folderPreparationId &&
      (p.authorUserId !== s.createdBy || p.authorAgentId || !folderModeAllowed(s.permissionMode))
    )
      return { ok: false, reason: "access_revoked", policy: loaded };
    if (s.mcpBound && !(await retainedTurnAllowed(tx, this.deps.perms, s, p.authorUserId)))
      return { ok: false, reason: "access_revoked", policy: loaded };
    // 07.16 (D-04, PD-07, Pitfall 10): a bot's prompt (written in its sponsor's name) is re-decided against the bot's
    // live profile on every turn: no active profile for this session → refused; else its caps join the sponsor's.
    // A prompt written after outside content counts as tainted even before the session is marked (D-08).
    let agent: AgentControlsLayer | undefined;
    if (p.authorAgentId) {
      const layer = await botLayerForSession(tx, this.deps.perms, s);
      if (
        !layer ||
        layer.agentId !== p.authorAgentId ||
        s.createdBy !== p.authorUserId ||
        (p.tainted && !layer.actOnOutsideContent)
      ) {
        return { ok: false, reason: "bot_not_allowed", policy: loaded };
      }
      agent = p.tainted || s.mcpTainted ? { ...layer, tainted: true } : layer;
    }
    // Preserve the bot-specific refusal above. Every remaining author still needs the current host decision.
    const admission = await sessionAdmission(tx, this.deps.perms, s, p.authorUserId);
    if (admission !== "allowed")
      return {
        ok: false,
        reason: "access_revoked",
        policy: loaded,
        ...(admission === "legacy" ? { awaitingReview: true as const } : {}),
      };
    const action = await this.promptAction(tx, s, p, arriving);
    if (!(await this.promptPermission(tx, s, p.authorUserId, p.authorAgentId, action)).allowed)
      return { ok: false, reason: p.authorAgentId ? "bot_not_allowed" : "access_revoked", policy: loaded };
    const author = await loadControlsContext(tx, this.deps.perms, {
      deviceId: s.deviceId,
      runtime: s.runtime,
      userId: p.authorUserId,
      projectId: s.projectId,
      inSession: true,
      policy: loaded,
      ...(agent ? { agent } : {}),
    });
    // A redelivery or a retry cannot raise the authorization of the original turn.
    const requested = minMode(s.permissionMode, p.permissionMode ?? s.permissionMode);
    const ceiling = into ? minMode(requested, into) : requested;
    const cap = author ? highestAvailableMode(author.ctx, s.model, ceiling) : null;
    const mode = turnMode(ceiling, cap);
    if (mode === null || (into && mode !== into)) {
      const revoked = author?.revoked === true && author.cap === null;
      return { ok: false, reason: revoked ? "access_revoked" : "mode_not_allowed", policy: loaded };
    }
    if (!(await this.controllersCurrent(tx, s, p, mode)))
      return { ok: false, reason: "access_revoked", policy: loaded };
    return { ok: true, mode, policy: loaded };
  }

  private readonly checkingReferences = new Set<string>();

  private validateReferenceSet(snapshot: ReferenceSnapshot) {
    const { perms, hub } = this.deps;
    return validateReferences({ core: this.deps, perms, hub }, snapshot);
  }

  /** A resume may restore an idle session without another turn event. Never wait
   * for a host in the resume handler or in a transaction that owns the queue. */
  async onFileResume(device: DeviceRef, sessionIds: string[]) {
    await this.deps.db.withTenant(this.sys(device), async (tx) => {
      await assertCurrentDeviceAuthority(tx, device);
      const ids = await tx
        .selectDistinct({ id: workPrompts.workSessionId })
        .from(workPrompts)
        .where(
          and(
            eq(workPrompts.executionDeviceId, device.deviceId),
            inArray(workPrompts.workSessionId, sessionIds),
            eq(workPrompts.status, "queued"),
            isNotNull(workPrompts.hostFileRefs),
          ),
        )
        .orderBy(asc(workPrompts.workSessionId));
      for (const { id } of ids) {
        const s = await this.lock(tx, id);
        if (s?.deviceId === device.deviceId) await this.tryDispatch(tx, s);
      }
    });
  }

  private checkWaitingReferences(tx: Tx, s: SessionRow, snapshot: ReferenceSnapshot) {
    const { organizationId, deviceId } = s;
    const local = this.deps.hub.isConnectedHere(deviceId);
    const key = [snapshot.promptId, snapshot.revision, snapshot.proof].join(":");
    const resume = async () => {
      if (this.checkingReferences.has(key)) return;
      this.checkingReferences.add(key);
      try {
        const accepted = await this.validateReferenceSet(snapshot).catch(() => false);
        await this.deps.db.withTenant({ organizationId, userId: null }, async (locked) => {
          // Lock the same device before the session. A new socket owns its own resume.
          const [host] = await locked
            .select({ connection: devices.currentConnectionId })
            .from(devices)
            .where(eq(devices.id, deviceId))
            .for("share");
          if (host?.connection !== snapshot.connectionId) return;
          // A disconnect retires the live lease before the grace timer parks the session.
          // Only the confirmed replacement may continue its queue.
          if (local && !this.deps.hub.isConnectedHere(deviceId)) return;
          if (
            !local &&
            !(await this.deps.hub.sessionFileBinding(locked, this.deps.perms, {
              deviceId,
              sessionId: snapshot.sessionId,
              projectId: snapshot.projectId,
            }))
          )
            return;
          const current = await this.lock(locked, snapshot.sessionId);
          if (current?.deviceId === deviceId)
            await this.tryDispatch(locked, current, undefined, { snapshot, accepted });
        });
      } finally {
        this.checkingReferences.delete(key);
      }
    };
    tenantOf(tx).afterCommit(() => {
      setImmediate(() => {
        void resume().catch(() => {
          this.deps.log.warn({ sessionId: snapshot.sessionId }, "prompt file validation unavailable");
        });
      });
    });
  }
  /**
   * The arbiter. Call with the session row LOCKED. Dispatches the next queued prompt only when the session is
   * idle and nothing is in flight, so prompts from many users execute strictly one at a time, in queue order.
   */
  async tryDispatch(
    tx: Tx,
    s: SessionRow,
    arriving?: string,
    checked?: string | { snapshot: ReferenceSnapshot; accepted: boolean },
    /** ADR-0200: the device's distributor found room for a turn that a restart cut. */
    returning = false,
  ): Promise<PromptRow | null> {
    if (!(await this.readyForTurn(tx, s))) return null;
    // ADR-0158: a change of agent takes effect here, between turns. The queue waits for the replacement.
    if (s.pendingRuntime && (await applySwitch(tx, this.deps, this, s, "live"))) return null;
    let account: AccountCheck | undefined;
    let skillsChecked = false;
    for (;;) {
      const [next] = await tx
        .select()
        .from(workPrompts)
        .where(waitingFor(s.organizationId, s.id))
        .orderBy(...queueOrder())
        .limit(1);
      if (!next) return null;
      // ADR-0178: an attempt to go on just failed; the queue keeps its order and waits for the next one.
      if (tooSoon(next)) return null;
      // ADR-0200: a turn that a restart cut goes on when the device has room for it.
      if (awaitsReturn(next) && !returning) {
        this.offerReturns(tx, s);
        return null;
      }
      const continues = next.pause?.continues === true;

      const decided = await this.authorTurn(tx, s, next, undefined, arriving);
      if (!decided.ok) {
        // A missing historical decision parks the queue. Loss of one author's
        // rights must not strand a different eligible person behind them.
        if (decided.awaitingReview) return null;
        await this.refusePrompt(tx, s, next, decided.reason);
        continue;
      }
      let reference: ReferenceSnapshot | null = null;
      if (next.hostFileRefs && !continues) {
        if (this.deps.hub.awaitingFileResume(s.deviceId)) return null;
        reference = await referenceSnapshot(tx, this.deps, s, next);
        if (!reference) {
          await this.refusePrompt(tx, s, next, "file_unavailable");
          continue;
        }
        // An immediate arrival has just passed the same exact lookup at the route
        // and still holds the checked session and binding. A waiting row has not.
        if (arriving !== next.id || checked !== reference.proof) {
          if (
            !checked ||
            typeof checked === "string" ||
            checked.snapshot.promptId !== next.id ||
            checked.snapshot.revision !== reference.revision ||
            checked.snapshot.version !== reference.version
          ) {
            this.checkWaitingReferences(tx, s, reference);
            return null;
          }
          if (!checked.accepted || canonicalJson(checked.snapshot) !== canonicalJson(reference)) {
            await this.refusePrompt(tx, s, next, "file_unavailable");
            continue;
          }
        }
      }
      if (!skillsChecked) {
        skillsChecked = true;
        // 07.27-31 (D-21, D-47): an audience change that sent no signal is caught here, before a turn starts; while
        // the device has not acked the session's bundle, the queue waits (nothing is refused).
        await this.refreshSkills(tx, s, "backstop");
        if (skillsPending(s)) return null;
      }
      // A runtime drops an id it has already had: without an unused writing the turn would never end.
      if ((await nextDeliveryId(tx, { deviceId: s.deviceId, workSessionId: s.id }, next.id)) === null) {
        await this.refusePrompt(tx, s, next, "sent_too_often");
        await this.setStatus(tx, s, s.status, { lastError: SENT_TOO_OFTEN });
        continue;
      }
      const mode = decided.mode;
      // D-05, P-08, ADR-0045: the model can change while a prompt with attachments waits. Images it reads go inline;
      // every other file (an image it cannot read included) goes into the working tree. A device that cannot take
      // them, or a file over a limit lowered since, refuses the prompt (audited) and the arbiter moves on.
      // ADR-0200: a process without the conversation has not seen the files either.
      const filesForPrompt =
        continues && keepsConversation(s, next) ? [] : await attachmentRowsForWorkPrompt(tx, next.id);
      if (
        filesForPrompt.length &&
        !(await stillAttachable(
          tx,
          next,
          filesForPrompt.map((file) => file.id),
        ))
      ) {
        await this.refusePrompt(tx, s, next, "file_unavailable");
        continue;
      }
      const prepared = await decidePromptFilesAtDispatch(
        tx,
        s,
        next.id,
        filesForPrompt,
        this.promptFileCeiling(),
      );
      if (!prepared.ok) {
        await this.refusePrompt(tx, s, next, prepared.reason);
        const lastError = PROMPT_FILES_REFUSED_SENTENCE[prepared.reason];
        if (lastError) await this.setStatus(tx, s, s.status, { lastError });
        continue;
      }
      const images = prepared.inline;
      // 07.18 (PD-06, PD-16): the session's account, replaced first when it can no longer serve. With none at all
      // (fallback off, or the device's own login not signed in) the prompt waits for one (ADR-0178); a right that is
      // missing refuses the turn with the no_account sentence.
      account ??= await this.ensureAccount(tx, s, { authorId: next.authorUserId });
      if (!account.ok) {
        if (!account.denied) {
          await holdPrompt(tx, this, s, next, account.until ?? null);
          return null;
        }
        await this.refusePrompt(tx, s, next, "no_account");
        await this.setStatus(tx, s, s.status, { lastError: account.message });
        continue;
      }
      if (await relaunch(tx, this.deps, s, account.account?.kind === "proxy")) {
        // The turn is decided and only waits for its process, so a member without the queue right keeps it.
        if (next.permissionMode === null) {
          await tx.update(workPrompts).set({ permissionMode: mode }).where(eq(workPrompts.id, next.id));
          await this.reopen(tx, s);
        }
        return null;
      }
      const grant = s.folderPreparationId ? await this.deps.folders?.()?.execution?.(tx, s) : null;
      if (
        s.folderPreparationId &&
        (!grant ||
          mode === "fullAccess" ||
          account.account?.kind !== "proxy" ||
          images.length ||
          prepared.files.length)
      )
        return null;
      const executionGrant = await bindExecution(tx, s, next, account.account?.kind === "proxy");
      const [dispatched] = await tx
        .update(workPrompts)
        .set({
          status: "dispatched",
          runNext: false,
          dispatchedAt: sql`now()`,
          permissionMode: mode,
          executionGrant,
          executionMode: next.requestedMode === "interrupt" ? null : "queue",
          ...(next.pause
            ? { pause: { ...next.pause, reason: null, until: null, retryAt: null, stopped: false } }
            : {}),
        })
        .where(eq(workPrompts.id, next.id))
        .returning();
      // 07.13.1.1.2 (D-03): a queued prompt that starts reopens a settled session; `setStatus` below emits it. Only on
      // its FIRST dispatch: a prompt re-queued after it was sent (07.18 account failover, a lost runtime, a device that
      // never started it) is the same work, and a settle made since (by its own turn's agent, or a person while it ran)
      // stands (review WR-01). `permission_mode` is written only here and never cleared by a requeue, so null = never
      // dispatched.
      if (next.permissionMode === null) await this.reopen(tx, s);
      // ADR-0045: the transfers exist only for a prompt that is actually sent.
      const files = await openPromptFileTransfers(tx, s, next.id, prepared);
      await this.deps.hub.enqueue(tx, {
        deviceId: s.deviceId,
        workSessionId: s.id,
        kind: "prompt",
        // D-04, P-03: ids only. The hub reads the bytes after its flush transaction; nothing hydrated is stored.
        payload: {
          ...(grant ? { folderGeneration: grant.generation } : {}),
          promptId: next.id,
          promptAuthority: {
            ...(await this.promptAuthority(tx, s, next, executionGrant)),
            ...(reference ? { reference: reference.identity } : {}),
          },
          ...(executionGrant.precision
            ? { executionGrant: { id: executionGrant.id, model: executionGrant.model } }
            : {}),
          // A reference command is never executable as ordinary text, even after restart.
          ...(reference ? {} : { text: dispatchText(s, next, await joinedText(tx, s, next)) }),
          ...(this.deps.storage && (await canDeliverResults(tx, this.deps.perms, s, next))
            ? { deliverResults: true }
            : {}),
          permissionMode: mode,
          ...(images.length > 0 ? { imageAttachmentIds: images.map((a) => a.id) } : {}),
          // ADR-0045: transfer ids, repo-relative paths, sizes and digests; the device fetches the bytes itself.
          ...(files.length > 0 ? { files } : {}),
          // 07.18 (PD-02, PD-03): the stored form; the token is added at send time only.
          ...(account.account !== undefined ? { account: account.account } : {}),
        },
      });
      // D-04: every turn's effective mode is audited (actor = the prompt's author, device, session, org).
      await this.deps.audit.record(tx, {
        action: "work_prompt.dispatched",
        resourceType: "work_prompt",
        resourceId: next.id,
        ...turnActor(next.authorUserId, next.authorAgentId),
        deviceId: s.deviceId,
        sessionId: s.id,
        metadata: {
          ...transitionIdentity(dispatched!),
          requestedMode: s.permissionMode,
          effectiveMode: mode,
          capped: mode !== s.permissionMode,
          ...(mode === "fullAccess" ? { fullAccess: true } : {}),
          ...(images.length > 0 ? { imageCount: images.length } : {}),
          ...(files.length > 0 ? { fileCount: files.length } : {}),
        },
      });
      await publishQueue(tx, this, s, [dispatched!]);
      await this.setStatus(tx, s, "running");
      return dispatched!;
    }
  }

  /**
   * 07.18 (D-05, PD-06, PD-16): call with the session row LOCKED, before a turn or a (re)start is enqueued. A session
   * keeps its account while it can serve; one removed, disabled, needing a new sign-in, cooling or of another kind is
   * replaced by the strategy's next usable account, else by the device's own login under fallback when that login is
   * signed in, else refused. A session on the device's own login stays there (a limit moves it: plan 10). `account`
   * is what the command names: undefined for a device without pool support (no key at all), null for the device's
   * own login. 07.13.1.1.4 review WR-06: the steer route calls it too (and refuses on a switch or a refusal).
   *
   * 07.18.1 review WR-04: `proxyOnly` (the model proxy's own switches, `createModelProxySessionPort`) keeps only an
   * account the proxy can serve and switches only to one (a Claude token, a server-held ChatGPT account): never to a
   * device's own sign-in slot, never to the device's own login. When none is left it refuses with the no-account
   * sentence and the session keeps its account (the next dispatch decides any fallback the 07.18 way).
   */
  async ensureAccount(
    tx: Tx,
    s: SessionRow,
    opts: { proxyOnly?: boolean; authorId?: string } = {},
  ): Promise<AccountCheck> {
    const proxyOnly = opts.proxyOnly === true || !!s.folderPreparationId;
    const denied = { ok: false as const, denied: true as const, message: noAccountSentence(null) };
    if (s.folderPreparationId && (!s.poolAccountId || !this.deps.pool || !(await this.folderActive(tx, s))))
      return denied;
    const pool = this.deps.pool;
    if (!pool) return { ok: true, account: undefined };
    const device = await this.deviceAccountState(tx, s);
    if (s.folderPreparationId && (!device.pool || !device.modelProxy)) return denied;
    if (!device.pool) return { ok: true, account: undefined };
    if (s.poolAccountId === null) return { ok: true, account: null };
    if ((await sessionAdmission(tx, this.deps.perms, s, opts.authorId ?? s.createdBy)) !== "allowed")
      return denied;
    const provider = POOL_PROVIDER_OF_RUNTIME[s.runtime];
    const now = new Date();
    const current = await pool.get(tx, s.poolAccountId);
    const { scope } = await pool.policy(tx, provider);
    // 07.18.1 (D-02, D-08): the stored form and the usable rule follow the device's own proxy announcement.
    const modelProxy = device.modelProxy;
    const stored = current ? storedSessionAccount(current, { modelProxy }) : null;
    if (
      current &&
      stored &&
      (!proxyOnly || stored.kind === "proxy") &&
      current.provider === provider &&
      usableFor(current, { deviceId: s.deviceId, consumer: "work_zone", scope, modelProxy, proxyOnly, now })
    ) {
      return { ok: true, account: stored };
    }
    // Native consent pins the exact payer. A change requires another export.
    if (s.folderPreparationId) return denied;
    // Must change. A limit (cooling, otherwise fine) says until when; anything else is "no longer available".
    const until =
      current?.cooldownUntil && new Date(current.cooldownUntil).getTime() > now.getTime()
        ? new Date(current.cooldownUntil)
        : null;
    const limited =
      until !== null && current?.removedAt === null && current.enabled && current.credentialState === "ok";
    const change = { from: current, reason: (limited ? "limit" : "unavailable") as AccountSwitchReason };
    const picked = await pool.select(tx, {
      provider,
      deviceId: s.deviceId,
      consumer: "work_zone",
      modelProxy,
      proxyOnly,
      now,
      exclude: [s.poolAccountId],
    });
    if ("row" in picked) {
      const next = storedSessionAccount(picked.row, { modelProxy });
      if (next && (!proxyOnly || next.kind === "proxy")) {
        await this.switchAccount(tx, s, { ...change, to: picked.row, until: limited ? until : null });
        return { ok: true, account: next };
      }
    }
    if (!proxyOnly && picked.policy.fallbackToDeviceLogin && device.loggedIn) {
      await this.switchAccount(tx, s, { ...change, to: null, until: limited ? until : null });
      return { ok: true, account: null };
    }
    const reset = "none" in picked ? picked.earliestReset : null;
    return { ok: false, message: noAccountSentence(reset), until: reset };
  }

  /**
   * 07.18 (PD-04, PD-16): whether the session's device runs sessions on pool accounts (`hello.accountPool`), and whether
   * the session's runtime reports a login of its own there (the fallback).
   */
  private async deviceAccountState(
    tx: Tx,
    s: Pick<SessionRow, "deviceId" | "runtime">,
  ): Promise<{ pool: boolean; loggedIn: boolean; modelProxy: boolean }> {
    const [d] = await tx
      .select({
        version: devices.accountPoolVersion,
        modelProxy: devices.modelProxyVersion,
        runtimeInfo: devices.runtimeInfo,
      })
      .from(devices)
      .where(eq(devices.id, s.deviceId));
    if (!d || d.version === null) return { pool: false, loggedIn: false, modelProxy: false };
    const runtime = z
      .array(RuntimeInfo)
      .catch([])
      .parse(d.runtimeInfo)
      .find((r) => r.id === s.runtime);
    return { pool: true, loggedIn: runtime?.loggedIn === true, modelProxy: d.modelProxy !== null };
  }

  /**
   * 07.18 (D-05, D-08, PD-14): moves a LOCKED session to another account (`to` null = the device's own login): the
   * row, one `account.switched` event on `ws:<id>` (labels only), one `account_pool.switched` audit row (ids, labels,
   * reason, until; never a token), `lastError` cleared, the session emitted. Plan 10 calls it for limits.
   */
  async switchAccount(
    tx: Tx,
    s: SessionRow,
    change: {
      from: PoolAccountRow | null;
      to: PoolAccountRow | null;
      reason: AccountSwitchReason;
      until: Date | null;
    },
  ): Promise<void> {
    const toId = change.to?.id ?? null;
    await tx
      .update(workSessions)
      .set({ poolAccountId: toId, lastError: null, updatedAt: sql`now()` })
      .where(eq(workSessions.id, s.id));
    const fromAccountId = s.poolAccountId;
    s.poolAccountId = toId;
    s.lastError = null;
    const labels = {
      fromLabel: change.from?.label.slice(0, 120) ?? null,
      toLabel: change.to?.label.slice(0, 120) ?? null,
    };
    const until = change.until?.toISOString() ?? null;
    const event: SessionEvent = { type: "account.switched", ...labels, reason: change.reason, until };
    await this.deps.realtime.appendEvent(tx, wsTopic(s.id), EventTypes.workSessionEvent, {
      at: new Date().toISOString(),
      event,
    });
    await this.deps.audit.record(tx, {
      action: "account_pool.switched",
      resourceType: "work_session",
      resourceId: s.id,
      sessionId: s.id,
      deviceId: s.deviceId,
      metadata: {
        provider: POOL_PROVIDER_OF_RUNTIME[s.runtime],
        fromAccountId,
        toAccountId: toId,
        ...labels,
        reason: change.reason,
        until,
      },
    });
    await this.emitSession(tx, s.id);
  }

  /**
   * 07.18 (PD-02): the hub could not open the pool token a command named. A live account whose seal does not open
   * needs its token entered again (`needs_sign_in`), so the next check moves the session on and never loops on it.
   */
  private async accountUnavailable(tx: Tx, cmd: DeviceCommandRow): Promise<void> {
    const stored = tokenAccountOf(cmd.payload);
    if (!stored) return;
    await tx
      .update(accountPoolAccounts)
      .set({ credentialState: "needs_sign_in", updatedAt: sql`now()` })
      .where(and(eq(accountPoolAccounts.id, stored.accountId), isNull(accountPoolAccounts.removedAt)));
  }

  /**
   * A turn that may not run (P-07: its author's access; 06.1 P-08: images for a model that cannot read them; 07.16
   * Pitfall 10, `bot_not_allowed`: the bot's profile is not active for this turn): failed, audited, never sent; the
   * arbiter moves to the next prompt.
   */
  private async refusePrompt(
    tx: Tx,
    s: SessionRow,
    p: PromptRow,
    reason:
      | "access_revoked"
      | "mode_not_allowed"
      | PromptFilesDispatchRefusal
      | "bot_not_allowed"
      | "no_account"
      | "sent_too_often",
  ): Promise<void> {
    const [row] = await tx
      .update(workPrompts)
      .set({ status: "failed", runNext: false, completedAt: sql`now()`, steeredInto: null })
      .where(
        and(
          eq(workPrompts.organizationId, s.organizationId),
          eq(workPrompts.workSessionId, s.id),
          eq(workPrompts.id, p.id),
          eq(workPrompts.status, p.status),
        ),
      )
      .returning();
    if (!row) return;
    if (row.tainted) await closeLaunch(tx, s.id);
    await this.deps.audit.record(tx, {
      action: "work_prompt.refused",
      resourceType: "work_prompt",
      resourceId: p.id,
      ...turnActor(p.authorUserId, p.authorAgentId),
      deviceId: s.deviceId,
      sessionId: s.id,
      result: "denied",
      metadata: {
        ...transitionIdentity(row),
        requestedMode: s.permissionMode,
        reason,
      },
    });
    if (row.requestedMode === "interrupt") await settleInterrupts(tx, this.deps.audit, s.id);
    if (p.status === "queued") await publishQueue(tx, this, s, [row]);
    else await this.emitPrompt(tx, row);
  }

  /** Retire the exact host permission through the existing stop and approval expiry path. */
  async withdrawHostGrant(tx: Tx, s: SessionRow, ownerUserId: string) {
    if (!ACTIVE_STATES.includes(s.status) || s.folderPreparationId) return;
    await this.stopForAccessLoss(
      tx,
      [{ session: s, revoked: true }],
      undefined,
      "access_changed",
      ownerUserId,
    );
  }

  // ------------------------------------------------------------------ reauthorization (ADR-0012)

  /**
   * All rows are locked, active and on the same device. A whole-device revocation needs one directory and
   * visibility read per chunk. Each session keeps its own command, audit, durable stream and viewer delivery.
   */
  private async stopForAccessLoss(
    tx: Tx,
    losses: { session: SessionRow; revoked: boolean }[],
    deviceName: string | undefined,
    reason: ReauthorizeReason,
    actorUserId: string | null,
  ): Promise<void> {
    if (!losses.length) return;
    const message = `Access to ${deviceName ?? "the device"} was revoked`;
    const ids = losses.map(({ session }) => session.id);
    for (const { session: s } of losses) {
      if (s.folderPreparationId) {
        await this.closeReserved(tx, s, "access_loss");
        continue;
      }
      await this.deps.hub.enqueue(tx, {
        deviceId: s.deviceId,
        workSessionId: s.id,
        kind: "session.stop",
        payload: {},
      });
    }
    await this.failInFlightFor(tx, ids, message);
    for (const { session: s, revoked } of losses) {
      await this.deps.audit.record(tx, {
        ...(actorUserId ? { userId: actorUserId } : {}),
        action: "work_session.access_revoked",
        resourceType: "work_session",
        resourceId: s.id,
        deviceId: s.deviceId,
        sessionId: s.id,
        result: "denied",
        metadata: { reason, createdBy: s.createdBy, revoked },
      });
    }
    if (losses.length === 1) {
      await this.setStatus(tx, losses[0]!.session, "failed", { lastError: message }, true);
      return;
    }
    // Only the system sweep batches these transitions. Bot sessions use their individual control layer.
    await tx
      .update(workSessions)
      .set({ status: "failed", offlineSince: null, updatedAt: sql`now()`, lastError: message })
      .where(inArray(workSessions.id, ids));
    const dtos = new Map(
      (await this.sessions(tx, inArray(workSessions.id, ids))).map((dto) => [dto.id, dto]),
    );
    for (const { session } of losses) {
      session.status = "failed";
      const dto = dtos.get(session.id);
      if (!dto) throw new Error("missing locked session after access revocation");
      await this.emitSessionSnapshot(tx, dto);
    }
  }

  /**
   * Re-check one LOCKED active session against its creator's current access (ADR-0012): a creator with no access
   * of their own to the device any more has the session stopped; otherwise the requested settings are lowered to
   * what the creator may pick now (policy ∩ opt-in ∩ cap ∩ grain ∩ catalog ∩ inventory) and the device is told
   * (`session.configure`); a Full access turn in flight is interrupted when Full access is left. `actorUserId` is the
   * person whose change caused the re-check (the audit actor; the transaction's own user otherwise).
   *
   * 07.16 (D-04, PD-08, E4): a bot's session (`started_by_agent_id`) is decided with the bot's live layer joined to its
   * sponsor's controls while the profile is active, and with the sponsor's own controls when it is not (people keep
   * their control of the session); a bot turn in flight that its layer no longer allows is interrupted, a person's turn
   * never is by the bot's layer. A person's session takes the branch it always took.
   *
   * 07.13.1.1 (PD-03): `opts` (Assign to me only) keeps a Full access turn in flight running and names the cause in the
   * audit; every other caller passes none and behaves exactly as before. Answers whether a `session.configure` went out.
   */
  async reauthorize(
    tx: Tx,
    s: SessionRow,
    reason: ReauthorizeReason,
    policy?: WorkZonePolicy,
    actorUserId: string | null = null,
    opts: ReauthorizeOptions = {},
  ): Promise<{ downgraded: boolean }> {
    const actor = actorUserId ? { userId: actorUserId } : {};
    const cause = opts.cause ? { cause: opts.cause } : {};
    const unchanged = { downgraded: false };
    if (!ACTIVE_STATES.includes(s.status)) return unchanged;
    const layer = s.startedByAgentId ? await botLayerForSession(tx, this.deps.perms, s) : null;
    const creator = await loadControlsContext(tx, this.deps.perms, {
      deviceId: s.deviceId,
      runtime: s.runtime,
      userId: s.createdBy,
      projectId: s.projectId,
      inSession: false,
      ...(policy ? { policy } : {}),
      ...(layer ? { agent: layer } : {}),
    });
    if (!creator) {
      if (s.folderPreparationId) await this.finishFolder(tx, s, "authority");
      return unchanged;
    }
    if (creator.cap === null) {
      const [d] = await tx.select({ name: devices.name }).from(devices).where(eq(devices.id, s.deviceId));
      await this.stopForAccessLoss(
        tx,
        [{ session: s, revoked: creator.revoked }],
        d?.name,
        reason,
        actorUserId,
      );
      return unchanged;
    }
    if (s.folderPreparationId) {
      const controls = buildRuntimeControls(s.runtime, creator.ctx, s.model);
      if (
        clampToControls(requestedSettings(s), controls).changed.length ||
        !(await this.folderActive(tx, s))
      ) {
        await this.finishFolder(tx, s, "settings");
      } else await this.refreshSkills(tx, s, "exact");
      return unchanged;
    }
    // 07.27-31 (D-21, D-23, D-47): every caller of a re-check (device grants, the device shared, Assign to me, bot and
    // policy sweeps) also re-decides the skills bundle; a wider audience never keeps the creator's personal skills.
    await this.refreshSkills(tx, s, "exact");
    const current = requestedSettings(s);
    const { next, changed } = clampToControls(current, buildRuntimeControls(s.runtime, creator.ctx, s.model));
    if (changed.length === 0) {
      if (s.startedByAgentId) await this.interruptBotTurn(tx, s, creator.ctx, layer, reason, actor);
      return unchanged;
    }
    const from = current.permissionMode;
    const to = next.permissionMode ?? from;
    let interruptSent = false;
    await tx
      .update(workSessions)
      .set({
        model: next.model ?? null,
        permissionMode: to,
        settings: storedSettings(next),
        settingsPending: true,
        updatedAt: sql`now()`,
      })
      .where(eq(workSessions.id, s.id));
    s.model = next.model ?? null;
    s.permissionMode = to;
    await this.deps.hub.enqueue(tx, {
      deviceId: s.deviceId,
      workSessionId: s.id,
      kind: "session.configure",
      payload: { settings: pickSettings(next, changed), reason },
    });
    await this.deps.audit.record(tx, {
      ...actor,
      action: "work_session.settings_downgraded",
      resourceType: "work_session",
      resourceId: s.id,
      deviceId: s.deviceId,
      sessionId: s.id,
      metadata: {
        reason,
        changed,
        from: pickSettings(current, changed),
        to: pickSettings(next, changed),
        ...cause,
      },
    });
    if (from === "fullAccess" && to !== "fullAccess") {
      await this.deps.audit.record(tx, {
        ...actor,
        action: "work_session.full_access_left",
        resourceType: "work_session",
        resourceId: s.id,
        deviceId: s.deviceId,
        sessionId: s.id,
        metadata: { from, to, source: reason, ...cause },
      });
      // 07.13.1.1 (D-05): an owner transfer lets the running turn finish; every other re-check cuts it as before.
      const fullTurn =
        opts.interruptInFlight === false
          ? []
          : await tx
              .select({ id: workPrompts.id })
              .from(workPrompts)
              .where(
                and(
                  eq(workPrompts.workSessionId, s.id),
                  inArray(workPrompts.status, IN_FLIGHT),
                  eq(workPrompts.permissionMode, "fullAccess"),
                ),
              )
              .limit(1);
      if (fullTurn.length > 0) {
        await this.deps.hub.enqueue(tx, {
          deviceId: s.deviceId,
          workSessionId: s.id,
          kind: "interrupt",
          payload: { policyStop: true },
        });
        await noteStopped(tx, s);
        interruptSent = true;
      }
    }
    if (s.startedByAgentId && !interruptSent) {
      await this.interruptBotTurn(tx, s, creator.ctx, layer, reason, actor);
    }
    // WR-07: the live card shows the mode and model every reader of the channel sees; it follows the downgrade.
    await this.syncBotCard(tx, s);
    await this.emitSession(tx, s.id);
    return { downgraded: true };
  }

  /**
   * 07.16 (E4, PD-08): the bot's turn in flight in its session, interrupted when the bot may no longer run it at its
   * mode: the profile is not active (or names another bot), or the layer (with the turn's own taint) no longer allows
   * the mode. A person's turn is left alone. Audited like an interrupt, with the turn and the bot.
   */
  private async interruptBotTurn(
    tx: Tx,
    s: SessionRow,
    ctx: ControlsContext,
    layer: SessionAgentLayer | null,
    reason: ReauthorizeReason,
    actor: { userId?: string },
  ): Promise<void> {
    const [turn] = await tx
      .select({
        id: workPrompts.id,
        permissionMode: workPrompts.permissionMode,
        authorAgentId: workPrompts.authorAgentId,
        tainted: workPrompts.tainted,
      })
      .from(workPrompts)
      .where(
        and(
          eq(workPrompts.workSessionId, s.id),
          inArray(workPrompts.status, IN_FLIGHT),
          isNotNull(workPrompts.authorAgentId),
        ),
      )
      .limit(1);
    if (!turn) return;
    if (
      layer &&
      layer.agentId === turn.authorAgentId &&
      turn.permissionMode &&
      (!turn.tainted || layer.actOnOutsideContent)
    ) {
      const agent = turn.tainted ? { ...layer, tainted: true } : layer;
      const allowed = highestAvailableMode({ ...ctx, agent }, s.model, turn.permissionMode);
      if (allowed === turn.permissionMode) return;
    }
    await this.deps.hub.enqueue(tx, {
      deviceId: s.deviceId,
      workSessionId: s.id,
      kind: "interrupt",
      payload: { policyStop: true },
    });
    await noteStopped(tx, s);
    await this.deps.audit.record(tx, {
      ...actor,
      action: "work_session.interrupted",
      resourceType: "work_session",
      resourceId: s.id,
      ...(turn.authorAgentId ? { agentId: turn.authorAgentId } : {}),
      deviceId: s.deviceId,
      sessionId: s.id,
      metadata: {
        reason,
        promptId: turn.id,
        authorAgentId: turn.authorAgentId,
        mode: turn.permissionMode,
        botActive: layer !== null,
      },
    });
  }

  /**
   * Every active session of the transaction's organization, e.g. after a Work Zone policy change: queued once the
   * transaction commits (07.9 fan-out), so the admin's request returns at once. The transaction's user is the audit actor
   * of every downgrade. Until the sweep reaches a session, its next turn is still capped by the new policy (P-07).
   */
  async reauthorizeOrg(tx: Tx, reason: ReauthorizeReason): Promise<void> {
    const ctx = tenantOf(tx);
    const scope: SweepScope = { reason, deviceId: null, actorUserId: ctx.userId ?? null };
    ctx.afterCommit(() =>
      this.background.push(ctx.organizationId, this.sweepTask(ctx.organizationId, scope)),
    );
  }

  /**
   * `DeviceSessionHandler`: a member's access to the device or its opt-in changed (the change is committed). Privacy
   * first: every live subscription of the organization is re-decided now, before the sweep emits anything; the sweep of
   * the device's live sessions (stop or downgrade, ADR-0012 §2) is queued (07.9 fan-out).
   */
  async onAccessChanged(
    device: { deviceId: string; organizationId: string },
    reason: ReauthorizeReason,
  ): Promise<void> {
    // A device grant changed who may see the device's sessions (P-09): every live subscription of the organization is
    // re-decided (`device.updated` also fires on online/offline, so it is not an invalidator).
    try {
      await this.deps.realtime.invalidateSubscriptions({ organizationId: device.organizationId });
    } catch (err) {
      // The gateway's periodic re-check is the backstop for a lost invalidation.
      this.deps.log.warn({ err }, "subscription invalidation after a device access change failed");
    }
    this.background.push(
      device.organizationId,
      this.sweepTask(device.organizationId, { reason, deviceId: device.deviceId, actorUserId: null }),
    );
  }

  private async reauthorizeSweepChunk(tx: Tx, ids: string[], scope: SweepScope): Promise<void> {
    const locked = await tx
      .select()
      .from(workSessions)
      .where(inArray(workSessions.id, ids))
      .orderBy(asc(workSessions.id))
      .for("update");
    const policy = await loadWorkZonePolicy(tx);
    const live = locked.filter(
      (s) => ACTIVE_STATES.includes(s.status) && (scope.deviceId === null || s.deviceId === scope.deviceId),
    );
    // The rows, including their current device and creator, are authoritative only after the lock.
    for (const [deviceId, group] of Map.groupBy(live, (s) => s.deviceId)) {
      const losses = await lostDeviceAccess(
        tx,
        deviceId,
        group.filter((s) => !s.startedByAgentId),
      );
      const denied: { session: SessionRow; revoked: boolean }[] = [];
      for (const session of group) {
        const revoked = session.startedByAgentId ? undefined : losses?.bySession.get(session.id);
        if (revoked === undefined)
          await this.reauthorize(tx, session, scope.reason, policy, scope.actorUserId);
        else denied.push({ session, revoked });
      }
      if (denied.length)
        await this.stopForAccessLoss(tx, denied, losses?.name, scope.reason, scope.actorUserId);
    }
    // Reader access may have changed without a new session state.
    if (live.length)
      await this.deps.launchCards?.(
        tx,
        live.map((s) => s.id),
      );
  }

  /**
   * A re-authorization sweep (ADR-0012) as a background task: the active sessions are listed when it runs, then
   * re-checked SWEEP_CHUNK at a time, each chunk in its own system transaction (short row locks; the policy is read
   * fresh per chunk). Idempotent, so a retry re-runs it whole. Coalesced: the same sweep already waiting covers this one.
   */
  private sweepTask(organizationId: string, scope: SweepScope): OrgTask {
    const sys = { organizationId, userId: null };
    let listed: string[] = [];
    return {
      kind: "sweep",
      key: `sweep:${scope.deviceId ?? "org"}:${scope.reason}:${scope.actorUserId ?? ""}`,
      ids: () => (scope.deviceId ? [scope.deviceId, ...listed] : listed),
      run: async () => {
        const active = await this.deps.db.withTenant(sys, (tx) =>
          tx
            .select({ id: workSessions.id, deviceId: workSessions.deviceId })
            .from(workSessions)
            .where(
              and(
                inArray(workSessions.status, ACTIVE_STATES),
                scope.deviceId ? eq(workSessions.deviceId, scope.deviceId) : undefined,
              ),
            )
            .orderBy(asc(workSessions.id)),
        );
        listed = active.map((row) => row.id);
        // One ordered stream per device. The org queue serializes this task with deliveries, so we can use
        // the same connection budget. A retry starts only after every in-flight transaction has settled.
        const devices = Map.groupBy(active, (row) => row.deviceId);
        await eachBounded([...devices.values()], DELIVER_CONCURRENCY, async (sessions) => {
          for (let i = 0; i < sessions.length; i += SWEEP_CHUNK) {
            const ids = sessions.slice(i, i + SWEEP_CHUNK).map((row) => row.id);
            await this.deps.db.withTenant(sys, (tx) => this.reauthorizeSweepChunk(tx, ids, scope));
          }
        });
      },
    };
  }

  /**
   * D-03 (server side): Full access — or a runtime bypass literal — reported while neither the session nor the turn
   * in flight is authorized for it. True when the report is authorized (or not a Full access report).
   */
  private async fullAccessReportAllowed(
    tx: Tx,
    s: SessionRow,
    reported: string | undefined,
  ): Promise<boolean> {
    if (!isFullAccessReport(reported)) return true;
    if (s.permissionMode === "fullAccess") return true;
    const turn = await tx
      .select({ id: workPrompts.id })
      .from(workPrompts)
      .where(
        and(
          eq(workPrompts.workSessionId, s.id),
          inArray(workPrompts.status, IN_FLIGHT),
          eq(workPrompts.permissionMode, "fullAccess"),
        ),
      )
      .limit(1);
    return turn.length > 0;
  }

  /** D-03: interrupt, stop, fail and audit; the reported value is never stored as effective. */
  private async failUnauthorizedMode(
    tx: Tx,
    device: DeviceRef,
    s: SessionRow,
    reported: string,
    via: "session.settings" | "session.started",
  ): Promise<void> {
    if (s.folderPreparationId) await this.closeReserved(tx, s, "settings");
    else {
      await this.deps.hub.enqueue(tx, {
        deviceId: s.deviceId,
        workSessionId: s.id,
        kind: "interrupt",
        payload: { policyStop: true },
      });
      await this.deps.hub.enqueue(tx, {
        deviceId: s.deviceId,
        workSessionId: s.id,
        kind: "session.stop",
        payload: {},
      });
    }
    await this.failInFlight(tx, s, UNAUTHORIZED_MODE_ERROR);
    await this.deps.audit.record(tx, {
      action: "work_session.unauthorized_mode",
      resourceType: "work_session",
      resourceId: s.id,
      actorKind: "device",
      actorId: device.deviceId,
      deviceId: device.deviceId,
      sessionId: s.id,
      userId: null,
      result: "denied",
      metadata: { reported, authorizedMode: s.permissionMode, via },
    });
    await this.setStatus(tx, s, "failed", { lastError: UNAUTHORIZED_MODE_ERROR }, true);
  }

  private async failInFlight(tx: Tx, s: SessionRow, reason: string): Promise<void> {
    await this.failInFlightFor(tx, [s.id], reason);
  }

  /**
   * ADR-0200: the LOCKED session's process is gone. Its turn waits and goes on, or it ends; what never left goes back to
   * the queue; open approvals expire. Answers what the session's person must know, if anything.
   */
  private async endLostTurn(tx: Tx, s: SessionRow, reason: string): Promise<string | null> {
    const turn = and(
      eq(workPrompts.organizationId, s.organizationId),
      eq(workPrompts.workSessionId, s.id),
      isNull(workPrompts.steeredInto),
      inArray(workPrompts.status, IN_FLIGHT),
    );
    const [before] = await tx.select().from(workPrompts).where(turn);
    // Asked before the interrupts of the lost process are withdrawn.
    const stopped = !!before && (await this.stopping(tx, s, before.id));
    await this.requeueUnstarted(tx, s);
    const [p] = before ? await tx.select().from(workPrompts).where(turn) : [];
    const note = p ? await cutTurn(tx, this.deps, this, s, p, stopped) : null;
    await this.failInFlight(tx, s, reason);
    return note || null;
  }

  private async failInFlightFor(tx: Tx, sessionIds: string[], reason: string): Promise<void> {
    const failed = await tx
      .update(workPrompts)
      .set({ status: "failed", completedAt: sql`now()`, steeredInto: STEERED_INTO_AT_END })
      .where(and(inArray(workPrompts.workSessionId, sessionIds), inArray(workPrompts.status, IN_FLIGHT)))
      .returning();
    for (const p of failed) {
      await recordPromptTransition(tx, this.deps.audit, p, p.executionDeviceId, {
        action: "failed",
        reason: "turn_lost",
      });
      await this.emitPrompt(tx, p);
    }
    const expired = await tx
      .update(workApprovals)
      .set({ status: "expired", decision: "expired", decidedAt: sql`now()`, comment: reason })
      .where(and(inArray(workApprovals.workSessionId, sessionIds), eq(workApprovals.status, "pending")))
      .returning();
    for (const a of expired) await this.emitApproval(tx, a);
  }

  private async hasPendingApprovals(tx: Tx, sessionId: string): Promise<boolean> {
    const rows = await tx
      .select({ id: workApprovals.id })
      .from(workApprovals)
      .where(and(eq(workApprovals.workSessionId, sessionId), eq(workApprovals.status, "pending")))
      .limit(1);
    return rows.length > 0;
  }

  /** With the session locked and no pending decisions, only a live turn can hold the queue. */
  private async resumeTurnOrQueue(tx: Tx, s: SessionRow): Promise<void> {
    if (await this.hasInFlight(tx, s.id)) {
      await this.setStatus(tx, s, "running");
      return;
    }
    await this.setStatus(tx, s, "idle");
    await this.tryDispatch(tx, s);
  }

  /** The submitter and the arbiter share one readiness check under the session lock.
   * A new arrival must also wait behind every already-queued author. */
  async readyForTurn(tx: Tx, s: SessionRow, arriving = false): Promise<boolean> {
    if (s.checkoutConflict || s.status !== "idle" || !(await this.folderActive(tx, s))) return false;
    if ((await reconcileAllowances(tx, this.deps, s)).pending) return false;
    if ((await this.hasInFlight(tx, s.id, arriving)) || (await this.stopping(tx, s))) return false;
    const [host] = await tx
      .select({ status: devices.status })
      .from(devices)
      .where(eq(devices.id, s.deviceId));
    return host?.status === "online" && this.deps.hub.readyForPrompt(tx, s.deviceId, s.id);
  }

  private async hasInFlight(tx: Tx, sessionId: string, includeQueued = false): Promise<boolean> {
    const rows = await tx
      .select({ id: workPrompts.id })
      .from(workPrompts)
      .where(
        and(
          eq(workPrompts.workSessionId, sessionId),
          inArray(workPrompts.status, includeQueued ? [...IN_FLIGHT, "queued"] : IN_FLIGHT),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  /** What a device's limit report writes a pool account's health with (WR-01: the observers hear it). */
  private poolHealthPorts() {
    return { audit: this.deps.audit, realtime: this.deps.realtime, poolHealth: this.deps.poolHealth };
  }

  private sys(device: DeviceRef) {
    return { organizationId: device.organizationId, userId: null };
  }

  // ------------------------------------------------------------------ DeviceSessionHandler

  async onHello(
    device: DeviceRef,
    hello: HelloFrame & Pick<ResumeFrame, "retained" | "retainedThrough" | "checkouts">,
    current?: () => boolean,
    defer?: Parameters<DeviceSessionHandler["onHello"]>[3],
    only?: string,
  ): Promise<ResumeCursor[]> {
    // Replacing the link invalidates this inventory, including work done before waiting for a later row.
    const requireCurrent = () => {
      if (current && !current()) throw new Error("Device link replaced");
    };
    const alive = hello.sessions ? new Set(hello.sessions) : null;
    const retained = new Set(hello.retained);
    const through = new Map(hello.retainedThrough?.map((row) => [row.sessionId, row.localSeq] as const));
    const generations = new Map(
      hello.checkouts?.map((row) => [row.sessionId, row.checkoutGeneration] as const),
    );
    return this.deps.db.withTenant(this.sys(device), async (tx) => {
      await assertCurrentDeviceAuthority(tx, device);
      const cursors: ResumeCursor[] = [];
      if (!only && hello.scratch && hello.device.host === "service")
        await resumeScratchDeletes(tx, this.deps.hub, device.deviceId);
      const rows = await tx
        .select({ id: workSessions.id })
        .from(workSessions)
        .where(
          and(
            eq(workSessions.deviceId, device.deviceId),
            only ? eq(workSessions.id, only) : undefined,
            or(
              inArray(workSessions.status, ACTIVE_STATES),
              retained.size ? inArray(workSessions.id, [...retained]) : undefined,
            ),
          ),
        )
        .orderBy(asc(workSessions.id));
      let policy: WorkZonePolicy | undefined;
      for (const { id } of rows) {
        const s = await this.lock(tx, id);
        requireCurrent();
        if (!s || s.deviceId !== device.deviceId || s.organizationId !== device.organizationId) continue;
        if (only && s.status !== "host_offline") continue;
        if (!ACTIVE_STATES.includes(s.status)) {
          // A final event can finish a session before its receipt reaches the daemon.
          // Returning that session's cursor must never restart it or restore an expired folder grant.
          if (retained.has(s.id) && !s.folderPreparationId)
            cursors.push({ sessionId: s.id, localSeq: s.lastLocalSeq });
          continue;
        }
        if (s.mcpGeneration) {
          await tx.update(workSessions).set({ mcpGeneration: null }).where(eq(workSessions.id, s.id));
          s.mcpGeneration = null;
        }
        if (s.folderPreparationId && (!(await this.folderActive(tx, s)) || !alive?.has(s.id))) {
          await this.finishFolder(tx, s, "missing");
          continue;
        }
        // A new socket by itself says nothing about an earlier process. Park
        // before reconciling decisions so expiry cannot release a queued turn.
        if (!alive && !s.checkoutConflict) await this.setStatus(tx, s, "host_offline");
        const gone = alive?.has(s.id) === false;
        const { pending } = await this.reconcileApprovals(tx, s, gone);
        if (pending) {
          if (!gone) {
            if (hello.resume && hello.eventReceipts)
              cursors.push({ sessionId: s.id, localSeq: s.lastLocalSeq });
            continue;
          }
          await this.confirmRetired(tx, s, pending, "inventory");
        }
        // Resume receipts even when execution is parked. Never synthesize a result
        // or requeue an uncertain turn to manufacture a new launch.
        const consent = await sessionAdmission(tx, this.deps.perms, s, s.createdBy, s.permissionMode, true);
        // ADR-0140: the device's signed hello admits a session older than its first signed identity, unasked.
        const grandfathered =
          consent !== "allowed" && device.binding
            ? await grandfatherSession(tx, this.deps, s, "hello")
            : "uncovered";
        if (consent !== "allowed" && grandfathered !== "admitted") {
          if (hello.resume && hello.eventReceipts)
            cursors.push({ sessionId: s.id, localSeq: s.lastLocalSeq });
          if (consent === "legacy") {
            // A session the rule covers is never put to its owner, even while its creator is refused today.
            if (grandfathered === "uncovered")
              await requestReattachment(tx, this.deps, s, alive?.has(s.id) === false);
            if (alive?.has(s.id) && s.status === "host_offline" && !s.checkoutConflict) {
              const status = (await this.hasPendingApprovals(tx, s.id))
                ? "waiting_approval"
                : (await this.hasInFlight(tx, s.id))
                  ? "running"
                  : "idle";
              await this.setStatus(tx, s, status);
            }
          }
          if (alive && !alive.has(s.id) && !s.checkoutConflict && s.status !== "host_offline")
            await this.setStatus(tx, s, "host_offline");
          continue;
        }
        // 07.16 (D-19, PD-08): the hello rewrote the device's opt-in and isolated mark without a sweep; a bot session
        // is re-decided now (lowered, its bot turn interrupted), before anything is re-attached or dispatched.
        if (s.startedByAgentId) {
          policy ??= await loadWorkZonePolicy(tx);
          await this.reauthorize(tx, s, "device_opt_out", policy);
          if (!ACTIVE_STATES.includes(s.status)) continue;
        }
        // A restarted daemon reporting [] needs the committed sequence before the new start command too.
        if (hello.resume && hello.eventReceipts) cursors.push({ sessionId: s.id, localSeq: s.lastLocalSeq });
        // A missing runtime is expected while the requester is choosing how to recover.
        if (s.checkoutConflict) continue;
        const end = through.get(s.id);
        if (
          gone &&
          retained.has(s.id) &&
          (end === undefined || end > s.lastLocalSeq) &&
          hello.resume &&
          hello.eventReceipts &&
          device.binding &&
          defer
        ) {
          // An exited runtime can still own the tail of its last turn. Park it
          // before replay so neither a turn completion nor a fresh prompt can
          // start more work. A later socket must submit its own inventory.
          if (s.status !== "host_offline") await this.setStatus(tx, s, "host_offline");
          const missing = { ...hello, sessions: [], retained: [], retainedThrough: [], checkouts: [] };
          defer(s.id, {
            through: end,
            finish: async () => {
              requireCurrent();
              await this.onHello(device, missing, current, undefined, s.id);
            },
          });
          continue;
        }
        const generation = generations.get(s.id);
        if (
          generation &&
          alive?.has(s.id) &&
          device.binding &&
          hello.checkout &&
          hello.sessionFiles &&
          hello.resume &&
          hello.eventReceipts &&
          !s.folderPreparationId &&
          CheckoutAdmission.safeParse(s.checkoutAdmission).success
        ) {
          // Only a signed live inventory for the currently registered project can renew a lease.
          // A retained cursor or a reopened thread is not proof of a live checkout.
          const start = await this.currentCheckoutStart(tx, s, device);
          // A reopen omits checkoutProjectId. Its new lease still needs the original
          // acknowledged project binding in addition to this socket's live inventory.
          if (
            start &&
            (start.status === "acked" || start.status === "sent") &&
            (start.payload.checkoutProjectId === s.projectId ||
              (!("checkoutProjectId" in start.payload) && (await this.admittedProject(tx, s))))
          )
            tenantOf(tx).afterCommit(() =>
              this.deps.hub.confirmSessionFiles(device, s.id, s.projectId, generation),
            );
        }
        if (
          alive?.has(s.id) &&
          device.binding &&
          hello.checkout &&
          !s.worktree &&
          !s.readOnly &&
          !s.folderPreparationId
        ) {
          const committed = CheckoutAdmission.safeParse(s.checkoutAdmission).data?.kind === "commit";
          tenantOf(tx).afterCommit(() => this.deps.hub.restoreCheckout(device, s.id, s.projectId, committed));
        }
        if (!alive) continue;
        if (!alive.has(s.id)) {
          const startQueued = await tx
            .select({ id: deviceCommands.id, payload: deviceCommands.payload })
            .from(deviceCommands)
            .where(
              and(
                eq(deviceCommands.organizationId, s.organizationId),
                eq(deviceCommands.deviceId, s.deviceId),
                eq(deviceCommands.workSessionId, s.id),
                inArray(deviceCommands.kind, ["session.start", "scratch.create", "scratch.convert"]),
                inArray(deviceCommands.status, ["pending", "sent"]),
              ),
            )
            .orderBy(desc(deviceCommands.createdAt));
          if (startQueued.length > 0) {
            const prior = startQueued[0]!.payload.resumeRuntimeSessionId;
            if (!prior || (prior === s.runtimeSessionId && (await this.canResumeThread(tx, s)))) {
              // ADR-0210: this start goes again, and now it is the platform that brings the session back. The person who
              // opened a new session in a folder still looks at it, and chooses if that is busy.
              const watched = !s.startWait && s.lastLocalSeq <= 0 && (await this.isPersonalCheckout(tx, s));
              if (!s.folderPreparationId && !watched)
                await this.setStartWait(tx, s, { count: 0, at: null, code: null });
              if (s.status === "host_offline") await this.setStatus(tx, s, "provisioning");
              continue;
            }
            // It names a thread that the session does not have any more. No process has it, so another start replaces it.
            await this.deps.hub.supersedeCommands(
              tx,
              s.deviceId,
              startQueued.map((c) => c.id),
            );
          }
        } else {
          // 07.27-31 (D-47): an acknowledgement lost with the link never strands a session: the pending bundle goes
          // again (the daemon applies it idempotently and acks).
          if (hello.skills !== undefined && skillsPending(s)) await this.refreshSkills(tx, s, "resend");
          if (s.status !== "host_offline") continue;
          if (await this.hasPendingApprovals(tx, s.id)) await this.setStatus(tx, s, "waiting_approval");
          else await this.resumeTurnOrQueue(tx, s);
          continue;
        }
        const note = await this.endLostTurn(tx, s, "The device restarted");
        // ADR-0200: many sessions can be lost at once. The device takes them back a few at a time.
        if (s.folderPreparationId) await this.restart(tx, s);
        else await this.holdStart(tx, s, note);
      }
      requireCurrent();
      return cursors;
    });
  }

  /** A dispatched turn may already have executed even without a receipt.
   * Lock the command for this exact attempt before distinguishing unissued work
   * from uncertain sends. An unjoined steer still follows the steer protocol.
   * Never consume an outstanding receipt for an already completed attempt. */
  private async requeueUnstarted(tx: Tx, s: SessionRow): Promise<void> {
    const attempts = await tx
      .select({ command: deviceCommands.id, status: deviceCommands.status, prompt: workPrompts.id })
      .from(deviceCommands)
      .innerJoin(
        workPrompts,
        and(
          eq(workPrompts.organizationId, deviceCommands.organizationId),
          eq(workPrompts.workSessionId, deviceCommands.workSessionId),
          sql`${deviceCommands.payload}->>'promptId'=${workPrompts.id}::text`,
          eq(workPrompts.dispatchedAt, deviceCommands.createdAt),
        ),
      )
      .where(
        and(
          eq(deviceCommands.organizationId, s.organizationId),
          eq(deviceCommands.deviceId, s.deviceId),
          eq(deviceCommands.workSessionId, s.id),
          eq(deviceCommands.kind, "prompt"),
          inArray(deviceCommands.status, ["pending", "sent"]),
          inArray(workPrompts.status, IN_FLIGHT),
        ),
      )
      .for("update");
    // Neither a targeted interruption nor a legacy stop for the previous
    // instance may reach its successor. A retirement has its own proof path.
    const interrupts = await tx
      .select({ id: deviceCommands.id })
      .from(deviceCommands)
      .where(
        and(
          eq(deviceCommands.organizationId, s.organizationId),
          eq(deviceCommands.deviceId, s.deviceId),
          eq(deviceCommands.workSessionId, s.id),
          eq(deviceCommands.kind, "interrupt"),
          inArray(deviceCommands.status, ["pending", "sent"]),
        ),
      );
    await this.deps.hub.supersedeCommands(tx, s.deviceId, [
      ...attempts.map((a) => a.command),
      ...interrupts.map((c) => c.id),
    ]);
    const unissued = attempts.filter((a) => a.status === "pending").map((a) => a.prompt);
    const requeued = await tx
      .update(workPrompts)
      .set({ status: "queued", dispatchedAt: null, steeredInto: null })
      .where(
        and(
          eq(workPrompts.organizationId, s.organizationId),
          eq(workPrompts.workSessionId, s.id),
          eq(workPrompts.status, "dispatched"),
          or(isNotNull(workPrompts.steeredInto), inArray(workPrompts.id, unissued)),
        ),
      )
      .returning();
    if (requeued.length === 0) return;
    for (const p of requeued)
      await recordPromptTransition(tx, this.deps.audit, p, s.deviceId, {
        action: "requeued",
        reason: "restart",
      });
    await publishQueue(tx, this, s, requeued);
  }

  /**
   * 07.13.1.1.4 review WR-01 (D-03 "no loss", 07.17.1.1 PD-27): the session's runtime ended with steers it never took
   * (sent, never joined, never started: the device reports nothing for them). Each goes back to `queued` at its own
   * place, steered no more, like any prompt sent but never started. Call with the session LOCKED, before `failInFlight`.
   */
  private async requeueUnjoinedSteers(tx: Tx, s: SessionRow): Promise<void> {
    const requeued = await tx
      .update(workPrompts)
      .set({ status: "queued", dispatchedAt: null, steeredInto: null })
      .where(
        and(
          eq(workPrompts.workSessionId, s.id),
          eq(workPrompts.status, "dispatched"),
          isNotNull(workPrompts.steeredInto),
        ),
      )
      .returning();
    for (const p of requeued)
      await recordPromptTransition(tx, this.deps.audit, p, s.deviceId, {
        action: "requeued",
        reason: "unjoined",
      });
    await publishQueue(tx, this, s, requeued);
  }

  async onFolderServiceUnavailable(device: DeviceRef): Promise<void> {
    const folders = this.deps.folders?.();
    if (!folders?.serviceOffline) return;
    // A capability change can happen before the new session row exists.
    // Keep this separate from the sweep so ordinary sessions stay online.
    await this.deps.db.withTenant(this.sys(device), async (tx) => {
      await assertCurrentDeviceAuthority(tx, device);
      if (this.deps.hub.folderConnection(device.deviceId)?.capabilities.service) return;
      await folders.serviceOffline?.(tx, device, "capability");
    });
  }

  async onOffline(device: DeviceRef, parkTx?: Tx): Promise<void> {
    const transition = async (tx: Tx) => {
      const [d] = await tx
        .select({
          revokedAt: devices.revokedAt,
          status: devices.status,
          owner: devices.ownerUserId,
          connection: devices.currentConnectionId,
        })
        .from(devices)
        .where(eq(devices.id, device.deviceId))
        .for("share");
      const revoked = !d || d.revokedAt !== null;
      // Only the park transaction retains its exact connection until the receipt.
      // For ordinary grace, a newer hello can commit between the timer and its callback.
      if (parkTx) {
        if (
          !device.binding ||
          revoked ||
          d?.status !== "offline" ||
          d.connection !== device.binding.connectionId ||
          d.owner !== device.ownerUserId
        )
          throw new Error("Device link replaced");
      } else if (
        d &&
        (d.owner !== device.ownerUserId || (!revoked && (d.status === "online" || d.connection !== null)))
      )
        return;
      // A confirmed host loss has one occurrence, shared by every parked
      // session's durable audit record. A reconciliation park is not a loss.
      const disconnectId = randomUUID();
      const parked: string[] = [];
      const rows = await tx
        .select({ id: workSessions.id })
        .from(workSessions)
        .where(and(eq(workSessions.deviceId, device.deviceId), inArray(workSessions.status, ACTIVE_STATES)))
        .orderBy(asc(workSessions.id));
      for (const { id } of rows) {
        const s = await this.lock(tx, id);
        // Expiry or a person can archive a session after the list above was read, before the lock.
        if (!s || !ACTIVE_STATES.includes(s.status)) continue;
        if (s.folderPreparationId) {
          await this.finishFolder(tx, s, "offline");
          continue;
        }
        if (revoked) {
          await this.failInFlight(tx, s, "The device was revoked");
          await this.setStatus(tx, s, "failed", { lastError: "The device was revoked" });
        } else if (!s.checkoutConflict && s.status !== "host_offline") {
          await this.setStatus(tx, s, "host_offline", {}, false, "platform", disconnectId);
          if ((s as SessionRow).status === "host_offline") parked.push(id);
        }
      }
      await announceDisconnect(tx, this.deps, parked, disconnectId);
      await this.deps.folders?.()?.serviceOffline?.(tx, device);
    };
    return parkTx ? transition(parkTx) : this.deps.db.withTenant(this.sys(device), transition);
  }

  /** The permanent session marker is authoritative even if an old command
   * has no generation. Never reach credential or attachment code first. */
  async commandExecution(tx: Tx, cmd: DeviceCommandRow): Promise<FolderExecutionPermit | null | undefined> {
    const p = cmd.payload;
    const [s] = cmd.workSessionId
      ? await tx.select().from(workSessions).where(eq(workSessions.id, cmd.workSessionId))
      : [];
    if (!s?.folderPreparationId) {
      return p.folderGeneration !== undefined ||
        p.folderDeadline !== undefined ||
        (typeof p.projectLocalId === "string" && p.projectLocalId.startsWith("folder:"))
        ? null
        : undefined;
    }
    const bound = ExecutionProof.safeParse(p.folderGeneration);
    if (
      !bound.success ||
      s.deviceId !== cmd.deviceId ||
      !ACTIVE_STATES.includes(s.status) ||
      !["session.start", "session.configure", "prompt", "interrupt", "approval.resolve"].includes(cmd.kind) ||
      !folderModeAllowed(p.permissionMode) ||
      !folderModeAllowed((p.settings as Record<string, unknown> | undefined)?.permissionMode) ||
      p.files !== undefined ||
      p.imageAttachmentIds !== undefined ||
      p.browser !== undefined ||
      p.sessionTools !== undefined ||
      p.personalSetup !== undefined ||
      p.worktree ||
      p.folderDeadline !== undefined
    )
      return null;
    if (
      cmd.kind === "session.start" &&
      (p.projectLocalId !== `folder:${s.folderPreparationId}` ||
        p.runtime !== s.runtime ||
        p.model !== s.model)
    )
      return null;
    const needsProxy = cmd.kind === "session.start" || (cmd.kind === "prompt" && p.delivery !== "steer");
    if (needsProxy) {
      const account = proxyAccountOf(p);
      if (
        !account ||
        account.accountId !== s.poolAccountId ||
        account.provider !== POOL_PROVIDER_OF_RUNTIME[s.runtime]
      )
        return null;
    } else if (p.account !== undefined) return null;
    if (cmd.kind === "prompt") {
      if (typeof p.promptId !== "string" || !UUID_RE.test(p.promptId)) return null;
      const [prompt] = await tx
        .select()
        .from(workPrompts)
        .where(and(eq(workPrompts.id, p.promptId), eq(workPrompts.workSessionId, s.id)));
      if (
        !prompt ||
        prompt.authorUserId !== s.createdBy ||
        prompt.authorAgentId ||
        prompt.body !== p.text ||
        prompt.status !== "dispatched" ||
        prompt.permissionMode !== p.permissionMode ||
        !!prompt.steeredInto !== (p.delivery === "steer")
      )
        return null;
    }
    if (cmd.kind === "approval.resolve") {
      if (
        typeof p.approvalId !== "string" ||
        !UUID_RE.test(p.approvalId) ||
        !p.folderPromptId ||
        (p.decision !== "once" && p.decision !== "deny")
      )
        return null;
      const [a] = await tx
        .select()
        .from(workApprovals)
        .where(and(eq(workApprovals.workSessionId, s.id), eq(workApprovals.id, p.approvalId)));
      if (
        !a ||
        a.decision !== p.decision ||
        a.decidedBy !== s.createdBy ||
        a.status !== (p.decision === "deny" ? "denied" : "approved") ||
        (await folderApprovalPrompt(tx, s, a)) !== p.folderPromptId
      )
        return null;
      const facts = await sessionFacts(tx, s.createdBy, s, a.request.tool);
      if (
        !(
          await this.deps.perms.decide(
            tx,
            { kind: "user", userId: s.createdBy },
            "work_session.approve",
            facts,
          )
        ).allowed
      )
        return null;
    }
    const permit = await this.deps.folders?.()?.execution?.(tx, s);
    return permit && sameFolderGeneration(permit.generation, bound.data) ? permit : null;
  }

  /**
   * Inside the hub's flush transaction (database work only): 06.1-02 (P-03) a prompt's images, and 07.18 (PD-02) the
   * token of the pool account a `session.start` or `prompt` names, opened from the secret store. The plan lives in
   * memory only; undefined when the stored payload is sent as is.
   */
  async prepareCommand(tx: Tx, device: DeviceRef, cmd: DeviceCommandRow): Promise<unknown> {
    if (cmd.kind === "session.artifact.publish") {
      if (!this.deps.artifacts) return;
      return prepareArtifactCommand(tx, this.deps.artifacts, device, cmd);
    }
    // Validate the attempt and all participants before reading image data or opening a pool token.
    let reference: CommandPlan["reference"];
    if (cmd.kind === "prompt") {
      try {
        await this.modeForSend(
          device,
          cmd,
          () => true,
          tx,
          true,
          (snapshot, text) => {
            reference = { snapshot, text };
          },
        );
      } catch (err) {
        if (!(err instanceof CommandUndeliverableError)) throw err;
        return { refusal: err.reason, images: undefined, account: undefined } satisfies CommandPlan;
      }
    }
    const folder = await this.commandExecution(tx, cmd);
    if (folder !== undefined) {
      return {
        folder,
        images: undefined,
        account: folder ? await this.prepareAccount(tx, cmd) : undefined,
      } satisfies CommandPlan;
    }
    const admission = await commandAdmission(tx, cmd);
    if (admission && !admission.eligible)
      return { admission, images: undefined, account: undefined } satisfies CommandPlan;
    const launch = await this.deps.launch?.prepare(tx, cmd, admission);
    if (launch === null || (launch && reference) || (cmd.payload.launchContext && !launch))
      return { refusal: "access_revoked", images: undefined, account: undefined } satisfies CommandPlan;
    const images = await preparePromptImages(tx, cmd);
    const account = await this.prepareAccount(tx, cmd);
    if ((cmd.kind === "session.start" || cmd.kind === "prompt") && (await this.looksOnly(tx, cmd))) {
      // ADR-0186: a daemon that does not hold it to reading would run an ordinary session, so it gets nothing.
      return (
        this.deps.hub.runsReadOnly(cmd.deviceId)
          ? { images, account, ...(admission ? { admission } : {}) }
          : { refusal: "access_revoked", images: undefined, account: undefined }
      ) satisfies CommandPlan;
    }
    const browser = await this.prepareBrowser(tx, cmd);
    const sessionTools = await this.prepareSessionTools(tx, cmd);
    const personalSetup = await this.preparePersonalSetup(tx, cmd);
    // ADR-0158, ADR-0200: the first prompt of a new conversation carries the session's history; a steer joins a turn
    // that has it.
    // A prompt another session's agent wrote says so, steered or not.
    let recap = "";
    if (cmd.kind === "prompt" && !launch && cmd.workSessionId && typeof cmd.payload.promptId === "string") {
      const { workSessionId } = cmd;
      const { promptId, text, delivery } = cmd.payload;
      if (delivery !== "steer")
        recap =
          (await sessionHistory(
            tx,
            workSessionId,
            promptId,
            reference?.text ?? (typeof text === "string" ? text : ""),
          )) || (await scratchRecap(tx, workSessionId, promptId));
      recap += await sourceNote(tx, workSessionId, promptId);
    }
    if (
      images === undefined &&
      account === undefined &&
      browser === undefined &&
      sessionTools === undefined &&
      !personalSetup &&
      !admission &&
      !reference &&
      !launch &&
      !recap
    ) {
      return undefined;
    }
    return {
      images,
      account,
      ...(browser ? { browser } : {}),
      ...(sessionTools ? { sessionTools } : {}),
      ...(personalSetup ? { personalSetup } : {}),
      ...(admission ? { admission } : {}),
      ...(reference ? { reference } : {}),
      ...(launch ? { launch } : {}),
      ...(recap ? { recap } : {}),
    } satisfies CommandPlan;
  }

  private async looksOnly(tx: Tx, cmd: DeviceCommandRow): Promise<boolean> {
    if (!cmd.workSessionId) return false;
    const [s] = await tx
      .select({ readOnly: workSessions.readOnly })
      .from(workSessions)
      .where(eq(workSessions.id, cmd.workSessionId));
    return s?.readOnly === true;
  }

  /**
   * 07.13.1.1 (D-07, D-08, PD-10, PD-13): what the session's agent may do with `ocw_session` this turn, decided now for
   * a `session.start` or `prompt`: rename while no person typed the title, with the naming rules of the organization
   * and the session's team project. Undefined for every other command. Sent to every device: an older daemon strips
   * the key (non-strict payloads) and offers no tool.
   *
   * ADR-0047 § 7 (CR-01): the rules are text other people write, so they reach the live agent only beside the rename
   * tool, and never while the turn (or the session) runs in Full access, where nothing a step asks for needs an
   * approval. The title call keeps them.
   *
   * 07.13.1.1.2 (D-06): `settle` when the frame's author (the session's creator for a start, the prompt's author for a
   * prompt; a bot's prompt is decided on the person it speaks for) reads the session and may `work_session.configure`
   * it (`authorMaySettle`); the API decides each call again (`createSessionSettleHandler`).
   */
  private async prepareSessionTools(tx: Tx, cmd: DeviceCommandRow): Promise<SessionToolsGrant | undefined> {
    const sessionId = cmd.workSessionId;
    if (!sessionId || (cmd.kind !== "session.start" && cmd.kind !== "prompt")) return undefined;
    const [s] = await tx.select().from(workSessions).where(eq(workSessions.id, sessionId));
    if (!s) return undefined;
    const rename = s.titleSource !== "user";
    const fullAccess = cmd.payload.permissionMode === "fullAccess" || s.permissionMode === "fullAccess";
    const author = cmd.kind === "session.start" ? s.createdBy : await this.promptAuthor(tx, sessionId, cmd);
    const settle = author !== null && (await authorMaySettle(tx, this.deps.perms, s, author));
    // ADR-0158: a bot's turn has the Work Zone tools of its own channel, never these.
    const children =
      author !== null && !s.startedByAgentId ? await childAgents(tx, this.deps, s, author) : null;
    return {
      rename,
      namingRules: rename && !fullAccess ? await namingRulesFor(tx, s) : null,
      settle,
      children,
    };
  }

  /**
   * ADR-0135: whether this start or prompt may use the device owner's own agent setup (their skills, plugins, hooks and
   * MCP servers, some signed in as them): only when that person wrote it. Never a bot, never a colleague who shares the
   * session, and never a bot's words under the owner's name: a prompt it proposed, or its edit of a waiting one, which
   * they approved. A session that was handed outside content gets none either, in any turn: it stays in
   * the conversation. Decided at send time from who owns the device now.
   */
  private async preparePersonalSetup(tx: Tx, cmd: DeviceCommandRow): Promise<boolean> {
    const sessionId = cmd.workSessionId;
    if (!sessionId || (cmd.kind !== "session.start" && cmd.kind !== "prompt")) return false;
    if (!this.deps.hub.loadsPersonalSetup(cmd.deviceId)) return false;
    const [s] = await tx
      .select({
        owner: devices.ownerUserId,
        createdBy: workSessions.createdBy,
        startedByAgentId: workSessions.startedByAgentId,
        parentSessionId: workSessions.parentSessionId,
        taintedAt: workSessions.taintedAt,
      })
      .from(workSessions)
      .innerJoin(devices, eq(devices.id, workSessions.deviceId))
      .where(and(eq(workSessions.id, sessionId), eq(devices.id, cmd.deviceId)));
    if (!s || s.taintedAt !== null) return false;
    const inSession = async (match: SQL) => {
      const [found] = await tx
        .select({ id: workPrompts.id })
        .from(workPrompts)
        .where(and(eq(workPrompts.workSessionId, sessionId), match))
        .limit(1);
      return !!found;
    };
    if (await inSession(eq(workPrompts.tainted, true))) return false;
    if (cmd.kind === "session.start") {
      if (s.startedByAgentId !== null || s.parentSessionId !== null || s.createdBy !== s.owner) return false;
      return !(await inSession(isNotNull(workPrompts.proposedByAgentId)));
    }
    const promptId = cmd.payload.promptId;
    if (typeof promptId !== "string" || !UUID_RE.test(promptId)) return false;
    const [p] = await tx
      .select({
        userId: workPrompts.authorUserId,
        agentId: workPrompts.authorAgentId,
        proposedByAgentId: workPrompts.proposedByAgentId,
        // ADR-0158: words another session's agent wrote are not the owner's either.
        sourceSessionId: workPrompts.sourceSessionId,
        version: workPrompts.version,
      })
      .from(workPrompts)
      .where(and(eq(workPrompts.id, promptId), eq(workPrompts.workSessionId, sessionId)));
    if (!p || p.agentId !== null || p.proposedByAgentId !== null || p.sourceSessionId !== null) return false;
    if (p.userId !== s.owner) return false;
    if (p.version === 1) return true;
    const [byBot] = await tx
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.organizationId, cmd.organizationId),
          eq(auditEvents.sessionId, sessionId),
          eq(auditEvents.resourceType, "work_prompt"),
          eq(auditEvents.resourceId, promptId),
          eq(auditEvents.action, "work_prompt.edited"),
          sql`${auditEvents.metadata} ? 'proposedByAgentId'`,
        ),
      )
      .limit(1);
    return !byBot;
  }

  /** The author of the `prompt` command's prompt, read by its id within the session; null when there is none. */
  private async promptAuthor(tx: Tx, sessionId: string, cmd: DeviceCommandRow): Promise<string | null> {
    const promptId = cmd.payload.promptId;
    if (typeof promptId !== "string" || !UUID_RE.test(promptId)) return null;
    const [p] = await tx
      .select({ userId: workPrompts.authorUserId })
      .from(workPrompts)
      .where(and(eq(workPrompts.id, promptId), eq(workPrompts.workSessionId, sessionId)));
    return p?.userId ?? null;
  }

  /**
   * 07.13 (D-10, PD-09, PD-20): the browser grant of a `session.start` (asker = the session's creator, or the bot that
   * started it) or a `prompt` (asker = the prompt's author, or the bot that wrote it), decided now from the live policy,
   * the device's opt-in and capability. Undefined for any other command and for a device without a browser version.
   */
  private async prepareBrowser(tx: Tx, cmd: DeviceCommandRow): Promise<SessionBrowserGrant | undefined> {
    const sessionId = cmd.workSessionId;
    if (!sessionId || (cmd.kind !== "session.start" && cmd.kind !== "prompt")) return undefined;
    let asker: Omit<BrowserAsker, "sessionId"> = { askerId: null, askerIsBot: false };
    const of = (userId: string, agentId: string | null): Omit<BrowserAsker, "sessionId"> =>
      agentId === null
        ? { askerId: userId, askerIsBot: false }
        : { askerId: agentId, askerIsBot: true, onBehalfOf: userId };
    if (cmd.kind === "session.start") {
      const [s] = await tx
        .select({ createdBy: workSessions.createdBy, agentId: workSessions.startedByAgentId })
        .from(workSessions)
        .where(eq(workSessions.id, sessionId));
      if (s) asker = of(s.createdBy, s.agentId);
    } else {
      const promptId = cmd.payload.promptId;
      const [p] =
        typeof promptId === "string" && UUID_RE.test(promptId)
          ? await tx
              .select({ userId: workPrompts.authorUserId, agentId: workPrompts.authorAgentId })
              .from(workPrompts)
              .where(and(eq(workPrompts.id, promptId), eq(workPrompts.workSessionId, sessionId)))
          : [];
      if (p) asker = of(p.userId, p.agentId);
    }
    return (await browserGrantFor(tx, this.deps.perms, { sessionId, ...asker })) ?? undefined;
  }

  /**
   * 07.18 (PD-02): a command naming a token account gets its token, or `{ token: null }` when it cannot be opened
   * (removed, no secret, a seal that does not open). Only commands of this device are flushed here, and the account is
   * the one the API itself wrote into the stored payload.
   */
  private async prepareAccount(tx: Tx, cmd: DeviceCommandRow): Promise<CommandPlan["account"]> {
    if (!this.deps.pool || (cmd.kind !== "session.start" && cmd.kind !== "prompt")) return undefined;
    const storedProxy = proxyAccountOf(cmd.payload);
    const storedToken = storedProxy ? null : tokenAccountOf(cmd.payload);
    if (!storedProxy && !storedToken) return undefined;
    // 07.18.1 review WR-02 (D-02): the form is decided now, when the command is sent, from what the device announces
    // now, never from the form stored when it was queued. A command queued for a 07.18 daemon that self-updated and
    // came back announcing the proxy is sent in the proxy form, so the setup-token never leaves the server for a
    // proxy device; one queued in the proxy form for a device that went back to an older daemon gets the 07.18 form.
    const [d] = await tx
      .select({ modelProxy: devices.modelProxyVersion })
      .from(devices)
      .where(eq(devices.id, cmd.deviceId));
    const modelProxy = d !== undefined && d.modelProxy !== null;
    // 07.18.1 (D-02, D-04): a proxy account carries no account credential; the credential the device gets binds the
    // session, this device, the organization and the runtime, read here and minted after the commit. A stored `token`
    // form only ever names a Claude token account (PD-02), whose proxy form is the Claude one.
    if (cmd.payload.folderGeneration && !modelProxy) {
      return storedProxy ? { kind: "proxy", stored: storedProxy, claims: null } : undefined;
    }
    const proxy: StoredProxyAccount | null = !modelProxy
      ? null
      : (storedProxy ?? {
          kind: "proxy",
          accountId: storedToken!.accountId,
          label: storedToken!.label,
          provider: "claude",
        });
    if (proxy) {
      const [s] = cmd.workSessionId
        ? await tx
            .select({
              deviceId: workSessions.deviceId,
              runtime: workSessions.runtime,
              owner: workSessions.createdBy,
              epoch: workSessions.proxyEpoch,
            })
            .from(workSessions)
            .where(eq(workSessions.id, cmd.workSessionId))
        : [];
      const claims =
        s && cmd.workSessionId && s.deviceId === cmd.deviceId
          ? {
              sessionId: cmd.workSessionId,
              owner: s.owner,
              epoch: s.epoch,
              deviceId: cmd.deviceId,
              organizationId: tenantOf(tx).organizationId,
              runtime: s.runtime,
            }
          : null;
      return { kind: "proxy", stored: proxy, claims };
    }
    // A device without the proxy: the 07.18 token form only (a `server_chatgpt` account has none: unavailable).
    const accountId = (storedToken ?? storedProxy)!.accountId;
    const row = await this.deps.pool.get(tx, accountId);
    const stored: StoredTokenAccount = storedToken ?? {
      kind: "token",
      accountId,
      label: row?.label ?? storedProxy!.label,
    };
    const token = row && row.kind === "token" ? await this.deps.pool.open(tx, row) : null;
    return { kind: "token", stored, token };
  }

  /**
   * After the flush transaction committed: 06.1-02 the image bytes, then 07.18 (PD-02) the token added to the copy that
   * is sent. Never written back. A token that could not be opened fails the command `account_unavailable`.
   */
  async hydrateCommand(
    _device: DeviceRef,
    cmd: DeviceCommandRow,
    plan: unknown,
  ): Promise<Record<string, unknown>> {
    if (cmd.kind === "session.artifact.publish") {
      if (!(plan instanceof ArtifactDelivery)) throw new CommandUndeliverableError("access_revoked");
      return plan.hydrate();
    }
    const {
      images,
      account,
      browser,
      sessionTools,
      personalSetup,
      recap,
      folder,
      admission,
      reference,
      launch,
    } = plan as CommandPlan;
    if (cmd.payload.launchContext && !launch) throw new CommandUndeliverableError("access_revoked");
    if (admission && !admission.eligible) throw new CommandUndeliverableError("access_revoked");
    const unavailable = () =>
      new CommandUndeliverableError("folder_closed", "Folder execution is unavailable");
    const currentPermit = async () => {
      if (
        !folder ||
        browser ||
        images ||
        sessionTools ||
        personalSetup ||
        account?.kind === "token" ||
        ((cmd.kind === "session.start" || (cmd.kind === "prompt" && cmd.payload.delivery !== "steer")) &&
          account?.kind !== "proxy")
      )
        throw unavailable();
      const link = this.deps.hub.folderConnection(cmd.deviceId);
      if (!link?.proxy || !link.capabilities.service?.runtimes.includes(folder.runtime)) throw unavailable();
      const checked = await this.deps.db.withTenant(this.sys(_device), async (tx) => {
        await assertCurrentDeviceAuthority(tx, _device);
        return this.commandExecution(tx, cmd);
      });
      if (
        !checked ||
        !sameFolderGeneration(checked.generation, folder.generation) ||
        !link.current() ||
        Date.parse(checked.deadline) <= Date.now()
      )
        throw unavailable();
      return checked;
    };
    const permit = folder !== undefined || cmd.payload.folderGeneration ? await currentPermit() : null;
    if (account?.kind === "token" && account.token === null) {
      throw new CommandUndeliverableError(ACCOUNT_UNAVAILABLE, "The session's pool account is not available");
    }
    // 07.18.1 (D-02): a proxy account without a minter or claims is never sent, and never with an account credential.
    const proxyTokens = this.deps.proxyTokens ?? null;
    if (account?.kind === "proxy" && (account.claims === null || proxyTokens === null)) {
      throw new CommandUndeliverableError(ACCOUNT_UNAVAILABLE, "The session's pool account is not available");
    }
    if (launch && (reference || folder || images || recap || !this.deps.launch))
      throw new CommandUndeliverableError("access_revoked");
    const current = launch
      ? await this.deps.launch!.hydrate(cmd, launch)
      : images
        ? await hydratePromptImages(this.deps.storage ?? null, cmd, images)
        : cmd.payload;
    const payload = reference
      ? { ...current, text: `${recap ?? ""}${reference.text}` }
      : recap && typeof current.text === "string"
        ? { ...current, text: recap + current.text }
        : current;
    // The sent copy only: `SessionAccount` with its credential, on its way to this session's own device. 07.18 a token
    // account's setup-token; 07.18.1 (D-04) a proxy account's fresh 12-hour credential, minted for every command sent.
    let sent: SessionAccount | undefined;
    if (account?.kind === "token" && account.token) {
      sent = { ...account.stored, oauthToken: account.token };
    } else if (account?.kind === "proxy" && account.claims && proxyTokens) {
      const credential = await proxyTokens.signModelProxyToken({
        use: "session",
        subject: account.claims.sessionId,
        deviceId: account.claims.deviceId,
        organizationId: account.claims.organizationId,
        runtime: account.claims.runtime,
        epoch: account.claims.epoch,
        owner: account.claims.owner,
      });
      sent = { ...account.stored, token: credential.token, expiresAt: credential.expiresAt };
    }
    // 07.13 (PD-09): then the turn's browser grant, and 07.13.1.1 (PD-10) its session tools grant, on the sent copy
    // only too (never written back).
    if (permit) {
      const current = sent ? await currentPermit() : permit;
      return { ...payload, folderDeadline: current.deadline, ...(sent ? { account: sent } : {}) };
    }
    if (!sent && !browser && !sessionTools && !personalSetup) return payload;
    return {
      ...payload,
      ...(sent ? { account: sent } : {}),
      ...(browser ? { browser } : {}),
      ...(sessionTools ? { sessionTools } : {}),
      ...(personalSetup ? { personalSetup: true } : {}),
    };
  }

  /** The closure contains only the original row and its admission, never the prepared payload. */
  admissionGuard(device: DeviceRef, cmd: DeviceCommandRow, plan: unknown) {
    if (cmd.kind === "session.artifact.publish")
      return plan instanceof ArtifactDelivery ? plan.guard() : undefined;
    const { admission, refusal, reference, launch } = (plan as CommandPlan | undefined) ?? {};
    const sessionId = cmd.workSessionId;
    const stop = cmd.kind === "interrupt" && !!cmd.payload.controlTarget;
    const answer = cmd.kind === "approval.resolve";
    const privateDiff = cmd.kind === "diff.request" && cmd.payload.diffViewerId !== undefined;
    if (
      !sessionId ||
      (!admission &&
        cmd.kind !== "prompt" &&
        cmd.kind !== "session.start" &&
        !stop &&
        !answer &&
        !privateDiff)
    )
      return;
    let reason = refusal ?? "access_revoked";
    const scope = PromptAuthority.safeParse(cmd.payload.promptAuthority).data;
    return {
      eligible: !refusal && (!admission || admission.eligible) && !!reference === !!scope?.reference,
      ...(reference
        ? {
            reference: {
              ...reference.snapshot,
              validate: () => this.validateReferenceSet(reference.snapshot),
            },
          }
        : {}),
      allowed: async (tx: Tx, mode: PermissionMode | undefined) => {
        if (refusal || (admission && !admission.eligible)) return false;
        const s = await this.lock(tx, sessionId);
        if (
          !s ||
          (admission && !(await commandAdmissionCurrent(tx, this.deps.perms, cmd, s, admission, mode)))
        )
          return false;
        if (privateDiff) {
          const viewer = cmd.payload.diffViewerId;
          if (
            typeof viewer !== "string" ||
            s.folderPreparationId ||
            s.checkoutConflict ||
            s.organizationId !== device.organizationId ||
            s.deviceId !== device.deviceId ||
            s.projectId !== cmd.payload.diffProjectId
          )
            return false;
          const project = await this.diffProject(tx, s);
          return (
            !!project &&
            project.localId === cmd.payload.projectLocalId &&
            !(await this.diffDenial(tx, viewer, s))
          );
        }
        if (answer) return this.approvalCommandAllowed(tx, s, cmd);
        if (
          (cmd.kind === "prompt" || cmd.kind === "session.start") &&
          (await reconcileAllowances(tx, this.deps, s)).pending
        )
          return false;
        if (stop) {
          const allowed = await this.interruptAllowed(tx, s, cmd);
          if (allowed === "ended") reason = "turn_ended";
          return allowed === true;
        }
        if (cmd.kind !== "prompt" && cmd.kind !== "session.start" && mode === undefined) return true;
        try {
          if (
            mode !==
            (await this.modeForSend(
              device,
              cmd,
              () => true,
              tx,
              false,
              (current) => {
                if (!reference || canonicalJson(reference.snapshot) !== canonicalJson(current))
                  throw new CommandUndeliverableError("access_revoked");
              },
            ))
          )
            return false;
          return launch
            ? !!(await this.deps.launch?.claim(tx, cmd, launch, admission))
            : !cmd.payload.launchContext;
        } catch (err) {
          if (err instanceof CommandUndeliverableError) {
            reason = err.reason;
            return false;
          }
          throw err;
        }
      },
      deny: async (tx: Tx, cause?: string) => {
        if (launch || cmd.kind === "session.start" || cmd.kind === "prompt") await closeLaunch(tx, sessionId);
        const sent = cmd.status === "sent" && !answer && !privateDiff;
        // A real receipt may still arrive. Consuming it or failing the session here
        // would let the next turn overtake work the runtime may already be running.
        const [row] = await tx
          .update(deviceCommands)
          .set({
            error: sent ? "access_revoked" : (cause ?? reason),
            ...(!sent
              ? {
                  status: "failed" as const,
                  ackedAt: sql`now()`,
                  payload: sql`${deviceCommands.payload} - 'text' - 'prompt' - 'namingRules'`,
                }
              : {}),
          })
          .where(
            and(
              eq(deviceCommands.id, cmd.id),
              eq(deviceCommands.status, cmd.status),
              eq(deviceCommands.workSessionId, sessionId),
              eq(deviceCommands.deviceId, device.deviceId),
            ),
          )
          .returning();
        if (!row) return;
        await this.deps.audit.record(tx, {
          action: privateDiff
            ? "work_session.diff_dispatch_denied"
            : answer
              ? "work_approval.dispatch_denied"
              : stop
                ? "work_session.interrupt_denied"
                : admission
                  ? "work_admission.dispatch_denied"
                  : "work_prompt.dispatch_denied",
          actorKind: "system",
          ...(privateDiff ? { actorId: null } : {}),
          userId:
            privateDiff && typeof cmd.payload.diffViewerId === "string"
              ? cmd.payload.diffViewerId
              : (admission?.author_id ?? admission?.requester_id ?? scope?.authorUserId ?? null),
          ...(scope?.authorAgentId ? { agentId: scope.authorAgentId } : {}),
          resourceType: admission?.id ? "work_admission" : "work_session",
          resourceId: admission?.id ?? sessionId,
          sessionId,
          deviceId: device.deviceId,
          result: "denied",
          metadata: {
            commandId: cmd.id,
            ...(admission ? { revision: admission.revision } : {}),
            ...(scope?.controller ? { controllerId: scope.controller } : {}),
            awaitingReceipt: sent,
          },
        });
        if (!sent) return row;
      },
    };
  }

  /**
   * Last server-side mode decision. A grant, a runtime report or a policy can change while
   * files, proxy credentials and workspace tools are being prepared. Reopen the original
   * command and lock the session after all of those awaits, even on reconnect.
   */
  async modeForSend(
    device: DeviceRef,
    cmd: DeviceCommandRow,
    current: () => boolean,
    locked?: Tx,
    preparing = false,
    captureReference?: (snapshot: ReferenceSnapshot, text: string) => void,
  ): Promise<PermissionMode> {
    const sessionId = cmd.workSessionId;
    if (!sessionId || device.deviceId !== cmd.deviceId || device.organizationId !== cmd.organizationId)
      throw new CommandUndeliverableError("access_revoked");
    const check = async (tx: Tx) => {
      await assertCurrentDeviceAuthority(tx, device);
      const s = await this.lock(tx, sessionId);
      if (!s || s.deviceId !== device.deviceId || !current())
        throw new CommandUndeliverableError("access_revoked");
      const [stored] = await tx
        .select({ payload: deviceCommands.payload })
        .from(deviceCommands)
        .where(
          and(
            eq(deviceCommands.id, cmd.id),
            eq(deviceCommands.deviceId, s.deviceId),
            eq(deviceCommands.workSessionId, s.id),
            eq(deviceCommands.kind, cmd.kind),
            inArray(deviceCommands.status, ["pending", "sent"]),
          ),
        );
      if (!stored) throw new CommandUndeliverableError("command_superseded");
      if (s.folderPreparationId && !(await this.commandExecution(tx, cmd)))
        throw new CommandUndeliverableError("folder_closed");
      const { payload } = stored;
      if (cmd.kind === "prompt" && canonicalJson(payload) !== canonicalJson(cmd.payload))
        throw new CommandUndeliverableError("access_revoked");
      const settings =
        cmd.kind === "session.configure" ? (payload.settings as Record<string, unknown>) : undefined;
      const requested = PermissionMode.safeParse(settings ? settings.permissionMode : payload.permissionMode);
      if (!requested.success) throw new CommandUndeliverableError("mode_not_allowed");
      let mode: PermissionMode;
      let authorId = s.createdBy;
      let authorAgentId: string | null = null;
      let prompt: PromptRow | undefined;
      if (cmd.kind === "prompt") {
        const id = payload.promptId;
        if (typeof id !== "string" || !UUID_RE.test(id) || id !== cmd.payload.promptId)
          throw new CommandUndeliverableError("access_revoked");
        [prompt] = await tx
          .select()
          .from(workPrompts)
          .where(and(eq(workPrompts.id, id), eq(workPrompts.workSessionId, s.id)));
        if (
          !prompt ||
          !IN_FLIGHT.includes(prompt.status) ||
          !prompt.permissionMode ||
          ((!prompt.hostFileRefs || prompt.pause?.continues) &&
            !sameDispatchText(prompt, cmd.payload.text)) ||
          !!prompt.steeredInto !== (payload.delivery === "steer") ||
          !ACTIVE_STATES.includes(s.status)
        )
          throw new CommandUndeliverableError("command_superseded");
        const proof = PromptAuthority.safeParse(payload.promptAuthority).data;
        if (
          !proof ||
          proof.deviceOwner !== device.ownerUserId ||
          // An ADR-0104 legacy peer has no binding; its unbound row has generation 0.
          proof.generation !== (device.binding?.generation ?? 0) ||
          proof.sessionOwner !== s.createdBy ||
          proof.projectId !== s.projectId ||
          proof.accountId !== s.poolAccountId ||
          proof.authorUserId !== prompt.authorUserId ||
          proof.authorAgentId !== prompt.authorAgentId ||
          proof.into !== prompt.steeredInto ||
          !!proof.controller !== !!prompt.steeredInto
        )
          throw new CommandUndeliverableError("access_revoked");
        if ((prompt.hostFileRefs && !prompt.pause?.continues) || proof.reference) {
          const reference = await referenceSnapshot(tx, this.deps, s, prompt);
          if (
            !reference ||
            "text" in payload ||
            prompt.steeredInto ||
            proof.reference !== reference.identity ||
            reference.connectionId !== device.binding?.connectionId ||
            reference.keyGeneration !== device.binding.generation
          )
            throw new CommandUndeliverableError("access_revoked");
          captureReference?.(reference, prompt.body);
        }
        let into: PermissionMode | undefined;
        let attempt = prompt;
        if (prompt.steeredInto) {
          const [target] = await tx
            .select()
            .from(workPrompts)
            .where(
              and(
                eq(workPrompts.workSessionId, s.id),
                eq(workPrompts.id, prompt.steeredInto),
                isNull(workPrompts.steeredInto),
                inArray(workPrompts.status, IN_FLIGHT),
              ),
            );
          const [host] = await tx
            .select({ runtimeInfo: devices.runtimeInfo })
            .from(devices)
            .where(eq(devices.id, s.deviceId));
          const bound = payload.controlTarget as { promptId?: unknown; attemptId?: unknown } | undefined;
          if (
            !this.controlTargets(s.deviceId) ||
            proof.version !== prompt.version ||
            bound?.promptId !== target?.id ||
            bound?.attemptId !== proof.grantId
          )
            throw new CommandUndeliverableError("access_revoked");
          if (!target?.permissionMode || !steerSupported(host?.runtimeInfo, s.runtime))
            throw new CommandUndeliverableError("mode_not_allowed");
          into = target.permissionMode;
          if (
            !proof.controller ||
            !(await this.controllerAllowed(tx, s, proof.controller, "work_session.steer", into, prompt)) ||
            !(await this.authorTurn(tx, s, target, into)).ok
          )
            throw new CommandUndeliverableError("access_revoked");
          attempt = target;
        }
        const execution = attempt.executionGrant;
        if (!execution || execution.id !== proof.grantId || !matchesExecution(s, attempt, execution))
          throw new CommandUndeliverableError("access_revoked");
        if (!into) {
          const account = proxyAccountOf(payload) ?? tokenAccountOf(payload);
          const report = execution.precision ? { id: execution.id, model: execution.model } : null;
          if (
            (account?.accountId ?? null) !== s.poolAccountId ||
            (account?.kind === "proxy") !== (execution.authority === "proxy") ||
            canonicalJson(payload.executionGrant ?? null) !== canonicalJson(report)
          )
            throw new CommandUndeliverableError("access_revoked");
        }
        // Called both before hydration and immediately before send, including a retried command.
        if (payload.imageAttachmentIds !== undefined || payload.files !== undefined) {
          const files = await attachmentRowsForWorkPrompt(tx, prompt.id);
          const images = imageIdsOf(payload);
          const count = images.length + (Array.isArray(payload.files) ? payload.files.length : 0);
          if (
            !count ||
            files.length !== count ||
            images.some((id) => !files.some((file) => file.id === id)) ||
            !(await stillAttachable(
              tx,
              prompt,
              files.map((file) => file.id),
            ))
          )
            throw new CommandUndeliverableError("access_revoked");
        }
        authorId = prompt.authorUserId;
        authorAgentId = prompt.authorAgentId;
        const decided = await this.authorTurn(
          tx,
          s,
          { ...prompt, permissionMode: minMode(prompt.permissionMode, requested.data) },
          into,
        );
        if (!decided.ok) throw new CommandUndeliverableError(decided.reason);
        mode = decided.mode;
      } else {
        const userChange = settings && (payload.reason === "user" || payload.reason === "slash_command");
        if (userChange) {
          const author = payload.configurationAuthorId;
          if (
            typeof author !== "string" ||
            !UUID_RE.test(author) ||
            !(await this.allowedOnSession(tx, s, author, "work_session.configure"))
          )
            throw new CommandUndeliverableError("access_revoked");
          authorId = author;
        }
        const bot = !userChange && s.startedByAgentId;
        const agent = bot ? await botLayerForSession(tx, this.deps.perms, s) : undefined;
        if (bot && !agent) throw new CommandUndeliverableError("bot_not_allowed");
        authorAgentId = agent?.agentId ?? null;
        const author = await loadControlsContext(tx, this.deps.perms, {
          deviceId: s.deviceId,
          runtime: s.runtime,
          userId: authorId,
          projectId: s.projectId,
          inSession: !!settings,
          ...(agent ? { agent } : {}),
        });
        if (
          !author ||
          (!settings &&
            !(
              await this.deps.perms.decide(tx, { kind: "user", userId: authorId }, "device.use", author.facts)
            ).allowed)
        )
          throw new CommandUndeliverableError("access_revoked");
        const allowed = highestAvailableMode(author.ctx, s.model, minMode(s.permissionMode, requested.data));
        if (!allowed) throw new CommandUndeliverableError("mode_not_allowed");
        mode = allowed;
      }
      if (mode !== requested.data) {
        if (preparing) return mode;
        if (locked) throw new CommandUndeliverableError("access_revoked");
        // Only the stored, unhydrated payload can be written back. A replay can only lower it.
        const lowered = settings
          ? { ...payload, settings: { ...settings, permissionMode: mode } }
          : { ...payload, permissionMode: mode };
        const [updated] = await tx
          .update(deviceCommands)
          .set({ payload: lowered })
          .where(and(eq(deviceCommands.id, cmd.id), inArray(deviceCommands.status, ["pending", "sent"])))
          .returning({ id: deviceCommands.id });
        if (!updated) throw new CommandUndeliverableError("command_superseded");
        // The final fence compares this unhydrated row with the stored value.
        cmd.payload = lowered;
        if (prompt) {
          const [row] = await tx
            .update(workPrompts)
            .set({ permissionMode: mode })
            .where(eq(workPrompts.id, prompt.id))
            .returning();
          if (row) await this.emitPrompt(tx, row);
        }
        await this.deps.audit.record(tx, {
          action: prompt ? "work_prompt.mode_lowered" : "work_session.mode_lowered",
          resourceType: prompt ? "work_prompt" : "work_session",
          resourceId: prompt?.id ?? s.id,
          ...turnActor(authorId, authorAgentId),
          deviceId: s.deviceId,
          sessionId: s.id,
          metadata: {
            commandId: cmd.id,
            ...(prompt ? transitionIdentity(prompt) : {}),
            ...turnAuthors(authorId, authorAgentId),
            requestedMode: requested.data,
            effectiveMode: mode,
            capped: true,
          },
        });
      }
      if (!current()) throw new CommandUndeliverableError("command_superseded");
      return mode;
    };
    return locked ? check(locked) : this.deps.db.withTenant(this.sys(device), check);
  }

  /** A typed refusal consumes the command and records its decision in one transaction.
   * The usual failed-start path would discard work before recovery has a chance to act. */
  async onCheckoutConflict(
    device: DeviceRef,
    sessionId: string,
    grant: CheckoutStart,
    result: CheckoutConflict,
    current: () => boolean,
  ): Promise<boolean> {
    if (
      !isVerifiedDeviceSocket(device) ||
      !device.binding ||
      !current() ||
      grant.version !== DEVICE_CHECKOUT_VERSION
    )
      return false;
    const outcome = CheckoutConflict.safeParse(result);
    if (!outcome.success) return false;
    return this.deps.db.withTenant(this.sys(device), async (tx) => {
      await assertCurrentDeviceAuthority(tx, device);
      const s = await this.lock(tx, sessionId);
      if (
        !s ||
        !current() ||
        s.deviceId !== device.deviceId ||
        s.organizationId !== device.organizationId ||
        s.status !== "provisioning" ||
        !(await this.checkoutStart(tx, s, device, grant.startCommandId)) ||
        !current()
      )
        return false;
      const [failed] = await tx
        .update(deviceCommands)
        .set({ status: "failed", error: outcome.data.reason, ackedAt: sql`now()` })
        .where(
          and(
            eq(deviceCommands.id, grant.startCommandId),
            eq(deviceCommands.organizationId, s.organizationId),
            eq(deviceCommands.deviceId, s.deviceId),
            eq(deviceCommands.workSessionId, s.id),
            eq(deviceCommands.kind, "session.start"),
            inArray(deviceCommands.status, ["pending", "sent"]),
          ),
        )
        .returning({ id: deviceCommands.id });
      if (!failed) return false;

      // Only a person's in-place start can offer a choice. A bot or a requested worktree
      // retains the ordinary failed-start behavior and can never gain recovery authority.
      // ADR-0210: a session that comes back waits for its folder; nobody is there to choose.
      const waits = await this.retryStart(tx, s, CHECKOUT_BUSY);
      const recoverable = !waits && (await this.isPersonalCheckout(tx, s));
      if (waits) await this.syncBotCard(tx, s);
      else if (recoverable) {
        await this.parkCheckout(tx, s, failed.id, outcome.data.committed);
        await this.setStatus(tx, s, "provisioning", { lastError: null });
        await this.syncBotCard(tx, s);
      } else {
        await this.failInFlight(tx, s, "The session could not start");
        await this.setStatus(tx, s, "failed", { lastError: CHECKOUT_BUSY_MESSAGE });
      }
      await this.deps.audit.record(tx, {
        action: "work_session.checkout_busy",
        resourceType: "work_session",
        resourceId: s.id,
        actorKind: "device",
        actorId: device.deviceId,
        deviceId: device.deviceId,
        userId: device.ownerUserId,
        sessionId: s.id,
        result: "denied",
        metadata: { recoverable, ...(waits ? { waits } : {}) },
      });
      if (!current()) throw new Error("Device link replaced");
      await assertCurrentDeviceAuthority(tx, device);
      if (!current()) throw new Error("Device link replaced");
      return true;
    });
  }

  async onArtifactAccepted(organizationId: string, actorId: string, transferId: string) {
    if (this.deps.artifacts) await finalizeArtifact(this.deps.artifacts, organizationId, actorId, transferId);
  }

  async onCommandResult(
    device: DeviceRef,
    cmd: DeviceCommandRow,
    ok: boolean,
    error: string | null,
    origin: "device" | "hub" = "device",
    receiptTx?: Tx,
  ): Promise<void> {
    if (cmd.kind === "folder.command") {
      if (!ok) await this.deps.folders?.()?.rejectedStage?.(device, cmd);
      return;
    }
    if (!cmd.workSessionId) return;
    const sessionId = cmd.workSessionId;
    const apply = async (tx: Tx) => {
      await assertCurrentDeviceAuthority(tx, device);
      const s = await this.lock(tx, sessionId);
      if (!s || s.deviceId !== device.deviceId) return;
      if (cmd.kind === "interrupt" && cmd.payload.controlTarget) {
        if (!ok && error !== "turn_ended" && typeof cmd.payload.replacementPromptId === "string") {
          const [pending] = await tx
            .select()
            .from(workPrompts)
            .where(
              and(waitingFor(s.organizationId, s.id), eq(workPrompts.id, cmd.payload.replacementPromptId)),
            );
          if (pending?.requestedMode === "interrupt" && pending.operationId === cmd.payload.operationId)
            await this.refusePrompt(tx, s, pending, "access_revoked");
        }
        await settleInterrupts(tx, this.deps.audit, s.id);
        await this.tryDispatch(tx, s);
        return;
      }
      if (cmd.kind === "scratch.delete") {
        if (ok)
          await tx
            .update(projects)
            .set({ scratchRemovedAt: sql`now()` })
            .where(
              and(
                eq(projects.id, s.projectId),
                eq(projects.kind, "scratch"),
                eq(projects.deviceId, device.deviceId),
                isNotNull(projects.removedAt),
              ),
            );
        return;
      }
      if (cmd.kind === "scratch.create") {
        if (s.status === "archived" || cmd.payload.scratchId !== s.projectId) return;
        const [p] = await tx
          .update(projects)
          .set(ok ? { scratchReady: true } : { removedAt: sql`now()`, scratchRemovedAt: sql`now()` })
          .where(
            and(
              eq(projects.id, s.projectId),
              eq(projects.kind, "scratch"),
              isNull(projects.removedAt),
              eq(projects.scratchReady, false),
            ),
          )
          .returning();
        if (!p) return;
        if (ok) await this.restart(tx, s);
        else
          await this.setStatus(tx, s, "failed", {
            lastError: "The server couldn’t create the temporary folder.",
          });
        return;
      }
      if (s.folderPreparationId && (!ok || !(await this.folderActive(tx, s)))) {
        if (!ok && ACTIVE_STATES.includes(s.status)) await this.finishFolder(tx, s, "command");
        return;
      }
      if (cmd.kind === "session.title") {
        // D-19: a title that never came is only audited; the session keeps its first line and is never failed,
        // marked with an error or delayed.
        if (!ok) {
          const code = TitleFailureCode.safeParse((error ?? "").split(":")[0]?.trim());
          const model = typeof cmd.payload.model === "string" ? cmd.payload.model : null;
          await this.titleFailed(tx, device, s, code.success ? code.data : "title_failed", model, "error");
        }
        return;
      }
      if (cmd.kind === "session.start") {
        if (
          !ACTIVE_STATES.includes(s.status) ||
          s.status === "host_offline" ||
          s.checkoutConflict ||
          (await pendingRetirement(tx, s))
        )
          return;
        if (
          !ok &&
          origin === "hub" &&
          error === ACCOUNT_UNAVAILABLE &&
          s.status !== "archived" &&
          tokenAccountOf(cmd.payload) !== null
        ) {
          // 07.18 (PD-02): never sent; start again on an account whose token opens. 07.18.1: a proxy account that
          // could not get its credential fails like any other start (a restart would only fail the same way).
          await this.accountUnavailable(tx, cmd);
          await this.restart(tx, s);
          return;
        }
        if (!ok) {
          // Quick 261119-ngw: a worktree the device refused because the project has no git teaches the API that it
          // has none (an older daemon may never have said so), so the next bot start there runs in place.
          const noGit = cmd.payload.worktree === true && (error ?? "").includes(NO_GIT_WORKTREE_MESSAGE);
          if (noGit) {
            await tx
              .update(projects)
              .set({ git: false })
              .where(
                and(
                  eq(projects.id, s.projectId),
                  eq(projects.deviceId, device.deviceId),
                  isNull(projects.folderPreparationId),
                ),
              );
          }
          // ADR-0200: a folder that is only late (a disk not mounted yet) is tried again; the queue is kept.
          // A refusal of the platform's own rules is never one of those.
          const decided = origin === "hub" && !HUB_START_FAILURES.has(error ?? "");
          if (!noGit && !decided && (await this.retryStart(tx, s, error))) return;
          await this.failInFlight(tx, s, "The session could not start");
          await this.setStatus(tx, s, "failed", {
            lastError: noGit
              ? `${NO_GIT_WORKTREE_MESSAGE}. The project is now known to have no git: a new session there runs in the project folder, without a worktree.`
              : startFailureText(error),
          });
        } else {
          if (s.status === "provisioning") await this.setStatus(tx, s, "idle");
          // An early idle report can precede the committed launch receipt.
          await this.tryDispatch(tx, s);
        }
        return;
      }
      if (cmd.kind === "session.stop") this.freeFolder(tx, s);
      if (cmd.kind === "session.configure" && !ok) {
        // A session the daemon no longer runs gets its settings from the next session.start instead.
        const lost = /not active/i.test(error ?? "");
        await tx
          .update(workSessions)
          .set({
            settingsPending: false,
            updatedAt: sql`now()`,
            ...(lost
              ? {}
              : { lastError: (error ?? "The device could not apply the settings").slice(0, 2000) }),
          })
          .where(eq(workSessions.id, s.id));
        if (!lost) {
          await this.deps.audit.record(tx, {
            action: "work_session.settings_failed",
            resourceType: "work_session",
            resourceId: s.id,
            actorKind: "device",
            actorId: device.deviceId,
            deviceId: device.deviceId,
            sessionId: s.id,
            userId: null,
            result: "error",
            metadata: { settings: cmd.payload.settings ?? null, error: error ?? null },
          });
        }
        await this.emitSession(tx, s.id);
        return;
      }
      if (cmd.kind === "prompt") {
        // ADR-0045: the device answers a prompt only after its files landed (or failed to): close their transfers.
        const promptId = String((cmd.payload as { promptId?: unknown }).promptId ?? "");
        if (UUID_RE.test(promptId)) {
          const [author] = await tx
            .select({ userId: workPrompts.authorUserId })
            .from(workPrompts)
            .where(and(eq(workPrompts.id, promptId), eq(workPrompts.workSessionId, s.id)))
            .limit(1);
          if (!author) return;
          await finishPromptFiles(tx, this.deps.audit, s, cmd, ok, author.userId);
          // The last completion or the matching positive receipt can arrive first.
          if (ok) {
            await settleInterrupts(tx, this.deps.audit, s.id);
            await this.tryDispatch(tx, s);
          }
        }
      }
      if (cmd.kind === "prompt" && !ok) {
        const promptId = String((cmd.payload as { promptId?: unknown }).promptId ?? "");
        if (!UUID_RE.test(promptId)) return;
        if (
          origin === "hub" &&
          (error === "access_revoked" || error === "mode_not_allowed" || error === "bot_not_allowed")
        ) {
          const [prompt] = await tx
            .select()
            .from(workPrompts)
            .where(
              and(
                eq(workPrompts.id, promptId),
                eq(workPrompts.workSessionId, s.id),
                eq(workPrompts.status, "dispatched"),
              ),
            );
          if (prompt) {
            await this.refusePrompt(tx, s, prompt, error);
            await this.afterPromptEnded(tx, s);
          }
          return;
        }
        if (origin === "hub" && error === "command_superseded") return;
        if (origin === "hub" && error === ACCOUNT_UNAVAILABLE && tokenAccountOf(cmd.payload) !== null) {
          // 07.18 (PD-02): the prompt was never sent. Back at its place in the queue, never failed; the arbiter's
          // account check moves the session to the next account before it is dispatched again. 07.18.1: a token account
          // only; a proxy account that could not get its credential fails as reported (a re-queue would loop).
          await this.accountUnavailable(tx, cmd);
          const [p] = await tx
            .update(workPrompts)
            .set({ status: "queued", dispatchedAt: null, steeredInto: null })
            .where(and(eq(workPrompts.id, promptId), inArray(workPrompts.status, IN_FLIGHT)))
            .returning();
          if (p) {
            await recordPromptTransition(tx, this.deps.audit, p, s.deviceId, {
              action: "requeued",
              reason: "account_unavailable",
            });
            await publishQueue(tx, this, s, [p]);
          }
          await this.afterPromptEnded(tx, s);
          // 07.13.1.1.4 review IN-03: not a second dispatch. `afterPromptEnded` runs the arbiter only for a running
          // session; one already idle (it never reported the turn) still gets its queue moved here. `tryDispatch` does
          // nothing while anything is in flight or the session is not idle.
          await this.tryDispatch(tx, s);
          return;
        }
        const undelivered = origin === "hub" ? UNDELIVERED_PROMPT.get(error ?? "") : undefined;
        if (undelivered) {
          await this.promptUndelivered(tx, s, promptId, error as UndeliveredReason, undelivered);
          return;
        }
        // A device refusal before execution is evidence for this attempt only.
        // Never treat a file error, a late refusal or an arbitrary error substring
        // as proof that an existing provider thread can be safely reattached.
        if (
          origin === "device" &&
          /^session (?:is )?not active(?: on this device)?$/i.test(error ?? "") &&
          ACTIVE_STATES.includes(s.status)
        ) {
          const [attempt] = await tx
            .select({ status: workPrompts.status })
            .from(workPrompts)
            .innerJoin(
              deviceCommands,
              and(
                eq(deviceCommands.organizationId, workPrompts.organizationId),
                eq(deviceCommands.workSessionId, workPrompts.workSessionId),
                eq(deviceCommands.createdAt, workPrompts.dispatchedAt),
              ),
            )
            .where(
              and(
                eq(workPrompts.organizationId, s.organizationId),
                eq(workPrompts.workSessionId, s.id),
                eq(workPrompts.id, promptId),
                inArray(workPrompts.status, IN_FLIGHT),
                eq(deviceCommands.id, cmd.id),
                eq(deviceCommands.deviceId, s.deviceId),
                eq(deviceCommands.kind, "prompt"),
                sql`${deviceCommands.payload}->>'promptId'=${promptId}`,
              ),
            )
            .for("update");
          if (!attempt) return;
          if (attempt.status === "running") {
            // The runtime has no such session, whatever it reported before. ADR-0210: with the computer connected no
            // other inventory follows, so the session comes back as after a restart.
            const note = await this.endLostTurn(tx, s, "The runtime lost the running turn.");
            await this.endAllowances(tx, s);
            await this.holdStart(tx, s, note);
            return;
          }
          const [p] = await tx
            .update(workPrompts)
            .set({ status: "queued", dispatchedAt: null, steeredInto: null })
            .where(
              and(
                eq(workPrompts.organizationId, s.organizationId),
                eq(workPrompts.workSessionId, s.id),
                eq(workPrompts.id, promptId),
                eq(workPrompts.status, "dispatched"),
              ),
            )
            .returning();
          if (!p) return;
          await recordPromptTransition(tx, this.deps.audit, p, s.deviceId, {
            action: "requeued",
            reason: "restart",
          });
          await publishQueue(tx, this, s, [p]);
          await this.endAllowances(tx, s);
          if (s.status !== "host_offline") await this.restart(tx, s, "retry");
          return;
        }
        const [p] = await tx
          .update(workPrompts)
          .set({ status: "failed", completedAt: sql`now()`, steeredInto: STEERED_INTO_AT_END })
          .where(and(eq(workPrompts.id, promptId), inArray(workPrompts.status, IN_FLIGHT)))
          .returning();
        if (p) {
          await recordPromptTransition(tx, this.deps.audit, p, s.deviceId, {
            action: "failed",
            reason: "command_failed",
          });
          await this.emitPrompt(tx, p);
        }
        await this.afterPromptEnded(tx, s, error);
      }
    };
    if (receiptTx) return apply(receiptTx);
    await this.deps.db.withTenant(this.sys(device), apply);
  }

  /**
   * 07.13.1.1.4 (D-06, ADR-0051): a prompt of the LOCKED session `s` just ended (completed, failed, cancelled,
   * undelivered, or went back to the queue). A steered prompt ends after or before the turn it joined; only the last
   * one to end moves the queue: while anything is in flight nothing changes (the turn, or a steer joined to it, still
   * runs); otherwise a running session (or one waiting on an approval) goes idle, with `lastError` when given, and the
   * arbiter runs. Approvals are untouched (D-07). Review IN-02: a reason (a refused steer's) is shown at once, even
   * while the turn it was steered into still runs.
   */
  private async afterPromptEnded(tx: Tx, s: SessionRow, lastError?: string | null): Promise<void> {
    if (await this.hasInFlight(tx, s.id)) {
      if (lastError) await this.setStatus(tx, s, s.status, { lastError });
      return;
    }
    if (s.status !== "running" && s.status !== "waiting_approval") return;
    await this.setStatus(tx, s, "idle", lastError !== undefined ? { lastError } : {});
    await this.tryDispatch(tx, s);
  }

  /**
   * 06.1-02 (P-03, Pitfall 8): the hub could not send a prompt (an image is gone, or the frame is too large). Called
   * after the hub's marking transaction committed, with the session LOCKED: the prompt fails, the refusal is audited
   * with its reason, the session goes idle with a plain `lastError`, and the arbiter moves on.
   */
  private async promptUndelivered(
    tx: Tx,
    s: SessionRow,
    promptId: string,
    reason: UndeliveredReason,
    message: string,
  ): Promise<void> {
    const [p] = await tx
      .update(workPrompts)
      .set({ status: "failed", completedAt: sql`now()`, steeredInto: STEERED_INTO_AT_END })
      .where(and(eq(workPrompts.id, promptId), inArray(workPrompts.status, IN_FLIGHT)))
      .returning();
    if (!p) return;
    await this.deps.audit.record(tx, {
      action: "work_prompt.refused",
      resourceType: "work_prompt",
      resourceId: p.id,
      ...turnActor(p.authorUserId, p.authorAgentId),
      deviceId: s.deviceId,
      sessionId: s.id,
      result: "error",
      metadata: {
        ...transitionIdentity(p),
        requestedMode: s.permissionMode,
        reason,
      },
    });
    if (p.requestedMode === "interrupt") await settleInterrupts(tx, this.deps.audit, s.id);
    await this.emitPrompt(tx, p);
    await this.afterPromptEnded(tx, s, message);
  }

  // ------------------------------------------------------------------ automatic titles (D-18 … D-20, ADR-0014)

  /**
   * Ask the session's device for a short title of its first prompt (P-18): only with the session runtime's own
   * small model, when the device catalog lists it and the org policy allows it. A skip changes nothing: the
   * session keeps its first-line title. The audit carries the prompt length, never its text.
   */
  async requestTitle(tx: Tx, s: SessionRow, prompt: string, clientKind: string | null): Promise<boolean> {
    // A session created without a prompt still carries its placeholder: its first prompt's first line replaces
    // it now (still `heuristic`, so the automatic title may follow). The caller emits the session.
    const first = heuristicTitle(prompt);
    if (first && first !== s.title) {
      await tx
        .update(workSessions)
        .set({ title: first, updatedAt: sql`now()` })
        .where(and(eq(workSessions.id, s.id), eq(workSessions.titleSource, "heuristic")));
      await tx.update(conversations).set({ name: first }).where(eq(conversations.id, s.conversationId));
      s.title = first;
    }
    const { catalog, policy } = await loadTitleContext(tx, s.deviceId, s.runtime);
    const decision = decideTitleRequest({ runtime: s.runtime, catalog, policy });
    if (!decision.ok) return false;
    const text = prompt.slice(0, TITLE_PROMPT_MAX_CHARS);
    // 07.13.1.1 (D-08, PD-06): the organization's and the project's naming rules; organization data, so the stored
    // title command may hold them (never logged, never audited). Absent when there are none.
    const namingRules = await namingRulesFor(tx, s);
    await this.deps.hub.enqueue(tx, {
      deviceId: s.deviceId,
      workSessionId: s.id,
      kind: "session.title",
      payload: {
        runtime: s.runtime,
        model: decision.model,
        prompt: text,
        ...(namingRules ? { namingRules } : {}),
      },
    });
    await this.deps.audit.record(tx, {
      action: "work_session.title_requested",
      resourceType: "work_session",
      resourceId: s.id,
      sessionId: s.id,
      deviceId: s.deviceId,
      clientKind,
      metadata: { runtime: s.runtime, model: decision.model, promptLength: text.length },
    });
    return true;
  }

  /**
   * The device's answer to its own `session.title` command (the hub checked id, device and kind). Accepted only
   * for this device's session, with the requested model and a valid `SessionTitle`; stored only while the title
   * is still the heuristic one, so a typed title or an earlier automatic one is never replaced (D-19, D-20).
   */
  async onTitleResult(device: DeviceRef, cmd: DeviceCommandRow, frame: TitleResultFrame): Promise<void> {
    const sessionId = cmd.workSessionId;
    if (!sessionId || frame.sessionId !== sessionId) return;
    await this.deps.db.withTenant(this.sys(device), async (tx) => {
      await assertCurrentDeviceAuthority(tx, device);
      const s = await this.lock(tx, sessionId);
      if (!s || s.deviceId !== device.deviceId) return;
      const requested = typeof cmd.payload.model === "string" ? cmd.payload.model : null;
      const refuse = (reason: "model_mismatch" | "invalid_title") =>
        this.titleFailed(tx, device, s, reason, requested, "denied");
      if (frame.model !== requested) return refuse("model_mismatch");
      if (!SessionTitle.safeParse(frame.title).success) return refuse("invalid_title");
      const [row] = await tx
        .update(workSessions)
        .set({ title: frame.title, titleSource: "auto", updatedAt: sql`now()` })
        .where(and(eq(workSessions.id, s.id), eq(workSessions.titleSource, "heuristic")))
        .returning({ conversationId: workSessions.conversationId });
      if (!row) return;
      await tx
        .update(conversations)
        .set({ name: frame.title })
        .where(eq(conversations.id, row.conversationId));
      await this.deps.audit.record(tx, {
        action: "work_session.title_generated",
        resourceType: "work_session",
        resourceId: s.id,
        actorKind: "device",
        actorId: device.deviceId,
        deviceId: device.deviceId,
        sessionId: s.id,
        userId: null,
        metadata: { model: requested, length: frame.title.length },
      });
      await this.emitSession(tx, s.id);
    });
  }

  /** A title that was refused or never came: audited only; the session, its status and lastError are untouched. */
  private async titleFailed(
    tx: Tx,
    device: DeviceRef,
    s: SessionRow,
    reason: string,
    model: string | null,
    result: "denied" | "error",
  ): Promise<void> {
    await this.deps.audit.record(tx, {
      action: "work_session.title_failed",
      resourceType: "work_session",
      resourceId: s.id,
      actorKind: "device",
      actorId: device.deviceId,
      deviceId: device.deviceId,
      sessionId: s.id,
      userId: null,
      result,
      metadata: { reason, model },
    });
  }

  /** Reading a conversation never grants access to its working copy. */
  async diffDenial(tx: Tx, userId: string, s: SessionRow) {
    const facts = await sessionFacts(tx, userId, s);
    const actor = { kind: "user", userId } as const;
    const read = await this.deps.perms.decide(tx, actor, "work_session.read", facts);
    if (!read.allowed)
      return (
        read.denial ??
        ({ permission: "work_session.read", layer: "role", reason: "missing_permission" } as const)
      );
    const diff = await this.deps.perms.decide(tx, actor, WORK_SESSION_GRAINS.DIFF_VIEW, facts);
    if (diff.allowed) return null;
    return (
      diff.denial ??
      ({ permission: WORK_SESSION_GRAINS.DIFF_VIEW, layer: "role", reason: "missing_permission" } as const)
    );
  }

  /** A device cannot manufacture an earlier revision for a historical session. */
  projectDiff(s: SessionRow, projectLocalId: string, frame: DiffResultFrame): DiffResultFrame | null {
    if (
      s.folderPreparationId ||
      s.checkoutConflict ||
      (frame.sessionId !== undefined && frame.sessionId !== s.id)
    )
      return null;
    if (frame.projectLocalId !== undefined && frame.projectLocalId !== projectLocalId) return null;
    const admission = CheckoutAdmission.safeParse(s.checkoutAdmission);
    if (s.checkoutAdmission !== null && !admission.success) return null;
    const base = admission.data;
    if (base || frame.baseState !== undefined || frame.projectLocalId !== undefined) {
      if (
        frame.sessionId !== s.id ||
        frame.projectLocalId !== projectLocalId ||
        frame.baseState !== (base?.kind ?? "unknown") ||
        frame.baseSha !== (base?.kind === "commit" ? base.baseSha : undefined)
      )
        return null;
    }
    // DiffResultFrame already validates Git headers and both sides of renames. Also validate hunk text
    // on the API, even if the device did not apply its normal host-path and credential redaction.
    if (
      frame.files.some((file) =>
        [file.path, file.oldPath].some((path) => path !== undefined && !onlyRelativePaths([path]).length),
      ) ||
      redactSecrets(frame.patch) !== frame.patch ||
      unsafeDiffText(frame.patch)
    )
      return null;
    const stat = DiffStat.safeParse(diffTotals(frame.files));
    if (!stat.success) return null;
    return { ...frame, sessionId: s.id };
  }

  /** A checkout must still point at the same non-folder project on this device. */
  async diffProject(tx: Tx, s: SessionRow) {
    const [project] = await tx
      .select({ localId: projects.localId })
      .from(projects)
      .where(
        and(
          eq(projects.id, s.projectId),
          eq(projects.deviceId, s.deviceId),
          isNull(projects.folderPreparationId),
        ),
      )
      .for("share");
    return project;
  }

  async onDiffResult(
    tx: Tx,
    device: DeviceRef,
    command: DeviceCommandRow,
    frame: DiffResultFrame,
  ): Promise<DiffResultFrame | null> {
    const id = command.workSessionId;
    if (!id) return null;
    const s = await this.lock(tx, id);
    if (!s || s.deviceId !== device.deviceId || s.organizationId !== device.organizationId) return null;
    const project = await this.diffProject(tx, s);
    if (!project) return null;
    const result = this.projectDiff(s, project.localId, frame);
    if (!result) return null;
    const viewer = command.payload.diffViewerId;
    if (viewer !== undefined) {
      if (
        typeof viewer !== "string" ||
        command.payload.projectLocalId !== project.localId ||
        command.payload.diffProjectId !== s.projectId
      )
        return null;
      // The waiting route repeats this decision in the actual viewer's tenant before writing anything.
      return (await this.diffDenial(tx, viewer, s)) ? null : result;
    }
    await this.recordDiff(tx, s, result, true);
    return null;
  }

  async recordDiff(
    tx: Tx,
    s: SessionRow,
    frame: DiffResultFrame,
    automatic: boolean,
  ): Promise<WorkSessionChanges> {
    const branch = frame.branch ?? null;
    const files = frame.files;
    // The sidebar / footer diff stat (D-17): totals of the relative-only files.
    const diffStat = diffTotals(files);
    const prev = DiffStat.safeParse(s.diffStat);
    const statChanged =
      !prev.success ||
      prev.data.files !== diffStat.files ||
      prev.data.additions !== diffStat.additions ||
      prev.data.deletions !== diffStat.deletions;
    const changes = WorkSessionChanges.parse({
      ...frame,
      branch,
      headSha: frame.headSha ?? null,
      truncated: frame.truncated ?? false,
      at: new Date().toISOString(),
    });
    // A shared stream stores only the invalidation. Keep one bounded, patch-free
    // summary on the session for authorized context and agent reads. Its seq
    // ties it to the exact observed event. DiffStat.parse projects totals only.
    const changed = branch !== s.branch || statChanged;
    if (automatic) {
      const seq = await this.deps.realtime.appendEvent(
        tx,
        wsTopic(s.id),
        EventTypes.workSessionChanges,
        WorkSessionChangesInvalidated.parse({ invalidated: true }),
      );
      const limit = BOT_WORK_ZONE_LIMITS.readFiles;
      const projection = {
        ...diffStat,
        lastObservation: {
          seq,
          changes: {
            files: files
              .slice(0, limit)
              .map(({ path, status, additions, deletions }) => ({ path, status, additions, deletions })),
            branch,
            headSha: changes.headSha,
            at: changes.at,
            truncated: changes.truncated || files.length > limit,
          },
        },
      };
      await tx.update(workSessions).set({ branch, diffStat: projection }).where(eq(workSessions.id, s.id));
    } else if (changed) {
      await tx.update(workSessions).set({ branch, diffStat }).where(eq(workSessions.id, s.id));
    }
    if (changed) await this.emitSession(tx, s.id);
    return changes;
  }

  /**
   * 07.27-31 (D-37, D-47): `session.skills.applied`, in this device's tenant: acts only for a session of this very
   * device and its planned bundle (`applySkillsAck`); an applied bundle lets the arbiter take the waiting queue.
   */
  async onSkillsApplied(device: DeviceRef, frame: SessionSkillsAppliedFrame): Promise<void> {
    if (!UUID_RE.test(frame.sessionId) || (frame.bundleId !== null && !UUID_RE.test(frame.bundleId))) return;
    await this.deps.db.withTenant(this.sys(device), async (tx) => {
      await assertCurrentDeviceAuthority(tx, device);
      // RLS: another organization's session reads as missing.
      const s = await this.lock(tx, frame.sessionId);
      if (!s) return;
      if (s.folderPreparationId && !(await this.folderActive(tx, s))) return;
      const { dispatch } = await applySkillsAck(
        tx,
        { ...this.skillsDeps(), ...(await this.folderFields(tx, s)) },
        device,
        s,
        frame,
      );
      if (dispatch) await this.tryDispatch(tx, s);
    });
  }

  /**
   * 07.18 (D-06, D-07, D-08, PD-05, PD-08, PD-15, PD-16; E4, E11, E17): the device says the account of one of its
   * sessions reached its limit, before the turn's `prompt.completed`. The frame acts only when the session is this
   * device's, active, and uses exactly that account (null = the device's own login); anything else changes nothing.
   * The account cools until its reset (`auth_failed`: needs a new sign-in instead). When the frame names the turn still
   * in flight and it has switched fewer than `POOL_LIMITS.switchesPerTurn` times, the turn goes back to its place in the
   * queue (`account_switches + 1`) and the session moves to the strategy's next usable account (or, under fallback, to
   * the device's own signed-in login): the device's following `prompt.completed` finds nothing in flight and the arbiter
   * dispatches the same prompt again with the new account. Otherwise the turn fails as the device reports it and
   * `lastError` says why, with the earliest reset. A replayed frame changes nothing more: the session no longer uses
   * the account it names, or the account already cools until that reset.
   */
  async onAccountLimited(device: DeviceRef, frame: SessionAccountLimitedFrame): Promise<void> {
    const pool = this.deps.pool;
    if (!pool || !UUID_RE.test(frame.sessionId)) return;
    await this.deps.db.withTenant(this.sys(device), async (tx) => {
      await assertCurrentDeviceAuthority(tx, device);
      const s = await this.lock(tx, frame.sessionId);
      if (!s || s.deviceId !== device.deviceId || !ACTIVE_STATES.includes(s.status)) return;
      // E11 (T-07.18-10-01): only the account this very session uses; another account, slot or organization is inert.
      if (s.folderPreparationId || frame.accountId !== s.poolAccountId) return;
      const state = await this.deviceAccountState(tx, s);
      if (!state.pool) return;
      const provider = POOL_PROVIDER_OF_RUNTIME[s.runtime];
      const now = new Date();
      const resetsAt = frame.resetsAt ? new Date(frame.resetsAt) : null;
      const authFailed = frame.reason === "auth_failed";
      let from: PoolAccountRow | null = null;
      let until: Date | null = null;
      if (s.poolAccountId !== null) {
        from = await pool.get(tx, s.poolAccountId);
        if (!from || from.provider !== provider) return;
        // 07.18.1 Pitfall 4 (D-02, D-09, T-07.18.1-16-03): a proxied session's limits are the model proxy's alone (it
        // reads them from the upstream answer, cools and switches server-side); a device's frame for one is inert, so
        // a turn is never re-queued while its CLI goes on and a device cannot rotate the pool by forging limits.
        if (state.modelProxy && storedSessionAccount(from, { modelProxy: true })?.kind === "proxy") return;
        const report = { account: from, now, deviceId: device.deviceId, sessionId: s.id };
        until = authFailed
          ? (await markNeedsSignIn(tx, this.poolHealthPorts(), report)).until
          : (await markLimited(tx, this.poolHealthPorts(), { ...report, reason: frame.reason, resetsAt }))
              .until;
      } else if (!authFailed && resetsAt) {
        // The device's own login has no row to cool; the switch line still says until when it is limited.
        until = cooldownUntil(resetsAt, now);
      }
      // Only the turn still in flight is re-run; a frame for a finished or unknown prompt only cools the account.
      if (frame.promptId === null || !UUID_RE.test(frame.promptId)) return;
      const [p] = await tx
        .select()
        .from(workPrompts)
        .where(
          and(
            eq(workPrompts.id, frame.promptId),
            eq(workPrompts.workSessionId, s.id),
            inArray(workPrompts.status, IN_FLIGHT),
          ),
        );
      if (!p) return;
      if (p.accountSwitches >= POOL_LIMITS.switchesPerTurn) {
        // PD-15, E4: the turn already moved three times; it fails as the device reports it.
        const earliest = await earliestPoolReset(tx, {
          provider,
          deviceId: s.deviceId,
          consumer: "work_zone",
          now,
        });
        // ADR-0178: the turn ends as the device reports it, waits and goes on.
        await markTurn(tx, s, "usage", earliest);
        return;
      }
      const picked = await pool.select(tx, {
        provider,
        deviceId: s.deviceId,
        consumer: "work_zone",
        modelProxy: state.modelProxy,
        now,
        exclude: from ? [from.id] : [],
      });
      // undefined = nowhere to go; null = the device's own login (PD-16), never when that login is what was limited.
      let to: PoolAccountRow | null | undefined;
      if ("row" in picked && storedSessionAccount(picked.row, { modelProxy: state.modelProxy }))
        to = picked.row;
      else if (from !== null && picked.policy.fallbackToDeviceLogin && state.loggedIn) to = null;
      if (to === undefined) {
        // PD-16: no account for this turn; it fails as the device reports it. A session on the device's own login in an
        // organization without a pool keeps the runtime's own error.
        // ADR-0178: with a usage limit (or a pool that has accounts to come back) it waits and goes on.
        if ("none" in picked && (!authFailed || from !== null)) {
          const reset = from === null ? until : picked.earliestReset;
          await markTurn(tx, s, authFailed && !reset ? "account" : "usage", reset);
        }
        return;
      }
      const [requeued] = await tx
        .update(workPrompts)
        .set({
          status: "queued",
          dispatchedAt: null,
          steeredInto: null,
          accountSwitches: p.accountSwitches + 1,
          // ADR-0178: a turn that began goes on in the runtime's conversation; its request is never sent twice.
          ...(p.status === "running" && !p.steeredInto
            ? {
                pause: {
                  reason: null,
                  until: null,
                  retryAt: null,
                  count: p.pause?.count ?? 0,
                  continues: true,
                },
              }
            : {}),
        })
        .where(and(eq(workPrompts.id, p.id), inArray(workPrompts.status, IN_FLIGHT)))
        .returning();
      // 07.13.1.1.4 review WR-03: the prompts steered into that turn (joined or not) go back with it, each at its own
      // place behind it, and re-run on the next account after it; whatever the device then reports for them is moot.
      // ADR-0178: one that joined it is already in that conversation, so it ends with it instead.
      const joined = await endJoined(tx, s, p.id);
      for (const row of joined)
        await recordPromptTransition(tx, this.deps.audit, row, s.deviceId, {
          action: "completed",
          device: true,
        });
      const steers = await tx
        .update(workPrompts)
        .set({ status: "queued", dispatchedAt: null, steeredInto: null })
        .where(
          and(
            eq(workPrompts.workSessionId, s.id),
            eq(workPrompts.steeredInto, p.id),
            inArray(workPrompts.status, IN_FLIGHT),
          ),
        )
        .returning();
      const returned = requeued ? [requeued, ...steers] : steers;
      for (const row of returned)
        await recordPromptTransition(tx, this.deps.audit, row, s.deviceId, {
          action: "requeued",
          reason: "account_replaced",
        });
      await publishQueue(tx, this, s, [...returned, ...joined]);
      await this.switchAccount(tx, s, {
        from,
        to,
        reason: authFailed ? "unavailable" : "limit",
        until: authFailed ? null : until,
      });
    });
  }

  async onUsageReceipt(device: DeviceRef, r: RuntimeUsageReceipt): Promise<boolean> {
    return this.deps.db.withTenant(this.sys(device), async (tx) => {
      await assertCurrentDeviceAuthority(tx, device);
      return receiveRuntimeUsage(tx, device.deviceId, r, this.deps.realtime);
    });
  }

  /** The session is locked. Only a newly issued initial start may supply a historical base. */
  private async checkoutStart(tx: Tx, s: SessionRow, device: DeviceRef, commandId: string): Promise<boolean> {
    if (
      !ACTIVE_STATES.includes(s.status) ||
      s.folderPreparationId ||
      s.checkoutAdmission ||
      s.checkoutConflict ||
      s.runtimeSessionId !== null ||
      !UUID_RE.test(commandId)
    )
      return false;
    const start = await this.currentCheckoutStart(tx, s, device);
    if (
      !start ||
      start.id !== commandId ||
      start.payload.checkoutProjectId !== s.projectId ||
      "resumeRuntimeSessionId" in start.payload
    )
      return false;
    return !(await this.everStarted(tx, s));
  }

  /** A legacy start may have omitted its runtime id. Its null admission stays unknown. */
  private async everStarted(tx: Tx, s: SessionRow): Promise<boolean> {
    const [prior] = await tx
      .select({ seq: streamEvents.seq })
      .from(streamEvents)
      .where(
        and(
          eq(streamEvents.organizationId, s.organizationId),
          eq(streamEvents.streamId, wsTopic(s.id)),
          eq(streamEvents.type, EventTypes.workSessionEvent),
          sql`${streamEvents.payload}->'event'->>'type' = 'session.started'`,
        ),
      )
      .limit(1);
    return !!prior;
  }

  private async currentCheckoutStart(tx: Tx, s: SessionRow, device: DeviceRef) {
    // Compare the newest start only after selecting it. An older, still unacknowledged
    // command must lose to a replacement even if the incoming id matches that older row.
    const [start] = await tx
      .select({
        id: deviceCommands.id,
        status: deviceCommands.status,
        payload: deviceCommands.payload,
        localId: projects.localId,
      })
      .from(deviceCommands)
      .innerJoin(devices, eq(devices.id, deviceCommands.deviceId))
      .innerJoin(projects, eq(projects.id, s.projectId))
      .where(
        and(
          eq(deviceCommands.organizationId, s.organizationId),
          eq(deviceCommands.deviceId, s.deviceId),
          eq(deviceCommands.workSessionId, s.id),
          eq(deviceCommands.kind, "session.start"),
          eq(devices.organizationId, s.organizationId),
          eq(devices.ownerUserId, device.ownerUserId),
          isNull(devices.revokedAt),
          eq(projects.organizationId, s.organizationId),
          eq(projects.deviceId, s.deviceId),
          eq(projects.kind, "folder"),
          isNull(projects.removedAt),
          isNull(projects.folderPreparationId),
        ),
      )
      .orderBy(desc(deviceCommands.createdAt), desc(deviceCommands.id))
      .limit(1)
      .for("share");
    if (
      !start ||
      start.status === "failed" ||
      start.payload.projectLocalId !== start.localId ||
      start.payload.runtime !== s.runtime ||
      (start.payload.worktree ?? false) !== s.worktree
    )
      return null;
    return start;
  }

  /** An interrupted turn can still flush its tail. The prompt and its original
   * dispatch must agree, even if an owner changed the model for the next turn. */
  private async assistantAttempt(
    tx: Tx,
    s: SessionRow,
    device: DeviceRef,
    attemptId: string,
    draining = false,
  ) {
    if (!device.binding || (!draining && s.status !== "running" && s.status !== "waiting_approval"))
      return false;
    const [active, other] = await tx
      .select({
        prompt: workPrompts,
        authority: sql<unknown>`${deviceCommands.payload}->'promptAuthority'`,
        commandId: deviceCommands.id,
      })
      .from(workPrompts)
      .innerJoin(deviceCommands, issuedPromptJoin(s))
      .where(
        and(
          eq(workPrompts.organizationId, s.organizationId),
          eq(workPrompts.workSessionId, s.id),
          eq(workPrompts.status, "running"),
          isNull(workPrompts.steeredInto),
        ),
      )
      .limit(2);
    const grant = active?.prompt.executionGrant;
    return !!(
      active &&
      !other &&
      grant &&
      grant.id === attemptId &&
      matchesIssuedAttempt(s, active.prompt, grant) &&
      matchesIssuedCommand(s, active.prompt, grant, active, device.ownerUserId, device.binding.generation)
    );
  }

  /** Caller holds the session row. Never advance a device cursor on a gap or
   * publish the device-only segment. The final is authoritative, even if revised. */
  private async assistantEvent(
    tx: Tx,
    s: SessionRow,
    device: DeviceRef,
    event: AssistantSegment | Extract<SessionEvent, { type: "assistant.message" | "assistant.delta" }>,
    localSeq: number | undefined,
    current: () => boolean,
    requestReplay: (request: AssistantResend) => void,
    draining: boolean,
  ): Promise<number | undefined> {
    const { attemptId, messageId } = event;
    if (!attemptId || !(await this.assistantAttempt(tx, s, device, attemptId, draining))) return;
    const topic = wsTopic(s.id);
    const [last] = await tx
      .select({ payload: streamEvents.payload })
      .from(streamEvents)
      .where(
        and(
          eq(streamEvents.organizationId, s.organizationId),
          eq(streamEvents.streamId, topic),
          eq(streamEvents.type, EventTypes.workSessionEvent),
          sql`${streamEvents.payload}->'event'->>'attemptId' = ${attemptId}`,
          sql`${streamEvents.payload}->'event'->>'messageId' = ${messageId}`,
          sql`${streamEvents.payload}->'event'->>'type' in ('assistant.checkpoint','assistant.message')`,
        ),
      )
      .orderBy(desc(streamEvents.seq))
      .limit(1);
    const prior = last && WorkSessionEventPayload.parse(last.payload).event;
    if (!current() || (device.expiresAt !== undefined && Date.now() >= device.expiresAt)) return;
    if (event.type === "assistant.delta") {
      if (
        prior?.type === "assistant.message" ||
        event.start === undefined ||
        event.end === undefined ||
        (prior?.type === "assistant.checkpoint" && event.start < prior.end)
      )
        return;
      const { type, ...delta } = event;
      tenantOf(tx).afterCommit(async () => {
        if (current()) await this.deps.realtime.publishEphemeral(topic, type, delta);
      });
      return;
    }
    if (!localSeq || localSeq < s.lastLocalSeq) return;
    const committed =
      event.type === "assistant.segment" ? { ...event, type: "assistant.checkpoint" as const } : event;
    if (localSeq === s.lastLocalSeq)
      return prior && canonicalJson(prior) === canonicalJson(committed) ? localSeq : undefined;
    if (prior?.type === "assistant.message") return;
    if (event.type === "assistant.segment") {
      const start = prior?.type === "assistant.checkpoint" ? prior.end : 0;
      if (event.start > start) {
        requestReplay({ type: "assistant.resend", sessionId: s.id, attemptId, messageId, start });
        return;
      }
      if (event.start !== start) return;
    }
    await this.deps.realtime.appendEvent(tx, topic, EventTypes.workSessionEvent, {
      at: new Date().toISOString(),
      event: committed,
    });
    await tx.update(workSessions).set({ lastLocalSeq: localSeq }).where(eq(workSessions.id, s.id));
    if (!current()) throw new Error("Device link replaced");
    return localSeq;
  }

  /** A command lives only on the link that observed its start. Reuse the same signed,
   * active execution check as assistant ranges, without advancing either cursor for output. */
  private async commandEvent(
    tx: Tx,
    s: SessionRow,
    device: DeviceRef,
    event: Extract<SessionEvent, { type: "command.started" | "command.output" | "command.completed" }>,
    current: () => boolean,
  ) {
    const { commandId, attemptId } = event;
    if (!attemptId || event.origin !== s.runtime || !(await this.assistantAttempt(tx, s, device, attemptId)))
      return false;
    const commands = this.commands.get(device) ?? new Map<string, LiveCommand>();
    const active = commands.get(commandId);
    if (event.type === "command.started") {
      if (active) return false;
      const [prior] = await tx
        .select({ seq: streamEvents.seq })
        .from(streamEvents)
        .where(
          and(
            eq(streamEvents.organizationId, s.organizationId),
            eq(streamEvents.streamId, wsTopic(s.id)),
            eq(streamEvents.type, EventTypes.workSessionEvent),
            sql`${streamEvents.payload}->'event'->>'type' = 'command.started'`,
            sql`${streamEvents.payload}->'event'->>'commandId' = ${commandId}`,
          ),
        )
        .limit(1);
      if (prior || !current()) return false;
      tenantOf(tx).afterCommit(async () => {
        // Discard abandoned entries on turnover. Never evict a different session's active command.
        for (const [key, old] of commands)
          if (old.sessionId === s.id && old.attemptId !== attemptId) commands.delete(key);
        if (!current() || commands.size >= 256) return;
        commands.set(commandId, { sessionId: s.id, attemptId, offsets: {}, bytes: 0, truncated: false });
        this.commands.set(device, commands);
      });
      return true;
    }
    if (!active || active.sessionId !== s.id || active.attemptId !== attemptId) return false;
    if (event.type === "command.completed") {
      tenantOf(tx).afterCommit(async () => {
        commands.delete(commandId);
      });
      return true;
    }
    const { type: _type, ...chunk } = event;
    const frame = WorkSessionTerminal.safeParse({ sessionId: s.id, ...chunk });
    const bytes = Buffer.byteLength(event.text);
    if (
      !frame.success ||
      active.truncated ||
      active.bytes + bytes > TERMINAL_COMMAND_BYTES ||
      (active.offsets[event.stream] ?? 0) !== event.offset
    )
      return false;
    tenantOf(tx).afterCommit(async () => {
      if (!current() || (device.expiresAt !== undefined && Date.now() >= device.expiresAt)) return;
      active.offsets[event.stream] = event.offset + bytes;
      active.bytes += bytes;
      active.truncated = event.truncated;
      await this.deps.realtime.publishEphemeral(
        wsTopic(s.id),
        EphemeralTypes.workSessionTerminal,
        frame.data,
      );
    });
    return false;
  }

  async onEvent(
    device: DeviceRef,
    frame: EventFrame,
    current?: () => boolean,
    grant?: CheckoutStart,
    requestReplay?: (request: AssistantResend) => void,
    replaying = false,
    deliveryId?: string,
  ): Promise<number | undefined> {
    if (!isVerifiedDeviceSocket(device)) return;
    const assistantSegments = !!requestReplay;
    const ev = frame.event;
    // 07.18 (PD-14, E12, T-07.18-10-04): only the API writes these (e.g. `account.switched`); a device's is dropped
    // before it reaches the session's stream. Logged with the session id and the type, never the event body.
    if (ev.type !== "assistant.segment" && serverOnlyEvents.has(ev.type)) {
      this.deps.log.warn(
        { workSessionId: frame.sessionId, type: ev.type },
        "dropped a server-only session event sent by a device",
      );
      return;
    }
    const assistant =
      ev.type === "assistant.segment" || ev.type === "assistant.message" || ev.type === "assistant.delta";
    if (assistant && !!ev.attemptId !== assistantSegments) return;
    if (ev.type === "assistant.delta" && !assistantSegments) {
      // Ephemeral: never persisted. The device link is per-device, so only this device's sessions reach here,
      // but check ownership cheaply before fan-out.
      const owned = await this.deps.db.withTenant(this.sys(device), async (tx) => {
        await assertCurrentDeviceAuthority(tx, device);
        const rows = await tx
          .select({ id: workSessions.id })
          .from(workSessions)
          .where(
            and(
              eq(workSessions.id, frame.sessionId),
              eq(workSessions.deviceId, device.deviceId),
              inArray(workSessions.status, ["running", "waiting_approval"]),
              isNull(workSessions.checkoutConflict),
              sql`(not ${workSessions.mcpBound} or ${workSessions.mcpGeneration} is not null)`,
            ),
          );
        return rows.length > 0 && !!(await publicOutput(tx, frame.sessionId, ev));
      });
      if (owned && (!current || current())) {
        await this.deps.realtime.publishEphemeral(wsTopic(frame.sessionId), "assistant.delta", {
          messageId: ev.messageId,
          text: ev.text,
        });
      }
      return;
    }
    return this.deps.db.withTenant(this.sys(device), async (tx) => {
      await assertCurrentDeviceAuthority(tx, device);
      const s = await this.lock(tx, frame.sessionId);
      if (current && !current()) return;
      // A blocked event can outlive its JWT even while its row lock is valid.
      if (device.expiresAt !== undefined && Date.now() >= device.expiresAt) return;
      if (!s || s.deviceId !== device.deviceId || s.organizationId !== device.organizationId) return;
      if (
        s.checkoutConflict ||
        (frame.localSeq !== undefined &&
          frame.localSeq <= s.lastLocalSeq &&
          !(assistant && assistantSegments))
      )
        return;
      const ev = await publicOutput(tx, s.id, frame.event);
      if (!ev) return;
      // A retained runtime is absent. Only its sequenced output, original
      // prompt transitions and terminal report can complete the parked turn.
      // This path never reattaches a writer or accepts fresh requests.
      const draining =
        replaying &&
        !!device.binding &&
        s.status === "host_offline" &&
        frame.localSeq !== undefined &&
        !s.folderPreparationId;
      if (replaying && !draining) return;
      if (
        draining &&
        ev.type !== "prompt.started" &&
        ev.type !== "prompt.completed" &&
        ev.type !== "assistant.segment" &&
        ev.type !== "assistant.message" &&
        ev.type !== "session.state"
      )
        return;
      if (
        ev.type !== "prompt.completed" &&
        (!ACTIVE_STATES.includes(s.status) ||
          (s.status === "host_offline" && !draining) ||
          (await pendingRetirement(tx, s)))
      )
        return;
      if (
        draining &&
        ev.type === "assistant.message" &&
        !assistantSegments &&
        !(await this.hasInFlight(tx, s.id))
      )
        return;
      if (ev.type === "session.started" && ev.runtime !== undefined && ev.runtime !== s.runtime) return;
      // State observations from a retained turn can close its local log.
      // Validate against the queue, but never announce an absent writer.
      const observed =
        draining &&
        ev.type === "session.state" &&
        (ev.status === "idle" || ev.status === "running" || ev.status === "waiting_approval");
      if (ev.type === "session.state" && !(await this.acceptDeviceState(tx, s, ev.status, observed))) return;
      // A late generation may close its turn, but can no longer append content or approvals.
      if (
        s.mcpBound &&
        !s.mcpGeneration &&
        ev.type !== "prompt.completed" &&
        ev.type !== "session.state" &&
        ev.type !== "session.started" &&
        ev.type !== "session.settings"
      )
        return;
      if (s.folderPreparationId) {
        if (!ACTIVE_STATES.includes(s.status)) return;
        if (!(await this.folderActive(tx, s))) {
          await this.finishFolder(tx, s, "authority");
          if (current && !current()) throw new Error("Device link replaced");
          return;
        }
        if (ev.type === "approval.requested" && ev.browser) return;
      }
      if (
        ev.type === "assistant.segment" ||
        ev.type === "assistant.delta" ||
        (ev.type === "assistant.message" && assistantSegments)
      )
        return current && requestReplay
          ? this.assistantEvent(tx, s, device, ev, frame.localSeq, current, requestReplay, draining)
          : undefined;
      if (ev.type === "command.started" || ev.type === "command.completed" || ev.type === "command.output") {
        if (!current || !(await this.commandEvent(tx, s, device, ev, current))) return;
      }
      if (ev.type === "approval.requested" && (await this.reconcileApprovals(tx, s)).pending) return;
      const target = ev.type === "approval.requested" ? await this.approvalTurn(tx, s) : null;
      if (
        ev.type === "approval.requested" &&
        (!ev.tool.trim() || !target || (device.binding?.generation ?? 0) !== target.deviceGeneration)
      )
        return;
      const issued =
        ev.type === "prompt.started" || ev.type === "prompt.completed" || ev.type === "prompt.steered"
          ? await this.acceptPromptEvent(tx, s, ev, deliveryId)
          : true;
      if (!issued) return;
      if (ev.type === "approval.resolved" && !(await this.acceptApprovalOutcome(tx, s, ev))) return;
      if (ev.type === "prompt.steered" && !(await this.joinSteer(tx, s, ev))) return;
      if (ev.type === "session.started" && (ev.checkout !== undefined || ev.startCommandId !== undefined)) {
        const observation = CheckoutAdmission.safeParse(ev.checkout);
        if (
          !observation.success ||
          frame.localSeq === undefined ||
          !current?.() ||
          grant?.version !== DEVICE_CHECKOUT_VERSION ||
          !ev.startCommandId ||
          ev.startCommandId !== grant.startCommandId ||
          (ev.runtime !== undefined && ev.runtime !== s.runtime) ||
          !(await this.checkoutStart(tx, s, device, ev.startCommandId)) ||
          !current()
        )
          return;
        if (!(await this.fullAccessReportAllowed(tx, s, ev.permissionMode))) {
          await this.failUnauthorizedMode(tx, device, s, ev.permissionMode!, "session.started");
          if (!current()) throw new Error("Device link replaced");
          return;
        }
        await tx
          .update(workSessions)
          .set({ checkoutAdmission: observation.data })
          .where(and(eq(workSessions.id, s.id), isNull(workSessions.checkoutAdmission)));
        const generation = ev.checkoutGeneration;
        if (generation)
          tenantOf(tx).afterCommit(() =>
            this.deps.hub.confirmSessionFiles(device, s.id, s.projectId, generation),
          );
        await this.deps.audit.record(tx, {
          action: "work_session.checkout_admitted",
          resourceType: "work_session",
          resourceId: s.id,
          actorKind: "device",
          actorId: device.deviceId,
          deviceId: device.deviceId,
          sessionId: s.id,
          userId: device.ownerUserId,
          metadata: { kind: observation.data.kind },
        });
      }
      // Only admitted events advance the cursor. An ignored report cannot hide a later legitimate event.
      if (frame.localSeq !== undefined) {
        await tx.update(workSessions).set({ lastLocalSeq: frame.localSeq }).where(eq(workSessions.id, s.id));
        s.lastLocalSeq = frame.localSeq;
      }
      // A launch ACK can reach us before its initial idle frame. Return that
      // frame's committed cursor without producing another transition.
      if (observed || (ev.type === "session.state" && ev.status === s.status)) return frame.localSeq;
      // ADR-0178: the runtime's own error for a refusal the platform answers itself (the session says what it waits for).
      if (ev.type === "session.error" && (await markedTurn(tx, s.id))) return frame.localSeq;
      // ADR-0200: what a refused start reports after its answer. Counted as read, so a later link does not repeat it.
      if (
        s.status === "provisioning" &&
        s.startWait?.at &&
        (ev.type === "session.error" || ev.type === "session.state")
      )
        return frame.localSeq;
      const event = normalizeEvent(
        ev.type === "prompt.started"
          ? await this.startedEvent(tx, s, ev)
          : ev.type === "prompt.completed"
            ? await this.completedEvent(tx, s, ev)
            : ev.type === "assistant.thinking"
              ? await this.thoughtEvent(tx, s, ev)
              : ev,
      );
      await this.deps.realtime.appendEvent(tx, wsTopic(s.id), EventTypes.workSessionEvent, {
        at: new Date().toISOString(),
        event: sharedSessionEvent(event, { bridged: s.connectorGeneration !== null }),
      });
      if (this.deps.storage && event.type === "assistant.message" && event.text.includes("OCW-Results/")) {
        await enqueueResults(tx, this.deps, s, event.text, this.promptFileCeiling());
      }
      await this.apply(tx, device, s, event, issued === true ? undefined : issued, target, ev);
      if (current && !current()) throw new Error("Device link replaced");
      return frame.localSeq;
    });
  }

  /** Only an issued turn can advance the cursor. A pool limit requeues its author
   * before the old turn ends, so accept that completion to release the account switch. */
  private async acceptPromptEvent(
    tx: Tx,
    s: SessionRow,
    ev: Extract<SessionEvent, { type: "prompt.started" | "prompt.completed" | "prompt.steered" }>,
    deliveryId = ev.promptId,
  ): Promise<boolean | ExecutionGrant> {
    if (!UUID_RE.test(ev.promptId)) return false;
    const [command] = await tx
      .select({
        status: deviceCommands.status,
        id: deviceCommands.id,
        payload: deviceCommands.payload,
        prompt: workPrompts,
      })
      .from(workPrompts)
      .innerJoin(
        deviceCommands,
        and(
          eq(deviceCommands.organizationId, workPrompts.organizationId),
          eq(deviceCommands.workSessionId, workPrompts.workSessionId),
          eq(deviceCommands.deviceId, s.deviceId),
          eq(deviceCommands.kind, "prompt"),
          sql`${deviceCommands.payload}->>'promptId'=${workPrompts.id}::text`,
        ),
      )
      .where(
        and(
          eq(workPrompts.id, ev.promptId),
          eq(workPrompts.workSessionId, s.id),
          eq(workPrompts.organizationId, s.organizationId),
          or(
            and(
              ev.type !== "prompt.completed"
                ? eq(workPrompts.status, "dispatched")
                : inArray(workPrompts.status, IN_FLIGHT),
              eq(workPrompts.dispatchedAt, deviceCommands.createdAt),
            ),
            ev.type === "prompt.completed"
              ? and(eq(workPrompts.status, "queued"), sql`${workPrompts.accountSwitches}>0`)
              : undefined,
          ),
        ),
      )
      .orderBy(desc(deviceCommands.createdAt))
      .limit(1)
      .for("share", { of: deviceCommands });
    if (!command || (command.status !== "sent" && command.status !== "acked")) return false;
    const p = command.prompt;
    // An earlier delivery of the same prompt says nothing about the one that runs now.
    if (p.status !== "queued" && deliveryId !== (command.payload.deliveryId ?? p.id)) return false;
    if (ev.type === "prompt.completed") return true;
    if (!p.steeredInto) return ev.type === "prompt.started" && command.payload.delivery !== "steer";
    // A prompt ID survives account replacement. The immutable issued command
    // binds this particular dispatch to the host, author, version and attempt.
    const proof = PromptAuthority.safeParse(command.payload.promptAuthority).data;
    const bound = PromptControlTarget.safeParse(command.payload.controlTarget).data;
    if (
      !proof?.controller ||
      proof.version !== p.version ||
      proof.into !== p.steeredInto ||
      proof.projectId !== s.projectId ||
      proof.sessionOwner !== s.createdBy ||
      proof.authorUserId !== p.authorUserId ||
      p.authorAgentId !== null ||
      proof.authorAgentId !== null ||
      command.payload.delivery !== "steer" ||
      bound?.promptId !== p.steeredInto ||
      bound.attemptId !== proof.grantId ||
      (ev.type === "prompt.steered" && ev.intoPromptId !== p.steeredInto)
    )
      return false;
    const [head] = await tx
      .select({ parent: workPrompts })
      .from(workPrompts)
      .innerJoin(
        devices,
        and(
          eq(devices.id, s.deviceId),
          eq(devices.organizationId, s.organizationId),
          eq(devices.ownerUserId, proof.deviceOwner),
          eq(devices.keyGeneration, proof.generation),
        ),
      )
      .where(
        and(
          eq(workPrompts.organizationId, s.organizationId),
          eq(workPrompts.workSessionId, s.id),
          eq(workPrompts.id, p.steeredInto),
          isNull(workPrompts.steeredInto),
        ),
      );
    const prior = head?.parent.executionGrant;
    if (
      !head ||
      !prior ||
      prior.id !== proof.grantId ||
      prior.ownerId !== s.createdBy ||
      !matchesIssuedAttempt(s, head.parent, prior) ||
      // The model proxy moves a proxied session to another account by itself (ADR-0178).
      (prior.authority !== "proxy" && proof.accountId !== s.poolAccountId)
    )
      return false;
    if (ev.type === "prompt.steered") return true;
    if (IN_FLIGHT.includes(head.parent.status)) return false;
    // The adapter reported an independent turn. Only now may this distinct
    // command reserve a usage attempt. Joined messages never reach this point.
    return bindExecution(tx, s, p, prior.authority === "proxy", {
      id: command.id,
      precision: prior.precision,
    });
  }

  /** With this device's session locked, serialize an outcome with the human decision and any prior report. */
  private async acceptApprovalOutcome(
    tx: Tx,
    s: SessionRow,
    ev: Extract<SessionEvent, { type: "approval.resolved" }>,
  ): Promise<boolean> {
    const [approval] = await tx
      .select()
      .from(workApprovals)
      .where(
        and(
          eq(workApprovals.organizationId, s.organizationId),
          eq(workApprovals.workSessionId, s.id),
          eq(workApprovals.id, ev.approvalId),
        ),
      )
      .for("update");
    if (!approval || (ev.promptId && ev.promptId.toLowerCase() !== approval.promptId)) return false;

    if (!sameApprovalTurn(approval, await this.approvalTurn(tx, s))) return false;
    if (s.folderPreparationId && !(await folderApprovalPrompt(tx, s, approval))) return false;
    // A device can safely close its pending callback. It cannot originate a positive outcome.
    if (approval.status === "pending") return ev.decision === "deny" || ev.decision === "expired";
    if (!approval.decisionCommandId || (ev.decision !== "once" && ev.decision !== "deny")) return false;
    const [issued] = await tx
      .select()
      .from(deviceCommands)
      .where(
        and(
          eq(deviceCommands.id, approval.decisionCommandId),
          eq(deviceCommands.organizationId, s.organizationId),
          eq(deviceCommands.deviceId, s.deviceId),
          eq(deviceCommands.workSessionId, s.id),
          eq(deviceCommands.kind, "approval.resolve"),
          inArray(deviceCommands.status, ["sent", "acked"]),
        ),
      );
    if (
      !issued ||
      issued.payload.approvalId !== approval.id ||
      issued.payload.decision !== ev.decision ||
      !(await this.approvalCommandAllowed(tx, s, issued))
    )
      return false;

    // A fresh sequence number is insufficient proof of a fresh outcome. Use the existing durable event as
    // the receipt under this same row lock, including for peers that omit localSeq.
    const [reported] = await tx
      .select({ seq: streamEvents.seq })
      .from(streamEvents)
      .where(
        and(
          eq(streamEvents.organizationId, s.organizationId),
          eq(streamEvents.streamId, wsTopic(s.id)),
          eq(streamEvents.type, EventTypes.workSessionEvent),
          sql`${streamEvents.payload}->'event'->>'type' = 'approval.resolved'`,
          sql`lower(${streamEvents.payload}->'event'->>'approvalId') = ${approval.id}`,
        ),
      )
      .limit(1);
    return !reported;
  }

  /**
   * 07.13.1.1.4 (D-03, ADR-0051): the device says the steered prompt `promptId` joined the running turn of
   * `intoPromptId`. Trusted only for a prompt of this session (LOCKED) the steer route moved into exactly that prompt
   * and still in flight: it then runs (keeping `steeredInto`) and the event goes on to the stream. Anything else is
   * dropped before the stream, logged with the session id and the type only. Answers whether the join stands.
   */
  private async joinSteer(
    tx: Tx,
    s: SessionRow,
    ev: Extract<SessionEvent, { type: "prompt.steered" }>,
  ): Promise<boolean> {
    if (UUID_RE.test(ev.promptId) && UUID_RE.test(ev.intoPromptId)) {
      const [p] = await tx
        .update(workPrompts)
        .set({ status: "running", executionMode: "steer" })
        .where(
          and(
            eq(workPrompts.id, ev.promptId),
            eq(workPrompts.workSessionId, s.id),
            eq(workPrompts.steeredInto, ev.intoPromptId),
            eq(workPrompts.status, "dispatched"),
          ),
        )
        .returning();
      if (p) {
        await recordPromptTransition(tx, this.deps.audit, p, s.deviceId, { action: "joined", device: true });
        await this.emitPrompt(tx, p);
        return true;
      }
    }
    this.deps.log.warn(
      { workSessionId: s.id, type: ev.type },
      "dropped a prompt.steered the API did not steer into that turn",
    );
    return false;
  }

  /**
   * 07.13.1.1.6 (D-02, ADR-0053): the `prompt.started` the stream stores, rebuilt from the API's own state: `fromSteer:
   * true` only when the prompt (of this session, LOCKED, not yet running) was steered (`steeredInto` set) and now
   * starts as its own turn, so every viewer, now or after a reload, reads "Ran as the next turn". The device's own
   * `fromSteer` never reaches the stream. Reads the same row the `prompt.started` case of `apply` reads; nothing else
   * changes there (its audit and `steeredInto: null` stay).
   */
  private async startedEvent(
    tx: Tx,
    s: SessionRow,
    ev: Extract<SessionEvent, { type: "prompt.started" }>,
  ): Promise<Extract<SessionEvent, { type: "prompt.started" }>> {
    let plain: typeof ev = { type: "prompt.started", promptId: ev.promptId };
    if (!UUID_RE.test(ev.promptId)) return plain;
    const [p] = await tx
      .select({ steeredInto: workPrompts.steeredInto, pause: workPrompts.pause })
      .from(workPrompts)
      .where(
        and(
          eq(workPrompts.id, ev.promptId),
          eq(workPrompts.workSessionId, s.id),
          inArray(workPrompts.status, ["dispatched", "queued"]),
        ),
      );
    if (p?.pause?.continues) plain = { ...plain, resumed: true };
    return p?.steeredInto ? { ...plain, fromSteer: true } : plain;
  }

  /**
   * 07.13.1.1.6 review WR-02 (D-02, ADR-0053): the `prompt.completed` the stream stores: `steerEnded: true` only when the
   * prompt (of this session, LOCKED) is still a steer on its way (`dispatched` with `steeredInto` set: it never joined,
   * which makes it `running`, nor started, which clears `steeredInto`), so the web never infers a failed steer from zero
   * usage. The device's own `steerEnded` never reaches the stream. Read before `apply` clears `steeredInto`.
   */
  private async completedEvent(
    tx: Tx,
    s: SessionRow,
    ev: Extract<SessionEvent, { type: "prompt.completed" }>,
  ): Promise<Extract<SessionEvent, { type: "prompt.completed" }>> {
    const { steerEnded: _device, paused: _paused, unsent: _unsent, ...plain } = ev;
    if (!UUID_RE.test(ev.promptId)) return plain;
    const [p] = await tx
      .select()
      .from(workPrompts)
      .where(
        and(
          eq(workPrompts.id, ev.promptId),
          eq(workPrompts.workSessionId, s.id),
          inArray(workPrompts.status, IN_FLIGHT),
        ),
      );
    if (!p) return plain;
    if (p.steeredInto) return p.status === "dispatched" ? { ...plain, steerEnded: true } : plain;
    // ADR-0207: a turn that goes on had begun before, whatever became of this delivery.
    if (ev.interrupted && p.status === "dispatched" && !p.pause?.continues) return { ...plain, unsent: true };
    // ADR-0178: the turn met a wall that takes no right away; it waits and goes on.
    const wall = await pauseFor(tx, s, p, ev, await this.stopping(tx, s, p.id));
    return wall?.kind === "paused" ? { ...plain, paused: wall.reason } : plain;
  }

  /**
   * 07.13.1.1.6 review IN-05 (D-03): the thought the stream stores names the device's `promptId` only when it is an
   * in-flight prompt of this session (LOCKED); anything else (another session's prompt, a non-UUID, the mappers'
   * "unknown") is stored as "unknown". The web places thoughts by position, never by this id.
   */
  private async thoughtEvent(
    tx: Tx,
    s: SessionRow,
    ev: Extract<SessionEvent, { type: "assistant.thinking" }>,
  ): Promise<Extract<SessionEvent, { type: "assistant.thinking" }>> {
    const unknown = { ...ev, promptId: "unknown" };
    if (!UUID_RE.test(ev.promptId)) return unknown;
    const [p] = await tx
      .select({ id: workPrompts.id })
      .from(workPrompts)
      .where(
        and(
          eq(workPrompts.id, ev.promptId),
          eq(workPrompts.workSessionId, s.id),
          inArray(workPrompts.status, IN_FLIGHT),
        ),
      );
    return p ? ev : unknown;
  }

  /** Whether the message `p` was on its way into a turn that has just been put back to wait (ADR-0178). */
  private async steerOfPaused(tx: Tx, s: SessionRow, p: PromptRow): Promise<boolean> {
    if (!p.steeredInto || p.status !== "dispatched") return false;
    const [head] = await tx
      .select({ id: workPrompts.id })
      .from(workPrompts)
      .where(
        and(
          eq(workPrompts.id, p.steeredInto),
          eq(workPrompts.workSessionId, s.id),
          eq(workPrompts.status, "queued"),
          isNotNull(workPrompts.pause),
        ),
      );
    return !!head;
  }

  private async apply(
    tx: Tx,
    device: DeviceRef,
    s: SessionRow,
    ev: SessionEvent,
    ownTurn: ExecutionGrant | undefined,
    target: ApprovalTurn | null,
    /** As the device sent it. */
    raw: SessionEvent,
  ): Promise<void> {
    switch (ev.type) {
      case "session.started": {
        if (!(await this.fullAccessReportAllowed(tx, s, ev.permissionMode))) {
          await this.failUnauthorizedMode(tx, device, s, ev.permissionMode!, "session.started");
          return;
        }
        if (ev.runtimeSessionId && ev.runtimeSessionId !== s.runtimeSessionId) {
          // ADR-0200: a runtime answers a resume with the same conversation, or with a new one when it never saved the
          // old. It says so before it gets a prompt: with a turn at work, it only opened one that nothing had run in again.
          if (s.runtimeSessionId && !(await this.hasInFlight(tx, s.id))) await this.inNewThread(tx, s);
          await tx
            .update(workSessions)
            .set({ runtimeSessionId: ev.runtimeSessionId })
            .where(eq(workSessions.id, s.id));
          s.runtimeSessionId = ev.runtimeSessionId;
        }
        // A (re)start reports the model and mode it really runs: seed or refresh the effective settings.
        if (ev.model !== undefined || ev.permissionMode !== undefined || s.effectiveSettings === null) {
          await this.storeEffective(tx, s, {
            ...(ev.model !== undefined ? { model: ev.model } : {}),
            ...(ev.permissionMode !== undefined ? { permissionMode: ev.permissionMode } : {}),
          });
        }
        return;
      }
      case "session.settings": {
        const { type: _type, ...reported } = ev;
        if (!(await this.fullAccessReportAllowed(tx, s, reported.permissionMode))) {
          await this.failUnauthorizedMode(tx, device, s, reported.permissionMode!, "session.settings");
          return;
        }
        // A late report of the running turn's bypass still drives the badge. It cannot confirm a pending downgrade.
        const settled = s.permissionMode === "fullAccess" || !isFullAccessReport(reported.permissionMode);
        await this.storeEffective(tx, s, reported, settled);
        return;
      }
      case "session.state":
        return this.applyDeviceState(tx, s, ev.status);
      case "prompt.started": {
        if (!UUID_RE.test(ev.promptId)) return;
        // 07.13.1.1.4 review IN-08: a steer that starts as its own turn is a turn (D-04): its mode is audited as
        // `work_prompt.dispatched`, like every turn the arbiter sends.
        const [before] = await tx
          .select({ steeredInto: workPrompts.steeredInto, status: workPrompts.status })
          .from(workPrompts)
          .where(
            and(
              eq(workPrompts.id, ev.promptId),
              eq(workPrompts.workSessionId, s.id),
              inArray(workPrompts.status, ["dispatched", "queued"]),
            ),
          );
        // 07.13.1.1.4 (D-03): a steered prompt that starts as its own turn (it could not join) is steered no more.
        const [p] = await tx
          .update(workPrompts)
          .set({
            status: "running",
            runNext: false,
            steeredInto: null,
            ...(ownTurn ? { executionGrant: ownTurn } : {}),
            executionMode: sql`case when ${workPrompts.requestedMode}='interrupt' then 'interrupt' else 'queue' end`,
          })
          .where(
            and(
              eq(workPrompts.id, ev.promptId),
              eq(workPrompts.workSessionId, s.id),
              inArray(workPrompts.status, ["dispatched", "queued"]),
            ),
          )
          .returning();
        if (p) {
          await recordPromptTransition(tx, this.deps.audit, p, s.deviceId, {
            action: "started",
            device: true,
          });
          if (before?.status === "queued") await publishQueue(tx, this, s, [p]);
          else await this.emitPrompt(tx, p);
        }
        if (p && before?.steeredInto && p.permissionMode) {
          await this.deps.audit.record(tx, {
            action: "work_prompt.dispatched",
            resourceType: "work_prompt",
            resourceId: p.id,
            ...turnActor(p.authorUserId, p.authorAgentId),
            deviceId: s.deviceId,
            sessionId: s.id,
            metadata: {
              ...transitionIdentity(p),
              requestedMode: s.permissionMode,
              effectiveMode: p.permissionMode,
              capped: p.permissionMode !== s.permissionMode,
              ...(p.permissionMode === "fullAccess" ? { fullAccess: true } : {}),
              steered: true,
            },
          });
        }
        if (s.status === "idle" || s.status === "provisioning") await this.setStatus(tx, s, "running");
        return;
      }
      case "prompt.completed": {
        if (!UUID_RE.test(ev.promptId)) return;
        const status = ev.interrupted ? "cancelled" : ev.isError ? "failed" : "completed";
        const own = and(
          eq(workPrompts.id, ev.promptId),
          eq(workPrompts.workSessionId, s.id),
          inArray(workPrompts.status, IN_FLIGHT),
        );
        const [ending] = await tx.select().from(workPrompts).where(own);
        const wall = ending?.pause?.reason;
        if (ending && ev.paused) {
          await reconcileLegacyUsage(tx, s, ending, ev.usage, this.deps.realtime);
          await pauseTurn(tx, this.deps, this, s, ending, ev.paused);
        } else if (ending && status === "failed" && (await this.steerOfPaused(tx, s, ending))) {
          // It never joined the turn that now waits, so it keeps its place behind it.
          await this.requeueUnjoinedSteers(tx, s);
        }
        const [p] = await tx
          .update(workPrompts)
          .set({
            status,
            completedAt: sql`now()`,
            steeredInto: STEERED_INTO_AT_END,
            ...(status === "failed" && ending?.status === "running" ? { pause: ranUntilEnd(ending) } : {}),
          })
          .where(own)
          .returning();
        if (p) {
          await recordPromptTransition(tx, this.deps.audit, p, s.deviceId, { action: status, device: true });
          await reconcileLegacyUsage(tx, s, p, ev.usage, this.deps.realtime);
          await recordCompletedFeedback(tx, this.deps.perms, s, p);
          await this.emitPrompt(tx, p);
          if (status === "completed" && !s.readOnly)
            await announceFollowUpdate(tx, this.deps, s.id, p.id, { event: "prompt_completed" });
        }
        if (p) await settleInterrupts(tx, this.deps.audit, s.id);
        if (
          !ACTIVE_STATES.includes(s.status) ||
          s.status === "host_offline" ||
          (await pendingRetirement(tx, s))
        )
          return;
        if (p) await this.reconcileApprovals(tx, s);
        // The runtime's error was held back for a turn that would go on; one that does not says why it stopped.
        await this.afterPromptEnded(
          tx,
          s,
          ev.paused
            ? null
            : p?.status === "failed" && wall && wall !== "restart"
              ? GAVE_UP_TEXT[wall]
              : // What a Stop or a dropped message said ends with the wait, or with the next turn that ran (ADR-0207).
                s.lastError === STOP_UNPROVEN_MESSAGE ||
                  (p?.status === "completed" &&
                    (s.lastError === MESSAGE_SKIPPED_MESSAGE || s.lastError === BACKGROUND_ENDED_MESSAGE))
                ? null
                : undefined,
        );
        if (s.folderPreparationId) return;
        // Refresh the Changes panel after every turn.
        await this.deps.hub.enqueue(tx, {
          deviceId: s.deviceId,
          workSessionId: s.id,
          kind: "diff.request",
          payload: { diffConnectionId: device.binding?.connectionId ?? null },
        });
        return;
      }
      case "approval.requested": {
        // 07.13 (PD-10, T-07.13-07-05): the browser part only when it parses (else dropped, never stored as text). It is
        // shown, never trusted: who may answer comes from the API's own state (`browserApproverRule`).
        const browser = browserRequestOf(ev.browser);
        const request: StoredApprovalRequest = {
          tool: ev.tool,
          summary: ev.summary,
          paths: ev.paths,
          ...(browser ? { browser } : {}),
          ...(raw.type === ev.type && raw.paths.length > ev.paths.length ? { pathsLeftOut: true } : {}),
        };
        if (!target) return;
        const [row] = await tx
          .insert(workApprovals)
          .values({
            id: ev.approvalId,
            ...target,
            tool: ev.tool,
            deadline: sql`clock_timestamp()+interval '10 minutes'`,
            organizationId: device.organizationId,
            workSessionId: s.id,
            request,
          })
          .onConflictDoNothing()
          .returning();
        if (!row) return;
        await this.deps.audit.record(tx, {
          action: "work_approval.requested",
          resourceType: "work_approval",
          resourceId: row.id,
          actorKind: "device",
          actorId: device.deviceId,
          deviceId: device.deviceId,
          sessionId: s.id,
          // 07.13: the origin (`scheme://host:port`) only, never a path or page content.
          metadata: s.folderPreparationId
            ? { privateFolder: true }
            : (await privateOutput(tx, s.id))?.matches(ev.tool + (browser?.origin ?? ""))
              ? { tool: "Tool" }
              : { tool: ev.tool, ...(browser ? { origin: browser.origin } : {}) },
        });
        if (!s.folderPreparationId) {
          const { live } = await reconcileAllowances(tx, this.deps, s);
          const match = live.find(({ approval }) => sameApprovalScope(approval, row));
          if (
            match &&
            (await workApprovalRecipients(tx, this.deps.perms, row.id, match.grant.grantedBy)).includes(
              match.grant.grantedBy,
            ) &&
            (await this.decideApproval(
              tx,
              s,
              row,
              match.grant.grantedBy,
              "once",
              undefined,
              match.approval.id,
            ))
          )
            return;
        }
        await this.emitApproval(tx, row);
        if (s.status !== "waiting_approval") await this.setStatus(tx, s, "waiting_approval");
        else await this.emitSession(tx, s.id);
        return;
      }
      case "approval.resolved": {
        // The device can close a pending request safely. It never writes an approval or edits a human decision.
        let row: ApprovalRow | undefined;
        if (ev.decision === "expired" || ev.decision === "deny") {
          [row] = await tx
            .update(workApprovals)
            .set({
              status: ev.decision === "expired" ? "expired" : "denied",
              decision: ev.decision,
              decidedAt: sql`now()`,
            })
            .where(
              and(
                eq(workApprovals.organizationId, s.organizationId),
                eq(workApprovals.id, ev.approvalId),
                eq(workApprovals.workSessionId, s.id),
                eq(workApprovals.status, "pending"),
              ),
            )
            .returning();
          if (row) await this.emitApproval(tx, row);
        }
        if (s.status === "waiting_approval" && !(await this.hasPendingApprovals(tx, s.id))) {
          await this.resumeTurnOrQueue(tx, s);
        } else if (row) {
          await this.emitSession(tx, s.id);
        }
        return;
      }
      case "session.error":
        await this.setStatus(tx, s, s.status, { lastError: ev.message.slice(0, 2000) });
        return;
      default:
        return;
    }
  }

  /** Merge reported values into `effective_settings` (D-07); `settled` clears the pending flag. */
  private async storeEffective(
    tx: Tx,
    s: SessionRow,
    reported: Partial<Omit<EffectiveSessionSettings, "at">>,
    settled = false,
  ): Promise<void> {
    const prev = EffectiveSessionSettings.safeParse(s.effectiveSettings);
    const base: Omit<EffectiveSessionSettings, "at"> = prev.success
      ? prev.data
      : {
          model: null,
          effort: null,
          contextWindow: null,
          fastMode: null,
          fastModeState: null,
          fastModeReason: null,
          permissionMode: null,
          serviceTier: null,
        };
    const merged: EffectiveSessionSettings = { ...base, at: new Date().toISOString() };
    for (const [k, v] of Object.entries(reported)) {
      if (v !== undefined) (merged as Record<string, unknown>)[k] = v;
    }
    const parsed = EffectiveSessionSettings.safeParse(merged);
    if (!parsed.success) return;
    await tx
      .update(workSessions)
      .set({
        effectiveSettings: parsed.data,
        // A returning agent repeats its settings: that is no activity (ADR-0210).
        ...(s.settingsPending ? { updatedAt: sql`now()` } : {}),
        ...(settled ? { settingsPending: false } : {}),
      })
      .where(eq(workSessions.id, s.id));
    s.effectiveSettings = parsed.data;
    if (settled) s.settingsPending = false;
    await this.emitSession(tx, s.id);
  }

  /** Evaluate the device edge while locked and before the timeline or cursor is advanced. */
  private async acceptDeviceState(
    tx: Tx,
    s: SessionRow,
    status: WorkSessionStatus,
    observationOnly: boolean,
  ) {
    if (
      !observationOnly &&
      status !== s.status &&
      !mayTransition(s.status, status, s.status === "host_offline" ? "retained" : "device")
    )
      return false;
    switch (status) {
      case "idle":
        return !(await this.hasInFlight(tx, s.id)) && !(await this.hasPendingApprovals(tx, s.id));
      case "running":
        return (await this.hasInFlight(tx, s.id)) && !(await this.hasPendingApprovals(tx, s.id));
      case "waiting_approval":
        return this.hasPendingApprovals(tx, s.id);
      case "completed":
      case "failed":
        return status !== s.status;
      default:
        return false;
    }
  }

  /**
   * ADR-0200: the LOCKED session's CLI ended by itself while its runtime lives (no memory left, a crash). The device
   * reported the turn's end just before, as an error; that turn waits and goes on in a new process. Answers whether the
   * session comes back.
   */
  private async returnFromDeadProcess(tx: Tx, s: SessionRow): Promise<boolean> {
    if (s.folderPreparationId || s.checkoutConflict || (await pendingRetirement(tx, s))) return false;
    const dead = await turnOfDeadProcess(tx, s);
    if (!dead) return false;
    const [other] = await tx
      .select({ id: workPrompts.id })
      .from(workPrompts)
      .where(and(eq(workPrompts.workSessionId, s.id), eq(workPrompts.status, "running")))
      .limit(1);
    if (other) return false;
    if ((await cutTurn(tx, this.deps, this, s, dead, await this.stopping(tx, s, dead.id))) !== null)
      return false;
    // The queue may already have sent the next prompt to the dead process. The device reports a turn's start before the
    // end of its process, so without one it never ran.
    await this.requeueUnstarted(tx, s);
    const unstarted = await tx
      .update(workPrompts)
      .set({ status: "queued", dispatchedAt: null, steeredInto: null })
      .where(and(eq(workPrompts.workSessionId, s.id), eq(workPrompts.status, "dispatched")))
      .returning();
    for (const p of unstarted)
      await recordPromptTransition(tx, this.deps.audit, p, s.deviceId, {
        action: "requeued",
        reason: "restart",
      });
    await publishQueue(tx, this, s, unstarted);
    await this.failInFlight(tx, s, "The session's process ended");
    await this.endAllowances(tx, s);
    // Also from `host_offline`: a report that was kept through a lost link is the last one, and no inventory follows it.
    await this.holdStart(tx, s, null);
    return true;
  }

  /** As on a new inventory: what was allowed "for this session" ended with the process that asked. */
  private async endAllowances(tx: Tx, s: SessionRow) {
    const { pending } = await this.reconcileApprovals(tx, s, true);
    if (pending) await this.confirmRetired(tx, s, pending, "ended");
  }

  /** The process that held the session's allowances is gone. The next one goes on in its conversation if it can. */
  private async confirmRetired(
    tx: Tx,
    s: SessionRow,
    pending: Parameters<typeof confirmRetirement>[3],
    source: Parameters<typeof confirmRetirement>[4],
  ) {
    await confirmRetirement(tx, this.deps, s, pending, source, await this.canResumeThread(tx, s));
  }

  private async applyDeviceState(tx: Tx, s: SessionRow, status: WorkSessionStatus): Promise<void> {
    if (status === "failed" && (await this.returnFromDeadProcess(tx, s))) return;
    if (status === "failed" || status === "completed") {
      await this.requeueUnjoinedSteers(tx, s);
      await this.failInFlight(tx, s, status === "failed" ? "The session failed" : "The session ended");
      await this.endAllowances(tx, s);
    }
    await this.setStatus(tx, s, status, {}, false, s.status === "host_offline" ? "retained" : "device");
    if (status === "idle") await this.tryDispatch(tx, s);
  }
}

/** Server-side defence in depth: only repo-relative paths are stored and fanned out. */
export function normalizeEvent(ev: SessionEvent): SessionEvent {
  if (ev.type === "session.started") {
    const {
      checkout: _checkout,
      startCommandId: _commandId,
      checkoutGeneration: _generation,
      ...visible
    } = ev;
    return visible;
  }
  if (ev.type === "approval.requested") {
    // 07.13 (T-07.13-07-05): a browser part that does not parse never reaches the stream or the table.
    const { browser: hint, ...rest } = ev;
    const browser = browserRequestOf(hint);
    return { ...rest, paths: onlyRelativePaths(ev.paths), ...(browser ? { browser } : {}) };
  }
  return ev;
}

/** A bot as a session or a prompt names it (name and handle), live bots only. */
type AgentNames = ReadonlyMap<string, { name: string; handle: string }>;

/**
 * The live bots among `ids`. A deleted bot (soft delete; a hard delete already cleared the column) is gone, so what
 * it proposed, wrote or started names no bot. One query, and none when no id is given.
 */
async function agentRefs(tx: Tx, ids: readonly string[]): Promise<AgentNames> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const found = await tx
    .select({ id: agents.id, name: agents.name, handle: agents.username })
    .from(agents)
    .where(and(inArray(agents.id, unique), isNull(agents.deletedAt)));
  return new Map(found.map((a) => [a.id, { name: a.name, handle: a.handle }]));
}

/**
 * Phase 07.5 (D-04, UI-SPEC Surface 3) and 07.16 (D-06): the bots that proposed or wrote these prompts, in one
 * lookup for both columns.
 */
function promptAgents(tx: Tx, rows: readonly PromptRow[]): Promise<AgentNames> {
  return agentRefs(
    tx,
    rows.flatMap((r) => [r.proposedByAgentId, r.authorAgentId].filter((id): id is string => id !== null)),
  );
}

function proposedByOf(r: PromptRow, names: AgentNames): WorkPrompt["proposedBy"] {
  const bot = r.proposedByAgentId ? names.get(r.proposedByAgentId) : undefined;
  return r.proposedByAgentId && bot !== undefined
    ? { agentId: r.proposedByAgentId, displayName: bot.name.slice(0, 200) }
    : null;
}

/** 07.16 (D-06): `agentId` as a stable reference with its name and handle; null when unset or deleted. */
function agentRefOf(agentId: string | null, names: AgentNames): WorkSessionAgentRef | null {
  const bot = agentId ? names.get(agentId) : undefined;
  return agentId && bot
    ? { agentId, displayName: bot.name.slice(0, 200), handle: bot.handle.slice(0, 64) }
    : null;
}

const SharedPrompt = WorkPrompt.omit({
  hostFileRefs: true,
  attachments: true,
  results: true,
  originSource: true,
  originDeviceId: true,
  clientKind: true,
  operationId: true,
});

/** Only the public prompt shape can enter live delivery or replay. Unknown legacy metadata stays out. */
export function sharedPrompt(payload: unknown) {
  const parsed = SharedPrompt.safeParse(payload);
  return parsed.success ? { ...parsed.data, originDeviceId: null } : {};
}

async function stillAttachable(tx: Tx, prompt: PromptRow, fileIds: string[]) {
  const allowed = await allowedPromptFiles(
    tx,
    { kind: "user", userId: prompt.authorUserId },
    "attach",
    prompt.workSessionId,
    fileIds,
  );
  return fileIds.every((id) => allowed.has(id));
}

export function toPrompt(
  r: PromptRow,
  authorName: string | null,
  attachments: Attachment[] = [],
  /** Phase 07.5: the bot whose Work Zone proposal created this prompt (`proposedByOf`); null for a person's prompt. */
  proposedBy: WorkPrompt["proposedBy"] = null,
  /** 07.16 (D-06): the bot that wrote this prompt (`agentRefOf`); the author stays its sponsor. */
  authorAgent: WorkSessionAgentRef | null = null,
  results?: Attachment[],
): WorkPrompt {
  return {
    id: r.id,
    workSessionId: r.workSessionId,
    authorUserId: r.authorUserId,
    authorName,
    originDeviceId: r.originDeviceId,
    originSource: r.originSource,
    clientKind: r.clientKind,
    operationId: r.operationId,
    executionDeviceId: r.executionDeviceId,
    requestedMode: r.requestedMode,
    executionMode: r.executionMode,
    version: r.version,
    priority: r.priority,
    runNext: r.runNext,
    ...(r.status === "queued" && r.pause?.continues ? { continues: true as const } : {}),
    body: r.body,
    status: r.status,
    position: r.position,
    createdAt: new Date(r.createdAt).toISOString(),
    dispatchedAt: iso(r.dispatchedAt),
    completedAt: iso(r.completedAt),
    attachments,
    ...(results?.length ? { results } : {}),
    proposedBy,
    authorAgent,
    // D-08: sent from a bot turn after outside content (or the first prompt of a proposal made after it).
    tainted: r.tainted,
    // 07.13.1.1.4 (D-01, D-03): the in-flight prompt this one was steered into (null for every other prompt).
    steeredInto: r.steeredInto,
    sourceSessionId: r.sourceSessionId,
  };
}

function diffTotals(files: DiffResultFrame["files"]): DiffStat {
  return {
    files: files.length,
    additions: files.reduce((n, f) => n + f.additions, 0),
    deletions: files.reduce((n, f) => n + f.deletions, 0),
  };
}

function unsafeDiffText(patch: string) {
  for (const line of patch.split("\n")) {
    // Git headers were validated by the wire schema, including /dev/null operands.
    if (/^(?:--- |\+\+\+ |Binary files )/.test(line)) continue;
    const body = line.replace(/^(?:[+ -]|@@+)/, "");
    if (/(^|[\s"'=:([>])(?:file:\/+|[A-Za-z]:[\\/]|\\\\(?=[^\\/\s])|\/(?![/*\s]))/i.test(body)) return true;
  }
  return false;
}

/**
 * The audience summary and team project of each session (UI-SPEC R1), one batched call of the SQL summary function
 * (Phase 07.9): never a person's name, only team names, counts and the project reference.
 */
async function visibilitySummaries(
  tx: Tx,
  ids: readonly string[],
): Promise<Map<string, { visibility: WorkSessionVisibilitySummary; teamProject: TeamProjectRef | null }>> {
  const res = await tx.execute(sql`
    select s.id::text as id, v.kind, v.active_count, v.differs_from_default, v.first_team_name,
           v.team_project_id::text as team_project_id, v.team_project_name
      from unnest(${uuidArray(ids)}) as s(id)
      cross join lateral app.work_session_visibility_summary(s.id) v`);
  const out = new Map<
    string,
    { visibility: WorkSessionVisibilitySummary; teamProject: TeamProjectRef | null }
  >();
  for (const r of res.rows as Array<{
    id: string;
    kind: SessionVisibilityKind;
    active_count: number;
    differs_from_default: boolean;
    first_team_name: string | null;
    team_project_id: string | null;
    team_project_name: string | null;
  }>) {
    out.set(r.id, {
      visibility: {
        kind: r.kind,
        activeCount: r.active_count,
        differsFromDefault: r.differs_from_default,
        firstTeamName: r.first_team_name,
      },
      teamProject:
        r.team_project_id && r.team_project_name
          ? { id: r.team_project_id, name: r.team_project_name }
          : null,
    });
  }
  return out;
}

export function toApproval(r: ApprovalRow, decidedByName: string | null, canDecide = false): WorkApproval {
  const browser = browserRequestOf((r.request as StoredApprovalRequest).browser);
  return {
    id: r.id,
    workSessionId: r.workSessionId,
    canDecide,
    request: canDecide
      ? {
          tool: r.request.tool,
          summary: r.request.summary,
          paths: onlyRelativePaths(r.request.paths ?? []),
          ...(browser ? { browser } : {}),
        }
      : { tool: "a tool", summary: "Waiting for an authorized participant.", paths: [] },
    status: r.status,
    decidedBy: r.decidedBy,
    decidedByName,
    decision: r.decision,
    comment: null,
    createdAt: new Date(r.createdAt).toISOString(),
    decidedAt: iso(r.decidedAt),
  };
}
