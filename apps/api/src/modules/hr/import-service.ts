import { createHash } from "node:crypto";
import {
  buildImportPreview,
  canonicalImportPreview,
  HR_IMPORT_LIMITS,
  type HrImportApplied,
  type HrImportDiscarded,
  type HrImportExisting,
  HrImportMapping,
  type HrImportParsed,
  HrImportPreview,
  type HrImportPreviewResult,
  type HrImportResolutions,
  type HrImportSource,
  type HrImportTemplate,
  type HrImportTemplateCreate,
  type HrImportWorkbook,
  importExplanation,
  periodBounds,
} from "@ocw/contracts";
import {
  hrGroups,
  hrImports,
  hrImportTemplates,
  hrLedger,
  hrMonths,
  hrPayRoutes,
  hrPeople,
  hrPersonGroups,
  hrTerms,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, HttpError, notFound } from "../../lib/errors";
import {
  type AttachmentRow,
  AttachmentTooLargeError,
  attachmentRowsByIds,
  type ObjectStorage,
  purgeAttachment,
  readAttachmentBytes,
} from "../artifact";
import { sameId } from "./access";
import { currentPeriod } from "./build";
import { type HrParseCode, parseWorkbook } from "./import-parse";
import { hrToday } from "./people";
import { readHrSettingsRow } from "./settings";
import { rebuildProposedMonths } from "./stale";

/**
 * Phase 07.21 (D-05, D-06, D-25, D-42, PD-08, PD-09, PD-12, PD-16, PD-17; ADR-0056): the Excel history import.
 *
 * - `createImport`: the caller's own ready upload (their DM with the HR agent), or a direct body held in memory for
 *   the request only (D-42). The bytes are read and parsed OUTSIDE any transaction (the bounded child takes up to 10 s);
 *   only the file's sha256 and the import's state are stored, never a cell. Answers the sheets: headers, at most five
 *   sample rows, row counts.
 * - `previewImport`: the bytes again (re-read from storage, or re-sent and refused unless their sha256 is the same),
 *   parsed, then ONE deterministic preview (`buildImportPreview`, contracts) against what exists now (read under the
 *   HR lens); its canonical form is hashed here and stored with the preview (≤ 1 MiB on its UTF-8 length). The HR agent
 *   posts the server-composed explanation in the manager's DM (`hr.notify { import_preview }`, PD-09).
 * - `applyImport`: ONE transaction under the lens. The stored preview must be the one hashed and the one the client
 *   saw; every person, group and route id it names is re-checked as it is now (case-insensitive); no imported period
 *   may have a month. Then people (never invited, D-06), terms (reason "Imported") for those new people only (review
 *   WR-03: a person already in HR keeps their current terms and route), and per period one month `closed`,
 *   confirmation 1, no snapshot, `imported_at`, with its `import` ledger lines `confirmed` (PD-12). The stored workbook
 *   is deleted after commit.
 *
 * Audit rows carry ids and counts only: never a file name, header, concept, name or amount (PD-17).
 */

/** The sniffed types an uploaded workbook may have (file-type recognises the OOXML spreadsheet or only the zip). */
const WORKBOOK_TYPES: ReadonlySet<string> = new Set([
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/zip",
]);

const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

/** Runs `fn` in a transaction as the request's manager, under the HR lens (the routes' `asManager`). */
export type AsManager = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

export type ImportRow = typeof hrImports.$inferSelect;

export interface ImportDeps {
  core: Pick<Core, "db" | "audit" | "jobs" | "log">;
  storage: ObjectStorage | null;
}

/** The file the import reads: a stored upload, or bytes sent with the request. */
export type ImportFile = { attachmentId: string } | { fileBase64: string };

const IMPORT_NOT_FOUND = "Import not found";

/** A parser refusal as an HTTP answer with its fixed code (never the file's content). */
export function parseRefusal(code: HrParseCode): HttpError {
  switch (code) {
    case "not_xlsx":
      return new HttpError(400, "not_xlsx", "This file is not an Excel workbook (.xlsx)");
    case "busy":
      return new HttpError(429, "busy", "Other workbooks are being read; try again in a moment");
    case "timeout":
      return new HttpError(504, "timeout", "Reading this workbook took too long");
    default:
      // The parser's own limits (inflated size, sheets, rows, columns) and an unreadable file.
      return new HttpError(422, code, "This workbook cannot be read within the import limits");
  }
}

/** 413 `too_large`: the file itself is over the import's fixed limit. */
export const fileTooLarge = (): HttpError =>
  new HttpError(413, "too_large", `The file is larger than ${HR_IMPORT_LIMITS.maxBytes / 1024 / 1024} MB`);

/** The bytes of a direct upload (the route validated the base64 shape); 413 past the limit. */
export function decodeDirectFile(fileBase64: string): Uint8Array {
  const bytes = new Uint8Array(Buffer.from(fileBase64, "base64"));
  if (bytes.byteLength > HR_IMPORT_LIMITS.maxBytes) throw fileTooLarge();
  if (bytes.byteLength === 0) throw new HttpError(400, "not_xlsx", "This file is empty");
  return bytes;
}

async function parseOrRefuse(bytes: Uint8Array, deps: ImportDeps): Promise<HrImportWorkbook> {
  const out = await parseWorkbook(bytes, { log: deps.core.log });
  if (!out.ok) throw parseRefusal(out.code);
  return out.workbook;
}

/** 400 `bad_attachment` unless `attachmentId` is the caller's own ready, unpurged upload of a workbook type. */
function assertOwnWorkbook(a: AttachmentRow | undefined, userId: string): AttachmentRow {
  if (!a || !sameId(a.uploaderId, userId) || a.status !== "ready" || a.purgedAt !== null) {
    throw new HttpError(400, "bad_attachment", "Attach a workbook you uploaded yourself");
  }
  if (a.sizeBytes > HR_IMPORT_LIMITS.maxBytes) throw fileTooLarge();
  if (!WORKBOOK_TYPES.has(a.contentType ?? "")) {
    throw new HttpError(400, "not_xlsx", "This file is not an Excel workbook (.xlsx)");
  }
  return a;
}

/** The stored workbook's bytes (at most the import limit), read outside any transaction. */
async function readStoredWorkbook(deps: ImportDeps, row: AttachmentRow): Promise<Uint8Array> {
  if (!deps.storage) throw new HttpError(503, "attachments_disabled", "File storage is not configured");
  try {
    return await readAttachmentBytes(deps.storage, row, "original", HR_IMPORT_LIMITS.maxBytes);
  } catch (err) {
    if (err instanceof AttachmentTooLargeError) throw fileTooLarge();
    throw err;
  }
}

/** The import the lens shows (404 otherwise: absent, or another organization's). */
async function readImport(tx: Tx, id: string, lock = false): Promise<ImportRow> {
  const q = tx.select().from(hrImports).where(eq(hrImports.id, id)).limit(1);
  const [row] = lock ? await q.for("update") : await q;
  if (!row) throw notFound(IMPORT_NOT_FOUND, "import_not_found");
  return row;
}

/** The headers and at most five rows of each sheet (what the mapping step shows). */
function summaries(workbook: HrImportWorkbook): HrImportParsed["sheets"] {
  return workbook.sheets.map((s) => ({
    name: s.name,
    headers: s.headers,
    sample: s.rows.slice(0, 5),
    rowCount: s.rows.length,
  }));
}

/**
 * `POST /hr/imports` and `/hr/imports/direct`: reads and parses the file (outside any transaction), then stores the
 * import as `parsed` with the file's sha256 only. Audit `hr.import_parsed { importId, sheets, rows }`.
 */
export async function createImport(
  deps: ImportDeps,
  asManager: AsManager,
  input: { userId: string; file: ImportFile },
): Promise<HrImportParsed> {
  let source: HrImportSource;
  let attachmentId: string | null = null;
  let bytes: Uint8Array;
  if ("attachmentId" in input.file) {
    const { attachmentId: id } = input.file;
    const row = await asManager(async (tx) => {
      const [a] = await attachmentRowsByIds(tx, [id]);
      return assertOwnWorkbook(a, input.userId);
    });
    source = "attachment";
    attachmentId = row.id;
    bytes = await readStoredWorkbook(deps, row);
  } else {
    // Managers only before a byte is decoded or read (a member never makes the server parse anything).
    await asManager(async () => undefined);
    source = "direct";
    bytes = decodeDirectFile(input.file.fileBase64);
  }
  const workbook = await parseOrRefuse(bytes, deps);
  const fileSha256 = sha256(bytes);
  return asManager(async (tx) => {
    const [row] = await tx
      .insert(hrImports)
      .values({
        organizationId: tenantOf(tx).organizationId,
        createdBy: input.userId,
        source,
        attachmentId,
        fileSha256,
        status: "parsed",
      })
      .returning();
    if (!row) throw new Error("hr import insert failed");
    const suggestedTemplateId = suggestTemplate(workbook, await listTemplates(tx));
    await deps.core.audit.record(tx, {
      action: "hr.import_parsed",
      resourceType: "hr_import",
      resourceId: row.id,
      metadata: {
        importId: row.id,
        sheets: workbook.sheets.length,
        rows: workbook.sheets.reduce((n, s) => n + s.rows.length, 0),
      },
    });
    return { importId: row.id, source, sheets: summaries(workbook), suggestedTemplateId };
  });
}

// ── Templates (D-25, PD-12) ───────────────────────────────────────────────────────────────────────────────────────

/** Saved mappings an organization keeps. */
export const HR_IMPORT_TEMPLATES_MAX = 50;

type TemplateRow = typeof hrImportTemplates.$inferSelect;

function toTemplate(r: TemplateRow): HrImportTemplate | null {
  const mapping = HrImportMapping.safeParse(r.mapping);
  return mapping.success ? { id: r.id, name: r.name, mapping: mapping.data } : null;
}

/** `GET /hr/import-templates`: by name (a stored mapping that no longer parses is left out). */
export async function listTemplates(tx: Tx): Promise<HrImportTemplate[]> {
  const rows = await tx
    .select()
    .from(hrImportTemplates)
    .orderBy(asc(hrImportTemplates.name), asc(hrImportTemplates.id))
    .limit(HR_IMPORT_TEMPLATES_MAX);
  return rows.map(toTemplate).filter((t): t is HrImportTemplate => t !== null);
}

/** `POST /hr/import-templates`: one name per organization (409 `template_exists`). Audit ids only. */
export async function saveTemplate(
  core: Pick<Core, "audit">,
  tx: Tx,
  body: HrImportTemplateCreate,
  userId: string,
): Promise<HrImportTemplate> {
  const [{ n } = { n: 0 }] = await tx.select({ n: sql<number>`count(*)::int` }).from(hrImportTemplates);
  if (n >= HR_IMPORT_TEMPLATES_MAX) {
    throw conflict(`Keep at most ${HR_IMPORT_TEMPLATES_MAX} templates`, "too_many_templates");
  }
  const [row] = await tx
    .insert(hrImportTemplates)
    .values({
      organizationId: tenantOf(tx).organizationId,
      name: body.name,
      mapping: body.mapping,
      createdBy: userId,
    })
    .onConflictDoNothing({ target: [hrImportTemplates.organizationId, hrImportTemplates.name] })
    .returning();
  if (!row) throw conflict("A template with this name exists", "template_exists");
  await core.audit.record(tx, {
    action: "hr.import_template_saved",
    resourceType: "hr_import_template",
    resourceId: row.id,
    metadata: { templateId: row.id },
  });
  return { id: row.id, name: row.name, mapping: body.mapping };
}

/** `DELETE /hr/import-templates/:id` (404 `template_not_found`). */
export async function deleteTemplate(core: Pick<Core, "audit">, tx: Tx, id: string): Promise<{ id: string }> {
  const [row] = await tx
    .delete(hrImportTemplates)
    .where(eq(hrImportTemplates.id, id))
    .returning({ id: hrImportTemplates.id });
  if (!row) throw notFound("Template not found", "template_not_found");
  await core.audit.record(tx, {
    action: "hr.import_template_deleted",
    resourceType: "hr_import_template",
    resourceId: row.id,
    metadata: { templateId: row.id },
  });
  return { id: row.id };
}

/** Every sheet and header a mapping names (headers by the sheet they belong to). */
function namedHeaders(mapping: HrImportMapping): Array<{ sheet: string; headers: string[] }> {
  const out: Array<{ sheet: string; headers: string[] }> = [];
  const column = (v: unknown): string[] =>
    typeof v === "string" ? [v] : v && typeof v === "object" && "column" in v ? [String(v.column)] : [];
  if (mapping.people) {
    const p = mapping.people;
    out.push({
      sheet: p.sheet,
      headers: [p.name, p.startDate, p.endDate, p.group, p.route, p.basis, p.amount, p.currency].flatMap(
        column,
      ),
    });
  }
  if (mapping.monthly) {
    const m = mapping.monthly;
    out.push({
      sheet: m.sheet,
      headers: [m.person, m.period, m.concept, m.amount, m.currency].flatMap(column),
    });
  }
  return out;
}

/**
 * The template to offer for a workbook: the first (by name) whose every sheet exists in the workbook with every header
 * it names (trimmed, exact). Only a suggestion: the manager still picks the mapping.
 */
export function suggestTemplate(
  workbook: HrImportWorkbook,
  templates: readonly HrImportTemplate[],
): string | null {
  const sheets = new Map(
    workbook.sheets.map((s) => [s.name.trim(), new Set(s.headers.map((h) => h.trim()))]),
  );
  const fits = (t: HrImportTemplate) =>
    namedHeaders(t.mapping).every(({ sheet, headers }) => {
      const found = sheets.get(sheet.trim());
      return found !== undefined && headers.every((h) => found.has(h.trim()));
    });
  return templates.find(fits)?.id ?? null;
}

/** What exists now, as the preview and the apply check see it (under the lens). */
async function loadExisting(tx: Tx): Promise<HrImportExisting> {
  const people = await tx
    .select({
      id: hrPeople.id,
      displayName: hrPeople.displayName,
      status: hrPeople.status,
      startDate: hrPeople.startDate,
    })
    .from(hrPeople);
  const groups = await tx
    .select({ id: hrGroups.id, name: hrGroups.name })
    .from(hrGroups)
    .where(isNull(hrGroups.archivedAt));
  const routes = await tx
    .select({ id: hrPayRoutes.id, name: hrPayRoutes.name })
    .from(hrPayRoutes)
    .where(isNull(hrPayRoutes.archivedAt));
  const periods = (await tx.select({ period: hrMonths.period }).from(hrMonths)).map((m) => m.period);
  return { people, groups, routes, periods };
}

/** The bytes a preview reads: the stored upload (read user-less: any manager may preview), or the re-sent file. */
async function previewBytes(
  deps: ImportDeps,
  imp: ImportRow,
  fileBase64: string | undefined,
): Promise<Uint8Array> {
  let bytes: Uint8Array;
  if (imp.source === "direct") {
    if (fileBase64 === undefined) {
      throw new HttpError(400, "file_required", "Send the same file again to preview this import");
    }
    bytes = decodeDirectFile(fileBase64);
  } else {
    const attachmentId = imp.attachmentId;
    const row = attachmentId
      ? await deps.core.db.withTenant({ organizationId: imp.organizationId, userId: null }, async (tx) => {
          const [a] = await attachmentRowsByIds(tx, [attachmentId]);
          return a;
        })
      : undefined;
    if (row?.status !== "ready" || row.purgedAt !== null) {
      throw conflict("The uploaded file is gone; start a new import", "file_gone");
    }
    bytes = await readStoredWorkbook(deps, row);
  }
  if (sha256(bytes) !== imp.fileSha256) {
    throw conflict("This is not the file this import started with", "file_changed");
  }
  return bytes;
}

const OPEN_STATUSES = ["parsed", "previewed"] as const;

function assertOpen(imp: ImportRow): void {
  if (imp.status === "applied") throw conflict("This import was already applied", "already_imported");
  if (imp.status === "discarded") throw conflict("This import was discarded", "import_discarded");
}

/** 403 `own_record` (PD-16): a manager never brings in, nor confirms, their own pay history. */
const ownRecord = (): HttpError =>
  new HttpError(
    403,
    "own_record",
    "Your own record is in this import. Ask another HR manager to preview and confirm it.",
  );

/** The persons linked to `userId`'s account, lowercased (under the lens a manager reads every person). */
async function ownPersonIds(tx: Tx, userId: string): Promise<Set<string>> {
  const rows = await tx.select({ id: hrPeople.id }).from(hrPeople).where(eq(hrPeople.userId, userId));
  return new Set(rows.map((r) => r.id.toLowerCase()));
}

/**
 * Whether the preview writes anything for one of `own`'s persons (ids compared case-insensitively): a matched person,
 * a terms row or a month line of theirs. A person the import creates has no account (D-06), so it is never the caller.
 */
function touchesOwnRecord(preview: HrImportPreview, own: ReadonlySet<string>): boolean {
  if (own.size === 0) return false;
  const keys = new Set(
    preview.people.matched.filter((m) => own.has(m.personId.toLowerCase())).map((m) => m.key),
  );
  return (
    keys.size > 0 ||
    preview.terms.some((t) => keys.has(t.personKey)) ||
    preview.periods.some((p) => p.lines.some((l) => keys.has(l.personKey)))
  );
}

/**
 * `POST /hr/imports/:id/preview`: see the file comment. Stores the preview and its hash (`previewed`) and queues the
 * HR agent's explanation. Audit `hr.import_previewed { importId, counts }`.
 */
export async function previewImport(
  deps: ImportDeps,
  asManager: AsManager,
  input: {
    importId: string;
    mapping: HrImportMapping;
    resolutions: HrImportResolutions;
    fileBase64?: string;
    userId: string;
  },
): Promise<HrImportPreviewResult> {
  const imp = await asManager((tx) => readImport(tx, input.importId));
  assertOpen(imp);
  const bytes = await previewBytes(deps, imp, input.fileBase64);
  const workbook = await parseOrRefuse(bytes, deps);
  return asManager(async (tx) => {
    const now = await readImport(tx, imp.id, true);
    assertOpen(now);
    const settings = await readHrSettingsRow(tx);
    if (!settings) throw new HttpError(409, "not_set_up", "Set HR up first");
    const preview = buildImportPreview({
      workbook,
      mapping: input.mapping,
      resolutions: input.resolutions,
      existing: await loadExisting(tx),
      currentPeriod: currentPeriod(settings.timeZone, new Date()),
    });
    // PD-16: the caller's own record blocks their preview (and so their Confirm); another manager previews it.
    if (touchesOwnRecord(preview, await ownPersonIds(tx, input.userId))) throw ownRecord();
    const canonical = canonicalImportPreview(preview);
    if (Buffer.byteLength(canonical, "utf8") > HR_IMPORT_LIMITS.previewBytes) {
      throw new HttpError(422, "preview_too_large", "This preview is too large; import fewer months at once");
    }
    const previewHash = sha256(canonical);
    try {
      await tx
        .update(hrImports)
        .set({
          status: "previewed",
          mapping: input.mapping,
          resolutions: input.resolutions,
          preview,
          previewHash,
          counts: preview.counts,
          updatedAt: sql`now()`,
        })
        .where(and(eq(hrImports.id, now.id), inArray(hrImports.status, [...OPEN_STATUSES])));
    } catch (err) {
      // The stored JSON's own limits (its text form is a little longer than the canonical one).
      if ((err as { code?: unknown })?.code === "23514") {
        throw new HttpError(
          422,
          "preview_too_large",
          "This preview is too large; import fewer months at once",
        );
      }
      throw err;
    }
    await deps.core.audit.record(tx, {
      action: "hr.import_previewed",
      resourceType: "hr_import",
      resourceId: now.id,
      metadata: { importId: now.id, counts: preview.counts },
    });
    // PD-09: the HR agent explains it in the manager's DM (`hr.notify { import_preview }`, ids and the hash only).
    // Review WR-02: only a preview that can be applied (no unresolved name, no error) is explained; "Check columns"
    // and every preview still waiting for a choice post nothing.
    if (preview.counts.unresolved === 0 && preview.counts.errors === 0) {
      await deps.core.jobs.sendInTx(tx, "hr.notify", {
        organizationId: now.organizationId,
        monthId: null,
        routeId: null,
        step: "import_preview",
        questionId: null,
        importId: now.id,
        previewHash,
      });
    }
    return { importId: now.id, preview, previewHash, explanation: importExplanation(preview) };
  });
}

/** The first day of a period. */
const firstDay = (period: string): string => periodBounds(period).first;

const CHUNK = 500;

async function insertChunked<T>(
  items: readonly T[],
  insert: (chunk: T[]) => Promise<unknown>,
): Promise<void> {
  for (let i = 0; i < items.length; i += CHUNK) await insert(items.slice(i, i + CHUNK));
}

/** 409 `preview_changed`: what the preview was built on is not what exists now. */
const previewChanged = (): HttpError =>
  conflict("Something changed since this preview. Make a new preview.", "preview_changed");

/**
 * `POST /hr/imports/:id/apply`: see the file comment. Returns what was written; the caller purges the stored workbook
 * after commit (`purgeImportFile`).
 */
export async function applyImport(
  deps: ImportDeps,
  tx: Tx,
  input: { importId: string; previewHash: string; userId: string },
): Promise<{ applied: HrImportApplied; file: ImportRow }> {
  const { core } = deps;
  const imp = await readImport(tx, input.importId, true);
  assertOpen(imp);
  if (imp.status !== "previewed" || imp.preview === null || imp.previewHash === null) throw previewChanged();
  const parsed = HrImportPreview.safeParse(imp.preview);
  // The stored preview must still be the one hashed, and the one the manager saw (T-07.21-14-03).
  if (
    !parsed.success ||
    imp.previewHash !== input.previewHash ||
    sha256(canonicalImportPreview(parsed.data)) !== imp.previewHash
  ) {
    throw previewChanged();
  }
  const preview = parsed.data;
  // Nothing is guessed: every name needs the manager's choice before Confirm (PD-12).
  if (preview.counts.unresolved > 0 || preview.people.unresolved.length > 0) {
    throw conflict("Choose who each name is before confirming", "unresolved_people");
  }
  // PD-16: never the applying manager's own record, whoever made the preview.
  if (touchesOwnRecord(preview, await ownPersonIds(tx, input.userId))) throw ownRecord();
  // A file's history comes in once (T-07.21-14-04); a discarded import of it does not count.
  const [done] = await tx
    .select({ id: hrImports.id })
    .from(hrImports)
    .where(and(eq(hrImports.fileSha256, imp.fileSha256), eq(hrImports.status, "applied")))
    .limit(1);
  if (done) throw conflict("This file was already imported", "already_imported");
  const settings = await readHrSettingsRow(tx);
  if (!settings) throw new HttpError(409, "not_set_up", "Set HR up first");

  // Every id the preview names, as it is now (07.20: ids compare case-insensitively).
  const existing = await loadExisting(tx);
  const people = new Map(existing.people.map((p) => [p.id.toLowerCase(), p.id]));
  const groups = new Set(existing.groups.map((g) => g.id.toLowerCase()));
  const routes = new Set(existing.routes.map((r) => r.id.toLowerCase()));
  const periods = new Set(existing.periods);
  const imported = preview.periods.filter((p) => p.status === "import");
  // Review WR-03: terms only for the people this import creates; a stored preview naming terms for anyone else (built
  // before that rule) is never applied, so an import never changes a current person's terms or route.
  const created = new Set(preview.people.create.map((c) => c.key));
  if (
    preview.terms.some((t) => !created.has(t.personKey)) ||
    preview.people.matched.some((m) => !people.has(m.personId.toLowerCase())) ||
    preview.people.create.some((c) => c.groupIds.some((g) => !groups.has(g.toLowerCase()))) ||
    preview.terms.some((t) => t.routeId !== null && !routes.has(t.routeId.toLowerCase())) ||
    imported.some((p) => periods.has(p.period))
  ) {
    throw previewChanged();
  }
  if (preview.people.create.length === 0 && preview.terms.length === 0 && imported.length === 0) {
    throw conflict("This preview has nothing to import", "nothing_to_import");
  }

  const { organizationId } = tenantOf(tx);
  const personOf = new Map<string, string>();
  for (const m of preview.people.matched)
    personOf.set(m.key, people.get(m.personId.toLowerCase()) ?? m.personId);

  // People (D-06: never invited, no account). A start date the sheet did not give is their first imported month.
  const firstPeriodOf = new Map<string, string>();
  for (const p of imported) {
    for (const l of p.lines) if (!firstPeriodOf.has(l.personKey)) firstPeriodOf.set(l.personKey, p.period);
  }
  const today = await hrToday(tx);
  for (const c of preview.people.create) {
    const first = firstPeriodOf.get(c.key);
    let startDate = c.startDate ?? (first ? firstDay(first) : today);
    if (c.endDate !== null && c.endDate < startDate) startDate = c.endDate;
    const [row] = await tx
      .insert(hrPeople)
      .values({
        organizationId,
        userId: null,
        displayName: c.displayName,
        status: c.status,
        startDate,
        endDate: c.endDate,
        createdBy: input.userId,
      })
      .returning({ id: hrPeople.id });
    if (!row) throw new Error("hr person insert failed");
    personOf.set(c.key, row.id);
    const groupIds = [...new Set(c.groupIds.map((g) => g.toLowerCase()))];
    if (groupIds.length > 0) {
      await tx
        .insert(hrPersonGroups)
        .values(groupIds.map((groupId) => ({ organizationId, personId: row.id, groupId })));
    }
  }
  const personId = (key: string): string => {
    const id = personOf.get(key);
    if (!id) throw previewChanged();
    return id;
  };

  await insertChunked(preview.terms, (chunk) =>
    tx.insert(hrTerms).values(
      chunk.map((t) => ({
        organizationId,
        personId: personId(t.personKey),
        effectiveFrom: t.effectiveFrom,
        basis: t.basis,
        amountMinor: t.amountMinor,
        currency: t.currency,
        routeId: t.routeId?.toLowerCase() ?? null,
        reason: "Imported",
        createdBy: input.userId,
      })),
    ),
  );

  // Each past month: closed, confirmation 1, no snapshot (PD-12); a period that got a month meanwhile refuses all.
  let lines = 0;
  for (const p of imported) {
    const [month] = await tx
      .insert(hrMonths)
      .values({
        organizationId,
        period: p.period,
        status: "closed",
        confirmationSeq: 1,
        confirmedAt: sql`now()`,
        confirmedBy: input.userId,
        closedAt: sql`now()`,
        importedAt: sql`now()`,
        importId: imp.id,
      })
      .onConflictDoNothing({ target: [hrMonths.organizationId, hrMonths.period] })
      .returning({ id: hrMonths.id });
    if (!month) throw previewChanged();
    await insertChunked(p.lines, (chunk) =>
      tx.insert(hrLedger).values(
        chunk.map((l) => ({
          organizationId,
          monthId: month.id,
          period: p.period,
          personId: personId(l.personKey),
          routeId: null,
          kind: l.kind,
          stage: "confirmed" as const,
          amountMinor: l.amountMinor,
          currency: l.currency,
          breakdown: l.breakdown,
          source: "import" as const,
          confirmationSeq: 1,
          createdBy: input.userId,
        })),
      ),
    );
    lines += p.lines.length;
  }

  const applied: HrImportApplied = {
    importId: imp.id,
    people: preview.people.create.length,
    periods: imported.length,
    lines,
  };
  try {
    await tx
      .update(hrImports)
      .set({
        status: "applied",
        appliedAt: sql`now()`,
        preview: null,
        counts: { people: applied.people, periods: applied.periods, lines: applied.lines },
        updatedAt: sql`now()`,
      })
      .where(eq(hrImports.id, imp.id));
  } catch (err) {
    // Two Confirms of the same file at once: the applied-file index decides; everything above rolls back.
    if ((err as { code?: unknown })?.code === "23505") {
      throw conflict("This file was already imported", "already_imported");
    }
    throw err;
  }
  await core.audit.record(tx, {
    action: "hr.import_applied",
    resourceType: "hr_import",
    resourceId: imp.id,
    metadata: applied,
  });
  // New people and terms may belong in a month waiting for Confirm.
  await rebuildProposedMonths(core, tx, null);
  return { applied, file: imp };
}

/**
 * `POST /hr/imports/:id/discard`: the import ends unapplied (`discarded`, its preview cleared); discarding twice answers
 * the same. Audit `hr.import_discarded { importId }`. The caller purges the stored workbook after commit.
 */
export async function discardImport(
  deps: ImportDeps,
  tx: Tx,
  importId: string,
): Promise<{ discarded: HrImportDiscarded; file: ImportRow | null }> {
  const imp = await readImport(tx, importId, true);
  const discarded: HrImportDiscarded = { importId: imp.id, status: "discarded" };
  if (imp.status === "discarded") return { discarded, file: null };
  if (imp.status === "applied") throw conflict("This import was already applied", "already_imported");
  await tx
    .update(hrImports)
    .set({ status: "discarded", discardedAt: sql`now()`, preview: null, updatedAt: sql`now()` })
    .where(eq(hrImports.id, imp.id));
  await deps.core.audit.record(tx, {
    action: "hr.import_discarded",
    resourceType: "hr_import",
    resourceId: imp.id,
    metadata: { importId: imp.id },
  });
  return { discarded, file: imp };
}

/**
 * Deletes an applied or discarded import's stored workbook (user-less, after its transaction committed). A failure is
 * logged with the error name only; the row keeps `purged_at` null.
 */
export async function purgeImportFile(deps: ImportDeps, imp: ImportRow): Promise<void> {
  const attachmentId = imp.attachmentId;
  if (!attachmentId || !deps.storage) return;
  const storage = deps.storage;
  try {
    await deps.core.db.withTenant({ organizationId: imp.organizationId, userId: null }, async (tx) => {
      const [a] = await attachmentRowsByIds(tx, [attachmentId]);
      if (a) await purgeAttachment(tx, storage, a);
    });
  } catch (err) {
    deps.core.log.warn(
      { importId: imp.id, err: { name: (err as Error)?.name } },
      "hr import file purge failed",
    );
  }
}
