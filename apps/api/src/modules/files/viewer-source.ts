import { createHash } from "node:crypto";
import {
  type DOCUMENT_REFUSAL_CODES,
  extensionOf,
  FileLocator,
  TABLE_LIMITS,
  type TABLE_REFUSAL_CODES,
} from "@ocw/contracts";
import { z } from "zod";
import { HttpError } from "../../lib/errors";
import type { FileViewer } from "../../lib/file-refs";
import type { FilesRouteCtx } from "./index";
import { fileNotFound } from "./saved";
import { assertSharedCurrent, currentProjection, projectionBinding, sharedBytes } from "./shared-bytes";

export const viewerQuery = z.strictObject({ ref: z.string().min(1).max(4096) });

export function parseReference<T>(raw: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(raw));
  } catch {
    throw fileNotFound();
  }
}

type Refusal = (typeof TABLE_REFUSAL_CODES)[number] | (typeof DOCUMENT_REFUSAL_CODES)[number];
export function refusePreview(code: Refusal): never {
  const status = code === "too_large" ? 413 : code === "rate_limited" ? 429 : code === "not_xlsx" ? 422 : 503;
  throw new HttpError(status, code, "This preview isn't available.");
}

/** A digest supplied by a caller never enters the cache key. Decide and bound the source before every hit. */
export async function previewSource(
  ctx: FilesRouteCtx,
  viewer: FileViewer,
  raw: string,
  extensions: readonly string[],
) {
  const ref = parseReference(raw, FileLocator);
  if (ref.root === "shared") {
    const item = await currentProjection(ctx, viewer, ref);
    if (item.file.bytes > TABLE_LIMITS.inputBytes) refusePreview("too_large");
    const ext = extensionOf(item.file.name);
    if (!extensions.includes(ext)) throw fileNotFound();
    const bytes = await sharedBytes(ctx, viewer, item, TABLE_LIMITS.inputBytes);
    return {
      viewer,
      ext,
      bytes,
      sha256: projectionBinding(viewer, item),
      recheck: () => assertSharedCurrent(ctx, viewer, item),
    };
  }
  const source = await ctx.fileRefs?.readBytes(viewer, ref, { maxBytes: TABLE_LIMITS.inputBytes });
  if (!source) throw fileNotFound();
  if (source === "too_large") refusePreview("too_large");
  const ext = extensionOf(source.description.name);
  if (!extensions.includes(ext)) throw fileNotFound();
  return {
    viewer,
    recheck: undefined,
    bytes: source.bytes,
    ext,
    sha256: createHash("sha256").update(source.bytes).digest("hex"),
  };
}
