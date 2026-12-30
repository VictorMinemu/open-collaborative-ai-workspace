import type { OpenClawPluginApi } from "openclaw/plugin-sdk/channel-core";
import type { AgentChannelClient } from "./api-client.js";
import { registerApiDraftTool } from "./api-draft-tool.js";
import { registerAppTools } from "./app-tools.js";
import { registerAskTool } from "./ask-tool.js";
import { registerAttachmentTools } from "./attachment-tool.js";
import { registerAutomationTool } from "./automation-tool.js";
import { type AutostartGuardDeps, registerAutostartGuard } from "./autostart-guard.js";
import { registerBackgroundTools } from "./background-tools.js";
import { registerBoardTool } from "./board-tool.js";
import { registerBrowserTools } from "./browser-tools.js";
import { registerCardTool } from "./card-tool.js";
import { registerChatOpenTool } from "./chat-open-tool.js";
import { withChatPermission } from "./chat-permission.js";
import { registerComputerTool } from "./computer-tool.js";
import { registerConnectTools } from "./connect-tools.js";
import { registerConnectorFindTool } from "./connector-find-tool.js";
import { registerConnectorTools } from "./connector-tools.js";
import { registerConsultTool } from "./consult-tool.js";
import { registerContextReadTool } from "./context-read-tool.js";
import { registerConversationOpenTool } from "./conversation-open-tool.js";
import { registerDelegationTool } from "./delegation-tool.js";
import { registerFileSendTool } from "./file-send-tool.js";
import { registerHrTools } from "./hr-tools.js";
import { registerLocalFolderTool } from "./local-folder-tool.js";
import { registerMemoryFileTools } from "./memory-files-tool.js";
import { registerMemoryTool } from "./memory-tool.js";
import { registerMiniAppTools } from "./mini-app-tools.js";
import { registerNoticeTool } from "./notice-tool.js";
import { registerProfileTool } from "./profile-tool.js";
import { registerPulseReportTool } from "./pulse-report-tool.js";
import { registerPulseTool } from "./pulse-tool.js";
import { registerReactTool } from "./react-tool.js";
import { registerRecordTool } from "./record-tool.js";
import { registerReminderTools } from "./reminder-tools.js";
import { registerResearchTools } from "./research-tools.js";
import { registerSandboxTools } from "./sandbox-tools.js";
import { registerSearchTools } from "./search-tools.js";
import { registerSkillDraftTool } from "./skill-draft-tool.js";
import { registerSkillFindTool } from "./skill-find-tool.js";
import { registerSkillTool } from "./skill-tool.js";
import { registerTaskTools } from "./task-tools.js";
import { registerTeammateTool } from "./teammate-tool.js";
import { sharedToolGuardClient, type ToolGuard, toolGuard } from "./tool-guard.js";
import { registerWatchReportTool } from "./watch-report-tool.js";
import { registerWebTools } from "./web-tools.js";
import { registerWhatsAppTools } from "./whatsapp-tools.js";
import { registerWorkSessionTools } from "./work-session-tools.js";
import { registerWorkZoneTools } from "./work-zone-tools.js";
import { registerWorkspaceTools } from "./workspace-tools.js";

/**
 * The plugin's full-runtime registrations (`defineChannelPluginEntry({ registerFull })`, run in "full" and
 * "tool-discovery"): our tools `ocw_memory_save` (D-10), `ocw_memory_list|read|write|propose` (07.2-07),
 * `ocw_agent_card` (06-14), `ocw_board_card` (07.1-13), the per-member connector and keychain tools (07.4-09), the
 * Work Zone proposal tools `ocw_work_zone_projects|ocw_start_work_zone` (07.5-10), the bot's own Work Zone session tools
 * `ocw_work_session_start|prompt|read|stop` (07.16, work-session-tools.ts), the confined sandbox and browser
 * tools `ocw_sandbox_*` / `ocw_browser_*` (07.8, sandbox-tools.ts, browser-tools.ts), the 07.15 read tool
 * `ocw_attachment_read` (attachment-tool.ts), the 07.6 tools
 * `ocw_automation_propose` (automation-tool.ts) and `ocw_record_update` (record-tool.ts), the 07.7 consult tool
 * `ocw_consult_agent` (consult-tool.ts), the 07.17 fan-out tool `ocw_conversation_open` (conversation-open-tool.ts),
 * the 07.23 personal bot's chat-open tool `ocw_chat_open` (chat-open-tool.ts), the 07.24 question tool `ocw_ask`
 * (ask-tool.ts), personal bot's notice tool `ocw_notice` (notice-tool.ts), a watch's `ocw_watch_report` (watch-report-tool.ts) and reminder tools
 * `ocw_reminder_create|list|cancel` (reminder-tools.ts), the 07.25 file tool `ocw_file_send` (file-send-tool.ts),
 * the 07.26 bootstrap tools `ocw_profile_propose` (profile-tool.ts), `ocw_skill_read` (skill-tool.ts) and
 * `ocw_connector_find` (connector-find-tool.ts), the 07.27 skill draft tool `ocw_skill_draft` (skill-draft-tool.ts),
 * the 07.45 catalog skill find `ocw_skill_find` (skill-find-tool.ts),
 * the 07.17.1.1.2 long-task tools `ocw_task_start|continue|finish` (task-tools.ts), the HR agent's fourteen
 * `ocw_hr_*` tools (07.19-07.21, `HR_TOOL_NAMES`, hr-tools.ts), and the restart-loop breaker guard on
 * `gateway_start` (autostart-guard.ts; fired from the boot registry, which is "full"). OpenClaw resolves plugin tools
 * from the boot registry or a tool-discovery load, both of which run this. The call-time tool gate is NOT here: it
 * must also exist in the non-activated registry agent turns run with (register-capabilities.ts). Kept out of
 * index.ts so it is testable without the OpenClaw runtime.
 */
export function registerFull(
  host: OpenClawPluginApi,
  guard: ToolGuard = toolGuard,
  client: () => AgentChannelClient | null = sharedToolGuardClient,
  autostart: AutostartGuardDeps = {},
): void {
  // ADR-0150: tools that may post a card also say which message of the person already allowed the action.
  const api = withChatPermission(host, guard);
  registerMemoryTool(api, { guard, client });
  registerMemoryFileTools(api, { guard, client });
  registerCardTool(api, { guard, client });
  registerBoardTool(api, { guard, client });
  registerConnectorTools(api, { guard, client });
  registerWorkZoneTools(api, { guard, client });
  registerWorkSessionTools(api, { guard, client });
  registerSandboxTools(api, { guard, client });
  registerBrowserTools(api, { guard, client });
  registerAttachmentTools(api, { guard, client });
  registerWebTools(api, { guard, client });
  registerLocalFolderTool(api, { guard, client });
  registerSearchTools(api, { guard, client });
  registerResearchTools(api, { guard, client });
  registerAutomationTool(api, { guard, client });
  registerRecordTool(api, { guard, client });
  registerConsultTool(api, { guard, client });
  registerConversationOpenTool(api, { guard, client });
  // 07.23 (D-03): personal bots open a chat with their owner; the API decides.
  registerChatOpenTool(api, { guard, client });
  // 07.24 (D-10, D-05, D-31): any bot asks the turn's human with buttons; personal bots notify their owner. The API decides.
  registerAskTool(api, { guard, client });
  registerReactTool(api, { guard, client });
  registerNoticeTool(api, { guard, client });
  // ADR-0157: a watch's run says what it found; the API decides what is told.
  registerWatchReportTool(api, { guard, client });
  registerPulseReportTool(api, { guard, client });
  registerPulseTool(api, { guard, client });
  // 07.25 (D-06, D-46): any bot attaches a text file it wrote to its reply. The API decides.
  registerFileSendTool(api, { guard, client });
  // 07.26 (D-06, D-22, D-25, D-36): personal agents propose their owner's profile card; any bot reads OCW's listed skills
  // and searches for a connector the person names. Thin callers: the API decides each call.
  registerProfileTool(api, { guard, client });
  registerSkillTool(api, { guard, client });
  registerContextReadTool(api, { guard, client });
  // Phase 34 (D-03): a personal agent reads its owner's allowed WhatsApp chats and drafts what the owner decides.
  // Thin callers: offered only on turns whose tool list carries them; the API decides each call.
  registerWhatsAppTools(api, { guard, client });
  registerConnectorFindTool(api, { guard, client });
  // 07.27 (D-11): any bot drafts a skill for the turn's asker as a card they save. Thin caller: the API decides.
  registerSkillDraftTool(api, { guard, client });
  // 07.41 (D-01, ADR-0115 §2): any bot connects a service the person names, or shows and changes who uses it, through
  // a card the person taps. Thin callers: the API runs the fixed pipeline and decides each call.
  registerConnectTools(api, { guard, client });
  registerApiDraftTool(api, { guard, client });
  // 07.45 (D-23): a personal agent finds OCW catalog skills for its owner and the API may post one suggestion card.
  // Thin caller: offered only on turns whose tool list carries it; the API decides each call.
  registerSkillFindTool(api, { guard, client });
  registerDelegationTool(api, { guard, client });
  registerMiniAppTools(api, { guard, client });
  // 07.24 (D-19): personal bots set, list and cancel their owner's reminders and scheduled tasks. The API decides.
  registerReminderTools(api, { guard, client });
  registerWorkspaceTools(api, { guard, client });
  registerTeammateTool(api, { guard, client }); // ADR-0151
  registerComputerTool(api, { guard, client }); // ADR-0185
  registerAppTools(api, { guard, client }); // ADR-0173
  registerTaskTools(api, { guard, client });
  registerBackgroundTools(api, { guard, client });
  registerHrTools(api, { guard, client });
  registerAutostartGuard(api, autostart);
}
