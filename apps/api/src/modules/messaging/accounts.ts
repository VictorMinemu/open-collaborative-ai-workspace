import {
  IdParams,
  MessagingAccount,
  MessagingAccountCreate,
  MessagingAccountEdit,
  MessagingAccounts,
} from "@ocw/contracts";
import { messagingAcl, messagingLinks, orgMembers, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import { type App, authOf, tenant } from "../../core";
import { badRequest } from "../../lib/errors";
import { orgResource } from "../organization";
import { accountTx, type Deps, userRoute } from "./access";
import { invalidate } from "./invalidate";
import { fence, type Link } from "./leases";
import type { Connections } from "./link-lifecycle";
import { groupAccounts } from "./visibility";

export async function accountView(tx: Tx, l: Link, userId: string): Promise<MessagingAccount> {
  const rows = await tx.select().from(messagingAcl).where(eq(messagingAcl.linkId, l.id));
  return accountSnapshot(l, userId, rows);
}

function accountSnapshot(
  l: Link,
  userId: string,
  rows: readonly (typeof messagingAcl.$inferSelect)[],
): MessagingAccount {
  const mine = rows.find((a) => a.userId === userId);
  const {
    id,
    label,
    mode,
    provider,
    revision,
    status,
    reason,
    enabled,
    automatic,
    masked,
    verifiedAt,
    retentionDays,
    retentionAt,
    retentionBy,
  } = l;
  return MessagingAccount.parse({
    id,
    label,
    mode,
    provider,
    revision,
    status,
    reason,
    enabled,
    automatic,
    masked,
    verifiedAt: verifiedAt ? new Date(verifiedAt).toISOString() : null,
    retentionDays,
    retentionAt: retentionAt ? new Date(retentionAt).toISOString() : null,
    retentionBy,
    operator: !!mine?.operator,
    canReconnect: !!(
      mine?.operator &&
      l.provider === "whatsapp" &&
      l.fingerprint &&
      l.keyRevision &&
      l.riskBy &&
      !l.writer
    ),
    dispatcher: !!mine?.dispatcher,
    acl: rows.map(({ userId, operator, dispatcher, inbox }) => ({ userId, operator, dispatcher, inbox })),
  });
}
export async function changeLink(tx: Tx, l: Link, patch: Partial<typeof messagingLinks.$inferInsert>) {
  const [saved] = await tx.update(messagingLinks).set(patch).where(eq(messagingLinks.id, l.id)).returning();
  if (!saved) throw new Error("Missing messaging account");
  return saved;
}
async function members(tx: Tx, d: Deps) {
  const rows = await tx
    .select({ id: orgMembers.userId, name: orgMembers.displayName })
    .from(orgMembers)
    .where(isNull(orgMembers.deactivatedAt))
    .orderBy(asc(orgMembers.displayName));
  const ids = rows.map((r) => r.id);
  const decider = await d.perms.usersDecider(tx, ids);
  const holders = (key: "manage" | "assign" | "read" | "reply") =>
    new Set(decider.allowed(ids, `messaging.${key}`, orgResource));
  const manage = holders("manage"),
    assign = holders("assign"),
    read = holders("read"),
    reply = holders("reply");
  return rows.map((r) => ({
    ...r,
    manage: manage.has(r.id),
    assign: assign.has(r.id),
    read: read.has(r.id),
    reply: reply.has(r.id),
  }));
}

export function registerAccountRoutes(app: App, d: Deps, c: Connections) {
  const { core, perms } = d,
    auth = userRoute(d);
  const path = "/messaging/accounts";
  app.post(
    path,
    { ...auth, schema: { body: MessagingAccountCreate, response: { 201: MessagingAccount } } },
    async (req, reply) => {
      const { organizationId, userId } = authOf(req);
      const result = await core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "messaging.manage");
        const [link] = await tx
          .insert(messagingLinks)
          .values({ ...req.body, organizationId, createdBy: userId })
          .returning();
        if (!link) throw new Error("Missing account");
        await tx
          .insert(messagingAcl)
          .values({ organizationId, linkId: link.id, userId, operator: true, dispatcher: true });
        await core.audit.record(tx, {
          action: "messaging.created",
          resourceType: "messaging_link",
          resourceId: link.id,
        });
        return accountView(tx, link, userId);
      });
      return reply.code(201).send(result);
    },
  );
  app.get(path, { ...auth, schema: { response: { 200: MessagingAccounts } } }, async (req) =>
    core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "messaging.manage");
      const userId = authOf(req).userId;
      const rows = await tx
        .select({ link: messagingLinks, grant: messagingAcl })
        .from(messagingLinks)
        .leftJoin(
          messagingAcl,
          and(
            eq(messagingAcl.organizationId, messagingLinks.organizationId),
            eq(messagingAcl.linkId, messagingLinks.id),
          ),
        )
        .where(ne(messagingLinks.mode, "personal"))
        .orderBy(asc(messagingLinks.id), asc(messagingAcl.userId));
      const accounts = groupAccounts(rows).map(({ link, grants }) => accountSnapshot(link, userId, grants));
      return {
        accounts,
        members: await members(tx, d),
        available: { whatsapp: !!c.whatsapp, telegram: core.env.OCW_MESSAGING_TELEGRAM === "on" },
      };
    }),
  );
  app.get(
    `${path}/:id`,
    { ...auth, schema: { params: IdParams, response: { 200: MessagingAccount } } },
    async (req) => accountTx(d, req, req.params.id, undefined, accountView, false),
  );
  app.patch(
    `${path}/:id`,
    {
      ...auth,
      schema: { body: MessagingAccountEdit, params: IdParams, response: { 200: MessagingAccount } },
    },
    async (req) => {
      const { acl, label, retentionDays, expectedRevision } = req.body;
      return accountTx(d, req, req.params.id, expectedRevision, async (tx, l, userId) => {
        if (acl) {
          const people = await tx
            .select({ id: orgMembers.userId })
            .from(orgMembers)
            .where(
              inArray(
                orgMembers.userId,
                acl.map((a) => a.userId),
              ),
            );
          const active = await members(tx, d);
          if (
            people.length !== acl.length ||
            acl.some(
              (a) =>
                !active.some(
                  (u) =>
                    u.id === a.userId &&
                    (!a.operator || u.manage) &&
                    (!a.dispatcher || u.assign) &&
                    (!a.inbox || u.read),
                ),
            )
          )
            throw badRequest("Select active, eligible members.");
          await tx.delete(messagingAcl).where(eq(messagingAcl.linkId, l.id));
          await tx
            .insert(messagingAcl)
            .values(acl.map((a) => ({ ...a, organizationId: tenantOf(tx).organizationId, linkId: l.id })));
        }
        if (acl)
          tenantOf(tx).afterCommit(async () => {
            await c.stop(l.id, false);
          });
        await invalidate(tx, core, l.id);
        const revision = l.revision + 1;
        const changed = await changeLink(tx, l, {
          revision,
          ...(label ? { label } : {}),
          ...(acl ? { ...fence(l), status: "paused" as const, automatic: false } : {}),
          ...(retentionDays
            ? {
                retentionDays,
                retentionBy: userId,
                retentionRevision: revision,
                retentionAt: new Date().toISOString(),
              }
            : {}),
        });
        await core.audit.record(tx, {
          action: acl
            ? "messaging.acl_changed"
            : retentionDays
              ? "messaging.retention_changed"
              : "messaging.edited",
          resourceType: "messaging_link",
          resourceId: l.id,
        });
        return accountView(tx, changed, userId);
      });
    },
  );
}
