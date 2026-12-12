import { Buffer } from "node:buffer";
import { Id } from "@ocw/contracts";
import { z } from "zod";
import type { App, Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import type { DeviceRef } from "../device";
import { createPermissionService } from "../organization";
import { loadBundle, type SkillsModule } from "../skills";
import { deviceJwtOnly } from "./file-transfer-routes";

const BundleParams = z.object({ bundleId: Id });

/** The response header that repeats the bundle's sha256 (the frame advertised it; the device checks both). */
export const SKILL_BUNDLE_SHA256_HEADER = "x-ocw-skill-bundle-sha256";

const storageUnavailable = () =>
  new HttpError(503, "storage_unavailable", "File storage is not set up on this server");

/**
 * `GET /api/v1/runtime/skills/<bundleId>` (07.27-13; D-23, D-34, D-37): a device fetches the skills bundle a
 * `session.start` (or `session.configure`) named, with its device JWT only:
 * - `onRequest`: `deviceJwtOnly`, the file transfer route's own guard (a device JWT: not revoked, `device.link`
 *   decided); a user session, a raw long-lived device token or nothing → 401;
 * - a malformed id → 400; no object storage → 503 `storage_unavailable`;
 * - then, in a tenant transaction of the device's organization without a user, `loadBundle`: the bytes only when a
 *   session of this very device carries the bundle (`work_sessions.skill_bundle_id`); another device's, another
 *   organization's (RLS), an unknown id or bytes that no longer hash to the row's sha256 → 404 `not_found`;
 * - `application/zip`, `content-length`, `cache-control: no-store` and the sha256 header. No HEAD twin, no audit row
 *   (a read of a bundle the API itself decided for this device); logs carry the bundle id, the device id and a code.
 * Identity is the JWT alone: never a user, an `x-` header or a query parameter.
 */
export function registerSkillBundleRoutes(app: App, core: Core, deps: { skills: SkillsModule }): void {
  const deviceOnly = deviceJwtOnly(core, createPermissionService(core));
  app.register(async (scope) => {
    scope.get(
      "/runtime/skills/:bundleId",
      {
        config: { authz: "device" },
        exposeHeadRoute: false,
        schema: { hide: true, params: BundleParams },
        onRequest: deviceOnly,
      },
      async (req, reply) => {
        const device = req.device as DeviceRef;
        const { bundleId } = BundleParams.parse(req.params);
        const log = req.log;
        const storage = deps.skills.ctx.storage;
        if (!storage) {
          log.info(
            { bundleId, deviceId: device.deviceId, code: "storage_unavailable" },
            "skill bundle refused",
          );
          throw storageUnavailable();
        }
        const found = await core.db.withTenant(
          { organizationId: device.organizationId, userId: null },
          (tx) => loadBundle(tx, storage, bundleId, device.deviceId),
        );
        if (!found) {
          log.info({ bundleId, deviceId: device.deviceId, code: "not_found" }, "skill bundle refused");
          throw notFound("Skill bundle not found");
        }
        log.info({ bundleId, deviceId: device.deviceId, code: "served" }, "skill bundle served");
        return reply
          .header("content-type", "application/zip")
          .header("cache-control", "no-store")
          .header("content-length", String(found.bytes.byteLength))
          .header(SKILL_BUNDLE_SHA256_HEADER, found.sha256)
          .send(Buffer.from(found.bytes.buffer, found.bytes.byteOffset, found.bytes.byteLength));
      },
    );
  });
}
