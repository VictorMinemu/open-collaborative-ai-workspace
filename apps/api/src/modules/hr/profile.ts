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
} from "@ocw/contracts";
import { approvalRequests, hrPersonProfile, type Tx, tenantOf } from "@ocw/db";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import { loadDirectory } from "../chat";
import { findPerson } from "./people";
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
    const value = parsed.values[key];
    if (value === undefined) delete merged[key];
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
  core: Pick<Core, "audit">,
  input: { personId: string; values: Record<string, string>; via: HrProfileVia; byUserId: string | null },
): Promise<ProfileVersionRow> {
  const person = await findPerson(tx, input.personId);
  if (!person) throw notFound("Person not found", "person_not_found");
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
  return row;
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
