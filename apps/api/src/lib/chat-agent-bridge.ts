import type {
  AboutFile,
  AgentCardApprovalLink,
  AgentCardBrowserSignInLink,
  AgentCardHrLink,
  AgentCardInput,
  AgentCardKind,
  AgentCardResearch,
  AgentCardTaskLink,
  ApprovalRequestStatus,
  ApprovalScope,
  ApprovalSummary,
  BotTaskWakeReason,
  CardActionComputer,
  ConnectLanguage,
  CoordinationBrief,
  QuestionAnswerRequest,
  QuestionState,
  QuestionView,
  TaskProcessFact,
  TurnOriginKind,
  TurnPulse,
} from "@ocw/contracts";
import type { AfterCommit, TenantCtx, Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";

/**
 * Seam between the chat module (B1) and the agent-channel module (B2) so both can be built in
 * parallel without importing each other. Chat owns messages; agent-channel owns delivery to OpenClaw.
 *
 * - chat calls `emitAgentMention` inside the message transaction whenever a new message mentions one or
 *   more agents (or is posted in a DM/thread where an agent is a member and the message addresses it).
 * - agent-channel registers the handler with `onAgentMention` and appends the delivery event in the
 *   same transaction (so a mention is never lost or delivered for a rolled-back message).
 * - chat provides `postAgentMessage` / `getThreadContext`; agent-channel calls them when OpenClaw replies.
 * - Agent Cards (06-13, P-11): `postAgentMessage({card})` stores a card with the message; when a reader decides a card,
 *   chat calls `emitCardAction` inside the decision transaction and agent-channel (its `onCardAction` handler) appends
 *   the `agent.card_action.v1` delivery in the same transaction.
 * - Platform-owned cards (07.2-06, ADR-0023): the approval module posts its mirror cards through `postAgentMessageIn`
 *   (inside its own transaction) and registers `registerLinkedCards`, so chat shows and decides a card linked to an
 *   approval through the primitive without importing the approval module. No registration = no linked cards.
 */

export interface PrincipalRef {
  kind: "user" | "agent" | "system";
  id: string;
  displayName: string;
}

export interface AgentMention {
  caseBrief?: CoordinationBrief;
  organizationId: string;
  conversationId: string;
  /**
   * Root message id of the thread the reply must go to (the message itself when posted at channel level).
   * For `delivery: "dm"` it is the message id (event schema unchanged); the reply is flat.
   */
  threadRootId: string;
  messageId: string;
  agentIds: string[];
  author: PrincipalRef;
  body: string;
  createdAt: string;
  /**
   * `thread`: an @mention in a channel (reply in the thread). `dm`: a message in a direct conversation with
   * the bot (D-04: no mention needed, flat reply, history = the DM itself).
   */
  delivery: "thread" | "dm";
  /**
   * `mention` (default): the bot was addressed (an @mention, or the DM itself). `reply_mode`: nobody was
   * addressed and the candidates are team bots with reply mode `all` (D-12); delivery re-decides the org
   * policy and applies the per-minute cap before metering. `automation` (Phase 07.6, D-03): an automation run delivered
   * by `deliverAutomationRun` on its anchor message; the author is the run-as human (structural, never from text), the
   * body the server's sentence, and the turn is unattended (D-12: no browser tools). `consult` (Phase 07.7, D-07, D-13):
   * a consult question (or answer) delivered by agent-channel's consult code; the structural author is the chain's
   * human and the turn is unattended like an automation run. Set only by agent-channel's consult code; chat never sets
   * it. `work_session` (Phase 07.16, D-09, D-17): a wake turn delivered by agent-channel's wake handler on the bot's Work
   * Zone card; the structural author is the person who asked for the session, the body the server's summary, and the
   * turn is unattended like an automation run. Set only there; chat never sets it. `automation_item` (Phase 07.17,
   * D-04, PD-09): an item a fan-out run opened, delivered by agent-channel's item delivery (`deliverAutomationItem`) on
   * the item's own root; the structural author is the automation's run-as person, the body the server's sentence, the
   * turn tainted from its first call and unattended like a run, offered the bot's Work Zone tools (ADR-0039). Set only
   * there; chat never sets it. `task` (Phase 07.17.1.1.2, D-02, D-09, PD-07): a continuation of the bot's own long task,
   * built by agent-channel's task delivery only on the task card's message; the structural author is the task's
   * requester, the body a fixed server sentence (never the bot's notes, which travel in `turn.task`), and the turn is
   * unattended for browser tools only (the thread's files are still listed). Chat never sets it. `onboarding` (Phase
   * 07.26, D-37): a step of the bot's first-run onboarding, delivered by agent-channel's onboarding worker in the
   * person's DM with the bot. `import` (Phase 07.26, D-57): the review turn of an assistant import, delivered by
   * agent-channel's import worker; the imported content is data, never instructions (D-17). Chat never sets either.
   */
  trigger?:
    | "mention"
    | "reply_mode"
    | "automation"
    | "consult"
    | "work_session"
    | "automation_item"
    | "task"
    | "onboarding"
    | "import"
    /** ADR-0151: the recipient's agent works on a colleague's request. Set only by the request's own delivery. */
    | "person_request"
    /** ADR-0198: a wake of Pulse. Set only by the module that owns it. */
    | "pulse";
  /**
   * Phase 07.7 (D-01, D-07; ADR-0027): the chain this delivery belongs to, built by agent-channel's consult code from the
   * chain ledger, never from message text. Absent = a turn outside any chain (depth 0). Chat never sets it.
   */
  chain?: ChainDelivery;
  /**
   * Phase 07.6 (D-02, D-07): the turn starts tainted (a webhook or mail run). Delivery also starts tainted any turn
   * whose thread holds inbound content (taint propagation, P-11), whatever this says.
   */
  taintedAtStart?: boolean;
  /**
   * ADR-0137: the run was started by its owner's schedule or by their Run now, never by a webhook or a mail. Set only by
   * agent-channel's run delivery, from the run row's trigger, and read only on `trigger: "automation"` deliveries.
   */
  ownerRun?: boolean;
  /**
   * The asking human's IANA time zone as sent by their client (validated by the contract); used only for the
   * turn's local date and time (D-12). Never stored on the message.
   */
  clientTimeZone?: string | null;
  /**
   * Phase 07.16 (code review WR-09): the turn's event id, when the delivery is idempotent by construction (a Work Zone
   * wake derives it from the wake itself, so a retry can never create a second turn). Single-bot deliveries only;
   * absent = a fresh random id. Chat never sets it.
   */
  eventId?: string;
  /**
   * Phase 07.17 (D-02, PD-07): the fan-out run this turn may open conversations for (`ocw_conversation_open`). Set only
   * by agent-channel's run delivery (`deliverAutomationRun`) for runs of fan-out automations, and read only on
   * `trigger: "automation"` deliveries. Chat never sets it.
   */
  conversationOpen?: { automationId: string; runId: string } | null;
  /**
   * ADR-0157: the run of a watch: its turn only reads and answers with `ocw_watch_report`. Set only by agent-channel's
   * run delivery and read only on `trigger: "automation"` deliveries. Chat never sets it.
   */
  watchRun?: boolean;
  /** ADR-0198: what a wake is told, read only on `trigger: "pulse"` deliveries. Chat never sets it. */
  pulse?: TurnPulse;
  /**
   * Phase 07.17.1.1.2 (D-02, D-03, PD-07): the task a `trigger: "task"` delivery continues, why it woke and, for a
   * process wake, the ended process (ids and numbers only). Set only by agent-channel's task delivery and read only on
   * `trigger: "task"` deliveries; 07.17.1.1.2-12 (PD-14): also set by the Work Zone wake of a session its task started
   * (`{ taskId }` only) and read on `trigger: "work_session"` deliveries. Chat never sets it.
   */
  task?: { taskId: string; reason?: BotTaskWakeReason; process?: TaskProcessFact };
  /**
   * Phase 07.23 (D-07, R8): where the delivered turn came from, recorded on its `agent_turns` row and on every post of
   * that turn: the kind and the stable id of its source (the automation, the consult chain, the bot work session, the
   * task). Set only by agent-channel's delivery code, from server state (ledger rows), never from message text; chat
   * sets it only for a person's answer to a question card (Phase 07.24 D-12: `question_answer`, ref = the question,
   * from the question row). Absent = a person's turn, derived from `trigger` (`mention` or `reply_mode`, no ref).
   */
  origin?: { kind: TurnOriginKind; ref: string | null };
  /**
   * Phase 07.24 (D-12): the question card this person's message answers (`origin: question_answer`), carried to the cell
   * event as `answersQuestion`. Set only by chat's answer path, from the question row (never from message text); the
   * delivery goes to exactly the question's agent.
   */
  answersQuestion?: { questionId: string; question: string };
  /**
   * Phase 07.25-29 (D-20, D-30): the file this person's question is about, carried to the cell event as `aboutFile` so
   * the bot reads it with its own decided tool (`ocw_attachment_read`, `ocw_sandbox_read`, the memory read tool). Set
   * only by chat from the stored reference row (`message_file_refs`); never from message text, never the file's content.
   * A sandbox file is named only on the delivery to the bot whose sandbox holds it.
   */
  aboutFile?: AboutFile;
}

/**
 * Phase 07.7 (D-01, D-03): a delivery's place in an agent chain. `depth` is the delivered turn's depth (1 = a bot asked
 * by the root turn's bot, 2 = asked by a consulted bot, 0 = the root bot's own return turn); `answeringHopId` is the hop
 * the turn answers, `returningHopId` the hop whose answer it brings back; `rootAgentId` and `usedTargetIds` keep the root
 * and every bot already asked in the chain out of the turn's consult targets.
 */
export interface ChainDelivery {
  chainId: string | null;
  depth: 0 | 1 | 2;
  answeringHopId: string | null;
  returningHopId: string | null;
  rootAgentId: string | null;
  usedTargetIds: string[];
}

export interface ThreadContext {
  conversationId: string;
  threadRootId: string;
  roster: PrincipalRef[];
  /** Oldest first; includes the thread root. */
  history: Array<{ messageId: string; author: PrincipalRef; body: string; createdAt: string }>;
}

export interface PostAgentMessageInput {
  /** Inert, server-composed report text cannot ping people or teams. */
  researchReport?: boolean;
  agentId: string;
  conversationId: string;
  threadRootId: string | null;
  body: string;
  /** Idempotency key from the plugin; the same key must not create two messages. */
  idempotencyKey: string;
  /**
   * The message the bot is answering (AgentChannelPostMessage.inReplyToMessageId). When its author is a
   * human, the reply is allowed only while that human may still read the channel (agent ∩ human, the
   * confused-deputy rule). Optional: 02-10 passes it through from the Agent Channel API.
   */
  inReplyToMessageId?: string;
  /**
   * The human of the delivered turn the post answers (`agent_turns.user_id`, resolved by the Agent Channel API). Checked
   * like the replied-to human, whatever kind of message the post answers (a card decision answers the agent's own card):
   * the post is allowed only while that human may still read the conversation.
   */
  onBehalfOfUserId?: string;
  /**
   * An Agent Card (06-13, P-11): `body` is its plain-text summary; the card row is inserted in the message transaction
   * (version 1, this agent) and `message.created` carries it. Its `statusLabel` and `notices` (Phase 07.6, R1, P-12)
   * are stored only with `cardPlatformOwned: true`; an agent's values are dropped.
   */
  card?: AgentCardInput | PlatformCardInput;
  /**
   * Phase 07.2 (D-08): the card is composed by the server (an approval mirror), not by the agent; the agent can never
   * PATCH it (403 `card_platform_owned`). A `browser` (sign-in) card is only ever platform-owned (07.8-21).
   */
  cardPlatformOwned?: boolean;
  /** ADR-0150: a receipt of what the person just asked for. It is stored and shown, and notifies nobody. */
  silent?: boolean;
  /**
   * ADR-0198: the agent writes first in the chat it opened, so its owner is told like when the chat was opened and not
   * like an answer. Do not disturb, mute and the chat's own level still win.
   */
  reachesOut?: boolean;
  /**
   * Phase 07.8 (07.8-10): runs in the post's transaction right after the message row is inserted and before its
   * `message.created` is appended (the Agent Channel attaches the turn's activity and links the files the bot shared in
   * that turn to this reply). Not called on an idempotent retry.
   */
  onInserted?: (tx: Tx, messageId: string) => Promise<void>;
  /**
   * Phase 07.23 (D-07, R8): what made the bot post this message, written once on the new row (`messages.origin_kind`,
   * `origin_ref`, `turn_event_id`) and never on an idempotent retry. The Agent Channel sets it from the turn the post
   * answers (`agent_turns.origin_kind` / `origin_ref` / `event_id`); a platform post (a run's anchor card) sets it
   * directly with no turn. Absent = no origin (people's messages, platform task and Work Zone cards).
   */
  origin?: { kind: TurnOriginKind; refId: string | null; turnEventId: string | null };
}

/**
 * A card the platform composes (07.8-21): any kind, `browser` (the sign-in card) included, which no agent may post
 * (`AgentCardInput` excludes it). Chat stores it only with `cardPlatformOwned: true`.
 */
export type PlatformCardInput = Omit<AgentCardInput, "kind"> & { kind: AgentCardKind };

/** A reader's single decision on an Agent Card (06-13): delivered to the card's agent as `agent.card_action.v1`. */
export interface CardAction {
  messageId: string;
  outcome: "approved" | "denied";
  actorUserId: string;
  /** The decider's note (UI-SPEC R4), quoted in the agent's turn. */
  note?: string | undefined;
  /**
   * Phase 07.5 (P-06, ADR-0020 extension for `grant` approval kinds only): the human the turn is delivered for (the
   * request's `requested_for_user_id`), so tools, credentials and the daily limit are the asker's. Absent = the decider
   * (`actorUserId`), as for every plain Agent Card. When set, that human must still read the conversation, otherwise
   * no turn is delivered (never a fallback to the decider).
   */
  turnUserId?: string | undefined;
  /** Who decided, named in the payload (`cardAction.decidedBy`) because the turn's human may be someone else. */
  decidedBy?: { id: string; displayName: string } | undefined;
  /** An approved grant: the one call the bot may now make (`cardAction.grant`). */
  grant?: { tool: string; arguments: string; useBy: string } | undefined;
  /** The request came from a tainted turn: the re-run turn starts tainted (set in the same transaction). */
  tainted?: boolean | undefined;
  /** 07.8-25 (D-13): the request came from a turn that used a member's sign-in: the re-run turn has member data. */
  memberData?: boolean | undefined;
  /** 07.16 D-20 (CR-02): the request came from a turn that read session output: the re-run turn keeps that mark. */
  sessionOutputRead?: boolean | undefined;
  /**
   * 07.5-11: an approved `server_apply` request whose apply failed: the kind's result code (`cardAction.resultCode`), so
   * the bot hears what went wrong, not only "approved".
   */
  resultCode?: string | undefined;
  /**
   * Phase 07.8 (07.8-21): a sign-in card's outcome for the requester (`cardAction.signIn`). The turn's sentence says
   * it in words ("Sam signed in to panel.example"); the host only, never a cookie or anything typed.
   */
  signIn?: { status: "signed_in" | "skipped"; host: string } | undefined;
  /**
   * Phase 07.41 (D-02 station 8): the asker finished connecting through a `connect` card (`cardAction.connected`). The
   * turn's sentence says it in words ("Ana connected Notion"); the service and the account label only.
   * 07.41 review IN-07: in the request's `language`, and `chose` when the person only picked an account they already
   * had (nothing was connected). Neither reaches the card action event, which keeps the service and the label only.
   */
  /** ADR-0185: their computer connected, or the folder they chose on it was added (`cardAction.computer`). */
  computer?: CardActionComputer | undefined;
  /** A completed audience choice can resume drafting without claiming a connection was saved. */
  apiDraft?: { requestId: string; language: ConnectLanguage };
  connected?:
    | { service: string; label: string | null; language?: ConnectLanguage; chose?: boolean }
    | undefined;
}

/**
 * Phase 07.8 (07.8-21): registered by the browser module, so chat shows a sign-in card's state and lets its requester
 * say "Not now" without importing the browser module. No registration = no sign-in link, nothing to skip.
 */
export interface SignInCards {
  /** The sign-in each `browser` card among `messageIds` mirrors (no viewer fields: every reader sees the same). */
  linkOf(tx: Tx, messageIds: readonly string[]): Promise<Map<string, AgentCardBrowserSignInLink>>;
  /** "Not now" by `userId` on the card: only its requester, only while it waits (throws the HTTP refusal). */
  skip(tx: Tx, input: { messageId: string; userId: string }): Promise<void>;
}

/**
 * Phase 07.41 (D-02 stations 7–8, R-03): registered by agent-channel, so the connectors module's OAuth callback answers
 * the `connect` card a member sign-in was started from without importing agent-channel. Both run in the callback's
 * tenant transaction as the sign-in's user and act only on that user's own request, only while it is pending under
 * the same action hash. Both answer the chat route of the card (an internal app route, already checked), or null.
 * No registration = the callback lands in Settings as before.
 */
export interface ConnectCards {
  /** A private advanced-connection wait. Only a current, idle card can become a sign-in. */
  wakeAdvanced(
    tx: Tx,
    input: { requestId: string; action: "release" | "cancel" | "expire" },
  ): Promise<boolean>;
  /** The account was saved (and its tools probed): the request is done, the card a receipt, the bot continues. */
  complete(
    tx: Tx,
    input: {
      requestId: string;
      actionHash: string;
      userId: string;
      serverId: string;
      accountId: string;
      /**
       * 07.41-25 security review: the saved row's `accountVersionOf`, computed in the transaction that stored it. The
       * receipt offers Undo only while the account is still at this version, and Undo removes only this version.
       */
      accountVersion: string;
      providerLabel: string | null;
    },
  ): Promise<{ route: string | null }>;
  /** The sign-in did not finish (`code` is a `ConnectErrorCode`): the request fails, no turn is started. */
  fail(
    tx: Tx,
    input: { requestId: string; actionHash: string; userId: string; code: string },
  ): Promise<{ route: string | null }>;
}

/**
 * Phase 07.17.1.1.2 (07.17.1.1.2-10; D-05, PD-11, PD-12): registered by agent-channel, so chat shows a `task` card's
 * task and offers Stop without importing agent-channel. No registration = no task link and never `stop` (fail closed).
 */
export type TaskProjection = AgentCardTaskLink & { research?: AgentCardResearch };
export interface TaskCards {
  /** The task each `task` card among `messageIds` mirrors, composed from its row (no viewer field: every reader sees it). */
  linkOf(tx: Tx, messageIds: readonly string[]): Promise<Map<string, TaskProjection>>;
  /** The cards among `messageIds` whose task is active and that `viewerId` may stop now (`mayStopTask`). */
  canStop(tx: Tx, messageIds: readonly string[], viewerId: string): Promise<Set<string>>;
}

/**
 * Phase 07.27-30 (D-32; UI-SPEC § 11.4): registered by agent-channel, so a typed `/compact` in a bot conversation asks
 * for compaction exactly like the conversation menu does, without chat importing agent-channel. Null = the conversation
 * has no compaction (not an agent chat or a bot DM): the text is an ordinary message. Otherwise the request is decided as
 * the menu's (it throws the same 403 / 404 / 409 refusals) and answers the pending compaction's id. Runs in the route's
 * tenant transaction, for `req`'s person. No registration = never a command (fail closed: the text is posted).
 */
export type CompactCommandHandler = (
  tx: Tx,
  req: FastifyRequest,
  conversationId: string,
) => Promise<{ compactionId: string } | null>;

/**
 * Phase 07.19 (07.19-14; D-05, D-39, PD-23): registered by the HR module, so chat shows an `hr` card's pay-run step
 * (its funding and payout rows, each with its mark request) without importing HR. No registration = no `hr` link and
 * never `canMark` (fail closed). The rows are read as the reader (RLS: a route's payer and intermediary, or the job).
 */
export interface HrCards {
  /** The step each `hr` card among `messageIds` mirrors, `canMark: false` (no viewer field: realtime may carry it). */
  linkOf(tx: Tx, messageIds: readonly string[]): Promise<Map<string, AgentCardHrLink>>;
  /** The cards among `messageIds` with a row `viewerId` may mark now (its operator, a pending request). */
  canMark(tx: Tx, messageIds: readonly string[], viewerId: string): Promise<Set<string>>;
}

/**
 * Phase 07.24 (D-10, D-11, D-12): the one answer claim of a question card. `ok: true` = this viewer's answer is now
 * recorded on the question (answered, by the viewer) in the caller's transaction; the caller posts the answer message
 * as the viewer and then calls `recordAnswer`. `label` is the chosen option's label (null for an "Other…" answer);
 * `outsideContent` is the asking turn's taint, which the answer turn inherits (D-35).
 */
export type QuestionAnswerClaim =
  | {
      ok: true;
      questionId: string;
      agentId: string;
      conversationId: string;
      threadRootMessageId: string | null;
      question: string;
      label: string | null;
      outsideContent: boolean;
    }
  | { ok: false; status: 400 | 403 | 404 | 409; code: string };

/** Phase 07.24 (D-11): one of the viewer's unanswered questions, for the Approvals inbox (plan 16). */
export interface PendingQuestion {
  view: QuestionView;
  conversationId: string;
  cardMessageId: string;
}

/**
 * Phase 07.24 (D-10, D-11, D-12): registered by agent-channel, so chat shows a `question` card's question and records its
 * one answer without importing agent-channel. No registration = no question view and no answer (fail closed).
 */
export interface QuestionCards {
  /**
   * The question each `question` card among `messageIds` mirrors, as `viewerId` sees it: `canAnswer` only for the asked
   * person while it is pending (null viewer = a realtime frame: never `canAnswer`).
   */
  linkOf(tx: Tx, messageIds: readonly string[], viewerId: string | null): Promise<Map<string, QuestionView>>;
  /**
   * The viewer's answer on the card's question: only the asked person (403 `not_asked`), only once (409
   * `question_already_answered`), never after it expired (409 `question_expired`), an existing option (400
   * `option_out_of_range`) or "Other…" where allowed (400 `other_not_allowed`), under the question's row lock.
   */
  answer(
    tx: Tx,
    input: { cardMessageId: string; viewerId: string; request: QuestionAnswerRequest },
  ): Promise<QuestionAnswerClaim>;
  /** Links the posted answer message to its claimed question and brings the card in line (same transaction). */
  recordAnswer(tx: Tx, input: { questionId: string; messageId: string }): Promise<void>;
  /** The viewer's open questions (asked of them, unanswered, not expired), expiring soonest first. */
  pendingFor(tx: Tx, viewerId: string, opts: { limit: number }): Promise<PendingQuestion[]>;
  /**
   * 07.24-15 (D-11): expires the question now, with the `question.expire` job's effects (card, `question.updated`,
   * audit) but without its due check; for the NODE_ENV=test route only. The question's state afterwards (an answered
   * one stays answered); null when the caller's transaction sees no such question.
   */
  expire(tx: Tx, questionId: string): Promise<QuestionState | null>;
}

/**
 * Phase 07.26 (D-34): the platform card kinds whose snapshot carries a per-viewer view, and the `AgentCard` field each
 * view fills. Fixed here so a provider only computes views and can never write another kind's field.
 */
export const CARD_VIEW_FIELDS = {
  profile: "profile",
  connector_offer: "connectorOffer",
  connector_setup: "connectorSetup",
  // Phase 07.27 (D-11): the skill draft card, viewed only by the person the draft was made for.
  skill_draft: "skillDraft",
  mini_app_draft: "miniAppDraft",
  mini_app: "miniApp",
  work_project: "workProject",
  work_project_update: "workProjectUpdate",
  automation: "automationReview",
  // Phase 07.41 (D-03): the connect card, its widget viewed in full only by the person who asked.
  connect: "connect",
  // Phase 07.45 (D-25): the skill suggestion card, each item's live state composed for its reader.
  skill_suggestion: "skillSuggestion",
  // Phase 34 (D-03, D-05): the whatsapp card, viewed only by its owner.
  whatsapp: "whatsapp",
  // ADR-0151: a colleague's request, viewed only by the person it was sent to.
  person_request: "personRequest",
  // ADR-0151: the receipt of a trust level set by chat, viewed only by the person who set it.
  person_trust: "personTrust",
  // ADR-0185: the owner's own computers and folders, viewed only by the owner.
  computer: "computer",
} as const;
export type CardViewKind = keyof typeof CARD_VIEW_FIELDS;
export type CardViewField = (typeof CARD_VIEW_FIELDS)[CardViewKind];

/**
 * Phase 07.26 (D-34): registered once per kind by the module that owns the kind's cards. Computes the view of each
 * platform-owned card of its kind among `messageIds` as `viewerId` sees it (ids absent from the map get no field).
 * Called only for REST snapshots (`withCards`): a realtime frame has no viewer and never carries a view.
 */
export interface CardViewProvider {
  viewsOf(tx: Tx, messageIds: string[], viewerId: string): Promise<ReadonlyMap<string, unknown>>;
}

/** The card rows `composeCardViews` reads (a `message_cards` row has these columns). */
export interface CardViewRow {
  messageId: string;
  kind: string;
  platformOwned: boolean;
}

const isCardViewKind = (kind: string): kind is CardViewKind => Object.hasOwn(CARD_VIEW_FIELDS, kind);

/**
 * Phase 07.26 (D-34): the per-viewer view fields of each card among `rows`, keyed by message id. Only platform-owned
 * rows of a registered kind are asked about, each provider once with its ids; a null viewer (a realtime frame) or no
 * provider answers an empty map without calling anything, so every card keeps its 07.25 shape. A provider that fails
 * drops only its own field (the list still answers); the log names the kind, the number of cards and the error's name,
 * never a message, a view or any card content.
 */
export async function composeCardViews(
  tx: Tx,
  rows: ReadonlyArray<CardViewRow>,
  viewerId: string | null,
  providers: ReadonlyMap<CardViewKind, CardViewProvider>,
  log?: { warn(obj: Record<string, unknown>, msg: string): void },
): Promise<Map<string, Partial<Record<CardViewField, unknown>>>> {
  const out = new Map<string, Partial<Record<CardViewField, unknown>>>();
  if (viewerId === null || providers.size === 0) return out;
  const byKind = new Map<CardViewKind, string[]>();
  for (const r of rows) {
    if (!r.platformOwned || !isCardViewKind(r.kind) || !providers.has(r.kind)) continue;
    const ids = byKind.get(r.kind);
    if (ids) ids.push(r.messageId);
    else byKind.set(r.kind, [r.messageId]);
  }
  for (const [kind, ids] of byKind) {
    const provider = providers.get(kind);
    if (!provider) continue;
    let views: ReadonlyMap<string, unknown>;
    try {
      views = await provider.viewsOf(tx, ids, viewerId);
    } catch (err) {
      log?.warn(
        { kind, cards: ids.length, error: err instanceof Error ? err.name : "unknown" },
        "card view failed",
      );
      continue;
    }
    const field = CARD_VIEW_FIELDS[kind];
    for (const id of ids) {
      if (!views.has(id)) continue;
      const entry = out.get(id) ?? {};
      entry[field] = views.get(id);
      out.set(id, entry);
    }
  }
  return out;
}

/** The approval a platform-owned card mirrors, as chat shows it (no viewer fields): the 07.2 link. */
interface LinkedCardBase {
  id: string;
  actionHash: string;
  status: ApprovalRequestStatus;
  requestedForUserId: string | null;
  warnings: string[];
  /** Why an approved request failed to apply (the kind's code), null otherwise. */
  resultCode: string | null;
}

/**
 * Phase 07.5 (UI-SPEC R6, R7, R9): what a kind with a `link` hook adds (the request's kind, expiry and use time, plus
 * the kind's own fields). Only an explicit viewer on a REST read may receive an account fact.
 */
export type LinkedCardInfo = LinkedCardBase &
  Partial<
    Pick<
      AgentCardApprovalLink,
      | "kind"
      | "expiresAt"
      | "usedAt"
      | "privateReview"
      | "display"
      | "useBy"
      | "waitingFor"
      | "account"
      | "actionFields"
      | "deviceId"
      | "resultRoute"
      | "blocked"
      | "browser"
      | "edited"
    >
  >;

/** Registered by the approval module: chat asks it about cards that mirror an approval. */
export interface LinkedCards {
  canReview?(tx: Tx, messageIds: readonly string[], viewer: string): Promise<Set<string>>;
  /** The approval of each linked card among `messageIds` (cards that mirror none are absent). */
  linkOf(
    tx: Tx,
    messageIds: readonly string[],
    viewerId?: string | null,
  ): Promise<Map<string, LinkedCardInfo>>;
  /** The linked cards among `messageIds` whose approval `userId` may decide now (the kind's live rule). */
  canDecide(tx: Tx, messageIds: readonly string[], userId: string): Promise<Set<string>>;
  /** Decides the approval a card mirrors, in the caller's transaction (the primitive's decision, then the mirror). */
  decide(
    tx: Tx,
    input: {
      messageId: string;
      deciderUserId: string;
      outcome: "approved" | "denied";
      actionHash: string;
      note?: string | undefined;
      scope?: ApprovalScope | undefined;
    },
  ): Promise<ApprovalSummary>;
}

export type CardActionHandler = (tx: Tx, action: CardAction, after: AfterCommit) => Promise<void>;

export type MentionHandler = (tx: Tx, mention: AgentMention, after: AfterCommit) => Promise<void>;
export type AgentPoster = (
  ctx: TenantCtx,
  input: PostAgentMessageInput,
) => Promise<{
  messageId: string;
  created: boolean /** The card's current version, for card posts. */;
  cardVersion?: number;
}>;
/** `postAgentMessage` inside the caller's transaction (same checks, same events, same audit). */
export type AgentPosterIn = (
  tx: Tx,
  input: PostAgentMessageInput,
) => Promise<{ messageId: string; created: boolean; cardVersion?: number }>;
export type ThreadContextProvider = (
  ctx: TenantCtx,
  conversationId: string,
  threadRootId: string,
  limit: number,
) => Promise<ThreadContext>;
/**
 * The running turn a typing ping names (07.23 D-09, R7): its delivery event id and the person whose message started
 * it, so a client can offer Stop and drop the typer on `agent.turn_stopped`. Ids only.
 */
export interface AgentTypingTurn {
  eventId: string;
  requesterUserId: string;
}
export type AgentTyping = (
  ctx: TenantCtx,
  agentId: string,
  conversationId: string,
  threadRootId: string | null,
  turn?: AgentTypingTurn,
) => Promise<void>;

export interface ChatAgentBridge {
  onAgentMention(handler: MentionHandler): void;
  emitAgentMention(tx: Tx, mention: AgentMention, after: AfterCommit): Promise<void>;
  providePostAgentMessage(fn: AgentPoster): void;
  postAgentMessage: AgentPoster;
  providePostAgentMessageIn(fn: AgentPosterIn): void;
  postAgentMessageIn: AgentPosterIn;
  provideThreadContext(fn: ThreadContextProvider): void;
  getThreadContext: ThreadContextProvider;
  provideAgentTyping(fn: AgentTyping): void;
  agentTyping: AgentTyping;
  onCardAction(handler: CardActionHandler): void;
  emitCardAction(tx: Tx, action: CardAction, after: AfterCommit): Promise<void>;
  /** A readable agent message received a negative reaction from a person. No new turn is emitted. */
  onNegativeAgentReaction(handler: (tx: Tx, messageId: string, agentId: string) => Promise<void>): void;
  observeNegativeAgentReaction(tx: Tx, messageId: string, agentId: string): Promise<void>;
  registerLinkedCards(provider: LinkedCards): void;
  /** The registered provider, or null (then no card is linked and nothing is decided through it). */
  linkedCards(): LinkedCards | null;
  registerSignInCards(provider: SignInCards): void;
  /** The browser module's sign-in cards, or null (no sign-in link is shown, "Not now" is refused). */
  signInCards(): SignInCards | null;
  registerTaskCards(provider: TaskCards): void;
  /** Agent-channel's task cards, or null (no task link is shown, nobody is offered Stop). */
  taskCards(): TaskCards | null;
  /** 07.41-05: registered once by agent-channel; a second registration throws (no silent override). */
  registerConnectCards(provider: ConnectCards): void;
  /** Agent-channel's `connect` cards, or null (a sign-in's callback lands in Settings as before). */
  connectCards(): ConnectCards | null;
  registerCompactCommand(handler: CompactCommandHandler): void;
  /** Agent-channel's typed `/compact`, or null (then `/compact` is ordinary text everywhere). */
  compactCommand(): CompactCommandHandler | null;
  registerHrCards(provider: HrCards): void;
  /** The HR module's pay-run step cards, or null (no `hr` link is shown, nobody may mark a row from a card). */
  hrCards(): HrCards | null;
  registerQuestionCards(provider: QuestionCards): void;
  /** Agent-channel's question cards, or null (no question view is shown, nobody may answer). */
  questionCards(): QuestionCards | null;
  /**
   * Phase 07.26 (D-34): the per-viewer view provider of one platform card kind (`profile`, `connector_offer`,
   * `connector_setup`). Throws on a kind outside `CARD_VIEW_FIELDS` or a kind already registered (no silent override).
   */
  registerCardView(kind: CardViewKind, provider: CardViewProvider): void;
  /** The registered card view providers (empty = no card carries a view; every snapshot keeps its old shape). */
  cardViews(): ReadonlyMap<CardViewKind, CardViewProvider>;
}

export function createChatAgentBridge(): ChatAgentBridge {
  const handlers: MentionHandler[] = [];
  const cardHandlers: CardActionHandler[] = [];
  let poster: AgentPoster | undefined;
  let posterIn: AgentPosterIn | undefined;
  let linked: LinkedCards | null = null;
  let negativeReaction: ((tx: Tx, messageId: string, agentId: string) => Promise<void>) | undefined;
  let signIns: SignInCards | null = null;
  let tasks: TaskCards | null = null;
  let connects: ConnectCards | null = null;
  let compact: CompactCommandHandler | null = null;
  let hrSteps: HrCards | null = null;
  let questions: QuestionCards | null = null;
  const views = new Map<CardViewKind, CardViewProvider>();
  let context: ThreadContextProvider | undefined;
  let typing: AgentTyping | undefined;
  return {
    onAgentMention(h) {
      handlers.push(h);
    },
    async emitAgentMention(tx, mention, after) {
      for (const h of handlers) await h(tx, mention, after);
    },
    providePostAgentMessage(fn) {
      poster = fn;
    },
    postAgentMessage(ctx, input) {
      if (!poster) throw new Error("chat module has not provided postAgentMessage");
      return poster(ctx, input);
    },
    providePostAgentMessageIn(fn) {
      posterIn = fn;
    },
    postAgentMessageIn(tx, input) {
      if (!posterIn) throw new Error("chat module has not provided postAgentMessageIn");
      return posterIn(tx, input);
    },
    provideThreadContext(fn) {
      context = fn;
    },
    getThreadContext(ctx, conversationId, threadRootId, limit) {
      if (!context) throw new Error("chat module has not provided getThreadContext");
      return context(ctx, conversationId, threadRootId, limit);
    },
    provideAgentTyping(fn) {
      typing = fn;
    },
    async agentTyping(ctx, agentId, conversationId, threadRootId, turn) {
      if (typing) await typing(ctx, agentId, conversationId, threadRootId, turn);
    },
    onCardAction(h) {
      cardHandlers.push(h);
    },
    async emitCardAction(tx, action, after) {
      for (const h of cardHandlers) await h(tx, action, after);
    },
    onNegativeAgentReaction(handler) {
      negativeReaction = handler;
    },
    async observeNegativeAgentReaction(tx, messageId, agentId) {
      await negativeReaction?.(tx, messageId, agentId);
    },
    registerLinkedCards(provider) {
      linked = provider;
    },
    linkedCards: () => linked,
    registerSignInCards(provider) {
      signIns = provider;
    },
    signInCards: () => signIns,
    registerTaskCards(provider) {
      tasks = provider;
    },
    taskCards: () => tasks,
    registerConnectCards(provider) {
      if (connects) throw new Error("connect cards already registered");
      connects = provider;
    },
    connectCards: () => connects,
    registerCompactCommand(handler) {
      compact = handler;
    },
    compactCommand: () => compact,
    registerHrCards(provider) {
      hrSteps = provider;
    },
    hrCards: () => hrSteps,
    registerQuestionCards(provider) {
      questions = provider;
    },
    questionCards: () => questions,
    registerCardView(kind, provider) {
      if (!isCardViewKind(kind)) throw new Error(`unknown card view kind: ${String(kind)}`);
      if (views.has(kind)) throw new Error(`card view already registered for kind ${kind}`);
      views.set(kind, provider);
    },
    cardViews: () => views,
  };
}
