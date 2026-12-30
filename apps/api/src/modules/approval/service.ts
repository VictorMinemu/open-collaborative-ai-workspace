import {
  AGENT_CARD_TITLE_MAX,
  AgentCardApprovalLink,
  AgentCardInput,
  AgentCardKind,
  type AgentChannelApprovalAnswer,
  type AgentChannelApprovalAnswerResponse,
  APP_SHARE_KIND,
  APPROVAL_ANSWER_SENTENCES,
  APPROVAL_SHOW_TEXT,
  type ApprovalAnswerRefusal,
  type ApprovalDetail,
  ApprovalHeadline,
  type ApprovalList,
  type ApprovalListQuery,
  type ApprovalRequestStatus,
  type ApprovalRequestUpdatedEvent,
  type ApprovalScope,
  type ApprovalSummary,
  type ChatConsentRefusal,
  canonicalJson,
  DELEGATE_KIND,
  EventTypes,
  SETTINGS_CHANGE_KIND,
  type ShadowReason,
  START_ANSWER_SENTENCES,
  START_CHECK_REASONS,
  TOOL_CALL_KIND,
  WHATSAPP_SEND_KIND,
} from "@ocw/contracts";
import { approvalRequests, messageCards, messages, type Tx, tenantOf, withSavepoint } from "@ocw/db";
import { and, asc, desc, eq, inArray, isNull, lt, ne, type SQL, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { CardAction, LinkedCardInfo, LinkedCards } from "../../lib/chat-agent-bridge";
import { conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import { closeApprovalNotices, openApprovalNotice } from "../../lib/notices";
import {
  announceCardMessage,
  authorOf,
  convTopic,
  type Directory,
  loadDirectory,
  mirrorCardClosed,
  mirrorCardDecision,
  mirrorCardSettled,
  mirrorCardUsed,
} from "../chat";
import {
  answersOnly,
  type ConsentProof,
  consentScope,
  consentUsed,
  destinationsAllowed,
  exactlyShown,
  exchangeOf,
  proveConsent,
  readOnlySession,
  reportConsent,
  scopeDigest,
  textShown,
  valuesSaid,
} from "./chat-consent";
import { withoutPaths } from "./consent-targets";
import { actionHash, type HashAtom } from "./hash";
import { approvalParent, parentCard } from "./lineage";
import {
  type ApplyResult,
  type ApprovalKind,
  type ApprovalRegistry,
  type ApprovalRow,
  createApprovalRegistry,
} from "./registry";
import {
  checkDigest,
  earlierStartAnswer,
  type JudgedAction,
  type PreparedStartCheck,
  pickOf,
  type StartChecked,
  startCheckInput,
} from "./start-check";

/**
 * The approve-and-apply primitive (MEM-06, D-05, D-08, ADR-0023). A request names one action of a registered kind by
 * the hash of its stored tuple; a person the kind allows decides it once, in one transaction that recomputes the hash,
 * and the server either applies the action there (`server_apply`) or leaves a one-use grant (`grant`, 07.5). Every
 * step is audited with ids, kind and outcome only, and announced ids-only on `user:` streams.
 */

export interface RequestApprovalInput {
  beforeHash?: (tx: Tx, row: ApprovalRow) => Promise<void>;
  kind: string;
  resourceId: string;
  requestedByAgentId: string | null;
  requestedForUserId: string | null;
  eventId: string | null;
  shadowReason?: ShadowReason;
  /**
   * 07.8-14 (D-12 U-5, R8): this request expires sooner than its kind's TTL (a browser action waits only as long as its
   * page is held, 15 minutes). It can only shorten the kind's TTL, never extend it.
   */
  ttlMs?: number;
  /**
   * Where to mirror the request as a platform-owned card: the agent that asked, posting in its conversation in reply
   * to the human's message (the kind must have a `card` hook). The post goes through chat's agent checks.
   */
  card?: {
    agentId: string;
    conversationId: string;
    /**
     * The human message the card answers, passed to chat only when set (its author is then held to the
     * confused-deputy read check). 07.19 (D-34): a platform post nobody asked for in the conversation (the HR month
     * card a job posts to the managers) replies to nothing, so the card is the one message.
     */
    inReplyToMessageId?: string;
    threadRootMessageId: string | null;
  };
  /**
   * ADR-0150: the caller's own rows that point at the request. Runs once the card is posted and before the person's
   * message may decide it, because applying some kinds reads those rows.
   */
  linked?: (tx: Tx, request: { id: string; cardMessageId: string | null }) => Promise<void>;
  /** ADR-0150: the Work Zone session a change is about. */
  consentSession?: ConsentSession;
  /** ADR-0150: permission the caller already proved for this exact action (`tool.call`). */
  consent?: ProvedConsent;
}

/**
 * The one session its turn may have read (null: a new one), and whether the person must have written or read the text:
 * it runs there without anyone's approval, or it was written in a turn that read outside content.
 */
export interface ConsentSession {
  id: string | null;
  unattended: boolean;
}

/** ADR-0150: a proved message and the digest of the action it approves. */
export interface ProvedConsent {
  proof: ConsentProof;
  digest: string;
}

export interface DecideInput {
  /** ADR-0150: the person's message that decides it, instead of their tap. */
  consent?: { messageId: string; scope: "once" | "ongoing" | "answer"; digest: string };
  id: string;
  deciderUserId: string;
  outcome: "approved" | "denied";
  actionHash: string;
  note?: string | undefined;
  scope?: ApprovalScope | undefined;
  /**
   * Set by the chat card route: the caller already reads the request's card, so a non-decider gets 403 `not_approver`
   * instead of the 404 that hides a request from everyone else.
   */
  shownOnCard?: boolean;
}

export type ConsumeGrantResult =
  | { ok: true }
  | {
      ok: false;
      code:
        | "approval_not_found"
        | "not_approved"
        | "already_used"
        | "approval_expired"
        | "approval_action_changed";
    };

/**
 * 07.24 (D-02, D-03): a pending request the viewer may decide, for the viewer-wide approvals inbox. `decision` says
 * whether the request can be decided in place (`inline`: the kind's own card decides it there) or only on its review
 * (`open`). `cardMessageId` (the card that mirrors it, if any) stays inside the API: the inbox turns it into a pointer
 * only for a viewer who reads that conversation (D-36), and never serializes it.
 */
export interface PendingApproval {
  summary: ApprovalSummary;
  decision: "inline" | "open";
  cardMessageId: string | null;
}

export interface ApprovalService {
  register(kind: ApprovalKind): void;
  request(
    tx: Tx,
    input: RequestApprovalInput,
  ): Promise<{ id: string; actionHash: string; cardMessageId: string | null; consented: boolean }>;
  /**
   * ADR-0150: an identical request already waits and the person's message now allows it, so that one is decided. True
   * when it was. Does nothing without a claim.
   */
  consentPending(tx: Tx, id: string, session?: ConsentSession): Promise<boolean>;
  /** ADR-0150: the same for permission the caller already proved. */
  decideConsented(tx: Tx, id: string, consent: ProvedConsent): Promise<boolean>;
  /**
   * ADR-0150 (`ocw_approval_answer`): the person's current message answers a card that was already waiting in this
   * chat. In a transaction opened as that person, after the call was claimed.
   */
  answerWaiting(
    tx: Tx,
    input: AgentChannelApprovalAnswer,
    checked?: StartChecked | null,
  ): Promise<AgentChannelApprovalAnswerResponse>;
  /**
   * ADR-0181: what the model must read before the call under this claim is served, for an action of `kind` with these
   * hash atoms. Null when nothing is judged: no claim, no proof, no outside content, or it was read in this very turn.
   */
  prepareStart(
    tx: Tx,
    p: { agentId: string; kind: string; atoms: readonly HashAtom[]; action: JudgedAction },
  ): Promise<PreparedStartCheck | null>;
  /** ADR-0181: the same for a yes in words to the card that waits. */
  prepareAnswer(tx: Tx, input: AgentChannelApprovalAnswer): Promise<PreparedStartCheck | null>;
  decide(tx: Tx, input: DecideInput): Promise<ApprovalSummary>;
  consumeGrant(tx: Tx, input: { id: string; kind: string; actionHash: string }): Promise<ConsumeGrantResult>;
  /**
   * 07.6-12 (R5): the person a pending request was made for did the action themselves, with their own changes, through
   * the kind's own route (an edited automation saved in the editor), so nobody decides it. Locks the request: 400
   * `approval_not_found` unless it is a request of `kind` made for `userId` (it never reveals someone else's), 409
   * `approval_already_decided` / `approval_expired` otherwise. Then locks the decision's streams in the decision's
   * order, runs `act` (the caller's own action: a refusal throws and rolls everything back), and closes the request as
   * `applied`, decided by that person: audited (`approval.decided` with `selfApproved` and `edited`, then
   * `approval.applied`), mirrored on its card as approved (the bot hears it) and announced, like an approved decision.
   * The kind's `apply` never runs: the person's own action replaced it.
   */
  applyOwn<T>(
    tx: Tx,
    input: { id: string; kind: string; userId: string; edited?: boolean },
    act: (row: ApprovalRow) => Promise<T>,
  ): Promise<T>;
  /**
   * ADR-0154: ends an approved request whose `apply` answered `waiting`, in its requester's tenant: `applied`, or `failed`
   * with a code. Audited, mirrored on its card, announced, and told to the bot (`toldAs`: the code it hears on success).
   * Once: false when the request is not waiting any more.
   */
  settleWaiting(
    tx: Tx,
    input: { id: string; result: { ok: true; toldAs: string } | { ok: false; code: string } },
  ): Promise<boolean>;
  /** Locks a waiting request and the streams its end appends to, before the caller's own writes (the decision's order). */
  lockWaiting(tx: Tx, id: string): Promise<boolean>;
  get(tx: Tx, id: string, viewerUserId: string): Promise<ApprovalDetail>;
  isWaitingFor(tx: Tx, id: string, userId: string): Promise<boolean>;
  /** An owner-only link to a live request. Full review and decision recheck their own projections. */
  hasPendingLink(tx: Tx, id: string, proposer: string | null): Promise<boolean>;
  /**
   * The "gone" path (WINDOWS 144): closes the pending requests among `which` whose kind says their action can never be
   * applied again (`ApprovalKind.gone`) as `failed` with the kind's code, with no decider. Each closure is audited
   * (`approval.closed`, ids and the code), announced ids-only like a decision, and mirrored on its card (status
   * `failed`, live). Called inside the transaction that made the action vanish (a unit or bot deletion, a forget);
   * a request whose kind has no `gone` hook, that is no longer pending, or that is not gone is left as it is.
   */
  closeGone(tx: Tx, which: { ids: readonly string[] } | { requestedByAgentId: string }): Promise<string[]>;
  list(tx: Tx, viewerUserId: string, q: ApprovalListQuery): Promise<ApprovalList>;
  /**
   * 07.24 (D-02): the pending, unexpired requests of every registered kind the viewer may decide now (each kind's live
   * `canDecide`, the same rule as `list` and `decide`; never the requester or a past decider), expiring soonest first,
   * at most `limit` of them with their summary and decision mode; `total` counts every one of them. At most
   * `TOTAL_SCAN_LIMIT` rows are read (past that, `total` is a lower bound). Read-only.
   */
  pendingForViewer(
    tx: Tx,
    viewerUserId: string,
    opts: { limit: number },
  ): Promise<{ items: PendingApproval[]; total: number }>;
  /** 07.24 (D-01): how many requests `pendingForViewer` would count (the badge), without composing any of them. */
  pendingCountForViewer(tx: Tx, viewerUserId: string): Promise<number>;
  /** The provider chat's card routes use through the bridge (registered by `createApprovalModule`). */
  linkedCards: LinkedCards;
}

/** The turn itself read outside content, or nothing tells that it only started with the mark (ADR-0181). */
const readHere = (proof: ConsentProof) => proof.outside === "turn" && !proof.inherited;

const NOT_FOUND = "Approval not found";
const PAGE = 50;
const BATCH = 100;
/** How many rows one decider page may scan before it answers with what it found and a cursor. */
const SCAN_LIMIT = 500;
/** A placeholder that satisfies the column check until the real hash is computed from the inserted row. */
const PENDING_HASH = "0".repeat(64);

/** The database's own guard against one message approving the same action twice. */
function isConsentReplay(err: unknown): boolean {
  const cause = (err as { cause?: unknown }).cause ?? err;
  const pg = cause as { code?: string; constraint?: string };
  return pg.code === "23505" && pg.constraint === "approval_requests_consent_uq";
}

const notFoundError = () => notFound(NOT_FOUND, "approval_not_found");

type Locked = ApprovalRow & { expired: boolean };

/** Every column plus whether the request is past its expiry by the database clock. */
const withExpiry = {
  row: approvalRequests,
  expired: sql<boolean>`${approvalRequests.expiresAt} <= clock_timestamp()`.as("expired"),
};

/** A request's TTL: the kind's, or a positive one the caller asked for (never longer than the kind allows). */
function ttlOf(kind: Pick<ApprovalKind, "ttlMs" | "maxTtlMs">, requested: number | undefined): number {
  return requested !== undefined && Number.isSafeInteger(requested) && requested > 0
    ? Math.min(kind.maxTtlMs ?? kind.ttlMs, requested)
    : kind.ttlMs;
}

function iso(v: string): string {
  return new Date(v).toISOString();
}

/** `expired` is derived: a pending request past its expiry reads as expired; nothing ever stores it. */
function shownStatus(row: Locked): ApprovalRequestStatus {
  return row.status === "pending" && row.expired ? "expired" : row.status;
}

/** The card status that mirrors a decided request. */
const CARD_STATUS = {
  applied: "succeeded",
  approved: "succeeded",
  failed: "failed",
  denied: "cancelled",
} as const;

const MAX_WARNINGS = 3;

/** The kind-composed fields of a card's approval link (`ApprovalKind.link`), validated against the contract. */
/**
 * A mirror card: an agent's postable kinds, or a platform-only kind a request may be mirrored as (07.19: `hr`, the HR
 * month card; 07.26 D-06: `profile`, the `memory.profile` card; 07.27 D-11: `skill_draft`, the `skill.save` card),
 * which no agent can post (`AgentCardInput` excludes them).
 */
const MirrorCard = AgentCardInput.extend({
  kind: AgentCardKind.extract([
    "approval",
    "work_zone",
    "automation",
    "hr",
    "profile",
    "skill_draft",
    "work_project",
    "work_project_update",
  ]),
});

const LinkExtras = AgentCardApprovalLink.pick({
  privateReview: true,
  display: true,
  useBy: true,
  waitingFor: true,
  actionFields: true,
  account: true,
  deviceId: true,
  resultRoute: true,
  blocked: true,
  browser: true,
  edited: true,
});

/** The pending `total` of a kinds-filtered inbox is capped here (nav badges and tab counts show "99+"). */
const TOTAL_CAP = 100;
/** How many pending rows one total may scan (a lower bound past it, like a short page with a cursor). */
const TOTAL_SCAN_LIMIT = 1000;

/**
 * 07.24 (D-03): the kinds whose in-chat card decides with a yes or a no, so the inbox may decide them in place too.
 * Every other kind (HR's, any later one) needs its own screen: the inbox only opens it.
 */
const INLINE_KINDS: ReadonlySet<string> = new Set([
  "memory.write",
  "tool.call",
  "work_zone.start",
  "work_project.create",
  "work_project.update",
  "automation.create",
  // 07.42-13 (ADR-0117 §4): only while its fields show the whole call.
  "work_connector.call",
]);

/**
 * ADR-0150: the server-applied kinds a person's message may approve. `tool.call` proves its own claim
 * (`tool-approval/chat-permission.ts`). Every other kind keeps its card: HR, publishing, connector proposals,
 * delegated changes and Work Zone calls have other reviewers or their own limits.
 */
const CONSENT_KINDS: ReadonlySet<string> = new Set([
  "work_zone.start",
  "work_zone.change",
  "work_project.create",
  "work_project.update",
  "automation.create",
  "automation.change",
  "skill.save",
  "memory.write",
  "memory.profile",
  // ADR-0161: the person's own settings, Human resources and the company's defaults.
  SETTINGS_CHANGE_KIND,
  // ADR-0173: one of their own mini apps, with somebody they named.
  APP_SHARE_KIND,
  // ADR-0202: one WhatsApp, on the model's reading of the person's current message, once (`judgedAlways`).
  WHATSAPP_SEND_KIND,
]);

/** ADR-0189: cards a yes typed under them may answer (`answerable` decides). */
const ANSWERED_KINDS: readonly string[] = [TOOL_CALL_KIND, ...CONSENT_KINDS];

/** Their text is read again in later turns, or runs on its own. */
const STORED_TEXT_KINDS: ReadonlySet<string> = new Set([
  "automation.create",
  "automation.change",
  "skill.save",
  "memory.write",
  "memory.profile",
]);

export function createApprovalService(
  core: Pick<Core, "audit" | "realtime" | "chatAgent" | "notices"> &
    Partial<Pick<Core, "jobs" | "personRequests">>,
): ApprovalService {
  const registry: ApprovalRegistry = createApprovalRegistry();

  async function lockRow(tx: Tx, id: string): Promise<Locked | null> {
    const hint = await readRow(tx, id);
    if (!hint) return null;
    await registry.get(hint.kind)?.lockSources?.(tx, hint);
    await tx
      .select({ id: approvalRequests.id })
      .from(approvalRequests)
      .where(eq(approvalRequests.id, id))
      .for("update");
    return readRow(tx, id);
  }

  async function readRow(tx: Tx, id: string): Promise<Locked | null> {
    const [r] = await tx
      .select(withExpiry)
      .from(approvalRequests)
      .where(eq(approvalRequests.id, id))
      .limit(1);
    return r ? { ...r.row, expired: r.expired } : null;
  }

  function summaryOf(row: Locked, dir: Directory, canDecide: boolean): ApprovalSummary {
    const status = shownStatus(row);
    const requester = row.requestedByAgentId
      ? authorOf(dir, "agent", row.requestedByAgentId)
      : authorOf(dir, row.requestedForUserId ? "user" : "system", row.requestedForUserId);
    return {
      id: row.id,
      kind: row.kind,
      mode: row.mode,
      status,
      actionHash: row.actionHash,
      requestedBy: {
        agentId: row.requestedByAgentId,
        userId: row.requestedForUserId,
        displayName: requester.displayName,
      },
      createdAt: iso(row.createdAt),
      expiresAt: iso(row.expiresAt),
      decidedAt: row.decidedAt ? iso(row.decidedAt) : null,
      decidedBy: row.decidedBy
        ? { id: row.decidedBy, displayName: authorOf(dir, "user", row.decidedBy).displayName }
        : null,
      decisionNote: row.decisionNote,
      resultCode: row.resultCode,
      ...(row.shadowReason
        ? { shadow: { wouldApprove: row.shadowReason === "eligible", reason: row.shadowReason } }
        : {}),
      ...(row.undoneAt
        ? { feedback: "undone" as const }
        : row.reportedEditedAt
          ? { feedback: "edited" as const }
          : {}),
      viewerCan: canDecide && status === "pending" ? ["decide"] : [],
    };
  }

  /** The kind's inbox line for this viewer, parsed; null for a kind without one, or a bad one. */
  async function headlineOf(
    tx: Tx,
    kind: ApprovalKind,
    row: ApprovalRow,
    viewerUserId: string,
  ): Promise<ApprovalHeadline | null> {
    if (!kind.headline) return null;
    const parsed = ApprovalHeadline.safeParse(await kind.headline(tx, row, viewerUserId));
    return parsed.success ? parsed.data : null;
  }

  /** The detail's summary with the kind's inbox line (a kind without one, or a bad one, leaves the summary as it is). */
  async function withHeadline(
    tx: Tx,
    kind: ApprovalKind,
    row: ApprovalRow,
    summary: ApprovalSummary,
    viewerUserId: string,
  ): Promise<ApprovalSummary> {
    const headline = await headlineOf(tx, kind, row, viewerUserId);
    const quorum = await kind.quorum?.(tx, row, viewerUserId, summary.status);
    if (quorum) {
      const { shadow: _shadow, feedback: _feedback, ...safe } = summary;
      return {
        ...safe,
        quorum,
        headline,
        requestedBy: { agentId: null, userId: null, displayName: "Action request" },
        decidedBy: null,
        decisionNote: null,
        viewerCan: quorum.canDecide ? ["decide"] : [],
      };
    }
    if (row.kind === "tool.call" && (await kind.reviewAccess?.(tx, row, viewerUserId))) {
      const { shadow: _shadow, feedback: _feedback, ...safe } = summary;
      return {
        ...safe,
        headline,
        requestedBy: { agentId: null, userId: null, displayName: "Action request" },
        decidedBy: null,
        decisionNote: null,
      };
    }
    const parent =
      row.eventId && row.requestedForUserId === viewerUserId ? await approvalParent(tx, row.eventId) : null;
    const scopes =
      summary.status === "pending" && summary.viewerCan.includes("decide") && kind.reusableScopes
        ? await kind.reusableScopes(tx, row, viewerUserId)
        : [];
    return {
      ...summary,
      ...(headline ? { headline } : {}),
      ...(parent ? { subagent: { id: parent.id, name: parent.name } } : {}),
      ...(scopes.length ? { reusableScopes: scopes } : {}),
    };
  }

  /**
   * A card's approval link (viewer only on a REST read): the 07.2 fields, and for a kind with a `link` hook (07.5, UI-SPEC R6, R7,
   * R9) its kind, expiry and use time plus the kind's fields, parsed. An invalid result adds nothing of the kind's and
   * reads as `review_only` (I-1, fail closed): the card then never approves and never shows a decision note.
   */
  async function linkOf(tx: Tx, row: Locked, viewerId: string | null = null): Promise<LinkedCardInfo> {
    const base: LinkedCardInfo = {
      id: row.id,
      actionHash: row.actionHash,
      status: shownStatus(row),
      requestedForUserId: row.requestedForUserId,
      warnings: row.cardWarnings,
      resultCode: row.resultCode,
      ...(row.consentMessageId && row.consentScope && row.status !== "denied"
        ? { consent: { messageId: row.consentMessageId, scope: row.consentScope } }
        : {}),
    };
    const kind = registry.get(row.kind);
    if (!kind?.link) return base;
    const extras = LinkExtras.safeParse(await kind.link(tx, row, viewerId));
    // Realtime and cell reads have no viewer. Enforce the same privacy boundary even if a hook misbehaves.
    if (extras.success && extras.data.account) {
      if (!viewerId) delete extras.data.account;
      else if (viewerId !== row.requestedForUserId || extras.data.display !== "exact")
        extras.data.account = { other: true };
    }
    return {
      ...base,
      kind: row.kind,
      expiresAt: iso(row.expiresAt),
      usedAt: row.consumedAt ? iso(row.consumedAt) : null,
      ...(extras.success ? extras.data : { display: "review_only" as const }),
    };
  }

  /**
   * The deciders' and the requester's `user:` streams (plus extra ids), ids and status only, never `org:`.
   *
   * Stream lock order (07.5-16): every append locks its stream's row until commit, so two transactions that touch the
   * same streams in different orders deadlock. The order kept here is the one a message post already follows: the
   * conversation's stream first, then `user:` streams in ascending id order, then the cell's stream. So the `user:`
   * streams go in ascending id order (never the audience's order, which puts the requester first), and every caller
   * announces after the card's conversation event and before the bot's card action.
   */
  async function announce(tx: Tx, kind: ApprovalKind, row: ApprovalRow, extra: Array<string | null>) {
    const ev: ApprovalRequestUpdatedEvent = { id: row.id, status: row.status };
    const quiet = await kind.quiet?.(tx, row);
    for (const userId of await announcedTo(tx, kind, row, extra)) {
      await core.realtime.appendEvent(tx, `user:${userId}`, EventTypes.approvalRequestUpdated, ev);
      // The requester hears the status too. Only a live decider gets a waiting alert.
      if (row.status === "pending" && core.notices && !quiet && (await kind.canDecide(tx, userId, row))) {
        await openApprovalNotice(tx, core, {
          userId,
          approvalId: row.id,
          link: { kind: "approval", approvalId: row.id },
        });
      }
    }
    if (row.status !== "pending") await closeApprovalNotices(tx, core, "approval", row.id);
    else if (core.notices)
      await core.jobs?.sendInTx(
        tx,
        "approval.expire",
        { organizationId: row.organizationId, approvalId: row.id },
        { startAfter: new Date(row.expiresAt) },
      );
  }

  /**
   * Locks, in the order a message post takes them, the streams a `server_apply` decision appends to before its `apply`
   * runs: the card's conversation, then the `user:` streams of the kind's `applyTopics` and of `announce`, ascending.
   * Other topics `apply` names (e.g. `org:`) are left to the append itself.
   */
  async function lockDecisionStreams(
    tx: Tx,
    kind: ApprovalKind,
    row: ApprovalRow,
    deciderUserId: string,
    cardConversationId?: string,
  ) {
    const users = new Set((await announcedTo(tx, kind, row, [deciderUserId])).map((id) => `user:${id}`));
    // 07.19-14: a kind whose `apply` updates a card of its own (the HR step cards, which mirror no request) names that
    // card's conversation too; conversations are locked before every `user:` stream, ascending.
    const convs = new Set<string>(cardConversationId ? [convTopic(cardConversationId)] : []);
    for (const topic of (await kind.applyTopics?.(tx, row)) ?? []) {
      if (topic.startsWith("user:")) users.add(topic);
      else if (topic.startsWith("conv:")) convs.add(topic);
    }
    const conv = row.cardMessageId
      ? (
          await tx
            .select({ conversationId: messages.conversationId })
            .from(messages)
            .where(eq(messages.id, row.cardMessageId))
            .limit(1)
        )[0]?.conversationId
      : undefined;
    if (conv) convs.add(convTopic(conv));
    await core.realtime.lockStreams(tx, [...[...convs].sort(), ...[...users].sort()]);
  }

  /** Who `announce` tells, in ascending id order (the stream lock order). */
  async function announcedTo(tx: Tx, kind: ApprovalKind, row: ApprovalRow, extra: Array<string | null>) {
    const to = new Set<string>(await kind.audience(tx, row));
    for (const id of [row.requestedForUserId, ...extra]) if (id) to.add(id);
    return [...to].sort();
  }

  async function recompute(tx: Tx, kind: ApprovalKind, row: ApprovalRow): Promise<string> {
    return actionHash(row.kind, await kind.hashInput(tx, row));
  }

  /** Audit ids, kind and mode only; actor is the deciding human (the transaction's user) unless named. */
  const auditIds = (row: ApprovalRow) => ({ approvalId: row.id, kind: row.kind, mode: row.mode });

  /**
   * Who may see a request: whoever may decide it now, the human it was requested for, and whoever decided it. Anyone
   * else gets 404, so the existence of a request never leaks (a personal-scope kind decides only its owner).
   */
  async function visibility(tx: Tx, kind: ApprovalKind, row: ApprovalRow, viewer: string) {
    const canDecide = await kind.canDecide(tx, viewer, row);
    const review = await kind.reviewAccess?.(tx, row, viewer);
    const visible = review
      ? review.visible
      : canDecide || row.requestedForUserId === viewer || row.decidedBy === viewer;
    return { canDecide, visible, review };
  }

  /** The requests mirrored by these card messages (RLS: this organization only). */
  async function byCard(tx: Tx, messageIds: readonly string[]): Promise<Locked[]> {
    if (messageIds.length === 0) return [];
    const rows = await tx
      .select(withExpiry)
      .from(approvalRequests)
      .where(inArray(approvalRequests.cardMessageId, [...messageIds]));
    return rows.map((r) => ({ ...r.row, expired: r.expired }));
  }

  const linkedCards: LinkedCards = {
    async canReview(tx, ids, viewer) {
      const visible = new Set<string>();
      for (const row of await byCard(tx, ids)) {
        const kind = registry.get(row.kind);
        if (row.cardMessageId && (await kind?.reviewAccess?.(tx, row, viewer))?.visible)
          visible.add(row.cardMessageId);
      }
      return visible;
    },
    async linkOf(tx, messageIds, viewerId) {
      const out = new Map<string, LinkedCardInfo>();
      for (const row of await byCard(tx, messageIds)) {
        if (row.cardMessageId) out.set(row.cardMessageId, await linkOf(tx, row, viewerId));
      }
      return out;
    },
    async canDecide(tx, messageIds, userId) {
      const out = new Set<string>();
      for (const row of await byCard(tx, messageIds)) {
        const kind = registry.get(row.kind);
        if (row.cardMessageId && kind && (await kind.canDecide(tx, userId, row))) out.add(row.cardMessageId);
      }
      return out;
    },
    async decide(tx, input) {
      const [row] = await byCard(tx, [input.messageId]);
      if (!row) throw notFound("Card not found", "card_not_found");
      return service.decide(tx, {
        id: row.id,
        deciderUserId: input.deciderUserId,
        outcome: input.outcome,
        actionHash: input.actionHash,
        note: input.note,
        scope: input.scope,
        shownOnCard: true,
      });
    },
  };

  /**
   * Posts the platform-owned mirror of a new request where it was born: the kind composes title, fields, summary and
   * its Open action; the service forces kind `approval`, status `pending` and its own Approve action (no approver
   * list: the kind decides), stores the kind's warnings and links the card to the request. 07.5: a kind may turn the
   * in-card decision off (`inlineDecision: false`, only the Open action; deciding stays `canDecide` behind the review
   * and the card route), name the Approve, Deny and Open buttons (`labels`) and post a `work_zone` card (`cardKind`).
   */
  async function postMirror(
    tx: Tx,
    kind: ApprovalKind,
    row: ApprovalRow,
    target: NonNullable<RequestApprovalInput["card"]>,
    receipt = false,
  ): Promise<string> {
    if (!kind.card) throw new Error(`approval kind "${kind.kind}" has no card`);
    const composed = await kind.card(tx, row);
    const parent = await parentCard(tx, row, target.conversationId);
    const destination = parent
      ? { ...target, inReplyToMessageId: parent.turn.messageId, threadRootMessageId: parent.threadId }
      : target;
    const warnings = (composed.warnings ?? []).slice(0, MAX_WARNINGS).map((w) => w.slice(0, 200));
    const labels = composed.labels ?? {};
    const card = MirrorCard.parse({
      ...composed.card,
      ...(parent && !(await kind.link?.(tx, row))?.privateReview
        ? { title: `${parent.name} · ${composed.card.title}`.slice(0, AGENT_CARD_TITLE_MAX) }
        : {}),
      kind: composed.cardKind ?? "approval",
      status: "pending",
      actions: [
        ...(composed.inlineDecision === false
          ? []
          : [{ kind: "approve", label: labels.approve ?? "Approve", denyLabel: labels.deny ?? "Deny" }]),
        ...composed.card.actions
          .filter((a) => a.kind === "open")
          .map((a) => (labels.open ? { ...a, label: labels.open } : a)),
      ],
    });
    const posted = await core.chatAgent.postAgentMessageIn(tx, {
      agentId: target.agentId,
      conversationId: target.conversationId,
      threadRootId: destination.threadRootMessageId,
      body: card.summary,
      idempotencyKey: `approval:${row.id}`,
      ...(destination.inReplyToMessageId ? { inReplyToMessageId: destination.inReplyToMessageId } : {}),
      ...(row.requestedForUserId ? { onBehalfOfUserId: row.requestedForUserId } : {}),
      card,
      cardPlatformOwned: true,
      // ADR-0150: the person asked for it, so a receipt notifies nobody.
      ...(receipt || (await kind.quiet?.(tx, row)) ? { silent: true } : {}),
    });
    await tx
      .update(approvalRequests)
      .set({ cardMessageId: posted.messageId, cardWarnings: warnings })
      .where(eq(approvalRequests.id, row.id));
    // The card was announced before this link existed: announce it again so live readers get the approval link.
    if (posted.created) await announceCardMessage(tx, core, posted.messageId);
    return posted.messageId;
  }

  /**
   * ADR-0150: the claim of the call being served, proved for this server-applied request. Null leaves the card waiting
   * and says why.
   */
  async function consentFor(
    tx: Tx,
    row: ApprovalRow,
    session?: ConsentSession,
  ): Promise<ProvedConsent | null> {
    const scope = consentScope();
    if (!scope) return null;
    const refuse = (reason: Parameters<typeof reportConsent>[0]) => {
      reportConsent(reason);
      return null;
    };
    if (
      !CONSENT_KINDS.has(row.kind) ||
      row.eventId === null ||
      (await registry.get(row.kind)?.needsCard?.(tx, row))
    )
      return refuse({ card: "action" });
    const proved = await proveConsent(tx, scope.claim);
    if (!proved.ok) return refuse({ card: proved.reason });
    const { proof } = proved;
    const missing = await unproved(tx, row, proof, scope.args, session, scope.checked);
    if (missing) return refuse({ card: missing });
    const digest = scopeDigest(scope, row.kind, await registry.get(row.kind)?.consentKey?.(tx, row));
    if (await consentUsed(tx, proof.messageId, row.kind, digest)) return refuse({ card: "used" });
    return { proof, digest };
  }

  /** What keeps a proved message from standing for the tap on this request, asked for with `args`; null when nothing. */
  async function unproved(
    tx: Tx,
    row: ApprovalRow,
    proof: ConsentProof,
    args: unknown,
    session?: ConsentSession,
    checked?: StartChecked | null,
    /** A yes under a waiting card, whose chat the person had in front of them: no second question (ADR-0202). */
    answering = false,
  ): Promise<ChatConsentRefusal | null> {
    if (proof.turn.agentId !== row.requestedByAgentId || proof.turn.userId !== row.requestedForUserId)
      return "turn";
    const kind = registry.get(row.kind);
    // ADR-0202: only the words this turn received, once, and the model reads them in every chat.
    if (kind?.judgedAlways && (!proof.current || proof.scope !== "once")) return "message";
    if (kind?.judged && (proof.outside !== "never" || kind.judgedAlways))
      return startUnproved(tx, row, proof, await kind.judged(tx, row), checked, answering);
    const sessionId = session?.id ?? undefined;
    if (
      proof.outside === "turn" &&
      !(row.kind === "work_zone.change" && (await readOnlySession(tx, proof.turn, sessionId)))
    )
      return "outside_content";
    const stored = STORED_TEXT_KINDS.has(row.kind);
    const exact = (await registry.get(row.kind)?.consentText?.(tx, row)) ?? null;
    const text = typeof exact?.text === "string" ? { text: exact.text } : args;
    // A kind that names the values it sets has nothing else of the agent's in it (an operation's name is no address).
    const said = await registry.get(row.kind)?.said?.(tx, row);
    if (said && !(await valuesSaid(tx, proof, said))) return "values";
    const kept = await registry.get(row.kind)?.keeps?.(tx, row);
    if (kept && !(await textShown(tx, proof, { text: kept }))) return "outside_content";
    if (
      (!said || exact) &&
      !(await destinationsAllowed(tx, proof, stored ? withoutPaths(text) : text, "addresses"))
    )
      return "recipient";
    // Text that acts again later, or in a session nobody watches, must not come from what the agent read elsewhere.
    if (
      (stored || (session?.unattended && !(await readOnlySession(tx, proof.turn, sessionId, "chat")))) &&
      !(await textShown(tx, proof, text))
    )
      return "outside_content";
    if (exact?.removed !== undefined && !(await textShown(tx, proof, { text: exact.removed }, "now")))
      return "outside_content";
    if (exact?.verbatim && !(await exactlyShown(tx, proof, exact.text ?? ""))) return "outside_content";
    return null;
  }

  /**
   * ADR-0181: the model's yes counts only for the message and the action it read, exactly as both are now. Null when it
   * does; every other proof of the decision is still made after it.
   */
  async function startUnproved(
    tx: Tx,
    row: ApprovalRow,
    proof: ConsentProof,
    action: JudgedAction | null,
    checked: StartChecked | null | undefined,
    answering: boolean,
  ): Promise<ChatConsentRefusal | null> {
    if (readHere(proof)) return "outside_content";
    if (!action || checked?.messageId !== proof.messageId) return "start_unchecked";
    // ADR-0202: the answer is bound to the action without the request's own rows (given before the request existed,
    // and the same for every twin card of it); what the model read about cards is about this request's card.
    if (
      checked.actionHash !== row.actionHash &&
      checked.actionHash !== (await registry.get(row.kind)?.judgedHash?.(tx, row))
    )
      return "start_unchecked";
    const [missing] = checked.reasons;
    if (missing) return `start_${missing}`;
    const input = await startCheckInput(tx, proof, row.actionHash, action);
    if (!input) return "start_unchecked";
    // ADR-0202: on words alone, a send to a chat others share a word with needed the second question too.
    const pick =
      !answering && action.kind === "whatsapp" ? pickOf(input, action, checked.actionHash) : undefined;
    if (pick === null) return "start_chat";
    return checkDigest(input, pick?.input) === checked.inputSha256 ? null : "start_unchecked";
  }

  /** The cards of this chat that waited when the person wrote, newest first. */
  function waitingCards(tx: Tx, proof: ConsentProof, approvalId: string | null | undefined) {
    return tx
      .select({ approvalId: approvalRequests.id, title: messageCards.title })
      .from(approvalRequests)
      .innerJoin(messages, eq(messages.id, approvalRequests.cardMessageId))
      .innerJoin(messageCards, eq(messageCards.messageId, messages.id))
      .where(
        and(
          inArray(approvalRequests.kind, ANSWERED_KINDS),
          eq(approvalRequests.status, "pending"),
          sql`${approvalRequests.expiresAt} > clock_timestamp()`,
          eq(approvalRequests.requestedForUserId, proof.turn.userId),
          eq(approvalRequests.requestedByAgentId, proof.turn.agentId),
          eq(messages.conversationId, proof.turn.conversationId),
          isNull(messages.deletedAt),
          // They can only answer what was already there when they wrote.
          lt(messages.seq, proof.seq),
          approvalId ? eq(approvalRequests.id, approvalId) : undefined,
        ),
      )
      .orderBy(desc(messages.seq))
      .limit(10);
  }

  /**
   * Decides a waiting request with the person's message, exactly as their tap would, in a savepoint: a refusal or a
   * failed apply is undone and the card keeps waiting.
   */
  async function decideWith(tx: Tx, id: string, c: ProvedConsent): Promise<boolean> {
    const before = await readRow(tx, id);
    const twins = before ? await lockTwins(tx, before) : [];
    try {
      const hash = before?.actionHash ?? "";
      const done = await withSavepoint(
        tx,
        (sp) =>
          service.decide(sp, {
            id,
            deciderUserId: c.proof.turn.userId,
            outcome: "approved",
            actionHash: hash,
            consent: { messageId: c.proof.messageId, scope: c.proof.scope, digest: c.digest },
          }),
        (out) => out.status === "applied" || out.status === "approved",
      );
      if (done.status !== "applied" && done.status !== "approved") {
        reportConsent({ card: "failed" });
        return false;
      }
    } catch (err) {
      if (!(err instanceof HttpError) && !isConsentReplay(err)) throw err;
      reportConsent({ card: err instanceof HttpError ? "failed" : "used" });
      return false;
    }
    const row = await readRow(tx, id);
    const kind = row ? registry.get(row.kind) : undefined;
    const link = row && kind?.mode === "server_apply" ? await kind.link?.(tx, row) : undefined;
    // ADR-0154: their message counted as Start, and the device's owner still has to allow it.
    if (kind?.mode === "server_apply" && row?.status === "approved") reportConsent({ card: "owner" });
    else reportConsent({ applied: link?.resultRoute ?? null });
    for (const twin of twins) {
      const waiting = await readRow(tx, twin);
      if (kind && waiting?.status === "pending") await close(tx, kind, waiting, "answered_in_chat");
    }
    return true;
  }

  /** `sameAction` as text; null when the kind has none or the proposal is gone, which equals nothing. */
  async function actionOf(tx: Tx, kind: ApprovalKind, row: ApprovalRow): Promise<string | null> {
    try {
      return kind.sameAction ? canonicalJson(await kind.sameAction(tx, row)) : null;
    } catch (err) {
      if (err instanceof HttpError) return null;
      throw err;
    }
  }

  /**
   * ADR-0150: the agent asked again instead of answering its waiting card, so the same action waits twice. Once the
   * person's message approved one, the others must not run it again.
   */
  async function twinsOf(tx: Tx, row: ApprovalRow): Promise<string[]> {
    const kind = registry.get(row.kind);
    const viewer = row.requestedForUserId;
    if (kind?.mode !== "server_apply" || !viewer || !row.requestedByAgentId) return [];
    const waiting = await tx
      .select()
      .from(approvalRequests)
      .where(
        and(
          eq(approvalRequests.kind, row.kind),
          eq(approvalRequests.requestedByAgentId, row.requestedByAgentId),
          eq(approvalRequests.requestedForUserId, viewer),
          eq(approvalRequests.status, "pending"),
          ne(approvalRequests.id, row.id),
          sql`${approvalRequests.expiresAt} > now()`,
        ),
      )
      .orderBy(asc(approvalRequests.id))
      .limit(20);
    if (!waiting.length) return [];
    const mine = await actionOf(tx, kind, row);
    if (mine === null) return [];
    const same: string[] = [];
    for (const other of waiting) if ((await actionOf(tx, kind, other)) === mine) same.push(other.id);
    return same;
  }

  /** The same, with every row locked before any stream: a tap on one of them takes its locks in that order too. */
  async function lockTwins(tx: Tx, row: ApprovalRow): Promise<string[]> {
    const twins = await twinsOf(tx, row);
    if (twins.length) for (const id of [row.id, ...twins].sort()) await lockRow(tx, id);
    return twins;
  }

  /** Closes a pending request nobody decided: `failed` with a code, audited, on its card and announced. */
  async function close(tx: Tx, kind: ApprovalKind, row: ApprovalRow, code: string): Promise<boolean> {
    const [final] = await tx
      .update(approvalRequests)
      .set({ status: "failed", resultCode: code.slice(0, 64) })
      .where(and(eq(approvalRequests.id, row.id), eq(approvalRequests.status, "pending")))
      .returning();
    if (!final) return false;
    await core.audit.record(tx, {
      action: "approval.closed",
      resourceType: "approval_request",
      resourceId: final.id,
      result: "error",
      metadata: { ...auditIds(final), resultCode: final.resultCode },
    });
    if (final.cardMessageId) {
      const status = code === "answered_in_chat" ? "cancelled" : "failed";
      await mirrorCardClosed(tx, core, { messageId: final.cardMessageId, status });
    }
    await announce(tx, kind, final, []);
    return true;
  }

  const service: ApprovalService = {
    linkedCards,
    register: (kind) => registry.register(kind),

    async request(tx, input) {
      const kind = registry.get(input.kind);
      if (!kind) throw new Error(`approval kind "${input.kind}" is not registered`);
      if (input.beforeHash && (!kind.reviewDecision || !kind.reviewAccess))
        throw new Error("Bound approvals require review hooks");
      const { organizationId } = tenantOf(tx);
      const [inserted] = await tx
        .insert(approvalRequests)
        .values({
          organizationId,
          kind: kind.kind,
          mode: kind.mode,
          resourceType: kind.resourceType,
          resourceId: input.resourceId,
          actionHash: PENDING_HASH,
          requestedByAgentId: input.requestedByAgentId,
          requestedForUserId: input.requestedForUserId,
          eventId: input.eventId,
          shadowReason: input.shadowReason ?? "excluded",
          expiresAt: sql`now() + make_interval(secs => ${ttlOf(kind, input.ttlMs) / 1000})`,
        })
        .returning();
      if (!inserted) throw new Error("approval insert returned no row");
      await input.beforeHash?.(tx, inserted);
      const hash = await recompute(tx, kind, inserted);
      const [row] = await tx
        .update(approvalRequests)
        .set({ actionHash: hash })
        .where(eq(approvalRequests.id, inserted.id))
        .returning();
      if (!row) throw new Error("approval hash update returned no row");
      await core.audit.record(tx, {
        action: "approval.requested",
        resourceType: "approval_request",
        resourceId: row.id,
        ...(row.requestedByAgentId
          ? { actorKind: "agent" as const, actorId: row.requestedByAgentId, agentId: row.requestedByAgentId }
          : {}),
        metadata: { ...auditIds(row), resourceType: row.resourceType, resourceId: row.resourceId },
      });
      // Stream lock order (`announce`): the card's conversation, then the `user:` streams, taken up front because the
      // card's own post notifies people (their `user:` streams) before this request is announced.
      let consent = input.consent ?? (input.card ? await consentFor(tx, row, input.consentSession) : null);
      if (input.card && consent) {
        await lockTwins(tx, row);
        // Everything the decision will append to as well, in the same order.
        await lockDecisionStreams(tx, kind, row, consent.proof.turn.userId, input.card.conversationId);
        // ADR-0202: a message the person posted while this waited for the conversation's lock (a "wait") is theirs to
        // stop it with; only now can no newer one slip in before the decision.
        const claim = consentScope()?.claim;
        const again = kind.judgedAlways && !input.consent && claim ? await proveConsent(tx, claim) : null;
        // The same message, too: one steered into the turn meanwhile is now `current`, and it did not ask for this.
        if (again && (!again.ok || again.proof.messageId !== consent.proof.messageId)) {
          consent = null;
          reportConsent({ card: again.ok ? "message" : again.reason });
        }
      } else if (input.card) {
        await core.realtime.lockStreams(tx, [
          convTopic(input.card.conversationId),
          ...(await announcedTo(tx, kind, row, [])).map((id) => `user:${id}`),
        ]);
      }
      const cardMessageId = input.card ? await postMirror(tx, kind, row, input.card, !!consent) : null;
      await input.linked?.(tx, { id: row.id, cardMessageId });
      const consented = !!consent && (await decideWith(tx, row.id, consent));
      if (!consented) await announce(tx, kind, row, []);
      return { id: row.id, actionHash: hash, cardMessageId, consented };
    },

    async consentPending(tx, id, session) {
      const row = await readRow(tx, id);
      if (row?.status !== "pending" || row.expired) return false;
      const consent = await consentFor(tx, row, session);
      return consent ? decideWith(tx, id, consent) : false;
    },

    decideConsented: decideWith,

    async prepareStart(tx, p) {
      const scope = consentScope();
      if (!scope) return null;
      const proved = await proveConsent(tx, scope.claim);
      if (!proved.ok) return null;
      const { proof } = proved;
      const always = !!registry.get(p.kind)?.judgedAlways;
      if (proof.turn.agentId !== p.agentId || (proof.outside === "never" && !always) || readHere(proof))
        return null;
      const hash = actionHash(p.kind, p.atoms);
      const input = await startCheckInput(tx, proof, hash, p.action);
      // ADR-0202: the second question, when other chats share a word with the chosen one (null: too many, the card).
      const pick = input && p.action.kind === "whatsapp" ? pickOf(input, p.action, hash) : undefined;
      return {
        messageId: proof.messageId,
        actionHash: hash,
        input: pick === null ? null : input,
        ...(always ? { kept: true as const } : {}),
        ...(pick ? { pick } : {}),
      };
    },

    async prepareAnswer(tx, input) {
      if (input.outcome !== "approved") return null;
      const proved = await proveConsent(tx, { eventId: input.eventId, message: "current", scope: "once" });
      if (!proved.ok) return null;
      const { proof } = proved;
      if (proof.turn.agentId !== input.agentId || readHere(proof)) return null;
      const [card, another] = await waitingCards(tx, proof, input.approvalId);
      if (!card || another) return null;
      const row = await readRow(tx, card.approvalId);
      const kind = row ? registry.get(row.kind) : undefined;
      if (proof.outside === "never" ? !kind?.judgedAlways : !(await answersOnly(tx, proof, card.approvalId)))
        return null;
      const action = row ? await kind?.judged?.(tx, row) : null;
      if (!row || !action) return null;
      return {
        messageId: proof.messageId,
        // ADR-0202: one answer per action, so a twin card of it gets the same one.
        actionHash: (await kind?.judgedHash?.(tx, row)) ?? row.actionHash,
        input: await startCheckInput(tx, proof, row.actionHash, action),
        ...(kind?.judgedAlways ? { kept: true as const } : {}),
      };
    },

    async answerWaiting(tx, input, checked) {
      const refuse = (
        code: ApprovalAnswerRefusal,
        waiting?: { approvalId: string; title: string }[],
        sentence: string = APPROVAL_ANSWER_SENTENCES[code],
      ): AgentChannelApprovalAnswerResponse => ({
        ok: false,
        code,
        sentence,
        ...(waiting ? { waiting } : {}),
      });
      const proved = await proveConsent(tx, { eventId: input.eventId, message: "current", scope: "once" });
      if (!proved.ok) return refuse(proved.reason === "turn" ? "not_in_turn" : "message");
      const { proof } = proved;
      const { userId, agentId } = proof.turn;
      if (agentId !== input.agentId) return refuse("not_in_turn");
      if (readHere(proof)) return refuse("tainted");
      const cards = await waitingCards(tx, proof, input.approvalId);
      const [card] = cards;
      if (!card) return refuse("none_waiting");
      if (cards.length > 1)
        return refuse(
          "choose",
          cards.map(({ approvalId, title }) => ({ approvalId, title })),
        );
      // ADR-0151: the same yes may be for a colleague's request. Nobody guesses which.
      if (core.personRequests) {
        const { said, shown } = await exchangeOf(tx, proof);
        if (await core.personRequests.waits(tx, [said, ...shown.map((m) => m.text)]))
          return refuse("colleague_waits");
      }
      const row = await lockRow(tx, card.approvalId);
      const kind = row ? registry.get(row.kind) : undefined;
      if (!row || !kind || row.status !== "pending" || row.expired) return refuse("already_decided");
      // Marks the turn started with leave only a judged action to a yes in words (ADR-0181), never a WhatsApp (ADR-0202).
      if (proof.outside === "turn" && (!kind.judged || kind.judgedAlways)) return refuse("tainted");
      const link = await kind.link?.(tx, row, userId);
      // The card is what the person answered. Once outside content reached the chat, the agent's word for which card
      // they meant and what it said is not enough: it must be the only one they were just shown, and complete.
      const outside = proof.outside !== "never";
      if ((await kind.reviewAccess?.(tx, row, userId)) || !(await kind.canDecide(tx, userId, row)))
        return refuse("review_needed");
      if (input.outcome === "approved") {
        if (link?.privateReview || link?.blocked) return refuse("review_needed");
        if (kind.judgedAlways) {
          // ADR-0202 §5: never weaker than the card alone. The model's no or doubt, or a second ask, leaves only the
          // tap; no usable answer leaves what a yes under the card always needed (ADR-0189), and a clear one needs that
          // too. Once outside content reached the chat (a mark the turn inherited), no answer leaves only the tap.
          const missing = await unproved(tx, row, proof, {}, undefined, checked, true);
          const open = START_CHECK_REASONS.find((r) => r !== "unchecked" && missing === `start_${r}`);
          if (open || (missing && missing !== "start_unchecked"))
            return refuse("review_needed", undefined, START_ANSWER_SENTENCES[open ?? "unchecked"]);
          if (missing === "start_unchecked") {
            // The judge may not have read this answer (several cards when it was asked): what it already said about
            // this message and action still holds.
            const kept = await earlierStartAnswer(
              tx,
              proof.messageId,
              (await kind.judgedHash?.(tx, row)) ?? row.actionHash,
            );
            const said = START_CHECK_REASONS.find((r) => r !== "unchecked" && kept?.includes(r));
            if (said) return refuse("review_needed", undefined, START_ANSWER_SENTENCES[said]);
            if (outside) return refuse("review_needed");
          }
          const approvable =
            (!outside || (await answersOnly(tx, proof, row.id))) &&
            !!(await kind.answerable?.(tx, row, { outside }));
          if (!approvable) return refuse("review_needed");
        } else if (outside && kind.judged) {
          // ADR-0181: whether this is the card they answered stays a fact; what they meant is the model's to read.
          if (!(await answersOnly(tx, proof, row.id))) return refuse("review_needed");
          const missing = await unproved(tx, row, proof, {}, undefined, checked, true);
          const open = START_CHECK_REASONS.find((r) => missing === `start_${r}`);
          if (missing) return refuse("review_needed", undefined, START_ANSWER_SENTENCES[open ?? "unchecked"]);
        } else {
          // ADR-0171: where permission given with the call would do, so does a yes to the card it left waiting.
          const called = (await kind.needsCard?.(tx, row)) ? null : await kind.asCalled?.(tx, row);
          const approvable =
            (!outside || (await answersOnly(tx, proof, row.id))) &&
            ((await (kind.answerable?.(tx, row, { outside }) ?? (!outside || link?.display === "exact"))) ||
              (!!called && (await unproved(tx, row, proof, called.args, called.session)) === null));
          if (!approvable) return refuse("review_needed", undefined, called ? APPROVAL_SHOW_TEXT : undefined);
        }
      }
      try {
        const out = await withSavepoint(
          tx,
          (sp) =>
            service.decide(sp, {
              id: row.id,
              deciderUserId: userId,
              outcome: input.outcome,
              actionHash: row.actionHash,
              shownOnCard: true,
              consent: { messageId: proof.messageId, scope: "answer", digest: row.actionHash },
            }),
          (r) => r.status !== "failed",
        );
        if (out.status === "failed") return refuse("failed");
      } catch (err) {
        if (!(err instanceof HttpError) && !isConsentReplay(err)) throw err;
        const code = err instanceof HttpError ? err.code : "approval_already_decided";
        return refuse(
          code === "approval_already_decided" || code === "approval_expired" ? "already_decided" : "failed",
        );
      }
      const applied = input.outcome === "approved" && kind.mode === "server_apply";
      const final = applied ? await readRow(tx, row.id) : null;
      return {
        ok: true,
        approvalId: row.id,
        title: card.title.slice(0, 200),
        status:
          input.outcome === "denied"
            ? "denied"
            : !applied
              ? "running"
              : final?.status === "approved"
                ? "waiting_for_owner"
                : "applied",
        resultRoute: (final && (await kind.link?.(tx, final, userId))?.resultRoute) ?? null,
      };
    },

    async decide(tx, input) {
      const row = await lockRow(tx, input.id);
      const kind = row ? registry.get(row.kind) : undefined;
      if (!row || !kind) throw notFoundError();
      const { canDecide, visible, review } = await visibility(tx, kind, row, input.deciderUserId);
      if (!visible && !input.shownOnCard) throw notFoundError();
      if (row.status !== "pending") {
        throw conflict("This request was already decided", "approval_already_decided");
      }
      if (row.expired) throw conflict("This request expired", "approval_expired");
      if (review?.decided)
        throw conflict("You have already reviewed this request.", "approval_already_decided");
      if (!canDecide) throw forbidden("You cannot decide this request", "not_approver");
      const recomputed = await recompute(tx, kind, row);
      if (recomputed !== row.actionHash || input.actionHash !== row.actionHash) {
        throw conflict(
          "The action changed since it was requested or shown; reload it",
          "approval_action_changed",
        );
      }
      if (
        input.note !== undefined &&
        (row.kind === DELEGATE_KIND || (review && (await kind.link?.(tx, row))?.display === "review_only"))
      )
        throw conflict("Review only the displayed change", "approval_scope_unavailable");
      const scope = input.scope ?? "once";
      if (
        scope !== "once" &&
        (input.outcome !== "approved" ||
          kind.mode !== "grant" ||
          !kind.remember ||
          !kind.reusableScopes ||
          !(await kind.reusableScopes(tx, row, input.deciderUserId)).includes(scope))
      ) {
        throw conflict("This action needs a new decision each time", "approval_scope_unavailable");
      }
      if (input.outcome === "approved" && kind.readyToApprove && !(await kind.readyToApprove(tx, row))) {
        throw conflict("Review this action again before approving.", "approval_review_required");
      }
      const part = await kind.reviewDecision?.(tx, row, input.deciderUserId, input.outcome);
      if (review && !part) throw conflict("Review changed.", "approval_action_changed");
      if (part) {
        await core.audit.record(tx, {
          action: part.personal ? "approval.requester_confirmation" : "approval.vote",
          resourceType: "approval_request",
          resourceId: row.id,
          metadata: { ...auditIds(row), outcome: input.outcome },
        });
        if (part.pending && input.outcome === "approved") {
          await lockDecisionStreams(tx, kind, row, input.deciderUserId);
          await announce(tx, kind, row, [input.deciderUserId]);
          return withHeadline(
            tx,
            kind,
            row,
            summaryOf(row, await loadDirectory(tx), false),
            input.deciderUserId,
          );
        }
      }
      const note = part ? null : (input.note ?? null);
      const [decided] = await tx
        .update(approvalRequests)
        .set({
          status: input.outcome,
          decidedBy: input.deciderUserId,
          decidedAt: sql`now()`,
          decisionNote: note,
          ...(input.consent
            ? {
                consentMessageId: input.consent.messageId,
                consentScope: input.consent.scope,
                consentDigest: input.consent.digest,
              }
            : {}),
        })
        .where(and(eq(approvalRequests.id, row.id), eq(approvalRequests.status, "pending")))
        .returning();
      if (!decided) throw conflict("This request was already decided", "approval_already_decided");
      if (scope !== "once" && kind.remember) await kind.remember(tx, decided, input.deciderUserId, scope);
      const isPrivate = note !== null && kind.isPrivate ? await kind.isPrivate(tx, decided) : false;
      await core.audit.record(tx, {
        action: "approval.decided",
        resourceType: "approval_request",
        resourceId: decided.id,
        metadata: {
          ...auditIds(decided),
          ...(scope !== "once" ? { scope } : {}),
          outcome: input.outcome,
          ...(note === null ? {} : isPrivate ? { noteChars: note.length } : { note }),
          // The decider is the human the request was made for (allowed by the kind's canDecide): a flag, no names.
          ...(decided.requestedForUserId === input.deciderUserId ? { selfApproved: true } : {}),
          ...(input.consent
            ? { consentMessageId: input.consent.messageId, consentScope: input.consent.scope }
            : {}),
        },
      });

      let final: ApprovalRow = decided;
      // ADR-0154: the approved action waits for someone else; the card stays in progress and the bot hears the code.
      let waiting: string | undefined;
      if (input.outcome === "approved" && kind.mode === "server_apply") {
        // Stream lock order (#224): the card's conversation, then every `user:` stream this decision appends to
        // (what `apply` announces and who `announce` tells), ascending, before `apply` writes its own events.
        await lockDecisionStreams(tx, kind, decided, input.deciderUserId);
        ({ final, waiting } = await applyApproved(tx, kind, decided, recomputed, input.deciderUserId));
      }
      if (kind.settled && (final.status === "denied" || final.status === "failed")) {
        await kind.settled(tx, final, { deciderUserId: input.deciderUserId });
      }
      // Stream lock order (`announce`): the card's conversation, then the `user:` streams, then the bot's card action.
      const announced = () => announce(tx, kind, final, [input.deciderUserId]);
      const dir = await loadDirectory(tx);
      if (!final.cardMessageId) await announced();
      else {
        const status = final.status as keyof typeof CARD_STATUS;
        await mirrorCardDecision(tx, core, {
          messageId: final.cardMessageId,
          outcome: input.outcome,
          deciderUserId: input.deciderUserId,
          // WINDOWS 135: an approved grant is not done until the bot uses it (`consumeGrant` → succeeded).
          status:
            final.status === "approved" && (kind.mode === "grant" || waiting)
              ? "running"
              : (CARD_STATUS[status] ?? "succeeded"),
          note,
          ...(await cardTurnOf(tx, kind, final, input, dir)),
          ...(part ? { decidedBy: undefined } : {}),
          // 07.5-11: an approved request that failed to apply tells the bot why (the card already shows it).
          ...(final.status === "failed" && final.resultCode ? { resultCode: final.resultCode } : {}),
          ...(waiting ? { resultCode: waiting } : {}),
          beforeCardAction: announced,
          // ADR-0150: the agent is in the very turn that decided it. Only an approved call it must still run, after
          // an answer to its card, needs a new one.
          ...((input.consent &&
            !(input.consent.scope === "answer" && kind.mode === "grant" && final.status === "approved")) ||
          (await kind.quiet?.(tx, final))
            ? { followUp: false }
            : {}),
        });
      }
      const summary = summaryOf({ ...final, expired: false }, dir, false);
      return part ? withHeadline(tx, kind, final, summary, input.deciderUserId) : summary;
    },

    async consumeGrant(tx, input) {
      const row = await lockRow(tx, input.id);
      const kind = row ? registry.get(row.kind) : undefined;
      if (!row || !kind || row.kind !== input.kind || kind.mode !== "grant") {
        return { ok: false, code: "approval_not_found" };
      }
      if (row.status === "applied" || row.consumedAt) return { ok: false, code: "already_used" };
      if (row.status === "pending") {
        return { ok: false, code: row.expired ? "approval_expired" : "not_approved" };
      }
      if (row.status !== "approved") return { ok: false, code: "not_approved" };
      if (row.expired) return { ok: false, code: "approval_expired" };
      const recomputed = await recompute(tx, kind, row);
      if (recomputed !== row.actionHash || input.actionHash !== row.actionHash) {
        return { ok: false, code: "approval_action_changed" };
      }
      if (kind.readyToApprove && !(await kind.readyToApprove(tx, row)))
        return { ok: false, code: "approval_action_changed" };
      if (kind.canConsume && !(await kind.canConsume(tx, row)))
        return { ok: false, code: "approval_action_changed" };
      const [used] = await tx
        .update(approvalRequests)
        .set({ consumedAt: sql`now()`, appliedAt: sql`now()`, status: "applied" })
        .where(
          and(
            eq(approvalRequests.id, row.id),
            eq(approvalRequests.status, "approved"),
            isNull(approvalRequests.consumedAt),
            eq(approvalRequests.actionHash, recomputed),
            sql`${approvalRequests.expiresAt}>clock_timestamp()`,
          ),
        )
        .returning();
      if (!used) return { ok: false, code: "already_used" };
      await core.audit.record(tx, {
        action: "approval.grant_consumed",
        resourceType: "approval_request",
        resourceId: used.id,
        metadata: auditIds(used),
      });
      // WINDOWS 135: the card turns from "approved" (running) to "used" (succeeded) only now; approval row first, then card.
      if (used.cardMessageId) await mirrorCardUsed(tx, core, { messageId: used.cardMessageId });
      await announce(tx, kind, used, [used.decidedBy]);
      return { ok: true };
    },

    async applyOwn(tx, input, act) {
      const row = await lockRow(tx, input.id);
      const kind = row ? registry.get(row.kind) : undefined;
      if (!row || !kind || row.kind !== input.kind || row.requestedForUserId !== input.userId) {
        throw new HttpError(400, "approval_not_found", "That proposal was not found");
      }
      if (row.status !== "pending") {
        throw conflict("This request was already decided", "approval_already_decided");
      }
      if (row.expired) throw conflict("This request expired", "approval_expired");
      // Stream lock order (#224): the card's conversation, then every `user:` stream, before `act` appends to any.
      await lockDecisionStreams(tx, kind, row, input.userId);
      const out = await act(row);
      const [final] = await tx
        .update(approvalRequests)
        .set({
          status: "applied",
          reportedEditedAt: input.edited === false ? null : sql`now()`,
          decidedBy: input.userId,
          decidedAt: sql`now()`,
          consumedAt: sql`now()`,
          appliedAt: sql`now()`,
        })
        .where(and(eq(approvalRequests.id, row.id), eq(approvalRequests.status, "pending")))
        .returning();
      if (!final) throw conflict("This request was already decided", "approval_already_decided");
      await core.audit.record(tx, {
        action: "approval.decided",
        resourceType: "approval_request",
        resourceId: final.id,
        metadata: { ...auditIds(final), outcome: "approved", selfApproved: true, edited: true },
      });
      await core.audit.record(tx, {
        action: "approval.applied",
        resourceType: "approval_request",
        resourceId: final.id,
        metadata: { ...auditIds(final), edited: true },
      });
      const announced = () => announce(tx, kind, final, [input.userId]);
      if (!final.cardMessageId) await announced();
      else {
        const dir = await loadDirectory(tx);
        await mirrorCardDecision(tx, core, {
          messageId: final.cardMessageId,
          outcome: "approved",
          deciderUserId: input.userId,
          status: "succeeded",
          note: null,
          decidedBy: { id: input.userId, displayName: authorOf(dir, "user", input.userId).displayName },
          beforeCardAction: announced,
        });
      }
      return out;
    },

    async lockWaiting(tx, id) {
      const row = await lockRow(tx, id);
      const kind = row ? registry.get(row.kind) : undefined;
      if (!row || !kind || !isWaiting(row)) return false;
      await lockDecisionStreams(tx, kind, row, row.decidedBy);
      return true;
    },

    async settleWaiting(tx, input) {
      const row = await lockRow(tx, input.id);
      const kind = row ? registry.get(row.kind) : undefined;
      if (!row || !kind || !isWaiting(row)) return false;
      await lockDecisionStreams(tx, kind, row, row.decidedBy);
      const { result } = input;
      const final = await recordResult(tx, row, result);
      if (kind.settled && !result.ok) await kind.settled(tx, final, { deciderUserId: row.decidedBy });
      const announced = () => announce(tx, kind, final, [row.decidedBy]);
      if (!final.cardMessageId) await announced();
      else {
        const dir = await loadDirectory(tx);
        await mirrorCardSettled(tx, core, {
          messageId: final.cardMessageId,
          status: result.ok ? "succeeded" : "failed",
          deciderUserId: row.decidedBy,
          decidedBy: {
            id: row.decidedBy,
            displayName: authorOf(dir, "user", row.decidedBy).displayName,
          },
          resultCode: result.ok ? result.toldAs : result.code,
          beforeCardAction: announced,
          ...((await kind.quiet?.(tx, final)) ? { followUp: false } : {}),
        });
      }
      return true;
    },

    async closeGone(tx, which) {
      const ids =
        "ids" in which
          ? [...new Set(which.ids)]
          : (
              await tx
                .select({ id: approvalRequests.id })
                .from(approvalRequests)
                .where(
                  and(
                    eq(approvalRequests.requestedByAgentId, which.requestedByAgentId),
                    eq(approvalRequests.status, "pending"),
                  ),
                )
            ).map((r) => r.id);
      const closed: string[] = [];
      for (const id of ids.sort()) {
        const row = await lockRow(tx, id);
        const kind = row ? registry.get(row.kind) : undefined;
        if (!row || !kind?.gone || row.status !== "pending") continue;
        const code = await kind.gone(tx, row);
        if (!code) continue;
        if (await close(tx, kind, row, code)) closed.push(row.id);
      }
      return closed;
    },

    async hasPendingLink(tx, id, proposer) {
      const { userId } = tenantOf(tx);
      if (!userId) return false;
      const row = await readRow(tx, id);
      if (
        !row ||
        row.requestedForUserId !== userId ||
        row.requestedByAgentId !== proposer ||
        shownStatus(row) !== "pending"
      )
        return false;
      const kind = registry.get(row.kind);
      return !!kind && (await visibility(tx, kind, row, userId)).visible;
    },

    async isWaitingFor(tx, id, userId) {
      const row = await readRow(tx, id);
      const kind = row ? registry.get(row.kind) : undefined;
      return !!(row && kind && shownStatus(row) === "pending" && (await kind.canDecide(tx, userId, row)));
    },
    async get(tx, id, viewerUserId) {
      const row = await readRow(tx, id);
      const kind = row ? registry.get(row.kind) : undefined;
      if (!row || !kind) throw notFoundError();
      const { canDecide, visible } = await visibility(tx, kind, row, viewerUserId);
      if (!visible) throw notFoundError();
      return {
        ...(await withHeadline(
          tx,
          kind,
          row,
          summaryOf(row, await loadDirectory(tx), canDecide),
          viewerUserId,
        )),
        view: await kind.view(tx, row, viewerUserId),
      };
    },

    async list(tx, viewerUserId, q) {
      // Fail closed even if a caller bypasses the route's schema: an unknown role lists nothing.
      if (q.role !== "decider" && q.role !== "requester") {
        throw new HttpError(400, "validation_error", "role must be decider or requester");
      }
      // 07.5 (UI-SPEC R1): a kinds-filtered inbox also gets its pending `total`; without `kinds` the 07.2 shape stays.
      const withTotal = q.kinds !== undefined;
      const kinds = registry.kinds();
      if (kinds.length === 0) return { items: [], nextCursor: null, ...(withTotal ? { total: 0 } : {}) };
      // Which requests the query is about, whatever their status (shared with the pending total).
      const scope: SQL[] = [inArray(approvalRequests.kind, kinds)];
      if (q.kind) scope.push(eq(approvalRequests.kind, q.kind));
      if (q.kinds) scope.push(inArray(approvalRequests.kind, q.kinds));
      if (q.role === "requester") scope.push(eq(approvalRequests.requestedForUserId, viewerUserId));
      const filters: SQL[] = [...scope];
      if (q.status === "expired") {
        filters.push(eq(approvalRequests.status, "pending"), sql`${approvalRequests.expiresAt} <= now()`);
      } else if (q.status === "pending") {
        filters.push(eq(approvalRequests.status, "pending"), sql`${approvalRequests.expiresAt} > now()`);
      } else if (q.status) {
        filters.push(eq(approvalRequests.status, q.status));
      }
      const cursor = q.cursor ? decodeCursor(q.cursor) : null;

      const items: ApprovalSummary[] = [];
      let dir: Directory | null = null;
      let after = cursor;
      let scanned = 0;
      let more = true;
      scan: while (scanned < SCAN_LIMIT) {
        const batch = await tx
          .select(withExpiry)
          .from(approvalRequests)
          .where(and(...filters, ...(after ? [lt(approvalRequests.id, after)] : [])))
          .orderBy(desc(approvalRequests.id))
          .limit(BATCH);
        for (const r of batch) {
          scanned += 1;
          after = r.row.id;
          const row: Locked = { ...r.row, expired: r.expired };
          const kind = registry.get(row.kind);
          if (!kind) continue;
          // The same rule as `get`, whatever the role: a row the viewer may neither decide nor asked for nor decided is
          // never listed (live: a decider who lost the right stops seeing it). Then the role narrows it.
          const { canDecide, visible } = await visibility(tx, kind, row, viewerUserId);
          if (!visible || !inRole(q.role, row, canDecide, viewerUserId)) continue;
          dir ??= await loadDirectory(tx);
          // Every listed row says whether its kind has a line: the kind's headline for this viewer, or null.
          const summary = await withHeadline(tx, kind, row, summaryOf(row, dir, canDecide), viewerUserId);
          items.push({ ...summary, headline: summary.headline ?? null });
          if (items.length === PAGE) break scan;
        }
        if (batch.length < BATCH) {
          more = false;
          break;
        }
      }
      const nextCursor = more && after ? encodeCursor(after) : null;
      if (!withTotal) return { items, nextCursor };
      // A first page of pending requests that holds them all already is the total.
      const total =
        q.status === "pending" && !q.cursor && nextCursor === null
          ? Math.min(items.length, TOTAL_CAP)
          : await pendingTotal(tx, viewerUserId, q.role, scope);
      return { items, nextCursor, total };
    },

    pendingForViewer: (tx, viewerUserId, opts) => decidablePending(tx, viewerUserId, opts.limit),

    async pendingCountForViewer(tx, viewerUserId) {
      return (await decidablePending(tx, viewerUserId, 0)).total;
    },
  };

  /**
   * The inbox scan (07.24, D-02): pending, unexpired rows of registered kinds in expiry order (then id), in batches,
   * at most `TOTAL_SCAN_LIMIT` rows; a row counts only when its kind's live `canDecide` says the viewer decides it now.
   * The first `limit` decidable rows are composed exactly as `list` composes them; the rest are only counted.
   */
  async function decidablePending(
    tx: Tx,
    viewerUserId: string,
    limit: number,
  ): Promise<{ items: PendingApproval[]; total: number }> {
    const kinds = registry.kinds();
    const items: PendingApproval[] = [];
    let total = 0;
    if (kinds.length === 0) return { items, total };
    let dir: Directory | null = null;
    let after: { expiresAt: string; id: string } | null = null;
    let scanned = 0;
    scan: while (scanned < TOTAL_SCAN_LIMIT) {
      const batch = await tx
        .select(withExpiry)
        .from(approvalRequests)
        .where(
          and(
            inArray(approvalRequests.kind, kinds),
            eq(approvalRequests.status, "pending"),
            sql`${approvalRequests.expiresAt} > now()`,
            ...(after
              ? [
                  sql`(${approvalRequests.expiresAt}, ${approvalRequests.id}) > (${after.expiresAt}::timestamptz, ${after.id}::uuid)`,
                ]
              : []),
          ),
        )
        .orderBy(asc(approvalRequests.expiresAt), asc(approvalRequests.id))
        .limit(BATCH);
      for (const r of batch) {
        if (scanned === TOTAL_SCAN_LIMIT) break scan;
        scanned += 1;
        after = { expiresAt: r.row.expiresAt, id: r.row.id };
        const row: Locked = { ...r.row, expired: r.expired };
        const kind = registry.get(row.kind);
        if (!kind) continue;
        // The decider rule alone: a requester or a past decider who may not decide it now is not asked anything.
        const { canDecide } = await visibility(tx, kind, row, viewerUserId);
        if (!canDecide) continue;
        total += 1;
        if (items.length >= limit) continue;
        dir ??= await loadDirectory(tx);
        items.push({
          summary: await withHeadline(tx, kind, row, summaryOf(row, dir, true), viewerUserId),
          decision: await decisionOf(tx, kind, row),
          cardMessageId: row.cardMessageId,
        });
      }
      if (batch.length < BATCH) break;
    }
    return { items, total };
  }

  /**
   * D-03: whether the inbox may decide this request in place. Only a kind of `INLINE_KINDS`, and only when its card,
   * composed for this row exactly as `postMirror` composes it, offers the in-card decision (`inlineDecision` not
   * false: a tool call shown as a summary has none) and shows the exact action (the card route's own rule: a linked
   * kind whose display is not `exact` is approved only on the review). Anything else, or a composition that fails,
   * only opens (fail closed). Read-only: the hooks read the stored action and write nothing.
   */
  async function decisionOf(tx: Tx, kind: ApprovalKind, row: Locked): Promise<"inline" | "open"> {
    if (!INLINE_KINDS.has(kind.kind) || !kind.card) return "open";
    try {
      const composed = await kind.card(tx, row);
      if (composed.inlineDecision === false) return "open";
      const link = await linkOf(tx, row);
      const exact = link.display === "exact" || (link.display === undefined && link.kind === undefined);
      return exact ? "inline" : "open";
    } catch {
      return "open";
    }
  }

  /**
   * How many pending (not expired) requests in `scope` the viewer would list in `role`, by the same live visibility
   * rule as `list`, capped at `TOTAL_CAP`; at most `TOTAL_SCAN_LIMIT` rows are read (then it is a lower bound).
   */
  async function pendingTotal(
    tx: Tx,
    viewerUserId: string,
    role: "decider" | "requester",
    scope: readonly SQL[],
  ): Promise<number> {
    const filters = [
      ...scope,
      eq(approvalRequests.status, "pending"),
      sql`${approvalRequests.expiresAt} > now()`,
    ];
    let count = 0;
    let scanned = 0;
    let after: string | null = null;
    while (scanned < TOTAL_SCAN_LIMIT) {
      const batch = await tx
        .select(withExpiry)
        .from(approvalRequests)
        .where(and(...filters, ...(after ? [lt(approvalRequests.id, after)] : [])))
        .orderBy(desc(approvalRequests.id))
        .limit(BATCH);
      for (const r of batch) {
        scanned += 1;
        after = r.row.id;
        const row: Locked = { ...r.row, expired: r.expired };
        const kind = registry.get(row.kind);
        if (!kind) continue;
        const { canDecide, visible } = await visibility(tx, kind, row, viewerUserId);
        if (visible && inRole(role, row, canDecide, viewerUserId)) count += 1;
        if (count === TOTAL_CAP) return count;
      }
      if (batch.length < BATCH) break;
    }
    return count;
  }

  /**
   * Consumes the one-use grant (conditional on the hash just recomputed) and applies the action in a savepoint: a
   * result that is not ok rolls back every write of `apply` and marks the request `failed` with its code.
   */
  async function applyApproved(
    tx: Tx,
    kind: ApprovalKind,
    row: ApprovalRow,
    recomputed: string,
    deciderUserId: string,
  ): Promise<{ final: ApprovalRow; waiting?: string | undefined }> {
    const [consumed] = await tx
      .update(approvalRequests)
      .set({ consumedAt: sql`now()` })
      .where(
        and(
          eq(approvalRequests.id, row.id),
          eq(approvalRequests.status, "approved"),
          isNull(approvalRequests.consumedAt),
          eq(approvalRequests.actionHash, recomputed),
        ),
      )
      .returning();
    if (!consumed || !kind.apply) {
      throw new HttpError(409, "approval_already_decided", "This request was already used");
    }
    const apply = kind.apply;
    const result: ApplyResult = await withSavepoint(
      tx,
      (sp) => apply(sp, consumed, { deciderUserId }),
      (r) => r.ok,
    );
    if (result.ok && result.waiting) {
      await core.audit.record(tx, {
        action: "approval.waiting",
        resourceType: "approval_request",
        resourceId: consumed.id,
        metadata: { ...auditIds(consumed), reason: result.waiting },
      });
      return { final: consumed, waiting: result.waiting };
    }
    return { final: await recordResult(tx, row, result) };
  }

  /** An approved `server_apply` request that was used and whose outcome is still open (ADR-0154). */
  function isWaiting(row: ApprovalRow): row is ApprovalRow & { decidedBy: string } {
    return (
      row.mode === "server_apply" &&
      row.status === "approved" &&
      row.consumedAt !== null &&
      row.decidedBy !== null
    );
  }

  /** The end of an approved action: `applied`, or `failed` with its code; audited either way. */
  async function recordResult(tx: Tx, row: ApprovalRow, result: ApplyResult): Promise<ApprovalRow> {
    const [final] = await tx
      .update(approvalRequests)
      .set(
        result.ok
          ? { status: "applied", appliedAt: sql`now()` }
          : { status: "failed", resultCode: result.code.slice(0, 64) },
      )
      .where(eq(approvalRequests.id, row.id))
      .returning();
    if (!final) throw new Error("approval result update returned no row");
    await core.audit.record(tx, {
      action: result.ok ? "approval.applied" : "approval.apply_failed",
      resourceType: "approval_request",
      resourceId: final.id,
      ...(result.ok ? {} : { result: "error" as const }),
      metadata: { ...auditIds(final), ...(result.ok ? {} : { resultCode: final.resultCode }) },
    });
    return final;
  }

  /**
   * The card-action turn fields of a decision (P-06): every kind names the decider (`decidedBy`); a `grant` kind with a
   * requester re-runs for that requester (`turnUserId`), carries its grant on `approved` and starts tainted when the
   * request came from a tainted turn. `server_apply` kinds keep the decider as the turn's human (07.2 rule).
   */
  async function cardTurnOf(
    tx: Tx,
    kind: ApprovalKind,
    row: ApprovalRow,
    input: DecideInput,
    dir: Directory,
  ): Promise<
    Pick<CardAction, "turnUserId" | "decidedBy" | "grant" | "tainted" | "memberData" | "sessionOutputRead">
  > {
    const decidedBy = {
      id: input.deciderUserId,
      displayName: authorOf(dir, "user", input.deciderUserId).displayName,
    };
    // An independent signer never starts a turn in the requester’s private conversation.
    if (row.kind === DELEGATE_KIND && row.requestedForUserId) return { turnUserId: row.requestedForUserId };
    if (kind.mode !== "grant" || !row.requestedForUserId) return { decidedBy };
    const turn = kind.cardTurn ? await kind.cardTurn(tx, row) : null;
    return {
      decidedBy,
      turnUserId: row.requestedForUserId,
      ...(turn?.grant && input.outcome === "approved" ? { grant: turn.grant } : {}),
      ...(turn?.sourceTainted === true ? { tainted: true } : {}),
      ...(turn?.sourceMemberData === true ? { memberData: true } : {}),
      ...(turn?.sourceSessionOutputRead === true ? { sessionOutputRead: true } : {}),
    };
  }

  return service;
}

/** The role filter of the inbox, applied after the visibility rule: what I may decide (or decided), or what I asked for. */
function inRole(
  role: "decider" | "requester",
  row: ApprovalRow,
  canDecide: boolean,
  viewer: string,
): boolean {
  return role === "decider" ? canDecide || row.decidedBy === viewer : row.requestedForUserId === viewer;
}

/** The list cursor: the last scanned id (ids are uuidv7, so id order is creation order). */
function encodeCursor(id: string): string {
  return Buffer.from(id, "utf8").toString("base64url");
}

function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, "base64url").toString("utf8");
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new HttpError(400, "invalid_cursor", "Invalid cursor");
  return id;
}
