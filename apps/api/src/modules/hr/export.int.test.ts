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
let noor: TestClient;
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
  // A second manager, whose exports run into the limit.
  ({ client: noor } = await addMember(stack, admin, "Noor Vale", "admin"));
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
  await person("lina", "Lina Sol", 124_000, ids.provider, linaId);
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

describe("the Payouts sheet says who was paid and who confirmed receipt; fundings sit at their route's foot", () => {
  let book: ReadSheet[];
  let month: Json;

  it("after marks, a problem and a receipt, the payouts read Paid / Pending / Problem with Received, Waiting or No account", async () => {
    month = await monthOf("2032-03");
    // Spain direct (operator Ada): Xavi paid (has an account, has not answered), Saul a problem, Sara still pending.
    await mark(admin, (await payoutOf(month.id, ids.xavi!)).request_id);
    const saul = await payoutOf(month.id, ids.saul!);
    const problem = await post(admin, `/hr/payouts/${saul.id}/problem`, { note: "Bank details look wrong" });
    expect(problem.status, JSON.stringify(problem.body)).toBe(200);
    // Provider (operator Omar): Lina paid and says she received it; Kai paid, no account (never asked).
    const linaPayout = await payoutOf(month.id, ids.lina!);
    await mark(omar, linaPayout.request_id);
    const answer = await post(lina, `/hr/payouts/${linaPayout.id}/receipt`, { outcome: "received" });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    await mark(omar, (await payoutOf(month.id, ids.kai!)).request_id);

    const file = await download(admin, "2032-03");
    expect(file.status).toBe(200);
    book = await readWorkbook(file.bytes);
    const payouts = sheet(book, "Payouts");
    expect(values(payouts.rows[0]!)).toEqual([
      "Person",
      "Route",
      "Amount",
      "Currency",
      "Status",
      "Paid at (UTC)",
      "Received",
    ]);
    const body = payouts.rows.slice(1);
    expect(
      body.map((r) => [r[0]!.value, r[1]!.value, r[2]!.value, r[3]!.value, r[4]!.value, r[6]!.value]),
    ).toEqual([
      ["Kai Dunn", "Provider: US/MX", 700, "USD", "Paid", "No account"],
      ["Lina Sol", "Provider: US/MX", 1240, "USD", "Paid", "Received"],
      ["Sara Llull", "Spain direct", 1540, "EUR", "Pending", null],
      ["Saul Ibarra", "Spain direct", 900, "EUR", "Problem", null],
      ["Xavi Mont", "Spain direct", 1200.5, "EUR", "Paid", "Waiting"],
    ]);
    // Paid at is a date cell for the paid ones, empty otherwise; amounts are numbers in the currency's format.
    expect(body.map((r) => r[5]!.type)).toEqual(["date", "date", "null", "null", "date"]);
    const xaviPaid = await payoutOf(month.id, ids.xavi!);
    expect((body[4]![5]!.value as Date).toISOString()).toBe(new Date(xaviPaid.paid_at).toISOString());
    for (const r of body) expect(r[2]).toMatchObject({ type: "number", numFmt: "#,##0.00" });
  });

  it("the via route's sheet ends with its funding: amount sent, counter-value, commission, rate and rate time as text", async () => {
    const funding = await one("select * from app.hr_fundings where month_id = $1 and status <> 'void'", [
      month.id,
    ]);
    const rate = await one("select * from app.hr_fx_rates where id = $1", [funding.fx_rate_id]);
    const provider = sheet(book, "Provider- US-MX");
    const at = provider.rows.findIndex((r) => r[0]?.value === "Funding");
    expect(at).toBeGreaterThan(2);
    const foot = provider.rows.slice(at + 1).map((r) => values(r).slice(0, 3));
    expect(foot).toEqual([
      ["Amount sent", Number(funding.total_minor) / 100, "EUR"],
      ["Counter-value", Number(funding.counter_value_minor) / 100, "EUR"],
      ["Commission", Number(funding.commission_minor) / 100, "EUR"],
      ["Rate", `1 ${rate.base} = ${rate.rate} ${rate.quote}`, null],
      ["Rate time (UTC)", new Date(rate.rate_at).toISOString().slice(0, 16).replace("T", " "), null],
      ["Status", "Pending", null],
    ]);
    expect(provider.rows[at + 4]![1]!.type).toBe("string");
    expect(provider.rows[at + 5]![1]!.type).toBe("string");
    // The direct route has no funding foot.
    expect(sheet(book, "Spain direct").rows.some((r) => r[0]?.value === "Funding")).toBe(false);
  });

  it("no cell in the file is a formula", () => {
    for (const s of book) for (const r of s.rows) for (const c of r) expect(c.type).not.toBe("formula");
  });
});

describe("hostile text stays text, and a big month exports fast", () => {
  const HOSTILE_LABEL = '=HYPERLINK("http://x")';
  const HOSTILE_NAMES = ["@SUM(1,2)", "-2+3", "+cmd|' /C calc'!A0"];

  it("a month with 300 payouts exports in under 2 s; labels and breakdowns starting with = + - @ read back as strings", async () => {
    const period = "2033-05";
    const people = (
      await rows(
        `insert into app.hr_people (organization_id, display_name, start_date)
           select $1, case g when 1 then $2 when 2 then $3 when 3 then $4 else 'Person ' || lpad(g::text, 3, '0') end,
                  '2033-01-01'
             from generate_series(1, 300) g
         returning id, display_name`,
        [orgId, ...HOSTILE_NAMES],
      )
    ).sort((a, b) => (a.display_name < b.display_name ? -1 : 1));
    const lines = people.map((p, i) => ({
      personId: p.id,
      routeId: ids.spain,
      kind: "base",
      amountMinor: 100_000 + i,
      currency: "EUR",
      breakdown: i === 0 ? "+1+1" : `Monthly terms ${i}`,
      source: "terms",
    }));
    const total = lines.reduce((sum, l) => sum + l.amountMinor, 0);
    const output = {
      period,
      lines,
      anomalies: [],
      dueSteps: [],
      withoutTerms: [],
      routes: [
        {
          routeId: ids.spain,
          kind: "direct",
          headcount: 300,
          pay: { EUR: total },
          funding: null,
          fundingStatus: "none",
        },
      ],
    };
    const [m] = await rows(
      `insert into app.hr_months (organization_id, period, status, build_seq, output, built_at, confirmed_at,
                                  confirmation_seq)
         values ($1, $2, 'confirmed', 1, $3, now(), now(), 1) returning id`,
      [orgId, period, JSON.stringify(output)],
    );
    await su.query(
      `insert into app.hr_payouts (organization_id, month_id, route_id, person_id, confirmation_seq, payee_label,
                                   amount_minor, currency)
         select $1, $2, $3, p.id, 1, case when p.display_name = $5 then $4 else p.display_name end, 100000, 'EUR'
           from app.hr_people p where p.organization_id = $1 and p.start_date = '2033-01-01'`,
      [orgId, m!.id, ids.spain, HOSTILE_LABEL, HOSTILE_NAMES[0]],
    );

    const started = performance.now();
    const file = await download(admin, period);
    const elapsed = performance.now() - started;
    expect(file.status).toBe(200);
    expect(elapsed).toBeLessThan(2000);

    const book = await readWorkbook(file.bytes);
    for (const s of book) for (const r of s.rows) for (const c of r) expect(c.type).not.toBe("formula");
    const payouts = sheet(book, "Payouts");
    expect(payouts.rows.length).toBe(301);
    const hostile = payouts.rows.find((r) => r[0]?.value === HOSTILE_LABEL);
    expect(hostile?.[0]).toMatchObject({ type: "string", value: HOSTILE_LABEL });
    const spain = sheet(book, "Spain direct");
    expect(spain.rows.length).toBe(301);
    const first = spain.rows[1]!;
    expect(first[2]).toMatchObject({ type: "string", value: "+1+1" });
    for (const name of HOSTILE_NAMES) {
      const row = spain.rows.find((r) => r[0]?.value === name);
      expect(row?.[0], name).toMatchObject({ type: "string", value: name });
    }
  });
});

describe("exports are limited to 10 a minute per user", () => {
  it("Noor's 11th export within the minute is 429; Ada's next one still works", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await download(noor, "2032-03")).status);
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
    expect(statuses[10]).toBe(429);
    expect((await download(admin, "2032-03")).status).toBe(200);
  });
});

describe("an imported month exports its history (PD-12)", () => {
  it("says Imported, sums its stored lines per currency, lists them on a Lines sheet and has no payouts", async () => {
    const period = "2031-11";
    const [m] = await rows(
      `insert into app.hr_months (organization_id, period, status, confirmation_seq, imported_at, confirmed_at,
                                  closed_at)
         values ($1, $2, 'closed', 1, now(), now(), now()) returning id`,
      [orgId, period],
    );
    const line = (
      personId: string,
      amountMinor: number,
      stage = "confirmed",
      breakdown = "Imported from Excel",
    ) =>
      su.query(
        `insert into app.hr_ledger (organization_id, month_id, period, person_id, kind, stage, amount_minor, currency,
                                    breakdown, source, confirmation_seq)
           values ($1, $2, $3, $4, 'base', $5, $6, 'USD', $7, 'import', case when $5 = 'confirmed' then 1 end)`,
        [orgId, m!.id, period, personId, stage, amountMinor, breakdown],
      );
    await line(ids.lina!, 124_000, "confirmed", "=Imported 1240.00 USD");
    await line(ids.kai!, 70_050);
    // An agreed line waiting on the month is not part of its history.
    await line(ids.kai!, 5_000, "agreed", "Adjustment not confirmed");

    const file = await download(admin, period);
    expect(file.status, Buffer.from(file.bytes).toString("utf8").slice(0, 300)).toBe(200);
    expect(file.headers.get("content-disposition")).toMatch(/^attachment; filename="hr-2031-11\.xlsx"/);
    const book = await readWorkbook(file.bytes);
    expect(book.map((s) => s.name)).toEqual(["Summary", "Lines", "Payouts"]);

    const summary = sheet(book, "Summary");
    expect(values(rowOf(summary, "Status")!).slice(0, 2)).toEqual(["Status", "Paid"]);
    expect(values(rowOf(summary, "Source")!).slice(0, 2)).toEqual(["Source", "Imported"]);
    const header = summary.rows.findIndex((r) => r[0]?.value === "Route");
    expect(summary.rows.slice(header + 1).map((r) => values(r).slice(0, 3))).toEqual([
      ["Lines", "USD", 1940.5],
    ]);

    const lines = sheet(book, "Lines");
    expect(lines.rows.slice(1).map((r) => values(r))).toEqual([
      ["Lina Sol", "Base pay", "=Imported 1240.00 USD", 1240, "USD"],
      ["Kai Dunn", "Base pay", "Imported from Excel", 700.5, "USD"],
    ]);
    expect(lines.rows[1]![2]!.type).toBe("string");

    const payouts = sheet(book, "Payouts");
    expect(values(payouts.rows[0]!)).toEqual(["No payouts were recorded for an imported month."]);
    expect(payouts.rows).toHaveLength(1);
    for (const s of book) for (const r of s.rows) for (const c of r) expect(c.type).not.toBe("formula");

    const audited = await audits("hr.month_exported");
    expect(audited.at(-1)).toEqual({ monthId: m!.id, period });
  });
});
