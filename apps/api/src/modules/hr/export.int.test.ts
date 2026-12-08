import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestClient, WEB_ORIGIN } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import {
  addMember,
  addPerson,
  addRoute,
  addTerms,
  type HrStack,
  setupHr,
  startHrStack,
} from "../../testing-hr";
import { type ReadCell, type ReadSheet, readWorkbook } from "../../testing-xlsx";

/**
 * 07.21-13 (HRO-04; D-26, D-28, PD-13; ADR-0056): any month out to Excel. A manager's
 * `GET /hr/months/:period/export.xlsx` downloads a workbook built in memory from the STORED data (the month's engine
 * output, or an imported month's ledger lines, plus the payouts with their receipt state): numbers as numbers, every text
 * a string cell, never a formula. Members get 403, another tenant 404, a month with nothing built 409. Real PostgreSQL;
 * every name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let orgId: string;
let xavi: TestClient;
let xaviId: string;
let lina: TestClient;
let linaId: string;
let omar: TestClient;
let omarId: string;
let bea: TestClient;
const ids: Record<string, string> = {};

const post = (as: TestClient, path: string, body: Json) => as.request("POST", `/api/v1${path}`, body);
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const one = async (q: string, params: unknown[] = []) => (await rows(q, params))[0]!;
const audits = async (action: string) =>
  (
    await rows(
      "select metadata from app.audit_events where organization_id = $1 and action = $2 order by occurred_at, id",
      [orgId, action],
    )
  ).map((r) => r.metadata as Json);
const monthOf = (period: string) =>
  one("select * from app.hr_months where organization_id = $1 and period = $2", [orgId, period]);
const payoutOf = (monthId: string, personId: string) =>
  one("select * from app.hr_payouts where month_id = $1 and person_id = $2 and status <> 'void'", [
    monthId,
    personId,
  ]);
const request = (id: string) => one("select * from app.approval_requests where id = $1", [id]);
const mark = async (as: TestClient, approvalId: string) => {
  const r = await request(approvalId);
  const res = await post(as, `/approvals/${approvalId}/decision`, {
    outcome: "approved",
    actionHash: r.action_hash,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect((res.body as Json).status).toBe("applied");
};

/** The raw download (the test client parses JSON; a workbook is bytes). */
async function download(as: TestClient, period: string) {
  const res = await fetch(`${stack.baseUrl}/api/v1/hr/months/${period}/export.xlsx`, {
    headers: { origin: WEB_ORIGIN, cookie: as.cookieHeader },
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  return {
    status: res.status,
    headers: res.headers,
    bytes,
    json: () => JSON.parse(Buffer.from(bytes).toString("utf8")) as Json,
  };
}

/** Build now → the job → Confirm through the approvals route; returns the month row. */
async function buildAndConfirm(period: string): Promise<Json> {
  const built = await post(admin, "/hr/months/build", { period });
  expect(built.status, JSON.stringify(built.body)).toBe(202);
  expect(await stack.built.core.jobs.drain("hr.month_build")).toBe(1);
  const m = await monthOf(period);
  expect(m.status).toBe("proposed");
  await mark(admin, m.approval_request_id);
  return monthOf(period);
}

const sheet = (book: ReadSheet[], name: string): ReadSheet => {
  const found = book.find((s) => s.name === name);
  if (!found) throw new Error(`no sheet ${name} in ${book.map((s) => s.name).join(", ")}`);
  return found;
};
const values = (r: readonly ReadCell[]) =>
  r.map((c) => (c.value instanceof Date ? c.value.toISOString() : c.value));
/** The row whose first cell is `label`. */
const rowOf = (s: ReadSheet, label: string) => s.rows.find((r) => r[0]?.value === label);

beforeAll(async () => {
  stack = await startHrStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({
    client: admin,
    organizationId: orgId,
    userId: adminId,
  } = await setupAdmin(stack, {
    name: "Ada Fernhill",
    email: "ada.fernhill@example.test",
    orgName: "Fictional Exports",
  }));
  ({ client: xavi, userId: xaviId } = await addMember(stack, admin, "Xavi Mont"));
  ({ client: lina, userId: linaId } = await addMember(stack, admin, "Lina Sol"));
  ({ client: omar, userId: omarId } = await addMember(stack, admin, "Omar Reed"));
  const outsider = await addMember(stack, admin, "Bea Other");
  bea = outsider.client;
  await moveToNewOrganization(su, outsider.userId, "admin");
  await setupHr(admin);
  await setupHr(bea);

  ids.spain = (
    await addRoute(admin, { name: "Spain direct", payCurrency: "EUR", payerUserId: adminId, payByDay: 28 })
  ).id as string;
  ids.provider = (
    await addRoute(admin, {
      name: "Provider: US/MX",
      kind: "via_intermediary",
      payCurrency: "USD",
      fundingCurrency: "EUR",
      fxSource: "airwallex",
      commissionPercent: "0.5",
      payerUserId: adminId,
      intermediaryUserId: omarId,
      payByDay: 28,
    })
  ).id as string;
  const person = async (
    key: string,
    displayName: string,
    amountMinor: number,
    route: string,
    userId?: string,
  ) => {
    ids[key] = (
      await addPerson(admin, { displayName, startDate: "2032-01-01", ...(userId ? { userId } : {}) })
    ).id as string;
    await addTerms(admin, ids[key]!, {
      effectiveFrom: "2032-01-01",
      amountMinor,
      currency: route === ids.provider ? "USD" : "EUR",
      routeId: route,
    });
  };
  await person("sara", "Sara Llull", 154_000, ids.spain);
  await person("saul", "Saul Ibarra", 90_000, ids.spain);
  await person("xavi", "Xavi Mont", 120_050, ids.spain, xaviId);
  await person("lina", "Lina Sol", 118_000, ids.provider, linaId);
  await person("kai", "Kai Dunn", 70_000, ids.provider);
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("a manager exports a confirmed month as a workbook that reads back", () => {
  let month: Json;
  let file: Awaited<ReturnType<typeof download>>;
  let book: ReadSheet[];

  it("Ada's GET answers 200 with the file headers: xlsx, attachment hr-2032-03.xlsx, no-store, nosniff", async () => {
    month = await buildAndConfirm("2032-03");
    file = await download(admin, "2032-03");
    expect(file.status, Buffer.from(file.bytes).toString("utf8").slice(0, 300)).toBe(200);
    expect(file.headers.get("content-type")).toBe(XLSX_TYPE);
    expect(file.headers.get("content-disposition")).toMatch(/^attachment; filename="hr-2032-03\.xlsx"/);
    expect(file.headers.get("cache-control")).toBe("no-store");
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    book = await readWorkbook(file.bytes);
  });

  it("has a Summary, one sheet per route (names made safe for Excel) and Payouts", () => {
    const routeOrder = (month.output.routes as Json[]).map((r) =>
      r.routeId === ids.spain ? "Spain direct" : "Provider- US-MX",
    );
    expect(book.map((s) => s.name)).toEqual(["Summary", ...routeOrder, "Payouts"]);
  });

  it("each route sheet lists the stored lines: person, kind, breakdown, the amount as a number, the currency", () => {
    const names: Record<string, string> = {
      [ids.sara!]: "Sara Llull",
      [ids.saul!]: "Saul Ibarra",
      [ids.xavi!]: "Xavi Mont",
      [ids.lina!]: "Lina Sol",
      [ids.kai!]: "Kai Dunn",
    };
    const spain = sheet(book, "Spain direct");
    expect(values(spain.rows[0]!)).toEqual(["Person", "Kind", "Breakdown", "Amount", "Currency"]);
    const stored = (month.output.lines as Json[]).filter((l) => l.routeId === ids.spain);
    expect(stored.length).toBe(3);
    const body = spain.rows.slice(1, 1 + stored.length);
    expect(body.map((r) => [r[0]!.value, r[2]!.value, r[3]!.value, r[4]!.value])).toEqual(
      stored.map((l) => [names[l.personId], l.breakdown, l.amountMinor / 100, l.currency]),
    );
    expect(body.map((r) => r[1]!.value)).toEqual(stored.map(() => "Base pay"));
    for (const r of body) {
      expect(r[3]).toMatchObject({ type: "number", numFmt: "#,##0.00" });
      for (const i of [0, 1, 2, 4]) expect(r[i]!.type).toBe("string");
    }
    expect(body.map((r) => r[3]!.value)).toContain(1200.5);
  });

  it("the Summary says the period, status and source, and the stored totals per route and currency", () => {
    const summary = sheet(book, "Summary");
    expect(values(rowOf(summary, "Period")!).slice(0, 2)).toEqual(["Period", "2032-03"]);
    expect(values(rowOf(summary, "Status")!).slice(0, 2)).toEqual(["Status", "Confirmed"]);
    expect(values(rowOf(summary, "Source")!).slice(0, 2)).toEqual(["Source", "Built by HR"]);
    const header = summary.rows.findIndex((r) => r[0]?.value === "Route");
    expect(values(summary.rows[header]!).slice(0, 3)).toEqual(["Route", "Currency", "Total"]);
    const expected = (month.output.routes as Json[]).flatMap((r) =>
      Object.entries(r.pay as Record<string, number>).map(([currency, minor]) => [
        r.routeId === ids.spain ? "Spain direct" : "Provider: US/MX",
        currency,
        minor / 100,
      ]),
    );
    const got = summary.rows
      .slice(header + 1)
      .filter((r) => r[0]?.type === "string")
      .map((r) => values(r).slice(0, 3));
    expect(got).toEqual(expected);
    expect(expected).toContainEqual(["Spain direct", "EUR", 3640.5]);
  });

  it("is audited hr.month_exported with the month id and period only", async () => {
    expect(await audits("hr.month_exported")).toEqual([{ monthId: month.id, period: "2032-03" }]);
  });
});

describe("only the organization's HR managers export, and only a month with something built", () => {
  it("a member gets 403 manager_only", async () => {
    const res = await download(xavi, "2032-03");
    expect(res.status).toBe(403);
    expect(res.json()).toMatchObject({ error: { code: "manager_only" } });
    expect(res.headers.get("content-disposition")).toBeNull();
  });

  it("another organization's manager gets 404 (the month does not exist for them)", async () => {
    const res = await download(bea, "2032-03");
    expect(res.status).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: "month_not_found" } });
  });

  it("a draft month with nothing built is 409 not_built", async () => {
    await su.query("insert into app.hr_months (organization_id, period) values ($1, '2032-09')", [orgId]);
    const res = await download(admin, "2032-09");
    expect(res.status).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: "not_built" } });
  });

  it("nothing but the one export was audited", async () => {
    expect(await audits("hr.month_exported")).toHaveLength(1);
  });
});
