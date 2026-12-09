import { UnitRole } from "@ocw/contracts";
import { invitationUnits, orgUnits, type Tx, tenantOf, unitMemberships } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { AuditService } from "../audit";
import type { RealtimeService } from "../realtime";
import { unitResource } from "./permissions/policy";
import type { ResourceFacts } from "./permissions/resolve";
import type { PermissionService } from "./permissions/service";
import { requireUnit, type UnitRow, unitsChanged } from "./units";

/**
 * Phase 07.22 (D-14, UI-SPEC R11): an invitation sent from a team page carries that unit. Identity owns invitations
 * (better-auth's table); this module owns `app.invitation_units` and decides, inside the tenant, whether the inviter may
 * staff the unit: when inviting (the route asserts `unit.members.manage` on `invitationUnitTarget`'s resource) and again
 * when the person accepts (`joinInvitedUnit`, decided FOR THE INVITER, never for the new member). Identity calls these
 * through `organization/index.ts` and never reads the tables.
 */

export interface InvitedUnitDeps {
  perms: Pick<PermissionService, "decide">;
  audit: Pick<AuditService, "record">;
  realtime: Pick<RealtimeService, "appendEvent">;
}

/** The unit as an invitation shows it. */
export interface InvitationUnit {
  id: string;
  name: string;
}

/** Whether `userId` holds a direct membership (any role) of `unitId`: the creator fact of `unitResource` (D-15). */
async function directMember(tx: Tx, unitId: string, userId: string): Promise<boolean> {
  const [row] = await tx
    .select({ userId: unitMemberships.userId })
    .from(unitMemberships)
    .where(and(eq(unitMemberships.unitId, unitId), eq(unitMemberships.userId, userId)))
    .limit(1);
  return row !== undefined;
}

/** `unitResource` for `userId` with the creator facts, so a project's creator may invite to their project (D-15). */
async function staffResource(tx: Tx, unit: UnitRow, userId: string): Promise<ResourceFacts> {
  return unitResource({ ...unit, viewerIsMember: await directMember(tx, unit.id, userId) }, userId);
}

/**
 * The unit an invitation names and the resource `unit.members.manage` is decided on for the inviter. 404
 * `unit_not_found` when the unit is not in the tenant (RLS hides other organizations' units).
 */
export async function invitationUnitTarget(
  tx: Tx,
  unitId: string,
  inviterId: string,
): Promise<{ unit: InvitationUnit; resource: ResourceFacts }> {
  const unit = await requireUnit(tx, unitId);
  return { unit: { id: unit.id, name: unit.name }, resource: await staffResource(tx, unit, inviterId) };
}

/**
 * Stores the unit an invitation carries (one per invitation; a refresh replaces it and its recorder), or removes it when
 * `unitId` is null: whoever refreshes a pending invitation chooses its terms, so a refresh without a unit drops the old
 * one. The caller has already decided `unit.members.manage` for `createdBy` on that unit.
 */
export async function recordInvitationUnit(
  tx: Tx,
  input: { invitationId: string; unitId: string | null; createdBy: string },
): Promise<void> {
  const { organizationId } = tenantOf(tx);
  if (input.unitId === null) {
    await tx.delete(invitationUnits).where(eq(invitationUnits.invitationId, input.invitationId));
    return;
  }
  await tx
    .insert(invitationUnits)
    .values({
      organizationId,
      invitationId: input.invitationId,
      unitId: input.unitId,
      createdBy: input.createdBy,
    })
    .onConflictDoUpdate({
      target: [invitationUnits.organizationId, invitationUnits.invitationId],
      set: { unitId: input.unitId, createdBy: input.createdBy, createdAt: sql`now()` },
    });
}

/** The units the given invitations carry (absent = none), for the invitation views. */
export async function invitedUnitsOf(
  tx: Tx,
  invitationIds: readonly string[],
): Promise<Map<string, InvitationUnit>> {
  if (invitationIds.length === 0) return new Map();
  const rows = await tx
    .select({ invitationId: invitationUnits.invitationId, id: orgUnits.id, name: orgUnits.name })
    .from(invitationUnits)
    .innerJoin(
      orgUnits,
      and(
        eq(orgUnits.organizationId, invitationUnits.organizationId),
        eq(orgUnits.id, invitationUnits.unitId),
      ),
    )
    .where(inArray(invitationUnits.invitationId, [...invitationIds]));
  return new Map(rows.map((r) => [r.invitationId, { id: r.id, name: r.name }]));
}

export type JoinInvitedUnitResult = "joined" | "skipped" | "none";

/**
 * On acceptance (in the accept route's tenant transaction): the new member joins the invitation's unit as a member only
 * if the inviter may STILL staff it (`unit.members.manage`, decided for the inviter's current facts: a lead who stopped
 * leading, a deactivated inviter or a deny rule all refuse). The join is audited like the members route with the
 * inviter as actor (`via: "invitation"`) and emits `units.updated`; a refusal is audited as `invitation.unit_skipped`.
 * No row (none sent, or the unit was deleted and the row cascaded) means nothing to join.
 */
export async function joinInvitedUnit(
  tx: Tx,
  deps: InvitedUnitDeps,
  input: { invitationId: string; userId: string },
): Promise<JoinInvitedUnitResult> {
  const { invitationId, userId } = input;
  const [row] = await tx
    .select({ unitId: invitationUnits.unitId, inviterId: invitationUnits.createdBy })
    .from(invitationUnits)
    .where(eq(invitationUnits.invitationId, invitationId))
    .limit(1);
  if (!row) return "none";
  const unit = await requireUnit(tx, row.unitId);
  const { inviterId } = row;
  const decision = await deps.perms.decide(
    tx,
    { kind: "user", userId: inviterId },
    "unit.members.manage",
    await staffResource(tx, unit, inviterId),
  );
  if (!decision.allowed) {
    await deps.audit.record(tx, {
      action: "invitation.unit_skipped",
      resourceType: "invitation",
      resourceId: invitationId,
      metadata: {
        invitationId,
        unitId: unit.id,
        inviterId,
        reason: "inviter_lost_access",
        ...(decision.denial ? { permissionReason: decision.denial.reason } : {}),
      },
    });
    return "skipped";
  }
  const role = UnitRole.enum.member;
  const [inserted] = await tx
    .insert(unitMemberships)
    .values({
      organizationId: tenantOf(tx).organizationId,
      unitId: unit.id,
      userId,
      role,
      addedBy: inviterId,
    })
    .onConflictDoNothing()
    .returning({ userId: unitMemberships.userId });
  if (!inserted) return "joined";
  await deps.audit.record(tx, {
    action: "unit_membership.added",
    resourceType: "org_unit",
    resourceId: unit.id,
    actorKind: "user",
    actorId: inviterId,
    userId: inviterId,
    metadata: { unitId: unit.id, userId, role, via: "invitation", invitationId },
  });
  await unitsChanged(deps, tx, unit.id, "members");
  return "joined";
}
