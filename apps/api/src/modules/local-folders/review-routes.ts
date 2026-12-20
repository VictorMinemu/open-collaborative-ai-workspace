import {
  FolderForgetGrant,
  FolderPendingResults,
  FolderResultDiscard,
  FolderResultGrant,
  FolderResultRef,
  Id,
  IdParams,
  Ok,
} from "@ocw/contracts";
import { FolderGenerationRequest } from "@ocw/contracts/folder-native";
import { z } from "zod";
import { type App, tenant } from "../../core";
import { notFound } from "../../lib/errors";
import { type DeviceRef, deviceJwtOnly, withDeviceHttp } from "../device";
import { withFolderCommand } from "./directed";
import type { FolderServices } from "./grants";
import {
  discardPendingResult,
  forgetGrant,
  forgotten,
  lockResult,
  pendingResults,
  resultGrant,
} from "./retention";

export function registerResultReviewRoutes(app: App, s: FolderServices) {
  const { core, permissions } = s;
  const user = {
    config: { authz: "user" as const },
    preHandler: [core.identity.requireUser, permissions.requirePermission("device.read")],
  };
  const auth = { config: { authz: "device" as const }, onRequest: deviceJwtOnly(core, permissions) };
  const pending = "/local-folders/results";
  app.get(
    pending,
    {
      ...user,
      schema: {
        querystring: z.strictObject({ originDeviceId: Id }),
        response: { 200: FolderPendingResults },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) => pendingResults(tx, s, req.query.originDeviceId));
    },
  );
  app.post(
    pending + "/:id/discard",
    { ...user, schema: { params: IdParams, body: FolderResultDiscard, response: { 200: Ok } } },
    async (req) => {
      const accepted = await core.db.withTenant(tenant(req), (tx) =>
        discardPendingResult(tx, s, req.params.id, req.body),
      );
      if (!accepted) throw notFound();
      return { ok: true as const };
    },
  );
  app.post(
    "/runtime" + pending + "/:id/grant",
    {
      ...auth,
      schema: { hide: true, params: IdParams, body: FolderResultRef, response: { 200: FolderResultGrant } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const device = req.device as DeviceRef;
      const ref = {
        device,
        operationId: req.params.id,
        linkId: String(req.headers["x-ocw-folder-link"] ?? ""),
      };
      if (device.deviceId !== req.body.originDeviceId) throw notFound();
      const verified = await withDeviceHttp(core, device, device.ownerUserId, async (tx) => {
        const target = await lockResult(tx, req.params.id, req.body);
        return target && resultGrant(tx, s, ref, target);
      });
      if (!verified) throw notFound();
      return verified;
    },
  );
  const path = "/runtime/local-folders/forget/:id/";
  app.post(
    path + "grant",
    {
      ...auth,
      schema: {
        hide: true,
        params: IdParams,
        body: FolderGenerationRequest,
        response: { 200: FolderForgetGrant },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const grant = await withFolderCommand(
        s,
        {
          device: req.device as DeviceRef,
          operationId: req.params.id,
          linkId: String(req.headers["x-ocw-folder-link"] ?? ""),
        },
        forgetGrant,
        req.body.generation,
      );
      if (!grant) throw notFound();
      return grant;
    },
  );
  app.post(
    path + "forgotten",
    { ...auth, schema: { hide: true, params: IdParams, body: FolderForgetGrant, response: { 200: Ok } } },
    async (req) => {
      const accepted = await withFolderCommand(
        s,
        {
          device: req.device as DeviceRef,
          operationId: req.params.id,
          linkId: String(req.headers["x-ocw-folder-link"] ?? ""),
        },
        (tx, ctx) => forgotten(tx, s, ctx, req.body),
        req.body.generation,
      );
      if (!accepted) throw notFound();
      return { ok: true as const };
    },
  );
}
