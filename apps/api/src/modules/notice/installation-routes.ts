import {
  NativeAvailability,
  NativeBinding,
  NativeRegistration,
  NativeRetirement,
  NativeRevoked,
  NativeRotation,
  NativeStatus,
  NativeStatusRequest,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyReply, FastifyRequest } from "fastify";
import { type App, type AuthContext, authOf, type Core, tenant } from "../../core";
import { conflict, forbidden } from "../../lib/errors";
import { createPermissionService, userResource } from "../organization";
import {
  availability,
  installationStatus,
  registerInstallation,
  retireByProof,
  retireInactiveDevices,
  revokeInstallation,
} from "./installations";
import { expireNativeAlerts } from "./native-delivery";

const path = "/me/native-notices";
const tags = ["notices"];
function conflictWithBinding(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const cause = "cause" in error ? error.cause : error;
  return (
    !!cause &&
    typeof cause === "object" &&
    "code" in cause &&
    cause.code === "23505" &&
    "constraint" in cause &&
    cause.constraint === "native_installations_active_uq"
  );
}

export function registerInstallationRoutes(app: App, core: Core) {
  const auth = {
    config: { authz: "user" as const, rateLimit: { max: 60, timeWindow: "1 minute" } },
    onRequest: core.identity.requireUser,
  };
  const perms = createPermissionService(core);
  async function own<T>(
    req: FastifyRequest,
    reply: FastifyReply,
    fn: (tx: Tx, viewer: AuthContext) => Promise<T>,
  ) {
    reply.header("cache-control", "private, no-store");
    const who = authOf(req);
    try {
      return await core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "account.manage", userResource(who.userId, who.userId));
        if (who.clientKind !== "mobile") throw forbidden();
        return fn(tx, who);
      });
    } catch (err) {
      if (conflictWithBinding(err))
        throw conflict("This device binding is unavailable.", "native_binding_unavailable");
      throw err;
    }
  }
  app.get(path, { ...auth, schema: { tags, response: { 200: NativeAvailability } } }, (req, reply) =>
    own(req, reply, async () => availability(core)),
  );
  app.post(
    path + "/register",
    { ...auth, schema: { tags, body: NativeRegistration, response: { 201: NativeBinding } } },
    async (req, reply) => {
      const out = await own(req, reply, (tx, who) => registerInstallation(core, tx, who, req.body));
      return reply.code(201).send(out);
    },
  );
  app.post(
    path + "/rotate",
    { ...auth, schema: { tags, body: NativeRotation, response: { 200: NativeBinding } } },
    (req, reply) => own(req, reply, (tx, who) => registerInstallation(core, tx, who, req.body)),
  );
  app.post(
    path + "/status",
    { ...auth, schema: { tags, body: NativeStatusRequest, response: { 200: NativeStatus } } },
    (req, reply) => own(req, reply, (tx, who) => installationStatus(core, tx, who, req.body)),
  );
  app.post(
    path + "/revoke",
    { ...auth, schema: { tags, body: NativeStatusRequest, response: { 200: NativeRevoked } } },
    (req, reply) => own(req, reply, (tx, who) => revokeInstallation(core, tx, who, req.body)),
  );
  // The one post-login operation is deliberately non-observing. The same
  // no-content result covers an unknown, retired, rotated or matched handle.
  app.post(
    "/native-notices/retire",
    {
      config: { authz: "public", rateLimit: { max: 30, timeWindow: "1 minute" } },
      schema: { tags, body: NativeRetirement },
    },
    async (req, reply) => {
      reply.header("cache-control", "private, no-store");
      await retireByProof(core, req.body);
      return reply.code(204).send();
    },
  );

  let stop: (() => Promise<void>) | undefined;
  let running: Promise<void> | undefined;
  let pending = false;
  const retire = () => {
    pending = true;
    if (running) return;
    const sweep = async () => {
      while (pending) {
        pending = false;
        await retireInactiveDevices(core);
      }
    };
    running = sweep()
      .catch(() => {
        core.log.warn("Native retirement will be retried");
      })
      .finally(() => {
        running = undefined;
      });
  };
  app.addHook("onReady", async () => {
    stop = await core.realtime.onRevocation(retire);
  });
  app.addHook("onClose", async () => {
    await stop?.();
    await running;
  });
  core.jobs.schedule("notice.native_sweep", "*/5 * * * *");
  core.jobs.work("notice.native_sweep", async () => {
    await retireInactiveDevices(core);
    await expireNativeAlerts(core);
  });
}
