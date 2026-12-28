import {
  type ExternalClaim,
  type ExternalClaimResult,
  type ExternalGenerate,
  type ExternalResult,
  MessagingAccessSchema,
} from "@ocw/contracts";
import { type ApiModule, type App, type Core, tenant } from "../../core";
import { createPermissionService } from "../organization";
import { access } from "./access";
import { registerAccountRoutes } from "./accounts";
import { deliverOutbox } from "./dispatch";
import { type ActiveCell, claimExternal } from "./external";
import { runExternalGeneration } from "./generation";
import { registerHandoff } from "./handoff";
import { registerInboxRoutes } from "./inbox";
import { type Connections, registerLinkLifecycle } from "./link-lifecycle";
import { registerPersonalRoutes } from "./personal-routes";
import { registerPersonalSettings } from "./personal-settings";
import { registerProfileRoutes } from "./profiles";
import { PairingFrames } from "./qr";
import { registerReplies } from "./replies";
import { registerMaintenance } from "./retention";
import { registerRoutingRoutes } from "./routing-routes";
import { connectTelegram } from "./telegram";
import { telegramPool } from "./telegram-poll";
import { createWhatsAppController } from "./whatsapp";
import { type ConnectWorker, resolveBroker, workerConnector } from "./worker-link";

export type { ActiveCell } from "./external";
export { visibleMessagingNotice } from "./notices";
export interface MessagingService {
  generate(cell: ActiveCell, body: ExternalGenerate): Promise<ExternalResult>;
  claim(cell: ActiveCell, body: ExternalClaim): Promise<ExternalClaimResult>;
}

export type { ConnectWorker } from "./worker-link";
export { workerConnector } from "./worker-link";

export function createMessagingModule(
  core: Core,
  testWorker?: ConnectWorker,
): ApiModule & { service: MessagingService } {
  const perms = createPermissionService(core);
  const d = { core, perms };
  const telegram = telegramPool(core);
  const frames = new PairingFrames();
  const broker = resolveBroker(core.env, core.secretStore);
  const connect =
    core.env.NODE_ENV === "test" && testWorker ? testWorker : broker ? workerConnector(broker) : null;
  const whatsapp = connect ? createWhatsAppController(d, frames, connect) : null;
  const connections: Connections = {
    frames,
    whatsapp,
    telegram: telegram.start,
    stop: async (id, revoke) => {
      await telegram.stop(id);
      return whatsapp ? whatsapp.stop(id, revoke) : false;
    },
  };
  return {
    name: "messaging",
    service: {
      generate: (cell, body) => runExternalGeneration(d, cell, body),
      claim: (cell, body) => claimExternal(d, cell, body),
    },
    async close() {
      connections.frames.close();
      await Promise.all([telegram.close(), whatsapp?.close()]);
    },
    register(app: App) {
      app.addHook("onRequest", async (_req, reply) => {
        reply.header("Cache-Control", "private, no-store");
      });
      registerAccountRoutes(app, d, connections);
      registerLinkLifecycle(app, d, connections);
      // Phase 34: the member's own WhatsApp (`/me/whatsapp`) and the organization switch.
      registerPersonalRoutes(app, d, connections);
      registerPersonalSettings(app, d, connections);
      connectTelegram(app, d, connections);
      registerProfileRoutes(app, d);
      registerRoutingRoutes(app, d);
      registerInboxRoutes(app, d);
      registerHandoff(app, d);
      registerReplies(app, d);
      registerMaintenance(d, connections);
      core.jobs.work("messaging.deliver", (data) =>
        deliverOutbox(core, data, (provider) =>
          provider === "telegram" ? telegram.transport : (whatsapp?.transport ?? null),
        ),
      );
      app.get(
        "/messaging/access",
        {
          config: { authz: "user" },
          onRequest: core.identity.requireUser,
          schema: { tags: ["messaging"], response: { 200: MessagingAccessSchema } },
        },
        async (req, reply) => {
          reply.header("cache-control", "private, no-store");
          return core.db.withTenant(tenant(req), (tx) => access(tx, perms, req));
        },
      );
    },
  };
}
