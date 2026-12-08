import {
  computeMonth,
  formatMinor,
  type HrChange,
  type HrCurrency,
  type HrDueStep,
  HrEngineInput,
} from "@ocw/contracts";
import {
  approvalRequests,
  hrGroups,
  hrPayRoutes,
  hrProposals,
  messages,
  type Tx,
  tenantOf,
  withSavepoint,
} from "@ocw/db";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import type { ApprovalService } from "../approval";
import { type Directory, loadDirectory } from "../chat";
import type { PermissionService } from "../organization";
import { sameId } from "./access";
import { RAISE_WAITING_TEXT } from "./agenda-text";
import { managersConversation } from "./build";
import { loadEngineInput } from "./load";
import { summaryAudience } from "./month-kind";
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
 * shown: the card is server-composed (T-07.19-17-02). 07.19 review CR-04: every value that routes money or data (the
 * linked account, the payer, the intermediary, currencies, FX, commission, default route, dates) is shown as
 * `before → after` in `details`, members by their directory name and handle, so nothing is confirmed blind.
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
    // 07.21-03 (PD-02): a hire names no stored person yet; its apply creates one.
    case "person.hire":
      return null;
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
  /** CR-04: the new values of the change, `before → after` for an edit (`Intermediary: A (@a) → B (@b)`). */
  details: string | null;
  /** `new terms for Mara Quill: 1,300.00 USD a month from 1 Jan 2027` (no trailing period). */
  sentence: string;
  /** 07.21-03: the card's own title when the kind has one (`Add Lina Sol (starts 1 Feb 2027)`); else `HR change · …`. */
  title?: string;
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

/** `Ana Ruiz (@ana.ruiz)`, `none` for no one, `an unknown member` for an id outside the directory. */
function memberLabel(dir: Directory, id: string | null | undefined): string {
  if (!id) return "none";
  const m = dir.users.get(id.toLowerCase());
  return m ? `${m.displayName} (@${m.handle})` : "an unknown member";
}

type Detail = { label: string; before?: string; after: string };

/** `Label: before → after` (only `Label: after` for a new value, or when nothing changes), joined with ` · `. */
function detailsText(list: readonly Detail[]): string | null {
  const parts = list.map((d) =>
    d.before === undefined || d.before === d.after
      ? `${d.label}: ${d.after}`
      : `${d.label}: ${d.before} → ${d.after}`,
  );
  return parts.length ? clip(parts.join(" · "), 500) : null;
}

const text = (v: string | null | undefined) => (v === null || v === undefined || v === "" ? "none" : v);
const percent = (v: string) => `${v} %`;

/** The route fields a card names, in a stable order (CR-04). */
const ROUTE_DETAILS = [
  ["name", "Name"],
  ["payerUserId", "Payer"],
  ["intermediaryUserId", "Intermediary"],
  ["payCurrency", "Pay currency"],
  ["fundingCurrency", "Funding currency"],
  ["fxSource", "FX source"],
  ["commissionPercent", "Commission"],
  ["commissionFixedMinor", "Fixed commission"],
  ["payByDay", "Pay by day"],
  ["archived", "Archived"],
] as const;

type RouteValues = {
  name: string;
  payerUserId: string | null;
  intermediaryUserId: string | null;
  payCurrency: string;
  fundingCurrency: string | null;
  fxSource: string | null;
  commissionPercent: string;
  commissionFixedMinor: number;
  payByDay: number;
  archived: boolean;
};

function routeValue(dir: Directory, r: RouteValues, key: (typeof ROUTE_DETAILS)[number][0]): string {
  switch (key) {
    case "payerUserId":
    case "intermediaryUserId":
      return memberLabel(dir, r[key]);
    case "commissionPercent":
      return percent(r.commissionPercent);
    case "commissionFixedMinor":
      return money(r.commissionFixedMinor, r.fundingCurrency ?? r.payCurrency);
    case "payByDay":
      return String(r.payByDay);
    case "archived":
      return r.archived ? "yes" : "no";
    default:
      return text(r[key]);
  }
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

async function routeRow(tx: Tx, id: string) {
  const [r] = await tx.select().from(hrPayRoutes).where(eq(hrPayRoutes.id, id)).limit(1);
  return r ?? null;
}

async function routeLabel(tx: Tx, id: string | null): Promise<string> {
  return id ? await routeName(tx, id) : "none";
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
  // Code review WR-05: ids compare case-insensitively (the HR agent may type a UUID in upper case).
  const own = input.people.find((x) => sameId(x.personId, p.personId));
  if (!own) return null;
  const out = computeMonth(
    HrEngineInput.parse({ ...input, people: [own], quotes: [], routeIssues: undefined }),
  );
  return (
    out.dueSteps.find(
      (s) =>
        sameId(s.personId, p.personId) &&
        sameId(s.ruleId, p.ruleId) &&
        s.effectiveOn === p.effectiveOn &&
        s.requiresApproval &&
        !s.applied,
    ) ?? null
  );
}

/** `1,300.00 USD a month from 1 Feb 2027`, or `paid by invoice in USD from 1 Feb 2027`. */
function termsLine(t: {
  basis: keyof typeof BASIS_UNIT | "invoice";
  amountMinor: number | null;
  currency: string;
  effectiveFrom: string;
}) {
  const what =
    t.basis === "invoice" || t.amountMinor === null
      ? `paid by invoice in ${t.currency}`
      : `${money(t.amountMinor, t.currency)} ${BASIS_UNIT[t.basis]}`;
  return `${what} from ${dayName(t.effectiveFrom)}`;
}

/** The words of a change (see the file comment), read under the caller's HR lens. */
export async function describeChange(tx: Tx, c: HrChange): Promise<ChangeWords> {
  return withDetails(await describeBase(tx, c), await describeDetails(tx, c));
}

/** The details joined to the words: their own card field and the end of the sentence. */
function withDetails(w: Omit<ChangeWords, "details">, details: string | null): ChangeWords {
  return { ...w, details, sentence: details ? `${w.sentence} (${details})` : w.sentence };
}

/**
 * CR-04: the values of a change that route money or data, `before → after` against the stored row. Null for the
 * changes whose words already carry every value (amounts, dates, inputs, rates).
 */
async function describeDetails(tx: Tx, c: HrChange): Promise<string | null> {
  switch (c.kind) {
    case "person.hire": {
      // 07.21-03 (D-20, PD-02): who is invited where, e.g. "Groups: LatAm · Email: … · Invitation: yes" (an external:
      // "Invitation: no — no account (external)"). The email is shown to the managers who decide the card (the
      // proposal is theirs only); it never enters audit or the person's row.
      const groups: string[] = [];
      for (const id of c.person.groupIds) groups.push((await groupName(tx, id)) ?? "Unknown group");
      const invite = c.invite && c.email !== null;
      return detailsText([
        { label: "Groups", after: groups.length ? groups.join(", ") : "none" },
        { label: "Email", after: text(c.email) },
        { label: "Invitation", after: invite ? "yes" : "no — no account (external)" },
        ...(c.terms ? [{ label: "Terms", after: termsLine(c.terms) }] : []),
      ]);
    }
    case "person.create": {
      if (!c.person.userId) return null;
      const dir = await loadDirectory(tx);
      return detailsText([{ label: "Linked account", after: memberLabel(dir, c.person.userId) }]);
    }
    case "person.update": {
      const row = await findPerson(tx, c.personId);
      const dir = c.patch.userId !== undefined ? await loadDirectory(tx) : null;
      const list: Detail[] = [];
      if (c.patch.userId !== undefined && dir) {
        list.push({
          label: "Linked account",
          before: memberLabel(dir, row?.userId),
          after: memberLabel(dir, c.patch.userId),
        });
      }
      if (c.patch.displayName !== undefined)
        list.push({ label: "Name", before: text(row?.displayName), after: c.patch.displayName });
      if (c.patch.status !== undefined)
        list.push({ label: "Status", before: text(row?.status), after: c.patch.status });
      if (c.patch.startDate !== undefined) {
        list.push({
          label: "Start date",
          before: row?.startDate ? dayName(row.startDate) : "none",
          after: c.patch.startDate ? dayName(c.patch.startDate) : "none",
        });
      }
      if (c.patch.endDate !== undefined) {
        list.push({
          label: "End date",
          before: row?.endDate ? dayName(row.endDate) : "none",
          after: c.patch.endDate ? dayName(c.patch.endDate) : "none",
        });
      }
      if (c.patch.notes !== undefined) list.push({ label: "Notes", after: "changed" });
      return detailsText(list);
    }
    case "group.update": {
      const [row] = await tx.select().from(hrGroups).where(eq(hrGroups.id, c.groupId)).limit(1);
      const list: Detail[] = [];
      if (c.patch.name !== undefined)
        list.push({ label: "Name", before: text(row?.name), after: c.patch.name });
      if (c.patch.defaultRouteId !== undefined) {
        list.push({
          label: "Default route",
          before: await routeLabel(tx, row?.defaultRouteId ?? null),
          after: await routeLabel(tx, c.patch.defaultRouteId),
        });
      }
      if (c.patch.timePolicy !== undefined)
        list.push({ label: "Time policy", before: text(row?.timePolicy), after: c.patch.timePolicy });
      if (c.patch.currency !== undefined)
        list.push({ label: "Currency", before: text(row?.currency), after: c.patch.currency });
      if (c.patch.ladder !== undefined) {
        list.push({ label: "Ladder", after: c.patch.ladder.map((l) => l.name).join(", ") || "none" });
      }
      if (c.patch.archived !== undefined)
        list.push({ label: "Archived", after: c.patch.archived ? "yes" : "no" });
      return detailsText(list);
    }
    case "route.create": {
      const dir = await loadDirectory(tx);
      const r: RouteValues = { ...c.route, archived: false };
      return detailsText(
        ROUTE_DETAILS.filter(([key]) => key !== "name" && key !== "archived").map(([key, label]) => ({
          label,
          after: routeValue(dir, r, key),
        })),
      );
    }
    case "route.update": {
      const row = await routeRow(tx, c.routeId);
      if (!row) return null;
      const dir = await loadDirectory(tx);
      const before: RouteValues = {
        name: row.name,
        payerUserId: row.payerUserId,
        intermediaryUserId: row.intermediaryUserId,
        payCurrency: row.payCurrency,
        fundingCurrency: row.fundingCurrency,
        fxSource: row.fxSource,
        commissionPercent: row.commissionPercent ?? "0",
        commissionFixedMinor: row.commissionFixedMinor ?? 0,
        payByDay: row.payByDay,
        archived: row.archivedAt !== null,
      };
      const after: RouteValues = { ...before };
      for (const [key] of ROUTE_DETAILS) {
        if (c.patch[key] !== undefined) Object.assign(after, { [key]: c.patch[key] });
      }
      return detailsText(
        ROUTE_DETAILS.filter(([key]) => c.patch[key] !== undefined).map(([key, label]) => ({
          label,
          before: routeValue(dir, before, key),
          after: routeValue(dir, after, key),
        })),
      );
    }
    default:
      return null;
  }
}

async function describeBase(tx: Tx, c: HrChange): Promise<Omit<ChangeWords, "details">> {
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
    case "person.hire": {
      const from = dayName(c.person.startDate);
      return {
        person: c.person.displayName,
        change: "New hire",
        amount: null,
        from,
        sentence: `add ${c.person.displayName} to HR from ${from}`,
        title: `Add ${c.person.displayName} (starts ${from})`,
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
 * 07.19 review IN-02: proposals still `pending` whose approval can no longer be decided (it expired, or it was closed
 * without a decision) turn `gone`. A decision closes its own proposal (`change-kind.ts` `settled`); nothing decides an
 * expired request, so the organization's next proposal sweeps them. Returns how many were closed.
 */
export async function closeStaleProposals(tx: Tx): Promise<number> {
  const stale = tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.kind, HR_CHANGE_KIND),
        or(sql`${approvalRequests.status} <> 'pending'`, sql`${approvalRequests.expiresAt} <= now()`),
      ),
    );
  const closed = await tx
    .update(hrProposals)
    .set({ status: "gone", decidedAt: sql`now()` })
    .where(and(eq(hrProposals.status, "pending"), inArray(hrProposals.approvalRequestId, stale)))
    .returning({ id: hrProposals.id });
  return closed.length;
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
  await closeStaleProposals(tx);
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

/**
 * Phase 07.21 (HRO-05, PD-11; ADR-0056): a TURN-LESS proposal the platform makes for the HR agent (the agenda's due raise
 * steps, `agenda.ts` → `time-notify.ts`), in a user-less transaction: the same `hr_proposals` row and `hr.change`
 * request as `createHrProposal`, with `requestedByAgentId` = the HR agent, no asking user and no event. Its card goes
 * to the managers' conversation (`managersConversation`, no reply target) only when every human reader there holds
 * `hr.manage` (`summaryAudience`, T-07.21-10-03); otherwise the request has no card (decided from the panel or the
 * inbox) and that conversation gets `pointer` only. A refused card or pointer never blocks the request (PD-11).
 * Audited `hr.raise_proposed { proposalId, personId, ruleId, approvalId }` for a raise step, `hr.change_proposed`
 * otherwise (ids only).
 */
export async function createScheduledProposal(
  tx: Tx,
  deps: {
    core: Pick<Core, "audit" | "realtime" | "chatAgent">;
    perms: PermissionService;
    approvals: Pick<ApprovalService, "request">;
  },
  p: { change: HrChange; agentId: string; pointer?: string },
): Promise<{ proposalId: string; approvalId: string; cardMessageId: string | null }> {
  const { change, agentId } = p;
  const personId = changePersonId(change);
  await closeStaleProposals(tx);
  const [row] = await tx
    .insert(hrProposals)
    .values({
      organizationId: tenantOf(tx).organizationId,
      kind: change.kind,
      payload: change,
      personId,
      requestedByAgentId: agentId,
      requestedForUserId: null,
      eventId: null,
      tainted: false,
    })
    .returning({ id: hrProposals.id });
  if (!row) throw new Error("hr proposal insert returned no row");
  const base = {
    kind: HR_CHANGE_KIND,
    resourceId: row.id,
    requestedByAgentId: agentId,
    requestedForUserId: null,
    eventId: null,
  };

  const target = await managersConversation(deps.core, deps.perms, tx, { agentId });
  const conversationId = "conversationId" in target ? target.conversationId : null;
  const everyReaderManages =
    conversationId !== null && (await summaryAudience(tx, deps.perms, conversationId)) !== "anyone";
  // The card runs chat's agent checks in its own savepoint: a refusal leaves the request without a card.
  const carded =
    conversationId !== null && everyReaderManages
      ? await withSavepoint(
          tx,
          async (sp) => {
            try {
              return await deps.approvals.request(sp, {
                ...base,
                card: { agentId, conversationId, threadRootMessageId: null },
              });
            } catch (err) {
              if (err instanceof HttpError) return null;
              throw err;
            }
          },
          (r) => r !== null,
        )
      : null;
  const approval = carded ?? (await deps.approvals.request(tx, base));
  if (!carded && conversationId !== null && !everyReaderManages) {
    const body = p.pointer ?? RAISE_WAITING_TEXT;
    await withSavepoint(
      tx,
      async (sp) => {
        try {
          await deps.core.chatAgent.postAgentMessageIn(sp, {
            agentId,
            conversationId,
            threadRootId: null,
            body,
            idempotencyKey: `hr:proposal_pointer:${row.id}`,
          });
          return true;
        } catch (err) {
          if (err instanceof HttpError) return false;
          throw err;
        }
      },
      (ok) => ok,
    );
  }
  await tx.update(hrProposals).set({ approvalRequestId: approval.id }).where(eq(hrProposals.id, row.id));
  const raise = change.kind === "raise_step.approve" ? change : null;
  await deps.core.audit.record(tx, {
    action: raise ? "hr.raise_proposed" : "hr.change_proposed",
    resourceType: "hr_proposal",
    resourceId: row.id,
    actorKind: "agent",
    actorId: agentId,
    agentId,
    metadata: raise
      ? { proposalId: row.id, personId, ruleId: raise.ruleId, approvalId: approval.id }
      : {
          proposalId: row.id,
          kind: change.kind,
          personId,
          approvalId: approval.id,
          eventId: null,
          tainted: false,
        },
  });
  const [req] = await tx
    .select({ cardMessageId: approvalRequests.cardMessageId })
    .from(approvalRequests)
    .where(eq(approvalRequests.id, approval.id))
    .limit(1);
  return { proposalId: row.id, approvalId: approval.id, cardMessageId: req?.cardMessageId ?? null };
}
