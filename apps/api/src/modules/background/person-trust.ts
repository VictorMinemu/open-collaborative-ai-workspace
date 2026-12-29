import {
  effectiveTrust,
  Id,
  type PersonMessagesPolicy,
  type PersonTrustCardView,
  PersonTrustEntry,
  type PersonTrustLevel,
  PersonTrustList,
  PersonTrustUpdate,
} from "@ocw/contracts";
import { orgMembers, personTrust, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { loadPolicy } from "../bot-capabilities";
import type { BackgroundDeps } from "./access";

/**
 * ADR-0151: what a person lets their agent do with one colleague's requests. Always read and written in the owner's own
 * transaction (owner-only RLS): nobody else, an admin included, can see it or set it.
 */

export async function maximumTrust(tx: Tx): Promise<PersonMessagesPolicy> {
  return (await loadPolicy(tx)).personMessages;
}

export async function storedTrust(tx: Tx, personId: string): Promise<PersonTrustLevel | null> {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const [row] = await tx
    .select({ level: personTrust.level })
    .from(personTrust)
    .where(and(eq(personTrust.ownerId, userId), eq(personTrust.personId, personId)))
    .limit(1);
  return row?.level ?? null;
}

/** The level that counts now: the owner's, never above the organization's maximum. */
export async function trustNow(tx: Tx, personId: string): Promise<PersonMessagesPolicy> {
  return effectiveTrust(await storedTrust(tx, personId), await maximumTrust(tx));
}

export async function activeMember(tx: Tx, userId: string): Promise<{ id: string; name: string } | null> {
  const [row] = await tx
    .select({ id: orgMembers.userId, name: orgMembers.displayName })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, userId), isNull(orgMembers.deactivatedAt)))
    .limit(1);
  return row ?? null;
}

/** Stores the owner's level for a colleague. `always` above the organization's maximum is refused, never trimmed. */
export async function setTrust(
  tx: Tx,
  core: Core,
  p: { personId: string; level: PersonTrustLevel; via: "chat" | "card" | "settings"; agentId?: string },
): Promise<PersonTrustEntry> {
  const { organizationId, userId } = tenantOf(tx);
  const person = await activeMember(tx, p.personId);
  if (!userId || !person || person.id === userId) throw notFound("Person not found", "person_not_found");
  if (p.level === "always" && (await maximumTrust(tx)) !== "always")
    throw conflict("Your organization does not allow agents to do this without asking.", "org_limit");
  // Any change ends the Undo of an earlier receipt.
  const values = {
    level: p.level,
    setVia: p.via,
    previous: null,
    receiptMessageId: null,
    updatedAt: new Date().toISOString(),
  };
  const [row] = await tx
    .insert(personTrust)
    .values({ organizationId, ownerId: userId, personId: person.id, ...values })
    .onConflictDoUpdate({
      target: [personTrust.organizationId, personTrust.ownerId, personTrust.personId],
      set: values,
    })
    .returning();
  if (!row) throw notFound();
  await core.audit.record(tx, {
    action: "person_trust.changed",
    resourceType: "user",
    resourceId: person.id,
    ...(p.agentId ? { agentId: p.agentId } : {}),
    metadata: { personId: person.id, level: p.level, via: p.via },
  });
  return PersonTrustEntry.parse({
    userId: person.id,
    name: person.name,
    level: row.level,
    updatedAt: new Date(row.updatedAt).toISOString(),
  });
}

/** Which message tells the owner what their words changed, and the level its Undo brings back. */
export async function keepReceipt(
  tx: Tx,
  p: { personId: string; messageId: string; previous: PersonTrustLevel },
): Promise<void> {
  await tx
    .update(personTrust)
    .set({ receiptMessageId: p.messageId, previous: p.previous })
    .where(and(eq(personTrust.ownerId, tenantOf(tx).userId ?? ""), eq(personTrust.personId, p.personId)));
}

/** The receipts among these messages whose change still stands (owner-only rows: nobody else gets a view). */
async function receiptViews(tx: Tx, messageIds: string[], viewerId: string) {
  const rows = await tx
    .select()
    .from(personTrust)
    .where(and(eq(personTrust.ownerId, viewerId), inArray(personTrust.receiptMessageId, messageIds)));
  return new Map<string, PersonTrustCardView>(
    rows.flatMap((r) =>
      r.receiptMessageId ? [[r.receiptMessageId, { personId: r.personId, undo: r.previous }]] : [],
    ),
  );
}

export function registerPersonTrust(app: App, deps: BackgroundDeps): void {
  const { core, perms } = deps;
  core.chatAgent.registerCardView("person_trust", {
    viewsOf: (tx, messageIds, viewerId) => receiptViews(tx, messageIds, viewerId),
  });
  const user = { config: { authz: "user" as const }, preHandler: [core.identity.requireUser] };
  const tags = ["background"];
  app.get(
    "/person-trust",
    { ...user, schema: { tags, response: { 200: PersonTrustList } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "member.read");
        const rows = await tx
          .select({
            userId: personTrust.personId,
            name: orgMembers.displayName,
            level: personTrust.level,
            updatedAt: personTrust.updatedAt,
          })
          .from(personTrust)
          .innerJoin(orgMembers, eq(orgMembers.userId, personTrust.personId))
          .where(and(eq(personTrust.ownerId, authOf(req).userId), isNull(orgMembers.deactivatedAt)))
          .orderBy(asc(orgMembers.displayName));
        return {
          maximum: await maximumTrust(tx),
          people: rows.map((r) => ({ ...r, updatedAt: new Date(r.updatedAt).toISOString() })),
        };
      });
    },
  );
  app.put(
    "/person-trust/:userId",
    {
      ...user,
      schema: {
        tags,
        params: z.strictObject({ userId: Id }),
        body: PersonTrustUpdate,
        response: { 200: PersonTrustEntry },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "member.read");
        return setTrust(tx, core, { personId: req.params.userId, level: req.body.level, via: "settings" });
      }),
  );
}
