// Runs only in the bounded reader child. No workbook features, formulas or links are executed.
import { answer, checkZip, excelUrl, input, limits, refusal } from "../../lib/workbook-guard.mjs";

const ignoreNodes = [
  "hyperlinks",
  "dataValidations",
  "conditionalFormatting",
  "drawing",
  "picture",
  "extLst",
  "pageSetup",
  "headerFooter",
  "printOptions",
  "rowBreaks",
  "pageMargins",
  "sheetProtection",
  "tableParts",
  "autoFilter",
];

function display(value) {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (value instanceof Date)
    return Number.isFinite(value.getTime()) ? value.toISOString().replace(/T00:00:00\.000Z$/u, "") : "";
  if (typeof value.error === "string") return value.error;
  if (Array.isArray(value.richText))
    return value.richText.map((run) => (typeof run?.text === "string" ? run.text : "")).join("");
  if (typeof value.text === "string") return value.text;
  return "";
}

function readSheet(sheet, budget) {
  const rows = [];
  const columns = Math.min(limits.columns, sheet.columnCount);
  const end = Math.min(sheet.rowCount, limits.rows);
  let truncated = sheet.rowCount > end || sheet.columnCount > columns;
  for (let index = 1; index <= end; index++) {
    if (budget.cells + columns > limits.cells) {
      truncated = budget.full = true;
      break;
    }
    const row = sheet.findRow(index);
    const values = [];
    for (let column = 1; column <= columns; column++) {
      const cell = row?.findCell(column);
      let text =
        cell?.isMerged && cell.master !== cell ? "" : display(cell?.formula ? cell.result : cell?.value);
      if (Buffer.byteLength(text) > limits.cellBytes) {
        const data = Buffer.from(text);
        let cut = limits.cellBytes;
        while (cut > 0 && (data[cut] & 0xc0) === 0x80) cut--;
        text = data.toString("utf8", 0, cut);
        truncated = true;
      }
      values.push(text);
    }
    budget.bytes += Buffer.byteLength(JSON.stringify(values)) + 1;
    if (budget.bytes > limits.answerBytes - 65536) {
      truncated = budget.full = true;
      break;
    }
    rows.push(values);
    budget.cells += columns;
  }
  return {
    name: sheet.name,
    hidden: sheet.state === "hidden" || sheet.state === "veryHidden",
    columns,
    rows,
    truncated,
  };
}

async function run() {
  const bytes = await input();
  checkZip(bytes);
  const ExcelJS = (await import(excelUrl)).default;
  const book = new ExcelJS.Workbook();
  // exceljs maxRows/maxCols refuse the entire book. Bound the walk instead and show the truncated prefix.
  await book.xlsx.load(bytes, { ignoreNodes });
  if (!book.worksheets.length) return answer({ ok: false, error: "not_xlsx" });
  const budget = { cells: 0, bytes: 0, full: false };
  const sheets = [];
  for (const sheet of book.worksheets.slice(0, limits.sheets)) {
    sheets.push(readSheet(sheet, budget));
    if (budget.full) break;
  }
  answer({
    ok: true,
    document: {
      sheets,
      bookTruncated: budget.full || sheets.length < book.worksheets.length,
      ...(limits.macro ? { macro: true } : {}),
    },
  });
}

run().catch((err) => answer({ ok: false, error: refusal(err, "not_xlsx") }));
