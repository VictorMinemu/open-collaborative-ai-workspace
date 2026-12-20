import { describe, expect, it } from "vitest";
import { formatJson, jsonPath, parseJsonFile } from "./json-model";

describe("Files JSON", () => {
  it("renders paths without evaluating keys", () => {
    expect(jsonPath("$.items", 3)).toBe("$.items[3]");
    expect(jsonPath("$.items[3]", "name")).toBe("$.items[3].name");
    expect(jsonPath("$", "first.name")).toBe('$["first.name"]');
  });
  it("limits JSONL to 1,000 records with individual parse errors", () => {
    const file = parseJsonFile(
      "batch.ndjson",
      ["[]", "bad", ...Array.from({ length: 1002 }, () => "true")].join("\n"),
    );
    expect(file.kind).toBe("lines");
    if (file.kind === "lines") {
      expect(file.capped).toBe(true);
      expect(file.lines).toHaveLength(1000);
      expect(file.lines[1]).toMatchObject({ valid: false, line: 2 });
    }
  });
  it("reports additional rows even if the next line is blank, and ignores a final newline", () => {
    const prefix = "[]\r\n".repeat(1000);
    expect(parseJsonFile("batch.jsonl", prefix)).toMatchObject({ kind: "lines", capped: false });
    const result = parseJsonFile("batch.jsonl", prefix + "\r\n" + "42\r\n");
    expect(result).toMatchObject({ kind: "lines", capped: true });
    if (result.kind === "lines") expect(result.lines).toHaveLength(1000);
  });
  it("keeps the raw source available without expanding indentation for deeply nested JSON", () => {
    const deep = "[".repeat(12000) + "true" + "]".repeat(12000);
    const result = parseJsonFile("deep.json", deep);
    expect(result.kind).toBe("tree");
    if (result.kind === "tree") expect(formatJson(result.value, true)).toBeNull();
    expect(formatJson({ a: [1, 2] }, true)).toBe(JSON.stringify({ a: [1, 2] }, null, 2));
  });
  it("identifies invalid JSON without an error that echoes the text", () => {
    const result = parseJsonFile("bad.geojson", '{\n "secret": @\n}');
    expect(result).toEqual({ kind: "invalid", line: 2, column: 12 });
  });
});
