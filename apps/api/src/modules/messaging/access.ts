import type { MessagingAccess } from "@ocw/contracts";
import { messagingAcl, orgMembers, type Tx } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { authOf, type Core, tenant } from "../../core";
import { conflict, forbidden, notFound } from "../../lib/errors";
import { orgResource, type PermissionService } from "../organization";
import { type Link, lockLink } from "./leases";

export async function access(
  tx: Tx,
  perms: PermissionService,
  req: FastifyRequest,
): Promise<MessagingAccess> {
  await perms.assertCan(req, tx, "org.read");
  const allowed = await perms.viewerCan(req, tx, orgResource(), [
    "messaging.manage",
    "messaging.assign",
    "messaging.read",
    "messaging.reply",
  ]);
  return {
    manage: allowed.includes("messaging.manage"),
    assign: allowed.includes("messaging.assign"),
    read: allowed.includes("messaging.read"),
    reply: allowed.includes("messaging.reply"),
  };
}

/**
 * ADR-0070's routes are the organization's inbox. A member's personal link (phase 34) is never one of its accounts:
 * every org route reaches a link through here or `orgLinkOnly`, so a personal link id answers 404, for admins too.
 */
export function orgLinkOnly<T extends Pick<Link, "mode">>(l: T): T {
  if (l.mode === "personal") throw notFound();
  return l;
}
export async function lockOrgLink(tx: Tx, id: string) {
  return orgLinkOnly(await lockLink(tx, id));
}
export interface Deps {
  core: Core;
  perms: PermissionService;
}
export function userRoute({ core }: Deps) {
  return { config: { authz: "user" as const }, onRequest: core.identity.requireUser };
}
export function accountTx<T>(
  d: Deps,
  req: FastifyRequest,
  id: string,
  revision: number | undefined,
  fn: (tx: Tx, l: Link, userId: string) => Promise<T>,
  operator = true,
) {
  const { userId } = authOf(req);
  return d.core.db.withTenant(tenant(req), async (tx) => {
    await d.perms.assertCan(req, tx, "messaging.manage");
    const l = await lockOrgLink(tx, id);
    if (operator && !(await mayManageLink(tx, d.perms, l.id, userId))) throw forbidden();
    if (revision !== undefined && revision !== l.revision)
      throw conflict("Another operator changed this account.", "changed");
    return fn(tx, l, userId);
  });
}
export async function aclFor(tx: Tx, linkId: string, userId: string) {
  const [row] = await tx
    .select({ acl: messagingAcl })
    .from(messagingAcl)
    .innerJoin(
      orgMembers,
      and(
        eq(orgMembers.organizationId, messagingAcl.organizationId),
        eq(orgMembers.userId, messagingAcl.userId),
      ),
    )
    .where(
      and(eq(messagingAcl.linkId, linkId), eq(messagingAcl.userId, userId), isNull(orgMembers.deactivatedAt)),
    );
  return row?.acl;
}
export async function mayManageLink(tx: Tx, perms: PermissionService, linkId: string, userId: string) {
  return (
    !!(await aclFor(tx, linkId, userId))?.operator &&
    (await perms.decide(tx, { kind: "user", userId }, "messaging.manage")).allowed
  );
}
export async function mayAssign(tx: Tx, perms: PermissionService, linkId: string, userId: string) {
  return (
    !!(await aclFor(tx, linkId, userId))?.dispatcher &&
    (await perms.decide(tx, { kind: "user", userId }, "messaging.assign")).allowed
  );
}
export async function inboxAccess(
  tx: Tx,
  perms: PermissionService,
  linkId: string,
  userId: string,
  reply = false,
) {
  return (
    !!(await aclFor(tx, linkId, userId))?.inbox &&
    (await perms.decide(tx, { kind: "user", userId }, reply ? "messaging.reply" : "messaging.read")).allowed
  );
}
