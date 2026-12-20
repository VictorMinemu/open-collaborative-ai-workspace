import { describe, expect, it } from "vitest";
import { ENCRYPTED_WORKBOOK, workbookBytes, zipBombBytes } from "../../testing-xlsx";
import { parseWorkbook, TABLE_PARSE_CAPS } from "./table-parse";

describe("the bounded Files workbook reader", () => {
  it("shows cached values, dates and hidden sheets, keeping neither formulas nor URLs", async () => {
    const bytes = await workbookBytes({
      sheets: [
        {
          name: "Invoices",
          rows: [
            ["Date", "Total", "Paid"],
            [new Date("2023-04-30T00:00:00Z"), { formula: "SUM(1,2)", result: 3 }, true],
          ],
        },
        {
          name: "Notes",
          state: "hidden",
          rows: [
            [
              { richText: ["a", "b"] },
              { text: "link", hyperlink: "https://example.org/secret" },
              { error: "#REF!" },
            ],
          ],
        },
        { name: "Secret", state: "veryHidden", rows: [[false, 4.25, { formula: "SHEET()" }]] },
        { name: "Events", rows: [[new Date("2024-04-05T01:02:03Z")]] },
      ],
    });
    const result = await parseWorkbook(bytes, { ext: "xlsm" });
    expect(result).toMatchObject({
      ok: true,
      document: {
        macro: true,
        bookTruncated: false,
        sheets: [
          {
            name: "Invoices",
            hidden: false,
            columns: 3,
            rows: [
              ["Date", "Total", "Paid"],
              ["2023-04-30", "3", "TRUE"],
            ],
          },
          { name: "Notes", hidden: true, rows: [["ab", "link", "#REF!"]] },
          { name: "Secret", hidden: true, rows: [["FALSE", "4.25", ""]] },
          { name: "Events", rows: [["2024-04-05T01:02:03.000Z"]] },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/SUM|SHEET|https/);
  });
  it("truncates dimensions and oversized UTF-8 cells without refusing the whole file", async () => {
    const bytes = await workbookBytes({
      sheets: [{ name: "Wide", rows: [["é".repeat(20_000), ...Array.from({ length: 205 }, (_, i) => i)]] }],
    });
    const result = await parseWorkbook(bytes, { ext: "xlsx" });
    expect(result).toMatchObject({ ok: true, document: { sheets: [{ columns: 200, truncated: true }] } });
    if (result.ok) expect(Buffer.byteLength(result.document.sheets[0]?.rows[0]?.[0] ?? "")).toBe(32768);
  });
  it("reports a truncated book at the sheet boundary and refuses a ZIP64 marker", async () => {
    const bytes = await workbookBytes({
      sheets: Array.from({ length: 51 }, (_, n) => ({ name: "Sheet " + n, rows: [[n]] })),
    });
    const result = await parseWorkbook(bytes, { ext: "xlsx" });
    expect(result).toMatchObject({ ok: true, document: { bookTruncated: true } });
    if (result.ok) expect(result.document.sheets).toHaveLength(50);
    const zip64 = Buffer.from(bytes);
    const directory = zip64.lastIndexOf(Buffer.from("504b0506", "hex"));
    expect(directory).toBeGreaterThan(0);
    zip64.writeUInt32LE(0xffffffff, directory + 16);
    expect(await parseWorkbook(zip64, { ext: "xlsx" })).toEqual({ ok: false, code: "not_xlsx" });
  });
  it("refuses a protected workbook and a zip that expands past the budget", async () => {
    expect(await parseWorkbook(ENCRYPTED_WORKBOOK, { ext: "xlsx" })).toEqual({ ok: false, code: "not_xlsx" });
    const bomb = await zipBombBytes(TABLE_PARSE_CAPS.inflatedBytes + 1, { lieAboutSize: false });
    expect(await parseWorkbook(bomb, { ext: "xlsx" })).toEqual({ ok: false, code: "too_large" });
  });
});
