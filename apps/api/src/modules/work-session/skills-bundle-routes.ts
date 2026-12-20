import { Buffer } from "node:buffer";
import { Id } from "@ocw/contracts";
import { z } from "zod";
import type { App, Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import { assertCurrentDeviceAuthority, DeviceAuthorityLost, deviceJwtOnly } from "../device";
import { createPermissionService } from "../organization";
import { deviceBundleSource, loadBundle, type SkillsModule } from "../skills";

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
 * - in two short tenant transactions around the storage read, verify that a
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
        const device = req.device;
        const refuse = () =>
          reply
            .code(401)
            .header("cache-control", "no-store")
            .send({ error: { code: "unauthorized", message: "Invalid device token" } });
        if (!device) return refuse();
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
        const tenant = { organizationId: device.organizationId, userId: null };
        const missing = () => {
          log.info({ bundleId, deviceId: device.deviceId, code: "not_found" }, "skill bundle refused");
          return notFound("Skill bundle not found");
        };
        try {
          const source = await core.db.withTenant(tenant, async (tx) => {
            await assertCurrentDeviceAuthority(tx, device, "http");
            const row = await deviceBundleSource(tx, bundleId, device.deviceId);
            if (!row) throw missing();
            await assertCurrentDeviceAuthority(tx, device, "http");
            return row;
          });
          const bytes = await loadBundle(storage, source);
          if (!bytes) throw missing();
          await core.db.withTenant(tenant, async (tx) => {
            await assertCurrentDeviceAuthority(tx, device, "http");
            const current = await deviceBundleSource(tx, bundleId, device.deviceId);
            if (!current || current.sha256 !== source.sha256 || current.object_key !== source.object_key)
              throw missing();
            // A wait for the session can outlast the JWT. Hand the bytes off
            // immediately after the last check and never await the socket here.
            await assertCurrentDeviceAuthority(tx, device, "http");
            void reply
              .header("content-type", "application/zip")
              .header("cache-control", "no-store")
              .header("content-length", String(bytes.byteLength))
              .header(SKILL_BUNDLE_SHA256_HEADER, source.sha256)
              .send(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
          });
          log.info({ bundleId, deviceId: device.deviceId, code: "served" }, "skill bundle served");
          return reply;
        } catch (error) {
          if (error instanceof DeviceAuthorityLost) return refuse();
          throw error;
        }
      },
    );
  });
}
