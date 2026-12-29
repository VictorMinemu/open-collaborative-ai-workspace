import {
  AGENT_CARD_TITLE_MAX,
  type AgentAutomationRunEvent,
  type AgentAutomationRunInbound,
  AgentChannelEventTypes,
  AUTOMATION_LIMITS,
  type AutomationRunReason,
  type AutomationRunTrigger,
  type AutomationRunUpdatedEvent,
  type AutomationRunWatch,
  BUILTIN_TOOLS,
  cellTopic,
  composeNoticeTitle,
  type EscalationTargetView,
  EventTypes,
  FAN_OUT_LIMITS,
  isPrivateBotChat,
  type MentionModel,
  MODEL_PER_AUTOMATION_ENABLED,
  type ModelRef,
} from "@ocw/contracts";
import {
  type AfterCommit,
  agentTurns,
  automationRuns,
  automations,
  conversationMembers,
  conversations,
  messageCards,
  messages,
  routineBindings,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { AgentMention } from "../../lib/chat-agent-bridge";
import { HttpError } from "../../lib/errors";
import { findAgent } from "../agent";
import { createConversationAccess } from "../chat";
import { READABLE_KINDS, type ReadableKind } from "../chat/readable-kinds";
import type { MemoryService } from "../memory";
import { memberDirectory, type PermissionService } from "../organization";
import { updatePlatformCardNotified } from "./card-followers";
import { buildMentionEvents } from "./mentions";

export { inboundRooted } from "./inbound-origin";

/**
 * Phase 07.6 (AUTO-01, AUTO-02; D-02, D-03, D-07, D-08, D-12, C-01): the proactive-delivery primitive. An automation run
 * becomes a cell turn bound to its anchor message (the platform-owned run card) and to its run-as person, who is the
 * structural author and pays (agent ∩ human, the bot's daily limit). The model reads a server sentence as the message,
 * the standing order in `automationRun.instructions` and outside content only in `automationRun.inbound`. A webhook or
 * mail run is tainted from its first call; the turn is unattended (sandbox tools under 07.8's rules, never a browser).
 * The cell answers the anchor like any turn; the reply rule adds only the anchor (`runAnchorTrigger`).
 */

/** Stored payload; `seq` is injected by the gateway when the frame is sent. */
type StoredAutomationRun = Omit<AgentAutomationRunEvent, "seq">;

/** 409 `automation_inactive`: the run's automation was deleted, so nothing may be posted for it any more. */
export const automationInactive = () =>
  new HttpError(409, "automation_inactive", "This automation no longer exists");

/**
 * The kinds a run may be delivered in: a channel (its thread, a board card's thread) or the run-as person's private chat
 * with the bot (`isPrivateBotChat`: the DM, or the agent chat a "new chat each run" automation opened, 07.23 D-15);
 * never an AI chat or a group DM.
 */
const RUN_KINDS: readonly ReadableKind[] = Object.freeze(
  READABLE_KINDS.filter((k) => k === "channel" || isPrivateBotChat(k)),
);

/**
 * The server's sentence for a run (the message the bot reads, and the run card's summary): who it is for and what
 * started it. Never model text, never the standing order.
 */
export function runSentence(trigger: AutomationRunTrigger, name: string, person: string): string {
  switch (trigger) {
    case "schedule":
      return `Scheduled task “${name}” for ${person}.`;
    case "manual":
      return `Task “${name}” run now by ${person}.`;
    case "webhook":
      return `Task “${name}” for ${person}, started by a webhook.`;
    case "mail":
      return `Task “${name}” for ${person}, started by a mail.`;
  }
}

export interface DeliverAutomationRunInput {
  runId: string;
  agentId: string;
  runAsUserId: string;
  /** The platform-owned run card the turn is bound to (the message the bot answers). */
  anchorMessageId: string;
  conversationId: string;
  /** The thread the reply goes to: the anchor itself at channel level, the thread root (or board card) otherwise. */
  threadRootId: string;
  delivery: "thread" | "dm";
  /**
   * Phase 07.24 (D-15, D-24): `model` is the automation's own (bot catalog `{provider, modelId}`, already re-checked
   * at this fire by the runner); null or absent = the agent's. It reaches the cell only while
   * `MODEL_PER_AUTOMATION_ENABLED`.
   */
  automation: { id: string; name: string; instructions: string; model?: MentionModel | null };
  trigger: AutomationRunTrigger;
  inbound: AgentAutomationRunInbound | null;
  /** Webhook and mail runs (D-02): the turn is tainted from its first call. */
  taintedAtStart: boolean;
  /** The automation's IANA zone: the turn's local time (falls back to UTC). */
  timeZone: string | null;
  /**
   * Phase 07.17 (D-02, PD-07, PD-08): a run of a fan-out automation, computed by the runner (`fanOutOffer`): the turn
   * is offered `ocw_conversation_open` and the event carries these caps in `automationRun.fanOut`. Absent or null = the
   * run and its turn are exactly what they were before the phase (E9).
   */
  fanOut?: { perRun: number; remainingRun: number; remainingDay: number } | null;
  /**
   * Phase 07.17 (D-08, PD-15): the automation's escalation targets as resolved at this delivery by the runner
   * (`escalationFor`: gone or no longer valid targets already dropped). On the event only when not empty.
   */
  escalation?: EscalationTargetView[];
  /** ADR-0157: a watch's run. Its turn only reads, sees no history and ends with `ocw_watch_report`. */
  watch?: AutomationRunWatch | null;
}

export type DeliverAutomationRunResult =
  | { delivered: true; eventId: string }
  | { delivered: false; reason: AutomationRunReason };

/**
 * Delivers one queued run to the cell, inside the caller's transaction: the run row is locked and must still be `queued`
 * (a retry of a delivered run returns its event id and appends nothing, Pitfall 6). The bot must be live and a member
 * where the anchor is, and the run-as person must still read the conversation (agent ∩ human is re-checked again on the
 * reply). The event is built like a mention of the bot on the anchor (`buildMentionEvents`: attributed history, roster,
 * `turnPolicy` for the run-as person with `taintedAtStart`, `unattended` and the automation's zone, so the daily limit
 * and every tool decision are theirs), then the run becomes `delivered` with its event id, the person hears
 * `automation_run.updated` on `user:<id>`, the event is appended to `cell:<org>` and `automation.run_delivered` is
 * audited with ids only. When nothing is delivered the run stays `queued` and the reason is returned: the caller records
 * it (skipped or failed) and updates the card.
 */
export async function deliverAutomationRun(
  tx: Tx,
  deps: {
    core: Core;
    perms: PermissionService;
    after?: AfterCommit;
    modelLabel?: ((ref: ModelRef) => string) | undefined;
    memory?: MemoryService | undefined;
  },
  p: DeliverAutomationRunInput,
): Promise<DeliverAutomationRunResult> {
  const { core } = deps;
  const [run] = await tx
    .select()
    .from(automationRuns)
    .where(eq(automationRuns.id, p.runId))
    .limit(1)
    .for("update");
  if (!run || run.automationId !== p.automation.id) return { delivered: false, reason: "delivery_failed" };
  if (run.status !== "queued") {
    // Idempotent: a retried delivery of a delivered run is the same delivery; anything else never ran.
    if (run.agentEventId && ["delivered", "answered", "no_reply"].includes(run.status)) {
      return { delivered: true, eventId: run.agentEventId };
    }
    return { delivered: false, reason: (run.reason as AutomationRunReason | null) ?? "delivery_failed" };
  }

  const bot = await findAgent(tx, p.agentId);
  if (!bot || bot.status === "disabled") return { delivered: false, reason: "agent_disabled" };
  const [conv] = await tx
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, p.conversationId), inArray(conversations.kind, [...RUN_KINDS])))
    .limit(1);
  if (!conv || conv.archivedAt) return { delivered: false, reason: "target_not_postable" };
  const [anchor] = await tx
    .select({ id: messages.id, conversationId: messages.conversationId, deletedAt: messages.deletedAt })
    .from(messages)
    .where(eq(messages.id, p.anchorMessageId))
    .limit(1);
  if (!anchor || anchor.deletedAt || anchor.conversationId !== conv.id) {
    return { delivered: false, reason: "target_not_postable" };
  }
  const scope = [conv.id, ...(conv.parentConversationId ? [conv.parentConversationId] : [])];
  const [membership] = await tx
    .select({ id: conversationMembers.memberId })
    .from(conversationMembers)
    .where(
      and(
        inArray(conversationMembers.conversationId, scope),
        eq(conversationMembers.memberKind, "agent"),
        eq(conversationMembers.memberId, bot.id),
      ),
    )
    .limit(1);
  if (!membership) return { delivered: false, reason: "agent_not_member" };
  // The confused-deputy rule at delivery (the reply re-checks it): the bot acts for a person who reads the conversation.
  const directory = await memberDirectory(tx);
  const person = directory.get(p.runAsUserId);
  if (
    !person ||
    !(await createConversationAccess(core).isReadable(tx, p.runAsUserId, conv.id, { kinds: [...RUN_KINDS] }))
  ) {
    return { delivered: false, reason: "run_as_not_allowed" };
  }

  const mention: AgentMention = {
    organizationId: tenantOf(tx).organizationId,
    conversationId: conv.id,
    threadRootId: p.delivery === "dm" ? p.anchorMessageId : p.threadRootId,
    messageId: p.anchorMessageId,
    agentIds: [bot.id],
    author: { kind: "user", id: p.runAsUserId, displayName: person.displayName },
    body: runSentence(p.trigger, p.automation.name, person.displayName),
    createdAt: new Date().toISOString(),
    delivery: p.delivery,
    trigger: "automation",
    // 07.23 (D-07): the run's turn and its replies say which automation they came from.
    origin: { kind: "automation", ref: p.automation.id },
    taintedAtStart: p.taintedAtStart,
    ownerRun: (run.trigger === "schedule" || run.trigger === "manual") && !p.inbound,
    clientTimeZone: p.timeZone,
    ...(p.fanOut ? { conversationOpen: { automationId: p.automation.id, runId: run.id } } : {}),
    ...(p.watch ? { watchRun: true } : {}),
  };
  const events = await buildMentionEvents(tx, mention, {
    core,
    perms: deps.perms,
    ...(deps.after ? { after: deps.after } : {}),
    modelLabel: deps.modelLabel,
    memory: deps.memory,
  });
  const [ev] = events;
  // The bot is live and a member and the person reads here (checked above), so no event means the daily limit
  // (turnPolicy refused to meter, D-11; the limit notice follows like for a mention).
  if (!ev) return { delivered: false, reason: "agent_daily_limit" };

  // The API chose this override for this run. Persist it with the turn before sending the cell event.
  const model = MODEL_PER_AUTOMATION_ENABLED ? (p.automation.model ?? null) : null;
  const fields = { tainted: agentTurns.tainted };
  const key = eq(agentTurns.eventId, ev.eventId);
  const [turn] = model
    ? await tx
        .update(agentTurns)
        .set({ modelRef: `${model.provider}/${model.modelId}` })
        .where(key)
        .returning(fields)
    : await tx.select(fields).from(agentTurns).where(key);
  const tainted = turn?.tainted === true;
  const [updated] = await tx
    .update(automationRuns)
    .set({
      status: "delivered",
      agentEventId: ev.eventId,
      deliveredAt: sql`now()`,
      anchorMessageId: sql`coalesce(${automationRuns.anchorMessageId}, ${p.anchorMessageId}::uuid)`,
      tainted: sql`${automationRuns.tainted} or ${tainted}`,
      updatedAt: sql`now()`,
    })
    .where(and(eq(automationRuns.id, run.id), eq(automationRuns.status, "queued")))
    .returning({ id: automationRuns.id });
  // The row is locked above, so this cannot lose a race; a miss is a bug, and rolls the turn back with it.
  if (!updated) throw new Error("automation run left the queued state under its lock");

  // Streams in the order a post locks them (conversation, `user:`, cell), so no two writers wait on each other.
  const runUpdated: AutomationRunUpdatedEvent = { automationId: p.automation.id, runId: run.id };
  await core.realtime.appendEvent(tx, `user:${p.runAsUserId}`, EventTypes.automationRunUpdated, runUpdated);
  // The caps travel only with the tool: a turn too full for it (MAX_TURN_TOOLS) is delivered as an ordinary run.
  const fanOut = p.fanOut && ev.turn?.tools.includes(BUILTIN_TOOLS.conversationOpen) ? p.fanOut : null;
  if (p.fanOut && !fanOut) {
    // Code review WR-07: the turn has only platform tools and no room for the open tool (turn-policy reserves its slot
    // over any MCP tool): it opens nothing this run, and the reason is on record (ids only).
    await core.audit.record(tx, {
      action: "automation.fan_out_unavailable",
      resourceType: "automation_run",
      resourceId: run.id,
      result: "denied",
      actorKind: "system",
      agentId: bot.id,
      userId: p.runAsUserId,
      metadata: {
        runId: run.id,
        automationId: p.automation.id,
        eventId: ev.eventId,
        reason: "too_many_tools",
      },
    });
  }
  // 07.24 (D-24): the run's own model travels with its turn (the plugin switches the run's session before dispatch).
  const payload: StoredAutomationRun = {
    ...ev,
    ...(model ? { model: { provider: model.provider, modelId: model.modelId } } : {}),
    type: AgentChannelEventTypes.automationRun,
    automationRun: {
      automationId: p.automation.id,
      runId: run.id,
      name: p.automation.name.slice(0, AUTOMATION_LIMITS.nameMax),
      trigger: p.trigger,
      instructions: p.automation.instructions.slice(0, AUTOMATION_LIMITS.instructionsMax),
      // Outside content only here (D-02, Pitfall 3): never in the message text, the history or the instructions.
      inbound: p.inbound
        ? {
            source: p.inbound.source,
            title: p.inbound.title.slice(0, AGENT_CARD_TITLE_MAX),
            text: p.inbound.text.slice(0, AUTOMATION_LIMITS.mailTextMaxChars),
            from: p.inbound.from ? p.inbound.from.slice(0, 320) : null,
            receivedAt: p.inbound.receivedAt,
          }
        : null,
      ...(fanOut
        ? {
            fanOut: {
              perRun: fanOut.perRun,
              remainingRun: fanOut.remainingRun,
              remainingDay: fanOut.remainingDay,
            },
          }
        : {}),
      ...(p.escalation && p.escalation.length > 0
        ? { escalation: p.escalation.slice(0, FAN_OUT_LIMITS.escalationMax) }
        : {}),
      ...(p.watch ? { watch: p.watch } : {}),
    },
  };
  await core.realtime.appendEvent(
    tx,
    cellTopic(tenantOf(tx).organizationId),
    AgentChannelEventTypes.automationRun,
    payload,
    { actorUserId: p.runAsUserId },
  );
  // Ids and flags only: never the instructions, the inbound text or the sentence.
  await core.audit.record(tx, {
    action: "automation.run_delivered",
    resourceType: "automation_run",
    resourceId: run.id,
    actorKind: "system",
    agentId: bot.id,
    userId: p.runAsUserId,
    metadata: {
      runId: run.id,
      automationId: p.automation.id,
      agentId: bot.id,
      conversationId: conv.id,
      anchorMessageId: p.anchorMessageId,
      eventId: ev.eventId,
      trigger: p.trigger,
      tainted,
    },
  });
  return { delivered: true, eventId: ev.eventId };
}

/** A run anchor's idempotency key as chat stores it (`run:<runId>`, a card's in the `card:` namespace). */
const ANCHOR_KEY = /^(?:card:)?run:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * The run a message anchors (D-08, P-03): the only trigger 07.6 adds to the reply rule. A live run → its run-as person
 * (the human the reply is posted for, whom chat re-checks) with `automationActive: true`. An agent's message posted
 * under a run key whose run is gone (the automation was deleted, its runs with it) → `automationActive: false`: the
 * reply is refused 409. Any other message → null (the ordinary rule applies). Server-set only: a forged key can only
 * make a reply be refused.
 */
export async function runAnchorTrigger(
  tx: Tx,
  messageId: string,
): Promise<{ runId: string; runAsUserId: string | null; automationActive: boolean } | null> {
  const [live] = await tx
    .select({ runId: automationRuns.id, runAsUserId: automations.runAsUserId })
    .from(automationRuns)
    .innerJoin(automations, eq(automations.id, automationRuns.automationId))
    .where(eq(automationRuns.anchorMessageId, messageId))
    .limit(1);
  if (live) return { runId: live.runId, runAsUserId: live.runAsUserId, automationActive: true };
  const [m] = await tx
    .select({ authorKind: messages.authorKind, key: messages.clientMessageId })
    .from(messages)
    .where(eq(messages.id, messageId))
    .limit(1);
  const match = m?.authorKind === "agent" && m.key ? ANCHOR_KEY.exec(m.key) : null;
  return match?.[1] ? { runId: match[1], runAsUserId: null, automationActive: false } : null;
}

/**
 * Locks a run, then its automation (`FOR UPDATE`): the order every writer of both rows takes them in (the fire, the
 * tick, the no-reply sweep, the reply), always before any stream append (07.6 review A MD-01).
 */
export async function lockRunAndAutomation(tx: Tx, runId: string): Promise<void> {
  const [run] = await tx
    .select({ automationId: automationRuns.automationId })
    .from(automationRuns)
    .where(eq(automationRuns.id, runId))
    .for("update");
  if (!run) return;
  await tx
    .select({ id: automations.id })
    .from(automations)
    .where(eq(automations.id, run.automationId))
    .for("update");
}

/**
 * The first accepted reply to a run's anchor (P-03), in the reply's transaction: `queued | delivered → answered` (once:
 * any other state is left as it is), the automation's failure streak reset (the breaker counts only failures in a
 * row), the run card set to `succeeded` / "Done", `automation_run.updated` to the run-as person and
 * `automation.run_answered` audited with ids only. 07.24 (D-26): when this run is the one its automation ended with,
 * the run-as person hears that it finished (`finishedNotice`).
 */
export async function markRunAnswered(tx: Tx, deps: { core: Core }, runId: string): Promise<void> {
  if (await deps.core.automationFailures?.settle(tx, runId)) return;
  const [run] = await tx
    .update(automationRuns)
    .set({ status: "answered", answeredAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(automationRuns.id, runId), inArray(automationRuns.status, ["queued", "delivered"])))
    .returning({
      id: automationRuns.id,
      automationId: automationRuns.automationId,
      anchorMessageId: automationRuns.anchorMessageId,
    });
  if (!run) return;
  const [automation] = await tx
    .update(automations)
    .set({ consecutiveFailures: 0 })
    .where(eq(automations.id, run.automationId))
    .returning({
      id: automations.id,
      name: automations.name,
      runAsUserId: automations.runAsUserId,
      agentId: automations.agentId,
      triggerKind: automations.triggerKind,
      actionKind: automations.actionKind,
      endedAt: automations.endedAt,
      watch: automations.watch,
    });
  if (!automation) return;
  if (run.anchorMessageId) {
    const [card] = await tx
      .select({ platformOwned: messageCards.platformOwned, status: messageCards.status })
      .from(messageCards)
      .where(eq(messageCards.messageId, run.anchorMessageId))
      .limit(1);
    if (card?.platformOwned && automation.watch) {
      // ADR-0157: a watch's card stands for every run. It changes only to say that checks work again.
      if (card.status !== "info")
        await updatePlatformCardNotified(tx, deps.core, {
          messageId: run.anchorMessageId,
          status: "info",
          statusLabel: "Watching",
          notices: [],
        });
    } else if (card?.platformOwned) {
      await updatePlatformCardNotified(tx, deps.core, {
        messageId: run.anchorMessageId,
        status: "succeeded",
        statusLabel: "Done",
      });
    }
  }
  const runUpdated: AutomationRunUpdatedEvent = { automationId: run.automationId, runId: run.id };
  await deps.core.realtime.appendEvent(
    tx,
    `user:${automation.runAsUserId}`,
    EventTypes.automationRunUpdated,
    runUpdated,
  );
  await deps.core.audit.record(tx, {
    action: "automation.run_answered",
    resourceType: "automation_run",
    resourceId: run.id,
    actorKind: "agent",
    actorId: automation.agentId,
    agentId: automation.agentId,
    userId: automation.runAsUserId,
    metadata: { runId: run.id, automationId: run.automationId, agentId: automation.agentId },
  });
  if (automation.actionKind === "agent_turn" && automation.endedAt !== null) {
    await finishedNotice(tx, deps.core, automation, run.id);
  } else if (
    automation.actionKind === "agent_turn" &&
    deps.core.notices &&
    automation.runAsUserId === tenantOf(tx).userId
  ) {
    const [requested] = await tx
      .select({ notify: routineBindings.notifyDone })
      .from(routineBindings)
      .where(
        and(
          eq(routineBindings.automationId, automation.id),
          eq(routineBindings.agentId, automation.agentId),
          eq(routineBindings.userId, automation.runAsUserId),
        ),
      );
    if (requested?.notify)
      await deps.core.notices.write(tx, {
        userId: automation.runAsUserId,
        agentId: automation.agentId,
        sourceRef: { type: "automation_run", id: run.id },
        kind: "automation.done",
        title: "Your routine finished.",
        link: { kind: "scheduled", automationId: automation.id, agentId: automation.agentId },
        dedupeKey: `run:${run.id}:done`,
      });
  }
}

/**
 * Phase 07.24 (D-06, D-26; T-0724-24-I): "«{automation}» finished its last run", once (`run:<runId>:done`), for the
 * person the automation runs as, when the answered run is the one its automation ended with: the scheduled run the tick
 * created in the very transaction that ended it (`created_at = ended_at`, one transaction instant). A Run now after
 * the end, or a run answered after a resume ended it, did not end it and says nothing. Only an `agent_turn` gets it
 * (a reminder never). The link follows `writeAutomationNotice`'s rule (automation/budget.ts, which this module cannot
 * import): a personal agent's schedule-triggered automation → its agent's Scheduled page, else the automation.
 */
async function finishedNotice(
  tx: Tx,
  core: Core,
  a: { id: string; name: string; runAsUserId: string; agentId: string; triggerKind: string },
  runId: string,
): Promise<void> {
  if (!core.notices) return;
  const [ending] = await tx
    .select({ id: automationRuns.id })
    .from(automationRuns)
    .innerJoin(automations, eq(automations.id, automationRuns.automationId))
    .where(
      and(
        eq(automationRuns.id, runId),
        eq(automationRuns.trigger, "schedule"),
        eq(automationRuns.createdAt, automations.endedAt),
      ),
    )
    .limit(1);
  if (!ending) return;
  const agent = await findAgent(tx, a.agentId);
  await core.notices.write(tx, {
    userId: a.runAsUserId,
    kind: "automation.done",
    agentId: a.agentId,
    sourceRef: { type: "automation_run", id: runId },
    title: composeNoticeTitle("automation.done", { automation: a.name }),
    link:
      agent?.scope === "personal" && a.triggerKind === "schedule"
        ? { kind: "scheduled", automationId: a.id, agentId: a.agentId }
        : { kind: "automation", automationId: a.id },
    dedupeKey: `run:${runId}:done`,
  });
}
