import { FolderExecution, FolderExecutionPermit, IdParams, sameFolderGeneration } from "@ocw/contracts";
import { deviceCommands, workSessions } from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { App } from "../../core";
import { notFound } from "../../lib/errors";
import { type DeviceRef, deviceJwtOnly, withDeviceHttp } from "../device";
import type { FolderServices } from "./grants";

/** Resolve the owner from the addressed work session. A grant is useful only
 * while the command is outstanding and the service link is the same one. */
export function registerCommandGrants(app: App, s: FolderServices) {
  const device = { config: { authz: "device" as const }, onRequest: deviceJwtOnly(s.core, s.permissions) };
  app.post(
    "/runtime/local-folders/execution/:id/grant",
    {
      ...device,
      schema: {
        hide: true,
        params: IdParams,
        body: z.strictObject({ generation: FolderExecution }),
        response: { 200: FolderExecutionPermit },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const d = req.device as DeviceRef;
      const link = s.hub.folderConnection(d.deviceId);
      const g = req.body.generation;
      const permit = await withDeviceHttp(s.core, d, null, async (tx) => {
        if (
          !s.commandPermit ||
          d.deviceId !== g.serviceDeviceId ||
          g.organizationId !== d.organizationId ||
          !link?.proxy ||
          link.id !== req.headers["x-ocw-folder-link"]
        )
          throw notFound();
        const [session] = await tx
          .select({ creator: workSessions.createdBy, preparation: workSessions.folderPreparationId })
          .from(workSessions)
          .where(and(eq(workSessions.id, g.sessionId), eq(workSessions.deviceId, d.deviceId)))
          .for("update");
        if (!session || session.creator !== g.ownerId || session.preparation !== g.preparationId) return null;
        const [cmd] = await tx
          .select()
          .from(deviceCommands)
          .where(
            and(
              eq(deviceCommands.id, req.params.id),
              eq(deviceCommands.deviceId, d.deviceId),
              eq(deviceCommands.workSessionId, g.sessionId),
              inArray(deviceCommands.status, ["pending", "sent"]),
            ),
          );
        if (!cmd) return null;
        const grant = await s.commandPermit?.(tx, cmd);
        return grant && sameFolderGeneration(grant.generation, g) ? grant : null;
      });
      if (!permit || !link?.current()) throw notFound();
      return permit;
    },
  );
}
