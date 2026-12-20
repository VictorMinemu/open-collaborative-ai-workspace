import { TABLE_PAGE_ROWS } from "@ocw/contracts";

export interface TableRow {
  number: number;
  values: string[];
}
export type TableSort = { column: number; direction: "ascending" | "descending" } | null;
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const fold = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

export function columnName(index: number) {
  let name = "";
  for (let i = index + 1; i > 0; i = Math.floor((i - 1) / 26))
    name = String.fromCharCode(65 + ((i - 1) % 26)) + name;
  return name;
}

export function numericValue(raw: string) {
  const value = raw.trim();
  if (!value || value.length > 128) return null;
  const percent = value.endsWith("%");
  let number = (percent ? value.slice(0, -1) : value).trim();
  if (!/^[+-]?\d[\d., ]*$/u.test(number)) return null;
  number = number.replaceAll(" ", "");
  const comma = number.lastIndexOf(",");
  const dot = number.lastIndexOf(".");
  if (comma >= 0 && dot >= 0) number = number.replaceAll(comma > dot ? "." : ",", "");
  else if (/^[+-]?\d{1,3}([,.]\d{3})+$/u.test(number)) number = number.replace(/[,.]/gu, "");
  const result = Number(number.replace(",", "."));
  return Number.isFinite(result) ? result / (percent ? 100 : 1) : null;
}

function dateValue(raw: string) {
  const value = raw.trim();
  if (value.length > 40) return Number.NaN;
  const local = /^(\d\d?)\/(\d\d?)\/(\d{4})$/u.exec(value);
  if (local) return Date.UTC(Number(local[3]), Number(local[2]) - 1, Number(local[1]));
  return /^\d{4}-\d{2}-\d{2}(?:T.+)?$/u.test(value) ? Date.parse(value) : Number.NaN;
}

export function compareCells(a: string, b: string) {
  const an = numericValue(a),
    bn = numericValue(b);
  if (an !== null && bn !== null) return an - bn;
  const dates = dateValue(a) - dateValue(b);
  return Number.isFinite(dates) ? dates : collator.compare(a, b);
}

export function detectHeader(rows: string[][]) {
  const first = rows[0];
  if (
    !first?.length ||
    first.some((text) => !text.trim() || numericValue(text) !== null || Number.isFinite(dateValue(text)))
  )
    return false;
  return rows
    .slice(1, 101)
    .some((values) =>
      values.some(
        (text, col) =>
          col < first.length && (numericValue(text) !== null || Number.isFinite(dateValue(text))),
      ),
    );
}

export function cycleSort(sort: TableSort, column: number): TableSort {
  if (sort?.column !== column) return { column, direction: "ascending" };
  return sort.direction === "ascending" ? { column, direction: "descending" } : null;
}

export function displayRows(
  rows: string[][],
  options: { page: number; sort: TableSort; header: boolean; filter: string },
) {
  const { sort, header } = options;
  const filter = fold(options.filter.trim());
  const start = header && rows.length ? 1 : 0;
  const visible: TableRow[] = [];
  for (let index = start; index < rows.length; index++) {
    const values = rows[index]!;
    if (!filter || values.some((v) => fold(v).includes(filter))) visible.push({ number: index + 1, values });
  }
  if (sort)
    visible.sort((a, b) => {
      const left = a.values[sort.column]?.trim() ?? "",
        right = b.values[sort.column]?.trim() ?? "";
      if (!left || !right) return Number(!left) - Number(!right);
      return (sort.direction === "ascending" ? 1 : -1) * compareCells(left, right);
    });
  const total = visible.length;
  const pages = Math.max(1, Math.ceil(total / TABLE_PAGE_ROWS));
  const index = Math.max(0, Math.min(options.page, pages - 1));
  const offset = index * TABLE_PAGE_ROWS;
  const count =
    (filter ? total.toLocaleString("en-US") + " of " : "") +
    (rows.length - start).toLocaleString("en-US") +
    (rows.length - start === 1 ? " row" : " rows");
  return { count, total, pages, index, offset, page: visible.slice(offset, offset + TABLE_PAGE_ROWS) };
}

export function markMatch(value: string, query: string) {
  const needle = fold(query.trim());
  const index = needle ? fold(value).indexOf(needle) : -1;
  if (index < 0) return null;
  let length = 0,
    start = 0,
    end = 0;
  for (const character of value) {
    const next = length + fold(character).length;
    if (next <= index) start += character.length;
    if (length < index + needle.length || length === next) end += character.length;
    else break;
    length = next;
  }
  return [value.slice(0, start), value.slice(start, end), value.slice(end)] as const;
}

/** TSV quotes tabs, line breaks and double quotes. Do not turn untrusted text into clipboard formulas. */
export function rowsAsTsv(rows: TableRow[], header?: string[]) {
  return [...(header ? [header] : []), ...rows.map((r) => r.values)]
    .map((values) =>
      values
        .map((text) => {
          const value = /^\s*[=+@-]/u.test(text) && numericValue(text) === null ? "'" + text : text;
          return /[\t\r\n"]/u.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
        })
        .join("\t"),
    )
    .join("\n");
}
