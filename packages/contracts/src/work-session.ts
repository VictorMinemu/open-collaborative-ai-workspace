import { z } from "zod";
import { SessionPoolAccountRef } from "./account-pool";
import { Attachment } from "./attachments";
import { ClientKind, Id, IsoDateTime } from "./common";
import { DeviceHostKind } from "./device";
import {
  CheckoutProjection,
  DIFF_FILE_LIMIT,
  DiffBranch,
  DiffFile,
  DiffPatch,
  matchingCheckoutProjection,
  SESSION_FILE_LOOKUP_LIMITS,
  SessionFileSelection,
  SessionFilesQueryFrame,
  WORK_PROMPT_MAX_HOST_FILE_REFS,
} from "./device-link";
import { FolderSessionStatus } from "./folder-snapshot";
import { WorkLearningInput } from "./learning-origin";
import { OcwMcpScope } from "./ocw-mcp";
import { Permission, WORK_SESSION_GRAINS, WorkSessionTemplate } from "./permissions";
import {
  ApprovalOutcome,
  ASSISTANT_SEGMENT_BYTES,
  CheckoutGeneration,
  PermissionMode,
  RuntimeId,
  SessionEvent,
  WorkPauseReason,
  WorkSessionStatus,
} from "./session-events";
import { ContextWindow, EffortLevel, PendingRuntime, WorkSessionSettings } from "./session-settings";
import { TitleSource, TypedSessionTitle } from "./session-title";
import { WorkBrowserApprovalRequest, WorkSessionBrowserState } from "./work-browser";
import { WorkLaunchConfirmation } from "./work-launch";
import {
  ProjectDefaultVisibility,
  SessionVisibilityKind,
  TeamProjectRef,
  WORK_PROJECT_LIMITS,
  WorkProjectPerson,
} from "./work-projects";
import { WORK_PROMPT_MAX_ATTACHMENTS } from "./work-prompt-files";

/** Working-tree change totals of a session (from the device's last `diff.result`). */
export const DiffStat = z.object({
  files: z.number().int().nonnegative(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
});
export type DiffStat = z.infer<typeof DiffStat>;

/**
 * How a list row summarises a session's audience (Phase 07.9, D-07, UI-SPEC R1). `activeCount` counts the active
 * selected entries: teams for `teams`, people other than the owner for `people`, 0 otherwise. `teams` or `people` with
 * `activeCount` 0 reads as the owner case (UI-SPEC §1.5). `firstTeamName` names the first active team (`teams` only).
 */
export const WorkSessionVisibilitySummary = z.object({
  kind: SessionVisibilityKind,
  activeCount: z.number().int().nonnegative(),
  /** The audience is not the default the session's project gives new sessions (the sidebar marker shows it). */
  differsFromDefault: z.boolean(),
  firstTeamName: z.string().max(WORK_PROJECT_LIMITS.nameMax).nullable(),
});
export type WorkSessionVisibilitySummary = z.infer<typeof WorkSessionVisibilitySummary>;

/**
 * How long a finished turn waits on its author as "Your turn" (Phase 07.10, UI-SPEC § 3). The API reads only turns
 * that ended within it (`attention.lastTurnEndedAt`, 07.10-07 LO-01); the sidebar drops a reason older than it.
 */
export const WORK_SESSION_TURN_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * What in one session waits on one viewer (Phase 07.10, PD-05, D-05; UI-SPEC R2, § 3 Needs you), decided by the API
 * for that viewer only and never sent to anyone else.
 */
export const WorkSessionAttention = z.object({
  /**
   * The session has a pending approval and the resolver lets this viewer decide it (`work_session.approve` on the
   * session: the creator, the device owner, an admin). A Tool-layer rule still decides when the approval is answered.
   */
  approval: z.boolean(),
  /**
   * When the session's last finished turn (its most recent prompt that was dispatched and then completed or failed)
   * ended, only when that turn ran this viewer's prompt; null otherwise. Queued and running prompts never count.
   */
  lastTurnEndedAt: IsoDateTime.nullable(),
});
export type WorkSessionAttention = z.infer<typeof WorkSessionAttention>;

/** 07.16 (D-06): a bot named on a session or a prompt, by stable id (principle 11). */
export const WorkSessionAgentRef = z.object({
  agentId: Id,
  displayName: z.string().max(200),
  handle: z.string().max(64),
});
export type WorkSessionAgentRef = z.infer<typeof WorkSessionAgentRef>;

const CheckoutAttemptId = z.string().regex(/^[a-f0-9]{64}$/);
/** Only the original requester can receive the opaque decision. No command or competing session id. */
export const WorkCheckoutConflict = z.strictObject({
  attemptId: CheckoutAttemptId,
  choices: z.union([
    z.tuple([z.literal("copy"), z.literal("retry"), z.literal("cancel")]),
    z.tuple([z.literal("retry"), z.literal("cancel")]),
  ]),
});
export type WorkCheckoutConflict = z.infer<typeof WorkCheckoutConflict>;
export const WorkCheckoutDecision = z.strictObject({
  attemptId: CheckoutAttemptId,
  choice: z.enum(["copy", "retry", "cancel"]),
});
export type WorkCheckoutDecision = z.infer<typeof WorkCheckoutDecision>;

/** ADR-0178: what a paused turn waits for: the accounts' usage, an account at all, or a new sign-in. */
export const WorkSessionWaiting = z.object({
  reason: WorkPauseReason,
  /** When the platform expects to go on (the first reset, or the next attempt); null = not known. */
  until: IsoDateTime.nullable(),
  /** The waiting prompt; cancelling it stops the wait. */
  promptId: Id,
});
export type WorkSessionWaiting = z.infer<typeof WorkSessionWaiting>;

/**
 * ADR-0200: a session on its way back after its process was lost. `continuing` = it starts, or its cut turn runs again;
 * `queued` = the computer takes back a few at a time and others go first; `retrying` = its start failed for a moment.
 * Kept out of `waiting`, whose closed list of reasons an open page of an older version could not read.
 */
export const WorkSessionResuming = z.object({
  state: z.enum(["continuing", "queued", "retrying"]),
  /** `retrying`: when the next try is due. */
  until: IsoDateTime.nullable(),
  /** `retrying`: why, as a sentence. */
  detail: z.string().max(300).nullable(),
  /** The prompt that was cut and goes on; null = nothing was running. */
  promptId: Id.nullable(),
});
export type WorkSessionResuming = z.infer<typeof WorkSessionResuming>;

export const WorkSession = z.object({
  /** Authorized POST creation and GET detail responses only. Never a list or shared event field. */
  checkoutConflict: WorkCheckoutConflict.optional(),
  scratch: z.object({ expiresAt: IsoDateTime, deviceName: z.string() }).nullable().optional(),
  runtimeThreadReset: z.boolean().optional(),
  folderStatus: FolderSessionStatus.optional(),
  id: Id,
  conversationId: Id,
  projectId: Id,
  projectName: z.string(),
  deviceId: Id,
  deviceName: z.string(),
  deviceOnline: z.boolean(),
  runtime: RuntimeId,
  model: z.string().nullable(),
  permissionMode: PermissionMode,
  worktree: z.boolean(),
  /** Git branch the session works on (reported by the device). */
  branch: z.string().nullable(),
  status: WorkSessionStatus,
  /** Server evidence is optional for replayed snapshots from before lifecycle tracking. */
  offlineSince: IsoDateTime.nullable().optional(),
  completedAt: IsoDateTime.nullable().optional(),
  title: z.string(),
  /** Typed (`user`, never replaced), the prompt's first line (`heuristic`) or generated (`auto`) (D-19). */
  titleSource: TitleSource,
  /**
   * The session's owner (07.13.1.1 D-02, D-11): its creator until an Assign to me on a server moves it (ADR-0047); a
   * bot-started session's owner is the bot's sponsor. The original creator stays in the `work_session.created` audit.
   */
  createdBy: Id,
  createdByName: z.string().nullable(),
  /** Prompts waiting in the shared queue. */
  queuedCount: z.number().int().nonnegative(),
  queueRevision: z.number().int().positive().optional(),
  /** ADR-0178: the session goes on by itself once this is over; null = nothing waits. */
  waiting: WorkSessionWaiting.nullable().optional(),
  /** ADR-0200: null = it is not coming back from a restart. Absent = an older API. */
  resuming: WorkSessionResuming.nullable().optional(),
  /** Approval requests nobody answered yet ("Needs attention"). */
  pendingApprovals: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
  /** Requested (authorized) settings, what the device reported, and whether a change is pending (D-07, D-14). */
  settings: WorkSessionSettings,
  /** Full access is requested or reported (persistent badge for every controller, D-04). */
  fullAccess: z.boolean(),
  /** When the in-flight turn was dispatched ("Working 5m"); null when nothing runs. */
  runningSince: IsoDateTime.nullable(),
  diffStat: DiffStat.nullable(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /**
   * 07.13.1.1.2 (D-01, D-02, ADR-0049): when a person or the session's agent marked the session settled (its work is
   * done); cleared by a new prompt and by Move back to active. Shared by every viewer like the title, so viewer-neutral
   * and on every surface (`ws:`, the list, the detail, `user:` frames). null = not settled; absent = an older API (read
   * as not settled). Never archives, never stops a turn.
   */
  settledAt: IsoDateTime.nullable().optional(),
  /** Who can see the session (Phase 07.9). Always sent by the API from 07.9; optional so replayed DTOs parse. */
  visibility: WorkSessionVisibilitySummary.optional(),
  /**
   * The team project the session's repository is linked to; null = a personal repository, or a project this viewer
   * may not see named (then `teamProjectHidden` is true) (Phase 07.9; per viewer from 07.10, PD-03, PD-04). Sent on
   * the viewer's own surfaces (the list, the detail, their `user:` frames); absent on the shared `ws:` stream, so
   * optional (replayed and `ws:` DTOs parse).
   */
  teamProject: TeamProjectRef.nullable().optional(),
  /**
   * Per viewer (Phase 07.10, PD-04; 07.9 D-14): present and true only when the session's repository is linked to a
   * team project this viewer may not see named (they cannot open it and did not create the session, e.g. the device
   * owner outside the project, D-11). `teamProject` is then null. Absent = false; absent on `ws:`.
   */
  teamProjectHidden: z.boolean().optional(),
  /**
   * What in the session waits on this viewer (Phase 07.10, PD-05; UI-SPEC R2). Per viewer: sent on the viewer's own
   * surfaces (the list, the detail, their `user:` frames); absent on the shared `ws:` stream, so optional.
   */
  attention: WorkSessionAttention.optional(),
  /**
   * 07.13.1.1 (WR-03): whether this viewer may rename the session (`work_session.configure` through the resolver, on a
   * session that is not archived), so a row menu offers Rename only where the PATCH would be allowed. A UI hint: the
   * API decides the PATCH again. Per viewer like `attention`: absent on `ws:` (absent = not offered).
   */
  canRename: z.boolean().optional(),
  /**
   * 07.13.1.1.2 (D-05): whether this viewer may archive the session (`work_session.archive` through the resolver, on a
   * session that is not archived), so a row menu offers Archive only where the archive route would be allowed. A UI
   * hint: the API decides the archive again. Per viewer like `canRename`: absent on `ws:` (absent = not offered).
   */
  canArchive: z.boolean().optional(),
  /** Session-wide actions for an assigned participant. Omitted on shared and unassigned snapshots.
   * These are UI hints only. Each operation checks the live permission again. */
  viewerCan: z.array(z.enum(WORK_SESSION_GRAINS)).max(Object.keys(WORK_SESSION_GRAINS).length).optional(),
  /**
   * 07.16 (D-06): the bot that started the session (its sponsor is `createdBy`). Viewer-neutral, so it may ride every
   * surface; null = started by a person; optional so older payloads parse.
   */
  startedByAgent: WorkSessionAgentRef.nullable().optional(),
  /**
   * 07.18 (D-11): the pool account the session runs on, label only (members never see a token). Null = the device's
   * own login; absent = an older API. Viewer-neutral, so it may ride every surface.
   */
  poolAccount: SessionPoolAccountRef.nullable().optional(),
  /**
   * 07.13 (D-19): whether the session's browser is available and a page is open. Viewer-neutral (no host, no member),
   * so it may ride every surface; absent = an older API.
   */
  browser: WorkSessionBrowserState.optional(),
  /**
   * 07.13.1.1.4 (D-02, D-08): the session's device announced steer for the session's runtime (`RuntimeInfo.steer`), so
   * a queued prompt may be steered while a turn runs. Viewer-neutral (no member, no host detail), so it rides every
   * surface; absent = an older API (no Steer). Whether this viewer may steer is `work_session.prompt`, the queue's rule.
   */
  steerable: z.boolean().optional(),
  /**
   * 07.13.1.1 (D-04, D-12, PD-14): how the session's device runs (`service` = a headless server, the only host where
   * Assign to me is offered). Viewer-neutral, so it may ride every surface; null = the device never reported it;
   * absent = an older API.
   */
  deviceHostKind: DeviceHostKind.nullable().optional(),
  /** ADR-0158: the agent waiting for the running turn to end; null = none; absent = an older API. */
  pendingRuntime: PendingRuntime.nullable().optional(),
  /**
   * ADR-0158: the session whose agent started this one, by id only (a viewer who cannot read the parent sees no name);
   * null = a person or a bot started it; absent = an older API.
   */
  parentSessionId: Id.nullable().optional(),
  /** ADR-0186: it only looked at its project, and takes no more messages; absent = an older API. */
  readOnly: z.boolean().optional(),
});
export type WorkSession = z.infer<typeof WorkSession>;

/** A draft is a private request. Device events and activated session views still use WorkSessionStatus. */
export const WorkSessionLifecycle = z.union([z.literal("draft"), WorkSessionStatus]);
export type WorkSessionLifecycle = z.infer<typeof WorkSessionLifecycle>;

const AdmissionRevision = z.number().int().positive().max(2147483647);
export const WorkSessionDraft = z.strictObject({
  requestId: Id,
  sessionId: Id,
  state: z.enum([
    "pending",
    "accepted",
    "promoting",
    "activated",
    "rejected",
    "withdrawn",
    "expired",
    "failed",
  ]),
  revision: AdmissionRevision,
  expiresAt: IsoDateTime,
});
export type WorkSessionDraft = z.infer<typeof WorkSessionDraft>;
export const CreateWorkSessionResult = z.union([WorkSessionDraft, WorkSession]);
export type CreateWorkSessionResult = z.infer<typeof CreateWorkSessionResult>;

/** The reserved ID alone is never evidence that a session is available to open. */
export const WorkAdmissionStatus = WorkSessionDraft.extend({ activeSessionId: Id.optional() }).refine(
  (value) =>
    value.activeSessionId === undefined ||
    (value.state === "activated" && value.activeSessionId === value.sessionId),
);
export type WorkAdmissionStatus = z.infer<typeof WorkAdmissionStatus>;

/** A reviewed start on the owner's device has no admission or reserved draft to expose. */
export const WorkLaunchStatus = z.union([
  WorkAdmissionStatus,
  z.strictObject({
    operationId: Id.toLowerCase(),
    state: z.literal("activated"),
    activeSessionId: Id,
  }),
]);
export type WorkLaunchStatus = z.infer<typeof WorkLaunchStatus>;

export const WorkAdmissionReview = z.strictObject({
  requestId: Id,
  requesterId: Id,
  deviceId: Id,
  projectId: Id,
  runtime: RuntimeId,
  permissionMode: PermissionMode,
  revision: AdmissionRevision,
  expiresAt: IsoDateTime,
});
export type WorkAdmissionReview = z.infer<typeof WorkAdmissionReview>;
export const WorkAdmissionList = z.strictObject({ requests: z.array(WorkAdmissionReview).max(100) });
export const WithdrawWorkAdmission = z.strictObject({ expectedRevision: AdmissionRevision });
export const DecideWorkAdmission = WithdrawWorkAdmission.extend({ decision: z.enum(["accept", "reject"]) });

/** A team authorization still names one repository on this device. */
export const WorkHostScope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("project"), projectId: Id }),
  z.strictObject({ kind: z.literal("team"), projectId: Id, teamId: Id }),
]);
export type WorkHostScope = z.infer<typeof WorkHostScope>;

const HostPermission = z.strictObject({
  keyGeneration: AdmissionRevision,
  scope: WorkHostScope,
  runtime: RuntimeId,
  maxMode: PermissionMode,
});
export const WorkHostGrant = HostPermission.extend({
  id: Id,
  deviceId: Id,
  revision: AdmissionRevision,
});
export type WorkHostGrant = z.infer<typeof WorkHostGrant>;
export const WorkHostGrantList = z.strictObject({
  keyGeneration: AdmissionRevision,
  grants: z.array(WorkHostGrant),
});
export type WorkHostGrantList = z.infer<typeof WorkHostGrantList>;

/** Replacing authority retires one exact grant. A stale edit cannot target a later grant. */
export const IssueWorkHostGrant = z.union([
  HostPermission.extend({ expectedRevision: z.literal(0) }),
  HostPermission.extend({ grantId: Id, expectedRevision: AdmissionRevision }),
]);
export type IssueWorkHostGrant = z.infer<typeof IssueWorkHostGrant>;
export const RevokeWorkHostGrant = z.strictObject({
  keyGeneration: AdmissionRevision,
  expectedRevision: AdmissionRevision,
});
export type RevokeWorkHostGrant = z.infer<typeof RevokeWorkHostGrant>;

export const WorkSessionList = z.object({ sessions: z.array(WorkSession) });
export type WorkSessionList = z.infer<typeof WorkSessionList>;

/** Zero witnesses an unassigned participant. Every replacement names the revision the manager saw. */
export const UpdateWorkSessionParticipantRequest = z.strictObject({
  template: WorkSessionTemplate,
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
});
export type UpdateWorkSessionParticipantRequest = z.infer<typeof UpdateWorkSessionParticipantRequest>;

export const WorkSessionParticipant = z.strictObject({
  sessionId: Id,
  userId: Id,
  template: WorkSessionTemplate,
  revision: z.number().int().positive(),
});
export type WorkSessionParticipant = z.infer<typeof WorkSessionParticipant>;

/** A non-empty list of distinct ids, at most `max`. */
const distinctIds = (max: number) =>
  z
    .array(Id)
    .min(1)
    .max(max)
    .refine((ids) => new Set(ids).size === ids.length, { message: "must not repeat an id" });

/**
 * A session audience as a request sets it (Phase 07.9, D-04): exactly the entries its kind needs, nothing else
 * (strict objects: a request whose kind and entries disagree is refused). The owner is implied in every kind and never
 * listed. Entries outside the project's access are refused by the API (`audience_outside_project`).
 */
export const SessionAudienceInput = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("owner") }),
  z.strictObject({ kind: z.literal("project") }),
  z.strictObject({ kind: z.literal("teams"), teamIds: distinctIds(WORK_PROJECT_LIMITS.teamIdsMax) }),
  z.strictObject({ kind: z.literal("people"), userIds: distinctIds(WORK_PROJECT_LIMITS.userIdsMax) }),
]);
export type SessionAudienceInput = z.infer<typeof SessionAudienceInput>;

export const SCRATCH_REFUSAL_CODES = [
  "scratch_disabled",
  "scratch_cap",
  "session_busy",
  "scratch_unsupported",
] as const;
export const ScratchConvertRequest = z.strictObject({
  name: z.string().trim().min(1).max(WORK_PROJECT_LIMITS.nameMax),
  teamUnitId: Id,
  git: z.boolean(),
});
export type ScratchConvertRequest = z.infer<typeof ScratchConvertRequest>;
// Preserve old clients' unrelated fields. Identity belongs to the authenticated
// session and its one-use confirmation, never to a renderer-provided device ID.
const serverPromptFields = {
  originDeviceId: z.never().optional(),
  originSource: z.never().optional(),
  clientKind: z.never().optional(),
  authorUserId: z.never().optional(),
  authorAgentId: z.never().optional(),
  proposedByAgentId: z.never().optional(),
  executionDeviceId: z.never().optional(),
  executionMode: z.never().optional(),
};
const StartWithProject = z.object({
  origin: z.never().optional(),
  ...serverPromptFields,
  /** Opaque client operation for recovering a private admission after a lost response. */
  operationId: Id.optional(),
  scratch: z.never().optional(),
  hostFileRefs: z.never().optional(),
  projectId: Id,
  /** Optional cross-check: the project's device. */
  deviceId: Id.optional(),
  runtime: RuntimeId.default("claude-code"),
  title: z.string().trim().min(1).max(200).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  /**
   * Absent = the person did not pick one: the start lowers `default` to the highest mode they may use on the device
   * (e.g. `plan` under a capped grant). A picked mode is never lowered; it is refused with its reason (WINDOWS #205).
   */
  permissionMode: PermissionMode.optional(),
  /**
   * Phase 07.13.1.1.3 (D-03, D-04; ADR-0050): false = the New session dialog lowered the person's preferred mode on its
   * own and they did not pick one, so this start is not recorded as their last used mode; absent or true = an explicit
   * `permissionMode` is recorded. It never changes how the mode is decided.
   */
  rememberMode: z.boolean().optional(),
  effort: EffortLevel.optional(),
  fastMode: z.boolean().optional(),
  contextWindow: ContextWindow.optional(),
  /** Work in a dedicated git worktree on the device. */
  worktree: z.boolean().default(false),
  /** Optional first prompt queued immediately. */
  prompt: z.string().trim().min(1).max(50_000).optional(),
  /**
   * Phase 07.9 (D-03, D-04): who can see the new session. Absent = the project's default (`project` when its switch
   * is on, `owner` when off; a personal repository: `project`). Validated against project access by the API.
   */
  visibility: SessionAudienceInput.optional(),
});
// Deliberately omit both projectId and scratch. An older server that strips
// unknown fields must reject the confirmation instead of starting an ordinary
// session. All destination and prompt fields come from the protected review.
export const StartFromReview = z
  .strictObject({
    operationId: Id.toLowerCase(),
    origin: z.lazy(() => WorkLaunchConfirmation),
    projectId: z.never().optional(),
    deviceId: z.never().optional(),
    runtime: z.never().optional(),
    scratch: z.never().optional(),
    title: z.never().optional(),
    model: z.never().optional(),
    permissionMode: z.never().optional(),
    rememberMode: z.never().optional(),
    effort: z.never().optional(),
    fastMode: z.never().optional(),
    contextWindow: z.never().optional(),
    worktree: z.never().optional(),
    prompt: z.never().optional(),
    visibility: z.never().optional(),
  })
  .refine((v) => v.operationId === v.origin.operationId);
export type StartFromReview = z.infer<typeof StartFromReview>;

// Keep unknown-field compatibility for old clients but never silently downgrade an ambiguous request.
export const CreateWorkSessionRequest = z.union([
  StartWithProject,
  StartWithProject.extend({
    projectId: z.never().optional(),
    deviceId: z.never().optional(),
    scratch: z.strictObject({ deviceId: Id }),
    worktree: z.literal(false).default(false),
    visibility: z.strictObject({ kind: z.literal("owner") }).optional(),
  }),
  StartFromReview,
]);
export type CreateWorkSessionRequest = z.input<typeof CreateWorkSessionRequest>;

export const PromptStatus = z.enum(["queued", "dispatched", "running", "completed", "failed", "cancelled"]);
export type PromptStatus = z.infer<typeof PromptStatus>;

/** Delivery is independent of the runtime's permission mode. Legacy facts may be unknown. */
export const WorkPromptMode = z.enum(["queue", "steer", "interrupt"]);
export type WorkPromptMode = z.infer<typeof WorkPromptMode>;
export const WorkPromptOrigin = z.enum([
  "unknown",
  "web",
  "mobile",
  "unpaired",
  "verified_device",
  "agent",
  "system",
]);
export type WorkPromptOrigin = z.infer<typeof WorkPromptOrigin>;
export const WorkPrompt = z.object({
  /** Fresh, author-only queue detail. Display only, never a selection handle. */
  hostFileRefs: z
    .strictObject({
      checkoutGeneration: CheckoutGeneration,
      files: z
        .array(SessionFileSelection.omit({ identity: true }))
        .min(1)
        .max(WORK_PROMPT_MAX_HOST_FILE_REFS),
    })
    .optional(),
  id: Id,
  workSessionId: Id,
  authorUserId: Id,
  authorName: z.string().nullable(),
  originDeviceId: Id.nullable(),
  // Private fields are absent from the shared stream and from older events.
  originSource: WorkPromptOrigin.optional(),
  clientKind: ClientKind.nullable().optional(),
  operationId: Id.nullable().optional(),
  /** Present only on an authorized detail read of a running standalone prompt. */
  attemptId: Id.optional(),
  executionDeviceId: Id.nullable().optional(),
  requestedMode: WorkPromptMode.nullable().optional(),
  executionMode: WorkPromptMode.nullable().optional(),
  version: z.number().int().positive().optional(),
  /** Shared revision on the prompt.updated frames of one waiting-set change. */
  queueRevision: z.number().int().positive().optional(),
  priority: z.enum(["low", "normal", "high"]).optional(),
  runNext: z.boolean().optional(),
  /** ADR-0178: a waiting prompt whose turn already began: it goes on ahead of the queue, in the turn shown. */
  continues: z.literal(true).optional(),
  body: z.string(),
  status: PromptStatus,
  position: z.number().int(),
  createdAt: IsoDateTime,
  dispatchedAt: IsoDateTime.nullable(),
  completedAt: IsoDateTime.nullable(),
  /**
   * Phase 06.1: the images sent with the prompt (previews re-check the session's read access). Defaults to `[]`
   * so `prompt.updated` events persisted before 06.1 still parse.
   */
  attachments: z.array(Attachment).default([]),
  /** Files returned by the runtime. Never replayed as inputs. */
  results: z.array(Attachment).optional(),
  /**
   * Phase 07.5 (D-03): the bot whose proposal this first prompt came from ("Ana · proposed by @Scout"); the author is
   * still the person who clicked Start. Defaults to null so older `prompt.updated` payloads parse.
   */
  proposedBy: z
    .object({ agentId: Id, displayName: z.string().max(200) })
    .nullable()
    .default(null),
  /**
   * 07.16 (D-06): the bot that wrote this prompt; the author (`authorUserId`) stays the bot's sponsor. null = a person
   * wrote it; optional so stored `prompt.updated` payloads parse.
   */
  authorAgent: WorkSessionAgentRef.nullable().optional(),
  /**
   * 07.16 (D-08): sent from a bot turn that read outside content (MCP results, attachments, webhooks, mail, web
   * pages); shown to people. Absent = false.
   */
  tainted: z.boolean().optional(),
  /**
   * 07.13.1.1.4 (D-01, D-03, ADR-0051): the in-flight prompt this one was steered into. Set with `dispatched` by the
   * steer route (the queue shows "Steering…") and kept once the device confirms it joined (`prompt.steered`, then
   * `running`); null when it runs or ran as its own turn (a steer that could not join, or a prompt put back in the
   * queue); absent = an older API (read as null).
   */
  steeredInto: Id.nullable().optional(),
  /**
   * ADR-0158: the session whose agent wrote this text (the task a parent gave, or the result a child sent back); the
   * author stays the person it acts for. null = not from another session; absent = an older API.
   */
  sourceSessionId: Id.nullable().optional(),
});
export type WorkPrompt = z.infer<typeof WorkPrompt>;

/** `POST /api/v1/work-sessions/:id/commands`: a `/` command typed in the composer (P-10). */
export const SessionCommandRequest = z.object({
  text: z.string().trim().min(2).max(2000),
  hostFileRefs: z.never().optional(),
});
export type SessionCommandRequest = z.infer<typeof SessionCommandRequest>;

export const SessionCommandResult = z.object({
  kind: z.enum(["settings", "prompt", "refused"]),
  command: z.string().max(64),
  notice: z.string().max(500),
  session: WorkSession.optional(),
  prompt: WorkPrompt.optional(),
});
export type SessionCommandResult = z.infer<typeof SessionCommandResult>;

const selectionHandle = z
  .string()
  .min(64)
  .max(6144)
  .regex(/^[A-Za-z0-9_-]+$/);

/** The caller selects handles from a single authorized lookup generation. */
export const WorkPromptFileSelection = z.strictObject({
  checkoutGeneration: CheckoutGeneration,
  handles: z
    .array(selectionHandle)
    .min(1)
    .max(WORK_PROMPT_MAX_HOST_FILE_REFS)
    .refine((handles) => new Set(handles).size === handles.length),
});
export type WorkPromptFileSelection = z.infer<typeof WorkPromptFileSelection>;

export const CreatePromptRequest = z
  .strictObject({
    ...serverPromptFields,
    deviceId: z.never().optional(),
    operationId: Id.optional(),
    /** Explicit queue intent requires QUEUE even when a turn could start immediately. */
    requestedMode: WorkPromptMode.optional(),
    expectedActivePromptId: Id.optional(),
    expectedAttemptId: Id.optional(),
    expectedQueueRevision: z.number().int().positive().optional(),
    learningInput: WorkLearningInput.optional(),
    /** Required even with images (P-06): titles, slash detection, the queue and the audit key off the text. */
    body: z.string().trim().min(1).max(50_000),
    /**
     * Phase 06.1 (D-02): files the sender uploaded into the session's conversation through the attachment routes, in
     * the order they go to the runtime. ADR-0045: any type; images the model reads go inline (at most
     * `WORK_PROMPT_MAX_IMAGES`), every other file is copied into the working tree before the turn.
     */
    attachmentIds: z.array(Id).max(WORK_PROMPT_MAX_ATTACHMENTS).optional(),
    hostFileRefs: WorkPromptFileSelection.optional(),
  })
  .refine((p) => {
    if (
      p.hostFileRefs &&
      (!p.operationId || p.body.startsWith("/") || (p.requestedMode && p.requestedMode !== "queue"))
    )
      return false;
    const target = [p.expectedActivePromptId, p.expectedAttemptId, p.expectedQueueRevision];
    if (!p.requestedMode || p.requestedMode === "queue") return target.every((value) => value === undefined);
    return !!p.operationId && target.every((value) => value !== undefined) && !p.attachmentIds?.length;
  }, "A control needs a complete current target, one operation and no attachments.");
export type CreatePromptRequest = z.infer<typeof CreatePromptRequest>;

/** A retry presents the exact original pair of versions and operation key.
 * Older callers may omit the envelope until the coordinated caller switch. */
export const CancelPromptRequest = z.strictObject({
  operationId: Id,
  expectedVersion: z.number().int().positive(),
  expectedQueueRevision: z.number().int().positive(),
});
export const UpdatePromptRequest = z
  .strictObject({
    ...CancelPromptRequest.partial().shape,
    body: z.string().trim().min(1).max(50_000).optional(),
    index: z.number().int().nonnegative().optional(),
    priority: WorkPrompt.shape.priority,
    runNext: WorkPrompt.shape.runNext,
    status: z.literal("cancelled").optional(),
  })
  .refine(
    ({ operationId, expectedVersion, expectedQueueRevision, body, index, status, priority, runNext }) => {
      const envelope = [operationId, expectedVersion, expectedQueueRevision].filter(
        (v) => v !== undefined,
      ).length;
      return (
        ((envelope === 0 && priority === undefined && runNext === undefined) || envelope === 3) &&
        [body, index, status, priority, runNext].filter((v) => v !== undefined).length === 1
      );
    },
    "Use one action and supply the operation ID and both versions together.",
  );
export type UpdatePromptRequest = z.infer<typeof UpdatePromptRequest>;

export const ApprovalStatus = z.enum(["pending", "approved", "denied", "expired"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;

export const WorkApproval = z.object({
  /** Only a viewer's current detail read can grant the decision affordance. */
  canDecide: z.boolean().optional(),
  id: Id,
  workSessionId: Id,
  request: z.object({
    tool: z.string(),
    summary: z.string(),
    paths: z.array(z.string()),
    /** 07.13 (PD-10): a browser approval's kind, origin and tool. Absent on every other approval and on older rows. */
    browser: WorkBrowserApprovalRequest.optional(),
  }),
  status: ApprovalStatus,
  decidedBy: Id.nullable(),
  decidedByName: z.string().nullable(),
  decision: ApprovalOutcome.nullable(),
  comment: z.string().nullable(),
  createdAt: IsoDateTime,
  decidedAt: IsoDateTime.nullable(),
});
export type WorkApproval = z.infer<typeof WorkApproval>;

export const ResolveApprovalRequest = z.strictObject({
  decision: z.enum(["once", "session", "deny"]),
  comment: z.string().trim().max(2000).optional(),
});
export type ResolveApprovalRequest = z.infer<typeof ResolveApprovalRequest>;

/** A persisted session event (stream `ws:<id>`, type `work_session.event`). */
export const WorkSessionEventRecord = z.object({
  seq: z.number().int().positive(),
  at: IsoDateTime,
  event: SessionEvent,
});
export type WorkSessionEventRecord = z.infer<typeof WorkSessionEventRecord>;

/** `left_project`: the caller created the session and left its project since (D-12); null = nothing special. */
export const WorkSessionViewerState = z.enum(["left_project"]);
export type WorkSessionViewerState = z.infer<typeof WorkSessionViewerState>;

/**
 * 07.16 (D-13, PD-19): the conversation a bot-started session came from. A thread is a `channel` with `threadRootId`.
 */
export const WorkSessionOrigin = z.object({
  conversationId: Id,
  kind: z.enum(["channel", "dm", "group", "ai_chat"]),
  name: z.string().max(200),
  threadRootId: Id.nullable(),
  messageId: Id,
});
export type WorkSessionOrigin = z.infer<typeof WorkSessionOrigin>;

// ---------------------------------------------------------------- owner transfer (Phase 07.13.1.1, ADR-0047)

/**
 * Why Assign to me is refused (07.13.1.1 D-04, D-05, D-12, PD-02), in the order the API checks them: the device is not
 * a server (`devices.host_kind` is not exactly `service`), a bot started the session (07.16 sponsor model), the
 * session is archived, the device was revoked, the caller may not use the device, the caller may not prompt the
 * session, or the caller already owns it.
 */
export const AssignRefusal = z.enum([
  "not_on_server",
  "bot_session",
  "archived",
  "device_revoked",
  "device_not_shared",
  "not_allowed",
  "already_owner",
]);
export type AssignRefusal = z.infer<typeof AssignRefusal>;

/** The one fixed sentence the web shows for each refusal (never a server-built string). */
export const ASSIGN_REFUSAL_TEXT: Readonly<Record<AssignRefusal, string>> = {
  not_on_server: "Only sessions on a server can be assigned.",
  bot_session: "A bot started this session; it stays with the bot's sponsor.",
  archived: "Archived sessions can't be assigned.",
  device_revoked: "This server's access was revoked.",
  device_not_shared: "You can't use this server.",
  not_allowed: "You can't take over this session.",
  already_owner: "This session is already yours.",
};

/** Whether this viewer may Assign the session to themselves, and the first reason why not (PD-14). */
export const WorkSessionAssign = z.object({
  allowed: z.boolean(),
  reason: AssignRefusal.nullable(),
});
export type WorkSessionAssign = z.infer<typeof WorkSessionAssign>;

/**
 * What the Assign to me confirm dialog says (D-13, D-15): the previous owner loses access unless the audience still
 * lists them; `othersLosingAccess` counts everyone else who loses it; `cancelledPrompts` counts the queued prompts of
 * people who lose access (cancelled in the transfer); `turnRunning` = a turn is in flight (it finishes, never cut).
 */
export const AssignPreview = WorkSessionAssign.extend({
  previousOwnerLosesAccess: z.boolean(),
  othersLosingAccess: z.number().int().nonnegative(),
  cancelledPrompts: z.number().int().nonnegative(),
  turnRunning: z.boolean(),
});
export type AssignPreview = z.infer<typeof AssignPreview>;

/**
 * The answer to `POST /api/v1/work-sessions/:id/assign` (PD-02): the session as its new owner sees it, how many
 * people lost access, how many queued prompts were cancelled, and whether the session's settings were lowered to what
 * the new owner may use on the device.
 */
export const AssignWorkSessionResult = z.object({
  session: WorkSession,
  removedCount: z.number().int().nonnegative(),
  cancelledPrompts: z.number().int().nonnegative(),
  settingsDowngraded: z.boolean(),
});
export type AssignWorkSessionResult = z.infer<typeof AssignWorkSessionResult>;

/**
 * `PATCH /api/v1/work-sessions/:id` (07.13.1.1 D-06, D-14, PD-07): a person renames the session. The title becomes
 * `titleSource = 'user'` and is never replaced automatically. Strict: nothing else changes through this route.
 */
export const UpdateWorkSessionRequest = z.strictObject({ title: TypedSessionTitle });
export type UpdateWorkSessionRequest = z.infer<typeof UpdateWorkSessionRequest>;

/** Only returned in the authenticated detail response. Never include on a shared snapshot. */
export const WorkspaceMcpStatus = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("available"),
    operations: z
      .array(OcwMcpScope)
      .min(1)
      .max(OcwMcpScope.options.length)
      .refine((ops) => new Set(ops).size === ops.length),
  }),
  z.strictObject({ status: z.literal("unsupported") }),
  z.strictObject({ status: z.literal("unavailable") }),
]);
export type WorkspaceMcpStatus = z.infer<typeof WorkspaceMcpStatus>;

/** Per-viewer choices. The server checks again under the session lock. */
export const WorkPromptActions = z.strictObject({
  edit: z.boolean(),
  cancel: z.boolean(),
  reorder: z.boolean(),
  priority: z.boolean(),
  runNext: z.boolean(),
  steer: z.boolean(),
});
export type WorkPromptActions = z.infer<typeof WorkPromptActions>;

/** A continuation follows one frozen transcript even while later events arrive. */
const CheckpointCursor = z
  .string()
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
export const WorkSessionDetailQuery = z.strictObject({
  checkpointCursor: CheckpointCursor.optional(),
});
export type WorkSessionDetailQuery = z.infer<typeof WorkSessionDetailQuery>;

export const CHECKPOINT_PAGE_SIZE = 32;
/** The page spans [start,end). highWater is the complete committed byte count at lastSeq
 * of the snapshot, including any later ranges on a previous page. */
export const WorkAssistantPrefix = z
  .strictObject({
    attemptId: Id,
    messageId: z.string().min(1).max(256),
    at: IsoDateTime,
    firstSeq: z.number().int().positive(),
    lastSeq: z.number().int().positive(),
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
    highWater: z.number().int().positive(),
    text: z
      .string()
      .min(1)
      .max(ASSISTANT_SEGMENT_BYTES * CHECKPOINT_PAGE_SIZE),
    incomplete: z.literal(true),
    interrupted: z.boolean(),
  })
  .refine(
    (row) =>
      row.firstSeq <= row.lastSeq &&
      row.highWater >= row.end &&
      row.end - row.start <= ASSISTANT_SEGMENT_BYTES * CHECKPOINT_PAGE_SIZE &&
      new TextEncoder().encode(row.text).byteLength === row.end - row.start,
  );
export type WorkAssistantPrefix = z.infer<typeof WorkAssistantPrefix>;

export const WorkAssistantPrefixes = z.strictObject({
  items: z.array(WorkAssistantPrefix).max(CHECKPOINT_PAGE_SIZE),
  nextCursor: CheckpointCursor.nullable(),
});
export type WorkAssistantPrefixes = z.infer<typeof WorkAssistantPrefixes>;

/** A per-reader receipt. Never project the subscription on a shared session DTO. */
/** Comments are human operations. Only the API registers a mention, never a
 * runtime event or a text parser. Normalize identities before comparing retries. */
export const WorkSessionComment = z.strictObject({
  operationId: Id.toLowerCase(),
  text: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .refine((text) => !text.includes("\u0000")),
  mentionUserIds: z
    .array(Id)
    .max(20)
    .default([])
    .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))].sort()),
});
export type WorkSessionComment = z.infer<typeof WorkSessionComment>;
export const WorkSessionCommentResult = z.strictObject({
  sessionId: Id,
  commentId: Id,
  seq: z.number().int().positive(),
});
export type WorkSessionCommentResult = z.infer<typeof WorkSessionCommentResult>;

/** Stored on ws: only, deliberately outside the Device Link SessionEvent union. */
export const WorkSessionCommentEvent = WorkSessionComment.extend({
  type: z.literal("session.comment"),
  sessionId: Id,
  commentId: Id,
  userId: Id,
  at: IsoDateTime,
});
export type WorkSessionCommentEvent = z.infer<typeof WorkSessionCommentEvent>;

export const WorkSessionFollow = z.strictObject({ sessionId: Id, following: z.boolean() });
export type WorkSessionFollow = z.infer<typeof WorkSessionFollow>;

/** Positions are sealed by the API. The two GETs accept only canonical decimal page sizes. */
const WorkHistoryCursor = z
  .string()
  .min(64)
  .max(512)
  .regex(/^[A-Za-z0-9_-]+$/);
const historyLimit = z
  .string()
  .regex(/^(?:[1-9]|[1-4][0-9]|50)$/)
  .optional();
export const WorkHistoryQuery = z.strictObject({
  q: z
    .string()
    .min(1)
    .max(160)
    .refine((q) => q.trim().length > 0 && !/[\p{Cc}\p{Surrogate}]/u.test(q)),
  cursor: WorkHistoryCursor.optional(),
  limit: historyLimit,
});
export type WorkHistoryQuery = z.infer<typeof WorkHistoryQuery>;
export const WorkHistoryHit = z.strictObject({
  sessionId: Id,
  cursor: WorkHistoryCursor,
  snippet: z.string().min(1).max(240),
});
export type WorkHistoryHit = z.infer<typeof WorkHistoryHit>;
export const WorkHistoryPage = z.strictObject({
  items: z.array(WorkHistoryHit).max(50),
  nextCursor: WorkHistoryCursor.nullable(),
});
export type WorkHistoryPage = z.infer<typeof WorkHistoryPage>;

/** A search hit is an inclusive anchor on the first before page. All continuations are exclusive. */
export const WorkTranscriptQuery = z
  .strictObject({
    before: WorkHistoryCursor.optional(),
    after: WorkHistoryCursor.optional(),
    limit: historyLimit,
  })
  .refine((page) => !page.before || !page.after);
export type WorkTranscriptQuery = z.infer<typeof WorkTranscriptQuery>;
const transcriptPosition = { seq: z.number().int().positive(), at: IsoDateTime };
export const WorkTranscriptItem = z.discriminatedUnion("kind", [
  z.strictObject({ ...transcriptPosition, kind: z.literal("title"), text: TypedSessionTitle }),
  z.strictObject({
    ...transcriptPosition,
    kind: z.literal("prompt"),
    id: Id,
    authorUserId: Id,
    authorName: z.string().nullable(),
    body: z.string().max(50_000),
  }),
  z.strictObject({
    ...transcriptPosition,
    kind: z.literal("comment"),
    userId: Id,
    text: z.string().max(2000),
  }),
  z.strictObject({ ...transcriptPosition, kind: z.literal("event"), event: SessionEvent }),
]);
export type WorkTranscriptItem = z.infer<typeof WorkTranscriptItem>;
export const WorkTranscriptPage = z.strictObject({
  sessionId: Id,
  lastSeq: z.number().int().nonnegative(),
  items: z.array(WorkTranscriptItem).max(50),
  before: WorkHistoryCursor.nullable(),
  after: WorkHistoryCursor.nullable(),
  matchSeq: z.number().int().positive().nullable(),
});
export type WorkTranscriptPage = z.infer<typeof WorkTranscriptPage>;

/** Cumulative ledger tokens, including cached input and reasoning as subsets.
 * A reader may see session totals without being a payer. Only their own amounts and
 * coverage appear in yourCost. Null amounts have no price, including on subscriptions.
 */
const usageCount = z.int().nonnegative();
export const WorkSessionUsage = z.strictObject({
  inputTokens: usageCount,
  outputTokens: usageCount,
  cachedInputTokens: usageCount,
  reasoningTokens: usageCount,
  completeness: z.enum(["empty", "recorded", "aggregate", "partial", "pending", "unavailable"]),
  yourCost: z
    .strictObject({
      costMicrosUsd: usageCount.nullable(),
      estimatedMicrosUsd: usageCount.nullable(),
      coverage: z
        .array(
          z.enum([
            "measured",
            "estimated",
            "partial",
            "aggregate",
            "historical",
            "unavailable",
            "pending",
            "in_doubt",
            "subscription",
            "self_hosted",
            "synthetic",
            "unknown",
          ]),
        )
        .min(1)
        .max(12),
    })
    .nullable(),
});
export type WorkSessionUsage = z.infer<typeof WorkSessionUsage>;

/** A fresh reader-specific observation. The expected generation never grants access. */
export const WorkSessionFileAccess = z.strictObject({
  checkoutGeneration: CheckoutGeneration,
  sessionFiles: z.literal(true),
  promptFileRefs: z.boolean(),
});
export type WorkSessionFileAccess = z.infer<typeof WorkSessionFileAccess>;

export const WorkSessionFileLookupRequest = z.discriminatedUnion("kind", [
  SessionFilesQueryFrame.shape.query.options[0].extend({ checkoutGeneration: CheckoutGeneration }),
  z.strictObject({
    kind: z.literal("validate"),
    checkoutGeneration: CheckoutGeneration,
    handle: selectionHandle,
  }),
]);
export type WorkSessionFileLookupRequest = z.infer<typeof WorkSessionFileLookupRequest>;

/** Only the installed primary workspace can request an intent. Keep these variants
 * out of the renderer's WorkSessionFileLookupRequest and WorkspaceRequest. */
const editorSelection = z.strictObject({
  operationId: Id,
  editor: z.enum(["vscode", "cursor"]),
  checkoutGeneration: CheckoutGeneration,
  handle: selectionHandle,
});
export const WorkSessionEditorRequest = z.discriminatedUnion("kind", [
  editorSelection.extend({ kind: z.literal("editorAvailability") }),
  editorSelection.extend({ kind: z.literal("editorOpen") }),
]);
export type WorkSessionEditorRequest = z.infer<typeof WorkSessionEditorRequest>;
export const WorkSessionEditorChallenge = z.strictObject({
  challengeId: Id,
  operationId: Id,
  expiresAt: z.int().positive(),
});
export type WorkSessionEditorChallenge = z.infer<typeof WorkSessionEditorChallenge>;

const lookupFile = SessionFileSelection.omit({ identity: true }).extend({ handle: selectionHandle });
export const WorkSessionFileLookupResult = z
  .strictObject({
    files: z.array(lookupFile).max(SESSION_FILE_LOOKUP_LIMITS.maxFiles),
    truncated: z.boolean(),
  })
  .refine(
    (result) =>
      new Set(result.files.map((file) => file.path)).size === result.files.length &&
      new TextEncoder().encode(JSON.stringify(result)).byteLength <= SESSION_FILE_LOOKUP_LIMITS.maxBytes,
  );
export type WorkSessionFileLookupResult = z.infer<typeof WorkSessionFileLookupResult>;

export const WorkSessionDetail = z.object({
  fileAccess: WorkSessionFileAccess.optional(),
  /** Current viewer only. Older servers may omit the projection. */
  sessionUsage: WorkSessionUsage.optional(),
  /** Private to this reader. Absent with an older API. */
  following: z.boolean().optional(),
  /** Across the entire stream at lastSeq. Absent with a final-only API. */
  assistantPrefixes: WorkAssistantPrefixes.optional(),
  promptActions: z.record(Id, WorkPromptActions).optional(),
  workspaceMcpStatus: WorkspaceMcpStatus.optional(),
  session: WorkSession,
  prompts: z.array(WorkPrompt),
  approvals: z.array(WorkApproval),
  /** Durable session events in order (latest window). Subscribe to `ws:<id>` with `afterSeq = lastSeq`. */
  events: z.array(WorkSessionEventRecord),
  lastSeq: z.number().int().nonnegative(),
  /** Permissions the caller holds on this resource, decided by the API resolver (UI gating only). */
  viewerCan: z.array(Permission).optional(),
  /** Phase 07.9 (D-12): the caller created the session and has since left its project (read and archive only). */
  viewerState: WorkSessionViewerState.nullable().optional(),
  /**
   * 07.16 (D-13, PD-19): per viewer, only on `GET /work-sessions/:id`; set only when the viewer may read the
   * conversation the bot started the session from, never on `ws:` or `user:` frames. null = none or not readable.
   */
  origin: WorkSessionOrigin.nullable().optional(),
  /**
   * 07.13.1.1 (D-04, D-05, PD-14): per viewer, only on `GET /work-sessions/:id`, never on `ws:` or `user:` frames:
   * whether this viewer may Assign the session to themselves. Absent = an older API.
   */
  assign: WorkSessionAssign.optional(),
});
export type WorkSessionDetail = z.infer<typeof WorkSessionDetail>;

export const WorkSessionDiff = z
  .object({
    ...CheckoutProjection.shape,
    files: z.array(DiffFile).max(DIFF_FILE_LIMIT),
    patch: DiffPatch,
    truncated: z.boolean(),
    branch: DiffBranch,
    headSha: z.string().nullable(),
    generatedAt: IsoDateTime,
    /** False when the session's project has no git repository (changes are not tracked). */
    git: z.boolean().optional(),
  })
  .refine(matchingCheckoutProjection);
export type WorkSessionDiff = z.infer<typeof WorkSessionDiff>;

/** The code a device gives when another session holds the project's working tree (ADR-0080). People read the sentence. */
export const CHECKOUT_BUSY = "checkout_busy";
export const CHECKOUT_BUSY_MESSAGE =
  "Another session is using this folder. Your messages are kept: write again once it is free.";

/** What a person reads for a session's stored error. Sessions that failed before the sentence existed kept the code. */
export const sessionErrorSentence = (error: string): string =>
  error === CHECKOUT_BUSY ? CHECKOUT_BUSY_MESSAGE : error;

/**
 * The error a device gives when a session asks for an isolated worktree in a project with no git repository. The API
 * reads it to learn that the project has no git (quick 261119-ngw), so the next bot start there runs in place.
 */
export const NO_GIT_WORKTREE_MESSAGE = "this project has no git repository; isolated worktrees need git";

/**
 * The path-free code a device gives when a session's project folder stayed missing or unreadable for the whole wait
 * of a start or resume (a disk not mounted yet after a reboot, a removed folder). The API shows
 * `PROJECT_FOLDER_UNAVAILABLE_MESSAGE` instead of the code.
 */
export const PROJECT_FOLDER_UNAVAILABLE = "project_folder_unavailable";
export const PROJECT_FOLDER_UNAVAILABLE_MESSAGE =
  "The project folder isn’t available on the device (it may be on a disk that isn’t mounted yet). Start the session again once the folder is back.";

/**
 * ADR-0209: the code a device gives while a process that is certainly of this session's earlier CLI does not end. Two
 * CLIs never work for one session, so the start is tried again later.
 */
export const SESSION_STILL_RUNNING = "session_still_running";
export const SESSION_STILL_RUNNING_MESSAGE =
  "The agent’s earlier process for this session is still running on the computer and could not be closed. Restart the computer if this stays.";

/**
 * ADR-0199: the path-free code a device gives when it is shown that a session's own copy no longer exists, or that
 * another folder is in the place of its folder or copy. Waiting does not bring it back, unlike `checkout_unavailable`,
 * which may pass and is also the answer in any doubt. A runtime from before this code answers that one for both.
 */
export const CHECKOUT_GONE = "checkout_gone";
export const CHECKOUT_GONE_MESSAGE =
  "The folder this session worked in is no longer on the device, or another one is in its place. Start a new session to continue.";

/**
 * Payloads of the durable events on stream `ws:<id>` (see EventTypes):
 * - `work_session.event` → WorkSessionEventPayload (runtime event from the device)
 * - `work_session.updated` → WorkSession
 * - `prompt.updated` → WorkPrompt
 * - `approval.updated` → WorkApproval
 * and the ephemeral `assistant.delta` → `{ messageId, text }`.
 */
export const WorkSessionEventPayload = z.object({ at: IsoDateTime, event: SessionEvent });
export type WorkSessionEventPayload = z.infer<typeof WorkSessionEventPayload>;

/** Durable `ws:` changes carry only an invitation to refresh the viewer’s private read. */
export const WorkSessionChangesInvalidated = z.strictObject({ invalidated: z.literal(true) });

/** Private file summary of the working tree (patch via GET /diff). */
export const WorkSessionChanges = z
  .object({
    ...CheckoutProjection.shape,
    files: z.array(DiffFile).max(DIFF_FILE_LIMIT),
    branch: DiffBranch,
    headSha: z.string().nullable(),
    truncated: z.boolean(),
    at: IsoDateTime,
    /** False when the session's project has no git repository (changes are not tracked). */
    git: z.boolean().optional(),
  })
  .refine(matchingCheckoutProjection);
export type WorkSessionChanges = z.infer<typeof WorkSessionChanges>;

// ---------------------------------------------------------------- audience (Phase 07.9, D-04, D-11, D-12)

/**
 * `PUT /api/v1/work-sessions/:id/visibility`: the new audience (replaces the stored one). `shareProjectWith` (ADR-0205):
 * those of `userIds` the caller agreed to share the personal project's folder with, in the same change. Without it a
 * person who can't use the project is refused (`audience_outside_project`); nothing is ever shared unasked.
 */
export const UpdateWorkSessionVisibilityRequest = z
  .discriminatedUnion("kind", [
    SessionAudienceInput.options[0],
    SessionAudienceInput.options[1],
    SessionAudienceInput.options[2],
    z.strictObject({
      kind: z.literal("people"),
      userIds: distinctIds(WORK_PROJECT_LIMITS.userIdsMax),
      shareProjectWith: distinctIds(WORK_PROJECT_LIMITS.userIdsMax).optional(),
    }),
  ])
  .refine(
    (v) => v.kind !== "people" || (v.shareProjectWith ?? []).every((id) => v.userIds.includes(id)),
    "the project is shared only with people the session is for",
  );
export type UpdateWorkSessionVisibilityRequest = z.infer<typeof UpdateWorkSessionVisibilityRequest>;

/**
 * Why a person can see a session ("See all"): its owner, its owner who left the project (D-12), the device owner
 * (D-11), a project lead, a project member, a member of an assigned team (`via` the team), or someone who can use the
 * device of a personal repository (`via` the device). Admins are a role, never listed (`AlwaysVisible.admins`).
 */
export const ViewerReason = z.enum([
  "owner",
  "owner_left",
  "device_owner",
  "lead",
  "member",
  "team",
  "device",
]);
export type ViewerReason = z.infer<typeof ViewerReason>;

export const WorkSessionViewer = WorkProjectPerson.extend({
  reason: ViewerReason,
  /** The team (`team`) or device (`device`) the access comes through; null otherwise. */
  via: z.object({ id: Id, name: z.string().max(200) }).nullable(),
});
export type WorkSessionViewer = z.infer<typeof WorkSessionViewer>;

/** Who always sees a session whatever its audience: admins (a role) and the device's owner (D-11). */
export const AlwaysVisible = z.object({
  admins: z.literal(true),
  /** ADR-0106: a private folder, which admins do not see either (`admins` stays for older clients). */
  private: z.literal(true).optional(),
  /** Null when the device owner is the session's owner (the footer then names admins only). */
  deviceOwner: z
    .object({
      userId: Id,
      firstName: z.string().max(200),
      deviceName: z.string().max(200),
      /** The caller is the device owner ("Admins and you can always see it"). */
      isViewer: z.boolean(),
    })
    .nullable(),
});
export type AlwaysVisible = z.infer<typeof AlwaysVisible>;

/**
 * `GET /api/v1/work-sessions/:id/visibility`: everything the visibility panel shows (UI-SPEC Surface 1). Teams and
 * people include stored entries that grant nothing any more (`active: false`, UI-SPEC §1.5).
 */
export const WorkSessionVisibilityView = z.object({
  kind: SessionVisibilityKind,
  /**
   * The project's default for new sessions; null = a personal repository (no project setting) or a project the viewer
   * can't open (`project.kind` `hidden`).
   */
  projectDefault: ProjectDefaultVisibility.nullable(),
  /**
   * Where the session runs. `hidden` (Phase 07.10-07, HI-01): a team project the viewer may not open (the D-11 device
   * owner outside it), decided per viewer like the session's `teamProject`; then no id, no name, no default, no teams
   * and no stored people are sent, and no `team` viewer row names its team.
   */
  project: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("team"), id: Id, name: TeamProjectRef.shape.name }),
    /** `name` (ADR-0127): the folder, whose own sharing may differ from its device's. Absent from an older API. */
    z.object({
      kind: z.literal("personal"),
      deviceName: z.string().max(200),
      name: z.string().max(200).optional(),
    }),
    z.object({ kind: z.literal("hidden") }),
  ]),
  owner: z.object({ userId: Id, name: z.string().max(200) }),
  /** The project's assigned teams plus selected teams no longer assigned. */
  teams: z.array(
    z.object({
      id: Id,
      name: TeamProjectRef.shape.name,
      kind: z.enum(["team", "department"]),
      memberCount: z.number().int().nonnegative(),
      /** Part of the stored audience (only meaningful for `teams`). */
      selected: z.boolean(),
      /** Still grants access (assigned to the project). */
      active: z.boolean(),
    }),
  ),
  /** The stored people (kind `people`), owner excluded; `active` = still has project access. */
  people: z.array(WorkProjectPerson.extend({ active: z.boolean() })).max(WORK_PROJECT_LIMITS.userIdsMax),
  viewers: z.object({
    count: z.number().int().nonnegative(),
    people: z.array(WorkSessionViewer).max(WORK_PROJECT_LIMITS.viewersMax),
    /** Viewers beyond the listed rows ("and {n} more"). */
    more: z.number().int().nonnegative(),
  }),
  alwaysVisible: AlwaysVisible,
  /** `work_session.visibility` on this session, decided by the API resolver (UI gating only). */
  viewerCan: z.object({ change: z.boolean() }),
  viewerState: WorkSessionViewerState.nullable(),
});
export type WorkSessionVisibilityView = z.infer<typeof WorkSessionVisibilityView>;

/** The answer to an audience change: the new view and who lost access (count, and at most three names). */
export const UpdateWorkSessionVisibilityResult = z.object({
  visibility: WorkSessionVisibilityView,
  removedCount: z.number().int().nonnegative(),
  removedNames: z.array(z.string().max(200)).max(WORK_PROJECT_LIMITS.removedNamesMax),
});
export type UpdateWorkSessionVisibilityResult = z.infer<typeof UpdateWorkSessionVisibilityResult>;

/** A colleague without access to the project; `canOpen` = the project is all they lack to open the session. */
export const AudienceOutsider = WorkProjectPerson.extend({ canOpen: z.boolean() });
export type AudienceOutsider = z.infer<typeof AudienceOutsider>;

/** How a colleague gets the project, for the caller (ADR-0205). The API decides it again on the change itself. */
export const AudienceShare = z.discriminatedUnion("kind", [
  /** A personal project on the caller's own computer: they may share its folder. */
  z.object({ kind: z.literal("folder") }),
  /** A personal project on someone else's computer: only that person shares it. */
  z.object({ kind: z.literal("device_owner"), name: z.string().max(200).nullable() }),
  /** A team project: its leads, its creator and admins add people to it. */
  z.object({
    kind: z.literal("team"),
    leads: z.array(z.string().max(200)).max(WORK_PROJECT_LIMITS.leadsMax),
    canAdd: z.boolean(),
  }),
]);
export type AudienceShare = z.infer<typeof AudienceShare>;

/**
 * `GET /api/v1/work-sessions/:id/visibility/people?q=` and `GET /api/v1/projects/:projectId/audience/people?q=`:
 * people with access to the project (never admins as such), for the People picker.
 */
export const AudiencePeople = z.object({
  people: z.array(WorkProjectPerson).max(WORK_PROJECT_LIMITS.peopleSearchMax),
  /** ADR-0205: matching colleagues who can't use the project yet, and how they get it. Absent from an older API. */
  outside: z.array(AudienceOutsider).max(WORK_PROJECT_LIMITS.peopleSearchMax).optional(),
  share: AudienceShare.optional(),
});
export type AudiencePeople = z.infer<typeof AudiencePeople>;

/** `GET /api/v1/projects/:projectId/audience/preview`: who a draft audience would show the new session to. */
export const AudiencePreview = z.object({
  count: z.number().int().nonnegative(),
  people: z.array(WorkProjectPerson).max(WORK_PROJECT_LIMITS.previewPeople),
  alwaysVisible: AlwaysVisible,
});
export type AudiencePreview = z.infer<typeof AudiencePreview>;

/** Ephemeral `work_session.removed` on `user:<id>`: an audience change removed the caller (ids only). */
export const WorkSessionRemovedEvent = z.object({ id: Id });
export type WorkSessionRemovedEvent = z.infer<typeof WorkSessionRemovedEvent>;

/** Durable `work_session.visibility_changed` on `ws:<id>`: the audience changed; re-decide and refetch (ids only). */
export const WorkSessionVisibilityChangedEvent = z.object({ workSessionId: Id });
export type WorkSessionVisibilityChangedEvent = z.infer<typeof WorkSessionVisibilityChangedEvent>;
