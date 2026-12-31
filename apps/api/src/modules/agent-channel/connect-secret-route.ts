import {
  ConnectDecisionAnswer,
  type ConnectErrorCode,
  ConnectorAccountAudience,
  ConnectSecretBody,
  Id,
  type McpServerAudience,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, type Core, tenant } from "../../core";
import { conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import {
  connectApiAccount,
  isConnectKeyValue,
  saveApiConnectorDraft,
  saveConnectSecret,
} from "../connectors";
import type { PermissionService } from "../organization";
import { completeConnectRequest, failConnectRequest, failureOf } from "./connect-complete";
import { loadDecidableRequest } from "./connect-origin";
import {
  type AnyConnectRequestRow,
  actionHashOf,
  auditTargetOf,
  ConnectStoredCandidate,
  confirmFirst,
  isOwnApiRequest,
  loadAnyConnectRequest,
  serverWideningOf,
  transition,
} from "./connect-requests";
import { updateConnectCard } from "./connect-view";
import { statedHostHolds } from "./public-list";

/**
 * Phase 07.41-21 (D-02 station 7, D-03 W3, D-05, Pitfall 5; CC-11, CC-12; T-07.41-21-01 … -05): the sealed key field.
 * `POST /api/v1/connect/:requestId/secret {actionHash, value}` is the asker's own browser call on their `secret` card.
 *
 * 1. Before anything is read: the value, trimmed, is 1 to 4,096 characters without a line break or other control
 *    character (else 400 `invalid_key`, the same answer for every shape; nothing reaches the service).
 * 2. One tenant transaction as the caller: the request (404 when not theirs: owner-only RLS), the secret widget in
 *    state idle or failed and the same hash (else 409 `card_not_decidable`), not expired (else 409 `card_expired`),
 *    the address and audience confirmed for the company's own connection (ADR-0194; else 400 `confirm_first`),
 *    `connector.connect` decided again, the server still at the host the card showed (07.41 review ME-04,
 *    `statedHostHolds`: else the card fails and 409 `changed_since`, nothing is sent), and the card's audience decided
 *    again (`decideTap`: a team, people or the
 *    company must still be allowed, and the server's widening must still be exactly the one the card stated). A
 *    refusal fails the card with `not_allowed` (403). Otherwise the request moves to pending (a second key waits).
 * 3. `saveConnectSecret` (connectors): the key lists the server's tools through egress, outside any transaction; only
 *    if it works is it sealed through 07.40's writer with that audience, the server widened in the same transaction,
 *    and the card completed there too (`completeConnectRequest`: the receipt with Undo and the bot's `connected` card
 *    action, so the turn continues), with one `connector.connect_decided {widget: "secret", decision: "saved"}`.
 *    A key the service refuses stores nothing: the card fails with `key_rejected` (retryable: posting a new key works)
 *    and the route answers 409 `key_rejected`, audited `decision: "rejected"`.
 *
 * The value is a local of this handler and of `saveConnectSecret` alone. It is never logged (the app logger redacts
 * `req.body.value`; this route's serializers carry the method, the route and codes only), never in an answer (the
 * route's error handler turns every validation, parsing or size error into a fixed body, so nothing ever echoes the
 * body), never audited, never in the request row, the card, Redis, realtime or the cell.
 */

/** Taps per member and minute, like the other connect routes (each one may reach the service once). */
const SECRET_TAPS_PER_MINUTE = 20;
const CARD_NOT_FOUND = "Card not found";
const NOT_DECIDABLE = "This card can't do that";
const EXPIRED = "This card expired. Ask again to connect.";
const NOT_ALLOWED = "You can't do this anymore. Ask an admin if you need it.";
const CHANGED_SINCE = "This service changed since the card was posted. Ask again to connect.";
const INVALID_KEY = "Paste the key on one line, up to 4,096 characters.";
const KEY_REJECTED = "That key didn't work. Copy it again and paste it here.";

const cardNotFound = () => notFound(CARD_NOT_FOUND, "card_not_found");
const notDecidable = () => conflict(NOT_DECIDABLE, "card_not_decidable");
const invalidKey = () => new HttpError(400, "invalid_key", INVALID_KEY);

/** The tap's audience decision (connect-routes.ts' `decideTapAudience`), injected so this file imports no route file. */
export type DecideTap = (
  tx: Tx,
  perms: PermissionService,
  row: AnyConnectRequestRow,
) => Promise<
  { audience: ConnectorAccountAudience; consented: McpServerAudience | null } | { changed: true } | null
>;

/**
 * The route's log serializers: the request as its method and route alone (never a body, a header or a query), the
 * response as its status, an error as its type and code (never a message, which may quote what was parsed).
 */
const SECRET_LOG_SERIALIZERS = {
  req: (req: FastifyRequest) => ({ method: req.method, url: "/api/v1/connect/:requestId/secret" }),
  res: (reply: FastifyReply) => ({ statusCode: reply.statusCode }),
  err: (err: FastifyError) => ({
    type: err?.name ?? "Error",
    code: (err as { code?: string })?.code ?? null,
    statusCode: err?.statusCode ?? null,
  }),
  body: () => "[redacted]",
  value: () => "[redacted]",
};

/** The route option carrying `SECRET_LOG_SERIALIZERS` (spread in: Fastify's shorthand typings do not list it). */
const ROUTE_LOGGING = { logSerializers: SECRET_LOG_SERIALIZERS };

/**
 * The route's error handler: the app's own `HttpError`s (fixed messages written here and in the decisions) go on to the
 * app's error handler unchanged; anything else below 500 (schema validation, a body that is not JSON, too large) is a
 * fixed 400/413 `invalid_key`, so no answer or log line can quote the body. A 429 keeps its status and code.
 */
async function secretErrorHandler(
  err: FastifyError,
  _req: FastifyRequest,
  _reply: FastifyReply,
): Promise<never> {
  if (err instanceof HttpError) throw err;
  const status = typeof err.statusCode === "number" ? err.statusCode : 500;
  if (status === 429)
    throw new HttpError(429, "rate_limited", "Too many tries. Wait a minute and try again.");
  if (status === 413) throw new HttpError(413, "invalid_key", INVALID_KEY);
  if (status >= 400 && status < 500) throw invalidKey();
  throw new HttpError(500, "internal", "Something went wrong");
}

/**
 * The action hash of exactly what the stored request's card states (`actionHashOf` over the request, server, label,
 * audience, way in, the server widening in `change` and the public-list host in `candidate`), as `cardStep` minted it.
 */
export function statedHashOf(row: AnyConnectRequestRow): string {
  const audience = ConnectorAccountAudience.safeParse(row.audience);
  const candidate = ConnectStoredCandidate.safeParse(row.candidate ?? {});
  return actionHashOf({
    requestId: row.id,
    serverId: row.candidate?.publishedFromDraft ? null : row.serverId,
    label: row.label,
    audience: audience.success ? audience.data : null,
    wayIn: row.wayIn,
    serverAudience: serverWideningOf(row.change),
    draftSha256: candidate.data?.draftSha256,
    apiReconnect: candidate.data?.apiReconnect,
    apiAgain: candidate.data?.apiAgain,
    unreviewed: candidate.success ? (candidate.data.unreviewed ?? null) : null,
  });
}

/** Fails an open request with `code` in its own transaction (the refusal that follows must not roll it back). */
async function failRequest(core: Core, req: FastifyRequest, requestId: string, code: ConnectErrorCode) {
  await core.db.withTenant(tenant(req), async (tx) => {
    const row = await loadAnyConnectRequest(tx, requestId, { lock: true });
    if (row) await failConnectRequest(tx, core, row, code);
  });
}

/** One `connector.connect_decided` row: ids and codes only (never a key, a label, a service, a URL or an audience). */
async function auditDecided(core: Core, tx: Tx, row: AnyConnectRequestRow, decision: "saved" | "rejected") {
  await core.audit.record(tx, {
    action: "connector.connect_decided",
    resourceType: "connect_request",
    resourceId: row.id,
    ...auditTargetOf(row),
    metadata: { requestId: row.id, widget: "secret", decision },
  });
}

export function registerConnectSecretRoute(
  scope: App,
  core: Core,
  deps: { perms: PermissionService; decideTap: DecideTap },
): void {
  const { perms, decideTap } = deps;
  scope.post(
    "/connect/:requestId/secret",
    {
      config: {
        authz: "user" as const,
        rateLimit: {
          max: SECRET_TAPS_PER_MINUTE,
          timeWindow: "1 minute",
          hook: "preHandler" as const,
          keyGenerator: (r: FastifyRequest) => `connect-secret:${r.auth?.userId ?? r.ip}`,
        },
      },
      onRequest: core.identity.requireUser,
      logLevel: "info",
      // Fastify applies a route's `logSerializers` to its request logger; its route typings omit the option.
      ...ROUTE_LOGGING,
      errorHandler: secretErrorHandler,
      // A key, a hash and a little JSON: nothing bigger is ever parsed.
      bodyLimit: 16 * 1024,
      schema: {
        tags: ["chat"],
        params: z.object({ requestId: Id }),
        body: ConnectSecretBody,
        response: { 200: ConnectDecisionAnswer },
      },
    },
    async (req, reply): Promise<ConnectDecisionAnswer> => {
      reply.header("cache-control", "no-store");
      const { requestId } = req.params;
      const { actionHash } = req.body;
      // 1. The value's shape, before anything is read or sent.
      if (/[\r\n]/u.test(req.body.value)) throw invalidKey();
      const value = req.body.value.trim();
      if (!isConnectKeyValue(value)) throw invalidKey();

      // 2. The decision, as the caller; the request moves to pending.
      const decided = await core.db.withTenant(tenant(req), async (tx) => {
        const row = await loadDecidableRequest(tx, perms, requestId, { lock: true });
        if (!row) throw cardNotFound();
        markDecided(req);
        if (row.widget !== "secret" || (row.state !== "idle" && row.state !== "failed")) throw notDecidable();
        if (row.expiresAt && Date.parse(row.expiresAt) <= Date.now()) {
          const expired = await transition(tx, row, { widget: "secret", state: "expired" });
          if (expired) await updateConnectCard(tx, core, expired);
          return { kind: "expired" as const };
        }
        if (!row.actionHash || row.actionHash !== actionHash || (!row.serverId && !row.candidate?.apiDraftId))
          throw notDecidable();
        if (isOwnApiRequest(row) && req.body.confirmed !== true) throw confirmFirst();
        // 07.41-21 review: the hash must bind everything the card states and the save does (the audience, a server
        // widening, a public-list host), so a widening the card never showed, or a stale one, is refused.
        if (actionHash !== statedHashOf(row)) {
          await failConnectRequest(tx, core, row, "not_allowed");
          return { kind: "not_allowed" as const };
        }
        // 07.41 review ME-04: the key goes only to the host the card showed (the server's address as it is now).
        const candidate = ConnectStoredCandidate.safeParse(row.candidate ?? {});
        const stated = candidate.success ? (candidate.data.unreviewed ?? null) : null;
        if (row.serverId && !(await statedHostHolds(tx, row.serverId, stated))) {
          await failConnectRequest(tx, core, row, "not_allowed");
          return { kind: "changed" as const };
        }
        if (!(await perms.can(req, tx, "connector.connect"))) {
          await failConnectRequest(tx, core, row, "not_allowed");
          return { kind: "not_allowed" as const };
        }
        const tap = await decideTap(tx, perms, row);
        if (!tap) {
          await failConnectRequest(tx, core, row, "not_allowed");
          return { kind: "not_allowed" as const };
        }
        if ("changed" in tap) {
          // 07.41-25 security review: the bot got an account since the card was posted; never replaced from here.
          await failConnectRequest(tx, core, row, "not_allowed");
          return { kind: "changed" as const };
        }
        const pending = await transition(
          tx,
          row,
          { widget: "secret", state: "pending" },
          { station: 7, resultCode: null },
        );
        if (!pending) throw notDecidable();
        await updateConnectCard(tx, core, pending);
        return { kind: "allowed" as const, row: pending, ...tap };
      });
      if (decided.kind === "expired") throw conflict(EXPIRED, "card_expired");
      if (decided.kind === "changed") throw conflict(CHANGED_SINCE, "changed_since");
      if (decided.kind === "not_allowed") throw forbidden(NOT_ALLOWED, "not_allowed");
      const { row, audience, consented } = decided;
      const userId = row.askerUserId;
      const hash = row.actionHash ?? actionHash;

      // 3. Checked, sealed and completed (connectors' writer; the card completion runs in its sealing transaction).
      let saved: Awaited<ReturnType<typeof saveConnectSecret>>;
      try {
        const complete = async (
          tx: Tx,
          accountId: string,
          accountVersion: string,
          serverId = row.serverId ?? "",
        ) => {
          await completeConnectRequest(tx, core, perms, {
            requestId: row.id,
            actionHash: hash,
            userId,
            serverId,
            accountId,
            accountVersion,
            providerLabel: null,
          });
          const done = await loadAnyConnectRequest(tx, row.id);
          if (done?.state !== "done" || done.accountId !== accountId) return false;
          await auditDecided(core, tx, row, "saved");
          return true;
        };
        if (row.candidate?.draftSha256) {
          const save = row.serverId ? connectApiAccount : saveApiConnectorDraft;
          saved = await save(
            core,
            { organizationId: row.organizationId, userId },
            { requestId, actionHash, consented, value, complete },
          );
        } else {
          saved = await saveConnectSecret(core, perms, {
            ctx: tenant(req),
            serverId: row.serverId ?? "",
            label: row.label,
            audience,
            consented,
            value,
            complete,
          });
        }
      } catch (err) {
        // A code only: the card can be tried again; the error itself goes on (never carrying the key).
        await failRequest(core, req, row.id, failureOf(err)).catch(() => {});
        throw err;
      }
      if (saved.kind === "saved") return { ok: true };
      if (saved.kind === "rejected") {
        await core.db.withTenant(tenant(req), async (tx) => {
          const current = await loadAnyConnectRequest(tx, row.id, { lock: true });
          if (!current) return;
          const failed = await failConnectRequest(tx, core, current, "key_rejected");
          if (failed) await auditDecided(core, tx, current, "rejected");
        });
        throw conflict(KEY_REJECTED, "key_rejected");
      }
      if (saved.kind === "unavailable") {
        await failRequest(core, req, row.id, "not_allowed");
        throw forbidden(NOT_ALLOWED, "not_allowed");
      }
      if (saved.kind === "changed") {
        await failRequest(core, req, row.id, "not_allowed");
        throw conflict(CHANGED_SINCE, "changed_since");
      }
      // Moved meanwhile (the card lapsed or another decision won): nothing was stored; an open card can be tried again.
      await failRequest(core, req, row.id, "service_down").catch(() => {});
      throw notDecidable();
    },
  );
}
