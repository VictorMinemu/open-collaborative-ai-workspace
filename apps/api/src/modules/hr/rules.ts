import type { HrCurrency, HrRaiseRule, HrRaiseRuleCreate } from "@ocw/contracts";
import { hrGroups, hrRaiseRules, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, inArray, isNotNull, type SQL, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import { assertNotOwnRaiseRule } from "./own-pay";
import { findPerson } from "./people";
import { rebuildProposedMonths } from "./stale";

/**
 * Phase 07.19 (PD-04, D-22, D-24; ADR-0054): raise rules on a person xor a group, append-only. Nothing here updates or
 * deletes a row (the app role holds neither privilege on the table): a replacement is a new rule that `supersedes` the
 * old one, a disable is a new row with `disabled = true` that supersedes it. The effective rules are the rows nothing
 * supersedes, minus the disable rows. Reads run as the transaction's user (a person's own rules through RLS, a group's
 * only under the HR lens); writes run under the lens.
 */

export type RaiseRuleRow = typeof hrRaiseRules.$inferSelect;

export function toRaiseRule(r: RaiseRuleRow): HrRaiseRule {
  return {
    id: r.id,
    personId: r.personId,
    groupId: r.groupId,
    kind: r.kind,
    months: r.months,
    onDate: r.onDate,
    amountMinor: r.amountMinor,
    deltaMinor: r.deltaMinor,
    currency: r.currency as HrCurrency,
    levelName: r.levelName,
    requiresApproval: r.requiresApproval,
    supersedes: r.supersedes,
    disabled: r.disabled,
    createdAt: new Date(r.createdAt).toISOString(),
  };
}

/**
 * The effective rules the transaction may read for `target` (every target when omitted), oldest first: rows nothing
 * supersedes, disable rows excluded.
 */
export async function listEffectiveRules(
  tx: Tx,
  target: { personId?: string; groupId?: string } = {},
): Promise<HrRaiseRule[]> {
  const where: SQL[] = [];
  if (target.personId) where.push(eq(hrRaiseRules.personId, target.personId));
  if (target.groupId) where.push(eq(hrRaiseRules.groupId, target.groupId));
  const rows = await tx
    .select()
    .from(hrRaiseRules)
    .where(where.length > 0 ? and(...where) : undefined)
    .orderBy(asc(hrRaiseRules.createdAt), asc(hrRaiseRules.id));
  const superseded = await supersededAmong(
    tx,
    rows.map((r) => r.id),
  );
  return rows.filter((r) => !r.disabled && !superseded.has(r.id)).map(toRaiseRule);
}

/** Which of `ids` some row supersedes (a replacement or a disable, possibly on a row the caller cannot read). */
async function supersededAmong(tx: Tx, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await tx
    .select({ supersedes: hrRaiseRules.supersedes })
    .from(hrRaiseRules)
    .where(and(isNotNull(hrRaiseRules.supersedes), inArray(hrRaiseRules.supersedes, [...ids])));
  return new Set(rows.map((r) => r.supersedes).filter((id): id is string => id !== null));
}

/** The rule `id` when the transaction may read it, else 404. */
async function requireRule(tx: Tx, id: string): Promise<RaiseRuleRow> {
  const [row] = await tx.select().from(hrRaiseRules).where(eq(hrRaiseRules.id, id)).limit(1);
  if (!row) throw notFound("Raise rule not found", "rule_not_found");
  return row;
}

/**
 * 409 `rule_superseded` when a rule was already replaced or disabled (the timeline stays a single line). Two requests
 * superseding the same rule at once are serialised by a transaction-scoped advisory lock on the rule (the table grants
 * no UPDATE, so `FOR UPDATE` is not available), so the second one sees the first one's row.
 */
async function assertNotSuperseded(tx: Tx, id: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`hr.raise_rule:${id}`}, 0))`);
  if ((await supersededAmong(tx, [id])).size > 0) {
    throw new HttpError(409, "rule_superseded", "That raise rule was already replaced or disabled");
  }
}

/**
 * Inserts a rule (the caller holds the HR lens). The person must be visible, the group live; a superseded rule must be
 * an effective rule of the same target. Audited `hr.raise_rule_added` with ids and the kind.
 */
export async function addRaiseRule(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  body: HrRaiseRuleCreate,
  createdBy: string,
): Promise<HrRaiseRule> {
  if (body.personId && !(await findPerson(tx, body.personId))) {
    throw new HttpError(400, "person_not_found", "That person does not exist");
  }
  if (body.groupId) {
    const [group] = await tx
      .select({ archivedAt: hrGroups.archivedAt })
      .from(hrGroups)
      .where(eq(hrGroups.id, body.groupId))
      .limit(1);
    if (!group || group.archivedAt !== null) {
      throw new HttpError(400, "group_not_found", "That group does not exist");
    }
  }
  // PD-16 (code review CR-02): never a rule on one's own pay (a group's only with approval, see `own-pay.ts`).
  await assertNotOwnRaiseRule(tx, body, createdBy);
  if (body.supersedes) {
    const [old] = await tx.select().from(hrRaiseRules).where(eq(hrRaiseRules.id, body.supersedes)).limit(1);
    const sameTarget =
      old !== undefined &&
      !old.disabled &&
      (old.personId ?? null) === (body.personId?.toLowerCase() ?? null) &&
      (old.groupId ?? null) === (body.groupId?.toLowerCase() ?? null);
    if (!sameTarget) throw new HttpError(400, "rule_not_found", "The rule to replace does not exist");
    await assertNotSuperseded(tx, old.id);
  }
  const [row] = await tx
    .insert(hrRaiseRules)
    .values({
      organizationId: tenantOf(tx).organizationId,
      personId: body.personId,
      groupId: body.groupId,
      kind: body.kind,
      months: body.months,
      onDate: body.onDate,
      amountMinor: body.amountMinor,
      deltaMinor: body.deltaMinor,
      currency: body.currency,
      levelName: body.levelName,
      requiresApproval: body.requiresApproval,
      supersedes: body.supersedes,
      createdBy,
    })
    .returning();
  if (!row) throw new Error("raise rule insert failed");
  await core.audit.record(tx, {
    action: "hr.raise_rule_added",
    resourceType: "hr_raise_rule",
    resourceId: row.id,
    metadata: {
      ruleId: row.id,
      personId: row.personId,
      groupId: row.groupId,
      kind: row.kind,
      supersedes: row.supersedes,
    },
  });
  await rebuildProposedMonths(core, tx, null);
  return toRaiseRule(row);
}

/**
 * Disables an effective rule by inserting a row that supersedes it with `disabled = true` (the caller holds the HR
 * lens). Audited `hr.raise_rule_disabled`.
 */
export async function disableRaiseRule(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  id: string,
  createdBy: string,
): Promise<HrRaiseRule> {
  const old = await requireRule(tx, id);
  await assertNotOwnRaiseRule(tx, old, createdBy);
  if (old.disabled) throw new HttpError(409, "rule_superseded", "That raise rule is already disabled");
  await assertNotSuperseded(tx, old.id);
  const [row] = await tx
    .insert(hrRaiseRules)
    .values({
      organizationId: old.organizationId,
      personId: old.personId,
      groupId: old.groupId,
      kind: old.kind,
      months: old.months,
      onDate: old.onDate,
      amountMinor: old.amountMinor,
      deltaMinor: old.deltaMinor,
      currency: old.currency,
      levelName: old.levelName,
      requiresApproval: old.requiresApproval,
      supersedes: old.id,
      disabled: true,
      createdBy,
    })
    .returning();
  if (!row) throw new Error("raise rule insert failed");
  await core.audit.record(tx, {
    action: "hr.raise_rule_disabled",
    resourceType: "hr_raise_rule",
    resourceId: old.id,
    metadata: { ruleId: row.id, supersedes: old.id, personId: old.personId, groupId: old.groupId },
  });
  await rebuildProposedMonths(core, tx, null);
  return toRaiseRule(row);
}
