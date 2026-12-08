import type { HrChange } from "@ocw/contracts";
import {
  hrLedger,
  hrMonthlyInputs,
  hrPayouts,
  hrPeople,
  hrPersonGroups,
  hrRaiseRules,
  hrTerms,
  type Tx,
} from "@ocw/db";
import { eq } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import { sameId } from "./access";

/**
 * Phase 07.21 (PD-16; code review CR-02): nobody sets their own pay. A manager's own pay is always set by another HR
 * manager, so the rule is enforced where money is written, not only on the `hr.change` card:
 * - terms, monthly inputs (invoices included), adjustments and a person's raise rules (`assertNotOwnPay`), whether the
 *   panel's REST route or a confirmed proposal calls the service;
 * - the person's groups (a group brings its raise rules) and a raise rule without approval on a group the caller is in
 *   (its steps would apply to them unseen; with approval each step is a card another manager decides);
 * - the account link: nobody unlinks or moves their own record, and nobody links their account to a record that
 *   already has pay (`assertOwnLinkAllowed`). Otherwise unlink → change → relink, or hire with terms → link, would
 *   bypass every check above, which looks the link up at decision time.
 * The card's `canDecide` asks the same questions (`changeIsOwnPay`), so another manager can decide what one may not.
 * Ids compare case-insensitively (`sameId`). Reads run under the caller's HR lens (every person, every row).
 */

/** The 403 of every refusal here: says who sets a manager's pay. */
export function ownPay(): HttpError {
  return new HttpError(
    403,
    "own_record",
    "You can't set your own pay. Another HR manager sets it: ask one of them to make this change.",
  );
}

/** The person row's linked account, or undefined when the transaction reads no such person. */
async function linkedUserOf(tx: Tx, personId: string): Promise<string | null | undefined> {
  const [p] = await tx
    .select({ userId: hrPeople.userId })
    .from(hrPeople)
    .where(eq(hrPeople.id, personId))
    .limit(1);
  return p === undefined ? undefined : p.userId;
}

/** Whether person `personId` is linked to `userId`'s account. */
export async function isOwnPerson(tx: Tx, personId: string, userId: string | null): Promise<boolean> {
  if (!userId) return false;
  return sameId(await linkedUserOf(tx, personId), userId);
}

/** 403 `own_record` when `personId` is the actor's own person (a user-less actor, a job, is never refused here). */
export async function assertNotOwnPay(tx: Tx, personId: string, actorUserId: string | null): Promise<void> {
  if (await isOwnPerson(tx, personId, actorUserId)) throw ownPay();
}

/** Whether `userId`'s own person is a member of group `groupId`. */
export async function isInOwnGroup(tx: Tx, groupId: string, userId: string | null): Promise<boolean> {
  if (!userId) return false;
  const rows = await tx
    .select({ userId: hrPeople.userId })
    .from(hrPersonGroups)
    .innerJoin(hrPeople, eq(hrPeople.id, hrPersonGroups.personId))
    .where(eq(hrPersonGroups.groupId, groupId));
  return rows.some((r) => sameId(r.userId, userId));
}

/** Whether the person has any pay: terms, inputs, ledger lines, payouts or their own raise rules. */
export async function hasPay(tx: Tx, personId: string): Promise<boolean> {
  const probes = [
    tx.select({ id: hrTerms.id }).from(hrTerms).where(eq(hrTerms.personId, personId)).limit(1),
    tx
      .select({ id: hrMonthlyInputs.personId })
      .from(hrMonthlyInputs)
      .where(eq(hrMonthlyInputs.personId, personId))
      .limit(1),
    tx.select({ id: hrLedger.id }).from(hrLedger).where(eq(hrLedger.personId, personId)).limit(1),
    tx.select({ id: hrPayouts.id }).from(hrPayouts).where(eq(hrPayouts.personId, personId)).limit(1),
    tx.select({ id: hrRaiseRules.id }).from(hrRaiseRules).where(eq(hrRaiseRules.personId, personId)).limit(1),
  ];
  for (const probe of probes) if ((await probe).length > 0) return true;
  return false;
}

/**
 * Whether changing person `person`'s account link to `next` is the actor deciding about their own pay: unlinking or
 * moving their own record (always), or linking their account to a record that already has pay. Linking oneself to a
 * record with no pay yet is allowed: every later pay change is refused above.
 */
export async function isOwnLinkChange(
  tx: Tx,
  person: { id: string; userId: string | null },
  next: string | null,
  actorUserId: string | null,
): Promise<boolean> {
  if (!actorUserId || sameId(person.userId, next) || (person.userId === null && next === null)) return false;
  if (sameId(person.userId, actorUserId)) return true;
  return sameId(next, actorUserId) && (await hasPay(tx, person.id));
}

/** 403 `own_record` for `isOwnLinkChange`. */
export async function assertOwnLinkAllowed(
  tx: Tx,
  person: { id: string; userId: string | null },
  next: string | null,
  actorUserId: string | null,
): Promise<void> {
  if (await isOwnLinkChange(tx, person, next, actorUserId)) throw ownPay();
}

/** 403 `own_record` for a raise rule (or its disable) about the actor's own pay (see the file comment). */
export async function assertNotOwnRaiseRule(
  tx: Tx,
  rule: { personId: string | null; groupId: string | null; requiresApproval: boolean },
  actorUserId: string | null,
): Promise<void> {
  if (rule.personId) return assertNotOwnPay(tx, rule.personId, actorUserId);
  if (rule.groupId && !rule.requiresApproval && (await isInOwnGroup(tx, rule.groupId, actorUserId))) {
    throw ownPay();
  }
}

/**
 * Whether a proposed change is about `userId`'s own pay, for the card's `canDecide` (the services refuse the same at
 * apply). A hire names no stored person yet: its link is what is checked later.
 */
export async function changeIsOwnPay(tx: Tx, change: HrChange, userId: string): Promise<boolean> {
  switch (change.kind) {
    case "terms.add":
    case "raise_step.approve":
    case "inputs.set":
    case "invoice.set":
    case "adjustment.add":
      return isOwnPerson(tx, change.personId, userId);
    case "raise_rule.add":
      if (change.rule.personId) return isOwnPerson(tx, change.rule.personId, userId);
      return (
        change.rule.groupId !== null &&
        !change.rule.requiresApproval &&
        isInOwnGroup(tx, change.rule.groupId, userId)
      );
    case "person.update": {
      if (change.patch.userId === undefined) return false;
      const current = await linkedUserOf(tx, change.personId);
      if (current === undefined) return false;
      return isOwnLinkChange(tx, { id: change.personId, userId: current }, change.patch.userId, userId);
    }
    default:
      return false;
  }
}
