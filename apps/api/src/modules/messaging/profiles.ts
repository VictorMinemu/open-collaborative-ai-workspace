import {
  detectSensitive,
  IdParams,
  MessagingAllowance,
  MessagingAutomation,
  MessagingConsent,
  MessagingConsents,
  MessagingProfile,
  MessagingProfiles,
  MessagingPublish,
  MessagingScope,
  messagingDisclosure,
  modelRefKey,
} from "@ocw/contracts";
import {
  agents,
  messagingDays as days,
  messagingLinks as links,
  messagingProfiles as profiles,
  type Tx,
  messagingThreads as threads,
} from "@ocw/db";
import { and, asc, eq, isNull, ne, sql } from "drizzle-orm";
import { type App, authOf, tenant } from "../../core";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { accountTx, type Deps, lockOrgLink, userRoute } from "./access";
import { changeLink } from "./accounts";
import { nextOpening, serviceWindow, validateAdmissionPolicy } from "./admission-policy";
import { invalidate } from "./invalidate";
import type { Link } from "./leases";
import {
  activeProfiles,
  eligibleModels,
  type Profile,
  profileBot,
  profileChoices,
  resolvePublicProfile,
} from "./profile-access";

function view({ id, agentId, scope, revision, consent, ownerId }: Profile) {
  const approved = MessagingScope.parse(scope);
  return MessagingProfile.parse({
    id,
    agentId,
    revision,
    consent,
    scope: approved,
    personal: !!ownerId,
    disclosure: messagingDisclosure(approved.purpose),
  });
}
async function policyChange(tx: Tx, d: Deps, l: Link, prior?: string) {
  await invalidate(tx, d.core, l.id);
  if (prior)
    await tx
      .update(threads)
      .set({
        waiting: true,
        reason: "profile_changed",
        fresh: false,
        updatedAt: sql`now()`,
        revision: sql`revision+1`,
      })
      .where(and(eq(threads.profileId, prior), isNull(threads.assignee)));
  // A withdrawn or replaced sole purpose cannot leave the switch armed for its successor.
  await changeLink(tx, l, {
    revision: l.revision + 1,
    ...(prior && l.mode === "public" ? { automatic: false } : {}),
  });
}
async function profileOptions(tx: Tx, d: Deps, l: Link, userId: string): Promise<MessagingProfiles> {
  return {
    revision: l.revision,
    bots: await profileChoices(tx, d, userId),
    profiles: (await activeProfiles(tx, l.id)).map(view),
    models: await eligibleModels(tx, d),
  };
}
async function canEnable(tx: Tx, d: Deps, l: Link, now = new Date()) {
  if (
    !l.retentionDays ||
    !l.enabled ||
    !l.drained ||
    l.status !== "connected" ||
    !l.claimed ||
    !l.verifiedAt ||
    !l.leaseUntil ||
    Date.parse(l.leaseUntil) <= now.getTime()
  )
    return false;
  const active = await activeProfiles(tx, l.id);
  if (!active.length) return false;
  for (const row of active) {
    const profile = await resolvePublicProfile(tx, d, l, row.id, now);
    if (!profile?.scope.windows.length) return false;
  }
  return true;
}
export function registerProfileRoutes(app: App, d: Deps) {
  const auth = userRoute(d),
    path = "/messaging/accounts/:id",
    { core, perms } = d;
  app.get(
    path + "/profiles",
    { ...auth, schema: { params: IdParams, response: { 200: MessagingProfiles } } },
    async (req) => accountTx(d, req, req.params.id, undefined, (tx, l, u) => profileOptions(tx, d, l, u)),
  );
  app.post(
    path + "/profiles",
    { ...auth, schema: { params: IdParams, body: MessagingPublish, response: { 201: MessagingProfile } } },
    async (req, reply) => {
      const { expectedRevision, agentId } = req.body;
      const result = await accountTx(d, req, req.params.id, expectedRevision, async (tx, l, userId) => {
        const scope = validateAdmissionPolicy(req.body.scope, l.automatic);
        if (
          detectSensitive(
            [scope.name, scope.purpose, scope.instructions, ...scope.topics].join("\n"),
          ).findings.some((f) => f.kind === "secret")
        )
          throw badRequest("Remove secrets from the public profile.");
        const target = await profileBot(tx, d, agentId, userId);
        if (!target) throw forbidden();
        if (!(await eligibleModels(tx, d)).some((m) => modelRefKey(m) === modelRefKey(scope.model)))
          throw badRequest("Choose an eligible model with current pricing.");
        const existing = await activeProfiles(tx, l.id);
        const prior = existing.find((p) => p.agentId === agentId);
        if (l.mode === "public" && existing.length && !prior)
          throw conflict("A public account has one purpose.");
        // A shared account has one civil day and maximum, even if its agents have different hours.
        for (const other of existing.filter((p) => p.agentId !== agentId)) {
          const terms = MessagingScope.parse(other.scope);
          if (
            terms.zone !== scope.zone ||
            terms.accountLimit !== scope.accountLimit ||
            terms.accountMicroEur !== scope.accountMicroEur
          )
            throw badRequest("Use the same account time zone and daily limits.");
        }
        const { ownerId } = target;
        if (prior)
          await tx.update(profiles).set({ supersededAt: sql`now()` }).where(eq(profiles.id, prior.id));
        const [row] = await tx
          .insert(profiles)
          .values({
            organizationId: l.organizationId,
            linkId: l.id,
            agentId,
            ownerId,
            createdBy: userId,
            revision: l.revision + 1,
            scope,
            consent: ownerId ? "pending" : "approved",
            decisionAt: ownerId ? null : sql`now()`,
          })
          .returning();
        if (!row) throw notFound();
        await policyChange(tx, d, l, prior?.id);
        await core.audit.record(tx, {
          action: "messaging.profile_saved",
          resourceType: "messaging_profile",
          resourceId: row.id,
          agentId,
        });
        return view(row);
      });
      return reply.code(201).send(result);
    },
  );
  app.get("/messaging/consents", { ...auth, schema: { response: { 200: MessagingConsents } } }, async (req) =>
    core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "org.read");
      const userId = authOf(req).userId;
      const rows = await tx
        .select({ p: profiles, account: links.label, provider: links.provider })
        .from(profiles)
        .innerJoin(links, and(eq(links.id, profiles.linkId), ne(links.mode, "personal")))
        .innerJoin(agents, eq(agents.id, profiles.agentId))
        .where(
          and(
            eq(profiles.ownerId, userId),
            eq(agents.ownerUserId, userId),
            isNull(agents.deletedAt),
            isNull(profiles.supersededAt),
          ),
        )
        .orderBy(asc(profiles.id));
      return rows.map(({ p, account, provider }) => ({ ...view(p), account, provider }));
    }),
  );
  app.post(
    "/messaging/consents/:id",
    { ...auth, schema: { params: IdParams, body: MessagingConsent, response: { 200: MessagingProfile } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "org.read");
        const { userId } = authOf(req),
          { decision, expectedRevision } = req.body;
        const where = and(
          eq(profiles.id, req.params.id),
          eq(profiles.ownerId, userId),
          isNull(profiles.supersededAt),
        );
        const [ref] = await tx.select({ linkId: profiles.linkId }).from(profiles).where(where);
        if (!ref) throw notFound();
        const l = await lockOrgLink(tx, ref.linkId);
        const [p] = await tx.select().from(profiles).where(where).for("update");
        if (
          !p ||
          p.revision !== expectedRevision ||
          p.consent !== (decision === "withdrawn" ? "approved" : "pending")
        )
          throw conflict("This decision changed.");
        if (decision === "approved" && (await profileBot(tx, d, p.agentId, p.createdBy))?.ownerId !== userId)
          throw forbidden();
        const [saved] = await tx
          .update(profiles)
          .set({ consent: decision, decisionAt: sql`now()` })
          .where(where)
          .returning();
        if (!saved) throw notFound();
        await policyChange(tx, d, l, decision === "approved" ? undefined : p.id);
        await core.audit.record(tx, {
          action: `messaging.profile_${decision}`,
          resourceType: "messaging_profile",
          resourceId: p.id,
          agentId: p.agentId,
        });
        return view(saved);
      }),
  );
  app.patch(
    path + "/automatic",
    {
      ...auth,
      schema: { params: IdParams, body: MessagingAutomation, response: { 200: MessagingProfiles } },
    },
    async (req) =>
      accountTx(d, req, req.params.id, req.body.expectedRevision, async (tx, l, u) => {
        const { automatic } = req.body;
        if (automatic && !(await canEnable(tx, d, l)))
          throw conflict("Check the connection, approvals, hours and current pricing.");
        await invalidate(tx, core, l.id);
        const saved = await changeLink(tx, l, { automatic, revision: l.revision + 1 });
        await core.audit.record(tx, {
          action: automatic ? "messaging.automation_enabled" : "messaging.automation_paused",
          resourceType: "messaging_link",
          resourceId: l.id,
        });
        return profileOptions(tx, d, saved, u);
      }),
  );
  app.get(
    path + "/allowance",
    { ...auth, schema: { params: IdParams, response: { 200: MessagingAllowance } } },
    async (req) =>
      accountTx(d, req, req.params.id, undefined, async (tx, l): Promise<MessagingAllowance> => {
        const [first] = await activeProfiles(tx, l.id);
        const now = new Date(),
          resolved = first && (await resolvePublicProfile(tx, d, l, first.id, now));
        if (!resolved) return { available: false, canEnable: false };
        const { scope } = resolved,
          { open, day } = serviceWindow(scope, now);
        const [ledger] = await tx
          .select()
          .from(days)
          .where(and(eq(days.linkId, l.id), eq(days.day, day), isNull(days.threadId)));
        const { spent = 0, held = 0, admitted = 0 } = ledger ?? {};
        return {
          available: true,
          canEnable: await canEnable(tx, d, l, now),
          tariffRevision: resolved.quote.tariff.revision,
          providerRevision: resolved.quote.tariff.providerRevision,
          day,
          open,
          zone: scope.zone,
          next: nextOpening(scope, now),
          spent,
          held,
          admitted,
          remaining: Math.max(0, scope.accountMicroEur - spent - held),
          remainingCount: Math.max(0, scope.accountLimit - admitted),
        };
      }),
  );
}
