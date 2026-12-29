import {
  AGENT_CARD_FIELDS_MAX,
  type AgentCardField,
  type ApprovalHeadline,
  profileValueOf,
} from "@ocw/contracts";
import { agentTurns, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict } from "../../lib/errors";
import type { ApplyResult, ApprovalKind, ApprovalRow } from "../approval";
import type { PermissionService } from "../organization";
import { attempt } from "./absence-kind";
import { openInHr, sameId } from "./access";
import { TAINTED_WARNING } from "./change-kind";
import {
  confirmProposed,
  HR_PROFILE_CONFIRM_KIND,
  profileFields,
  proposalGone,
  readProposal,
  valuesOf,
} from "./profile";

export { HR_PROFILE_CONFIRM_KIND } from "./profile";

/**
 * Phase 07.21 (D-22, PD-07, PD-08, PD-16; ADR-0056): `hr.profile_confirm`, the HR agent's summary of a profile waiting
 * for the Confirm of the one who asked. `server_apply`, 30 days, private.
 * - Decided only by the asker (`requestedForUserId`, compared case-insensitively): the person about their own profile,
 *   or the manager who asked about someone. Nobody else, managers included; the request is hidden from everyone else.
 * - Hash `[proposal id, person id, the canonical values]`, read from the stored proposal only.
 * - The card lives only in the asker's own 1:1 DM with the HR agent (`proposeProfile`): "Is this right?", one field per
 *   value (label: value, in the organization's field order), Confirm and the deny button (`labels` below).
 * - `apply` writes the confirmed version naming the proposal (`confirmProposed`); a denial stores nothing more.
 * - `gone` when the proposal or its person is gone (or left), it was confirmed, or a newer proposal by the same asker
 *   replaced it (`profile_superseded`).
 */

const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RESOURCE = "hr_person_profile";
const TITLE = "Is this right?";
const GONE_TITLE = "This profile summary is no longer available";
const SUMMARY_OWN = "Confirm to save these details to your HR profile, or tell the HR agent what to fix.";
const SUMMARY_OTHER =
  "Confirm to save these details to this person's HR profile, or tell the HR agent what to fix.";

const clip = (v: string, max: number) => (v.length <= max ? v : `${v.slice(0, max - 1)}…`);
/** The values as one canonical string: entries sorted by key, so the same values always hash the same. */
export function canonicalValues(values: Readonly<Record<string, string>>): string {
  return JSON.stringify(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The card's fields: one per configured field with a value, in field order; a last "More" line past the card's cap. */
async function fieldsOf(tx: Tx, values: Readonly<Record<string, string>>): Promise<AgentCardField[]> {
  const lines = (await profileFields(tx))
    .filter((f) => profileValueOf(values, f.key).trim() !== "")
    .map((f) => ({ label: clip(f.label, 60), value: clip(profileValueOf(values, f.key).trim(), 500) }));
  if (lines.length <= AGENT_CARD_FIELDS_MAX) return lines;
  const shown = lines.slice(0, AGENT_CARD_FIELDS_MAX - 1);
  return [...shown, { label: "More", value: `${lines.length - shown.length} more in the panel` }];
}

export function profileConfirmKind(deps: { core: Core; perms: PermissionService }): ApprovalKind {
  const { core, perms } = deps;

  async function stored(tx: Tx, req: ApprovalRow) {
    const r = await readProposal(tx, perms, req.resourceId);
    if (!r) throw conflict(GONE_TITLE, "profile_gone");
    return r;
  }

  /**
   * 07.21-07 (D-22, 07.19 D-39): the HR agent's turn that proposed it had read outside content (an attachment, the web,
   * a session's output). Taint is sticky on the turn, so the card only ever gains the warning; it is not part of the
   * hash (the values are what the person confirms).
   */
  async function fromTaintedTurn(tx: Tx, req: ApprovalRow): Promise<boolean> {
    if (!req.eventId) return false;
    const [turn] = await tx
      .select({ tainted: agentTurns.tainted, sessionOutputRead: agentTurns.sessionOutputRead })
      .from(agentTurns)
      .where(eq(agentTurns.eventId, req.eventId))
      .limit(1);
    return turn !== undefined && (turn.tainted || turn.sessionOutputRead);
  }

  async function wordsOf(tx: Tx, req: ApprovalRow) {
    const r = await readProposal(tx, perms, req.resourceId);
    if (!r) return null;
    const own = sameId(r.person.userId, req.requestedForUserId);
    return {
      read: r,
      own,
      target: own ? "/hr/me/profile" : `/hr/people/${r.person.id}`,
      tainted: await fromTaintedTurn(tx, req),
      fields: await fieldsOf(tx, valuesOf(r.version)),
      headline: clip(`Profile · ${r.person.displayName}`, 200),
    };
  }

  return {
    kind: HR_PROFILE_CONFIRM_KIND satisfies "hr.profile_confirm",
    mode: "server_apply",
    resourceType: RESOURCE,
    ttlMs: TTL_MS,

    async hashInput(tx, req) {
      const { version } = await stored(tx, req);
      return [version.id, version.personId, canonicalValues(valuesOf(version))] as const;
    },

    async canDecide(_tx, deciderUserId, req) {
      return sameId(req.requestedForUserId, deciderUserId);
    },

    async audience(_tx, req) {
      return req.requestedForUserId ? [req.requestedForUserId] : [];
    },

    async gone(tx, req) {
      return proposalGone(tx, perms, req.resourceId);
    },

    async isPrivate() {
      return true;
    },

    async view(tx, req) {
      const w = await wordsOf(tx, req);
      if (!w) return { type: "fields", title: GONE_TITLE, fields: [] };
      return { type: "fields", title: TITLE, fields: w.fields };
    },

    async headline(tx, req, viewerUserId): Promise<ApprovalHeadline> {
      const w = await wordsOf(tx, req);
      if (!w) return { title: GONE_TITLE, context: null, requester: "HR", tags: [] };
      return {
        title: w.headline,
        context: "HR",
        requester: "HR",
        tags: w.tainted ? [{ label: "Outside content", tone: "warning" }] : [],
        ...(await openInHr(tx, perms, viewerUserId, w.own ? "hr.read" : "hr.manage", w.target)),
      };
    },

    async card(tx, req) {
      const w = await wordsOf(tx, req);
      if (!w) throw conflict(GONE_TITLE, "profile_gone");
      return {
        cardKind: "hr",
        card: {
          kind: "approval",
          title: TITLE,
          fields: w.fields,
          status: "pending",
          actions: [
            {
              kind: "open",
              label: "Open in panel",
              target: w.target,
            },
          ],
          summary: w.own ? SUMMARY_OWN : SUMMARY_OTHER,
        },
        ...(w.tainted ? { warnings: [TAINTED_WARNING] } : {}),
        labels: { approve: "Confirm", deny: "Something's wrong", open: "Open in panel" },
      };
    },

    async apply(tx, req, ctx): Promise<ApplyResult> {
      if (!(await readProposal(tx, perms, req.resourceId))) return { ok: false, code: "profile_gone" };
      return attempt(tx, async (sp) => {
        await confirmProposed(sp, core, {
          proposalId: req.resourceId,
          deciderUserId: ctx.deciderUserId,
          approvalRequestId: req.id,
        });
      });
    },
  };
}
