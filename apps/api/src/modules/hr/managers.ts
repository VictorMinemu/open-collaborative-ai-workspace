import type { HrManager } from "@ocw/contracts";
import { orgMembers, permissionRules, type Tx } from "@ocw/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import {
  deleteRuleRow,
  insertRuleRow,
  orgResource,
  type PermissionService,
  rulesChanged,
} from "../organization";
import { assertActiveMember, listHrManagers, userOf } from "./access";

/**
 * Phase 07.19 (D-25, D-37; ADR-0054): the HR managers card. An HR manager is anyone the resolver allows `hr.manage`:
 * admins by role, and members an admin added with one organization-scope user allow rule for `hr.manage` (the same rule
 * fact every other grant uses, pattern `organization/agent-messaging.ts`). Reading the list is an HR manager's; adding
 * or removing someone is rule administration, so it needs `rule.manage` (D-37): an HR manager cannot grant the grain
 * to anyone, themselves included. Rows are written by the organization module's writers (audited
 * `permission_rule.*`), with one `permission_rules.updated` per request and an `hr.managers_changed` with ids only.
 */

const PERMISSION = "hr.manage";
const VIA = "hr_managers";

/** The organization-scope user allow rules for `hr.manage` (one user's when `userId` is given). */
async function managerRules(tx: Tx, userId?: string) {
  return tx
    .select()
    .from(permissionRules)
    .where(
      and(
        eq(permissionRules.permission, PERMISSION),
        eq(permissionRules.subjectKind, "user"),
        eq(permissionRules.effect, "allow"),
        isNull(permissionRules.scopeUnitId),
        isNull(permissionRules.tool),
        isNull(permissionRules.pathPrefix),
        userId ? eq(permissionRules.subjectId, userId) : undefined,
      ),
    );
}

/**
 * Every HR manager by name: exactly the members the resolver allows `hr.manage` (code review WR-09: the card never lists
 * anyone the lens would refuse, nor misses anyone it lets in), each marked `rule` (removable here) when an
 * organization-scope user allow rule names them, else `role`.
 */
export async function listManagers(tx: Tx, perms: PermissionService): Promise<HrManager[]> {
  const allowed = await listHrManagers(tx, perms);
  const ruled = new Set(
    (await managerRules(tx)).map((r) => r.subjectId?.toLowerCase()).filter((id): id is string => !!id),
  );
  const ids = [...new Set(allowed.map((id) => id.toLowerCase()))];
  if (ids.length === 0) return [];
  const members = await tx
    .select({ userId: orgMembers.userId, displayName: orgMembers.displayName })
    .from(orgMembers)
    .where(and(inArray(orgMembers.userId, ids), isNull(orgMembers.deactivatedAt)));
  return members
    .map((m) => {
      const viaRule = ruled.has(m.userId.toLowerCase());
      return {
        userId: m.userId,
        displayName: m.displayName,
        via: viaRule ? ("rule" as const) : ("role" as const),
        removable: viaRule,
      };
    })
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.userId.localeCompare(b.userId));
}

/** 403 unless the request's user holds `rule.manage` (D-37: naming HR managers is rule administration). */
async function requireRuleManage(perms: PermissionService, req: FastifyRequest, tx: Tx): Promise<void> {
  await perms.assertCan(req, tx, "rule.manage", orgResource());
}

/** `PUT /hr/managers/:userId`: one allow rule for an active member; nothing when they already have one. */
export async function addManager(
  core: Core,
  perms: PermissionService,
  req: FastifyRequest,
  tx: Tx,
  userId: string,
): Promise<HrManager[]> {
  await requireRuleManage(perms, req, tx);
  await assertActiveMember(tx, userId);
  if ((await managerRules(tx, userId)).length === 0) {
    const rule = await insertRuleRow(
      core,
      tx,
      {
        scopeUnitId: null,
        subjectKind: "user",
        subjectId: userId.toLowerCase(),
        permission: PERMISSION,
        tool: null,
        effect: "allow",
      },
      { createdBy: userOf(req), metadata: { via: VIA } },
    );
    await rulesChanged(core, tx, rule.id, "hr_managers_add");
    await core.audit.record(tx, {
      action: "hr.managers_changed",
      resourceType: "user",
      resourceId: rule.subjectId ?? userId,
      metadata: { userId: rule.subjectId ?? userId, change: "added" },
    });
  }
  return listManagers(tx, perms);
}

/**
 * `DELETE /hr/managers/:userId`: removes the member's allow rules. An admin (a manager by role, no rule) is 400
 * `not_removable`; someone who is not a manager is 404.
 */
export async function removeManager(
  core: Core,
  perms: PermissionService,
  req: FastifyRequest,
  tx: Tx,
  userId: string,
): Promise<HrManager[]> {
  await requireRuleManage(perms, req, tx);
  const rows = await managerRules(tx, userId);
  if (rows.length === 0) {
    const managers = await listHrManagers(tx, perms);
    if (managers.some((id) => id.toLowerCase() === userId.toLowerCase())) {
      throw new HttpError(400, "not_removable", "Admins are HR managers by role; change their role instead");
    }
    throw notFound("That person is not an HR manager", "manager_not_found");
  }
  const removed: string[] = [];
  for (const row of rows) {
    if (await deleteRuleRow(core, tx, row, { via: VIA })) removed.push(row.id);
  }
  const [first] = removed;
  if (first) {
    await rulesChanged(core, tx, first, "hr_managers_remove");
    const subject = rows[0]?.subjectId ?? userId;
    await core.audit.record(tx, {
      action: "hr.managers_changed",
      resourceType: "user",
      resourceId: subject,
      metadata: { userId: subject, change: "removed" },
    });
  }
  return listManagers(tx, perms);
}
