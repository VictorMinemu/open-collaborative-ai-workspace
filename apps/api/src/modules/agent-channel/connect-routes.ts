import {
  type ConnectErrorCode,
  ConnectorAccountAudience,
  ConnectSignInAnswer,
  ConnectSignInBody,
  Id,
} from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, type Core, tenant } from "../../core";
import { conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import {
  decideAccountAudience,
  discardConnectSignIn,
  sameServerAudience,
  serverAudienceFit,
  startConnectSignIn,
  wideningOf,
  widenServerAudience,
} from "../connectors";
import type { PermissionService } from "../organization";
import { failConnectRequest } from "./connect-complete";
import { registerConnectConfirmRoutes } from "./connect-confirm-routes";
import { loadConnectRequest, serverWideningOf, transition } from "./connect-requests";
import { updateConnectCard } from "./connect-view";

/**
 * Phase 07.41 (D-02 station 7, D-03, R-03; CC-10 … CC-12): the person's routes on their own `connect` card, under
 * `/api/v1/connect/:requestId/…`. Every route is the asker's alone: the request is loaded as the caller under the
 * owner-only policy of `app.connect_requests`, so another member, an admin or another organization reads no row and
 * gets 404 (hidden = missing). Later widgets (choice, secret) register here too; confirm, cancel, undo and connect
 * again are `registerConnectConfirmRoutes`' (07.41-16).
 *
 * `POST …/sign-in {actionHash}`: the tap is the one audited, hash-bound consent to exactly what the card showed.
 * 1. One tenant transaction as the caller: the request (404 when not theirs), the sign-in widget in state idle or
 *    failed and the same hash (else 409 `card_not_decidable`, the 07.26 card routes' code), not expired (else the
 *    request is marked expired and 409 `card_expired`), and `connector.connect` decided again now (else the request
 *    fails with `not_allowed` and 403 `not_allowed`). Refusals write no flow record.
 * 2. Outside any transaction: `startConnectSignIn` (the Settings button's `startOAuthFlow`, with the request carried
 *    in the flow record). A server the asker can no longer use fails the request (`not_allowed`); a connector refusal
 *    fails it as retryable (`service_down`) and answers the connector's own 409.
 * 3. One tenant transaction: the request moves to pending (optimistic: a concurrent decision wins and this tap's flow
 *    record is discarded), the card shows "Opening {Service}…" and `connector.connect_decided` is audited once (ids
 *    and codes only).
 *
 * 07.41-18 (D-02, R-03, R-05): a card for a team, people or the whole company. The tap is the consent to exactly that
 * audience: step 1 decides it again (`decideAccountAudience` as the caller, and the server's own audience must cover it
 * or be one they may widen, `serverAudienceFit`; a request from a tainted turn never shares), step 2 starts the shared
 * account sign-in (`startConnectSignIn` with the audience: principal `organization`, `shared`), and step 3 widens the
 * server's audience if needed (`widenServerAudience`, decided once more, audited by the mcp module) in the same
 * transaction as the pending move. Any refusal fails the request `not_allowed` and answers 403 `not_allowed`.
 */

/** Taps per member and minute (each one may reach the provider's discovery once). */
const CONNECT_TAPS_PER_MINUTE = 20;
const CARD_NOT_FOUND = "Card not found";
const NOT_DECIDABLE = "This card can't do that";
const EXPIRED = "This card expired. Ask again to connect.";
const NOT_ALLOWED = "You can't do this anymore. Ask an admin if you need it.";

const cardNotFound = () => notFound(CARD_NOT_FOUND, "card_not_found");
const notDecidable = () => conflict(NOT_DECIDABLE, "card_not_decidable");

/** Fails an open request with `code` in its own transaction (the refusal that follows must not roll it back). */
async function failRequest(
  core: Core,
  req: FastifyRequest,
  requestId: string,
  code: ConnectErrorCode,
): Promise<void> {
  await core.db.withTenant(tenant(req), async (tx) => {
    const row = await loadConnectRequest(tx, requestId, { lock: true });
    if (row) await failConnectRequest(tx, core, row, code);
  });
}

export function registerConnectUserRoutes(app: App, core: Core, deps: { perms: PermissionService }): void {
  const { perms } = deps;
  app.register(
    async (raw) => {
      // Child scopes lose the Zod type provider in their inferred type; restore it.
      const scope = raw as unknown as App;
      // 07.41-16: confirm, cancel, undo and connect again (connect-confirm-routes.ts).
      registerConnectConfirmRoutes(scope, core, { perms });
      scope.post(
        "/connect/:requestId/sign-in",
        {
          config: {
            authz: "user" as const,
            rateLimit: {
              max: CONNECT_TAPS_PER_MINUTE,
              timeWindow: "1 minute",
              hook: "preHandler" as const,
              keyGenerator: (r: FastifyRequest) => `connect-sign-in:${r.auth?.userId ?? r.ip}`,
            },
          },
          onRequest: core.identity.requireUser,
          logLevel: "info",
          schema: {
            tags: ["chat"],
            params: z.object({ requestId: Id }),
            body: ConnectSignInBody,
            response: { 200: ConnectSignInAnswer },
          },
        },
        async (req, reply): Promise<ConnectSignInAnswer> => {
          reply.header("cache-control", "no-store");
          const { requestId } = req.params;
          const { actionHash } = req.body;

          // 1. The decision, as the caller.
          const decided = await core.db.withTenant(tenant(req), async (tx) => {
            const row = await loadConnectRequest(tx, requestId, { lock: true });
            if (!row) throw cardNotFound();
            markDecided(req);
            if (row.widget !== "sign_in" || (row.state !== "idle" && row.state !== "failed"))
              throw notDecidable();
            if (row.expiresAt && Date.parse(row.expiresAt) <= Date.now()) {
              const expired = await transition(tx, row, { widget: "sign_in", state: "expired" });
              if (expired) await updateConnectCard(tx, core, expired);
              return { kind: "expired" as const };
            }
            if (!row.actionHash || row.actionHash !== actionHash || !row.serverId) throw notDecidable();
            if (!(await perms.can(req, tx, "connector.connect"))) {
              await failConnectRequest(tx, core, row, "not_allowed");
              return { kind: "not_allowed" as const };
            }
            const stored = ConnectorAccountAudience.safeParse(row.audience ?? { kind: "owner" });
            const audience: ConnectorAccountAudience = stored.success ? stored.data : { kind: "owner" };
            if (audience.kind !== "owner") {
              const askerId = row.askerUserId;
              const decision = row.tainted
                ? null
                : await decideAccountAudience(tx, perms, { kind: "user", userId: askerId }, audience);
              const fit = decision?.allowed
                ? await serverAudienceFit(tx, perms, {
                    serverId: row.serverId,
                    askerId,
                    audience: decision.audience,
                  })
                : null;
              // The server widening decided now must be exactly the one the card stated and its hash bound.
              const consented = serverWideningOf(row.change);
              const widening = fit ? wideningOf(fit) : null;
              if (
                !decision?.allowed ||
                !fit ||
                fit.kind === "refused" ||
                (widening !== null && !sameServerAudience(widening, consented))
              ) {
                await failConnectRequest(tx, core, row, "not_allowed");
                return { kind: "not_allowed" as const };
              }
              return { kind: "allowed" as const, row, audience: decision.audience, consented: widening };
            }
            return { kind: "allowed" as const, row, audience, consented: null };
          });
          if (decided.kind === "expired") throw conflict(EXPIRED, "card_expired");
          if (decided.kind === "not_allowed") throw forbidden(NOT_ALLOWED, "not_allowed");
          const { row, audience, consented } = decided;

          // 2. The member sign-in (or, for a shared audience, the organization's), with the request in the flow record.
          let started: Awaited<ReturnType<typeof startConnectSignIn>>;
          try {
            started = await startConnectSignIn(core, req, {
              serverId: row.serverId ?? "",
              label: row.label,
              connect: { requestId: row.id, actionHash },
              audience,
              perms,
              serverAudience: consented,
            });
          } catch (err) {
            if (err instanceof HttpError)
              await failRequest(core, req, row.id, "service_down").catch(() => {});
            throw err;
          }
          if (started.kind === "unavailable") {
            await failRequest(core, req, row.id, "not_allowed");
            throw forbidden(NOT_ALLOWED, "not_allowed");
          }

          // 3. Pending, the card's "Opening…" view and the one audit row.
          let widenRefused = false;
          const pending = await core.db
            .withTenant(tenant(req), async (tx) => {
              const moved = await transition(
                tx,
                row,
                { widget: "sign_in", state: "pending" },
                { station: 7, resultCode: null },
              );
              if (!moved) return false;
              // 07.41-18: the server is opened to the audience only now, with the tap's consent (decided again here).
              if (
                audience.kind !== "owner" &&
                !(await widenServerAudience(core, tx, perms, {
                  serverId: row.serverId ?? "",
                  askerId: row.askerUserId,
                  audience,
                  consented,
                }))
              ) {
                widenRefused = true;
                throw forbidden(NOT_ALLOWED, "not_allowed");
              }
              await updateConnectCard(tx, core, moved);
              await core.audit.record(tx, {
                action: "connector.connect_decided",
                resourceType: "connect_request",
                resourceId: row.id,
                agentId: row.agentId,
                // Ids and codes only: never the service, a label, a URL or an audience.
                metadata: { requestId: row.id, widget: "sign_in", decision: "started" },
              });
              return true;
            })
            .catch(async (err: unknown) => {
              // The flow record must never outlive a tap that did not stand.
              await discardConnectSignIn(core, started.authorizeUrl);
              if (widenRefused) await failRequest(core, req, row.id, "not_allowed").catch(() => {});
              throw err;
            });
          if (!pending) {
            await discardConnectSignIn(core, started.authorizeUrl);
            throw notDecidable();
          }
          return { authorizeUrl: started.authorizeUrl };
        },
      );
    },
    { prefix: "/api/v1" },
  );
}
