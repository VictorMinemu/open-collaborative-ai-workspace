import { z } from "zod";
import { DELIMITED_LIMITS } from "./delimited";
export const TABLE_LIMITS = {
  ...DELIMITED_LIMITS,
  sheets: 50,
  inputBytes: 20 * 1024 * 1024,
  answerBytes: 24 * 1024 * 1024,
} as const;
export const TABLE_PAGE_ROWS = 100;
export const TABLE_REFUSAL_CODES = [
  "busy",
  "too_large",
  "not_xlsx",
  "failed",
  "unavailable",
  "rate_limited",
] as const;
export const TableTextAnswer = z.strictObject({ text: z.string().max(1024 * 1024), partial: z.boolean() });
export const TableSheet = z.strictObject({
  name: z.string().min(1).max(255),
  hidden: z.boolean(),
  rows: z
    .array(z.array(z.string().max(TABLE_LIMITS.cellBytes)).max(TABLE_LIMITS.columns))
    .max(TABLE_LIMITS.rows),
  columns: z.int().min(0).max(TABLE_LIMITS.columns),
  truncated: z.boolean(),
});
export type TableSheet = z.infer<typeof TableSheet>;
export const TableDocument = z
  .strictObject({
    sheets: z.array(TableSheet).min(1).max(TABLE_LIMITS.sheets),
    bookTruncated: z.boolean(),
    converted: z.enum(["xls", "ods"]).optional(),
    macro: z.boolean().optional(),
  })
  .refine(
    ({ sheets }) =>
      sheets.reduce((n, s) => n + s.rows.reduce((a, r) => a + r.length, 0), 0) <= TABLE_LIMITS.cells,
  );
export type TableDocument = z.infer<typeof TableDocument>;
