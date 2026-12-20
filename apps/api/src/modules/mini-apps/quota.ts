import { miniAppLimits as limits, type MiniAppValues, miniAppBytes } from "@ocw/contracts";
import { limit } from "./context";

/** The storage trigger independently verifies primitive jsonb shape, canonical byte size
 * and locked live/retained totals. No writer, including a public submission, sets a counter. */
export function documentBytes(values: MiniAppValues) {
  const size = miniAppBytes(JSON.stringify(values));
  if (size > limits.rowBytes) throw limit();
  return size;
}
