import { createHmac, hkdfSync } from "node:crypto";
import { canonicalJson, type SharedFileList, type SharedFilePage, SharedFileRef } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { decodeKey } from "../../config/env";
import { safeEqual } from "../../lib/crypto";
import type { FileViewer } from "../../lib/file-refs";
import type { FilesRouteCtx } from "./index";
import { fileNotFound } from "./saved";
import { authorizedShared } from "./shared-access";
import { selectionChanged } from "./shared-folders";

export function shareViewer(tx: Tx): FileViewer {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw fileNotFound();
  return { organizationId, userId };
}
export async function sharedDetail(ctx: FilesRouteCtx, tx: Tx, ref: SharedFileRef) {
  const item = await ctx.fileRefs?.resolveSharedItem?.(shareViewer(tx), ref, tx);
  if (!item) throw fileNotFound();
  return item;
}

/** Stop paging across a role, membership or authorization change. An earlier cursor is never a capability. */
export async function listShared(ctx: FilesRouteCtx, tx: Tx, page: SharedFilePage): Promise<SharedFileList> {
  const viewer = shareViewer(tx);
  const epoch = (await tx.execute(sql`select app.share_epoch() as revision`)).rows[0]?.revision;
  const master = decodeKey(ctx.core.env.OCW_ENCRYPTION_KEY);
  if (!epoch || !master) throw fileNotFound();
  const key = Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), "ocw.shared-list.v1", 32));
  const sign = (parts: string) =>
    createHmac("sha256", key)
      .update(canonicalJson([viewer, epoch, page.limit, parts]))
      .digest("base64url");
  let after: string | null = null;
  if (page.cursor !== undefined) {
    const [itemId, generation, version, expiry, signature, extra] = page.cursor.split(".");
    const parsed = SharedFileRef.safeParse({
      root: "shared",
      itemId,
      generation: Number(generation),
      version: Number(version),
    });
    const prefix = [itemId, generation, version, expiry].join(".");
    if (
      !parsed.success ||
      !signature ||
      extra !== undefined ||
      !safeEqual(sign(prefix), signature) ||
      !Number.isSafeInteger(Number(expiry)) ||
      Number(expiry) <= Date.now() ||
      !(await ctx.fileRefs?.resolveSharedItem?.(viewer, parsed.data, tx))
    )
      throw selectionChanged();
    after = parsed.data.itemId;
  }
  const items: SharedFileList["items"] = [];
  let nextCursor: string | null = null;
  for await (const { file } of authorizedShared(ctx, tx, viewer, after)) {
    if (items.length === page.limit) {
      const last = items.at(-1)?.ref;
      if (!last) throw selectionChanged();
      const prefix = [last.itemId, last.generation, last.version, Date.now() + 120000].join(".");
      nextCursor = `${prefix}.${sign(prefix)}`;
      break;
    }
    items.push(file);
  }
  if (epoch !== (await tx.execute(sql`select app.share_epoch() as revision`)).rows[0]?.revision)
    throw selectionChanged();
  return { items, nextCursor };
}
