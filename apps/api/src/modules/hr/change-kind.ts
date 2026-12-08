import { type AgentCardField, type ApprovalHeadline, HrChange } from "@ocw/contracts";
import { hrProposals, type Tx, withSavepoint } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { canonicalHash } from "../../lib/canonical-json";
import { conflict, HttpError } from "../../lib/errors";
import type { ApplyResult, ApprovalKind, ApprovalRow } from "../approval";
import type { PermissionService } from "../organization";
import { decideHr, listHrManagers, sameId, withHrLens } from "./access";
import { addAdjustment } from "./adjustments";
import { queueMonthRebuild } from "./build";
import { recordManualRate } from "./fx-store";
import { createGroup, patchGroup } from "./groups";
import { putInputs, readInputs } from "./inputs";
import { termsInForce } from "./me";
import { readAsHr } from "./month-kind";
import { applyHire } from "./onboarding";
import { changeIsOwnPay } from "./own-pay";
import { createPayRoute, patchPayRoute } from "./pay-routes";
import { createPerson, patchPerson, requirePerson } from "./people";
import {
  type ChangeWords,
  changePersonId,
  describeChange,
  dueStepFor,
  HR_CHANGE_KIND,
  type ProposalRow,
} from "./proposals";
import { addRaiseRule } from "./rules";
import { appendTerms, listTerms } from "./terms";

/**
 * Phase 07.19 (D-06, D-07, D-26, D-39, PD-04, PD-26; ADR-0054): `hr.change`, the one approval kind of every change the
 * HR agent proposes (`proposals.ts`). `server_apply`, 7 days; decided by a holder of `hr.manage` (the resolver, live at
 * every read and decision), private (a decision note is audited as its length).
 *
 * - Phase 07.21 (PD-16): nobody decides a pay change (terms, raise steps and rules, inputs, invoices, adjustments, a
 *   link change of their own record) about the person record linked to their own account (`decidesOwnPay`, ids
 *   compared case-insensitively); code review CR-02: the services refuse the same at apply (`own-pay.ts`).
 * - Hash `[proposal.id, kind, canonicalHash(payload), person_id, tainted]`, read from the stored proposal only: a
 *   payload changed since the request never applies (`approval_action_changed`).
 * - The card: a platform `hr` card in the manager's DM with Confirm / Not now / Open in panel and the fields Person,
 *   Change, Amount, From and Details (`describeChange`; CR-04: routing values before → after); a tainted proposal
 *   carries a warning.
 * - `apply`, under the decider's HR lens: the stored payload, parsed again, goes through the SAME service the panel's
 *   route calls (people, groups, routes, terms, raise rules, inputs, adjustments, manual rates); a gated raise step's
 *   amount is the engine's at apply (never the payload's, T-07.19-17-03). A service's refusal (an `HttpError`, e.g.
 *   409 `month_closed`) is the result code: the request becomes `failed`, the card shows it and the bot hears it, and
 *   `settled` marks the proposal `failed` (or `denied`) outside the rolled-back savepoint.
 * - Written rows name the decider (`created_by`) and the HR agent (`created_by_agent_id`) where the table has them.
 * - Audit `hr.change_applied` with ids and the kind only (never a value or an amount).
 */

const RESOURCE_TYPE = "hr_proposal";
const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GONE_TITLE = "This HR proposal is no longer available";
export const TAINTED_INVOICE_WARNING =
  "Proposed after reading an attachment. Check the amount against the invoice.";
export const TAINTED_WARNING = "Proposed after reading outside content. Check every value before confirming.";

async function loadProposal(tx: Tx, id: string, lock = false): Promise<ProposalRow | null> {
  const q = tx.select().from(hrProposals).where(eq(hrProposals.id, id)).limit(1);
  const [row] = lock ? await q.for("update") : await q;
  return row ?? null;
}

/** PD-12: the stored action of a proposal. */
export const proposalAtoms = (p: ProposalRow) =>
  [p.id, p.kind, canonicalHash(p.payload), p.personId ?? "", p.tainted] as const;

const titleOf = (w: ChangeWords) =>
  (w.title ?? (w.person ? `HR change · ${w.person}` : "HR change")).slice(0, 200);

function fieldsOf(w: ChangeWords): AgentCardField[] {
  return [
    ...(w.person ? [{ label: "Person", value: w.person.slice(0, 500) }] : []),
    { label: "Change", value: w.change.slice(0, 500) },
    ...(w.amount ? [{ label: "Amount", value: w.amount.slice(0, 500) }] : []),
    ...(w.from ? [{ label: "From", value: w.from.slice(0, 500) }] : []),
    // CR-04: the values that route money or data, before → after.
    ...(w.details ? [{ label: "Details", value: w.details.slice(0, 500) }] : []),
  ];
}

function warningOf(p: ProposalRow): string | null {
  if (!p.tainted) return null;
  return p.kind === "invoice.set" ? TAINTED_INVOICE_WARNING : TAINTED_WARNING;
}

/**
 * PD-16: whether proposal `proposalId` is about the pay of the person record linked to `deciderUserId` (`own-pay.ts`:
 * terms, raise steps and rules, inputs, invoices, adjustments, and a link change of one's own record; ids compared
 * case-insensitively). Nobody decides one, whatever grains they hold (as nobody approves their own time off,
 * `absence-kind.ts`); the services refuse the same at apply. Read in the caller's transaction as it may read
 * (`readAsHr` decides the lens for a user).
 */
export async function decidesOwnPay(tx: Tx, proposalId: string, deciderUserId: string): Promise<boolean> {
  const [p] = await tx
    .select({ payload: hrProposals.payload })
    .from(hrProposals)
    .where(eq(hrProposals.id, proposalId))
    .limit(1);
  if (!p) return false;
  const change = HrChange.safeParse(p.payload);
  return change.success && (await changeIsOwnPay(tx, change.data, deciderUserId));
}

/** The panel page a proposal opens. */
function panelTarget(p: ProposalRow): string {
  if (p.personId) return `/hr/people/${p.personId}`;
  if (p.kind === "fx_rate.manual") return "/hr/month";
  return "/hr/people";
}

/** Applies a parsed change through the panel's services (see the file comment). Throws a service's `HttpError`. */
async function applyChange(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  change: HrChange,
  actor: { userId: string; agentId: string },
  proposalId: string,
): Promise<void> {
  switch (change.kind) {
    case "person.create":
      await createPerson(core, tx, change.person, actor.userId);
      return;
    case "person.hire":
      // 07.21-03 (PD-02): an active person, its first terms and, with an email, the invite step (`onboarding.ts`).
      await applyHire(tx, core, {
        change,
        deciderUserId: actor.userId,
        agentId: actor.agentId,
        proposalId,
      });
      return;
    case "person.update":
      await patchPerson(core, tx, change.personId, change.patch, actor.userId);
      return;
    case "group.create":
      await createGroup(core, tx, change.group);
      return;
    case "group.update":
      await patchGroup(core, tx, change.groupId, change.patch);
      return;
    case "route.create":
      await createPayRoute(core, tx, change.route);
      return;
    case "route.update":
      await patchPayRoute(core, tx, change.routeId, change.patch);
      return;
    case "terms.add": {
      const person = await requirePerson(tx, change.personId);
      await appendTerms(core, tx, person.id, change.terms, actor);
      return;
    }
    case "raise_rule.add":
      await addRaiseRule(core, tx, change.rule, actor.userId);
      return;
    case "raise_step.approve": {
      const person = await requirePerson(tx, change.personId);
      // PD-04: the amount is the engine's for the due step now, never a figure from the proposal.
      const step = await dueStepFor(tx, change);
      if (!step) throw new HttpError(409, "step_not_due", "That raise step is not waiting for approval");
      const base = termsInForce(await listTerms(tx, person.id), change.effectiveOn);
      if (!base || base.basis === "invoice") {
        throw new HttpError(409, "step_not_due", "That raise step is not waiting for approval");
      }
      await appendTerms(
        core,
        tx,
        person.id,
        {
          effectiveFrom: change.effectiveOn,
          basis: base.basis,
          amountMinor: step.amountMinor,
          currency: step.currency,
          perKmMinor: base.perKmMinor,
          routeId: base.routeId,
          paidVacations: base.paidVacations,
          paidHolidays: base.paidHolidays,
          timePolicy: base.timePolicy,
          reason: step.levelName ? `Raise step to ${step.levelName}` : "Raise step",
          corrects: null,
        },
        actor,
        { ruleId: step.ruleId, on: step.effectiveOn },
      );
      return;
    }
    case "inputs.set": {
      const person = await requirePerson(tx, change.personId);
      await putInputs(core, tx, person.id, change.period, change.inputs, actor.userId);
      return;
    }
    case "invoice.set": {
      // The invoice replaces only the invoice of the month's inputs; the rest stays as entered.
      const person = await requirePerson(tx, change.personId);
      const { personId: _p, period: _m, ...current } = await readInputs(tx, person.id, change.period);
      await putInputs(
        core,
        tx,
        person.id,
        change.period,
        {
          ...current,
          invoice: {
            amountMinor: change.amountMinor,
            currency: change.currency,
            attachmentId: change.attachmentId,
            note: "",
          },
        },
        actor.userId,
      );
      return;
    }
    case "adjustment.add": {
      const person = await requirePerson(tx, change.personId);
      await addAdjustment(core, tx, person.id, change.adjustment, actor);
      return;
    }
    case "fx_rate.manual":
      await recordManualRate(core, tx, {
        userId: actor.userId,
        body: change.rate,
        rebuild: (period) => queueMonthRebuild(core, tx, period),
      });
      return;
  }
}

export function changeKind(deps: {
  core: Pick<Core, "audit" | "jobs">;
  perms: PermissionService;
}): ApprovalKind {
  const { core, perms } = deps;

  /** The proposal as this transaction may read it: `undefined` = not a manager, null = gone. */
  async function readProposal(tx: Tx, id: string): Promise<ProposalRow | null | undefined> {
    const read = await readAsHr(tx, perms, () => loadProposal(tx, id));
    return read.ok ? read.value : undefined;
  }

  async function stored(tx: Tx, row: ApprovalRow): Promise<ProposalRow> {
    const p = await readProposal(tx, row.resourceId);
    if (!p) throw conflict(GONE_TITLE, "proposal_gone");
    return p;
  }

  /** The proposal and its words, read under the lens. */
  async function wordsOf(tx: Tx, row: ApprovalRow): Promise<{ p: ProposalRow; w: ChangeWords } | null> {
    const read = await readAsHr(tx, perms, async () => {
      const p = await loadProposal(tx, row.resourceId);
      if (!p) return null;
      const parsed = HrChange.safeParse(p.payload);
      if (!parsed.success) return null;
      return { p, w: await describeChange(tx, parsed.data) };
    });
    return read.ok ? read.value : null;
  }

  /** Records a decided proposal's outcome (never a pending or applied one twice). */
  async function close(tx: Tx, id: string, status: "denied" | "failed", deciderUserId: string) {
    await withHrLens(tx, perms, deciderUserId, async () => {
      await tx
        .update(hrProposals)
        .set({ status, decidedAt: sql`now()` })
        .where(and(eq(hrProposals.id, id), eq(hrProposals.status, "pending")));
    });
  }

  return {
    // The id the request in `proposals.ts` names (one constant, checked here against the registered id).
    kind: HR_CHANGE_KIND satisfies "hr.change",
    mode: "server_apply",
    resourceType: RESOURCE_TYPE,
    ttlMs: TTL_MS,

    async hashInput(tx, row) {
      return proposalAtoms(await stored(tx, row));
    },

    async canDecide(tx, deciderUserId, row) {
      // PD-16: never one's own pay, checked before the grain (a non-manager reads no proposal and is refused below).
      const own = await readAsHr(tx, perms, () => decidesOwnPay(tx, row.resourceId, deciderUserId));
      if (own.ok && own.value) return false;
      return decideHr(tx, perms, deciderUserId, "hr.manage");
    },

    async audience(tx) {
      return listHrManagers(tx, perms);
    },

    async gone(tx, row) {
      const p = await readProposal(tx, row.resourceId);
      if (p === undefined) return null;
      if (p === null) return "proposal_gone";
      return p.status === "pending" ? null : "proposal_closed";
    },

    async isPrivate() {
      return true;
    },

    async view(tx, row) {
      const read = await wordsOf(tx, row);
      if (!read) return { type: "fields", title: GONE_TITLE, fields: [] };
      return { type: "fields", title: titleOf(read.w), fields: fieldsOf(read.w) };
    },

    async headline(tx, row): Promise<ApprovalHeadline> {
      const read = await wordsOf(tx, row);
      if (!read) return { title: GONE_TITLE, context: null, requester: "HR", tags: [] };
      return {
        title: titleOf(read.w),
        context: "HR",
        requester: "HR",
        tags: read.p.tainted ? [{ label: "Outside content", tone: "warning" }] : [],
      };
    },

    async card(tx, row) {
      const read = await wordsOf(tx, row);
      if (!read) throw conflict(GONE_TITLE, "proposal_gone");
      const warning = warningOf(read.p);
      return {
        cardKind: "hr",
        card: {
          kind: "approval",
          title: titleOf(read.w),
          fields: fieldsOf(read.w),
          status: "pending",
          actions: [{ kind: "open", label: "Open in panel", target: panelTarget(read.p) }],
          summary: `Proposed: ${read.w.sentence}. Confirm it here or open it in the panel.`.slice(0, 2_000),
        },
        ...(warning ? { warnings: [warning] } : {}),
        labels: { approve: "Confirm", deny: "Not now", open: "Open in panel" },
      };
    },

    async apply(tx, row, ctx): Promise<ApplyResult> {
      return withHrLens(tx, perms, ctx.deciderUserId, async () => {
        const p = await loadProposal(tx, row.resourceId, true);
        if (!p) return { ok: false, code: "proposal_gone" };
        if (p.status !== "pending") return { ok: false, code: "proposal_closed" };
        const parsed = HrChange.safeParse(p.payload);
        if (!parsed.success || parsed.data.kind !== p.kind) return { ok: false, code: "invalid" };
        // Code review WR-05: the payload keeps the case the HR agent typed; the `uuid` column reads lower case.
        const named = changePersonId(parsed.data);
        if (named === null ? p.personId !== null : !sameId(named, p.personId)) {
          return { ok: false, code: "invalid" };
        }
        const change = parsed.data;
        // Its own savepoint: a refusal after a failed statement (a unique violation turned into a 409) leaves the
        // transaction usable for the lens restore and the request's result.
        const applied = await withSavepoint(
          tx,
          async (sp): Promise<ApplyResult> => {
            try {
              await applyChange(
                core,
                sp,
                change,
                { userId: ctx.deciderUserId, agentId: p.requestedByAgentId },
                p.id,
              );
              return { ok: true };
            } catch (err) {
              if (err instanceof HttpError) return { ok: false, code: err.code };
              throw err;
            }
          },
          (r) => r.ok,
        );
        if (!applied.ok) return applied;
        await tx
          .update(hrProposals)
          .set({ status: "applied", decidedAt: sql`now()` })
          .where(eq(hrProposals.id, p.id));
        await core.audit.record(tx, {
          action: "hr.change_applied",
          resourceType: RESOURCE_TYPE,
          resourceId: p.id,
          metadata: { proposalId: p.id, kind: p.kind, personId: p.personId, approvalId: row.id },
        });
        return { ok: true };
      });
    },

    async settled(tx, row, ctx) {
      await close(tx, row.resourceId, row.status === "denied" ? "denied" : "failed", ctx.deciderUserId);
    },
  };
}
