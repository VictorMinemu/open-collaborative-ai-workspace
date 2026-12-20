import { randomUUID } from "node:crypto";
import {
  FolderCloseRequest,
  FolderList,
  FolderReduction,
  FolderReleaseGrant,
  FolderRevoke,
  FolderSessionStatusList,
  FolderSyncList,
  FolderSyncRequest,
  FolderSyncState,
  FolderView,
  IdParams,
  Ok,
} from "@ocw/contracts";
import {
  FolderDesktopIdentity,
  FolderDestinations,
  FolderExportSelection,
  FolderExportStart,
  FolderExportStarted,
  FolderFreezeProof,
  FolderGenerationRequest,
  FolderPreflight,
} from "@ocw/contracts/folder-native";
import { localFolders, type Tx } from "@ocw/db";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { App } from "../../core";
import { authOf, tenant } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { type DeviceRef, deviceJwtOnly, withDeviceHttp } from "../device";
import { enqueueFolderCommand } from "./commands";
import { withFolderCommand } from "./directed";
import {
  decideFolder,
  desktopIdentity,
  type FolderRow,
  type FolderServices,
  folderAudit,
  type GrantAnswer,
  narrowConsent,
  syncConsent,
  syncState,
  viewFolder,
} from "./grants";
import {
  cancelSnapshot,
  confirmOriginRelease,
  dispatchSnapshot,
  folderDestinations,
  frozenSnapshot,
  preflightSnapshot,
  startSnapshot,
} from "./snapshots";
import { ownerSessions } from "./status";
import { ownerClose, registerStopRoutes } from "./stop";

// Fetch the authoritative intersection on a live compatible source. A fresh
// connection always synchronizes independently of this notification.
async function notifyReduction(tx: Tx, s: FolderServices, row: FolderRow) {
  if (!s.hub.folderConnection(row.deviceId)?.capabilities.source) return;
  await enqueueFolderCommand(tx, s.hub, row.deviceId, {
    action: "consent",
    operationId: randomUUID(),
    folderId: row.id,
    revision: row.revision,
  });
}

function requireAccepted(answer: GrantAnswer) {
  if (answer.status === 409)
    throw conflict("Folder access changed. Refresh and review access again.", "folder_changed");
  if (answer.status !== 200) throw notFound();
  return answer.row;
}
export function asSource<T>(services: FolderServices, device: DeviceRef, fn: (tx: Tx) => Promise<T>) {
  return withDeviceHttp(services.core, device, device.ownerUserId, fn);
}
export function registerFolderRoutes(app: App, s: FolderServices) {
  const { core, permissions } = s;
  registerStopRoutes(app, s);
  const user = {
    config: { authz: "user" as const },
    preHandler: [core.identity.requireUser, permissions.requirePermission("device.read")],
  };
  const device = { config: { authz: "device" as const }, onRequest: deviceJwtOnly(core, permissions) };
  app.post(
    "/local-folders/sessions/:id/close",
    {
      ...user,
      schema: { params: IdParams, body: FolderCloseRequest, response: { 200: Ok } },
    },
    async (req) => {
      const ok = await core.db.withTenant(tenant(req), (tx) => ownerClose(tx, s, req.params.id, req.body));
      if (!ok) throw notFound();
      return { ok: true as const };
    },
  );
  app.get(
    "/local-folders/sessions",
    { ...user, schema: { response: { 200: FolderSessionStatusList } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) => ownerSessions(tx, s));
    },
  );
  app.get(
    "/local-folders/:id/destinations",
    { ...user, schema: { params: IdParams, response: { 200: FolderDestinations } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const list = await core.db.withTenant(tenant(req), (tx) => folderDestinations(tx, s, req.params.id));
      if (!list) throw notFound();
      return list;
    },
  );
  const base = "/runtime/local-folders/snapshots/";
  function origin(d: DeviceRef, originDeviceId: string, linkId: unknown) {
    if (d.deviceId !== originDeviceId || !linkId || s.hub.folderConnection(d.deviceId)?.id !== linkId)
      throw notFound();
  }
  app.post(
    base + "preflight",
    { ...device, schema: { hide: true, body: FolderExportSelection, response: { 200: FolderPreflight } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const d = req.device as DeviceRef;
      origin(d, req.body.originDeviceId, req.headers["x-ocw-folder-link"]);
      const data = await asSource(s, d, (tx) => preflightSnapshot(tx, s, req.body));
      if (!data) throw notFound();
      return data;
    },
  );
  app.post(
    base + "start",
    { ...device, schema: { hide: true, body: FolderExportStart, response: { 200: FolderExportStarted } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const d = req.device as DeviceRef;
      const linkId = req.headers["x-ocw-folder-link"];
      origin(d, req.body.originDeviceId, linkId);
      const result = await asSource(s, d, async (tx) => {
        const outcome = await startSnapshot(tx, s, req.body);
        origin(d, req.body.originDeviceId, linkId);
        return outcome;
      });
      if (result.kind === "busy") throw conflict("The folder is still in use.", "folder_busy");
      if (!("generation" in result) || result.generation.phase !== "preparation") throw notFound();
      const { preparationId, generation } = result.generation;
      return { kind: "started" as const, startId: req.body.startId, preparationId, generation };
    },
  );
  app.post(
    base + ":id/source",
    {
      ...device,
      schema: {
        hide: true,
        params: IdParams,
        body: FolderGenerationRequest,
        response: { 200: FolderExportStart },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const d = req.device as DeviceRef,
        linkId = req.headers["x-ocw-folder-link"];
      origin(d, req.body.generation.originDeviceId, linkId);
      const intent = await withFolderCommand(
        s,
        { device: d, operationId: req.params.id, linkId: String(linkId) },
        async (_tx, ctx) => {
          if (ctx.command.action !== "freeze" || ctx.lease.phase !== "preparing" || ctx.lease.stopId)
            return null;
          return FolderExportStart.safeParse(ctx.lease.intent).data ?? null;
        },
        req.body.generation,
      );
      if (!intent) throw notFound();
      return intent;
    },
  );
  for (const [step, run] of [
    ["frozen", frozenSnapshot],
    ["dispatch", dispatchSnapshot],
    ["cancel", cancelSnapshot],
  ] as const) {
    app.post(
      base + ":id/" + step,
      { ...device, schema: { hide: true, params: IdParams, body: FolderFreezeProof, response: { 200: Ok } } },
      async (req, reply) => {
        reply.header("cache-control", "no-store");
        const d = req.device as DeviceRef,
          linkId = req.headers["x-ocw-folder-link"];
        origin(d, req.body.generation.originDeviceId, linkId);
        const applied = await withFolderCommand(
          s,
          { device: d, operationId: req.params.id, linkId: String(linkId) },
          (tx, ctx) => run(tx, s, ctx, req.body),
          req.body.generation,
        );
        if (applied === false && step === "cancel")
          throw conflict("Check the server before releasing this folder.", "folder_dispatched");
        if (!applied) throw notFound();
        return { ok: true as const };
      },
    );
  }
  app.post(
    base + ":id/release",
    {
      ...device,
      schema: {
        hide: true,
        params: IdParams,
        body: FolderGenerationRequest,
        response: { 200: FolderReleaseGrant },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const d = req.device as DeviceRef,
        linkId = req.headers["x-ocw-folder-link"];
      origin(d, req.body.generation.originDeviceId, linkId);
      const valid = await withFolderCommand(
        s,
        { device: d, operationId: req.params.id, linkId: String(linkId) },
        async (_tx, ctx) =>
          ctx.command.action === "release" &&
          ctx.lease.phase === "released" &&
          ctx.lease.releaseId === ctx.command.operationId &&
          ctx.current()
            ? FolderReleaseGrant.parse({
                generation: ctx.command.generation,
                releaseId: ctx.lease.releaseId,
                baseline: ctx.lease.baseline,
                revision: ctx.lease.revision,
                requiresFreeze: !!(ctx.lease.frozenAt || ctx.lease.dispatchedAt),
              })
            : null,
        req.body.generation,
      );
      if (!valid) throw notFound();
      return valid;
    },
  );
  app.post(
    base + ":id/released",
    {
      ...device,
      schema: { hide: true, params: IdParams, body: FolderGenerationRequest, response: { 200: Ok } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const d = req.device as DeviceRef,
        linkId = req.headers["x-ocw-folder-link"];
      origin(d, req.body.generation.originDeviceId, linkId);
      const ok = await withFolderCommand(
        s,
        { device: d, operationId: req.params.id, linkId: String(linkId) },
        (tx, ctx) => confirmOriginRelease(tx, s, ctx, req.body.generation),
        req.body.generation,
      );
      if (!ok) throw notFound();
      return { ok: true as const };
    },
  );
  app.get(
    "/local-folders/desktop/:id",
    { ...user, schema: { params: IdParams, response: { 200: FolderDesktopIdentity } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const bundle = await core.db.withTenant(tenant(req), (tx) => desktopIdentity(tx, s, req.params.id));
      if (!bundle) throw notFound();
      return bundle;
    },
  );
  app.get("/local-folders", { ...user, schema: { response: { 200: FolderList } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return core.db.withTenant(tenant(req), async (tx) => {
      const ownerId = authOf(req).userId;
      const rows = await tx
        .select()
        .from(localFolders)
        .where(and(eq(localFolders.ownerUserId, ownerId), isNull(localFolders.revokedAt)))
        .orderBy(asc(localFolders.createdAt))
        .limit(128);
      const folders: FolderView[] = [];
      for (const row of rows)
        if (await decideFolder(tx, permissions, { action: "manage", ownerId, deviceId: row.deviceId }))
          folders.push(await viewFolder(tx, s, row));
      return { folders };
    });
  });
  app.patch(
    "/local-folders/:id",
    { ...user, schema: { params: IdParams, body: FolderReduction, response: { 200: FolderView } } },
    async (req) => {
      const answer = await core.db.withTenant(tenant(req), async (tx) => {
        const result = await narrowConsent(tx, s, req.params.id, req.body);
        if (result.status === 200) await notifyReduction(tx, s, result.row);
        await folderAudit(
          tx,
          s,
          "narrow",
          req.params.id,
          result.status === 200 ? result.row.deviceId : null,
          result.status === 200,
          "user",
          req.body.agentId,
        );
        return result.status === 200 ? { ...result, data: await viewFolder(tx, s, result.row) } : result;
      });
      if (answer.status !== 200)
        throw answer.status === 409
          ? conflict("Folder access changed. Refresh and review access again.", "folder_changed")
          : notFound();
      return answer.data;
    },
  );
  app.delete(
    "/local-folders/:id",
    { ...user, schema: { params: IdParams, body: FolderRevoke, response: { 200: Ok } } },
    async (req) => {
      const answer = await core.db.withTenant(tenant(req), async (tx) => {
        const result = await narrowConsent(tx, s, req.params.id, req.body);
        if (result.status === 200) await notifyReduction(tx, s, result.row);
        await folderAudit(
          tx,
          s,
          "revoke",
          req.params.id,
          result.status === 200 ? result.row.deviceId : null,
          result.status === 200,
        );
        return result;
      });
      requireAccepted(answer);
      return { ok: true as const };
    },
  );
  app.get(
    "/runtime/local-folders/identity",
    { ...device, exposeHeadRoute: false, schema: { hide: true, response: { 200: FolderDesktopIdentity } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const d = req.device as DeviceRef;
      if (
        !req.headers["x-ocw-folder-link"] ||
        s.hub.folderConnection(d.deviceId)?.id !== req.headers["x-ocw-folder-link"]
      )
        throw notFound();
      const identity = await asSource(s, d, (tx) => desktopIdentity(tx, s, d.deviceId));
      if (!identity || !s.hub.folderConnection(d.deviceId)?.capabilities.source) throw notFound();
      return identity;
    },
  );
  app.get(
    "/runtime/local-folders",
    { ...device, exposeHeadRoute: false, schema: { hide: true, response: { 200: FolderSyncList } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const d = req.device as DeviceRef;
      if (
        !req.headers["x-ocw-folder-link"] ||
        s.hub.folderConnection(d.deviceId)?.id !== req.headers["x-ocw-folder-link"]
      )
        throw notFound();
      return asSource(s, d, async (tx) => {
        if (
          !s.hub.folderConnection(d.deviceId)?.capabilities.source ||
          !(await decideFolder(tx, permissions, {
            action: "manage",
            ownerId: d.ownerUserId,
            deviceId: d.deviceId,
          }))
        )
          throw notFound();
        const rows = await tx
          .select()
          .from(localFolders)
          .where(eq(localFolders.deviceId, d.deviceId))
          .orderBy(asc(localFolders.createdAt))
          .limit(128);
        const folders: FolderSyncState[] = [];
        for (const row of rows) folders.push(await syncState(tx, row));
        return { folders };
      });
    },
  );
  app.post(
    "/runtime/local-folders/consent",
    { ...device, schema: { hide: true, body: FolderSyncRequest, response: { 200: FolderSyncState } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const d = req.device as DeviceRef;
      if (
        !req.headers["x-ocw-folder-link"] ||
        s.hub.folderConnection(d.deviceId)?.id !== req.headers["x-ocw-folder-link"]
      )
        throw notFound();
      const answer = await asSource(s, d, async (tx) => {
        const result = await syncConsent(tx, s, d, req.body);
        await folderAudit(tx, s, "consent", req.body.folderId, d.deviceId, result.status === 200, "device");
        return result.status === 200 ? { ...result, data: await syncState(tx, result.row) } : result;
      });
      if (answer.status !== 200)
        throw answer.status === 409
          ? conflict("Folder access changed. Refresh and review access again.", "folder_changed")
          : notFound();
      return answer.data;
    },
  );
}
