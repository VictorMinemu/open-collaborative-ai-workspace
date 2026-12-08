import { describe, expect, it } from "vitest";
import {
  buildImportPreview,
  HR_IMPORT_LIMITS,
  type HrImportInput,
  HrImportMapping,
  HrImportPreview,
  HrImportTemplate,
  type HrImportWorkbook,
  importNameKey,
} from "./import";

// Fictional data only (no real names or amounts).
const ID = {
  latam: "0197a1b2-0000-7000-8000-000000000101",
  emea: "0197a1b2-0000-7000-8000-000000000102",
  route: "0197a1b2-0000-7000-8000-000000000201",
  lina: "0197a1b2-0000-7000-8000-000000000301",
  lina2: "0197a1b2-0000-7000-8000-000000000302",
  omar: "0197a1b2-0000-7000-8000-000000000303",
  template: "0197a1b2-0000-7000-8000-000000000401",
} as const;

function workbook(): HrImportWorkbook {
  return {
    sheets: [
      {
        name: "People",
        headers: ["Name", "Start", "Group", "Monthly", "Currency"],
        rows: [["Lina Sol", "2025-03-01", "LatAm", "1180", "USD"]],
      },
      {
        name: "Monthly",
        headers: ["Who", "Month", "Concept", "Amount"],
        rows: [
          ["Lina Sol", "2025-04", "Salary", "1180"],
          ["Lina Sol", "2025-04", "Bonus Q1", "100"],
        ],
      },
    ],
  };
}

function mapping(): HrImportMapping {
  return HrImportMapping.parse({
    people: {
      sheet: "People",
      name: "Name",
      startDate: "Start",
      group: { column: "Group" },
      amount: "Monthly",
      currency: "Currency",
      basis: { fixed: "monthly" },
    },
    monthly: { sheet: "Monthly", person: "Who", period: "Month", concept: "Concept", amount: "Amount" },
    concepts: { Salary: "base", "Bonus Q1": "bonus" },
    decimalSeparator: ".",
    defaultCurrency: "USD",
  });
}

function input(over: Partial<HrImportInput> = {}): HrImportInput {
  return {
    workbook: workbook(),
    mapping: mapping(),
    resolutions: { "lina sol": { action: "create" } },
    existing: { people: [], groups: [{ id: ID.latam, name: "LatAm" }], routes: [], periods: [] },
    currentPeriod: "2026-12",
    ...over,
  };
}

describe("buildImportPreview: the tracer (D-05, D-25)", () => {
  it("two sheets and a mapping become people, terms and one past month", () => {
    const preview = buildImportPreview(input());
    expect(preview.people.create).toEqual([
      {
        key: "lina sol",
        displayName: "Lina Sol",
        status: "active",
        startDate: "2025-03-01",
        endDate: null,
        groupIds: [ID.latam],
      },
    ]);
    expect(preview.people.matched).toEqual([]);
    expect(preview.people.unresolved).toEqual([]);
    expect(preview.terms).toEqual([
      {
        personKey: "lina sol",
        effectiveFrom: "2025-03-01",
        basis: "monthly",
        amountMinor: 124000,
        currency: "USD",
        routeId: null,
      },
    ]);
    expect(preview.periods).toEqual([
      {
        period: "2025-04",
        status: "import",
        lines: [
          {
            personKey: "lina sol",
            kind: "base",
            concept: "Salary",
            amountMinor: 124000,
            currency: "USD",
            breakdown: "Imported: Salary",
          },
          {
            personKey: "lina sol",
            kind: "bonus",
            concept: "Bonus Q1",
            amountMinor: 10000,
            currency: "USD",
            breakdown: "Imported: Bonus Q1",
          },
        ],
        totals: { USD: 128000 },
      },
    ]);
    expect(preview.concepts).toEqual([
      { value: "Bonus Q1", kind: "bonus", rows: 1 },
      { value: "Salary", kind: "base", rows: 1 },
    ]);
    expect(preview.errors).toEqual([]);
    expect(preview.counts).toEqual({
      create: 1,
      matched: 0,
      unresolved: 0,
      terms: 1,
      periods: 1,
      lines: 2,
      skippedPeriods: 0,
      errors: 0,
    });
    expect(HrImportPreview.parse(preview)).toEqual(preview);
  });

  it("an unmapped concept is listed with kind null", () => {
    const wb = workbook();
    wb.sheets[1]?.rows.push(["Lina Sol", "2025-04", "Travel", "40"]);
    const preview = buildImportPreview(input({ workbook: wb }));
    expect(preview.concepts).toContainEqual({ value: "Travel", kind: null, rows: 1 });
  });

  it("a deduction concept carries the engine's deduction sign", () => {
    const wb = workbook();
    wb.sheets[1]?.rows.push(["Lina Sol", "2025-04", "Advance", "50"]);
    const m = HrImportMapping.parse({
      ...mapping(),
      concepts: { ...mapping().concepts, Advance: "deduction" },
    });
    const preview = buildImportPreview(input({ workbook: wb, mapping: m }));
    const line = preview.periods[0]?.lines.find((l) => l.concept === "Advance");
    expect(line?.amountMinor).toBe(-5000);
    expect(line?.kind).toBe("deduction");
    expect(preview.periods[0]?.totals).toEqual({ USD: 123000 });
  });

  it("never reads a column the mapping does not name", () => {
    const wb = workbook();
    const people = wb.sheets[0];
    if (!people) throw new Error("fixture");
    people.headers.push("Notes");
    people.rows[0]?.push("not a date, not an amount");
    expect(buildImportPreview(input({ workbook: wb }))).toEqual(buildImportPreview(input()));
  });

  it("importNameKey trims, collapses spaces and lowercases", () => {
    expect(importNameKey("  Lina   Sol ")).toBe("lina sol");
  });
});

describe("HrImportMapping and HrImportTemplate", () => {
  it("refuses a mapping with neither role", () => {
    expect(
      HrImportMapping.safeParse({ people: null, monthly: null, concepts: {}, decimalSeparator: "." }).success,
    ).toBe(false);
  });

  it("refuses a concept map of 31 entries", () => {
    const concepts = Object.fromEntries(
      Array.from({ length: HR_IMPORT_LIMITS.concepts + 1 }, (_, i) => [`C${i}`, "bonus"]),
    );
    expect(HrImportMapping.safeParse({ ...mapping(), concepts }).success).toBe(false);
    const thirty = Object.fromEntries(
      Array.from({ length: HR_IMPORT_LIMITS.concepts }, (_, i) => [`C${i}`, "bonus"]),
    );
    expect(HrImportMapping.safeParse({ ...mapping(), concepts: thirty }).success).toBe(true);
  });

  it("refuses an unknown key", () => {
    expect(HrImportMapping.safeParse({ ...mapping(), extra: 1 }).success).toBe(false);
    expect(
      HrImportMapping.safeParse({ ...mapping(), people: { ...mapping().people, email: "Email" } }).success,
    ).toBe(false);
  });

  it("a template round-trips", () => {
    const template = { id: ID.template, name: "Old payroll", mapping: mapping() };
    const parsed = HrImportTemplate.parse(template);
    expect(parsed).toEqual(template);
    expect(HrImportTemplate.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });
});

describe("client ids resolve only to snapshot ids (security review)", () => {
  const lina = { id: ID.lina, displayName: "Lina Sol", status: "active" as const, startDate: "2025-03-01" };

  it("an existing person id not in the snapshot is person_unknown and stays unresolved", () => {
    const preview = buildImportPreview(
      input({
        resolutions: { "lina sol": { action: "existing", personId: ID.omar } },
        existing: { people: [lina], groups: [{ id: ID.latam, name: "LatAm" }], routes: [], periods: [] },
      }),
    );
    expect(preview.people.matched).toEqual([]);
    expect(preview.people.unresolved.map((u) => u.key)).toEqual(["lina sol"]);
    expect(preview.errors).toContainEqual({ sheet: null, row: null, code: "person_unknown" });
    expect(preview.counts.unresolved).toBe(1);
  });

  it("an existing person id matches case-insensitively and is answered as the snapshot's id", () => {
    const preview = buildImportPreview(
      input({
        resolutions: { "lina sol": { action: "existing", personId: ID.lina.toUpperCase() } },
        existing: { people: [lina], groups: [{ id: ID.latam, name: "LatAm" }], routes: [], periods: [] },
      }),
    );
    expect(preview.people.matched).toEqual([{ key: "lina sol", displayName: "Lina Sol", personId: ID.lina }]);
    expect(preview.errors).toEqual([]);
  });

  it("a fixed group or route id not in the snapshot refuses the import", () => {
    const base = mapping();
    if (!base.people) throw new Error("fixture");
    for (const [field, code] of [
      ["group", "group_unknown"],
      ["route", "route_unknown"],
    ] as const) {
      const m = HrImportMapping.parse({ ...base, people: { ...base.people, [field]: { fixed: ID.emea } } });
      const preview = buildImportPreview(input({ mapping: m }));
      expect(preview.errors).toEqual([{ sheet: 1, row: null, code }]);
      expect(preview.counts).toMatchObject({ create: 0, terms: 0, periods: 0, lines: 0, errors: 1 });
    }
  });

  it("a fixed group or route id in the snapshot is answered as the snapshot's id", () => {
    const base = mapping();
    if (!base.people) throw new Error("fixture");
    const m = HrImportMapping.parse({
      ...base,
      people: {
        ...base.people,
        group: { fixed: ID.latam.toUpperCase() },
        route: { fixed: ID.route.toUpperCase() },
      },
    });
    const preview = buildImportPreview(
      input({
        mapping: m,
        existing: {
          people: [],
          groups: [{ id: ID.latam, name: "LatAm" }],
          routes: [{ id: ID.route, name: "Provider" }],
          periods: [],
        },
      }),
    );
    expect(preview.people.create[0]?.groupIds).toEqual([ID.latam]);
    expect(preview.terms[0]?.routeId).toBe(ID.route);
  });

  it("group and route cells resolve only to snapshot ids by exact name, else a row error", () => {
    const base = mapping();
    if (!base.people) throw new Error("fixture");
    const m = HrImportMapping.parse({ ...base, people: { ...base.people, route: { column: "Route" } } });
    const wb = workbook();
    const people = wb.sheets[0];
    if (!people) throw new Error("fixture");
    people.headers.push("Route");
    people.rows = [
      ["Lina Sol", "2025-03-01", "latam", "1180", "USD", "PROVIDER"],
      ["Omar Rey", "2025-03-01", ID.latam, "1180", "USD", ID.route],
    ];
    const preview = buildImportPreview(
      input({
        workbook: wb,
        mapping: m,
        resolutions: { "lina sol": { action: "create" }, "omar rey": { action: "create" } },
        existing: {
          people: [],
          groups: [{ id: ID.latam, name: "LatAm" }],
          routes: [{ id: ID.route, name: "Provider" }],
          periods: [],
        },
      }),
    );
    expect(preview.people.create.find((p) => p.key === "lina sol")?.groupIds).toEqual([ID.latam]);
    expect(preview.terms.find((t) => t.personKey === "lina sol")?.routeId).toBe(ID.route);
    // An id typed into a cell is not a name: refused.
    expect(preview.errors).toEqual([
      { sheet: 1, row: 3, code: "group_unknown" },
      { sheet: 1, row: 3, code: "route_unknown" },
    ]);
  });
});
