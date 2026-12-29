import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import {
  APP_LIMITS,
  type AppCollection,
  type AppFile,
  AppFile as AppFileReply,
  AppFileUpload,
  type AppValues,
  Id,
  sanitizeFilename,
} from "@ocw/contracts";
import { appFiles, appRows, type Tx } from "@ocw/db";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import {
  contentDisposition,
  ObjectTooLargeError,
  type Renditions,
  renderRenditions,
  SNIFF_BYTES,
  sniff,
} from "../artifact";
import { type Apps, invalid, noRight } from "./context";
import { assertGrain, openApp, trying, violated } from "./store";

/**
 * Photos and files in an app's rows (ADR-0173). The bytes pass through the API both ways, so the app's frame never holds
 * an address, and the row's own policies decide who reads them. A new file belongs to who added it until a row they
 * write names it; one that no row names goes after a day (`sweeper.ts`).
 */

export const APP_FILE_PARTS = ["original", "thumb.webp", "large.webp"] as const;
export const appFileKey = (
  f: { organizationId: string; appId: string; id: string },
  part: (typeof APP_FILE_PARTS)[number],
) => `org/${f.organizationId}/app/${f.appId}/file/${f.id}/${part}`;

type Stored = typeof appFiles.$inferSelect;
const shown = ({ id, name, type, size, image, width, height }: Stored): AppFile => ({
  id,
  name,
  type,
  size,
  image,
  width,
  height,
});
const noFile = () => notFound("This file is not here any more.", "app_file_not_found");
const off = () =>
  new HttpError(503, "files_off", "Photos and files are not set up on this server. Tell an administrator.");
const tooLarge = () => new HttpError(413, "file_too_large", "A file can have up to 25 MB.");

/** Every file a row names, also in fields the app does not have now. */
export const filesIn = (values: Record<string, unknown>) => [
  ...new Set(
    Object.values(values).flatMap((v) =>
      Array.isArray(v) ? v.filter((id): id is string => Id.safeParse(id).success) : [],
    ),
  ),
];

/** What the caller may see of the files these rows name. */
export async function filesOf(
  tx: Tx,
  appId: string,
  rows: readonly { values: Record<string, unknown> }[],
): Promise<AppFile[]> {
  const ids = rows.flatMap((r) => filesIn(r.values));
  if (!ids.length) return [];
  const found = await tx
    .select()
    .from(appFiles)
    .where(and(eq(appFiles.appId, appId), inArray(appFiles.id, ids), isNotNull(appFiles.readyAt)));
  return found.map(shown);
}

/** After a row is written: its new files become the row's, and the ones it dropped nobody's. */
export async function keepFiles(
  tx: Tx,
  collection: AppCollection,
  row: { id: string; appId: string; values: unknown },
  before: AppValues = {},
) {
  const now = filesIn(row.values as AppValues);
  const declared = collection.fields.filter((f) => f.type === "files").map((f) => f.key);
  const old = new Set(filesIn(before));
  const fresh = filesIn(
    Object.fromEntries(Object.entries(row.values as AppValues).filter(([key]) => declared.includes(key))),
  ).filter((id) => !old.has(id));
  if (fresh.length) {
    const taken = await tx
      .update(appFiles)
      .set({ rowId: row.id })
      .where(
        and(
          eq(appFiles.appId, row.appId),
          inArray(appFiles.id, fresh),
          isNull(appFiles.rowId),
          isNotNull(appFiles.readyAt),
        ),
      )
      .returning({ id: appFiles.id });
    if (taken.length < fresh.length)
      throw invalid(
        ["A file is not here any more or belongs to another row. Add it again."],
        "app_file_gone",
      );
  }
  if ([...old].some((id) => !now.includes(id)))
    await tx.execute(
      sql`select app.loosen_app_files(${row.id}::uuid,array[${sql.join(
        now.map((id) => sql`${id}`),
        sql`,`,
      )}]::uuid[])`,
    );
}

const params = z.object({ appId: Id });
const fileParams = params.extend({ fileId: Id });

export function registerAppFileRoutes(app: App, ctx: Apps) {
  const { core, storage } = ctx;
  const tags = ["apps"];
  const paced = (kind: string, max: number) => ({
    config: {
      authz: "user" as const,
      rateLimit: {
        max,
        timeWindow: "1 minute",
        hook: "preHandler" as const,
        keyGenerator: (r: FastifyRequest) => `apps-${kind}:${r.auth?.userId ?? r.ip}`,
      },
    },
  });

  /** A file its reader may have, decided by its row. */
  const readable = (req: FastifyRequest, { appId, fileId }: z.infer<typeof fileParams>) =>
    core.db.withTenant(tenant(req), async (tx) => {
      const { organizationId, userId } = authOf(req);
      await assertGrain(tx, ctx, { organizationId, userId, madeBy: "person" });
      markDecided(req);
      await openApp(tx, appId);
      const [found] = await tx
        .select({ file: appFiles })
        .from(appFiles)
        .leftJoin(appRows, eq(appRows.id, appFiles.rowId))
        .where(
          and(
            eq(appFiles.appId, appId),
            eq(appFiles.id, fileId),
            isNotNull(appFiles.readyAt),
            // A deleted row takes its files with it, until it comes back.
            isNull(appRows.deletedAt),
          ),
        );
      if (!found) throw noFile();
      return found.file;
    });

  /** A picture small enough to show, as text, so it crosses the app's port and the desktop's bridge as it is. */
  app.get(
    "/apps/:appId/files/:fileId/picture",
    {
      ...paced("picture", 600),
      onRequest: core.identity.requireUser,
      schema: {
        tags,
        params: fileParams,
        querystring: z.strictObject({ size: z.enum(["thumb", "large"]).default("thumb") }),
        response: { 200: z.object({ type: z.string(), data: z.string() }) },
      },
    },
    async (req, reply) => {
      const file = await readable(req, req.params);
      if (!storage) throw off();
      if (!file.image) throw noFile();
      const chunks: Buffer[] = [];
      for await (const chunk of await storage.stream(appFileKey(file, `${req.query.size}.webp`)))
        chunks.push(chunk as Buffer);
      reply.header("cache-control", "private, no-store");
      return { type: "image/webp", data: Buffer.concat(chunks).toString("base64") };
    },
  );
  app.get(
    "/apps/:appId/files/:fileId/download",
    {
      ...paced("download", 60),
      onRequest: core.identity.requireUser,
      schema: { tags, params: fileParams },
    },
    async (req, reply) => {
      const file = await readable(req, req.params);
      if (!storage) throw off();
      const body = await storage.stream(appFileKey(file, "original"));
      reply.raw.once("close", () => body.destroy());
      return reply
        .header("content-type", "application/octet-stream")
        .header("content-length", file.size)
        .header("content-disposition", contentDisposition(file.name, "attachment"))
        .header("x-content-type-options", "nosniff")
        .header("cache-control", "private, no-store")
        .send(body);
    },
  );

  app.register(async (raw) => {
    const scope = raw as unknown as App;
    scope.removeAllContentTypeParsers();
    // The bytes go to storage as they arrive, never held whole.
    scope.addContentTypeParser("application/octet-stream", (_req, payload, done) => done(null, payload));
    scope.post(
      "/apps/:appId/files",
      {
        ...paced("upload", 60),
        bodyLimit: APP_LIMITS.fileBytes,
        onRequest: core.identity.requireUser,
        schema: { tags, params, querystring: AppFileUpload, response: { 200: AppFileReply } },
      },
      async (req, reply) => {
        const size = Number(req.headers["content-length"] ?? Number.NaN);
        if (!Number.isSafeInteger(size) || size < 1)
          throw new HttpError(411, "length_required", "This file is empty.");
        if (size > APP_LIMITS.fileBytes) throw tooLarge();
        const { organizationId, userId } = authOf(req);
        // The place is taken before a byte is read, so files that arrive together cannot pass the app's limit.
        const file = await core.db.withTenant(tenant(req), async (tx) => {
          await assertGrain(tx, ctx, { organizationId, userId, madeBy: "person" });
          markDecided(req);
          const { role } = await openApp(tx, req.params.appId);
          if (role === "view") throw noRight(role);
          if (!storage) throw off();
          try {
            const [row] = await trying(tx, (sp) =>
              sp
                .insert(appFiles)
                .values({
                  organizationId,
                  appId: req.params.appId,
                  uploaderId: userId,
                  name: sanitizeFilename(req.query.name),
                  type: "application/octet-stream",
                  size,
                })
                .returning(),
            );
            return row!;
          } catch (error) {
            if (violated(error) !== "app_usage_files_ck") throw error;
            throw new HttpError(
              409,
              "app_limit",
              "This app already holds 2 GB of files. Delete some rows first.",
            );
          }
        });
        if (!storage) throw off();
        const key = appFileKey(file, "original");
        const hash = createHash("sha256");
        const head: Uint8Array[] = [];
        let seen = 0;
        try {
          const { bytes } = await storage.putStream(key, req.body as Readable, {
            contentType: "application/octet-stream",
            maxBytes: size,
            onChunk(chunk) {
              hash.update(chunk);
              if (seen < SNIFF_BYTES) head.push(chunk.slice(0, SNIFF_BYTES - seen));
              seen += chunk.length;
            },
          });
          if (bytes !== size) throw new ObjectTooLargeError(size);
        } catch (error) {
          req.log.info({ fileId: file.id, err: { name: (error as Error).name } }, "app file not stored");
          // Its bytes first, so nothing is forgotten in storage. If this fails too, the sweeper does it in a day.
          await storage
            .remove([key])
            .then(() =>
              core.db.withTenant(tenant(req), (tx) =>
                tx.execute(sql`select app.drop_app_upload(${file.id}::uuid)`),
              ),
            )
            .catch((err: Error) =>
              req.log.warn({ fileId: file.id, err: { name: err.name } }, "app file place not given back"),
            );
          reply.header("connection", "close");
          throw new HttpError(502, "upload_failed", "The file did not arrive. Try again.");
        }
        const known = await sniff(Buffer.concat(head), "application/octet-stream");
        let picture: Renditions | null = null;
        if (known.ok && known.raster)
          try {
            picture = await renderRenditions(await storage.stream(key));
            for (const { part, body } of picture.parts)
              await storage.put(appFileKey(file, part), body, "image/webp");
          } catch (error) {
            // Kept as an ordinary file, without a picture to show.
            picture = null;
            req.log.info({ fileId: file.id, err: { name: (error as Error).name } }, "app picture not read");
          }
        return core.db.withTenant(tenant(req), async (tx) => {
          const [ready] = await tx
            .update(appFiles)
            .set({
              type: known.ok ? known.contentType : "application/octet-stream",
              sha256: hash.digest("hex"),
              image: picture !== null,
              width: picture?.width ?? null,
              height: picture?.height ?? null,
              readyAt: sql`now()`,
            })
            .where(and(eq(appFiles.id, file.id), isNull(appFiles.readyAt)))
            .returning();
          if (!ready) throw noFile();
          return shown(ready);
        });
      },
    );
  });
}
