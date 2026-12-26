import { randomUUID } from "node:crypto";
import { DeviceFolderList, DeviceFolderQuery, FoldersListPayload, IdParams } from "@ocw/contracts";
import { devices } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import { type App, authOf, type Core, tenant } from "../../core";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { type DeviceHub, deviceFacts, loadDeviceAccess } from "../device";
import { orgResource, type PermissionService } from "../organization";
import { acceptsCreation } from "./projects-create";

/**
 * ADR-0128: the folders on one of the requester's own computers, so they can make a project of one that already exists,
 * from any of their screens. Only the device's owner reads it: anyone else, admins included, gets a 404. The device
 * answers live with folder names and its own short-lived references; nothing it answers is stored, logged or audited,
 * and no path crosses (principle 7).
 */

/** A list waits for the computer no longer than this (macOS may be asking its owner for permission meanwhile). */
export const FOLDERS_LIST_TIMEOUT_MS = 15_000;

export function registerDeviceFolderRoutes(
  app: App,
  core: Core,
  perms: PermissionService,
  hub: DeviceHub,
): void {
  app.get(
    "/devices/:id/folders",
    {
      config: { authz: "user", rateLimit: { max: 120, timeWindow: "1 minute" } },
      preHandler: core.identity.requireUser,
      schema: {
        tags: ["work-session"],
        params: IdParams,
        querystring: DeviceFolderQuery,
        response: { 200: DeviceFolderList },
      },
    },
    async (req, reply) => {
      const { userId } = authOf(req);
      const deviceId = req.params.id;
      const into = req.query.in ?? null;
      const requestId = randomUUID();
      const answer = await hub.waitForFolders(requestId);
      try {
        await core.db.withTenant(tenant(req), async (tx) => {
          const [d] = await tx
            .select()
            .from(devices)
            .where(and(eq(devices.id, deviceId), eq(devices.ownerUserId, userId), isNull(devices.revokedAt)))
            .limit(1);
          if (!d) throw notFound("Device not found", "device_not_found");
          await perms.assertCan(req, tx, "work_session.create", orgResource());
          await perms.assertCan(
            req,
            tx,
            "device.use",
            deviceFacts(d, userId, await loadDeviceAccess(tx, userId)),
            { hideAs404: true },
          );
          if (d.status !== "online") throw conflict(`${d.name} is offline`, "device_offline");
          if (!acceptsCreation(d))
            throw conflict(`${d.name} does not create projects`, "device_not_accepting");
          if (!d.projectFoldersSupported)
            throw conflict(`${d.name} needs an update to choose a folder`, "folder_unsupported");
          await hub.enqueue(tx, {
            id: requestId,
            deviceId,
            workSessionId: null,
            kind: "folders.list",
            payload: FoldersListPayload.parse({ in: into }),
          });
          // Once per visit, when it opens on the home folder: that it was looked at, never what is there.
          if (into === null)
            await core.audit.record(tx, {
              action: "device.folders_listed",
              resourceType: "device",
              resourceId: deviceId,
              deviceId,
              clientKind: authOf(req).clientKind,
              metadata: { deviceId },
            });
        });
        const result = await answer.wait(FOLDERS_LIST_TIMEOUT_MS);
        if (result === null) {
          await core.db.withTenant(tenant(req), (tx) =>
            hub.supersedeCommands(tx, deviceId, [requestId], "superseded: nobody is waiting"),
          );
          throw new HttpError(504, "device_timeout", "The device did not answer in time");
        }
        if (!result.ok) {
          if (result.reason === "denied")
            throw conflict("The computer does not allow reading this folder", "folder_denied");
          throw conflict("This folder can't be read anymore", "folder_unavailable");
        }
        reply.header("cache-control", "no-store");
        return { folders: result.folders, truncated: result.truncated };
      } finally {
        await answer.close();
      }
    },
  );
}
