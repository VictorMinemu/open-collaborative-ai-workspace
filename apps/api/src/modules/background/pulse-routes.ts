import {
  ChangeMyPulse,
  Id,
  MyPulseView,
  PulseConfirmation,
  PulsePreview,
  PulseReview,
  PulseView,
} from "@ocw/contracts";
import { z } from "zod";
import { type App, tenant } from "../../core";
import { HttpError } from "../../lib/errors";
import type { BackgroundDeps } from "./access";
import { backgroundNow } from "./clock";
import { confirmPulse, previewPulse, pulseView } from "./pulse";
import { auditPulse } from "./pulse-audit";
import { changeMyPulse, myPulsePage } from "./pulse-page";

export function registerPulseRoutes(app: App, deps: BackgroundDeps, now: () => Date = () => new Date()) {
  const { core } = deps;
  const user = { config: { authz: "user" as const }, preHandler: [core.identity.requireUser] };
  const tags = ["background"];
  const path = "/background/:agentId/pulse";
  const params = z.strictObject({ agentId: Id });
  app.get(path, { ...user, schema: { tags, params, response: { 200: PulseView } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return core.db.withTenant(tenant(req), (tx) =>
      pulseView(tx, { ...deps, req }, req.params.agentId, backgroundNow(core, tenant(req), now())),
    );
  });
  app.get(
    `${path}/mine`,
    { ...user, schema: { tags, params, response: { 200: MyPulseView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        myPulsePage(tx, { ...deps, req }, req.params.agentId, backgroundNow(core, tenant(req), now())),
      );
    },
  );
  app.put(
    `${path}/mine`,
    { ...user, schema: { tags, params, body: ChangeMyPulse, response: { 200: MyPulseView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        changeMyPulse(
          tx,
          { ...deps, req },
          req.params.agentId,
          req.body,
          backgroundNow(core, tenant(req), now()),
        ),
      );
    },
  );
  app.post(
    `${path}/preview`,
    { ...user, schema: { tags, params, body: PulseReview, response: { 200: PulsePreview } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        previewPulse(
          tx,
          { ...deps, req },
          req.params.agentId,
          req.body,
          backgroundNow(core, tenant(req), now()),
        ),
      );
    },
  );
  app.put(
    path,
    { ...user, schema: { tags, params, body: PulseConfirmation, response: { 200: PulseView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const ctx = tenant(req);
      try {
        return await core.db.withTenant(ctx, (tx) =>
          confirmPulse(
            tx,
            { ...deps, req },
            req.params.agentId,
            req.body,
            backgroundNow(core, tenant(req), now()),
          ),
        );
      } catch (error) {
        if (error instanceof HttpError && error.statusCode < 500)
          await core.db.withTenant(ctx, (tx) =>
            auditPulse(tx, core, req.params.agentId, { action: "denied", code: error.code }),
          );
        throw error;
      }
    },
  );
}
