import {
  miniAppLimits as limits,
  MiniAppField,
  type MiniAppValues,
  matchesAppField,
  miniAppUnique,
} from "@ocw/contracts";
import { limit, unavailable } from "./context";

function cell(text: string, typed = false) {
  // Keep the original text. Compatibility normalization is used only for the prefix check.
  if (!text.isWellFormed() || /(?![\t\r\n])\p{Cc}|[\u202a-\u202e\u2066-\u2069]/u.test(text))
    throw unavailable();
  const risky = !typed && /^[\p{Z}\p{Cf}]*[=\-+@\u2212\t\r\n]/u.test(text.normalize("NFKC"));
  return '"' + (risky ? "Text: " : "") + text.replaceAll('"', '""') + '"';
}

/** All columns come from the authorized server descriptor. Missing fields occupy an empty cell.
 * This is a bounded download. No bytes are released until the entire export has been reauthorized. */
export function serializeMiniAppCsv(fields: readonly MiniAppField[], rows: readonly MiniAppValues[]) {
  if (
    !fields.length ||
    fields.length > limits.fields ||
    !miniAppUnique(fields.map((f) => f.id)) ||
    fields.some((f) => !MiniAppField.safeParse(f).success)
  )
    throw unavailable();
  if (rows.length > limits.exportRows) throw limit();
  const records: string[] = [];
  let bytes = 0;
  function append(values: string[]) {
    const record = values.join(",") + "\r\n";
    bytes += Buffer.byteLength(record);
    if (bytes > limits.exportBytes) throw limit();
    records.push(record);
  }
  append(fields.map((f) => cell(f.label)));
  for (const row of rows)
    append(
      fields.map((f) => {
        if (!Object.hasOwn(row, f.id)) return cell("");
        const value = row[f.id];
        if (!matchesAppField(f, value)) throw unavailable();
        return cell(String(value), typeof value === "number" || typeof value === "boolean");
      }),
    );
  return records.join("");
}
