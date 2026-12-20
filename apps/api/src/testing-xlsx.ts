import { crc32, createDeflateRaw } from "node:zlib";
import ExcelJS from "exceljs";

/**
 * Workbook fixtures for the HR Excel import (07.21 D-25, PD-01, PD-12): generated in memory with exceljs (the only test
 * file allowed to import it, Semgrep `ocw.exceljs-confined`), so no test downloads or stores a binary file. Fictional
 * data only.
 *
 * - `workbookBytes(spec)`: an .xlsx built with exceljs and `writeBuffer` (dates, numbers, booleans, formulas with or
 *   without a cached result, rich text, hyperlinks, error cells, raw serials with a number format, merged ranges, a
 *   date1904 workbook).
 * - `zipBytes(entries)`: a plain zip archive built byte by byte (to make a zip that is not a workbook, or one whose
 *   central directory lies).
 * - `zipBombBytes(inflatedBytes, { lieAboutSize })`: a workbook-shaped zip whose one sheet entry inflates to
 *   `inflatedBytes` spaces (about 1 MB for 1 GiB); with `lieAboutSize` its headers declare 1 KiB.
 * - `ENCRYPTED_WORKBOOK`: the start of a password-protected workbook (an OLE/CFB container, not a zip).
 */

export type XlsxCell =
  | string
  | number
  | boolean
  | Date
  | null
  | { formula: string; result?: number | string | boolean | Date }
  | { richText: string[] }
  | { text: string; hyperlink: string }
  | { error: "#N/A" | "#REF!" | "#NAME?" | "#DIV/0!" | "#NULL!" | "#VALUE!" | "#NUM!" }
  /** A raw serial number shown through a number format (e.g. a date serial written by another program). */
  | { number: number; numFmt: string };

export interface XlsxSheet {
  state?: "visible" | "hidden" | "veryHidden";
  name: string;
  rows: readonly (readonly XlsxCell[])[];
  /** Ranges merged after the rows are written, e.g. `"A2:B2"`. */
  merges?: readonly string[];
}

export interface XlsxSpec {
  sheets: readonly XlsxSheet[];
  /** The workbook uses the 1904 date system (old Mac Excel files). */
  date1904?: boolean;
}

function apply(cell: ExcelJS.Cell, spec: XlsxCell): void {
  if (spec === null) return;
  if (typeof spec !== "object" || spec instanceof Date) {
    cell.value = spec;
    return;
  }
  if ("number" in spec) {
    cell.value = spec.number;
    cell.numFmt = spec.numFmt;
    return;
  }
  if ("richText" in spec) {
    cell.value = { richText: spec.richText.map((text, i) => ({ text, font: { bold: i % 2 === 1 } })) };
    return;
  }
  if ("formula" in spec) {
    cell.value = (
      spec.result === undefined ? { formula: spec.formula } : { formula: spec.formula, result: spec.result }
    ) as ExcelJS.CellFormulaValue;
    if (spec.result instanceof Date) cell.numFmt = "yyyy-mm-dd";
    return;
  }
  if ("hyperlink" in spec) {
    cell.value = { text: spec.text, hyperlink: spec.hyperlink };
    return;
  }
  cell.value = { error: spec.error } as ExcelJS.CellErrorValue;
}

/** An .xlsx file (07.21 test fixtures) built in memory with exceljs: never a file on disk. */
export async function workbookBytes(spec: XlsxSpec): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  if (spec.date1904) wb.properties.date1904 = true;
  for (const sheet of spec.sheets) {
    const ws = wb.addWorksheet(sheet.name);
    if (sheet.state) ws.state = sheet.state;
    sheet.rows.forEach((row, r) => {
      row.forEach((value, c) => {
        apply(ws.getCell(r + 1, c + 1), value);
      });
    });
    for (const range of sheet.merges ?? []) ws.mergeCells(range);
  }
  return new Uint8Array(await wb.xlsx.writeBuffer());
}

export interface ZipEntry {
  name: string;
  data: Uint8Array | string;
}

interface Packed {
  name: Buffer;
  method: 0 | 8;
  crc: number;
  compressed: Uint8Array;
  declaredSize: number;
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}

/** Local headers, data, central directory and end record (no zip64, no data descriptors, DOS date 1980-01-01). */
function assembleZip(entries: readonly Packed[]): Uint8Array {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const common = [
      u16(20),
      u16(0),
      u16(e.method),
      u16(0),
      u16(0x21),
      u32(e.crc),
      u32(e.compressed.length),
      u32(e.declaredSize),
      u16(e.name.length),
      u16(0),
    ];
    const local = Buffer.concat([u32(0x04034b50), ...common, e.name]);
    central.push(
      Buffer.concat([
        u32(0x02014b50),
        u16(20),
        ...common,
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(offset),
        e.name,
      ]),
    );
    parts.push(local, Buffer.from(e.compressed));
    offset += local.length + e.compressed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(directory.length),
    u32(offset),
    u16(0),
  ]);
  return new Uint8Array(Buffer.concat([...parts, directory, end]));
}

/** A plain zip archive (stored entries, honest sizes). */
export function zipBytes(entries: readonly ZipEntry[]): Uint8Array {
  return assembleZip(
    entries.map((e) => {
      const data = typeof e.data === "string" ? Buffer.from(e.data, "utf8") : Buffer.from(e.data);
      return {
        name: Buffer.from(e.name, "utf8"),
        method: 0,
        crc: crc32(data),
        compressed: data,
        declaredSize: data.length,
      };
    }),
  );
}

const CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>';
const WORKBOOK =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="People" sheetId="1" r:id="rId1"/></sheets></workbook>';

/**
 * A workbook-shaped zip whose sheet entry is a raw deflate stream of `inflatedBytes` spaces, made in 1 MiB steps so
 * this process never holds the inflated data. `lieAboutSize` declares 1 KiB in both headers (only inflating shows the
 * truth); otherwise the headers are honest.
 */
export async function zipBombBytes(
  inflatedBytes: number,
  { lieAboutSize }: { lieAboutSize: boolean },
): Promise<Uint8Array> {
  const chunk = Buffer.alloc(1024 * 1024, 0x20);
  const deflate = createDeflateRaw({ level: 9 });
  const out: Buffer[] = [];
  deflate.on("data", (b: Buffer) => out.push(b));
  const done = new Promise<void>((resolve, reject) => {
    deflate.once("end", resolve);
    deflate.once("error", reject);
  });
  let crc = 0;
  for (let left = inflatedBytes; left > 0; left -= chunk.length) {
    const piece = left >= chunk.length ? chunk : chunk.subarray(0, left);
    crc = crc32(piece, crc);
    if (!deflate.write(piece)) await new Promise((resolve) => deflate.once("drain", resolve));
  }
  deflate.end();
  await done;
  const plain = (name: string, text: string): Packed => {
    const data = Buffer.from(text, "utf8");
    return {
      name: Buffer.from(name),
      method: 0,
      crc: crc32(data),
      compressed: data,
      declaredSize: data.length,
    };
  };
  return assembleZip([
    plain("[Content_Types].xml", CONTENT_TYPES),
    plain("xl/workbook.xml", WORKBOOK),
    {
      name: Buffer.from("xl/worksheets/sheet1.xml"),
      method: 8,
      crc: lieAboutSize ? 0 : crc,
      compressed: Buffer.concat(out),
      declaredSize: lieAboutSize ? 1024 : inflatedBytes,
    },
  ]);
}

/** The first bytes of a password-protected workbook: an OLE/CFB container (EncryptedPackage), not a zip. */
export const ENCRYPTED_WORKBOOK: Uint8Array = new Uint8Array([
  0xd0,
  0xcf,
  0x11,
  0xe0,
  0xa1,
  0xb1,
  0x1a,
  0xe1,
  ...Array.from({ length: 504 }, (_, i) => (i * 37) & 0xff),
]);

/** One cell read back by `readWorkbook`: its exceljs value type, value and number format (07.21-13, PD-13). */
export interface ReadCell {
  type: "null" | "number" | "string" | "date" | "formula" | "other";
  value: string | number | Date | null;
  numFmt: string | undefined;
}

export interface ReadSheet {
  name: string;
  /** Row by row, column by column (0-based), rectangular up to the sheet's last used row and column. */
  rows: ReadCell[][];
}

const READ_TYPES: Partial<Record<number, ReadCell["type"]>> = {
  [ExcelJS.ValueType.Null]: "null",
  [ExcelJS.ValueType.Number]: "number",
  [ExcelJS.ValueType.String]: "string",
  [ExcelJS.ValueType.SharedString]: "string",
  [ExcelJS.ValueType.Date]: "date",
  [ExcelJS.ValueType.Formula]: "formula",
};

/**
 * An exported workbook read back in memory (07.21-13 tests): every cell's exceljs type, so a test can prove a text
 * stayed a string and no cell is a formula. Never used on untrusted files (those go through `parseWorkbook`).
 */
export async function readWorkbook(bytes: Uint8Array): Promise<ReadSheet[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(bytes) as unknown as ExcelJS.Buffer);
  return wb.worksheets.map((ws) => {
    const rows: ReadCell[][] = [];
    for (let r = 1; r <= ws.rowCount; r++) {
      const row: ReadCell[] = [];
      for (let c = 1; c <= ws.columnCount; c++) {
        const cell = ws.getCell(r, c);
        const type = READ_TYPES[cell.type] ?? "other";
        const value =
          type === "formula" || type === "other" ? cell.text : (cell.value as string | number | Date | null);
        row.push({ type, value, numFmt: cell.numFmt || undefined });
      }
      rows.push(row);
    }
    return { name: ws.name, rows };
  });
}
