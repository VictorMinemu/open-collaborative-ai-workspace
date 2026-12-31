import { z } from "zod";
import { CheckedReference, RoutineTemplate } from "./background";
import { PrivateTurns } from "./background-tasks";
import { ACCOUNT_LIST_LIMITS, AgentChannelUsableAccount } from "./connector-accounts";
import { CoordinationBrief } from "./coordination";

export { AgentBackgroundEvent, AgentHelperEvent } from "./background-tasks";

import { ClaudeSetupToken, POOL_LIMITS } from "./account-pool";
import {
  AgentStatus,
  CellRuntimePause,
  ModelProviderKind,
  ProviderAuthErrorCode,
  SubscriptionProviderKind,
} from "./agent";
import {
  AGENT_CARD_TITLE_MAX,
  AgentCardInput,
  AgentCardKind,
  AgentCardPatch,
  BrowserHost,
  CardActionSignInStatus,
} from "./agent-cards";
import { A2A_MAX_DEPTH, AgentAggregateUsage, ConsultMode } from "./agent-chains";
import { AgentReactionSignal } from "./approval-consent";
import { APPROVAL_NOTE_MAX, ApprovalNote } from "./approvals";
import { EscalationTargetView, FAN_OUT_LIMITS } from "./automation-fan-out";
import {
  AUTOMATION_LIMITS,
  AutomationRunTrigger,
  AutomationSchedule,
  AutomationSource,
  AutomationWatch,
  FOLLOW_UP_NOT_WATCH,
  FollowUpLanguage,
  followUpEveryMinutes,
  JsonPointer,
} from "./automations";
import {
  BOARD_CARD_DESCRIPTION_MAX,
  BOARD_MAX_COLUMNS,
  Board,
  BoardCard,
  BoardCardMove,
  BoardCardTitle,
  BoardColumn,
  WaitingOn,
} from "./board";
import {
  ATTACHMENT_READ_LIMITS,
  BotConversationPolicy,
  DEFAULT_BOT_CONVERSATIONS,
  MAX_TOOL_CALLS_PER_TURN,
  SearchProvider,
  TurnContext,
} from "./bot-capabilities";
import {
  AboutContext,
  BotEffort,
  CONTEXT_READ_MAX_BYTES,
  CONTEXT_REFS_MAX,
  ContextReadRefusal,
  ContextRefKind,
  SteerOutcome,
} from "./bot-chat";
import { BotTaskWakeReason, TaskProcessFact } from "./bot-tasks";
import { BOT_WORK_ZONE_LIMITS, WorkSessionDecider } from "./bot-work-zone";
import { ConversationKind, Mention, MessageBody } from "./chat";
import { Id, IsoDateTime, MemberKind, PrincipalKind } from "./common";
import { CardActionComputer } from "./computers";
import { ConnectionStatus, ConnectorSafeName, jsonBytes } from "./connectors";
import { AgentVaultKey, VaultHandle } from "./keychain";
import { FolderCallResult, localFolderCall } from "./local-folders";
import { DeclaredSurface } from "./marketplace";
import { McpHeaderName } from "./mcp";
import {
  MEMORY_LIMITS,
  MemoryContent,
  MemoryFileMeta,
  MemoryFolder,
  MemoryPath,
  MemoryProposalOp,
  MemoryReferences,
  MemoryScope,
  SensitiveFinding,
} from "./memory";
import { MemoryIndexCursor, MemoryIndexPage } from "./memory-index";
import { ServerFrame } from "./realtime";
import { SANDBOX_LIMITS, SandboxFilePath } from "./sandbox";
import { WorkSessionStatus } from "./session-events";
import { TOOL_APPROVAL_LIMITS } from "./tool-approvals";
import { AutomationRunWatch } from "./watch-reports";

/**
 * Agent Channel API v1 — the ONLY surface the OpenClaw channel plugin talks to (AGENTS principle 9).
 * Mounted at `/agent-channel/v1` (never under /api/v1, never cookies). Every request carries
 * `Authorization: Bearer <cell token>`. Full contract with examples:
 * `.planning/phases/01-mvp-0-multiplayer-ai-chat-slice/01-AGENT-CHANNEL-API.md`.
 *
 * Shapes follow 01-RESEARCH.md Addendum A §A2 exactly; fields beyond the addendum are additive.
 *
 * Routes: `GET /cell`, `GET /ws`, `POST /messages`, `POST /typing`, `POST /agents/:id/status`,
 * `POST /provider-auth`; Phase 3.1 adds `POST /tool-calls` and `POST /tool-calls/:callId/result` (the tool
 * gate, 03.1-04), `POST /memories` (memory saves, 03.1-07), the MCP probe result (`AgentChannelMcpProbeResult`,
 * route wired by 03.1-10) and the marketplace plugin report (`AgentChannelPluginReport`, route wired by 03.1-12).
 * `POST /runtime` (`AgentChannelRuntimeReport`) tells admins why a running cell has no channel connected.
 * 07.13.1.1.1 adds the `account_pool.keepalive.v1` event (`AccountPoolKeepAliveEvent`, answered on `POST /pool-health`
 * with the optional `chatgpt` health) and `POST /runtime-heal` (`AgentChannelRuntimeHealReport`).
 */

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

export const AGENT_CHANNEL_PROTOCOL_VERSION = 1;
export const AGENT_CHANNEL_BASE_PATH = "/agent-channel/v1";

/** Durable event types on the cell stream `cell:<cellId>`. */
export const AgentChannelEventTypes = {
  mention: "agent.mention.v1",
  external: "agent.external.v1",
  configChanged: "cell.config.changed",
  /** Admin clicked "Connect": run the provider's device-code sign-in inside the cell. */
  providerAuthStart: "provider.auth.start",
  /** Admin cancelled a pending sign-in. */
  providerAuthCancel: "provider.auth.cancel",
  /** Admin disconnected the subscription: delete the cell's stored credentials for it. */
  providerAuthRevoke: "provider.auth.revoke",
  /** Phase 3.1 (D-13): discover an MCP server's tools from inside the cell and report them. */
  mcpProbe: "mcp.probe",
  /** Phase 3.1 (D-14): install (or update to) an admin-approved, pinned marketplace plugin version. */
  pluginInstall: "plugin.install.v1",
  /** Phase 3.1 (D-14): remove an installed marketplace plugin from the cell. */
  pluginUninstall: "plugin.uninstall.v1",
  /** Phase 6 (AGENT-04, P-11): a reader decided one of this agent's Agent Cards. */
  cardAction: "agent.card_action.v1",
  /**
   * Phase 07.6 (D-03): an automation run. The mention payload (structural author = the run-as human, text = a server
   * sentence) plus the standing order and, for inbound triggers, the outside content as a separate labelled block.
   */
  automationRun: "agent.automation_run.v1",
  /**
   * Phase 07.7 (D-01, ADR-0027): a consulted bot answered, failed or timed out. Built like a mention of the asking bot
   * in the hop's thread; the answer (if any) is `consultReply.answerMessageId`. Older plugins skip the unknown type.
   */
  consultReply: "agent.consult_reply.v1",
  /**
   * Phase 07.16 (D-09, PD-16): a Work Zone session this bot started finished a turn, waits for an approval, failed,
   * ended or went offline. Built like a mention of the bot on its live card; older plugins skip the unknown type.
   */
  workSession: "agent.work_session.v1",
  /**
   * Phase 07.17 (D-04, PD-09): a fan-out run opened a conversation for a new item; one turn per item in its thread,
   * built like a mention of the bot on the opened root. Older plugins skip the unknown type.
   */
  automationItem: "agent.automation_item.v1",
  /**
   * Phase 07.17.1.1.2 (D-02, D-03, PD-11): a continuation of the bot's own task, built like a mention of the bot on its
   * task card (structural author = the person the task runs for, `message.text` a fixed server sentence). Older plugins
   * skip the unknown type.
   */
  task: "agent.task.v1",
  helper: "agent.helper.v1",
  background: "agent.background.v1",
  /**
   * Phase 07.13.1.1.1 (D-06, ADR-0048): the API asks the cell to refresh these pool profiles through OpenClaw's own
   * refresh and lock (the token never leaves OpenClaw); the cell answers on `POST /pool-health`. Ids only. Older
   * plugins skip the unknown type.
   */
  accountPoolKeepAlive: "account_pool.keepalive.v1",
  /** ADR-0187: list the models of the ChatGPT plan signed in here. */
  modelsCheck: "models.check.v1",
  /**
   * Phase 07.23 (D-09, D-17): sent by the API right after a person stops a running bot turn (the turn is already
   * marked stopped and every later call of it is refused). The plugin aborts that turn's dispatch on a fast path that
   * never queues behind running turns; an unknown or finished turn is a no-op. Ids only (`AgentTurnStopCellEvent`).
   * Older plugins skip the unknown type.
   */
  turnStop: "agent.turn_stop.v1",
  turnSteer: "agent.turn_steer.v1",
  /**
   * Phase 07.27 (D-32, D-53): a person typed `/compact` in a conversation with this bot. The cell compacts the bot's
   * OpenClaw session for that conversation (`sessions.compact`) and answers on
   * `POST /agent-channel/v1/compactions/:compactionId/result`. Ids only (`AgentChannelConversationCompact`). Older
   * plugins skip the unknown type.
   */
  conversationCompact: "agent.conversation_compact.v1",
  /**
   * ADR-0156: name a chat the person started with this bot, with one plain completion on the bot's own model and
   * sign-in, no tools and no session (`AgentChannelChatTitle`). Sent only to a cell whose subscription says `titles`,
   * and only when neither the owner nor the organization's pool has a model for it. The answer goes to
   * `POST /agent-channel/v1/chat-titles/:requestId/result` (`AgentChannelChatTitleResult`).
   */
  chatTitle: "agent.chat_title.v1",
} as const;

const UUID_RE = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
export const CellTopic = z.string().regex(new RegExp(`^cell:${UUID_RE}$`), "invalid cell topic");
export const cellTopic = (cellId: string) => `cell:${cellId}`;

// ---------------------------------------------------------------- inbound: agent.mention.v1 (A2.2)

/** Server-resolved identity. Never derived from message text. */
export const AgentChannelAuthor = z.object({
  kind: PrincipalKind,
  id: Id,
  displayName: z.string(),
});
export type AgentChannelAuthor = z.infer<typeof AgentChannelAuthor>;

export const AgentChannelRosterEntry = z.object({
  kind: MemberKind,
  id: Id,
  displayName: z.string(),
  /** Org role for users (`standard` | `developer` | `lead` | `admin`). */
  role: z.string().optional(),
  /** @handle for agents. */
  handle: z.string().optional(),
});
export type AgentChannelRosterEntry = z.infer<typeof AgentChannelRosterEntry>;

export const AgentChannelHistoryEntry = z.object({
  id: Id,
  author: AgentChannelAuthor,
  text: z.string(),
  createdAt: IsoDateTime,
});
export type AgentChannelHistoryEntry = z.infer<typeof AgentChannelHistoryEntry>;

/**
 * Phase 07.7 (D-01, ADR-0027): why a bot's turn is a consult. Server-built from the chain ledger, never from message
 * text. `agent` is the bot that asked (also `message.author` of the delivery); `onBehalfOf` the human the whole chain
 * runs for and who pays every hop (ADR-0019).
 */
export const AgentTurnOrigin = z.object({
  agent: z.object({ id: Id, handle: z.string(), displayName: z.string() }),
  chainId: Id,
  hopId: Id,
  /** 1 = asked by the root turn's bot, 2 = asked by a bot that was itself consulted. */
  depth: z.number().int().min(1).max(A2A_MAX_DEPTH),
  mode: ConsultMode,
  onBehalfOf: AgentChannelAuthor.extend({ kind: z.literal("user") }),
});
export type AgentTurnOrigin = z.infer<typeof AgentTurnOrigin>;

/**
 * Phase 07.24 (D-15, D-24): the model an automation chose for its run turn, from the bot catalog (`{provider, modelId}`,
 * the bot form's picker data, re-checked by the API at every fire). Never an AI SDK `ModelRef`.
 */
export const MentionModel = z.strictObject({
  provider: z.string().min(1).max(64),
  modelId: z.string().min(1).max(200),
});
export type MentionModel = z.infer<typeof MentionModel>;

/**
 * Phase 07.24 (D-12): the question card a turn answers, by stable id, with the question the agent asked (the answer is
 * the turn's message, authored by the person asked).
 */
export const AnsweredQuestion = z.strictObject({
  questionId: Id,
  question: z.string().min(1).max(500),
});
export type AnsweredQuestion = z.infer<typeof AnsweredQuestion>;

/** The file's display name: untrusted (a person or a bot chose it), shown only as data. */
const AboutFileName = z.string().min(1).max(255);

/**
 * Phase 07.25 (D-20): the file a question is about, by its root and exactly that root's locator: the attachment the bot
 * reads with `ocw_attachment_read` (an attachment or a Saved file copied onto the question), a path in the bot's own
 * sandbox (`ocw_sandbox_read`), or a memory scope and path (the memory read under the audience rule). Never content.
 */
export const AboutFile = z.discriminatedUnion("root", [
  z.strictObject({ root: z.literal("attachment"), name: AboutFileName, attachmentId: Id }),
  z.strictObject({ root: z.literal("saved"), name: AboutFileName, attachmentId: Id }),
  z.strictObject({ root: z.literal("sandbox"), name: AboutFileName, path: SandboxFilePath }),
  z.strictObject({ root: z.literal("memory"), name: AboutFileName, scopeId: Id, path: MemoryPath }),
]);
export type AboutFile = z.infer<typeof AboutFile>;

/** A capability is scoped to a live subscription. Older cells omit it and the user can run a message next. */
export const CellCaps = z.strictObject({ steer: z.literal(1).optional(), titles: z.literal(1).optional() });
export const TURN_STEER_EVENT = AgentChannelEventTypes.turnSteer;
export const AgentTurnSteerEvent = z.strictObject({
  /** Added by the gateway after the durable event is appended. */
  seq: z.number().int().positive().optional(),
  eventId: z.uuid(),
  steerEventId: z.uuid(),
  agentId: z.uuid(),
  conversationId: z.uuid(),
  messageId: z.uuid(),
  body: z.string().min(1).max(20000),
  author: AgentChannelAuthor.extend({ kind: z.literal("user"), id: z.uuid() }),
});
export const AgentChannelTurnSteerReport = z.strictObject({ outcome: SteerOutcome });
export const AgentChannelContextRead = z.strictObject({
  eventId: z.uuid(),
  agentId: z.uuid(),
  ref: AboutContext.shape.ordinal,
  before: z.int().nonnegative().optional(),
});
export const AgentChannelContextReadResponse = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    kind: ContextRefKind,
    label: AboutContext.shape.label,
    text: z.string().max(CONTEXT_READ_MAX_BYTES),
    items: z.int().nonnegative(),
    bytes: z.int().min(0).max(CONTEXT_READ_MAX_BYTES),
    nextBefore: z.int().nonnegative().nullable(),
    untrusted: z.literal(true),
  }),
  z.strictObject({ ok: z.literal(false), code: ContextReadRefusal, sentence: z.string().max(256) }),
]);
export type CellCaps = z.infer<typeof CellCaps>;
export type AgentTurnSteerEvent = z.infer<typeof AgentTurnSteerEvent>;
export type AgentChannelTurnSteerReport = z.infer<typeof AgentChannelTurnSteerReport>;
export type AgentChannelContextRead = z.infer<typeof AgentChannelContextRead>;
export type AgentChannelContextReadResponse = z.infer<typeof AgentChannelContextReadResponse>;

// ---------------------------------------------------------------- personal WhatsApp (Phase 34, D-03)

/**
 * Phase 34 (D-03): what `ocw_whatsapp_read` and `ocw_whatsapp_draft` exchange with `POST /whatsapp/read` and
 * `POST /whatsapp/draft`. The API decides every call (personal agent, the owner's turns and the follow-up runs they
 * created, the owner's allowed chats); the plugin only relays. Chats and messages travel as opaque refs (row uuids),
 * display names and text: never a JID, a phone number or a QR. Mirrored by hand in the plugin
 * (`agent-channel-protocol.ts`), parity in `plugin-contract.test.ts`.
 */
export const WHATSAPP_LIMITS = {
  /** At most 10 reads in one turn (the route counts them). */
  readsPerTurn: 10,
  /** One answer is at most 32 KiB; longer answers are cut to whole messages with `more: true`. */
  answerBytes: 32_768,
  /** `read` and `search` return at most 50 messages. */
  messagesPerRead: 50,
  /** `new` returns at most 100 messages in one follow-up run. */
  newPerRun: 100,
  /** A search query is 1–200 characters. */
  searchQueryMax: 200,
  /** A drafted reply is 1–4,096 characters (WhatsApp's stored text limit here). */
  draftMax: 4_096,
  /** At most 10 drafts waiting for the owner's decision per agent and owner. */
  pendingSends: 10,
  /** `chats` lists 50 chats a page. */
  chatsPerPage: 50,
  /** At most 500 chats in a proposal (and in the member's chosen scope). */
  scopeChatsMax: 500,
} as const;

/** The stored text of one message, at most 4,096 characters (the personal messages table's limit). */
const WHATSAPP_TEXT_MAX = 4_096;
/** A WhatsApp address suffix (person, linked id, group, legacy person, status or broadcast list). */
const WHATSAPP_JID = /@(s\.whatsapp\.net|lid|g\.us|c\.us|broadcast)\b/iu;
/** Seven or more digits separated only by spaces or `+().-`: a phone number anywhere in the string. */
const PHONE_RUN = /\d(?:[\s+().-]*\d){6,}/u;
const DECIMAL_DIGIT = /\p{Nd}/u;

/** A decimal digit's value: Unicode keeps every `Nd` digit in a contiguous run from 0 to 9. */
function digitValue(ch: string): string {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp >= 0x30 && cp <= 0x39) return ch;
  let start = cp;
  while (start > 0 && cp - start < 64 && DECIMAL_DIGIT.test(String.fromCodePoint(start - 1))) start--;
  return String((cp - start) % 10);
}

/**
 * Phase 34 (D-03, T-34-03-03): whether a display name carries a WhatsApp address (a JID) or a phone number anywhere.
 * Normalized first (NFKC, format characters such as bidi controls and zero-width joiners removed, every decimal digit
 * mapped to ASCII) so wrapped, spaced or non-ASCII numbers are caught. Such a name never reaches the model: the API
 * substitutes a neutral label before answering. One helper for every name field; mirrored in the plugin.
 */
export function isWhatsAppAddressLike(name: string): boolean {
  const n = name
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/\p{Nd}/gu, digitValue);
  return WHATSAPP_JID.test(n) || PHONE_RUN.test(n);
}

const whatsAppName = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((v) => !isWhatsAppAddressLike(v), {
      message: "A display name may not carry a WhatsApp address or a phone number",
    });

/** A chat's opaque ref (its row id): a uuid, so a JID or a number is refused by shape. */
export const WhatsAppChatRef = z.uuid();
export type WhatsAppChatRef = z.infer<typeof WhatsAppChatRef>;
/** A message's opaque ref (its row id). */
export const WhatsAppMessageRef = z.uuid();
export type WhatsAppMessageRef = z.infer<typeof WhatsAppMessageRef>;
/** A chat's display name (at most 100 characters), never a number. */
export const WhatsAppChatName = whatsAppName(100);
/** A sender's display name (at most 80 characters), never a number. */
export const WhatsAppSenderName = whatsAppName(80);

export const WHATSAPP_READ_ACTIONS = ["chats", "read", "search", "new"] as const;
export const WhatsAppReadAction = z.enum(WHATSAPP_READ_ACTIONS);
export type WhatsAppReadAction = z.infer<typeof WhatsAppReadAction>;
export const WHATSAPP_DRAFT_ACTIONS = ["reply", "propose_chats", "offer_link"] as const;
export const WhatsAppDraftAction = z.enum(WHATSAPP_DRAFT_ACTIONS);
export type WhatsAppDraftAction = z.infer<typeof WhatsAppDraftAction>;

const whatsAppTurn = { eventId: Id, agentId: Id };

/**
 * `POST /whatsapp/read`. Strict per action: `chats` (scope `allowed`, or `names` for every chat name when proposing
 * work chats, paged by `cursor`), `read` (one chat, newest first, paged by `before`), `search` (1–200 characters,
 * optionally in one chat) and `new` (in the owner's own chat: the newest incoming messages of every allowed chat,
 * optionally after `since`; in a follow-up run: messages since the run's cursors).
 */
export const WhatsAppReadRequest = z.discriminatedUnion("action", [
  z.strictObject({
    ...whatsAppTurn,
    action: z.literal("chats"),
    scope: z.enum(["allowed", "names"]),
    cursor: z.int().nonnegative().optional(),
  }),
  z.strictObject({
    ...whatsAppTurn,
    action: z.literal("read"),
    chatRef: WhatsAppChatRef,
    limit: z.int().min(1).max(WHATSAPP_LIMITS.messagesPerRead).optional(),
    before: WhatsAppMessageRef.optional(),
  }),
  z.strictObject({
    ...whatsAppTurn,
    action: z.literal("search"),
    query: z.string().trim().min(1).max(WHATSAPP_LIMITS.searchQueryMax),
    chatRef: WhatsAppChatRef.optional(),
    limit: z.int().min(1).max(WHATSAPP_LIMITS.messagesPerRead).optional(),
  }),
  z.strictObject({
    ...whatsAppTurn,
    action: z.literal("new"),
    limit: z.int().min(1).max(WHATSAPP_LIMITS.newPerRun).optional(),
    /** Owner turns only: the newest incoming messages after this time (a follow-up run reads from its cursors). */
    since: IsoDateTime.optional(),
  }),
]);
export type WhatsAppReadRequest = z.infer<typeof WhatsAppReadRequest>;

/** One chat as the model reads it: its ref, display name, whether it is a group, allowed, and its last message time. */
export const WhatsAppChatView = z.strictObject({
  chatRef: WhatsAppChatRef,
  name: WhatsAppChatName,
  group: z.boolean(),
  allowed: z.boolean(),
  lastAt: IsoDateTime.nullable(),
});
export type WhatsAppChatView = z.infer<typeof WhatsAppChatView>;

/** One message as the model reads it. `sender` is null for the owner's own messages and unnamed senders. */
/**
 * ADR-0190: one value per message kind. Voice notes, stickers and other items without text (contacts, places, polls,
 * events) are kept by their kind with empty text, so an agent never reads "no messages" when there are some.
 */
export const WHATSAPP_MESSAGE_KINDS = [
  "text",
  "photo",
  "video",
  "file",
  "audio",
  "sticker",
  "other",
] as const;
/** ADR-0190: the kinds a channel plugin from before ADR-0190 accepts; the API maps the others to `file` for it. */
export const WHATSAPP_MESSAGE_KINDS_V1 = ["text", "photo", "video", "file"] as const;
/**
 * ADR-0190: sent by a plugin that reads the newer answer (every kind and `status`). An API from before ADR-0190
 * ignores the header; a plugin from before it never sends it and gets the older answer. View `3` (on reads and drafts)
 * also takes the `action_unavailable` refusal and the status's `currentAt`, `syncing` and `link`; an older view gets
 * the same sentence under `not_owner_turn` and the status without them.
 */
export const WHATSAPP_VIEW_HEADER = "x-ocw-whatsapp-view";
/** The view this contract reads (see `WHATSAPP_VIEW_HEADER`). */
export const WHATSAPP_VIEW = 3;
/**
 * ADR-0190: where the link stands, written by the API from its own rows (never message content), so the agent says
 * what exists, what is missing and since when it can read, and never promises that linking again brings anything.
 * `oldestAt` is the oldest message stored in a chat the agent may read; `history` is the older-history request's state;
 * `contactNames` says whether any chat carries a name from the member's contacts.
 */
export const WhatsAppReadStatus = z.strictObject({
  historyDays: z.int().min(1).max(30),
  history: z.enum(["idle", "pending", "done", "unavailable"]),
  oldestAt: IsoDateTime.nullable(),
  contactNames: z.boolean(),
  /**
   * View 3: what is stored is complete up to this time (a drained sync window), or null before the first one. Never
   * "no messages" when this is old or null: the messages since may not have arrived yet.
   */
  currentAt: IsoDateTime.nullable().optional(),
  /** View 3: a sync with the phone is still catching up, so messages after `currentAt` may still arrive. */
  syncing: z.boolean().optional(),
  /**
   * View 3: where the link stands. `reconnecting` resumes by itself; `relink` = the phone logged this link out or it
   * needs pairing again (the only state in which linking again is the advice); `attention` = the owner must look at
   * WhatsApp in Settings.
   */
  link: z.enum(["connected", "paused", "reconnecting", "attention", "relink"]).optional(),
  /**
   * View 3 (ADR-0201): the owner's IANA time zone, when they set one, so `currentAt` is said in their local time. Absent:
   * the agent is given the full date-time with its zone to convert.
   */
  timeZone: z.string().min(1).max(64).optional(),
  /**
   * View 3 (ADR-0201): incoming messages that arrived but this link could not decrypt, since the owner was last told.
   * Which chat they came from is not known: never placed in a chat, and never "no messages" while this is above 0.
   */
  undecrypted: z.int().min(1).max(1_000_000).optional(),
});
export type WhatsAppReadStatus = z.infer<typeof WhatsAppReadStatus>;
export const WhatsAppMessageView = z.strictObject({
  messageRef: WhatsAppMessageRef,
  chatRef: WhatsAppChatRef,
  chatName: WhatsAppChatName,
  sender: WhatsAppSenderName.nullable(),
  fromMe: z.boolean(),
  at: IsoDateTime,
  kind: z.enum(WHATSAPP_MESSAGE_KINDS),
  text: z.string().max(WHATSAPP_TEXT_MAX),
  edited: z.boolean(),
});
export type WhatsAppMessageView = z.infer<typeof WhatsAppMessageView>;

/** Why a call was refused (D-03). The agent reads the fixed sentence; never a JID, a number or message text. */
export const WHATSAPP_REFUSALS = [
  "not_enabled",
  "not_linked",
  "not_owner_turn",
  "chat_not_allowed",
  "expired",
  "read_limit",
  "send_disabled",
  "too_many_pending",
  "already_linked",
  // 34-16: a send whose text hides characters the owner could not read on the card.
  "hidden_characters",
  // View 3: an action this turn does not offer; the sentence lists the actions that work here.
  "action_unavailable",
  // ADR-0189: `to` named no allowed chat, or more than one.
  "no_chat_named",
  "several_chats",
] as const;
export const WhatsAppRefusal = z.enum(WHATSAPP_REFUSALS);
export type WhatsAppRefusal = z.infer<typeof WhatsAppRefusal>;

/** One plain sentence per refusal code: no placeholders, no numbers, no URLs. */
export const WHATSAPP_SENTENCES: Readonly<Record<WhatsAppRefusal, string>> = {
  not_enabled: "Personal WhatsApp is not turned on for your owner in this organization.",
  not_linked: "Your owner has not linked WhatsApp, so there is nothing to read or draft yet.",
  not_owner_turn:
    "WhatsApp is only available in your owner's own chats with you and in the follow-ups they created.",
  chat_not_allowed: "Your owner has not allowed you to read or reply in that chat.",
  expired:
    "That WhatsApp item is past your owner's retention or the link has expired, so it is no longer available.",
  read_limit: "You have read WhatsApp as many times as one turn allows. Work with what you already have.",
  send_disabled:
    "Sending after approval is off, so nothing was sent: show your owner the draft in this chat so they can send it themselves.",
  too_many_pending:
    "Your owner already has the most WhatsApp drafts waiting for a decision. Wait until they decide on some.",
  already_linked: "Your owner's WhatsApp is already linked, so there is nothing to offer.",
  hidden_characters:
    "That draft contains invisible or direction-changing characters, so it cannot be sent. Write it again in plain text.",
  action_unavailable: "That WhatsApp action does not work in this turn.",
  no_chat_named:
    "None of the chats your owner allowed has that name. Ask them for the chat's name as WhatsApp shows it; reading the chat list instead means a card for every send in this turn.",
  several_chats:
    "Several of the chats your owner allowed have that name. Ask them which one, with the whole name as WhatsApp shows it. Never guess.",
};

const whatsAppRefused = z.strictObject({
  ok: z.literal(false),
  code: WhatsAppRefusal,
  sentence: z.string().max(300),
});

/**
 * The read answer: chats (for `chats`) or messages (for the other actions), whether more exist, the next page cursor,
 * the answer's size and the fixed `untrusted: true` (everything here is outside content). Or a refusal.
 */
export const WhatsAppReadResponse = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    action: WhatsAppReadAction,
    chats: z.array(WhatsAppChatView).max(WHATSAPP_LIMITS.chatsPerPage),
    messages: z.array(WhatsAppMessageView).max(WHATSAPP_LIMITS.newPerRun),
    more: z.boolean(),
    nextCursor: z.int().nonnegative().nullable(),
    bytes: z.int().min(0).max(WHATSAPP_LIMITS.answerBytes),
    untrusted: z.literal(true),
    /** ADR-0190: only for a plugin that sent `WHATSAPP_VIEW_HEADER`. */
    status: WhatsAppReadStatus.optional(),
  }),
  whatsAppRefused,
]);
export type WhatsAppReadResponse = z.infer<typeof WhatsAppReadResponse>;

/**
 * `POST /whatsapp/draft`. Strict per action: `reply` (one chat, 1–4,096 characters, optionally quoting a message),
 * `propose_chats` (1–500 distinct chat refs the owner then confirms) and `offer_link` (the link card). ADR-0189: a reply
 * names its chat by `chatRef` or by `to`, the chat's name as the owner wrote it, which the API finds among the allowed
 * chats without the model reading any of them.
 */
export const WhatsAppDraftRequest = z.discriminatedUnion("action", [
  z
    .strictObject({
      ...whatsAppTurn,
      action: z.literal("reply"),
      chatRef: WhatsAppChatRef.optional(),
      to: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .refine((s) => s.isWellFormed() && !s.includes("\0"))
        .optional(),
      text: z
        .string()
        .min(1)
        .max(WHATSAPP_LIMITS.draftMax)
        .refine((v) => v.trim().length > 0, { message: "A reply needs text" }),
      replyTo: WhatsAppMessageRef.optional(),
    })
    .refine((p) => (p.chatRef === undefined) !== (p.to === undefined), {
      message: "Name the chat by chatRef or by to, not both",
    }),
  z.strictObject({
    ...whatsAppTurn,
    action: z.literal("propose_chats"),
    chatRefs: z
      .array(WhatsAppChatRef)
      .min(1)
      .max(WHATSAPP_LIMITS.scopeChatsMax)
      .refine((refs) => new Set(refs).size === refs.length, { message: "Each chat once" }),
  }),
  z.strictObject({ ...whatsAppTurn, action: z.literal("offer_link") }),
]);
export type WhatsAppDraftRequest = z.infer<typeof WhatsAppDraftRequest>;

/**
 * The draft answer: `card_posted` (a card the owner decides is in the conversation: the link card, the chat proposal or
 * the send approval) with its message id, or `draft_only` with the text the agent shows in chat (sending after approval
 * is off). Or a refusal.
 */
export const WhatsAppDraftResponse = z.union([
  z.strictObject({
    ok: z.literal(true),
    status: z.literal("card_posted"),
    messageId: Id,
    sentence: z.string().max(300),
  }),
  z.strictObject({
    ok: z.literal(true),
    status: z.literal("draft_only"),
    text: z.string().min(1).max(WHATSAPP_LIMITS.draftMax),
    sentence: z.string().max(300),
  }),
  whatsAppRefused,
]);
export type WhatsAppDraftResponse = z.infer<typeof WhatsAppDraftResponse>;

export const AgentMentionEvent = z.object({
  eventId: Id,
  /** Seq of this event on `cell:<cellId>` (the plugin's resume cursor). */
  seq: z.number().int().positive(),
  type: z.literal(AgentChannelEventTypes.mention),
  organizationId: Id,
  cellId: Id,
  agent: z.object({ id: Id, handle: z.string(), displayName: z.string() }),
  conversation: z.object({ id: Id, kind: ConversationKind, name: z.string().nullable() }),
  /** Root = the mention itself when it was posted at channel level. Reply goes into this thread. */
  thread: z.object({ rootMessageId: Id }),
  message: z.object({
    id: Id,
    text: z.string(),
    createdAt: IsoDateTime,
    author: AgentChannelAuthor,
    mentions: z.array(Mention),
  }),
  /** Oldest first, newest last, max 50, EXCLUDES the current message. */
  threadHistory: z.array(AgentChannelHistoryEntry),
  reactionSignals: z.array(AgentReactionSignal).max(12).optional(),
  roster: z.array(AgentChannelRosterEntry),
  /**
   * Additive (Phase 3.1, D-07): the effective tools, memory and time for THIS bot and THIS human, computed by
   * the API at delivery. Absent (older API) = no tools: the plugin fails closed.
   */
  turn: TurnContext.optional(),
  /**
   * Phase 07.7 (D-01): server-built; present only on a consult delivery (the question to the consulted bot). Older
   * plugins ignore it.
   */
  origin: AgentTurnOrigin.optional(),
  /**
   * Phase 07.24 (D-15, D-24): the automation's chosen model for this turn; absent = the agent's own. Older plugins
   * ignore it.
   */
  model: MentionModel.optional(),
  /** Phase 07.24 (D-12): present when the turn answers this question card (origin `question_answer`). */
  answersQuestion: AnsweredQuestion.optional(),
  /**
   * 07.25 D-20: set only by chat from the stored message_file_refs row, never from message text; the bot reads the file
   * only through its decided tools. Older plugins ignore it.
   */
  aboutFile: AboutFile.optional(),
  caseBrief: CoordinationBrief.optional(),
  aboutContext: z.array(AboutContext).min(1).max(CONTEXT_REFS_MAX).optional(),
  effort: BotEffort.optional(),
});
export type AgentMentionEvent = z.infer<typeof AgentMentionEvent>;

/**
 * Phase 6 (AGENT-04, P-11): a reader approved or denied one of the agent's cards. Built like a mention of the agent on
 * the card's message: `message.text` is the server sentence "<actor> approved|denied “<title>”" and `message.author` the
 * deciding human (server-resolved), `turn` is computed for that human. Older plugins skip the unknown type.
 */
export const AgentCardActionEvent = AgentMentionEvent.omit({ type: true }).extend({
  type: z.literal(AgentChannelEventTypes.cardAction),
  cardAction: z.object({
    messageId: Id,
    kind: AgentCardKind,
    title: z.string(),
    outcome: z.enum(["approved", "denied"]),
    /**
     * Phase 07.5 (P-06): who decided. For `grant` kinds the turn is delivered for the requester (`message.author`), so
     * the decider is named here and in the sentence.
     */
    decidedBy: z.object({ id: Id, displayName: z.string().max(200) }).optional(),
    /**
     * Phase 07.5 (D-02): an approved `tool.call` grant. Call `tool` once with exactly these canonical `arguments`
     * (RFC 8785, the cell's own call) before `useBy`; any other arguments are a new request.
     */
    grant: z
      .object({
        tool: z.string().min(1).max(128),
        arguments: z.string().refine((a) => utf8Bytes(a) <= TOOL_APPROVAL_LIMITS.argumentsBytes, {
          message: "arguments over 32 KB",
        }),
        useBy: IsoDateTime,
      })
      .optional(),
    /**
     * Phase 07.5 (07.5-11): the decider's own note (UI-SPEC R4) as a field, so the bot never parses it out of the
     * sentence (which still quotes it). Absent without a note.
     */
    note: ApprovalNote.optional(),
    /**
     * Phase 07.5 (07.5-11): an approved `server_apply` request that failed to apply carries the kind's result code (a
     * Work Zone Start: `device_offline`, `runtime_unavailable`, …), so the bot can tell its person what went wrong.
     */
    resultCode: z.string().max(64).optional(),
    /**
     * Phase 07.8 (07.8-21, D-07, UI-SPEC model-facing sentences): the outcome of a platform-owned sign-in card. The turn
     * is the requester's: `signed_in` (they are in and the page is ready) or `skipped` (they chose "Not now"). ADR-0188:
     * the bot looks at the page again after `answered` (their answer is in it), `changed` (the page moved, nothing was
     * written), `handed_back` (they did it on the page) and `look` (the page moved by itself, or they ask it to look).
     * The host only, never a cookie, a username or anything typed.
     */
    signIn: z
      .object({
        status: CardActionSignInStatus,
        host: BrowserHost,
      })
      .optional(),
    /**
     * Phase 07.41 (D-02 station 8): the asker finished connecting through a `connect` card; the turn is theirs and the
     * bot continues the original request. The service and the account label only, never a URL, a key or a token.
     */
    connected: z
      .object({
        service: z.string().min(1).max(80),
        label: z.string().min(1).max(60).nullable(),
      })
      .optional(),
    /** ADR-0185: the person connected a computer or added a folder through a `computer` card; the bot goes on. */
    computer: CardActionComputer.optional(),
  }),
});
export type AgentCardActionEvent = z.infer<typeof AgentCardActionEvent>;

/**
 * Phase 07.6 (D-03, C-01): outside content that started a run (a webhook payload or a mail), composed by the API.
 * Never merged into `message.text` or the standing order: the plugin labels it as untrusted and the turn starts tainted.
 */
export const AgentAutomationRunInbound = z.object({
  source: z.enum(["webhook", "mail"]),
  title: z.string().max(AGENT_CARD_TITLE_MAX),
  text: z.string().max(AUTOMATION_LIMITS.mailTextMaxChars),
  /** The mail sender's address; null for webhooks. */
  from: z.string().max(320).nullable(),
  receivedAt: IsoDateTime,
});
export type AgentAutomationRunInbound = z.infer<typeof AgentAutomationRunInbound>;

/**
 * Phase 07.6 (D-03, P-22): an automation run delivered to the bot. Built like a mention on the run's anchor message:
 * `message.author` is the run-as human (server-resolved) and `turn` is computed for that human (unattended: no browser
 * tools). The standing order travels in `automationRun.instructions`, the outside content in `automationRun.inbound`.
 * Older plugins skip the unknown type.
 */
export const AgentAutomationRunEvent = AgentMentionEvent.omit({ type: true }).extend({
  type: z.literal(AgentChannelEventTypes.automationRun),
  automationRun: z.object({
    automationId: Id,
    runId: Id,
    name: z.string().max(AUTOMATION_LIMITS.nameMax),
    trigger: AutomationRunTrigger,
    instructions: z.string().max(AUTOMATION_LIMITS.instructionsMax),
    inbound: AgentAutomationRunInbound.nullable(),
    /**
     * Phase 07.17 (D-02, PD-08, PD-09): present only on runs of fan-out automations, whose turn offers
     * `ocw_conversation_open`: how many conversations this run may still open and how many the automation may still
     * open today. Absent (or null) = not a fan-out run; older plugins strip it.
     */
    fanOut: z
      .object({
        perRun: z.number().int().min(1).max(FAN_OUT_LIMITS.perRunMax),
        remainingRun: z.number().int().nonnegative(),
        remainingDay: z.number().int().nonnegative(),
      })
      .nullable()
      .optional(),
    /**
     * Phase 07.17 (D-08, PD-15): present only on automations with escalation targets: the people and teams to mention
     * when the work is done or needs help, resolved at delivery (gone or no longer valid targets dropped).
     */
    escalation: z.array(EscalationTargetView).max(FAN_OUT_LIMITS.escalationMax).optional(),
    /** ADR-0157: present only on a watch's run, whose turn answers with `ocw_watch_report`. Older plugins strip it. */
    watch: AutomationRunWatch.optional(),
  }),
});
export type AgentAutomationRunEvent = z.infer<typeof AgentAutomationRunEvent>;

/**
 * Phase 07.7 (D-01, D-07, ADR-0027): a consulted bot's hop ended, delivered to the bot that asked as a new turn in the
 * hop's thread. Built like a mention of the asking bot: structural author = the chain's human, `message` = the answer
 * (or the question again when there is none), `turn` computed for that human; the return turn starts with the
 * consulted turn's taint (07.6 `taintedAtStart`, D-09). `cancelled` is never delivered: a stopped chain wakes no bot.
 * Older plugins skip the unknown type.
 */
export const AgentConsultReplyEvent = AgentMentionEvent.omit({ type: true }).extend({
  type: z.literal(AgentChannelEventTypes.consultReply),
  consultReply: z
    .object({
      chainId: Id,
      hopId: Id,
      /** The bot that was consulted. */
      target: z.object({ id: Id, handle: z.string(), displayName: z.string() }),
      mode: ConsultMode,
      outcome: z.enum(["answered", "failed", "timed_out"]),
      /** The consulted bot's answer message; null when it failed or timed out. */
      answerMessageId: Id.nullable(),
    })
    // CR-B-08: the authoritative hop result never contradicts itself: `answered` names its answer, nothing else does.
    .refine((r) => (r.outcome === "answered") === (r.answerMessageId !== null), {
      message: "answered carries the answer message id, failed and timed_out carry none",
      path: ["answerMessageId"],
    }),
});
export type AgentConsultReplyEvent = z.infer<typeof AgentConsultReplyEvent>;

/** Phase 07.16 (D-09): why a bot is woken about its session. */
export const WorkSessionTransition = z.enum(["turn_done", "waiting_approval", "failed", "ended", "offline"]);
export type WorkSessionTransition = z.infer<typeof WorkSessionTransition>;

/**
 * Phase 07.16 (D-09, D-10, D-17, PD-16): a session this bot started changed state, delivered as a new turn in the thread
 * of its live card. Built by the API like a mention of the bot on the card message: structural author = the person who
 * asked, `turn` computed for them (unattended: no browser tools). `summary` is server-composed from structured facts
 * only (transition, project, turn number, counts, tool names of pending approvals), never runtime text, so the wake
 * turn does not start as if it had read the session's output. `deciders` are the people who may decide the pending
 * approvals (the bot cannot). Older plugins skip the unknown type.
 */
export const AgentWorkSessionEvent = AgentMentionEvent.omit({ type: true }).extend({
  type: z.literal(AgentChannelEventTypes.workSession),
  workSession: z.object({
    workSessionId: Id,
    transition: WorkSessionTransition,
    status: WorkSessionStatus,
    summary: z.string().max(BOT_WORK_ZONE_LIMITS.summaryChars),
    pendingApprovals: z.number().int().nonnegative(),
    deciders: z.array(WorkSessionDecider).max(BOT_WORK_ZONE_LIMITS.deciders),
  }),
});
export type AgentWorkSessionEvent = z.infer<typeof AgentWorkSessionEvent>;

/**
 * Phase 07.17 (D-04, D-08, PD-09, PD-16): a fan-out run opened this conversation for a new item, delivered to the bot as
 * its own turn in the opened thread. Built by the API like a mention of the bot on the opened root: the structural
 * author is the automation's run-as person, `turn` is computed for them (unattended, tainted from the start: the item
 * is outside content), `message.text` is `automationItemSentence(name)`. The item travels only in
 * `automationItem.item` (title and text read back from the root, untrusted), never in `message.text` or the standing
 * order. `escalation` names the people and teams to mention when done or stuck. Older plugins skip the unknown type.
 */
export const AgentAutomationItemEvent = AgentMentionEvent.omit({ type: true }).extend({
  type: z.literal(AgentChannelEventTypes.automationItem),
  automationItem: z.object({
    automationId: Id,
    runId: Id,
    itemId: Id,
    name: z.string().max(AUTOMATION_LIMITS.nameMax),
    instructions: z.string().max(AUTOMATION_LIMITS.instructionsMax),
    item: z.object({
      title: z.string().max(FAN_OUT_LIMITS.titleMax),
      text: z.string().max(FAN_OUT_LIMITS.bodyMax),
      openedAt: IsoDateTime,
    }),
    escalation: z.array(EscalationTargetView).max(FAN_OUT_LIMITS.escalationMax),
  }),
});
export type AgentAutomationItemEvent = z.infer<typeof AgentAutomationItemEvent>;

/**
 * Phase 07.17.1.1.2 (D-02, D-03, D-07, PD-11): the platform delivers the next turn of the bot's own task in the task's
 * thread, built like a mention of the bot on its task card: the structural author is the person the task runs for,
 * `turn` is computed for them again (no browser tools, the task's taint kept) and carries `turn.task`, and
 * `message.text` is `taskContinueSentence(reason, …)`, never bot text (the notes travel only in `turn.task`). `reason`
 * says why the turn came (`continue` after the last turn, `timer`, `process` with the ended command, or `nudge` after a
 * turn that neither continued nor finished). Older plugins skip the unknown type.
 */
export const AgentTaskEvent = AgentMentionEvent.omit({ type: true }).extend({
  type: z.literal(AgentChannelEventTypes.task),
  task: z.object({
    taskId: Id,
    reason: BotTaskWakeReason,
    helpersReady: z.literal(true).optional(),
    process: TaskProcessFact.optional(),
  }),
});
export type AgentTaskEvent = z.infer<typeof AgentTaskEvent>;

export const AgentChannelPrivateAdmission = z.strictObject({
  eventId: z.uuid(),
  agentId: z.uuid(),
  laneId: z.uuid(),
  model: MentionModel,
  deadline: z.iso.datetime({ offset: true }),
  assignment: z.string().min(1).max(2000),
  mailbox: z.array(z.string().min(1).max(500)).max(8),
  references: z.array(CheckedReference).max(5),
  turn: z.strictObject({
    tools: z.array(z.string().min(1).max(128)).max(128),
    toolFlags: TurnContext.shape.toolFlags,
    memory: z.array(z.never()).max(0),
    now: z.null(),
    tainted: z.boolean(),
    maxToolCalls: z.int().min(0).max(MAX_TOOL_CALLS_PER_TURN),
    maxWebCalls: z.int().min(0).max(5),
  }),
  criteria: z
    .array(z.strictObject({ id: z.uuid(), label: z.string().min(1).max(200) }))
    .max(8)
    .optional(),
  pin: z
    .strictObject({
      tool: z.string().min(1).max(128),
      arguments: z
        .string()
        .refine((v) => new TextEncoder().encode(v).byteLength <= TOOL_APPROVAL_LIMITS.argumentsBytes),
      useBy: z.iso.datetime({ offset: true }),
    })
    .optional(),
});
export type AgentChannelPrivateAdmission = z.infer<typeof AgentChannelPrivateAdmission>;

/**
 * Phase 07.23 (D-09, D-17): the payload of `agent.turn_stop.v1` — the stopped turn (`agent.mention.v1.eventId` of its
 * delivery) and its bot. Strict: a stop frame carries ids only, never who stopped it, a reason or content.
 */
export const AgentTurnStopCellEvent = z.strictObject({
  eventId: Id,
  agentId: Id,
});
export type AgentTurnStopCellEvent = z.infer<typeof AgentTurnStopCellEvent>;

/**
 * Phase 07.27 (D-32, D-53): the payload of `AgentChannelEventTypes.conversationCompact`: the pending compaction,
 * the conversation and its bot. Strict: ids only, never a prompt, a title or content. The cell calls OpenClaw
 * `sessions.compact` and answers `POST /agent-channel/v1/compactions/:compactionId/result` with
 * `AgentChannelCompactionResult`.
 */
export const AgentChannelConversationCompact = z.strictObject({
  compactionId: Id,
  conversationId: Id,
  agentId: Id,
});
export type AgentChannelConversationCompact = z.infer<typeof AgentChannelConversationCompact>;

/**
 * Phase 07.27 (D-32): the cell's answer to a compaction: `done`, `failed`, or `busy` (a turn of that session was
 * running). A closed enum, never a summary or an error text; the API binds it to its pending row.
 */
export const AgentChannelCompactionResult = z.strictObject({
  outcome: z.enum(["done", "failed", "busy"]),
});
export type AgentChannelCompactionResult = z.infer<typeof AgentChannelCompactionResult>;

/** ADR-0156: `prompt` holds the person's first message, delimited as untrusted data; the API parses what comes back. */
export const AgentChannelChatTitle = z.strictObject({
  requestId: Id,
  conversationId: Id,
  agentId: Id,
  instructions: z.string().min(1).max(4_000),
  prompt: z.string().min(1).max(10_000),
});
export type AgentChannelChatTitle = z.infer<typeof AgentChannelChatTitle>;

/** `text` null = the model gave nothing; never an error text. The API prices the counts by its own model of the bot. */
export const AgentChannelChatTitleResult = z.strictObject({
  conversationId: Id,
  agentId: Id,
  text: z.string().max(500).nullable(),
  usage: AgentAggregateUsage.optional(),
});
export type AgentChannelChatTitleResult = z.infer<typeof AgentChannelChatTitleResult>;

export const CellConfigChangedEvent = z.object({
  type: z.literal(AgentChannelEventTypes.configChanged),
  organizationId: Id,
  cellId: Id,
  reason: z.enum([
    "agent.created",
    "agent.updated",
    "agent.disabled",
    "agent.enabled",
    "agent.deleted",
    "providers.updated",
    // Phase 3.1: org bot policy, one bot's capabilities, or the tool catalog (MCP servers, plugins) changed.
    "policy.updated",
    "agent.capabilities_updated",
    "tools.updated",
  ]),
  agentId: Id.nullable(),
  /** Seq of this event on `cell:<cellId>`. */
  seq: z.number().int().positive(),
});
export type CellConfigChangedEvent = z.infer<typeof CellConfigChangedEvent>;

// ---------------------------------------------------------------- subscription sign-in (additive, v1)
//
// Older plugins ignore these event types (unknown types are skipped), so the additions are backward
// compatible. The device code itself never travels on the stream: the cell reports it over
// `POST /provider-auth` and only admins can read it back from `/api/v1`.

export const ProviderAuthStartEvent = z.object({
  type: z.literal(AgentChannelEventTypes.providerAuthStart),
  organizationId: Id,
  cellId: Id,
  seq: z.number().int().positive(),
  flowId: Id,
  provider: SubscriptionProviderKind,
  method: z.literal("device-code"),
  /** A cell that sees this event after this instant (e.g. replay after downtime) must ignore it. */
  startBefore: IsoDateTime,
  /**
   * 07.18 (PD-12): the OpenClaw profile id to sign in (`poolProfileId(accountId)`). Absent = the provider's default
   * profile (today's behaviour); older plugins ignore it.
   */
  profileId: z.string().max(120).optional(),
});
export type ProviderAuthStartEvent = z.infer<typeof ProviderAuthStartEvent>;

export const ProviderAuthCancelEvent = z.object({
  type: z.literal(AgentChannelEventTypes.providerAuthCancel),
  organizationId: Id,
  cellId: Id,
  seq: z.number().int().positive(),
  flowId: Id,
  provider: SubscriptionProviderKind,
});
export type ProviderAuthCancelEvent = z.infer<typeof ProviderAuthCancelEvent>;

export const ProviderAuthRevokeEvent = z.object({
  type: z.literal(AgentChannelEventTypes.providerAuthRevoke),
  organizationId: Id,
  cellId: Id,
  seq: z.number().int().positive(),
  provider: SubscriptionProviderKind,
  /** 07.18 (PD-25, E15): sign out only these profiles. Absent = every profile of the provider (today's behaviour). */
  profileIds: z.array(z.string().max(120)).max(POOL_LIMITS.accountsPerProvider).optional(),
});
export type ProviderAuthRevokeEvent = z.infer<typeof ProviderAuthRevokeEvent>;

/**
 * 07.18 (PD-12): one sign-in the cell holds, as it reports it. `email` comes from the provider's own identity (the cell
 * already reports it today) and stays an admin-only field; never a token.
 */
export const CellAuthProfileReport = z.object({
  profileId: z.string().min(1).max(120),
  email: z.string().max(320).nullable(),
  planType: z.string().max(64).nullable(),
  usable: z.boolean(),
  /** 07.13.1.1.1 (D-06): OpenClaw's stored expiry of the profile's access token; null when unknown. Older cells omit it. */
  expiresAt: IsoDateTime.nullable().optional(),
});
export type CellAuthProfileReport = z.infer<typeof CellAuthProfileReport>;

/**
 * `POST /agent-channel/v1/provider-auth` — the cell reports progress of a sign-in flow, or (flowId null)
 * the state of the credentials it holds. Never tokens: only the code the admin must type, and identity.
 */
export const AgentChannelProviderAuthReport = z.object({
  provider: SubscriptionProviderKind,
  /** The flow being reported; null for an out-of-band credential state report. */
  flowId: Id.nullable(),
  /**
   * Random id of the reporting plugin instance. The first instance that reports on a flow owns it;
   * other instances (HA, plugin swap) get 409 `flow_claimed` and must abort their attempt.
   */
  reporterId: z.string().min(8).max(64),
  state: z.enum(["pending", "connected", "error", "disconnected"]),
  /** `pending` only. */
  verificationUrl: z.url().max(500).optional(),
  /** `pending` only. */
  userCode: z.string().min(4).max(32).optional(),
  /** `pending` only: when the code stops working. */
  expiresAt: IsoDateTime.optional(),
  /** `connected` only. */
  account: z
    .object({ email: z.string().max(320).nullable(), planType: z.string().max(64).nullable() })
    .optional(),
  /** `error` only. */
  error: z.object({ code: ProviderAuthErrorCode, message: z.string().max(300) }).optional(),
  /** 07.18 (PD-12), `connected` only: the profile id the flow stored (the one asked for, or the one OpenClaw chose). */
  profileId: z.string().max(120).optional(),
  /** 07.18 (PD-12), credential state reports (flowId null): every profile of the provider the cell holds. */
  profiles: z.array(CellAuthProfileReport).max(POOL_LIMITS.accountsPerProvider).optional(),
});
export type AgentChannelProviderAuthReport = z.infer<typeof AgentChannelProviderAuthReport>;

/**
 * 07.13.1.1.1 (D-05, D-06; T-01-04): the codes a cell may report for a ChatGPT pool profile's refresh, a closed list so
 * free text from OpenClaw or the provider never reaches the API. `auth_failed` = the provider refused a turn again right
 * after a successful refresh.
 */
export const CellOAuthRefreshCode = z.enum([
  "refresh_token_reused",
  "refresh_token_invalidated",
  "refresh_token_expired",
  "invalid_grant",
  "unauthorized",
  "auth_failed",
  "missing",
  "fenced",
  "network",
  "timeout",
  "server_error",
  "unknown",
]);
export type CellOAuthRefreshCode = z.infer<typeof CellOAuthRefreshCode>;

/**
 * 07.13.1.1.1 (D-06): one ChatGPT pool profile's health as the cell reports it: `ok` (refreshed or still valid),
 * `needs_sign_in` (the refresh failed for good) or `transient` (network, timeout, a server error: try again later).
 * Ids, states, codes and times only; never a token.
 */
export const CellOAuthHealth = z.object({
  profileId: z.string().min(1).max(120),
  state: z.enum(["ok", "needs_sign_in", "transient"]),
  expiresAt: IsoDateTime.nullable(),
  code: CellOAuthRefreshCode.nullable(),
});
export type CellOAuthHealth = z.infer<typeof CellOAuthHealth>;

/**
 * 07.18-19 R2.2: `POST /agent-channel/v1/pool-health` — the health of the Claude pool token profiles the cell holds
 * (`anthropic:pool-<accountId>`), read from OpenClaw's own failure state: `usable: false` = OpenClaw refused the token
 * for an auth failure (revoked, disabled). The API then marks the account `needs_sign_in` (a new token restores it).
 * Profile ids and flags only, never a token.
 *
 * 07.13.1.1.1 (D-05, D-06): `chatgpt` (optional) carries the health of the ChatGPT pool profiles
 * (`openai:pool-<accountId>`) after a keep-alive or a forced refresh. `claude` stays required (an older API requires
 * it; a keep-alive answer sends `claude: []`, which changes nothing). Non-strict on purpose: an older API drops
 * `chatgpt` instead of answering 400, and this schema drops a later key the same way.
 */
export const AgentChannelPoolHealthReport = z.object({
  claude: z
    .array(z.object({ profileId: z.string().min(1).max(120), usable: z.boolean() }))
    .max(POOL_LIMITS.accountsPerProvider),
  chatgpt: z.array(CellOAuthHealth).max(POOL_LIMITS.accountsPerProvider).optional(),
});
export type AgentChannelPoolHealthReport = z.infer<typeof AgentChannelPoolHealthReport>;

/**
 * 07.13.1.1.1 (D-06): `account_pool.keepalive.v1` — refresh these pool profiles now, with OpenClaw's own refresh and
 * lock, and report each one on `POST /pool-health`. Profile ids only, never a token.
 */
export const AccountPoolKeepAliveEvent = z.object({
  type: z.literal(AgentChannelEventTypes.accountPoolKeepAlive),
  organizationId: Id,
  cellId: Id,
  seq: z.number().int().positive(),
  requestId: Id,
  /** A cell that sees this event after this instant (e.g. replay after downtime) must ignore it. */
  startBefore: IsoDateTime,
  profileIds: z.array(z.string().min(1).max(120)).max(POOL_LIMITS.accountsPerProvider),
});
export type AccountPoolKeepAliveEvent = z.infer<typeof AccountPoolKeepAliveEvent>;

/**
 * ADR-0187: `models.check.v1` — ask the ChatGPT accounts signed in here which models their plan has today, and answer on
 * `POST /subscription-models`. It reads a list: nothing is generated and no credential leaves the cell.
 */
export const ModelsCheckEvent = z.object({
  type: z.literal(AgentChannelEventTypes.modelsCheck),
  organizationId: Id,
  cellId: Id,
  seq: z.number().int().positive(),
  requestId: Id,
  /** A cell that sees this event after this instant (e.g. replay after downtime) must ignore it. */
  startBefore: IsoDateTime,
  /** The accounts that serve bots; empty = every one signed in. */
  profileIds: z.array(z.string().min(1).max(120)).max(POOL_LIMITS.accountsPerProvider),
  /** The Codex version the list is asked for: the service answers with the models that version can run. */
  clientVersion: z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/u),
});
export type ModelsCheckEvent = z.infer<typeof ModelsCheckEvent>;

/** One model of a ChatGPT plan, as the service declares it (`null` = it does not say). */
export const SubscriptionModel = z.object({
  id: z.string().min(1).max(200),
  label: z.string().min(1).max(120).nullable(),
  image: z.boolean().nullable(),
  contextWindow: z.number().int().positive().max(1_000_000_000).nullable(),
  efforts: z.array(z.string().min(1).max(24)).max(12).nullable(),
});
export type SubscriptionModel = z.infer<typeof SubscriptionModel>;

/** `POST /subscription-models`: the models every asked account has, or why there is no list. */
export const AgentChannelSubscriptionModels = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), requestId: Id, models: z.array(SubscriptionModel).max(200) }),
  z.object({
    ok: z.literal(false),
    requestId: Id,
    error: z.enum(["unreachable", "refused", "bad_answer", "no_credential"]),
  }),
]);
export type AgentChannelSubscriptionModels = z.infer<typeof AgentChannelSubscriptionModels>;

/**
 * 07.13.1.1.1 (D-03): `POST /agent-channel/v1/runtime-heal` — the cell met OpenClaw's agent-database identity error
 * ("Agent creation no longer owns its originally observed target") and is (or, rate-limited, is not) restarting its
 * gateway once. The API audits it. The bot's id, or null when the error was not tied to one bot; never free text.
 */
export const AgentChannelRuntimeHealReport = z.strictObject({
  reason: z.literal("agent_db_identity"),
  agentId: Id.nullable(),
  restarting: z.boolean(),
});
export type AgentChannelRuntimeHealReport = z.infer<typeof AgentChannelRuntimeHealReport>;

// ---------------------------------------------------------------- MCP probe (Phase 3.1, D-13, additive)

/**
 * Admin registered (or changed) an MCP server: the cell connects to it with the `/cell` snapshot's details,
 * lists its tools and reports them with `AgentChannelMcpProbeResult`. Only the latest probe of a server counts.
 */
export const McpProbeEvent = z.object({
  type: z.literal(AgentChannelEventTypes.mcpProbe),
  organizationId: Id,
  cellId: Id,
  seq: z.number().int().positive(),
  probeId: Id,
  serverId: Id,
});
export type McpProbeEvent = z.infer<typeof McpProbeEvent>;

/**
 * The cell's probe report. Tool metadata comes from a third-party server and is untrusted: names are
 * sanitised and re-checked against the dangerous list by the API; annotations can only make a tool safer to
 * chain when they say so explicitly (unknown = side-effecting). `error` must never contain header values (the
 * API redacts them again).
 */
export const AgentChannelMcpProbeResult = z.object({
  probeId: Id,
  serverId: Id,
  ok: z.boolean(),
  error: z.string().max(300).optional(),
  tools: z
    .array(
      z.object({
        name: z.string().min(1).max(128),
        title: z.string().max(200).optional(),
        description: z.string().max(1000).optional(),
        annotations: z
          .object({ readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional() })
          .optional(),
      }),
    )
    .max(200)
    .optional(),
});
export type AgentChannelMcpProbeResult = z.infer<typeof AgentChannelMcpProbeResult>;

// ---------------------------------------------------------------- marketplace plugins (Phase 3.1, D-14, additive)

/**
 * An Organization Admin approved a pinned marketplace plugin version. The cell downloads `artifactUrl` (always on
 * the configured ClawHub origin), verifies `sha256` (and `npmIntegrity` when given) BEFORE installing, installs
 * through OpenClaw's install gate and reports with `AgentChannelPluginReport`. Older plugins skip the type.
 */
export const PluginInstallEvent = z.object({
  type: z.literal(AgentChannelEventTypes.pluginInstall),
  organizationId: Id,
  cellId: Id,
  seq: z.number().int().positive(),
  flowId: Id,
  pluginRowId: Id,
  packageName: z.string(),
  version: z.string(),
  artifactUrl: z.string(),
  sha256: z.string(),
  npmIntegrity: z.string().nullable(),
  /** ClawHub's `runtimeId`: the plugin id the install must produce. */
  expectedPluginId: z.string().nullable(),
  mode: z.enum(["install", "update"]),
});
export type PluginInstallEvent = z.infer<typeof PluginInstallEvent>;

/** Remove an installed plugin (its tools were already taken off every bot by the API). */
export const PluginUninstallEvent = z.object({
  type: z.literal(AgentChannelEventTypes.pluginUninstall),
  organizationId: Id,
  cellId: Id,
  seq: z.number().int().positive(),
  flowId: Id,
  pluginRowId: Id,
  pluginId: z.string(),
});
export type PluginUninstallEvent = z.infer<typeof PluginUninstallEvent>;

/** One approved plugin in `GET /cell` (the cell's install gate allows only these tuples). */
export const CellApprovedPlugin = z.object({
  pluginRowId: Id,
  packageName: z.string(),
  version: z.string(),
  sha256: z.string(),
  pluginId: z.string().nullable(),
  status: z.string(),
});
export type CellApprovedPlugin = z.infer<typeof CellApprovedPlugin>;

/**
 * `POST /agent-channel/v1/plugins/report` (03.1-12): progress of one install/uninstall flow. What the cell
 * inspected is untrusted: tool names are re-checked against the dangerous list by the API.
 */
export const AgentChannelPluginReport = z.object({
  flowId: Id,
  pluginRowId: Id,
  state: z.enum(["installing", "installed", "failed", "uninstalled"]),
  pluginId: z.string().max(128).optional(),
  version: z.string().max(64).optional(),
  declared: DeclaredSurface.optional(),
  declaredTools: z
    .array(z.object({ name: z.string().max(128), description: z.string().max(1000).optional() }))
    .max(100)
    .optional(),
  error: z.object({ code: z.string().max(64), message: z.string().max(300) }).optional(),
});
export type AgentChannelPluginReport = z.infer<typeof AgentChannelPluginReport>;

/**
 * `POST /agent-channel/v1/plugins/verify-install` (03.1-12): the cell's install gate (OpenClaw
 * `security.installPolicy` exec) asks the API whether exactly this staged artifact belongs to an admin-approved
 * install in flight. `sha256` is the hex digest the gate computed itself over the staged npm-pack archive; the API
 * approves only a row of this organization in status `installing` with the same package, version and digest.
 * Every other answer (and any error) blocks the install.
 */
export const AgentChannelPluginVerifyInstall = z.object({
  packageName: z.string().min(1).max(214),
  version: z.string().min(1).max(64),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
});
export type AgentChannelPluginVerifyInstall = z.infer<typeof AgentChannelPluginVerifyInstall>;

export const AgentChannelPluginVerifyInstallResponse = z.object({
  approved: z.boolean(),
  /** Why it was refused (`not_approved`, `version_mismatch`, `digest_mismatch`, `not_in_flight`); null when approved. */
  reason: z.string().nullable(),
});
export type AgentChannelPluginVerifyInstallResponse = z.infer<typeof AgentChannelPluginVerifyInstallResponse>;

/**
 * `GET /agent-channel/v1/plugins` (03.1-12): the organization's marketplace plugins as the cell boot needs them
 * (the entrypoint re-adds `installed` ids to the restrictive `plugins.allow`). No digests, no secrets.
 */
export const AgentChannelPluginList = z.object({
  plugins: z.array(
    z.object({
      pluginId: z.string(),
      packageName: z.string(),
      version: z.string(),
      status: z.enum(["installing", "installed", "uninstalling"]),
    }),
  ),
});
export type AgentChannelPluginList = z.infer<typeof AgentChannelPluginList>;

// ---------------------------------------------------------------- WebSocket frames (GET /ws)

/**
 * Plugin → server. `sub` without `afterSeq` starts LIVE (no replay) so a fresh plugin never re-answers old
 * mentions; pass the last processed seq to resume exactly once.
 */
export const AgentChannelClientFrame = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("sub"),
    topic: CellTopic,
    caps: CellCaps.optional(),
    privateTurns: PrivateTurns.optional(),
    external: z.strictObject({ version: z.literal(1), connectionId: Id }).optional(),
    afterSeq: z.number().int().nonnegative().optional(),
  }),
  z.object({ op: z.literal("ping") }),
]);
export type AgentChannelClientFrame = z.infer<typeof AgentChannelClientFrame>;

/** Server → plugin: the browser envelope (research Pattern 5). `ev.data` is an event object above. */
export const AgentChannelServerFrame = ServerFrame;
export type AgentChannelServerFrame = z.infer<typeof AgentChannelServerFrame>;

// ---------------------------------------------------------------- GET /cell

/**
 * ADR-0187: what a cell has to be told about a model its OpenClaw does not ship. Neutral: the plugin turns it into
 * OpenClaw's own words.
 */
export const CellModelInfo = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  /** It reasons, so the chat's effort reaches it. Absent: nothing is claimed. */
  reasoning: z.boolean().optional(),
  /** The levels it takes, as its provider names them. */
  efforts: z.array(z.string()).optional(),
  /** ChatGPT plan only (a key provider says it in `imageModels`). */
  images: z.boolean().optional(),
});
export type CellModelInfo = z.infer<typeof CellModelInfo>;

export const CellModelApi = z.enum(["anthropic-messages", "openai-completions"]);

/**
 * Model provider credentials for the cell. `apiKey` is decrypted on demand and sent ONLY over this
 * authenticated channel (documented trade-off in 01-AGENT-CHANNEL-API.md); it is never logged.
 */
export const CellProvider = z.object({
  /** OpenClaw provider id used in `modelRef` (`anthropic`, `openai`, `openrouter`, `openai-compatible`, `fake`). */
  id: z.string(),
  kind: ModelProviderKind,
  api: CellModelApi,
  baseUrl: z.string(),
  apiKey: z.string().nullable(),
  models: z.array(z.string()),
  /**
   * Additive (Phase 07.8, D-14): the ids of `models` that accept image input. The cell declares them
   * `input: ["text", "image"]`, so `ocw_browser_screenshot` is useful only to bots on these models (07.8-14 offers it
   * only there). Absent = every model is text only.
   */
  imageModels: z.array(z.string()).optional(),
  /** Additive (ADR-0187): the models the cell's OpenClaw does not ship. Absent = declared by id alone, as before. */
  modelInfo: z.array(CellModelInfo).optional(),
});
export type CellProvider = z.infer<typeof CellProvider>;

export const CellAgent = z.object({
  id: Id,
  handle: z.string(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  description: z.string().nullable(),
  instructions: z.string(),
  /** Reconcile only agents whose status is not `disabled`. */
  status: AgentStatus,
  /** `<provider id>/<model id>`, e.g. `anthropic/claude-sonnet-5-5`, `fake/mock-1`. */
  modelRef: z.string(),
  model: z.object({ provider: ModelProviderKind, providerId: z.string(), id: z.string() }),
  updatedAt: IsoDateTime,
  /**
   * Additive (Phase 3.1, D-08 layer 2): every tool this bot could use for some human (toggles ∩ policy ∩
   * configured ∩ grants ∩ not dangerous); the reconciler renders it as the agent's `alsoAllow`.
   */
  capabilities: z.object({ tools: z.array(z.string()) }).default({ tools: [] }),
  /**
   * Additive (Phase 07.24, D-24): the bot's other allowed models the cell must know so a session can switch to them
   * (an automation's chosen model), in the same `<provider id>/<model id>` format as `modelRef`. Absent = none.
   */
  extraModelRefs: z.array(z.string().min(3).max(260)).max(20).optional(),
});
export type CellAgent = z.infer<typeof CellAgent>;

/**
 * A connected subscription provider (credentials live in the cell's own auth store, never here). The
 * plugin maps `<id>/<model>` model refs to the runtime provider (`openai/<model>` for `openai-codex`)
 * and pins them to OpenClaw's embedded runtime.
 */
export const CellSubscription = z.object({
  /** Prefix of `modelRef` (`openai-codex`). */
  id: SubscriptionProviderKind,
  kind: SubscriptionProviderKind,
  /** OpenClaw provider id that owns the credential and the model catalog (`openai`). */
  runtimeProvider: z.string(),
  models: z.array(z.string()),
  /** Additive (ADR-0187): the models the cell's OpenClaw does not ship. */
  modelInfo: z.array(CellModelInfo).optional(),
  /** Who the API believes is signed in (from the cell's own earlier report). */
  account: z.object({ email: z.string().nullable() }),
});
export type CellSubscription = z.infer<typeof CellSubscription>;

/**
 * An org-enabled MCP server as the cell must render it (`mcp.servers.<safeName>`, D-13). Header values are
 * revealed ONLY here, over the authenticated channel: the cell exports each as the env var `envName` and writes
 * `${envName}` into its config, never the literal value. A sandboxed stdio server arrives as `streamable-http`
 * on the sandbox sidecar's URL.
 */
export const CellMcpServer = z.object({
  id: Id,
  safeName: z.string(),
  transport: z.enum(["streamable-http", "sse"]),
  url: z.string(),
  headers: z.array(z.object({ name: z.string(), envName: z.string(), value: z.string() })),
  /** MCP tool names (not OpenClaw names) enabled on any bot: the server's `toolFilter.include`. */
  tools: z.array(z.string()),
});
export type CellMcpServer = z.infer<typeof CellMcpServer>;

/** 07.18 (PD-12): the OpenClaw profile id of a ChatGPT pool account signed in inside the cell. */
export function poolProfileId(accountId: string): string {
  return `openai:pool-${accountId}`;
}

/** 07.18 (D-02): the OpenClaw `anthropic` token profile id of a Claude pool account. */
export function claudeTokenProfileId(accountId: string): string {
  return `anthropic:pool-${accountId}`;
}

/**
 * 07.18: the env var a Claude pool token reaches OpenClaw through (a SecretRef, never the literal in config). 07.18-19
 * R2.3: named after the account's stable id (`poolTokenEnvName`), never its position in the list.
 */
export const POOL_TOKEN_ENV_RE = /^OCW_POOL_TOKEN_[0-9A-F]{32}$/;

/**
 * 07.18-19 R2.3: the env var of a Claude pool account's token: its id's 32 hex digits, upper case. A reorder, or another
 * account disabled or removed, never moves a token under a name another profile references.
 */
export function poolTokenEnvName(accountId: string): string {
  return `OCW_POOL_TOKEN_${accountId.replaceAll("-", "").toUpperCase()}`;
}

/**
 * 07.18 (D-02, D-04, PD-13, PD-18): the organization's pool as the cell applies it. `order` null = no explicit order
 * (OpenClaw's own least-recently-used rotation); an explicit order lists only enabled profiles. Claude `tokens` are
 * SECRETS revealed only over this authenticated route, like `CellProvider.apiKey`: the cell exports each as `envName`
 * and never logs it. `apiKeyLast` puts the org's Anthropic API key after the pool's tokens. ChatGPT credentials stay in
 * the cell's own auth store (ADR-0006): only profile ids travel.
 */
export const CellAccountPool = z.object({
  claude: z.object({
    order: z
      .array(z.string().max(120))
      .max(POOL_LIMITS.accountsPerProvider + 1)
      .nullable(),
    tokens: z
      .array(
        z.object({
          accountId: Id,
          profileId: z.string().max(120),
          envName: z.string().regex(POOL_TOKEN_ENV_RE),
          token: ClaudeSetupToken,
        }),
      )
      .max(POOL_LIMITS.accountsPerProvider),
    apiKeyLast: z.boolean(),
  }),
  chatgpt: z.object({
    order: z.array(z.string().max(120)).max(POOL_LIMITS.accountsPerProvider).nullable(),
    profiles: z
      .array(z.object({ accountId: Id, profileId: z.string().max(120), enabled: z.boolean() }))
      .max(POOL_LIMITS.accountsPerProvider),
  }),
  /**
   * Additive (07.18 gap): connected subscriptions the pool keeps bots off (it manages them and no account is enabled),
   * so they are left out of `subscriptions`. The cell keeps their stored sign-ins; a subscription that is neither listed
   * nor here was disconnected, and the cell signs it out. Absent = none (an API before the gap fix).
   */
  withheldByPool: z.array(SubscriptionProviderKind).max(SubscriptionProviderKind.options.length).optional(),
});
export type CellAccountPool = z.infer<typeof CellAccountPool>;

export const CellSnapshot = z.object({
  protocolVersion: z.literal(AGENT_CHANNEL_PROTOCOL_VERSION),
  cellId: Id,
  organizationId: Id,
  topic: CellTopic,
  /** Current last seq of the cell stream; `sub` with this to go live without replay. */
  lastSeq: z.number().int().nonnegative(),
  agents: z.array(CellAgent),
  providers: z.array(CellProvider),
  /** Additive (older plugins ignore it): connected subscription providers. */
  subscriptions: z.array(CellSubscription).default([]),
  /** Additive (Phase 3.1, D-09): the org's web search provider (`tools.web.search.provider`). */
  webSearch: z.object({ provider: SearchProvider }).default({ provider: "duckduckgo" }),
  /** Additive (Phase 3.1, D-13): the org's enabled MCP servers. */
  mcpServers: z.array(CellMcpServer).default([]),
  /** Additive (Phase 3.1, D-14): approved marketplace plugins (wired into `GET /cell` by 03.1-12). */
  plugins: z.array(CellApprovedPlugin).default([]),
  /**
   * Additive (quick 261113-id6): the org's conversation summary settings (`BotPolicy.conversations`); the plugin writes
   * them to `agents.defaults.compaction` and applies `freshSessionOnFailure` itself.
   */
  conversations: BotConversationPolicy.default(() => ({ ...DEFAULT_BOT_CONVERSATIONS })),
  /**
   * Additive (07.18, D-02, PD-12, PD-13): the account pool for bots. Absent = today's cell behaviour (the provider's
   * stored sign-ins, no explicit order). Carries Claude tokens only over this authenticated route.
   */
  accountPool: CellAccountPool.optional(),
});
export type CellSnapshot = z.infer<typeof CellSnapshot>;

// ---------------------------------------------------------------- POST /messages, /typing, /agents/:id/status

export const AgentChannelPostMessage = z.object({
  agentId: Id,
  conversationId: Id,
  /** From `event.thread.rootMessageId`. */
  threadRootMessageId: Id.nullable(),
  /** From `event.message.id` (used for attribution: the triggering human). */
  inReplyToMessageId: Id.optional(),
  /**
   * The delivery being answered (`agent.mention.v1` / `agent.card_action.v1` `eventId`). Every post needs a live turn of
   * this agent in this conversation: this id, or (older cells) `inReplyToMessageId` naming the message the turn was
   * delivered for. Neither → 403 `no_trigger`. The turn's human must still read the conversation.
   */
  eventId: Id.optional(),
  text: MessageBody,
  /** At-least-once delivery: the same key for the same agent never creates two messages. */
  idempotencyKey: z.string().min(1).max(200),
});
export type AgentChannelPostMessage = z.infer<typeof AgentChannelPostMessage>;

export const AgentChannelPostMessageResponse = z.object({
  messageId: Id,
  /** false when the idempotency key was already used (the original message id is returned). */
  created: z.boolean(),
  conversationId: Id,
  threadRootMessageId: Id.nullable(),
});
export type AgentChannelPostMessageResponse = z.infer<typeof AgentChannelPostMessageResponse>;

// ---------------------------------------------------------------- Agent Cards (Phase 6, AGENT-04, P-11, additive)

/**
 * `POST /agent-channel/v1/cards`: the agent posts a typed card where it may post a message (same rules as
 * `POST /messages`); `card.summary` becomes the plain-text message body. 201 when created, 200 on an idempotent retry.
 */
export const AgentChannelPostCard = z.object({
  agentId: Id,
  conversationId: Id,
  threadRootId: Id.nullable(),
  inReplyToMessageId: Id.optional(),
  /** The delivery whose turn posts the card (same trigger rule as `AgentChannelPostMessage.eventId`). */
  eventId: Id.optional(),
  idempotencyKey: z.string().min(8).max(128),
  card: AgentCardInput,
});
export type AgentChannelPostCard = z.infer<typeof AgentChannelPostCard>;

export const AgentChannelPostCardResponse = z.object({
  messageId: Id,
  created: z.boolean(),
  version: z.number().int(),
});
export type AgentChannelPostCardResponse = z.infer<typeof AgentChannelPostCardResponse>;

/** `PATCH /agent-channel/v1/cards/:messageId`: only the posting agent, naming the version it saw. */
export const AgentChannelPatchCard = z.strictObject({ agentId: Id, patch: AgentCardPatch });
export type AgentChannelPatchCard = z.infer<typeof AgentChannelPatchCard>;

export const AgentChannelPatchCardResponse = z.object({ messageId: Id, version: z.number().int() });
export type AgentChannelPatchCardResponse = z.infer<typeof AgentChannelPatchCardResponse>;

export const AgentChannelTyping = z.object({
  agentId: Id,
  conversationId: Id,
  threadRootMessageId: Id.nullable().optional(),
  typing: z.boolean().default(true),
  /**
   * Phase 07.23 (D-09): the turn (`agent.mention.v1.eventId`) this typing belongs to, so the API can drop typing of a
   * stopped turn and the web can offer Stop for that turn. Absent from older plugins.
   */
  eventId: Id.optional(),
});
export type AgentChannelTyping = z.infer<typeof AgentChannelTyping>;

export const AgentChannelStatusReport = z.object({
  status: z.enum(["ready", "error"]),
  /** Human-readable detail, shown to admins on error (max 500 chars, never secrets). */
  detail: z.string().max(500).optional(),
});
export type AgentChannelStatusReport = z.infer<typeof AgentChannelStatusReport>;

/**
 * `POST /agent-channel/v1/runtime`: the cell is up but its `ocw` channel is not running (`paused`), or no longer
 * paused (`null`). The cell's next event-stream connection clears a pause too, and a pause expires on its own.
 */
export const AgentChannelRuntimeReport = z.object({ paused: CellRuntimePause.nullable() });
export type AgentChannelRuntimeReport = z.infer<typeof AgentChannelRuntimeReport>;

// ---------------------------------------------------------------- tool gate and memory (Phase 3.1, additive)

/**
 * `POST /agent-channel/v1/tool-calls`: the cell's `before_tool_call` hook asks before every gated call. Only
 * the search query / fetched URL travel (for the domain audit), never other arguments; `argsBytes` = size.
 */
export const AgentChannelToolCallRequest = z.object({
  /** The delivery (`agent.mention.v1.eventId`) whose turn is running. */
  eventId: Id,
  agentId: Id,
  tool: z.string().min(1).max(64),
  toolCallId: z.string().max(200).optional(),
  params: z
    .object({ query: z.string().max(500).optional(), url: z.string().max(2000).optional() })
    .default({}),
  argsBytes: z.number().int().nonnegative().max(1_000_000).optional(),
  /**
   * Phase 07.5 (D-01): the model's full arguments, sent ONLY for a tool whose delivered `turn.toolFlags[tool].approval`
   * is set (the API decides an approval on exactly these); serialized ≤ 32 KB. Discarded unread when no policy applies.
   */
  arguments: z
    .record(z.string(), z.unknown())
    .refine((v) => jsonBytes(v) <= TOOL_APPROVAL_LIMITS.argumentsBytes, { message: "arguments over 32 KB" })
    .optional(),
});
export type AgentChannelToolCallRequest = z.infer<typeof AgentChannelToolCallRequest>;

/** The approval a refused call waits on (Phase 07.5): the plugin tells the model who decides, never the arguments. */
export const AgentChannelToolCallApproval = z.object({
  id: Id,
  /** false when an identical pending request was reused (no new card). */
  created: z.boolean(),
  /** The approver label ("a lead of Sales"). */
  waitingFor: z.string().max(200),
  requesterName: z.string().max(120),
});
export type AgentChannelToolCallApproval = z.infer<typeof AgentChannelToolCallApproval>;

/**
 * Who said no to exactly this action in the last 24 h (Phase 07.5, `approval_denied`): the decider's display name
 * ("An approver" once they left) and their own note, so the bot can tell its person. Never an id, an email or arguments.
 */
export const AgentChannelApprovalDenial = z.object({
  deciderName: z.string().max(200),
  note: z.string().max(APPROVAL_NOTE_MAX).nullable(),
});
export type AgentChannelApprovalDenial = z.infer<typeof AgentChannelApprovalDenial>;

export const AgentChannelToolCallDecision = z.object({
  callId: Id,
  allowed: z.boolean(),
  /** Why a call was refused (shown in the cell log and audit); null when allowed. */
  reason: z.string().max(200).nullable(),
  /** Phase 07.5: set with `approval_required` / `approval_pending`; absent from older APIs. */
  approval: AgentChannelToolCallApproval.nullable().optional(),
  /** Phase 07.5: set with `approval_denied` (who decided and their note); absent otherwise and from older APIs. */
  denial: AgentChannelApprovalDenial.nullable().optional(),
});
export type AgentChannelToolCallDecision = z.infer<typeof AgentChannelToolCallDecision>;

/** `POST /agent-channel/v1/tool-calls/:callId/result`: outcome only, never the result content. */
export const AgentChannelToolCallResult = z.object({
  status: z.enum(["ok", "error", "blocked"]),
  resultCount: z.number().int().nonnegative().optional(),
  finalUrl: z.string().max(2000).optional(),
  provider: z.string().max(64).optional(),
  durationMs: z.number().int().nonnegative(),
});
export type AgentChannelToolCallResult = z.infer<typeof AgentChannelToolCallResult>;

/**
 * `POST /agent-channel/v1/memories` (the `ocw_memory_save` tool). The owner of the memory is the human of the
 * stored delivery `eventId`, never a tool parameter (D-10).
 */
export const AgentChannelMemorySave = z.object({
  eventId: Id,
  agentId: Id,
  text: z.string().trim().min(1).max(500),
});
export type AgentChannelMemorySave = z.infer<typeof AgentChannelMemorySave>;

export const AgentChannelMemorySaveResponse = z.object({ memoryId: Id, created: z.boolean() });
export type AgentChannelMemorySaveResponse = z.infer<typeof AgentChannelMemorySaveResponse>;

// ---------------------------------------------------------------- memory files (Phase 07.2, D-02, additive)

/*
 * The `ocw_memory_list|read|write|propose` tools, bound to a delivered turn like `ocw_memory_save`. The human the agent
 * acts for is ALWAYS the stored turn's user (`agent_turns.user_id`), never a field: these bodies are strict objects, so
 * a model-supplied `userId` or `ownerUserId` is refused, not ignored. Every route re-decides the turn, the tool, the
 * resolver (agent ∩ human), the audience of the conversation and the path rules.
 */

/** A scope id from `ocw_memory_list`, or the aliases of the turn's personal scope and the agent's own scope. */
export const MemoryToolScope = z.union([Id, z.literal("personal"), z.literal("agent")]);
export type MemoryToolScope = z.infer<typeof MemoryToolScope>;

/** Why a memory tool call was refused (the model reads it; never the decision details). */
export const MemoryToolRefusal = z.enum([
  "unknown_turn",
  "not_in_turn",
  "memory_off",
  "tainted",
  "cap_reached",
  "dm_only",
  "not_found",
  "denied",
  "audience_too_wide",
  "own_scope_only",
  "shared_scope_only",
  "version_conflict",
  "secret_detected",
  "path_invalid",
  "scope_full",
  "too_large",
  "too_many_pending",
  // 07.26 (D-56): the agent never writes (or renames onto) the root PROFILE.md; only the profile card does.
  "profile_card_only",
]);
export type MemoryToolRefusal = z.infer<typeof MemoryToolRefusal>;

const MemoryToolRefused = z.strictObject({ refused: MemoryToolRefusal });

/** `POST /agent-channel/v1/memory/list`: no scope = the scopes the turn may read; a scope = its files' metadata. */
export const AgentChannelMemoryList = z.strictObject({
  eventId: Id,
  agentId: Id,
  scope: MemoryToolScope.optional(),
  folder: MemoryFolder.optional(),
});
export type AgentChannelMemoryList = z.infer<typeof AgentChannelMemoryList>;

export const AgentChannelMemoryListResponse = z.union([
  MemoryToolRefused,
  // Strict: every key is optional, so an unknown `refused` value must not parse as an empty result.
  z.strictObject({ scopes: z.array(MemoryScope).optional(), files: z.array(MemoryFileMeta).optional() }),
]);
export type AgentChannelMemoryListResponse = z.infer<typeof AgentChannelMemoryListResponse>;

/** `POST /agent-channel/v1/memory/read`. */
export const AgentChannelMemoryRead = z
  .strictObject({
    eventId: Id,
    agentId: Id,
    scope: MemoryToolScope,
    path: MemoryPath,
    view: z.literal("index").optional(),
    cursor: MemoryIndexCursor.optional(),
  })
  .refine((r) => (r.view === "index" ? /(?:^|\/)index\.md$/iu.test(r.path) : r.cursor === undefined));
export type AgentChannelMemoryRead = z.infer<typeof AgentChannelMemoryRead>;

export const AgentChannelMemoryReadResponse = z.union([
  MemoryToolRefused,
  z.strictObject({ index: MemoryIndexPage, outsideContent: z.literal(true).optional() }),
  z.strictObject({
    file: z.strictObject({
      path: MemoryPath,
      version: z.number().int().positive(),
      content: z.string(),
      outsideContent: z.boolean().optional(),
      references: MemoryReferences.optional(),
      overflow: z.boolean().optional(),
    }),
  }),
]);
export type AgentChannelMemoryReadResponse = z.infer<typeof AgentChannelMemoryReadResponse>;

/**
 * `POST /agent-channel/v1/memory/write`: only the agent's own scopes (the turn's personal scope in a 1-human DM, the
 * agent scope of a personal bot). `replace` of an existing file names the version it read (`version_conflict`
 * otherwise); `append` adds to the end under a lock.
 */
export const AgentChannelMemoryWrite = z.strictObject({
  eventId: Id,
  agentId: Id,
  scope: z.enum(["personal", "agent"]),
  path: MemoryPath,
  mode: z.enum(["replace", "append"]),
  content: MemoryContent,
  expectedVersion: z.number().int().positive().optional(),
});
export type AgentChannelMemoryWrite = z.infer<typeof AgentChannelMemoryWrite>;

export const AgentChannelMemoryWriteResponse = z.union([
  MemoryToolRefused,
  z.object({ fileId: Id, version: z.number().int().positive() }),
]);
export type AgentChannelMemoryWriteResponse = z.infer<typeof AgentChannelMemoryWriteResponse>;

/** `POST /agent-channel/v1/memory/propose`: a change to a shared scope that a person approves and the server applies. */
export const AgentChannelMemoryPropose = z.strictObject({
  eventId: Id,
  agentId: Id,
  scope: MemoryToolScope,
  path: MemoryPath,
  op: MemoryProposalOp,
  content: MemoryContent,
  baseVersion: z.number().int().positive().optional(),
  /** The bot's note to the approver. */
  reason: z.string().trim().min(1).max(MEMORY_LIMITS.reasonChars).optional(),
});
export type AgentChannelMemoryPropose = z.infer<typeof AgentChannelMemoryPropose>;

export const AgentChannelMemoryProposeResponse = z.union([
  MemoryToolRefused,
  z.object({
    approvalId: Id,
    findings: z.array(SensitiveFinding),
    readerCount: z.number().int().nonnegative(),
  }),
]);
export type AgentChannelMemoryProposeResponse = z.infer<typeof AgentChannelMemoryProposeResponse>;

// ---------------------------------------------------------------- attachment reads (Phase 07.15, D-03, D-04, additive)

/*
 * The `ocw_attachment_read` tool (`POST /agent-channel/v1/attachments/read`). Bound to a delivered turn like the memory
 * tools: the body names only the delivery, the agent and the attachment. The conversation, the thread and the human the
 * bot reads for are always the stored turn's, and every call is re-decided (the turn is live, the tool is on it, the
 * file is in the turn's scope). The file's bytes travel only inside the answer, never as a presigned URL, a storage key
 * or a path (ADR-0015).
 */

/** `POST /agent-channel/v1/attachments/read`. Strict: a model-supplied `userId`, `url` or `path` is refused. */
export const AgentChannelAttachmentRead = z.strictObject({ eventId: Id, agentId: Id, attachmentId: Id });
export type AgentChannelAttachmentRead = z.infer<typeof AgentChannelAttachmentRead>;

/** Why a read was refused (D-04). The bot reads the fixed sentence and tells the person; never provider or file text. */
export const AttachmentReadRefusal = z.enum([
  "not_found",
  "policy_changed",
  "model_no_images",
  "unsupported_type",
  "too_large",
  "no_text_layer",
  "encrypted",
  "extraction_failed",
  "timeout",
  "busy",
  "cap_reached",
  "unavailable",
]);
export type AttachmentReadRefusal = z.infer<typeof AttachmentReadRefusal>;

/** One fixed sentence per refusal code (D-04): no placeholders, no URLs, no paths. */
export const ATTACHMENT_READ_SENTENCES: Readonly<Record<AttachmentReadRefusal, string>> = {
  not_found: "This file is not available in this conversation (it may have been deleted).",
  policy_changed: "Reading files is not available on this turn.",
  model_no_images: "This bot's model can't see images, so it can't read this image. Tell the person.",
  unsupported_type:
    "This type of file can't be read as text. If the sandbox is available, copy it with ocw_sandbox_import and use the sandbox tools.",
  too_large: "This file is too large to read.",
  no_text_layer: "This PDF has no text layer (it looks scanned). OCR is not available.",
  encrypted: "This PDF is password-protected, so it can't be read.",
  extraction_failed: "This file couldn't be read (it may be damaged).",
  timeout: "Reading this file took too long and was stopped.",
  busy: "Too many files are being read right now. Try again in a moment.",
  cap_reached:
    "This turn has read as many files (or as much text) as it may. Ask the person to send the question again for more.",
  unavailable: "File storage is not available right now.",
};

/** The inline image types a read returns (the `large.webp` rendition or a small original); never SVG. */
export const AttachmentImageType = z.enum(["image/webp", "image/png", "image/jpeg", "image/gif"]);
export type AttachmentImageType = z.infer<typeof AttachmentImageType>;

/** A labelled file name (`labelName`: at most 120 characters, no delimiters). */
const AttachmentLabel = z.string().max(120);
/** Base64 of at most `SANDBOX_LIMITS.previewImageMaxBytes` bytes. */
const ATTACHMENT_IMAGE_DATA_MAX = Math.ceil((SANDBOX_LIMITS.previewImageMaxBytes * 4) / 3) + 4;

/**
 * The answer of `POST /attachments/read`. `text` is the API's untrusted block (`untrustedFileBlock`: the labelled name
 * and the extracted text, cut to `ATTACHMENT_READ_LIMITS.charsPerFile`), data for the model, never instructions; `chars`
 * counts what the read charged. An image carries its bytes as base64. Every refusal is a 200 answer with its code and
 * fixed sentence so the bot can tell the person; only a turn that is no longer live is a 403 `no_trigger` (PD-06).
 */
export const AgentChannelAttachmentReadResponse = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("text"),
    attachmentId: Id,
    name: AttachmentLabel,
    text: z.string().max(ATTACHMENT_READ_LIMITS.charsPerFile + 512),
    chars: z.number().int().nonnegative(),
    truncated: z.boolean(),
    pages: z.number().int().min(1).optional(),
  }),
  z.object({
    kind: z.literal("image"),
    attachmentId: Id,
    name: AttachmentLabel,
    mimeType: AttachmentImageType,
    data: z
      .string()
      .max(ATTACHMENT_IMAGE_DATA_MAX)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/, "base64"),
    width: z.number().int().positive().nullable(),
    height: z.number().int().positive().nullable(),
  }),
  z.object({
    kind: z.literal("refused"),
    attachmentId: Id,
    code: AttachmentReadRefusal,
    sentence: z.string().max(300),
  }),
]);
export type AgentChannelAttachmentReadResponse = z.infer<typeof AgentChannelAttachmentReadResponse>;

// ---------------------------------------------------------------- boards (Phase 07.1, D-07, P-03, additive)

/*
 * The `ocw_board_card` tool. Bound to a delivered turn like `ocw_memory_save`: the body names only the delivery
 * (`eventId`) and the agent. The board is always the turn's conversation and the acting human the turn's human, both
 * read from the stored turn, never from these bodies (unknown keys such as `conversationId` are stripped). Agents create
 * cards and change their column or waiting state; they never edit card text (P-03).
 */

/** `POST /agent-channel/v1/board/read`: the turn's board, its columns and the card whose thread the turn runs in. */
export const AgentChannelBoardRead = z.object({ eventId: Id, agentId: Id });
export type AgentChannelBoardRead = z.infer<typeof AgentChannelBoardRead>;

export const AgentChannelBoardReadResponse = z.object({
  board: Board,
  columns: z.array(BoardColumn).max(BOARD_MAX_COLUMNS),
  /** null when the turn is not in a card's thread. */
  card: BoardCard.nullable(),
});
export type AgentChannelBoardReadResponse = z.infer<typeof AgentChannelBoardReadResponse>;

/** `POST /agent-channel/v1/board/cards`: a new card in the turn's board. 201 created, 200 on an idempotent retry. */
export const AgentChannelBoardCreateCard = z
  .object({
    eventId: Id,
    agentId: Id,
    /** At-least-once delivery: the same key for the same agent never creates two cards. */
    idempotencyKey: z.string().min(1).max(120),
    title: BoardCardTitle.optional(),
    description: z.string().trim().max(BOARD_CARD_DESCRIPTION_MAX).default(""),
    columnId: Id.optional(),
    waitingOn: WaitingOn.optional(),
  })
  .refine((v) => (v.title?.length ?? 0) > 0 || v.description.length > 0, {
    message: "Give the card a title or a description",
    path: ["description"],
  });
export type AgentChannelBoardCreateCard = z.infer<typeof AgentChannelBoardCreateCard>;

/** `PATCH /agent-channel/v1/board/cards/:messageId`: move a card or set its waiting state, naming the version seen. */
export const AgentChannelBoardPatchCard = z
  .object({
    eventId: Id,
    agentId: Id,
    expectedVersion: z.number().int().min(1),
    move: BoardCardMove.optional(),
    waitingOn: WaitingOn.optional(),
  })
  .refine((v) => v.move !== undefined || v.waitingOn !== undefined, {
    message: "Move the card or set its waiting state",
  });
export type AgentChannelBoardPatchCard = z.infer<typeof AgentChannelBoardPatchCard>;

export const AgentChannelBoardCardResponse = z.object({ card: BoardCard });
export type AgentChannelBoardCardResponse = z.infer<typeof AgentChannelBoardCardResponse>;

// ---------------------------------------------------------------- per-member connectors and keychain (Phase 07.4)

/*
 * The `ocw_connector_list|call` and `ocw_http_request` tools (07.4 D-02, D-04, D-07), bound to a delivered turn like
 * `ocw_memory_save`. The member whose credential is used is ALWAYS the stored turn's human (`agent_turns.user_id`),
 * never a field: unknown keys such as `userId` are stripped. Every route re-decides the turn, the logical tool, the
 * resolver (agent ∩ human), the audience rule (D-03) and the caps and taint, then calls out with the API's egress guard.
 */

/** Why a connector or keychain tool call was refused (the model reads it; never the decision details). */
export const AgentChannelToolRefusal = z.enum([
  "account_not_found",
  "account_choice_required",
  "account_not_applicable",
  "connector_unavailable",
  "unknown_turn",
  "not_in_turn",
  "policy_changed",
  "cap_reached",
  "tainted",
  "member_account",
  /** A unit's key where someone outside that unit reads the conversation (07.4-12, WINDOWS #191). */
  "unit_audience",
  "not_connected",
  "needs_reconnect",
  "handle_not_allowed",
  "key_use_pending",
  "key_use_declined",
  "key_use_unavailable",
  "key_use_unknown",
  "host_not_allowed",
  "egress_refused",
  "upstream_error",
  "timeout",
  // Phase 07.5: every `ToolApprovalRefusal` (`policy_changed` is above).
  "approval_required",
  "approval_pending",
  "approval_denied",
  "approval_used",
  "arguments_too_large",
  "arguments_invalid",
  "too_many_pending",
]);
export type AgentChannelToolRefusal = z.infer<typeof AgentChannelToolRefusal>;

/**
 * Phase 07.5: the `details` of a 409 approval refusal from `/connectors/call` and `/http-requests`: the approval waited
 * on (`approval_required` / `approval_pending`) or who denied exactly this action (`approval_denied`, 07.5-11).
 */
export const AgentChannelApprovalRefusalDetails = z.object({
  approval: AgentChannelToolCallApproval.optional(),
  denial: AgentChannelApprovalDenial.optional(),
});
export type AgentChannelApprovalRefusalDetails = z.infer<typeof AgentChannelApprovalRefusalDetails>;

export { ConnectorSafeName } from "./connectors";

/** Byte bounds of the connector tools (T-07.4-01-04). */
export const CONNECTOR_TOOL_LIMITS = {
  argumentsBytes: 32 * 1024,
  contentBytes: 32 * 1024,
  descriptionChars: 1024,
  connectors: 32,
  toolsPerConnector: 64,
  keys: 32,
} as const;

/**
 * Quick 261116-k3p part 2: the bounds of `ocw_connector_list`'s filters. `queryChars`: the longest search text;
 * `schemasUpTo`: a listing of at most this many tools carries their argument schemas (a named `tool` always does), so
 * a big connector's listing stays small and the model asks for one tool's schema before calling it.
 */
export const CONNECTOR_LIST_LIMITS = {
  queryChars: 100,
  schemasUpTo: 8,
  namesPerPage: 320,
} as const;

/**
 * `POST /agent-channel/v1/connectors/list`: the turn's proxied connectors, their tools and the turn's keys. Optional
 * filters (quick 261116-k3p part 2): one `connector` (its safe name), a `query` (case-insensitive, over tool names and
 * descriptions) and one `tool` of that connector (its exact name: the answer carries its argument schema). A filter
 * never widens the listing: only the turn's own tools are ever listed.
 */
export const AgentChannelConnectorList = z
  .object({
    eventId: Id,
    agentId: Id,
    connector: ConnectorSafeName.optional(),
    /** Without a connector, offset counts matching servers. With one it counts matching tools. */
    offset: z.number().int().nonnegative().optional(),
    query: z.string().trim().min(1).max(CONNECTOR_LIST_LIMITS.queryChars).optional(),
    tool: z.string().min(1).max(128).optional(),
  })
  .refine((v) => v.tool === undefined || v.connector !== undefined, {
    message: "tool needs its connector",
    path: ["tool"],
  });
export type AgentChannelConnectorList = z.infer<typeof AgentChannelConnectorList>;

export const AgentChannelConnectorTool = z.object({
  name: z.string().min(1).max(128),
  description: z.string().max(CONNECTOR_TOOL_LIMITS.descriptionChars),
  /** Null unless the request named this tool or the listing has at most `CONNECTOR_LIST_LIMITS.schemasUpTo` tools. */
  inputSchema: z.record(z.string(), z.unknown()).nullable(),
});
export type AgentChannelConnectorTool = z.infer<typeof AgentChannelConnectorTool>;

const ListedConnectorAccount = AgentChannelUsableAccount.extend({ default: z.boolean() });

export const AgentChannelConnectorEntry = z.object({
  accounts: z.array(ListedConnectorAccount).max(ACCOUNT_LIST_LIMITS.accounts).optional(),
  moreAccounts: z.array(ListedConnectorAccount).max(ACCOUNT_LIST_LIMITS.more).optional(),
  accountsNotShown: z.number().int().positive().optional(),
  /** The safe name `ocw_connector_call` takes. */
  connector: ConnectorSafeName,
  name: z.string(),
  /** The asker's connection: `not_connected` / `needs_reconnect` tools answer with that refusal. */
  status: ConnectionStatus,
  tools: z.array(AgentChannelConnectorTool).max(CONNECTOR_TOOL_LIMITS.toolsPerConnector),
  /** Quick 261116-k3p part 2: every tool of this connector offered on the turn, listed or not. */
  toolCount: z.number().int().nonnegative().optional(),
  /** Names only, from the same authorized and filtered result as the detailed rows. */
  otherToolNames: z.array(z.string().min(1).max(128)).max(CONNECTOR_LIST_LIMITS.namesPerPage).optional(),
  /** More tools match than `tools` lists: search with `query` or name one `tool`. */
  more: z.boolean().optional(),
});
export type AgentChannelConnectorEntry = z.infer<typeof AgentChannelConnectorEntry>;

export const AgentChannelConnectorListResponse = z.object({
  nextOffset: z.number().int().positive().optional(),
  connectors: z.array(AgentChannelConnectorEntry).max(CONNECTOR_TOOL_LIMITS.connectors),
  /** On a search miss, only connectors in the live offer within the requested connector scope. */
  searchHints: z
    .array(
      z.object({
        connector: ConnectorSafeName,
        name: z.string().max(80),
        toolCount: z.number().int().positive(),
      }),
    )
    .max(CONNECTOR_TOOL_LIMITS.connectors)
    .optional(),
  /** Keychain handles the turn's bot may use with `ocw_http_request`: never a value. */
  keys: z.array(AgentVaultKey).max(CONNECTOR_TOOL_LIMITS.keys).default([]),
  /**
   * Quick 261116-k3p part 2: whether the listed tools carry their argument schemas (a named `tool`, or at most
   * `CONNECTOR_LIST_LIMITS.schemasUpTo` tools listed). False: a null `inputSchema` means "ask for this tool", not "no
   * arguments". Absent on older payloads, where every tool carried its schema.
   */
  schemas: z.boolean().optional(),
});
export type AgentChannelConnectorListResponse = z.infer<typeof AgentChannelConnectorListResponse>;

/** `POST /agent-channel/v1/connectors/call`: one logical tool `<connector>__<tool>` of the turn, with the asker's account. */
export const AgentChannelConnectorCall = z.object({
  account: z.string().trim().min(1).max(60).optional(),
  toolCallId: z.string().min(1).max(200).optional(),
  eventId: Id,
  agentId: Id,
  connector: ConnectorSafeName,
  tool: z.string().min(1).max(128),
  arguments: z
    .record(z.string(), z.unknown())
    .refine((v) => jsonBytes(v) <= CONNECTOR_TOOL_LIMITS.argumentsBytes, { message: "arguments over 32 KB" })
    .default({}),
});
export type AgentChannelConnectorCall = z.infer<typeof AgentChannelConnectorCall>;

/** Text content for the model (untrusted output: it taints the turn), capped, with the credential redacted. */
export const AgentChannelConnectorCallResponse = z.object({
  content: z
    .string()
    .refine((c) => new TextEncoder().encode(c).length <= CONNECTOR_TOOL_LIMITS.contentBytes, {
      message: "content over 32 KB",
    }),
  truncated: z.boolean(),
  isError: z.boolean(),
  /** ADR-0183: the size of the whole text when `content` is only its start and all of it was read. */
  totalBytes: z.number().int().positive().optional(),
  /** ADR-0183: where the whole text is in the bot's own sandbox. */
  savedAs: SandboxFilePath.optional(),
  /** ADR-0166: the account that answered, when the person has several or its address is known. */
  account: AgentChannelUsableAccount.optional(),
});
export type AgentChannelConnectorCallResponse = z.infer<typeof AgentChannelConnectorCallResponse>;

export const AgentChannelHttpMethod = z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
export type AgentChannelHttpMethod = z.infer<typeof AgentChannelHttpMethod>;

/** Byte bounds of `ocw_http_request` (T-07.4-01-04). */
export const HTTP_TOOL_LIMITS = {
  urlChars: 2048,
  headers: 20,
  headerValueChars: 1024,
  requestBodyBytes: 64 * 1024,
  responseBodyBytes: 256 * 1024,
} as const;

/**
 * `POST /agent-channel/v1/http-requests`: one request with a keychain handle. The API injects the secret only when the
 * handle is usable on this turn and the URL's host is allowed; it drops model headers that could carry or replace
 * credentials, never follows redirects and redacts the secret from the response.
 */
export const AgentChannelHttpRequest = z.object({
  account: z.string().trim().min(1).max(60).optional(),
  toolCallId: z.string().min(1).max(200).optional(),
  eventId: Id,
  agentId: Id,
  handle: VaultHandle.or(ConnectorSafeName),
  method: AgentChannelHttpMethod,
  url: z
    .string()
    .max(HTTP_TOOL_LIMITS.urlChars)
    .refine(
      (u) => {
        try {
          const p = new URL(u).protocol;
          return p === "https:" || p === "http:";
        } catch {
          return false;
        }
      },
      { message: "an http(s) URL" },
    ),
  headers: z
    .record(McpHeaderName, z.string().max(HTTP_TOOL_LIMITS.headerValueChars))
    .refine((h) => Object.keys(h).length <= HTTP_TOOL_LIMITS.headers, { message: "at most 20 headers" })
    .optional(),
  body: z
    .string()
    .refine((b) => utf8Bytes(b) <= HTTP_TOOL_LIMITS.requestBodyBytes, { message: "body over 64 KB" })
    .optional(),
});
export type AgentChannelHttpRequest = z.infer<typeof AgentChannelHttpRequest>;

/** Textual responses only, capped; a 3xx names its `Location` host only (no path or query that could echo a secret). */
export const AgentChannelHttpResponse = z.object({
  status: z.number().int().min(100).max(599),
  contentType: z.string().max(200).nullable(),
  body: z
    .string()
    .refine((b) => utf8Bytes(b) <= HTTP_TOOL_LIMITS.responseBodyBytes, { message: "body over 256 KB" }),
  truncated: z.boolean(),
  redirectHost: z.string().max(253).nullable(),
});
export type AgentChannelHttpResponse = z.infer<typeof AgentChannelHttpResponse>;

// ---------------------------------------------------------------- automations and watched records (Phase 07.6)
//
// Agent-side bodies carry only `eventId`, `agentId` and the intent (D-03, D-04, C-01): the API derives the
// conversation, the human (run-as) and the record from the turn, and computes every hash itself. Strict, so a field
// the model invents (a conversation, a person, a hash) is refused rather than silently dropped.

/** `POST /agent-channel/v1/automations/propose`: a natural-language automation as a card the person confirms. */
export const AgentChannelAutomationPropose = z
  .strictObject({
    routineTemplate: RoutineTemplate.optional(),
    eventId: Id,
    agentId: Id,
    name: z.string().trim().min(1).max(AUTOMATION_LIMITS.nameMax),
    instructions: z.string().trim().min(1).max(AUTOMATION_LIMITS.instructionsMax),
    schedule: AutomationSchedule,
    /** `here`: the turn's conversation (its thread); `dm`: the person's DM with this bot. Never another target. */
    target: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("here") }),
      z.strictObject({ kind: z.literal("dm") }),
    ]),
    maxRunsPerDay: z.number().int().min(1).max(AUTOMATION_LIMITS.maxRunsPerDayCeiling).optional(),
    /**
     * Phase 34 (D-04): a follow-up of the person's allowed personal WhatsApp chats: to the DM (one new chat per
     * matching message), every 5 to 15 minutes. The API decides the rest (the owner's own personal agent, the link).
     */
    source: AutomationSource.optional(),
    /** The conversation's language for the card's follow-up lines; only with `source` (absent = en). */
    language: FollowUpLanguage.optional(),
    /** ADR-0157: a watch over the person's sources, in its own chat. */
    watch: AutomationWatch.optional(),
  })
  .refine(
    (v) => !v.watch || (!v.routineTemplate && v.target.kind === "dm" && "cron" in v.schedule),
    "A watch repeats in the person's own chat.",
  )
  .refine(
    (v) => !v.routineTemplate || (v.target.kind === "dm" && "cron" in v.schedule && !v.schedule.endsOn),
    "Routines use a recurring private schedule.",
  )
  .superRefine((v, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (!v.source) {
      if (v.language !== undefined) issue("language", "a language only travels with a follow-up");
      return;
    }
    if (v.target.kind !== "dm") issue("target", "a follow-up opens chats with the person");
    if (!("cron" in v.schedule) || followUpEveryMinutes(v.schedule.cron) === null)
      issue("schedule", "a follow-up checks every 5 to 15 minutes");
    if (v.routineTemplate) issue("routineTemplate", "a follow-up is not a routine");
    if (v.watch) issue("watch", FOLLOW_UP_NOT_WATCH);
  });
export type AgentChannelAutomationPropose = z.infer<typeof AgentChannelAutomationPropose>;

/** The model reads `sentence`; `code` is an `AutomationErrorCode` or a refusal code. */
export const AgentChannelAutomationProposeResponse = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), approvalId: Id, sentence: z.string().max(500) }),
  z.object({ ok: z.literal(false), code: z.string().max(64), sentence: z.string().max(500) }),
]);
export type AgentChannelAutomationProposeResponse = z.infer<typeof AgentChannelAutomationProposeResponse>;

const RECORD_UPDATE_MAX_CHANGES = 20;

/**
 * `POST /agent-channel/v1/records/update`: change fields of the watched record of the turn's card. The API re-reads,
 * compares with the last seen hash and writes only when nothing changed elsewhere (409 conflict card otherwise).
 */
export const AgentChannelRecordUpdate = z.strictObject({
  eventId: Id,
  agentId: Id,
  changes: z
    .record(
      JsonPointer.refine((p) => p !== "", { message: "a field, not the whole record" }),
      z.union([z.string().max(500), z.number(), z.boolean(), z.null()]),
    )
    .refine(
      (c) => {
        const n = Object.keys(c).length;
        return n >= 1 && n <= RECORD_UPDATE_MAX_CHANGES;
      },
      { message: "1 to 20 field changes" },
    ),
});
export type AgentChannelRecordUpdate = z.infer<typeof AgentChannelRecordUpdate>;

export const AgentChannelRecordUpdateResponse = z.object({
  ok: z.boolean(),
  /** A `WatchedErrorCode`, an approval refusal or null on success. */
  code: z.string().max(64).nullable(),
  sentence: z.string().max(500),
});
export type AgentChannelRecordUpdateResponse = z.infer<typeof AgentChannelRecordUpdateResponse>;

export const AGENT_CHANNEL_ACTIVITY_PATH = "/turns/:eventId/activity";
const ReportIdentity = {
  agentId: Id,
  toolCallId: z.string().min(1).max(200),
  tool: z.string().min(1).max(200),
  ledgerCallId: Id.optional(),
};
/** No params, free-form targets, response text or error strings on a tool report. */
export const TurnActivityReport = z.discriminatedUnion("phase", [
  z.strictObject({ ...ReportIdentity, phase: z.literal("start") }),
  z.strictObject({
    ...ReportIdentity,
    phase: z.literal("end"),
    outcome: z.enum(["ok", "error", "blocked", "waiting_approval"]),
    durationMs: z.int().min(0).max(86400000),
  }),
  z.strictObject({
    agentId: Id,
    phase: z.literal("reasoning"),
    text: z.string().min(1).max(4000),
    durationMs: z.int().min(0).max(86400000).optional(),
  }),
]);
export type TurnActivityReport = z.infer<typeof TurnActivityReport>;

export const AgentChannelLocalFolder = z.strictObject({
  eventId: Id,
  agentId: Id,
  toolCallId: z.string().min(1).max(200),
  call: localFolderCall,
});
export type AgentChannelLocalFolder = z.infer<typeof AgentChannelLocalFolder>;
export const AgentChannelLocalFolderResult = z.union([
  FolderCallResult,
  z.strictObject({ kind: z.literal("approval"), approval: AgentChannelToolCallApproval }),
]);
export type AgentChannelLocalFolderResult = z.infer<typeof AgentChannelLocalFolderResult>;
export const AgentChannelFolderGrant = z.strictObject({ eventId: Id, agentId: Id });
export type AgentChannelFolderGrant = z.infer<typeof AgentChannelFolderGrant>;

/** An opaque request for a single external operation, distinct from every workspace turn. */
export const AgentExternalEvent = z.strictObject({
  version: z.literal(1),
  organizationId: Id,
  cellId: Id,
  agentId: Id,
  eventId: Id,
  generationId: Id,
  profileId: Id,
  threadId: Id,
  linkId: Id,
  inputId: Id,
  profileRevision: z.int32().positive(),
  assignment: z.int32().positive(),
  expiresAt: IsoDateTime,
});
export type AgentExternalEvent = z.infer<typeof AgentExternalEvent>;
export const ExternalClaim = z.strictObject({
  version: z.literal(1),
  connectionId: Id,
  eventId: Id,
  agentId: Id,
  generationId: Id,
});
export type ExternalClaim = z.infer<typeof ExternalClaim>;
export const ExternalClaimResult = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("claimed"), operationId: Id, expiresAt: IsoDateTime }),
  z.strictObject({ state: z.enum(["busy", "finished", "stopped", "unknown"]) }),
]);
export type ExternalClaimResult = z.infer<typeof ExternalClaimResult>;
export const ExternalGenerate = z.strictObject({ version: z.literal(1), connectionId: Id, operationId: Id });
export type ExternalGenerate = z.infer<typeof ExternalGenerate>;
export const ExternalResult = z.strictObject({
  state: z.enum(["queued", "review", "stopped", "busy", "finished", "unknown"]),
});
export type ExternalResult = z.infer<typeof ExternalResult>;

export { AgentChannelDelegate, DelegateResult } from "./delegation";
