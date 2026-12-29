import { isDeepStrictEqual } from "node:util";
import {
  type AgentChannelSettings,
  type AgentChannelSettingsResponse,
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
import { and, count, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, HttpError } from "../../lib/errors";
import type { ApprovalKind, ApprovalRow, ApprovalService } from "../approval";
import { fitsOneCard, type ReviewRow, reviewRows } from "./rows";
import type { SettingsAreas } from "./types";

/**
 * ADR-0161: the person's own agent proposes a change of settings; the person decides it on a card. The card is what the
 * change really does: the area applies it in a savepoint that is always undone, and the card shows the difference. On
 * approval the same thing runs once more, and is kept only if the difference is still the one on the card.
 */

type Turn = typeof agentTurns.$inferSelect;
type Refused = Extract<AgentChannelSettingsResponse, { ok: false }>;
export type AgentSettings = (
  tx: Tx,
  turn: Turn,
  input: AgentChannelSettings,
) => Promise<AgentChannelSettingsResponse>;

const TITLE: Readonly<Record<SettingsArea, string>> = {
  hr: "Change Human resources settings",
  me: "Change your settings",
  company: "Change company settings",
};

interface Payload {
  area: SettingsArea;
  changes: SettingsChange[];
  rows: ReviewRow[];
}

const refuse = (code: string, sentence: string): Refused => ({
  ok: false,
  code: code.slice(0, 64),
  sentence: sentence.slice(0, 500),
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
    userId: string,
    area: SettingsArea,
    changes: readonly SettingsChange[],
    keep: (rows: ReviewRow[]) => boolean = () => false,
  ): Promise<ReviewRow[]> {
    const { facts, apply } = areas[area];
    const before = await facts(tx, userId);
    return withSavepoint(
      tx,
      async (sp) => {
        await apply(sp, userId, changes);
        return reviewRows(before, await facts(sp, userId));
      },
      keep,
    );
  }

  async function read(
    tx: Tx,
    userId: string,
    { area, search }: Extract<AgentChannelSettings, { action: "read" }>,
  ): Promise<AgentChannelSettingsResponse> {
    const reading = await areas[area].read(tx, userId, search);
    const operations = SETTINGS_OPERATIONS.map((op) => ({ op, spec: settingsOperation(op) }))
      .filter(({ spec }) => reading.canChange && spec.area === area)
      .map(({ op, spec }) => ({ op, needsId: spec.target, values: spec.help }));
    return { ok: true, action: "read", settings: { area, ...reading, operations } };
  }

  async function propose(
    tx: Tx,
    turn: Turn,
    inputs: Extract<AgentChannelSettings, { action: "change" }>["changes"],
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

    let rows: ReviewRow[];
    try {
      rows = await review(tx, userId, area, changes);
    } catch (err) {
      if (!(err instanceof HttpError) || err.statusCode >= 500) throw err;
      if (err.statusCode !== 403) return refuse(err.code, err.message);
      const { askInstead } = await areas[area].read(tx, userId);
      return refuse(
        "not_allowed",
        askInstead.length > 0
          ? `They can't change this. Who can: ${askInstead.join(", ")}.`
          : `They can't change this: ${err.message}.`,
      );
    }
    if (rows.length === 0) return refuse("nothing_to_change", "It is already set that way.");
    if (!fitsOneCard(rows))
      return refuse("too_many_changes", "One card can't show all of it. Propose it in smaller parts.");
    const payload: Payload = { area, changes, rows };
    if (Buffer.byteLength(JSON.stringify(payload)) > SETTINGS_PAYLOAD_MAX)
      return refuse("too_many_changes", "One card can't show all of it. Propose it in smaller parts.");

    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`settings-proposal:${userId}`}, 0))`,
    );
    const [same] = await tx
      .select({ approvalId: settingsProposals.approvalId })
      .from(settingsProposals)
      .where(and(eq(settingsProposals.eventId, eventId), eq(settingsProposals.payload, payload)));
    if (same?.approvalId)
      return { ok: true, action: "change", status: "proposed", approvalId: same.approvalId };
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
      return refuse("daily_limit", "Too many proposals today. They can change it in Settings.");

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
    const { id: approvalId } = await approvals.request(tx, {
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
    });
    await tx.update(settingsProposals).set({ approvalId }).where(eq(settingsProposals.id, proposal.id));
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
    return { ok: true, action: "change", status: "proposed", approvalId };
  }

  approvals.register(settingsKind(review, areas));
  return (tx, turn, input) =>
    input.action === "read" ? read(tx, turn.userId, input) : propose(tx, turn, input.changes);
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
    userId: string,
    area: SettingsArea,
    changes: readonly SettingsChange[],
    keep: (rows: ReviewRow[]) => boolean,
  ) => Promise<ReviewRow[]>,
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
      return { title: TITLE[payload.area], context: "Settings", requester: "Your agent", tags: [] };
    },
    async card(tx, row) {
      const { payload } = await load(tx, row);
      return {
        card: {
          kind: "approval",
          title: TITLE[payload.area],
          summary: "Nothing changes until you approve.",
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
        sql`select pg_advisory_xact_lock(hashtextextended(${`settings:${area}:${area === "me" ? deciderUserId : tenantOf(tx).organizationId}`}, 0))`,
      );
      try {
        await areas[area].lock?.(tx);
        const asShown = (now: ReviewRow[]) => isDeepStrictEqual(now, rows);
        if (!asShown(await review(tx, deciderUserId, area, changes, asShown))) return CHANGED;
      } catch (err) {
        if (!(err instanceof HttpError) || err.statusCode >= 500) throw err;
        // It could be applied when it was proposed, so what it rests on moved: their rights, or the settings.
        return err.statusCode === 403 ? NOT_ALLOWED : CHANGED;
      }
      return { ok: true };
    },
  };
}
