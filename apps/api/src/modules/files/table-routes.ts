import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { FILE_LIMITS, FileLocator, TABLE_LIMITS, TableDocument, TableTextAnswer } from "@ocw/contracts";
import { markDecided } from "../../authz";
import { type App, authOf } from "../../core";
import type { FileViewer } from "../../lib/file-refs";
import { convertWorkbook } from "./document-routes";
import type { FilesRouteCtx } from "./index";
import { readRendition, writeRendition } from "./renditions";
import { fileNotFound } from "./saved";
import { currentProjection, sharedBytes } from "./shared-bytes";
import { parseWorkbook } from "./table-parse";
import { parseReference, previewSource, refusePreview, viewerQuery } from "./viewer-source";

const compress = promisify(gzip);
const expand = promisify(gunzip);

export async function tableForRef(ctx: FilesRouteCtx, viewer: FileViewer, raw: string) {
  const source = await previewSource(ctx, viewer, raw, ["xlsx", "xlsm", "xls", "ods"]);
  const { ext } = source;
  const cached = await readRendition(ctx, source, "table_json");
  let document: TableDocument;
  if (cached) {
    const json = await expand(cached, { maxOutputLength: TABLE_LIMITS.answerBytes });
    document = TableDocument.parse(JSON.parse(json.toString("utf8")));
  } else {
    const bytes = ext === "xls" || ext === "ods" ? await convertWorkbook(ctx, source, ext) : source.bytes;
    const answer = await parseWorkbook(bytes, { ext: ext === "xlsm" ? "xlsm" : "xlsx" });
    if (!answer.ok) refusePreview(answer.code);
    document = answer.document;
    await source.recheck?.();
    // Member projections additionally bind the viewer, source, role and exact revision. Apply extension-specific notices to the response for this reference.
    await writeRendition(
      ctx,
      source,
      "table_json",
      await compress(JSON.stringify({ sheets: document.sheets, bookTruncated: document.bookTruncated })),
    );
  }
  if (ext === "xls" || ext === "ods") document.converted = ext;
  if (ext === "xlsm") document.macro = true;
  await source.recheck?.();
  return document;
}

export function registerTableRoutes(app: App, ctx: FilesRouteCtx) {
  app.get(
    "/files/table/text",
    {
      config: { authz: "user" },
      onRequest: ctx.core.identity.requireUser,
      schema: { tags: ["files"], querystring: viewerQuery, response: { 200: TableTextAnswer } },
    },
    async (req, reply) => {
      markDecided(req);
      reply.header("cache-control", "no-store");
      const ref = parseReference(req.query.ref, FileLocator);
      const viewer = authOf(req);
      const limit = FILE_LIMITS.textEditMaxBytes;
      let data: Uint8Array, size: number;
      if (ref.root === "shared") {
        const item = await currentProjection(ctx, viewer, ref);
        if (!/\.(csv|tsv)$/iu.test(item.file.name)) throw fileNotFound();
        data = await sharedBytes(ctx, viewer, item, limit, true);
        size = item.file.bytes;
      } else if (ref.root === "sandbox") {
        if (!/\.(csv|tsv)$/iu.test(ref.path)) throw fileNotFound();
        const response = await ctx.sandbox.personFiles?.chunk(viewer, ref, 0, limit);
        if (!response) throw fileNotFound();
        data = response.bytes;
        size = response.size;
      } else {
        const object = await ctx.fileRefs?.copySource(viewer, ref);
        if (!object || !ctx.storage || !/\.(csv|tsv)$/iu.test(object.filename)) throw fileNotFound();
        data = await ctx.storage.rangeGet(object.objectKey, limit);
        size = object.sizeBytes;
      }
      const partial = size > data.length;
      const newline = Math.max(data.lastIndexOf(10), data.lastIndexOf(13));
      const bytes = partial && newline >= 0 ? data.subarray(0, newline + 1) : data;
      return { text: new TextDecoder().decode(bytes), partial };
    },
  );

  app.get(
    "/files/table",
    {
      config: { authz: "user" },
      onRequest: ctx.core.identity.requireUser,
      schema: { tags: ["files"], querystring: viewerQuery, response: { 200: TableDocument } },
    },
    async (req, reply) => {
      markDecided(req);
      reply.header("cache-control", "no-store");
      return tableForRef(ctx, authOf(req), req.query.ref);
    },
  );
}
