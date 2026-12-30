import {
  A2A_MAX_DEPTH,
  A2A_MAX_TARGETS,
  API_DRAFT_FLAGS,
  APP_TOOL_FLAGS,
  APPROVAL_ANSWER_FLAGS,
  ASK_FLAGS,
  ASK_NOTICE_REMINDER_TOOL_NAMES,
  ATTACHMENT_READ_FLAGS,
  ATTACHMENT_READ_LIMITS,
  AUTOMATION_MANAGE_FLAGS,
  BACKGROUND_TOOLS,
  BOOTSTRAP_TOOL_NAMES,
  type BotCapabilities,
  type BotCapabilityView,
  BROWSER_TOOL_NAMES,
  type BrowserToolName,
  BUILTIN_TOOLS,
  CHAT_OPEN_FLAGS,
  COMPUTER_FLAGS,
  COMPUTER_LIMITS,
  CONFINED_TOOL_FLAGS,
  CONNECT_FLAGS,
  CONNECTIONS_FLAGS,
  CONNECTOR_FIND_FLAGS,
  CONTEXT_READ_FLAGS,
  CONTEXT_READ_TOOL_NAME,
  CONVERSATION_OPEN_FLAGS,
  type ConfinedToolName,
  type ConsultTarget,
  capabilityKindOf,
  DELEGATE_FLAGS,
  FILE_SEND_FLAGS,
  HR_TOOL_FLAGS,
  HR_TOOL_NAMES,
  isConnectorLogicalTool,
  isDangerousToolName,
  isPerMemberMode,
  isPrivateBotChat,
  LOCAL_FOLDER_FLAGS,
  MAX_SANDBOX_CALLS_PER_TURN,
  MAX_TOOL_CALLS_PER_TURN,
  MAX_WEB_CALLS_PER_TURN,
  MINI_APP_TOOL_NAMES,
  NOTICE_FLAGS,
  OCW_WEB_TOOL_FLAGS,
  openClawToolCount,
  PERSONAL_WORK_TOOL_NAMES,
  PROFILE_PROPOSE_FLAGS,
  PULSE_OWN_FLAGS,
  PULSE_REPORT_FLAGS,
  REMINDER_CANCEL_FLAGS,
  REMINDER_CREATE_FLAGS,
  REMINDER_LIST_FLAGS,
  RESEARCH_TOOL_FLAGS,
  RESEARCH_TOOL_NAMES,
  RESEARCH_TURN_TOOL_NAMES,
  SANDBOX_TOOL_NAMES,
  SEARCH_TOOL_FLAGS,
  SEARCH_TOOL_NAMES,
  SETTINGS_FLAGS,
  SKILL_DRAFT_FLAGS,
  SKILL_FIND_FLAGS,
  SKILL_READ_FLAGS,
  TASK_TOOL_FLAGS,
  TASK_TOOL_NAMES,
  type TaskToolName,
  TEAMMATE_FLAGS,
  TURN_CATALOG_TOOLS_MAX,
  TURN_PLATFORM_RESERVE,
  TURN_SKILLS_LISTED_MAX,
  TURN_TOOLS_MAX,
  type TurnAttachment,
  type TurnContext,
  type TurnImportReview,
  TurnInvokedSkill,
  type TurnMemoryFile,
  type TurnMission,
  type TurnNow,
  type TurnOnboardingBlock,
  type TurnOriginKind,
  type TurnPersonRequest,
  type TurnPulse,
  TurnSkillSummary,
  type TurnTask,
  type TurnToolFlags,
  type TurnWithheldResource,
  type TurnWorkZone,
  WATCH_REPORT_FLAGS,
  WHATSAPP_DRAFT_FLAGS,
  WHATSAPP_READ_FLAGS,
  WORK_PROJECT_TOOL_FLAGS,
  WORK_PROJECT_TOOL_NAMES,
  WORK_SESSION_TOOL_FLAGS,
  WORK_SESSION_TOOL_NAMES,
  WORK_STATUS_FLAGS,
  WORK_ZONE_CONTROL_FLAGS,
  WORK_ZONE_SESSIONS_FLAGS,
} from "@ocw/contracts";
import {
  agentChats,
  agents,
  agentTurns,
  aiChatGrants,
  automations,
  botWorkSessions,
  conversationMembers,
  conversations,
  delegatedTurns,
  memberAccountShares,
  messages,
  routineBindings,
  type Tx,
  tenantOf,
  watchedRecords,
  workSessions,
} from "@ocw/db";
import { and, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { Env } from "../../config/env";
import type { Core } from "../../core";
import { actionTypeFor } from "../../lib/approval-actions";
import { type AttachmentRow, objectStorageConfigured } from "../artifact";
import { channelFacts, createConversationAccess } from "../chat";
import { type AccountOffer, connectorNotesFor } from "../connectors";
// Types only: the memory service is injected by the caller (a value import would be a module cycle).
import { type EffectiveVaultItem, effectiveVaultItems, unitAudienceAllows } from "../keychain";
import type { MemoryAudience, MemoryService } from "../memory";
import { loadPersonalLink, personalAccess } from "../messaging/personal-state";
import {
  agentResource,
  audienceCoverFacts,
  audienceCovers,
  channelResource,
  orgResource,
  type PermissionService,
  type PrincipalRef,
} from "../organization";
import { readsImages } from "../provider-models";
import { sandboxAvailable } from "../sandbox";
import {
  approvalModesFor,
  scheduledSelections,
  sharedAccountGrant,
  sharedConnectorGrant,
} from "../tool-approval";
import {
  type AccountGroupReason,
  type AccountsHere,
  accountsUsableHere,
  turnAccountOffers,
} from "./account-offer";
import { backgroundOffer } from "./background-offer";
import {
  type CatalogSource,
  directDelegationTurn,
  effectiveCapabilities,
  effectiveTools,
  proxiedSource,
  readCapabilities,
  taskPolicyFor,
  grantKey as toolKey,
} from "./capabilities";
import { loadAllGrants, loadCatalog, loadGrants } from "./catalog";
import {
  companyCellTools,
  connectedTools,
  servicesOwnersMayNotUse,
  type TaskContinuation,
} from "./connected-tools";
import { delegationOffer } from "./delegation-offer";
import { HR_AGENT_TOOLS, isOrganizationHrAgent } from "./hr-lock";
import { stickyMemberData } from "./member-data";
import { loadTurnMemory } from "./memory";
import { miniAppsAvailable, miniAppToolsForTurn } from "./mini-app-tools";
import { listOwnComputers } from "./own-computers";
import { internetConfigured, loadPolicy, type SearchEnv } from "./policy";
import { findBot, loadBotFacts } from "./routes";
import { buildTurnAttachments, withoutReadTool } from "./turn-attachments";
import { consumeTurn, effectiveDailyLimit, limitNotice } from "./usage";
import {
  personalFollowUpOf,
  type WhatsAppOffer,
  type WhatsAppOfferInput,
  whatsappOffer,
} from "./whatsapp-offer";

/**
 * The per-turn policy (D-07): the API decides, for every delivery, exactly which tools this bot may use for
 * this human right now and ships the result in `agent.mention.v1.turn`. The cell never recomputes it; it only
 * intersects with its snapshot. A policy or toggle change therefore bites on the next turn, before any
 * reconcile. Agent ∩ human is decided once per turn through the one resolver.
 */

type TurnTools = { tools: string[]; toolFlags: Record<string, TurnToolFlags> };

/**
 * `assemble`'s answer: the turn's tools plus which of them are proxied logical connector tools (quick 261116-k3p).
 * Those are reached through `ocw_connector_call` and are never OpenClaw function tools, so they never take one of the
 * provider's `TURN_TOOLS_MAX` slots (`openClawToolCount`) and are never evicted to make room.
 */
type AssembledTools = TurnTools & { connectorTools: ReadonlySet<string> };

/**
 * What a turn's keychain decision produced (07.4-11): the keys usable here, and the member's own keys the audience rule
 * withholds here (`member_account`). Server-side only: the turn payload names withheld keys by id and name, never more.
 */
export interface TurnKeys {
  usable: EffectiveVaultItem[];
  memberAccount: EffectiveVaultItem[];
  /** Unit keys withheld here because someone outside the unit reads the conversation (07.4-12, WINDOWS #191). */
  unitAudience: EffectiveVaultItem[];
}

/**
 * `currentTurn`'s answer: the tools and flags, plus the keychain decision and the withheld entries the proxy routes
 * re-check (07.4-12: a per-member tool withheld here as `member_account` is refused with that reason).
 */
export type CurrentTurnTools = TurnTools & {
  connectorWriteRules: ReadonlyMap<string, "always" | "when_tainted">;
  /** ADR-0166: a private default runs only with these accounts; a tool that is not here has no such limit. */
  connectorAccounts: ReadonlyMap<string, ReadonlySet<string>>;
  keys: TurnKeys;
  withheld: Withheld;
  /** Phase 07.17.1.1.2 (D-04): the bot may run long tasks on this turn (`computeTurn.longTasks`). */
  longTasks: boolean;
};

/**
 * Who reads a persona's answer in a shared AI chat (06-10, D-06, P-10): the joined humans who can read it, and whether a
 * team, department or the organization holds a grant (`unbounded`: the readers are not a list). Given only for AI chat
 * deliveries; channels and DMs pass none and keep their Phase 3.1 turn.
 */
/**
 * Phase 07.17.1.1.2 (D-02, PD-07): what a turn may do about the bot's long task in its thread, computed by the caller
 * (agent-channel's `taskOfferFor`; bot-capabilities never imports agent-channel) and gated here by `computeTurn`'s
 * `longTasks`. `start`: no active task, the three tools. `control`: the task's own current turn, or its requester's turn
 * while it waits: continue and finish, `turn.task` and the ledger's `task_id`. `view`: any other turn in that thread:
 * `turn.task` only.
 */
export interface TurnTaskOffer {
  offer: "start" | "control" | "view";
  task: TurnTask | null;
  taskId: string | null;
  mission?: TurnMission;
  helperScope?: string;
}

/** ADR-0151: all a run about a colleague's request may use, beside the owner's connected services. */
const PERSON_REQUEST_TOOLS: ReadonlySet<string> = new Set<string>([
  BUILTIN_TOOLS.search,
  BUILTIN_TOOLS.recall,
  BUILTIN_TOOLS.ocwWebSearch,
  BUILTIN_TOOLS.ocwWebRead,
  BUILTIN_TOOLS.connectorList,
  BUILTIN_TOOLS.connectorCall,
]);

/** The task tools each offer carries (A-04: the start turn may continue in the same turn). */
const TASK_OFFER_TOOLS: Readonly<Record<TurnTaskOffer["offer"], readonly TaskToolName[]>> = {
  start: TASK_TOOL_NAMES,
  control: [BUILTIN_TOOLS.taskContinue, BUILTIN_TOOLS.taskFinish],
  view: [],
};

export interface TurnAudience {
  userIds: readonly string[];
  unbounded: boolean;
}

type Withheld = NonNullable<TurnContext["withheld"]>;

/** Maximum tools per turn (`TurnContext.tools`). */
const MAX_TURN_TOOLS = TURN_TOOLS_MAX;

const PLATFORM_TOOLS: ReadonlySet<string> = new Set(Object.values(BUILTIN_TOOLS));

/** A tool of the platform (built in, `ocw_*` or a web tool) rather than an organization MCP server's tool. */
const isPlatformTool = (name: string): boolean => PLATFORM_TOOLS.has(name) || name.startsWith("ocw_");

/** How many of a turn's tools take a provider slot (`MAX_TURN_TOOLS`): every one but its logical connector tools. */
const slotsOf = (t: { tools: readonly string[]; connectorTools: ReadonlySet<string> }): number =>
  openClawToolCount(t.tools, t.connectorTools);

/**
 * Phase 07.27-30 (D-31, D-55): the turn-scoped platform tools the policy places in their reserved slots, exactly the set
 * `TURN_PLATFORM_RESERVE` counts (sandbox, browser, Work Zone sessions, tasks, `ocw_attachment_read`,
 * `ocw_consult_agent`, `ocw_conversation_open`, the question, notice and reminder tools, `ocw_file_send` and the
 * bootstrap, search and research tools). An invoked skill's `allowed-tools` never narrows them away. `ocw_pulse` is not
 * here: it uses a place that is always free on its turns (`TURN_PLATFORM_RESERVE`).
 */
export const PLATFORM_RESERVE_TOOLS: ReadonlySet<string> = new Set<string>([
  ...PERSONAL_WORK_TOOL_NAMES,
  ...WORK_PROJECT_TOOL_NAMES,
  ...SANDBOX_TOOL_NAMES,
  ...BROWSER_TOOL_NAMES,
  ...WORK_SESSION_TOOL_NAMES,
  ...TASK_TOOL_NAMES,
  ...BACKGROUND_TOOLS,
  ...SEARCH_TOOL_NAMES,
  ...RESEARCH_TOOL_NAMES,
  BUILTIN_TOOLS.attachmentRead,
  BUILTIN_TOOLS.consultAgent,
  BUILTIN_TOOLS.conversationOpen,
  ...ASK_NOTICE_REMINDER_TOOL_NAMES,
  BUILTIN_TOOLS.react,
  BUILTIN_TOOLS.fileSend,
  BUILTIN_TOOLS.contextRead,
  BUILTIN_TOOLS.localFolder,
  BUILTIN_TOOLS.delegateBot,
  // Phase 34 (D-03): the personal WhatsApp tools keep their reserved slots; plan 12 decides when they are offered.
  BUILTIN_TOOLS.whatsappRead,
  BUILTIN_TOOLS.whatsappDraft,
  BUILTIN_TOOLS.computer,
  BUILTIN_TOOLS.teammate,
  ...BOOTSTRAP_TOOL_NAMES,
  ...MINI_APP_TOOL_NAMES,
]);
if (PLATFORM_RESERVE_TOOLS.size !== TURN_PLATFORM_RESERVE) {
  throw new Error("PLATFORM_RESERVE_TOOLS must be the set TURN_PLATFORM_RESERVE counts");
}

/**
 * Phase 07.27-30 (D-55): how an invoked skill narrows a turn's tools, provided by the Agent Channel
 * (`skill-invoke.ts narrowByAllowedTools`; bot-capabilities never imports it): keeps the tools `allowed` names and the
 * reserve, adds none.
 */
export type NarrowByAllowedTools = (
  tools: readonly string[],
  flags: Readonly<Record<string, TurnToolFlags>>,
  allowed: readonly string[] | null,
  reserved: ReadonlySet<string>,
) => { tools: string[]; toolFlags: Record<string, TurnToolFlags> };

/** A tool a full turn may give up for a platform tool: an in-cell organization tool, never a platform or proxied one. */
const evictable = (t: { connectorTools: ReadonlySet<string> }) => (name: string) =>
  !isPlatformTool(name) && !t.connectorTools.has(name);

/** ADR-0157: the platform tools of a watch's turn: they read what its owner may read, and change nothing. */
const WATCH_TOOLS: ReadonlySet<string> = new Set<string>([
  ...SEARCH_TOOL_NAMES,
  BUILTIN_TOOLS.connectorList,
  BUILTIN_TOOLS.connectorCall,
  BUILTIN_TOOLS.memoryList,
  BUILTIN_TOOLS.memoryRead,
  BUILTIN_TOOLS.skillRead,
  BUILTIN_TOOLS.attachmentRead,
  BUILTIN_TOOLS.reminderList,
]);

/** ADR-0198: all a wake of Pulse may use beside its report. */
const PULSE_TOOLS: ReadonlySet<string> = new Set<string>([
  ...SEARCH_TOOL_NAMES,
  BUILTIN_TOOLS.memoryList,
  BUILTIN_TOOLS.memoryRead,
  BUILTIN_TOOLS.memorySearch,
  BUILTIN_TOOLS.skillRead,
]);

const MEMORY_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: true };
/** `ocw_memory_list` / `ocw_memory_read`: workspace memory (written or approved by people), changes nothing. */
const MEMORY_READ_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: false };
/**
 * `ocw_memory_propose`: changes nothing by itself (a person approves every proposal), so it stays usable after the turn
 * read untrusted content; the proposal is flagged as tainted instead (D-08).
 */
const MEMORY_PROPOSE_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: false };
/**
 * `ocw_agent_card` (06-14, D-07): its output is the API's own answer (trusted) and it only posts into the turn's own
 * conversation, as the reply itself does, so it stays usable after the turn read untrusted content.
 */
const CARD_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: false };
/**
 * `ocw_board_card` (07.1-10, D-07, C-01): creates and moves cards on the turn's board through the Agent Channel API. Its
 * output is the API's own answer (trusted), but it changes shared work, so it is side-effecting: a turn that read
 * untrusted content can no longer use it (the board routes refuse `tainted`).
 */
const BOARD_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: true };
/**
 * `ocw_http_request` (07.4-11, D-04): its output is a third-party answer (untrusted) and the method decides whether a
 * call changes anything; the turn carries the most dangerous combination, the proxy route claims per method (GET and
 * HEAD as reads).
 */
const HTTP_FLAGS: TurnToolFlags = { untrustedOutput: true, sideEffecting: true };
/** `ocw_connector_list` with only keychain handles to list (names and handles people wrote): trusted, changes nothing. */
const LIST_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: false };
/** Full connector descriptions and schemas contain outside text. Owner discovery
 * uses LIST_FLAGS only when the API serves the structural projection instead. */
const LIST_CONNECTORS_FLAGS: TurnToolFlags = { untrustedOutput: true, sideEffecting: false };
/**
 * `ocw_work_zone_projects` (07.5-08, D-03): the API's own list of the human's projects (names and ids only), trusted and
 * read-only, so a tainted turn may still list.
 */
const WORK_ZONE_PROJECTS_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: false };
/**
 * `ocw_start_work_zone` (07.5-08, D-03, APPROVE-04): trusted answer, always side-effecting: a turn that read untrusted
 * content can never propose a session (the proposal route claims it as side-effecting whatever the turn says).
 */
const START_WORK_ZONE_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: true };
/**
 * `ocw_automation_propose` (07.6-12, D-02, D-03): trusted answer, always side-effecting: a turn that read outside content
 * never proposes an automation (the route refuses it 403 `tainted`, the plugin before it).
 */
const AUTOMATION_PROPOSE_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: true };
/**
 * `ocw_record_update` (07.6-14, D-04, D-07): changes a record outside the workspace (side-effecting) and its answer
 * reflects outside values (untrusted). A turn that read outside content is refused unless a 07.5 grant covers the call.
 */
const RECORD_UPDATE_FLAGS: TurnToolFlags = { untrustedOutput: true, sideEffecting: true };
/**
 * `ocw_consult_agent` (07.7, D-08, D-09): the API's own answer (trusted), always side-effecting: a turn that read outside
 * content never consults another bot (the route's claim refuses it 403 `tainted`, the plugin before it).
 */
const CONSULT_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: true };

/**
 * The sandbox tools a turn is offered (07.8-05, D-12, P-05, P-06): every `ocw_sandbox_*` tool, `ocw_sandbox_import`
 * included since 07.8-25 (its route copies an attachment only when the conversation's audience covers the workspace's,
 * `audienceCovers`). Their static flags come from `CONFINED_TOOL_FLAGS` (the D-13 member-data rule and P-11's team-bot
 * rule stay server-side). Browser tools are offered from 07.8-14.
 */
const OFFERED_SANDBOX_TOOLS = SANDBOX_TOOL_NAMES;

/**
 * The browser tools a turn is offered (07.8-14, D-05, D-14, P-14): open, snapshot, act, wait and close, and the
 * screenshot only when the bot's model reads images (spike ii: an image from a tool reaches only a model declared
 * `input: ["text", "image"]`; any other model would read "(tool image omitted)"). `ocw_browser_signin` (07.8-21, D-11)
 * only where the member-account audience rule allows a member's own sign-in (`signIn`).
 */
function offeredBrowserTools(imageModel: boolean, signIn: boolean): BrowserToolName[] {
  return BROWSER_TOOL_NAMES.filter(
    (name) =>
      (name !== BUILTIN_TOOLS.browserSignIn || signIn) &&
      (name !== BUILTIN_TOOLS.browserScreenshot || imageModel),
  );
}

/**
 * The confined tools a bot's cell entry allows (`alsoAllow`, 07.8-08; WINDOWS #240): every `ocw_sandbox_*` tool while
 * the bot's Sandbox switch is on and every `ocw_browser_*` tool while its Browser switch is on, only while sandboxd is
 * configured. OpenClaw runs a plugin tool only when the agent entry allows it, and the cell-wide snapshot is computed
 * for no human, so the bot's own switch is the only fact it can use here. The organization switch, the kill state,
 * the resolver (modules, agent ∩ human) and the delivered tool list stay per-turn decisions (`turnPolicy`, every
 * confined route), so this list never widens what a turn may do: each turn narrows it (`toolsAllow`).
 */
export function confinedCellTools(
  caps: Pick<BotCapabilities, "sandbox" | "browser">,
  sandboxdConfigured: boolean,
): string[] {
  if (!sandboxdConfigured) return [];
  return [...(caps.sandbox ? SANDBOX_TOOL_NAMES : []), ...(caps.browser ? BROWSER_TOOL_NAMES : [])];
}

/**
 * Whether a catalog source acts with the asking member's own account (07.4 D-01): a per-member connector only. Its tools
 * follow the member-account audience rule. The organization's account (07.14) is an organization resource: its tools
 * get the organization-resource checks of every other catalog tool (`shared_with_group`, `not_every_participant`).
 */
function memberAccountSource(source: CatalogSource): boolean {
  return source.sourceKind === "mcp" && source.authMode !== undefined && isPerMemberMode(source.authMode);
}

/**
 * The audience rule for tools that act with a member's own account (07.4 D-03, D-07; CONN-03): per-member connectors and
 * personal keys are used only where that member alone reads the result: their one-person DM with the bot (`dm`, never a
 * DM holding two or more humans), an AI chat nobody else reads (`aiChatShared === false`), or a conversation where they
 * shared that resource explicitly (an active `member_account_shares` row). Anything else, unknown included, refuses.
 */
export function memberAccountAllowed(p: {
  scopeKind: string;
  aiChatShared: boolean | null;
  hasShare: boolean;
}): boolean {
  if (p.hasShare) return true;
  if (p.scopeKind === "dm") return true;
  return p.scopeKind === "ai_chat" && p.aiChatShared === false;
}

/**
 * Flags of a catalog tool (D-08 taint rule). Every MCP / plugin output is untrusted. MCP tools are
 * side-effecting unless read-only and non-destructive; plugin tools always are (their declarations are
 * untrusted). A source trusted for chained calls carries the taint exemption as `sideEffecting: false`.
 */
function catalogFlags(source: CatalogSource, sideEffecting: boolean): TurnToolFlags {
  const effecting = source.sourceKind === "plugin" ? true : sideEffecting;
  if (source.alwaysAskWrites && effecting)
    return { untrustedOutput: true, sideEffecting: true, approval: "always" };
  return { untrustedOutput: true, sideEffecting: effecting && !source.trustedChaining };
}

function assemble(
  effective: BotCapabilityView["effective"],
  conversationKind: string | null,
  catalog: readonly CatalogSource[],
  effectiveToolNames: ReadonlySet<string>,
  /** The turn's conversation is a board channel (07.1-10). The cell-wide view (null kind) never is. */
  board = false,
  /** At least one keychain item is usable on this turn (07.4-11); in the cell-wide view: the bot holds a key grant. */
  keys = false,
  /** The turn's human holds `work_session.create` (07.5-08); never in the cell-wide view (no human). */
  workZone = false,
  /**
   * The turn's human may propose automations here (07.6-12): `automation.create`, their one-person DM with the bot or a
   * channel they may post in, and a turn that does not start tainted; never in the cell-wide view (no human).
   */
  automations = false,
  /** The turn's message is in the thread of a card this bot watches with an update tool (07.6-14). */
  recordUpdate = false,
  /** ADR-0182: private defaults (`toolKey`s), offered after every tool somebody chose, so they never take its slot. */
  defaults: ReadonlySet<string> = new Set(),
): AssembledTools {
  const tools: string[] = [];
  const toolFlags: Record<string, TurnToolFlags> = {};
  const connectorTools = new Set<string>();
  /** The provider slots taken so far: every tool but the logical connector tools. */
  let slots = 0;
  const add = (name: string, flags: TurnToolFlags) => {
    if (toolFlags[name] || slots >= MAX_TURN_TOOLS) return;
    tools.push(name);
    toolFlags[name] = flags;
    slots++;
  };
  /** A proxied logical tool: never consumes a native provider slot. */
  const addConnector = (name: string, flags: TurnToolFlags) => {
    if (toolFlags[name]) return;
    tools.push(name);
    toolFlags[name] = flags;
    connectorTools.add(name);
  };
  if (effective.internet.effective) {
    add(BUILTIN_TOOLS.ocwWebSearch, OCW_WEB_TOOL_FLAGS);
    add(BUILTIN_TOOLS.ocwWebRead, OCW_WEB_TOOL_FLAGS);
  }
  // Memory (D-02, D-08; 07.2-11). Writes are DM-only (D-10): `ocw_memory_save` and `ocw_memory_write` only in the human's
  // one-person DM with the bot. List, read and propose wherever memory is effective: the Agent Channel routes decide every
  // call as the bot ∩ the human ∩ every reader of the conversation (the audience rule). A null kind = any conversation the
  // bot could ever be in (the cell-wide view).
  if (effective.memory.effective) {
    const privateChat = conversationKind === null || conversationKind === "dm";
    if (privateChat) add(BUILTIN_TOOLS.memorySave, MEMORY_FLAGS);
    add(BUILTIN_TOOLS.memoryList, MEMORY_READ_FLAGS);
    add(BUILTIN_TOOLS.memoryRead, MEMORY_READ_FLAGS);
    if (privateChat) add(BUILTIN_TOOLS.memoryWrite, MEMORY_FLAGS);
    add(BUILTIN_TOOLS.memoryPropose, MEMORY_PROPOSE_FLAGS);
  }
  // Agent Cards (06-14, P-11): every delivered turn, wherever the bot may reply (the card routes re-check posting).
  add(BUILTIN_TOOLS.agentCard, CARD_FLAGS);
  // Work Zone proposals (07.5-08, D-03, P-08): only for a human who may start sessions (07.3's Work Zone module deny
  // removes them); the proposal routes re-decide everything, and Start runs the human start's checks.
  if (workZone) {
    add(BUILTIN_TOOLS.workZoneProjects, WORK_ZONE_PROJECTS_FLAGS);
    add(BUILTIN_TOOLS.startWorkZone, START_WORK_ZONE_FLAGS);
  }
  // Board cards (07.1-10, D-07): only on a board channel's turns; every other turn keeps exactly its tool list.
  if (board && conversationKind === "channel") add(BUILTIN_TOOLS.boardCard, BOARD_FLAGS);
  // Natural-language automations (07.6-12, D-02, D-07): a proposal card only this human confirms; the route re-decides
  // everything and refuses a tainted turn.
  if (automations) add(BUILTIN_TOOLS.automationPropose, AUTOMATION_PROPOSE_FLAGS);
  // Watched-record writes (07.6-14, D-07): only in a watched card's thread on a board, for the watch's bot; the route
  // re-decides everything (the record from the thread, the rules, approvals, taint) at call time.
  if (recordUpdate && board && conversationKind === "channel") {
    add(BUILTIN_TOOLS.recordUpdate, RECORD_UPDATE_FLAGS);
  }
  // Proxied connectors and keys (07.4-11, D-04, D-07, C-01; 07.14 D-04). A turn carries the proxied tools (per-member
  // connectors and organization-account servers) under their logical `<safe>__<tool>` names (for the gate) plus the
  // static tools that reach them; the cell-wide view (null kind) carries the static names only, never a logical name
  // (they are not OpenClaw tools).
  const cellWide = conversationKind === null;
  const memberTools: TurnToolFlags[] = [];
  for (const source of catalog) {
    if (!proxiedSource(source)) continue;
    for (const t of source.tools) {
      if (effectiveToolNames.has(`${source.sourceKind}:${source.sourceId}:${t.name}`)) {
        memberTools.push(catalogFlags(source, t.sideEffecting));
      }
    }
  }
  if (keys || memberTools.length) add(BUILTIN_TOOLS.httpRequest, HTTP_FLAGS);
  if (memberTools.length > 0 || keys) {
    add(BUILTIN_TOOLS.connectorList, memberTools.length > 0 ? LIST_CONNECTORS_FLAGS : LIST_FLAGS);
  }
  if (memberTools.length > 0) {
    // The strictest of the turn's per-member tools: the cell's gate refines it per logical tool.
    add(BUILTIN_TOOLS.connectorCall, {
      untrustedOutput: memberTools.some((f) => f.untrustedOutput),
      sideEffecting: memberTools.some((f) => f.sideEffecting),
    });
  }
  // The bot's MCP and plugin tools last, up to `TURN_CATALOG_TOOLS_MAX` provider slots (quick 261113-e6s): the rest of
  // the turn is kept for the turn-scoped platform tools `computeTurn` adds afterwards (`TURN_PLATFORM_RESERVE`), so an
  // organization tool never takes a platform capability's place. A proxied source's logical tools are not OpenClaw
  // tools (the plugin reaches every one through `ocw_connector_call`): they take no slot.
  // Catalog results are paginated separately.
  const chosenFirst = defaults.size > 0 ? [false, true] : [false];
  for (const [source, byDefault] of chosenFirst.flatMap((d) => catalog.map((c) => [c, d] as const))) {
    const proxied = proxiedSource(source);
    if (cellWide && proxied) continue;
    for (const t of source.tools) {
      const key = `${source.sourceKind}:${source.sourceId}:${t.name}`;
      if (!effectiveToolNames.has(key) || defaults.has(key) !== byDefault) continue;
      const flags = catalogFlags(source, t.sideEffecting);
      if (proxied && isConnectorLogicalTool(t.name)) addConnector(t.name, flags);
      else if (slots < TURN_CATALOG_TOOLS_MAX) add(t.name, flags);
    }
  }
  return { tools, toolFlags, connectorTools };
}

/**
 * How many of a bot's usable catalog tools a channel turn cannot carry (`TURN_CATALOG_TOOLS_MAX`, after the platform
 * tools `assemble` adds first). The bot sheet shows it (`BotCapabilityView.toolsOverLimit`): a tool past the cap is never
 * offered, so the bot cannot call it. The turn-scoped platform tools (sandbox, Work Zone sessions, tasks, ...) have
 * their own reserved slots; a board, automation or record tool `assemble` adds on some turns takes one of the catalog's.
 * Only in-cell tools (organization MCP servers rendered in the cell, plugins) are ever over it: per-member connectors'
 * and organization-account servers' tools are proxied and take no slot.
 */
export function toolsOverLimit(
  effective: BotCapabilityView["effective"],
  catalog: readonly CatalogSource[],
  usable: ReadonlySet<string>,
  keys: boolean,
): number {
  const offered = new Set(assemble(effective, "channel", catalog, usable, false, keys).tools);
  let over = 0;
  for (const source of catalog) {
    for (const t of source.tools) {
      if (usable.has(`${source.sourceKind}:${source.sourceId}:${t.name}`) && !offered.has(t.name)) over++;
    }
  }
  return over;
}

interface ComputedTurn extends AssembledTools {
  toolResource: ReturnType<typeof agentResource>;
  connectorWriteRules: ReadonlyMap<string, "always" | "when_tainted">;
  /** ADR-0157: the catalog tools that change nothing, whatever trust their server has. */
  readTools: ReadonlySet<string>;
  /** ADR-0166: a private default runs only with these accounts; a tool that is not here has no such limit. */
  connectorAccounts: ReadonlyMap<string, ReadonlySet<string>>;
  keys: TurnKeys;
  effective: BotCapabilityView["effective"];
  /** The bot's display name and the daily limit that applies today (D-11). */
  botName: string;
  dailyLimit: number;
  /** With an audience only: the tools this turn does not offer, and why (06-10). */
  withheld: Withheld;
  /** The sandbox tools are offered (07.8-05): the turn carries `maxSandboxCalls`. */
  sandboxOffered: boolean;
  defaultModelRef: string;
  /** The model of the turn reads images: what a listed image's access depends on (07.15 PD-04, ADR-0187). */
  imageModel: boolean;
  /**
   * Phase 07.17.1.1.2 (D-04, PD-07): the bot may run long tasks (`loadTaskPolicy`'s rule over the policy this turn
   * already loaded). Adds no tool here; the task offer (07) is gated on it.
   */
  longTasks: boolean;
  /**
   * Code review IN-02: a task may start in the organization at all (`maxRunning` > 0). At 0 the start is never offered
   * (it could only answer `org_cap`); tasks already running keep their continue and finish.
   */
  longTaskStarts: boolean;
  /**
   * Phase 07.23 (D-03): a personal agent working for its owner (`agents.scope = 'personal'` and the turn's human is its
   * `owner_user_id`), the only turn `ocw_chat_open` is offered on.
   */
  personalOwner: boolean;
}

/**
 * The organization-resource checks of one tool (06-10, D-06), the agent acting for the turn's human: in an AI chat that
 * anyone may read (`audience.unbounded`) → `shared_with_group`; in one where the agent may not use the tool on behalf of
 * EVERY other listed reader (`bot.tool.use`, resolver) → `not_every_participant`; anywhere else (channels, DMs: no
 * audience) null. Every catalog tool without an account, and every `company` or `bot` connector account
 * (`accountsUsableHere`), is decided by this one rule, at offer time and at call time (07.40-14, gate parity).
 */
function organizationGroupCheck(
  tx: Tx,
  perms: PermissionService,
  p: {
    agentId: string;
    humanUserId: string;
    facts: Awaited<ReturnType<typeof loadBotFacts>>;
    audience: TurnAudience | null;
    tools?: string[];
  },
): (tool: string) => Promise<AccountGroupReason | null> {
  const audience = p.audience;
  const others = audience ? [...new Set(audience.userIds)].filter((id) => id !== p.humanUserId) : [];
  // Share the resolver's facts within this offer only. The proxy still rechecks a single tool at call time.
  async function commonTools(tools: string[]) {
    let kept = tools;
    for (const userId of others) {
      const resource = agentResource(p.facts, userId);
      kept = await perms.filterFor(
        tx,
        { kind: "agent", agentId: p.agentId, onBehalfOfUserId: userId },
        kept,
        "bot.tool.use",
        (tool) => ({ ...resource, tool }),
      );
      if (!kept.length) break;
    }
    return new Set(kept);
  }
  let shared: Promise<Set<string>> | undefined;
  return async (tool) => {
    if (!audience) return null;
    if (audience.unbounded) return "shared_with_group";
    if (!others.length) return null;
    if (p.tools) shared ??= commonTools(p.tools);
    const allowed = await (shared ?? commonTools([tool]));
    return allowed.has(tool) ? null : "not_every_participant";
  };
}

/**
 * `organizationGroupCheck` for a caller outside turn policy (the connector proxy, 07.40-14): the turn's bot read here;
 * a bot that is gone or disabled fails closed. `audience` is the AI chat's current readers (`audienceOf`), null
 * elsewhere, exactly as the call-time re-decision (`currentTurn`) receives it.
 */
export async function accountGroupCheck(
  tx: Tx,
  perms: PermissionService,
  p: { agentId: string; humanUserId: string; audience: TurnAudience | null },
): Promise<(tool: string) => Promise<AccountGroupReason | null>> {
  const row = await findBot(tx, p.agentId);
  if (!row || row.status === "disabled") return async () => "shared_with_group";
  return organizationGroupCheck(tx, perms, { ...p, agentId: row.id, facts: await loadBotFacts(tx, row) });
}

/**
 * The tools of one turn. Agent ∩ asking human, as always. With an `audience` (a shared AI chat, D-06): web tools follow
 * the asker (they reach only public pages), and every catalog tool (MCP servers, plugins: scoped data) is kept only when
 * no unit or organization grant makes the readers unbounded AND `bot.tool.use` is allowed for EVERY listed reader, the
 * agent acting on behalf of each; anything dropped is listed in `withheld`.
 */
export async function computeTurn(
  tx: Tx,
  perms: PermissionService,
  input: {
    agentId: string;
    humanUserId: string;
    conversationKind: string;
    /** Delivery only. A decision in another human’s transaction is scoped to its triggering card. */
    messageId?: string;
    /** The turn's conversation: needed for the member-account rule (07.4-11); without it that rule fails closed. */
    conversationId?: string | null;
    board?: boolean;
    /**
     * Offer the sandbox tools when `sandboxAvailable` allows them (07.8-05): delivery only, and only while sandboxd is
     * configured. The call-time re-decisions of the other routes never compute them; the sandbox routes decide each
     * call themselves.
     */
    sandbox?: boolean;
    /**
     * Phase 07.6 (D-12, P-22): an automation run's turn, with no person present. The browser family (a member's sign-in,
     * live control) is neither offered nor listed as withheld; the sandbox family is decided exactly as for any turn.
     */
    unattended?: boolean;
    /** The model chosen for this turn, `provider/model`; absent, the bot's own. */
    modelRef?: string | undefined;
    taskContinuation?: TaskContinuation;
    /** ADR-0137: an unattended run its owner scheduled or started keeps their private connector tools. */
    ownerRun?: boolean;
    /** Phase 07.6 (D-02): the turn starts tainted, so it is never offered `ocw_automation_propose`. */
    tainted?: boolean;
    /** ADR-0182: this delivery itself brings content from outside (never a mark that came with the chat). */
    broughtOutside?: boolean;
    /** ADR-0182: false = the turn's origin never carries the company's services (`companyServicesFor`). */
    companyServices?: boolean;
    /** Phase 07.6-14: the turn is in the thread of a card this bot watches with an update tool. */
    recordUpdate?: boolean;
  },
  env: SearchEnv,
  audience?: TurnAudience | null,
): Promise<ComputedTurn | null> {
  // Phase 07.23 (D-02, T-07.23-05-03): every capability rule below decides an agent chat exactly like the DM. Applied once
  // here (delivery and the call-time re-decisions both enter here with the stored kind); the ledger keeps the real kind.
  const p = { ...input, conversationKind: capabilityKindOf(input.conversationKind) };
  const row = await findBot(tx, p.agentId);
  // A disabled bot does nothing for anyone (deliveries skip it; the tool gate refuses).
  if (!row || row.status === "disabled") return null;
  const caps = readCapabilities(row);
  const policy = await loadPolicy(tx);
  const configured = await internetConfigured(tx, env, policy);
  const facts = await loadBotFacts(tx, row);
  const resource = agentResource(facts, p.humanUserId);
  const as: PrincipalRef = { kind: "agent", agentId: row.id, onBehalfOfUserId: p.humanUserId };
  const internet = (await perms.decide(tx, as, "bot.internet", resource)).allowed;
  // 07.5-08: the human may start Work Zone sessions (the grain a proposal's Start needs), decided by the resolver.
  const workZone = (
    await perms.decide(tx, { kind: "user", userId: p.humanUserId }, "work_session.create", orgResource())
  ).allowed;
  const automations = await mayProposeAutomations(tx, perms, p);
  const effective = effectiveCapabilities({
    scope: row.scope,
    caps,
    policy,
    configured: { internet: configured },
    human: { internet },
  });

  const catalog = await loadCatalog(tx, { descriptions: false });
  const connectorWriteRules = new Map<string, "always" | "when_tainted">();
  let connectorAccounts: ReadonlyMap<string, ReadonlySet<string>> = new Map();
  let privateDefaults: ReadonlySet<string> = new Set();
  const longTasks = taskPolicyFor({ scope: row.scope, caps, policy }).enabled;
  const grants = await loadGrants(tx, row.id);
  let offers: Awaited<ReturnType<typeof turnAccountOffers>> | undefined;
  const loadOffers = async () =>
    (offers ??= await turnAccountOffers(tx, { userId: p.humanUserId, agentId: row.id }));
  if (
    row.scope === "personal" &&
    row.ownerUserId === p.humanUserId &&
    p.conversationKind === "dm" &&
    p.conversationId &&
    (!p.unattended || p.ownerRun || (longTasks && p.taskContinuation)) &&
    !(await isOrganizationHrAgent(tx, row.id)) &&
    (await perms.decide(tx, { kind: "user", userId: p.humanUserId }, "bot.configure", resource)).allowed
  ) {
    const wake = p.taskContinuation && { ...p.taskContinuation, conversationId: p.conversationId };
    // ADR-0182: the company's services only where a person is asking and brought nothing from outside with it.
    const company = !p.unattended && !p.broughtOutside && p.companyServices !== false;
    const defaults = await connectedTools(tx, row, p.humanUserId, catalog, grants, loadOffers, wake, company);
    for (const name of defaults.writes) connectorWriteRules.set(name, "always");
    connectorAccounts = defaults.accounts;
    privateDefaults = new Set(defaults.enabled.map(toolKey));
    grants.push(...defaults.enabled);
  }
  // Decide the human side only for tools that pass every other check (the tool layer, one per tool).
  const candidates = effectiveTools({
    scope: row.scope,
    caps,
    policy,
    catalog,
    grants,
    humanToolAllowed: () => null,
  }).filter((t) => t.effective);
  const withheld: Withheld = [];
  const withhold = (tool: string, reason: Withheld[number]["reason"], resource?: TurnWithheldResource) => {
    if (withheld.length >= MAX_TURN_TOOLS) return;
    // One entry per tool; a member-account entry is one per connector or key (UI-SPEC R7).
    const seen = resource
      ? withheld.some((w) => w.resource?.kind === resource.kind && w.resource.id === resource.id)
      : withheld.some((w) => w.tool === tool && !w.resource);
    if (!seen) withheld.push(resource ? { tool, reason, resource } : { tool, reason });
  };
  // The member-account rule's facts (07.4-11): the conversation as the rule judges it (a thread through its channel or
  // DM), whether an AI chat is read by anyone else, and the asker's active shares there.
  const member = p.conversationId
    ? await memberAccountContext(tx, {
        conversationId: p.conversationId,
        conversationKind: p.conversationKind,
        agentId: row.id,
        humanUserId: p.humanUserId,
        audience: audience ?? null,
      })
    : null;
  const grant =
    member && p.messageId && p.conversationId
      ? await sharedConnectorGrant(tx, {
          messageId: p.messageId,
          conversationId: p.conversationId,
          judgedId: member.judged.id,
          agentId: p.agentId,
          userId: p.humanUserId,
        })
      : null;
  // 07.40 review MD-01: a re-run delivered inside the approver's decision transaction reads no offers for the asker; the
  // shared organization-held account its live grant is bound to (still in the asker's audience) is offered for that one
  // tool, and the conversation rule below still decides it.
  const grantedAccount =
    member && p.messageId && p.conversationId
      ? await sharedAccountGrant(tx, {
          messageId: p.messageId,
          conversationId: p.conversationId,
          agentId: p.agentId,
          userId: p.humanUserId,
        })
      : null;
  /** Fails closed without a conversation (the rule cannot be decided). */
  const memberMay = (kind: TurnWithheldResource["kind"], id: string, tool?: string) =>
    member !== null &&
    memberAccountAllowed({
      scopeKind: member.scopeKind,
      aiChatShared: member.aiChatShared,
      hasShare:
        member.shares.has(`${kind}:${id}`) ||
        (kind === "connector" && grant?.serverId === id && grant.tool === tool),
    });
  const sources = new Map(catalog.map((s) => [`${s.sourceKind}:${s.sourceId}`, s]));
  /** Who reads the judged conversation (`conversationReaders`), read once and only when a rule needs it. */
  let readers: TurnAudience | null = null;
  const readersHere = async (): Promise<TurnAudience> => {
    readers ??= member ? await conversationReaders(tx, member.judged, audience ?? null) : UNBOUNDED;
    return readers;
  };
  // Web is off for this asker only (their own permission), not for the bot: say so in a shared chat.
  if (audience && effective.internet.enabled && effective.internet.reason === "denied_for_you") {
    withhold(BUILTIN_TOOLS.ocwWebSearch, "denied_for_you");
    withhold(BUILTIN_TOOLS.ocwWebRead, "denied_for_you");
  }
  /** The organization-resource checks of one tool in a shared AI chat (one rule with the connector proxy). */
  const groupCheck = organizationGroupCheck(tx, perms, {
    tools: candidates.map((t) => t.tool),
    agentId: row.id,
    humanUserId: p.humanUserId,
    facts,
    audience: audience ?? null,
  });
  // 07.40-11 (D-04, R-02): the accounts this turn may use, per server: the asker's own and shared accounts and the bot's
  // own connected account (07.26 D-46), read once and only when a candidate is a proxied connector. A source with at
  // least one account is decided per account (`accountsUsableHere`, the filter the proxy reuses), never by the server's
  // auth mode; a source with none keeps the per-mode rule below.
  const accountsByServer = candidates.some((t) => {
    const source = sources.get(`${t.sourceKind}:${t.sourceId}`);
    return source !== undefined && proxiedSource(source);
  })
    ? await loadOffers()
    : new Map<string, AccountOffer[]>();
  const accountFacts = member
    ? { scopeKind: member.scopeKind, aiChatShared: member.aiChatShared, judged: member.judged }
    : null;
  const accountsHere = new Map<string, AccountsHere<AccountOffer>>();
  /**
   * The accounts of one server usable here for one tool (the organization's checks are per tool); an approved one-call
   * grant (07.5) covers the asker's own on its tool.
   */
  const usableHere = async (serverId: string, tool: string, accounts: readonly AccountOffer[]) => {
    const granted = grant?.serverId === serverId && grant.tool === tool;
    const key = `${serverId}:${tool}`;
    let here = accountsHere.get(key);
    if (!here) {
      here = await accountsUsableHere(
        tx,
        {
          humanUserId: p.humanUserId,
          facts: accountFacts,
          audience: audience ?? null,
          sharedHere: () => granted,
          readers: readersHere,
          group: () => groupCheck(tool),
        },
        accounts,
      );
      accountsHere.set(key, here);
    }
    return here;
  };
  const availableMcp = new Set(
    (
      await tx.execute(
        sql`select id from app.mcp_servers where app.mcp_server_usable(id,${p.humanUserId}::uuid)`,
      )
    ).rows.map((r) => String(r.id)),
  );
  /** A member-account entry names the connector (UI-SPEC R7): its id and name, never an account. */
  const memberResource = (s: CatalogSource): TurnWithheldResource => ({
    kind: "connector",
    id: s.sourceId,
    name: s.sourceName.slice(0, 80),
  });
  const allowed = new Set<string>();
  // Resolve the principal and rules once per turn decision, still testing every individual tool.
  const usableCandidates = candidates.filter((t) => t.sourceKind !== "mcp" || availableMcp.has(t.sourceId));
  const permitted = new Set(
    await perms.filterFor(tx, as, usableCandidates, "bot.tool.use", (t) => ({ ...resource, tool: t.tool })),
  );
  for (const t of usableCandidates) {
    if (!permitted.has(t)) {
      if (audience) withhold(t.tool, "denied_for_you");
      continue;
    }
    const source = sources.get(`${t.sourceKind}:${t.sourceId}`);
    let accounts = source && proxiedSource(source) ? (accountsByServer.get(source.sourceId) ?? []) : [];
    // ADR-0166: a private default is decided on its own accounts only, exactly as the proxy decides the call.
    const only = connectorAccounts.get(t.tool);
    if (only) {
      accounts = accounts.filter((a) => only.has(a.accountId));
      if (accounts.length === 0) continue;
    }
    if (
      source &&
      proxiedSource(source) &&
      grantedAccount?.serverId === source.sourceId &&
      grantedAccount.tool === t.tool &&
      !accounts.some((a) => a.accountId === grantedAccount.account.accountId)
    )
      accounts = [...accounts, { serverId: source.sourceId, ...grantedAccount.account }];
    if (source && accounts.length > 0) {
      // 07.40-11 (D-04, R-02): decided per account. The asker's own account where they alone read or shared it (their
      // explicit, audited choice covers that audience); a team or named-people account only where every reader is in its
      // audience; the company account and the bot's fixed account (D-31: the configurer shared it with everyone who
      // talks to the bot) only where the organization-resource checks pass (07.40-14: decided inside the one filter, so
      // a kept owner account never lets a company account answer where those checks withhold it). The proxy re-decides
      // the account at call time with the same filter: the tool is offered exactly when one account may answer.
      const here = await usableHere(source.sourceId, t.tool, accounts);
      if (here.kept.length === 0) {
        if (here.reason === "member_account") withhold(t.tool, "member_account", memberResource(source));
        else withhold(t.tool, here.reason ?? "shared_with_group");
        continue;
      }
      // 07.40 review LO-04: the bot's fixed account answers alone (D-31); while it needs reconnecting every call refuses,
      // so the tool is not offered and the turn says why (the call path answers the same for a call anyway).
      if (here.kept.every((a) => a.audienceKind === "bot" && a.status === "needs_reconnect")) {
        withhold(t.tool, "needs_reconnect");
        continue;
      }
      allowed.add(toolKey(t));
      continue;
    } else if (source && memberAccountSource(source)) {
      // No account at all on a per-member server: the member's own account rule decides, as before 07.40 (the call
      // answers with a connect card). The organization's account (07.14) is not a member's: it falls through to the
      // organization-resource checks below.
      if (memberMay("connector", source.sourceId, t.tool)) allowed.add(toolKey(t));
      else withhold(t.tool, "member_account", memberResource(source));
      continue;
    }
    const group = await groupCheck(t.tool);
    if (group) {
      withhold(t.tool, group);
      continue;
    }
    allowed.add(toolKey(t));
  }

  // Keychain (07.4-11, D-04, D-07): the keys this bot may use for this human (grant ∩ owner ∩ `vault.use`, the unit
  // audience being the resolver's unit-key precondition). The tx's user must be the turn's human: personal keys are
  // invisible to any other session (owner-only RLS), so a caller without it fails closed (personal keys absent), never
  // with another member's. Personal keys are the member's own account (the audience rule above). A unit key is used only
  // where the resolver allows `vault.use` on its unit to every reader of the conversation (07.4-12, WINDOWS #191: the
  // rule unit memory follows); organization keys serve every member. Without a conversation the readers are unknown:
  // unit keys fail closed.
  const usable: EffectiveVaultItem[] = [];
  const memberAccount: EffectiveVaultItem[] = [];
  const unitAudience: EffectiveVaultItem[] = [];
  for (const key of await effectiveVaultItems(tx, perms, { agentId: row.id, humanUserId: p.humanUserId })) {
    if (key.scope === "unit" && key.unitId !== null) {
      if (await unitAudienceAllows(tx, perms, key.unitId, await readersHere())) usable.push(key);
      else unitAudience.push(key);
      continue;
    }
    if (key.scope !== "personal" || memberMay("vault_item", key.id)) {
      usable.push(key);
      continue;
    }
    memberAccount.push(key);
    withhold(BUILTIN_TOOLS.httpRequest, "member_account", {
      kind: "vault_item",
      id: key.id,
      name: key.name.slice(0, 80),
    });
  }
  const assembled = assemble(
    effective,
    p.conversationKind,
    catalog,
    allowed,
    p.board === true,
    usable.length > 0,
    workZone,
    automations,
    p.recordUpdate === true,
    privateDefaults,
  );
  // ADR-0182: a change through a tool the cell runs itself asks like one through the proxy (the loop below).
  for (const name of connectorWriteRules.keys()) {
    if (assembled.toolFlags[name] && !assembled.connectorTools.has(name))
      assembled.toolFlags[name] = { untrustedOutput: true, sideEffecting: true, approval: "always" };
  }
  // Structural discovery in an interactive owner chat must not turn a direct
  // request into a read-then-write. Real provider results still taint the turn.
  const directOwner =
    row.scope === "personal" &&
    row.ownerUserId === p.humanUserId &&
    p.conversationKind === "dm" &&
    !p.unattended;
  if (directOwner && assembled.connectorTools.size && assembled.toolFlags[BUILTIN_TOOLS.connectorList])
    assembled.toolFlags[BUILTIN_TOOLS.connectorList] = LIST_FLAGS;
  const directSources = new Set(catalog.filter((s) => s.personalMcpActions).map((s) => s.sourceId));
  for (const { tool, sourceId, sideEffecting } of candidates) {
    if (!assembled.connectorTools.has(tool)) continue;
    // A provider's read-only hint cannot make a send safe after outside content.
    const action = actionTypeFor(tool);
    const memberSource =
      directSources.has(sourceId) && row.scope === "personal" && row.ownerUserId === p.humanUserId;
    const direct = directOwner && memberSource;
    if (
      action === "send" ||
      (isDangerousToolName(tool) && (sideEffecting || action !== "read")) ||
      (memberSource && (sideEffecting || (action !== "read" && action !== "other")))
    )
      connectorWriteRules.set(tool, direct ? "when_tainted" : "always");
    // In the owner's chat a change after outside content asks them. It is never refused outright (ADR-0125).
    else if (directOwner && (sideEffecting || action === "write") && !connectorWriteRules.has(tool))
      connectorWriteRules.set(tool, "when_tainted");
    const rule = connectorWriteRules.get(tool);
    if (rule)
      assembled.toolFlags[tool] = {
        untrustedOutput: true,
        sideEffecting: true,
        approval: rule,
      };
  }
  // The declared effect, not the turn's flag: a server trusted for chained calls carries its writes as reads there.
  const effecting = new Set(candidates.filter((t) => t.sideEffecting).map((t) => t.tool));
  const readTools = new Set(
    candidates
      .map((t) => t.tool)
      .filter(
        (tool) =>
          !effecting.has(tool) &&
          !connectorWriteRules.has(tool) &&
          !["send", "write", "delete"].includes(actionTypeFor(tool)),
      ),
  );
  // Bot sandboxes (07.8-05, D-09, D-12, P-05) and browsers (07.8-14): offered only when the resolver grants
  // `sandbox.use` / `browser.use` to the bot acting for this human (07.3 module denies included), the organization
  // switch is on, the organization is not killed and the bot's own switch is on: the one decision `sandboxAvailable`
  // makes, asked again at every call. When only the organization's switch or its kill stands in the way of a bot whose
  // own switch is on, the turn says so (`withheld`), so the bot can tell people why (WINDOWS #248).
  let sandboxOffered = false;
  const modelRef = input.modelRef ?? `${row.modelProvider}/${row.modelId}`;
  const slash = modelRef.indexOf("/");
  const imageModel = await readsImages(tx, modelRef.slice(0, slash), modelRef.slice(slash + 1));
  if (p.sandbox) {
    const families = [
      {
        kind: "sandbox" as const,
        tools: OFFERED_SANDBOX_TOOLS as readonly ConfinedToolName[],
        on: caps.sandbox,
      },
      {
        kind: "browser" as const,
        // D-11: a member's own sign-in follows 07.4's member-account rule (their private chat with the bot); a
        // browser session has no share, so a shared conversation never offers it.
        tools: offeredBrowserTools(
          imageModel,
          member !== null &&
            memberAccountAllowed({
              scopeKind: member.scopeKind,
              aiChatShared: member.aiChatShared,
              hasShare: false,
            }),
        ) as readonly ConfinedToolName[],
        on: caps.browser,
      },
    ];
    // D-12: nobody is there to sign in or watch a browser on an unattended run turn.
    for (const family of p.unattended ? families.filter((f) => f.kind !== "browser") : families) {
      const available = await sandboxAvailable(
        tx,
        perms,
        { agentId: row.id, userId: p.humanUserId },
        family.kind,
      );
      if (!available.ok) {
        if (family.on && (available.reason === "killed" || available.reason === "sandbox_off")) {
          withhold(`ocw_${family.kind}_*`, available.reason);
        }
        continue;
      }
      for (const name of family.tools) {
        if (assembled.toolFlags[name] || slotsOf(assembled) >= MAX_TURN_TOOLS) continue;
        const { untrustedOutput, sideEffecting } = CONFINED_TOOL_FLAGS[name];
        assembled.tools.push(name);
        assembled.toolFlags[name] = { untrustedOutput, sideEffecting };
      }
    }
    sandboxOffered =
      assembled.tools.includes(BUILTIN_TOOLS.sandboxExec) ||
      assembled.tools.includes(BUILTIN_TOOLS.browserOpen);
  }
  // Per-tool approvals (07.5-11, D-01, D-04, APPROVE-01): every offered tool with an effective `always` or
  // `when_tainted` rule for (bot, human) is flagged, so the gate sends exactly those calls' arguments. One policy load
  // per turn computation; delivery and the call-time re-decision share it. The cell-wide view never calls this.
  const modes = await approvalModesFor(tx, { agentId: row.id, userId: p.humanUserId }, assembled.tools);
  for (const [tool, mode] of modes) {
    const flags = assembled.toolFlags[tool];
    if (flags && flags.approval !== "always") assembled.toolFlags[tool] = { ...flags, approval: mode };
  }
  return {
    effective,
    toolResource: resource,
    botName: row.name,
    dailyLimit: effectiveDailyLimit(row.scope, caps, policy),
    withheld,
    connectorWriteRules,
    readTools,
    connectorAccounts,
    keys: { usable, memberAccount, unitAudience },
    sandboxOffered,
    defaultModelRef: `${row.modelProvider}/${row.modelId}`,
    imageModel,
    longTasks,
    longTaskStarts: policy.tasks.maxRunning > 0,
    personalOwner: row.scope === "personal" && row.ownerUserId !== null && row.ownerUserId === p.humanUserId,
    ...assembled,
  };
}

/**
 * Whether the turn's human may propose automations here (07.6-12, D-02, D-07): they hold `automation.create`, the turn
 * does not start tainted, and it is their one-person DM with the bot (`dm`) or a channel they may post in (a proposal
 * there delivers to that channel or its thread). Group DMs, shared DMs, AI chats and Work Zone sessions never offer it.
 */
async function mayProposeAutomations(
  tx: Tx,
  perms: PermissionService,
  p: { humanUserId: string; conversationKind: string; conversationId?: string | null; tainted?: boolean },
): Promise<boolean> {
  if (p.tainted) return false;
  if (p.conversationKind !== "dm" && p.conversationKind !== "channel") return false;
  const human = { kind: "user", userId: p.humanUserId } as const;
  if (!(await perms.decide(tx, human, "automation.create", orgResource())).allowed) return false;
  if (p.conversationKind === "dm") return true;
  // A channel's post right needs the channel: without it, fail closed.
  if (!p.conversationId) return false;
  const [conv] = await tx.select().from(conversations).where(eq(conversations.id, p.conversationId)).limit(1);
  if (conv?.kind !== "channel" || conv.archivedAt !== null) return false;
  const facts = await channelFacts(tx, conv, { kind: "user", id: p.humanUserId });
  return (await perms.decide(tx, human, "channel.post", channelResource(facts))).allowed;
}

/**
 * Phase 07.7 (D-04: channels only in v1): the conversation is a live channel, or a thread conversation of one. DMs,
 * group DMs, AI chats and Work Zone sessions never offer a consult.
 */
export async function inChannel(tx: Tx, conversationId: string): Promise<boolean> {
  const [conv] = await tx
    .select({
      kind: conversations.kind,
      parent: conversations.parentConversationId,
      archivedAt: conversations.archivedAt,
    })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (!conv || conv.archivedAt !== null) return false;
  if (conv.kind === "channel") return true;
  if (conv.kind !== "thread" || !conv.parent) return false;
  const [parent] = await tx
    .select({ kind: conversations.kind, archivedAt: conversations.archivedAt })
    .from(conversations)
    .where(eq(conversations.id, conv.parent))
    .limit(1);
  return parent?.kind === "channel" && parent.archivedAt === null;
}

/**
 * The tools (and their taint flags) this bot may use for this human in this kind of conversation, right now.
 * Used at delivery by `turnPolicy` and again at call time by the tool gate (03.1-04). With the conversation id the
 * member-account rule (07.4-11) is re-decided too, so a revoked share bites mid-turn.
 */
export async function currentTurnTools(
  tx: Tx,
  perms: PermissionService,
  p: {
    agentId: string;
    humanUserId: string;
    conversationKind: string;
    conversationId?: string | null;
    companyServices?: boolean;
  },
  env: SearchEnv,
  /** The AI chat's current audience (06-10): the gate re-decides scoped tools with today's readers. */
  audience?: TurnAudience | null,
): Promise<TurnTools & Pick<CurrentTurnTools, "connectorWriteRules">> {
  const turn = await currentTurn(tx, perms, p, env, audience);
  return { tools: turn.tools, toolFlags: turn.toolFlags, connectorWriteRules: turn.connectorWriteRules };
}

/**
 * `currentTurnTools` plus the keychain decision (07.4-11): the keys usable on this turn now, for the proxy routes.
 * The tx must carry `userId` = the turn's human (owner-only RLS on personal keys).
 */
export async function currentTurn(
  tx: Tx,
  perms: PermissionService,
  p: {
    agentId: string;
    humanUserId: string;
    conversationKind: string;
    conversationId?: string | null;
    unattended?: boolean;
    taskContinuation?: TaskContinuation;
    companyServices?: boolean;
  },
  env: SearchEnv,
  audience?: TurnAudience | null,
): Promise<CurrentTurnTools> {
  const turn = await computeTurn(tx, perms, p, env, audience);
  return turn
    ? {
        tools: turn.tools,
        toolFlags: turn.toolFlags,
        connectorWriteRules: turn.connectorWriteRules,
        connectorAccounts: turn.connectorAccounts,
        keys: turn.keys,
        withheld: turn.withheld,
        longTasks: turn.longTasks,
      }
    : {
        tools: [],
        toolFlags: {},
        connectorWriteRules: new Map(),
        connectorAccounts: new Map(),
        keys: { usable: [], memberAccount: [], unitAudience: [] },
        withheld: [],
        longTasks: false,
      };
}

function validTimeZone(zone: string | null | undefined): string {
  if (!zone) return "UTC";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return zone.length <= 64 ? zone : "UTC";
  } catch {
    return "UTC";
  }
}

/** The asking human's local time (D-12); invalid or missing zones fall back to UTC. */
export function turnNow(clientTimeZone: string | null | undefined, at = new Date()): TurnNow {
  const timeZone = validTimeZone(clientTimeZone);
  const local = new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeStyle: "short", timeZone })
    .format(at)
    .slice(0, 80);
  return { iso: at.toISOString(), timeZone, local };
}

/**
 * Memory lives only in one human's private chat with the bot (D-10, D-06 Pitfall 7): a `dm` with exactly one
 * human member. A group DM, or anything holding two or more humans, never reads or writes a note: one person's
 * memory would otherwise surface to the others.
 */
async function memoryScopeKind(tx: Tx, conversationId: string, conversationKind: string): Promise<string> {
  // Phase 07.23 (D-02): an agent chat is its owner's private chat with the bot, judged like the DM.
  if (capabilityKindOf(conversationKind) !== "dm") return conversationKind;
  const [row] = await tx
    .select({ humans: sql<number>`count(*)`.mapWith(Number) })
    .from(conversationMembers)
    .where(
      and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.memberKind, "user")),
    );
  const humanCount = row?.humans ?? 0;
  // Any other kind keeps memory off downstream (assemble and the memory gate only accept "dm").
  return humanCount === 1 ? "dm" : "dm_shared";
}

/** The private chat where a watch (ADR-0157) or the review of an app (ADR-0186) tells its owner what it found. */
export async function isWatchChat(tx: Tx, conversationId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: automations.id })
    .from(agentChats)
    .innerJoin(automations, eq(automations.id, agentChats.originRef))
    .where(
      and(
        eq(agentChats.conversationId, conversationId),
        eq(agentChats.originKind, "automation"),
        or(isNotNull(automations.watch), isNotNull(automations.appReview)),
      ),
    )
    .limit(1);
  return !!row;
}

/** Whether a conversation is a board channel (07.1-10): one indexed lookup by id, like `memoryScopeKind`. */
async function isBoardChannel(tx: Tx, conversationId: string, conversationKind: string): Promise<boolean> {
  if (conversationKind !== "channel") return false;
  const [row] = await tx
    .select({ layout: conversations.layout })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  return row?.layout === "board";
}

/**
 * Whether the turn's message is in the thread of a card this bot watches with an update tool (07.6-14): one indexed
 * lookup (the message by id, the watch by its unique card). A mention in the card's thread, or a 07.5 re-run on an
 * approval card posted there, both have the card as thread root.
 */
async function inWatchedThread(tx: Tx, p: { messageId: string; agentId: string }): Promise<boolean> {
  const [row] = await tx
    .select({ id: watchedRecords.id })
    .from(messages)
    .innerJoin(
      watchedRecords,
      and(
        eq(watchedRecords.cardMessageId, sql`coalesce(${messages.threadId}, ${messages.id})`),
        eq(watchedRecords.conversationId, messages.conversationId),
      ),
    )
    .where(
      and(
        eq(messages.id, p.messageId),
        eq(watchedRecords.agentId, p.agentId),
        isNotNull(watchedRecords.writeTool),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * The member-account rule's facts for a delivered turn (07.8-21): what `memberAccountAllowed` decides a member's own
 * browser sign-in and sealed session with (D-11), at call time. An AI chat is judged with its readers now
 * (`audienceOf`, passed by the caller); without them it counts as shared (fail closed).
 */
export async function memberAccountFacts(
  tx: Tx,
  p: { conversationId: string; conversationKind: string; agentId: string; humanUserId: string },
  audience: TurnAudience | null,
): Promise<{
  scopeKind: string;
  aiChatShared: boolean | null;
  judgedId: string;
  judged: { id: string; kind: string };
}> {
  const facts = await memberAccountContext(tx, { ...p, audience });
  return {
    scopeKind: facts.scopeKind,
    aiChatShared: facts.aiChatShared,
    judgedId: facts.judged.id,
    judged: facts.judged,
  };
}

/**
 * The facts the member-account rule needs (07.4-11): the scope kind of the conversation it judges (a thread through
 * its channel or DM; a `dm` only with exactly one human), whether an AI chat is read by anyone but the asker and this bot
 * (ADR-0019's `shared` minus the turn's own persona: an active grant, more than one reader, an unbounded audience or
 * another agent member; without an audience it counts as shared), and the asker's active shares there.
 */
async function memberAccountContext(
  tx: Tx,
  p: {
    conversationId: string;
    conversationKind: string;
    agentId: string;
    humanUserId: string;
    audience: TurnAudience | null;
  },
): Promise<{
  scopeKind: string;
  aiChatShared: boolean | null;
  shares: Set<string>;
  judged: { id: string; kind: string };
}> {
  let judgedId = p.conversationId;
  // Phase 07.23 (D-02): an agent chat is judged like the DM (one human, the owner, reads it).
  let judgedKind = capabilityKindOf(p.conversationKind);
  if (p.conversationKind === "thread") {
    const [conv] = await tx
      .select({ parent: conversations.parentConversationId })
      .from(conversations)
      .where(eq(conversations.id, p.conversationId))
      .limit(1);
    const [parent] = conv?.parent
      ? await tx
          .select({ id: conversations.id, kind: conversations.kind })
          .from(conversations)
          .where(eq(conversations.id, conv.parent))
          .limit(1)
      : [];
    judgedId = parent?.id ?? p.conversationId;
    judgedKind = parent?.kind ?? "thread";
  }
  // A "dm_shared" from delivery is already decided; `memoryScopeKind` passes any non-"dm" kind through.
  const scopeKind = await memoryScopeKind(tx, judgedId, judgedKind);
  let aiChatShared: boolean | null = null;
  if (scopeKind === "ai_chat") {
    const [grant] = await tx
      .select({ id: aiChatGrants.id })
      .from(aiChatGrants)
      .where(and(eq(aiChatGrants.conversationId, judgedId), isNull(aiChatGrants.revokedAt)))
      .limit(1);
    const [otherAgent] = await tx
      .select({ id: conversationMembers.memberId })
      .from(conversationMembers)
      .where(
        and(
          eq(conversationMembers.conversationId, judgedId),
          eq(conversationMembers.memberKind, "agent"),
          ne(conversationMembers.memberId, p.agentId),
        ),
      )
      .limit(1);
    const readers = p.audience ? new Set(p.audience.userIds) : null;
    aiChatShared =
      grant !== undefined ||
      otherAgent !== undefined ||
      readers === null ||
      p.audience?.unbounded === true ||
      [...readers].some((id) => id !== p.humanUserId);
  }
  const rows = await tx
    .select({ kind: memberAccountShares.resourceKind, id: memberAccountShares.resourceId })
    .from(memberAccountShares)
    .where(
      and(
        eq(memberAccountShares.userId, p.humanUserId),
        eq(memberAccountShares.conversationId, judgedId),
        isNull(memberAccountShares.revokedAt),
      ),
    );
  const connectorServers = rows.some((r) => r.kind === "connector")
    ? (
        await tx.execute(
          sql`select server_id from app.shared_connector_servers(${p.humanUserId}::uuid,${judgedId}::uuid)`,
        )
      ).rows
    : [];
  return {
    scopeKind,
    aiChatShared,
    shares: new Set([
      ...rows.filter((r) => r.kind !== "connector").map((r) => `${r.kind}:${r.id}`),
      ...connectorServers.map((r) => `connector:${r.server_id}`),
    ]),
    judged: { id: judgedId, kind: judgedKind },
  };
}

const UNBOUNDED: TurnAudience = { userIds: [], unbounded: true };

/**
 * Who reads what the bot says in the judged conversation (as `conversationAudience` for memory, 07.2-11): a DM or group
 * DM, or a private channel → its human members; a public channel → anyone (unbounded); an AI chat → the readers the
 * caller passed (`audienceOf`), unbounded without them; anything else → unbounded (fail closed).
 */
export async function conversationReaders(
  tx: Tx,
  judged: { id: string; kind: string },
  audience: TurnAudience | null,
): Promise<TurnAudience> {
  if (judged.kind === "ai_chat") return audience ?? UNBOUNDED;
  // `dm_shared`: a DM with two or more humans, as delivery labels it (`memoryScopeKind`).
  if (!["dm", "dm_shared", "group", "channel"].includes(judged.kind)) return UNBOUNDED;
  if (judged.kind === "channel") {
    const [conv] = await tx
      .select({ visibility: conversations.visibility })
      .from(conversations)
      .where(eq(conversations.id, judged.id))
      .limit(1);
    if (conv?.visibility !== "private") return UNBOUNDED;
  }
  const humans = await tx
    .select({ id: conversationMembers.memberId })
    .from(conversationMembers)
    .where(
      and(eq(conversationMembers.conversationId, judged.id), eq(conversationMembers.memberKind, "user")),
    );
  return { userIds: humans.map((h) => h.id), unbounded: false };
}

/**
 * `deliver: false` means no cell event (so no model call). `limit_reached` carries the notice the bot posts
 * instead (the caller decides whether to post it: always in a DM, once per conversation per day elsewhere)
 * and must be audited with `recordLimitReached`. `unavailable` (a disabled or deleted bot) posts nothing.
 */
export type TurnDecision =
  | { deliver: true; turn: TurnContext }
  | { deliver: false; reason: "unavailable"; notice: null }
  | { deliver: false; reason: "limit_reached"; notice: string; limit: number };

/**
 * The single per-turn entrypoint used by delivery (agent-channel mentions), inside the message transaction:
 * computes the effective turn, meters it against the bot's daily limit (D-11), records it in `agent_turns`
 * (the ledger the tool gate and memory saves trust) and returns it for `agent.mention.v1.turn`.
 */
/**
 * Phase 34 (D-03): the personal WhatsApp offer of a turn (`whatsappOffer`), with its inputs read here. The link and the
 * access are read only in the turn's human's own transaction (the personal tables are owner-only): in any other
 * transaction nothing is offered. The cheap structural terms are decided first, so most turns read nothing.
 */
export async function whatsappOfferFor(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  p: {
    humanUserId: string;
    personalOwner: boolean;
    scopeKind: string;
    ownerMessage: boolean;
    unattended?: boolean;
    chain?: {
      chainId: string | null;
      depth: number;
      answeringHopId: string | null;
      returningHopId: string | null;
    } | null;
    invoked?: unknown;
    importReview?: unknown;
    origin?: { kind: TurnOriginKind; ref: string | null };
  },
): Promise<WhatsAppOffer> {
  const ref = p.origin?.ref ?? null;
  const run = p.origin?.kind === "automation" && ref ? ref : null;
  const item = p.origin?.kind === "automation_item" && ref ? ref : null;
  const base: WhatsAppOfferInput = {
    personalOwner: p.personalOwner,
    humanIsOwner: tenantOf(tx).userId === p.humanUserId,
    scopeKind: p.scopeKind,
    ownerMessage: p.ownerMessage,
    unattended: !!p.unattended,
    chain: !!(p.chain?.chainId || p.chain?.answeringHopId || p.chain?.returningHopId || p.chain?.depth),
    invoked: !!p.invoked,
    importReview: !!p.importReview,
    automationSource: run ? "personal_whatsapp" : null,
    itemOfPersonalAutomation: !!item,
    access: "ok",
    link: { status: "connected" },
  };
  if (whatsappOffer(base).tools.length === 0) return whatsappOffer(base);
  const source = run ?? item;
  const followUp = source
    ? await personalFollowUpOf(tx, { automationId: source, humanUserId: p.humanUserId })
    : null;
  const access = await personalAccess({ core, perms }, tx, p.humanUserId);
  const link = access.ok ? await loadPersonalLink(tx, p.humanUserId) : null;
  return whatsappOffer({
    ...base,
    automationSource: run ? followUp : null,
    itemOfPersonalAutomation: !!item && followUp === "personal_whatsapp",
    access: access.ok ? "ok" : access.reason,
    link: link ? { status: link.status } : null,
  });
}

export async function turnPolicy(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  p: {
    agentId: string;
    humanUserId: string;
    conversationId: string;
    conversationKind: string;
    messageId: string;
    contextRefs?: number;
    chatModel?: Pick<typeof agentTurns.$inferSelect, "modelRef" | "modelChoice" | "effort">;
    eventId: string;
    clientTimeZone?: string | null;
    /**
     * Phase 07.6 (D-02, D-07, P-11): the turn starts tainted (`agent_turns.tainted` at insert): a run started by a webhook
     * or a mail, or any turn in a thread that holds inbound content. Side-effecting calls are refused from the first one.
     */
    briefOnly?: boolean;
    taintedAtStart?: boolean;
    /** ADR-0181: `taintedAtStart` came only with the chat, its history or the question answered (`taint_inherited`). */
    taintInherited?: boolean;
    /** Phase 07.6 (D-12): an automation run's turn (no person present): never the browser tools. */
    unattended?: boolean;
    /** ADR-0137: the run comes from its owner's schedule or Run now, never from a webhook or a mail. */
    ownerRun?: boolean;
    /**
     * Phase 07.7 (D-01, D-03): the turn's place in an agent chain, written to its `agent_turns` row. Absent = a turn
     * outside any chain (depth 0).
     */
    chain?: {
      chainId: string | null;
      depth: number;
      answeringHopId: string | null;
      returningHopId: string | null;
    } | null;
    /**
     * Phase 07.7 (D-04, D-08, D-09, P-05): the bots this turn may consult, decided by the caller with the canonical
     * `agent.message` decision. The turn is offered `ocw_consult_agent` (and `turn.consult`) only with at least one
     * target, below `A2A_MAX_DEPTH`, in a channel or a channel's thread, and when it does not start tainted.
     */
    consultTargets?: ConsultTarget[];
    /**
     * Phase 07.15 (D-02, PD-04): the ready attachment rows of the messages this turn reads (the current message's, then
     * the history window's newest first, each in upload order), already in listing order. Absent or empty = none.
     */
    attachments?: AttachmentRow[];
    /**
     * Phase 07.16 (D-05, D-21, PD-17): the Work Zone offer of this turn, computed by the caller (`workZoneOfferFor`;
     * bot-capabilities never imports work-session). Present = the six `ocw_work_session_*` tools (07.17.1.1 D-01) and
     * `turn.workZone`, when six tool slots remain. Absent or null = the turn is exactly what it was before the phase
     * (BWZ-06).
     */
    workZone?: TurnWorkZone | null;
    localFolder?: TurnContext["localFolder"];
    /**
     * Phase 07.17 (D-02, PD-07): the run this turn may open conversations for, computed by the caller
     * (`deliverAutomationRun`, for runs of fan-out automations only; bot-capabilities never imports automation). Present
     * = `ocw_conversation_open` with `CONVERSATION_OPEN_FLAGS`, when a tool slot remains. Absent or null = the turn is
     * exactly what it was before the phase (E9).
     */
    conversationOpen?: { automationId: string; runId: string } | null;
    /** ADR-0157: a watch's run: the turn keeps only tools that read, and `ocw_watch_report`. */
    watchRun?: boolean;
    /**
     * Phase 07.17.1.1.2 (D-02, PD-07): the turn's task offer, computed by the caller (`taskOfferFor`). Used only while
     * `computeTurn` says the bot may run long tasks (`longTasks`); absent, null or long tasks off = the turn is exactly
     * what it was before the phase (P5).
     */
    task?: TurnTaskOffer | null;
    /**
     * Phase 07.19 (D-30, research Pattern 2): the HR offer, computed by the caller (the hr module's `offerFor`;
     * bot-capabilities never imports hr): non-null only on a person's turn of the organization's HR agent. Present = the
     * eleven `ocw_hr_*` tools, all or none, after the task tools. Absent or null = the turn is exactly what it was before
     * the phase (every other bot).
     */
    hr?: { manager: boolean } | null;
    /**
     * Phase 07.23 (D-07, R8): what started this turn and the stable id of its source, written to its `agent_turns` row
     * (`origin_kind`, `origin_ref`) at this, its single insert. Derived by the caller (`buildMentionEvents`) from the
     * delivery code's server state, never from message text. Absent = `mention` with no ref.
     */
    origin?: { kind: TurnOriginKind; ref: string | null };
    /**
     * Phase 07.26 (D-03): the onboarding interview's blocks (the internal `onboarding` skill and the person's context),
     * computed by the caller (`onboardingBlocksFor`): only on the owner's turns of their personal agent in the interview's
     * conversation while it runs, and in its short after-save window (Phase 33 WR-01). Absent or null = no
     * `turn.onboarding`.
     */
    onboarding?: TurnOnboardingBlock | null;
    /**
     * Phase 07.26 (D-18): the import an `import` review turn reviews, computed by the caller (the assistant-import
     * module's `importReviewFor`). Absent or null = no `turn.importReview`.
     */
    importReview?: TurnImportReview | null;
    /**
     * ADR-0151: the colleague's request this run is about, from the module that owns it. Present = the closed tool set of
     * such a run, whatever else the bot may do.
     */
    personRequest?: TurnPersonRequest | null;
    /**
     * ADR-0198: what this wake of Pulse is told. Present = the closed tool set of a wake, and a turn that spends none of
     * the bot's daily ones: the wakes have their own daily limit, so Pulse never takes a turn from the person's work.
     */
    pulse?: TurnPulse | null;
    /**
     * Phase 07.26 / 07.27 (D-21, D-22): the turn's skill listing (name, description, `required`), computed by the caller
     * (`skillListingForTurn`: listed system skills, then the subject's store skills the audience may read). Kept as `turn.skills` only when the turn offers `ocw_skill_read` (never the HR agent's
     * locked turn), so a listing never comes without its tool. Absent or empty = no `turn.skills`.
     */
    skills?: TurnSkillSummary[];
    /**
     * Phase 07.27 (D-22): how many effective skills did not fit the listing (`TURN_SKILLS_LISTED_MAX`); set as
     * `turn.moreInstalled` only when positive and only beside a listing (the turn offers `ocw_skill_read`).
     */
    moreInstalled?: number;
    /**
     * Phase 07.27-30 (D-25, D-31, D-33, D-55): the skill the person invoked with `/name`, resolved by the caller
     * (`skill-invoke.ts resolveInvocation`, `used` only) for this bot and this conversation's readers. Set as
     * `turn.invokedSkill`; its `allowed-tools` (`ocw_*` tokens only; null = none) narrow the turn's tools once the offer
     * is final, through `narrowByAllowedTools`, never widening them and never touching the platform reserve; an
     * `untrusted` text starts the turn tainted exactly like `taintedAtStart`. Absent or null = the turn is exactly what
     * it was before the phase.
     */
    invoked?: {
      skill: TurnInvokedSkill;
      allowedOcwTools: readonly string[] | null;
      untrusted: boolean;
      narrowByAllowedTools: NarrowByAllowedTools;
    } | null;
  },
  opts: {
    /** AI chat deliveries only (06-10): the chat's readers, for scoped tools and `turn.withheld`. */
    audience?: TurnAudience | null;
    /**
     * Memory files (07.2-11): the memory service and the conversation's readers (lazy: asked only when a notebook may
     * be offered outside a one-person DM). Without it a turn carries no memory.
     */
    memory?: { service: MemoryService; audience: () => Promise<MemoryAudience> } | null;
  } = {},
): Promise<TurnDecision> {
  // Phase 07.23 (D-02, T-07.23-05-03): the capability rules decide an agent chat exactly like the DM (pay rule, daily
  // limit, taint, memory, files); only the `agent_turns` row below keeps the real kind (never store "dm" for it).
  const capabilityKind = capabilityKindOf(p.conversationKind);
  // 07.27-30 (D-33): an invoked skill whose text is not the asker's own starts the turn tainted, like inbound content.
  const taintedAtStart = p.briefOnly === true || p.taintedAtStart === true || p.invoked?.untrusted === true;
  // ADR-0181: the turn itself brought nothing from outside; anything it reads later ends this (trigger).
  const broughtNothing =
    !taintedAtStart || (p.taintInherited === true && p.briefOnly !== true && p.invoked?.untrusted !== true);
  // The kind the capability rules see: a "dm" shared by two or more humans is not a private chat (no memory).
  const scopeKind = await memoryScopeKind(tx, p.conversationId, capabilityKind);
  const board = await isBoardChannel(tx, p.conversationId, capabilityKind);
  const recordUpdate = board && (await inWatchedThread(tx, { messageId: p.messageId, agentId: p.agentId }));
  const computed = await computeTurn(
    tx,
    perms,
    // Sandbox tools only while sandboxd is configured (07.8-05): without it nothing could run them.
    {
      agentId: p.agentId,
      humanUserId: p.humanUserId,
      conversationId: p.conversationId,
      conversationKind: scopeKind,
      messageId: p.messageId,
      board,
      sandbox: core.env.OCW_SANDBOX_URL !== null,
      ...(p.chatModel?.modelRef ? { modelRef: p.chatModel.modelRef } : {}),
      unattended: p.unattended === true,
      ownerRun: p.ownerRun === true,
      // A task can continue a person's request without anyone watching a browser.
      ...(p.unattended &&
      !p.chain &&
      (p.origin?.kind === "task" || p.origin?.kind === "work_session") &&
      p.task?.offer === "control" &&
      p.task.taskId &&
      !p.task.task?.research
        ? { taskContinuation: { taskId: p.task.taskId, eventId: p.eventId } }
        : {}),
      tainted: taintedAtStart,
      broughtOutside: !broughtNothing,
      recordUpdate,
    },
    core.env,
    opts.audience,
  );
  if (!computed) return { deliver: false, reason: "unavailable", notice: null };

  // Metering (D-11): one conditional upsert counts this turn, before anything is built or recorded. At the
  // limit nothing is delivered, so the cell never sees the message and no model is called.
  const metered = p.pulse ? { ok: true as const } : await consumeTurn(tx, p.agentId, computed.dailyLimit);
  if (!metered.ok) {
    return {
      deliver: false,
      reason: "limit_reached",
      notice: limitNotice({ botName: computed.botName, limit: computed.dailyLimit }),
      limit: computed.dailyLimit,
    };
  }

  // 07.19 code review WR-10 (hr-lock.ts): the organization's HR agent keeps only its own tools, a card and the turn's
  // files, whatever its switches, grants, keys, Work Zone profile or consult rules say; everything else is withheld
  // `hr_agent`, and no memory, consult, Work Zone, conversation-open or task offer is added below.
  const hrLocked = await isOrganizationHrAgent(tx, p.agentId);
  // ADR-0198: its data is other people's pay. It never has a Pulse.
  if (hrLocked && p.pulse) return { deliver: false, reason: "unavailable", notice: null };
  if (hrLocked) {
    const outside = computed.tools.filter((name) => !HR_AGENT_TOOLS.has(name));
    computed.tools = computed.tools.filter((name) => HR_AGENT_TOOLS.has(name));
    for (const name of outside) {
      delete computed.toolFlags[name];
      if (computed.withheld.length < MAX_TURN_TOOLS)
        computed.withheld.push({ tool: name, reason: "hr_agent" });
    }
    computed.sandboxOffered = false;
  }

  // Memory (D-10, D-06, MULTI-06, 07.2-11), only while memory is effective (the decision that offers the memory tools):
  // the private `MEMORY.md` and its notes only in this human's one-person DM with the bot; the bot's notebook where every
  // reader may read it. AI chats carry none (ADR-0019: no memory once shared).
  let memory: TurnContext["memory"] = [];
  let memoryFiles: TurnMemoryFile[] = [];
  if (computed.effective.memory.effective && opts.memory && capabilityKind !== "ai_chat" && !hrLocked) {
    const loaded = await loadTurnMemory(tx, opts.memory.service, {
      agentId: p.agentId,
      humanUserId: p.humanUserId,
      oneHumanDm: scopeKind === "dm",
      audience: opts.memory.audience,
    });
    memory = loaded.items;
    memoryFiles = loaded.files;
  }

  // Phase 07.7 (D-04, D-08, D-09): `ocw_consult_agent` is a turn-scoped tool, offered only where a consult can succeed
  // (the `mayProposeAutomations` rule): allowed targets, below the depth limit, a channel (or its thread), and a turn that
  // does not start tainted. The route re-decides every term at call time; the cell-wide view never lists it.
  const depth = p.chain?.depth ?? 0;
  const consultTargetsHere = p.consultTargets ?? [];
  const consult =
    !hrLocked &&
    consultTargetsHere.length > 0 &&
    depth < A2A_MAX_DEPTH &&
    !taintedAtStart &&
    slotsOf(computed) < MAX_TURN_TOOLS &&
    (await inChannel(tx, p.conversationId));
  if (consult && !computed.toolFlags[BUILTIN_TOOLS.consultAgent]) {
    computed.tools.push(BUILTIN_TOOLS.consultAgent);
    computed.toolFlags[BUILTIN_TOOLS.consultAgent] = CONSULT_FLAGS;
  }

  // Phase 07.15 (D-02, D-04, PD-03, PD-04): the files of the messages this turn reads, metadata only, with how this bot
  // can read each; `ocw_attachment_read` is a turn-scoped tool offered only when one of them reads, while object storage
  // is configured. The read route re-decides every call (the one row rule, the asker, the model, the budget).
  const files = await turnAttachments(tx, core, perms, { ...p, conversationKind: capabilityKind }, computed);
  if (files.offerRead && !computed.toolFlags[BUILTIN_TOOLS.attachmentRead]) {
    computed.tools.push(BUILTIN_TOOLS.attachmentRead);
    computed.toolFlags[BUILTIN_TOOLS.attachmentRead] = ATTACHMENT_READ_FLAGS;
  }

  // Phase 07.16 (D-05, PD-17): the Work Zone session tools are turn-scoped, all or none: offered only with the caller's
  // offer and room for all of them. 07.17.1.1 (D-01): six, the four session tools then upload and download, so the
  // room counted is six slots. The routes re-decide every call (the live turn, the profile, the sponsor).
  // They replace the 07.5 proposal tools: offered both, the model kept proposing (a card the person had to start) and
  // told them it could not start sessions. The start route still falls back to a proposal after outside content.
  const proposalTools: readonly string[] = [BUILTIN_TOOLS.workZoneProjects, BUILTIN_TOOLS.startWorkZone];
  const kept = openClawToolCount(
    computed.tools.filter((name) => !proposalTools.includes(name)),
    computed.connectorTools,
  );
  const workZone =
    !hrLocked && p.workZone && kept + WORK_SESSION_TOOL_NAMES.length <= MAX_TURN_TOOLS ? p.workZone : null;
  if (workZone) {
    for (const name of proposalTools) {
      const at = computed.tools.indexOf(name);
      if (at === -1) continue;
      computed.tools.splice(at, 1);
      delete computed.toolFlags[name];
    }
    for (const name of WORK_SESSION_TOOL_NAMES) {
      if (computed.toolFlags[name]) continue;
      computed.tools.push(name);
      computed.toolFlags[name] = WORK_SESSION_TOOL_FLAGS[name];
    }
  }

  // Phase 07.17 (D-02, PD-07): `ocw_conversation_open` is turn-scoped, offered only with the caller's offer (a fan-out
  // run). The route re-decides every call (the stored turn, its run, the automation, the caps under the automation
  // lock). Code review WR-07: it is the run turn's primary tool, so its slot is reserved: on a full turn the
  // lowest-priority tool (the last organization MCP tool offered, never a platform tool) gives its place. Only when no
  // such tool exists is the turn delivered without it (the run delivery audits `automation.fan_out_unavailable`).
  const conversationOpen = hrLocked ? null : (p.conversationOpen ?? null);
  if (
    conversationOpen &&
    !computed.toolFlags[BUILTIN_TOOLS.conversationOpen] &&
    slotsOf(computed) >= MAX_TURN_TOOLS
  ) {
    const evict = computed.tools.findLastIndex(evictable(computed));
    if (evict >= 0) {
      const [name] = computed.tools.splice(evict, 1);
      if (name) delete computed.toolFlags[name];
    }
  }
  if (
    conversationOpen &&
    !computed.toolFlags[BUILTIN_TOOLS.conversationOpen] &&
    slotsOf(computed) < MAX_TURN_TOOLS
  ) {
    computed.tools.push(BUILTIN_TOOLS.conversationOpen);
    computed.toolFlags[BUILTIN_TOOLS.conversationOpen] = CONVERSATION_OPEN_FLAGS;
  }

  // Phase 07.17.1.1.2 (D-02, D-04, PD-07; P3): the task tools come last, after everything else was decided for the asker,
  // so a task never widens a turn; all of the offer's tools or none. Code review WR-07: the start offer (on every
  // person's turn while long tasks are on) only takes free slots, so a full turn keeps every tool it was granted and
  // says why the start is missing (`turn_full`). A turn of a running task (control) makes room for continue and
  // finish, as the conversation-open rule does: the last non-platform tools give their places, each listed as
  // withheld `turn_full`, so the persona knows a granted tool is missing.
  // ADR-0151: a run about a colleague's request never knows about a task or mission of the same chat, nor does a wake.
  const offered =
    computed.longTasks && !hrLocked && !p.pulse && p.origin?.kind !== "person_request"
      ? (p.task ?? null)
      : null;
  // Code review IN-02: no start where no task may run (`maxRunning` 0).
  const task = offered?.offer === "start" && !computed.longTaskStarts ? null : offered;
  if (task && !task.task?.research) {
    const missing = TASK_OFFER_TOOLS[task.offer].filter((name) => !computed.toolFlags[name]);
    const fits = slotsOf(computed) + missing.length <= MAX_TURN_TOOLS;
    const evictableCount = computed.tools.filter(evictable(computed)).length;
    const makeRoom =
      task.offer === "control" && slotsOf(computed) - evictableCount + missing.length <= MAX_TURN_TOOLS;
    if (missing.length > 0 && (fits || makeRoom)) {
      while (slotsOf(computed) + missing.length > MAX_TURN_TOOLS) {
        const evict = computed.tools.findLastIndex(evictable(computed));
        const [name] = computed.tools.splice(evict, 1);
        if (name) {
          delete computed.toolFlags[name];
          computed.withheld.push({ tool: name, reason: "turn_full" });
        }
      }
      for (const name of missing) {
        computed.tools.push(name);
        computed.toolFlags[name] = TASK_TOOL_FLAGS[name];
      }
    } else if (missing.length > 0 && task.offer === "start") {
      computed.withheld.push({ tool: BUILTIN_TOOLS.taskStart, reason: "turn_full" });
    }
  }

  // Phase 07.23 (D-03, D-12, D-14): `ocw_chat_open` on every turn a personal agent runs for its owner, whatever started it
  // (a tainted turn included: the new chat is the owner's own, and its taint follows the work there), never on a team
  // bot's or the HR agent's. The route re-decides every term at call time (the stored turn, the agent, the owner, the
  // cap). Plan 02 left `TURN_PLATFORM_RESERVE` at 27 (no bot's catalog shrinks for it), so on a full turn this tool
  // keeps its place the conversation-open way: the last organization tool gives its slot and is listed as withheld
  // `turn_full`; a platform tool is never evicted, so a turn full of them goes without it.
  if (!hrLocked && computed.personalOwner && !computed.toolFlags[BUILTIN_TOOLS.chatOpen]) {
    if (slotsOf(computed) >= MAX_TURN_TOOLS) {
      const evict = computed.tools.findLastIndex(evictable(computed));
      if (evict >= 0) {
        const [name] = computed.tools.splice(evict, 1);
        if (name) {
          delete computed.toolFlags[name];
          computed.withheld.push({ tool: name, reason: "turn_full" });
        }
      }
    }
    if (slotsOf(computed) < MAX_TURN_TOOLS) {
      computed.tools.push(BUILTIN_TOOLS.chatOpen);
      computed.toolFlags[BUILTIN_TOOLS.chatOpen] = CHAT_OPEN_FLAGS;
    }
  }

  // Phase 07.24 (D-10, D-31): `ocw_ask` on every bot turn that has a human to ask (the turn's human, who is the person
  // asked), personal and team bots alike, a tainted turn included (asking is not acting: the person decides); never on
  // the HR agent's locked turn (07.19 D-30: its fixed tool set). Plan 02 reserved its slot in `TURN_PLATFORM_RESERVE`, so
  // on a full turn it keeps its place the chat-open way: the last organization tool gives its slot and is listed as
  // withheld `turn_full`; a platform tool is never evicted. The route re-decides every term at call time.
  if (!hrLocked && p.humanUserId && !computed.toolFlags[BUILTIN_TOOLS.ask]) {
    if (slotsOf(computed) >= MAX_TURN_TOOLS) {
      const evict = computed.tools.findLastIndex(evictable(computed));
      if (evict >= 0) {
        const [name] = computed.tools.splice(evict, 1);
        if (name) {
          delete computed.toolFlags[name];
          computed.withheld.push({ tool: name, reason: "turn_full" });
        }
      }
    }
    if (slotsOf(computed) < MAX_TURN_TOOLS) {
      computed.tools.push(BUILTIN_TOOLS.ask);
      computed.toolFlags[BUILTIN_TOOLS.ask] = ASK_FLAGS;
    }
  }

  // Only live human messages can be acknowledged. The route rechecks the author and both post rights.
  if (!hrLocked && p.humanUserId && !p.unattended && !taintedAtStart && slotsOf(computed) < MAX_TURN_TOOLS) {
    const [source] = await tx
      .select({ author: messages.authorId })
      .from(messages)
      .where(and(eq(messages.id, p.messageId), eq(messages.authorKind, "user"), isNull(messages.deletedAt)))
      .limit(1);
    if (source?.author === p.humanUserId) {
      computed.tools.push(BUILTIN_TOOLS.react);
      computed.toolFlags[BUILTIN_TOOLS.react] = { untrustedOutput: false, sideEffecting: true };
    }
  }

  // Phase 07.24 (D-05, D-06, D-31): `ocw_notice` on every turn a personal agent runs for its owner (the notice is always
  // the owner's), a tainted turn included (a note to one's own owner is not acting on outside content), never on a team
  // bot's or the HR agent's. Plan 02 reserved its slot in `TURN_PLATFORM_RESERVE`, so on a full turn it keeps its place
  // the chat-open way: the last organization tool gives its slot and is listed as withheld `turn_full`; a platform tool
  // is never evicted. The route re-decides every term at call time (the stored turn, the agent, the owner, the cap).
  if (!hrLocked && computed.personalOwner && !computed.toolFlags[BUILTIN_TOOLS.notice]) {
    if (slotsOf(computed) >= MAX_TURN_TOOLS) {
      const evict = computed.tools.findLastIndex(evictable(computed));
      if (evict >= 0) {
        const [name] = computed.tools.splice(evict, 1);
        if (name) {
          delete computed.toolFlags[name];
          computed.withheld.push({ tool: name, reason: "turn_full" });
        }
      }
    }
    if (slotsOf(computed) < MAX_TURN_TOOLS) {
      computed.tools.push(BUILTIN_TOOLS.notice);
      computed.toolFlags[BUILTIN_TOOLS.notice] = NOTICE_FLAGS;
    }
  }

  // 07.25 D-06/D-46: the bot's own reply file; reserved slot, so it always fits. `ocw_file_send` on every turn a bot
  // delivers (it may post its reply there: personal and team bots alike), a tainted turn included (a file of its own is
  // like the reply it posts), never on the HR agent's locked turn (07.19 D-30: its fixed tool set). Like the chat-open
  // tool, on a full turn the last organization tool gives its slot and is listed as withheld `turn_full`; a platform tool
  // is never evicted. The route re-decides every term at call time (the stored turn, the caps, the file).
  if (!hrLocked && !computed.toolFlags[BUILTIN_TOOLS.fileSend]) {
    if (slotsOf(computed) >= MAX_TURN_TOOLS) {
      const evict = computed.tools.findLastIndex(evictable(computed));
      if (evict >= 0) {
        const [name] = computed.tools.splice(evict, 1);
        if (name) {
          delete computed.toolFlags[name];
          computed.withheld.push({ tool: name, reason: "turn_full" });
        }
      }
    }
    if (slotsOf(computed) < MAX_TURN_TOOLS) {
      computed.tools.push(BUILTIN_TOOLS.fileSend);
      computed.toolFlags[BUILTIN_TOOLS.fileSend] = FILE_SEND_FLAGS;
    }
  }

  // Phase 07.26 (D-06, D-22, D-25, D-36): the three bootstrap tools take reserved slots (`TURN_PLATFORM_RESERVE`), so on
  // a full turn each keeps its place the chat-open way: the last organization tool gives its slot and is listed as
  // withheld `turn_full`; a platform tool is never evicted. `ocw_profile_propose` only on a personal agent's turn for its
  // owner (the profile is always the owner's); `ocw_skill_read` and `ocw_connector_find` on every bot's turn. Never on
  // the HR agent's locked turn. A tainted turn keeps them: the routes decide (profile and find are allowed after outside
  // content; the person decides every word of a profile card). Phase 07.27 (D-11, D-12): `ocw_skill_draft` joins them
  // on every bot's turn in its own reserved slot, under the same eviction rule; a tainted turn keeps it (the route
  // allows the draft and flags it, and only the asker saves it after reading every line).
  if (!hrLocked) {
    const audience =
      !p.onboarding && miniAppsAvailable(core)
        ? await conversationReaders(tx, { id: p.conversationId, kind: scopeKind }, opts.audience ?? null)
        : UNBOUNDED;
    const miniApps = await miniAppToolsForTurn(tx, core, perms, {
      agentId: p.agentId,
      humanUserId: p.humanUserId,
      conversationKind: p.conversationKind,
      origin: p.origin?.kind,
      tainted: taintedAtStart,
      unattended: p.unattended,
      research: !!(task?.offer === "control" && task.task?.research),
      unbounded: audience.unbounded || !audience.userIds.includes(p.humanUserId),
    });
    const bootstrap: Array<readonly [string, TurnToolFlags]> = [
      ...miniApps,
      ...(!taintedAtStart &&
      computed.personalOwner &&
      scopeKind === "dm" &&
      (await perms.decide(tx, { kind: "user", userId: p.humanUserId }, "work_session.create", orgResource()))
        .allowed
        ? WORK_PROJECT_TOOL_NAMES.map((name) => [name, WORK_PROJECT_TOOL_FLAGS[name]] as const)
        : []),
      ...(computed.personalOwner ? [[BUILTIN_TOOLS.profilePropose, PROFILE_PROPOSE_FLAGS] as const] : []),
      ...(computed.personalOwner && p.contextRefs
        ? [[CONTEXT_READ_TOOL_NAME, CONTEXT_READ_FLAGS] as const]
        : []),
      [BUILTIN_TOOLS.skillRead, SKILL_READ_FLAGS] as const,
      [BUILTIN_TOOLS.connectorFind, CONNECTOR_FIND_FLAGS] as const,
      // Phase 07.41 (D-01, D-05): `ocw_connect` beside the find (which stays offered), on every bot's turn; the route
      // decides the rest (rights, caps, R-05 after outside content).
      [BUILTIN_TOOLS.connect, CONNECT_FLAGS] as const,
      // 07.44 D-02. Only a person can publish the resulting draft.
      [BUILTIN_TOOLS.apiDraft, API_DRAFT_FLAGS] as const,
      // 07.41-13 (D-01, R-03, R-05): `ocw_connections` right after: who can use a connection, and access changes as one
      // confirm card; the route decides the rest (rights, caps, a grant refused after outside content).
      [BUILTIN_TOOLS.connections, CONNECTIONS_FLAGS] as const,
      [BUILTIN_TOOLS.skillDraft, SKILL_DRAFT_FLAGS] as const,
      // Phase 07.45 (D-23, D-28): `ocw_skill_find` last (its `BOOTSTRAP_TOOL_NAMES` place), only on a personal agent's
      // one-human private turn for its owner (the DM or an agent chat, the interview included: `scopeKind` is "dm" for
      // both) whose human holds `skill.use`; never on a team bot, a shared chat or a channel. A tainted turn keeps it,
      // like connector find: the route decides, the answer is the platform's own catalog and the card the platform's.
      ...(computed.personalOwner &&
      scopeKind === "dm" &&
      (await perms.decide(tx, { kind: "user", userId: p.humanUserId }, "skill.use", orgResource())).allowed
        ? [[BUILTIN_TOOLS.skillFind, SKILL_FIND_FLAGS] as const]
        : []),
    ];
    for (const [name, flags] of bootstrap) {
      if (computed.toolFlags[name]) continue;
      if (slotsOf(computed) >= MAX_TURN_TOOLS) {
        const evict = computed.tools.findLastIndex(evictable(computed));
        if (evict >= 0) {
          const [evicted] = computed.tools.splice(evict, 1);
          if (evicted) {
            delete computed.toolFlags[evicted];
            computed.withheld.push({ tool: evicted, reason: "turn_full" });
          }
        }
      }
      if (slotsOf(computed) < MAX_TURN_TOOLS) {
        computed.tools.push(name);
        computed.toolFlags[name] = flags;
      }
    }
  }

  // Phase 07.24 (D-18, D-19, D-31): the three reminder tools on every turn a personal agent runs for its owner (every item
  // is the owner's), and only while the bot's `dateTime` capability is effective: the model reads "Tuesday at 9" with the
  // person's zone and today's date from the turn's `now`, and without it would have to guess. A tainted turn included:
  // the create route itself refuses an agent run after outside content and the cancel route every cancel. Never on a
  // team bot's or the HR agent's. Plan 02 reserved their slots in `TURN_PLATFORM_RESERVE`, so on a full turn each keeps
  // its place the chat-open way: the last organization tool gives its slot and is listed as withheld `turn_full`; a
  // platform tool is never evicted. The routes re-decide every term at call time.
  if (!hrLocked && computed.personalOwner && computed.effective.dateTime.effective) {
    for (const [name, flags] of [
      [BUILTIN_TOOLS.reminderCreate, REMINDER_CREATE_FLAGS],
      [BUILTIN_TOOLS.reminderList, REMINDER_LIST_FLAGS],
      [BUILTIN_TOOLS.reminderCancel, REMINDER_CANCEL_FLAGS],
    ] as const) {
      if (computed.toolFlags[name]) continue;
      if (slotsOf(computed) >= MAX_TURN_TOOLS) {
        const evict = computed.tools.findLastIndex(evictable(computed));
        if (evict >= 0) {
          const [evicted] = computed.tools.splice(evict, 1);
          if (evicted) {
            delete computed.toolFlags[evicted];
            computed.withheld.push({ tool: evicted, reason: "turn_full" });
          }
        }
      }
      if (slotsOf(computed) < MAX_TURN_TOOLS) {
        computed.tools.push(name);
        computed.toolFlags[name] = flags;
      }
    }
  }

  // Phase 07.19 (D-30, PD-19): the HR tools come after everything else, all eleven or none. Like the control task offer,
  // a full turn makes room: the last non-platform tools give their places, each listed as withheld `turn_full`. Every
  // HR route re-decides the agent, the human and the audience; the offer itself is not a trust boundary.
  if (p.hr) {
    const missing = HR_TOOL_NAMES.filter((name) => !computed.toolFlags[name]);
    const evictableCount = computed.tools.filter(evictable(computed)).length;
    const fits = slotsOf(computed) - evictableCount + missing.length <= MAX_TURN_TOOLS;
    if (missing.length > 0 && fits) {
      while (slotsOf(computed) + missing.length > MAX_TURN_TOOLS) {
        const evict = computed.tools.findLastIndex(evictable(computed));
        const [name] = computed.tools.splice(evict, 1);
        if (name) {
          delete computed.toolFlags[name];
          computed.withheld.push({ tool: name, reason: "turn_full" });
        }
      }
      for (const name of missing) {
        computed.tools.push(name);
        computed.toolFlags[name] = HR_TOOL_FLAGS[name];
      }
    }
  }

  // Phase 07.27-30 (D-55): an invoked skill's `allowed-tools` narrow the final offer (never the reserve, never wider).
  const invoked = p.invoked ?? null;
  if (invoked) {
    const narrowed = invoked.narrowByAllowedTools(
      computed.tools,
      computed.toolFlags,
      invoked.allowedOcwTools,
      PLATFORM_RESERVE_TOOLS,
    );
    computed.tools = narrowed.tools;
    computed.toolFlags = narrowed.toolFlags;
  }

  const sticky = await stickyMemberData(tx, { agentId: p.agentId, conversationId: p.conversationId });
  const delegationSession =
    !hrLocked &&
    directDelegationTurn({
      owner: computed.personalOwner,
      privateChat: isPrivateBotChat(p.conversationKind),
      tainted: taintedAtStart,
      memberData: !!sticky,
      origin: p.origin,
      unattended: !!p.unattended,
      task: !!task?.task,
      chain: !!(p.chain?.chainId || p.chain?.answeringHopId || p.chain?.returningHopId || p.chain?.depth),
      outside: !!(p.importReview || p.invoked || p.contextRefs),
    })
      ? await delegationOffer(tx, p)
      : null;
  // 07.28: internal search is decided per hit and never grants the HR agent an extra channel.
  // Only a research task's own control turn carries its state or controls. A viewer cannot drive it.
  if (!hrLocked) {
    const reserve = (name: string, flags: TurnToolFlags) => {
      if (computed.toolFlags[name]) return;
      if (slotsOf(computed) >= MAX_TURN_TOOLS) {
        const index = computed.tools.findLastIndex(evictable(computed));
        if (index < 0) return;
        const [removed] = computed.tools.splice(index, 1);
        if (removed) {
          delete computed.toolFlags[removed];
          computed.withheld.push({ tool: removed, reason: "turn_full" });
        }
      }
      computed.tools.push(name);
      computed.toolFlags[name] = flags;
    };
    if (delegationSession) reserve(BUILTIN_TOOLS.delegateBot, DELEGATE_FLAGS);
    // Private work belongs to the owner asking in person. A bot's continuation, even in the same chat,
    // must never acquire the owner's cross-conversation view or request a schedule change.
    // Direct messages can still carry onboarding context. Its unattended opener has its own origin.
    const ownerMessage =
      !p.origin ||
      (p.origin.kind === "question_answer"
        ? !!p.origin.ref
        : (p.origin.kind === "mention" || p.origin.kind === "reply_mode") && !p.origin.ref);
    const inWatchChat = ownerMessage && taintedAtStart && (await isWatchChat(tx, p.conversationId));
    // ADR-0198: the person's own Pulse, when it is the one that writes to them. Its rows are theirs alone.
    const ownPulse =
      ownerMessage && computed.personalOwner && scopeKind === "dm" && tenantOf(tx).userId === p.humanUserId
        ? ((await core.pulse?.mine(tx)) ?? null)
        : null;
    if (
      ownerMessage &&
      computed.personalOwner &&
      scopeKind === "dm" &&
      // ADR-0157: a watch's own chat starts tainted by what the watch told, and still takes "fewer alerts": only the
      // schedule tool, whose route accepts nothing there but the watch settings, on a card.
      (!taintedAtStart || inWatchChat || broughtNothing || ownPulse) &&
      !p.unattended &&
      !p.chain &&
      !p.invoked &&
      !p.importReview &&
      !p.task?.task
    ) {
      const allowed = await perms.filterFor(
        tx,
        { kind: "agent", agentId: p.agentId, onBehalfOfUserId: p.humanUserId },
        // ADR-0181: with only inherited marks their yes may still answer the card of a new session (the route decides).
        [
          ...(!taintedAtStart
            ? PERSONAL_WORK_TOOL_NAMES
            : inWatchChat
              ? [BUILTIN_TOOLS.automationManage]
              : broughtNothing
                ? [BUILTIN_TOOLS.approvalAnswer]
                : []),
          // ADR-0198: less of Pulse works after outside content too. More is asked for in its own chat, where the settings
          // route takes nothing else.
          ...(ownPulse ? [BUILTIN_TOOLS.pulse] : []),
          ...(taintedAtStart && ownPulse?.conversationId === p.conversationId
            ? [BUILTIN_TOOLS.settings]
            : []),
        ],
        "bot.tool.use",
        (tool) => ({ ...computed.toolResource, tool }),
      );
      // ADR-0129: their existing sessions, for a person who may use the Work Zone (its start or session tools are offered).
      const usesWorkZone = !!workZone || !!computed.toolFlags[BUILTIN_TOOLS.workZoneProjects];
      const usesApps =
        allowed.includes(BUILTIN_TOOLS.apps) &&
        (
          await perms.decide(
            tx,
            { kind: "agent", agentId: p.agentId, onBehalfOfUserId: p.humanUserId },
            "mini_app.use",
            orgResource(),
          )
        ).allowed;
      // Here the agent makes apps the new way, so it is not offered two.
      if (usesApps && computed.toolFlags[BUILTIN_TOOLS.appDraft]) {
        computed.tools = computed.tools.filter((t) => t !== BUILTIN_TOOLS.appDraft);
        delete computed.toolFlags[BUILTIN_TOOLS.appDraft];
      }
      for (const name of allowed) {
        if (name === BUILTIN_TOOLS.workStatus) reserve(name, WORK_STATUS_FLAGS);
        else if (name === BUILTIN_TOOLS.automationManage) {
          if (computed.effective.dateTime.effective) reserve(name, AUTOMATION_MANAGE_FLAGS);
        } else if (name === BUILTIN_TOOLS.approvalAnswer) reserve(name, APPROVAL_ANSWER_FLAGS);
        // ADR-0161: what each person may change is decided per call, so the agent can also say whom to ask.
        else if (name === BUILTIN_TOOLS.settings) reserve(name, SETTINGS_FLAGS);
        else if (name === BUILTIN_TOOLS.pulse) reserve(name, PULSE_OWN_FLAGS);
        // ADR-0173: mini apps, unless they are turned off for this person or agent.
        else if (name === BUILTIN_TOOLS.apps || name === BUILTIN_TOOLS.appData) {
          if (usesApps) reserve(name, APP_TOOL_FLAGS);
        } else if (usesWorkZone)
          reserve(
            name,
            name === BUILTIN_TOOLS.workZoneSessions ? WORK_ZONE_SESSIONS_FLAGS : WORK_ZONE_CONTROL_FLAGS,
          );
      }
    }
    // Phase 34 (D-03): personal WhatsApp, outside the ADR-0129 block (an untainted start is not required: every read
    // taints the turn on the server). The routes recompute the same offer from the stored turn on every call.
    const whatsapp = await whatsappOfferFor(tx, core, perms, {
      ...p,
      personalOwner: computed.personalOwner,
      scopeKind,
      ownerMessage,
    });
    if (whatsapp.tools.includes(BUILTIN_TOOLS.whatsappRead))
      reserve(BUILTIN_TOOLS.whatsappRead, WHATSAPP_READ_FLAGS);
    if (whatsapp.tools.includes(BUILTIN_TOOLS.whatsappDraft))
      reserve(BUILTIN_TOOLS.whatsappDraft, WHATSAPP_DRAFT_FLAGS);
    // ADR-0160: a wake about a session the assistant only follows may read that session, to tell its person.
    if (
      p.origin?.kind === "work_session" &&
      p.origin.ref &&
      computed.personalOwner &&
      scopeKind === "dm" &&
      !p.chain &&
      (await followsWorkSession(tx, { workSessionId: p.origin.ref, agentId: p.agentId })) &&
      (
        await perms.filterFor(
          tx,
          { kind: "agent", agentId: p.agentId, onBehalfOfUserId: p.humanUserId },
          [BUILTIN_TOOLS.workZoneSessions],
          "bot.tool.use",
          (tool) => ({ ...computed.toolResource, tool }),
        )
      ).length > 0
    )
      reserve(BUILTIN_TOOLS.workZoneSessions, WORK_ZONE_SESSIONS_FLAGS);
    // ADR-0151: messages to and from colleagues, whenever the owner is the one writing. A tainted turn keeps it (their
    // standing chat with a colleague always is): the route then wants the person's own words for anything that counts.
    if (
      ownerMessage &&
      computed.personalOwner &&
      scopeKind === "dm" &&
      !p.unattended &&
      !p.chain &&
      !p.invoked &&
      !p.importReview &&
      !p.briefOnly &&
      (await loadPolicy(tx)).personMessages !== "off"
    ) {
      const [allowed] = await perms.filterFor(
        tx,
        { kind: "agent", agentId: p.agentId, onBehalfOfUserId: p.humanUserId },
        [BUILTIN_TOOLS.teammate],
        "bot.tool.use",
        (tool) => ({ ...computed.toolResource, tool }),
      );
      if (allowed) reserve(allowed, TEAMMATE_FLAGS);
    }
    // ADR-0185: which computers the owner has, and the card to connect one or choose a folder on it. A tainted turn
    // keeps it: the tool only shows the person a card, and what they do there is their own gesture.
    if (
      ownerMessage &&
      computed.personalOwner &&
      scopeKind === "dm" &&
      !p.unattended &&
      !p.chain &&
      !p.invoked &&
      !p.importReview &&
      !p.briefOnly &&
      (await perms.decide(tx, { kind: "user", userId: p.humanUserId }, "work_session.create", orgResource()))
        .allowed
    ) {
      const [allowed] = await perms.filterFor(
        tx,
        { kind: "agent", agentId: p.agentId, onBehalfOfUserId: p.humanUserId },
        [BUILTIN_TOOLS.computer],
        "bot.tool.use",
        (tool) => ({ ...computed.toolResource, tool }),
      );
      if (allowed) reserve(allowed, COMPUTER_FLAGS);
    }
    for (const name of SEARCH_TOOL_NAMES) reserve(name, SEARCH_TOOL_FLAGS);
    if (p.localFolder?.rights.length && !p.unattended && !p.chain)
      reserve(BUILTIN_TOOLS.localFolder, LOCAL_FOLDER_FLAGS);
    if (task?.offer === "control" && task.task?.research) {
      for (const name of RESEARCH_TURN_TOOL_NAMES) reserve(name, RESEARCH_TOOL_FLAGS);
    } else if (
      task?.offer === "start" &&
      computed.toolFlags[BUILTIN_TOOLS.taskStart] &&
      computed.toolFlags[BUILTIN_TOOLS.ocwWebSearch] &&
      computed.toolFlags[BUILTIN_TOOLS.ocwWebRead]
    ) {
      reserve(BUILTIN_TOOLS.researchStart, RESEARCH_TOOL_FLAGS);
    }
  }

  // An explicit selection can require the call arguments even without a standing organization rule.
  // Never add tools to the delivered offer. The authority is checked again in the API's claim.
  if (p.origin?.kind === "automation" && p.origin.ref) {
    const selected = (await scheduledSelections(tx, [p.origin.ref])).get(p.origin.ref) ?? [];
    for (const name of selected) {
      const flags = computed.toolFlags[name];
      if (flags) computed.toolFlags[name] = { ...flags, approval: "always" };
    }
  }

  // Only the server's actual offer can add controls. No catalog entry
  // already granted to this turn can be displaced by a background tool.
  const background =
    task && p.origin && !p.chain && !hrLocked && !p.invoked && !p.onboarding && !p.importReview
      ? backgroundOffer({
          origin: p.origin.kind,
          offer: task.offer,
          ordinary: !task.task?.research,
          mission: !!task.mission,
          helpers: !!task.helperScope,
        })
      : [];
  if (slotsOf(computed) + background.length <= MAX_TURN_TOOLS)
    for (const name of background) {
      if (!computed.toolFlags[name]) computed.tools.push(name);
      computed.toolFlags[name] = {
        untrustedOutput: name === BUILTIN_TOOLS.subagentList,
        sideEffecting: false,
      };
    }
  // A template may suggest an action, never enroll the owner in another
  // schedule. Ideas in particular run with a closed set of read tools.
  let routineScope: "memory" | "workspace" | undefined;
  if (p.origin?.kind === "automation" && p.origin.ref) {
    const [binding] = await tx
      .select({ scope: routineBindings.sourceScope })
      .from(routineBindings)
      .where(
        and(
          eq(routineBindings.automationId, p.origin.ref),
          eq(routineBindings.userId, p.humanUserId),
          eq(routineBindings.agentId, p.agentId),
        ),
      );
    if (binding) {
      routineScope = binding.scope;
      const read = new Set<string>([
        ...(routineScope === "workspace"
          ? [
              ...SEARCH_TOOL_NAMES,
              BUILTIN_TOOLS.skillRead,
              BUILTIN_TOOLS.attachmentRead,
              BUILTIN_TOOLS.reminderList,
            ]
          : []),
        BUILTIN_TOOLS.memorySearch,
        BUILTIN_TOOLS.memoryList,
        BUILTIN_TOOLS.memoryRead,
      ]);
      computed.tools = computed.tools.filter((name) => {
        if (read.has(name)) return true;
        delete computed.toolFlags[name];
        return false;
      });
      computed.sandboxOffered = false;
      computed.withheld = [];
    }
  }

  // ADR-0157: a watch reads what strangers write (mail, tickets) with nobody there, so its turn cannot act: whatever a
  // message says, there is no tool to answer it, send, save or open anything. It speaks only through its report.
  if (p.watchRun) {
    // A tool that must ask first has nobody to ask: it is left out, and the watch says it cannot read that service.
    const kept = computed.tools.filter(
      (name) =>
        (WATCH_TOOLS.has(name) || computed.readTools.has(name)) &&
        (computed.toolFlags[name]?.approval ?? "never") === "never",
    );
    if (!kept.some((name) => computed.connectorTools.has(name)))
      for (const name of [BUILTIN_TOOLS.connectorList, BUILTIN_TOOLS.connectorCall]) {
        const at = kept.indexOf(name);
        if (at >= 0) kept.splice(at, 1);
      }
    computed.tools = [...kept, BUILTIN_TOOLS.watchReport];
    computed.toolFlags = Object.fromEntries(
      computed.tools.map((name) => [
        name,
        name === BUILTIN_TOOLS.watchReport
          ? WATCH_REPORT_FLAGS
          : { untrustedOutput: computed.toolFlags[name]?.untrustedOutput ?? true, sideEffecting: false },
      ]),
    );
    computed.sandboxOffered = false;
    computed.withheld = [];
  }

  // ADR-0151: a colleague's request runs with a closed set, whatever this bot can do for its owner: what both people can
  // read, the public web and the owner's connected services, whose writes always ask the owner. Built last, by keeping
  // names, so a tool added elsewhere is out until it is listed here.
  const personRequest = p.origin?.kind === "person_request";
  if (personRequest) {
    computed.tools = computed.tools.filter((name) => {
      if (PERSON_REQUEST_TOOLS.has(name) || computed.connectorTools.has(name)) return true;
      delete computed.toolFlags[name];
      return false;
    });
    for (const name of computed.connectorTools) {
      const flags = computed.toolFlags[name];
      if (flags?.sideEffecting) computed.toolFlags[name] = { ...flags, approval: "always" };
    }
    computed.tools.push(BUILTIN_TOOLS.teammate);
    computed.toolFlags[BUILTIN_TOOLS.teammate] = TEAMMATE_FLAGS;
    computed.sandboxOffered = false;
    computed.withheld = [];
    memory = [];
    memoryFiles = [];
  }

  // ADR-0198: a wake thinks with what Tandem holds and changes nothing, whatever the bot was granted: no connector, no
  // web, no file. Built last by keeping names, like the two above.
  if (p.pulse) {
    computed.tools = [...computed.tools.filter((name) => PULSE_TOOLS.has(name)), BUILTIN_TOOLS.pulseReport];
    computed.toolFlags = Object.fromEntries(
      computed.tools.map((name) => [
        name,
        name === BUILTIN_TOOLS.pulseReport
          ? PULSE_REPORT_FLAGS
          : { untrustedOutput: computed.toolFlags[name]?.untrustedOutput ?? true, sideEffecting: false },
      ]),
    );
    computed.sandboxOffered = false;
    computed.withheld = [];
  }

  // 07.26 (D-22): the listing rides only with the tool that reads it.
  const skills =
    p.skills && p.skills.length > 0 && computed.toolFlags[BUILTIN_TOOLS.skillRead]
      ? TurnSkillSummary.array().max(TURN_SKILLS_LISTED_MAX).parse(p.skills)
      : null;
  // ADR-0185: their own computers, connected ones first; an empty list says they have none.
  const computers = computed.toolFlags[BUILTIN_TOOLS.computer]
    ? (await listOwnComputers(tx, p.humanUserId)).slice(0, COMPUTER_LIMITS.perTurn)
    : null;
  // The person's own notes about their services are theirs: never beside a colleague's request.
  const connectorNotes =
    scopeKind === "dm" && !personRequest && !p.pulse
      ? await connectorNotesFor(tx, p.humanUserId, computed.tools)
      : [];
  // A brief is a fresh private reading turn. The ledger and the event share the same empty tool set.
  const turn: TurnContext = p.briefOnly
    ? {
        tools: [],
        toolFlags: {},
        memory: [],
        now: null,
        privateBotChat: true,
        tainted: true,
        maxToolCalls: 0,
        maxWebCalls: 0,
      }
    : {
        ...(delegationSession && computed.toolFlags[BUILTIN_TOOLS.delegateBot]
          ? { delegationVersion: 1 }
          : {}),
        ...(scopeKind === "dm" ? { privateBotChat: true } : {}),
        ...(connectorNotes.length ? { connectorNotes } : {}),
        ...(computers ? { computers } : {}),
        tools: computed.tools,
        toolFlags: computed.toolFlags,
        ...(consult && !routineScope && !p.watchRun && !p.pulse
          ? {
              consult: {
                chainId: p.chain?.chainId ?? null,
                depth,
                targets: consultTargetsHere.slice(0, A2A_MAX_TARGETS),
              },
            }
          : {}),
        // D-09: the plugin starts its local taint from the server's.
        ...(taintedAtStart ? { tainted: true } : {}),
        memory,
        now: computed.effective.dateTime.effective ? turnNow(p.clientTimeZone) : null,
        maxToolCalls: MAX_TOOL_CALLS_PER_TURN,
        maxWebCalls: MAX_WEB_CALLS_PER_TURN,
        // The separate budget of the sandbox calls (P-06), counted by the sandbox routes in `agent_turns.sandbox_calls`.
        ...(computed.sandboxOffered ? { maxSandboxCalls: MAX_SANDBOX_CALLS_PER_TURN } : {}),
        // The persona can tell people what it could not use here and why (06-10); never a reason to enable anything.
        // Member-account entries (07.4-11, R7) travel on every delivery, so the persona can offer the share link.
        ...(opts.audience || computed.withheld.length > 0 ? { withheld: computed.withheld } : {}),
        ...(memoryFiles.length > 0 ? { memoryFiles } : {}),
        ...(routineScope !== "memory" && files.attachments.length > 0
          ? { attachments: files.attachments }
          : {}),
        ...(routineScope !== "memory" && files.more > 0 ? { attachmentsMore: files.more } : {}),
        ...(routineScope !== "memory" && files.offerRead
          ? {
              maxAttachmentReads: ATTACHMENT_READ_LIMITS.readsPerTurn,
              maxAttachmentChars: ATTACHMENT_READ_LIMITS.charsPerTurn,
            }
          : {}),
        ...(workZone && !routineScope && !p.watchRun && !p.pulse ? { workZone } : {}),
        ...(p.localFolder && computed.tools.includes(BUILTIN_TOOLS.localFolder)
          ? { localFolder: p.localFolder }
          : {}),
        // The task's facts on every turn of the bot in its thread (control and view); its notes travel here only (P4).
        ...(task?.task ? { task: task.task } : {}),
        ...(task?.mission && computed.toolFlags[BUILTIN_TOOLS.missionProgress]
          ? { mission: task.mission }
          : {}),
        // 07.26 (D-03, D-18): the interview's blocks and an import's review, as the caller decided them (never the HR agent).
        ...(p.onboarding && !hrLocked ? { onboarding: p.onboarding } : {}),
        ...(p.importReview && !hrLocked ? { importReview: p.importReview } : {}),
        ...(personRequest && p.personRequest ? { personRequest: p.personRequest } : {}),
        ...(p.pulse ? { pulse: p.pulse } : {}),
        ...(skills ? { skills } : {}),
        ...(skills && p.moreInstalled && p.moreInstalled > 0 ? { moreInstalled: p.moreInstalled } : {}),
        // 07.45 (D-35): the plugin's catalog line rides only with the tool it names.
        ...(computed.toolFlags[BUILTIN_TOOLS.skillFind] ? { skillCatalogHint: true as const } : {}),
        ...(invoked ? { invokedSkill: TurnInvokedSkill.parse(invoked.skill) } : {}),
      };
  // 07.8-28 (WINDOWS #292, ADR-0029): a member's session loaded earlier by this bot in this conversation keeps its
  // member data for every later turn here (the bot's history may hold what it read signed in).
  await tx.insert(agentTurns).values({
    // Freeze the default for accounting as well. A later configuration change cannot reprice this turn.
    ...(p.chatModel ?? { modelRef: computed.defaultModelRef }),
    eventId: p.eventId,
    organizationId: tenantOf(tx).organizationId,
    agentId: p.agentId,
    userId: p.humanUserId,
    conversationId: p.conversationId,
    conversationKind: p.conversationKind,
    messageId: p.messageId,
    tools: turn.tools,
    toolFlags: turn.toolFlags,
    backgroundScopeHash: turn.tools.includes(BUILTIN_TOOLS.subagentLaunch)
      ? (task?.helperScope ?? null)
      : null,
    tainted: taintedAtStart,
    taintInherited: broughtNothing && (taintedAtStart || !!sticky),
    // Phase 07.23 (D-07): where the turn came from; a person's turn is `mention` (or `reply_mode`) with no ref.
    originKind: p.origin?.kind ?? "mention",
    originRef: p.origin?.ref ?? null,
    ...(sticky ? { memberData: true } : {}),
    // Only the task's own turns are linked to it (PD-07): the routes accept a continue or finish from those alone.
    ...(task?.offer === "control" && task.taskId ? { taskId: task.taskId } : {}),
    // Phase 07.7 (D-01): the chain context, plain ledger ids (the consult route and the turn-done signal read them).
    ...(p.chain
      ? {
          chainId: p.chain.chainId,
          chainDepth: p.chain.depth,
          answeringHopId: p.chain.answeringHopId,
          returningHopId: p.chain.returningHopId,
        }
      : {}),
  });
  if (delegationSession && turn.tools.includes(BUILTIN_TOOLS.delegateBot)) {
    await tx.insert(delegatedTurns).values({
      organizationId: tenantOf(tx).organizationId,
      eventId: p.eventId,
      requesterId: p.humanUserId,
      agentId: p.agentId,
      conversationId: p.conversationId,
      messageId: p.messageId,
      sessionId: delegationSession,
    });
  }
  return { deliver: true, turn };
}

/** Conversation kinds whose turns read their messages' files (07.15 PD-03). */
const ATTACHMENT_KINDS = new Set(["channel", "thread", "dm", "group", "ai_chat"]);

/**
 * The attachments one delivered turn lists and whether it is offered `ocw_attachment_read` (07.15 D-02, PD-03, PD-04).
 * Nothing without rows, outside the conversation kinds above, or while object storage is not configured (nothing could
 * be read). `importCovered` is the import route's F-8 decision (`audienceCoverFacts` + `audienceCovers` with the chat's
 * readable set), loaded at most once and only when a file that cannot be read needs it.
 */
async function turnAttachments(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  p: { agentId: string; conversationId: string; conversationKind: string; attachments?: AttachmentRow[] },
  computed: ComputedTurn,
): Promise<{ attachments: TurnAttachment[]; more: number; offerRead: boolean }> {
  const none = { attachments: [], more: 0, offerRead: false };
  const rows = p.attachments ?? [];
  if (rows.length === 0 || !ATTACHMENT_KINDS.has(p.conversationKind)) return none;
  if (!objectStorageConfigured(core.env, core.secretStore)) return none;
  let covered: Promise<boolean> | null = null;
  const importCovered = () => {
    covered ??= (async () => {
      const access = createConversationAccess(core);
      const isReadable = (t: Tx, userId: string, conversationId: string) =>
        // 07.23 (D-02): an agent chat's readers are decided like the DM's (its owner alone).
        access.isReadable(t, userId, conversationId, {
          kinds: ["channel", "dm", "group", "ai_chat", "agent_chat"],
        });
      const facts = await audienceCoverFacts(
        tx,
        { perms, isReadable },
        { conversationId: p.conversationId, agentId: p.agentId },
      );
      return audienceCovers(facts);
    })();
    return covered;
  };
  const listed = await buildTurnAttachments(rows, {
    imageModel: computed.imageModel,
    importOffered: computed.tools.includes(BUILTIN_TOOLS.sandboxImport),
    importCovered,
    recordings: core.env.OCW_TRANSCRIBE_URL !== null,
  });
  const readable = listed.attachments.some((a) => a.access === "read");
  const offerRead =
    readable && (slotsOf(computed) < MAX_TURN_TOOLS || computed.tools.includes(BUILTIN_TOOLS.attachmentRead));
  // IN-01: a full tool list leaves no slot for the read tool; the files then say so instead of `read`.
  if (readable && !offerRead)
    return { ...listed, attachments: withoutReadTool(listed.attachments), offerRead };
  return { ...listed, offerRead };
}

/**
 * Audits one over-limit delivery (`agent.limit_reached`, T-03.1-05-04): the bot is the actor, the asking human
 * the user; ids and numbers only, never message content. `notified` says whether a notice was posted.
 */
export async function recordLimitReached(
  tx: Tx,
  core: Core,
  p: {
    agentId: string;
    humanUserId: string;
    conversationId: string;
    conversationKind: string;
    messageId: string;
    limit: number;
    notified: boolean;
  },
): Promise<void> {
  await core.audit.record(tx, {
    action: "agent.limit_reached",
    resourceType: "agent",
    resourceId: p.agentId,
    result: "denied",
    actorKind: "agent",
    actorId: p.agentId,
    agentId: p.agentId,
    userId: p.humanUserId,
    metadata: {
      limit: p.limit,
      conversationId: p.conversationId,
      conversationKind: p.conversationKind,
      messageId: p.messageId,
      notified: p.notified,
    },
  });
}

/**
 * Per agent, every tool the bot could use for SOME human (toggles ∩ policy ∩ configured ∩ grants ∩ not
 * dangerous, ignoring per-human rules): the cell renders it as the agent's `alsoAllow` (D-08 layer 2).
 */
export async function cellAgentCapabilities(
  tx: Tx,
  env: SearchEnv & Pick<Env, "OCW_SANDBOX_URL">,
): Promise<Map<string, { tools: string[] }>> {
  const rows = await tx.select().from(agents).where(isNull(agents.deletedAt));
  const policy = await loadPolicy(tx);
  const configured = await internetConfigured(tx, env, policy);
  const catalog = await loadCatalog(tx, { descriptions: false });
  const grantsByAgent = await loadAllGrants(tx);
  // Agents holding a keychain grant (07.4-11): ids only. Grants on personal keys are owner-only in PostgreSQL
  // (WINDOWS #182), so this user-less session asks the definer function, which returns agent ids and nothing else.
  const keyHolders = new Set(
    (await tx.execute(sql`select agent_id from app.vault_grant_agents()`)).rows.map(
      (r) => (r as { agent_id: string }).agent_id,
    ),
  );
  const closed = await servicesOwnersMayNotUse(tx);
  const out = new Map<string, { tools: string[] }>();
  for (const row of rows) {
    const caps = readCapabilities(row);
    const effective = effectiveCapabilities({
      scope: row.scope,
      caps,
      policy,
      configured: { internet: configured },
      human: null,
    });
    const explicit = grantsByAgent.get(row.id) ?? [];
    const company = companyCellTools(row, catalog, explicit);
    const unusable = closed.get(row.id);
    const ordered = unusable
      ? [
          ...catalog.filter((s) => !unusable.has(s.sourceId)),
          ...catalog.filter((s) => unusable.has(s.sourceId)),
        ]
      : catalog;
    const tools = effectiveTools({
      scope: row.scope,
      caps,
      policy,
      catalog,
      grants: [...explicit, ...company],
      humanToolAllowed: () => null,
    });
    const names = new Set(tools.filter((t) => t.effective).map(toolKey));
    out.set(row.id, {
      tools:
        row.status === "disabled"
          ? []
          : [
              ...assemble(
                effective,
                null,
                ordered,
                names,
                false,
                keyHolders.has(row.id),
                false,
                false,
                false,
                new Set(company.map(toolKey)),
              ).tools,
              ...confinedCellTools(caps, env.OCW_SANDBOX_URL !== null),
            ],
    });
  }
  return out;
}

/** ADR-0160: a session this agent follows for its person, never one of its own (those have their own read tool). */
async function followsWorkSession(tx: Tx, p: { workSessionId: string; agentId: string }): Promise<boolean> {
  const [row] = await tx
    .select({ id: workSessions.id })
    .from(botWorkSessions)
    .innerJoin(workSessions, eq(workSessions.id, botWorkSessions.workSessionId))
    .where(
      and(
        eq(botWorkSessions.workSessionId, p.workSessionId),
        eq(botWorkSessions.agentId, p.agentId),
        isNull(workSessions.startedByAgentId),
      ),
    )
    .limit(1);
  return row !== undefined;
}
