import {
  type ExternalClaim,
  type ExternalClaimResult,
  type ExternalGenerate,
  type ExternalResult,
  MessagingAccessSchema,
} from "@ocw/contracts";
import { type ApiModule, type App, type Core, tenant } from "../../core";
import type { ApprovalService } from "../approval";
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
import {
  createPersonalSend,
  PERSONAL_SEND_JOB,
  registerPersonalSend,
  runPersonalSend,
} from "./personal-send";
import { registerPersonalSettings } from "./personal-settings";
import { PERSONAL_SYNC_JOB } from "./personal-state";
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
  /**
   * An owner's read on a stale personal link: opens (or joins) the link's one sync window, under the running-worker
   * cap, and resolves once its worker caught up. Rejects after `timeoutMs` or when the link cannot sync.
   */
  personalReady(ref: { organizationId: string; linkId: string }, timeoutMs: number): Promise<void>;
  /**
   * ADR-0201: incoming messages of a personal link that its workers could not decrypt and its owner was not told yet
   * (`count`), and the owner told of `n` of them (`seen`). A number only, never a chat.
   */
  personalUnreadable: { count(linkId: string): number; seen(linkId: string, n: number): void };
}

export type { ConnectWorker } from "./worker-link";
export { workerConnector } from "./worker-link";

export function createMessagingModule(
  core: Core,
  testWorker?: ConnectWorker,
  // Phase 34-16: the `whatsapp.send` kind registers here. Without it no send card is ever posted (drafts only).
  deps: { approvals?: ApprovalService } = {},
): ApiModule & { service: MessagingService } {
  const perms = createPermissionService(core);
  const d = { core, perms };
  const { approvals } = deps;
  if (approvals) createPersonalSend(d, approvals);
  const telegram = telegramPool(core);
  const frames = new PairingFrames();
  const broker = resolveBroker(core.env, core.secretStore);
  const connect =
    core.env.NODE_ENV === "test" && testWorker ? testWorker : broker ? workerConnector(broker) : null;
  const whatsapp = connect ? createWhatsAppController(d, frames, connect) : null;
  const offline = () => new Error("The WhatsApp Web worker is unavailable.");
  const connections: Required<Connections> = {
    frames,
    whatsapp,
    telegram: telegram.start,
    stop: async (id, revoke) => {
      await telegram.stop(id);
      return whatsapp ? whatsapp.stop(id, revoke) : false;
    },
    // Phase 34: personal sync windows, under OCW_MESSAGING_PERSONAL_MAX_LIVE (the controller reads the env).
    syncPersonal: async (link, reason) => (whatsapp ? whatsapp.windows.sync(link, reason) : "skipped"),
    pushScope: async (link) => {
      await whatsapp?.windows.pushScope(link);
    },
    fetchHistory: async (link, chatIds) =>
      whatsapp ? whatsapp.windows.fetchHistory(link, chatIds) : "unavailable",
    ready: async (link, timeoutMs) => {
      if (!whatsapp) throw offline();
      await whatsapp.windows.ready(link, timeoutMs);
    },
    reservePairing: (linkId) => (whatsapp ? whatsapp.windows.reservePairing(linkId) : () => {}),
  };
  return {
    name: "messaging",
    service: {
      generate: (cell, body) => runExternalGeneration(d, cell, body),
      claim: (cell, body) => claimExternal(d, cell, body),
      personalReady: (ref, timeoutMs) => connections.ready(ref, timeoutMs),
      personalUnreadable: {
        count: (linkId) => whatsapp?.windows.unreadable(linkId) ?? 0,
        seen: (linkId, n) => whatsapp?.windows.unreadableSeen(linkId, n),
      },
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
      if (approvals) registerPersonalSend(app, d, connections, approvals);
      connectTelegram(app, d, connections);
      registerProfileRoutes(app, d);
      registerRoutingRoutes(app, d);
      registerInboxRoutes(app, d);
      registerHandoff(app, d);
      registerReplies(app, d);
      registerMaintenance(d, connections);
      // Phase 34: one sync window per job (ids and a reason only). At the cap the handler throws `PersonalBusy` and
      // pg-boss retries the job with backoff, so a window beyond the cap waits and nothing is lost.
      core.jobs.work(
        PERSONAL_SYNC_JOB,
        async (data) => {
          await connections.syncPersonal(
            { organizationId: data.organizationId, linkId: data.linkId },
            data.reason,
          );
        },
        { localConcurrency: 4 },
      );
      // Phase 34-16: one attempt per approved draft (no retries; a duplicate finds it past queued and sends nothing).
      if (approvals)
        core.jobs.work(PERSONAL_SEND_JOB, (data) =>
          runPersonalSend(
            d,
            { ready: connections.ready, transport: whatsapp?.personalTransport ?? null },
            data,
          ),
        );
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
