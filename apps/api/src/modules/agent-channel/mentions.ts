import { randomUUID } from "node:crypto";
import {
  A2A_MAX_DEPTH,
  type AgentChannelAuthor,
  AgentChannelEventTypes,
  type AgentChannelHistoryEntry,
  type AgentChannelRosterEntry,
  type AgentMentionEvent,
  cellTopic,
  EventTypes,
  isDirectKind,
  isPrivateBotChat,
  type Mention,
  MessageInvokedSkill,
  type ModelRef,
  principalMentions,
  type TurnOriginKind,
} from "@ocw/contracts";
import {
  type AfterCommit,
  agents,
  botChatQueue,
  conversationMembers,
  conversations,
  messages,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { AgentMention } from "../../lib/chat-agent-bridge";
import { agentDirectory, onboardingBlocksFor } from "../agent";
import { answerModelsOf, audienceOf, parseSkillInvocation, participantsOf } from "../ai-chat";
import { type AttachmentRow, attachmentRowsForMessages } from "../artifact";
import { importReviewFor } from "../assistant-import";
import {
  claimChannelNotice,
  effectiveCapabilities,
  loadPolicy,
  readCapabilities,
  recordLimitReached,
  turnPolicy,
} from "../bot-capabilities";
import {
  aboutContextFor,
  agentChatOf,
  convTopic,
  loadDirectory,
  REPLY_MODE_PER_MINUTE,
  reactionSignalsInHistory,
  resolveChatTurnModel,
  toMessage,
} from "../chat";
import type { HrAgentService } from "../hr";
import { personTimeZone } from "../identity";
import { availableRoots } from "../local-folders";
import type { MemoryService } from "../memory";
import { createPermissionService, memberDirectory, type PermissionService } from "../organization";
import { recordSkillUse, skillListingForTurn } from "../skills";
import { workZoneOfferFor } from "../work-session";
import { consultTargets } from "./agent-message";
import { messageScopeFilter } from "./attachment-access";
import { botConversationOf, requestCompaction } from "./compact";
import { folderAudience } from "./folder-turn";
import { inboundRooted, runLogTainted } from "./inbound-origin";
import { conversationAudience } from "./memory-files";
import { type Invocation, narrowByAllowedTools, resolveInvocation } from "./skill-invoke";
import { markProcessesReported, scopeTaskOffer, taskOfferFor } from "./task-offer";

/** Bounded thread context per mention (A2.2). */
export const HISTORY_LIMIT = 50;

/** Stored payload; `seq` is injected by the gateway when the frame is sent. */
export type StoredMention = Omit<AgentMentionEvent, "seq">;

const toIso = (v: string) => new Date(v).toISOString();

/**
 * Registers the chat → agent-channel mention handler. It runs INSIDE the chat message transaction, so a
 * mention is delivered iff the message commits. For every mentioned agent that is live, not disabled and a
 * member of the conversation (or of its parent channel), it appends one `agent.mention.v1` event to the
 * cell stream `cell:<orgId>` with server-resolved identity: author id + display name, roster, and the
 * thread history (current message excluded). Nothing is taken from message text. Every event carries the
 * effective `turn` for this bot and this human (D-07), recorded in `agent_turns` in the same transaction.
 * A bot at its daily limit gets no event; it answers with a notice posted after commit (D-11).
 */
export function registerMentionHandler(
  core: Core,
  opts: { modelLabel?: (ref: ModelRef) => string; memory?: MemoryService; hr?: HrAgentService | null } = {},
) {
  const perms = createPermissionService(core);
  // 07.27-30 (D-32): a typed `/compact` in an agent chat or a bot DM is the menu's compaction request (decided the same
  // way, refusing the same people at the same times); anywhere else it stays an ordinary message (null).
  core.chatAgent.registerCompactCommand(async (tx, req, conversationId) => {
    if (!(await botConversationOf(tx, conversationId))) return null;
    return requestCompaction(tx, core, perms, req, conversationId);
  });
  core.chatAgent.onAgentMention(async (tx, mention, after) => {
    const events = await buildMentionEvents(tx, mention, {
      core,
      perms,
      after,
      modelLabel: opts.modelLabel,
      memory: opts.memory,
      hr: opts.hr ?? null,
    });
    const { organizationId } = tenantOf(tx);
    for (const ev of events) {
      await core.realtime.appendEvent(tx, cellTopic(organizationId), AgentChannelEventTypes.mention, ev, {
        actorUserId: mention.author.kind === "user" ? mention.author.id : null,
      });
    }
  });
}

export async function buildMentionEvents(
  tx: Tx,
  mention: AgentMention,
  deps: {
    core: Core;
    perms: PermissionService;
    after?: AfterCommit;
    /** The chat model's label in an AI chat's history (06-10); absent = "AI assistant". */
    modelLabel?: ((ref: ModelRef) => string) | undefined;
    /** Memory files (07.2-11): absent = turns carry no memory. */
    memory?: MemoryService | undefined;
    /**
     * Phase 07.17.1.1.2 (D-04, PD-09): a `trigger: "task"` delivery of a bot at its daily limit calls this (once per bot)
     * instead of posting the generic limit notice; the task's caller stops the task with its own message.
     */
    onLimitReached?: ((agentId: string) => void) | undefined;
    /**
     * Phase 07.19 (D-30, research Pattern 2): the HR agent's offer. Asked only on a person's turn (a mention or reply
     * mode); absent = no turn carries the HR tools (every caller but the chat mention handler).
     */
    hr?: HrAgentService | null | undefined;
  },
): Promise<StoredMention[]> {
  // MVP 0: only human-authored mentions reach the cell (no agent ↔ agent loops).
  if (mention.author.kind !== "user") return [];
  const agentIds = [...new Set(mention.agentIds)];
  if (agentIds.length === 0) return [];
  const { organizationId } = tenantOf(tx);

  const [conv] = await tx.select().from(conversations).where(eq(conversations.id, mention.conversationId));
  if (!conv) return [];
  const [parent] = conv.parentConversationId
    ? await tx.select().from(conversations).where(eq(conversations.id, conv.parentConversationId))
    : [];
  const scope = [conv.id, ...(parent ? [parent.id] : [])];

  const memberRows = await tx
    .select()
    .from(conversationMembers)
    .where(inArray(conversationMembers.conversationId, scope));
  const agentMembers = new Set(memberRows.filter((m) => m.memberKind === "agent").map((m) => m.memberId));

  const targets = (
    await tx
      .select()
      .from(agents)
      .where(and(inArray(agents.id, agentIds), isNull(agents.deletedAt)))
  )
    .filter((a) => a.status !== "disabled" && agentMembers.has(a.id))
    // A stable order keeps row locks (the daily usage counters) in the same order across transactions.
    .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  if (targets.length === 0) return [];
  const replyMode = mention.trigger === "reply_mode";
  const delivered = replyMode ? await replyModeGate(tx, deps.core, mention, conv, targets) : targets;
  if (delivered.length === 0) return [];

  // ---- history (current message excluded), oldest first: the thread, or the whole DM / group DM / AI chat (D-04,
  // D-06, P-10: flat)
  const root = mention.threadRootId;
  const aiChat = conv.kind === "ai_chat";
  // 07.15 D-16: the same filter decides which files the turn may read or import (attachment-access.ts).
  const threadFilter = messageScopeFilter(conv, root);
  // 07.17 code review CR-01: a fan-out run anchors in its automation's long-lived run log thread (D-10), whose earlier
  // replies may echo outside content from earlier runs. The log is for people; the run turn reads no history, so its
  // clean start (ADR-0039 § 7) never carries another run's text.
  // ADR-0157: a watch's runs share one chat, so neither does a check read what earlier ones found.
  const fanOutRun =
    mention.trigger === "automation" && (mention.conversationOpen != null || mention.watchRun === true);
  // ADR-0151: a run about a colleague's request reads that request and nothing else of its owner's chat; the latest
  // exchanges between the two people travel in its own block.
  const requestRun = mention.origin?.kind === "person_request";
  // ADR-0198: a wake of Pulse is told its facts, the last exchanges included, in its own block.
  const pulseRun = mention.origin?.kind === "pulse";
  if (pulseRun && !mention.pulse) return [];
  const historyRows =
    fanOutRun || requestRun || pulseRun
      ? []
      : (
          await tx
            .select()
            .from(messages)
            // Deleted text never reaches a model (Pitfall 8): tombstones are not history.
            .where(and(threadFilter, ne(messages.id, mention.messageId), isNull(messages.deletedAt)))
            .orderBy(
              isPrivateBotChat(conv.kind)
                ? desc(
                    // The displayed order is (stream sequence, delivery position). An answer comes
                    // before all dispatches anchored to it, including any number of silent turns.
                    sql`coalesce(
                    (select array[${botChatQueue.shownAfterSeq}, ${botChatQueue.position}]
                       from ${botChatQueue}
                       where ${botChatQueue.messageId}=${messages.id} and ${botChatQueue.shownAfterSeq} is not null),
                    array[${messages.seq}, 0]
                  )`,
                  )
                : desc(messages.createdAt),
              desc(messages.seq),
            )
            .limit(HISTORY_LIMIT)
        ).reverse();

  const users = await memberDirectory(tx);
  const agentIdsNeeded = [
    ...new Set([
      ...memberRows.filter((m) => m.memberKind === "agent").map((m) => m.memberId),
      ...historyRows.filter((m) => m.authorKind === "agent" && m.authorId).map((m) => m.authorId as string),
    ]),
  ];
  const agentsById = await agentDirectory(tx, agentIdsNeeded);
  // Phase 07.27 (D-21, D-22): who reads this conversation, for each bot's skill listing below (read once per call).
  const skillAudience = await conversationAudience(tx, { conversationId: conv.id });

  const authorOf = (kind: "user" | "agent" | "system", id: string | null): AgentChannelAuthor | null => {
    if (!id) return null;
    if (kind === "user") return { kind, id, displayName: users.get(id)?.displayName ?? "Former member" };
    if (kind === "agent") return { kind, id, displayName: agentsById.get(id)?.name ?? "Deleted bot" };
    return { kind, id, displayName: "System" };
  };

  // P-10: in an AI chat the chat model's answers (agent rows without an author) are a principal of their own, named
  // after the model that wrote them; never a person, never a bot of the directory.
  const answerModels = aiChat
    ? await answerModelsOf(
        tx,
        historyRows.filter((m) => m.authorKind === "agent" && !m.authorId).map((m) => m.id),
      )
    : new Map<string, ModelRef>();
  const modelAuthor = (messageId: string): AgentChannelAuthor => {
    const ref = answerModels.get(messageId);
    const label = ref && deps.modelLabel ? deps.modelLabel(ref) : null;
    return { kind: "system", id: conv.id, displayName: label ? `AI assistant (${label})` : "AI assistant" };
  };

  const threadHistory: AgentChannelHistoryEntry[] = [];
  for (const m of historyRows) {
    const modelAnswer = aiChat && m.authorKind === "agent" && !m.authorId;
    // An answer still streaming (or that never produced text) has nothing to show yet.
    if (modelAnswer && m.body.trim() === "") continue;
    const author = modelAnswer ? modelAuthor(m.id) : authorOf(m.authorKind, m.authorId);
    if (!author) continue;
    threadHistory.push({ id: m.id, author, text: m.body, createdAt: toIso(m.createdAt) });
  }

  // ---- roster: conversation members (users with org role, agents with handle) + the author. An AI chat's roster is
  // its participants (P-09: owner and the humans who can still read it, then member agents).
  const roster: AgentChannelRosterEntry[] = [];
  const seen = new Set<string>();
  if (aiChat) {
    for (const p of await participantsOf(tx, conv.id)) {
      seen.add(`${p.kind}:${p.id}`);
      roster.push(
        p.kind === "user"
          ? { kind: "user", id: p.id, displayName: p.displayName, ...(p.orgRole ? { role: p.orgRole } : {}) }
          : {
              kind: "agent",
              id: p.id,
              displayName: p.displayName,
              ...(p.handle ? { handle: p.handle } : {}),
            },
      );
    }
  }
  for (const m of aiChat ? [] : memberRows) {
    const key = `${m.memberKind}:${m.memberId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (m.memberKind === "user") {
      const u = users.get(m.memberId);
      if (u) roster.push({ kind: "user", id: u.userId, displayName: u.displayName, role: u.role });
    } else {
      const a = agentsById.get(m.memberId);
      if (a) roster.push({ kind: "agent", id: a.id, displayName: a.name, handle: a.username });
    }
  }
  if (!seen.has(`user:${mention.author.id}`)) {
    const u = users.get(mention.author.id);
    roster.push({
      kind: "user",
      id: mention.author.id,
      displayName: u?.displayName ?? mention.author.displayName,
      ...(u ? { role: u.role } : {}),
    });
  }

  // ---- structural mentions as stored on the message (same tx, so the row is visible)
  const [stored] = await tx
    .select({ mentions: messages.mentions })
    .from(messages)
    .where(eq(messages.id, mention.messageId));
  // A reply-mode turn carries the message's own mentions only: it never claims the bot was mentioned. Phase 07.17 (P4,
  // ADR-0027): only people and bots cross to the cell; a team mention never enters the event. Phase 07.24 (D-12): nor
  // does a question's answer, which reaches the asking bot without naming it.
  const principals = stored ? principalMentions(stored.mentions) : [];
  const answersQuestion = mention.answersQuestion ?? null;
  // Phase 07.25-29 (D-20): the file the question is about, set by chat from its reference row (never message text).
  const aboutFile = mention.aboutFile ?? null;
  const aboutContext =
    isPrivateBotChat(conv.kind) && (!mention.trigger || mention.trigger === "mention")
      ? await aboutContextFor(tx, deps.core, mention.messageId, mention.author.id)
      : [];
  const mentions: Mention[] =
    stored && (principals.length > 0 || replyMode || answersQuestion)
      ? principals
      : agentIds.map((id) => ({ kind: "agent" as const, id }));

  const author: AgentChannelAuthor = {
    kind: "user",
    id: mention.author.id,
    displayName: users.get(mention.author.id)?.displayName ?? mention.author.displayName,
  };
  // 07.23 (D-02): an agent chat is named by its chat row (the plugin labels it `Agent chat “<title>”`); the DM keeps its
  // own (unnamed) shape.
  const agentChat = conv.kind === "agent_chat" ? await agentChatOf(tx, conv.id) : null;
  const conversationName =
    conv.kind === "thread" && parent
      ? parent.name
      : conv.kind === "agent_chat"
        ? (agentChat?.title ?? null)
        : conv.name;

  // D-06, P-10: in an AI chat, scoped tools must be fine for everyone who reads the persona's answer.
  const audience = aiChat ? await audienceOf(tx, conv.id) : null;

  // Phase 07.6 (D-02, D-07, P-11): a run started by outside content starts tainted, and so does every turn that reads
  // outside content: a thread rooted in an inbound item (or a tainted run's anchor), or a flat conversation or thread
  // whose history window holds one. One lookup per mention, for every bot it reaches; a person's @mention included.
  // Phase 07.23 (D-14): the turn's taint carries into the opened chat: an agent chat opened by a tainted turn (or for an
  // inbound item) is stored `tainted`, and every turn in it starts tainted, whatever its history window still holds.
  // ADR-0198: a wake reads no history, and the module that woke it says whether what it is told came from outside.
  const agentChatTainted = agentChat?.tainted === true && !pulseRun;
  // ADR-0181: a mark that came with the chat, its history or the question answered is kept apart from one that this very
  // delivery brings (a transferred message, a file of someone else, an inbound thread): only the first is inherited.
  const [transferred] = (
    await tx.execute<{ now: boolean; before: boolean }>(
      // Destination trust outlives the receipt, edits and the history window. A channel has independent roots.
      sql`select app.transfer_untrusted(${conv.id},${aiChat ? null : (root ?? mention.messageId)}::uuid)
            or exists(select from app.message_file_refs r where r.root='shared' and r.conversation_id=${conv.id}
               and r.message_id=${mention.messageId}) as now,
          exists(select from app.message_file_refs r where r.root='shared' and r.conversation_id=${conv.id}
             and r.message_id in ${[mention.messageId, ...historyRows.map((m) => m.id)]}) as before`,
    )
  ).rows;
  const answered = mention.origin?.kind === "question_answer";
  const inheritedTaint =
    (answered && mention.taintedAtStart === true) ||
    historyRows.some(
      (m) =>
        m.originKind === "workspace_mcp" ||
        // ADR-0151: a colleague's request or answer is their words, in whoever's chat it lands.
        m.originKind === "person_request" ||
        (m.authorKind === "user" && m.clientKind === "agent"),
    ) ||
    agentChatTainted ||
    transferred?.before === true;
  const broughtTaint =
    (!answered && mention.taintedAtStart === true) ||
    transferred?.now === true ||
    (await inboundRooted(
      tx,
      root,
      historyRows.map((m) => m.id),
    )) ||
    // CR-01: a turn that reads a run log thread starts tainted once a run there read outside content.
    (!fanOutRun && (await runLogTainted(tx, root)));
  const taintedAtStart = pulseRun ? mention.taintedAtStart === true : inheritedTaint || broughtTaint;
  // D-12: an automation run's turn has nobody present (no browser tools); a person's message never is one. Phase 07.7
  // (D-13): neither has a consult hop turn (the question to a consulted bot, the answer back to the asker). Phase 07.16
  // (D-09): nor a Work Zone wake (the bot hears about its session; nobody is there to watch a browser). Phase 07.17
  // (D-04, PD-09): nor an item a fan-out run opened (its own turn, delivered by the item worker). Phase 07.17.1.1.2
  // (D-09): nor a continuation of the bot's long task (nobody watches it), for the browser only: see `listsFiles`.
  const workSessionWake = mention.trigger === "work_session";
  const automationItem = mention.trigger === "automation_item";
  const taskTurn = mention.trigger === "task";
  // Phase 07.26 (D-57): neither has the interview's first turn nor an import's review turn (delivered by their jobs,
  // nobody watching); a person's own message keeps its trigger, so a `/perfil` turn stays attended.
  const unattended =
    mention.origin?.kind === "workspace_mcp" ||
    (mention.origin?.kind === "work_session" && !mention.origin.ref) ||
    mention.trigger === "automation" ||
    mention.trigger === "consult" ||
    workSessionWake ||
    automationItem ||
    taskTurn ||
    requestRun ||
    pulseRun ||
    mention.trigger === "onboarding" ||
    mention.trigger === "import";

  // Phase 07.15 (D-02, PD-04): the files of the messages this turn reads (the current message and the history window
  // above: the same thread filter, live messages only), ready and linked, in listing order: the current message's in
  // upload order, then the history newest first. Automation runs and consult hops list none (PD-04). `turnPolicy` decides
  // per bot how each can be read. Phase 07.17.1.1.2 (D-09): a task's continuation lists them like a person's turn (the
  // files the person posted are what the task works on).
  const listsFiles = !unattended || taskTurn;
  const attachments: AttachmentRow[] = [];
  if (listsFiles) {
    const byMessage = await attachmentRowsForMessages(tx, [
      mention.messageId,
      ...historyRows.map((m) => m.id),
    ]);
    for (const id of [mention.messageId, ...historyRows.map((m) => m.id).reverse()]) {
      // 07.15 IN-02: only the conversation's own files, as `attachmentForTurn` decides (a thread conversation's root
      // message, and so its files, belongs to the parent channel).
      attachments.push(...(byMessage.get(id) ?? []).filter((r) => r.conversationId === conv.id));
    }
  }
  // Phase 07.23 (D-07, R8): where each turn of this delivery came from, recorded on its `agent_turns` row. The delivery
  // code that built the mention sets `origin` from its ledger (the automation, the chain, the bot work session, the
  // task); a person's message carries none, so its kind is its trigger (`mention` or `reply_mode`) with no ref. The
  // 07.26 `onboarding` and `import` deliveries always set `origin` (D-37, D-57); 07.26-01 makes both trigger names turn
  // origins in the contracts.
  const originKind = mention.origin?.kind ?? (mention.trigger as TurnOriginKind | undefined) ?? "mention";
  const originRef = mention.origin?.ref ?? null;
  // Phase 07.7 (D-04, D-08, D-09): consults are offered only where one can succeed: never on a reply-mode turn, only in
  // a channel (or its thread), below the depth limit and on a turn that does not start tainted. The targets are decided
  // per delivered bot with the canonical `agent.message` decision (`consultTargets`).
  const chain = mention.chain ?? null;
  const mayConsult =
    !replyMode &&
    !taintedAtStart &&
    (chain?.depth ?? 0) < A2A_MAX_DEPTH &&
    (conv.kind === "channel" || (conv.kind === "thread" && parent?.kind === "channel"));

  // Phase 07.27-30 (D-25, D-31): a person's own message that starts with `/name` invokes that skill, resolved per
  // delivered bot below; never a run, a consult, a wake, a task or an answer to a question card (no person typed it).
  const personMessage =
    (mention.trigger === undefined || mention.trigger === "mention" || replyMode) && !answersQuestion;
  const invokedName = personMessage ? (parseSkillInvocation(mention.body)?.name ?? null) : null;
  let invocationStored = false;

  const events: StoredMention[] = [];
  for (const a of delivered) {
    // D-21, D-33: what `/name` means for this bot and every reader here; an untrusted text starts the turn tainted.
    const invocation = invokedName
      ? await resolveInvocation(tx, {
          name: invokedName,
          agentId: a.id,
          personalOwnerId: a.scope === "personal" ? a.ownerUserId : null,
          askerUserId: mention.author.id,
          audience: skillAudience,
        })
      : null;
    const used = invocation?.state === "used" ? invocation : null;
    const caseBrief =
      personMessage &&
      conv.kind === "agent_chat" &&
      a.scope === "personal" &&
      a.ownerUserId === mention.author.id &&
      tenantOf(tx).userId === mention.author.id
        ? mention.caseBrief
        : undefined;
    const botTainted = !!caseBrief || taintedAtStart || used?.untrusted === true;
    // The event id first: the turn ledger row (`agent_turns`) is keyed by it. A wake brings its own (WR-09).
    const eventId = mention.eventId && delivered.length === 1 ? mention.eventId : randomUUID();
    const targets = mayConsult
      ? await consultTargets(tx, deps.perms, {
          sourceAgentId: a.id,
          humanUserId: mention.author.id,
          conversationId: conv.id,
          chain: chain ? { rootAgentId: chain.rootAgentId, usedTargetIds: chain.usedTargetIds } : null,
        })
      : [];
    // Phase 07.16 (D-05, D-21, PD-17): a person's delivery (a mention or reply mode, never an automation run or a
    // consult hop) or a wake about the bot's own session (`work_session`, 07.16-20), of a bot whose Work Zone profile is
    // active, for an asker who passes the Work Zone module gate. Phase 07.17 (D-04, ADR-0039): an opened item's turn
    // too, for the automation's run-as person, tainted (outside content: the start route decides the flag's path).
    // Phase 07.17.1.1.2 (D-09): a task's continuation too, for its requester, as a Work Zone wake.
    const workZone =
      unattended && !workSessionWake && !automationItem && !taskTurn
        ? null
        : await workZoneOfferFor(tx, deps.perms, {
            agentId: a.id,
            askerUserId: mention.author.id,
            conversationId: conv.id,
            tainted: botTainted,
            // 07.17.1.1 (D-07): the file tools' limit on the turn, under this server's ceiling.
            fileCeilingBytes: deps.core.env.OCW_ATTACHMENT_MAX_BYTES,
          });
    // Phase 07.17.1.1.2 (D-02, PD-07): the bot's long task in this thread decides this turn's task tools and facts;
    // `turnPolicy` keeps them only while the bot may run long tasks.
    const task = await taskOfferFor(tx, {
      agentId: a.id,
      conversationId: conv.id,
      conversationKind: conv.kind,
      threadRootId: root,
      askerUserId: mention.author.id,
      trigger: mention.trigger ?? "mention",
      eventId,
      mentionTaskId:
        mention.trigger === "task" || mention.trigger === "work_session"
          ? (mention.task?.taskId ?? null)
          : null,
    });
    // Phase 07.19 (D-30): the HR tools only on a person's turn (a mention or reply mode) of the organization's HR agent;
    // never an automation run, a consult hop, a wake or a task continuation (HR needs a person asking).
    const personTurn = mention.trigger === undefined || mention.trigger === "mention" || replyMode;
    const hr =
      personTurn && deps.hr
        ? await deps.hr.offerFor(tx, { agentId: a.id, askerUserId: mention.author.id })
        : null;
    // 07.24 (D-18, D-32): the turn's `now` is the person's own zone (stored once, from their browser), else the zone their
    // client sent with this message. One read per turn; the zone is never logged or audited.
    const zone = (await personTimeZone(tx, mention.author.id)) ?? mention.clientTimeZone ?? null;
    // Phase 07.26 (D-03, Pitfall 14): the interview blocks ride only the owner's turns of their personal agent in the
    // interview's own conversation while it runs (decided and counted there); an import review turn carries its import
    // (D-18), decided by the import module for this agent and person.
    const onboarding = await onboardingBlocksFor(tx, {
      agentId: a.id,
      ownerId: mention.author.id,
      conversationId: conv.id,
      messageBody: mention.body,
      // 07.26-22 (D-11): only the person's own message restarts the interview with `/perfil`.
      personMessage: !unattended,
      perms: deps.perms,
      core: deps.core,
    });
    const importReview =
      mention.origin?.kind === "import" && mention.origin.ref
        ? await importReviewFor(tx, {
            agentId: a.id,
            userId: mention.author.id,
            importId: mention.origin.ref,
          })
        : null;
    // ADR-0151: the request, from the module that owns it. Not its live run any more = nothing is delivered.
    const personRequest =
      requestRun && mention.origin?.ref
        ? ((await deps.core.personRequests?.block(tx, {
            requestId: mention.origin.ref,
            eventId,
            agentId: a.id,
          })) ?? null)
        : null;
    if (requestRun && !personRequest) continue;
    // Phase 07.26 / 07.27 (D-21, D-22): the listed system skills, then the bot's effective store skills (a personal
    // agent's are its owner's) that every reader of this conversation may read; `turnPolicy` keeps the listing only on a
    // turn that also offers `ocw_skill_read`. Internal skills (`onboarding`) are never listed. Every delivery path
    // (mentions, runs, consults, wakes, interview and import turns) builds its turns here, so this covers them all.
    const listing = await skillListingForTurn(tx, {
      agentId: a.id,
      personalOwnerId: a.scope === "personal" ? a.ownerUserId : null,
      askerUserId: mention.author.kind === "user" ? mention.author.id : null,
      audience: skillAudience,
    });
    if (task?.offer === "control" && originKind === "task" && task.taskId && !task.task?.research && !chain) {
      await scopeTaskOffer(tx, deps, task, { agent: a, conversationId: conv.id });
    }
    const chatModel =
      isPrivateBotChat(conv.kind) && (personTurn || taskTurn)
        ? await resolveChatTurnModel(
            deps.core,
            tx,
            {
              organizationId: conv.organizationId,
              conversationId: conv.id,
              agentId: a.id,
              authorUserId: mention.author.id,
            },
            {
              chars: mention.body.length,
              attachments: attachments.filter((f) => f.messageId === mention.messageId).length,
              fileRef: !!aboutFile,
              contextRefs: aboutContext.length,
              skillInvoked: !!used,
              taskContinuation: taskTurn,
            },
          )
        : null;
    const source = deps.core.localFolders;
    const mayOfferFolders =
      !!source &&
      !unattended &&
      !chain &&
      mention.author.kind === "user" &&
      tenantOf(tx).userId === mention.author.id &&
      ["mention", "reply_mode", "question_answer"].includes(originKind) &&
      (await folderAudience(tx, conv.id, mention.author.id, a.id));
    const rights = mayOfferFolders
      ? [...new Set((await availableRoots(tx, source, a.id)).flatMap((r) => r.rights))]
      : [];
    const localFolder = rights.length ? { rights } : undefined;
    const decision = await turnPolicy(
      tx,
      deps.core,
      deps.perms,
      {
        agentId: a.id,
        humanUserId: mention.author.id,
        conversationId: conv.id,
        conversationKind: conv.kind,
        messageId: mention.messageId,
        eventId,
        ...(chatModel ? { chatModel: chatModel.ledger } : {}),
        contextRefs: aboutContext.length,
        // The asking human's zone (D-12, D-32); turnPolicy re-validates it and falls back to UTC.
        clientTimeZone: zone,
        briefOnly: !!caseBrief,
        taintedAtStart: botTainted,
        taintInherited: !broughtTaint && !caseBrief && !unattended,
        unattended,
        // ADR-0151: a request its owner accepted keeps their connected services; every write still asks them.
        ownerRun: (mention.trigger === "automation" && mention.ownerRun === true) || requestRun,
        localFolder,
        chain: chain
          ? {
              chainId: chain.chainId,
              depth: chain.depth,
              answeringHopId: chain.answeringHopId,
              returningHopId: chain.returningHopId,
            }
          : null,
        consultTargets: targets,
        attachments,
        workZone,
        // Phase 07.17 (D-02, PD-07): only a run delivery carries the fan-out offer; every other trigger ignores it.
        conversationOpen: mention.trigger === "automation" ? (mention.conversationOpen ?? null) : null,
        watchRun: mention.trigger === "automation" && mention.watchRun === true,
        task,
        hr,
        origin: { kind: originKind, ref: originRef },
        onboarding,
        importReview,
        personRequest,
        pulse: pulseRun ? (mention.pulse ?? null) : null,
        skills: listing.skills,
        moreInstalled: listing.moreInstalled,
        invoked: used
          ? {
              skill: { name: used.name, version: used.version, text: used.text },
              allowedOcwTools: used.allowedOcwTools,
              untrusted: used.untrusted,
              narrowByAllowedTools,
            }
          : null,
      },
      {
        audience,
        memory:
          deps.memory && !requestRun
            ? { service: deps.memory, audience: () => conversationAudience(tx, { conversationId: conv.id }) }
            : null,
      },
    );
    // Not delivered (daily limit reached, or the bot is gone): no cell event, so no model call.
    if (!decision.deliver) {
      if (decision.reason === "limit_reached" && (mention.trigger === "task" || requestRun)) {
        await taskLimitReached(tx, deps, mention, conv, a.id, decision.limit);
      } else if (decision.reason === "limit_reached") {
        await limitReached(tx, deps, mention, conv, a.id, decision.notice, decision.limit);
      }
      continue;
    }
    // D-31: the invoked skill counts as one read of it (ids only); a system skill records none, like its read.
    if (used?.skillId && used.versionId) {
      await recordSkillUse(tx, {
        skillId: used.skillId,
        versionId: used.versionId,
        messageId: mention.messageId,
        surface: "bot",
        userId: mention.author.id,
        agentId: a.id,
        conversationId: conv.id,
        workSessionId: null,
      });
    }
    // R17: the first delivered bot's answer is the message's provenance, written once and announced to its readers.
    if (invocation && !invocationStored) {
      await storeInvocation(tx, deps.core, mention.messageId, invocation);
      invocationStored = true;
    }
    // PD-13: the ended processes this control turn lists reach it alone (marked in the delivery transaction).
    if (task?.offer === "control" && decision.turn.task) {
      await markProcessesReported(tx, task.reportedProcessIds);
    }
    const reactionSignals =
      personTurn && mention.author.kind === "user"
        ? await reactionSignalsInHistory(tx, {
            agentId: a.id,
            userId: mention.author.id,
            messageIds: threadHistory.map((m) => m.id),
          })
        : [];
    events.push({
      eventId,
      type: AgentChannelEventTypes.mention,
      organizationId,
      cellId: organizationId,
      agent: { id: a.id, handle: a.username, displayName: a.name },
      conversation: { id: conv.id, kind: conv.kind, name: conversationName },
      thread: { rootMessageId: root },
      message: {
        id: mention.messageId,
        text: mention.body,
        createdAt: toIso(mention.createdAt),
        author,
        mentions,
      },
      threadHistory,
      ...(reactionSignals.length ? { reactionSignals } : {}),
      roster,
      turn: decision.turn,
      // Phase 07.24 (D-12): the question this person's message answers (set by chat's answer path from the row).
      ...(answersQuestion ? { answersQuestion } : {}),
      // Phase 07.25-29 (D-20): which file the question is about; the bot reads it only with its decided tools.
      ...(aboutFile ? { aboutFile } : {}),
      ...(caseBrief ? { caseBrief } : {}),
      ...(aboutContext.length ? { aboutContext } : {}),
      ...(chatModel
        ? { model: chatModel.model, ...(chatModel.effort ? { effort: chatModel.effort } : {}) }
        : {}),
    });
  }
  return events;
}

/**
 * Phase 07.27-30 (D-31; UI-SPEC R17): writes how the person's `/name` went on their message (`messages.invoked_skill`,
 * once: never over an earlier answer) and announces it with `message.updated` on the message's conversation. Server data
 * only: the stable id (null for a system skill, a refused or an unknown name), the typed name, the version used and the
 * state; never a title (each REST reader resolves their own) and never the skill's text.
 */
async function storeInvocation(tx: Tx, core: Core, messageId: string, invocation: Invocation): Promise<void> {
  const value = MessageInvokedSkill.parse(
    invocation.state === "used"
      ? { skillId: invocation.skillId, name: invocation.name, version: invocation.version, state: "used" }
      : { skillId: null, name: invocation.name, state: invocation.state },
  );
  const [row] = await tx
    .update(messages)
    .set({ invokedSkill: value })
    .where(and(eq(messages.id, messageId), isNull(messages.invokedSkill)))
    .returning();
  if (!row) return;
  await core.realtime.appendEvent(tx, convTopic(row.conversationId), EventTypes.messageUpdated, {
    message: toMessage(row, await loadDirectory(tx)),
  });
}

/**
 * Reply mode `all` (D-12) at delivery: keeps only the bots for which reply mode `all` is effective under the
 * CURRENT org policy (T-03.1-08-03), then applies the per-minute cap per (bot, conversation) with a Redis
 * counter per epoch minute (T-03.1-08-01). The first message over the cap is audited once per window
 * (`agent.reply_rate_limited`, ids and numbers only); capped messages get no event and no notice, and are
 * not metered against the daily limit. A Redis failure fails closed: no automatic reply, the post succeeds.
 */
async function replyModeGate<T extends typeof agents.$inferSelect>(
  tx: Tx,
  core: Core,
  mention: AgentMention,
  conv: { id: string; kind: string },
  targets: T[],
): Promise<T[]> {
  const policy = await loadPolicy(tx);
  const allowed = targets.filter(
    (a) =>
      effectiveCapabilities({
        scope: a.scope,
        caps: readCapabilities(a),
        policy,
        configured: { internet: true },
        human: null,
      }).replyModeAll.effective,
  );
  const { organizationId } = tenantOf(tx);
  const minute = Math.floor(Date.now() / 60_000);
  const out: T[] = [];
  for (const a of allowed) {
    let count: number;
    try {
      const key = `ocw:replycap:${organizationId}:${a.id}:${conv.id}:${minute}`;
      count = await core.bus.pub.incr(key);
      if (count === 1) await core.bus.pub.expire(key, 120);
    } catch (err) {
      core.log.warn(
        {
          agentId: a.id,
          conversationId: conv.id,
          messageId: mention.messageId,
          code: err instanceof Error ? err.name : "unknown",
        },
        "reply-mode rate cap unavailable; automatic reply skipped",
      );
      continue;
    }
    if (count <= REPLY_MODE_PER_MINUTE) {
      out.push(a);
      continue;
    }
    if (count === REPLY_MODE_PER_MINUTE + 1) {
      await core.audit.record(tx, {
        action: "agent.reply_rate_limited",
        resourceType: "agent",
        resourceId: a.id,
        result: "denied",
        actorKind: "agent",
        actorId: a.id,
        agentId: a.id,
        userId: mention.author.id,
        metadata: {
          limit: REPLY_MODE_PER_MINUTE,
          conversationId: conv.id,
          conversationKind: conv.kind,
          messageId: mention.messageId,
          windowStart: new Date(minute * 60_000).toISOString(),
        },
      });
    }
  }
  return out;
}

/**
 * Phase 07.17.1.1.2 (D-04, PD-09, E9): a task's continuation at the bot's daily limit. Audited like every over-limit
 * delivery (`agent.limit_reached`, not notified), but no generic notice is posted and the channel's daily notice is not
 * used up: the caller stops the task (`daily_limit`) and posts its one message.
 */
async function taskLimitReached(
  tx: Tx,
  deps: { core: Core; onLimitReached?: ((agentId: string) => void) | undefined },
  mention: AgentMention,
  conv: { id: string; kind: string },
  agentId: string,
  limit: number,
): Promise<void> {
  await recordLimitReached(tx, deps.core, {
    agentId,
    humanUserId: mention.author.id,
    conversationId: conv.id,
    conversationKind: conv.kind,
    messageId: mention.messageId,
    limit,
    notified: false,
  });
  deps.onLimitReached?.(agentId);
}

/**
 * D-11: a bot at its limit answers with a notice instead of a model reply. In a 1:1 DM every over-limit message
 * gets it; elsewhere (channels, group DMs) it goes out once per (bot, conversation, UTC day). The notice is posted AFTER commit by
 * the chat module (its own transaction: inside this one it would wait on the conversation's stream lock),
 * idempotent on `limit:<messageId>`. A failed notice is logged without payload and never fails the post.
 */
async function limitReached(
  tx: Tx,
  deps: { core: Core; after?: AfterCommit },
  mention: AgentMention,
  conv: { id: string; kind: string },
  agentId: string,
  notice: string,
  limit: number,
): Promise<void> {
  // Direct conversations are flat; a person's private chat with the bot (a 1:1 DM, or an agent chat, 07.23 D-02) gets
  // every notice, a group (mentions only) once a day like a channel.
  const isDm = mention.delivery === "dm" || isDirectKind(conv.kind);
  const notified = isPrivateBotChat(conv.kind) || (await claimChannelNotice(tx, agentId, conv.id));
  await recordLimitReached(tx, deps.core, {
    agentId,
    humanUserId: mention.author.id,
    conversationId: conv.id,
    conversationKind: conv.kind,
    messageId: mention.messageId,
    limit,
    notified,
  });
  if (!notified) return;
  const { organizationId } = tenantOf(tx);
  const after = deps.after ?? tenantOf(tx).afterCommit;
  after(async () => {
    try {
      await deps.core.chatAgent.postAgentMessage(
        { organizationId, userId: null },
        {
          agentId,
          conversationId: conv.id,
          // DMs are flat (D-04); in a channel the notice goes to the message's thread.
          threadRootId: isDm ? null : mention.threadRootId,
          body: notice,
          idempotencyKey: `limit:${mention.messageId}`,
          inReplyToMessageId: mention.messageId,
        },
      );
    } catch (err) {
      deps.core.log.warn(
        {
          agentId,
          conversationId: conv.id,
          messageId: mention.messageId,
          code: (err as { code?: unknown } | null)?.code ?? (err instanceof Error ? err.name : "unknown"),
        },
        "daily limit notice could not be posted",
      );
    }
  });
}
