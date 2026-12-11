import { BotConnectorSetup, ConnectSecretRequest, ConnectStartResponse, Id } from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import type { App, Core } from "../../core";
import type { PermissionService } from "../organization";
import { connectBotSecret, startBotOAuth } from "./bot-accounts";

const tags = ["connectors"];

/** `/agents/:id/connectors/:serverId/…`: the bot and the server, by stable id. */
const BotServerParams = z.object({ id: Id, serverId: Id });

/** What a write answers: the bot's connection as the sheet shows it (`BotConnectorSetup.connection`), never a secret. */
const BotConnectionSummary = BotConnectorSetup.shape.connection.unwrap();

/**
 * Writes that reach a provider (a probe with the new key, an OAuth discovery) are limited per person, like the
 * organization's (07.14 WR-01): not a port scanner. Counted after `requireUser`, so the bucket is the person's.
 */
const BOT_ACCOUNT_WRITES_PER_MINUTE = 10;

/**
 * Phase 07.26 (D-29, D-30, D-31, D-45, D-46; AGS4-06): a bot's fixed connector account under `/api/v1`: who may set
 * it, connect it (a key or OAuth), test it, switch the mode and disconnect it; sealed per bot and used only through the
 * connector proxy.
 *
 * Seam (07.26-07): final signature, called once in the connectors module's `register`. 07.26-16 fills the connect
 * routes (a key; an OAuth sign-in), 07.26-30 adds the guided setup. No route exists before its decision does: each
 * handler decides D-30 itself (`mayConfigureBotAccount`, then `markDecided`), never by a preHandler grain alone.
 */
export function registerBotAccountRoutes(app: App, core: Core, deps: { perms: PermissionService }): void {
  const { perms } = deps;
  const limited = (bucket: string) => ({
    config: {
      authz: "user" as const,
      rateLimit: {
        max: BOT_ACCOUNT_WRITES_PER_MINUTE,
        timeWindow: "1 minute",
        hook: "preHandler" as const,
        keyGenerator: (r: FastifyRequest) => `${bucket}:${r.auth?.userId ?? r.ip}`,
      },
    },
    // A fresh array per route: the rate-limit plugin appends its hook to the route's own array (07.14 plan 09).
    preHandler: [core.identity.requireUser],
  });

  // A pasted key for the bot (D-29): write-only; the answer says only that it is connected.
  app.put(
    "/agents/:id/connectors/:serverId/secret",
    {
      ...limited("bot-account-secret"),
      logLevel: "info",
      schema: {
        tags,
        params: BotServerParams,
        body: ConnectSecretRequest,
        response: { 200: BotConnectionSummary },
      },
    },
    async (req) => {
      markDecided(req);
      return connectBotSecret(core, perms, req, {
        agentId: req.params.id,
        serverId: req.params.serverId,
        value: req.body.value,
      });
    },
  );

  // An OAuth sign-in for the bot (D-29): the flow names the bot; the callback decides D-30 again before it stores.
  app.post(
    "/agents/:id/connectors/:serverId/connect",
    {
      ...limited("bot-account-connect"),
      logLevel: "info",
      schema: { tags, params: BotServerParams, response: { 200: ConnectStartResponse } },
    },
    async (req) => {
      markDecided(req);
      return startBotOAuth(core, perms, req, { agentId: req.params.id, serverId: req.params.serverId });
    },
  );
}
