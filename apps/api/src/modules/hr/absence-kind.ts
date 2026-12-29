import { type AgentCardField, type ApprovalHeadline, formatHalves } from "@ocw/contracts";
import { type Tx, tenantOf, withSavepoint } from "@ocw/db";
import type { Core } from "../../core";
import { conflict, HttpError } from "../../lib/errors";
import type { ApplyResult, ApprovalKind, ApprovalRow, ApprovalService } from "../approval";
import type { PermissionService } from "../organization";
import {
  type AbsenceRow,
  absenceTypeLabel,
  balanceOf,
  balanceYearFor,
  halvesOf,
  hrToday,
  personDaysOf,
} from "./absence-policies";
import {
  applyAbsenceDecision,
  confirmProposal,
  declineProposal,
  HR_ABSENCE_DECIDE_KIND,
  HR_ABSENCE_REQUEST_KIND,
  loadAbsence,
  rangeOf,
  teamOverlapOf,
} from "./absences";
import { decideHr, listHrManagers, openInHr, withHrLens } from "./access";
import { TAINTED_WARNING } from "./change-kind";
import { loadTimePerson, type TimePerson } from "./corrections";
import {
  ABSENCE_CONFIRM_SUMMARY,
  ABSENCE_REVIEW_SUMMARY,
  balanceChangeText,
  rangeLabel,
  workingDaysText,
} from "./time-text";

export { HR_ABSENCE_DECIDE_KIND, HR_ABSENCE_REQUEST_KIND } from "./absences";

/**
 * Phase 07.20 (D-28, D-29, PD-11, PD-24, PD-27; ADR-0055): the approval kinds of time off.
 *
 * `hr.absence_decide` — a manager's decision on a requested absence. `server_apply`, 14 days, private.
 * - Decided by a holder of `hr.manage` other than the person (nobody approves their own time off), live at every read
 *   and decision; the managers are its audience.
 * - Hash `[id, personId, typeKey, from, to, halfStart, halfEnd]`, read from the stored row only.
 * - The card: Person · Type · Dates · Working days · Balance before → after (the balance with this request left out,
 *   then counted as approved; "Not set" when the allowance is null; no line when the type keeps no balance) · Also
 *   away (teammates off on some of those days) · Note. Shown only where every reader is a manager (time-notify).
 * - `apply` approves under the decider's HR lens (`applyAbsenceDecision`: the other pending requests close, the person
 *   is told, the month is queued); `settled` rejects on a denial; `gone` once it is no longer requested.
 */

const DECIDE_RESOURCE = "hr_absence";
const DECIDE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const GONE_TITLE = "This time-off request is no longer available";
/** Where a manager decides an absence, and where the person sees their own. */
const reviewTarget = (row: { id: string }) => `/hr/absences?absence=${row.id}`;
const OWN_TARGET = "/hr/me/time-off";

const clip = (v: string, max: number) => (v.length <= max ? v : `${v.slice(0, max - 1)}…`);

interface Read {
  row: AbsenceRow;
  person: TimePerson;
}

/** The stored action of an absence decision (the content never changes; PD-11). */
export function absenceDecideAtoms(row: AbsenceRow) {
  return [row.id, row.personId, row.typeKey, row.fromDate, row.toDate, row.halfStart, row.halfEnd] as const;
}

/** Runs one apply in its own savepoint: a refusal leaves the transaction usable and becomes the result code. */
export const attempt = (tx: Tx, fn: (sp: Tx) => Promise<void>): Promise<ApplyResult> =>
  withSavepoint(
    tx,
    async (sp): Promise<ApplyResult> => {
      try {
        await fn(sp);
        return { ok: true };
      } catch (err) {
        if (err instanceof HttpError) return { ok: false, code: err.code };
        throw err;
      }
    },
    (r) => r.ok,
  );

/**
 * The absence and its person as this transaction may read them: under the HR lens for a manager, as themselves
 * otherwise (RLS: the person their own), everything for a user-less job. Null = gone or not theirs.
 */
export async function readAbsence(tx: Tx, perms: PermissionService, id: string): Promise<Read | null> {
  const load = async (): Promise<Read | null> => {
    const row = await loadAbsence(tx, id);
    if (!row) return null;
    const person = await loadTimePerson(tx, row.personId);
    return person ? { row, person } : null;
  };
  const userId = tenantOf(tx).userId ?? null;
  if (userId && (await decideHr(tx, perms, userId, "hr.manage"))) return withHrLens(tx, perms, userId, load);
  return load();
}

/** The fields both time-off cards share: Type · Dates · Working days · Balance (before → after). */
export async function absenceFields(
  tx: Tx,
  row: AbsenceRow,
  style: "change" | "after" = "change",
): Promise<AgentCardField[]> {
  const range = rangeOf(row);
  const days = await personDaysOf(tx, row.personId);
  const halves = days ? await halvesOf(tx, days, range) : 0;
  const halfNotes = [
    row.halfStart ? "half day at the start" : null,
    row.halfEnd ? "half day at the end" : null,
  ]
    .filter((n): n is string => n !== null)
    .join(", ");
  const fields: AgentCardField[] = [
    { label: "Type", value: clip(await absenceTypeLabel(tx, row.typeKey), 500) },
    { label: "Dates", value: rangeLabel(row.fromDate, row.toDate) + (halfNotes ? ` (${halfNotes})` : "") },
    { label: "Working days", value: workingDaysText(halves) },
  ];
  if (days) {
    const year = await balanceYearFor(tx, row.personId, row.typeKey, row.fromDate);
    const asOf = await hrToday(tx);
    const label = style === "change" ? "Balance" : "Balance after";
    const before = await balanceOf(tx, days, row.typeKey, year, asOf, { exclude: row.id });
    if (before && !before.set) fields.push({ label, value: "Not set" });
    else if (before?.set) {
      const after = await balanceOf(tx, days, row.typeKey, year, asOf, {
        exclude: row.id,
        extra: { ...range, status: "approved" },
      });
      if (after?.set) {
        fields.push({
          label,
          value:
            style === "change"
              ? balanceChangeText(before.remainingHalves, after.remainingHalves)
              : formatHalves(after.remainingHalves),
        });
      }
    }
  }
  return fields;
}

/** "nobody", or up to three names and how many more. */
function awayText(names: readonly string[]): string {
  const unique = [...new Set(names)];
  if (unique.length === 0) return "nobody";
  const shown = unique.slice(0, 3).join(", ");
  return unique.length > 3 ? `${shown} and ${unique.length - 3} more` : shown;
}

export function absenceDecideKind(deps: {
  core: Pick<Core, "audit" | "jobs" | "realtime">;
  perms: PermissionService;
  approvals: () => Pick<ApprovalService, "closeGone">;
}): ApprovalKind {
  const { core, perms } = deps;

  async function stored(tx: Tx, req: ApprovalRow): Promise<Read> {
    const r = await readAbsence(tx, perms, req.resourceId);
    if (!r) throw conflict(GONE_TITLE, "absence_gone");
    return r;
  }

  /** The card's and the inbox's words (managers only: the lens or user-less reads the teammates). */
  async function wordsOf(tx: Tx, req: ApprovalRow) {
    const r = await readAbsence(tx, perms, req.resourceId);
    if (!r) return null;
    const base = await absenceFields(tx, r.row);
    const userId = tenantOf(tx).userId ?? null;
    const team = async () => teamOverlapOf(tx, r.row.personId, { from: r.row.fromDate, to: r.row.toDate });
    const mates =
      userId && (await decideHr(tx, perms, userId, "hr.manage"))
        ? await withHrLens(tx, perms, userId, team)
        : userId
          ? []
          : await team();
    const fields: AgentCardField[] = [
      { label: "Person", value: clip(r.person.displayName, 500) },
      ...base,
      { label: "Also away", value: clip(awayText(mates.map((m) => m.displayName)), 500) },
      ...(r.row.note ? [{ label: "Note", value: clip(r.row.note, 500) }] : []),
    ];
    return { read: r, title: clip(`Time off · ${r.person.displayName}`, 200), fields };
  }

  return {
    kind: HR_ABSENCE_DECIDE_KIND satisfies "hr.absence_decide",
    mode: "server_apply",
    resourceType: DECIDE_RESOURCE,
    ttlMs: DECIDE_TTL_MS,

    async hashInput(tx, req) {
      return absenceDecideAtoms((await stored(tx, req)).row);
    },

    async canDecide(tx, deciderUserId, req) {
      const r = await readAbsence(tx, perms, req.resourceId);
      if (!r) return false;
      // Nobody approves their own time off, whatever grains they hold.
      if (r.person.userId !== null && deciderUserId === r.person.userId) return false;
      return decideHr(tx, perms, deciderUserId, "hr.manage");
    },

    async audience(tx) {
      return listHrManagers(tx, perms);
    },

    async gone(tx, req) {
      const r = await readAbsence(tx, perms, req.resourceId);
      if (!r) return "absence_gone";
      if (r.row.status === "requested") return null;
      return r.row.status === "cancelled" ? "absence_closed" : "absence_decided";
    },

    async isPrivate() {
      return true;
    },

    async view(tx, req) {
      const w = await wordsOf(tx, req);
      if (!w) return { type: "fields", title: GONE_TITLE, fields: [] };
      return { type: "fields", title: w.title, fields: w.fields };
    },

    async headline(tx, req, viewerUserId): Promise<ApprovalHeadline> {
      const w = await wordsOf(tx, req);
      if (!w) return { title: GONE_TITLE, context: null, requester: "HR", tags: [] };
      return {
        title: w.title,
        context: "HR",
        requester: "HR",
        tags: w.read.row.tainted ? [{ label: "Outside content", tone: "warning" }] : [],
        ...(await openInHr(tx, perms, viewerUserId, "hr.manage", reviewTarget(w.read.row))),
      };
    },

    async card(tx, req) {
      const w = await wordsOf(tx, req);
      if (!w) throw conflict(GONE_TITLE, "absence_gone");
      return {
        cardKind: "hr",
        card: {
          kind: "approval",
          title: w.title,
          fields: w.fields,
          status: "pending",
          actions: [{ kind: "open", label: "Open in panel", target: reviewTarget(w.read.row) }],
          summary: ABSENCE_REVIEW_SUMMARY,
        },
        ...(w.read.row.tainted ? { warnings: [TAINTED_WARNING] } : {}),
        labels: { approve: "Approve", deny: "Reject", open: "Open in panel" },
      };
    },

    async apply(tx, req, ctx): Promise<ApplyResult> {
      const r = await readAbsence(tx, perms, req.resourceId);
      if (!r) return { ok: false, code: "absence_gone" };
      if (r.row.status !== "requested") return { ok: false, code: "absence_closed" };
      return withHrLens(tx, perms, ctx.deciderUserId, () =>
        attempt(tx, async (sp) => {
          await applyAbsenceDecision(core, deps.approvals(), sp, r.row.id, "approved", {
            userId: ctx.deciderUserId,
            requestId: req.id,
          });
        }),
      );
    },

    async settled(tx, req, ctx) {
      const r = await readAbsence(tx, perms, req.resourceId);
      if (r?.row.status !== "requested") return;
      await withHrLens(tx, perms, ctx.deciderUserId, () =>
        applyAbsenceDecision(core, deps.approvals(), tx, r.row.id, "rejected", {
          userId: ctx.deciderUserId,
          requestId: req.id,
        }),
      );
    },
  };
}

/** The stored action of a proposal the person confirms (taint included: a tainted proposal reads differently). */
export function absenceRequestAtoms(row: AbsenceRow) {
  return [...absenceDecideAtoms(row), row.tainted] as const;
}

const REQUEST_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * `hr.absence_request` (D-07, PD-11, CR-04) — the HR agent's request for a person, confirmed by that person on a card.
 * `server_apply`, 14 days, private.
 * - Decided only by the person (`requestedForUserId` = their account); nobody else, managers included.
 * - Hash `[id, personId, typeKey, from, to, halfStart, halfEnd, tainted]`, read from the stored row only.
 * - The card: Type · Dates · Working days · Balance after · Note · Requested "via the HR agent", and the taint warning
 *   when the proposal followed outside content; "Confirm" / "Not now".
 * - `apply` (as the person) makes it `requested` and sends it to the managers (`confirmProposal`: re-checked for
 *   overlaps); `settled` cancels it on "Not now" or a refusal; `gone` once it is no longer proposed.
 */
export function absenceRequestKind(deps: {
  core: Pick<Core, "audit" | "jobs">;
  perms: PermissionService;
}): ApprovalKind {
  const { core, perms } = deps;

  async function stored(tx: Tx, req: ApprovalRow): Promise<Read> {
    const r = await readAbsence(tx, perms, req.resourceId);
    if (!r) throw conflict(GONE_TITLE, "absence_gone");
    return r;
  }

  async function wordsOf(tx: Tx, req: ApprovalRow) {
    const r = await readAbsence(tx, perms, req.resourceId);
    if (!r) return null;
    const fields: AgentCardField[] = [
      ...(await absenceFields(tx, r.row, "after")),
      ...(r.row.note ? [{ label: "Note", value: clip(r.row.note, 500) }] : []),
      { label: "Requested", value: "via the HR agent" },
    ];
    return { read: r, title: clip(`Time off request · ${r.person.displayName}`, 200), fields };
  }

  return {
    kind: HR_ABSENCE_REQUEST_KIND satisfies "hr.absence_request",
    mode: "server_apply",
    resourceType: DECIDE_RESOURCE,
    ttlMs: REQUEST_TTL_MS,

    async hashInput(tx, req) {
      return absenceRequestAtoms((await stored(tx, req)).row);
    },

    async canDecide(tx, deciderUserId, req) {
      const r = await readAbsence(tx, perms, req.resourceId);
      return r !== null && r.person.userId !== null && deciderUserId === r.person.userId;
    },

    async audience() {
      return [];
    },

    async gone(tx, req) {
      const r = await readAbsence(tx, perms, req.resourceId);
      if (!r) return "absence_gone";
      return r.row.status === "proposed" ? null : "absence_closed";
    },

    async isPrivate() {
      return true;
    },

    async view(tx, req) {
      const w = await wordsOf(tx, req);
      if (!w) return { type: "fields", title: GONE_TITLE, fields: [] };
      return { type: "fields", title: w.title, fields: w.fields };
    },

    async headline(tx, req): Promise<ApprovalHeadline> {
      const w = await wordsOf(tx, req);
      if (!w) return { title: GONE_TITLE, context: null, requester: "HR", tags: [] };
      return {
        title: w.title,
        context: "HR",
        requester: "HR",
        tags: w.read.row.tainted ? [{ label: "Outside content", tone: "warning" }] : [],
      };
    },

    async card(tx, req) {
      const w = await wordsOf(tx, req);
      if (!w) throw conflict(GONE_TITLE, "absence_gone");
      return {
        cardKind: "hr",
        card: {
          kind: "approval",
          title: w.title,
          fields: w.fields,
          status: "pending",
          actions: [{ kind: "open", label: "Open in panel", target: OWN_TARGET }],
          summary: ABSENCE_CONFIRM_SUMMARY,
        },
        ...(w.read.row.tainted ? { warnings: [TAINTED_WARNING] } : {}),
        labels: { approve: "Confirm", deny: "Not now", open: "Open in panel" },
      };
    },

    async apply(tx, req): Promise<ApplyResult> {
      const r = await readAbsence(tx, perms, req.resourceId);
      if (!r) return { ok: false, code: "absence_gone" };
      if (r.row.status !== "proposed") return { ok: false, code: "absence_closed" };
      // The person's own confirmation, as themselves (their row policies and the database guard decide).
      return attempt(tx, (sp) => confirmProposal(core, sp, r.row.id));
    },

    async settled(tx, req, ctx) {
      await declineProposal(core, tx, req.resourceId, ctx.deciderUserId);
    },
  };
}
