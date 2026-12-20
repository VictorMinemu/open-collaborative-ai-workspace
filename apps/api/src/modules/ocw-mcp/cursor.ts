import { createHmac, timingSafeEqual } from "node:crypto";
import { canonicalJson } from "@ocw/contracts";
import { type McpContext, refuseMcp } from "./dispatch";

/** Keyset positions are opaque, scoped to one caller, authority epoch, audience and canonical operation. */
export function mcpPage(
  ctx: McpContext,
  op: string,
  args: { cursor?: string | undefined; limit?: number | undefined },
) {
  const { cursor, limit = 20, ...query } = args;
  const { source, ...principal } = ctx.principal;
  const grant = source.kind === "device" ? { ...source, tainted: false } : source;
  const prefix = canonicalJson({ op, query, limit, principal, grant });
  const sign = (n: number) =>
    createHmac("sha256", ctx.core.env.OCW_ENCRYPTION_KEY)
      .update("ocw-workspace-page-v1\0")
      .update(prefix)
      .update("\0")
      .update(String(n))
      .digest();
  const next = (n: number) => {
    if (!Number.isSafeInteger(n) || n < 0) refuseMcp();
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64BE(BigInt(n));
    return Buffer.concat([bytes, sign(n)]).toString("base64url");
  };
  let position: number | null = null;
  if (cursor !== undefined) {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.length !== 40 || bytes.toString("base64url") !== cursor) refuseMcp();
    position = Number(bytes.readBigUInt64BE());
    if (!Number.isSafeInteger(position) || !timingSafeEqual(sign(position), bytes.subarray(8))) refuseMcp();
  }
  return { position, limit, next };
}
