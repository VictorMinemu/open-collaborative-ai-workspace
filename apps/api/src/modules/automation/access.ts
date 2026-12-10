import type {
  AutomationActionKind,
  AutomationDmDelivery,
  AutomationTarget,
  AutomationTargetKind,
  Permission,
} from "@ocw/contracts";
import { agents, automations, boardColumns, conversations, messages, orgUnits, type Tx } from "@ocw/db";
import { and, asc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { OriginNameResolver, OriginNameResult } from "../../lib/origin-names";
import { channelFacts } from "../chat";
import {
  type AgentFacts,
  agentResource,
  channelResource,
  orgResource,
  type PermissionService,
  type ResourceFacts,
} from "../organization";

/**
 * Who may do what with automations (D-07, P-04, P-08). Every decision is the resolver's: the grains are
 * `automation.create` (own automations), `automation.webhook` (webhook triggers) and `automation.manage` (everyone's,
 * `scope=all`: list, pause, delete; never edit, resume or run as someone else). Targets are decided for the creator and
 * the bot together (agent membership and post rights, agent ∩ creator read, the creator's own post rights, the
 * personal-bot rule, the creator's `bot.read` on the bot), here at create and update and again by the runner (09) at
 * every fire.
 */

/** The person acting. `req` is set on REST requests, so the decision is recorded on the request (strict authz). */
export interface AutomationActor {
  userId: string;
  req?: FastifyRequest;
}

type AgentRow = typeof agents.$inferSelect;
type ConversationRow = typeof conversations.$inferSelect;

/** One organization-scope (or given resource) decision for the actor. */
export async function allows(
  perms: PermissionService,
  tx: Tx,
  actor: AutomationActor,
  permission: Permission,
  resource: ResourceFacts = orgResource(),
): Promise<boolean> {
  if (actor.req) return perms.can(actor.req, tx, permission, resource);
  return (await perms.decide(tx, { kind: "user", userId: actor.userId }, permission, resource)).allowed;
}

export const canCreate = (perms: PermissionService, tx: Tx, actor: AutomationActor) =>
  allows(perms, tx, actor, "automation.create");
export const canManage = (perms: PermissionService, tx: Tx, actor: AutomationActor) =>
  allows(perms, tx, actor, "automation.manage");
export const canWebhook = (perms: PermissionService, tx: Tx, actor: AutomationActor) =>
  allows(perms, tx, actor, "automation.webhook");

/**
 * 07.23-20 (D-07, R8): the origin chip names of automations for `viewerUserId`, by the rule that lets a viewer open an
 * automation (`visible` in service.ts: its owner, the run-as person, or an `automation.manage` holder); anyone else gets
 * `name: null`. The trigger (schedule, webhook, mail) is kind-level ("From a scheduled task") and answered for every
 * reader of the message. Ids of another organization are invisible here (RLS) and get nothing.
 */
export function automationOriginNames(perms: PermissionService): OriginNameResolver {
  return async (tx, viewerUserId, refIds) => {
    const out = new Map<string, OriginNameResult>();
    const rows = await tx
      .select({
        id: automations.id,
        name: automations.name,
        triggerKind: automations.triggerKind,
        runAsUserId: automations.runAsUserId,
      })
      .from(automations)
      .where(inArray(automations.id, refIds));
    // One organization-scope decision, made only when some row is not the viewer's own.
    let manage: boolean | null = null;
    for (const r of rows) {
      const owner = r.runAsUserId === viewerUserId;
      if (!owner && manage === null) manage = await canManage(perms, tx, { userId: viewerUserId });
      out.set(r.id, { name: owner || manage ? r.name : null, trigger: r.triggerKind });
    }
    return out;
  };
}

export interface UsableBot {
  id: string;
  displayName: string;
  personal: boolean;
  unitName: string | null;
  /** The bot's cell is configured and running. */
  ready: boolean;
  row: AgentRow;
}

/** A bot (live or not) with the path of its unit, for the resolver. */
async function botWithUnit(tx: Tx, agentId: string) {
  const [r] = await tx
    .select({ agent: agents, unitName: orgUnits.name, unitPath: orgUnits.path })
    .from(agents)
    .leftJoin(orgUnits, eq(orgUnits.id, agents.unitId))
    .where(and(eq(agents.id, agentId), isNull(agents.deletedAt)))
    .limit(1);
  return r ?? null;
}

const agentFactsOf = (row: AgentRow, unitPath: readonly string[] | null): AgentFacts => ({
  scope: row.scope,
  ownerUserId: row.ownerUserId,
  disabled: row.status === "disabled",
  unitPath: unitPath ?? [],
});

/**
 * The bots `userId` may build automations with: their own personal bots and the team bots they may see (`bot.read`),
 * never a disabled one. `ready` says whether a run would reach the bot's cell now.
 */
export async function usableBots(tx: Tx, perms: PermissionService, userId: string): Promise<UsableBot[]> {
  const rows = await tx
    .select({ agent: agents, unitName: orgUnits.name, unitPath: orgUnits.path })
    .from(agents)
    .leftJoin(orgUnits, eq(orgUnits.id, agents.unitId))
    .where(
      and(
        isNull(agents.deletedAt),
        ne(agents.status, "disabled"),
        or(eq(agents.scope, "team"), eq(agents.ownerUserId, userId)),
      ),
    )
    .orderBy(asc(agents.name), asc(agents.id));
  const allowed = await perms.filterFor(tx, { kind: "user", userId }, rows, "bot.read", (r) =>
    agentResource(agentFactsOf(r.agent, r.unitPath), userId),
  );
  return allowed.map((r) => ({
    id: r.agent.id,
    displayName: r.agent.name,
    personal: r.agent.scope === "personal",
    unitName: r.unitName ?? null,
    ready: r.agent.status === "ready",
    row: r.agent,
  }));
}

export type TargetCode =
  | "agent_not_member"
  | "target_not_postable"
  | "personal_bot_target"
  | "bot_not_readable"
  | "agent_unavailable";

export type TargetDecision =
  | {
      ok: true;
      conversationId: string | null;
      /** The bot is a personal agent (its owner is the creator): its DM target may open a new chat each run. */
      personal: boolean;
    }
  | { ok: false; code: TargetCode };

/**
 * Whether the bot may deliver to `conv` for `userId` (both sides, in this order so nothing about a conversation the
 * creator cannot read leaks): the creator reads it, the bot is a member and may post, the creator may post, and the bot
 * acting for the creator may read it (agent ∩ human). `null` = allowed.
 */
export async function decideConversation(
  tx: Tx,
  perms: PermissionService,
  a: { agentId: string; userId: string; conv: ConversationRow },
): Promise<"agent_not_member" | "target_not_postable" | null> {
  const { agentId, userId, conv } = a;
  if (conv.kind !== "channel" || conv.archivedAt !== null) return "target_not_postable";
  const humanRes = channelResource(await channelFacts(tx, conv, { kind: "user", id: userId }));
  const human = { kind: "user", userId } as const;
  if (!(await perms.decide(tx, human, "channel.read", humanRes)).allowed) return "target_not_postable";
  const agentFacts = await channelFacts(tx, conv, { kind: "agent", id: agentId });
  if (agentFacts.viewerRole === null) return "agent_not_member";
  const agentRes = channelResource(agentFacts);
  if (!(await perms.decide(tx, { kind: "agent", agentId }, "channel.post", agentRes)).allowed) {
    return "target_not_postable";
  }
  if (!(await perms.decide(tx, human, "channel.post", humanRes)).allowed) return "target_not_postable";
  const reading = await perms.decide(
    tx,
    { kind: "agent", agentId, onBehalfOfUserId: userId },
    "channel.read",
    agentRes,
    humanRes,
  );
  return reading.allowed ? null : "target_not_postable";
}

/**
 * The delivery target of an automation, decided for its creator and its bot (P-08): the bot is live and the creator may
 * see it (`bot.read`); a personal bot delivers only to its owner's DM; a channel target is a text channel, a board
 * target a board channel with one of its own columns, a thread target a top-level message of the conversation; and the
 * conversation passes `decideConversation`. A DM target is the creator's own DM with the bot, resolved per run.
 *
 * Phase 07.24 (D-27, D-34): `boardDateSource` = the board is the date source of "N days before a date" (a board target
 * without a column). For a team bot nothing changes (its items run in the cards' threads, so the full conversation
 * decision applies). For a personal bot, whose runs never land in the board, it is the one non-DM target allowed: a live
 * board channel its owner reads (`channel.read` for the person only; nothing is asked of the bot, which is never a
 * member and never posts there), else `target_not_postable`. Every other personal non-DM target stays
 * `personal_bot_target`.
 */
export async function decideTarget(
  tx: Tx,
  perms: PermissionService,
  a: { agentId: string; userId: string; target: AutomationTarget; boardDateSource?: boolean | undefined },
): Promise<TargetDecision> {
  const bot = await botWithUnit(tx, a.agentId);
  if (!bot || bot.agent.status === "disabled") return { ok: false, code: "agent_unavailable" };
  const facts = agentFactsOf(bot.agent, bot.unitPath);
  const reads = await perms.decide(
    tx,
    { kind: "user", userId: a.userId },
    "bot.read",
    agentResource(facts, a.userId),
  );
  if (!reads.allowed) return { ok: false, code: "bot_not_readable" };
  if (bot.agent.scope === "personal") {
    if (bot.agent.ownerUserId !== a.userId) return { ok: false, code: "bot_not_readable" };
    if (a.target.kind !== "dm") {
      if (!a.boardDateSource || a.target.kind !== "board" || a.target.columnId !== undefined) {
        return { ok: false, code: "personal_bot_target" };
      }
      return personalBoardSource(tx, perms, { userId: a.userId, conversationId: a.target.conversationId });
    }
  }
  const target = a.target;
  const personal = bot.agent.scope === "personal";
  if (target.kind === "dm") return { ok: true, conversationId: null, personal };

  const [conv] = await tx
    .select()
    .from(conversations)
    .where(eq(conversations.id, target.conversationId))
    .limit(1);
  if (!conv) return { ok: false, code: "target_not_postable" };
  const code = await decideConversation(tx, perms, { agentId: a.agentId, userId: a.userId, conv });
  if (code) return { ok: false, code };

  if (target.kind === "channel" && conv.layout !== "text") return { ok: false, code: "target_not_postable" };
  if (target.kind === "board") {
    if (conv.layout !== "board") return { ok: false, code: "target_not_postable" };
    // 07.24 (D-27): a date trigger's board has no column (the service refuses one until plan 07.24-30 serves it).
    if (target.columnId !== undefined) {
      const [column] = await tx
        .select({ id: boardColumns.id })
        .from(boardColumns)
        .where(and(eq(boardColumns.id, target.columnId), eq(boardColumns.conversationId, conv.id)))
        .limit(1);
      if (!column) return { ok: false, code: "target_not_postable" };
    }
  }
  if (target.kind === "thread") {
    const [root] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, target.threadRootMessageId),
          eq(messages.conversationId, conv.id),
          isNull(messages.threadId),
          isNull(messages.deletedAt),
        ),
      )
      .limit(1);
    if (!root) return { ok: false, code: "target_not_postable" };
  }
  return { ok: true, conversationId: conv.id, personal };
}

/** D-34: a personal bot's board date source: a live board channel its owner reads, nothing asked of the bot. */
async function personalBoardSource(
  tx: Tx,
  perms: PermissionService,
  p: { userId: string; conversationId: string },
): Promise<TargetDecision> {
  const [conv] = await tx.select().from(conversations).where(eq(conversations.id, p.conversationId)).limit(1);
  if (conv?.kind !== "channel" || conv.layout !== "board" || conv.archivedAt !== null) {
    return { ok: false, code: "target_not_postable" };
  }
  const humanRes = channelResource(await channelFacts(tx, conv, { kind: "user", id: p.userId }));
  const reads = await perms.decide(tx, { kind: "user", userId: p.userId }, "channel.read", humanRes);
  if (!reads.allowed) return { ok: false, code: "target_not_postable" };
  return { ok: true, conversationId: conv.id, personal: true };
}

/**
 * Phase 07.23 (D-03, D-15, R12): where a `dm` target's runs land, decided at create and update. "A new chat each run"
 * (`new_chat`) exists only for an agent turn of a personal agent delivering to its owner's DM: agent chats are a
 * personal agent's, and a digest posts its own message. Asked for anywhere else, the choice is refused
 * (`delivery_needs_dm`), and `same` with a target that is not a DM too (the choice travels only with a DM target). Not
 * asked: a new personal agent's DM automation opens a chat each run, anything else keeps the DM; an update keeps the
 * stored choice while the automation stays eligible and falls back to `same` when it no longer is (another target or
 * bot), as the database check requires.
 */
export function dmDeliveryFor(p: {
  requested: AutomationDmDelivery | undefined;
  /** The stored choice (an update); absent on create. */
  stored?: AutomationDmDelivery;
  targetKind: AutomationTargetKind;
  personal: boolean;
  actionKind: AutomationActionKind;
}): { ok: true; dmDelivery: AutomationDmDelivery } | { ok: false; code: "delivery_needs_dm" } {
  const eligible = p.targetKind === "dm" && p.personal && p.actionKind === "agent_turn";
  if (p.requested !== undefined) {
    if (p.targetKind !== "dm" || (p.requested === "new_chat" && !eligible)) {
      return { ok: false, code: "delivery_needs_dm" };
    }
    return { ok: true, dmDelivery: p.requested };
  }
  if (!eligible) return { ok: true, dmDelivery: "same" };
  return { ok: true, dmDelivery: p.stored ?? "new_chat" };
}

/**
 * The label of a `dm` target (07.23 D-03, D-15; UI-SPEC § 9.5): a personal agent delivers into its owner's agent chats
 * ("Your chats with {Agent}" for a new chat each run, "Your first chat with {Agent}" for the DM, which the Agent section
 * shows as the first chat); a team bot into the person's DM as before. `whose` = the run-as person's name when someone
 * else (a manager) reads it.
 */
export function dmTargetLabel(p: {
  personal: boolean;
  dmDelivery: AutomationDmDelivery;
  bot: string;
  whose: string | null;
}): string {
  const owner = p.whose === null ? "Your" : `${p.whose}'s`;
  if (!p.personal) return `${owner} DM with ${p.bot}`;
  return p.dmDelivery === "new_chat" ? `${owner} chats with ${p.bot}` : `${owner} first chat with ${p.bot}`;
}
