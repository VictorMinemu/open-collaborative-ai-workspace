import { APP_SHARE_KIND, type AppShareInput, type AppShareKind } from "@ocw/contracts";
import {
  agents,
  type agentTurns,
  approvalRequests,
  appShareRequests,
  apps,
  messages,
  orgMembers,
  orgUnits,
  type Tx,
} from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import type { ApprovalKind, ApprovalRow } from "../approval";
import { type AppActor, type Apps, auditActor, invalid } from "./context";
import { administrators, ownTeams, shareApp, sharesOf } from "./share";

/**
 * `app.share` (ADR-0173): the person's agent proposes to share one of their apps. What they wrote in the chat is their
 * permission when it names who gets it (ADR-0150); otherwise they decide on the card. Approved, it is exactly the
 * owner's own share, so the company still waits for an administrator.
 */

export type ShareTurn = Pick<typeof agentTurns.$inferSelect, "eventId" | "conversationId" | "messageId">;
export type Whom = { kind: AppShareKind; id: string | null; name: string };

const CAN = { view: "Look at it", use: "Use it and add to it", edit: "Change the app itself" } as const;
export const fold = (text: string) =>
  text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();

/** Everybody a person can share with. */
async function reachable(tx: Tx, userId: string): Promise<Whom[]> {
  const members = await tx
    .select({ id: orgMembers.userId, name: orgMembers.displayName })
    .from(orgMembers)
    .where(isNull(orgMembers.deactivatedAt));
  return [
    ...members.map((m) => ({ kind: "person" as const, ...m })),
    ...(await ownTeams(tx, userId)).map((t) => ({ kind: "team" as const, id: t.id, name: t.name })),
  ];
}
/** A whole name or one word of it. "Sam" is every Sam, also next to somebody called only that. */
const called = (w: Whom, name: string) => ` ${fold(w.name)} `.includes(` ${name} `);

/** Who the agent means: an id, a name, or `company`. Two people with one name are a question, never a guess. */
export async function whom(tx: Tx, actor: AppActor, said: string): Promise<Whom> {
  const wanted = fold(said);
  if (wanted === "company") return { kind: "company", id: null, name: "Everyone in the company" };
  const all = await reachable(tx, actor.userId);
  const byId = all.filter((w) => w.id === said.trim());
  const matches = byId.length ? byId : all.filter((w) => called(w, wanted));
  if (!matches.length)
    throw invalid([
      `Nobody called "${said}" is in the company, and the person is in no team with that name. For everybody use "company".`,
    ]);
  if (matches.length > 1)
    throw invalid([
      `"${said}" can be: ${matches
        .slice(0, 10)
        .map((m) => `${m.name} (${m.kind}, ${m.id})`)
        .join("; ")}. Ask which one, or use its id.`,
    ]);
  return matches[0]!;
}

const requestOf = (row: ApprovalRow) =>
  and(
    eq(appShareRequests.id, row.resourceId),
    eq(appShareRequests.requestedBy, row.requestedForUserId!),
    eq(appShareRequests.agentId, row.requestedByAgentId!),
  );

async function load(tx: Tx, row: ApprovalRow) {
  if (!row.requestedForUserId || !row.requestedByAgentId) return null;
  const [found] = await tx
    .select({ request: appShareRequests, name: apps.name, icon: apps.icon })
    .from(appShareRequests)
    .innerJoin(apps, and(eq(apps.id, appShareRequests.appId), isNull(apps.archivedAt)))
    .where(requestOf(row));
  if (!found) return null;
  const { targetKind, targetId } = found.request;
  if (targetKind === "organization") return { ...found, who: "Everyone in the company" };
  const [named] =
    targetKind === "person"
      ? await tx
          .select({ name: orgMembers.displayName })
          .from(orgMembers)
          .where(eq(orgMembers.userId, targetId))
      : await tx.select({ name: orgUnits.name }).from(orgUnits).where(eq(orgUnits.id, targetId));
  return named ? { ...found, who: named.name } : null;
}
const loaded = async (tx: Tx, row: ApprovalRow) => {
  const it = await load(tx, row);
  if (!it) throw new HttpError(409, "app_gone", "This proposal is no longer available");
  return it;
};
/** What this person or team is called, whole or by the first word, and nobody else is. */
async function namesOnlyFor(tx: Tx, { request, who }: Awaited<ReturnType<typeof loaded>>) {
  const others = (await reachable(tx, request.requestedBy)).filter((w) => w.id !== request.targetId);
  return [who, who.split(" ")[0]!].filter((name) => !others.some((w) => called(w, fold(name))));
}
const inputOf = ({ targetKind, targetId, role }: typeof appShareRequests.$inferSelect): AppShareInput =>
  targetKind === "organization" ? { kind: "company", role } : { kind: targetKind, id: targetId, role };

/** Proposes one share. `shared`: the person's message already allowed it. */
export async function proposeShare(
  tx: Tx,
  ctx: Apps,
  actor: AppActor & { agentId: string },
  turn: ShareTurn,
  appId: string,
  to: Whom,
  role: AppShareInput["role"],
): Promise<"already" | "shared" | "waiting" | "asked"> {
  const { shares, canShare } = await sharesOf(tx, ctx, actor, appId);
  if (!canShare) throw invalid(["Only its owner can share this app."], "app_owner_only");
  if (to.kind === "company" && role === "edit")
    throw invalid(["The whole company can view or use an app, not edit it."]);
  if (shares.some((s) => s.kind === to.kind && s.id === to.id && s.role === role)) return "already";
  const target = {
    targetKind: to.kind === "company" ? ("organization" as const) : to.kind,
    targetId: to.id ?? actor.organizationId,
    role,
  };
  const outcome = async (allowed: boolean) => {
    if (!allowed) return "asked" as const;
    const now = await sharesOf(tx, ctx, actor, appId);
    return now.shares.some((s) => s.kind === to.kind && s.id === to.id && s.waiting) ? "waiting" : "shared";
  };
  // The same proposal again on this turn is the same card.
  const [same] = await tx
    .select({ approvalId: approvalRequests.id })
    .from(appShareRequests)
    .innerJoin(approvalRequests, eq(approvalRequests.id, appShareRequests.approvalId))
    .where(
      and(
        eq(appShareRequests.appId, appId),
        eq(appShareRequests.eventId, turn.eventId),
        eq(appShareRequests.targetKind, target.targetKind),
        eq(appShareRequests.targetId, target.targetId),
        eq(appShareRequests.role, role),
        isNull(appShareRequests.closedAt),
        eq(approvalRequests.status, "pending"),
      ),
    );
  if (same) return outcome(await ctx.approvals.consentPending(tx, same.approvalId));

  const [request] = await tx
    .insert(appShareRequests)
    .values({
      organizationId: actor.organizationId,
      appId,
      requestedBy: actor.userId,
      ...target,
      agentId: actor.agentId,
      eventId: turn.eventId,
      conversationId: turn.conversationId,
    })
    .returning({ id: appShareRequests.id });
  const [message] = await tx
    .select({ threadId: messages.threadId })
    .from(messages)
    .where(eq(messages.id, turn.messageId));
  const { id: approvalId, consented } = await ctx.approvals.request(tx, {
    kind: APP_SHARE_KIND,
    resourceId: request!.id,
    requestedByAgentId: actor.agentId,
    requestedForUserId: actor.userId,
    eventId: turn.eventId,
    card: {
      agentId: actor.agentId,
      conversationId: turn.conversationId,
      inReplyToMessageId: turn.messageId,
      threadRootMessageId: message?.threadId ?? null,
    },
    linked: async (current, { id }) => {
      await current
        .update(appShareRequests)
        .set({ approvalId: id })
        .where(eq(appShareRequests.id, request!.id));
    },
  });
  await ctx.core.audit.record(tx, {
    action: "app.share_proposed",
    resourceType: "app",
    resourceId: appId,
    ...auditActor(actor),
    metadata: { approvalId, ...target },
  });
  return outcome(consented);
}

export function shareKind(ctx: Apps): ApprovalKind {
  const close = (tx: Tx, row: ApprovalRow) =>
    tx
      .update(appShareRequests)
      .set({ closedAt: sql`now()` })
      .where(and(requestOf(row), isNull(appShareRequests.closedAt)));
  const title = (name: string) => `Share “${name}”`;
  const fields = ({ icon, name, who, request }: Awaited<ReturnType<typeof loaded>>) => [
    { label: "App", value: `${icon} ${name}` },
    { label: "With", value: who },
    { label: "They can", value: CAN[request.role] },
  ];
  return {
    kind: APP_SHARE_KIND,
    mode: "server_apply",
    resourceType: "app_share_request",
    ttlMs: 24 * 60 * 60 * 1000,
    async hashInput(tx, row) {
      const { request: r } = await loaded(tx, row);
      return [r.id, r.appId, r.requestedBy, r.agentId!, r.targetKind, r.targetId, r.role];
    },
    async sameAction(tx, row) {
      const { appId, targetKind, targetId, role } = (await loaded(tx, row)).request;
      return { appId, targetKind, targetId, role };
    },
    // Words are enough to let somebody use an app. Changing it, or everybody having it at once, is seen on the card.
    async needsCard(tx, row) {
      const { request } = await loaded(tx, row);
      if (request.role === "edit") return true;
      if (request.targetKind === "organization")
        return (await administrators(tx, ctx, [request.requestedBy])).length > 0;
      // Somebody else answers to the same name: only the card shows who it is.
      return (await namesOnlyFor(tx, await loaded(tx, row))).length === 0;
    },
    // Who gets it must be the person's own word.
    async said(tx, row) {
      const it = await loaded(tx, row);
      return it.request.targetKind === "organization" ? [] : [await namesOnlyFor(tx, it)];
    },
    canDecide: async (_tx, userId, row) => userId === row.requestedForUserId,
    audience: async (_tx, row) => (row.requestedForUserId ? [row.requestedForUserId] : []),
    isPrivate: async () => true,
    async view(tx, row) {
      const it = await loaded(tx, row);
      return { type: "fields", title: title(it.name), fields: fields(it) };
    },
    async headline(tx, row) {
      const it = await loaded(tx, row);
      return { title: title(it.name), context: `With ${it.who}`, requester: "Your agent", tags: [] };
    },
    async card(tx, row) {
      const it = await loaded(tx, row);
      return {
        card: {
          kind: "approval",
          title: title(it.name),
          summary: "Nobody gets it until you approve.",
          fields: fields(it),
          status: "pending",
          actions: [{ kind: "open", label: "Review", target: `/approvals/${row.id}` }],
        },
        labels: { approve: "Share", deny: "Cancel" },
      };
    },
    link: async () => ({ display: "exact", deviceId: null, resultRoute: null, blocked: null }),
    async applyTopics(tx, row) {
      const mine = row.requestedForUserId ? [row.requestedForUserId] : [];
      const it = await load(tx, row);
      // Sharing with everybody may ask the administrators next.
      const next = it?.request.targetKind === "organization" ? await administrators(tx, ctx) : [];
      return [...new Set([...mine, ...next])].map((id) => `user:${id}`);
    },
    async apply(tx, row, { deciderUserId }) {
      const it = await load(tx, row);
      if (!it || it.request.closedAt || deciderUserId !== it.request.requestedBy)
        return { ok: false, code: "app_gone" };
      const [agent] = await tx.select().from(agents).where(eq(agents.id, it.request.agentId!));
      if (!agent || agent.deletedAt || agent.scope !== "personal" || agent.ownerUserId !== deciderUserId)
        return { ok: false, code: "app_gone" };
      const { organizationId, appId } = it.request;
      try {
        await shareApp(tx, ctx, { organizationId, userId: deciderUserId, madeBy: "person" }, appId, [
          inputOf(it.request),
        ]);
      } catch (error) {
        if (!(error instanceof HttpError) || error.statusCode >= 500) throw error;
        return { ok: false, code: error.code.slice(0, 64) };
      }
      await close(tx, row);
      return { ok: true };
    },
    async settled(tx, row) {
      await close(tx, row);
    },
    async gone(tx, row) {
      const it = await load(tx, row);
      return !it || it.request.closedAt ? "withdrawn" : null;
    },
  };
}
