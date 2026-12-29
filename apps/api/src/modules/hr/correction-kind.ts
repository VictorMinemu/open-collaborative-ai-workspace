import type { AgentCardField, ApprovalHeadline } from "@ocw/contracts";
import { hrTimeCorrections, type Tx, tenantOf, withSavepoint } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { canonicalHash } from "../../lib/canonical-json";
import { conflict, HttpError } from "../../lib/errors";
import type { ApplyResult, ApprovalKind, ApprovalRow } from "../approval";
import { loadDirectory } from "../chat";
import type { PermissionService } from "../organization";
import { decideHr, listHrManagers, openInHr, withHrLens } from "./access";
import { TAINTED_WARNING } from "./change-kind";
import {
  applyCorrection,
  beforeOf,
  type CorrectionRow,
  changeOf,
  confirmForManager,
  HR_TIME_CORRECT_KIND,
  hrNeedsManager,
  loadCorrection,
  loadTimePerson,
  queueTimeNotify,
  recordConfirmed,
  type TimePerson,
} from "./corrections";
import {
  CORRECTION_CONFIRM_SUMMARY,
  CORRECTION_REVIEW_SUMMARY,
  correctionLines,
  dayLabel,
  requestedByText,
} from "./time-text";

export { HR_TIME_CORRECT_KIND } from "./corrections";

/**
 * Phase 07.20 (D-21, D-26, D-42, PD-08, PD-09, PD-24, CR-04; ADR-0055): `hr.time_correct`, the approval of a time
 * correction someone confirms on a card. `server_apply`, 7 days, private (a decision note is audited as its length).
 *
 * - Two steps, told apart by who the request was made for: a request made for the person's own account is the
 *   person's step (an agent's or the daily check's proposal; only that person decides it); any other is the manager's
 *   step (decided by a holder of `hr.manage` other than the person, live at every read and decision).
 * - Hash `[id, personId, localDate, canonicalHash({ add, voidIds, reason }), tainted, step]`, read from the stored row
 *   only: a correction that moved on (decided, cancelled, sent to the manager) never applies from a stale request.
 * - The card (CR-04): Person · Day · the change as before → after per event · Reason · Requested by, and the taint
 *   warning when the proposal followed outside content; "Confirm" for the person, "Approve" / "Reject" for a manager.
 * - `apply`: the person's step records the confirmation (`hr.correction_confirmed`), then a day that needs no manager
 *   (`app.hr_needs_manager`) is applied as the person and a pay-relevant one moves to the manager's step (and
 *   `correction_review` is queued); the manager's step applies under the decider's HR lens. A refusal (the day moved,
 *   `correction_invalid`) is the result code; `settled` marks the correction rejected on a denial or a failure.
 */

const RESOURCE_TYPE = "hr_time_correction";
const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GONE_TITLE = "This time correction is no longer available";

type Step = "person" | "manager";

interface Read {
  row: CorrectionRow;
  person: TimePerson;
}

const clip = (v: string, max: number) => (v.length <= max ? v : `${v.slice(0, max - 1)}…`);

/** Which step a request is: the person's when it was made for the person's own account. */
function stepOf(req: ApprovalRow, person: TimePerson): Step {
  return req.requestedForUserId !== null && req.requestedForUserId === person.userId ? "person" : "manager";
}

/** The stored action of a correction request (PD-08: the content never changes; the step does). */
export function correctionAtoms(row: CorrectionRow) {
  return [
    row.id,
    row.personId,
    row.localDate,
    canonicalHash({ ...changeOf(row), reason: row.reason }),
    row.tainted,
    row.step ?? "",
  ] as const;
}

export function timeCorrectKind(deps: {
  core: Pick<Core, "audit" | "jobs" | "realtime">;
  perms: PermissionService;
}): ApprovalKind {
  const { core, perms } = deps;

  /**
   * The correction and its person as this transaction may read them: under the HR lens for a manager, as themselves
   * otherwise (RLS: the person their own), everything for a user-less job. Null = gone or not theirs.
   */
  async function read(tx: Tx, id: string): Promise<Read | null> {
    const load = async (): Promise<Read | null> => {
      const row = await loadCorrection(tx, id);
      if (!row) return null;
      const person = await loadTimePerson(tx, row.personId);
      return person ? { row, person } : null;
    };
    const userId = tenantOf(tx).userId ?? null;
    if (userId && (await decideHr(tx, perms, userId, "hr.manage")))
      return withHrLens(tx, perms, userId, load);
    return load();
  }

  async function stored(tx: Tx, req: ApprovalRow): Promise<Read> {
    const r = await read(tx, req.resourceId);
    if (!r) throw conflict(GONE_TITLE, "correction_gone");
    return r;
  }

  /** The card's and the inbox's words (CR-04). */
  async function wordsOf(tx: Tx, req: ApprovalRow) {
    const r = await read(tx, req.resourceId);
    if (!r) return null;
    const dir = await loadDirectory(tx);
    const label =
      (r.row.requestedByUserId ? dir.users.get(r.row.requestedByUserId)?.displayName : undefined) ??
      (r.row.requestedByAgentId ? dir.agents.get(r.row.requestedByAgentId)?.displayName : undefined) ??
      "HR";
    const lines = correctionLines({ before: beforeOf(r.row), change: changeOf(r.row) });
    const fields: AgentCardField[] = [
      { label: "Person", value: clip(r.person.displayName, 500) },
      { label: "Day", value: dayLabel(r.row.localDate) },
      { label: "Change", value: clip(lines.join("; ") || "No change", 500) },
      { label: "Reason", value: clip(r.row.reason, 500) },
      { label: "Requested by", value: clip(requestedByText(label, r.row.via), 500) },
    ];
    const step = stepOf(req, r.person);
    return {
      read: r,
      step,
      target: step === "person" ? `/hr/me/time?fix=${r.row.localDate}` : `/hr/time?person=${r.person.id}`,
      title: clip(`Time correction · ${r.person.displayName}`, 200),
      fields,
    };
  }

  /** A decided request's correction is closed at its own step (never one that moved on). */
  async function close(tx: Tx, req: ApprovalRow, deciderUserId: string): Promise<void> {
    const r = await read(tx, req.resourceId);
    if (r?.row.status !== "pending") return;
    const step = stepOf(req, r.person);
    const reject = () =>
      tx
        .update(hrTimeCorrections)
        .set({ status: "rejected", step: null, decidedByUserId: deciderUserId, decidedAt: sql`now()` })
        .where(
          and(
            eq(hrTimeCorrections.id, r.row.id),
            eq(hrTimeCorrections.status, "pending"),
            eq(hrTimeCorrections.step, step),
          ),
        );
    if (step === "person") await reject();
    else await withHrLens(tx, perms, deciderUserId, reject);
  }

  /** Runs one apply in its own savepoint: a refusal leaves the transaction usable and becomes the result code. */
  const attempt = (tx: Tx, fn: (sp: Tx) => Promise<void>): Promise<ApplyResult> =>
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

  return {
    kind: HR_TIME_CORRECT_KIND satisfies "hr.time_correct",
    mode: "server_apply",
    resourceType: RESOURCE_TYPE,
    ttlMs: TTL_MS,

    async hashInput(tx, req) {
      return correctionAtoms((await stored(tx, req)).row);
    },

    async canDecide(tx, deciderUserId, req) {
      const r = await read(tx, req.resourceId);
      if (!r) return false;
      if (stepOf(req, r.person) === "person") return deciderUserId === r.person.userId;
      // A person never approves the manager's step of their own correction.
      if (deciderUserId === r.person.userId) return false;
      return decideHr(tx, perms, deciderUserId, "hr.manage");
    },

    async audience(tx, req) {
      const r = await read(tx, req.resourceId);
      if (!r || stepOf(req, r.person) === "person") return [];
      return listHrManagers(tx, perms);
    },

    async gone(tx, req) {
      const r = await read(tx, req.resourceId);
      if (!r) return "correction_gone";
      if (r.row.status !== "pending") return "correction_closed";
      return r.row.step === stepOf(req, r.person) ? null : "correction_moved";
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
        // The person's own step is decided on its card only: their time page can just cancel it.
        ...(w.step === "person" ? {} : await openInHr(tx, perms, viewerUserId, "hr.manage", w.target)),
      };
    },

    async card(tx, req) {
      const w = await wordsOf(tx, req);
      if (!w) throw conflict(GONE_TITLE, "correction_gone");
      const person = w.step === "person";
      return {
        cardKind: "hr",
        card: {
          kind: "approval",
          title: w.title,
          fields: w.fields,
          status: "pending",
          actions: [
            {
              kind: "open",
              label: "Open in panel",
              target: w.target,
            },
          ],
          summary: person ? CORRECTION_CONFIRM_SUMMARY : CORRECTION_REVIEW_SUMMARY,
        },
        ...(w.read.row.tainted ? { warnings: [TAINTED_WARNING] } : {}),
        labels: person
          ? { approve: "Confirm", deny: "Not now", open: "Open in panel" }
          : { approve: "Approve", deny: "Reject", open: "Open in panel" },
      };
    },

    async applyTopics(tx, req) {
      const r = await read(tx, req.resourceId);
      return r?.person.userId ? [`user:${r.person.userId}`] : [];
    },

    async apply(tx, req, ctx): Promise<ApplyResult> {
      const r = await read(tx, req.resourceId);
      if (!r) return { ok: false, code: "correction_gone" };
      if (r.row.status !== "pending") return { ok: false, code: "correction_closed" };
      const step = stepOf(req, r.person);
      if (r.row.step !== step) return { ok: false, code: "correction_moved" };
      if (step === "person") {
        // The person's own confirmation, as themselves (their row policies and the database guards decide).
        return attempt(tx, async (sp) => {
          await recordConfirmed(core, sp, r.row);
          if (await hrNeedsManager(sp, r.person.id, r.row.localDate)) {
            await confirmForManager(core, sp, r.row, { audited: true });
          } else {
            await applyCorrection(core, sp, r.row.id, { userId: ctx.deciderUserId });
          }
        });
      }
      return withHrLens(tx, perms, ctx.deciderUserId, () =>
        attempt(tx, async (sp) => {
          await applyCorrection(core, sp, r.row.id, { userId: ctx.deciderUserId });
          // 07.20-14 (PD-21): a manager's correction of someone else's day, proposed through the HR agent, is told to
          // the person as the panel's is; a correction the person asked for or confirmed is theirs already.
          const personId = r.person.userId;
          if (
            personId !== null &&
            personId !== ctx.deciderUserId &&
            r.row.requestedByUserId !== personId &&
            r.row.personConfirmedAt === null
          ) {
            await queueTimeNotify(core, sp, "time_corrected", r.row.id);
          }
        }),
      );
    },

    async settled(tx, req, ctx) {
      await close(tx, req, ctx.deciderUserId);
    },
  };
}
