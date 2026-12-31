import {
  type AgentCardActionEvent,
  AgentCardParams,
  AgentChannelEventTypes,
  AgentChannelPatchCard,
  AgentChannelPatchCardResponse,
  AgentChannelPostCard,
  AgentChannelPostCardResponse,
  BUILTIN_TOOLS,
  type CardActionComputer,
  cellTopic,
  connectOwnApiSentence,
  connectText,
  isFlatKind,
  type ModelRef,
  type TurnOriginKind,
} from "@ocw/contracts";
import {
  type AfterCommit,
  agentTurns,
  approvalRequests,
  conversations,
  messageCards,
  messages,
  type Tx,
  tenantOf,
  toolCallApprovals,
} from "@ocw/db";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { App, Core } from "../../core";
import type { AgentMention, CardAction, PostAgentMessageInput } from "../../lib/chat-agent-bridge";
import { badRequest, HttpError, notFound } from "../../lib/errors";
import { findAgent } from "../agent";
import { BOT_TURN_KINDS, createConversationAccess, patchCard } from "../chat";
import type { MemoryService } from "../memory";
import { createPermissionService, memberDirectory, type PermissionService } from "../organization";
import { cellOf } from "./auth";
import {
  automationInactive,
  lockRunAndAutomation,
  markRunAnswered,
  runAnchorTrigger,
} from "./automation-runs";
import { notifyCardFollowers } from "./card-followers";
import { recordChainReply } from "./chains";
import { buildMentionEvents } from "./mentions";
import { routeHelperDecision } from "./subagent-return";

/**
 * Agent Cards on the Agent Channel API (AGENT-04, D-07, P-11). The cell posts a typed card where its agent may post a
 * message (`POST /cards`, the same chat path, rules and idempotency as `POST /messages`, with the card's summary as the
 * body) and updates it in place (`PATCH /cards/:messageId`: only the posting agent, optimistic version). Card content
 * is untrusted model output: the contract bounds every field and refuses any Open target that is not an internal app
 * route. Audits carry ids, kind and status only.
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const cellRoute = { config: { authz: "cell" as const } };

async function getConversation(tx: Tx, conversationId: string) {
  const [conv] = await tx.select().from(conversations).where(eq(conversations.id, conversationId));
  if (!conv) throw notFound("Conversation not found", "conversation_not_found");
  return conv;
}

/** 403 `no_trigger`: the post answers no live turn of this agent in this conversation. */
export const noTrigger = () =>
  new HttpError(403, "no_trigger", "This post does not answer a delivered turn of this agent here");

export interface ReplyTarget {
  usedSandbox: boolean;
  /** The thread root, normalised to its root (single-level threads). */
  root: string | null;
  /** The human of the delivered turn the post answers (`agent_turns.user_id`); chat re-checks they still read. */
  onBehalfOf: string;
  /**
   * Phase 07.6 (D-08, P-03): the automation run whose anchor the turn was delivered on, or null. The first accepted post
   * for it marks the run answered (`postForTurn`).
   */
  runId: string | null;
  /**
   * Phase 07.23 (D-07, R8): the origin of the turn the post answers, as its `agent_turns` row recorded it at delivery,
   * stored on the post (`PostAgentMessageInput.origin`). Server state only: never anything the cell sends.
   */
  origin: { kind: TurnOriginKind; refId: string | null; turnEventId: string };
}

/** 409 `turn_stopped` (07.23 D-09): a person stopped the turn the post answers, so nothing more is posted for it. */
export const turnStopped = () => new HttpError(409, "turn_stopped", "This turn was stopped");

/**
 * Why a post has no reply target: no live turn (403), the run it answers lost its automation (409), or a person stopped
 * the turn (409, 07.23 D-09).
 */
export type ReplyRefusal = { refused: "no_trigger" | "automation_inactive" | "turn_stopped" };

/** The reply target, or the refusal as its HTTP error (thrown after the checking transaction committed its audit). */
export function replyTargetOrThrow(check: ReplyTarget | ReplyRefusal): ReplyTarget {
  if ("refused" in check) {
    if (check.refused === "automation_inactive") throw automationInactive();
    if (check.refused === "turn_stopped") throw turnStopped();
    throw noTrigger();
  }
  return check;
}

/**
 * Posts an agent's message for a resolved reply target (the chat path, rules and audit of `postAgentMessage`). For a run
 * anchor's turn the post and the run's `answered` share one transaction (P-03): a reply that chat refuses (the run-as
 * person no longer reads the conversation, confused deputy) leaves the run as it was.
 */
export async function postForTurn(
  core: Core,
  ctx: { organizationId: string; userId: string },
  target: ReplyTarget,
  input: PostAgentMessageInput,
): Promise<{ messageId: string; created: boolean; cardVersion?: number }> {
  const { runId } = target;
  if (!runId) return core.chatAgent.postAgentMessage(ctx, input);
  return core.db.withTenant(ctx, async (tx) => {
    // The run and its automation before the post takes any stream (07.6 review A MD-01): the lock order of every
    // writer of both rows, so this never deadlocks with a fire of the same automation in the same conversation.
    await lockRunAndAutomation(tx, runId);
    const result = await core.chatAgent.postAgentMessageIn(tx, input);
    if (result.created) await markRunAnswered(tx, { core }, runId);
    return result;
  });
}

/**
 * The delivered turn a post answers (`agent_turns`, written at delivery; RLS keeps it to the cell's organization): the
 * turn named by `eventId`, which must be this agent's, in this conversation, and (when the post names one) for the
 * message it replies to; or, for older cells that send no `eventId`, the latest turn of this agent delivered for
 * `inReplyToMessageId` in this conversation. Null when there is none.
 */
async function findTurn(
  tx: Tx,
  body: {
    agentId: string;
    conversationId: string;
    inReplyToMessageId?: string | undefined;
    eventId?: string | undefined;
  },
): Promise<{
  eventId: string;
  userId: string;
  messageId: string;
  originKind: TurnOriginKind;
  sandboxCalls: number;
  originRef: string | null;
  stoppedAt: string | null;
  tools: string[];
} | null> {
  const cols = {
    eventId: agentTurns.eventId,
    userId: agentTurns.userId,
    agentId: agentTurns.agentId,
    conversationId: agentTurns.conversationId,
    messageId: agentTurns.messageId,
    originKind: agentTurns.originKind,
    sandboxCalls: agentTurns.sandboxCalls,
    originRef: agentTurns.originRef,
    stoppedAt: agentTurns.stoppedAt,
    tools: agentTurns.tools,
  };
  if (body.eventId) {
    const [t] = await tx
      .select(cols)
      .from(agentTurns)
      .where(and(eq(agentTurns.eventId, body.eventId), isNull(agentTurns.privateKind)));
    if (!t || t.agentId !== body.agentId || t.conversationId !== body.conversationId) return null;
    if (body.inReplyToMessageId && body.inReplyToMessageId !== t.messageId) return null;
    return t;
  }
  if (!body.inReplyToMessageId) return null;
  const [t] = await tx
    .select(cols)
    .from(agentTurns)
    .where(
      and(
        eq(agentTurns.agentId, body.agentId),
        eq(agentTurns.conversationId, body.conversationId),
        eq(agentTurns.messageId, body.inReplyToMessageId),
        isNull(agentTurns.privateKind),
      ),
    )
    .orderBy(desc(agentTurns.createdAt))
    .limit(1);
  return t ?? null;
}

/**
 * Where an agent's post lands and for whom (shared by `POST /messages` and `POST /cards`): the thread root normalised to
 * its root (single-level threads; it must belong to the conversation, 400 otherwise) and the human of the live turn the
 * post answers (`findTurn`). Every post needs that trigger: none → audited `agent.message.refused` and null (the route
 * answers 403 `no_trigger` after this transaction commits, so the audit row stays). Chat then checks the agent and that
 * the turn's human (and a replied-to human) may still read the conversation.
 */
export async function resolveReplyTarget(
  tx: Tx,
  core: Core,
  body: {
    agentId: string;
    conversationId: string;
    threadRootMessageId: string | null;
    inReplyToMessageId?: string | undefined;
    eventId?: string | undefined;
  },
  refusal: { route: "messages" | "cards"; sessionId: string },
): Promise<ReplyTarget | ReplyRefusal> {
  const conv = await getConversation(tx, body.conversationId);
  let root: string | null = null;
  if (body.threadRootMessageId) {
    const [m] = await tx
      .select({ id: messages.id, threadId: messages.threadId, conversationId: messages.conversationId })
      .from(messages)
      .where(eq(messages.id, body.threadRootMessageId));
    const inScope =
      m && (m.conversationId === conv.id || (conv.kind === "thread" && conv.rootMessageId === m.id));
    if (!m || !inScope) {
      throw badRequest("The thread root does not belong to this conversation", "invalid_thread_root");
    }
    // Single-level threads: a reply's root is its thread root.
    root = m.threadId ?? m.id;
  }
  const refuse = async (reason: ReplyRefusal["refused"]): Promise<ReplyRefusal> => {
    // Ids only: never the text or the card.
    await core.audit.record(tx, {
      action: "agent.message.refused",
      resourceType: "conversation",
      resourceId: conv.id,
      result: "denied",
      actorKind: "agent",
      actorId: body.agentId,
      agentId: body.agentId,
      clientKind: "agent",
      sessionId: refusal.sessionId,
      metadata: {
        reason,
        route: refusal.route,
        conversationId: conv.id,
        eventId: body.eventId ?? null,
        inReplyToMessageId: body.inReplyToMessageId ?? null,
      },
    });
    return { refused: reason };
  };
  const turn = await findTurn(tx, body);
  if (!turn) return refuse("no_trigger");
  // 07.23 (D-09): a person stopped this turn; whatever it still produces is discarded (audited, never stored).
  if (turn.stoppedAt) return refuse("turn_stopped");
  // ADR-0157: a watch speaks only through its report, where the API decides what its owner hears.
  if (turn.tools.includes(BUILTIN_TOOLS.watchReport)) return refuse("no_trigger");
  // Phase 07.6 (D-08, P-03): the one trigger automations add. A turn delivered on a run's anchor is the run-as person's
  // (chat re-checks that they still read the conversation); once the automation is deleted nothing more is posted for it.
  const run = await runAnchorTrigger(tx, turn.messageId);
  if (run && !run.automationActive) return refuse("automation_inactive");
  return {
    root,
    onBehalfOf: run?.runAsUserId ?? turn.userId,
    usedSandbox: turn.sandboxCalls > 0,
    runId: run?.automationActive ? run.runId : null,
    origin: { kind: turn.originKind, refId: turn.originRef, turnEventId: turn.eventId },
  };
}

/**
 * The agent the cell acts as must be one of its own (the same check as `POST /typing`): the cell's organization is
 * its tenant (one cell per organization), so RLS hides every other organization's bot; a deleted or unknown id is
 * missing too. Runs first in both card routes, before anything about the conversation or the card is revealed.
 */
async function assertCellAgent(tx: Tx, agentId: string): Promise<void> {
  if (!(await findAgent(tx, agentId))) throw notFound("Agent not found in this cell", "agent_not_found");
}

/** `chat_unavailable` when the chat module is not part of this server (the bridge has no poster). */
/**
 * 07.41 review IN-07: what the turn that continues a `connect` card says, in the request's language (English when the
 * caller did not say): the person connected the service (as the account, when it has a label), or only picked an
 * account they already had. The service and the label only.
 */
function connectedSentence(connected: NonNullable<CardAction["connected"]>, name: string): string {
  const language = connected.language ?? "en";
  const vars = { name, service: connected.service, label: connected.label ?? "" };
  if (connected.chose && connected.label) return connectText(language, "turn_chose_account", vars);
  return connectText(language, connected.label ? "turn_connected_as" : "turn_connected", vars);
}

function chatUnavailable(err: unknown): never {
  if (err instanceof Error && err.message.includes("has not provided")) {
    throw new HttpError(503, "chat_unavailable", "Chat is not available on this server");
  }
  throw err;
}

/** Stored payload; `seq` is injected by the gateway when the frame is sent. */
type StoredCardAction = Omit<AgentCardActionEvent, "seq">;

/**
 * Delivers a reader's decision to the card's agent (P-11), inside the decision transaction: the event is built like a
 * mention of the agent on the card's message (`buildMentionEvents`: live member agent, attributed history, roster,
 * `turnPolicy` for the deciding human, so daily limits apply) with the deciding human as author and the server sentence
 * "<actor> approved|denied “<title>”" (plus `: “<note>”` when the decider wrote one) as text, in the card's thread (flat where the conversation is flat), then appended
 * to `cell:<org>` as `agent.card_action.v1`. No event when none is produced (disabled agent, daily limit, a turn human
 * who does not read the conversation): the decision stands either way.
 *
 * Phase 07.5 (P-06): a grant approval's re-run is delivered for `turnUserId` (the asker: author, `agent_turns.user_id`,
 * tools and limits), only while that human still reads the conversation; the sentence keeps the decider's name and the
 * payload names them in `decidedBy` and carries the `grant`. `tainted` marks the new turn rows before the append.
 */
export async function emitCardAction(
  core: Core,
  tx: Tx,
  a: CardAction,
  opts: {
    after?: AfterCommit;
    perms?: PermissionService;
    modelLabel?: ((ref: ModelRef) => string) | undefined;
    /** Authorized owner return. The approval card or the original request anchors this one delivery. */
    privateReturn?: { eventId: string; agentId: string };
    /** Memory files in the card-action turn (07.2-11), like a mention's. */
    memory?: MemoryService | undefined;
  } = {},
): Promise<void> {
  if (!opts.privateReturn && (await routeHelperDecision(tx, core, a.messageId))) return;
  const requestId = opts.privateReturn ? null : await personRequestOf(tx, a.messageId);
  let resumed: string | null = null;
  if (requestId) {
    const { organizationId, userId } = tenantOf(tx);
    const owner = a.turnUserId ?? a.actorUserId;
    // ADR-0151: the request is its two people's alone. When a reviewer decided, its owner's own transaction resumes it.
    if (userId !== owner) {
      const { after } = opts;
      after?.(async () => {
        await core.db.withTenant({ organizationId, userId: owner }, (own) =>
          emitCardAction(core, own, a, { ...opts, after: undefined }),
        );
      });
      return;
    }
    resumed = (await core.personRequests?.resume(tx, requestId)) ?? null;
    if (!resumed) return;
    // A note to one's own agent ("no, we let him go on Friday") must not reach a run whose answer a colleague reads.
    a = { ...a, note: undefined };
  }
  const [card] = opts.privateReturn
    ? [
        {
          messageId: a.messageId,
          agentId: opts.privateReturn.agentId,
          kind: "approval" as const,
          title: "Reviewed web request",
        },
      ]
    : await tx.select().from(messageCards).where(eq(messageCards.messageId, a.messageId)).limit(1);
  if (!card) return;
  const [message] = await tx.select().from(messages).where(eq(messages.id, a.messageId)).limit(1);
  if (!message || message.deletedAt) return;
  const [conv] = await tx
    .select()
    .from(conversations)
    .where(eq(conversations.id, message.conversationId))
    .limit(1);
  if (!conv) return;
  const { organizationId } = tenantOf(tx);
  const directory = await memberDirectory(tx);
  const name = directory.get(a.actorUserId)?.displayName ?? "Former member";
  // P-06: a grant's re-run belongs to the human it was asked for; every other decision's turn to the decider. That
  // human must read the conversation the bot would answer in: a removed requester, or a decider who decided from
  // /approvals without reading the card's conversation (WINDOWS #204: the bot's reply would be refused and the turn
  // metered for nothing). Otherwise nothing is delivered and the decision stands. Never another human instead.
  const turnUserId = a.turnUserId ?? a.actorUserId;
  if (
    !directory.get(turnUserId) ||
    !(await createConversationAccess(core).isReadable(tx, turnUserId, conv.id, { kinds: BOT_TURN_KINDS }))
  ) {
    return;
  }
  const authorName = directory.get(turnUserId)?.displayName ?? "Former member";
  // 07.23 (D-02, D-16): flat kinds (DMs, group DMs, AI chats, agent chats) answer on the card itself, never in a thread.
  const flat = isFlatKind(conv.kind);
  const mention: AgentMention = {
    ...(opts.privateReturn
      ? { eventId: opts.privateReturn.eventId, taintedAtStart: a.tainted === true }
      : {}),
    // The re-run is another run of the same request: the same closed tools, the same answer path.
    ...(requestId && resumed
      ? {
          eventId: resumed,
          trigger: "person_request" as const,
          origin: { kind: "person_request" as const, ref: requestId },
          taintedAtStart: true,
        }
      : {}),
    organizationId,
    conversationId: conv.id,
    threadRootId: flat ? message.id : (message.threadId ?? message.id),
    messageId: message.id,
    agentIds: [card.agentId],
    author: { kind: "user", id: turnUserId, displayName: authorName },
    // A decision note is human-authored text: quoted after the server sentence, never reworded (UI-SPEC R4). A sign-in
    // card's outcome is said in words (07.8-21): the host only.
    // 07.41 (D-02 station 8): a finished connect is said in words too: the service and the account label only.
    body: opts.privateReturn
      ? "A reviewed web request is ready."
      : a.apiDraft && card.kind === "connect"
        ? `${connectOwnApiSentence(a.apiDraft.language, a.apiDraft.unreviewed)} (request: ${a.apiDraft.requestId})`
        : a.connected && card.kind === "connect"
          ? connectedSentence(a.connected, name)
          : a.computer && card.kind === "computer"
            ? computerSentence(a.computer, name)
            : !a.signIn && !a.decidedBy && a.turnUserId
              ? "The action review is complete."
              : a.signIn
                ? signInSentence(a.signIn, name)
                : `${name} ${a.outcome} “${card.title}”${a.note ? `: “${a.note}”` : ""}`,
    createdAt: new Date().toISOString(),
    delivery: flat ? "dm" : "thread",
  };
  const events = await buildMentionEvents(tx, mention, {
    core,
    perms: opts.perms ?? createPermissionService(core),
    ...(opts.after ? { after: opts.after } : {}),
    modelLabel: opts.modelLabel,
    memory: opts.memory,
  });
  // Taint never escapes through a re-run (T-07.5-06-07): the turn rows written for these events start tainted, in this
  // transaction, before any event is appended, so the cell can never act on an untainted re-run.
  // D-13 (07.8-25): a re-run of a turn that used a member's sign-in has member data from its start, likewise.
  // 07.16 D-20 (CR-02): a re-run of a turn that read a Work Zone session's output keeps that mark, likewise.
  if ((a.tainted || a.memberData || a.sessionOutputRead) && events.length > 0) {
    await tx
      .update(agentTurns)
      .set({
        ...(a.tainted ? { tainted: true } : {}),
        ...(a.memberData ? { memberData: true } : {}),
        ...(a.sessionOutputRead ? { sessionOutputRead: true } : {}),
      })
      .where(
        inArray(
          agentTurns.eventId,
          events.map((ev) => ev.eventId),
        ),
      );
  }
  // Nothing was delivered (the daily limit, an agent switched off): its owner has the request back, never a silent wait.
  if (requestId && resumed && events.length === 0) {
    const { userId } = tenantOf(tx);
    const run = { organizationId, userId: userId ?? turnUserId, requestId, eventId: resumed };
    opts.after?.(() => core.personRequests?.runDone({ ...run, outcome: "failed" }));
  }
  for (const ev of events) {
    const payload: StoredCardAction = {
      ...ev,
      type: AgentChannelEventTypes.cardAction,
      cardAction: {
        messageId: card.messageId,
        kind: card.kind,
        title: card.title,
        outcome: a.outcome,
        ...(a.decidedBy ? { decidedBy: a.decidedBy } : {}),
        ...(a.grant && a.outcome === "approved" ? { grant: a.grant } : {}),
        // 07.5-11: the note as a field (the sentence still quotes it) and a failed apply's code.
        ...(a.note ? { note: a.note } : {}),
        ...(a.resultCode && a.outcome === "approved" ? { resultCode: a.resultCode.slice(0, 64) } : {}),
        ...(a.signIn && card.kind === "browser" ? { signIn: a.signIn } : {}),
        // The service and the label only: the sentence's language and kind stay on this side.
        ...(a.connected && card.kind === "connect"
          ? { connected: { service: a.connected.service, label: a.connected.label } }
          : {}),
        ...(a.computer && card.kind === "computer" ? { computer: a.computer } : {}),
      },
    };
    await core.realtime.appendEvent(
      tx,
      cellTopic(organizationId),
      AgentChannelEventTypes.cardAction,
      payload,
      {
        actorUserId: a.actorUserId,
      },
    );
  }
}

/** ADR-0188: what the person did on their sign-in card. What the bot does next is the tool's to say. */
function signInSentence({ status, host }: NonNullable<CardAction["signIn"]>, name: string): string {
  switch (status) {
    case "signed_in":
      return `${name} signed in to ${host}.`;
    case "skipped":
      return `${name} chose not to sign in to ${host}.`;
    case "answered":
      return `${name} answered the sign-in card for ${host}. Look at the page and say what comes next.`;
    case "changed":
      return `${name} answered the sign-in card for ${host}, but the page had changed and got nothing. Look at it again.`;
    case "handed_back":
      return `${name} gave the page of the sign-in to ${host} back. Look at it and say what comes next.`;
    case "look":
      return `The page of the sign-in to ${host} may have moved on. Look at it and say what comes next.`;
  }
}

/** ADR-0185: what the person did on the `computer` card, in words. */
const computerSentence = (c: CardActionComputer, name: string): string =>
  c.project
    ? `${name} chose a folder on “${c.deviceName}”. It is now their project “${c.project.name}”.`
    : `${name} connected the computer “${c.deviceName}”.`;

/** The colleague's request whose run asked for this approval, or null for any other card (ADR-0151). */
async function personRequestOf(tx: Tx, cardMessageId: string): Promise<string | null> {
  const [row] = await tx
    .select({ requestId: agentTurns.originRef })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .innerJoin(agentTurns, eq(agentTurns.eventId, toolCallApprovals.eventId))
    .where(
      and(eq(approvalRequests.cardMessageId, cardMessageId), eq(agentTurns.originKind, "person_request")),
    )
    .limit(1);
  return row?.requestId ?? null;
}

/** Registers the chat → agent-channel card decision handler (the bridge keeps chat from importing this module). */
export function registerCardActionHandler(
  core: Core,
  opts: {
    privateReturn?: (tx: Tx, a: CardAction) => Promise<boolean>;
    perms: PermissionService;
    modelLabel?: ((ref: ModelRef) => string) | undefined;
    memory?: MemoryService | undefined;
  },
): void {
  const { privateReturn, ...delivery } = opts;
  core.chatAgent.onCardAction(async (tx, action, after) => {
    if (privateReturn && (await privateReturn(tx, action))) return;
    await emitCardAction(core, tx, action, { ...delivery, after });
  });
}

/** Registers `POST /cards` and `PATCH /cards/:messageId` on the bearer-authenticated Agent Channel scope. */
export function registerCardRoutes(app: App, ctx: { core: Core }): void {
  const { core } = ctx;
  const access = createConversationAccess(core);

  app.post(
    "/cards",
    {
      ...cellRoute,
      schema: {
        tags,
        security: bearer,
        body: AgentChannelPostCard,
        response: { 200: AgentChannelPostCardResponse, 201: AgentChannelPostCardResponse },
      },
    },
    async (req, reply) => {
      const cell = cellOf(req);
      const body = req.body;
      const check = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: null },
        async (tx) => {
          await assertCellAgent(tx, body.agentId);
          return resolveReplyTarget(
            tx,
            core,
            {
              agentId: body.agentId,
              conversationId: body.conversationId,
              threadRootMessageId: body.threadRootId,
              inReplyToMessageId: body.inReplyToMessageId,
              eventId: body.eventId,
            },
            { route: "cards", sessionId: `cell:${cell.credentialId}` },
          );
        },
      );
      const target = replyTargetOrThrow(check);
      const eventId = body.eventId;
      // Chat decides exactly as for a message (agent principal, membership, confused deputy for the turn's human, flat
      // conversations), stores the message and its card in one transaction and audits `agent_card.posted`.
      const result = await postForTurn(
        core,
        { organizationId: cell.organizationId, userId: target.onBehalfOf },
        target,
        {
          agentId: body.agentId,
          conversationId: body.conversationId,
          threadRootId: target.root,
          body: body.card.summary,
          idempotencyKey: body.idempotencyKey,
          inReplyToMessageId: body.inReplyToMessageId,
          onBehalfOfUserId: target.onBehalfOf,
          card: body.card,
          // 07.23 (D-07): the card says where its turn came from, as the turn's row recorded it.
          origin: target.origin,
          // 07.7 (D-15, P-09): a card can be a chain turn's first post, so its hop's answer at turn-done.
          ...(eventId
            ? { onInserted: (tx: Tx, messageId: string) => recordChainReply(tx, { eventId, messageId }) }
            : {}),
        },
      ).catch(chatUnavailable);
      reply.code(result.created ? 201 : 200);
      return { messageId: result.messageId, created: result.created, version: result.cardVersion ?? 1 };
    },
  );

  app.patch(
    "/cards/:messageId",
    {
      ...cellRoute,
      schema: {
        tags,
        security: bearer,
        params: AgentCardParams,
        body: AgentChannelPatchCard,
        response: { 200: AgentChannelPatchCardResponse },
      },
    },
    async (req) => {
      const cell = cellOf(req);
      const { agentId, patch } = req.body;
      return core.db.withTenant({ organizationId: cell.organizationId, userId: null }, async (tx) => {
        await assertCellAgent(tx, agentId);
        // RLS scopes the card to the cell's organization: another tenant's card is simply missing (404); a card of
        // another agent of this cell is 403 `not_card_author` (patchCard).
        const { before, after } = await patchCard(
          tx,
          { audit: core.audit, realtime: core.realtime },
          { messageId: req.params.messageId, agentId, patch },
        );
        await core.audit.record(tx, {
          action: "agent_card.updated",
          resourceType: "message",
          resourceId: after.messageId,
          actorKind: "agent",
          actorId: agentId,
          agentId,
          clientKind: "agent",
          metadata: {
            messageId: after.messageId,
            conversationId: after.conversationId,
            agentId,
            kind: after.kind,
            status: after.status,
            version: after.version,
          },
        });
        // Followers hear about status changes only (a fields, title or summary change notifies nobody).
        if (before.status !== after.status) {
          await notifyCardFollowers(
            tx,
            { core, access },
            { conversationId: after.conversationId, messageId: after.messageId, agentId },
          );
        }
        return { messageId: after.messageId, version: after.version };
      });
    },
  );
}
