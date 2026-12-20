import { timingSafeEqual } from "node:crypto";
import { Id } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { tenantOf } from "@ocw/db";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { badRequest } from "../../lib/errors";
import { opaque } from "./credentials";

const Cursor = z.strictObject({ key: z.iso.datetime(), id: Id, revision: z.int32().positive(), anchor: Id });
export type Cursor = z.infer<typeof Cursor>;
export const pageKey = (column: SQL) =>
  sql<string>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
function signature(tx: Tx, core: Core, scope: string, value: string) {
  const ctx = tenantOf(tx);
  return opaque(core, "cursor", ctx.organizationId, ctx.userId ?? "", scope, value);
}
export function encodePage(tx: Tx, core: Core, scope: string, cursor: Cursor) {
  const value = Buffer.from(JSON.stringify(cursor)).toString("base64url");
  return value + "." + signature(tx, core, scope, value);
}
export function decodePage(tx: Tx, core: Core, scope: string, input: string | undefined) {
  if (!input) return null;
  try {
    const [value, sig, extra] = input.split(".");
    if (
      value &&
      sig &&
      extra === undefined &&
      timingSafeEqual(Buffer.from(sig), Buffer.from(signature(tx, core, scope, value)))
    )
      return Cursor.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
  } catch {
    /* A malformed cursor and another viewer's cursor have the same response. */
  }
  throw badRequest("Refresh the private inbox.", "stale_cursor");
}
