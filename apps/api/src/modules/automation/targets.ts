import {
  AGENT_CARD_TITLE_MAX,
  type AgentCardField,
  type AgentCardNotice,
  type AutomationRunReason,
  type AutomationRunTrigger,
  FAILURE_SENTENCES,
  ORIGIN_DEFAULT_EMOJI,
  scheduleSummary,
} from "@ocw/contracts";
import { agents, automationRuns, automations, conversations, messages, orgMembers, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import type { PlatformCardInput } from "../../lib/chat-agent-bridge";
import { HttpError } from "../../lib/errors";
import { runSentence } from "../agent-channel";
import { boardDateFieldDefs, createAgentChat, createBoardCard, ensureAgentDm } from "../chat";
import { AuthzDeniedError, type PermissionService } from "../organization";
import type { AutomationRow, RunRow } from "./actions";

/**
 * Where a run lands (07.6-09; P-08, R2, UI-SPEC Surface 8a) and what its card says. The run card is the run's anchor: a
 * platform-owned `automation` card posted by the bot for the run-as person under the key `run:<runId>` (so a retried
 * fire answers the same message, Pitfall 6, and 06's reply rule finds the run from it). Channel: a top-level card.
 * Thread: a reply in the chosen thread. DM: a message in the person's DM with the bot (created on the first run), the
 * bot's answer flat after it; for a personal agent's automation set to "a new chat each run" (07.23 D-03, D-15), the
 * first message of a new agent chat opened for that run (`privateChatFor`). Board: a 07.1 board card "{name} · {date}"
 * in the chosen column, authored by the bot for the person, with the run card as its first reply.
 *
 * Phase 07.17 (D-10, PD-06): a fan-out automation (channel or board) keeps its runs in one "{name} · Runs" thread at its
 * target instead: a platform-owned card posted top-level once (a board channel's Messages view shows it, no board card),
 * every run card a reply in it, so a poll every few minutes never floods the target.
 */

/** The names a run card shows. */
export interface RunPeople {
  /** The run-as person's display name. */
  person: string;
  /** The bot's display name. */
  bot: string;
  /** The target conversation's display form (`#sales`), or null for a DM. */
  conversation: string | null;
}

export interface RunCard {
  title: string;
  summary: string;
  fields: AgentCardField[];
  statusLabel: string;
  notices: AgentCardNotice[];
}

const TRIGGER_WORDS: Record<AutomationRunTrigger, string> = {
  schedule: "Scheduled",
  manual: "Run now",
  webhook: "Webhook",
  mail: "Mail",
};

/** A run's trigger as the card and the run history word it. */
export const triggerWord = (t: AutomationRunTrigger): string => TRIGGER_WORDS[t];

/**
 * The run card (UI-SPEC Surface 8a): title = the automation's name; `For` the person, `Trigger` the run's trigger, and
 * `Schedule` (`Fridays at 5:00 PM · Europe/Madrid`) for a scheduled automation or `Source` (`Webhook · {name}`, `Mail ·
 * {name}`) for an inbound one; the summary is the server's sentence (`runSentence`); runs started by outside content
 * carry the amber notice. Every value is plain text the server composed (never model text, never the instructions).
 */
export function runCardFields(a: AutomationRow, run: RunRow, people: RunPeople): RunCard {
  const fields: AgentCardField[] = [
    { label: "For", value: people.person },
    { label: "Trigger", value: triggerWord(run.trigger) },
  ];
  if (a.triggerKind === "schedule" && a.scheduleCron && a.timeZone) {
    fields.push({ label: "Schedule", value: `${scheduleSummary(a.scheduleCron)} · ${a.timeZone}` });
  } else if (a.triggerKind === "webhook" || a.triggerKind === "mail") {
    fields.push({ label: "Source", value: `${triggerWord(a.triggerKind)} · ${a.name}` });
  }
  const outside = run.tainted || run.trigger === "webhook" || run.trigger === "mail";
  return {
    title: a.name,
    summary: runSentence(run.trigger, a.name, people.person),
    fields,
    statusLabel: "Running",
    notices: outside
      ? [
          {
            tone: "warning",
            text: `Started by outside content. ${people.bot} can read it but needs approval to act.`,
          },
        ]
      : [],
  };
}

/** The run reason as a sentence (UI-SPEC § Copy › Run reasons): the run card's notice and the run history line. */
export function reasonSentence(
  reason: AutomationRunReason,
  ctx: { bot: string; conversation: string | null; maxRunsPerDay: number },
): string {
  const where = ctx.conversation ?? "this conversation";
  switch (reason) {
    case "connection_lost":
    case "managed_connection_lost":
    case "source_unavailable":
    case "budget_exhausted":
    case "timed_out":
    case "outcome_unknown":
      return FAILURE_SENTENCES[reason];
    case "no_reply":
      return `${ctx.bot} didn't answer within 15 minutes.`;
    case "agent_not_member":
      return `${ctx.bot} isn't a member of ${where} any more.`;
    case "target_not_postable":
      return `You can no longer post in ${where}.`;
    case "agent_daily_limit":
      return `${ctx.bot}'s daily limit was reached.`;
    case "runs_per_day":
      return `This automation reached its ${ctx.maxRunsPerDay} runs for today.`;
    case "hourly_cap":
      return "Too many incoming items this hour.";
    case "agent_disabled":
      return `${ctx.bot} is turned off.`;
    case "run_as_not_allowed":
      return "You're no longer allowed to run automations.";
    case "bot_not_readable":
      return `${ctx.bot} isn't available any more.`;
    case "missed":
      return "Missed while the server was down.";
    case "paused":
      return "Paused when it was due.";
    case "delivery_failed":
      return `${ctx.bot} couldn't be reached for this run.`;
    case "nothing_new":
      return "Nothing new.";
    case "summary_skipped_limit":
      return "Sent without the AI summary: your AI chat limit was reached.";
    case "summary_failed":
      return "Sent without the AI summary: it couldn't be written.";
    // 07.24 (D-15, D-17; UI-SPEC § 7.3 reason line).
    case "model_not_allowed":
      return "Its model is no longer allowed. Edit it to pick another.";
    case "board_not_readable":
      return `You can no longer read ${where}.`;
  }
}

/** The names of a run's person, bot and target conversation. */
export async function runPeople(tx: Tx, a: AutomationRow): Promise<RunPeople> {
  const [person] = await tx
    .select({ name: orgMembers.displayName })
    .from(orgMembers)
    .where(eq(orgMembers.userId, a.runAsUserId))
    .limit(1);
  const [bot] = await tx.select({ name: agents.name }).from(agents).where(eq(agents.id, a.agentId)).limit(1);
  let conversation: string | null = null;
  if (a.conversationId) {
    const [conv] = await tx
      .select({ name: conversations.name })
      .from(conversations)
      .where(eq(conversations.id, a.conversationId))
      .limit(1);
    conversation = conv?.name ? `#${conv.name}` : null;
  }
  return { person: person?.name ?? "Former member", bot: bot?.name ?? "The bot", conversation };
}

/**
 * 07.24 (D-17): the date fields (`key`, `label`) of each board's record template, by board channel id, in template
 * order: what "N days before a date" may name. Read through the chat module (its board tables).
 */
export function boardDateFields(
  tx: Tx,
  boardIds: readonly string[],
): Promise<Map<string, { key: string; label: string }[]>> {
  return boardDateFieldDefs(tx, boardIds);
}

/** A board run's card title: `{name} · {date in the automation's zone}` (`Weekly sales report · Oct 9`). */
export function boardCardTitle(a: AutomationRow, at: Date): string {
  const date = new Intl.DateTimeFormat("en-US", {
    timeZone: a.timeZone ?? "UTC",
    month: "short",
    day: "numeric",
  }).format(at);
  return `${a.name} · ${date}`.slice(0, 200);
}

export interface RunAnchor {
  /** The run card. */
  anchorMessageId: string;
  conversationId: string;
  /** The thread the bot answers in: the anchor itself (channel, DM), the chosen thread, or the board card. */
  threadRootId: string;
  delivery: "thread" | "dm";
  boardCardMessageId: string | null;
}

export interface AnchorDeps {
  core: Core;
  perms: PermissionService;
}

/** The run log root's "Opens" field: `Up to 10 per run · 100 a day`. */
export const opensLabel = (a: Pick<AutomationRow, "fanOutPerRun" | "fanOutPerDay">): string =>
  `Up to ${a.fanOutPerRun} per run · ${a.fanOutPerDay} a day`;

/**
 * The root of a fan-out automation's run log thread (D-10, PD-06): the stored one while it is a live message of the
 * target, else a new platform-owned `automation` card "{name} · Runs" posted top-level by the bot for the run-as person
 * (chat re-decides the bot's `channel.post` and agent ∩ person `channel.read`) under the key `runlog:<runId>` of the run
 * that creates it, stored in `automations.run_log_message_id`. Called in the fire transaction, which holds the run then
 * the automation `FOR UPDATE`, so two concurrent runs of one automation create one root.
 */
export async function runLogRoot(tx: Tx, deps: AnchorDeps, a: AutomationRow, run: RunRow): Promise<string> {
  const conversationId = a.conversationId as string;
  if (a.runLogMessageId) {
    const [live] = await tx
      .select({ id: messages.id, deletedAt: messages.deletedAt, conversationId: messages.conversationId })
      .from(messages)
      .where(eq(messages.id, a.runLogMessageId))
      .limit(1);
    if (live && !live.deletedAt && live.conversationId === conversationId) return live.id;
  }
  const summary = `Each run of “${a.name}” is posted in this thread.`;
  const posted = await deps.core.chatAgent.postAgentMessageIn(tx, {
    agentId: a.agentId,
    conversationId,
    threadRootId: null,
    body: summary,
    idempotencyKey: `runlog:${run.id}`,
    onBehalfOfUserId: a.runAsUserId,
    cardPlatformOwned: true,
    card: {
      kind: "automation",
      title: `${a.name} · Runs`.slice(0, AGENT_CARD_TITLE_MAX),
      summary,
      status: "info",
      fields: [
        ...(a.scheduleCron ? [{ label: "Schedule", value: scheduleSummary(a.scheduleCron) }] : []),
        { label: "Opens", value: opensLabel(a) },
      ],
      actions: [
        { kind: "open", label: "Open automation", target: `/bots/automations?edit=${a.id}` },
        { kind: "follow", label: "Follow" },
      ],
    } satisfies PlatformCardInput,
  });
  await tx.update(automations).set({ runLogMessageId: posted.messageId }).where(eq(automations.id, a.id));
  return posted.messageId;
}

/**
 * Where a `dm` target delivers one run or one inbound item (07.23 D-03, D-15, D-16): the run-as person's DM with the bot
 * (`dm_delivery = 'same'`, created on first use), or a new agent chat of the personal agent with its owner
 * (`new_chat`) titled after the automation (title source `agent`), with the emoji of its trigger (`calendar` for a
 * schedule, `bell` for a webhook or a mail), opened by the automation (origin `automation`, ref = its id). `openKey`
 * makes it idempotent: a retried run or item finds the chat it opened (`open_key`, unique per agent). Runs in the
 * run-as person's transaction (the fire and the inbound job), so the chat's owner is that person: `createAgentChat`
 * refuses anyone else and anything but their own live personal agent (T-07.23-13-01). `tainted`: outside content opened
 * it (a webhook or mail item, D-14).
 */
export async function privateChatFor(
  tx: Tx,
  deps: AnchorDeps,
  a: AutomationRow,
  open: { key: string; tainted: boolean },
): Promise<string> {
  const { core } = deps;
  if (a.dmDelivery === "new_chat") {
    const chat = await createAgentChat(
      tx,
      { audit: core.audit, realtime: core.realtime },
      {
        agentId: a.agentId,
        ownerUserId: a.runAsUserId,
        title: a.name,
        titleSource: "agent",
        emoji: a.triggerKind === "schedule" ? ORIGIN_DEFAULT_EMOJI.automation : ORIGIN_DEFAULT_EMOJI.notice,
        originKind: "automation",
        originRef: a.id,
        openKey: open.key,
        tainted: open.tainted,
      },
    );
    return chat.conversationId;
  }
  const dm = await ensureAgentDm(
    tx,
    { audit: core.audit, realtime: core.realtime, perms: deps.perms },
    { agentId: a.agentId, userId: a.runAsUserId },
  );
  return dm.conversationId;
}

/**
 * Posts (or, on a retry, finds) the run card where the automation delivers, in the fire transaction, as the bot for the
 * run-as person (chat decides the bot's own `channel.post` and agent ∩ person `channel.read` again). Idempotent per
 * run: the card's key is `run:<runId>` and a board run's card `board:run:<runId>`. Throws chat's refusal when the post
 * is not allowed; the runner records it on the run.
 */
export async function postAnchor(
  tx: Tx,
  deps: AnchorDeps,
  a: AutomationRow,
  run: RunRow,
  card: RunCard,
): Promise<RunAnchor> {
  const { core } = deps;
  const post = (conversationId: string, threadRootId: string | null) =>
    core.chatAgent.postAgentMessageIn(tx, {
      agentId: a.agentId,
      conversationId,
      threadRootId,
      body: card.summary,
      idempotencyKey: `run:${run.id}`,
      onBehalfOfUserId: a.runAsUserId,
      // 07.23 (D-07): the run's card (the first message of a chat the run opened) says which automation posted it.
      origin: { kind: "automation", refId: a.id, turnEventId: null },
      cardPlatformOwned: true,
      card: {
        kind: "automation",
        title: card.title,
        summary: card.summary,
        status: "running",
        statusLabel: card.statusLabel,
        fields: card.fields,
        ...(card.notices.length > 0 ? { notices: card.notices } : {}),
        actions: [
          {
            kind: "open",
            label: "Open automation",
            target: `/bots/automations?edit=${a.id}&run=${run.id}`,
          },
          { kind: "follow", label: "Follow" },
        ],
      } satisfies PlatformCardInput,
    });

  // 07.17 (PD-06): a fan-out run's card is a reply in the run log thread; no board card per run.
  if (a.fanOutEnabled && (a.targetKind === "channel" || a.targetKind === "board")) {
    const conversationId = a.conversationId as string;
    const root = await runLogRoot(tx, deps, a, run);
    const posted = await post(conversationId, root);
    return {
      anchorMessageId: posted.messageId,
      conversationId,
      threadRootId: root,
      delivery: "thread",
      boardCardMessageId: null,
    };
  }

  switch (a.targetKind) {
    case "dm": {
      // The DM, or this run's own agent chat (open key = the run id, so a retried fire finds it). Phase 34 (D-04): a
      // WhatsApp follow-up checks every few minutes, so its runs share one log chat (open key = the automation) and
      // only its matching messages get chats of their own (fan-out.ts).
      const key = a.sourceKind === "personal_whatsapp" ? `followup-log:${a.id}` : run.id;
      const conversationId = await privateChatFor(tx, deps, a, { key, tainted: run.tainted });
      const posted = await post(conversationId, null);
      return {
        anchorMessageId: posted.messageId,
        conversationId,
        threadRootId: posted.messageId,
        delivery: "dm",
        boardCardMessageId: null,
      };
    }
    case "thread": {
      const conversationId = a.conversationId as string;
      const root = a.threadRootMessageId as string;
      const posted = await post(conversationId, root);
      return {
        anchorMessageId: posted.messageId,
        conversationId,
        threadRootId: root,
        delivery: "thread",
        boardCardMessageId: null,
      };
    }
    case "board": {
      const conversationId = a.conversationId as string;
      const [conv] = await tx
        .select()
        .from(conversations)
        .where(eq(conversations.id, conversationId))
        .limit(1);
      if (!conv) throw new Error("board target conversation is gone");
      const author = { kind: "agent" as const, id: a.agentId, onBehalfOfUserId: a.runAsUserId };
      const made = await createBoardCard(tx, core, {
        conv,
        author,
        input: {
          title: boardCardTitle(a, run.scheduledFor ? new Date(run.scheduledFor) : new Date()),
          description: "",
          columnId: a.boardColumnId as string,
          // Never `run:` (that namespace is the run card's, which 06's reply rule reads).
          clientMessageId: `board:run:${run.id}`,
        },
        clientKind: "agent",
        perms: deps.perms,
      });
      if (made.created) {
        // Observers (notifications) as for any agent post; an agent never wakes other agents.
        await core.chatEvents.messagePosted(tx, {
          conv: { id: conv.id, kind: "channel", organizationId: conv.organizationId },
          message: made.result.message,
          author: { kind: "agent", id: a.agentId },
          mentions: made.result.row.mentions,
          mentionAll: null,
          threadRootId: null,
        });
      }
      const boardCardMessageId = made.result.row.id;
      await tx.update(automationRuns).set({ boardCardMessageId }).where(eq(automationRuns.id, run.id));
      const posted = await post(conversationId, boardCardMessageId);
      return {
        anchorMessageId: posted.messageId,
        conversationId,
        threadRootId: boardCardMessageId,
        delivery: "thread",
        boardCardMessageId,
      };
    }
    default: {
      const conversationId = a.conversationId as string;
      const posted = await post(conversationId, null);
      return {
        anchorMessageId: posted.messageId,
        conversationId,
        threadRootId: posted.messageId,
        delivery: "thread",
        boardCardMessageId: null,
      };
    }
  }
}

/**
 * True when `err` is a decision (an HTTP refusal or a permission denial) rather than a failure of the database or the
 * process: a decision is the run's or the item's real outcome; anything else is retried (07.6 review A MD-02).
 */
export const isRefusal = (err: unknown): boolean =>
  err instanceof HttpError || err instanceof AuthzDeniedError;

/** A refusal thrown while posting a run or an inbound item, as a run reason (codes only). */
export function refusalReason(err: unknown): AutomationRunReason {
  if (err instanceof AuthzDeniedError) return "target_not_postable";
  if (!(err instanceof HttpError)) return "delivery_failed";
  switch (err.code) {
    case "agent_unavailable":
    case "agent_not_found":
      return "agent_disabled";
    case "bot_not_readable":
      return "bot_not_readable";
    case "member_not_found":
    case "member_deactivated":
      return "run_as_not_allowed";
    case "personal_bot_target":
    case "channel_archived":
    case "invalid_column":
    case "not_a_board":
    case "not_found":
      return "target_not_postable";
    default:
      return "delivery_failed";
  }
}
