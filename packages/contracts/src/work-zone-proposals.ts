import { z } from "zod";
import { WorkFinding } from "./app-review";
import { Id, IsoDateTime } from "./common";
import { RuntimeId } from "./session-events";
import { ApprovalOrigin } from "./tool-approvals";

/**
 * Work Zone proposals (Phase 07.5, D-03, D-04, P-08): an agent proposes a session (project, device, prompt and an
 * optional runtime) and the person it acted for starts it with one click. Imports `common`, `session-events` and
 * `tool-approvals` (for `ApprovalOrigin`) only; `approvals.ts` and `agent-cards.ts` import this file, never the reverse.
 */

/** Why Start is not possible right now (shown on the card and the review; Start stays disabled). */
export const WorkZoneStartBlock = z.enum([
  "device_offline",
  "runtime_unavailable",
  "device_not_shared",
  "project_not_found",
  "not_allowed",
  /** 07.9 (D-13): the repository belongs to a team project the person is not in. */
  "not_in_project",
  /** ADR-0104: someone else's device without a current signed identity cannot take a new session. */
  "host_unavailable",
  /** 07.22 (D-17): the project is archived. */
  "project_archived",
]);
export type WorkZoneStartBlock = z.infer<typeof WorkZoneStartBlock>;

/** Every accepted default of D-04 for proposals (P-08). */
export const WORK_ZONE_PROPOSAL_LIMITS = {
  /** Same bound as a Work Zone prompt (`CreatePromptRequest.body`). */
  promptChars: 50_000,
  /** Pending proposals per (agent, requester). */
  pendingPerRequester: 3,
  /** A pending proposal expires after 24 h. */
  pendingTtlMs: 24 * 60 * 60 * 1000,
  /** The prompt excerpt on the card. */
  excerptChars: 500,
} as const;

/** The `work_zone.start` approval kind (mode `server_apply`): Start creates the session as the person who clicked. */
export const WORK_ZONE_START_KIND = "work_zone.start";

/**
 * Codes a started proposal's card action carries beside the failure codes (ADR-0154): the device's owner has to allow it,
 * and it started once they did.
 */
export const WORK_ZONE_WAITING_CODE = "waiting_for_owner";
export const WORK_ZONE_STARTED_CODE = "started";

/** The approval kind (`server_apply`) of a proposed change to an existing session. */
export const WORK_ZONE_CHANGE_KIND = "work_zone.change";

/** What a person may ask their agent to do to a session. */
export const WorkZoneOperation = z.enum([
  "prompt",
  "interrupt",
  "edit_prompt",
  "cancel_prompt",
  "run_next",
  "answer_approval",
  "settings",
  "rename",
  "settle",
  "reopen",
  "archive",
]);
export type WorkZoneOperation = z.infer<typeof WorkZoneOperation>;

/** The review's exact text: what a session, a waiting prompt or a pending request says now, and what it would say. */
export const WorkZoneChangeText = z.strictObject({
  action: WorkZoneOperation,
  current: z.string().max(WORK_ZONE_PROPOSAL_LIMITS.promptChars).optional(),
  proposed: z.string().max(WORK_ZONE_PROPOSAL_LIMITS.promptChars).optional(),
});
export type WorkZoneChangeText = z.infer<typeof WorkZoneChangeText>;

/**
 * `POST /agent-channel/v1/work-zone/projects` (the `ocw_work_zone_projects` tool): the projects the turn's human may
 * start a session on. Strict: the human is the stored turn's, never a field (a `userId` key is refused).
 */
export const AgentChannelWorkZoneProjects = z.strictObject({ eventId: Id, agentId: Id });
export type AgentChannelWorkZoneProjects = z.infer<typeof AgentChannelWorkZoneProjects>;

/** Names and ids only: a project's host path never leaves the device (principle 7), so it has no field here. */
export const AgentChannelWorkZoneProjectsResponse = z.object({
  projects: z
    .array(
      z.object({
        projectId: Id,
        name: z.string().max(200),
        device: z.object({ id: Id, name: z.string().max(120), online: z.boolean() }),
        /** Runtimes installed on the device; `available` = signed in and usable now. */
        runtimes: z
          .array(z.object({ id: RuntimeId, label: z.string().max(60), available: z.boolean() }))
          .max(4),
      }),
    )
    .max(50),
});
export type AgentChannelWorkZoneProjectsResponse = z.infer<typeof AgentChannelWorkZoneProjectsResponse>;

/**
 * `POST /agent-channel/v1/work-zone/proposals` (the `ocw_start_work_zone` tool). Strict, and deliberately without a
 * mode: a `permissionMode`, `mode`, `model`, `fullAccess` or `userId` key is a 400, so a bot can never choose Full
 * access (D-03); the session starts in `default` and the person may raise it later through ADR-0012's controls.
 */
export const AgentChannelWorkZonePropose = z.strictObject({
  eventId: Id,
  agentId: Id,
  projectId: Id,
  deviceId: Id,
  prompt: z.string().trim().min(1).max(WORK_ZONE_PROPOSAL_LIMITS.promptChars),
  /** Absent = the device's default runtime. */
  runtime: RuntimeId.optional(),
  /**
   * ADR-0154: the person asked for one more session on this project while a proposal is still live. Absent, the live one
   * is returned instead of a second card.
   */
  another: z.boolean().optional(),
});
export type AgentChannelWorkZonePropose = z.infer<typeof AgentChannelWorkZonePropose>;

/** Why a proposal was refused before any card existed (the plugin turns each into a fixed sentence). */
export const WorkZoneProposalRefusal = z.enum([
  "unknown_turn",
  "not_in_turn",
  "tainted",
  /** ADR-0181: outside content was read and nobody is there to decide the card. */
  "unattended",
  /** ADR-0181: a watch's own chat, where new work is never proposed (ADR-0157). */
  "watch_chat",
  "cap_reached",
  "not_allowed",
  "prompt_not_allowed",
  "project_not_found",
  "device_not_shared",
  "device_offline",
  "runtime_unavailable",
  "too_many_pending",
]);
export type WorkZoneProposalRefusal = z.infer<typeof WorkZoneProposalRefusal>;

/** Where a proposal is now (ADR-0154), so the agent knows whether it started, failed or still waits. */
export const WorkZoneProposalState = z.enum([
  "pending",
  /** The person pressed Start; the device's owner has to allow it. */
  "waiting_for_owner",
  "started",
  "failed",
  "dismissed",
  "expired",
]);
export type WorkZoneProposalState = z.infer<typeof WorkZoneProposalState>;

/** `created: false` = a proposal already there was returned instead of a second card; `state` says where it is. */
export const AgentChannelWorkZoneProposeResponse = z.union([
  z.strictObject({ approvalId: Id, created: z.boolean(), state: WorkZoneProposalState }),
  z.strictObject({ refused: WorkZoneProposalRefusal }),
]);
export type AgentChannelWorkZoneProposeResponse = z.infer<typeof AgentChannelWorkZoneProposeResponse>;

const Person = z.object({ id: Id, displayName: z.string().max(200) });

/**
 * `GET /api/v1/approvals/:id` view of a `work_zone.start` proposal (UI-SPEC Surface 2, R8, R9). Only the requester (the
 * only decider) receives it. `mode` is the literal `default` ("Ask first"): the view cannot express any other.
 */
export const WorkZoneProposalView = z.object({
  type: z.literal("work_zone_proposal"),
  title: z.string().trim().min(1).max(200),
  project: z.object({ id: Id, name: z.string().max(200), removed: z.boolean() }),
  device: z.object({ id: Id, name: z.string().max(120), online: z.boolean(), usable: z.boolean() }),
  runtime: z.object({ id: RuntimeId, label: z.string().max(60), available: z.boolean() }),
  mode: z.literal("default"),
  /** The bot's full prompt (untrusted, plain text). */
  prompt: z.string().max(WORK_ZONE_PROPOSAL_LIMITS.promptChars),
  /**
   * ADR-0181: the requester's own last messages before the proposal, copied by the server, oldest first. What they
   * asked for stands apart from what the agent wrote.
   */
  written: z.array(z.string().max(4_000)).max(3).optional(),
  /** ADR-0181: why the person should look closely: it came after outside content, or what their words left open. */
  notices: z.array(z.string().max(300)).max(3).optional(),
  agent: Person,
  requestedFor: Person,
  origin: ApprovalOrigin.nullable(),
  /** Set once Start created the session. */
  workSessionId: Id.nullable(),
  /** Why Start is disabled right now; null when it can start. */
  startBlocked: WorkZoneStartBlock.nullable(),
  /** ADR-0154: Start was pressed and the device's owner has to allow it, until when. */
  waiting: z
    .object({ ownerName: z.string().max(200), until: IsoDateTime })
    .nullable()
    .optional(),
  /** ADR-0186: what the night's investigation found; absent on any other proposal. */
  finding: WorkFinding.nullable().optional().catch(null),
});
export type WorkZoneProposalView = z.infer<typeof WorkZoneProposalView>;
