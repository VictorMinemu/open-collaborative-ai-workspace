import { BACKGROUND_TOOLS } from "./agent-channel-protocol.js";

/**
 * Tools the API offers only on some turns, decided per delivery from facts the cell-wide snapshot does not carry
 * (07.1-13, 07.5-10, 07.6-20). `ocw_board_card` is offered only on a board channel's turns (07.1-10), the two Work Zone
 * proposal tools only on turns whose human holds `work_session.create` (07.5-08), the two 07.6 tools and the 07.7 consult
 * tool only where their own rules hold (below), the 07.16 Work Zone session tools only to a bot with an active Work Zone
 * profile, the 07.17 open tool only on a fan-out automation's run turns, the 07.23 chat-open tool only on a personal
 * bot's turns for its owner, the 07.24 ask tool only on turns with a human and the notice and reminder tools only on a
 * personal bot's turns for its owner, the 07.26 profile tool only on a personal bot's turns for its owner and the skill
 * read and connector find tools (and 07.41's connect and connections tools) where the API offers them, the 07.17.1.1.2
 * task tools only where the bot may start or control its own long task, the 07.19 HR tools only to the organization's HR agent, so `GET /cell`
 * (the bot's tools in any conversation, for no human) never lists them, while OpenClaw can only run a tool the bot's
 * entry configures
 * (`alsoAllow`) and a turn may only narrow that list (`toolsAllow`).
 *
 * The plugin therefore configures them for every bot the API serves delivered-turn tools to (a non-disabled bot: its
 * snapshot always lists `ocw_agent_card`), and lets each turn decide: the run's `toolsAllow` is still
 * `turn.tools ∩ agent tools`, each tool refuses a turn that does not list it, and the API routes refuse
 * `not_in_turn`. Nothing here widens what any turn may do.
 */

import { RESEARCH_TOOL_NAMES, SEARCH_TOOL_NAMES } from "./agent-channel-protocol.js";

export const BOARD_TOOL_NAME = "ocw_board_card";
/** 07.5-10: `ocw_work_zone_projects`, `ocw_start_work_zone` (work-zone-tools.ts `WORK_ZONE_TOOL_NAMES`). */
const WORK_ZONE_TOOLS = ["ocw_work_zone_projects", "ocw_start_work_zone"] as const;
/**
 * 07.6-20: `ocw_automation_propose` (offered by 07.6-12 to a human holding `automation.create`) and `ocw_record_update`
 * (offered by 07.6-14 only in the thread of a watched card): both decided per turn, never in `GET /cell`.
 */
const AUTOMATION_TOOLS = ["ocw_automation_propose", "ocw_record_update"] as const;
/**
 * 07.7 (D-08, ADR-0027): `ocw_consult_agent`, offered by 07.7-04 only on a channel turn below the chain's depth limit,
 * with at least one bot the `agent.message` decision allows, and never on a turn that starts tainted; never in `GET /cell`.
 */
export const CONSULT_TOOL_NAME = "ocw_consult_agent";
/**
 * 07.15 (PD-03): `ocw_attachment_read`, offered by 07.15-07 only on a delivered turn that lists at least one file it may
 * read (`access: "read"`) while object storage is configured; never in `GET /cell`.
 */
export const ATTACHMENT_TOOL_NAME = "ocw_attachment_read";
/**
 * 07.16 (D-05, PD-09, PD-17): the bot's own Work Zone session tools, offered only on the turns of a bot with an active
 * Work Zone profile (the API decides per delivery); never in `GET /cell`. Declared here, with no imports, because the
 * gate (tool-guard.ts) builds its sets from them while it loads (work-session-tools.ts imports the gate).
 */
export const WORK_SESSION_START_TOOL = "ocw_work_session_start";
export const WORK_SESSION_PROMPT_TOOL = "ocw_work_session_prompt";
export const WORK_SESSION_READ_TOOL = "ocw_work_session_read";
export const WORK_SESSION_STOP_TOOL = "ocw_work_session_stop";
/**
 * 07.17.1.1 (D-01): move one file between the turn's thread and a session the bot started (`/work-sessions/upload`,
 * `/work-sessions/download`). Offered with the four 07.16 tools, never in `GET /cell`. Same values as contracts
 * `BUILTIN_TOOLS.workSessionUpload|workSessionDownload`.
 */
export const WORK_SESSION_UPLOAD_TOOL = "ocw_work_session_upload";
export const WORK_SESSION_DOWNLOAD_TOOL = "ocw_work_session_download";
export const WORK_SESSION_TOOL_NAMES = [
  WORK_SESSION_START_TOOL,
  WORK_SESSION_PROMPT_TOOL,
  WORK_SESSION_READ_TOOL,
  WORK_SESSION_STOP_TOOL,
  WORK_SESSION_UPLOAD_TOOL,
  WORK_SESSION_DOWNLOAD_TOOL,
] as const;
export type WorkSessionToolName = (typeof WORK_SESSION_TOOL_NAMES)[number];
/**
 * 07.17 (D-02, PD-07): `ocw_conversation_open`, offered by 07.17-11 only on the run turn of an automation with fan-out
 * on (one conversation per new item); never on item, wake or person turns, never in `GET /cell`. Same value as the
 * mirror's `CONVERSATION_OPEN_TOOL` (agent-channel-protocol.ts), declared here without imports for the gate's sets.
 */
export const CONVERSATION_OPEN_TOOL = "ocw_conversation_open";
/**
 * 07.23 (D-03, D-12, D-14): `ocw_chat_open`, offered by 07.23-26 only on a personal bot's turns run for its owner (a
 * new agent chat with the owner, for new work); never to a team bot, never in `GET /cell`. Same value as the mirror's
 * `CHAT_OPEN_TOOL` (agent-channel-protocol.ts), declared here without imports for the gate's sets.
 */
export const CHAT_OPEN_TOOL = "ocw_chat_open";
/**
 * 07.24 (D-10, D-31): `ocw_ask`, offered by 07.24-08 on every bot turn with a human (team bots too: the person asked is
 * always the turn's human, decided by the API); never in `GET /cell`. Same value as the mirror's `ASK_TOOL`
 * (agent-channel-protocol.ts), declared here without imports for the gate's sets.
 */
export const ASK_TOOL = "ocw_ask";
export const REACT_TOOL = "ocw_react";
/**
 * 07.24 (D-05, D-31): `ocw_notice`, offered by 07.24-14 only on a personal bot's turns run for its owner; never in
 * `GET /cell`. Same value as the mirror's `NOTICE_TOOL` (agent-channel-protocol.ts), declared here without imports.
 */
export const NOTICE_TOOL = "ocw_notice";
/** ADR-0157: `ocw_watch_report`, offered only on a watch's run; never in `GET /cell`. */
export const WATCH_REPORT_TOOL = "ocw_watch_report";
/** ADR-0198: `ocw_pulse_report`, offered only on a wake of Pulse; never in `GET /cell`. */
export const PULSE_REPORT_TOOL = "ocw_pulse_report";
/** ADR-0198: `ocw_pulse`, the person's own Pulse read and reduced, on their private turns; never in `GET /cell`. */
export const PULSE_TOOL = "ocw_pulse";
/**
 * 07.25 (D-06, D-46): `ocw_file_send`, offered by 07.25-16 on every turn of a bot that may post in the conversation
 * (personal and team, also after outside content, never on the HR-locked turn); never in `GET /cell`. Same value as the mirror's `FILE_SEND_TOOL` (agent-channel-protocol.ts), declared here without
 * imports for the gate's sets.
 */
export const FILE_SEND_TOOL = "ocw_file_send";
/** Private Ask about this turns with at least one readable reference. */
export const CONTEXT_READ_TOOL_NAME = "ocw_context_read";
/**
 * Phase 34 (D-03): the personal WhatsApp tools, offered by the API only on the personal agent's owner turns and the
 * follow-up runs the owner created; never in `GET /cell`. Same values as contracts `BUILTIN_TOOLS.whatsappRead` and
 * `BUILTIN_TOOLS.whatsappDraft` (parity: plugin-contract.test.ts), declared here without imports for the gate's sets.
 */
export const WHATSAPP_READ_TOOL_NAME = "ocw_whatsapp_read";
export const WHATSAPP_DRAFT_TOOL_NAME = "ocw_whatsapp_draft";
/**
 * 07.26 (D-06, D-36): `ocw_profile_propose`, offered only on a personal bot's turns run for its owner (it posts the
 * profile card the owner decides); never in `GET /cell`. Same value as contracts `BUILTIN_TOOLS.profilePropose`
 * (parity: plugin-contract.test.ts), declared here without imports for the gate's sets.
 */
export const DELEGATE_TOOL_NAME = "ocw_delegate_bot";
export const PROFILE_TOOL_NAME = "ocw_profile_propose";
/**
 * 07.26 (D-22, D-36): `ocw_skill_read`, offered on every turn of every bot (personal and team) that lists OCW's skills;
 * never in `GET /cell`. Same value as contracts `BUILTIN_TOOLS.skillRead`, declared here without imports.
 */
export const SKILL_TOOL_NAME = "ocw_skill_read";
/**
 * 07.26 (D-25, D-26, D-36): `ocw_connector_find`, offered on the turns of a bot that may search connectors for the
 * turn's asker (tainted turns included: the route decides); never in `GET /cell`. Same value as contracts
 * `BUILTIN_TOOLS.connectorFind`, declared here without imports.
 */
export const CONNECTOR_FIND_TOOL_NAME = "ocw_connector_find";
/**
 * 07.27 (D-11): `ocw_skill_draft`, offered on the turns of a bot that may draft a skill for the turn's asker (tainted
 * turns included: the route decides and flags the draft, D-12); never in `GET /cell`. Same value as contracts
 * `BUILTIN_TOOLS.skillDraft`, declared here without imports.
 */
export const SKILL_DRAFT_TOOL_NAME = "ocw_skill_draft";
/**
 * 07.41 (D-01, ADR-0115): `ocw_connect` and `ocw_connections`, offered on the turns of a bot that may connect a service
 * for the turn's asker or show and change who uses it (tainted turns included: the route decides, R-05); never in
 * `GET /cell`. Same values as contracts `BUILTIN_TOOLS.connect|connections`, declared here without imports.
 */
export const CONNECT_TOOL_NAME = "ocw_connect";
export const CONNECTIONS_TOOL_NAME = "ocw_connections";
/** 07.44 D-02. The cell mirrors the name, and the Agent Channel decides every draft. */
export const API_DRAFT_TOOL_NAME = "ocw_api_draft";
/**
 * 07.45 (D-23): `ocw_skill_find`, offered only on the turns whose tool list carries it (the API gates it to personal
 * agent turns of a human with `skill.use`); never in `GET /cell`. Same value as contracts `BUILTIN_TOOLS.skillFind`,
 * declared here without imports.
 */
export const SKILL_FIND_TOOL_NAME = "ocw_skill_find";
/**
 * Bootstrap tools in the contracts' `BOOTSTRAP_TOOL_NAMES` order.
 */
export const BOOTSTRAP_TOOL_NAMES = [
  PROFILE_TOOL_NAME,
  SKILL_TOOL_NAME,
  CONNECTOR_FIND_TOOL_NAME,
  SKILL_DRAFT_TOOL_NAME,
  CONNECT_TOOL_NAME,
  CONNECTIONS_TOOL_NAME,
  API_DRAFT_TOOL_NAME,
  SKILL_FIND_TOOL_NAME,
] as const;
/** The personal owner's scheduled work and coordination view. Offered per live turn only. */
export const AUTOMATION_MANAGE_TOOL = "ocw_automation_manage";
export const WORK_STATUS_TOOL = "ocw_work_status";
/** ADR-0129: the owner's existing Work Zone sessions, read and governed. */
export const WORK_ZONE_SESSIONS_TOOL = "ocw_work_zone_read";
export const WORK_ZONE_CONTROL_TOOL = "ocw_work_zone_control";
/** ADR-0150: the person's message answers a card that was already waiting. */
export const APPROVAL_ANSWER_TOOL = "ocw_approval_answer";
/** ADR-0151: messages between people through their agents. Same value as contracts `BUILTIN_TOOLS.teammate`. */
export const TEAMMATE_TOOL = "ocw_teammate";
/** ADR-0185: the person's own computers and folders. Same value as contracts `BUILTIN_TOOLS.computer`. */
export const COMPUTER_TOOL = "ocw_computer";
/** ADR-0161: the person's, HR's and the company's settings, read and proposed. */
export const SETTINGS_TOOL = "ocw_settings";
/** ADR-0173: the owner's mini apps and their rows. Same values as contracts `BUILTIN_TOOLS.apps|appData`. */
export const APPS_TOOL = "ocw_apps";
export const APP_DATA_TOOL = "ocw_app_data";
export const PERSONAL_WORK_TOOL_NAMES = [
  AUTOMATION_MANAGE_TOOL,
  WORK_STATUS_TOOL,
  WORK_ZONE_SESSIONS_TOOL,
  WORK_ZONE_CONTROL_TOOL,
  APPROVAL_ANSWER_TOOL,
  SETTINGS_TOOL,
  APPS_TOOL,
  APP_DATA_TOOL,
] as const;
/**
 * 07.24 (D-18, D-19, D-31): `ocw_reminder_create|list|cancel`, offered by 07.24-31 only on a personal bot's turns run for
 * its owner; never in `GET /cell`. Same values as the mirror's `REMINDER_*_TOOL` (agent-channel-protocol.ts), declared
 * here without imports for the gate's sets.
 */
export const REMINDER_CREATE_TOOL = "ocw_reminder_create";
export const REMINDER_LIST_TOOL = "ocw_reminder_list";
export const REMINDER_CANCEL_TOOL = "ocw_reminder_cancel";
export const REMINDER_TOOL_NAMES = [REMINDER_CREATE_TOOL, REMINDER_LIST_TOOL, REMINDER_CANCEL_TOOL] as const;
/**
 * 07.17.1.1.2 (D-02, PD-07): the bot's own long-task tools. The API offers all three on a turn that may start a task
 * (a person's mention, reply mode, a Work Zone wake or an automation item, outside AI chats, with "Allow long tasks"
 * on) and continue and finish on its task's own turns; never in `GET /cell`. Same values as the mirror's
 * `TASK_TOOL_NAMES` (agent-channel-protocol.ts), declared here without imports for the gate's sets.
 */
export const TASK_START_TOOL = "ocw_task_start";
export const TASK_CONTINUE_TOOL = "ocw_task_continue";
export const TASK_FINISH_TOOL = "ocw_task_finish";
export const TASK_TOOL_NAMES = [TASK_START_TOOL, TASK_CONTINUE_TOOL, TASK_FINISH_TOOL] as const;
/**
 * 07.19 (D-30, PD-19), 07.20 (D-32) and 07.21 (D-27): the HR agent's fourteen tools. The API offers them only on the turns of the organization's HR
 * agent (and every route re-decides that, the asker and the audience); never in `GET /cell`. Same values and order as
 * the mirror's `HR_TOOL_NAMES` (agent-channel-protocol.ts), declared here without imports for the gate's sets.
 */
export const HR_TOOL_NAMES = [
  "ocw_hr_me",
  "ocw_hr_people",
  "ocw_hr_person",
  "ocw_hr_month",
  "ocw_hr_history",
  "ocw_hr_calc",
  "ocw_hr_simulate",
  "ocw_hr_convert",
  "ocw_hr_fx_rate",
  "ocw_hr_propose",
  "ocw_hr_ask",
  "ocw_hr_time",
  "ocw_hr_absences",
  "ocw_hr_profile",
] as const;
/**
 * OCW-007: `ocw_connector_list`, `ocw_connector_call` and `ocw_http_request`. The API offers them per turn, for the turn's
 * human only (07.4-11: a connected account or a granted key this conversation may use), and the routes re-decide every
 * call. The cell-wide snapshot lists them too, but it is not refreshed when a person grants a key to the bot or connects
 * an account, so a turn that offered them lost them here. Same values as connector-tools.ts `CONNECTOR_TOOL_NAMES`,
 * declared here without imports for the gate's sets.
 */
export const CONNECTOR_TURN_TOOL_NAMES = [
  "ocw_connector_list",
  "ocw_connector_call",
  "ocw_http_request",
] as const;
/** Offered only on an eligible event. The factories never run on the host. */
export const MINI_APP_TOOL_NAMES = ["ocw_app_draft", "ocw_app_query", "ocw_app_change"] as const;
const DELIVERED_TURN_TOOL = "ocw_agent_card";

/** The bot's snapshot tools plus the turn-scoped ones it may be offered (only for a bot that is offered any tool). */
export function withTurnScopedTools(tools: readonly string[] | undefined): string[] {
  const list = [...(tools ?? [])];
  if (!list.includes(DELIVERED_TURN_TOOL)) return list;
  for (const name of [
    BOARD_TOOL_NAME,
    ...WORK_ZONE_TOOLS,
    "ocw_work_project_targets",
    "ocw_work_project_create",
    "ocw_work_project_update",
    ...AUTOMATION_TOOLS,
    CONSULT_TOOL_NAME,
    ...CONNECTOR_TURN_TOOL_NAMES,
    ATTACHMENT_TOOL_NAME,
    ...WORK_SESSION_TOOL_NAMES,
    CONVERSATION_OPEN_TOOL,
    CHAT_OPEN_TOOL,
    ASK_TOOL,
    REACT_TOOL,
    NOTICE_TOOL,
    WATCH_REPORT_TOOL,
    PULSE_REPORT_TOOL,
    PULSE_TOOL,
    FILE_SEND_TOOL,
    CONTEXT_READ_TOOL_NAME,
    WHATSAPP_READ_TOOL_NAME,
    WHATSAPP_DRAFT_TOOL_NAME,
    ...BOOTSTRAP_TOOL_NAMES,
    DELEGATE_TOOL_NAME,
    ...MINI_APP_TOOL_NAMES,
    ...REMINDER_TOOL_NAMES,
    ...PERSONAL_WORK_TOOL_NAMES,
    TEAMMATE_TOOL,
    COMPUTER_TOOL,
    ...TASK_TOOL_NAMES,
    "ocw_local_folder",
    ...BACKGROUND_TOOLS,
    ...SEARCH_TOOL_NAMES,
    ...RESEARCH_TOOL_NAMES,
    ...HR_TOOL_NAMES,
  ]) {
    if (!list.includes(name)) list.push(name);
  }
  return list;
}
