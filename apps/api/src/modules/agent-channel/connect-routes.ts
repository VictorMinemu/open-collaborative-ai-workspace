import {
  ConnectCardView,
  type ConnectErrorCode,
  ConnectorAccountAudience,
  type ConnectorLoopback,
  ConnectSignInAnswer,
  ConnectSignInBody,
  Id,
  type McpServerAudience,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, type Core, tenant } from "../../core";
import { canonicalHash } from "../../lib/canonical-json";
import { randomToken } from "../../lib/crypto";
import { conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import {
  advancedEnabled,
  apiDiscoveredAuth,
  apiOAuthClientOf,
  botCredentialHeld,
  decideAccountAudience,
  discardConnectSignIn,
  installedStart,
  prepareApiOAuthSignIn,
  releaseAtTap,
  sameServerAudience,
  serverAudienceFit,
  startAdvancedSignIn,
  startConnectSignIn,
  wideningOf,
} from "../connectors";
import type { PermissionService } from "../organization";
import { registerConnectChoiceRoutes } from "./connect-choice-routes";
import { failConnectRequest, failureOf } from "./connect-complete";
import { registerConnectConfirmRoutes } from "./connect-confirm-routes";
import { loadDecidableRequest } from "./connect-origin";
import {
  type AnyConnectRequestRow,
  auditTargetOf,
  ConnectStoredCandidate,
  confirmFirst,
  isOwnApiRequest,
  isSessionRequest,
  loadAnyConnectRequest,
  serverWideningOf,
  signInAbandoned,
  transition,
} from "./connect-requests";
import { registerConnectSecretRoute, statedHashOf } from "./connect-secret-route";
import { sessionCardView, updateConnectCard } from "./connect-view";
import { statedHostHolds } from "./public-list";

/**
 * Phase 07.41 (D-02 station 7, D-03, R-03; CC-10 … CC-12): the person's routes on their own `connect` card, under
 * `/api/v1/connect/:requestId/…`. Every route is the asker's alone: the request is loaded as the caller under the
 * owner-only policy of `app.connect_requests`, so another member, an admin or another organization reads no row and
 * gets 404 (hidden = missing). Confirm, cancel, undo and connect again are `registerConnectConfirmRoutes`' (07.41-16);
 * choose and the option search `registerConnectChoiceRoutes`' (07.41-20); the sealed key `registerConnectSecretRoute`'s
 * (07.41-21, with `decideTapAudience`).
 *
 * `POST …/sign-in {actionHash}`: the tap is the one audited, hash-bound consent to exactly what the card showed.
 * 1. One tenant transaction as the caller: the request (404 when not theirs), the sign-in widget in state idle or
 *    failed (or, 07.41 review ME-02, pending past its flow's life: abandoned at the vendor, failed `vendor_cancel`
 *    first) and the same hash (else 409 `card_not_decidable`, the 07.26 card routes' code), not expired (else the
 *    request is marked expired and 409 `card_expired`), the server still at the host the card showed (07.41 review
 *    ME-04, `statedHostHolds`: else the request fails and 409 `changed_since`), and `connector.connect` decided again
 *    now (else the request fails with `not_allowed` and 403 `not_allowed`). Refusals write no flow record.
 * 2. Outside any transaction: `startConnectSignIn` (the Settings button's `startOAuthFlow`, with the request carried
 *    in the flow record). A server the asker can no longer use fails the request (`not_allowed`); a connector refusal
 *    fails it as retryable (`service_down`) and answers the connector's own 409.
 * 3. One tenant transaction: the request moves to pending (optimistic: a concurrent decision wins and this tap's flow
 *    record is discarded), the card shows "Opening {Service}…" and `connector.connect_decided` is audited once (ids
 *    and codes only).
 *
 * 07.41-18 (D-02, R-03, R-05): a card for a team, people or the whole company. The tap is the consent to exactly that
 * audience: step 1 decides it again (`decideAccountAudience` as the caller; a request from a tainted turn never
 * shares), and the server's own audience must cover it, or the widening decided now (`serverAudienceFit`, read only)
 * must be exactly the one the card stated and its hash bound (`serverWideningOf`). Step 2 starts the shared account
 * sign-in (`startConnectSignIn` with the audience and that widening: principal `organization`, `shared`). Nothing is
 * widened at the tap: the server opens only where the account is sealed (`completeSharedSignIn` →
 * `widenServerAudience`, under the server row's lock). Any refusal fails the request `not_allowed` and answers 403.
 *
 * 07.41-25 (gap A): a card for one bot (its fixed account, ADR-0062's exception). Step 1 decides D-30 again
 * (`decideAccountAudience`'s bot branch); step 2 starts the bot's sign-in (principal `bot`, the request in the record),
 * whose callback decides D-30 once more before and while it seals the account for the bot.
 *
 * 07.42-19 (ADR-0117 §6): the same routes serve the card of a Work Zone session. `loadDecidableRequest` opens each
 * decision, so its author also has to read the session at that moment; losing it reads like a card that never existed.
 * A chat's view travels with its message, a session's is `GET /connect/:requestId` (`sessionCardView`).
 */

/** Taps per member and minute (each one may reach the provider's discovery once). */
const CONNECT_TAPS_PER_MINUTE = 20;
/** Readings of a session's card per member and minute: every viewer reads it again on each `connector.card` event. */
const CONNECT_VIEWS_PER_MINUTE = 60;
const CARD_NOT_FOUND = "Card not found";
const NOT_DECIDABLE = "This card can't do that";
const EXPIRED = "This card expired. Ask again to connect.";
const NOT_ALLOWED = "You can't do this anymore. Ask an admin if you need it.";
const CHANGED_SINCE = "This service changed since the card was posted. Ask again to connect.";

const cardNotFound = () => notFound(CARD_NOT_FOUND, "card_not_found");
const notDecidable = () => conflict(NOT_DECIDABLE, "card_not_decidable");

/** Fails an open request with `code` in its own transaction (the refusal that follows must not roll it back). */
async function failRequest(
  core: Core,
  req: FastifyRequest,
  requestId: string,
  code: ConnectErrorCode,
  expectedUpdatedAt: string,
): Promise<void> {
  await core.db.withTenant(tenant(req), async (tx) => {
    const row = await loadAnyConnectRequest(tx, requestId, { lock: true });
    if (row?.updatedAt === expectedUpdatedAt) await failConnectRequest(tx, core, row, code);
  });
}

/**
 * The audience a `sign_in` or `secret` card's tap consents to, decided again now as the asker (07.41-18, R-03, R-05),
 * in the caller's transaction: the asker alone stands as it is; anyone else must be allowed now
 * (`decideAccountAudience`; a request from a tainted turn never shares, but for the company's own connection), and the server's own audience must cover it,
 * or the widening decided now (`serverAudienceFit`, read only) must be exactly the one the card stated and its hash
 * bound (`serverWideningOf`). Null = refused. Nothing is written: the widening is the sealing step's
 * (`widenServerAudience`).
 */
export async function decideTapAudience(
  tx: Tx,
  perms: PermissionService,
  row: AnyConnectRequestRow,
): Promise<
  { audience: ConnectorAccountAudience; consented: McpServerAudience | null } | { changed: true } | null
> {
  const stored = ConnectorAccountAudience.safeParse(row.audience ?? { kind: "owner" });
  const audience: ConnectorAccountAudience = stored.success ? stored.data : { kind: "owner" };
  if (audience.kind === "owner") return { audience, consented: null };
  // ADR-0194: the company's own connection may be for others: the person confirms its address and audience on the card.
  if (row.tainted && !isOwnApiRequest(row)) return null;
  const askerId = row.askerUserId;
  const decision = await decideAccountAudience(tx, perms, { kind: "user", userId: askerId }, audience);
  if (!decision.allowed) return null;
  if (!row.serverId)
    return row.candidate?.apiDraftId && decision.audience.kind !== "bot"
      ? { audience: decision.audience, consented: null }
      : null;
  // 07.41-25 (gap A): a bot's fixed account is D-30's, decided again just above; it never widens the server (the sign-in
  // and the key path check the server holds a bot account).
  if (decision.audience.kind === "bot") {
    // 07.41-25 security review: the card was posted while the bot held no account here and never says it replaces
    // one; an account set since (on the bot's page) is never overwritten from the card: `changed_since`.
    if (await botCredentialHeld(tx, decision.audience.agentId, row.serverId)) return { changed: true };
    return { audience: decision.audience, consented: null };
  }
  const fit = await serverAudienceFit(tx, perms, {
    serverId: row.serverId,
    askerId,
    audience: decision.audience,
  });
  if (fit.kind === "refused") return null;
  // The server widening decided now must be exactly the one the card stated and its hash bound.
  const widening = wideningOf(fit);
  if (widening !== null && !sameServerAudience(widening, serverWideningOf(row.change))) return null;
  return { audience: decision.audience, consented: widening };
}

/** The public-list host and namespace the request's card showed (`ConnectStoredCandidate.unreviewed`), or null. */
export function statedUnreviewedOf(row: AnyConnectRequestRow): { host: string; publisher: string } | null {
  const candidate = ConnectStoredCandidate.safeParse(row.candidate ?? {});
  return candidate.success ? (candidate.data.unreviewed ?? null) : null;
}

/**
 * The sign-in tap (steps 1–3 above) on `requestId` with `actionHash`, as the caller: the `sign-in` route's whole body,
 * and 07.41-20's multi-select commit (R-03: the selection and the sign-in are one tap, so the choose route starts the
 * sign-in of the card its selection just produced, through exactly this decision).
 */
export async function signInFromCard(
  core: Core,
  req: FastifyRequest,
  perms: PermissionService,
  requestId: string,
  actionHash: string,
  loopback?: ConnectorLoopback,
  confirmed = false,
): Promise<ConnectSignInAnswer> {
  // 1. The decision, as the caller.
  const decided = await core.db.withTenant(tenant(req), async (tx) => {
    let loaded = await loadDecidableRequest(tx, perms, requestId, { lock: true });
    if (
      (loaded?.widget === "turn_on" || loaded?.widget === "waiting_admin") &&
      loaded.wayIn === "advanced" &&
      loaded.state === "idle" &&
      loaded.actionHash === actionHash &&
      (await advancedEnabled(tx, core)) &&
      (loaded.widget === "turn_on" || (await releaseAtTap(tx, core, requestId)))
    ) {
      loaded = await transition(tx, loaded, { widget: "sign_in", state: "idle" });
    }
    if (!loaded) throw cardNotFound();
    markDecided(req);
    // 07.41 review ME-02: a sign-in abandoned at the vendor (its flow record lapsed, so no callback can complete it)
    // fails as `vendor_cancel`, and this tap starts it afresh from there, exactly as Try again on a failed card.
    const row =
      loaded.actionHash === actionHash && signInAbandoned(loaded, loaded.updatedAt)
        ? await failConnectRequest(tx, core, loaded, "vendor_cancel")
        : loaded;
    if (!row) throw notDecidable();
    if (row.widget !== "sign_in" || (row.state !== "idle" && row.state !== "failed")) throw notDecidable();
    if (row.expiresAt && Date.parse(row.expiresAt) <= Date.now()) {
      const expired = await transition(tx, row, { widget: "sign_in", state: "expired" });
      if (expired) await updateConnectCard(tx, core, expired);
      return { kind: "expired" as const };
    }
    if (!row.actionHash || row.actionHash !== actionHash || (!row.serverId && !row.candidate?.apiDraftId))
      throw notDecidable();
    if (isOwnApiRequest(row) && !confirmed) throw confirmFirst();
    // 07.41 review ME-04: the sign-in goes only to the host the card showed (the server's address as it is now).
    if (
      (row.candidate?.draftSha256 && statedHashOf(row) !== actionHash) ||
      (row.serverId && !(await statedHostHolds(tx, row.serverId, statedUnreviewedOf(row))))
    ) {
      await failConnectRequest(tx, core, row, "not_allowed");
      return { kind: "changed" as const };
    }
    if (!(await perms.can(req, tx, "connector.connect"))) {
      await failConnectRequest(tx, core, row, "not_allowed");
      return { kind: "not_allowed" as const };
    }
    const tap = await decideTapAudience(tx, perms, row);
    if (!tap) {
      await failConnectRequest(tx, core, row, "not_allowed");
      return { kind: "not_allowed" as const };
    }
    if ("changed" in tap) {
      await failConnectRequest(tx, core, row, "not_allowed");
      return { kind: "changed" as const };
    }
    return { kind: "allowed" as const, row, audience: tap.audience, consented: tap.consented };
  });
  if (decided.kind === "expired") throw conflict(EXPIRED, "card_expired");
  if (decided.kind === "changed") throw conflict(CHANGED_SINCE, "changed_since");
  if (decided.kind === "not_allowed") throw forbidden(NOT_ALLOWED, "not_allowed");
  const { audience, consented } = decided;
  let row = decided.row;
  let discovered: ReturnType<typeof apiDiscoveredAuth> | undefined;
  if (row.candidate?.draftSha256) {
    const published = await prepareApiOAuthSignIn(
      core,
      { organizationId: row.organizationId, userId: row.askerUserId },
      { requestId: row.id, actionHash },
    );
    const ctx = tenant(req);
    const rebound = await core.db.withTenant(ctx, async (tx) => {
      const current = await loadDecidableRequest(tx, perms, row.id, { lock: true });
      if (
        !current ||
        current.serverId !== published.server.id ||
        current.actionHash !== actionHash ||
        !["idle", "failed"].includes(current.state)
      )
        throw notDecidable();
      if (!(await apiOAuthClientOf(tx, core, current.serverId))) {
        await failConnectRequest(tx, core, current, "company_app_missing");
        return null;
      }
      return current;
    });
    if (!rebound)
      throw conflict("Ask an admin to register the company app in Settings.", "company_app_missing");
    row = rebound;
    discovered = apiDiscoveredAuth(published.version);
  }

  // 2. The member sign-in (or, for a shared audience, the organization's), with the request in the flow record.
  // A delayed return must only complete the pending attempt created by this tap.
  const attemptHash =
    row.wayIn === "advanced" ? canonicalHash({ actionHash, attempt: randomToken(16) }) : actionHash;
  const apiReconnect = ConnectStoredCandidate.safeParse(row.candidate ?? {}).data?.apiReconnect;
  let started: Awaited<ReturnType<typeof startConnectSignIn>> & { discard?: () => Promise<number> };
  try {
    started =
      row.wayIn === "advanced"
        ? await startAdvancedSignIn(core, perms, {
            organizationId: row.organizationId,
            userId: row.askerUserId,
            serverId: row.serverId ?? "",
            label: row.label,
            connect: { requestId: row.id, actionHash: attemptHash },
            serverAudience: consented ?? undefined,
            audience,
            installed: installedStart(req, loopback),
          })
        : await startConnectSignIn(core, req, {
            ...(discovered ? { discovered } : {}),
            ...(apiReconnect ? { apiReconnect } : {}),
            serverId: row.serverId ?? "",
            label: row.label,
            connect: { requestId: row.id, actionHash },
            audience,
            perms,
            serverAudience: consented,
            loopback,
          });
  } catch (err) {
    if (err instanceof HttpError)
      await failRequest(core, req, row.id, failureOf(err), row.updatedAt).catch(() => {});
    throw err;
  }
  if (started.kind === "unavailable") {
    await failRequest(core, req, row.id, "not_allowed", row.updatedAt);
    throw forbidden(NOT_ALLOWED, "not_allowed");
  }

  // 3. Pending, the card's "Opening…" view and the one audit row.
  const pending = await core.db
    .withTenant(tenant(req), async (tx) => {
      // 07.42-19: preparing the sign-in took a while, so a session's card asks again before the consent stands.
      if (isSessionRequest(row) && !(await loadDecidableRequest(tx, perms, row.id))) return "gone";
      const moved = await transition(
        tx,
        row,
        { widget: "sign_in", state: "pending" },
        { station: 7, resultCode: null, actionHash: attemptHash },
      );
      if (!moved) return "moved";
      await updateConnectCard(tx, core, moved);
      await core.audit.record(tx, {
        action: "connector.connect_decided",
        resourceType: "connect_request",
        resourceId: row.id,
        ...auditTargetOf(row),
        // Ids and codes only: never the service, a label, a URL or an audience.
        metadata: { requestId: row.id, widget: "sign_in", decision: "started" },
      });
      return "started";
    })
    .catch(async (err: unknown) => {
      // The flow record must never outlive a tap that did not stand.
      await (started.discard ? started.discard() : discardConnectSignIn(core, started.authorizeUrl));
      throw err;
    });
  if (pending !== "started") {
    await (started.discard ? started.discard() : discardConnectSignIn(core, started.authorizeUrl));
    throw pending === "gone" ? cardNotFound() : notDecidable();
  }
  return { authorizeUrl: started.authorizeUrl, ...(started.flowId ? { flowId: started.flowId } : {}) };
}

export function registerConnectUserRoutes(app: App, core: Core, deps: { perms: PermissionService }): void {
  const { perms } = deps;
  app.register(
    async (raw) => {
      // Child scopes lose the Zod type provider in their inferred type; restore it.
      const scope = raw as unknown as App;
      // 07.41-16: confirm, cancel, undo and connect again (connect-confirm-routes.ts).
      registerConnectConfirmRoutes(scope, core, { perms });
      // 07.41-20: choose and the multi-select's option search (connect-choice-routes.ts).
      registerConnectChoiceRoutes(scope, core, { perms, signIn: signInFromCard });
      // 07.41-21: the sealed key field (connect-secret-route.ts), with this file's tap decision.
      registerConnectSecretRoute(scope, core, { perms, decideTap: decideTapAudience });
      scope.get(
        "/connect/:requestId",
        {
          config: {
            authz: "user" as const,
            rateLimit: {
              max: CONNECT_VIEWS_PER_MINUTE,
              timeWindow: "1 minute",
              hook: "preHandler" as const,
              keyGenerator: (r: FastifyRequest) => `connect-view:${r.auth?.userId ?? r.ip}`,
            },
          },
          onRequest: core.identity.requireUser,
          schema: {
            tags: ["work-sessions"],
            params: z.object({ requestId: Id }),
            response: { 200: ConnectCardView },
          },
        },
        async (req, reply): Promise<ConnectCardView> => {
          reply.header("cache-control", "no-store");
          const { requestId } = req.params;
          const view = await core.db.withTenant(tenant(req), (tx) =>
            sessionCardView(tx, perms, requestId, core),
          );
          if (!view) throw cardNotFound();
          markDecided(req);
          return view;
        },
      );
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
          const { actionHash, loopback, confirmed } = req.body;
          return signInFromCard(core, req, perms, req.params.requestId, actionHash, loopback, confirmed);
        },
      );
    },
    { prefix: "/api/v1" },
  );
}
