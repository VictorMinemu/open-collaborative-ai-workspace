// 07.21 (D-25, PD-01, PD-12, ASVS V12): the HR Excel import's reader. It runs as its own Node process, never in the
// API process: `import-parse.ts` spawns `node` on this file with a bounded heap, the permission model (read access to
// this file and exceljs's packages only; no child processes, no workers, no addons, no writes), no code generation
// from strings, an empty environment and a fresh temporary working directory, and watches its resident memory. Plain
// JavaScript on purpose: the API's `--import tsx` preload is never inherited.
//
// argv: <exceljs entry URL> <limits JSON: maxBytes, sheets, rows, columns, cellChars, cells, inflatedBytes, answerBytes>
// stdin: the workbook bytes, at most limits.maxBytes. They are never written anywhere (in-memory `xlsx.load` only).
// stdout carries exactly one JSON answer and nothing else (no IPC channel; the parent reads at most limits.answerBytes):
//   { ok: true, workbook: { sheets: [{ name, headers, rows }] } }   every cell a string
//   { ok: false, error: "too_large" | "too_many_rows" | "too_many_columns" | "too_many_sheets" | "not_xlsx" | "failed" }
// Before exceljs sees the bytes, the zip's central directory is checked (an OOXML workbook, no encrypted entry, the
// entries' declared sizes within limits.inflatedBytes); while walking the sheets every limit stops the walk at the
// first breach. The parent enforces heap, memory, time and answer size on its own, so a bug here removes no bound.
// No message, warning or cell text ever leaves this process except the answer: the console is silenced and the
// parent drops stderr. No formula is ever evaluated: a formula cell gives its cached result only.
for (const method of ["log", "info", "warn", "error", "debug", "trace", "dir"])
  console[method] = () => undefined;

const [excelUrl, limitsArg] = process.argv.slice(2);
const limits = JSON.parse(limitsArg);

process.stdout.on("error", () => process.exit(0));

function answer(message) {
  let json = JSON.stringify(message);
  if (Buffer.byteLength(json) > limits.answerBytes) json = JSON.stringify({ ok: false, error: "too_large" });
  process.stdout.write(json, () => process.exit(0));
}

/** A limit breached: the walk stops and the answer is this code. */
class Refused extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/** The workbook from stdin into one fresh buffer, refused past maxBytes (the parent already checked the size). */
async function input() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > limits.maxBytes) throw new Refused("too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

const CFB = 0xd0cf11e0; // an OLE container: a password-protected workbook or a legacy .xls
const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const MAX_ENTRIES = 10_000;

/**
 * The zip's central directory, read before anything is inflated: an OOXML workbook (`[Content_Types].xml` and
 * `xl/workbook.xml`), no encrypted entry, no zip64, and the entries' declared uncompressed sizes within
 * `limits.inflatedBytes` (a header that lies is still stopped by the parent's heap and memory bounds).
 */
function checkZip(data) {
  if (data.length >= 4 && data.readUInt32BE(0) === CFB) throw new Refused("not_xlsx");
  if (data.length < 22 || data.readUInt32LE(0) !== LOCAL) throw new Refused("not_xlsx");
  let end = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 0xffff); i--) {
    if (data.readUInt32LE(i) === END) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Refused("not_xlsx");
  const count = data.readUInt16LE(end + 10);
  const offset = data.readUInt32LE(end + 16);
  if (count === 0xffff || offset === 0xffffffff) throw new Refused("not_xlsx");
  if (count > MAX_ENTRIES) throw new Refused("too_large");
  let at = offset;
  let declared = 0;
  let contentTypes = false;
  let workbook = false;
  for (let n = 0; n < count; n++) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== CENTRAL) throw new Refused("not_xlsx");
    const flags = data.readUInt16LE(at + 8);
    const size = data.readUInt32LE(at + 24);
    const nameLength = data.readUInt16LE(at + 28);
    const next = at + 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
    if (next > data.length) throw new Refused("not_xlsx");
    if (flags & 1) throw new Refused("not_xlsx");
    if (size === 0xffffffff) throw new Refused("too_large");
    declared += size;
    if (declared > limits.inflatedBytes) throw new Refused("too_large");
    const name = data.toString("utf8", at + 46, at + 46 + nameLength).replace(/^\//u, "");
    if (name === "[Content_Types].xml") contentTypes = true;
    if (name === "xl/workbook.xml") workbook = true;
    at = next;
  }
  if (!contentTypes || !workbook) throw new Refused("not_xlsx");
}

function isoDate(d) {
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getUTCFullYear();
  if (y < 0 || y > 9999) return "";
  return `${String(y).padStart(4, "0")}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** A cell's stored double in shortest round-trip form (`1180.5`, `0.3`, `1e+21`): never formatted, never rounded. */
function numberText(n) {
  if (!Number.isFinite(n)) return "";
  return Object.is(n, -0) ? "0" : String(n);
}

function richText(value) {
  if (!value || typeof value !== "object" || !Array.isArray(value.richText)) return "";
  return value.richText.map((run) => (typeof run?.text === "string" ? run.text : "")).join("");
}

/** A formula's cached result (never the formula, never evaluated); none, or an error, is "". */
function resultText(result) {
  if (typeof result === "string") return result;
  if (typeof result === "number") return numberText(result);
  if (typeof result === "boolean") return result ? "TRUE" : "FALSE";
  if (result instanceof Date) return isoDate(result);
  return "";
}

let ValueType;

/**
 * The text a person sees, chosen by exceljs's value type explicitly (never `String(value)` on an object): dates from
 * UTC parts (exceljs applies the workbook's 1900 or 1904 date system when it loads), booleans `TRUE` / `FALSE`, rich
 * text and hyperlinks as their text, a formula as its cached result. Empty cells, error cells and the other cells of a
 * merged range (whose value exceljs reports as the top-left one's) are "".
 */
function text(cell) {
  const value = cell.value;
  switch (cell.type) {
    case ValueType.Number:
      return typeof value === "number" ? numberText(value) : "";
    case ValueType.String:
    case ValueType.SharedString:
      return typeof value === "string" ? value : richText(value);
    case ValueType.Date:
      return value instanceof Date ? isoDate(value) : "";
    case ValueType.Boolean:
      return value === true ? "TRUE" : value === false ? "FALSE" : "";
    case ValueType.RichText:
      return richText(value);
    case ValueType.Hyperlink:
      return typeof value?.text === "string" ? value.text : richText(value?.text);
    case ValueType.Formula:
      return resultText(value?.result);
    default:
      return "";
  }
}

/**
 * One sheet as strings: from the first row with any text (the header row), trailing empty rows and columns dropped,
 * every row as wide as the widest. Stops at the first breach of a limit; `budget.cells` counts across sheets.
 */
function readSheet(ws, budget) {
  const grid = new Map();
  let width = 0;
  let first = 0;
  let last = 0;
  for (let r = 1; r <= ws.rowCount; r++) {
    const row = ws.findRow(r);
    if (!row) continue;
    const cells = [];
    for (let c = 1; c <= row.cellCount; c++) {
      const cell = row.findCell(c);
      if (!cell) continue;
      const t = text(cell);
      if (t === "") continue;
      if (t.length > limits.cellChars) throw new Refused("too_large");
      if (c > limits.columns) throw new Refused("too_many_columns");
      cells[c - 1] = t;
      if (c > width) width = c;
    }
    if (cells.length === 0) continue;
    if (first === 0) first = r;
    else if (r - first > limits.rows) throw new Refused("too_many_rows");
    grid.set(r, cells);
    last = r;
  }
  if (first === 0) return { name: ws.name, headers: [], rows: [] };
  budget.cells += width * (last - first + 1);
  if (budget.cells > limits.cells) throw new Refused("too_large");
  const line = (r) => {
    const cells = grid.get(r);
    return Array.from({ length: width }, (_, c) => cells?.[c] ?? "");
  };
  const rows = [];
  for (let r = first + 1; r <= last; r++) rows.push(line(r));
  return { name: ws.name, headers: line(first).map((h) => h.trim()), rows };
}

function refusal(err, fallback) {
  if (err instanceof Refused) return err.code;
  // An allocation the engine could not make (an array or string past its maximum): the workbook is too large.
  if (err && typeof err === "object" && err.name === "RangeError") return "too_large";
  return fallback;
}

let wb;
try {
  const data = await input();
  checkZip(data);
  const ExcelJS = (await import(excelUrl)).default;
  ValueType = ExcelJS.ValueType;
  wb = new ExcelJS.Workbook();
  await wb.xlsx.load(data);
} catch (err) {
  wb = undefined;
  answer({ ok: false, error: refusal(err, "not_xlsx") });
}
if (wb) {
  try {
    if (wb.worksheets.length > limits.sheets) throw new Refused("too_many_sheets");
    const budget = { cells: 0 };
    const sheets = wb.worksheets.map((ws) => readSheet(ws, budget));
    answer({ ok: true, workbook: { sheets } });
  } catch (err) {
    answer({ ok: false, error: refusal(err, "failed") });
  }
}
