import {
  miniAppLimits as limits,
  MiniAppExportRequest,
  type MiniAppPage,
  type MiniAppValues,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { App } from "../../core";
import { lockApp, lockAppSources } from "./access";
import { type AppUser, appAudit, appFailure, limit, type MiniApps, stale, unavailable } from "./context";
import { serializeMiniAppCsv } from "./export";
import { lockIssuance } from "./invalidations";
import { appUser, memberRoute } from "./member-route";
import { appHash } from "./mini-app-version";
import { recheckDelivery, verifyMount } from "./mounts";
import { planMiniAppQuery } from "./query";
import { projectedPage } from "./read";
import { appParams } from "./share-routes";
import { takeAppSlot } from "./slots";

type Request = MiniAppExportRequest;
type Batch = { cursor: string | undefined; digest: string };
function pageHash(page: MiniAppPage) {
  // A board card's CAS version can also change on an unrelated field. Only the
  // approved projection and the position of the last page are part of the CSV.
  return appHash("csv-page", [page.rows.map(({ id, values }) => [id, values]), !!page.cursor]);
}

async function source(tx: Tx, ctx: MiniApps, user: AppUser, body: Request) {
  const { access } = await verifyMount(tx, ctx, user, body.mountId, body);
  const c = Array.from(access.collections.values()).find((c) => c.id === body.collectionId);
  if (!c?.operations.includes("export") || c.source.kind === "submissions" || access.actor.agentId)
    throw unavailable();
  const fields = body.query.fields.map((id) => {
    const field = c.fields.find((f) => f.id === id);
    if (!field) throw unavailable();
    return field;
  });
  const read = (cursor?: string) =>
    projectedPage(tx, ctx, access, c, planMiniAppQuery(c, { ...body.query, cursor }, "export"), {
      exporting: true,
    });
  return {
    alias: c.alias,
    board: c.source.kind === "board",
    fields,
    read,
    revision: access.app.dataRevision,
  };
}

/** Materialize a bounded file before sending headers. Database reads run in short,
 * separate transactions so each page observes a revocation or a changed release.
 * Chat owns board revisions. Verify the exact pages again under its stream lock. */
async function buildExport(ctx: MiniApps, user: AppUser, body: Request) {
  const { appId, releaseId } = body.scope;
  const { db } = ctx.core;
  const batches: Batch[] = [];
  const rows: MiniAppValues[] = [];
  let cursor: string | undefined;
  let revision: number | undefined;
  let bytes = 0;
  do {
    const result = await db.withTenant(user, async (tx) => {
      const current = await source(tx, ctx, user, body);
      if (revision !== undefined && !current.board && current.revision !== revision) throw stale();
      const page = await current.read(cursor);
      return { page, revision: current.revision };
    });
    revision ??= result.revision;
    const { page } = result;
    if (page.cursor && !page.rows.length) throw stale();
    batches.push({ cursor, digest: pageHash(page) });
    for (const row of page.rows) {
      bytes += Buffer.byteLength(JSON.stringify(row.values));
      if (rows.length >= limits.exportRows || bytes > limits.exportBytes * 2) throw limit();
      rows.push(row.values);
    }
    cursor = page.cursor;
  } while (cursor);
  const csv = await db.withTenant(user, async (tx) => {
    const hint = await source(tx, ctx, user, body);
    if (hint.board) await lockAppSources(tx, ctx, { userId: user.userId }, body.scope, hint.alias);
    await lockIssuance(tx);
    await lockApp(tx, appId);
    const current = await source(tx, ctx, user, body);
    if (current.board) {
      for (const batch of batches)
        if (pageHash(await current.read(batch.cursor)) !== batch.digest) throw stale();
    } else if (current.revision !== revision) throw stale();
    const file = serializeMiniAppCsv(current.fields, rows);
    await appAudit(tx, ctx, user, "exported", appId, {
      releaseId,
      collectionId: body.collectionId,
      count: rows.length,
    });
    return file;
  });
  await recheckDelivery(ctx, user, body);
  return csv;
}

export function registerMiniAppExport(app: App, ctx: MiniApps) {
  app.post(
    "/mini-apps/:appId/export",
    {
      ...memberRoute(ctx),
      bodyLimit: limits.requestBytes,
      schema: { tags: ["mini-apps"], params: appParams, body: MiniAppExportRequest },
    },
    async (req, reply) => {
      const user = appUser(req);
      const { body } = req;
      const dest = req.headers["sec-fetch-dest"];
      if (
        (dest !== undefined && dest !== "empty") ||
        body.scope.appId !== req.params.appId ||
        !["web", "desktop", "mobile"].includes(user.clientKind ?? "")
      )
        throw unavailable();
      await recheckDelivery(ctx, user, body);
      const release = await takeAppSlot(
        ctx.core.bus.pub,
        user.organizationId,
        user.userId,
        body.mountId,
      ).catch(() => null);
      if (!release) throw limit();
      try {
        const file = await buildExport(ctx, user, body);
        return reply
          .headers({
            "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
            "x-content-type-options": "nosniff",
            "x-frame-options": "DENY",
            "content-disposition": 'attachment; filename="mini-app.csv"',
          })
          .type("text/csv; charset=utf-8")
          .send(file);
      } catch (error) {
        appFailure(error);
      } finally {
        await release();
      }
    },
  );
}
