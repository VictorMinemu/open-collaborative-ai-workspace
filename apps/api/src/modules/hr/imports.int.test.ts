import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalImportPreview, HrImportPreview } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, type HrStack, setupHr, startHrStack } from "../../testing-hr";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";
import { workbookBytes, type XlsxCell, zipBombBytes } from "../../testing-xlsx";
import { hrParsesInFlight, parseWorkbook } from "./import-parse";
import { HR_IMPORTS_PER_MINUTE } from "./imports";
import { tickHrOrg } from "./tick";
import { tickHrTimeOrg } from "./time-tick";

/**
 * 07.21-14 (HRO-04; D-05, D-06, D-25, D-42, PD-08, PD-09, PD-12, PD-16, PD-17; ADR-0056): history in from Excel. A
 * manager uploads a workbook into their DM with the HR agent (or sends it directly when that DM is refused), maps its
 * columns, gets ONE deterministic preview the HR agent explains, and Confirm writes people, terms and each past month as
 * a closed imported month. Real PostgreSQL, Garage and pg-boss; every name and amount is fictional, periods in 2019.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: HrStack;
let storage: TestStorage;
let su: pg.Client;
let ada: TestClient;
let adaId: string;
let orgId: string;
let agentId: string;
let adaDm: string;
let adaPersonId: string;
let bea: TestClient;
let beaId: string;
let xavi: TestClient;
let tom: TestClient;
/** Ada's first history file (exceljs stamps a time into every workbook, so the bytes are kept, never rebuilt). */
let linaBytes: Uint8Array;
let linaId: string;

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const post = (as: TestClient, path: string, body?: Json) => as.request("POST", `/api/v1${path}`, body);
const get = (as: TestClient, path: string) => as.request("GET", `/api/v1${path}`);
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const one = async (q: string, params: unknown[] = []) => (await rows(q, params))[0]!;
const audits = async (action: string) =>
  (
    await rows(
      "select metadata from app.audit_events where organization_id = $1 and action = $2 order by occurred_at, id",
      [orgId, action],
    )
  ).map((r) => r.metadata as Json);
const importRow = (id: string) => one("select * from app.hr_imports where id = $1", [id]);
const expectOk = (res: { status: number; body: unknown }, status = 200) => {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body as Json;
};
const errorCode = (res: { body: unknown }) => (res.body as Json).error?.code as string | undefined;

/** One workbook: a people sheet and a monthly sheet with the headers the mappings below name. */
function history(people: XlsxCell[][], monthly: XlsxCell[][]): Promise<Uint8Array> {
  return workbookBytes({
    sheets: [
      { name: "People", rows: [["Full name", "Start", "Basis", "Amount", "Currency"], ...people] },
      { name: "Monthly", rows: [["Full name", "Month", "Concept", "Amount", "Currency"], ...monthly] },
    ],
  });
}

const MAPPING = {
  people: {
    sheet: "People",
    name: "Full name",
    startDate: "Start",
    basis: { column: "Basis" },
    amount: "Amount",
    currency: "Currency",
  },
  monthly: {
    sheet: "Monthly",
    person: "Full name",
    period: "Month",
    concept: "Concept",
    amount: "Amount",
    currency: "Currency",
  },
  concepts: { "Salario base": "base", Prima: "bonus" },
  decimalSeparator: ".",
};

/** A history of one person paid in one past month (base + bonus). */
const onePerson = (name: string, period: string, base = 1180, bonus = 50) =>
  history(
    [[name, "2019-01-01", "monthly", base, "USD"]],
    [
      [name, period, "Salario base", base, "USD"],
      [name, period, "Prima", bonus, "USD"],
    ],
  );

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const sha256Text = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Ada uploads `bytes` into her DM with the HR agent and starts the import; returns the parsed answer. */
async function importAs(as: TestClient, dm: string, bytes: Uint8Array, name = "history.xlsx"): Promise<Json> {
  const attachmentId = await uploadAttachment(as, dm, { name, type: XLSX_TYPE, bytes });
  return { attachmentId, ...expectOk(await post(as, "/hr/imports", { attachmentId })) };
}

const preview = (as: TestClient, importId: string, resolutions: Json = {}, extra: Json = {}) =>
  post(as, `/hr/imports/${importId}/preview`, { mapping: MAPPING, resolutions, ...extra });

const dmWith = async (as: TestClient) =>
  expectOk(await post(as, "/dms", { participants: [{ kind: "agent", id: agentId }] })).id as string;

beforeAll(async () => {
  storage = await startTestStorage();
  try {
    stack = await startHrStack({ ...storage.env });
  } catch (err) {
    await storage.stop();
    throw err;
  }
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({
    client: ada,
    organizationId: orgId,
    userId: adaId,
  } = await setupAdmin(stack, {
    name: "Ada Fernhill",
    email: "ada.fernhill@example.test",
    orgName: "Fictional Imports",
  }));
  agentId = (await setupHr(ada)).agentId as string;
  adaDm = await dmWith(ada);
  // Ada is paid too: her own record (PD-16).
  adaPersonId = (
    await addPerson(ada, { displayName: "Ada Fernhill", startDate: "2018-01-01", userId: adaId })
  ).id as string;
  // Bea: another HR manager (a standard member made manager); Xavi: a member; Tom: another organization's admin.
  ({ client: bea, userId: beaId } = await addMember(stack, ada, "Bea Lund"));
  expectOk(await ada.request("PUT", `/api/v1/hr/managers/${beaId}`, {}));
  ({ client: xavi } = await addMember(stack, ada, "Xavi Mont"));
  const outsider = await addMember(stack, ada, "Tom Other");
  tom = outsider.client;
  await moveToNewOrganization(su, outsider.userId, "admin");
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
  await storage?.stop();
});

describe("a manager's workbook becomes a preview, and Confirm brings the people and a past month into HR", () => {
  let importId: string;
  let attachmentId: string;
  let previewHash: string;

  it("POST /hr/imports answers the sheets (headers, at most 5 sample rows, row counts) and stores no cell", async () => {
    const bytes = await onePerson("Lina Sol", "2019-04");
    linaBytes = bytes;
    const parsed = await importAs(ada, adaDm, bytes);
    importId = parsed.importId;
    attachmentId = parsed.attachmentId;
    expect(parsed).toMatchObject({
      source: "attachment",
      suggestedTemplateId: null,
      sheets: [
        {
          name: "People",
          headers: ["Full name", "Start", "Basis", "Amount", "Currency"],
          sample: [["Lina Sol", "2019-01-01", "monthly", "1180", "USD"]],
          rowCount: 1,
        },
        {
          name: "Monthly",
          headers: ["Full name", "Month", "Concept", "Amount", "Currency"],
          rowCount: 2,
        },
      ],
    });
    const row = await importRow(importId);
    expect(row).toMatchObject({
      status: "parsed",
      source: "attachment",
      attachment_id: attachmentId,
      file_sha256: sha256(bytes),
      created_by: adaId,
      preview: null,
    });
    expect(await audits("hr.import_parsed")).toContainEqual({ importId, sheets: 2, rows: 3 });
  });

  it("the preview: one person to create, one terms row, 2019-04 with two lines, its hash and the explanation", async () => {
    const body = expectOk(await preview(ada, importId, { "lina sol": { action: "create" } }));
    expect(body.importId).toBe(importId);
    expect(body.previewHash).toMatch(/^[0-9a-f]{64}$/);
    previewHash = body.previewHash;
    expect(body.preview.counts).toMatchObject({
      create: 1,
      matched: 0,
      unresolved: 0,
      terms: 1,
      periods: 1,
      lines: 2,
      errors: 0,
    });
    expect(body.preview.people.create[0]).toMatchObject({ displayName: "Lina Sol", status: "active" });
    expect(body.preview.periods).toEqual([
      expect.objectContaining({ period: "2019-04", status: "import", totals: { USD: 123_000 } }),
    ]);
    expect(body.explanation).toBe(
      "1 person to create, 0 matched, 0 waiting for your choice. 1 terms row. 1 past month (Apr 2019) with 2 lines. No rows skipped.",
    );
    const row = await importRow(importId);
    expect(row.status).toBe("previewed");
    expect(row.preview_hash).toBe(previewHash);
    expect(row.preview).toEqual(body.preview);
  });

  it("Confirm writes the person, the terms and a closed imported month with import ledger lines, once", async () => {
    const applied = expectOk(await post(ada, `/hr/imports/${importId}/apply`, { previewHash }));
    expect(applied).toEqual({ importId, people: 1, periods: 1, lines: 2 });

    const people = expectOk(await get(ada, "/hr/people")) as unknown as Json[];
    const lina = people.find((p) => p.displayName === "Lina Sol")!;
    expect(lina).toMatchObject({ status: "active", userId: null, startDate: "2019-01-01" });
    linaId = lina.id;
    const person = await one("select * from app.hr_people where id = $1", [linaId]);
    expect(person.invitation_id).toBeNull();
    const terms = await rows(
      "select basis, amount_minor, currency, effective_from::text, reason from app.hr_terms where person_id = $1",
      [linaId],
    );
    expect(terms).toHaveLength(1);
    expect(terms[0]).toMatchObject({
      basis: "monthly",
      amount_minor: "118000",
      currency: "USD",
      effective_from: "2019-01-01",
      reason: "Imported",
    });

    const months = expectOk(await get(ada, "/hr/months")) as unknown as Json[];
    expect(months.find((m) => m.period === "2019-04")).toMatchObject({
      status: "closed",
      imported: true,
      headcount: 1,
      totals: { USD: 123_000 },
    });
    const month = await one("select * from app.hr_months where organization_id = $1 and period = '2019-04'", [
      orgId,
    ]);
    expect(month).toMatchObject({
      status: "closed",
      confirmation_seq: 1,
      snapshot: null,
      confirmed_by: adaId,
      import_id: importId,
    });
    expect(month.imported_at).toBeTruthy();
    const lines = await rows("select * from app.hr_ledger where month_id = $1 order by kind", [month.id]);
    expect(lines.map((l) => [l.kind, l.amount_minor, l.stage, l.source, l.confirmation_seq])).toEqual([
      ["base", "118000", "confirmed", "import", 1],
      ["bonus", "5000", "confirmed", "import", 1],
    ]);

    const view = expectOk(await get(ada, "/hr/months/2019-04"));
    expect(view).toMatchObject({ status: "closed", imported: true, headcount: 1, snapshotHash: null });
    expect(view.unrouted).toHaveLength(1);
    expect(view.unrouted[0]).toMatchObject({
      personId: linaId,
      displayName: "Lina Sol",
      totals: { USD: 123_000 },
    });
    expect(view.unrouted[0].lines).toHaveLength(2);

    const hist = expectOk(await get(ada, `/hr/people/${linaId}/history`));
    expect(hist.periods).toHaveLength(1);
    expect(hist.periods[0]).toMatchObject({ period: "2019-04", confirmationSeq: 1 });
    expect(hist.periods[0].lines.map((l: Json) => l.source)).toEqual(["import", "import"]);

    expect(await audits("hr.import_applied")).toContainEqual({ importId, people: 1, periods: 1, lines: 2 });
    const row = await importRow(importId);
    expect(row.status).toBe("applied");
    expect(row.applied_at).toBeTruthy();
    expect(row.preview).toBeNull();
    // The stored workbook is deleted once the history is in.
    const file = await one("select purged_at from app.attachments where id = $1", [attachmentId]);
    expect(file.purged_at).toBeTruthy();
  });
});

describe("imports never guess, never repeat, never overwrite, and imported months stay closed", () => {
  it("an unresolved name refuses Confirm; a hash that is not the stored one (or a stale one) refuses it", async () => {
    const { importId } = await importAs(ada, adaDm, await onePerson("Mo Rain", "2019-05"));
    const first = expectOk(await preview(ada, importId));
    expect(first.preview.counts).toMatchObject({ unresolved: 1, create: 0 });
    const unresolved = await post(ada, `/hr/imports/${importId}/apply`, { previewHash: first.previewHash });
    expect(unresolved.status).toBe(409);
    expect(errorCode(unresolved)).toBe("unresolved_people");

    const second = expectOk(await preview(ada, importId, { "Mo Rain": { action: "create" } }));
    expect(second.previewHash).not.toBe(first.previewHash);
    for (const previewHash of ["f".repeat(64), first.previewHash]) {
      const wrong = await post(ada, `/hr/imports/${importId}/apply`, { previewHash });
      expect(wrong.status).toBe(409);
      expect(errorCode(wrong)).toBe("preview_changed");
    }

    // Bea starts the 2019-05 month between the preview and Confirm: the import never merges into it.
    expectOk(await post(bea, "/hr/months/build", { period: "2019-05" }), 202);
    const raced = await post(ada, `/hr/imports/${importId}/apply`, { previewHash: second.previewHash });
    expect(raced.status).toBe(409);
    expect(errorCode(raced)).toBe("preview_changed");
    expect(await rows("select id from app.hr_people where display_name = 'Mo Rain'")).toHaveLength(0);
    expect((await importRow(importId)).status).toBe("previewed");
  });

  it("the same file is applied once: a second import of it is refused; a discarded one does not block", async () => {
    const again = await importAs(ada, adaDm, linaBytes);
    const p = expectOk(
      await preview(ada, again.importId, { "lina sol": { action: "existing", personId: linaId } }),
    );
    expect(p.preview.counts).toMatchObject({ matched: 1, terms: 0, periods: 0, skippedPeriods: 1 });
    const refused = await post(ada, `/hr/imports/${again.importId}/apply`, { previewHash: p.previewHash });
    expect(refused.status).toBe(409);
    expect(errorCode(refused)).toBe("already_imported");
    expect(await rows("select id from app.hr_terms where person_id = $1", [linaId])).toHaveLength(1);

    const noa = await onePerson("Noa Pell", "2019-06");
    const dropped = await importAs(ada, adaDm, noa);
    expect(expectOk(await post(ada, `/hr/imports/${dropped.importId}/discard`))).toEqual({
      importId: dropped.importId,
      status: "discarded",
    });
    const row = await importRow(dropped.importId);
    expect(row.status).toBe("discarded");
    expect(row.discarded_at).toBeTruthy();
    const later = await preview(ada, dropped.importId);
    expect(later.status).toBe(409);
    expect(errorCode(later)).toBe("import_discarded");

    const kept = await importAs(ada, adaDm, noa);
    const pk = expectOk(await preview(ada, kept.importId, { "noa pell": { action: "create" } }));
    expect(
      expectOk(await post(ada, `/hr/imports/${kept.importId}/apply`, { previewHash: pk.previewHash })),
    ).toEqual({ importId: kept.importId, people: 1, periods: 1, lines: 2 });
  });

  it("review WR-03: an import never changes the current terms or route of a person already in HR", async () => {
    const termsOf = () =>
      rows(
        "select effective_from::text, amount_minor, currency, route_id, reason from app.hr_terms where person_id = $1 order by effective_from, created_at",
        [linaId],
      );
    const before = await termsOf();
    // The sheet says Lina starts later at another amount, with no route: none of it may become her terms.
    const bytes = await history(
      [["Lina Sol", "2019-02-01", "monthly", 2500, "USD"]],
      [
        ["Lina Sol", "2018-06", "Salario base", 900, "USD"],
        ["Lina Sol", "2018-06", "Prima", 10, "USD"],
      ],
    );
    const { importId } = await importAs(ada, adaDm, bytes, "lina-2018.xlsx");
    const p = expectOk(
      await preview(ada, importId, { "lina sol": { action: "existing", personId: linaId } }),
    );
    expect(p.preview.terms).toEqual([]);
    expect(p.preview.counts).toMatchObject({ matched: 1, terms: 0, periods: 1, lines: 2, errors: 0 });
    expect(p.explanation).toContain("People already in HR keep their current terms and route.");

    // A stored preview that still names terms for a matched person (built before this rule) is refused at Confirm.
    const stored = HrImportPreview.parse((await importRow(importId)).preview);
    const legacy = {
      ...stored,
      terms: [
        {
          personKey: "lina sol",
          effectiveFrom: "2019-02-01",
          basis: "monthly" as const,
          amountMinor: 250000,
          currency: "USD" as const,
          routeId: null,
        },
      ],
      counts: { ...stored.counts, terms: 1 },
    };
    const legacyHash = sha256Text(canonicalImportPreview(legacy));
    await su.query("update app.hr_imports set preview = $2, preview_hash = $3 where id = $1", [
      importId,
      JSON.stringify(legacy),
      legacyHash,
    ]);
    const refused = await post(ada, `/hr/imports/${importId}/apply`, { previewHash: legacyHash });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(errorCode(refused)).toBe("preview_changed");
    expect(await termsOf()).toEqual(before);

    // The real preview applies: the past month comes in, her terms stay exactly as they were.
    const again = expectOk(
      await preview(ada, importId, { "lina sol": { action: "existing", personId: linaId } }),
    );
    expect(
      expectOk(await post(ada, `/hr/imports/${importId}/apply`, { previewHash: again.previewHash })),
    ).toEqual({ importId, people: 0, periods: 1, lines: 2 });
    expect(await termsOf()).toEqual(before);
  });

  it("a manager's own record is never theirs to import: preview and Confirm refuse it, another manager applies it", async () => {
    const own = await importAs(ada, adaDm, await onePerson("Ada Fernhill", "2019-07"));
    // The id in another case is the same person (07.20: ids compare case-insensitively).
    const mine = { "ada fernhill": { action: "existing", personId: adaPersonId.toUpperCase() } };
    const refused = await preview(ada, own.importId, mine);
    expect(refused.status).toBe(403);
    expect(errorCode(refused)).toBe("own_record");
    expect((await importRow(own.importId)).preview).toBeNull();

    // Bea previews it (Ada is not her own record); Ada still may not Confirm Bea's preview.
    const byBea = expectOk(await preview(bea, own.importId, mine));
    expect(byBea.preview.people.matched).toEqual([
      { key: "ada fernhill", displayName: "Ada Fernhill", personId: adaPersonId },
    ]);
    const adaApply = await post(ada, `/hr/imports/${own.importId}/apply`, { previewHash: byBea.previewHash });
    expect(adaApply.status).toBe(403);
    expect(errorCode(adaApply)).toBe("own_record");
    expect(
      await rows("select id from app.hr_months where organization_id = $1 and period = '2019-07'", [orgId]),
    ).toHaveLength(0);
    expect(await rows("select id from app.hr_terms where person_id = $1", [adaPersonId])).toHaveLength(0);

    expect(
      expectOk(await post(bea, `/hr/imports/${own.importId}/apply`, { previewHash: byBea.previewHash })),
    ).toEqual({ importId: own.importId, people: 0, periods: 1, lines: 2 });
  });

  it("reopen and Build now refuse an imported month; reconciliation and the ticks leave it as it was", async () => {
    const month = await one("select * from app.hr_months where organization_id = $1 and period = '2019-04'", [
      orgId,
    ]);
    const reopen = await post(ada, `/hr/months/${month.id}/reopen`);
    expect(reopen.status).toBe(409);
    expect(errorCode(reopen)).toBe("month_imported");
    const build = await post(ada, "/hr/months/build", { period: "2019-04" });
    expect(build.status).toBe(409);
    expect(errorCode(build)).toBe("month_imported");

    const lines = async () =>
      (await one("select count(*)::int as n from app.hr_ledger where month_id = $1", [month.id])).n as number;
    const before = await lines();
    const core = stack.built.core;
    await core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      core.jobs.sendInTx(tx, "hr.time_changed", {
        organizationId: orgId,
        personId: linaId,
        from: "2019-04-01",
        to: "2019-04-30",
      }),
    );
    await core.jobs.drain("hr.time_changed");
    await tickHrOrg(core, orgId, new Date());
    await tickHrTimeOrg(
      core,
      { online: { onlineUserIds: async () => new Set<string>() } },
      orgId,
      new Date(),
    );
    expect(await one("select * from app.hr_months where id = $1", [month.id])).toEqual(month);
    expect(await lines()).toBe(before);
  });

  it("files: not a workbook 400, over 5 MiB 413, a zip bomb 422, a parse while two run 429", async () => {
    const text = new TextEncoder().encode("name,amount\nLina Sol,1180\n");
    const attachmentId = await uploadAttachment(ada, adaDm, {
      name: "history.xlsx",
      type: XLSX_TYPE,
      bytes: text,
    });
    const notXlsx = await post(ada, "/hr/imports", { attachmentId });
    expect(notXlsx.status).toBe(400);
    expect(errorCode(notXlsx)).toBe("not_xlsx");

    const tooLarge = await post(bea, "/hr/imports/direct", {
      fileBase64: base64(new Uint8Array(5 * 1024 * 1024 + 1)),
    });
    expect(tooLarge.status).toBe(413);
    expect(errorCode(tooLarge)).toBe("too_large");

    const bomb = await zipBombBytes(256 * 1024 * 1024, { lieAboutSize: false });
    const bombed = await post(bea, "/hr/imports/direct", { fileBase64: base64(bomb) });
    expect(bombed.status).toBe(422);
    expect(errorCode(bombed)).toBe("too_large");

    // Two slow reads hold both reader slots: a third answers busy at once.
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "ocw-import-test-"));
    const sleeper = join(dir, "sleep.mjs");
    writeFileSync(sleeper, "for await (const _ of process.stdin) {}\nsetInterval(() => undefined, 1000);\n");
    const opts = { workerUrl: pathToFileURL(sleeper), caps: { ms: 3_000 } };
    const slow = [parseWorkbook(text, opts), parseWorkbook(text, opts)];
    try {
      expect(hrParsesInFlight()).toBe(2);
      const small = await onePerson("Uma Grey", "2019-08");
      const busy = await post(bea, "/hr/imports/direct", { fileBase64: base64(small) });
      expect(busy.status).toBe(429);
      expect(errorCode(busy)).toBe("busy");
    } finally {
      await Promise.all(slow);
    }
    expect(JSON.stringify([notXlsx.body, tooLarge.body, bombed.body])).not.toContain("Lina");
  });

  it("a member gets 403 on every import route; another organization's manager gets 404", async () => {
    const { importId } = await importAs(ada, adaDm, await onePerson("Ivo Hart", "2019-09"));
    const p = expectOk(await preview(ada, importId, { "ivo hart": { action: "create" } }));
    const calls = (as: TestClient) => [
      post(as, "/hr/imports", { attachmentId: importId }),
      post(as, "/hr/imports/direct", { fileBase64: base64(linaBytes) }),
      preview(as, importId),
      post(as, `/hr/imports/${importId}/apply`, { previewHash: p.previewHash }),
      post(as, `/hr/imports/${importId}/discard`),
    ];
    for (const res of await Promise.all(calls(xavi))) {
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(errorCode(res)).toBe("manager_only");
    }
    const foreign = await Promise.all(calls(tom).slice(2));
    for (const res of foreign) {
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(errorCode(res)).toBe("import_not_found");
    }
    expect((await importRow(importId)).status).toBe("previewed");
  });
});

describe("the agent explains the preview, templates remember the mapping, and the direct path works with Bots off", () => {
  const agentPosts = async (conversationId: string) =>
    (
      await rows(
        "select body from app.messages where conversation_id = $1 and author_kind = 'agent' order by created_at, id",
        [conversationId],
      )
    ).map((m) => m.body as string);
  const setBots = async (userId: string, enabled: boolean) =>
    expectOk(
      await ada.request("PUT", "/api/v1/module-access", {
        module: "bots",
        scopeUnitId: null,
        subject: { kind: "user", userId },
        enabled,
      }),
    );

  it("only a preview that can be applied is explained, once, in the manager's DM: counts and codes, no name", async () => {
    const core = stack.built.core;
    await core.jobs.drain("hr.notify");
    const { importId } = await importAs(ada, adaDm, await onePerson("Kai Dunn", "2019-10"));
    const pointer = "Review it and confirm it in HR › People › Import.";
    const before = (await agentPosts(adaDm)).length;
    // Review WR-02: "Check columns" (no resolutions yet) is a preview with an unresolved name: nothing is explained.
    const first = expectOk(await preview(ada, importId));
    expect(first.preview.counts.unresolved).toBe(1);
    expect(await core.jobs.drain("hr.notify")).toBe(0);
    expect(await agentPosts(adaDm)).toHaveLength(before);

    const second = expectOk(await preview(ada, importId, { "kai dunn": { action: "create" } }));
    expect(second.preview.counts).toMatchObject({ unresolved: 0, errors: 0 });
    expect(await core.jobs.drain("hr.notify")).toBe(1);
    expect(await agentPosts(adaDm)).toContain(`${second.explanation}\n\n${pointer}`);
    // A retried job is the same message; a job for a superseded preview posts nothing.
    for (const previewHash of [second.previewHash, first.previewHash]) {
      await core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
        core.jobs.sendInTx(tx, "hr.notify", {
          organizationId: orgId,
          monthId: null,
          routeId: null,
          step: "import_preview",
          questionId: null,
          importId,
          previewHash,
        }),
      );
    }
    expect(await core.jobs.drain("hr.notify")).toBe(2);
    const posts = await agentPosts(adaDm);
    expect(posts).toHaveLength(before + 1);
    expect(posts.filter((b) => b === `${second.explanation}\n\n${pointer}`)).toHaveLength(1);
    expect(posts).not.toContain(`${first.explanation}\n\n${pointer}`);
    for (const body of posts) expect(body).not.toContain("Kai");
    expect(await audits("hr.notified")).toContainEqual(
      expect.objectContaining({ importId, step: "import_preview" }),
    );
  });

  it("with Bots off the file is sent directly: never stored, re-sent for the preview, Confirm needs no file", async () => {
    await setBots(beaId, false);
    try {
      const bytes = await onePerson("Lea Moss", "2019-11");
      const parsed = expectOk(await post(bea, "/hr/imports/direct", { fileBase64: base64(bytes) }));
      expect(parsed.source).toBe("direct");
      const row = await importRow(parsed.importId);
      expect(row).toMatchObject({ source: "direct", attachment_id: null, file_sha256: sha256(bytes) });

      const missing = await preview(bea, parsed.importId);
      expect(missing.status).toBe(400);
      expect(errorCode(missing)).toBe("file_required");
      const other = await onePerson("Lea Moss", "2019-12");
      const changed = await preview(bea, parsed.importId, {}, { fileBase64: base64(other) });
      expect(changed.status).toBe(409);
      expect(errorCode(changed)).toBe("file_changed");
      const p = expectOk(
        await preview(
          bea,
          parsed.importId,
          { "lea moss": { action: "create" } },
          { fileBase64: base64(bytes) },
        ),
      );
      expect(p.preview.counts).toMatchObject({ create: 1, periods: 1, lines: 2 });

      // The agent's DM is refused for Bea: audited with a code, and the job still succeeds.
      expect(await stack.built.core.jobs.drain("hr.notify")).toBe(1);
      const unposted = (await audits("hr.import_unposted")).filter((m) => m.importId === parsed.importId);
      expect(unposted).toHaveLength(1);
      expect(unposted[0]!.code).toBe("bot_not_readable");
      const [job] = await rows(
        "select state from pgboss.job where name = 'hr.notify' and data->>'importId' = $1",
        [parsed.importId],
      );
      expect(job!.state).toBe("completed");

      expect(
        expectOk(await post(bea, `/hr/imports/${parsed.importId}/apply`, { previewHash: p.previewHash })),
      ).toEqual({ importId: parsed.importId, people: 1, periods: 1, lines: 2 });
    } finally {
      await setBots(beaId, true);
    }
  });

  it("templates are saved once per name, listed, suggested for a workbook with their headers, and deleted", async () => {
    const saved = expectOk(
      await post(ada, "/hr/import-templates", { name: "Old payroll", mapping: MAPPING }),
    );
    expect(saved).toMatchObject({ name: "Old payroll", mapping: MAPPING });
    const twice = await post(ada, "/hr/import-templates", { name: "Old payroll", mapping: MAPPING });
    expect(twice.status).toBe(409);
    expect(errorCode(twice)).toBe("template_exists");
    expect(expectOk(await get(bea, "/hr/import-templates"))).toEqual([saved]);

    const parsed = expectOk(
      await post(bea, "/hr/imports/direct", { fileBase64: base64(await onePerson("Rio Vance", "2019-02")) }),
    );
    expect(parsed.suggestedTemplateId).toBe(saved.id);
    const plain = expectOk(
      await post(bea, "/hr/imports/direct", {
        fileBase64: base64(
          await workbookBytes({ sheets: [{ name: "People", rows: [["Who"], ["Rio Vance"]] }] }),
        ),
      }),
    );
    expect(plain.suggestedTemplateId).toBeNull();

    for (const res of [
      await get(xavi, "/hr/import-templates"),
      await post(xavi, "/hr/import-templates", { name: "Mine", mapping: MAPPING }),
      await xavi.request("DELETE", `/api/v1/hr/import-templates/${saved.id}`),
    ]) {
      expect(res.status).toBe(403);
      expect(errorCode(res)).toBe("manager_only");
    }
    expect(expectOk(await ada.request("DELETE", `/api/v1/hr/import-templates/${saved.id}`))).toEqual({
      id: saved.id,
    });
    expect(expectOk(await get(ada, "/hr/import-templates"))).toEqual([]);
    const gone = await ada.request("DELETE", `/api/v1/hr/import-templates/${saved.id}`);
    expect(gone.status).toBe(404);
  });

  it("a discarded import's stored workbook is purged; no audit row of the flow carries a name, header, concept or amount", async () => {
    const [dropped] = await rows(
      "select id, attachment_id from app.hr_imports where organization_id = $1 and status = 'discarded' and source = 'attachment'",
      [orgId],
    );
    expect(dropped).toBeTruthy();
    expect(
      (await one("select purged_at from app.attachments where id = $1", [dropped!.attachment_id])).purged_at,
    ).toBeTruthy();
    expect(await audits("hr.import_discarded")).toContainEqual({ importId: dropped!.id });

    const all = await rows(
      "select action, metadata from app.audit_events where organization_id = $1 and (action like 'hr.import%' or (action = 'hr.notified' and metadata ? 'importId'))",
      [orgId],
    );
    expect(all.length).toBeGreaterThan(10);
    const text = JSON.stringify(all);
    for (const leak of [
      "Lina",
      "Sol",
      "Noa",
      "Full name",
      "Salario",
      "Prima",
      "history.xlsx",
      "1180",
      "118000",
    ]) {
      expect(text).not.toContain(leak);
    }
  });
});

describe("the manager check and the rate limit run before an import body is read (review WR-06)", () => {
  it("a member is refused before the body is parsed, and throttled even with bodies that would not validate", async () => {
    const { client: noa } = await addMember(stack, ada, "Noa Gate");
    const importId = "00000000-0000-4000-8000-000000000000";
    // A body that would fail validation answers 403, not 400: nothing was parsed for a non-manager.
    for (const res of [
      await post(noa, "/hr/imports/direct", { fileBase64: "not base64 !!" }),
      await post(noa, `/hr/imports/${importId}/preview`, { mapping: "nope" }),
    ]) {
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(errorCode(res)).toBe("manager_only");
    }
    // The import limiter counts every request, invalid ones included (one was spent above).
    const statuses: number[] = [];
    for (let i = 0; i < HR_IMPORTS_PER_MINUTE; i++) {
      statuses.push((await post(noa, "/hr/imports/direct", { fileBase64: "x" })).status);
    }
    expect(statuses.slice(0, HR_IMPORTS_PER_MINUTE - 1).every((s) => s === 403)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});
