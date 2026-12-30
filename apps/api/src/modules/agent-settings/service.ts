import { isDeepStrictEqual } from "node:util";
import {
  type AgentChannelSettings,
  type AgentChannelSettingsResponse,
  PULSE_MORE_WAIT_DAYS,
  readSettingsChange,
  SETTINGS_CHANGE_KIND,
  SETTINGS_OPERATIONS,
  SETTINGS_PAYLOAD_MAX,
  SETTINGS_PROPOSALS_PER_DAY,
  type SettingsArea,
  type SettingsChange,
  settingsOperation,
} from "@ocw/contracts";
import {
  agents,
  type agentTurns,
  approvalRequests,
  messages,
  settingsProposals,
  type Tx,
  tenantOf,
  withSavepoint,
} from "@ocw/db";
import { and, count, desc, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, HttpError } from "../../lib/errors";
import type { ApprovalKind, ApprovalRow, ApprovalService } from "../approval";
import { fitsOneCard, type ReviewRow, reviewRows } from "./rows";
import type { SettingsAreas } from "./types";

/**
 * ADR-0161: the person's own agent proposes a change of settings; the person decides it on a card. The card is what the
 * change really does: the area applies it in a savepoint that is always undone, and the card shows the difference. On
 * approval the same thing runs once more, and is kept only if the difference is still the one on the card.
 *
 * ADR-0150: when the person already asked for it in the chat, their message is that approval and the card is its
 * receipt. Not when the change decides who is paid or how, nor when it sets a value they neither wrote nor saw.
 */

type Turn = typeof agentTurns.$inferSelect;
type Refused = Extract<AgentChannelSettingsResponse, { ok: false }>;
export type AgentSettings = (
  tx: Tx,
  turn: Turn,
  input: AgentChannelSettings,
  /** ADR-0198: the turn holds outside content, and its route let the call through because it is only about Pulse. */
  outside?: boolean,
) => Promise<AgentChannelSettingsResponse>;

const TITLE: Readonly<Record<SettingsArea, string>> = {
  hr: "Change Human resources settings",
  me: "Change your settings",
  company: "Change company settings",
  follow_ups: "Update your follow-ups",
};
/** Where the approvals inbox says it belongs. */
const PLACE: Readonly<Record<SettingsArea, string>> = {
  hr: "Settings",
  me: "Settings",
  company: "Settings",
  follow_ups: "Follow-ups",
};
/** Each person has their own, so only their own changes wait for each other. */
const PERSONAL: ReadonlySet<SettingsArea> = new Set(["me", "follow_ups"]);

/** The person, and the agent of theirs they are talking to. */
type Asker = Pick<Turn, "userId" | "agentId">;

interface Review {
  rows: ReviewRow[];
  /** It decides who is paid or how, or lets an agent spend. */
  pay: boolean;
}
interface Payload extends Review {
  area: SettingsArea;
  changes: SettingsChange[];
  /** Proposed after outside content: only the tap on the card accepts it (ADR-0198). */
  outside?: true;
}

const refuse = (code: string, sentence: string): Refused => ({
  ok: false,
  code: code.slice(0, 64),
  sentence: sentence.slice(0, 500),
});

const answer = (approvalId: string, applied: boolean): AgentChannelSettingsResponse => ({
  ok: true,
  action: "change",
  status: applied ? "applied" : "proposed",
  approvalId,
});

export function createAgentSettings(
  core: Pick<Core, "audit">,
  approvals: ApprovalService,
  areas: SettingsAreas,
): AgentSettings {
  /**
   * Applies the changes, reads the settings again and says what is different. Everything is undone unless `keep`
   * accepts exactly that difference, so what is kept is what was compared.
   */
  async function review(
    tx: Tx,
    { userId, agentId }: Asker,
    area: SettingsArea,
    changes: readonly SettingsChange[],
    keep: (review: Review) => boolean = () => false,
  ): Promise<Review> {
    const { facts, apply, decidesPay } = areas[area];
    const before = await facts(tx, userId, agentId);
    return withSavepoint(
      tx,
      async (sp) => {
        await apply(sp, userId, changes, agentId);
        const after = await facts(sp, userId, agentId);
        return { rows: reviewRows(before, after), pay: decidesPay?.(before, after, changes) ?? false };
      },
      keep,
    );
  }

  async function read(
    tx: Tx,
    { userId, agentId }: Asker,
    { area, search }: Extract<AgentChannelSettings, { action: "read" }>,
  ): Promise<AgentChannelSettingsResponse> {
    const reading = await areas[area].read(tx, userId, search, agentId);
    const operations = SETTINGS_OPERATIONS.map((op) => ({ op, spec: settingsOperation(op) }))
      .filter(({ spec }) => reading.canChange && spec.area === area)
      .map(({ op, spec }) => ({ op, needsId: spec.target, values: spec.help }));
    return { ok: true, action: "read", settings: { area, ...reading, operations } };
  }

  async function propose(
    tx: Tx,
    turn: Turn,
    inputs: Extract<AgentChannelSettings, { action: "change" }>["changes"],
    outside: boolean,
  ): Promise<AgentChannelSettingsResponse> {
    const { userId, agentId, eventId, conversationId } = turn;
    const changes: SettingsChange[] = [];
    for (const input of inputs) {
      const parsed = readSettingsChange(input);
      if (!parsed.ok)
        return refuse("invalid_values", `Check these fields of ${input.op}: ${parsed.fields.join(", ")}.`);
      changes.push(parsed.change);
    }
    const [first] = changes;
    if (!first) return refuse("nothing_to_change", "Say what to change.");
    const { area } = settingsOperation(first.op);

    let reviewed: Review;
    try {
      reviewed = await review(tx, turn, area, changes);
    } catch (err) {
      if (!(err instanceof HttpError) || err.statusCode >= 500) throw err;
      if (err.statusCode !== 403) return refuse(err.code, err.message);
      const { askInstead } = await areas[area].read(tx, userId, undefined, agentId);
      return refuse(
        "not_allowed",
        askInstead.length > 0
          ? `They can't change this. Who can: ${askInstead.join(", ")}.`
          : `They can't change this: ${err.message}.`,
      );
    }
    const { rows, pay } = reviewed;
    if (rows.length === 0) return refuse("nothing_to_change", "It is already set that way.");
    if (!fitsOneCard(rows))
      return refuse("too_many_changes", "One card can't show all of it. Propose it in smaller parts.");
    const payload: Payload = { area, changes, rows, pay, ...(outside ? { outside } : {}) };
    if (Buffer.byteLength(JSON.stringify(payload)) > SETTINGS_PAYLOAD_MAX)
      return refuse("too_many_changes", "One card can't show all of it. Propose it in smaller parts.");

    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`settings-proposal:${userId}`}, 0))`,
    );
    const [same] = await tx
      .select({ approvalId: approvalRequests.id, status: approvalRequests.status })
      .from(settingsProposals)
      .innerJoin(approvalRequests, eq(approvalRequests.id, settingsProposals.approvalId))
      .where(and(eq(settingsProposals.eventId, eventId), eq(settingsProposals.payload, payload)));
    if (same && same.status !== "pending")
      return refuse(
        "already_decided",
        "This proposal is closed. Read the settings before proposing it again.",
      );
    if (same) return answer(same.approvalId, await approvals.consentPending(tx, same.approvalId));
    const held = outside ? await insisted(tx, userId) : null;
    if (held) return held;
    const [today] = await tx
      .select({ n: count() })
      .from(approvalRequests)
      .where(
        and(
          eq(approvalRequests.kind, SETTINGS_CHANGE_KIND),
          eq(approvalRequests.requestedForUserId, userId),
          sql`${approvalRequests.createdAt} >= date_trunc('day', now(), 'UTC')`,
        ),
      );
    if ((today?.n ?? 0) >= SETTINGS_PROPOSALS_PER_DAY)
      return refuse("daily_limit", "Too many proposals today. They can change it on its page.");

    const [proposal] = await tx
      .insert(settingsProposals)
      .values({
        organizationId: tenantOf(tx).organizationId,
        requestedBy: userId,
        agentId,
        eventId,
        conversationId,
        payload,
      })
      .returning({ id: settingsProposals.id });
    if (!proposal) throw new Error("settings proposal insert failed");
    const [message] = await tx
      .select({ threadId: messages.threadId })
      .from(messages)
      .where(eq(messages.id, turn.messageId));
    const { id: approvalId, consented } = await approvals.request(tx, {
      kind: SETTINGS_CHANGE_KIND,
      resourceId: proposal.id,
      requestedByAgentId: agentId,
      requestedForUserId: userId,
      eventId,
      card: {
        agentId,
        conversationId,
        inReplyToMessageId: turn.messageId,
        threadRootMessageId: message?.threadId ?? null,
      },
      async linked(current, request) {
        await current
          .update(settingsProposals)
          .set({ approvalId: request.id })
          .where(eq(settingsProposals.id, proposal.id));
      },
    });
    await core.audit.record(tx, {
      action: "settings.proposed_by_agent",
      resourceType: "settings_proposal",
      resourceId: proposal.id,
      actorKind: "agent",
      actorId: agentId,
      userId,
      agentId,
      clientKind: "agent",
      // Which settings, never their values.
      metadata: { approvalId, eventId, operations: [...new Set(changes.map((c) => c.op))] },
    });
    return answer(approvalId, consented);
  }

  approvals.register(settingsKind(review, areas));
  return (tx, turn, input, outside = false) =>
    input.action === "read" ? read(tx, turn, input) : propose(tx, turn, input.changes, outside);
}

/**
 * ADR-0198: what a mail says cannot make the agent insist. One card proposed after outside content is open at a time, and
 * no other follows for some days once the person said no or let it pass.
 */
async function insisted(tx: Tx, userId: string): Promise<Refused | null> {
  const { status, expiresAt, decidedAt } = approvalRequests;
  const open = sql<boolean>`(${status} = 'pending' and ${expiresAt} > now())`;
  const [last] = await tx
    .select({ open })
    .from(settingsProposals)
    .innerJoin(approvalRequests, eq(approvalRequests.id, settingsProposals.approvalId))
    .where(
      and(
        eq(settingsProposals.requestedBy, userId),
        sql`${settingsProposals.payload}->>'outside' = 'true'`,
        sql`(${open} or (${status} in ('pending', 'denied', 'expired') and coalesce(${decidedAt}, ${expiresAt})
          > now() - make_interval(days => ${PULSE_MORE_WAIT_DAYS})))`,
      ),
    )
    .orderBy(desc(open))
    .limit(1);
  if (!last) return null;
  return last.open
    ? refuse("card_open", "A card about this already waits for their tap. Point them to it and add no other.")
    : refuse(
        "declined_lately",
        "They did not accept a card like this in the last days. Do not bring it up again. If it is them who ask for it now, say that they can change it themselves on the Pulse page of this agent, or ask you in another chat.",
      );
}

const NOT_ALLOWED = { ok: false, code: "settings_not_allowed" } as const;
const CHANGED = { ok: false, code: "settings_changed" } as const;

async function load(tx: Tx, row: ApprovalRow) {
  const [p] = await tx.select().from(settingsProposals).where(eq(settingsProposals.id, row.resourceId));
  if (!p || p.requestedBy !== row.requestedForUserId || p.agentId !== row.requestedByAgentId)
    throw conflict("This proposal is no longer available", "proposal_gone");
  // Written only by `propose`; the hash proves it did not change since.
  return { p, payload: p.payload as Payload };
}

function settingsKind(
  review: (
    tx: Tx,
    asker: Asker,
    area: SettingsArea,
    changes: readonly SettingsChange[],
    keep: (review: Review) => boolean,
  ) => Promise<Review>,
  areas: SettingsAreas,
): ApprovalKind {
  return {
    kind: SETTINGS_CHANGE_KIND,
    mode: "server_apply",
    resourceType: "settings_proposal",
    ttlMs: 24 * 60 * 60 * 1000,
    async hashInput(tx, row) {
      const { p, payload } = await load(tx, row);
      return [p.requestedBy, p.agentId, p.conversationId, p.eventId, JSON.stringify(payload)];
    },
    // ADR-0150: what the same change is, whatever turn proposed it.
    async sameAction(tx, row) {
      const { area, changes } = (await load(tx, row)).payload;
      return { area, changes };
    },
    async needsCard(tx, row) {
      const { pay, outside } = (await load(tx, row)).payload;
      return pay || !!outside;
    },
    async said(tx, row) {
      const { p, payload } = await load(tx, row);
      return (await areas[payload.area].said?.(tx, p.requestedBy, payload.changes)) ?? [];
    },
    async keeps(tx, row) {
      const { payload } = await load(tx, row);
      return areas[payload.area].keeps?.(payload.changes) ?? null;
    },
    // The card shows all of it, so a yes in words is enough, as for any payment; after outside content, not for pay.
    // ADR-0198: one proposed after outside content is never answered in words, wherever the yes is said.
    async answerable(tx, row, { outside }) {
      const { payload } = await load(tx, row);
      return !payload.outside && (!outside || !payload.pay);
    },
    async canDecide(_tx, userId, row) {
      return userId === row.requestedForUserId;
    },
    async audience(_tx, row) {
      return row.requestedForUserId ? [row.requestedForUserId] : [];
    },
    async isPrivate() {
      return true;
    },
    async view(tx, row) {
      const { payload } = await load(tx, row);
      return { type: "fields", title: TITLE[payload.area], fields: payload.rows };
    },
    async headline(tx, row) {
      const { payload } = await load(tx, row);
      return { title: TITLE[payload.area], context: PLACE[payload.area], requester: "Your agent", tags: [] };
    },
    async card(tx, row) {
      const { payload } = await load(tx, row);
      return {
        card: {
          kind: "approval",
          title: TITLE[payload.area],
          // Read before and after the decision, so it holds in both.
          summary: "Applied only with your approval.",
          fields: payload.rows,
          status: "pending",
          actions: [{ kind: "open", label: "Review", target: `/approvals/${row.id}` }],
        },
        labels: { approve: "Apply", deny: "Cancel" },
      };
    },
    async link() {
      return { display: "exact", deviceId: null, resultRoute: null, blocked: null };
    },
    async applyTopics(_tx, row) {
      return row.requestedForUserId ? [`user:${row.requestedForUserId}`] : [];
    },
    async apply(tx, row, { deciderUserId }) {
      const { p, payload } = await load(tx, row);
      if (deciderUserId !== p.requestedBy) return NOT_ALLOWED;
      const [bot] = await tx.select().from(agents).where(eq(agents.id, p.agentId));
      if (!bot || bot.deletedAt || bot.scope !== "personal" || bot.ownerUserId !== deciderUserId)
        return NOT_ALLOWED;
      const { area, changes, rows } = payload;
      // One approved change of an area at a time, so what is compared is what is written over.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`settings:${area}:${PERSONAL.has(area) ? deciderUserId : tenantOf(tx).organizationId}`}, 0))`,
      );
      try {
        await areas[area].lock?.(tx);
        const asker = { userId: deciderUserId, agentId: p.agentId };
        const asShown = (now: Review) => isDeepStrictEqual(now.rows, rows);
        if (!asShown(await review(tx, asker, area, changes, asShown))) return CHANGED;
      } catch (err) {
        if (!(err instanceof HttpError) || err.statusCode >= 500) throw err;
        // It could be applied when it was proposed, so what it rests on moved: their rights, or the settings.
        return err.statusCode === 403 ? NOT_ALLOWED : CHANGED;
      }
      return { ok: true };
    },
  };
}
