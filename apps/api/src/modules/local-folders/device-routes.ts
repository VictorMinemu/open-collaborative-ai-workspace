import {
  FolderCallClaim,
  FolderCommit,
  FolderCommitPermit,
  FolderLink,
  FolderOperationReply,
  IdParams,
  Ok,
} from "@ocw/contracts";
import type { App } from "../../core";
import { notFound } from "../../lib/errors";
import { type DeviceRef, deviceJwtOnly } from "../device";
import { advanceFolderCall } from "./commands";
import type { FolderServices } from "./grants";
import { asSource } from "./routes";

export function registerFolderDeviceRoutes(app: App, s: FolderServices) {
  // Bind the transaction and the operation to the same request object.
  const advance = (device: DeviceRef, id: string, step: Parameters<typeof advanceFolderCall>[4]) =>
    asSource(s, device, (tx) => advanceFolderCall(tx, s, device, id, step));
  const device = { config: { authz: "device" as const }, onRequest: deviceJwtOnly(s.core, s.permissions) };
  const base = "/runtime/local-folders/operations/:id";
  app.post(
    base + "/claim",
    {
      ...device,
      schema: { hide: true, params: IdParams, body: FolderLink, response: { 200: FolderCallClaim } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const d = req.device as DeviceRef;
      const claim = await advance(d, req.params.id, { step: "claim", ...req.body });
      if (!claim || !("operationId" in claim)) throw notFound();
      return claim;
    },
  );
  app.post(
    base + "/permit",
    {
      ...device,
      schema: { hide: true, params: IdParams, body: FolderCommit, response: { 200: FolderCommitPermit } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const d = req.device as DeviceRef;
      const permit = await advance(d, req.params.id, { step: "permit", ...req.body });
      if (!permit || !("validUntil" in permit)) throw notFound();
      return permit;
    },
  );
  app.post(
    base + "/result",
    {
      ...device,
      bodyLimit: 524288,
      schema: { hide: true, params: IdParams, body: FolderOperationReply, response: { 200: Ok } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const d = req.device as DeviceRef;
      const result = await advance(d, req.params.id, { step: "result", ...req.body });
      if (!result || !("ok" in result)) throw notFound();
      return result;
    },
  );
}
