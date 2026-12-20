import { randomUUID } from "node:crypto";
import {
  isAiChatKind,
  PrivateSignInCancel,
  PrivateSignInChoice,
  type PrivateSignInCommand,
  PrivateSignInHeld,
  PrivateSignInLink,
  type PrivateSignInOperation,
  PrivateSignInOptions,
  PrivateSignInOutcome,
} from "@ocw/contracts";
import {
  agents,
  agentTurns,
  signinPrivateHolds as holds,
  orgMembers,
  browserContexts as pages,
  browserSigninRequests as requests,
  sandboxPolicies,
  type Tx,
} from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, authOf, tenant } from "../../core";
import { conflict, forbidden, notFound } from "../../lib/errors";
import { audienceOf } from "../ai-chat";
import { memberAccountAllowed, memberAccountFacts } from "../bot-capabilities";
import { BOT_TURN_KINDS } from "../chat";
import { privatePerson } from "../identity";
import { browserContextResource, userResource } from "../organization";
import { privateBrowserStep } from "../sandbox";
import { endPrivatePage } from "./private-teardown";
import { reviewedService } from "./profile-services";
import { listSignInProfiles } from "./profiles";
import type { BrowserRouteDeps } from "./routes";
import { announce } from "./takeover";

export const privateRoot = "/browser/sign-ins/operations";
export const privateUnavailable = () =>
  conflict("This sign-in is no longer available. Request a new one.", "signin_unavailable");

async function currentClock(tx: Tx) {
  const [row] = (
    await tx.execute<{ ms: string }>(
      sql`select floor(extract(epoch from clock_timestamp())*1000)::bigint as ms`,
    )
  ).rows;
  if (!row) throw privateUnavailable();
  return Number(row.ms);
}

export function currentTab(deps: BrowserRouteDeps, req: FastifyRequest, input: PrivateSignInLink) {
  const tab = deps.hub?.privateTab(authOf(req), input.contextId, input.leaseId);
  if (!tab) throw forbidden("Take control in this tab first.", "signin_takeover_required");
  return tab;
}

/** Resolve the card server-side. The link grants nothing and contains no
 * choice, capability, credential reference or authentication state. */
async function lockedPage(
  tx: Tx,
  deps: BrowserRouteDeps,
  req: FastifyRequest,
  link: PrivateSignInLink,
  choice?: PrivateSignInChoice,
  generation: string | null = null,
) {
  const { userId } = authOf(req),
    { core, perms, access } = deps;
  const tab = currentTab(deps, req, link);
  if (!tab.active(generation)) throw privateUnavailable();
  const [ref] = await tx
    .select({ eventId: requests.eventId })
    .from(requests)
    .where(
      and(
        eq(requests.cardMessageId, link.messageId),
        eq(requests.contextId, link.contextId),
        eq(requests.requesterUserId, userId),
      ),
    );
  if (!ref) throw notFound();
  const [turn] = await tx
    .select()
    .from(agentTurns)
    .where(
      and(eq(agentTurns.eventId, ref.eventId), eq(agentTurns.userId, userId), isNull(agentTurns.stoppedAt)),
    )
    .for("share");
  if (!turn) throw privateUnavailable();
  const [policy] = await tx.select().from(sandboxPolicies).limit(1).for("share");
  const [bot] = await tx
    .select({
      id: agents.id,
      ownerUserId: agents.ownerUserId,
      capabilities: agents.capabilities,
      status: agents.status,
    })
    .from(agents)
    .where(and(eq(agents.id, turn.agentId), isNull(agents.deletedAt)))
    .for("share");
  const [active] = await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, userId), isNull(orgMembers.deactivatedAt)))
    .for("share");
  if (
    !policy?.enabled ||
    policy.killedAt ||
    !bot ||
    bot.status === "disabled" ||
    (bot.capabilities as Record<string, unknown> | null)?.browser !== true ||
    !active
  )
    throw privateUnavailable();
  if (choice) {
    const [locked] = (
      await tx.execute<{ allowed: boolean }>(
        sql`select app.lock_signin_choice(${choice.profileId}::uuid,${choice.expectedRevision}::integer) as allowed`,
      )
    ).rows;
    if (!locked?.allowed) throw privateUnavailable();
  }
  const [ctx] = await tx
    .select()
    .from(pages)
    .where(and(eq(pages.id, link.contextId), isNull(pages.closedAt)))
    .for("update");
  const [request] = await tx
    .select()
    .from(requests)
    .where(
      and(
        eq(requests.cardMessageId, link.messageId),
        eq(requests.contextId, link.contextId),
        eq(requests.requesterUserId, userId),
        eq(requests.eventId, turn.eventId),
      ),
    )
    .for("update");
  const now = await currentClock(tx);
  if (
    !ctx ||
    !request ||
    ctx.privateGeneration !== generation ||
    ctx.controllerUserId !== userId ||
    ctx.requestedForUserId !== userId ||
    ctx.agentId !== turn.agentId ||
    request.agentId !== turn.agentId ||
    ctx.conversationId !== turn.conversationId ||
    request.conversationId !== turn.conversationId ||
    request.status !== "signing_in" ||
    ctx.pausedFor !== "signin" ||
    request.host !== ctx.host ||
    !ctx.leaseExpiresAt ||
    Date.parse(ctx.leaseExpiresAt) <= now ||
    Date.parse(request.expiresAt) <= now ||
    !ctx.heldUntil ||
    Date.parse(ctx.heldUntil) <= now ||
    !tab.active(generation)
  )
    throw privateUnavailable();
  const reader = await access.isReadable(tx, userId, turn.conversationId, { kinds: BOT_TURN_KINDS });
  if (!reader) throw notFound();
  const resource = browserContextResource({
    reader,
    botOwner: bot.ownerUserId === userId,
    requester: true,
    memberSession: ctx.sessionId !== null,
  });
  await perms.assertCan(req, tx, "browser.watch", resource);
  await perms.assertCan(req, tx, "browser.control", resource);
  const facts = await memberAccountFacts(
    tx,
    {
      conversationId: turn.conversationId,
      conversationKind: turn.conversationKind,
      agentId: turn.agentId,
      humanUserId: userId,
    },
    isAiChatKind(turn.conversationKind) ? await audienceOf(tx, turn.conversationId) : null,
  );
  if (!memberAccountAllowed({ ...facts, hasShare: false })) throw privateUnavailable();
  const service =
    ctx.secure && deps.client && ctx.sessionId === null
      ? reviewedService(core.env, `https://${ctx.host}`)
      : null;
  return { ctx, request, turn, service, tab, now };
}

async function profileOptions(tx: Tx, deps: BrowserRouteDeps, origin: string) {
  const { items } = await listSignInProfiles(tx, deps.core);
  return items
    .filter((p) => p.origin === origin && p.status === "available")
    .slice(0, 100)
    .map((p) => ({
      id: p.id,
      alias: p.alias,
      expiresAt: p.expiresAt,
      revision: p.revision,
      access: p.access,
      factorEnabled: p.access !== "recipient" && p.factorEnabled,
    }));
}

export async function privateFacts(
  tx: Tx,
  deps: BrowserRouteDeps,
  req: FastifyRequest,
  choice: PrivateSignInChoice,
  generation: string | null = null,
) {
  const page = await lockedPage(tx, deps, req, choice, choice, generation);
  const { service } = page;
  if (!service) throw privateUnavailable();
  const profile = (await profileOptions(tx, deps, service.origin)).find(
    (p) => p.id === choice.profileId && p.revision === choice.expectedRevision,
  );
  if (!profile || !page.tab.active(generation)) throw privateUnavailable();
  return { ...page, profile, service };
}

export async function lockedOperation(
  tx: Tx,
  deps: BrowserRouteDeps,
  req: FastifyRequest,
  input: PrivateSignInCommand,
) {
  const { userId, sessionId } = authOf(req);
  const page = await privateFacts(tx, deps, req, input, input.generation);
  const [hold] = await tx
    .select()
    .from(holds)
    .where(
      and(
        eq(holds.generation, input.generation),
        eq(holds.userId, userId),
        eq(holds.sessionId, sessionId),
        isNull(holds.closedAt),
      ),
    )
    .for("update");
  const now = await currentClock(tx);
  if (
    !hold ||
    hold.requestId !== page.request.id ||
    hold.contextId !== page.ctx.id ||
    hold.profileId !== page.profile.id ||
    hold.agentId !== page.ctx.agentId ||
    hold.revision !== page.profile.revision ||
    Date.parse(hold.expiresAt) <= now ||
    Date.parse(page.profile.expiresAt) <= now ||
    !page.tab.active(input.generation)
  )
    throw privateUnavailable();
  return { ...page, now, hold };
}

export function brokerIntent(
  facts: { hold: typeof holds.$inferSelect; service: NonNullable<ReturnType<typeof reviewedService>> },
  intent: PrivateSignInOperation["intent"],
): PrivateSignInOperation {
  const { hold, service } = facts;
  return {
    intent,
    generation: hold.generation,
    target: { orgId: hold.organizationId, agentId: hold.agentId },
    contextId: hold.contextId,
    origin: service.origin,
    serviceId: service.id,
    serviceRevision: service.revision,
    expiresAt: new Date(hold.expiresAt).toISOString(),
  };
}

export async function failPrivateOperation(
  deps: BrowserRouteDeps,
  req: FastifyRequest,
  command: PrivateSignInCancel,
) {
  await deps.core.db.withTenant(tenant(req), (tx) =>
    endPrivatePage(tx, deps.core, deps.client, command.contextId, command.generation),
  );
}

export async function holdPrivateSignIn(
  deps: BrowserRouteDeps,
  req: FastifyRequest,
  input: PrivateSignInChoice,
): Promise<PrivateSignInHeld> {
  const { core, client } = deps;
  const { organizationId, userId, sessionId } = await privatePerson(core, req);
  const generation = randomUUID();
  const command = { ...input, generation };
  const initial = await core.db.withTenant(tenant(req), async (tx) => {
    const { tab, ctx, request, service, profile, now } = await privateFacts(tx, deps, req, input);
    const deadline = Math.min(
      now + 120000,
      Date.parse(request.expiresAt),
      Date.parse(profile.expiresAt),
      Date.parse(ctx.leaseExpiresAt ?? ""),
    );
    if (!Number.isFinite(deadline) || deadline <= now || ctx.leaseInput) throw privateUnavailable();
    const expiresAt = new Date(deadline).toISOString();
    const [hold] = await tx
      .insert(holds)
      .values({
        organizationId,
        userId,
        sessionId,
        contextId: ctx.id,
        requestId: request.id,
        agentId: ctx.agentId,
        profileId: profile.id,
        revision: profile.revision,
        generation,
        expiresAt,
        createdAt: new Date(now).toISOString(),
      })
      .returning();
    if (!hold || !tab.suspend(generation, deadline)) throw privateUnavailable();
    await tx
      .update(pages)
      .set({ privateGeneration: generation, leaseInput: true, leaseExpiresAt: expiresAt })
      .where(eq(pages.id, ctx.id));
    await core.audit.record(tx, {
      action: "signin_private.reserved",
      resourceType: "browser_context",
      resourceId: ctx.id,
      agentId: ctx.agentId,
      metadata: { requestId: request.id },
    });
    return { hold, service };
  });
  try {
    await announce(core.bus, organizationId, input.contextId);
    if (!(await privateBrowserStep(client, brokerIntent(initial, "suspend")))) throw privateUnavailable();
    await privatePerson(core, req);
    return await core.db.withTenant(tenant(req), async (tx) => {
      const { hold } = await lockedOperation(tx, deps, req, command);
      if (hold.state !== "reserving") throw privateUnavailable();
      await tx.update(holds).set({ state: "private" }).where(eq(holds.id, hold.id));
      return { status: "private" as const, generation, expiresAt: new Date(hold.expiresAt).toISOString() };
    });
  } catch {
    await failPrivateOperation(deps, req, command);
    throw privateUnavailable();
  }
}

export function registerPrivateRequestRoutes(app: App, deps: BrowserRouteDeps) {
  const { core, perms } = deps;
  const tags = ["browser"];
  const route = {
    config: { authz: "user" as const },
    preHandler: [core.identity.requireUser],
    bodyLimit: 4096,
  };
  app.post(
    `${privateRoot}/options`,
    { ...route, schema: { tags, body: PrivateSignInLink, response: { 200: PrivateSignInOptions } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      await privatePerson(core, req);
      return core.db.withTenant(tenant(req), async (tx) => {
        const { ctx, service } = await lockedPage(tx, deps, req, req.body);
        if (!service) return { status: "manual" as const };
        return {
          status: "available" as const,
          agentId: ctx.agentId,
          serviceId: service.id,
          serviceRevision: service.revision,
          origin: service.origin,
          profiles: await profileOptions(tx, deps, service.origin),
        };
      });
    },
  );
  app.post(
    `${privateRoot}/hold`,
    { ...route, schema: { tags, body: PrivateSignInChoice, response: { 200: PrivateSignInHeld } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return holdPrivateSignIn(deps, req, req.body);
    },
  );
  app.post(
    `${privateRoot}/cancel`,
    { ...route, schema: { tags, body: PrivateSignInCancel, response: { 200: PrivateSignInOutcome } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { userId, sessionId } = await privatePerson(core, req);
      const input = req.body;
      const tab = currentTab(deps, req, input);
      return core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "account.manage", userResource(userId, userId));
        const [row] = await tx
          .select({ id: holds.id })
          .from(holds)
          .innerJoin(requests, eq(requests.id, holds.requestId))
          .where(
            and(
              eq(holds.generation, input.generation),
              eq(holds.contextId, input.contextId),
              eq(requests.cardMessageId, input.messageId),
              eq(holds.userId, userId),
              eq(holds.sessionId, sessionId),
              isNull(holds.closedAt),
            ),
          );
        if (
          !row ||
          !tab.active(input.generation) ||
          !(await endPrivatePage(tx, core, deps.client, input.contextId, input.generation))
        )
          throw privateUnavailable();
        return { status: "cancelled" as const };
      });
    },
  );
}
