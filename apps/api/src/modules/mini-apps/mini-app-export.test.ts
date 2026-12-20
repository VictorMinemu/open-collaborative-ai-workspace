import { type MiniAppField, type MiniAppValues, miniAppLimits } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { serializeMiniAppCsv } from "./export";

const name: MiniAppField = {
  id: "name",
  label: '＋Quoted, "名前"',
  type: "text",
  required: false,
  writable: true,
  maxLength: 32 * 1024,
};
const number: MiniAppField = {
  id: "score",
  label: "Score",
  type: "number",
  required: false,
  writable: true,
  min: -100,
  max: 100,
  precision: 2,
};

// Independent parser for this CSV dialect. Each cell must be quoted and the last
// record must also end in CRLF. Embedded newlines are data while inside a cell.
function read(text: string) {
  const result: string[][] = [];
  const cell = /"((?:[^"]|"")*)"(\r\n|,)/uy;
  let row: string[] = [];
  while (cell.lastIndex < text.length) {
    const match = cell.exec(text);
    if (!match) throw new Error("Malformed CSV");
    row.push(match[1]!.replaceAll('""', '"'));
    if (match[2] === "\r\n") {
      result.push(row);
      row = [];
    }
  }
  expect(row).toEqual([]);
  return result;
}

describe("member CSV", () => {
  it("round-trips every approved header, line break, quote and missing value in order", () => {
    const values = 'A, “山”\r\none\rtwo\n"three"';
    const rows = read(
      serializeMiniAppCsv([name, number], [{ name: values, score: -12.5 }, { name: "-12.5" }, {}]),
    );
    expect(rows).toEqual([
      ['Text: ＋Quoted, "名前"', "Score"],
      [values, "-12.5"],
      ["Text: -12.5", ""],
      ["", ""],
    ]);
  });
  it("prefixes risky text without changing its contents or turning typed numbers into text", () => {
    const strings = [
      "=1+2",
      "+4",
      "-4",
      "@a",
      " \t=2",
      "\nabc",
      "\r2",
      "\tabc",
      "＠a",
      "＋2",
      "－2",
      "＝2",
      "\u00a0-2",
      "\u200b-2",
      "\ufeff+2",
      "\u22122",
    ];
    const rows = read(
      serializeMiniAppCsv(
        [name],
        strings.map((name) => ({ name })),
      ),
    ).slice(1);
    expect(rows).toEqual(strings.map((value) => ["Text: " + value]));
  });
  it("rejects ambiguous encodings, incorrect types, invalid selection and either limit", () => {
    const write = (rows: MiniAppValues[]) => serializeMiniAppCsv([name, number], rows);
    for (const value of ["\ud800", "x\0y", "x\u0003", "x\u202e"])
      expect(() => write([{ name: value }])).toThrow();
    expect(() => write([{ score: "-5" }])).toThrow();
    expect(() => write([{ score: NaN }])).toThrow();
    expect(() => serializeMiniAppCsv([], [])).toThrow();
    expect(() => serializeMiniAppCsv([name, name], [])).toThrow();
    expect(() => write(Array.from({ length: miniAppLimits.exportRows + 1 }, () => ({})))).toThrow();
    expect(() => write(Array.from({ length: 300 }, () => ({ name: "é".repeat(16300) })))).toThrow();
  });
});
