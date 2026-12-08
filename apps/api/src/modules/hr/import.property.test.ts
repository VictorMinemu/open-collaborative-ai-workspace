/**
 * 07.21 (D-25): property tests live in apps/api where fast-check is locked. They pin the HR import's pure core in
 * `@ocw/contracts`: amounts read back exactly whatever their grouping, and the preview builder never throws and is
 * deterministic over arbitrary string grids (fictional data only).
 */
import {
  buildImportPreview,
  canonicalImportPreview,
  formatMinorPlain,
  HrCurrency,
  HrImportMapping,
  type HrImportWorkbook,
  normalizeImportAmount,
} from "@ocw/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

const BOUND = 1_000_000_000_000;
const currency = fc.constantFrom(...HrCurrency.options);
const GROUP = "0197a1b2-0000-7000-8000-000000000101";
const PERSON = "0197a1b2-0000-7000-8000-000000000301";

/** Cells drawn from a small vocabulary (headers, names, periods, amounts) plus arbitrary strings. */
const cell = fc.oneof(
  fc.constantFrom(
    "",
    "Name",
    "Who",
    "Month",
    "Concept",
    "Amount",
    "Start",
    "Group",
    "Lina Sol",
    "lina  sol",
    "Omar Rey",
    "2025-04",
    "2026-12",
    "04/2025",
    "2025-03-01",
    "Salary",
    "Bonus",
    "1240",
    "1,240.50",
    "-50",
    "USD",
    "LatAm",
    "monthly",
  ),
  fc.string({ maxLength: 12 }),
);
const grid = fc.array(fc.array(cell, { maxLength: 10 }), { minLength: 1, maxLength: 20 });
const sheetName = fc.constantFrom("People", "Monthly", "Other");

const workbook: fc.Arbitrary<HrImportWorkbook> = fc
  .array(fc.tuple(sheetName, grid), { minLength: 0, maxLength: 3 })
  .map((sheets) => ({
    sheets: sheets.map(([name, rows]) => ({ name, headers: rows[0] ?? [], rows: rows.slice(1) })),
  }));

const MAPPING = HrImportMapping.parse({
  people: {
    sheet: "People",
    name: "Name",
    startDate: "Start",
    group: { column: "Group" },
    amount: "Amount",
    basis: { fixed: "monthly" },
  },
  monthly: { sheet: "Monthly", person: "Who", period: "Month", concept: "Concept", amount: "Amount" },
  concepts: { Salary: "base", Bonus: "bonus" },
  decimalSeparator: ".",
  defaultCurrency: "USD",
});

function previewOf(wb: HrImportWorkbook) {
  return buildImportPreview({
    workbook: wb,
    mapping: MAPPING,
    resolutions: { "lina sol": { action: "create" }, "omar rey": { action: "existing", personId: PERSON } },
    existing: {
      people: [{ id: PERSON, displayName: "Omar Rey", status: "active" }],
      groups: [{ id: GROUP, name: "LatAm" }],
      routes: [],
      periods: ["2025-05"],
    },
    currentPeriod: "2026-12",
  });
}

describe("HR import properties", () => {
  it("normalizeImportAmount(formatMinorPlain(m)) reads back m for every currency", () => {
    fc.assert(
      fc.property(fc.integer({ min: -BOUND, max: BOUND }), currency, (m, c) => {
        expect(normalizeImportAmount(formatMinorPlain(m, c), c, ".")).toEqual({ ok: true, value: m });
      }),
    );
  });

  it("the decimal-comma form of the same amount reads back the same", () => {
    fc.assert(
      fc.property(fc.integer({ min: -BOUND, max: BOUND }), currency, (m, c) => {
        const text = formatMinorPlain(m, c).replaceAll(",", "_").replaceAll(".", ",").replaceAll("_", ".");
        expect(normalizeImportAmount(text, c, ",")).toEqual({ ok: true, value: m });
      }),
    );
  });

  it("the builder never throws on arbitrary string grids up to 20 × 10", () => {
    fc.assert(
      fc.property(workbook, (wb) => {
        const preview = previewOf(wb);
        expect(preview.errors.length).toBeLessThanOrEqual(200);
        expect(preview.counts.errors).toBeGreaterThanOrEqual(preview.errors.length);
      }),
      { numRuns: 300 },
    );
  });

  it("reordering the rows changes nothing but the row numbers of errors", () => {
    /** Fisher-Yates with a small LCG: a deterministic permutation per seed. */
    function shuffled<T>(list: readonly T[], seed: number): T[] {
      const out = [...list];
      let s = seed >>> 0;
      for (let i = out.length - 1; i > 0; i--) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        const j = s % (i + 1);
        [out[i], out[j]] = [out[j] as T, out[i] as T];
      }
      return out;
    }
    const withoutRows = (wb: HrImportWorkbook) => {
      const { errors, ...rest } = previewOf(wb);
      return { ...rest, errors: errors.map((e) => `${e.sheet}:${e.code}`).sort() };
    };
    fc.assert(
      fc.property(workbook, fc.integer(), (wb, seed) => {
        const permuted = { sheets: wb.sheets.map((s) => ({ ...s, rows: shuffled(s.rows, seed) })) };
        const a = withoutRows(wb);
        const b = withoutRows(permuted);
        // The kept errors are the first 200 by row; compare only when none were dropped.
        fc.pre(a.counts.errors <= 200);
        expect(b).toEqual(a);
      }),
      { numRuns: 300 },
    );
  });

  it("the canonical form is the same when the builder runs again", () => {
    fc.assert(
      fc.property(workbook, (wb) => {
        expect(canonicalImportPreview(previewOf(wb))).toBe(canonicalImportPreview(previewOf(wb)));
      }),
      { numRuns: 200 },
    );
  });
});
