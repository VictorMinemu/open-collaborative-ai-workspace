// 07.21 (D-25, PD-01, PD-12, ASVS V12): the HR Excel import's reader. It runs as its own Node process, never in the
// API process: `import-parse.ts` spawns `node` on this file with a bounded heap, the permission model (read access to
// this file and exceljs's packages only; no child processes, no workers, no addons, no writes), no code generation
// from strings, an empty environment and a fresh temporary working directory, and watches its resident memory. Plain
// JavaScript on purpose: the API's `--import tsx` preload is never inherited.
//
// argv: <exceljs entry URL> <limits JSON>
// stdin: the workbook bytes, at most limits.maxBytes. They are never written anywhere (in-memory `xlsx.load` only).
// stdout carries exactly one JSON answer and nothing else (no IPC channel; the parent reads at most limits.answerBytes):
//   { ok: true, workbook: { sheets: [{ name, headers, rows }] } }   every cell a string
//   { ok: false, error: "too_large" | "too_many_rows" | "too_many_columns" | "too_many_sheets" | "not_xlsx" | "failed" }
// No message, warning or cell text ever leaves this process except the answer: the console is silenced and the
// parent drops stderr. No formula is ever evaluated: a formula cell gives its cached result only.
for (const method of ["log", "info", "warn", "error", "debug", "trace", "dir"])
  console[method] = () => undefined;

const [excelUrl, limitsArg] = process.argv.slice(2);
const limits = JSON.parse(limitsArg);

process.stdout.on("error", () => process.exit(0));

function answer(message) {
  process.stdout.write(JSON.stringify(message), () => process.exit(0));
}

/** The workbook from stdin into one fresh buffer, refused past maxBytes (the parent already checked the size). */
async function input() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > limits.maxBytes)
      throw Object.assign(new Error("input over the cap"), { name: "InputTooLarge" });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

function isoDate(d) {
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getUTCFullYear();
  if (y < 0 || y > 9999) return "";
  return `${String(y).padStart(4, "0")}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function text(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (value instanceof Date) return isoDate(value);
  return "";
}

/** One sheet as strings: from the first row with any text, trailing empty rows and columns dropped. */
function readSheet(ws) {
  const grid = [];
  let width = 0;
  let first = 0;
  let last = 0;
  for (let r = 1; r <= ws.rowCount; r++) {
    const row = ws.findRow(r);
    if (!row) continue;
    const cells = [];
    for (let c = 1; c <= row.cellCount; c++) {
      const t = text(row.findCell(c)?.value);
      if (t !== "") {
        cells[c - 1] = t;
        if (c > width) width = c;
      }
    }
    if (cells.length > 0) {
      grid[r] = cells;
      if (first === 0) first = r;
      last = r;
    }
  }
  const line = (r) => Array.from({ length: width }, (_, c) => grid[r]?.[c] ?? "");
  if (first === 0) return { name: ws.name, headers: [], rows: [] };
  const rows = [];
  for (let r = first + 1; r <= last; r++) rows.push(line(r));
  return { name: ws.name, headers: line(first).map((h) => h.trim()), rows };
}

let data;
try {
  data = await input();
} catch {
  answer({ ok: false, error: "too_large" });
}
if (data) {
  let wb;
  try {
    const ExcelJS = (await import(excelUrl)).default;
    wb = new ExcelJS.Workbook();
    await wb.xlsx.load(data);
  } catch {
    answer({ ok: false, error: "not_xlsx" });
    wb = undefined;
  }
  if (wb) {
    try {
      answer({ ok: true, workbook: { sheets: wb.worksheets.map(readSheet) } });
    } catch {
      answer({ ok: false, error: "failed" });
    }
  }
}
