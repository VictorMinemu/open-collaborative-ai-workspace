import {
  computeMonth,
  formatMinor,
  type HrChange,
  type HrCurrency,
  type HrDueStep,
  HrEngineInput,
} from "@ocw/contracts";
import { hrGroups, hrPayRoutes, hrProposals, messages, type Tx, tenantOf } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import type { ApprovalService } from "../approval";
import { loadEngineInput } from "./load";
import { findPerson } from "./people";
import { dayName, periodName } from "./text";

/**
 * Phase 07.19 (D-06, D-07, D-26, D-39, PD-04, PD-18, PD-26; ADR-0054): what the HR agent proposes. `ocw_hr_propose`
 * stores ONE `hr_proposals` row (an `HrChange`, parsed by the API, never the model's raw object) and requests the
 * `hr.change` approval with its platform `hr` card in the manager's 1:1 DM, in reply to the manager's message. Nothing
 * changes until a holder of `hr.manage` confirms it (`change-kind.ts` applies it through the panel's own services).
 *
 * Everything here runs in the turn's transaction AS the manager, under the HR lens (the caller's `withHrLens`):
 * proposals, people and months are the managers' rows (PD-08).
 *
 * The words of a change (`describeChange`) are composed here from the stored payload and the stored rows only: names
 * are the people's, groups' and routes' own, amounts are `formatMinor` of the payload's integers and dates go through
 * `dayName` / `periodName`. The card, the inbox and the tool's answer read the same words. The model's `note` is never
 * shown: the card is server-composed (T-07.19-17-02).
 */

export const HR_CHANGE_KIND = "hr.change";

export type ProposalRow = typeof hrProposals.$inferSelect;

/** The delivered turn a proposal comes from (`agent_turns`). */
export interface ProposingTurn {
  eventId: string;
  agentId: string;
  userId: string;
  conversationId: string;
  messageId: string;
}

/** The person a change is about (stored on the proposal); null for configuration changes. */
export function changePersonId(c: HrChange): string | null {
  switch (c.kind) {
    case "person.update":
    case "terms.add":
    case "raise_step.approve":
    case "inputs.set":
    case "invoice.set":
    case "adjustment.add":
      return c.personId;
    case "raise_rule.add":
      return c.rule.personId;
    default:
      return null;
  }
}

/** The words of one change: the card's fields and the tool's sentence. */
export interface ChangeWords {
  person: string | null;
  change: string;
  amount: string | null;
  from: string | null;
  /** `new terms for Mara Quill: 1,300.00 USD a month from 1 Jan 2027` (no trailing period). */
  sentence: string;
}

const money = (minor: number, currency: string) => formatMinor(minor, currency as HrCurrency);
const clip = (v: string, max: number) => (v.length <= max ? v : `${v.slice(0, max - 1)}…`);

const BASIS_UNIT = { monthly: "a month", daily: "a day", hourly: "an hour", per_unit: "per unit" } as const;

const PERSON_FIELDS: Record<string, string> = {
  userId: "linked account",
  displayName: "name",
  status: "status",
  startDate: "start date",
  endDate: "end date",
  notes: "notes",
};

/** `status, end date` from a patch's keys (the field names only; values are on the card for dates and status). */
function changedFields(patch: Record<string, unknown>, names: Record<string, string> = {}): string {
  const keys = Object.keys(patch).filter((k) => patch[k] !== undefined);
  return keys.map((k) => names[k] ?? k.replace(/([A-Z])/g, " $1").toLowerCase()).join(", ");
}

async function personName(tx: Tx, personId: string | null): Promise<string | null> {
  if (!personId) return null;
  return (await findPerson(tx, personId))?.displayName ?? "Unknown person";
}

async function groupName(tx: Tx, id: string | null): Promise<string | null> {
  if (!id) return null;
  const [g] = await tx.select({ name: hrGroups.name }).from(hrGroups).where(eq(hrGroups.id, id)).limit(1);
  return g?.name ?? "Unknown group";
}

async function routeName(tx: Tx, id: string): Promise<string> {
  const [r] = await tx
    .select({ name: hrPayRoutes.name })
    .from(hrPayRoutes)
    .where(eq(hrPayRoutes.id, id))
    .limit(1);
  return r?.name ?? "Unknown route";
}

/**
 * PD-04: the engine's due, not yet applied, gated step of `ruleId` on `effectiveOn` for the person, computed from the
 * stored rows of that date's period (never from the model): its amount is what an approval writes. Null when the step
 * is not due (no such rule, not gated, already approved or replaced).
 */
export async function dueStepFor(
  tx: Tx,
  p: { personId: string; ruleId: string; effectiveOn: string },
): Promise<HrDueStep | null> {
  const input = await loadEngineInput(tx, { period: p.effectiveOn.slice(0, 7) });
  const own = input.people.find((x) => x.personId === p.personId);
  if (!own) return null;
  const out = computeMonth(
    HrEngineInput.parse({ ...input, people: [own], quotes: [], routeIssues: undefined }),
  );
  return (
    out.dueSteps.find(
      (s) =>
        s.personId === p.personId &&
        s.ruleId === p.ruleId &&
        s.effectiveOn === p.effectiveOn &&
        s.requiresApproval &&
        !s.applied,
    ) ?? null
  );
}

/** The words of a change (see the file comment), read under the caller's HR lens. */
export async function describeChange(tx: Tx, c: HrChange): Promise<ChangeWords> {
  const person = await personName(tx, changePersonId(c));
  const forPerson = person ? ` for ${person}` : "";
  switch (c.kind) {
    case "person.create": {
      const from = c.person.startDate ? dayName(c.person.startDate) : null;
      return {
        person: c.person.displayName,
        change: "New person",
        amount: null,
        from,
        sentence: `add ${c.person.displayName} to HR${from ? ` from ${from}` : ""}`,
      };
    }
    case "person.update": {
      const fields = changedFields(c.patch, PERSON_FIELDS);
      const dates = [
        c.patch.status ? `status ${c.patch.status}` : null,
        c.patch.endDate ? `end date ${dayName(c.patch.endDate)}` : null,
        c.patch.startDate ? `start date ${dayName(c.patch.startDate)}` : null,
      ].filter((v): v is string => v !== null);
      return {
        person,
        change: `Update ${fields}`,
        amount: null,
        from: null,
        sentence: `update ${person}'s ${fields}${dates.length ? ` (${dates.join(", ")})` : ""}`,
      };
    }
    case "group.create":
      return {
        person: null,
        change: `New group ${c.group.name}`,
        amount: null,
        from: null,
        sentence: `create the group ${c.group.name} (${c.group.currency})`,
      };
    case "group.update": {
      const name = await groupName(tx, c.groupId);
      const fields = changedFields(c.patch);
      return {
        person: null,
        change: `Update group ${name}: ${fields}`,
        amount: null,
        from: null,
        sentence: `update the group ${name}: ${fields}`,
      };
    }
    case "route.create":
      return {
        person: null,
        change: `New pay route ${c.route.name}`,
        amount: null,
        from: null,
        sentence: `create the pay route ${c.route.name} (${c.route.payCurrency})`,
      };
    case "route.update": {
      const name = await routeName(tx, c.routeId);
      const fields = changedFields(c.patch);
      return {
        person: null,
        change: `Update pay route ${name}: ${fields}`,
        amount: null,
        from: null,
        sentence: `update the pay route ${name}: ${fields}`,
      };
    }
    case "terms.add": {
      const t = c.terms;
      const from = dayName(t.effectiveFrom);
      const byInvoice = t.basis === "invoice" || t.amountMinor === null;
      const amount =
        t.basis === "invoice" || t.amountMinor === null
          ? `Paid by invoice in ${t.currency}`
          : `${money(t.amountMinor, t.currency)} ${BASIS_UNIT[t.basis]}`;
      return {
        person,
        change: t.reason ? clip(`New pay terms: ${t.reason}`, 200) : "New pay terms",
        amount,
        from,
        sentence: `new terms${forPerson}: ${byInvoice ? `paid by invoice in ${t.currency}` : amount} from ${from}`,
      };
    }
    case "raise_rule.add": {
      const r = c.rule;
      const target = person ?? (await groupName(tx, r.groupId)) ?? "everyone";
      const amount =
        r.amountMinor !== null
          ? money(r.amountMinor, r.currency)
          : r.deltaMinor !== null
            ? `+${money(r.deltaMinor, r.currency)}`
            : null;
      const when =
        r.kind === "on_date" && r.onDate
          ? `on ${dayName(r.onDate)}`
          : r.kind === "every_months"
            ? `every ${r.months} months`
            : `after ${r.months} months`;
      const gate = r.requiresApproval ? ", confirmed step by step" : "";
      return {
        person: person ?? null,
        change: clip(`New raise rule${r.levelName ? ` to ${r.levelName}` : ""} for ${target}`, 200),
        amount,
        from: when,
        sentence: `a raise rule for ${target}: ${amount ?? "a raise"} ${when}${gate}`,
      };
    }
    case "raise_step.approve": {
      const step = await dueStepFor(tx, c);
      const amount = step ? money(step.amountMinor, step.currency) : null;
      const level = step?.levelName ? ` to ${step.levelName}` : "";
      return {
        person,
        change: `Approve the raise step${level}`,
        amount,
        from: dayName(c.effectiveOn),
        sentence: `approve ${person}'s raise step${level}: ${amount ?? "the engine's amount"} from ${dayName(c.effectiveOn)}`,
      };
    }
    case "inputs.set": {
      const i = c.inputs;
      const parts = [
        i.days.length ? `${i.days.length} day ${i.days.length === 1 ? "entry" : "entries"}` : null,
        i.hours.length ? `${i.hours.length} hour ${i.hours.length === 1 ? "entry" : "entries"}` : null,
        i.units.length ? `${i.units.length} unit ${i.units.length === 1 ? "entry" : "entries"}` : null,
        i.absences.length ? `${i.absences.length} ${i.absences.length === 1 ? "absence" : "absences"}` : null,
        i.missedDays !== null ? `${i.missedDays} missed days` : null,
        i.invoice ? `invoice ${money(i.invoice.amountMinor, i.invoice.currency)}` : null,
      ].filter((v): v is string => v !== null);
      const what = parts.length ? parts.join(", ") : "no inputs";
      return {
        person,
        change: `Monthly inputs for ${periodName(c.period)}`,
        amount: clip(what, 200),
        from: periodName(c.period),
        sentence: `set ${person}'s inputs for ${periodName(c.period)}: ${what}`,
      };
    }
    case "invoice.set": {
      const amount = money(c.amountMinor, c.currency);
      return {
        person,
        change: `Invoice for ${periodName(c.period)}${c.attachmentId ? " (file attached)" : ""}`,
        amount,
        from: periodName(c.period),
        sentence: `${person}'s invoice for ${periodName(c.period)}: ${amount}`,
      };
    }
    case "adjustment.add": {
      const a = c.adjustment;
      const label = { adjustment: "Adjustment", bonus: "Bonus", deduction: "Deduction" }[a.kind];
      const amount = money(a.amountMinor, a.currency);
      return {
        person,
        change: clip(`${label}: ${a.reason}`, 200),
        amount,
        from: periodName(a.period),
        sentence: `${label.toLowerCase()}${forPerson} in ${periodName(a.period)}: ${amount} (${a.reason})`,
      };
    }
    case "fx_rate.manual": {
      const r = c.rate;
      const route = r.routeId ? await routeName(tx, r.routeId) : null;
      const scope = route && r.period ? ` for ${route}, ${periodName(r.period)}` : "";
      return {
        person: null,
        change: `Manual rate ${r.base} → ${r.quote}${scope}`,
        amount: `1 ${r.base} = ${r.rate} ${r.quote}`,
        from: dayName(r.rateAt),
        sentence: `the manual rate 1 ${r.base} = ${r.rate} ${r.quote}${scope}, seen ${dayName(r.rateAt)}`,
      };
    }
  }
}

/**
 * Stores the proposal and requests its approval with the card (see the file comment). The caller holds the HR lens
 * for the turn's human, parsed the change and checked what it names; audited `hr.change_proposed` (ids, the kind and
 * the taint only).
 */
export async function createHrProposal(
  core: Pick<Core, "audit">,
  tx: Tx,
  approvals: ApprovalService,
  p: { turn: ProposingTurn; change: HrChange; tainted: boolean },
): Promise<{ proposalId: string; approvalId: string }> {
  const { turn, change } = p;
  const personId = changePersonId(change);
  const [row] = await tx
    .insert(hrProposals)
    .values({
      organizationId: tenantOf(tx).organizationId,
      kind: change.kind,
      payload: change,
      personId,
      requestedByAgentId: turn.agentId,
      requestedForUserId: turn.userId,
      eventId: turn.eventId,
      tainted: p.tainted,
    })
    .returning({ id: hrProposals.id });
  if (!row) throw new Error("hr proposal insert returned no row");
  const [asked] = await tx
    .select({ threadId: messages.threadId })
    .from(messages)
    .where(eq(messages.id, turn.messageId))
    .limit(1);
  const approval = await approvals.request(tx, {
    kind: HR_CHANGE_KIND,
    resourceId: row.id,
    requestedByAgentId: turn.agentId,
    requestedForUserId: turn.userId,
    eventId: turn.eventId,
    card: {
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      inReplyToMessageId: turn.messageId,
      threadRootMessageId: asked?.threadId ?? null,
    },
  });
  await tx.update(hrProposals).set({ approvalRequestId: approval.id }).where(eq(hrProposals.id, row.id));
  await core.audit.record(tx, {
    action: "hr.change_proposed",
    resourceType: "hr_proposal",
    resourceId: row.id,
    actorKind: "agent",
    actorId: turn.agentId,
    agentId: turn.agentId,
    metadata: {
      proposalId: row.id,
      kind: change.kind,
      personId,
      approvalId: approval.id,
      eventId: turn.eventId,
      tainted: p.tainted,
    },
  });
  return { proposalId: row.id, approvalId: approval.id };
}
