import { describe, expect, it } from "vitest";
import { parseDelimited, sniffDelimiter } from "./delimited";
import { TableDocument } from "./file-table";

describe("a bounded delimited file", () => {
  it("sniffs outside quotes and reads BOM, escaped quotes, CRLF, CR, trailing empty values", () => {
    expect(
      parseDelimited('\uFEFF"first, name";price;note\r\n"Anne ""Sal""";3,14;"two\r\nlines"\r;;\n'),
    ).toMatchObject({
      delimiter: ";",
      rows: [
        ["first, name", "price", "note"],
        ['Anne "Sal"', "3,14", "two\r\nlines"],
        ["", "", ""],
      ],
    });
    expect(sniffDelimiter("a\tb\t1\n")).toBe("\t");
    expect(parseDelimited("a,b\tc", { delimiter: "\t" }).rows).toEqual([["a,b", "c"]]);
    expect(parseDelimited("")).toMatchObject({ rows: [] });
  });
  it("locates unfinished quotes without discarding previous rows", () => {
    expect(parseDelimited('a,b\n1,"hello\nworld')).toMatchObject({ rows: [["a", "b"]], error: { line: 2 } });
  });
  it("caps rows, columns and UTF-8 cell bytes", () => {
    const a = parseDelimited("a\n".repeat(50001));
    expect(a.rows.length).toBe(50000);
    expect(a.truncated.rows).toBe(true);
    const b = parseDelimited("x,".repeat(201));
    expect(b.rows[0]).toHaveLength(200);
    expect(b.truncated.columns).toBe(true);
    const c = parseDelimited("😀".repeat(9000) + ",ok");
    expect(c.rows[0]).toEqual(["😀".repeat(8192), "ok"]);
    expect(c.truncated.cells).toBe(1);
  });
  it("refuses 51 sheets and unbounded rows", () => {
    const sheet = { name: "Jan", hidden: true, rows: [["name", "value"]], columns: 2, truncated: false };
    expect(TableDocument.safeParse({ sheets: [sheet], bookTruncated: false }).success).toBe(true);
    expect(TableDocument.safeParse({ sheets: Array(51).fill(sheet), bookTruncated: false }).success).toBe(
      false,
    );
    expect(
      TableDocument.safeParse({ sheets: [{ ...sheet, rows: [Array(201).fill("")] }], bookTruncated: false })
        .success,
    ).toBe(false);
  });
});
