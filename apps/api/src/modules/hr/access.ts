import type { ApprovalHeadline, HrAccess, Permission } from "@ocw/contracts";
import { agents, hrPayRoutes, hrPeople, hrSettings, orgMembers, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { authOf } from "../../core";
import { forbidden, HttpError } from "../../lib/errors";
import { orgResource, type PermissionService } from "../organization";

/**
 * Phase 07.19 (D-24, D-25, D-40, PD-08; ADR-0054): who may do what in the HR area, and the HR lens.
 *
 * The HR lens is the transaction-local setting `app.hr_lens = 'manage'` that the RESTRICTIVE HR row policies
 * (packages/db/sql/post-migrate.sql) trust to show a manager every person, terms row and month of the tenant. This file
 * is the ONLY place it is set: `withHrLens` sets it only after the permission resolver allowed `hr.manage` for the
 * transaction's own user in the same transaction, and restores it afterwards. A unit test walks the source tree and a
 * Semgrep rule (`ocw.hr-lens-outside-access`) keep it that way. Everyone else reads as themselves: RLS shows a member
 * only the person linked to their account and that person's rows. User-less transactions (jobs) need no lens.
 */

/**
 * Whether two ids name the same row, compared case-insensitively (a model or a client may type a UUID in upper case;
 * PostgreSQL's `uuid` compares them equal, JavaScript strings do not). Null or empty never matches.
 */
export const sameId = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** The 403 every manager-only HR action answers (D-25). */
export function managerOnly(): HttpError {
  return new HttpError(403, "manager_only", "Only HR managers can do this");
}

/**
 * Who a manager's action runs as where it also needs another grain (`channel.create`): the signed-in request, or
 * (ADR-0161) the person whose approval applies a change their own agent proposed. Both ask the same resolver.
 */
export interface HrCaller {
  readonly userId: string;
  readonly sessionId: string | null;
  can(tx: Tx, permission: Permission): Promise<boolean>;
  assertCan(tx: Tx, permission: Permission): Promise<void>;
}

export function requestCaller(perms: PermissionService, req: FastifyRequest): HrCaller {
  const { userId, sessionId } = authOf(req);
  return {
    userId,
    sessionId,
    can: (tx, permission) => perms.can(req, tx, permission, orgResource()),
    assertCan: (tx, permission) => perms.assertCan(req, tx, permission, orgResource()),
  };
}

export function personCaller(tx: Tx, perms: PermissionService, userId: string): HrCaller {
  const can = async (tx: Tx, permission: Permission) =>
    (await perms.decide(tx, { kind: "user", userId }, permission, orgResource())).allowed;
  return {
    userId,
    sessionId: tenantOf(tx).sessionId ?? null,
    can,
    async assertCan(tx, permission) {
      if (!(await can(tx, permission))) throw forbidden("You cannot create channels", "not_allowed");
    },
  };
}

/** One resolver decision of an HR grain for `userId` on the organization (never a role read). */
export async function decideHr(
  tx: Tx,
  perms: PermissionService,
  userId: string,
  grain: Permission,
): Promise<boolean> {
  return (await perms.decide(tx, { kind: "user", userId }, grain, orgResource())).allowed;
}

/**
 * An HR request's way out of the inbox (its headline's `open`), only while the resolver allows the viewer `grain`:
 * `hr.manage` for the panel, `hr.read` for their own record and their own steps. Without it, no label and no link.
 * Only for a page that offers the decision: a request decided on its card alone (a change, a person's own time off or
 * correction) leaves it out, and its review links the card's message instead.
 */
export async function openInHr(
  tx: Tx,
  perms: PermissionService,
  viewerUserId: string,
  grain: "hr.manage" | "hr.read",
  target: string,
  label = "Open in HR",
): Promise<Pick<ApprovalHeadline, "open">> {
  return (await decideHr(tx, perms, viewerUserId, grain)) ? { open: { label, target } } : {};
}

/**
 * Runs `fn` with the HR lens on, after the resolver allowed `hr.manage` for `userId` in this transaction; otherwise
 * throws `manager_only` and the lens is never set. `userId` must be the transaction's own user: the lens widens the
 * whole transaction, so it is never set for anyone else. The previous value is restored afterwards (nesting is safe).
 */
export async function withHrLens<T>(
  tx: Tx,
  perms: PermissionService,
  userId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const res = await tx.execute(
    sql`select current_setting('app.user_id', true) as uid, current_setting('app.hr_lens', true) as lens`,
  );
  const current = res.rows[0] as { uid: string | null; lens: string | null } | undefined;
  if (!current?.uid || current.uid.toLowerCase() !== userId.toLowerCase()) {
    throw new Error("the HR lens is only set for the transaction's own user");
  }
  if (!(await decideHr(tx, perms, userId, "hr.manage"))) throw managerOnly();
  const previous = current.lens ?? "";
  if (previous === "manage") return fn();
  await tx.execute(sql`select set_config('app.hr_lens', 'manage', true)`);
  let result: T;
  try {
    result = await fn();
  } catch (err) {
    // An aborted transaction refuses the restore; the original error is the one that matters (and ends the tx).
    await tx.execute(sql`select set_config('app.hr_lens', ${previous}, true)`).catch(() => {});
    throw err;
  }
  await tx.execute(sql`select set_config('app.hr_lens', ${previous}, true)`);
  return result;
}

/** 403 `manager_only` unless the request's user holds `hr.manage` (a request decision, recorded as decided). */
export async function requireHrManager(perms: PermissionService, req: FastifyRequest, tx: Tx): Promise<void> {
  if (!(await perms.can(req, tx, "hr.manage", orgResource()))) throw managerOnly();
}

/** Active members the resolver allows `hr.manage` (admins and delegates), sorted by id, at most 200. */
export async function listHrManagers(tx: Tx, perms: PermissionService): Promise<string[]> {
  const ids = await perms.usersAllowed(tx, {
    candidates: "members",
    permission: "hr.manage",
    resourceFor: () => orgResource(),
  });
  return ids.slice(0, 200);
}

/** Whether `userId` pays or relays pay on a live route (a route's payer or intermediary, D-05). */
export async function isRouteOperator(tx: Tx, userId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: hrPayRoutes.id })
    .from(hrPayRoutes)
    .where(
      and(
        isNull(hrPayRoutes.archivedAt),
        or(eq(hrPayRoutes.payerUserId, userId), eq(hrPayRoutes.intermediaryUserId, userId)),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** The HR agent's id when it still exists (null when it was removed after setup). */
export async function liveHrAgentId(tx: Tx, agentId: string | null): Promise<string | null> {
  if (!agentId) return null;
  const [row] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, agentId), isNull(agents.deletedAt)));
  return row?.id ?? null;
}

/** `GET /hr/access`: what the caller may see in the HR area (the web's tabs mirror it; every route re-decides). */
export async function hrAccess(tx: Tx, perms: PermissionService, userId: string): Promise<HrAccess> {
  const [settings] = await tx.select({ agentId: hrSettings.agentId }).from(hrSettings).limit(1);
  // Read as the user: RLS shows a member only the person linked to their own account.
  const [record] = await tx
    .select({ id: hrPeople.id })
    .from(hrPeople)
    .where(eq(hrPeople.userId, userId))
    .limit(1);
  return {
    setUp: settings !== undefined,
    manager: await decideHr(tx, perms, userId, "hr.manage"),
    operator: await isRouteOperator(tx, userId),
    hasRecord: record !== undefined,
    agentId: await liveHrAgentId(tx, settings?.agentId ?? null),
    canManageManagers: await decideHr(tx, perms, userId, "rule.manage"),
  };
}

/** The request's user id (HR routes are user-only). */
export const userOf = (req: FastifyRequest): string => authOf(req).userId;

/** 400 `member_not_found` unless `userId` is an active member of this organization (RLS keeps it to the tenant). */
export async function assertActiveMember(tx: Tx, userId: string): Promise<void> {
  const [m] = await tx
    .select({ userId: orgMembers.userId })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, userId), isNull(orgMembers.deactivatedAt)))
    .limit(1);
  if (!m)
    throw new HttpError(400, "member_not_found", "That person is not an active member of this workspace");
}
