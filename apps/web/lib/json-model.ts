export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type JsonLine =
  | { line: number; valid: true; value: JsonValue }
  | { line: number; valid: false; text: string };
export type JsonFile =
  | { kind: "tree"; value: JsonValue }
  | { kind: "lines"; lines: JsonLine[]; capped: boolean }
  | { kind: "invalid"; line: number; column: number };

export function jsonPath(parent: string, key: string | number) {
  if (typeof key === "number") return parent + "[" + key + "]";
  return parent + (/^[a-zA-Z_$][\w$]*$/u.test(key) ? "." + key : "[" + JSON.stringify(key) + "]");
}

/** A parser message can contain the input. Only line and column may reach the error strip. */
export function parseJsonFile(name: string, text: string): JsonFile {
  if (/\.(jsonl|ndjson)$/iu.test(name)) {
    const lines: JsonLine[] = [];
    // Look one separator past the limit. A trailing newline is harmless, but a blank
    // line before more data must still show that the preview is incomplete.
    const records = text.split(/\r?\n/u, 1002);
    const capped = records.length > 1001 || !!records[1000];
    for (const [index, raw] of records.slice(0, 1000).entries()) {
      if (!raw.trim()) continue;
      try {
        lines.push({ line: index + 1, valid: true, value: JSON.parse(raw) as JsonValue });
      } catch {
        lines.push({ line: index + 1, valid: false, text: raw });
      }
    }
    return { kind: "lines", lines, capped };
  }
  try {
    return { kind: "tree", value: JSON.parse(text) as JsonValue };
  } catch (error) {
    const message = error instanceof SyntaxError ? error.message : "";
    const where = /line (\d+) column (\d+)/iu.exec(message);
    if (where) return { kind: "invalid", line: Number(where[1]), column: Number(where[2]) };
    const token = /Unexpected token '([^']+)'/u.exec(message)?.[1];
    const index = token ? text.indexOf(token) : -1;
    const prefix = text.slice(
      0,
      Number(/position (\d+)/iu.exec(message)?.[1] ?? (index >= 0 ? index : text.length)),
    );
    return {
      kind: "invalid",
      line: prefix.split("\n").length,
      column: prefix.length - prefix.lastIndexOf("\n"),
    };
  }
}

/** Guard deep structures whose pretty representation would be much larger than the source. */
export function formatJson(value: JsonValue, pretty: boolean) {
  try {
    if (!pretty) return JSON.stringify(value);
    let nesting = 0;
    const stack: unknown[] = [];
    return JSON.stringify(
      value,
      function (_key, current: unknown) {
        while (stack.length && stack.at(-1) !== this) stack.pop();
        nesting += stack.length;
        if (stack.length > 250 || nesting > 2_500_000) throw new RangeError();
        if (current !== null && typeof current === "object") stack.push(current);
        return current;
      },
      2,
    );
  } catch {
    return null;
  }
}
