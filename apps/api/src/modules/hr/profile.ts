import {
  HR_PROFILE_LIMITS,
  type HrProfileError,
  type HrProfileField,
  type HrProfileValues,
  type HrProfileVersion,
  type HrProfileVia,
  type HrProfileView,
  missingRequired,
  parseProfileValues,
  profileState,
  profileValueOf,
} from "@ocw/contracts";
import { approvalRequests, hrPeople, hrPersonProfile, type Tx, tenantOf } from "@ocw/db";
import { and, desc, eq, gt, gte, inArray, ne, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { ensureAgentDm, loadDirectory } from "../chat";
import { createPermissionService, type PermissionService } from "../organization";
import { decideHr, liveHrAgentId, managerOnly, sameId, withHrLens } from "./access";
import { hrApprovals } from "./payouts";
import { findPerson, type PersonRow } from "./people";
import { profileFieldsOf, readHrSettingsRow } from "./settings";

/**
 * Phase 07.21 (D-21, D-22, PD-07, PD-08, PD-17; ADR-0056): a person's profile, the values HR collects about them.
 *
 * - The fields are the organization's (`hr_settings.profile_fields`); the values live in `app.hr_person_profile`, one
 *   append-only version per save. The current profile is the latest `confirmed` version; a `proposed` one (the HR
 *   agent's summary) changes nothing until the person who asked confirms it (`hr.profile_confirm`, `profile-kind.ts`).
 * - Everything here runs as the caller: the person reads and writes their own versions under their own row policies
 *   (three insert shapes only, the database's `hr_own_insert`), a manager under the HR lens (the routes set it), a job
 *   user-less. Another member reads no version, even through these functions (RLS backstop).
 * - Values are validated by the contracts (`parseProfileValues`) against the fields configured now and bounded by
 *   `HR_PROFILE_LIMITS.valuesBytes` as the database stores them. Errors carry keys and codes, never a value.
 * - The audit carries ids, `via` and the profile state only (`hr.profile_saved`), never a value, key list or label.
 */

export const HR_PROFILE_CONFIRM_KIND = "hr.profile_confirm";

/** The most versions a view lists (the contract's bound). */
const VERSIONS_MAX = 20;

export type ProfileVersionRow = typeof hrPersonProfile.$inferSelect;

/** The values of a stored version (the column is a JSON object of strings; anything else reads as nothing). */
export function valuesOf(row: Pick<ProfileVersionRow, "values"> | null | undefined): HrProfileValues {
  const raw = row?.values;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: HrProfileValues = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === "string") out[k] = v;
  return out;
}

/**
 * The size of `values` as PostgreSQL stores it (`octet_length(values::text)`): jsonb's text adds a space after every
 * colon and comma, so the UTF-8 JSON length plus two bytes per entry is never below it.
 */
export function storedBytes(values: Readonly<Record<string, string>>): number {
  return Buffer.byteLength(JSON.stringify(values), "utf8") + 2 * Object.keys(values).length;
}

/** The organization's profile fields now (none before setup). */
export async function profileFields(tx: Tx): Promise<HrProfileField[]> {
  return profileFieldsOf(await readHrSettingsRow(tx));
}

/** The latest confirmed version of the person (null when none, or when the caller may not read them). */
export async function latestConfirmed(tx: Tx, personId: string): Promise<ProfileVersionRow | null> {
  const [row] = await tx
    .select()
    .from(hrPersonProfile)
    .where(and(eq(hrPersonProfile.personId, personId), eq(hrPersonProfile.state, "confirmed")))
    .orderBy(desc(hrPersonProfile.createdAt), desc(hrPersonProfile.id))
    .limit(1);
  return row ?? null;
}

/** The person's current values: the latest confirmed version's, or none. RLS: another member reads nothing. */
export async function currentProfile(tx: Tx, personId: string): Promise<HrProfileValues> {
  return valuesOf(await latestConfirmed(tx, personId));
}

/** The person's versions, newest first (at most `limit`). */
export async function listProfileVersions(
  tx: Tx,
  personId: string,
  limit = VERSIONS_MAX,
): Promise<ProfileVersionRow[]> {
  return tx
    .select()
    .from(hrPersonProfile)
    .where(eq(hrPersonProfile.personId, personId))
    .orderBy(desc(hrPersonProfile.createdAt), desc(hrPersonProfile.id))
    .limit(limit);
}

/** Only the configured keys of `values` (a removed field keeps its old values in history, never in a new version). */
function configuredOnly(fields: readonly HrProfileField[], values: HrProfileValues): HrProfileValues {
  const keys = new Set(fields.map((f) => f.key));
  return Object.fromEntries(Object.entries(values).filter(([k]) => keys.has(k)));
}

/** 400 `profile_invalid` with every error's key and code (never a value). */
function invalid(errors: readonly HrProfileError[]): HttpError {
  return new HttpError(400, "profile_invalid", "Some profile values are not valid", {
    errors: errors.map((e) => ({ key: e.key, code: e.code })),
  });
}

/**
 * `input` merged over `current` for the fields configured now: a key sent empty removes its value, the others replace
 * theirs; keys of removed fields drop out. 400 `profile_invalid` (keys and codes) or 400 `profile_too_large` (over
 * `HR_PROFILE_LIMITS.valuesBytes` as stored). Pure apart from the error.
 */
export function mergeProfile(
  fields: readonly HrProfileField[],
  current: HrProfileValues,
  input: Record<string, string>,
): HrProfileValues {
  const parsed = parseProfileValues(fields, input);
  if (!parsed.ok) throw invalid(parsed.errors);
  const merged: HrProfileValues = configuredOnly(fields, current);
  for (const key of Object.keys(input)) {
    // Own values only (review WR-08): parsed values are never empty, so "" means the key was sent empty.
    const value = profileValueOf(parsed.values, key);
    if (value === "") delete merged[key];
    else merged[key] = value;
  }
  if (storedBytes(merged) > HR_PROFILE_LIMITS.valuesBytes) {
    throw new HttpError(400, "profile_too_large", "These profile values are too long to store");
  }
  return merged;
}

/** Inserts one version as the transaction allows (the person's own shapes, the lens, or a job). */
export async function insertProfileVersion(
  tx: Tx,
  v: {
    personId: string;
    values: HrProfileValues;
    state: "proposed" | "confirmed";
    via: HrProfileVia;
    createdBy: string | null;
    createdByAgentId?: string | null;
    confirms?: string | null;
    approvalRequestId?: string | null;
  },
): Promise<ProfileVersionRow> {
  const [row] = await tx
    .insert(hrPersonProfile)
    .values({
      organizationId: tenantOf(tx).organizationId,
      personId: v.personId,
      values: v.values,
      state: v.state,
      via: v.via,
      createdBy: v.createdBy,
      createdByAgentId: v.createdByAgentId ?? null,
      confirms: v.confirms ?? null,
      approvalRequestId: v.approvalRequestId ?? null,
    })
    .returning();
  if (!row) throw new Error("hr profile version insert failed");
  return row;
}

/** Audits a confirmed version: ids, `via` and the profile state only (PD-17). */
export async function auditSaved(
  core: Pick<Core, "audit">,
  tx: Tx,
  row: ProfileVersionRow,
  state: string,
): Promise<void> {
  await core.audit.record(tx, {
    action: "hr.profile_saved",
    resourceType: "hr_person",
    resourceId: row.personId,
    ...(row.createdByAgentId ? { agentId: row.createdByAgentId } : {}),
    metadata: { personId: row.personId, via: row.via, state },
  });
}

/**
 * A confirmed save of the person's profile (D-22): the person's own in the panel (`via panel`, as themselves), a
 * manager's edit (`via manager`, under the HR lens) or an import (`via import`, a job). `values` merge over the current
 * ones (`mergeProfile`); one confirmed version is inserted and audited. 404 `person_not_found` when the caller may not
 * read the person.
 */
export async function saveProfile(
  tx: Tx,
  core: Pick<Core, "audit" | "jobs">,
  input: {
    personId: string;
    values: Record<string, string>;
    via: HrProfileVia;
    byUserId: string | null;
    /** The version the caller's form was loaded from (null: none); undefined skips the check. */
    baseVersionId?: string | null | undefined;
  },
): Promise<ProfileVersionRow> {
  const person = await findPerson(tx, input.personId);
  if (!person) throw notFound("Person not found", "person_not_found");
  await lockProfile(tx, person.id);
  if (input.baseVersionId !== undefined) {
    const latest = await latestConfirmed(tx, person.id);
    const current = latest?.id ?? null;
    if (current === null ? input.baseVersionId !== null : !sameId(current, input.baseVersionId)) {
      throw conflict("This profile changed since you opened it. Reload it and try again.", "profile_changed");
    }
  }
  const fields = await profileFields(tx);
  const merged = mergeProfile(fields, await currentProfile(tx, person.id), input.values);
  const row = await insertProfileVersion(tx, {
    personId: person.id,
    values: merged,
    state: "confirmed",
    via: input.via,
    createdBy: input.byUserId,
  });
  await auditSaved(core, tx, row, profileState(fields, merged));
  // 07.21-07 (D-22, PD-09): the person's own save is their confirmation; the managers are told (a manager's edit or
  // an import is not).
  if (input.via === "panel" && sameId(person.userId, input.byUserId)) {
    await tellManagersLater(core, tx, person.id, input.byUserId);
  }
  return row;
}

/**
 * 07.21-07 (D-22, PD-09): enqueues `hr.onboarding_notify { step: profile_status }` in the transaction of the person's
 * own confirmation; the job tells the managers what is complete or missing (labels only, `onboarding-notify.ts`).
 */
async function tellManagersLater(
  core: Pick<Core, "jobs">,
  tx: Tx,
  personId: string,
  userId: string | null,
): Promise<void> {
  await core.jobs.sendInTx(tx, "hr.onboarding_notify", {
    organizationId: tenantOf(tx).organizationId,
    step: "profile_status",
    personId,
    proposalId: null,
    userId,
  });
}

/** Who wrote a version, in words (the directory's names; an agent's name for an agent-only row). */
function byLabel(
  row: ProfileVersionRow,
  users: Map<string, { displayName: string }>,
  agents: Map<string, { displayName: string }>,
): string {
  const user = row.createdBy ? users.get(row.createdBy) : undefined;
  if (user) return user.displayName.slice(0, 200);
  const agent = row.createdByAgentId ? agents.get(row.createdByAgentId) : undefined;
  if (agent) return agent.displayName.slice(0, 200);
  if (row.via === "import") return "Import";
  return row.createdBy ? "A former member" : "HR";
}

const iso = (v: string): string => new Date(v).toISOString();

/** The viewer's pending `hr.profile_confirm` on one of the person's proposals (the newest), with its values. */
async function pendingFor(
  tx: Tx,
  versions: readonly ProfileVersionRow[],
  viewerUserId: string,
): Promise<HrProfileView["pending"]> {
  const proposals = versions.filter((v) => v.state === "proposed");
  if (proposals.length === 0) return null;
  const [req] = await tx
    .select({
      id: approvalRequests.id,
      actionHash: approvalRequests.actionHash,
      resourceId: approvalRequests.resourceId,
      createdAt: approvalRequests.createdAt,
    })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.kind, HR_PROFILE_CONFIRM_KIND),
        eq(approvalRequests.status, "pending"),
        eq(approvalRequests.requestedForUserId, viewerUserId),
        inArray(
          approvalRequests.resourceId,
          proposals.map((p) => p.id),
        ),
      ),
    )
    .orderBy(desc(approvalRequests.createdAt), desc(approvalRequests.id))
    .limit(1);
  if (!req) return null;
  const proposal = proposals.find((p) => p.id === req.resourceId);
  return {
    approvalId: req.id,
    actionHash: req.actionHash,
    values: valuesOf(proposal),
    createdAt: iso(req.createdAt),
  };
}

/**
 * `GET /hr/me/profile` and `GET /hr/people/:id/profile` (PD-07, PD-08): the fields configured now, the current values
 * of those fields, the state and the missing labels, the viewer's pending proposal and the last 20 versions (who and
 * when, never their values). Read as the caller: the person their own, a manager under the lens. 404 when the person
 * is not visible.
 */
export async function readProfileView(
  tx: Tx,
  input: { personId: string; viewerUserId: string; isManager: boolean },
): Promise<HrProfileView> {
  const person = await findPerson(tx, input.personId);
  if (!person) throw notFound("Person not found", "person_not_found");
  const fields = await profileFields(tx);
  const latest = await latestConfirmed(tx, person.id);
  const values = configuredOnly(fields, valuesOf(latest));
  const versions = await listProfileVersions(tx, person.id);
  const dir = await loadDirectory(tx);
  const own = person.userId !== null && person.userId.toLowerCase() === input.viewerUserId.toLowerCase();
  return {
    personId: person.id,
    displayName: person.displayName.slice(0, 120),
    fields,
    values,
    state: profileState(fields, values),
    missing: missingRequired(fields, values),
    updatedAt: latest ? iso(latest.createdAt) : null,
    updatedVia: latest ? latest.via : null,
    currentVersionId: latest?.id ?? null,
    pending: await pendingFor(tx, versions, input.viewerUserId),
    canEdit: fields.length > 0 && (own || input.isManager),
    versions: versions.map(
      (v): HrProfileVersion => ({
        id: v.id,
        via: v.via,
        state: v.state,
        by: {
          userId: v.createdBy,
          agentId: v.createdByAgentId,
          label: byLabel(v, dir.users, dir.agents),
        },
        createdAt: iso(v.createdAt),
      }),
    ),
  };
}

// ── The agent's proposals (D-22, PD-07, PD-16) ─────────────────────────────────────────────────────────────────────

/**
 * Runs `fn` with `personId`'s row as `userId` may act on it: their own person as themselves (their row policies), anyone
 * else only for a holder of `hr.manage` (403 `manager_only`), under the HR lens when the transaction is that user's
 * (a user-less transaction needs none). `userId` must be the transaction's own user when it has one. 404 when absent.
 */
async function asActor<T>(
  tx: Tx,
  perms: PermissionService,
  userId: string,
  personId: string,
  fn: (person: PersonRow) => Promise<T>,
): Promise<T> {
  const txUser = tenantOf(tx).userId ?? null;
  if (txUser !== null && !sameId(txUser, userId)) {
    throw new Error("a profile proposal or confirmation runs as its own user");
  }
  const [own] = await tx.select().from(hrPeople).where(eq(hrPeople.userId, userId)).limit(1);
  if (own && sameId(own.id, personId)) return fn(own);
  if (!(await decideHr(tx, perms, userId, "hr.manage"))) throw managerOnly();
  const run = async () => {
    const person = await findPerson(tx, personId);
    if (!person) throw notFound("Person not found", "person_not_found");
    return fn(person);
  };
  return txUser === null ? run() : withHrLens(tx, perms, txUser, run);
}

/** Runs `read` as this transaction may read profiles: under the HR lens for a holder of `hr.manage`, else plainly. */
async function asReader<T>(tx: Tx, perms: PermissionService, read: () => Promise<T>): Promise<T> {
  const userId = tenantOf(tx).userId ?? null;
  if (userId && (await decideHr(tx, perms, userId, "hr.manage"))) return withHrLens(tx, perms, userId, read);
  return read();
}

/**
 * A stored version and its person as this transaction may read them: under the HR lens for a holder of `hr.manage`, as
 * themselves otherwise (the person their own), everything for a user-less job. Null = gone or not theirs.
 */
export async function readProposal(
  tx: Tx,
  perms: PermissionService,
  versionId: string,
): Promise<{ version: ProfileVersionRow; person: PersonRow } | null> {
  return asReader(tx, perms, async () => {
    const [version] = await tx
      .select()
      .from(hrPersonProfile)
      .where(eq(hrPersonProfile.id, versionId))
      .limit(1);
    if (!version) return null;
    const person = await findPerson(tx, version.personId);
    return person ? { version, person } : null;
  });
}

/**
 * Serializes the writes of one person's profile (a save, a Confirm) for the rest of the transaction, so a base-version
 * check and the version it inserts cannot interleave with another write (review WR-04).
 */
async function lockProfile(tx: Tx, personId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`hr_profile:${tenantOf(tx).organizationId}:${personId.toLowerCase()}`}, 0))`,
  );
}

/** Why a proposal can never be confirmed any more (null = it still can). */
export async function proposalGone(
  tx: Tx,
  perms: PermissionService,
  versionId: string,
): Promise<string | null> {
  return asReader(tx, perms, async () => {
    const [version] = await tx
      .select()
      .from(hrPersonProfile)
      .where(eq(hrPersonProfile.id, versionId))
      .limit(1);
    if (version?.state !== "proposed") return "profile_gone";
    const person = await findPerson(tx, version.personId);
    if (!person || person.status === "left") return "person_left";
    const [confirmed] = await tx
      .select({ id: hrPersonProfile.id })
      .from(hrPersonProfile)
      .where(eq(hrPersonProfile.confirms, version.id))
      .limit(1);
    if (confirmed) return "profile_confirmed";
    // A newer proposal by the same asker for the same person replaces this one.
    const [newer] = await tx
      .select({ id: hrPersonProfile.id })
      .from(hrPersonProfile)
      .where(
        and(
          eq(hrPersonProfile.personId, version.personId),
          eq(hrPersonProfile.state, "proposed"),
          version.createdBy ? eq(hrPersonProfile.createdBy, version.createdBy) : undefined,
          ne(hrPersonProfile.id, version.id),
          gte(hrPersonProfile.createdAt, version.createdAt),
        ),
      )
      .limit(1);
    if (newer) return "profile_superseded";
    // Review WR-04: the proposal holds the whole profile as it was then; a confirmed version saved after it (a panel
    // save, a manager's edit, another Confirm) supersedes it, so its Confirm never overwrites newer values.
    return (await confirmedAfter(tx, version.personId, version.createdAt)) ? "profile_superseded" : null;
  });
}

/** Whether a confirmed version of the person was saved after `createdAt` (compared in PostgreSQL, to the microsecond). */
async function confirmedAfter(tx: Tx, personId: string, createdAt: string): Promise<boolean> {
  const [later] = await tx
    .select({ id: hrPersonProfile.id })
    .from(hrPersonProfile)
    .where(
      and(
        eq(hrPersonProfile.personId, personId),
        eq(hrPersonProfile.state, "confirmed"),
        gt(hrPersonProfile.createdAt, createdAt),
      ),
    )
    .limit(1);
  return later !== undefined;
}

export interface ProfileProposal {
  versionId: string;
  approvalId: string;
  cardMessageId: string | null;
  state: ReturnType<typeof profileState>;
  missing: string[];
}

/**
 * The HR agent's summary of a profile (D-22, PD-07): `values` merged over the current ones and validated like a panel
 * save, stored as a `proposed` version by the asker (the person, or a manager asking about someone, under the lens),
 * and put in front of the asker as ONE `hr.profile_confirm` card in their 1:1 DM with the HR agent. The asker's older
 * pending proposals for that person close as gone (`profile_superseded`). Nothing changes until the asker confirms.
 * Runs as the asker (the transaction's own user) or user-less. 409 `profile_no_fields` when nothing is configured;
 * 403 `manager_only` for someone else's profile without `hr.manage`. Audited `hr.profile_proposed { personId,
 * versionId }`.
 */
export async function proposeProfile(
  tx: Tx,
  core: Core,
  input: {
    personId: string;
    values: Record<string, string>;
    askerUserId: string;
    agentId: string | null;
    eventId: string | null;
  },
): Promise<ProfileProposal> {
  const perms = createPermissionService(core);
  return asActor(tx, perms, input.askerUserId, input.personId, async (person) => {
    const fields = await profileFields(tx);
    if (fields.length === 0) {
      throw conflict("HR collects no profile details in this workspace", "profile_no_fields");
    }
    const merged = mergeProfile(fields, await currentProfile(tx, person.id), input.values);
    const version = await insertProfileVersion(tx, {
      personId: person.id,
      values: merged,
      state: "proposed",
      via: "agent",
      createdBy: input.askerUserId,
      createdByAgentId: input.agentId,
    });
    await core.audit.record(tx, {
      action: "hr.profile_proposed",
      resourceType: "hr_person",
      resourceId: person.id,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      metadata: { personId: person.id, versionId: version.id },
    });
    const approvals = hrApprovals(core);
    const older = await tx
      .select({ id: approvalRequests.id })
      .from(approvalRequests)
      .innerJoin(hrPersonProfile, eq(hrPersonProfile.id, approvalRequests.resourceId))
      .where(
        and(
          eq(approvalRequests.kind, HR_PROFILE_CONFIRM_KIND),
          eq(approvalRequests.status, "pending"),
          eq(approvalRequests.requestedForUserId, input.askerUserId),
          eq(hrPersonProfile.personId, person.id),
          ne(hrPersonProfile.id, version.id),
        ),
      );
    if (older.length > 0) await approvals.closeGone(tx, { ids: older.map((r) => r.id) });
    const settings = await readHrSettingsRow(tx);
    const cardAgentId = input.agentId ?? (await liveHrAgentId(tx, settings?.agentId ?? null));
    const conversationId = cardAgentId
      ? (
          await ensureAgentDm(
            tx,
            { audit: core.audit, realtime: core.realtime, perms },
            { agentId: cardAgentId, userId: input.askerUserId },
          )
        ).conversationId
      : null;
    const req = await approvals.request(tx, {
      kind: HR_PROFILE_CONFIRM_KIND,
      resourceId: version.id,
      requestedByAgentId: input.agentId,
      requestedForUserId: input.askerUserId,
      eventId: input.eventId,
      ...(cardAgentId && conversationId
        ? { card: { agentId: cardAgentId, conversationId, threadRootMessageId: null } }
        : {}),
    });
    return {
      versionId: version.id,
      approvalId: req.id,
      cardMessageId: req.cardMessageId,
      state: profileState(fields, merged),
      missing: missingRequired(fields, merged),
    };
  });
}

/**
 * The asker's Confirm on `hr.profile_confirm` (`apply`, in the decision transaction, as the decider): the proposal's
 * values (the ones the card listed), kept to the fields configured now and re-validated against them, become a
 * `confirmed` version `via agent` naming the proposal (`confirms`) and the request; audited like a save. 409
 * `profile_closed` when it is no longer a proposal; 409 `profile_invalid` when a field changed under it.
 */
export async function confirmProposed(
  tx: Tx,
  core: Core,
  input: { proposalId: string; deciderUserId: string; approvalRequestId: string | null },
): Promise<ProfileVersionRow> {
  const perms = createPermissionService(core);
  const first = await readProposal(tx, perms, input.proposalId);
  if (!first) throw notFound("Profile proposal not found", "profile_gone");
  return asActor(tx, perms, input.deciderUserId, first.person.id, async (person) => {
    const [proposal] = await tx
      .select()
      .from(hrPersonProfile)
      .where(eq(hrPersonProfile.id, input.proposalId))
      .limit(1);
    if (proposal?.state !== "proposed") throw conflict("This proposal is closed", "profile_closed");
    // Review WR-04: under the person's profile lock, a confirmed version newer than the proposal supersedes it.
    await lockProfile(tx, person.id);
    if (await confirmedAfter(tx, person.id, proposal.createdAt)) {
      throw conflict("This profile changed after the summary; ask again", "profile_superseded");
    }
    const fields = await profileFields(tx);
    const parsed = parseProfileValues(fields, configuredOnly(fields, valuesOf(proposal)));
    if (!parsed.ok) throw new HttpError(409, "profile_invalid", "The profile fields changed; ask again");
    const row = await insertProfileVersion(tx, {
      personId: person.id,
      values: parsed.values,
      state: "confirmed",
      via: "agent",
      createdBy: input.deciderUserId,
      createdByAgentId: proposal.createdByAgentId,
      confirms: proposal.id,
      approvalRequestId: input.approvalRequestId,
    });
    await auditSaved(core, tx, row, profileState(fields, parsed.values));
    // 07.21-07 (D-22, PD-09): the person's own Confirm tells the managers; a manager confirming their own summary
    // about someone does not (like their panel edit).
    if (sameId(person.userId, input.deciderUserId)) {
      await tellManagersLater(core, tx, person.id, input.deciderUserId);
    }
    return row;
  });
}
