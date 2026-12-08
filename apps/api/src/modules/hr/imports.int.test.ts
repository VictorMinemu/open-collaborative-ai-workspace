import { createHash } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, type HrStack, setupHr, startHrStack } from "../../testing-hr";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";
import { workbookBytes, type XlsxCell } from "../../testing-xlsx";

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
  let linaId: string;

  it("POST /hr/imports answers the sheets (headers, at most 5 sample rows, row counts) and stores no cell", async () => {
    const bytes = await onePerson("Lina Sol", "2019-04");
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
      amount_minor: "124000",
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
      ["base", "124000", "confirmed", "import", 1],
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
