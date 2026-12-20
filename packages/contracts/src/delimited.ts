export const DELIMITED_LIMITS = { rows: 50000, columns: 200, cellBytes: 32768, cells: 1000000 } as const;
type Delimiter = "," | ";" | "\t";
export interface DelimitedTable {
  rows: string[][];
  delimiter: Delimiter;
  truncated: { rows?: boolean; columns?: boolean; cells?: number };
  error?: { line: number };
}

/** Count separators only in the first logical record, outside quoted fields. */
export function sniffDelimiter(text: string): Delimiter {
  const counts = { ",": 0, ";": 0, "\t": 0 };
  let quoted = false;
  for (const c of text.slice(0, 65536)) {
    if (c === '"') quoted = !quoted;
    if (quoted) continue;
    if (c === "\r" || c === "\n") break;
    if (c === "," || c === ";" || c === "\t") counts[c]++;
  }
  return counts["\t"] > counts[","] && counts["\t"] >= counts[";"]
    ? "\t"
    : counts[";"] > counts[","]
      ? ";"
      : ",";
}

/** Single pass, bounded output even for sparse files. A malformed final record cannot hide good earlier records. */
export function parseDelimited(
  text: string,
  { delimiter = sniffDelimiter(text) }: { delimiter?: Delimiter } = {},
): DelimitedTable {
  const { columns, rows, cellBytes, cells } = DELIMITED_LIMITS;
  const result: DelimitedTable = { rows: [], delimiter, truncated: {} };
  if (!text) return result;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let line = 1,
    count = 0;
  while (i < text.length) {
    if (result.rows.length >= rows || count >= cells) {
      result.truncated.rows = true;
      break;
    }
    const row: string[] = [];
    const start = line;
    for (;;) {
      let value = "",
        bytes = 0,
        cut = false;
      const quoted = text[i] === '"';
      if (quoted) i++;
      let closed = !quoted;
      while (i < text.length) {
        const c = text[i];
        if (quoted && c === '"') {
          i++;
          if (text[i] !== '"') {
            closed = true;
            break;
          }
        } else if (!quoted && (c === delimiter || c === "\n" || c === "\r")) break;
        if (c === "\n" || (c === "\r" && text[i + 1] !== "\n")) line++;
        const code = text.codePointAt(i) ?? 0;
        const width = code > 65535 ? 2 : 1;
        bytes += code < 128 ? 1 : code < 2048 ? 2 : width === 2 ? 4 : 3;
        if (bytes <= cellBytes) value += text.slice(i, i + width);
        else cut = true;
        i += width;
      }
      if (!closed || (i < text.length && text[i] !== delimiter && text[i] !== "\r" && text[i] !== "\n")) {
        result.error = { line: start };
        return result;
      }
      if (row.length < columns && count < cells) {
        row.push(value);
        count++;
        if (cut) result.truncated.cells = (result.truncated.cells ?? 0) + 1;
      } else result.truncated.columns = true;
      if (text[i] !== delimiter) break;
      i++;
    }
    result.rows.push(row);
    if (text[i] === "\r") i++;
    if (text[i] === "\n") i++;
    line++;
  }
  return result;
}
