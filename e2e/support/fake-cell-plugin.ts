// The confined tools' names and refusal codes come from the contracts' source (07.8-08: shared markers, never copied
// strings). A relative import keeps this file free of package dependencies, so Playwright specs can load it too.
import { createHash, randomUUID } from "node:crypto";
import {
  type AgentChannelLocalFolderResult,
  localFolderCall,
} from "../../apps/openclaw-channel/src/agent-channel-protocol.js";
import { createAgentChannelClient } from "../../apps/openclaw-channel/src/api-client.js";
import type { AgentTurnUsage } from "../../packages/contracts/src/agent-chains";
import {
  AgentChannelChatTitle,
  AgentChannelCompactionResult,
  AgentChannelEventTypes,
  AgentChannelMemoryListResponse,
  AgentChannelMemoryProposeResponse,
  AgentChannelMemoryReadResponse,
  AgentChannelMemoryWriteResponse,
  AgentExternalEvent,
  AgentTurnSteerEvent,
  ExternalClaimResult,
  ExternalResult,
  type MentionModel,
} from "../../packages/contracts/src/agent-channel";
import {
  AgentChannelChatOpen,
  AgentChatEmojiKey,
  CHAT_OPEN_SENTENCES,
  ChatOpenRefusal,
} from "../../packages/contracts/src/agent-chats";
import {
  AgentChannelSettings,
  AgentChannelSettingsResponse,
} from "../../packages/contracts/src/agent-settings";
import { AgentChannelApps, AppToolName, AppToolReply } from "../../packages/contracts/src/app-tools";
import {
  AgentChannelAutomationManage,
  AgentChannelAutomationManageResponse,
  AgentChannelReminderCancel,
  AgentChannelReminderCancelResponse,
  AgentChannelReminderCreate,
  AgentChannelReminderCreateResponse,
  AgentChannelReminderList,
  AgentChannelReminderListResponse,
  REMINDER_TOOL_SENTENCES,
} from "../../packages/contracts/src/automations";
import {
  AgentChannelWorkStatus,
  AgentChannelWorkStatusResponse,
} from "../../packages/contracts/src/background";
import { BACKGROUND_TOOLS } from "../../packages/contracts/src/background-tasks";
import {
  BROWSER_TOOL_NAMES,
  BUILTIN_TOOLS,
  HR_TOOL_NAMES,
  type HrToolName,
  SANDBOX_TOOL_NAMES,
  TASK_TOOL_NAMES,
  type TaskToolName,
  type TurnAttachment,
  type TurnImportReview,
  type TurnInvokedSkill,
  type TurnMemoryFile,
  type TurnOnboardingBlock,
  type TurnSkillSummary,
  WORK_SESSION_TOOL_NAMES,
} from "../../packages/contracts/src/bot-capabilities";
import type { AboutContext, BotEffort, SteerOutcome } from "../../packages/contracts/src/bot-chat";
import {
  AgentChannelResearchFinish,
  AgentChannelResearchNote,
  AgentChannelResearchPlan,
  AgentChannelResearchResponse,
  AgentChannelResearchStart,
  type TurnResearch,
} from "../../packages/contracts/src/bot-tasks";
import { BrowserRefusal } from "../../packages/contracts/src/browser";
import {
  AgentChannelApprovalAnswer,
  AgentChannelApprovalAnswerResponse,
  CHAT_CONSENT_HEADER,
} from "../../packages/contracts/src/chat-consent";
import {
  AgentChannelConnect,
  AgentChannelConnections,
  AgentChannelConnectionsResponse,
  AgentChannelConnectResponse,
} from "../../packages/contracts/src/connect";
import {
  AgentChannelConnectorFind,
  AgentChannelConnectorFindResponse,
  CONNECTOR_FIND_SENTENCES,
  ConnectorFindModelItem,
  type ConnectorFindModelResult,
} from "../../packages/contracts/src/connectors";
import { AgentChannelDelegate, DelegateResult } from "../../packages/contracts/src/delegation";
import {
  AgentChannelFileSend,
  AgentChannelFileSendResponse,
  FILE_SEND_SENTENCES,
} from "../../packages/contracts/src/files";
import {
  AgentChannelProfilePropose,
  AgentChannelProfileProposeResponse,
  PROFILE_SENTENCES,
} from "../../packages/contracts/src/memory";
import {
  AgentChannelNotice,
  AgentChannelNoticeResponse,
  NOTICE_SENTENCES,
} from "../../packages/contracts/src/notices";
import {
  AgentChannelAsk,
  AgentChannelAskResponse,
  ASK_SENTENCES,
} from "../../packages/contracts/src/questions";
import { SandboxRefusal } from "../../packages/contracts/src/sandbox";
import {
  AgentChannelMemorySearch,
  AgentChannelMemorySearchResponse,
  AgentChannelRecall,
  AgentChannelRecallResponse,
  AgentChannelSearch,
  AgentChannelSearchResponse,
} from "../../packages/contracts/src/search";
import {
  AgentChannelSkillDraft,
  AgentChannelSkillDraftResponse,
  AgentChannelSkillRead,
  AgentChannelSkillReadResponse,
  SKILL_SENTENCES,
} from "../../packages/contracts/src/skills";
import {
  AgentChannelWebRead,
  AgentChannelWebReadResponse,
  AgentChannelWebSearch,
  AgentChannelWebSearchResponse,
  webSearchStatusSentence,
} from "../../packages/contracts/src/web-research";
import {
  AgentChannelWorkZoneControl,
  AgentChannelWorkZoneControlResponse,
  AgentChannelWorkZoneSessions,
  AgentChannelWorkZoneSessionsResponse,
} from "../../packages/contracts/src/work-zone-control";
import { type BackgroundCell, backgroundCall } from "./background-cell";

/**
 * Fake OpenClaw cell plugin — a test double that speaks the Agent Channel API v1 exactly like
 * `apps/openclaw-channel` does (see 01-AGENT-CHANNEL-API.md), without OpenClaw or a model.
 * Dependency-free (Node 24 global fetch + WebSocket) so API integration tests, Playwright specs and CI
 * scripts can all reuse it.
 *
 *   const plugin = new FakeCellPlugin({ apiUrl, token, autoAck: true, autoReply: true });
 *   await plugin.start();            // GET /cell, acks bots, opens /ws, subscribes live
 *   await plugin.waitFor((e) => e.type === "agent.mention.v1");
 *   await plugin.stop();
 *
 * Attachments (07.15-09): `[[call ocw_attachment_read {"attachmentId":"{{attachment:1}}"}]]` reads the turn's second
 * listed file through `POST /agent-channel/v1/attachments/read` (any tool's `{{attachment:N}}` argument becomes that
 * file's id; an index outside the list is not sent and reads `refused (not_found)`), and a turn that lists files ends its
 * reply with ` [attachments: <name>:<access>,…]`.
 *
 * Bot Work Zone sessions (07.16-21, PD-26): `[[call ocw_work_session_start {"projectId":"…","prompt":"…"}]]` (and
 * `_prompt`, `_read`, `_stop`) posts exactly the plugin's body to `POST /agent-channel/v1/work-sessions/<verb>`; an
 * `agent.work_session.v1` wake is answered on the session's card (`Done: …`, `Needs approval: …`, `<transition>: …`).
 *
 * Automation fan-out (07.17-18, PD-22), only for a spec that sets the hooks: a run turn offered `ocw_conversation_open`
 * lists the spec's connector (`fanOutFor`; an organization server `GET /cell` renders is called by the cell itself after
 * `POST /tool-calls`, any other through `ocw_connector_call`) and opens one conversation per id through `POST
 * /agent-channel/v1/conversations/open` (exactly the plugin's body); an `agent.automation_item.v1` turn runs
 * `itemCallsFor` in the item's thread; a `turn_done` wake in such a thread runs `wakeCallsFor` and mentions the item's
 * escalation. Like the plugin's board tool, a tainted or session-read turn never reads the board: it moves its thread's
 * card at the version it last saw (1 for a just-opened card) and retries one 409 at the current version.
 *
 * Long tasks (07.17.1.1.2-13, D-02, D-14, PD-17): `[[call ocw_task_start {"goal":"…"}]]` (and `ocw_task_continue`,
 * `ocw_task_finish`) posts exactly the plugin's body (`eventId`, `agentId` and the tool's own fields) to `POST
 * /agent-channel/v1/tasks/<verb>`, each at most once per turn; an `agent.task.v1` turn runs `taskCallsFor` on the task
 * card, in the task's thread; a turn whose continue answered `quiet: true` posts no reply; with `autoDone` every turn
 * offered a task tool and every task turn reports `/turns/:eventId/done`.
 *
 * HR tools (07.19-10, D-30, PD-18): `[[call ocw_hr_calc {"personId":"…"}]]` (and the other thirteen `ocw_hr_*`) posts
 * exactly the plugin's body (`eventId`, `agentId` and the tool's own fields; `change` and `propose` unchanged) to `POST
 * /agent-channel/v1/hr/<verb>` and relays the API's `text` verbatim; a refusal reads `refused (<code>)`.
 *
 * Agent section (07.23-31, D-02, D-03, D-09): an `agent_chat` mention is answered flat in that chat, like a DM;
 * `[[call ocw_chat_open {"title":"…","emoji":"…","message":"…"}]]` posts exactly the plugin's body (`eventId`,
 * `agentId`, a key bound to the title and message, `title`, the `emoji` only when it is a key of the list, `message`) to
 * `POST /agent-channel/v1/chats/open` and reads `Opened chat «title».` or the contracts' refusal sentence; every typing
 * post names its turn (`eventId`); with `autoDone` every answered turn reports `/turns/:eventId/done`, like the plugin
 * since 07.23-06. A held turn (`holdAgents`) with `afterStop` types for its turn and, on `agent.turn_stop.v1`, tries one
 * tool call and one post for it (the API must refuse both), records the answers (`stopProbes()`), types off and reports
 * done `stopped`; without `afterStop` a stop of a held turn only reports done `stopped` (with `autoDone`).
 *
 * Approvals and notices (07.24-12, D-10, D-19): `[[call ocw_ask {"question":"…","options":["…","…"]}]]`,
 * `[[call ocw_notice {"text":"…"}]]`, `[[call ocw_reminder_create {"kind":"notice","name":"…","when":{…}}]]`,
 * `[[call ocw_reminder_list {}]]` and `[[call ocw_reminder_cancel {"automationId":"…"}]]` each post exactly the plugin's
 * body (the tool's own keys, any other key of the model dropped, plus the turn's `eventId` and `agentId`) to
 * `POST /agent-channel/v1/questions`, `/notices`, `/reminders`, `/reminders/list` and `/reminders/cancel`, so the real
 * API decides; a body the contracts' schema refuses is not sent (`refused (bad_args)`). They read `Asked: <question>`,
 * `Noticed.` (`Not delivered.` when nothing was written), `created <automationId>` or `proposed <approvalId>`, `<n> reminders` and `Cancelled.`, the contracts'
 * fixed sentence for an in-band refusal (never the API's text), else `refused (<code>)`. Logs: `askRequests`,
 * `noticeRequests`, `reminderRequests`.
 *
 * Files (07.25-19, D-06): `[[call ocw_file_send {"name":"report.md","content":"…"}]]` posts exactly the plugin's body
 * (`{ eventId, agentId, name, content }`, any other key of the model dropped) to `POST /agent-channel/v1/files/send`
 * and reads `Sent <name>.` (the name the API stored), the contracts' `FILE_SEND_SENTENCES` for an in-band refusal, else
 * `refused (<code>)`; a name the contracts refuse (`a/b.md`) is `refused (bad_args)` and nothing is sent. Log:
 * `fileSendRequests`. `[[call ocw_sandbox_share …]]` keeps its own route (`/sandbox/share`).
 *
 * Bootstrap and connect (07.26-17, D-03, D-08, D-22, D-25, D-26, D-36): `[[call ocw_profile_propose {"agentName":"…",
 * "sections":{…}}]]`, `[[call ocw_skill_read {"name":"about-ocw","file":"SKILL.md"}]]` and `[[call ocw_connector_find
 * {"query":"Holded"}]]` post exactly the plugin's body (the tool's own keys, any other key of the model dropped, plus the
 * turn ids each strict body takes: `eventId` for the profile and the skill, `eventId` and `agentId` for the find) to
 * `POST /agent-channel/v1/profile/propose`, `/skills/read` and `/connectors/find`, so the real API decides. They read
 * `Proposed profile.`, `Read <name>/<file>.` and `Found: catalog [names] · directory [names] · registry <state> [names] ·
 * keys [labels]`, the contracts' sentence for an in-band refusal, else `refused (<code>)`. Logs: `profileRequests`,
 * `skillRequests`, `connectorFindRequests` (the find answer exactly as received, never filtered: D-26's proof surface).
 * `onboardingAnswer` is the interview persona hook (it runs only on turns carrying `turn.onboarding`; e2e/support/
 * onboarding.ts's `answerInterview` builds one), and `turnContextSuffix` also prints the 07.26 turn blocks, each only
 * when present.
 *
 * Skills (07.27-20, D-11, D-22, D-31, D-32, D-38): `[[call ocw_skill_draft {"name":"…","description":"…","body":"…"}]]`
 * posts exactly the plugin's body (the tool's own keys plus the turn's `eventId`, parsed by the contracts'
 * `AgentChannelSkillDraft`; a body it refuses sends nothing: `refused (bad_args)`) to `POST /agent-channel/v1/skills/
 * draft` and reads `Drafted <name>.`, the contracts' `SKILL_SENTENCES` for an in-band refusal, else `refused (<code>)`
 * (log: `skillDraftRequests`). The persona drafts by itself on a turn offered `ocw_skill_draft` whose person (never a
 * bot) writes "make a skill from this" (`FAKE_SKILL_DRAFT`, or `skillDraftFor`), or "update the skill <uuid>" (the
 * same draft as an update of that skill, changelog "Added the follow-up rule"; without a uuid it answers "Which
 * skill?"), unless the message already carries an `ocw_skill_draft` directive. `ocw_skill_read` also sends `offset` and
 * `toSandbox`. An `agent.conversation_compact.v1` is answered `POST /agent-channel/v1/compactions/<compactionId>/result
 * { outcome }` after `compactDelayMs` (default 200 ms, outcome `compactOutcome`, default `done`; log:
 * `compactionResults`). A turn carrying `invokedSkill` gets a reply starting "Used <name>." (the skill's text is never
 * echoed), and `turnContextSuffix` adds ` [more installed: N]`, ` [required: …]` and ` [invoked: name@version]`, each
 * only when the turn carries it.
 */

type ExternalStep = "claim" | "generate";
type ExternalBarrier = (step: ExternalStep) => Promise<boolean>;
type ExternalPost = (route: string, body: unknown) => Promise<{ status: number; body: unknown }>;
export async function externalTurn(
  value: unknown,
  connectionId: string,
  send: ExternalPost,
  allow: ExternalBarrier = async () => true,
) {
  const parsed = AgentExternalEvent.safeParse(value);
  if (!parsed.success || Date.parse(parsed.data.expiresAt) <= Date.now()) return "refused" as const;
  const { eventId, agentId, generationId } = parsed.data;
  try {
    if (!(await allow("claim"))) return "stopped" as const;
    const res = await send("/external/claim", { version: 1, connectionId, eventId, agentId, generationId });
    if (res.status !== 200) return "refused" as const;
    const claim = ExternalClaimResult.parse(res.body);
    if (claim.state !== "claimed") return claim.state;
    if (!(await allow("generate")) || Date.parse(claim.expiresAt) <= Date.now()) return "stopped" as const;
    const result = await send("/external/generate", {
      version: 1,
      connectionId,
      operationId: claim.operationId,
    });
    return result.status === 200 ? ExternalResult.parse(result.body).state : ("refused" as const);
  } catch {
    return "unknown" as const;
  }
}
export interface FakeCellEvent {
  seq: number;
  type: string;
  data: Record<string, unknown> & { seq: number; type?: string };
}

export interface FakeCellAgent {
  id: string;
  handle: string;
  displayName: string;
  status: string;
  modelRef: string;
  instructions: string;
}

export interface FakeCellSnapshot {
  protocolVersion: number;
  cellId: string;
  organizationId: string;
  topic: string;
  lastSeq: number;
  agents: FakeCellAgent[];
  providers: Array<{
    id: string;
    kind: string;
    api: string;
    baseUrl: string;
    apiKey: string | null;
    models: string[];
  }>;
  subscriptions?: Array<{ id: string; kind: string; runtimeProvider: string; models: string[] }>;
  /** Org-enabled MCP servers with their header VALUES (cell token only, 03.1-10). */
  mcpServers?: Array<{
    id: string;
    safeName: string;
    transport: string;
    url: string;
    headers: Array<{ name: string; envName: string; value: string }>;
    tools: string[];
  }>;
}

export interface MentionPayload {
  model?: MentionModel;
  effort?: BotEffort;
  aboutContext?: AboutContext[];
  eventId: string;
  seq: number;
  agent: { id: string; handle: string; displayName: string };
  conversation: { id: string; kind: string; name: string | null };
  thread: { rootMessageId: string };
  message: { id: string; text: string; author: { kind: string; id: string; displayName: string } };
  threadHistory: Array<{
    id: string;
    author: { kind: string; id: string; displayName: string };
    text: string;
  }>;
  roster: Array<{ kind: string; id: string; displayName: string }>;
  /** What this bot may do for this human on this turn (03.1-03); absent = no tools (fail closed). */
  turn?: {
    privateBotChat?: boolean;
    delegationVersion?: number;
    tools: string[];
    localFolder?: { rights: string[] };
    memory?: Array<{ id: string; text: string; createdAt: string }>;
    /**
     * 07.2 memory files injected in the turn (at most three since 07.26, D-53); 07.26 (D-08) marks the owner's confirmed
     * `PROFILE.md` with `role: "profile"`, listed first.
     */
    memoryFiles?: TurnMemoryFile[];
    /** 07.26 (D-03, D-04): present only on the owner's interview turns: the `onboarding` skill and the person context. */
    onboarding?: TurnOnboardingBlock;
    /**
     * 07.26 (D-22): the listed system skills (name and description) `ocw_skill_read` may read. 07.27 (D-22): every
     * listed skill (at most 30, required ones first, marked `required`).
     */
    skills?: TurnSkillSummary[];
    /** 07.27 (D-22): installed skills the turn does not list (only counted). */
    moreInstalled?: number;
    /** 07.27 (D-25, D-31): the skill the person invoked with `/name` for this turn, its delivered `SKILL.md`. */
    invokedSkill?: TurnInvokedSkill;
    /** 07.26 (D-18): present only on the import turn: the import, its source label and the files it wrote. */
    importReview?: TurnImportReview;
    now?: { iso: string; timeZone: string; local: string } | null;
    /**
     * Tools withheld from this turn and why (06-10). `member_account` (07.4 D-03) names the connector or key whose
     * account stays private here, so the persona can link to the share page (UI-SPEC R7).
     */
    withheld?: Array<{
      tool: string;
      reason: string;
      resource?: { kind: "connector" | "vault_item"; id: string; name: string };
    }>;
    /**
     * Per-tool gate flags (03.1, 07.5 D-01). `approval` set = the tool has an approval policy for this bot and this
     * human: the gate sends the call's full `arguments` to `/tool-calls` (never for any other tool).
     */
    toolFlags?: Record<
      string,
      { untrustedOutput: boolean; sideEffecting: boolean; approval?: "always" | "when_tainted" }
    >;
    /** 07.7: present only when the turn is offered `ocw_consult_agent` (the bots it may ask here). */
    consult?: {
      chainId: string | null;
      depth: number;
      targets: Array<{ id: string; handle: string; displayName: string; description: string | null }>;
    };
    /** 07.7 D-09: the turn starts tainted (e.g. a consult reply after the consulted bot read web content). */
    tainted?: boolean;
    /**
     * 07.15 D-02: the files of the messages this turn reads (metadata only); absent on turns without files. Directives
     * name them by position (`{{attachment:N}}`), and the reply lists them (`turnAttachmentsSuffix`).
     */
    attachments?: TurnAttachment[];
    /** 07.17.1.1.2 (PD-16): the bot's active task in this thread (its notes, the platform's numbers). */
    task?: {
      taskId: string;
      status: string;
      goal: string;
      progress: string | null;
      nextStep: string | null;
      turnsUsed: number;
      maxTurns: number;
      research?: TurnResearch;
    };
  };
  /** 07.7 D-01: the turn answers a question another bot asked (the asking bot, its chain and this hop's depth). */
  origin?: Record<string, unknown>;
}

/**
 * `agent.consult_reply.v1` (07.7-06): built like a mention of the asking bot in the hop's thread; `message` is the
 * consulted bot's answer (or the question again when it failed or timed out).
 */
export interface ConsultReplyPayload extends MentionPayload {
  consultReply: {
    chainId: string;
    hopId: string;
    target: { id: string; handle: string; displayName: string };
    mode: "consult" | "handoff";
    outcome: "answered" | "failed" | "timed_out";
    answerMessageId: string | null;
  };
}

/**
 * `agent.card_action.v1` (06-13, 07.5-06): built like a mention of the bot on its card's message. For an approved
 * `tool.call` grant (07.5 D-02) `cardAction.grant` names the tool and its canonical arguments, to call exactly once.
 */
export interface CardActionPayload extends MentionPayload {
  cardAction: {
    messageId: string;
    kind: string;
    title: string;
    outcome: "approved" | "denied";
    decidedBy?: { id: string; displayName: string };
    grant?: { tool: string; arguments: string; useBy: string };
    /** The decider's note (07.5-11), absent without one. */
    note?: string;
    /**
     * 07.41 (D-02 station 8): the asker finished a `connect` card's sign-in; the service and the account label the
     * request named (null without one). The bot's original request continues in this turn.
     */
    connected?: { service: string; label: string | null };
  };
}

/**
 * `agent.automation_run.v1` (07.6-06, D-03): built like a mention of the bot on the run's anchor (the platform's run
 * card), authored by the run-as person; the standing order and any outside content travel in their own block.
 */
export interface AutomationRunPayload extends MentionPayload {
  automationRun: {
    automationId: string;
    runId: string;
    name: string;
    trigger: "schedule" | "webhook" | "mail" | "manual";
    instructions: string;
    inbound: {
      source: "webhook" | "mail";
      title: string;
      text: string;
      from: string | null;
      receivedAt: string;
    } | null;
  };
}

/** `agent.automation_item.v1` (07.17-17, D-04): a fan-out run opened this thread for an item; a tainted turn in it. */
export const AUTOMATION_ITEM_EVENT = "agent.automation_item.v1";

/**
 * `agent.automation_item.v1` (07.17 D-04, PD-09): built like a mention of the bot on the opened root (the card or the
 * channel message), authored by the run-as person, tainted from the start. The item travels only in `automationItem`.
 */
export interface AutomationItemPayload extends MentionPayload {
  automationItem: {
    automationId: string;
    runId: string;
    itemId: string;
    name: string;
    instructions: string;
    item: { title: string; text: string; openedAt: string };
    escalation: Array<{ kind: "user" | "unit"; id: string; handle: string; displayName: string }>;
  };
}

/** One simulated tool call (a `[[call …]]` directive, or what a spec's hook decides). */
export type SimulatedCall = { tool: string; args: Record<string, unknown> };

export type ResearchStep = "plan" | "sources" | "finish";
type ResearchEvidence = { source: string; quote: string; archive?: string };

/** Only URLs on the isolated fake. A reporter may cite a server source id, never a manufactured web origin. */
export function fakeWebUrl(name: string): string {
  const origin = new URL(process.env.OCW_E2E_FAKE_URL ?? "http://127.0.0.1:4291");
  if (
    origin.protocol !== "http:" ||
    origin.hostname !== "127.0.0.1" ||
    origin.username ||
    origin.password ||
    !/^[a-z\d][a-z\d.-]*\/?$/iu.test(name) ||
    name.includes("..")
  )
    throw new Error("Expected the isolated fake and a web fixture name");
  return new URL(`/web/pages/${name}`, origin).href;
}

// Only submit text that arrived with this read. The API verifies every note against the cached page.
const FIXTURE_QUOTES = [
  "La Ley de Costas regula la determinación, protección, utilización y policía del dominio público marítimo-terrestre.",
  "The amendment passed with 161 votes in favour.",
  "Clara Campoamor defendió el sufragio femenino en las Cortes de 1931.",
];
function researchReport({ source, quote, archive }: ResearchEvidence): string {
  return [
    "## Summary",
    `The published text gives the scope of the measure. [${source}]`,
    "## Findings",
    `- Verified: "${quote}" [${source}]`,
    `- Supported: An archived record was also consulted. [${archive ?? source}]`,
    `- Inferred: The scope needs to be read in its historical context. [${source}]`,
    `- Unresolved: "The same rule applied everywhere without exception." [${source}]`,
    "## Contradictions",
    "The available records do not establish that all local rules were the same.",
    "## Unresolved",
    "When did each local authority apply the measure?",
    "Further reading https://unverified.invalid/typed-link",
  ].join("\n\n");
}

const SEARCH_CALLS = {
  [BUILTIN_TOOLS.ocwWebSearch]: ["/web/search", AgentChannelWebSearch, AgentChannelWebSearchResponse],
  [BUILTIN_TOOLS.ocwWebRead]: ["/web/read", AgentChannelWebRead, AgentChannelWebReadResponse],
  [BUILTIN_TOOLS.search]: ["/search", AgentChannelSearch, AgentChannelSearchResponse],
  [BUILTIN_TOOLS.recall]: ["/search/recall", AgentChannelRecall, AgentChannelRecallResponse],
  [BUILTIN_TOOLS.memorySearch]: [
    "/search/memory",
    AgentChannelMemorySearch,
    AgentChannelMemorySearchResponse,
  ],
  [BUILTIN_TOOLS.researchStart]: ["/research/start", AgentChannelResearchStart, AgentChannelResearchResponse],
  [BUILTIN_TOOLS.researchPlan]: ["/research/plan", AgentChannelResearchPlan, AgentChannelResearchResponse],
  [BUILTIN_TOOLS.researchNote]: ["/research/note", AgentChannelResearchNote, AgentChannelResearchResponse],
  [BUILTIN_TOOLS.researchFinish]: [
    "/research/finish",
    AgentChannelResearchFinish,
    AgentChannelResearchResponse,
  ],
} as const;
type SearchTool = keyof typeof SEARCH_CALLS;
type SearchAnswer = ReturnType<(typeof SEARCH_CALLS)[SearchTool][2]["parse"]>;
const isSearchTool = (name: string): name is SearchTool => Object.hasOwn(SEARCH_CALLS, name);
const webQuery = (text: string) =>
  /^search the web for (.+)$/imu.exec(text.trim().replace(/^@\S+\s+/u, ""))?.[1]?.trim();

function searchPersona(m: MentionPayload): SimulatedCall[] {
  if (m.message.author.kind !== "user") return [];
  const text = m.message.text.trim().replace(/^@\S+\s+/u, "");
  const research = /^research(?: (deeply|quickly))?:\s*(.+)$/iu.exec(text);
  if (research) {
    const speed = research[1]?.toLowerCase();
    return [
      {
        tool: BUILTIN_TOOLS.researchStart,
        args: {
          question: research[2],
          depth: speed === "deeply" ? "deep" : speed === "quickly" ? "quick" : "standard",
        },
      },
    ];
  }
  for (const [prefix, tool] of [
    ["search the workspace for ", BUILTIN_TOOLS.search],
    ["recall ", BUILTIN_TOOLS.recall],
    ["search memory for ", BUILTIN_TOOLS.memorySearch],
  ] as const) {
    if (text.toLowerCase().startsWith(prefix)) return [{ tool, args: { query: text.slice(prefix.length) } }];
  }
  const search = /^search the web for (.+?)(?:\r?\nread (S[1-9]\d{0,3}))?$/iu.exec(text);
  const read = search?.[2] ?? /^read (S[1-9]\d{0,3}|https?:\/\/\S+)$/iu.exec(text)?.[1];
  if (!search && !read) return [];
  // Source ids last for one mention. Reissue this human's last search in a new turn before using an id again.
  const sourceId = read && /^s\d+$/iu.test(read) ? read.toUpperCase() : undefined;
  const previous =
    sourceId && !search
      ? m.threadHistory.findLast(
          (line) =>
            line.author.kind === "user" && line.author.id === m.message.author.id && webQuery(line.text),
        )
      : undefined;
  const query = search?.[1] ?? (previous && webQuery(previous.text));
  if (sourceId && (!query || !m.turn?.tools.includes(BUILTIN_TOOLS.ocwWebSearch))) return [];
  const calls: SimulatedCall[] = [];
  if (query) {
    // The persona tags this short biographical lookup explicitly. The API chooses and calls the providers.
    // The engine probes are news queries. They never rest an unrelated direct source for a later journey.
    const kind = /^Clara Campoamor$/iu.test(query)
      ? { kind: "quick_fact" }
      : /\bzq(?:blocked|engines)\b/iu.test(query)
        ? { kind: "news" }
        : {};
    calls.push({ tool: BUILTIN_TOOLS.ocwWebSearch, args: { queries: [query], ...kind } });
  }
  if (read) calls.push({ tool: BUILTIN_TOOLS.ocwWebRead, args: { targets: [sourceId ?? read] } });
  return calls;
}

/** `agent.task.v1` (07.17.1.1.2 D-02): the platform delivers the next turn of the bot's own task. */
export const TASK_EVENT = "agent.task.v1";

/**
 * `agent.task.v1` (07.17.1.1.2 PD-11): built like a mention of the bot on its task card (`message.id` = the card,
 * `message.author` = the person the task runs for, `message.text` = the server's sentence, never directives), with
 * `turn.task` and why the turn came.
 */
export interface TaskEventPayload extends MentionPayload {
  task: {
    taskId: string;
    reason: "continue" | "timer" | "process" | "nudge";
    process?: { processId: string; status: string; exitCode: number | null; durationMs: number | null };
  };
}

/** Which turn of the task this is (`turn.task.turnsUsed`, else the server sentence's "turn n of N"). */
export interface TaskTurnContext {
  turn: number;
  maxTurns: number;
}

/** What one turn's task calls achieved, like the plugin's `ActiveTurn.task` (tool-guard.ts). */
export interface TaskTurnOutcome {
  started: boolean;
  continued: boolean;
  finished: boolean;
  /** The continue answered `quiet: true` and no finish followed: the turn's reply is not posted (PD-10). */
  quiet: boolean;
}

const isTaskTool = (name: string): name is TaskToolName =>
  (TASK_TOOL_NAMES as readonly string[]).includes(name);
const taskVerb = (tool: TaskToolName) => tool.slice("ocw_task_".length);
/** The keys each task tool sends besides the turn's ids (apps/openclaw-channel's task-tools.ts, closed schemas). */
const TASK_TOOL_KEYS: Record<TaskToolName, readonly string[]> = {
  ocw_task_start: ["goal"],
  ocw_task_continue: ["progress", "nextStep", "afterSeconds", "waitFor"],
  ocw_task_finish: ["summary", "outcome"],
};

const isHrTool = (name: string): name is HrToolName => (HR_TOOL_NAMES as readonly string[]).includes(name);
const hrVerb = (tool: HrToolName) => tool.slice("ocw_hr_".length);
/** The keys each HR tool sends besides the turn's ids (apps/openclaw-channel's hr-tools.ts, the mirror's strict bodies). */
const HR_TOOL_KEYS: Record<HrToolName, readonly string[]> = {
  ocw_hr_me: [],
  ocw_hr_people: ["query", "groupId", "status"],
  ocw_hr_person: ["personId"],
  ocw_hr_month: ["period"],
  ocw_hr_history: ["personId", "months"],
  ocw_hr_calc: ["personId", "period"],
  ocw_hr_simulate: ["personId", "period", "terms", "inputs"],
  ocw_hr_convert: ["amount", "from", "to", "period"],
  ocw_hr_fx_rate: ["from", "to", "refresh"],
  ocw_hr_propose: ["change", "note"],
  ocw_hr_ask: ["personId", "question"],
  ocw_hr_time: ["personId", "date", "weekOf", "period"],
  ocw_hr_absences: ["personId", "year"],
  // 07.21 (D-27): `propose` travels unchanged (the API checks it against the organization's fields).
  ocw_hr_profile: ["personId", "propose"],
};
/** The fields the plugin's mirror trims (`z.string().trim()`); every other value travels as the model gave it. */
const HR_TRIMMED_KEYS: ReadonlySet<string> = new Set(["query", "note", "question"]);

/** The turn numbers of a task turn: the turn's task block, else the sentence (`Continue your task (turn 2 of 4).`). */
export function taskTurnOf(t: MentionPayload): TaskTurnContext {
  const task = t.turn?.task;
  if (task) return { turn: task.turnsUsed, maxTurns: task.maxTurns };
  const m = /turn (\d+) of (\d+)/u.exec(t.message.text);
  return { turn: Number(m?.[1] ?? 0), maxTurns: Number(m?.[2] ?? 0) };
}

/** Subscription sign-in emulation (provider.auth.* commands), against a fake device-auth server. */
export interface FakeDeviceAuthOptions {
  /** Base URL of e2e/support/fake-device-auth-server.ts (stands in for https://auth.openai.com). */
  serverUrl: string;
  /** Plugin instance id sent as `reporterId` (default: random). */
  reporterId?: string;
  /** Poll interval of the token endpoint (default 200 ms). */
  pollMs?: number;
  /**
   * 07.18 (PD-12, E14, E15): behave like a 07.18 plugin. Each sign-in is held as its own profile (the start's
   * `profileId`, else OpenClaw's own `openai:<email>`) and reported `connected` with it; every profile of a provider the
   * snapshot lists is reported in a credential state report (`flowId: null`, `profiles`) at start and on every config
   * sync whenever the list changed, and again after a per-profile revoke (`profileIds`) drops some of them. Unset = a
   * pre-07.18 plugin: one sign-in per provider and no profile id (a start that names one still reports it, as the 07.18
   * plugin does; an older API never sends one).
   */
  profiles?: boolean;
}

/** An account as a fake profile holds it (identity only, like OpenClaw's auth store; never a token). */
export interface FakeAuthAccount {
  email: string | null;
  planType: string | null;
}

/** One profile in a credential state report (`CellAuthProfileReport`, packages/contracts/src/agent-channel.ts). */
export interface FakeAuthProfileReport extends FakeAuthAccount {
  profileId: string;
  usable: boolean;
}

export interface FakeCellOptions {
  /** Only opt-in fixtures advertise steering. A held result can be reported after the UI has observed it. */
  steerCaps?: boolean;
  /**
   * ADR-0156: the subscription says this cell can name chats, and every `agent.chat_title.v1` is answered with this
   * line (`<emoji key> <title>`, as the model writes it), or with null.
   */
  titleFor?: (e: AgentChannelChatTitle) => string | null;
  steerOutcome?: SteerOutcome | "hold";
  turnUsage?: AgentTurnUsage;
  /** Test scripts opt into the private protocol. An old cell advertises nothing. */
  background?: BackgroundCell;
  external?: { before?: ExternalBarrier };
  apiUrl: string;
  token: string;
  /** Ack every non-disabled bot as `ready` on start and on each `cell.config.changed`. */
  autoAck?: boolean;
  /**
   * Answer every mention with `replyText(mention)` (default: an identity-aware deterministic reply), or with the
   * simulated tool calls when the message carries `[[call …]]` directives (`simulateToolCalls`), followed by the
   * turn-tools suffix (`turnToolsSuffix`), the turn-context suffix (`turnContextSuffix`) and, on a turn that lists
   * files only, the attachments suffix (`turnAttachmentsSuffix`, 07.15-09).
   */
  autoReply?: boolean;
  replyText?: (m: MentionPayload) => string;
  /** Resume cursor; omit to start live. */
  afterSeq?: number;
  /** Handle `provider.auth.start|cancel|revoke` like apps/openclaw-channel does (device-code sign-in). */
  deviceAuth?: FakeDeviceAuthOptions;
  /**
   * Simulate the marketplace executor (03.1-12): `plugin.install.v1` reports `installing`, then `installed` with
   * `declaredTools = pluginTools["<package>@<version>"] ?? pluginTools[package] ?? []`; `plugin.uninstall.v1` reports `uninstalled`. Unset = the
   * plugin events are ignored (an older cell).
   */
  pluginTools?: Record<string, string[]>;
  /** Delay before each plugin report and each probe, so a browser can see `Installing` / `Probing` (default 1200 ms). */
  stepMs?: number;
  /**
   * Simulate the MCP probe (03.1-10): on `mcp.probe`, find the server in `GET /cell`, rewrite its `host:port`
   * through this map (e.g. `fake-mcp:4291` → `127.0.0.1:4291`), run `initialize` + `tools/list` over streamable
   * HTTP with the snapshot's headers and POST `/mcp/probe-results`. Unset = probes are ignored.
   */
  hostMap?: Record<string, string>;
  /**
   * The same `host:port` rewrite for the MCP tool calls the cell makes itself (07.17-18: the fan-out run's list of an
   * organization server `GET /cell` renders), without simulating probes. Unset = the server's own URL.
   */
  mcpHostMap?: Record<string, string>;
  /** One API-proxied connector in the dedicated review fixture. A returned
   * logical grant has the same owner and arguments as the original call. */
  reviewedConnector?: string;
  /**
   * The calls the simulated persona decides to make for a mention, in addition to the message's own `[[call …]]`
   * directives (07.4-14: a member asks in plain words, the persona calls `ocw_connector_call`).
   */
  toolCallsFor?: (m: MentionPayload) => Array<{ tool: string; args: Record<string, unknown> }>;
  /**
   * Answer a denied card action (07.5-13) the way the plugin's mapper words it for the model: one line
   * `Card <title>: denied by <decider> (“<note>”)` (the note from `cardAction.note` only, never parsed from the
   * sentence). Off by default, so specs that count a bot's replies are unchanged.
   */
  replyOnDenied?: boolean;
  /**
   * Report /turns/:eventId/done in finally after each automatic answer, just like the bridge. Otherwise a
   * subsequent private message can stay queued forever. Defaults to autoReply. Use false for partial protocol
   * traces or when the test itself controls turn completion. Held agents remain open regardless of this flag.
   */
  autoDone?: boolean;
  /** Never answer (nor report done) for these bot ids: their turns stay open (a Stop or timeout scenario). */
  holdAgents?: ReadonlySet<string>;
  /**
   * 07.23-31 (D-09, the Stop backstop): a held mention turn (`holdAgents`) posts typing on for its turn, so a person
   * sees it working and can stop it. On `agent.turn_stop.v1` for that turn the fake acts like a run that keeps going
   * after the stop: one `POST /tool-calls` (`tool`, default the turn's first offered tool, else `web_search`) and one
   * `POST /messages` (`text`) for the turn, both recorded with the API's answers in `stopProbes()`; then typing off and
   * `/turns/:eventId/done` `stopped`. Each held turn is stopped once; a stop naming another bot or a turn the fake does
   * not hold is ignored, like the plugin.
   */
  afterStop?: boolean | { tool?: string; text?: string };
  /**
   * 07.23-33: replies carry no turn suffixes (` [turn tools: …] [memory: …] [now: …]`, ` [attachments: …]`), so review
   * screenshots show what a person would read. Off by default: every spec that reads the suffixes is unchanged.
   */
  bareReplies?: boolean;
  /**
   * The `@handle` of a person by user id (07.16-21), for the Work Zone wake replies that mention the asker. The events
   * carry no person's handle (the roster names only bots'); a person the map does not name is mentioned by the
   * wake's decider of the same id, else by their display name.
   */
  userHandles?: Readonly<Record<string, string>>;
  /**
   * 07.17-18 (PD-22): on an `agent.automation_run.v1` whose turn offers `ocw_conversation_open`, the connector (its safe
   * name) whose `list_records` the persona reads, and the ids it keeps as new (default: every id). The fake then reads
   * the list once, as the real cell would (a server `GET /cell` renders: the gate, then the server itself; any other:
   * `ocw_connector_call`), makes one `ocw_conversation_open` (an item per kept id: key `<id>`, title `Order <id>`, body
   * `Order <id> from the ERP.`) and replies `Opened <opened>, existing <existing>` on the run card. Null = the 07.6 run
   * answer. Unset = every run is answered as before.
   */
  fanOutFor?: (
    run: AutomationRunPayload,
  ) => { connector: string; select?: (ids: string[]) => string[] } | null;
  /**
   * 07.17-18 (PD-22): the calls the persona makes on an `agent.automation_item.v1` (in the item's thread, replying to its
   * root), awaited so a spec can hold the turn. The item's escalation is remembered by thread root for the wake. Unset =
   * item events are not answered (the cell before 07.17).
   */
  itemCallsFor?: (item: AutomationItemPayload) => SimulatedCall[] | Promise<SimulatedCall[]>;
  /**
   * 07.17-18 (PD-22): on a `turn_done` wake in a thread an item turn answered, the calls the persona makes (the session
   * read, the card's move); it then replies `Done: <last output line of its read> @<escalation handles>` (the asker when
   * the automation names nobody). Unset, or any other wake = the 07.16 answer.
   */
  wakeCallsFor?: (wake: WorkSessionWakePayload, ctx: { escalationHandles: string[] }) => SimulatedCall[];
  /**
   * 07.17.1.1.2-13 (D-02): the calls the persona makes on an `agent.task.v1` turn (its continue or finish), with the
   * turn's numbers; the reply follows on the card unless the continue answered `quiet: true`. Unset = no calls (the
   * identity reply, so the platform nudges the task).
   */
  taskCallsFor?: (
    event: TaskEventPayload,
    ctx: TaskTurnContext,
  ) => SimulatedCall[] | Promise<SimulatedCall[]>;
  /** Hold a real research turn while a spec examines the live card or exercises Stop. */
  /** Observe the actual Agent Channel result before the rest of this turn can run. */
  afterMemoryResult?: (result: { eventId: string; route: string; status: number }) => void | Promise<void>;
  /** A revocation check must have just one source. Keep the full tool receipt out of the synthetic DM. */
  echoMemorySearch?: boolean;
  beforeResearchStep?: (step: ResearchStep, event: TaskEventPayload) => void | Promise<void>;
  /**
   * 07.26-17 (D-03, the interview persona): the calls the persona makes on a mention-like turn that carries
   * `turn.onboarding` (the interview start and each later interview turn), after the message's directives and
   * `toolCallsFor`. Never called on any other turn. e2e/support/onboarding.ts's `answerInterview` builds one from steps.
   */
  onboardingAnswer?: (m: MentionPayload) => SimulatedCall[];
  /**
   * 07.27-20 (D-11): the draft the persona makes when a person writes "make a skill from this" (or "update the skill
   * <uuid>") on a turn offered `ocw_skill_draft`: the tool's own keys, sent as the model's arguments. Null = no draft.
   * Unset = `FAKE_SKILL_DRAFT` (as an update of the named skill for "update the skill <uuid>").
   */
  skillDraftFor?: (m: MentionPayload) => Record<string, unknown> | null;
  /** 07.27-20 (D-32): the outcome of every compaction (default `done`). */
  compactOutcome?: AgentChannelCompactionResult["outcome"];
  /** 07.27-20 (D-32): how long a compaction takes before its result is posted (default 200 ms). */
  compactDelayMs?: number;
}

/** 07.7: the consult tool (self-validated by `POST /consultations`, never `/tool-calls`). */
export const CONSULT_TOOL = "ocw_consult_agent";
const CONSULT_REPLY_EVENT = "agent.consult_reply.v1";

/** 07.23 (D-09): a person stopped one running turn (`{ eventId, agentId }`, ids only). */
export const TURN_STOP_EVENT = "agent.turn_stop.v1";

/** The conversation kinds answered flat (apps/openclaw-channel's `DIRECT_KINDS` plus the AI chat): no thread root. */
const FLAT_KINDS: ReadonlySet<string> = new Set(["dm", "agent_chat", "ai_chat"]);

/** The keys `ocw_chat_open` takes from the model (the plugin's closed schema; the turn's ids and the key are added). */
const CHAT_OPEN_KEYS: ReadonlySet<string> = new Set(["title", "emoji", "message"]);

/** 07.24-12: the keys each new tool takes from the model (the plugin's closed schemas); the turn's ids are added. */
const ASK_KEYS: ReadonlySet<string> = new Set(["question", "options", "allowOther"]);
const NOTICE_KEYS: ReadonlySet<string> = new Set(["text"]);
const REMINDER_CREATE_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "name",
  "note",
  "prompt",
  "when",
  "boardId",
]);
const REMINDER_CANCEL_KEYS: ReadonlySet<string> = new Set(["automationId"]);
const FILE_SEND_KEYS: ReadonlySet<string> = new Set(["name", "content"]);
/** 07.26-17: the keys the three 07.26 tools take from the model (the plugin's closed schemas). */
const PROFILE_PROPOSE_KEYS: ReadonlySet<string> = new Set(["agentName", "sections"]);
/** 07.27-20 (D-22): the widened read (`offset` pages a long file, `toSandbox` copies the skill into the sandbox). */
const SKILL_READ_KEYS: ReadonlySet<string> = new Set(["name", "file", "offset", "toSandbox"]);
/** 07.27-20 (D-11): the keys `ocw_skill_draft` takes from the model (the plugin's closed schema). */
const SKILL_DRAFT_KEYS: ReadonlySet<string> = new Set([
  "skillId",
  "name",
  "title",
  "description",
  "body",
  "files",
  "changelog",
]);
const CONNECTOR_FIND_KEYS: ReadonlySet<string> = new Set(["query"]);
/** 07.41-10 (D-01): the keys `ocw_connect` and `ocw_connections` take from the model (the plugin's closed schemas). */
const CONNECT_KEYS: ReadonlySet<string> = new Set(["service", "account", "for", "language", "workspace"]);
const CONNECTIONS_KEYS: ReadonlySet<string> = new Set(["action", "service", "account", "for", "language"]);

/** A contracts schema, structurally (this file stays free of a direct `zod` dependency). */
interface Parses<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

/**
 * One turn-scoped tool (07.24 on): its route, the model's keys, the turn ids its body takes (07.26-17: the strict
 * profile and skill bodies take `eventId` only), the body and answer schemas, the log, the line on success.
 */
interface TurnTool {
  path: string;
  keys: ReadonlySet<string>;
  turnIds: ReadonlyArray<"eventId" | "agentId">;
  body: Parses<Record<string, unknown>>;
  answer: Parses<Loose>;
  log:
    | "askRequests"
    | "noticeRequests"
    | "reminderRequests"
    | "workspaceRequests"
    | "fileSendRequests"
    | "profileRequests"
    | "skillRequests"
    | "skillDraftRequests"
    | "connectorFindRequests"
    | "connectRequests"
    | "connectionsRequests";
  done: (answer: Loose, sent: Record<string, unknown>) => string;
  /** The contracts' sentence per refusal code; `"api"` reads the in-band refusal's own `sentence` (07.41's tools). */
  sentences: Readonly<Record<string, string>> | "api";
}

const BOTH_TURN_IDS = ["eventId", "agentId"] as const;

/** The fields the model reads of one find result (D-26), from the contracts' strict item. */
const FIND_ITEM_KEYS: readonly string[] = Object.keys(ConnectorFindModelItem.shape);

/**
 * The `/connectors/find` answer the way the cell reads it (07.26-17): a refusal as the contracts' schema has it; a
 * success when `ConnectorFindModelResult` parses `result` with each item cut to the model's fields (D-26), so the done
 * line names only names, labels and the registry state. The log keeps the answer as received (`connectorFindRequests`):
 * a spec proves there that the API sent nothing more.
 */
const CONNECTOR_FIND_ANSWER: Parses<Loose> = {
  safeParse(value: unknown) {
    const v = value as Loose | null;
    if (v?.ok !== true || typeof v.result !== "object" || v.result === null) {
      return AgentChannelConnectorFindResponse.safeParse(value);
    }
    const cut = (group: unknown) =>
      Array.isArray(group)
        ? group.map((item: Loose) => Object.fromEntries(FIND_ITEM_KEYS.map((k) => [k, item?.[k]])))
        : group;
    const r = v.result as Loose;
    return AgentChannelConnectorFindResponse.safeParse({
      ok: true,
      result: {
        ...r,
        catalog: cut(r.catalog),
        directory: cut(r.directory),
        registry: cut(r.registry),
        keys: cut(r.keys),
      },
    });
  },
};

const findNames = (group: ConnectorFindModelResult["catalog"]) => `[${group.map((i) => i.name).join(", ")}]`;

const TURN_TOOLS: Readonly<Record<string, TurnTool>> = {
  [BUILTIN_TOOLS.ask]: {
    path: "/questions",
    keys: ASK_KEYS,
    turnIds: BOTH_TURN_IDS,
    body: AgentChannelAsk,
    answer: AgentChannelAskResponse,
    log: "askRequests",
    done: (_a, sent) => `Asked: ${String(sent.question)}`,
    sentences: ASK_SENTENCES,
  },
  [BUILTIN_TOOLS.notice]: {
    path: "/notices",
    keys: NOTICE_KEYS,
    turnIds: BOTH_TURN_IDS,
    body: AgentChannelNotice,
    answer: AgentChannelNoticeResponse,
    log: "noticeRequests",
    // 07.24-14 (D-07): nothing written (muted kind, duplicate, no longer a member) reads apart, as in the plugin.
    done: (a) => (a.delivered === false ? "Not delivered." : "Noticed."),
    sentences: NOTICE_SENTENCES,
  },
  [BUILTIN_TOOLS.automationManage]: {
    path: "/automations/manage",
    keys: new Set([
      "action",
      "automationId",
      "expectedVersion",
      "name",
      "instructions",
      "reminderNote",
      "when",
      "maxRunsPerDay",
      "before",
    ]),
    turnIds: BOTH_TURN_IDS,
    body: AgentChannelAutomationManage,
    answer: AgentChannelAutomationManageResponse,
    log: "workspaceRequests",
    done: (a) => (a.status === "proposed" ? `proposed ${a.approvalId}` : `checked ${a.action}`),
    sentences: "api",
  },
  [BUILTIN_TOOLS.workStatus]: {
    path: "/work/status",
    keys: new Set(),
    turnIds: BOTH_TURN_IDS,
    body: AgentChannelWorkStatus,
    answer: AgentChannelWorkStatusResponse,
    log: "workspaceRequests",
    done: (a) =>
      `${a.cases.length} cases, ${a.processes === null ? "processes unavailable" : `${a.processes.length} processes`}`,
    sentences: "api",
  },
  [BUILTIN_TOOLS.approvalAnswer]: {
    path: "/approvals/answer",
    keys: new Set(["outcome", "approvalId"]),
    turnIds: BOTH_TURN_IDS,
    body: AgentChannelApprovalAnswer,
    answer: AgentChannelApprovalAnswerResponse,
    log: "workspaceRequests",
    done: (a) => `${a.status} ${a.approvalId}`,
    sentences: "api",
  },
  [BUILTIN_TOOLS.workZoneSessions]: {
    path: "/work-zone/sessions",
    keys: new Set(["action", "search", "archived", "workSessionId", "cursor"]),
    turnIds: BOTH_TURN_IDS,
    body: AgentChannelWorkZoneSessions,
    answer: AgentChannelWorkZoneSessionsResponse,
    log: "workspaceRequests",
    done: (a) => (a.action === "list" ? `${a.sessions.length} sessions` : `read ${a.session.workSessionId}`),
    sentences: "api",
  },
  [BUILTIN_TOOLS.workZoneControl]: {
    path: "/work-zone/control",
    keys: new Set([
      "action",
      "workSessionId",
      "text",
      "delivery",
      "promptId",
      "expectedVersion",
      "title",
      "model",
      "effort",
      "contextWindow",
      "fastMode",
      "permissionMode",
    ]),
    turnIds: BOTH_TURN_IDS,
    body: AgentChannelWorkZoneControl,
    answer: AgentChannelWorkZoneControlResponse,
    log: "workspaceRequests",
    done: (a) => (a.status === "proposed" ? `proposed ${a.approvalId}` : `requested ${a.action}`),
    sentences: "api",
  },
  [BUILTIN_TOOLS.settings]: {
    path: "/settings",
    keys: new Set(["action", "area", "changes"]),
    turnIds: BOTH_TURN_IDS,
    body: AgentChannelSettings,
    answer: AgentChannelSettingsResponse,
    log: "workspaceRequests",
    done: (a) =>
      a.action === "change"
        ? `${a.status} ${a.approvalId}`
        : `read ${a.settings.area}, ${a.settings.missing.length} missing`,
    sentences: "api",
  },
  [BUILTIN_TOOLS.reminderCreate]: {
    path: "/reminders",
    keys: REMINDER_CREATE_KEYS,
    turnIds: BOTH_TURN_IDS,
    body: AgentChannelReminderCreate,
    answer: AgentChannelReminderCreateResponse,
    log: "reminderRequests",
    done: (a) => (a.status === "proposed" ? `proposed ${a.approvalId}` : `created ${a.automationId}`),
    sentences: REMINDER_TOOL_SENTENCES,
  },
  [BUILTIN_TOOLS.reminderList]: {
    path: "/reminders/list",
    keys: new Set(),
    turnIds: BOTH_TURN_IDS,
    body: AgentChannelReminderList,
    answer: AgentChannelReminderListResponse,
    log: "reminderRequests",
    done: (a) => `${(a.items as unknown[]).length} reminders`,
    sentences: REMINDER_TOOL_SENTENCES,
  },
  [BUILTIN_TOOLS.reminderCancel]: {
    path: "/reminders/cancel",
    keys: REMINDER_CANCEL_KEYS,
    turnIds: BOTH_TURN_IDS,
    body: AgentChannelReminderCancel,
    answer: AgentChannelReminderCancelResponse,
    log: "reminderRequests",
    done: () => "Cancelled.",
    sentences: REMINDER_TOOL_SENTENCES,
  },
  [BUILTIN_TOOLS.fileSend]: {
    path: "/files/send",
    keys: FILE_SEND_KEYS,
    turnIds: BOTH_TURN_IDS,
    body: AgentChannelFileSend,
    answer: AgentChannelFileSendResponse,
    log: "fileSendRequests",
    done: (a) => `Sent ${String(a.name)}.`,
    sentences: FILE_SEND_SENTENCES,
  },
  // 07.26-17 (D-06): the owner's profile proposal; the strict body takes the turn's `eventId` only (plan 01).
  [BUILTIN_TOOLS.profilePropose]: {
    path: "/profile/propose",
    keys: PROFILE_PROPOSE_KEYS,
    turnIds: ["eventId"],
    body: AgentChannelProfilePropose,
    answer: AgentChannelProfileProposeResponse,
    log: "profileRequests",
    done: () => "Proposed profile.",
    sentences: PROFILE_SENTENCES,
  },
  // 07.26-17 (D-22): a listed system skill's file; the strict body takes the turn's `eventId` only (plan 02).
  [BUILTIN_TOOLS.skillRead]: {
    path: "/skills/read",
    keys: SKILL_READ_KEYS,
    turnIds: ["eventId"],
    body: AgentChannelSkillRead,
    answer: AgentChannelSkillReadResponse,
    log: "skillRequests",
    done: (a) => `Read ${String(a.name)}/${String(a.file)}.`,
    sentences: SKILL_SENTENCES,
  },
  // 07.27-20 (D-11): a skill draft for the asker; the strict body takes the turn's `eventId` only (07.27-01).
  [BUILTIN_TOOLS.skillDraft]: {
    path: "/skills/draft",
    keys: SKILL_DRAFT_KEYS,
    turnIds: ["eventId"],
    body: AgentChannelSkillDraft,
    answer: AgentChannelSkillDraftResponse,
    log: "skillDraftRequests",
    done: (_a, sent) => `Drafted ${String(sent.name)}.`,
    sentences: SKILL_SENTENCES,
  },
  // 07.26-17 (D-25, D-26): the connector search; the body takes `eventId` and `agentId` (plans 03 and 14).
  [BUILTIN_TOOLS.connectorFind]: {
    path: "/connectors/find",
    keys: CONNECTOR_FIND_KEYS,
    turnIds: BOTH_TURN_IDS,
    body: AgentChannelConnectorFind,
    answer: CONNECTOR_FIND_ANSWER,
    log: "connectorFindRequests",
    done: (a) => {
      const r = a.result as ConnectorFindModelResult;
      return (
        `Found: catalog ${findNames(r.catalog)} · directory ${findNames(r.directory)} · ` +
        `registry ${r.registryState} ${findNames(r.registry)} · keys ${findNames(r.keys)}`
      );
    },
    sentences: CONNECTOR_FIND_SENTENCES,
  },
  // 07.41-10 (D-01): connect by talking; the body takes `eventId` and `agentId` (07.41-01). The done line names the
  // closed outcome and the service only; a refusal reads the API's own `sentence` (the server words it per language).
  [BUILTIN_TOOLS.connect]: {
    path: "/connect",
    keys: CONNECT_KEYS,
    turnIds: BOTH_TURN_IDS,
    body: AgentChannelConnect,
    answer: AgentChannelConnectResponse,
    log: "connectRequests",
    done: (a, sent) => `Connect: ${String(a.outcome)} ${String(a.service ?? sent.service)}`,
    sentences: "api",
  },
  [BUILTIN_TOOLS.connections]: {
    path: "/connections",
    keys: CONNECTIONS_KEYS,
    turnIds: BOTH_TURN_IDS,
    body: AgentChannelConnections,
    answer: AgentChannelConnectionsResponse,
    log: "connectionsRequests",
    done: (a, sent) => `Connections: ${String(a.outcome)} ${String(a.service ?? sent.service)}`,
    sentences: "api",
  },
};

/** A 07.24 tool route call: the route, the body sent exactly, the status and the answer. */
export interface TurnToolRequest {
  eventId: string;
  path: string;
  sent: Record<string, unknown>;
  status: number;
  body: Loose | null;
}

const normalizedForKey = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase();

/**
 * The plugin's `chatOpenKey` (apps/openclaw-channel/src/chat-open-tool.ts): `c-` and 32 hex characters of the SHA-256
 * of the title and the message (NFC, whitespace collapsed, case folded), so a repeated call carries the same key.
 */
export function chatOpenKey(title: string, message: string): string {
  const digest = createHash("sha256")
    .update(`${normalizedForKey(title)}\n${normalizedForKey(message)}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `c-${digest}`;
}

/**
 * The `/chats/open` body the plugin's `chatOpenOf` builds, or the local refusal code (nothing is sent): any other key is
 * `extra_keys`; a title or message that is not a string, or is empty or too long after trimming, is `bad_params`; an
 * emoji that is not a key of the list is left out.
 */
export function chatOpenBody(
  m: { eventId: string; agent: { id: string } },
  args: Record<string, unknown>,
): { body: AgentChannelChatOpen } | { code: "extra_keys" | "bad_params" } {
  if (Object.keys(args).some((k) => !CHAT_OPEN_KEYS.has(k))) return { code: "extra_keys" };
  const title = typeof args.title === "string" ? args.title.trim() : "";
  const message = typeof args.message === "string" ? args.message.trim() : "";
  const emoji = AgentChatEmojiKey.safeParse(args.emoji);
  const body = AgentChannelChatOpen.safeParse({
    eventId: m.eventId,
    agentId: m.agent.id,
    key: chatOpenKey(title, message),
    title,
    ...(emoji.success ? { emoji: emoji.data } : {}),
    message,
  });
  return body.success ? { body: body.data } : { code: "bad_params" };
}

/**
 * Appended to every simulated reply: ` [turn tools: <sorted turn.tools joined by commas> | none]`. Lets a
 * browser spec see which tools the API gave the bot for that very turn (a policy change bites next turn).
 */
export function turnToolsSuffix(m: MentionPayload): string {
  const tools = [...(m.turn?.tools ?? [])].sort();
  return ` [turn tools: ${tools.length > 0 ? tools.join(",") : "none"}]`;
}

/**
 * Appended after the turn tools on every simulated reply: ` [memory: <turn.memory.length>] [now: <zone> | none]`.
 * Lets a browser spec see the bot's notes about the asker (D-10) and the asker's time zone (D-12) per turn.
 *
 * 07.26-17: then, each only when the turn carries it (so every earlier expected reply is unchanged), ` [onboarding:
 * <skill name>@<first 8 of its version>]` and ` [person_context: yes]` (D-03, D-04), ` [skills: <names>]` (D-22),
 * ` [import_review: <n> files]` (D-18) and ` [memory files: <path>(<role>),…]` (D-08: `PROFILE.md(profile)` first).
 * 07.27-20: right after the skills, ` [more installed: <n>]` (n > 0), ` [required: <names>]` (the listed skills marked
 * `required`) and ` [invoked: <name>@<version>]` (D-22, D-31).
 */
export function turnContextSuffix(m: MentionPayload): string {
  const t = m.turn;
  let out = ` [memory: ${t?.memory?.length ?? 0}] [now: ${t?.now?.timeZone ?? "none"}]`;
  if (t?.onboarding) {
    out += ` [onboarding: ${t.onboarding.skill.name}@${t.onboarding.skill.version.slice(0, 8)}]`;
    if (t.onboarding.personContext) out += " [person_context: yes]";
  }
  if (t?.skills && t.skills.length > 0) out += ` [skills: ${t.skills.map((s) => s.name).join(",")}]`;
  if (t?.moreInstalled !== undefined && t.moreInstalled > 0) out += ` [more installed: ${t.moreInstalled}]`;
  const required = (t?.skills ?? []).filter((s) => s.required === true).map((s) => s.name);
  if (required.length > 0) out += ` [required: ${required.join(",")}]`;
  if (t?.invokedSkill) out += ` [invoked: ${t.invokedSkill.name}@${t.invokedSkill.version}]`;
  if (t?.importReview) out += ` [import_review: ${t.importReview.files.length} files]`;
  if (t?.memoryFiles && t.memoryFiles.length > 0) {
    out += ` [memory files: ${t.memoryFiles.map((f) => (f.role ? `${f.path}(${f.role})` : f.path)).join(",")}]`;
  }
  return out;
}

/**
 * 07.15-09 (PD-12): appended after the turn-context suffix, only on a turn that lists files: ` [attachments:
 * <name>:<access>,…]` in the turn's order (the current message's files first, then the history newest first). Lets a
 * browser spec see which files the API listed for the bot and how it may use each (`read`, `import`, `none`). Empty on
 * every other turn, so other specs' expected replies are unchanged.
 */
export function turnAttachmentsSuffix(m: MentionPayload): string {
  const files = m.turn?.attachments ?? [];
  return files.length > 0 ? ` [attachments: ${files.map((f) => `${f.name}:${f.access}`).join(",")}]` : "";
}

/** `{{attachment:N}}` (the whole string): the turn's N-th listed file, by position from 0 (07.15-09). */
const ATTACHMENT_REF = /^\{\{attachment:(-?\d+)\}\}$/u;

/**
 * Replaces every top-level string argument of the exact form `{{attachment:N}}` with the id of
 * `m.turn.attachments[N]`, so a spec can write a directive before it knows the ids the upload will mint. `null` when an
 * index is outside the list: the call is then never sent and reads `refused (not_found)`. Test-only: the real plugin
 * takes ids from the model, which reads them in the turn's Attachments block (T-07.15-09-03).
 */
export function withAttachmentIds(
  m: MentionPayload,
  args: Record<string, unknown>,
): Record<string, unknown> | null {
  const files = m.turn?.attachments ?? [];
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const ref = typeof value === "string" ? ATTACHMENT_REF.exec(value) : null;
    if (!ref) {
      out[key] = value;
      continue;
    }
    const file = files[Number(ref[1])];
    if (!file) return null;
    out[key] = file.id;
  }
  return out;
}

/** The first line of a text read's content: the line after the API's `<attached_file>` delimiter (07.15-09). */
function firstContentLine(block: string): string {
  const lines = block.split("\n");
  const open = lines.indexOf("<attached_file>");
  const line = (open >= 0 ? lines[open + 1] : lines[0]) ?? "";
  return line === "</attached_file>" ? "" : line.trim();
}

/** The memory file tools (07.2-07/11) and the Agent Channel route each one calls (`POST /memory/<route>`). */
const MEMORY_FILE_TOOLS = {
  ocw_memory_list: "list",
  ocw_memory_read: "read",
  ocw_memory_write: "write",
  ocw_memory_propose: "propose",
} as const;
type MemoryFileTool = keyof typeof MEMORY_FILE_TOOLS;
const MEMORY_FILE_DONE: Record<MemoryFileTool, string> = {
  ocw_memory_list: "listed",
  ocw_memory_read: "read",
  ocw_memory_write: "written",
  ocw_memory_propose: "proposed",
};
const isMemoryFileTool = (name: string): name is MemoryFileTool => Object.hasOwn(MEMORY_FILE_TOOLS, name);

/**
 * `agent.work_session.v1` (07.16, D-09): a session the bot started changed state. Built like a mention of the bot on its
 * live card (`message.id` = the card, `message.author` = the person who asked), plus the transition and the people who
 * may decide its approvals.
 */
export interface WorkSessionWakePayload extends MentionPayload {
  workSession: {
    workSessionId: string;
    transition: "turn_done" | "waiting_approval" | "failed" | "ended" | "offline";
    status: string;
    summary: string;
    pendingApprovals: number;
    deciders: Array<{ id: string; handle: string; displayName: string }>;
  };
}
export const WORK_SESSION_EVENT = "agent.work_session.v1";

/**
 * The bot's own Work Zone session tools (07.16-08) and the verb of the route each one calls (`POST /work-sessions/<verb>`,
 * apps/openclaw-channel's work-session-tools.ts), with the keys each one sends besides the turn's ids. The start sends a
 * choice (`model`, `effort`, `fastMode`, `contextWindow`, `permissionMode`) only when the model gives it, and never a
 * device, a user, an audience or a worktree (the plugin's schema is closed).
 */
type WorkSessionTool = (typeof WORK_SESSION_TOOL_NAMES)[number];
const isWorkSessionTool = (name: string): name is WorkSessionTool =>
  (WORK_SESSION_TOOL_NAMES as readonly string[]).includes(name);
const workSessionVerb = (tool: WorkSessionTool) => tool.slice("ocw_work_session_".length);
const WORK_SESSION_KEYS: Record<WorkSessionTool, readonly string[]> = {
  ocw_work_session_start: [
    "projectId",
    "prompt",
    "model",
    "effort",
    "fastMode",
    "contextWindow",
    "permissionMode",
  ],
  ocw_work_session_prompt: ["workSessionId", "prompt"],
  ocw_work_session_read: ["workSessionId", "cursor"],
  ocw_work_session_stop: ["workSessionId"],
  // 07.17.1.1 (D-02, D-03): a chat attachment into the session's tree, and a file of the tree back into the chat.
  ocw_work_session_upload: ["workSessionId", "attachmentId", "path", "overwrite"],
  ocw_work_session_download: ["workSessionId", "path"],
};

/**
 * The ids a `list_records` answer lists (07.17-18): the connector's content is the tool's JSON text (`{"ids":[…]}`);
 * null for a refusal, an error result or anything else.
 */
export function idsOf(content: string): string[] | null {
  try {
    const parsed = JSON.parse(content) as { ids?: unknown } | null;
    const ids = parsed?.ids;
    return Array.isArray(ids) && ids.every((x) => typeof x === "string") ? (ids as string[]) : null;
  } catch {
    return null;
  }
}

/**
 * One MCP session over streamable HTTP with plain JSON-RPC over fetch (the fake MCP and the fake ERP answer single JSON
 * responses) to a server of `GET /cell`, with its rendered headers; `hosts` rewrites its `host:port` (e.g.
 * `fake-mcp:4291` → `127.0.0.1:4291`). The probe and the in-cell tool calls share it.
 */
function mcpSession(
  server: { url: string; headers: Array<{ name: string; value: string }> },
  hosts: Record<string, string> | undefined,
) {
  const url = new URL(server.url);
  const mapped = hosts?.[url.host];
  if (mapped) url.host = mapped;
  // A `Headers` object, not a plain record keyed by server-supplied names (no prototype keys, names validated).
  const base = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  });
  for (const h of server.headers) base.set(h.name, h.value);
  let session: string | null = null;
  return async (id: number | null, method: string, params: Record<string, unknown> = {}) => {
    const headers = new Headers(base);
    if (session) headers.set("mcp-session-id", session);
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params }),
      redirect: "error",
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `The MCP server refused the credentials (HTTP ${res.status}). Check the header values.`,
      );
    }
    if (!res.ok && res.status !== 202) throw new Error(`The MCP server answered HTTP ${res.status}.`);
    session = res.headers.get("mcp-session-id") ?? session;
    const text = await res.text();
    return text ? (JSON.parse(text) as { result?: Record<string, unknown> }) : {};
  };
}

/** The last non-empty line of a read answer's newest output text ("" when it has none). */
export function lastOutputLine(read: { output?: { texts?: Array<{ text: string }> } } | null): string {
  const text = read?.output?.texts?.at(-1)?.text ?? "";
  return (
    text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1) ?? ""
  );
}

/**
 * The pending approvals' tool names in a read answer, each once in the read's order (`Write, Bash`), else `a tool`.
 * The wake's summary never names them (code review WR-01): the bot learns them only by reading the session (D-20).
 */
function approvalToolsOf(read: Loose | null): string {
  const tools = read?.kind === "read" && Array.isArray(read.approvals) ? read.approvals : [];
  const names = [
    ...new Set(tools.map((a: { tool?: unknown }) => a.tool).filter((t) => typeof t === "string")),
  ];
  return names.length > 0 ? names.join(", ") : "a tool";
}

/** The Work Zone proposal tools (07.5-08/10) and the Agent Channel route each one calls (`POST /work-zone/<route>`). */
const WORK_ZONE_TOOLS = {
  ocw_work_zone_projects: "projects",
  ocw_start_work_zone: "proposals",
} as const;
type WorkZoneTool = keyof typeof WORK_ZONE_TOOLS;
const isWorkZoneTool = (name: string): name is WorkZoneTool => Object.hasOwn(WORK_ZONE_TOOLS, name);
/** The only fields a proposal carries besides the turn (07.5-10): never a user, a mode, a model or full access. */
const PROPOSAL_FIELDS = ["projectId", "deviceId", "prompt", "runtime", "another"] as const;

/**
 * The confined tools (07.8-06): each is a thin caller of its own Agent Channel route, `/sandbox/<verb>` for
 * `ocw_sandbox_<verb>` and `/browser/<verb>` for `ocw_browser_<verb>` (apps/openclaw-channel's SANDBOX_TOOL_ROUTES and
 * BROWSER_TOOL_ROUTES), with the turn's ids and the model's arguments only. Never `/tool-calls`.
 */
type SandboxTool = (typeof SANDBOX_TOOL_NAMES)[number];
type BrowserTool = (typeof BROWSER_TOOL_NAMES)[number];
const isSandboxTool = (name: string): name is SandboxTool =>
  (SANDBOX_TOOL_NAMES as readonly string[]).includes(name);
const isBrowserTool = (name: string): name is BrowserTool =>
  (BROWSER_TOOL_NAMES as readonly string[]).includes(name);
export const confinedRoute = (tool: SandboxTool | BrowserTool): string =>
  isSandboxTool(tool)
    ? `/sandbox/${tool.slice("ocw_sandbox_".length)}`
    : `/browser/${tool.slice("ocw_browser_".length)}`;

// biome-ignore lint/suspicious/noExplicitAny: loose JSON of the confined routes' answers, rendered field by field
type Loose = Record<string, any>;

/** How a turn ended, as `POST /turns/:eventId/done` reports it (`AgentChannelTurnDone`; `stopped` since 07.23). */
export type TurnOutcome = "replied" | "failed" | "stopped";

/** 07.23-31 (`afterStop`): what the API answered to a stopped turn's late tool call and late post. */
export interface StopProbe {
  eventId: string;
  agentId: string;
  toolCall: { tool: string; status: number; body: Loose | null };
  post: { status: number; body: Loose | null };
}

/** One line per confined result, deterministic for specs (outputs trimmed, never an image's bytes). */
function renderSandbox(tool: SandboxTool, b: Loose): string {
  switch (tool) {
    case "ocw_sandbox_exec":
    case "ocw_sandbox_process":
      return b.status === "running"
        ? `running ${b.processId}`
        : `exit ${b.exitCode}: ${String(b.stdout ?? "").trim()}${b.stderr ? ` | ${String(b.stderr).trim()}` : ""}`;
    case "ocw_sandbox_read":
      return `read ${b.path}: ${b.content}`;
    case "ocw_sandbox_write":
      return `wrote ${b.path} (${b.size} bytes)`;
    case "ocw_sandbox_list":
      return `listed ${(b.entries ?? []).map((e: Loose) => e.name).join(", ") || "(empty)"}`;
    case "ocw_sandbox_delete":
      return `deleted ${b.deleted}`;
    case "ocw_sandbox_share":
      return `shared ${b.name}`;
    case "ocw_sandbox_import":
      return `imported ${b.path}`;
  }
}

function renderBrowser(tool: BrowserTool, b: Loose): string {
  const signed = b.signedIn ? " (signed in)" : "";
  switch (tool) {
    case "ocw_browser_open":
      return `opened ${b.host}${signed}`;
    case "ocw_browser_snapshot":
      return `snapshot ${b.host}${signed}: ${b.text}`;
    case "ocw_browser_act":
      return `${b.navigated ? "navigated" : "acted"} on ${b.host}${b.download ? ` download ${b.download.name}` : ""}`;
    case "ocw_browser_screenshot":
      return `screenshot ${b.host}`;
    case "ocw_browser_wait":
      return `waited ${b.ok ? "ok" : "not found"} on ${b.host}`;
    case "ocw_browser_signin":
      return b.status === "posted" ? `sign-in requested for ${b.host}` : `${b.status} at ${b.host}`;
    case "ocw_browser_close":
      return "closed";
  }
}

/** The three static connector and keychain tools (07.4-09): self-validated by their own routes, never `/tool-calls`. */
const CONNECTOR_TOOLS = ["ocw_connector_list", "ocw_connector_call", "ocw_http_request"] as const;
type ConnectorTool = (typeof CONNECTOR_TOOLS)[number];
const isConnectorTool = (name: string): name is ConnectorTool =>
  (CONNECTOR_TOOLS as readonly string[]).includes(name);

/**
 * The share links a persona gives for tools withheld as `member_account` (UI-SPEC R7, like apps/openclaw-channel's
 * mention-mapper): one Markdown line per connector or key, `[Allow {name} in {conversation}](/settings/connections?
 * share=<conversationId>&connector=<id>)` (`&key=<id>` for a personal key). The conversation reads `#name` for a
 * channel, else its id.
 */
export function memberAccountLinks(m: MentionPayload): string[] {
  const label = m.conversation.name ? `#${m.conversation.name}` : m.conversation.id;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of m.turn?.withheld ?? []) {
    if (w.reason !== "member_account" || !w.resource || seen.has(w.resource.id)) continue;
    seen.add(w.resource.id);
    const param = w.resource.kind === "connector" ? "connector" : "key";
    out.push(
      `[Allow ${w.resource.name} in ${label}](/settings/connections?share=${m.conversation.id}&${param}=${w.resource.id})`,
    );
  }
  return out;
}

/** `[[call <tool> <json>]]` directives in a message (same grammar as infra/fake-model), in order. */
export function parseCallDirectives(text: string): Array<{ tool: string; args: Record<string, unknown> }> {
  const out: Array<{ tool: string; args: Record<string, unknown> }> = [];
  for (const m of text.matchAll(/\[\[call\s+([A-Za-z0-9_.:-]+)\s+(?=\{)/gu)) {
    const start = (m.index ?? 0) + m[0].length;
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (ch === "\\") i++;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    if (end === -1 || !text.startsWith("]]", end)) continue;
    try {
      const args = JSON.parse(text.slice(start, end)) as unknown;
      if (args && typeof args === "object" && !Array.isArray(args) && m[1]) {
        out.push({ tool: m[1], args: args as Record<string, unknown> });
      }
    } catch {
      /* not a directive */
    }
  }
  return out;
}

/**
 * 07.27-20 (D-11): the draft the persona makes when a person writes "make a skill from this": the model's arguments of
 * `ocw_skill_draft` (the cell adds the turn's `eventId`). A new personal skill with one reference file the body links.
 */
export const FAKE_SKILL_DRAFT = {
  name: "supplier-emails",
  title: "Supplier emails",
  description: "How we write to suppliers: tone, structure and the follow-up rule.",
  body: [
    "# Supplier emails",
    "",
    "Write to suppliers in short, friendly paragraphs: greeting, the ask, the date you need it by, thanks.",
    "",
    "Read [the tone guide](references/tone.md) before the first email of the day.",
    "",
  ].join("\n"),
  files: [
    {
      path: "references/tone.md",
      text: "# Tone\n\nPlain words, no jargon. One ask per email. Sign with your first name.\n",
    },
  ],
} as const;

/** 07.27-20: the body of the persona's update draft (`FAKE_SKILL_DRAFT` plus the follow-up rule). */
const FAKE_SKILL_UPDATE_BODY = `${FAKE_SKILL_DRAFT.body}\n## Follow-up rule\n\nNo answer after 3 working days: write once more, then call.\n`;

const MAKE_SKILL = /make a skill from this/iu;
const UPDATE_SKILL = /update the skill\b/iu;
const UUID_IN_TEXT = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/iu;

/**
 * 07.27-20 (D-11): the skill persona's rule for one mention. Only on a turn offered `ocw_skill_draft`, only for a person's
 * message (never a bot's), and only when the message's own directives make no draft: "update the skill <uuid>" drafts an
 * update of that skill (`skillDraftFor` when given, else `FAKE_SKILL_DRAFT` with a changed body and the changelog
 * "Added the follow-up rule"; without a uuid the persona asks "Which skill?"), else "make a skill from this" drafts
 * `skillDraftFor(m) ?? FAKE_SKILL_DRAFT`. A hook answering null drafts nothing.
 */
export function skillDraftPersona(
  m: MentionPayload,
  directives: readonly SimulatedCall[],
  skillDraftFor?: (m: MentionPayload) => Record<string, unknown> | null,
): { calls: SimulatedCall[]; lines: string[] } {
  const none = { calls: [], lines: [] };
  if (!(m.turn?.tools ?? []).includes(BUILTIN_TOOLS.skillDraft)) return none;
  if (m.message.author.kind !== "user") return none;
  if (directives.some((d) => d.tool === BUILTIN_TOOLS.skillDraft)) return none;
  const text = m.message.text;
  const draft = (fallback: Record<string, unknown>) => {
    const args = skillDraftFor ? skillDraftFor(m) : fallback;
    return args ? { calls: [{ tool: BUILTIN_TOOLS.skillDraft, args }], lines: [] } : none;
  };
  if (UPDATE_SKILL.test(text)) {
    const skillId = UUID_IN_TEXT.exec(text)?.[0];
    if (!skillId) return { calls: [], lines: ["Which skill?"] };
    return draft({
      ...FAKE_SKILL_DRAFT,
      skillId: skillId.toLowerCase(),
      body: FAKE_SKILL_UPDATE_BODY,
      changelog: "Added the follow-up rule",
    });
  }
  return MAKE_SKILL.test(text) ? draft({ ...FAKE_SKILL_DRAFT }) : none;
}

/** Deterministic, identity-aware reply (mirrors infra/fake-model): proves structured attribution travelled. */
export function identityReply(m: MentionPayload): string {
  const people = [
    ...new Set(
      [...m.threadHistory.map((h) => h.author), m.message.author]
        .filter((a) => a.kind === "user")
        .map((a) => a.displayName),
    ),
  ].sort();
  return `Asked by ${m.message.author.displayName} (${m.message.author.id}). Thread participants: ${people.join(", ")}.`;
}

export class FakeCellPlugin {
  readonly events: FakeCellEvent[] = [];
  readonly replies: Array<{ messageId: string; created: boolean; mention: MentionPayload }> = [];
  /**
   * Every `POST /tool-calls` this fake cell made (06-12: a withheld tool never reaches the gate). `arguments` is the
   * body's field (07.5 D-01): present only for a tool whose delivered flags carry `approval`.
   */
  readonly toolCallRequests: Array<{ eventId: string; tool: string; arguments?: Record<string, unknown> }> =
    [];
  snapshot: FakeCellSnapshot | null = null;
  lastSeq = 0;
  /** Subscription credentials this fake cell "holds" (provider → account), like OpenClaw's auth store. */
  readonly credentials = new Map<string, FakeAuthAccount>();
  /** Every `POST /provider-auth` report sent, with the HTTP status it got. */
  readonly authReports: Array<{ status: number; body: Record<string, unknown> }> = [];
  /** The providers revoked as a whole (`provider.auth.revoke` without `profileIds`). */
  readonly revoked: string[] = [];
  /** 07.18: every `provider.auth.revoke` handled, with the profile ids it named (null = every profile). */
  readonly revokes: Array<{ provider: string; profileIds: string[] | null }> = [];
  /** 07.18 (`deviceAuth.profiles`): the profiles held per provider (profile id → account), in sign-in order. */
  private readonly heldProfiles = new Map<string, Map<string, FakeAuthAccount>>();
  /** 07.18: the profile list last reported per provider (JSON), so a credential state report goes out on change only. */
  private readonly reportedProfiles = new Map<string, string>();
  /** Every `POST /plugins/report` and `POST /mcp/probe-results` sent, with the HTTP status it got. */
  readonly pluginReports: Array<{ status: number; body: Record<string, unknown> }> = [];
  readonly probeReports: Array<{ status: number; body: Record<string, unknown> }> = [];
  private readonly flows = new Map<string, AbortController>();
  private readonly reporterId = `fake-${Math.random().toString(36).slice(2, 12)}`;
  private ws: WebSocket | null = null;
  private readonly externalStops = new Set<string>();
  readonly externalResults: Record<string, number> = {};
  private waiters: Array<() => void> = [];

  readonly delegationRequests: Array<{
    eventId: string;
    agentId: string;
    status: string;
    approvalId?: string;
  }> = [];
  private readonly delegationReplies = new Map<string, { digest: string; result: Promise<string> }>();

  /** Same caller as the loaded plugin. Keep only stable IDs, a one-way duplicate
   * comparison and the result. The test trace never records the proposed fields. */
  private delegatedCall(m: MentionPayload, params: Record<string, unknown>) {
    const answer = AgentChannelDelegate.safeParse({
      agentId: m.agent.id,
      eventId: m.eventId,
      proposal: params,
    });
    if (!answer.success || !m.turn || m.turn.delegationVersion !== 1 || !m.turn.privateBotChat)
      return "refused";
    const digest = createHash("sha256").update(JSON.stringify(answer.data)).digest("hex");
    const prior = this.delegationReplies.get(m.eventId);
    if (prior) return prior.digest === digest ? prior.result : "refused";
    const result = this.runDelegation(m, m.turn, params);
    this.delegationReplies.set(m.eventId, { digest, result });
    return result;
  }
  private async runDelegation(
    m: MentionPayload,
    offer: NonNullable<MentionPayload["turn"]>,
    params: Record<string, unknown>,
  ) {
    const [{ createAgentChannelClient }, { requestDelegation }] = await Promise.all([
      import("../../apps/openclaw-channel/src/api-client"),
      import("../../apps/openclaw-channel/src/delegation-caller"),
    ]);
    const client = createAgentChannelClient({ apiUrl: this.opts.apiUrl, token: () => this.opts.token });
    const status = DelegateResult.parse(
      await requestDelegation(
        client,
        {
          agentId: m.agent.id,
          eventId: m.eventId,
          tainted: !!offer.tainted,
          sessionOutputRead: false,
          turn: { ...offer, toolFlags: offer.toolFlags ?? {} },
        },
        params,
      ),
    );
    this.delegationRequests.push({
      agentId: m.agent.id,
      eventId: m.eventId,
      status: status.status,
      ...(status.status === "proposed" ? { approvalId: status.approvalId } : {}),
    });
    return status.status;
  }
  private readonly opts: FakeCellOptions;

  constructor(opts: FakeCellOptions) {
    this.opts = { ...opts, autoDone: opts.autoDone ?? opts.autoReply ?? false };
  }

  private get base() {
    return `${this.opts.apiUrl.replace(/\/+$/, "")}/agent-channel/v1`;
  }

  async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<{ status: number; body: T }> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        ...extraHeaders,
        authorization: `Bearer ${this.opts.token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
  }

  async fetchCell(): Promise<FakeCellSnapshot> {
    const res = await this.request<FakeCellSnapshot>("GET", "/cell");
    if (res.status !== 200) throw new Error(`GET /cell → ${res.status} ${JSON.stringify(res.body)}`);
    this.snapshot = res.body;
    return res.body;
  }

  /** Reports `ready` for every bot that is not disabled and not ready yet (what the real reconciler does). */
  async ackAll(): Promise<number> {
    const cell = await this.fetchCell();
    let n = 0;
    for (const a of cell.agents) {
      if (a.status === "disabled" || a.status === "ready") continue;
      const res = await this.request("POST", `/agents/${a.id}/status`, { status: "ready" });
      if (res.status === 200) n++;
    }
    return n;
  }

  /**
   * Where a turn's reply and typing go: DMs, agent chats and AI chats are flat (D-04, P-10, 07.23 D-02): like
   * apps/openclaw-channel's mention mapper, no thread root.
   */
  private replyTarget(m: MentionPayload) {
    return {
      agentId: m.agent.id,
      conversationId: m.conversation.id,
      threadRootMessageId: FLAT_KINDS.has(m.conversation.kind) ? null : m.thread.rootMessageId,
    };
  }

  /** A typing ping for the turn (07.23 R7: always with its `eventId`); `on: false` is the plugin's typing off. */
  async typing(m: MentionPayload, on = true) {
    return this.request("POST", "/typing", {
      ...this.replyTarget(m),
      eventId: m.eventId,
      ...(on ? {} : { typing: false }),
    });
  }

  async reply(m: MentionPayload, text: string) {
    const { threadRootMessageId } = this.replyTarget(m);
    await this.typing(m);
    const res = await this.request<{ messageId: string; created: boolean }>("POST", "/messages", {
      agentId: m.agent.id,
      conversationId: m.conversation.id,
      threadRootMessageId,
      inReplyToMessageId: m.message.id,
      // The trigger (like apps/openclaw-channel): the delivered turn this reply answers.
      eventId: m.eventId,
      text,
      idempotencyKey: `evt:${m.eventId}`,
    });
    if (res.status !== 200) throw new Error(`POST /messages → ${res.status} ${JSON.stringify(res.body)}`);
    this.replies.push({ ...res.body, mention: m });
    return res.body;
  }

  /** Answers an automation run (07.6-06) on its anchor, for its turn, like the real plugin's reply to a run. */
  replyToRun(run: AutomationRunPayload, text: string) {
    return this.reply(run, text);
  }

  /**
   * Posts a typed Agent Card (06-13, `POST /agent-channel/v1/cards`) as `input.agentId`, like the real plugin's card
   * tool: the card lands where the agent may post, for a delivered turn (`eventId`, or the message it was delivered
   * for); 201 when created, 200 on an idempotent retry, 403 `no_trigger` without a turn.
   */
  async postCard(input: {
    agentId: string;
    conversationId: string;
    threadRootId: string | null;
    inReplyToMessageId?: string;
    eventId?: string;
    idempotencyKey: string;
    card: Record<string, unknown>;
  }): Promise<{ messageId: string; version: number }> {
    const res = await this.request<{ messageId: string; version: number }>("POST", "/cards", input);
    if (res.status !== 201 && res.status !== 200) {
      throw new Error(`POST /cards → ${res.status} ${JSON.stringify(res.body)}`);
    }
    return { messageId: res.body.messageId, version: res.body.version };
  }

  /** Updates one of its cards in place (`PATCH /agent-channel/v1/cards/:messageId`, optimistic version). */
  async patchCard(
    messageId: string,
    body: { agentId: string; patch: Record<string, unknown> & { expectedVersion: number } },
  ): Promise<{ version: number }> {
    const res = await this.request<{ version: number }>("PATCH", `/cards/${messageId}`, body);
    if (res.status !== 200) throw new Error(`PATCH /cards → ${res.status} ${JSON.stringify(res.body)}`);
    return { version: res.body.version };
  }

  async start(): Promise<void> {
    if (this.opts.autoAck) await this.ackAll();
    else await this.fetchCell();
    // 07.18: the first sync after a start reports the profiles this cell already holds (E14).
    if (this.snapshot) await this.syncProfiles(this.snapshot);
    await this.connect(this.opts.afterSeq);
  }

  connect(afterSeq?: number): Promise<void> {
    const url = `${this.base.replace(/^http/, "ws")}/ws`;
    // Node's WebSocket (undici) accepts non-standard headers; browsers never can (the API refuses Origin).
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.opts.token}` } } as never);
    this.ws = ws;
    const connectionId = randomUUID();
    return new Promise((resolve, reject) => {
      ws.onerror = () => reject(new Error("cell WebSocket failed"));
      ws.addEventListener("close", () => {
        if (ws === this.ws) this.opts.background?.disconnect();
      });
      ws.onopen = () => {
        const topic = this.snapshot?.topic;
        if (!topic) return reject(new Error("call fetchCell() first"));
        const privateTurns = this.opts.background?.negotiate();
        ws.send(
          JSON.stringify({
            op: "sub",
            topic,
            ...(this.opts.external ? { external: { version: 1, connectionId } } : {}),
            ...(this.opts.steerCaps || this.opts.titleFor
              ? {
                  caps: {
                    ...(this.opts.steerCaps ? { steer: 1 } : {}),
                    ...(this.opts.titleFor ? { titles: 1 } : {}),
                  },
                }
              : {}),
            ...(afterSeq !== undefined ? { afterSeq } : {}),
            ...(privateTurns ? { privateTurns } : {}),
          }),
        );
      };
      ws.onmessage = (msg) => {
        const frame = JSON.parse(String(msg.data)) as {
          op: string;
          seq?: number;
          type?: string;
          data?: FakeCellEvent["data"];
          lastSeq?: number;
        };
        if (frame.op === "subscribed") {
          this.lastSeq = Math.max(this.lastSeq, frame.lastSeq ?? 0);
          resolve();
        } else if (frame.op === "ev" && frame.seq && frame.type && frame.data) {
          this.lastSeq = frame.seq;
          const reserved = (t: unknown) =>
            typeof t === "string" && (t.startsWith("agent.helper.") || t.startsWith("agent.background."));
          if (reserved(frame.type) || reserved(frame.data.type)) {
            if (
              frame.type === frame.data.type &&
              frame.data.seq === frame.seq &&
              this.snapshot &&
              this.ws === ws
            ) {
              void this.opts.background
                ?.handleBackground(frame.data, this.snapshot.topic, (path, body, headers) =>
                  this.request("POST", path, body, headers),
                )
                .finally(() => this.notify());
            }
            return;
          }
          if (frame.type === TURN_STOP_EVENT && typeof frame.data.eventId === "string")
            this.externalStops.add(frame.data.eventId);
          if (frame.type === AgentChannelEventTypes.external) {
            const { seq, type, ...payload } = frame.data;
            const cfg = this.opts.external;
            if (
              !cfg ||
              !this.snapshot ||
              (seq !== undefined && seq !== frame.seq) ||
              (type !== undefined && type !== frame.type) ||
              payload.cellId !== this.snapshot.cellId ||
              payload.organizationId !== this.snapshot.organizationId ||
              typeof payload.eventId !== "string" ||
              !this.snapshot.agents.some((a) => a.id === payload.agentId)
            )
              return;
            const id = payload.eventId;
            const valid = () =>
              this.ws === ws && ws.readyState === WebSocket.OPEN && !this.externalStops.has(id);
            void externalTurn(
              payload,
              connectionId,
              (path, body) => this.request("POST", path, body),
              async (step) => valid() && ((await cfg.before?.(step)) ?? true) && valid(),
            ).then((result) => {
              this.externalResults[result] = (this.externalResults[result] ?? 0) + 1;
              this.notify();
            });
            return;
          }
          this.events.push({ seq: frame.seq, type: frame.type, data: frame.data });
          void this.onEvent(frame.type, frame.data).finally(() => this.notify());
        }
        this.notify();
      };
    });
  }

  /** Every `POST /turns/:eventId/done` this fake cell sent (07.7 `autoDone`, 07.23 `stopped`), with the status it got. */
  readonly doneReports: Array<{
    eventId: string;
    agentId: string;
    outcome: TurnOutcome;
    status: number;
  }> = [];

  /**
   * 07.7 (D-04, P-09): reports a turn as done, the real bridge's best-effort `finally` (a failure is recorded, never
   * thrown). Since 07.23-06 the bridge reports every delivered turn, so `autoDone` does too (07.23-31).
   */
  async turnDone(m: MentionPayload, outcome: TurnOutcome): Promise<void> {
    let status = 0;
    try {
      status = (
        await this.request("POST", `/turns/${m.eventId}/done`, {
          agentId: m.agent.id,
          outcome,
          ...(this.opts.turnUsage ? { usage: this.opts.turnUsage } : {}),
        })
      ).status;
    } catch {
      /* unreachable: recorded as status 0 */
    }
    this.doneReports.push({ eventId: m.eventId, agentId: m.agent.id, outcome, status });
  }

  /**
   * Answers one mention-like turn (a mention, or a consult reply when `directives` is false) and, with `autoDone`,
   * reports it done after its reply, like apps/openclaw-channel's bridge (every delivered turn since 07.23-06). A held
   * bot's turn is kept for a stop (`afterStop` types for it).
   */
  private async answerTurn(m: MentionPayload, directives: boolean): Promise<void> {
    if (this.opts.holdAgents?.has(m.agent.id)) {
      await this.holdTurn(m);
      return;
    }
    let replied = false;
    try {
      const own = directives ? parseCallDirectives(m.message.text) : [];
      // 07.27-20 (D-11): the skill persona's draft, after the message's own directives (never on a consult reply).
      const persona = directives
        ? skillDraftPersona(m, own, this.opts.skillDraftFor)
        : { calls: [], lines: [] };
      const calls = [
        ...own,
        ...(directives && own.length === 0 ? searchPersona(m) : []),
        ...persona.calls,
        ...(this.opts.toolCallsFor?.(m) ?? []),
        // 07.26-17 (D-03): the interview persona answers only the turns that carry the interview block.
        ...(m.turn?.onboarding ? (this.opts.onboardingAnswer?.(m) ?? []) : []),
      ];
      const lines = [...(calls.length > 0 ? await this.simulateToolCalls(m, calls) : []), ...persona.lines];
      const answer = lines.length > 0 ? lines.join("\n") : (this.opts.replyText ?? identityReply)(m);
      // 07.27-20 (D-31): a turn the person started with `/name` says which skill it used (never the skill's text).
      const body = m.turn?.invokedSkill ? `Used ${m.turn.invokedSkill.name}. ${answer}` : answer;
      // PD-10: a turn whose continue answered quiet posts nothing (only a platform-delivered turn can be quiet).
      if (this.taskOutcomes.get(m.eventId)?.quiet) return;
      const links = memberAccountLinks(m);
      await this.reply(m, body + (links.length > 0 ? `\n${links.join("\n")}` : "") + this.suffixes(m, true));
      replied = true;
    } finally {
      if (this.opts.autoDone) {
        await this.turnDone(m, replied || this.taskAnswered(m.eventId) ? "replied" : "failed");
      }
    }
  }

  /**
   * Runs one answered turn that is not mention-like (a run, a wake, an item, a card decision) and, with `autoDone`,
   * reports it done after: `replied` when `run` posted, else `failed` (the bridge's `finally`).
   */
  private async answerWithDone(m: MentionPayload, run: () => Promise<boolean>): Promise<void> {
    if (this.opts.holdAgents?.has(m.agent.id)) {
      // A held bot's turn stays open: whatever `run` does for it (nothing, for most kinds), it is never reported done.
      await run();
      return;
    }
    let replied = false;
    try {
      replied = await run();
    } finally {
      if (this.opts.autoDone) await this.turnDone(m, replied ? "replied" : "failed");
    }
  }

  /**
   * What follows every simulated reply: the turn tools, the turn context and (`attachments`, mention-like turns only) the
   * turn's files; nothing with `bareReplies` (07.23-33).
   */
  private suffixes(m: MentionPayload, attachments = false): string {
    if (this.opts.bareReplies) return "";
    return turnToolsSuffix(m) + turnContextSuffix(m) + (attachments ? turnAttachmentsSuffix(m) : "");
  }

  /** Every `agent.chat_title.v1` this cell answered, with the status it got (ADR-0156). */
  readonly titleReports: Array<{ conversationId: string; prompt: string; status: number }> = [];
  private async nameChat(data: FakeCellEvent["data"]): Promise<void> {
    const { seq: _seq, type: _type, ...payload } = data;
    const e = AgentChannelChatTitle.parse(payload);
    const { status } = await this.request("POST", `/chat-titles/${e.requestId}/result`, {
      conversationId: e.conversationId,
      agentId: e.agentId,
      text: this.opts.titleFor?.(e) ?? null,
    });
    this.titleReports.push({ conversationId: e.conversationId, prompt: e.prompt, status });
  }

  /** The mention turns of held bots, by event id, until a stop ends them (07.23-31). */
  private readonly heldTurns = new Map<string, MentionPayload>();
  readonly steers: AgentTurnSteerEvent[] = [];
  async reportSteer(event: AgentTurnSteerEvent, outcome: SteerOutcome) {
    const response = await this.request("POST", `/turns/${event.eventId}/steers/${event.steerEventId}`, {
      outcome,
    });
    if (response.status !== 204) throw new Error(`Could not report the steer (${response.status})`);
  }
  async completeHeld(m: MentionPayload, text: string) {
    if (!this.heldTurns.delete(m.eventId)) throw new Error("This turn is not held");
    await this.reply(m, text);
    await this.typing(m, false);
    await this.turnDone(m, "replied");
    if (this.doneReports.find((report) => report.eventId === m.eventId)?.status !== 200)
      throw new Error("The cell could not finish the turn");
  }
  private async steerTurn(data: FakeCellEvent["data"]) {
    const event = AgentTurnSteerEvent.parse(data);
    const held = this.heldTurns.get(event.eventId);
    if (
      !held ||
      held.agent.id !== event.agentId ||
      held.conversation.id !== event.conversationId ||
      this.steers.some((s) => s.steerEventId === event.steerEventId)
    )
      return;
    this.steers.push(event);
    if (this.opts.steerOutcome !== "hold") await this.reportSteer(event, this.opts.steerOutcome ?? "steered");
  }

  /** Every stopped held turn's probe (`afterStop`): what the API answered to its tool call and its post. */
  private readonly probes: StopProbe[] = [];

  /** The `afterStop` probes so far, in order (07.23-31). */
  stopProbes(): StopProbe[] {
    return [...this.probes];
  }

  /** A held bot's turn: kept for a stop; with `afterStop` it types for its turn, like a run that is working. */
  private async holdTurn(m: MentionPayload): Promise<void> {
    this.heldTurns.set(m.eventId, m);
    if (this.opts.afterStop) await this.typing(m);
  }

  /**
   * `agent.turn_stop.v1` (07.23 D-09): like the plugin, only a turn this cell runs (here: holds) for the named bot, and
   * only once. With `afterStop` the turn behaves like a run that keeps going after the stop: one tool call and one post
   * for it, both recorded; then typing off. With `afterStop` or `autoDone` it reports done `stopped`.
   */
  private async stopTurn(data: FakeCellEvent["data"]): Promise<void> {
    const eventId = typeof data.eventId === "string" ? data.eventId : "";
    const m = this.heldTurns.get(eventId);
    if (!m || m.agent.id !== data.agentId) return;
    this.heldTurns.delete(eventId);
    const probe = this.opts.afterStop;
    if (probe) {
      const options = typeof probe === "object" ? probe : {};
      const tool = options.tool ?? m.turn?.tools?.[0] ?? BUILTIN_TOOLS.webSearch;
      const call = await this.request<Loose | null>("POST", "/tool-calls", {
        eventId,
        agentId: m.agent.id,
        tool,
        params: {},
      });
      const post = await this.request<Loose | null>("POST", "/messages", {
        ...this.replyTarget(m),
        inReplyToMessageId: m.message.id,
        eventId,
        text: options.text ?? "Still working after the stop.",
        idempotencyKey: `evt:${eventId}:after-stop`,
      });
      this.probes.push({
        eventId,
        agentId: m.agent.id,
        toolCall: { tool, status: call.status, body: call.body },
        post: { status: post.status, body: post.body },
      });
      await this.typing(m, false);
    }
    if (probe || this.opts.autoDone) await this.turnDone(m, "stopped");
  }

  /** What each turn's task calls achieved, by event id (the plugin's `ActiveTurn.task`). */
  private readonly taskOutcomes = new Map<string, TaskTurnOutcome>();

  /** The task outcome of a turn (all false when it made no task call). */
  taskOutcome(eventId: string): TaskTurnOutcome {
    return (
      this.taskOutcomes.get(eventId) ?? { started: false, continued: false, finished: false, quiet: false }
    );
  }

  /** The turn continued or finished its task: silence is its answer, never a failure (D-14). */
  private taskAnswered(eventId: string): boolean {
    const o = this.taskOutcomes.get(eventId);
    return o !== undefined && (o.continued || o.finished);
  }

  /** Every task turn (`agent.task.v1`) this cell answered: the task, the turn, its lines and whether it posted. */
  readonly taskTurns: Array<{
    eventId: string;
    taskId: string;
    reason: TaskEventPayload["task"]["reason"];
    turn: number;
    lines: string[];
    posted: boolean;
  }> = [];

  /**
   * PD-11, PD-17: the next turn of the bot's task, answered on its card in the task's thread (`reply`: the event's
   * thread, `inReplyToMessageId` = the card, `eventId` = the turn). Only `taskCallsFor`'s calls run (the message is the
   * server's sentence, never directives); the reply is dropped when the continue answered quiet; with `autoDone` the
   * turn reports done, `replied` when it posted or continued or finished, else `failed`. Never for a held bot.
   */
  private async answerTask(t: TaskEventPayload): Promise<void> {
    if (this.opts.holdAgents?.has(t.agent.id)) return;
    const ctx = taskTurnOf(t);
    let replied = false;
    let lines: string[] = [];
    try {
      if (t.turn?.task?.research) {
        lines = await this.answerResearch(t, t.turn.task.research);
        return;
      }
      const calls = (await this.opts.taskCallsFor?.(t, ctx)) ?? [];
      lines = calls.length > 0 ? await this.simulateToolCalls(t, calls) : [];
      if (this.taskOutcomes.get(t.eventId)?.quiet) return;
      const body = lines.length > 0 ? lines.join("\n") : (this.opts.replyText ?? identityReply)(t);
      await this.reply(t, body + this.suffixes(t));
      replied = true;
    } finally {
      this.taskTurns.push({
        eventId: t.eventId,
        taskId: t.task?.taskId ?? "",
        reason: t.task?.reason,
        turn: ctx.turn,
        lines,
        posted: replied,
      });
      if (this.opts.autoDone) {
        await this.turnDone(t, replied || this.taskAnswered(t.eventId) ? "replied" : "failed");
      }
    }
  }

  private readonly researchEvidence = new Map<string, ResearchEvidence>();

  /** Wait for actual task events. Never schedule turns, synthesize a report message, or update the card here. */
  private async answerResearch(t: TaskEventPayload, research: TurnResearch): Promise<string[]> {
    const taskId = t.task.taskId;
    const evidence = this.researchEvidence.get(taskId);
    const goal = t.turn?.task?.goal.slice(0, 200) ?? "";
    const lines: string[] = [];
    const run = async (tool: SearchTool, args: Record<string, unknown>) => {
      const result = await this.searchCall(t, tool, args);
      lines.push(`Tool ${tool}: ${result.text}`);
      return result.body;
    };
    if (research.phase === "planning") {
      await this.opts.beforeResearchStep?.("plan", t);
      await run(BUILTIN_TOOLS.researchPlan, {
        subQuestions: [
          `What does the primary source say about ${goal}?`,
          "Which details can the archive confirm?",
        ],
      });
      return lines;
    }
    if (evidence) {
      if (research.used.searches >= research.limits.searches) return lines;
      await this.opts.beforeResearchStep?.("finish", t);
      const finished = await run(BUILTIN_TOOLS.researchFinish, { report: researchReport(evidence) });
      if (finished && "ok" in finished && finished.ok) this.researchEvidence.delete(taskId);
      return lines;
    }
    if (research.phase !== "researching") return lines;
    await this.opts.beforeResearchStep?.("sources", t);
    const search = await run(BUILTIN_TOOLS.ocwWebSearch, {
      queries: [goal],
      ...(/ley de costas/iu.test(goal) ? { kind: "legal_es" } : {}),
    });
    const source = search && "results" in search ? search.results[0]?.sourceId : undefined;
    if (!source) return lines;
    const read = await run(BUILTIN_TOOLS.ocwWebRead, { targets: [source, fakeWebUrl("blocked-403")] });
    if (
      !read ||
      !("pages" in read) ||
      !read.pages.some((page) => page.sourceId === source && page.outcome === "read")
    )
      return lines;
    const quote = FIXTURE_QUOTES.find((text) => read.block.replace(/\s+/gu, " ").includes(text));
    if (!quote) return lines;
    const note = await run(BUILTIN_TOOLS.researchNote, {
      sourceId: source,
      subQuestion: 1,
      quote,
      finding: "The primary record supports the stated scope.",
    });
    if (!note || !("ok" in note) || !note.ok) return lines;
    // Make the second query after the first verified note. At the lowered two-search limit the API publishes
    // a partial report from that note and the still-open question, without a finish request from the cell.
    const second = await run(BUILTIN_TOOLS.ocwWebSearch, { queries: [`archive ${goal}`.slice(0, 200)] });
    if (second && "results" in second && research.used.searches + 2 < research.limits.searches)
      this.researchEvidence.set(taskId, {
        source,
        quote,
        archive: read.pages.find((p) => p.outcome === "archived")?.sourceId,
      });
    return lines;
  }

  readonly searchRequests: Array<{
    eventId: string;
    tool: SearchTool;
    route: string;
    sent: Record<string, unknown>;
    status: number;
    body: SearchAnswer | null;
  }> = [];

  /** The nine routes enforce the same owner, audience, Stop and counter checks as a production turn. */
  private async searchCall(
    m: MentionPayload,
    tool: SearchTool,
    args: Record<string, unknown>,
  ): Promise<{ text: string; body?: SearchAnswer }> {
    if (!m.turn?.tools.includes(tool)) return { text: "not offered" };
    const [route, input, output] = SEARCH_CALLS[tool];
    if (
      route.startsWith("/research/") &&
      (tool !== BUILTIN_TOOLS.researchStart) !== Boolean(m.turn.task?.research)
    )
      return { text: "not offered" };
    if ("agentId" in args || "eventId" in args) return { text: "refused (bad_args)" };
    const request = input.safeParse({ ...args, eventId: m.eventId, agentId: m.agent.id });
    if (!request.success) return { text: "refused (bad_args)" };
    const res = await this.request("POST", route, request.data);
    const body = res.status === 200 ? output.safeParse(res.body).data : undefined;
    this.searchRequests.push({
      eventId: m.eventId,
      tool,
      route,
      sent: request.data,
      status: res.status,
      body: body ?? null,
    });
    if (tool === BUILTIN_TOOLS.memorySearch)
      await this.opts.afterMemoryResult?.({ eventId: m.eventId, route, status: res.status });
    if (!body) return { text: `refused (${res.status})` };
    if ("results" in body) {
      const first = body.results[0];
      return {
        body,
        text: first ? `[${first.sourceId}] ${first.title}` : webSearchStatusSentence(body.status),
      };
    }
    if (tool === BUILTIN_TOOLS.memorySearch && this.opts.echoMemorySearch === false)
      return { body, text: "Search completed." };
    if ("block" in body) return { body, text: body.block };
    if (body.ok) {
      const finish = tool === BUILTIN_TOOLS.researchFinish;
      this.taskOutcomes.set(m.eventId, {
        started: tool === BUILTIN_TOOLS.researchStart,
        continued: !finish,
        finished: finish,
        quiet: tool !== BUILTIN_TOOLS.researchStart,
      });
    }
    return { body, text: body.message ?? (body.ok ? "Recorded." : "refused") };
  }

  /** Every task route call (07.17.1.1.2-13): the tool, the route, the body sent exactly, the status and the answer. */
  readonly taskRequests: Array<{
    eventId: string;
    tool: TaskToolName;
    route: string;
    sent: Record<string, unknown>;
    status: number;
    body: Loose | null;
  }> = [];

  /**
   * `ocw_task_start | _continue | _finish` the way apps/openclaw-channel's task-tools.ts sends them (07.17.1.1.2-05):
   * `POST /agent-channel/v1/tasks/<verb>` with the turn's `eventId` and `agentId` and only the tool's own keys the model
   * gave (`TASK_TOOL_KEYS`; strings trimmed; `null` the same as absent), never a person, a conversation, a task or a
   * budget. A tool that already succeeded this turn is refused locally (`once_per_turn`, nothing sent). Lines: `started
   * (<maxTurns> turns)`, `continued (<next>, <turnsLeft> left)`, `finished (<status>)`, `refused (<code>)` (the
   * answer's code, else the error envelope's, else the HTTP status).
   */
  private async taskCall(m: MentionPayload, tool: TaskToolName, args: Record<string, unknown>) {
    const outcome = this.taskOutcomes.get(m.eventId) ?? {
      started: false,
      continued: false,
      finished: false,
      quiet: false,
    };
    this.taskOutcomes.set(m.eventId, outcome);
    const done =
      tool === BUILTIN_TOOLS.taskStart
        ? outcome.started
        : tool === BUILTIN_TOOLS.taskContinue
          ? outcome.continued
          : outcome.finished;
    if (done) return "refused (once_per_turn)";
    const route = `/tasks/${taskVerb(tool)}`;
    const sent: Record<string, unknown> = { eventId: m.eventId, agentId: m.agent.id };
    for (const key of TASK_TOOL_KEYS[tool]) {
      const value = args[key];
      if (value !== undefined && value !== null) sent[key] = typeof value === "string" ? value.trim() : value;
    }
    const res = await this.request<Loose | null>("POST", route, sent);
    this.taskRequests.push({ eventId: m.eventId, tool, route, sent, status: res.status, body: res.body });
    const b = res.body;
    if (res.status !== 200 || b?.ok !== true) return `refused (${b?.code ?? b?.error?.code ?? res.status})`;
    if (tool === BUILTIN_TOOLS.taskStart) {
      outcome.started = true;
      return `started (${b.maxTurns} turns)`;
    }
    if (tool === BUILTIN_TOOLS.taskContinue) {
      outcome.continued = true;
      // A finish always posts (the plugin's taskCallEnded): a continue after it never makes the turn quiet.
      outcome.quiet = b.quiet === true && !outcome.finished;
      return `continued (${b.next}, ${b.turnsLeft} left)`;
    }
    outcome.finished = true;
    outcome.quiet = false;
    return `finished (${b.status})`;
  }

  /** Every HR route call (07.19-10): the tool, the route, the body sent exactly, the status and the answer. */
  readonly hrRequests: Array<{
    eventId: string;
    tool: HrToolName;
    route: string;
    sent: Record<string, unknown>;
    status: number;
    body: Loose | null;
  }> = [];

  /**
   * `ocw_hr_*` the way apps/openclaw-channel's hr-tools.ts sends them (07.19-10): `POST /agent-channel/v1/hr/<verb>`
   * with the turn's `eventId` and `agentId` and only the tool's own keys the model gave (`HR_TOOL_KEYS`; `query`,
   * `note` and `question` trimmed; `null` the same as absent; `change` unchanged), never a person asking, a
   * conversation or an amount of its own. The line is the API's `text` verbatim, else `refused (<code>)` (the answer's
   * code, else the error envelope's, else the HTTP status).
   */
  private async hrCall(m: MentionPayload, tool: HrToolName, args: Record<string, unknown>) {
    const route = `/hr/${hrVerb(tool)}`;
    const sent: Record<string, unknown> = { eventId: m.eventId, agentId: m.agent.id };
    for (const key of HR_TOOL_KEYS[tool]) {
      const value = args[key];
      if (value === undefined || value === null) continue;
      sent[key] = HR_TRIMMED_KEYS.has(key) && typeof value === "string" ? value.trim() : value;
    }
    const res = await this.request<Loose | null>("POST", route, sent);
    this.hrRequests.push({ eventId: m.eventId, tool, route, sent, status: res.status, body: res.body });
    const b = res.body;
    if (res.status !== 200 || b?.ok !== true || typeof b.text !== "string") {
      return `refused (${b?.code ?? b?.error?.code ?? res.status})`;
    }
    return b.text;
  }

  async onEvent(type: string, data: FakeCellEvent["data"]) {
    try {
      if (type === "cell.config.changed" && this.opts.autoAck) await this.ackAll();
      if (type === "cell.config.changed" && this.opts.deviceAuth?.profiles) {
        await this.syncProfiles(this.opts.autoAck && this.snapshot ? this.snapshot : await this.fetchCell());
      }
      if (type === "agent.mention.v1" && this.opts.autoReply) {
        await this.answerTurn(data as unknown as MentionPayload, true);
      }
      if (type === TURN_STOP_EVENT) {
        if (typeof data.eventId === "string" && typeof data.agentId === "string")
          this.opts.background?.stop(data.eventId, data.agentId);
        await this.stopTurn(data);
      }
      if (type === AgentChannelEventTypes.turnSteer && this.opts.steerCaps) await this.steerTurn(data);
      if (type === AgentChannelEventTypes.chatTitle && this.opts.titleFor) await this.nameChat(data);
      if (type === AgentChannelEventTypes.conversationCompact && this.opts.autoReply)
        await this.compact(data);
      if (type === CONSULT_REPLY_EVENT && this.opts.autoReply) {
        // 07.7-06: the asking bot's return turn, in the hop's thread in reply to the answer (or the question). Answered
        // like a mention, except that the answer is another bot's text: its `[[call …]]` directives never run.
        await this.answerTurn(data as unknown as ConsultReplyPayload, false);
      }
      if (type === WORK_SESSION_EVENT && this.opts.autoReply) {
        const w = data as unknown as WorkSessionWakePayload;
        await this.answerWithDone(w, async () => {
          await this.answerWake(w);
          return true;
        });
      }
      if (type === TASK_EVENT && this.opts.autoReply) {
        await this.answerTask(data as unknown as TaskEventPayload);
      }
      if (type === "agent.automation_run.v1" && this.opts.autoReply) {
        // A run is answered like a mention (07.6-06): on the anchor (`inReplyToMessageId` = the event's message) for its
        // turn (`eventId`); the anchor is in the thread the event names (flat in a DM). Only the persona's own calls run:
        // the server sentence carries no directives, and outside content is never read as one.
        const r = data as unknown as AutomationRunPayload;
        const fanOut = (r.turn?.tools ?? []).includes(BUILTIN_TOOLS.conversationOpen)
          ? (this.opts.fanOutFor?.(r) ?? null)
          : null;
        await this.answerWithDone(r, async () => {
          if (fanOut) {
            await this.answerFanOutRun(r, fanOut);
            return true;
          }
          const calls = this.opts.toolCallsFor?.(r) ?? [];
          const body =
            calls.length > 0
              ? (await this.simulateToolCalls(r, calls)).join("\n")
              : (this.opts.replyText ?? identityReply)(r);
          await this.replyToRun(r, body + this.suffixes(r));
          return true;
        });
        if (fanOut) return;
      }
      if (type === AUTOMATION_ITEM_EVENT && this.opts.autoReply && this.opts.itemCallsFor) {
        const item = data as unknown as AutomationItemPayload;
        await this.answerWithDone(item, async () => {
          await this.answerItem(item);
          return true;
        });
      }
      if (type === "agent.card_action.v1" && this.opts.autoReply) {
        // An approved grant (07.5 D-02): call the granted tool once, with exactly the granted arguments.
        const a = data as unknown as CardActionPayload;
        const grant = a.cardAction?.outcome === "approved" ? a.cardAction.grant : undefined;
        if (grant) {
          let args: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(grant.arguments) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              args = parsed as Record<string, unknown>;
            }
          } catch {
            /* the API sends canonical JSON; anything else re-runs with no arguments and is refused */
          }
          await this.answerWithDone(a, async () => {
            const lines = await this.simulateToolCalls(a, [{ tool: grant.tool, args }]);
            this.grantReruns.push({ eventId: a.eventId, tool: grant.tool, lines });
            await this.reply(a, lines.join("\n") + this.suffixes(a));
            return true;
          });
        } else if (a.cardAction?.outcome === "approved" && a.cardAction.connected) {
          // 07.41-10 (D-02 station 8): the asker finished connecting; the original request continues in this turn.
          const { service, label } = a.cardAction.connected;
          await this.answerWithDone(a, async () => {
            await this.reply(a, `Connected ${service}${label ? ` (${label})` : ""}. Continuing.`);
            return true;
          });
        } else if (a.cardAction?.outcome === "denied" && this.opts.replyOnDenied) {
          const by = a.cardAction.decidedBy?.displayName ?? "an approver";
          const note = a.cardAction.note ? ` (“${a.cardAction.note}”)` : "";
          await this.answerWithDone(a, async () => {
            await this.reply(a, `Card ${a.cardAction?.title}: denied by ${by}${note}`);
            return true;
          });
        } else if (this.opts.autoDone) {
          // A quiet card decision (e.g. a saved skill) is still a turn. Match the bridge's no-post outcome.
          await this.answerWithDone(a, async () => false);
        }
      }
      if (this.opts.pluginTools && (type === "plugin.install.v1" || type === "plugin.uninstall.v1")) {
        await this.runPluginFlow(type, data);
      }
      if (this.opts.hostMap && type === "mcp.probe") await this.runMcpProbe(data);
      if (this.opts.deviceAuth) {
        if (type === "provider.auth.start") void this.runDeviceFlow(data);
        if (type === "provider.auth.cancel") this.flows.get(String(data.flowId))?.abort();
        if (type === "provider.auth.revoke") await this.revoke(data);
      }
    } catch (err) {
      console.error("fake cell plugin handler failed", err);
    }
  }

  /**
   * Simulates the cell running each `[[call <tool> <json>]]` of a mention, the way apps/openclaw-channel does:
   * a tool is offered only when it (or a name ending in `__<tool>`) is in `turn.tools`; `ocw_memory_save` posts
   * `{eventId, agentId, text}` to `/agent-channel/v1/memories`; `ocw_board_card` calls the board routes itself
   * (`boardCall`, 07.1-13: like memory, never `/tool-calls`); `ocw_memory_list|read|write|propose` call
   * `/agent-channel/v1/memory/<list|read|write|propose>` (`memoryCall`, 07.2-17); `ocw_connector_list|call` and
   * `ocw_http_request` call `/agent-channel/v1/connectors/list|call` and `/http-requests` (`connectorCall`, 07.4-14);
   * `ocw_work_zone_projects` / `ocw_start_work_zone` call `/agent-channel/v1/work-zone/projects|proposals`
   * (`workZoneCall`, 07.5-12); `ocw_work_session_start|prompt|read|stop` call `/agent-channel/v1/work-sessions/<verb>`
   * (`workSessionCall`, 07.16-21); `ocw_sandbox_*` / `ocw_browser_*` call `/agent-channel/v1/sandbox|browser/<verb>`
   * (`sandbox` / `browser`, 07.8-08); `ocw_consult_agent` calls `/agent-channel/v1/consultations` (`consultCall`,
   * 07.7-10); `ocw_attachment_read` calls `/agent-channel/v1/attachments/read` (`attachmentRead`, 07.15-09);
   * `ocw_task_start|continue|finish` call `/agent-channel/v1/tasks/<verb>` (`taskCall`, 07.17.1.1.2-13); `ocw_hr_*`
   * call `/agent-channel/v1/hr/<verb>` and relay the API's text (`hrCall`, 07.19-10); `ocw_ask`, `ocw_notice` and
   * `ocw_reminder_create|list|cancel` call `/agent-channel/v1/questions`, `/notices` and `/reminders[/list|/cancel]`
   * (`turnToolCall`, 07.24-12), as do `ocw_file_send` (`/files/send`), since 07.26-17 `ocw_profile_propose`,
   * `ocw_skill_read` and `ocw_connector_find` (`/profile/propose`, `/skills/read`, `/connectors/find`) and, since
   * 07.27-20, `ocw_skill_draft` (`/skills/draft`); any other
   * tool asks `/agent-channel/v1/tool-calls` (with the call's `arguments` only when
   * its delivered flags carry `approval`, 07.5 D-01) and, when allowed, reports a result. Before any of that, a
   * `{{attachment:N}}` argument becomes the turn's N-th file id (`withAttachmentIds`; outside the list the call is not
   * sent and reads `refused (not_found)`). One line per call:
   * `Tool <offered name>: allowed | denied (<reason>) | approval_required | approval_pending | approval_denied |
   * approval_used`, `Tool <name>: saved | created | moved | waiting set | read | listed | written | proposed |
   * refused (<code>) | not offered`.
   */
  async simulateToolCalls(
    m: MentionPayload,
    calls: Array<{ tool: string; args: Record<string, unknown> }>,
  ): Promise<string[]> {
    const lines: string[] = [];
    const offered = m.turn?.tools ?? [];
    let boardCreates = 0;
    let consults = 0;
    for (const directive of calls) {
      const args = withAttachmentIds(m, directive.args);
      if (args === null) {
        lines.push(`Tool ${directive.tool}: refused (not_found)`);
        continue;
      }
      const call = { tool: directive.tool, args };
      if (isConnectorTool(call.tool)) {
        // The logical connector tool decides `ocw_connector_call` (connectorCall); list and http are offered by name.
        if (call.tool !== "ocw_connector_call" && !offered.includes(call.tool)) {
          const w = m.turn?.withheld?.find((x) => x.tool === call.tool);
          lines.push(`Tool ${call.tool}: ${w ? `refused (${w.reason})` : "not offered"}`);
          continue;
        }
        lines.push(`Tool ${call.tool}: ${await this.connectorCall(m, call.tool, call.args)}`);
        continue;
      }
      const connector = this.opts.reviewedConnector;
      if (connector && offered.includes(call.tool) && call.tool.startsWith(`${connector}__`)) {
        const result = await this.connectorCall(m, "ocw_connector_call", {
          connector,
          tool: call.tool.slice(connector.length + 2),
          arguments: call.args,
        });
        lines.push(`Tool ${call.tool}: ${result}`);
        continue;
      }
      const name = offered.find((t) => t === call.tool || t.endsWith(`__${call.tool}`));
      if (!name) {
        // Like apps/openclaw-channel's "Tools withheld in this conversation" block (06-10): say why, for whom.
        const withheld = m.turn?.withheld?.find(
          (w) => w.tool === call.tool || w.tool.endsWith(`__${call.tool}`),
        );
        lines.push(
          withheld
            ? `Tool ${call.tool}: not available for ${m.message.author.displayName} (${withheld.reason})`
            : `Tool ${call.tool}: not offered`,
        );
        continue;
      }
      if (name === BUILTIN_TOOLS.localFolder) {
        lines.push(`Tool ${name}: ${await this.localFolder(m, call.args)}`);
        continue;
      }
      if (name === BUILTIN_TOOLS.delegateBot) {
        lines.push(`Tool ${call.tool}: ${await this.delegatedCall(m, args)}`);
        continue;
      }
      if (isSearchTool(name)) {
        const result = await this.searchCall(m, name, args);
        if (name === BUILTIN_TOOLS.researchStart && result.body && "ok" in result.body && result.body.ok) {
          lines.push("I’ll check the sources and post the report here.");
        } else {
          lines.push(`Tool ${name}: ${result.text}`);
        }
        continue;
      }
      if (name === CONSULT_TOOL) {
        lines.push(`Tool ${call.tool}: ${await this.consultCall(m, call.args, ++consults)}`);
        continue;
      }
      if (name === BUILTIN_TOOLS.attachmentRead) {
        lines.push(`Tool ${call.tool}: ${await this.attachmentRead(m, call.args)}`);
        continue;
      }
      if (name === BUILTIN_TOOLS.chatOpen) {
        lines.push(`Tool ${call.tool}: ${await this.chatOpen(m, call.args)}`);
        continue;
      }
      const appTool = AppToolName.safeParse(name);
      if (appTool.success) {
        lines.push(`Tool ${name}: ${await this.appCall(m, appTool.data, call.args)}`);
        continue;
      }
      const turnTool = TURN_TOOLS[name];
      if (turnTool) {
        lines.push(`Tool ${call.tool}: ${await this.turnToolCall(m, turnTool, call.args)}`);
        continue;
      }
      if (isSandboxTool(name)) {
        lines.push(`Tool ${call.tool}: ${await this.sandbox(m, name, call.args)}`);
        continue;
      }
      if (isBrowserTool(name)) {
        lines.push(`Tool ${call.tool}: ${await this.browser(m, name, call.args)}`);
        continue;
      }
      if (name === "ocw_memory_save") {
        const res = await this.request<{ error?: { code?: string } }>("POST", "/memories", {
          eventId: m.eventId,
          agentId: m.agent.id,
          text: typeof call.args.text === "string" ? call.args.text : "",
        });
        lines.push(
          res.status === 200
            ? `Tool ${call.tool}: saved`
            : `Tool ${call.tool}: denied (${res.body?.error?.code ?? res.status})`,
        );
        continue;
      }
      if (name === "ocw_board_card") {
        lines.push(`Tool ${call.tool}: ${await this.boardCall(m, call.args, ++boardCreates)}`);
        continue;
      }
      if (isMemoryFileTool(name)) {
        lines.push(`Tool ${call.tool}: ${await this.memoryCall(m, name, call.args)}`);
        continue;
      }
      if (isWorkZoneTool(name)) {
        lines.push(`Tool ${call.tool}: ${await this.workZoneCall(m, name, call.args)}`);
        continue;
      }
      if (isWorkSessionTool(name)) {
        lines.push(`Tool ${call.tool}: ${(await this.workSessionCall(m, name, call.args)).line}`);
        continue;
      }
      if (BACKGROUND_TOOLS.some((t) => t === name)) {
        const request = backgroundCall({ eventId: m.eventId, agentId: m.agent.id }, name, call.args);
        if (!request) {
          lines.push(`Tool ${name}: refused (invalid_request)`);
          continue;
        }
        const res = await this.request<{ ok?: boolean }>("POST", request.path, request.body);
        lines.push(`Tool ${name}: ${res.status === 200 && res.body?.ok === true ? "accepted" : "refused"}`);
        continue;
      }
      if (isTaskTool(name)) {
        lines.push(`Tool ${call.tool}: ${await this.taskCall(m, name, call.args)}`);
        continue;
      }
      if (isHrTool(name)) {
        lines.push(`Tool ${call.tool}: ${await this.hrCall(m, name, call.args)}`);
        continue;
      }
      const params: { query?: string; url?: string } = {};
      if (typeof call.args.query === "string") params.query = call.args.query;
      if (typeof call.args.url === "string") params.url = call.args.url;
      // 07.5 D-01: the full arguments travel only for a tool with an approval policy on this turn.
      const flagged = m.turn?.toolFlags?.[name]?.approval !== undefined;
      this.toolCallRequests.push({
        eventId: m.eventId,
        tool: name,
        ...(flagged ? { arguments: call.args } : {}),
      });
      const res = await this.request<{ callId?: string; allowed?: boolean; reason?: string | null }>(
        "POST",
        "/tool-calls",
        {
          eventId: m.eventId,
          agentId: m.agent.id,
          tool: name,
          params,
          ...(flagged ? { arguments: call.args } : {}),
        },
      );
      // The line names the tool the turn offered (`<safe>__echo` for an MCP tool), like the gate saw it.
      if (res.status !== 200 || !res.body.allowed || !res.body.callId) {
        const reason = res.body?.reason ?? null;
        lines.push(
          reason?.startsWith("approval_")
            ? `Tool ${name}: ${reason}`
            : `Tool ${name}: denied (${reason ?? res.status})`,
        );
        continue;
      }
      await this.request("POST", `/tool-calls/${res.body.callId}/result`, {
        status: "ok",
        resultCount: 0,
        durationMs: 1,
      });
      lines.push(`Tool ${name}: allowed`);
    }
    return lines;
  }

  /** Every confined route call (07.8-08): the route, the keys sent (never values) and the status it got. */
  readonly folderRequests: Array<{
    eventId: string;
    agentId: string;
    result: AgentChannelLocalFolderResult;
  }> = [];
  /** The bot sees only the result kind in its reply. The synthetic test can compare
   * bytes through this in-memory log. Reuse the plugin's actual bounded transport. */
  private async localFolder(m: MentionPayload, args: Record<string, unknown>) {
    const turn = m.turn?.localFolder;
    if (!turn?.rights.length) return "refused";
    const client = createAgentChannelClient({ apiUrl: this.opts.apiUrl, token: () => this.opts.token });
    const identity = { eventId: m.eventId, agentId: m.agent.id };
    const card = "cardAction" in m ? (m as CardActionPayload).cardAction : null;
    if (
      card &&
      (card.outcome !== "approved" ||
        card.grant?.tool !== BUILTIN_TOOLS.localFolder ||
        card.grant.arguments !== "{}" ||
        Object.keys(args).length)
    )
      return "refused";
    try {
      const call = localFolderCall.parse(card ? await client.approvedFolder(identity) : args);
      if ("folderId" in call && !turn.rights.includes(call.op)) return "refused";
      const result = await client.localFolder({ ...identity, toolCallId: randomUUID(), call });
      this.folderRequests.push({ ...identity, result });
      return result.kind;
    } catch {
      return "refused";
    }
  }
  readonly confinedRequests: Array<{ eventId: string; route: string; keys: string[]; status: number }> = [];

  private async confined(m: MentionPayload, tool: SandboxTool | BrowserTool, args: Record<string, unknown>) {
    const route = confinedRoute(tool);
    const body = { ...args, eventId: m.eventId, agentId: m.agent.id };
    const res = await this.request<Loose | null>("POST", route, body);
    this.confinedRequests.push({
      eventId: m.eventId,
      route,
      keys: Object.keys(body).sort(),
      status: res.status,
    });
    return res;
  }

  /**
   * `ocw_sandbox_*` the way apps/openclaw-channel's sandbox-tools.ts sends it (07.8-06): `POST /agent-channel/v1/
   * sandbox/<verb>` with the mention's `eventId` and `agentId` beside the model's arguments. Answers the rendered result,
   * `refused (<code>)` when the API refused with a `SandboxRefusal` code, else `failed (<HTTP status>)`.
   */
  async sandbox(m: MentionPayload, tool: SandboxTool, args: Record<string, unknown>): Promise<string> {
    const res = await this.confined(m, tool, args);
    if (res.status === 200 && res.body) return renderSandbox(tool, res.body);
    const code = SandboxRefusal.safeParse(res.body?.error?.code);
    return code.success ? `refused (${code.data})` : `failed (${res.status})`;
  }

  /** Every `POST /attachments/read` the simulated tool made (07.15-09): the turn, the file id and the status it got. */
  readonly attachmentRequests: Array<{ eventId: string; attachmentId: string; status: number }> = [];

  /**
   * `ocw_attachment_read` the way apps/openclaw-channel's attachment-tool.ts sends it (07.15-06): `POST
   * /agent-channel/v1/attachments/read` with the mention's `eventId` and `agentId` beside the model's `attachmentId`,
   * nothing else. Answers `read <name>: <first line of the file's content>` for text, `image <name> (<mimeType>)` for an
   * image (never its bytes), `refused (<code>)` for a refusal (a 200 answer, or the error envelope's code otherwise),
   * else `failed (<HTTP status>)`.
   */
  async attachmentRead(m: MentionPayload, args: Record<string, unknown>): Promise<string> {
    const attachmentId = typeof args.attachmentId === "string" ? args.attachmentId : "";
    const res = await this.request<Loose | null>("POST", "/attachments/read", {
      eventId: m.eventId,
      agentId: m.agent.id,
      attachmentId,
    });
    this.attachmentRequests.push({ eventId: m.eventId, attachmentId, status: res.status });
    const b = res.body;
    if (res.status === 200 && b) {
      if (b.kind === "text") return `read ${b.name}: ${firstContentLine(String(b.text ?? ""))}`;
      if (b.kind === "image") return `image ${b.name} (${b.mimeType})`;
      if (b.kind === "refused") return `refused (${b.code})`;
    }
    return b?.error?.code ? `refused (${b.error.code})` : `failed (${res.status})`;
  }

  /** `ocw_browser_*` likewise (`/browser/<verb>`), refusals parsed with `BrowserRefusal`. */
  async browser(m: MentionPayload, tool: BrowserTool, args: Record<string, unknown>): Promise<string> {
    const res = await this.confined(m, tool, args);
    if (res.status === 200 && res.body) return renderBrowser(tool, res.body);
    const code = BrowserRefusal.safeParse(res.body?.error?.code);
    return code.success ? `refused (${code.data})` : `failed (${res.status})`;
  }

  /** Every connector or keychain route call the simulated tools made, with the status it got (07.4-14). */
  readonly connectorRequests: Array<{ eventId: string; route: string; status: number; body: unknown }> = [];

  /**
   * `ocw_connector_list | ocw_connector_call | ocw_http_request` the way apps/openclaw-channel's connector-tools.ts
   * sends them (07.4-09) to `POST /agent-channel/v1/connectors/list`, `/agent-channel/v1/connectors/call` and
   * `/agent-channel/v1/http-requests`: only the mention's event and agent ids beside the model's arguments, never a user id or a
   * credential (the API binds the asker to the stored turn). A connector call whose logical tool `<safe>__<tool>` is not
   * on the turn is not sent: withheld as `member_account` it reads `refused (member_account)`, else `not offered`.
   * Answers: list `<n> connectors, <k> keys`; call the API's content (`error: …` when it is an error result); http
   * `<status> <body>`; any refusal `refused (<code>)`.
   */
  private async connectorCall(m: MentionPayload, tool: ConnectorTool, args: Record<string, unknown>) {
    const turn = { eventId: m.eventId, agentId: m.agent.id };
    const send = async <T>(route: string, body: Record<string, unknown>) => {
      const res = await this.request<T & { error?: { code?: string } }>("POST", route, body);
      // Private request details are not part of the simulated agent's observation.
      const recorded =
        route === "/http-requests" && res.status !== 200
          ? { error: { code: res.body?.error?.code } }
          : res.body;
      this.connectorRequests.push({ eventId: m.eventId, route, status: res.status, body: recorded });
      return res;
    };
    const refused = (res: { status: number; body: { error?: { code?: string } } | null }) =>
      `refused (${res.body?.error?.code ?? res.status})`;
    if (tool === "ocw_connector_list") {
      const res = await send<{ connectors: unknown[]; keys: unknown[] }>("/connectors/list", turn);
      return res.status === 200
        ? `${res.body.connectors.length} connectors, ${res.body.keys.length} keys`
        : refused(res);
    }
    if (tool === "ocw_connector_call") {
      const connector = typeof args.connector === "string" ? args.connector : "";
      const name = typeof args.tool === "string" ? args.tool : "";
      const logical = `${connector}__${name}`;
      if (!(m.turn?.tools ?? []).includes(logical)) {
        const withheld = m.turn?.withheld?.find((w) => w.tool === logical);
        return withheld ? `refused (${withheld.reason})` : "not offered";
      }
      const res = await send<{ content: string; isError: boolean }>("/connectors/call", {
        ...turn,
        connector,
        tool: name,
        arguments: args.arguments && typeof args.arguments === "object" ? args.arguments : {},
      });
      if (res.status !== 200) return refused(res);
      return res.body.isError ? `error: ${res.body.content}` : res.body.content;
    }
    const res = await send<{ status: number; body: string }>("/http-requests", {
      ...turn,
      handle: args.handle,
      method: args.method,
      url: args.url,
      ...(args.headers ? { headers: args.headers } : {}),
      ...(args.body !== undefined ? { body: args.body } : {}),
    });
    return res.status === 200 ? `${res.body.status} ${res.body.body}` : refused(res);
  }

  /** Every `POST /consultations` the simulated `ocw_consult_agent` made (07.7-10), with the status and body it got. */
  readonly consultRequests: Array<{ eventId: string; status: number; body: unknown }> = [];

  /**
   * `ocw_consult_agent` the way apps/openclaw-channel's consult-tool.ts sends it (07.7-05): the target named by the model
   * (a bot id or `@handle`) must be one of `turn.consult.targets` (else `refused (not_a_target)`, nothing sent); then
   * `POST /agent-channel/v1/consultations` with only the turn's event and agent, the target's id, the trimmed question,
   * the mode (default `consult`) and the key `<eventId>:consult:<n>`. Answers the server's sentence, or
   * `refused (<code>)` (the body's `code`, else the error envelope's, else the HTTP status).
   */
  private async consultCall(m: MentionPayload, args: Record<string, unknown>, n: number): Promise<string> {
    const raw = typeof args.target === "string" ? args.target.trim().replace(/^@/u, "").toLowerCase() : "";
    const target = (m.turn?.consult?.targets ?? []).find(
      (t) => raw !== "" && (t.id.toLowerCase() === raw || t.handle.toLowerCase() === raw),
    );
    if (!target) return "refused (not_a_target)";
    const res = await this.request<{
      ok?: boolean;
      code?: string;
      sentence?: string;
      error?: { code?: string };
    } | null>("POST", "/consultations", {
      eventId: m.eventId,
      agentId: m.agent.id,
      target: target.id,
      question: typeof args.question === "string" ? args.question.trim() : "",
      mode: args.mode === "handoff" ? "handoff" : "consult",
      idempotencyKey: `${m.eventId}:consult:${n}`,
    });
    this.consultRequests.push({ eventId: m.eventId, status: res.status, body: res.body });
    if (res.status === 200 && res.body?.ok === true) return res.body.sentence ?? "sent";
    return `refused (${res.body?.code ?? res.body?.error?.code ?? res.status})`;
  }

  /** Every grant re-run (07.5 D-02): the card action's event, the granted tool and the lines it produced. */
  readonly grantReruns: Array<{ eventId: string; tool: string; lines: string[] }> = [];

  /** Every Work Zone route call the simulated tools made, with the body sent and the answer (07.5-12). */
  readonly workZoneRequests: Array<{
    eventId: string;
    route: string;
    sent: Record<string, unknown>;
    status: number;
    body: unknown;
  }> = [];

  /**
   * `ocw_work_zone_projects | ocw_start_work_zone` the way apps/openclaw-channel's work-zone-tools.ts sends them
   * (07.5-10) to `POST /agent-channel/v1/work-zone/projects` and `/work-zone/proposals`: the mention's `eventId` and
   * `agentId`, and for a proposal only `projectId`, `deviceId`, `prompt` and `runtime` from the model's arguments, never
   * a user id or a mode (the API binds the human to the stored turn and always starts on Ask first, `default`).
   * Answers `listed`, `proposed`, `refused (<code>)` for an in-band refusal or an HTTP error.
   */
  private async workZoneCall(m: MentionPayload, tool: WorkZoneTool, args: Record<string, unknown>) {
    const route = `/work-zone/${WORK_ZONE_TOOLS[tool]}`;
    const sent: Record<string, unknown> = { eventId: m.eventId, agentId: m.agent.id };
    if (tool === "ocw_start_work_zone") {
      for (const key of PROPOSAL_FIELDS) if (args[key] !== undefined) sent[key] = args[key];
    }
    const res = await this.request<{
      approvalId?: string;
      refused?: string;
      projects?: unknown[];
      error?: { code?: string };
    }>("POST", route, sent);
    this.workZoneRequests.push({ eventId: m.eventId, route, sent, status: res.status, body: res.body });
    if (res.status !== 200) return `refused (${res.body?.error?.code ?? res.status})`;
    if (typeof res.body?.refused === "string") return `refused (${res.body.refused})`;
    return tool === "ocw_work_zone_projects" ? "listed" : "proposed";
  }

  /** Every bot Work Zone session route call (07.16-21): the tool, the route, the body sent and the answer. */
  readonly workSessionRequests: Array<{
    eventId: string;
    tool: WorkSessionTool;
    route: string;
    sent: Record<string, unknown>;
    status: number;
    body: Loose | null;
  }> = [];

  /** Every `agent.work_session.v1` this fake cell answered (07.16-21): the transition and the reply's text. */
  readonly workSessionWakes: Array<{
    eventId: string;
    transition: WorkSessionWakePayload["workSession"]["transition"];
    workSessionId: string;
    text: string;
    /** 07.17-18: the lines of `wakeCallsFor`'s calls, on the wakes of an item's card only. */
    lines?: string[];
  }> = [];

  /**
   * `ocw_work_session_start | _prompt | _read | _stop` the way apps/openclaw-channel's work-session-tools.ts sends them
   * (07.16-08): `POST /agent-channel/v1/work-sessions/<verb>` with the mention's `eventId` and `agentId` and only the
   * tool's own keys the model gave (`WORK_SESSION_KEYS`; strings trimmed). Self-validated by its route, never
   * `/tool-calls`. Lines: `started <projectName> (<mode>)`, `proposed`, `queued`, `read <status>: <last output line>`,
   * `stopped`, `uploaded <path>`, `downloaded <name>` (07.17.1.1-14), `refused (<code>)` for an in-band refusal or the
   * error envelope's code (else the HTTP status).
   */
  async workSessionCall(
    m: MentionPayload,
    tool: WorkSessionTool,
    args: Record<string, unknown>,
  ): Promise<{ line: string; body: Loose | null }> {
    const route = `/work-sessions/${workSessionVerb(tool)}`;
    const sent: Record<string, unknown> = { eventId: m.eventId, agentId: m.agent.id };
    for (const key of WORK_SESSION_KEYS[tool]) {
      const value = args[key];
      if (value !== undefined) sent[key] = typeof value === "string" ? value.trim() : value;
    }
    const res = await this.request<Loose | null>("POST", route, sent);
    this.workSessionRequests.push({
      eventId: m.eventId,
      tool,
      route,
      sent,
      status: res.status,
      body: res.body,
    });
    const b = res.body;
    if (res.status !== 200 || !b) return { line: `refused (${b?.error?.code ?? res.status})`, body: b };
    switch (b.kind) {
      case "started":
        return { line: `started ${b.projectName} (${b.mode})`, body: b };
      case "proposed":
      case "queued":
      case "stopped":
        return { line: String(b.kind), body: b };
      case "read":
        return { line: `read ${b.session?.status}: ${lastOutputLine(b)}`, body: b };
      // 07.17.1.1-14 (D-02, D-03): the repo-relative path written, and the base name of the file brought back.
      case "uploaded":
        return { line: `uploaded ${b.path}`, body: b };
      case "downloaded":
        return { line: `downloaded ${b.name}`, body: b };
      default:
        return { line: `refused (${b.code ?? res.status})`, body: b };
    }
  }

  /** The `@handle` a wake reply mentions a person by (`userHandles`, else the wake's decider, else the name). */
  private handleOf(w: WorkSessionWakePayload, userId: string, displayName: string): string {
    const known =
      this.opts.userHandles?.[userId] ?? w.workSession.deciders.find((d) => d.id === userId)?.handle;
    return known ?? (displayName.trim().toLowerCase().replace(/\s+/gu, "-") || "asker");
  }

  /**
   * PD-26: answers `agent.work_session.v1` deterministically, on the card in its thread for the wake (`reply`: the
   * event's thread, `inReplyToMessageId` = the card message, `eventId` = the wake). `turn_done` calls
   * `ocw_work_session_read` (when the wake offers it) and replies `Done: <last output line> @<asker>`; `waiting_approval`
   * reads it too (when offered: the summary is a count only, WR-01) and replies `Needs approval: <tools> @<decider> …`
   * (`a tool` without the read; the bot never approves, D-10); `failed`, `ended` and `offline` reply
   * `<transition>: <summary> @<asker>`. Never for a held bot.
   */
  private async answerWake(w: WorkSessionWakePayload): Promise<void> {
    if (this.opts.holdAgents?.has(w.agent.id)) return;
    const ws = w.workSession;
    const asker = `@${this.handleOf(w, w.message.author.id, w.message.author.displayName)}`;
    const escalation = this.escalationByRoot.get(w.thread.rootMessageId);
    if (escalation && this.opts.wakeCallsFor && ws.transition === "turn_done") {
      // PD-22: the item's card. The spec's calls (the read, the move), then the people the automation names.
      const lines = await this.simulateToolCalls(
        w,
        this.opts.wakeCallsFor(w, { escalationHandles: escalation }),
      );
      const read = this.workSessionRequests
        .filter(
          (r) =>
            r.eventId === w.eventId && r.tool === BUILTIN_TOOLS.workSessionRead && r.body?.kind === "read",
        )
        .at(-1);
      const line = (read ? lastOutputLine(read.body) : "") || ws.summary;
      const people = escalation.length > 0 ? escalation.map((h) => `@${h}`).join(" ") : asker;
      const text = `Done: ${line} ${people}`;
      await this.reply(w, text);
      this.workSessionWakes.push({
        eventId: w.eventId,
        transition: ws.transition,
        workSessionId: ws.workSessionId,
        text,
        lines,
      });
      return;
    }
    const read = (w.turn?.tools ?? []).includes(BUILTIN_TOOLS.workSessionRead)
      ? () => this.workSessionCall(w, BUILTIN_TOOLS.workSessionRead, { workSessionId: ws.workSessionId })
      : null;
    let text: string;
    if (ws.transition === "turn_done") {
      let line = ws.summary;
      if (read) {
        const r = await read();
        line = r.body?.kind === "read" ? lastOutputLine(r.body) || ws.summary : r.line;
      }
      text = `Done: ${line} ${asker}`;
    } else if (ws.transition === "waiting_approval") {
      const tools = approvalToolsOf(read ? (await read()).body : null);
      const deciders = ws.deciders.map((d) => `@${d.handle}`);
      text = `Needs approval: ${tools}${deciders.length > 0 ? ` ${deciders.join(" ")}` : ""}`;
    } else {
      text = `${ws.transition}: ${ws.summary} ${asker}`;
    }
    await this.reply(w, text);
    this.workSessionWakes.push({
      eventId: w.eventId,
      transition: ws.transition,
      workSessionId: ws.workSessionId,
      text,
    });
  }

  /** Every memory route call the simulated memory tools made, with the status and body it got (07.2-17). */
  readonly memoryRequests: Array<{ eventId: string; route: string; status: number; body: unknown }> = [];

  /**
   * `ocw_memory_list|read|write|propose` the way apps/openclaw-channel's memory-files-tool.ts sends them (07.2-17): the
   * model's arguments as they are, next to the mention's `eventId` and `agentId`; never a user or owner id (the API binds
   * the human to the stored turn). Answers `listed`, `read`, `written`, `proposed`, `refused (<code>)` for an in-band
   * refusal or `denied (<code>)` for an HTTP error.
   */
  private async memoryCall(
    m: MentionPayload,
    tool: MemoryFileTool,
    args: Record<string, unknown>,
  ): Promise<string> {
    const route = `/memory/${MEMORY_FILE_TOOLS[tool]}`;
    const res = await this.request<{ refused?: string; error?: { code?: string } }>("POST", route, {
      ...args,
      eventId: m.eventId,
      agentId: m.agent.id,
    });
    this.memoryRequests.push({ eventId: m.eventId, route, status: res.status, body: res.body });
    await this.opts.afterMemoryResult?.({ eventId: m.eventId, route, status: res.status });
    if (res.status !== 200) return `denied (${res.body?.error?.code ?? res.status})`;
    const answer = {
      ocw_memory_list: AgentChannelMemoryListResponse,
      ocw_memory_read: AgentChannelMemoryReadResponse,
      ocw_memory_write: AgentChannelMemoryWriteResponse,
      ocw_memory_propose: AgentChannelMemoryProposeResponse,
    }[tool].safeParse(res.body);
    if (!answer.success) return "refused (bad_reply)";
    if ("refused" in answer.data) return `refused (${answer.data.refused})`;
    return MEMORY_FILE_DONE[tool];
  }

  /** Every board route call the simulated `ocw_board_card` made, with the status it got (07.1-13). */
  readonly boardRequests: Array<{ eventId: string; route: string; status: number }> = [];

  /**
   * `ocw_board_card` the way apps/openclaw-channel's board-tool.ts runs it (07.1-13): only the mention's event and agent
   * travel, never a conversation; a create is keyed `<eventId>:board:<n>`; a move or a waiting state reads the turn
   * thread's card version first (`POST /board/read`) and names it. Never card text on a change. Answers `created`,
   * `moved`, `waiting set`, `read` or `denied (<code>)`.
   */
  private async boardCall(m: MentionPayload, args: Record<string, unknown>, n: number): Promise<string> {
    const turn = { eventId: m.eventId, agentId: m.agent.id };
    type ErrorBody = { error?: { code?: string } };
    const call = async <T>(method: string, route: string, body: Record<string, unknown>) => {
      const res = await this.request<T & ErrorBody>(method, route, body);
      this.boardRequests.push({ eventId: m.eventId, route: `${method} ${route}`, status: res.status });
      return res;
    };
    const denied = (res: { status: number; body: ErrorBody | null }) =>
      `denied (${res.body?.error?.code ?? res.status})`;
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    // 07.17 (D-06, D-12), like the plugin: outside content or a session's output never creates a card or reads the board.
    const restricted = this.restrictedTurn(m);
    if (restricted && (args.action === "create" || args.action === "read")) return "denied (tainted)";
    if (restricted) return this.restrictedBoardChange(m, args, call);
    if (args.action === "create") {
      const res = await call<{ card: { messageId: string } }>("POST", "/board/cards", {
        ...turn,
        idempotencyKey: `${m.eventId}:board:${n}`,
        description: str(args.description) ?? "",
        ...(str(args.title) ? { title: str(args.title) } : {}),
        ...(str(args.columnId) ? { columnId: str(args.columnId) } : {}),
        ...(str(args.waitingOn) ? { waitingOn: str(args.waitingOn) } : {}),
      });
      return res.status === 201 || res.status === 200 ? "created" : denied(res);
    }
    const read = await call<{ card: { messageId: string; version: number } | null }>(
      "POST",
      "/board/read",
      turn,
    );
    if (read.status !== 200) return denied(read);
    if (args.action === "read") return "read";
    const card = read.body.card;
    if (!card) return "denied (not_a_card)";
    const change =
      args.action === "move"
        ? { move: { columnId: str(args.columnId) ?? "", afterCardId: str(args.afterCardId) ?? null } }
        : args.action === "set_waiting"
          ? { waitingOn: str(args.waitingOn) ?? "" }
          : null;
    if (!change) return "denied (unknown_action)";
    const res = await call("PATCH", `/board/cards/${card.messageId}`, {
      ...turn,
      expectedVersion: card.version,
      ...change,
    });
    if (res.status !== 200) return denied(res);
    return args.action === "move" ? "moved" : "waiting set";
  }

  /** A turn that started tainted, or read a Work Zone session's output (07.17 D-06, D-12): it may not read the board. */
  private restrictedTurn(m: MentionPayload): boolean {
    return (
      m.turn?.tainted === true ||
      this.workSessionRequests.some(
        (r) => r.eventId === m.eventId && r.tool === BUILTIN_TOOLS.workSessionRead,
      )
    );
  }

  /** The card versions this cell last saw (`<agentId>:<cardId>`), like the plugin's board-tool memory (07.17 D-06). */
  private readonly boardVersions = new Map<string, number>();

  /**
   * A move or waiting change on a turn that may not read the board (apps/openclaw-channel's board-tool.ts, 07.17 D-06):
   * the thread's card (or `cardId`) at the version this cell last saw, else 1 (a card the automation just opened); a 409
   * `board_card_version_conflict` whose details carry that card is retried ONCE at its version. The route decides.
   */
  private async restrictedBoardChange(
    m: MentionPayload,
    args: Record<string, unknown>,
    call: <T>(
      method: string,
      route: string,
      body: Record<string, unknown>,
    ) => Promise<{ status: number; body: (T & { error?: { code?: string } }) | null }>,
  ): Promise<string> {
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    const change =
      args.action === "move"
        ? { move: { columnId: str(args.columnId) ?? "", afterCardId: str(args.afterCardId) ?? null } }
        : args.action === "set_waiting"
          ? { waitingOn: str(args.waitingOn) ?? "" }
          : null;
    if (!change) return "denied (unknown_action)";
    const cardId = str(args.cardId) ?? m.thread.rootMessageId;
    const key = `${m.agent.id}:${cardId}`;
    type Card = { messageId?: string; version?: number };
    type Answer = { card?: Card; error?: { code?: string; details?: { card?: Card } } };
    const patch = (expectedVersion: number) =>
      call<Answer>("PATCH", `/board/cards/${cardId}`, {
        eventId: m.eventId,
        agentId: m.agent.id,
        expectedVersion,
        ...change,
      });
    let res = await patch(this.boardVersions.get(key) ?? 1);
    const current = res.body?.error?.details?.card;
    if (
      res.status === 409 &&
      res.body?.error?.code === "board_card_version_conflict" &&
      current?.messageId === cardId &&
      typeof current.version === "number"
    ) {
      res = await patch(current.version);
    }
    if (res.status !== 200) {
      if (res.status === 409) this.boardVersions.delete(key);
      return `denied (${res.body?.error?.code ?? res.status})`;
    }
    const version = res.body?.card?.version;
    if (typeof version === "number") this.boardVersions.set(key, version);
    return args.action === "move" ? "moved" : "waiting set";
  }

  /** Every `POST /conversations/open` this cell made (07.17-18): the body sent exactly, the status and the answer. */
  readonly conversationOpenRequests: Array<{
    eventId: string;
    sent: Record<string, unknown>;
    status: number;
    body: Loose | null;
  }> = [];

  /** Every `POST /chats/open` this cell made (07.23-31): the body sent exactly, the status and the answer. */
  readonly chatOpenRequests: Array<{
    eventId: string;
    sent: AgentChannelChatOpen;
    status: number;
    body: Loose | null;
  }> = [];

  /**
   * `ocw_chat_open` the way apps/openclaw-channel's chat-open-tool.ts sends it (07.23-14, D-03): `POST
   * /agent-channel/v1/chats/open` with exactly the body of `chatOpenBody` (never a person or a conversation: the API
   * takes the owner from the stored turn); a local refusal sends nothing. Answers `Opened chat «<title>».` (also for a
   * chat this call opened before), the contracts' sentence for an in-band refusal (`CHAT_OPEN_SENTENCES`, never the
   * API's text for a known code), else `refused (<code>)` (the error envelope's code, else the HTTP status).
   */
  async chatOpen(m: MentionPayload, args: Record<string, unknown>): Promise<string> {
    const built = chatOpenBody(m, args);
    if ("code" in built) return `refused (${built.code})`;
    const res = await this.request<Loose | null>("POST", "/chats/open", built.body);
    this.chatOpenRequests.push({ eventId: m.eventId, sent: built.body, status: res.status, body: res.body });
    const b = res.body;
    if (res.status === 200 && b?.ok === true) return `Opened chat «${built.body.title}».`;
    const known = ChatOpenRefusal.safeParse(b?.code);
    if (b?.ok === false && known.success) return CHAT_OPEN_SENTENCES[known.data];
    return `refused (${b?.code ?? b?.error?.code ?? res.status})`;
  }

  /** Every `POST /questions` this cell made (07.24-12): the body sent exactly, the status and the answer. */
  readonly askRequests: TurnToolRequest[] = [];
  /** Every `POST /notices` this cell made (07.24-12). */
  readonly noticeRequests: TurnToolRequest[] = [];
  /** Every `POST /reminders`, `/reminders/list` and `/reminders/cancel` this cell made (07.24-12). */
  readonly reminderRequests: TurnToolRequest[] = [];
  readonly workspaceRequests: TurnToolRequest[] = [];
  /** Every `POST /files/send` this cell made (07.25-19, `ocw_file_send`). */
  readonly fileSendRequests: TurnToolRequest[] = [];
  /** Every `POST /profile/propose` this cell made (07.26-17, `ocw_profile_propose`). */
  readonly profileRequests: TurnToolRequest[] = [];
  /** Every `POST /skills/read` this cell made (07.26-17, `ocw_skill_read`). */
  readonly skillRequests: TurnToolRequest[] = [];
  /** Every `POST /connectors/find` this cell made (07.26-17, `ocw_connector_find`), its answer exactly as received. */
  readonly connectorFindRequests: TurnToolRequest[] = [];
  /** Every `POST /skills/draft` this cell made (07.27-20, `ocw_skill_draft`), its answer exactly as received. */
  readonly skillDraftRequests: TurnToolRequest[] = [];
  /** Every `POST /connect` this cell made (07.41-10, `ocw_connect`), its answer exactly as received. */
  readonly connectRequests: TurnToolRequest[] = [];
  /** Every `POST /connections` this cell made (07.41-10, `ocw_connections`), its answer exactly as received. */
  readonly connectionsRequests: TurnToolRequest[] = [];
  /** Every compaction result this cell posted (07.27-20, D-32): the compaction, the outcome and the status it got. */
  readonly compactionResults: Array<{
    compactionId: string;
    outcome: AgentChannelCompactionResult["outcome"];
    status: number;
  }> = [];

  /**
   * `agent.conversation_compact.v1` (07.27-20, D-32): like the plugin's compactor, after the compaction ran
   * (`compactDelayMs`, default 200 ms) the result `{ outcome }` (`compactOutcome`, default `done`) goes to
   * `POST /compactions/<compactionId>/result`, built by the contracts' `AgentChannelCompactionResult`. Ids only.
   */
  private async compact(data: FakeCellEvent["data"]): Promise<void> {
    const compactionId = typeof data.compactionId === "string" ? data.compactionId : "";
    if (!compactionId) return;
    await new Promise((resolve) => setTimeout(resolve, this.opts.compactDelayMs ?? 200));
    const body = AgentChannelCompactionResult.parse({ outcome: this.opts.compactOutcome ?? "done" });
    const res = await this.request("POST", `/compactions/${compactionId}/result`, body);
    this.compactionResults.push({ compactionId, outcome: body.outcome, status: res.status });
  }

  /**
   * `ocw_ask`, `ocw_notice` and `ocw_reminder_create|list|cancel` the way apps/openclaw-channel sends them (07.24-12,
   * D-10, D-19), and since 07.26-17 `ocw_file_send`, `ocw_profile_propose`, `ocw_skill_read` and `ocw_connector_find`:
   * the tool's own keys from the model (any other key is dropped: never a person or a conversation, the API takes them
   * from the stored turn) plus the turn ids the tool's body takes (`turnIds`: `eventId` and `agentId`, `eventId` only
   * for the strict profile and skill bodies), parsed by the contracts' body schema (a
   * failure sends nothing: `refused (bad_args)`), posted to the tool's route and logged. Answers the tool's line on an
   * answer the contracts' schema accepts, the contracts' sentence for an in-band refusal of a known code (never the
   * API's own text), else `refused (<code>)` (the in-band code, the error envelope's code, else the HTTP status).
   */
  private async turnToolCall(m: MentionPayload, tool: TurnTool, given: Record<string, unknown>) {
    // ADR-0150: the person's permission leaves the arguments and travels as ids in a header, as in the plugin.
    const { allowed_by_message: allowed, ...args } = given;
    const claim =
      typeof allowed === "string" ? { [CHAT_CONSENT_HEADER]: `${m.eventId};${allowed};once` } : undefined;
    if (tool.log === "workspaceRequests" && Object.keys(args).some((key) => !tool.keys.has(key))) {
      return "refused (bad_args)";
    }
    const own = Object.fromEntries(Object.entries(args).filter(([key]) => tool.keys.has(key)));
    const turnIds = { eventId: m.eventId, agentId: m.agent.id };
    const ids = Object.fromEntries(tool.turnIds.map((key) => [key, turnIds[key]]));
    const body = tool.body.safeParse({ ...ids, ...own });
    if (!body.success) return "refused (bad_args)";
    const res = await this.request<Loose | null>("POST", tool.path, body.data, claim);
    this[tool.log].push({
      eventId: m.eventId,
      path: tool.path,
      sent: body.data,
      status: res.status,
      body: res.body,
    });
    const answer = res.status === 200 ? tool.answer.safeParse(res.body) : { success: false as const };
    if (answer.success && answer.data.ok === true) return tool.done(answer.data, body.data);
    const sentence = !answer.success
      ? undefined
      : tool.sentences === "api"
        ? typeof answer.data.sentence === "string" && answer.data.sentence
          ? answer.data.sentence
          : undefined
        : tool.sentences[String(answer.data.code)];
    if (sentence !== undefined) return sentence;
    const b = res.body;
    return `refused (${b?.code ?? b?.error?.code ?? res.status})`;
  }

  /** ADR-0173: `ocw_apps` and `ocw_app_data` pass the model's arguments whole and relay the API's text. */
  readonly appRequests: Array<{ call: Record<string, unknown>; status: number; reply: AppToolReply | null }> =
    [];
  private async appCall(
    m: MentionPayload,
    tool: AppToolName,
    call: Record<string, unknown>,
  ): Promise<string> {
    const body = AgentChannelApps.parse({ eventId: m.eventId, agentId: m.agent.id, tool, call });
    const res = await this.request("POST", "/apps", body);
    const reply = res.status === 200 ? AppToolReply.parse(res.body) : null;
    this.appRequests.push({ call, status: res.status, reply });
    return reply ? reply.text : `refused (${res.status})`;
  }

  /** Every item turn this cell answered (07.17-18): its thread root, the item's title and the lines its calls made. */
  readonly itemTurns: Array<{ eventId: string; rootMessageId: string; title: string; lines: string[] }> = [];

  /** The escalation handles of the item turns answered, by thread root (the card or message the run opened). */
  private readonly escalationByRoot = new Map<string, string[]>();

  /**
   * PD-22: a fan-out run. One read of `<connector>__list_records` (nothing sent, and nothing opened, when the turn does
   * not offer it), the way the real cell reaches that server: a server `GET /cell` renders (`org_secret`, the e2e ERP)
   * is called by the cell itself after the gate (`inCellMcpCall`); any other (per-member or organization account) goes
   * through `ocw_connector_call`, the API's proxy, which serves only those modes. Then exactly the plugin's
   * `ocw_conversation_open` body (`{ eventId, agentId, items }`, apps/openclaw-channel's conversation-open-tool.ts) with
   * an item per kept id, then one reply on the run card: `Opened <opened>, existing <existing>`, or the refusal.
   */
  private async answerFanOutRun(
    r: AutomationRunPayload,
    fanOut: { connector: string; select?: (ids: string[]) => string[] },
  ): Promise<void> {
    if (this.opts.holdAgents?.has(r.agent.id)) return;
    const logical = `${fanOut.connector}__list_records`;
    if (!(r.turn?.tools ?? []).includes(logical)) {
      const withheld = r.turn?.withheld?.find((w) => w.tool === logical);
      await this.replyToRun(
        r,
        `Tool ocw_connector_call: ${withheld ? `refused (${withheld.reason})` : "not offered"}`,
      );
      return;
    }
    const cell = await this.request<FakeCellSnapshot | null>("GET", "/cell");
    const rendered =
      cell.status === 200 ? cell.body?.mcpServers?.find((s) => s.safeName === fanOut.connector) : undefined;
    const tool = rendered ? logical : "ocw_connector_call";
    const listed = rendered
      ? await this.inCellMcpCall(r, rendered, "list_records", {})
      : await this.connectorCall(r, "ocw_connector_call", {
          connector: fanOut.connector,
          tool: "list_records",
          arguments: {},
        });
    const ids = idsOf(listed);
    if (!ids) {
      await this.replyToRun(r, `Tool ${tool}: ${listed}`);
      return;
    }
    const kept = fanOut.select ? fanOut.select(ids) : ids;
    const sent = {
      eventId: r.eventId,
      agentId: r.agent.id,
      items: kept.map((id) => ({ externalKey: id, title: `Order ${id}`, body: `Order ${id} from the ERP.` })),
    };
    const res = await this.request<Loose | null>("POST", "/conversations/open", sent);
    this.conversationOpenRequests.push({ eventId: r.eventId, sent, status: res.status, body: res.body });
    const b = res.body;
    if (res.status !== 200 || b?.ok !== true || !Array.isArray(b.results)) {
      const code = b?.code ?? b?.error?.code ?? res.status;
      await this.replyToRun(r, `Tool ${BUILTIN_TOOLS.conversationOpen}: refused (${code})`);
      return;
    }
    const results = b.results as Array<{ opened?: boolean; refused?: string | null }>;
    const opened = results.filter((x) => x.opened === true).length;
    const existing = results.filter((x) => x.opened !== true && !x.refused).length;
    await this.replyToRun(r, `Opened ${opened}, existing ${existing}`);
  }

  /**
   * A tool of an organization MCP server the cell renders (`GET /cell` → `mcpServers`: `org_secret`, its headers'
   * values for the cell only), run the way OpenClaw runs it: the plugin's gate first (`POST /tool-calls` with the
   * offered name `<safe>__<tool>`, the arguments only when the turn flags an approval on it), then the server itself
   * (`initialize`, `notifications/initialized`, `tools/call` over streamable HTTP with the rendered headers; `mcpHostMap`
   * rewrites its host), then `POST /tool-calls/:callId/result`. The connector proxy is never used for such a server
   * (it serves only the per-member and organization-account modes: `not_in_turn`). Returns the tool's text, or
   * `denied (<reason>)`, `approval_*`, `error: <text>`.
   */
  private async inCellMcpCall(
    m: MentionPayload,
    server: NonNullable<FakeCellSnapshot["mcpServers"]>[number],
    tool: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    const name = `${server.safeName}__${tool}`;
    const flagged = m.turn?.toolFlags?.[name]?.approval !== undefined;
    this.toolCallRequests.push({ eventId: m.eventId, tool: name, ...(flagged ? { arguments: args } : {}) });
    const gate = await this.request<{ callId?: string; allowed?: boolean; reason?: string | null } | null>(
      "POST",
      "/tool-calls",
      {
        eventId: m.eventId,
        agentId: m.agent.id,
        tool: name,
        params: {},
        ...(flagged ? { arguments: args } : {}),
      },
    );
    const callId = gate.body?.callId;
    if (gate.status !== 200 || gate.body?.allowed !== true || !callId) {
      const reason = gate.body?.reason ?? null;
      return reason?.startsWith("approval_") ? reason : `denied (${reason ?? gate.status})`;
    }
    const started = Date.now();
    let text = "";
    let isError = false;
    try {
      const rpc = mcpSession(server, this.opts.mcpHostMap);
      await rpc(1, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "ocw-fake-cell", version: "1.0.0" },
      });
      await rpc(null, "notifications/initialized");
      const called = await rpc(2, "tools/call", { name: tool, arguments: args });
      const content = (called.result?.content as Array<{ type?: string; text?: string }> | undefined) ?? [];
      text = content.map((c) => c.text ?? "").join("\n");
      isError = called.result?.isError === true;
    } catch (err) {
      text = err instanceof Error ? err.message : String(err);
      isError = true;
    }
    await this.request("POST", `/tool-calls/${callId}/result`, {
      status: isError ? "error" : "ok",
      resultCount: isError ? 0 : 1,
      durationMs: Date.now() - started,
    });
    return isError ? `error: ${text}` : text;
  }

  /** PD-22: an item turn. The spec's calls run in the item's thread (the reply answers the opened root). */
  private async answerItem(item: AutomationItemPayload): Promise<void> {
    if (this.opts.holdAgents?.has(item.agent.id)) return;
    const root = item.thread.rootMessageId;
    this.escalationByRoot.set(
      root,
      (item.automationItem?.escalation ?? []).map((e) => e.handle),
    );
    const calls = (await this.opts.itemCallsFor?.(item)) ?? [];
    const lines = calls.length > 0 ? await this.simulateToolCalls(item, calls) : [];
    const title = item.automationItem?.item.title ?? "";
    await this.reply(item, lines.length > 0 ? lines.join("\n") : `Read ${title}`);
    this.itemTurns.push({ eventId: item.eventId, rootMessageId: root, title, lines });
  }

  private step() {
    return new Promise((r) => setTimeout(r, this.opts.stepMs ?? 1200));
  }

  /** The marketplace executor, simulated: no download, no OpenClaw; the API re-scores the report as usual. */
  private async runPluginFlow(type: string, data: FakeCellEvent["data"]) {
    const step = () => this.step();
    const report = async (body: Record<string, unknown>) => {
      const res = await this.request("POST", "/plugins/report", body);
      this.pluginReports.push({ status: res.status, body });
      this.notify();
      return res;
    };
    const flowId = String(data.flowId);
    const pluginRowId = String(data.pluginRowId);
    if (type === "plugin.uninstall.v1") {
      await step();
      await report({ flowId, pluginRowId, state: "uninstalled", pluginId: String(data.pluginId) });
      return;
    }
    const packageName = String(data.packageName);
    await step();
    await report({ flowId, pluginRowId, state: "installing" });
    await step();
    const tools =
      this.opts.pluginTools?.[`${packageName}@${String(data.version)}`] ??
      this.opts.pluginTools?.[packageName] ??
      [];
    await report({
      flowId,
      pluginRowId,
      state: "installed",
      pluginId: typeof data.expectedPluginId === "string" ? data.expectedPluginId : packageName,
      version: String(data.version),
      declaredTools: tools.map((name) => ({ name })),
    });
  }

  /** The MCP probe, simulated with plain JSON-RPC over fetch (the fake MCP answers single JSON responses). */
  private async runMcpProbe(data: FakeCellEvent["data"]) {
    const probeId = String(data.probeId);
    const serverId = String(data.serverId);
    await this.step();
    const cell = await this.fetchCell();
    const server = cell.mcpServers?.find((s) => s.id === serverId);
    const send = async (body: Record<string, unknown>) => {
      const res = await this.request("POST", "/mcp/probe-results", body);
      this.probeReports.push({ status: res.status, body });
      this.notify();
    };
    if (!server) {
      await send({ probeId, serverId, ok: false, error: "The cell does not know this MCP server." });
      return;
    }
    const rpc = mcpSession(server, this.opts.hostMap);
    try {
      await rpc(1, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "ocw-fake-cell", version: "1.0.0" },
      });
      await rpc(null, "notifications/initialized");
      const listed = await rpc(2, "tools/list");
      const tools = ((listed.result?.tools as Array<Record<string, unknown>> | undefined) ?? []).map((t) => ({
        name: String(t.name),
        ...(typeof t.title === "string" ? { title: t.title } : {}),
        ...(typeof t.description === "string" ? { description: t.description } : {}),
        ...(t.annotations && typeof t.annotations === "object"
          ? {
              annotations: {
                readOnlyHint: (t.annotations as { readOnlyHint?: boolean }).readOnlyHint === true,
                destructiveHint: (t.annotations as { destructiveHint?: boolean }).destructiveHint === true,
              },
            }
          : {}),
      }));
      await send({ probeId, serverId, ok: true, tools });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await send({
        probeId,
        serverId,
        ok: false,
        error: /fetch failed/i.test(message) ? "Could not reach the MCP server." : message.slice(0, 300),
      });
    }
  }

  async reportAuth(body: Record<string, unknown>) {
    const res = await this.request("POST", "/provider-auth", {
      reporterId: this.opts.deviceAuth?.reporterId ?? this.reporterId,
      ...body,
    });
    this.authReports.push({ status: res.status, body });
    this.notify();
    return res;
  }

  /**
   * 07.18: this cell holds a sign-in of `provider` under `profileId` (a restarted cell's auth store, or a finished
   * sign-in). `credentials` keeps naming the provider's first profile, as OpenClaw's status does.
   */
  holdProfile(provider: string, profileId: string, account: FakeAuthAccount): void {
    const held = this.heldProfiles.get(provider) ?? new Map<string, FakeAuthAccount>();
    held.set(profileId, { email: account.email, planType: account.planType });
    this.heldProfiles.set(provider, held);
    this.syncCredential(provider);
  }

  /** 07.18: every profile of `provider` this cell holds, as a credential state report lists it (never a token). */
  profiles(provider: string): FakeAuthProfileReport[] {
    return [...(this.heldProfiles.get(provider) ?? new Map<string, FakeAuthAccount>())].map(
      ([profileId, a]) => ({ profileId, email: a.email, planType: a.planType, usable: true }),
    );
  }

  /**
   * 07.18: a credential state report (`flowId: null`) with every profile of `provider`: `connected` with the first
   * profile's account, or `disconnected` once none is left. Remembered once the API took it.
   */
  async reportProfiles(provider: string): Promise<void> {
    const profiles = this.profiles(provider);
    const first = profiles[0];
    const res = await this.reportAuth({
      provider,
      flowId: null,
      ...(first
        ? { state: "connected", account: { email: first.email, planType: first.planType } }
        : { state: "disconnected" }),
      profiles,
    });
    if (res.status === 200) this.reportedProfiles.set(provider, JSON.stringify(profiles));
  }

  /**
   * 07.18 (`deviceAuth.profiles`): what the plugin's sync does with the profile list. For each subscription the snapshot
   * lists, a changed list is reported; a provider the snapshot leaves out (not connected, or every bot account of the
   * pool off) is never reported. A no-op for a pre-07.18 fake.
   */
  async syncProfiles(cell: Pick<FakeCellSnapshot, "subscriptions">): Promise<void> {
    if (!this.opts.deviceAuth?.profiles) return;
    for (const sub of cell.subscriptions ?? []) {
      const now = JSON.stringify(this.profiles(sub.id));
      if ((this.reportedProfiles.get(sub.id) ?? "[]") !== now) await this.reportProfiles(sub.id);
    }
  }

  /** `provider.auth.revoke`: only the named profiles (then what is left is reported), else every one (E15). */
  private async revoke(data: FakeCellEvent["data"]): Promise<void> {
    const provider = String(data.provider);
    const only = Array.isArray(data.profileIds) ? data.profileIds.map(String) : null;
    this.revokes.push({ provider, profileIds: only });
    if (!only) {
      this.heldProfiles.delete(provider);
      this.credentials.delete(provider);
      this.revoked.push(provider);
      return;
    }
    const held = this.heldProfiles.get(provider);
    for (const id of only) held?.delete(id);
    this.syncCredential(provider);
    if (this.opts.deviceAuth?.profiles) await this.reportProfiles(provider);
  }

  private syncCredential(provider: string): void {
    const first = [...(this.heldProfiles.get(provider)?.values() ?? [])][0];
    if (first) this.credentials.set(provider, first);
    else this.credentials.delete(provider);
  }

  /**
   * Mirrors apps/openclaw-channel/src/provider-auth.ts: request a code, report it, poll until the owner
   * approves (or denies / it expires / the admin cancels), exchange, report the account. Never logs codes.
   */
  private async runDeviceFlow(data: FakeCellEvent["data"]) {
    const da = this.opts.deviceAuth;
    if (!da) return;
    const flowId = String(data.flowId);
    const provider = String(data.provider);
    if (Date.parse(String(data.startBefore)) < Date.now()) return; // stale replay
    const abort = new AbortController();
    this.flows.set(flowId, abort);
    const post = async (path: string, body: Record<string, string>, form = false) => {
      const res = await fetch(`${da.serverUrl}${path}`, {
        method: "POST",
        headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" },
        body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
        signal: abort.signal,
      });
      return { status: res.status, json: (await res.json()) as Record<string, string> };
    };
    try {
      const code = await post("/api/accounts/deviceauth/usercode", { client_id: "fake" });
      const pending = await this.reportAuth({
        provider,
        flowId,
        state: "pending",
        verificationUrl: `${da.serverUrl}/codex/device`,
        userCode: code.json.user_code,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      });
      if (pending.status !== 200) return; // claimed by another instance / closed
      for (;;) {
        await new Promise((r) => setTimeout(r, da.pollMs ?? 200));
        if (abort.signal.aborted) return;
        const poll = await post("/api/accounts/deviceauth/token", {
          device_auth_id: code.json.device_auth_id ?? "",
          user_code: code.json.user_code ?? "",
        });
        if (poll.status === 403) continue;
        if (poll.status !== 200) {
          const err =
            poll.json.error === "access_denied"
              ? "denied"
              : poll.json.error === "expired_token"
                ? "expired"
                : "failed";
          await this.reportAuth({
            provider,
            flowId,
            state: "error",
            error: { code: err, message: "device authorization failed" },
          });
          return;
        }
        const tokens = await post(
          "/oauth/token",
          {
            grant_type: "authorization_code",
            code: poll.json.authorization_code ?? "",
            code_verifier: poll.json.code_verifier ?? "",
          },
          true,
        );
        const claims = JSON.parse(
          Buffer.from((tokens.json.id_token ?? "").split(".")[1] ?? "", "base64url").toString("utf8") || "{}",
        ) as { email?: string; "https://api.openai.com/auth"?: { chatgpt_plan_type?: string } };
        const account = {
          email: claims.email ?? null,
          planType: claims["https://api.openai.com/auth"]?.chatgpt_plan_type ?? null,
        };
        // 07.18 (PD-12): the profile the sign-in is stored under, as apps/openclaw-channel reports it.
        const asked = typeof data.profileId === "string" && data.profileId ? data.profileId : null;
        const profileId = da.profiles ? (asked ?? `openai:${account.email ?? "default"}`) : asked;
        if (da.profiles && profileId) this.holdProfile(provider, profileId, account);
        else this.credentials.set(provider, account);
        await this.reportAuth({
          provider,
          flowId,
          state: "connected",
          account,
          ...(profileId ? { profileId } : {}),
        });
        return;
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        await this.reportAuth({
          provider,
          flowId,
          state: "error",
          error: { code: "failed", message: String(err).slice(0, 200) },
        });
      }
    } finally {
      this.flows.delete(flowId);
    }
  }

  private notify() {
    for (const w of this.waiters.splice(0)) w();
  }

  /** Resolves with the first event matching `pred` (already received or future). */
  async waitFor(pred: (e: FakeCellEvent) => boolean, timeoutMs = 10_000): Promise<FakeCellEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.events.find(pred);
      if (hit) return hit;
      const left = deadline - Date.now();
      if (left <= 0)
        throw new Error(`timed out waiting for cell event (got ${this.events.map((e) => e.type)})`);
      await new Promise<void>((r) => {
        const t = setTimeout(r, Math.min(left, 250));
        this.waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    }
  }

  async waitUntil(pred: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** Debug snapshot for failing specs: socket state and the durable events seen so far. */
  debugState(): { readyState: number | null; lastSeq: number; events: string[] } {
    return {
      readyState: this.ws?.readyState ?? null,
      lastSeq: this.lastSeq,
      events: this.events.map((e) => `${e.seq}:${e.type}`),
    };
  }

  async stop(): Promise<void> {
    this.opts.background?.disconnect();
    for (const f of this.flows.values()) f.abort();
    const ws = this.ws;
    this.ws = null;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((r) => {
      ws.onclose = () => r();
      ws.close();
      setTimeout(r, 1000);
    });
  }
}
