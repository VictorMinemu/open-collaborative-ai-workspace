import type { OpenClawPluginApi } from "openclaw/plugin-sdk/channel-core";
import { activityReporter } from "./activity-reporter.js";
import {
  type AgentChannelToolCallRequest,
  ATTACHMENT_READ_LIMITS,
  ATTACHMENT_READ_SENTENCES,
  BACKGROUND_TOOLS,
  BOT_TASK_SENTENCES,
  BOT_WORK_SESSION_SENTENCES,
  CONFINED_TOOL_FLAGS,
  CONNECTOR_SAFE_NAME,
  CONNECTOR_TOOL_LIMITS,
  changesOnlyWatch,
  HR_TOOL_FLAGS,
  HR_TOOL_SENTENCES,
  type HrToolName,
  isConfinedTool,
  LOCAL_FOLDER_TOOL,
  localFolderCall,
  type PrivateEvent,
  SANDBOX_LIMITS,
  SEARCH_ROUTES,
  TOOL_APPROVAL_LIMITS,
  TOOL_APPROVAL_REFUSALS,
  type ToolApprovalRefusal,
  type TurnContext,
  type TurnToolFlags,
} from "./agent-channel-protocol.js";
import type { AgentChannelClient } from "./api-client.js";
// automation-tool.ts imports from this module too; the sentence is only called while a call runs (see the note there).
import { automationTaintedSentence } from "./automation-tool.js";
// connector-tools.ts imports from this module too; its sentences are only read while a call runs.
import { REFUSAL_SENTENCE } from "./connector-tools.js";
// consult-tool.ts imports from this module too; the sentence is only called while a call runs (as automation-tool.ts).
import { consultTaintedSentence } from "./consult-tool.js";
import { delegationAllowed } from "./delegation-caller.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
// record-tool.ts imports from this module too; the sentence is only called while a call runs (see the note there).
import { recordTaintedSentence } from "./record-tool.js";
import { privateSessionKey } from "./subagent-lane.js";
import { currentPrivateEvent, inToolTurn } from "./turn-auth.js";
// Only depends on the protocol, safe to read while work-session-tools.ts imports this module.
import {
  API_DRAFT_TOOL_NAME,
  APP_DATA_TOOL,
  APPROVAL_ANSWER_TOOL,
  APPS_TOOL,
  ASK_TOOL,
  AUTOMATION_MANAGE_TOOL,
  BOARD_TOOL_NAME,
  CHAT_OPEN_TOOL,
  COMPUTER_TOOL,
  CONNECT_TOOL_NAME,
  CONNECTIONS_TOOL_NAME,
  CONNECTOR_FIND_TOOL_NAME,
  CONTEXT_READ_TOOL_NAME,
  CONVERSATION_OPEN_TOOL,
  DELEGATE_TOOL_NAME,
  FILE_SEND_TOOL,
  HR_TOOL_NAMES,
  MINI_APP_TOOL_NAMES,
  NOTICE_TOOL,
  PERSONAL_WORK_TOOL_NAMES,
  PROFILE_TOOL_NAME,
  PULSE_REPORT_TOOL,
  PULSE_TOOL,
  REACT_TOOL,
  REMINDER_CANCEL_TOOL,
  REMINDER_CREATE_TOOL,
  REMINDER_LIST_TOOL,
  REMINDER_TOOL_NAMES,
  SETTINGS_TOOL,
  SKILL_DRAFT_TOOL_NAME,
  SKILL_FIND_TOOL_NAME,
  SKILL_TOOL_NAME,
  TASK_CONTINUE_TOOL,
  TASK_FINISH_TOOL,
  TASK_START_TOOL,
  TASK_TOOL_NAMES,
  TEAMMATE_TOOL,
  WATCH_REPORT_TOOL,
  WHATSAPP_DRAFT_TOOL_NAME,
  WHATSAPP_READ_TOOL_NAME,
  WORK_SESSION_DOWNLOAD_TOOL,
  WORK_SESSION_PROMPT_TOOL,
  WORK_SESSION_START_TOOL,
  WORK_SESSION_STOP_TOOL,
  WORK_SESSION_TOOL_NAMES,
  WORK_SESSION_UPLOAD_TOOL,
  WORK_STATUS_TOOL,
  WORK_ZONE_CONTROL_TOOL,
  WORK_ZONE_SESSIONS_TOOL,
  type WorkSessionToolName,
} from "./turn-scoped-tools.js";
import { changesOnlyPulse } from "./workspace-protocol.js";
// work-zone-tools.ts imports from this module too; the sentence is only called while a call runs (see the note there).

/**
 * The cell's call-time tool gate (D-08 guard 3), wired to OpenClaw's `before_tool_call` / `after_tool_call`
 * hooks (register-capabilities.ts, registered unscoped). The API decided the turn's tool set at delivery and stays the
 * authority at call time; this gate:
 *   - blocks any call when no OCW turn is active for the session (fail closed),
 *   - blocks tools outside `turn.tools`, over the per-turn caps, or side-effecting after untrusted output
 *     (taint) — locally first, which saves a round trip,
 *   - asks `POST /agent-channel/v1/tool-calls` for every call except `ocw_memory_save`, `ocw_memory_write`,
 *     `ocw_memory_propose`, `ocw_board_card`, the connector and keychain tools, the Work Zone tools and the 07.6
 *     `ocw_automation_propose` / `ocw_record_update` and the 07.7 `ocw_consult_agent` (validated by their own routes,
 *     `SELF_VALIDATED_TOOLS`) and blocks
 *     on a denial, an error or a
 *     timeout (fail closed, under OpenClaw's 15 s budget),
 *   - reports each allowed call's outcome (status, result count, provider, duration; never content).
 * Per-tool approvals (07.5 D-01, D-02, D-04): for a tool whose turn flags carry `approval` (and only for those) the
 * request also carries the call's full `arguments` (≤ 32 KB, else refused locally), the local taint block is skipped
 * (the API decides: approval, a grant or a denial), and every approval refusal is a fixed sentence returned at once
 * (`APPROVAL_SENTENCES`). Nothing here ever waits for a person: the approved call re-runs in a new turn.
 * Confined tools (07.8, D-11 F-7): the fifteen `ocw_sandbox_*` / `ocw_browser_*` tools are self-validated by their own
 * routes, take their static flags (`CONFINED_TOOL_FLAGS`; a turn's flags only ever add restrictions or an approval
 * mode), and count against their own per-turn budget (`turn.maxSandboxCalls`, 40), never the cap of 8.
 * Attachment reads (07.15 D-08, D-17): `ocw_attachment_read` is self-validated by `/attachments/read`, takes its static
 * flags (untrusted output, never side-effecting; a turn's flags only add restrictions), and counts against its own
 * per-turn budget (`turn.maxAttachmentReads`, 20), never the cap of 8.
 * Bot Work Zone sessions (07.16 D-08, D-20, PD-09, PD-15): `ocw_work_session_start|prompt|read|stop` are self-validated
 * by their own routes, take their static flags (never approvable), and count against the cap of 8. On a tainted turn
 * start, prompt and stop still reach their routes (`ROUTE_DECIDES_TAINT`: the route allows them with the profile's
 * outside-content flag or answers with a proposal). After a successful `ocw_work_session_read` (`sessionOutputRead`)
 * every other side-effecting call of the turn is refused here, except prompt and stop; start answers `session_output`.
 * Bot Work Zone files (07.17.1.1 D-01, D-02, D-10, D-11, PD-13): `ocw_work_session_upload|download` are self-validated
 * the same way, side-effecting, never approvable and counted against the cap of 8; on a tainted turn and after a
 * session read they still reach their routes, which decide with the profile's `actOnOutsideContent` and the
 * one-read-session rule.
 * Automation fan-out (07.17 D-02, D-05, PD-07): `ocw_conversation_open` is self-validated by `/conversations/open`,
 * takes its static flags (side-effecting, never approvable), counts against the cap of 8, and on a tainted run turn
 * still reaches its route, which decides outside content (the run read the MCP it fans out from).
 * Questions, notices and reminders (07.24 D-10, D-19, D-31): `ocw_ask`, `ocw_notice` and `ocw_reminder_create|list|
 * cancel` are handled like `ocw_chat_open`: self-validated by their routes, static flags (create and cancel
 * side-effecting, the list not; never approvable), counted against the cap of 8, and on a tainted turn they still reach
 * their routes. 07.24 (D-19, D-31): the route decides outside content (notice reminders allowed, run-starting ones
 * refused `tainted`).
 * Agent chats (07.23 D-03, D-14): `ocw_chat_open` is handled exactly like `ocw_conversation_open`: self-validated by
 * `/chats/open`, static flags (side-effecting, never approvable), counted against the cap of 8, and on a tainted turn
 * still reaches its route, which allows it (the new chat is the owner's own private chat) and carries the taint into it.
 * Board moves (07.17 D-06, D-12, PD-11): `ocw_board_card` stays side-effecting and never approvable, but on a tainted
 * turn or after a session read it reaches its routes, which exempt only a move or waiting change of the turn thread's
 * card that this bot's automation opened, with the profile's `actOnOutsideContent`; the board tool itself refuses
 * create and read on such a turn (the routes refuse them too).
 * Long tasks (07.17.1.1.2 D-08, D-13, PD-08): `ocw_task_start|continue|finish` are self-validated by `/tasks/*`, take
 * their static flags (never side-effecting, never approvable: they only schedule this bot's own next turn for this
 * person, within the task's budgets), so a tainted or session-read turn still reaches the route; they are not counted
 * against the cap of 8 (a turn that used its calls can still continue), and each runs once per turn (a second call is
 * refused here with `once_per_turn`; a refusal the model can fix frees its slot once, `taskCallEnded`, and the API
 * bounds the calls per turn too, code review WR-06). The outcome of the
 * turn's task calls (`ActiveTurn.task`) is what the bridge reads after the run (quiet turns, silent task turns).
 * Logs never include params, arguments or results.
 */

/** 07.17.1.1.2 (PD-17): what this turn's task calls achieved (each set only by a successful answer). */
export type TaskTurnOutcome = {
  /** A helper was actually launched. The task may yield without a reply or another scheduling call. */
  delegated?: true;
  /** ADR-0157: a watch's run handed in its report, which is its whole answer. */
  reported?: true;
  started: boolean;
  continued: boolean;
  finished: boolean;
  /** The continue answered `quiet: true` and no finish followed: the turn's text is not posted (PD-10). */
  quiet: boolean;
};

const noTaskOutcome = (): TaskTurnOutcome => ({
  started: false,
  continued: false,
  finished: false,
  quiet: false,
});

export interface ActiveTurn {
  privateEvent?: PrivateEvent;
  privateReported?: boolean;
  eventId: string;
  agentId: string;
  /** The OCW conversation (OpenClaw's `nativeChannelId`): secondary lookup for tool factories. */
  conversationId?: string;
  /**
   * Where the turn's reply lands (06-14: `ocw_agent_card` posts there): the thread root, null in a flat conversation
   * (DM, AI chat); undefined when the caller did not say (the card tool then refuses).
   */
  threadRootId?: string | null;
  /** The message the turn answers (the reply's `inReplyToMessageId`). */
  messageId?: string;
  turn: TurnContext;
  /**
   * 07.4 (D-07): the turn's per-member logical connector tools `<connector>__<tool>` (mention-mapper.ts
   * `connectorTools`). `turn.tools` is the run's OpenClaw tools only; these are reachable through `ocw_connector_call`.
   */
  connectorTools: string[];
  /** 07.5: the asking human's display name (sanitized), for the approval sentences; absent → a neutral fallback. */
  requesterName?: string;
  calls: number;
  webCalls: number;
  /** 07.8: confined (sandbox and browser) calls this turn, against `turn.maxSandboxCalls`. */
  sandboxCalls: number;
  /** 07.15 (D-17): `ocw_attachment_read` calls this turn, against `turn.maxAttachmentReads`; never `calls`. */
  attachmentReads: number;
  tainted: boolean;
  /**
   * 07.16 (D-20, PD-15): a Work Zone session's output was read this turn (set by `ocw_work_session_read` on a read
   * answer). From then on every side-effecting call except `ocw_work_session_prompt` and `ocw_work_session_stop` is
   * refused locally, as the API's claim refuses it.
   */
  sessionOutputRead: boolean;
  /** 07.17.1.1.2 (PD-17): the turn's task outcome, set by the task tools through `taskCallEnded`. */
  task: TaskTurnOutcome;
  /** 07.17.1.1.2 (D-13): the task tools called (or in flight) this turn; each runs once per turn. */
  taskCalls: Set<string>;
  /** Code review WR-06: refused calls of each task tool this turn (at most `TASK_REFUSALS_PER_TOOL`, then no retry). */
  taskRefusals: Map<string, number>;
  /**
   * Code review WR-01: tool calls the model made this turn, allowed or not (any `before_tool_call` that reached the
   * gate). Above zero, the model ran: the bridge never dispatches the turn again (a retry would re-run its tools).
   */
  toolCallsSeen: number;
  /** Paired in authorization order for older hosts that omit call ids. Scoped to one turn. */
  pending: Pending[];
}

/** Code review WR-06: refused calls of one task tool a turn may make before its slot stays taken. */
const TASK_REFUSALS_PER_TOOL = 2;

/**
 * Code review WR-06: the refusals the model can fix by calling again (its params, the wait it named, an unreachable or
 * unreadable workspace answer). Every other code (the task ended, is busy or another person's, a budget, the policy,
 * the API's own once-per-turn bound) keeps the tool's slot taken for the rest of the turn.
 */
const FIXABLE_TASK_REFUSALS: ReadonlySet<string> = new Set([
  "bad_params",
  "extra_keys",
  "wait_unknown",
  "unreachable",
]);

export type ToolCallEvent = {
  toolName: string;
  params?: Record<string, unknown>;
  toolCallId?: string;
  runId?: string;
  result?: unknown;
  error?: unknown;
  durationMs?: number;
};

export type ToolCallContext = {
  sessionKey?: string;
  agentId?: string;
  runId?: string;
  toolCallId?: string;
  abortSignal?: AbortSignal;
};

export type ToolBlock = { block: true; blockReason: string };

type Logger = { info?: (m: string) => void; warn?: (m: string) => void };

export const WEB_TOOLS: ReadonlySet<string> = new Set(["web_search", "web_fetch"]);
const SEARCH_CALLERS: ReadonlySet<string> = new Set(Object.keys(SEARCH_ROUTES));
/**
 * Validated by their own routes, which check the turn, the tool on it and the taint, and count the call themselves:
 * `ocw_memory_save` (`POST /memories`, 03.1-07), `ocw_memory_write` / `ocw_memory_propose` (`/memory/write|propose`,
 * 07.2), `ocw_board_card` (`/board/*`, 07.1-10) and the connector and keychain tools (`/connectors/list|call`,
 * `/http-requests`, 07.4 D-07: the API re-decides the logical tool, the audience and the caps and taint, and audits each
 * call with the member's credential), and the Work Zone proposal tools (`/work-zone/projects|proposals`, 07.5-10: the
 * API re-decides the tool on the turn, the taint and the human's grains). Asking `/tool-calls` too would count the call
 * twice, and `/tool-calls` cannot offer the board tool (it does not know the board layout), so it would refuse it
 * `policy_changed`. `ocw_memory_list` / `ocw_memory_read` change nothing and go through the generic gate.
 */
const SELF_VALIDATED_TOOLS: ReadonlySet<string> = new Set([
  LOCAL_FOLDER_TOOL,
  ...SEARCH_CALLERS,
  // 07.26 (D-08, D-17, D-22, D-36): `/profile/propose`, `/skills/read` and `/connectors/find` re-decide the turn, the
  // tool on it, the audience, the taint and their own caps; asking `/tool-calls` too would count each call twice.
  DELEGATE_TOOL_NAME,
  PROFILE_TOOL_NAME,
  SKILL_TOOL_NAME,
  CONTEXT_READ_TOOL_NAME,
  CONNECTOR_FIND_TOOL_NAME,
  // 07.27 (D-11): `/skills/draft` re-decides the turn, the tool on it, the asker, the scanner, 1 a turn and 10 a day,
  // claims the call and audits it; never `/tool-calls` (it would count twice).
  SKILL_DRAFT_TOOL_NAME,
  API_DRAFT_TOOL_NAME,
  // 07.45 (D-23, D-24): `/skills/find` re-decides the turn, the tool on it, the human's `skill.use`, 3 a turn and the
  // card limits, claims the call and audits it; never `/tool-calls` (it would count twice).
  SKILL_FIND_TOOL_NAME,
  // 07.41 (D-01): `/connect` and `/connections` re-decide the turn, the tool on it, the asker's rights, the audience,
  // their own caps and taint, claim the call and audit it; never `/tool-calls` (it would count twice).
  CONNECT_TOOL_NAME,
  CONNECTIONS_TOOL_NAME,
  ...MINI_APP_TOOL_NAMES,
  "ocw_memory_save",
  "ocw_memory_write",
  "ocw_memory_propose",
  "ocw_board_card",
  "ocw_connector_list",
  "ocw_connector_call",
  "ocw_http_request",
  "ocw_work_zone_projects",
  "ocw_work_project_targets",
  "ocw_start_work_zone",
  "ocw_work_project_create",
  "ocw_work_project_update",
  // 07.6: `/automations/propose` and `/records/update` re-decide the turn, the tool on it, the taint and (for a record
  // update) the 07.5 approval themselves.
  "ocw_automation_propose",
  "ocw_record_update",
  // 07.7 (ADR-0027): validated by `/consultations` (the claim, the decision, the chain guards); never `/tool-calls`.
  "ocw_consult_agent",
  // 07.15 (D-03, D-08, D-17): `/attachments/read` re-decides the turn, the tool on it and the file, claims the read on
  // its own budget and taints the turn itself; never `/tool-calls`.
  "ocw_attachment_read",
  // 07.16 (PD-09): `/work-sessions/start|prompt|read|stop` re-decide the turn, the tool on it, the bot's profile, the
  // caps and the outside-content rule, claim the call and audit it; never `/tool-calls` (it would count twice).
  ...WORK_SESSION_TOOL_NAMES,
  // 07.17 (PD-07): `/conversations/open` re-decides the turn, the tool on it, the automation, fan-out, the caps and the
  // outside-content rule, claims the call and audits it; never `/tool-calls` (it would count twice).
  CONVERSATION_OPEN_TOOL,
  // 07.23 (D-03): `/chats/open` re-decides the turn, the tool on it, the personal bot, the owner turn, the daily cap and
  // the idempotency key, claims the call and audits it; never `/tool-calls` (it would count twice).
  CHAT_OPEN_TOOL,
  // 07.24 (D-10, D-31): `/questions` re-decides the turn, the tool on it, the human asked, one open question per turn
  // and 5 per conversation; `/notices` the personal bot, the owner turn and 20 a day. Both claim the call and audit it;
  // never `/tool-calls` (it would count twice).
  ASK_TOOL,
  REACT_TOOL,
  NOTICE_TOOL,
  // ADR-0157: `/watch-reports` re-decides the turn, the run and the tool on it, claims the call on its own budget and
  // audits it; never `/tool-calls`.
  WATCH_REPORT_TOOL,
  // ADR-0198: `/pulse-reports` does the same for a wake, and `/pulse` for the person's own turns.
  PULSE_REPORT_TOOL,
  PULSE_TOOL,
  // 07.25 (D-06, D-46): `/files/send` re-decides the turn, the tool on it, the caps (5 a turn, 50 a day, 10 files a
  // message) and the file, claims the call and audits it; never `/tool-calls` (it would count twice, and the name and
  // the content would leave the cell for a decision the route makes anyway).
  FILE_SEND_TOOL,
  // Phase 34 (D-03): `/whatsapp/read` and `/whatsapp/draft` re-decide the turn, the tool on it, the owner, the link and
  // their own caps, claim the call and audit it. `/tool-calls` does not know them and would refuse them `policy_changed`.
  WHATSAPP_READ_TOOL_NAME,
  WHATSAPP_DRAFT_TOOL_NAME,
  // 07.24 (D-19): `/reminders`, `/reminders/list` and `/reminders/cancel` re-decide the turn, the tool on it, the
  // personal bot, the owner turn, the cap of 100 and created vs proposed, claim the call and audit it; never
  // `/tool-calls` (it would count twice).
  ...REMINDER_TOOL_NAMES,
  ...PERSONAL_WORK_TOOL_NAMES,
  // ADR-0151: `/teammate` re-decides the turn, the tool on it, the agent's owner, the people and what the person said,
  // claims the call and audits it; never `/tool-calls`.
  TEAMMATE_TOOL,
  // ADR-0185: `/computers` re-decides the turn, the tool on it and whose computers they are, claims and audits it.
  COMPUTER_TOOL,
  // 07.17.1.1.2 (PD-08): `/tasks/start|continue|finish` re-decide the turn, the tool on it, the task, the requester,
  // the policy and the budgets, claim the call (not counted) and audit it; never `/tool-calls`.
  ...TASK_TOOL_NAMES,
  ...BACKGROUND_TOOLS,
  // 07.19 (D-30, PD-19): `/hr/<verb>` re-decides the turn, the tool on it, the HR agent, the asker's rights and the
  // audience, claims the call on its own per-turn bound and audits it; never `/tool-calls`.
  ...HR_TOOL_NAMES,
]);
/** 07.17.1.1.2: the bot's own long-task tools (cap-exempt, once per turn, `TASK_TOOL_FLAGS`). */
const TASK_TOOLS: ReadonlySet<string> = new Set(TASK_TOOL_NAMES);
/**
 * 07.19 (D-30, PD-19): the HR agent's tools (07.20's `ocw_hr_time` and `ocw_hr_absences` are reads, D-32; 07.21's
 * `ocw_hr_profile` reads or proposes a card the person confirms, D-27). Static
 * flags (`HR_TOOL_FLAGS`: only `ocw_hr_ask` is side-effecting) that a
 * turn may only make stricter, never approvable, and not counted against the local cap of 8: the API bounds HR calls
 * per turn itself (`HR_TOOL_LIMITS.callsPerTurn`), so a manager's look at the month never burns the turn's other tools.
 */
const HR_TOOLS: ReadonlySet<string> = new Set(HR_TOOL_NAMES);
/** 07.16: the bot's own Work Zone session tools. */
const WORK_SESSION_TOOLS: ReadonlySet<string> = new Set(WORK_SESSION_TOOL_NAMES);
/**
 * Contracts `WORK_SESSION_TOOL_FLAGS`: start, prompt and stop act on a member's device; a read changes nothing and does
 * not taint the turn (its output sets `sessionOutputRead` instead, D-20). A turn's flags only add restrictions.
 */
const WORK_SESSION_FLAGS: Record<WorkSessionToolName, TurnToolFlags> = {
  ocw_work_session_start: { untrustedOutput: false, sideEffecting: true },
  ocw_work_session_prompt: { untrustedOutput: false, sideEffecting: true },
  ocw_work_session_read: { untrustedOutput: false, sideEffecting: false },
  ocw_work_session_stop: { untrustedOutput: false, sideEffecting: true },
  // 07.17.1.1 (D-01, PD-13): the upload writes into a member's working tree and the download posts a file into the
  // conversation; both answers are the platform's own ids, the size and the name the bot asked for (the bytes reach
  // the bot only through `ocw_attachment_read` on a later turn, which taints it).
  ocw_work_session_upload: { untrustedOutput: false, sideEffecting: true },
  ocw_work_session_download: { untrustedOutput: false, sideEffecting: true },
};
/**
 * 07.16 (D-08, PD-15, Pitfall 7): side-effecting, yet a tainted turn's call still reaches the route, because the route
 * decides taint for these: start and prompt run only with the profile's `actOnOutsideContent` (Full access then only on
 * an isolated server), otherwise start answers with a proposal a person reviews (the fallback a local block would
 * lose) and prompt is refused; stop is never blocked by taint (a bot may always end its own session). The API refuses
 * anyway when its rules say so (D-08). Every `ALWAYS_SIDE_EFFECTING` tool keeps its local block.
 */
const ROUTE_DECIDES_TAINT: ReadonlySet<string> = new Set([
  // ADR-0181: the route answers with a marked card only the person starts, or refuses and says why.
  "ocw_start_work_zone",
  // ADR-0151: after a colleague's text the route acts only on the person's own stored message, or on the one request the
  // turn is about.
  TEAMMATE_TOOL,
  // ADR-0185: it only shows the turn's own person a card they act on; the turn after it keeps this one's marks.
  COMPUTER_TOOL,
  // ADR-0129: after outside content the route answers every change, the stop included, with a proposal that says so.
  WORK_ZONE_CONTROL_TOOL,
  // ADR-0173: after outside content the route still changes what only the person uses, and says when it will not.
  APPS_TOOL,
  APP_DATA_TOOL,
  // ADR-0150: the route refuses an answer after outside content and says to use the card.
  APPROVAL_ANSWER_TOOL,
  WORK_SESSION_START_TOOL,
  WORK_SESSION_PROMPT_TOOL,
  WORK_SESSION_STOP_TOOL,
  // 07.17.1.1 (D-02, D-10, PD-13): the route moves a file on a tainted turn only with the profile's
  // `actOnOutsideContent` (claimed with `outsideContent`, audited) and answers `outside_content` otherwise; a local
  // block would make that allowed path unreachable.
  WORK_SESSION_UPLOAD_TOOL,
  WORK_SESSION_DOWNLOAD_TOOL,
  // 07.17 (D-05, PD-10): the route allows the open on a tainted run turn (the run read the MCP it fans out from) and
  // only in the run's own target, which the stored turn names (never the model); it claims with `outsideContent`.
  CONVERSATION_OPEN_TOOL,
  // 07.23 (D-14): the route allows opening a chat on a tainted turn (its target is the owner's own private chat, never
  // named by the model), claims with `outsideContent` and marks the new chat tainted, so its turns start tainted.
  CHAT_OPEN_TOOL,
  // 07.24 (D-31, D-35): the routes allow asking and a notice on a tainted turn (the person asked is the turn's human, the
  // notice goes to the owner; neither named by the model) and claim with `outsideContent`; a question asked then makes
  // its answer turn start tainted.
  ASK_TOOL,
  NOTICE_TOOL,
  // ADR-0157: a watch always reads outside content first; its report goes to its owner's own chat, which it never names.
  WATCH_REPORT_TOOL,
  // ADR-0198: so may a wake; the API marks what it says. The person's own Pulse can only be reduced there.
  PULSE_REPORT_TOOL,
  PULSE_TOOL,
  // 07.25 (D-06): the route allows sending a file on a tainted turn (it lands in the turn's own reply, like posting a
  // message; never a target the model names) and claims with `outsideContent`.
  FILE_SEND_TOOL,
  // Phase 34 (D-03): a draft always follows a read, which taints. It sends nothing: the owner approves the exact text and
  // chat on the `whatsapp.send` card, and the route claims with `outsideContent`.
  WHATSAPP_DRAFT_TOOL_NAME,
  // ADR-0141: sharing a sandbox file lands in the turn's own reply too (the route claims it with `outsideContent`); the
  // route still refuses it after a Work Zone session read.
  "ocw_sandbox_share",
  // 07.26 (D-08, D-25): the profile route posts a card only the turn's own person saves (a proposal, never a write),
  // claimed with `outsideContent` so the card says what the turn read; the find is read-only and posts only platform
  // cards (the install card the admin decides). Neither target is named by the model, so the routes decide taint.
  PROFILE_TOOL_NAME,
  CONNECTOR_FIND_TOOL_NAME,
  // 07.27 (D-11, D-12): a draft is a card only the turn's own person saves (never a write); the route allows it on a
  // tainted turn and flags the draft with outside content (sticky on the saved version). No target is named by the model.
  SKILL_DRAFT_TOOL_NAME,
  API_DRAFT_TOOL_NAME,
  // 07.45 (D-23): the find reads the platform's own catalog and may post a suggestion card only the turn's own person
  // answers; no target is named by the model, so the route decides taint.
  SKILL_FIND_TOOL_NAME,
  // 07.41 (R-05): after outside content the routes still connect an account for the person alone and still list,
  // revoke or disconnect (narrowing); they refuse widening shared access (`outside_content`). Audiences are resolved
  // server-side from the stored turn, so the routes decide taint.
  CONNECT_TOOL_NAME,
  CONNECTIONS_TOOL_NAME,
  // 07.24 (D-19, D-31): the route decides outside content (notice reminders allowed, run-starting ones refused
  // `tainted`); it claims with `outsideContent`. The list and a cancel only narrow, so the route allows them.
  REMINDER_CREATE_TOOL,
  REMINDER_LIST_TOOL,
  REMINDER_CANCEL_TOOL,
  // 07.17 (D-06, PD-11): the board routes exempt from taint only a move or waiting change of the turn thread's card that
  // this bot's automation opened, when the profile has `actOnOutsideContent`; everything else stays `tainted` there.
  // `create` (and the read) stays refused by the board tool itself on such a turn (board-tool.ts), never posted.
  BOARD_TOOL_NAME,
]);
/**
 * 07.16 (D-20): the only side-effecting calls a turn may still make after it read a session's output (07.17.1.1: the
 * file tools too, decided by their routes).
 */
const SESSION_OUTPUT_EXEMPT: ReadonlySet<string> = new Set([
  // ADR-0181: a proposal after a session's output is a marked card too.
  "ocw_start_work_zone",
  WORK_SESSION_PROMPT_TOOL,
  WORK_SESSION_STOP_TOOL,
  // 07.17.1.1 (D-11, PD-13): after a session read the route allows a move only for the one session the turn read
  // (`readOnly`) and answers `session_output` otherwise; the plugin does not know which session that was, so it asks.
  WORK_SESSION_UPLOAD_TOOL,
  WORK_SESSION_DOWNLOAD_TOOL,
  // ADR-0129: a change the owner approves on a card; only the stop of their own turn is immediate.
  WORK_ZONE_CONTROL_TOOL,
  // ADR-0185: a card the person acts on, never a write.
  COMPUTER_TOOL,
  // ADR-0198: it only takes away.
  PULSE_TOOL,
]);
/**
 * 07.17 (D-12, PD-11): side-effecting calls that, after a session read, still reach their route, which decides the
 * session-output rule itself: only the board tool, whose routes exempt the same automation-opened card move (with the
 * profile flag) and refuse everything else; the board tool refuses create and read on such a turn before a request.
 */
const ROUTE_DECIDES_SESSION_OUTPUT: ReadonlySet<string> = new Set([BOARD_TOOL_NAME]);
/**
 * Contracts `CONVERSATION_OPEN_FLAGS` (07.17): it posts in the automation's target; the answer is the platform's own
 * ids, never outside content. A turn's flags only add restrictions.
 */
const CONVERSATION_OPEN_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: true };
/**
 * Contracts `CHAT_OPEN_FLAGS` (07.23 D-03): it posts a message the owner reads; the answer is the platform's own chat
 * id, never outside content. A turn's flags only add restrictions.
 */
const CHAT_OPEN_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: true };
/**
 * Contracts `ASK_FLAGS` and `NOTICE_FLAGS` (07.24 D-10, D-05): asking posts a card the person answers and a notice lands
 * in the owner's notices, so both are side-effecting; the answers are the platform's own ids, never outside content. A
 * turn's flags only add restrictions.
 */
const ASK_NOTICE_FLAGS: Readonly<Record<string, TurnToolFlags>> = {
  [ASK_TOOL]: { untrustedOutput: false, sideEffecting: true },
  [REACT_TOOL]: { untrustedOutput: false, sideEffecting: true },
  [NOTICE_TOOL]: { untrustedOutput: false, sideEffecting: true },
  [WATCH_REPORT_TOOL]: { untrustedOutput: false, sideEffecting: true },
  [PULSE_REPORT_TOOL]: { untrustedOutput: false, sideEffecting: true },
  // Contracts `PULSE_OWN_FLAGS`: a read with other people's words taints the turn when it returns (pulse-tool.ts).
  [PULSE_TOOL]: { untrustedOutput: false, sideEffecting: true },
};
/**
 * Contracts `FILE_SEND_FLAGS` (07.25 D-06, D-46): it posts a file into the conversation, so it is side-effecting; the
 * answer is the platform's own attachment id, never outside content. A turn's flags only add restrictions.
 */
const FILE_SEND_TOOL_FLAGS: Readonly<Record<string, TurnToolFlags>> = {
  [FILE_SEND_TOOL]: { untrustedOutput: false, sideEffecting: true },
};
/**
 * Contracts `REMINDER_CREATE_FLAGS`, `REMINDER_LIST_FLAGS` and `REMINDER_CANCEL_FLAGS` (07.24 D-19): creating schedules
 * something for the owner and cancelling ends it, so both are side-effecting; the list reads the platform's own records
 * of this owner with this bot. The answers are the platform's own ids and records, never outside content. A turn's
 * flags only add restrictions.
 */
const REMINDER_FLAGS: Readonly<Record<string, TurnToolFlags>> = {
  [AUTOMATION_MANAGE_TOOL]: { untrustedOutput: false, sideEffecting: true },
  [WORK_STATUS_TOOL]: { untrustedOutput: false, sideEffecting: false },
  // Contracts `TEAMMATE_FLAGS`: a list taints the turn when it returns (teammate-tool.ts).
  [TEAMMATE_TOOL]: { untrustedOutput: false, sideEffecting: true },
  // Contracts `COMPUTER_FLAGS` (ADR-0185).
  [COMPUTER_TOOL]: { untrustedOutput: false, sideEffecting: true },
  [WORK_ZONE_SESSIONS_TOOL]: { untrustedOutput: false, sideEffecting: false },
  [WORK_ZONE_CONTROL_TOOL]: { untrustedOutput: false, sideEffecting: true },
  ocw_start_work_zone: { untrustedOutput: false, sideEffecting: true },
  // Contracts `APPROVAL_ANSWER_FLAGS` (ADR-0150).
  [APPROVAL_ANSWER_TOOL]: { untrustedOutput: false, sideEffecting: true },
  [SETTINGS_TOOL]: { untrustedOutput: false, sideEffecting: true },
  // Contracts `APP_TOOL_FLAGS`: an answer with other people's words taints the turn when it returns (app-tools.ts).
  [APPS_TOOL]: { untrustedOutput: false, sideEffecting: true },
  [APP_DATA_TOOL]: { untrustedOutput: false, sideEffecting: true },
  [REMINDER_CREATE_TOOL]: { untrustedOutput: false, sideEffecting: true },
  [REMINDER_LIST_TOOL]: { untrustedOutput: false, sideEffecting: false },
  [REMINDER_CANCEL_TOOL]: { untrustedOutput: false, sideEffecting: true },
};
/**
 * Contracts `PROFILE_PROPOSE_FLAGS`, `SKILL_READ_FLAGS`, `CONNECTOR_FIND_FLAGS` (07.26 D-08, D-22, D-25) and
 * `SKILL_DRAFT_FLAGS` (07.27 D-11): the profile proposal and the draft post a card and the find may post an install
 * card, so they are side-effecting; a skill read changes nothing. The answers are the platform's own ids and records. A
 * read's trust is decided per call (07.27 D-48): the API marks an untrusted answer and the tool taints the turn then
 * (skill-tool.ts); a `toSandbox` read is side-effecting (`callFlags`). A turn's flags only add restrictions.
 */
const PROFILE_SKILL_FIND_FLAGS: Readonly<Record<string, TurnToolFlags>> = {
  [DELEGATE_TOOL_NAME]: { untrustedOutput: false, sideEffecting: true },
  [PROFILE_TOOL_NAME]: { untrustedOutput: false, sideEffecting: true },
  [CONTEXT_READ_TOOL_NAME]: { untrustedOutput: true, sideEffecting: false },
  [SKILL_TOOL_NAME]: { untrustedOutput: false, sideEffecting: false },
  [CONNECTOR_FIND_TOOL_NAME]: { untrustedOutput: false, sideEffecting: true },
  [SKILL_DRAFT_TOOL_NAME]: { untrustedOutput: false, sideEffecting: true },
  [API_DRAFT_TOOL_NAME]: { untrustedOutput: true, sideEffecting: true },
  // Contracts `CONNECT_FLAGS` and `CONNECTIONS_FLAGS` (07.41 D-01): both may post a platform card; the answers are closed
  // codes, labels and names, never outside content.
  [CONNECT_TOOL_NAME]: { untrustedOutput: false, sideEffecting: true },
  [CONNECTIONS_TOOL_NAME]: { untrustedOutput: false, sideEffecting: true },
  // Contracts `SKILL_FIND_FLAGS` (07.45 D-23): a find may post a suggestion card; the answer is the platform's catalog.
  [SKILL_FIND_TOOL_NAME]: { untrustedOutput: false, sideEffecting: true },
};
/** 07.15: the read tool, counted on its own budget (`ActiveTurn.attachmentReads`). */
const ATTACHMENT_READ_TOOL = "ocw_attachment_read";
/** Contracts `ATTACHMENT_READ_FLAGS`: a read returns a person's file (untrusted) and changes nothing. */
const ATTACHMENT_READ_FLAGS: TurnToolFlags = { untrustedOutput: true, sideEffecting: false };
/**
 * 07.6 (D-04, D-07): side-effecting whatever flags a turn carries, but, unlike `ALWAYS_SIDE_EFFECTING`, a turn's 07.5
 * approval policy still lets a tainted turn's call reach its route, which decides (a person may approve the write).
 */
const SIDE_EFFECTING_WITH_APPROVAL: ReadonlySet<string> = new Set(["ocw_record_update", "ocw_app_change"]);
/**
 * 07.1-13 / 07.17 (D-06): the board tool is side-effecting whatever flags a turn carries (changing shared board work
 * after untrusted content is the injection the taint rule exists for) and never approvable, but it is no longer
 * `ALWAYS_SIDE_EFFECTING`: its routes decide a tainted or session-read turn (`ROUTE_DECIDES_TAINT`,
 * `ROUTE_DECIDES_SESSION_OUTPUT`).
 */
const BOARD_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: true };
/**
 * Always side-effecting, whatever flags a turn carries: writing memory after untrusted content is exactly the
 * injection the taint rule exists for (D-08, T-03.1-07-02, T-07.2-07-02). A memory
 * proposal is not here: a person approves it before anything is written, so a tainted turn may still propose (flagged by
 * the API). Neither is a Work Zone proposal (ADR-0181): its route marks it, and only the person starts it from its card.
 * An automation proposal is (07.6 D-02): outside content must never schedule work that runs as a person, whatever a turn's approval flag says.
 */
const ALWAYS_SIDE_EFFECTING: ReadonlySet<string> = new Set([
  "ocw_app_draft",
  "ocw_memory_save",
  "ocw_memory_write",
  "ocw_work_project_create",
  "ocw_work_project_update",
  "ocw_automation_propose",
  // 07.7 (ADR-0027): validated by `/consultations`; a consult after untrusted content is the injection the taint rule
  // exists for.
  "ocw_consult_agent",
]);
/** Unknown flags are treated as the most dangerous combination. */
const UNKNOWN_FLAGS: TurnToolFlags = { untrustedOutput: true, sideEffecting: true };
/**
 * The connector and keychain tools' local flags (07.4 D-07) never come from the static tool: `ocw_connector_call` takes
 * the LOGICAL tool's (`turn.toolFlags[<connector>__<tool>]`, unknown → UNKNOWN_FLAGS), `ocw_http_request` its method's
 * (GET/HEAD read, any other method writes; the response is always untrusted), and `ocw_connector_list` reads the
 * workspace's own catalog (never side-effecting, so it stays allowed on a tainted turn). The API re-decides all of it.
 */
const CONNECTOR_LIST_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: false };
const LISTED_CONNECTORS_FLAGS: TurnToolFlags = { untrustedOutput: true, sideEffecting: false };
const HTTP_READ_FLAGS: TurnToolFlags = { untrustedOutput: true, sideEffecting: false };
const HTTP_WRITE_FLAGS: TurnToolFlags = { untrustedOutput: true, sideEffecting: true };
const HTTP_READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

type Pending = { key?: string; callId: string; tool: string; startedAt: number };
/** 07.5: the params the API checked for an allowed flagged call, until the pin hands them to OpenClaw (or the turn ends). */
type Pinned = { session: string; params: Record<string, unknown> };

export type ToolGuardState = {
  turns: Map<string, ActiveTurn>;
  /** Pending calls and pins share the authenticated turn and run key. */
  pinned: Map<string, Pinned>;
  client: AgentChannelClient | null;
};

export function createToolGuardState(): ToolGuardState {
  return { turns: new Map(), pinned: new Map(), client: null };
}

function block(reason: string): ToolBlock {
  return { block: true, blockReason: reason };
}

const keyOf = (sessionKey: string | undefined) => (sessionKey ?? "").trim().toLowerCase();
/** The provider's call ID is local to one run. A late result has to
 * match the session, active event, run, tool and call before touching
 * another entry. JSON encoding preserves boundaries in provider IDs. */
function callKey(t: ActiveTurn, event: ToolCallEvent, ctx: ToolCallContext) {
  const session = keyOf(ctx.sessionKey);
  const id = event.toolCallId ?? ctx.toolCallId;
  if (!session || !id || (event.toolCallId && ctx.toolCallId && event.toolCallId !== ctx.toolCallId)) return;
  if (ctx.agentId && ctx.agentId.toLowerCase() !== openClawAgentIdFor(t.agentId)) return;
  if (event.runId && ctx.runId && event.runId !== ctx.runId) return;
  const run = event.runId || ctx.runId;
  const ambient = currentPrivateEvent();
  if (ambient && ambient.eventId !== t.privateEvent?.eventId) return;
  if (t.privateEvent && ((!run && !ambient) || session !== keyOf(privateSessionKey(t.privateEvent)))) return;
  return JSON.stringify([
    session,
    t.eventId,
    run ?? null,
    canonicalToolName(t.turn.tools, event.toolName),
    id,
  ]);
}

/** The turn's own spelling of a tool name OpenClaw reports case-folded; the reported name when none matches. */
export function canonicalToolName(turnTools: readonly string[], reported: string): string {
  if (turnTools.includes(reported)) return reported;
  const folded = reported.trim().toLowerCase();
  const hits = turnTools.filter((t) => t.toLowerCase() === folded);
  // Two turn tools that differ only by case are ambiguous: keep the reported name (not in the turn → blocked).
  return hits.length === 1 ? (hits[0] as string) : reported;
}

/**
 * The logical tool `<connector>__<tool>` an `ocw_connector_call` names, in the turn's own spelling (`connectorTools`,
 * the turn's logical connector tools), or why the params are invalid.
 */
export function logicalToolOf(
  connectorTools: readonly string[],
  params: Record<string, unknown> | undefined,
): { logical: string; connector: string; tool: string } | { error: string } {
  const connector = typeof params?.connector === "string" ? params.connector.trim() : "";
  if (!CONNECTOR_SAFE_NAME.test(connector)) {
    return { error: "connector must be a connector id from ocw_connector_list, like m1a2b3c4d." };
  }
  const tool = typeof params?.tool === "string" ? params.tool.trim() : "";
  if (!tool || tool.length > CONNECTOR_TOOL_LIMITS.toolChars) {
    return { error: "tool must name one of the connector's tools from ocw_connector_list." };
  }
  const logical = canonicalToolName(connectorTools, `${connector}__${tool}`);
  return { logical, connector, tool: logical.slice(connector.length + 2) };
}

/** The flags the gate checks a call with, or why it is blocked (07.4: per logical tool and per method). */
function callFlags(
  t: ActiveTurn,
  tool: string,
  params: Record<string, unknown> | undefined,
): TurnToolFlags | ToolBlock {
  if (tool === LOCAL_FOLDER_TOOL) {
    const offer = t.turn.localFolder;
    const invalid = () => block("This local folder operation is unavailable.");
    if (!offer?.rights.length) return invalid();
    if (offer.approved) {
      if (!offer.rights.includes("write") || !params || Object.keys(params).length) return invalid();
      return { untrustedOutput: false, sideEffecting: true };
    }
    const call = localFolderCall.safeParse(params);
    if (!call.success || ("folderId" in call.data && !offer.rights.includes(call.data.op))) return invalid();
    // Write receipts taint on return. The server rechecks taint at permit time.
    return { untrustedOutput: call.data.op !== "write", sideEffecting: call.data.op === "write" };
  }
  if (tool === "ocw_app_query") return { untrustedOutput: true, sideEffecting: false };
  if (tool === "ocw_app_draft" || tool === "ocw_app_change") {
    const flag = t.turn.toolFlags[tool];
    return {
      sideEffecting: true,
      untrustedOutput: flag?.untrustedOutput === true,
      ...(tool === "ocw_app_change" && flag?.approval ? { approval: flag.approval } : {}),
    };
  }
  if (SEARCH_CALLERS.has(tool)) {
    // The API checks the live turn and taints it on the actual result. These calls cannot accept a grant.
    return { untrustedOutput: false, sideEffecting: t.turn.toolFlags[tool]?.sideEffecting === true };
  }
  if (tool === "ocw_connector_list") {
    // Never side-effecting (allowed on a tainted turn), but untrusted once it lists per-member connectors: their tool
    // descriptions are third-party text, so the API taints the turn and the local gate follows (WINDOWS #192).
    return t.turn.toolFlags[tool]?.untrustedOutput === true ? LISTED_CONNECTORS_FLAGS : CONNECTOR_LIST_FLAGS;
  }
  if (tool === "ocw_connector_call") {
    const named = logicalToolOf(t.connectorTools, params);
    if ("error" in named || !t.connectorTools.includes(named.logical)) {
      return block(`Tool ${tool} blocked: that connector tool is not allowed on this turn.`);
    }
    return t.turn.toolFlags[named.logical] ?? UNKNOWN_FLAGS;
  }
  if (isConfinedTool(tool)) {
    // 07.8 (D-11 F-7): the static flags, made stricter (never looser) by the turn's; its approval mode passes through.
    const base = CONFINED_TOOL_FLAGS[tool];
    const delivered = t.turn.toolFlags[tool];
    return {
      untrustedOutput: base.untrustedOutput || delivered?.untrustedOutput === true,
      sideEffecting: base.sideEffecting || delivered?.sideEffecting === true,
      ...(delivered?.approval ? { approval: delivered.approval } : {}),
    };
  }
  if (tool === ATTACHMENT_READ_TOOL) {
    // 07.15 (D-08): the static flags, made stricter (never looser) by the turn's. Never approvable (PD-08), so a turn's
    // approval mode is ignored.
    const delivered = t.turn.toolFlags[tool];
    return {
      untrustedOutput: ATTACHMENT_READ_FLAGS.untrustedOutput || delivered?.untrustedOutput === true,
      sideEffecting: ATTACHMENT_READ_FLAGS.sideEffecting || delivered?.sideEffecting === true,
    };
  }
  if (WORK_SESSION_TOOLS.has(tool)) {
    // 07.16 (PD-09): the static flags, made stricter (never looser) by the turn's. Never approvable, so a turn's approval
    // mode is ignored.
    const base = WORK_SESSION_FLAGS[tool as WorkSessionToolName];
    const delivered = t.turn.toolFlags[tool];
    return {
      untrustedOutput: base.untrustedOutput || delivered?.untrustedOutput === true,
      sideEffecting: base.sideEffecting || delivered?.sideEffecting === true,
    };
  }
  if (tool === BOARD_TOOL_NAME) {
    // 07.17 (D-06): side-effecting whatever the turn says, never approvable; a turn's flags only add untrusted output.
    return {
      untrustedOutput: BOARD_FLAGS.untrustedOutput || t.turn.toolFlags[tool]?.untrustedOutput === true,
      sideEffecting: true,
    };
  }
  if (tool === CONVERSATION_OPEN_TOOL) {
    // 07.17 (PD-07): the static flags, made stricter (never looser) by the turn's. Never approvable, so a turn's approval
    // mode is ignored.
    const delivered = t.turn.toolFlags[tool];
    return {
      untrustedOutput: CONVERSATION_OPEN_FLAGS.untrustedOutput || delivered?.untrustedOutput === true,
      sideEffecting: CONVERSATION_OPEN_FLAGS.sideEffecting || delivered?.sideEffecting === true,
    };
  }
  if (tool === CHAT_OPEN_TOOL) {
    // 07.23 (D-03): the static flags, made stricter (never looser) by the turn's. Never approvable, so a turn's approval
    // mode is ignored.
    const delivered = t.turn.toolFlags[tool];
    return {
      untrustedOutput: CHAT_OPEN_FLAGS.untrustedOutput || delivered?.untrustedOutput === true,
      sideEffecting: CHAT_OPEN_FLAGS.sideEffecting || delivered?.sideEffecting === true,
    };
  }
  const askNotice =
    ASK_NOTICE_FLAGS[tool] ??
    REMINDER_FLAGS[tool] ??
    FILE_SEND_TOOL_FLAGS[tool] ??
    PROFILE_SKILL_FIND_FLAGS[tool];
  if (askNotice) {
    // 07.24 (D-10, D-05, D-19), 07.25 (D-06) and 07.26 (D-08, D-22, D-25): the static flags, made stricter (never looser) by the turn's. Never approvable, so a
    // turn's approval mode is ignored. 07.27 (D-48): a skill read that copies into the sandbox (`toSandbox: true`)
    // writes there, so it is side-effecting (a tainted turn never copies); any other read keeps the 07.26 flags.
    const delivered = t.turn.toolFlags[tool];
    const copies = tool === SKILL_TOOL_NAME && params?.toSandbox === true;
    return {
      untrustedOutput: askNotice.untrustedOutput || delivered?.untrustedOutput === true,
      sideEffecting: askNotice.sideEffecting || copies || delivered?.sideEffecting === true,
    };
  }
  if (HR_TOOLS.has(tool)) {
    // 07.19 (D-30, PD-19): the static flags, made stricter (never looser) by the turn's. Never approvable, so a turn's
    // approval mode is ignored.
    const base = HR_TOOL_FLAGS[tool as HrToolName];
    const delivered = t.turn.toolFlags[tool];
    return {
      untrustedOutput: base.untrustedOutput || delivered?.untrustedOutput === true,
      sideEffecting: base.sideEffecting || delivered?.sideEffecting === true,
    };
  }
  if (TASK_TOOLS.has(tool)) {
    // 07.17.1.1.2 (D-08, D-13): never side-effecting and never approvable, whatever a turn's flags say (the route
    // decides, PD-08); a turn's flags may only add untrusted output (taint).
    return { untrustedOutput: t.turn.toolFlags[tool]?.untrustedOutput === true, sideEffecting: false };
  }
  if (tool === "ocw_http_request") {
    const method = typeof params?.method === "string" ? params.method.trim().toUpperCase() : "";
    const flags = HTTP_READ_METHODS.has(method) ? HTTP_READ_FLAGS : HTTP_WRITE_FLAGS;
    // 07.5: an approval policy on the keychain tool itself routes a tainted write to a person (the API decides).
    const approval = t.turn.toolFlags[tool]?.approval;
    return approval ? { ...flags, approval } : flags;
  }
  return t.turn.toolFlags[tool] ?? UNKNOWN_FLAGS;
}

/** Only the search query / fetched URL travel (domain audit); never any other argument. */
function pickParams(params: Record<string, unknown> | undefined): AgentChannelToolCallRequest["params"] {
  const out: AgentChannelToolCallRequest["params"] = {};
  if (typeof params?.query === "string") out.query = params.query.slice(0, 500);
  if (typeof params?.url === "string") out.url = params.url.slice(0, 2000);
  return out;
}

function argsBytes(params: Record<string, unknown> | undefined): number {
  try {
    return Math.min(1_000_000, JSON.stringify(params ?? {}).length);
  } catch {
    return 0;
  }
}

/** UTF-8 bytes of the serialized params, or undefined when they cannot be serialized as JSON. */
function jsonBytes(params: Record<string, unknown> | undefined): number | undefined {
  try {
    return new TextEncoder().encode(JSON.stringify(params ?? {}) ?? "").length;
  } catch {
    return undefined;
  }
}

/**
 * A name or label the API composed from human-chosen names, shown to the model inside a fixed sentence: one line, no
 * invisible or structural characters, bounded. Undefined when nothing is left.
 */
export function approvalLabel(value: string | null | undefined, max = 120): string | undefined {
  if (typeof value !== "string") return undefined;
  const flat = Array.from(value, (ch) => {
    const c = ch.codePointAt(0) ?? 0;
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return " ";
    // Zero-width, bidi controls and isolates: invisible in a sentence, never meaningful in a name.
    if ((c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069))
      return "";
    return ch === "<" || ch === ">" || ch === "`" ? "" : ch;
  })
    .join("")
    .replace(/\s{2,}/gu, " ")
    .trim()
    .slice(0, max)
    .trim();
  return flat || undefined;
}

const ASKER = "the person who asked";
const capitalized = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export type ApprovalSentenceInput = {
  tool: string;
  /** The approver label from the API ("a lead of Sales"). */
  waitingFor?: string | null | undefined;
  /** The requester's display name (the decision's, else the turn's). */
  requesterName?: string | null | undefined;
  /** 07.5-11: who denied exactly this action and their own note (`approval_denied`), from the API's decision. */
  denial?: { deciderName?: string | null; note?: string | null } | null | undefined;
};

/** The longest decider note the model is shown (contracts `APPROVAL_NOTE_MAX`). */
const NOTE_MAX = 280;
export type ApprovalSentenceKey = ToolApprovalRefusal | "too_large_local" | "no_call_id";

/**
 * What the model reads for each approval outcome (07.5-UI-SPEC "What the agent says while it waits", R10): fixed
 * sentences returned at once, never the API's text, never the arguments. Names are sanitized; a missing requester is
 * "the person who asked".
 */
export const APPROVAL_SENTENCES: Record<ApprovalSentenceKey, (p: ApprovalSentenceInput) => string> = {
  approval_required: (p) =>
    `This action needs approval. I posted a card and asked ${approvalLabel(p.waitingFor, 200) ?? "an approver"}. ` +
    `Tell ${approvalLabel(p.requesterName) ?? ASKER} in one short sentence that you are waiting for that approval, ` +
    `without repeating the values. Don't call ${p.tool} again now: when it is approved you will get a new message ` +
    "with the exact arguments.",
  approval_pending: (p) =>
    "This exact action is already waiting for approval in a card. Don't ask again; tell " +
    `${approvalLabel(p.requesterName) ?? ASKER} it is still waiting.`,
  approval_denied: (p) => {
    // 07.5-11: the decider by name when the API says who it was, and their note quoted (one line, bounded).
    const decider =
      approvalLabel(p.denial?.deciderName, 200) ?? approvalLabel(p.waitingFor, 200) ?? "an approver";
    const note = approvalLabel(p.denial?.note, NOTE_MAX);
    return (
      `${capitalized(decider)} denied this exact action.${note ? ` Their note: “${note}”.` : ""} Don't retry it. ` +
      `Tell ${approvalLabel(p.requesterName) ?? ASKER} it was denied and ask what to change.`
    );
  },
  approval_used: (p) =>
    `That approval was already used once. Ask ${approvalLabel(p.requesterName) ?? ASKER} if they want to run it again.`,
  arguments_too_large: (p) =>
    `This action is too large to approve (over 32 KB). Ask ${approvalLabel(p.requesterName) ?? ASKER} to split it.`,
  too_large_local: (p) => APPROVAL_SENTENCES.arguments_too_large(p),
  arguments_invalid: () =>
    "This action can't be approved because its values aren't valid JSON. Try again with plain values.",
  too_many_pending: (p) =>
    `${capitalized(approvalLabel(p.requesterName) ?? ASKER)} already has ${TOOL_APPROVAL_LIMITS.pendingPerRequester} ` +
    "actions waiting for approval from you. Wait for those first.",
  policy_changed: (p) => `Tool ${p.tool} blocked by the workspace policy (policy_changed).`,
  no_call_id: (p) =>
    `Tool ${p.tool} blocked: this action needs approval, but the call has no id to bind the approval to (fail closed).`,
};

const APPROVAL_REFUSAL_SET: ReadonlySet<string> = new Set(TOOL_APPROVAL_REFUSALS);
/** An API refusal code that has its own approval sentence (`policy_changed` keeps each caller's generic text). */
export function isApprovalRefusal(
  code: string | null | undefined,
): code is Exclude<ToolApprovalRefusal, "policy_changed"> {
  return typeof code === "string" && code !== "policy_changed" && APPROVAL_REFUSAL_SET.has(code);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Count / provider / final URL of a tool result, from its structured details or JSON text (never content). */
export function resultFacts(result: unknown): { resultCount?: number; provider?: string; finalUrl?: string } {
  const candidates: Record<string, unknown>[] = [];
  const top = asRecord(result);
  if (top) {
    candidates.push(top);
    const details = asRecord(top.details);
    if (details) candidates.push(details);
    if (Array.isArray(top.content)) {
      for (const part of top.content) {
        const text = asRecord(part)?.text;
        if (typeof text !== "string" || !text.trimStart().startsWith("{")) continue;
        try {
          const parsed = asRecord(JSON.parse(text));
          if (parsed) candidates.push(parsed);
        } catch {
          /* not JSON */
        }
      }
    }
  }
  const facts: { resultCount?: number; provider?: string; finalUrl?: string } = {};
  for (const c of candidates) {
    if (facts.resultCount === undefined) {
      if (typeof c.count === "number" && Number.isInteger(c.count) && c.count >= 0)
        facts.resultCount = c.count;
      else if (Array.isArray(c.results)) facts.resultCount = c.results.length;
    }
    if (facts.provider === undefined) {
      const provider = c.provider ?? asRecord(c.externalContent)?.provider;
      if (typeof provider === "string" && provider.length <= 64) facts.provider = provider;
    }
    if (facts.finalUrl === undefined && typeof c.finalUrl === "string" && c.finalUrl.length <= 2000) {
      facts.finalUrl = c.finalUrl;
    }
  }
  return facts;
}

export function createToolGuard(
  deps: { client: () => AgentChannelClient | null; timeoutMs?: number; log?: Logger },
  state: ToolGuardState = createToolGuardState(),
) {
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const log = () => deps.log ?? {};
  const dropPins = (session: string) => {
    for (const [k, pin] of state.pinned) if (pin.session === session) state.pinned.delete(k);
  };

  const reporter = activityReporter(deps.client);
  async function authorize(
    event: ToolCallEvent,
    ctx: ToolCallContext,
    ledger: { id?: string; waiting?: boolean },
  ): Promise<ToolBlock | undefined> {
    const t = state.turns.get(keyOf(ctx.sessionKey));
    if (!t) return block(`Tool ${event.toolName} blocked: no active Tandem turn for this session.`);
    const key = callKey(t, event, ctx);
    if (
      t.privateReported ||
      (t.privateEvent && !key) ||
      (key && (t.pending.some((call) => call.key === key) || state.pinned.has(key)))
    ) {
      return block("The tool is not bound to this run.");
    }
    // Code review WR-01: the model produced a call, so this turn ran (allowed or not, it is never re-dispatched).
    t.toolCallsSeen++;
    // OpenClaw hands the hook a lower-cased policy name (`normalizeToolPolicyName`), while MCP tools keep the
    // server's casing (`m…__getFile`): resolve to the turn's exact name, the one the API decides on.
    const tool = canonicalToolName(t.turn.tools, event.toolName);
    if (tool === DELEGATE_TOOL_NAME && (!ctx.agentId || !delegationAllowed(t)))
      return block("This turn cannot request a team bot change.");
    if (ctx.agentId && ctx.agentId.toLowerCase() !== openClawAgentIdFor(t.agentId)) {
      return block(`Tool ${tool} blocked: the session belongs to another bot.`);
    }
    if (!t.turn.tools.includes(tool)) return block(`Tool ${tool} is not allowed on this turn.`);
    const delivered = callFlags(t, tool, event.params);
    if ("block" in delivered) return delivered;
    const flags =
      ALWAYS_SIDE_EFFECTING.has(tool) || SIDE_EFFECTING_WITH_APPROVAL.has(tool)
        ? { ...delivered, sideEffecting: true }
        : delivered;
    const web = WEB_TOOLS.has(tool);
    // 07.8: the confined tools have their own budget (D-11 F-7); the API counts and refuses `budget_exhausted` too.
    const confined = isConfinedTool(tool);
    const maxConfined = t.turn.maxSandboxCalls ?? SANDBOX_LIMITS.callsPerTurn;
    if (confined && t.sandboxCalls >= maxConfined) {
      return block(
        `Tool ${tool} blocked: this turn reached its limit of ${maxConfined} sandbox and browser calls.`,
      );
    }
    // 07.15 (D-17, Pitfall 2): reads have their own budget; the API counts and refuses `cap_reached` too.
    const attachmentRead = tool === ATTACHMENT_READ_TOOL;
    const maxReads = t.turn.maxAttachmentReads ?? ATTACHMENT_READ_LIMITS.readsPerTurn;
    if (attachmentRead && t.attachmentReads >= maxReads) {
      return block(ATTACHMENT_READ_SENTENCES.cap_reached);
    }
    // 07.17.1.1.2 (D-13): the task tools are not counted, so a turn that used its ordinary calls (ADR-0112: 40) can still continue.
    const taskTool = TASK_TOOLS.has(tool);
    // 07.19 (PD-19): nor are the HR tools; the API bounds them per turn (`HR_TOOL_LIMITS.callsPerTurn`).
    const hrTool = HR_TOOLS.has(tool);
    // 07.26 (D-22): nor is a skill read; the route caps it per turn (`SKILL_LIMITS.readsPerTurn`, 10). 07.27 (D-11):
    // nor is a skill draft; the route allows one per turn (and the tool refuses a second one locally).
    // ADR-0157, ADR-0198: nor is a report, so a turn that used its calls reading can still answer.
    const separatelyCapped =
      tool === WATCH_REPORT_TOOL ||
      tool === PULSE_REPORT_TOOL ||
      tool === CONTEXT_READ_TOOL_NAME ||
      tool === SKILL_TOOL_NAME ||
      tool === SKILL_DRAFT_TOOL_NAME ||
      tool === API_DRAFT_TOOL_NAME ||
      // ADR-0173: making an app takes several tries; the route counts them.
      tool === APPS_TOOL ||
      tool === APP_DATA_TOOL ||
      // ADR-0151: a run that spent its calls can still give its one answer; the API allows only that.
      (tool === TEAMMATE_TOOL && !!t.turn.personRequest);
    // Search and research tools have their own per-turn, per-page and per-task budgets.
    const counted =
      !confined &&
      !attachmentRead &&
      !taskTool &&
      !hrTool &&
      !separatelyCapped &&
      !SEARCH_CALLERS.has(tool) &&
      tool !== "ocw_subagent_result";
    if (counted && t.calls >= t.turn.maxToolCalls) {
      return block(`Tool ${tool} blocked: the turn reached its limit of ${t.turn.maxToolCalls} tool calls.`);
    }
    if (web && t.webCalls >= t.turn.maxWebCalls) {
      return block(`Tool ${tool} blocked: the turn reached its limit of ${t.turn.maxWebCalls} web calls.`);
    }
    // 07.5 (D-04): a tool with an approval policy is decided by the API after taint (a person approves, or a grant
    // is used); the memory tools keep their local block whatever a turn says, and the board, session and open tools
    // are never approvable (their flags carry no approval: `callFlags`).
    const approval =
      ALWAYS_SIDE_EFFECTING.has(tool) || WORK_SESSION_TOOLS.has(tool) ? undefined : flags.approval;
    const taintedBlock = (): ToolBlock => {
      // 07.6: the UI-SPEC's model-facing sentence for a proposal after outside content.
      if (tool === "ocw_automation_propose") return block(automationTaintedSentence(t.requesterName));
      if (tool === "ocw_record_update") return block(recordTaintedSentence(t.requesterName));
      // 07.7: the consult route's own sentence for a tainted turn.
      if (tool === "ocw_consult_agent") return block(consultTaintedSentence(t.requesterName));
      // 07.8: `ocw_sandbox_share` (and an act the API flags) reads the 07.4 sentence its route would answer.
      if (confined) return block(REFUSAL_SENTENCE.tainted);
      // 07.19: `ocw_hr_ask` reads the sentence its route would answer (`tainted`).
      if (hrTool) return block(HR_TOOL_SENTENCES.tainted);
      return block(
        `Tool ${tool} blocked: this turn is read-only after untrusted content (web or tool output) was read.`,
      );
    };
    if (flags.sideEffecting && !approval) {
      // 07.16 (D-20): after a session's output only prompt and stop act; start reads the route's own sentence.
      // 07.17 (D-12): the board routes decide that rule for the board tool.
      if (
        t.sessionOutputRead &&
        !SESSION_OUTPUT_EXEMPT.has(tool) &&
        !ROUTE_DECIDES_SESSION_OUTPUT.has(tool)
      ) {
        if (tool === WORK_SESSION_START_TOOL) return block(BOT_WORK_SESSION_SENTENCES.session_output);
        return taintedBlock();
      }
      // 07.16 (D-08): start, prompt and stop reach their routes, which decide outside content themselves; so do the
      // 07.17 open tool (D-05) and the board tool (D-06).
      // ADR-0157: a change of a watch's rhythm too (numbers and times, on a card the owner decides).
      const rhythm = tool === AUTOMATION_MANAGE_TOOL && changesOnlyWatch(event.params);
      // ADR-0198: and more of their Pulse in its own chat, always on a card. The route refuses it anywhere else.
      const pulse = tool === SETTINGS_TOOL && changesOnlyPulse(event.params);
      if (t.tainted && !ROUTE_DECIDES_TAINT.has(tool) && !rhythm && !pulse) return taintedBlock();
    }
    const selfValidated = confined || SELF_VALIDATED_TOOLS.has(tool);
    // The arguments a flagged call is decided on (the API canonicalizes them; the connector tools send their own).
    const sentence = { tool, requesterName: t.requesterName };
    const approvalArgs =
      approval && (!selfValidated || tool === "ocw_app_change") ? (event.params ?? {}) : undefined;
    // The id the approved params are pinned under (Pitfall 3): without one the pin cannot hold, so the call is blocked.
    const callId = event.toolCallId ?? ctx.toolCallId;
    if (tool === LOCAL_FOLDER_TOOL) {
      if (!key || !callId || callId.length > 200 || !event.params)
        return block(APPROVAL_SENTENCES.no_call_id(sentence));
      state.pinned.set(key, {
        session: keyOf(ctx.sessionKey),
        params: structuredClone(event.params),
      });
    }
    if (approvalArgs) {
      const bytes = jsonBytes(approvalArgs);
      if (bytes === undefined) return block(APPROVAL_SENTENCES.arguments_invalid(sentence));
      if (bytes > TOOL_APPROVAL_LIMITS.argumentsBytes)
        return block(APPROVAL_SENTENCES.too_large_local(sentence));
      if (!callId || !key) return block(APPROVAL_SENTENCES.no_call_id(sentence));
    }
    // 07.17.1.1.2 (T-07.17.1.1.2-05-02): once each per turn, reserved before the tool runs so two concurrent calls
    // cannot both pass; the tool frees the slot when its call did not succeed.
    if (taskTool) {
      if (t.taskCalls.has(tool)) return block(BOT_TASK_SENTENCES.once_per_turn);
      t.taskCalls.add(tool);
    }
    // Count before awaiting the API so concurrent calls of one turn can never exceed the caps.
    if (confined) t.sandboxCalls++;
    else if (attachmentRead) t.attachmentReads++;
    else if (counted) t.calls++;
    if (web) t.webCalls++;

    if (!selfValidated) {
      const client = deps.client();
      if (!client) return block(`Tool ${tool} blocked: the Tandem tool gate is not connected (fail closed).`);
      let decision: Awaited<ReturnType<AgentChannelClient["authorizeToolCall"]>>;
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, timeout]) : timeout;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        decision = await Promise.race([
          inToolTurn(t, () =>
            client.authorizeToolCall(
              {
                eventId: t.eventId,
                agentId: t.agentId,
                tool,
                ...(callId ? { toolCallId: callId.slice(0, 200) } : {}),
                params: pickParams(event.params),
                argsBytes: argsBytes(event.params),
                // D-01: only a flagged tool's arguments ever leave the cell (structural: no key otherwise).
                ...(approvalArgs ? { arguments: approvalArgs } : {}),
              },
              signal,
              timeoutMs,
            ),
          ),
          // Belt and braces: a client that ignores the signal still cannot hold the call open.
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("tool gate timeout")), timeoutMs + 50);
          }),
        ]);
      } catch (error) {
        log().warn?.(
          `tool gate: ${tool} for ${t.eventId} blocked, API unavailable (${error instanceof Error ? error.name : "error"})`,
        );
        return block(`Tool ${tool} blocked: the Tandem tool gate did not answer (fail closed).`);
      } finally {
        clearTimeout(timer);
      }
      ledger.id = decision.callId;
      ledger.waiting = decision.reason === "approval_required" || decision.reason === "approval_pending";
      if (!decision.allowed) {
        log().info?.(`tool gate: ${tool} for ${t.eventId} denied (${decision.reason ?? "denied"})`);
        if (isApprovalRefusal(decision.reason)) {
          return block(
            APPROVAL_SENTENCES[decision.reason]({
              tool,
              waitingFor: decision.approval?.waitingFor,
              requesterName: approvalLabel(decision.approval?.requesterName) ?? t.requesterName,
              denial: decision.denial,
            }),
          );
        }
        return block(`Tool ${tool} blocked by the workspace policy (${decision.reason ?? "denied"}).`);
      }
      if (
        state.turns.get(keyOf(ctx.sessionKey)) !== t ||
        ctx.abortSignal?.aborted ||
        (key && t.pending.some((call) => call.key === key))
      )
        return block("The workspace turn has ended.");
      t.pending.push({ key, callId: decision.callId, tool, startedAt: Date.now() });
    }
    if (approvalArgs && key) {
      // Dedicated app changes also pin the exact input, without a second claim.
      if (state.pinned.has(key)) return block(APPROVAL_SENTENCES.arguments_invalid(sentence));
      state.pinned.set(key, {
        session: keyOf(ctx.sessionKey),
        params: structuredClone(approvalArgs),
      });
    }
    if (flags.untrustedOutput) t.tainted = true;
    return undefined;
  }
  return {
    timeoutMs,

    /** Starts the active turn of a session (right before dispatch). Aborting `signal` ends it. */
    beginTurn(
      sessionKey: string,
      t: {
        eventId: string;
        agentId: string;
        privateEvent?: PrivateEvent;
        turn: TurnContext;
        conversationId?: string;
        threadRootId?: string | null;
        messageId?: string;
        connectorTools?: string[];
        requesterName?: string;
        /** 07.6: the turn read outside content before its first call (a webhook or mail run): tainted from the start. */
        tainted?: boolean;
      },
      signal?: AbortSignal,
    ): void {
      const key = keyOf(sessionKey);
      if (
        t.privateEvent &&
        (keyOf(privateSessionKey(t.privateEvent)) !== key ||
          t.privateEvent.eventId !== t.eventId ||
          t.privateEvent.agentId !== t.agentId)
      )
        throw new Error("Private turn mismatch");
      if (!t.privateEvent && key.includes(":ocw:private:")) throw new Error("Missing private turn");
      dropPins(key);
      state.turns.delete(key);
      if (signal?.aborted) return;
      const { tainted, ...rest } = t;
      const active: ActiveTurn = {
        ...rest,
        connectorTools: t.connectorTools ?? [],
        calls: 0,
        webCalls: 0,
        sandboxCalls: 0,
        attachmentReads: 0,
        tainted: tainted === true,
        sessionOutputRead: false,
        task: noTaskOutcome(),
        taskCalls: new Set(),
        taskRefusals: new Map(),
        toolCallsSeen: 0,
        pending: [],
      };
      state.turns.set(key, active);
      if (!active.privateEvent) reporter.begin(active);
      signal?.addEventListener(
        "abort",
        () => {
          if (state.turns.get(key)?.eventId === t.eventId) {
            state.turns.delete(key);
            dropPins(key);
          }
        },
        { once: true },
      );
    },

    /** Ends the session's turn: any later call for it is blocked, and its unused pins are dropped. */
    endTurn(sessionKey: string, eventId?: string): void {
      const key = keyOf(sessionKey);
      if (eventId && state.turns.get(key)?.eventId !== eventId) return;
      state.turns.delete(key);
      dropPins(key);
    },

    activeTurn(sessionKey: string): ActiveTurn | undefined {
      return state.turns.get(keyOf(sessionKey));
    },

    /**
     * 07.17.1.1.2 (D-13, PD-17): a task tool's call ended. A successful answer records the turn's task outcome (a
     * finish always posts, so it clears a quiet continue of the same turn). Code review WR-06: a refusal the model can
     * fix (its params, a wait it named, the workspace unreachable) frees the tool's once-per-turn slot once, so it may
     * try again; a second refusal, or one that says the task cannot go on this turn, keeps the slot taken.
     */
    taskCallEnded(
      t: ActiveTurn,
      tool: string,
      outcome: { ok: true; quiet?: boolean } | { ok: false; code: string },
    ): void {
      if (!outcome.ok) {
        const refusals = (t.taskRefusals.get(tool) ?? 0) + 1;
        t.taskRefusals.set(tool, refusals);
        if (refusals < TASK_REFUSALS_PER_TOOL && FIXABLE_TASK_REFUSALS.has(outcome.code)) {
          t.taskCalls.delete(tool);
        }
        return;
      }
      t.taskCalls.add(tool);
      if (tool === TASK_START_TOOL) t.task.started = true;
      else if (tool === TASK_CONTINUE_TOOL) {
        t.task.continued = true;
        t.task.quiet = outcome.quiet === true && !t.task.finished;
      } else if (tool === TASK_FINISH_TOOL) {
        t.task.finished = true;
        t.task.quiet = false;
      }
    },

    /**
     * The active turn a tool runs in: by session key when the tool context carries it, otherwise by the
     * conversation (`nativeChannelId`), only when exactly one turn of that bot is active there. An OpenClaw
     * agent id that is not the turn's bot never resolves (fail closed).
     */
    findTurn(ctx: {
      sessionKey?: string;
      nativeChannelId?: string;
      agentId?: string;
    }): ActiveTurn | undefined {
      const sameBot = (t: ActiveTurn) =>
        !ctx.agentId || ctx.agentId.toLowerCase() === openClawAgentIdFor(t.agentId);
      if (ctx.sessionKey?.trim()) {
        const t = state.turns.get(keyOf(ctx.sessionKey));
        const current = currentPrivateEvent();
        if (current && current.eventId !== t?.privateEvent?.eventId) return;
        return t && sameBot(t) ? t : undefined;
      }
      if (!ctx.nativeChannelId || currentPrivateEvent()) return undefined;
      const hits = [...state.turns.values()].filter(
        (t) => t.conversationId === ctx.nativeChannelId && sameBot(t),
      );
      return hits.length === 1 && !hits[0]?.privateEvent ? hits[0] : undefined;
    },

    async beforeToolCall(event: ToolCallEvent, ctx: ToolCallContext) {
      const t = state.turns.get(keyOf(ctx.sessionKey));
      const ledger: { id?: string; waiting?: boolean } = {};
      const denied = await authorize(event, ctx, ledger);
      if (
        t &&
        !t.privateEvent &&
        (!ctx.agentId || ctx.agentId.toLowerCase() === openClawAgentIdFor(t.agentId))
      ) {
        const tool = canonicalToolName(t.turn.tools, event.toolName);
        if (t.turn.tools.includes(tool) && !isConfinedTool(tool))
          reporter.start(t, tool, event.toolCallId ?? ctx.toolCallId, !!denied, ledger.id, ledger.waiting);
      }
      return denied;
    },
    reasoning(sessionKey: string, text: string) {
      const t = state.turns.get(keyOf(sessionKey));
      if (t && !t.privateEvent) reporter.reasoning(t, text);
    },
    async flushActivity(sessionKey: string) {
      const t = state.turns.get(keyOf(sessionKey));
      if (t && !t.privateEvent) await reporter.flush(t);
    },

    /**
     * 07.5 (D-04, Pitfall 3): the lowest-priority `before_tool_call` handler. OpenClaw gives each handler an isolated
     * copy of the original event and lets the LAST returned `params` win, so a plugin hooked between our gate and the
     * tool could change what a person approved. For a flagged call the gate allowed, this returns exactly the params the
     * API checked (once: the entry is deleted); for anything else it changes nothing.
     */
    pinParams(event: ToolCallEvent, ctx: ToolCallContext): { params: Record<string, unknown> } | undefined {
      const callId = event.toolCallId ?? ctx.toolCallId;
      if (!callId) return undefined;
      const t = state.turns.get(keyOf(ctx.sessionKey));
      const key = t && callKey(t, event, ctx);
      if (!key) return;
      const pin = state.pinned.get(key);
      if (!pin) return undefined;
      state.pinned.delete(key);
      return { params: structuredClone(pin.params) };
    },

    async afterToolCall(event: ToolCallEvent, ctx: ToolCallContext): Promise<void> {
      const id = event.toolCallId ?? ctx.toolCallId;
      const active = state.turns.get(keyOf(ctx.sessionKey));
      if (!active || (ctx.agentId && ctx.agentId.toLowerCase() !== openClawAgentIdFor(active.agentId)))
        return;
      const tool = canonicalToolName(active.turn.tools, event.toolName);
      const t = active;
      const key = callKey(t, event, ctx);
      if (!key && (id || t.privateEvent || currentPrivateEvent())) return;
      if (!active.privateEvent) reporter.end(active, event, tool, id);
      if (key) state.pinned.delete(key);
      const index = active.pending.findIndex((call) => call.key === key && call.tool === tool);
      if (index === -1) return;
      const [pending] = active.pending.splice(index, 1);
      if (!pending) return;
      const client = deps.client();
      if (!client) return;
      const failed = event.error !== undefined && event.error !== null && event.error !== "";
      const facts = failed || t.privateEvent ? {} : resultFacts(event.result);
      const durationMs =
        typeof event.durationMs === "number" && Number.isFinite(event.durationMs) && event.durationMs >= 0
          ? Math.round(event.durationMs)
          : Date.now() - pending.startedAt;
      await inToolTurn(t, () =>
        client.reportToolCallResult(pending.callId, {
          status: failed ? "error" : "ok",
          ...(facts.resultCount !== undefined ? { resultCount: facts.resultCount } : {}),
          ...(facts.provider ? { provider: facts.provider } : {}),
          ...(facts.finalUrl ? { finalUrl: facts.finalUrl } : {}),
          durationMs,
        }),
      );
    },
  };
}

export type ToolGuard = ReturnType<typeof createToolGuard>;

/**
 * Process-wide state: OpenClaw can load the plugin module more than once (registration modes, hot reload),
 * so the hook registered by one module instance must see the turns begun by another.
 */
const STATE_KEY = Symbol.for("ocw.openclaw-channel.tool-guard");
type StateRegistry = { [STATE_KEY]?: ToolGuardState };
const registry = globalThis as StateRegistry;
if (!registry[STATE_KEY]) registry[STATE_KEY] = createToolGuardState();
const sharedState: ToolGuardState = registry[STATE_KEY];

/** The account's API client as last handed over by channel.ts (null until an account started). */
export function sharedToolGuardClient(): AgentChannelClient | null {
  return sharedState.client;
}

/** Hands the account's API client to the gate (channel.ts, at account start). */
export function setToolGuardClient(client: AgentChannelClient | null): void {
  sharedState.client = client;
}

/** The module singleton shared by the plugin entry (hooks) and the port (turns). */
export const toolGuard: ToolGuard = createToolGuard({ client: () => sharedState.client }, sharedState);

/** Highest priority: our gate runs before any other plugin's tool hook; a block is terminal. */
export const TOOL_GATE_PRIORITY = 10_000;
/**
 * 07.5: lowest priority, so the params pin returns last and its params win (OpenClaw: "the last returned params
 * wins"). A plugin registered even lower could still rewrite after it; the real-cell smoke (07.5-15) records the order.
 */
export const TOOL_PIN_PRIORITY = -10_000;

/**
 * Registers the gate on OpenClaw (`registerCapabilities`, so it also exists in the non-activated registry agent
 * turns run with). No matcher, so it sees EVERY tool: matchers reject wildcards,
 * and a tool we did not list must not slip through. A thrown error or a timeout in `before_tool_call` blocks the
 * call (OpenClaw's fail-closed policy for that hook). 07.5: a second `before_tool_call` handler at TOOL_PIN_PRIORITY
 * pins an approved call's params. OpenClaw's own approval hook result and exec approvals stay unused (D-02, C-01).
 */
export function registerToolGate(api: OpenClawPluginApi, guard: ToolGuard = toolGuard): void {
  api.on("before_tool_call", (event, ctx) => guard.beforeToolCall(event, ctx), {
    priority: TOOL_GATE_PRIORITY,
  });
  api.on("before_tool_call", (event, ctx) => guard.pinParams(event, ctx), { priority: TOOL_PIN_PRIORITY });
  api.on("after_tool_call", (event, ctx) => guard.afterToolCall(event, ctx));
}
