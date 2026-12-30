import {
  type AgentCardApprovalLink,
  type AgentCardInput,
  type ApprovalHeadline,
  ApprovalKindId,
  type ApprovalMode,
  type ApprovalRequestStatus,
  type ApprovalView,
  type QuorumProgress,
  type ReusableScope,
} from "@ocw/contracts";
import type { approvalRequests, Tx } from "@ocw/db";
import type { Said } from "./consent-targets";
import type { HashAtom } from "./hash";
import type { ConsentSession } from "./service";
import type { JudgedAction } from "./start-check";

/** One `app.approval_requests` row, as every kind hook receives it. */
export type ApprovalRow = typeof approvalRequests.$inferSelect;

/**
 * What `apply` reports: a domain conflict is a result code (the request becomes `failed`), never a throw. `waiting`
 * (ADR-0154): the action is allowed but someone else has to answer first, with this code for the bot. The request stays
 * `approved` and used, and the kind's owner ends it once with `settleWaiting`.
 */
export type ApplyResult = { ok: true; waiting?: string } | { ok: false; code: string };

/**
 * One kind of approval (ADR-0023). Registered once per service; every hook runs inside the caller's transaction.
 * `hashInput` reads only the STORED action, so the hash recomputed at decision time proves the action did not change;
 * `canDecide` is evaluated live at every read and decision (never cached at request time) and also decides who may see
 * the request at all (deciders and the requester; everyone else gets 404).
 */
export interface ApprovalKind {
  /** Optional action-specific locks and decisions. A partial review must never run the terminal callback. */
  lockSources?(tx: Tx, row: ApprovalRow): Promise<void>;
  quorum?(
    tx: Tx,
    row: ApprovalRow,
    viewerId: string,
    status: ApprovalRequestStatus,
  ): Promise<QuorumProgress | null>;
  reviewAccess?(
    tx: Tx,
    row: ApprovalRow,
    userId: string,
  ): Promise<{ visible: boolean; decided: boolean } | null>;
  reviewDecision?(
    tx: Tx,
    row: ApprovalRow,
    userId: string,
    outcome: "approved" | "denied",
  ): Promise<{ pending: boolean; personal: boolean } | null>;
  canConsume?(tx: Tx, row: ApprovalRow): Promise<boolean>;
  readonly kind: string;
  readonly mode: ApprovalMode;
  readonly resourceType: string;
  readonly ttlMs: number;
  /** The longest one request may ask for. Absent: `ttlMs`. */
  readonly maxTtlMs?: number;
  /**
   * ADR-0186: whoever made the request tells the person about it, once for several. It brings no notice of its own, its
   * card is silent, and its decision starts no turn of the agent.
   */
  quiet?(tx: Tx, row: ApprovalRow): Promise<boolean>;
  hashInput(tx: Tx, row: ApprovalRow): Promise<readonly HashAtom[]>;
  /** Only a grant kind with both hooks can accept explicit longer consent. */
  reusableScopes?(tx: Tx, row: ApprovalRow, viewerId: string): Promise<ReusableScope[]>;
  remember?(tx: Tx, row: ApprovalRow, userId: string, scope: ReusableScope): Promise<void>;
  /**
   * ADR-0150: what a person's message may decide for this kind. `needsCard`: only a person who saw the card can approve
   * it, so a request never runs on the message that asked for it. `answerable`: whether a yes in words may approve the
   * waiting card. Default: always before outside content reached the chat, and only when `link` says `exact` after it.
   */
  needsCard?(tx: Tx, row: ApprovalRow): Promise<boolean>;
  /**
   * ADR-0161: the values the request sets that must be the person's own: found in what they wrote or in a draft they
   * were shown, else the card waits. For kinds where the agent could fill in a value they never saw; an empty list means
   * that the rest of the request is choices the API knows (it carries no address or free text of the agent).
   */
  said?(tx: Tx, row: ApprovalRow): Promise<Said>;
  /**
   * ADR-0184: words of the agent's in the request that it reads again another day. Once outside content reached the chat,
   * the person must have written or seen them, else the card waits. Null: it keeps none.
   */
  keeps?(tx: Tx, row: ApprovalRow): Promise<string | null>;
  /**
   * ADR-0150: everything the request does, without the ids of the proposal and its turn, so two proposals of the same
   * action are equal. Once one is approved in the chat, the others that wait close. Without it none ever does.
   */
  sameAction?(tx: Tx, row: ApprovalRow): Promise<unknown>;
  /**
   * ADR-0160: what the request adds or takes out, when the call's own arguments say more or less than that. It replaces
   * them in the checks that destinations and stored text are the person's (`text` null = the arguments). `removed` must
   * be in what they just read or wrote, not in something they said long before. `verbatim`: the person must have been
   * shown exactly this text just before, as code, even in a chat no outside content reached.
   */
  consentText?(
    tx: Tx,
    row: ApprovalRow,
  ): Promise<{ text: string | null; removed?: string; verbatim?: boolean } | null>;
  answerable?(tx: Tx, row: ApprovalRow, chat: { outside: boolean }): Promise<boolean>;
  /**
   * ADR-0171: what the agent's call asked for and the session it is about. With it a yes in words may also approve a
   * card that is not `answerable`, on the proof that permission given with the call needs. Without it only the card can.
   */
  asCalled?(tx: Tx, row: ApprovalRow): Promise<{ args: unknown; session: ConsentSession } | null>;
  /**
   * ADR-0181: the action as people read it. With it, once outside content reached the chat, a separate model answers
   * whether the person's own words ask for exactly this, instead of the comparisons above; every other proof stays.
   */
  judged?(tx: Tx, row: ApprovalRow): Promise<JudgedAction | null>;
  /**
   * ADR-0202: the model reads the person's words in every chat, not only after outside content, and permission given
   * with the call counts only for their current message, once. Needs `judged`.
   */
  judgedAlways?: true;
  /**
   * ADR-0202: the hash the model's answer is bound to, when the model answers before the request exists (the request's
   * own hash names rows made after it). Default: the request's hash.
   */
  judgedHash?(tx: Tx, row: ApprovalRow): Promise<string>;
  /** ADR-0202: what one message approves at most once of this kind. Default: the call's route and arguments. */
  consentKey?(tx: Tx, row: ApprovalRow): Promise<unknown>;
  /** Additional live proof required for an approval or a grant consumption. Denial stays available. */
  readyToApprove?(tx: Tx, row: ApprovalRow): Promise<boolean>;
  canDecide(tx: Tx, deciderUserId: string, row: ApprovalRow): Promise<boolean>;
  /** The users told `approval_request.updated {id, status}` (ids only) besides the requester and the decider. */
  audience(tx: Tx, row: ApprovalRow): Promise<readonly string[]>;
  view(tx: Tx, row: ApprovalRow, viewerUserId: string): Promise<ApprovalView>;
  /**
   * The one-line description an inbox row shows (title, where, who asked, chips), from the stored action. Called for
   * every listed and viewed request, only after the visibility rule passed, so it may show what `view` shows. The
   * viewer is passed (07.5) so a kind may word it for them; it must never show more than that viewer may see.
   */
  headline?(tx: Tx, row: ApprovalRow, viewerUserId: string): Promise<ApprovalHeadline>;
  /**
   * The server-composed content of the card that mirrors the request in a conversation (title, fields, summary and an
   * Open action). The service forces kind `approval` (07.5: or `cardKind`), status `pending` and its own Approve
   * action; `warnings` (at most three) are stored on the request and shown on the card. 07.5 (P-07, UI-SPEC R6):
   * `inlineDecision: false` posts no Approve action (deciding stays the kind's `canDecide`, on the review or through the
   * card route); `labels` rename the Approve, Deny and Open buttons.
   */
  card?(tx: Tx, row: ApprovalRow): Promise<ApprovalCardContent>;
  /**
   * 07.5 (UI-SPEC R6, R7, R9): what the card's approval link adds for every reader (labels, times, ids and routes only,
   * never an argument value: it rides realtime events). Only kinds with this hook add `kind`, `expiresAt` and `usedAt`
   * too. A REST viewer may additionally see a bound connector account. An invalid result is dropped.
   */
  link?(tx: Tx, row: ApprovalRow, viewerId?: string | null): Promise<ApprovalCardLink>;
  /** `server_apply` only: applies the approved action inside the decision transaction (in a savepoint). */
  apply?(tx: Tx, row: ApprovalRow, ctx: { deciderUserId: string }): Promise<ApplyResult>;
  /**
   * `server_apply` only, optional: the realtime topics `apply` will append to. The decision locks the card's
   * conversation and every `user:` stream it will touch (these and the announced people) up front, in one order
   * (conversation, then `user:` ascending), before `apply` runs: the order a message post follows (07.5-16, #224).
   */
  applyTopics?(tx: Tx, row: ApprovalRow): Promise<readonly string[]>;
  /**
   * Whether the stored action can never be applied again, by anyone (its target went with a cascade, the agent that
   * asked was deleted): a result code (e.g. `scope_gone`) lets `closeGone` close a pending request as `failed` with
   * it; null keeps it pending. Asked only by `closeGone`, which the owners of those lifecycles call (07.2, WINDOWS 144).
   */
  gone?(tx: Tx, row: ApprovalRow): Promise<string | null>;
  /**
   * Optional (07.19-17): runs in the decision transaction, outside `apply`'s savepoint, once a decision left the request
   * `denied` or `failed` (an apply that refused rolls its own writes back, so a kind that keeps its own state row
   * records the outcome here). Never runs for an applied or a grant request.
   */
  settled?(tx: Tx, row: ApprovalRow, ctx: { deciderUserId: string }): Promise<void>;
  /** True when the request concerns private data: the decision note is then audited as its length only. */
  isPrivate?(tx: Tx, row: ApprovalRow): Promise<boolean>;
  /**
   * `grant` kinds only (07.5, P-06): what the decision's card-action turn carries besides the decision. The turn is
   * delivered for the human the request was made for (never the decider); `grant` (sent on `approved` only) tells the
   * bot the one call it may now make; `sourceTainted` = the requesting turn had read untrusted content, so the re-run
   * turn starts tainted (the grant lifts taint for its one claimed call only). Asked with the decided row.
   */
  cardTurn?(tx: Tx, row: ApprovalRow): Promise<ApprovalCardTurn | null>;
}

/** What a kind's `card` hook composes (07.2) plus the 07.5 button switches. */
export interface ApprovalCardContent {
  card: AgentCardInput;
  warnings?: string[];
  /** Default true: the card offers Approve / Deny in place. */
  inlineDecision?: boolean;
  labels?: { approve?: string; deny?: string; open?: string };
  /**
   * 07.5 (UI-SPEC Surface 3): the card's kind. Default `approval`; a Work Zone proposal is a `work_zone` card (its header
   * reads "Work Zone"); 07.6 (Surface 5): a bot's automation proposal is an `automation` card; 07.19 (D-09, D-26): the
   * HR month confirm is an `hr` card (platform-only); 07.26 (D-06): the `memory.profile` kind's card is the `profile`
   * card (platform-only); 07.27 (D-11): `skill.save` mirrors its decision on the `skill_draft` card (platform-only).
   * The service still owns the status and the decision actions.
   */
  cardKind?:
    | "approval"
    | "work_zone"
    | "automation"
    | "hr"
    | "profile"
    | "skill_draft"
    | "work_project"
    | "work_project_update";
}

/** The kind-composed fields of a card's approval link (`ApprovalKind.link`). */
export type ApprovalCardLink = Pick<
  AgentCardApprovalLink,
  | "privateReview"
  | "display"
  | "useBy"
  | "waitingFor"
  | "actionFields"
  | "account"
  | "deviceId"
  | "resultRoute"
  | "blocked"
  | "browser"
  | "edited"
>;

/** What a grant kind adds to the re-run turn of a decision (`ApprovalKind.cardTurn`). */
export interface ApprovalCardTurn {
  grant?: { tool: string; arguments: string; useBy: string };
  sourceTainted?: boolean;
  /**
   * 07.8-25 (D-13, P-18): the requesting turn had used a member's sign-in (`agent_turns.member_data`), so the re-run
   * turn has member data from its start and D-13's approvals keep applying to it.
   */
  sourceMemberData?: boolean;
  /**
   * 07.16 D-20 (code review CR-02): the requesting turn read a Work Zone session's output
   * (`agent_turns.session_output_read`), so the re-run turn starts with that mark; the grant lifts it for its one call.
   */
  sourceSessionOutputRead?: boolean;
}

export interface ApprovalRegistry {
  register(kind: ApprovalKind): void;
  get(kind: string): ApprovalKind | undefined;
  kinds(): string[];
}

/** An in-memory registry per service instance. Refuses anything that would make a kind ambiguous or unsafe. */
export function createApprovalRegistry(): ApprovalRegistry {
  const kinds = new Map<string, ApprovalKind>();
  return {
    register(k) {
      if (!ApprovalKindId.safeParse(k.kind).success) throw new Error(`invalid approval kind id "${k.kind}"`);
      if (kinds.has(k.kind)) throw new Error(`approval kind "${k.kind}" is already registered`);
      if (k.mode === "server_apply" && !k.apply) {
        throw new Error(`approval kind "${k.kind}" is server_apply but has no apply hook`);
      }
      if (k.mode === "grant" && k.apply) {
        throw new Error(`approval kind "${k.kind}" is a grant and must not have an apply hook`);
      }
      if (!Number.isSafeInteger(k.ttlMs) || k.ttlMs <= 0) {
        throw new Error(`approval kind "${k.kind}" needs a positive integer ttlMs`);
      }
      if (!k.resourceType) throw new Error(`approval kind "${k.kind}" needs a resourceType`);
      kinds.set(k.kind, k);
    },
    get: (kind) => kinds.get(kind),
    kinds: () => [...kinds.keys()],
  };
}
