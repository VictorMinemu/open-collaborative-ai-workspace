import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { HR_IMPORT_LIMITS, normalizeImportAmount } from "@ocw/contracts";
import { beforeAll, describe, expect, it } from "vitest";
import { makePdf } from "../../testing-pdf";
import {
  ENCRYPTED_WORKBOOK,
  workbookBytes,
  type XlsxCell,
  type XlsxSheet,
  zipBombBytes,
  zipBytes,
} from "../../testing-xlsx";
import { HR_PARSE_CAPS, hrParsesInFlight, parseWorkbook } from "./import-parse";

/**
 * 07.21 (HRO-04, D-25, PD-01, PD-12, ASVS V12): an uploaded workbook is read only inside a bounded child process
 * (exceljs in-memory load, no formula ever evaluated) and comes back as strings, or as one fixed code.
 */

describe("parseWorkbook", () => {
  it("reads a workbook written with exceljs back as strings through the child", async () => {
    const bytes = await workbookBytes({
      sheets: [
        {
          name: "People",
          rows: [
            ["Name", "Start", "Monthly"],
            ["Lina Sol", new Date(Date.UTC(2025, 2, 1)), 1240.5],
          ],
        },
      ],
    });
    expect(await parseWorkbook(bytes)).toEqual({
      ok: true,
      workbook: {
        sheets: [
          {
            name: "People",
            headers: ["Name", "Start", "Monthly"],
            rows: [["Lina Sol", "2025-03-01", "1240.5"]],
          },
        ],
      },
    });
    expect(hrParsesInFlight()).toBe(0);
  });
});

/** The one sheet's cells as the reader returns them, for one row of cells under a header. */
async function readRow(cells: XlsxCell[], options: { date1904?: boolean } = {}): Promise<string[]> {
  const header = cells.map((_, i) => `C${i + 1}`);
  const out = await parseWorkbook(
    await workbookBytes({ sheets: [{ name: "Cells", rows: [header, cells] }], ...options }),
  );
  if (!out.ok) throw new Error(`expected a workbook, got ${out.code}`);
  return out.workbook.sheets[0]?.rows[0] ?? [];
}

/** 2025-03-01 as a serial day number: 1900 date system, and 1904 (1,462 days fewer). */
const SERIAL_1900 = 45717;
const SERIAL_1904 = SERIAL_1900 - 1462;

describe("parseWorkbook cells: the text a person sees, formulas never run (D-25, PD-12)", () => {
  it("dates read as YYYY-MM-DD from UTC parts, in a 1900 and in a date1904 workbook", async () => {
    const march = new Date(Date.UTC(2025, 2, 1));
    const afternoon = new Date(Date.UTC(2025, 2, 1, 14, 30));
    expect(await readRow([march, afternoon, { number: SERIAL_1900, numFmt: "yyyy-mm-dd" }])).toEqual([
      "2025-03-01",
      "2025-03-01",
      "2025-03-01",
    ]);
    // date1904 (old Mac files, assumption A6): exceljs converts serials with the workbook's own date system.
    expect(
      await readRow([march, afternoon, { number: SERIAL_1904, numFmt: "yyyy-mm-dd" }], { date1904: true }),
    ).toEqual(["2025-03-01", "2025-03-01", "2025-03-01"]);
  });

  it("numbers read in shortest round-trip form with a dot, never formatted and never rounded", async () => {
    expect(await readRow([1240.5, 0.3, 1e21, -42, { number: 1240.5, numFmt: "#,##0.00 €" }])).toEqual([
      "1240.5",
      "0.3",
      "1e+21",
      "-42",
      "1240.5",
    ]);
    // An exponent is refused by the amount normalizer (never rounded into a number).
    expect(normalizeImportAmount("1e+21", "EUR", ".")).toEqual({ ok: false, code: "amount_invalid" });
  });

  it("a formula gives only its cached result; text starting with = stays text", async () => {
    expect(
      await readRow([
        5,
        { formula: "A2*2", result: 10 },
        { formula: "A2*3" },
        "=1+1",
        { formula: 'CONCAT("a","b")', result: "ab" },
        { formula: "DATE(2025,3,1)", result: new Date(Date.UTC(2025, 2, 1)) },
        { formula: "A2>1", result: true },
      ]),
    ).toEqual(["5", "10", "", "=1+1", "ab", "2025-03-01", "TRUE"]);
  });

  it("rich text, hyperlinks, errors and booleans read as their visible text", async () => {
    expect(
      await readRow([
        { richText: ["Lina ", "Sol"] },
        { text: "Payroll notes", hyperlink: "https://example.com/notes" },
        { error: "#DIV/0!" },
        true,
        false,
      ]),
    ).toEqual(["Lina Sol", "Payroll notes", "", "TRUE", "FALSE"]);
  });

  it("a merged range gives its value in the top-left cell only", async () => {
    const out = await parseWorkbook(
      await workbookBytes({
        sheets: [
          {
            name: "People",
            rows: [
              ["Name", "Group", "Monthly"],
              ["Lina Sol", "Ops", 900],
            ],
            merges: ["A2:B2"],
          },
        ],
      }),
    );
    if (!out.ok) throw new Error(`expected a workbook, got ${out.code}`);
    expect(out.workbook.sheets[0]?.rows).toEqual([["Lina Sol", "", "900"]]);
  });

  it("the header row is the first row with text; trailing empty rows and columns are dropped; headers trimmed", async () => {
    const out = await parseWorkbook(
      await workbookBytes({
        sheets: [
          {
            name: "Monthly",
            rows: [
              [null, null],
              [null, "  Name ", " Period", null, ""],
              [null, "Lina Sol", "2025-03", null, ""],
              [],
              [null, "Teo Mar", null],
              [null, null, null, null, ""],
              [],
            ],
          },
          { name: "Empty", rows: [] },
        ],
      }),
    );
    expect(out).toEqual({
      ok: true,
      workbook: {
        sheets: [
          {
            name: "Monthly",
            headers: ["", "Name", "Period"],
            rows: [
              ["", "Lina Sol", "2025-03"],
              ["", "", ""],
              ["", "Teo Mar", ""],
            ],
          },
          { name: "Empty", headers: [], rows: [] },
        ],
      },
    });
  });
});

/** Whether `pid` is still a live process (signal 0 only checks; ESRCH means it is gone and reaped). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Runs `fn` while sampling this process's resident memory every 10 ms; returns its result and the peak growth. */
async function withRss<T>(fn: () => Promise<T>): Promise<{ value: T; growthMb: number }> {
  const start = process.memoryUsage.rss();
  let peak = start;
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage.rss());
  }, 10);
  try {
    const value = await fn();
    peak = Math.max(peak, process.memoryUsage.rss());
    return { value, growthMb: (peak - start) / 1024 / 1024 };
  } finally {
    clearInterval(timer);
  }
}

/** One sheet of `rows` rows (a header row included) by `columns` columns of short fictional text. */
function grid(name: string, rows: number, columns: number): XlsxSheet {
  return {
    name,
    rows: Array.from({ length: rows }, (_, r) =>
      Array.from({ length: columns }, (_, c): XlsxCell => (r === 0 ? `H${c + 1}` : `r${r}c${c + 1}`)),
    ),
  };
}

describe("parseWorkbook limits (PD-12)", () => {
  it("a zip whose sheet declares 1 GiB is refused before inflating: too_large, child gone", async () => {
    const bomb = await zipBombBytes(1024 * 1024 * 1024, { lieAboutSize: false });
    expect(bomb.length).toBeLessThan(2 * 1024 * 1024);
    const pids: number[] = [];
    const started = Date.now();
    expect(await parseWorkbook(bomb, { onSpawn: (pid) => pids.push(pid) })).toEqual({
      ok: false,
      code: "too_large",
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(pids).toHaveLength(1);
    expect(alive(pids[0] as number)).toBe(false);
    expect(hrParsesInFlight()).toBe(0);
  }, 30_000);

  it("a zip whose headers lie (1 KiB declared, 1 GiB inflated) is stopped by the memory bounds, this process stays small", async () => {
    const bomb = await zipBombBytes(1024 * 1024 * 1024, { lieAboutSize: true });
    const pids: number[] = [];
    const started = Date.now();
    const { value, growthMb } = await withRss(() =>
      parseWorkbook(bomb, { onSpawn: (pid) => pids.push(pid) }),
    );
    // Whichever bound trips first stops it: the RSS watchdog or V8's heap limit (too_large) or, on a loaded CI host,
    // the 10 s deadline (timeout), as for the PDF extractor's bomb.
    expect([
      { ok: false, code: "too_large" },
      { ok: false, code: "timeout" },
    ]).toContainEqual(value);
    expect(Date.now() - started).toBeLessThan(HR_PARSE_CAPS.ms + 2_000);
    expect(growthMb).toBeLessThan(128);
    expect(alive(pids[0] as number)).toBe(false);
    expect(hrParsesInFlight()).toBe(0);
  }, 30_000);

  it("refuses more rows, columns or sheets than the import takes", async () => {
    expect(HR_IMPORT_LIMITS).toMatchObject({ rowsPerSheet: 5000, columns: 50, sheets: 10 });
    const rows = await workbookBytes({ sheets: [grid("Monthly", 1 + 5001, 2)] });
    expect(await parseWorkbook(rows)).toEqual({ ok: false, code: "too_many_rows" });
    const columns = await workbookBytes({ sheets: [grid("People", 3, 51)] });
    expect(await parseWorkbook(columns)).toEqual({ ok: false, code: "too_many_columns" });
    const sheets = await workbookBytes({
      sheets: Array.from({ length: 11 }, (_, i) => grid(`S${i + 1}`, 2, 2)),
    });
    expect(await parseWorkbook(sheets)).toEqual({ ok: false, code: "too_many_sheets" });
    expect(hrParsesInFlight()).toBe(0);
  }, 30_000);

  it("takes exactly the limits: 5,000 rows under a header, 50 columns, 10 sheets", async () => {
    const out = await parseWorkbook(
      await workbookBytes({
        sheets: [
          grid("Monthly", 1 + 5000, 2),
          grid("People", 3, 50),
          ...Array.from({ length: 8 }, (_, i) => grid(`S${i}`, 2, 2)),
        ],
      }),
    );
    if (!out.ok) throw new Error(`expected a workbook, got ${out.code}`);
    expect(out.workbook.sheets).toHaveLength(10);
    expect(out.workbook.sheets[0]?.rows).toHaveLength(5000);
    expect(out.workbook.sheets[1]?.headers).toHaveLength(50);
  }, 30_000);

  it("refuses a cell over 500 characters and more cells than the import takes overall: too_large", async () => {
    const long = await workbookBytes({ sheets: [{ name: "People", rows: [["Name"], ["x".repeat(501)]] }] });
    expect(await parseWorkbook(long)).toEqual({ ok: false, code: "too_large" });
    // 50 columns × 2,001 rows = 100,050 cells, each sheet under its own row and column limits.
    const cells = await workbookBytes({ sheets: [grid("Monthly", 2001, 50)] });
    expect(await parseWorkbook(cells)).toEqual({ ok: false, code: "too_large" });
  }, 30_000);

  it("refuses a file over 5 MiB without starting a reader", async () => {
    const pids: number[] = [];
    const big = new Uint8Array(HR_IMPORT_LIMITS.maxBytes + 1);
    expect(await parseWorkbook(big, { onSpawn: (pid) => pids.push(pid) })).toEqual({
      ok: false,
      code: "too_large",
    });
    expect(pids).toEqual([]);
  });

  it("an answer bigger than the answer channel takes is too_large, said by the reader itself", async () => {
    const bytes = await workbookBytes({ sheets: [grid("People", 3, 3)] });
    expect(await parseWorkbook(bytes, { caps: { answerBytes: 64 } })).toEqual({
      ok: false,
      code: "too_large",
    });
  });
});

describe("parseWorkbook on files that are not workbooks", () => {
  const random = new Uint8Array(4096).map((_, i) => (i * 131 + 7) & 0xff);

  it.each([
    ["a PDF", makePdf(["Not a workbook"])],
    ["random bytes", random],
    ["an empty file", new Uint8Array(0)],
    ["a zip that is not OOXML", zipBytes([{ name: "notes.txt", data: "fictional notes" }])],
    [
      "a zip with OOXML content types but no workbook",
      zipBytes([
        { name: "[Content_Types].xml", data: "<Types/>" },
        { name: "word/document.xml", data: "<w/>" },
      ]),
    ],
    ["a password-protected workbook (CFB container)", ENCRYPTED_WORKBOOK],
  ])("%s → not_xlsx", async (_label, bytes) => {
    expect(await parseWorkbook(bytes)).toEqual({ ok: false, code: "not_xlsx" });
    expect(hrParsesInFlight()).toBe(0);
  });
});

/**
 * Hostile readers (the bounds hold whatever the child does), written to a temporary directory so no fixture is
 * committed. Each ignores its arguments.
 */
describe("parseWorkbook under hostile readers", () => {
  const workers: Record<string, URL> = {};
  const scripts: Record<string, string> = {
    sleep: "for await (const _ of process.stdin) {}\nsetInterval(() => undefined, 1000);\n",
    spin: "for await (const _ of process.stdin) {}\nfor (;;) {}\n",
    forged: `for await (const _ of process.stdin) {}
process.stdout.write(JSON.stringify({ ok: true, workbook: { sheets: [{ name: "x", headers: [1], rows: [] }] } }), () => process.exit(0));\n`,
    extra: `for await (const _ of process.stdin) {}
process.stdout.write(JSON.stringify({ ok: false, error: "not_xlsx", text: "a cell" }), () => process.exit(0));\n`,
    overLimit: `for await (const _ of process.stdin) {}
const sheets = Array.from({ length: 11 }, (_, i) => ({ name: "s" + i, headers: [], rows: [] }));
process.stdout.write(JSON.stringify({ ok: true, workbook: { sheets } }), () => process.exit(0));\n`,
    flood: `for await (const _ of process.stdin) {}
process.stdout.write(JSON.stringify({ ok: false, error: "x".repeat(64 * 1024 * 1024) }), () => process.exit(0));\n`,
    heap: `const kept = [];
for (;;) kept.push(Array.from({ length: 10_000 }, (_, i) => ({ i, s: "chunk-" + kept.length + "-" + i })));\n`,
    rss: "const kept = [];\nfor (;;) kept.push(new Uint8Array(16 * 1024 * 1024).fill(1));\n",
    probe: `import { readFileSync, writeFileSync } from "node:fs";
let input = 0;
for await (const chunk of process.stdin) input += chunk.length;
const tries = (fn) => { try { fn(); return true; } catch { return false; } };
const facts = {
  input,
  env: Object.keys(process.env).filter((k) => k !== "__CF_USER_TEXT_ENCODING"),
  execArgv: process.execArgv.filter((a) => !a.startsWith("--allow-fs-read=")),
  readEtc: tries(() => readFileSync("/etc/hosts")),
  write: tries(() => writeFileSync("probe.txt", "x")),
  codeGeneration: tries(() => new Function("return 1")()),
};
process.stdout.write(JSON.stringify({ ok: true, workbook: { sheets: [{ name: JSON.stringify(facts), headers: [], rows: [] }] } }), () => process.exit(0));\n`,
  };

  beforeAll(() => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "ocw-xlsx-test-"));
    for (const [name, source] of Object.entries(scripts)) {
      const file = join(dir, `${name}.mjs`);
      writeFileSync(file, source);
      workers[name] = pathToFileURL(file);
    }
  });

  const enc = (s: string) => new TextEncoder().encode(s);

  it("kills a reader that never answers at the deadline: timeout, child gone", async () => {
    const pids: number[] = [];
    const started = Date.now();
    const out = await parseWorkbook(enc("x"), {
      workerUrl: workers.spin,
      caps: { ms: 300 },
      onSpawn: (pid) => pids.push(pid),
    });
    expect(out).toEqual({ ok: false, code: "timeout" });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(alive(pids[0] as number)).toBe(false);
    expect(hrParsesInFlight()).toBe(0);
  });

  it("answers busy at once while two parses run, and reads again once they end", async () => {
    expect(HR_PARSE_CAPS.concurrency).toBe(2);
    const third = await workbookBytes({ sheets: [grid("People", 2, 2)] });
    const opts = { workerUrl: workers.sleep, caps: { ms: 1_000 } };
    const first = parseWorkbook(enc("x"), opts);
    const second = parseWorkbook(enc("x"), opts);
    try {
      expect(hrParsesInFlight()).toBe(2);
      const started = Date.now();
      expect(await parseWorkbook(third)).toEqual({ ok: false, code: "busy" });
      expect(Date.now() - started).toBeLessThan(50);
    } finally {
      // Both slots are given back before the next test, whatever failed above.
      expect(await first).toEqual({ ok: false, code: "timeout" });
      expect(await second).toEqual({ ok: false, code: "timeout" });
    }
    expect(hrParsesInFlight()).toBe(0);
    expect(await parseWorkbook(third)).toMatchObject({ ok: true });
  });

  it.each(["forged", "extra", "overLimit"])("a %s answer is failed (strict schema)", async (name) => {
    expect(await parseWorkbook(enc("x"), { workerUrl: workers[name] })).toEqual({
      ok: false,
      code: "failed",
    });
    expect(hrParsesInFlight()).toBe(0);
  });

  it("an answer past the cap is cut off: failed, child gone, this process stays small", async () => {
    const pids: number[] = [];
    const { value, growthMb } = await withRss(() =>
      parseWorkbook(enc("x"), { workerUrl: workers.flood, onSpawn: (pid) => pids.push(pid) }),
    );
    expect(value).toEqual({ ok: false, code: "failed" });
    expect(growthMb).toBeLessThan(48);
    expect(alive(pids[0] as number)).toBe(false);
  }, 30_000);

  it("a reader that exhausts its heap is too_large", async () => {
    expect(await parseWorkbook(enc("x"), { workerUrl: workers.heap, caps: { heapMb: 16 } })).toEqual({
      ok: false,
      code: "too_large",
    });
    expect(hrParsesInFlight()).toBe(0);
  }, 30_000);

  it("a reader that allocates outside its heap is killed by the RSS watchdog: too_large, child gone", async () => {
    const pids: number[] = [];
    const { value, growthMb } = await withRss(() =>
      parseWorkbook(enc("x"), { workerUrl: workers.rss, onSpawn: (pid) => pids.push(pid) }),
    );
    expect(value).toEqual({ ok: false, code: "too_large" });
    expect(growthMb).toBeLessThan(128);
    expect(alive(pids[0] as number)).toBe(false);
  }, 30_000);

  it("the reader has no environment, no inherited flags, no writes, no other reads, no code generation", async () => {
    const before = process.env.OCW_PROBE_SECRET;
    process.env.OCW_PROBE_SECRET = "must-not-reach-the-reader";
    try {
      const out = await parseWorkbook(enc("12345"), { workerUrl: workers.probe });
      if (!out.ok) throw new Error(`expected the probe's answer, got ${out.code}`);
      const facts = JSON.parse(out.workbook.sheets[0]?.name ?? "{}");
      expect(facts).toMatchObject({ input: 5, env: [], readEtc: false, write: false, codeGeneration: false });
      expect(facts.execArgv).toEqual(
        expect.arrayContaining(["--permission", "--disallow-code-generation-from-strings"]),
      );
      expect(facts.execArgv.join(" ")).not.toMatch(/tsx|telemetry|--import|--require|--inspect/u);
    } finally {
      if (before === undefined) delete process.env.OCW_PROBE_SECRET;
      else process.env.OCW_PROBE_SECRET = before;
    }
  });
});
