import {
  MODEL_PROXY_PROVIDER_OF_RUNTIME,
  type ModelProxyProvider,
  type ModelProxyTokenClaims,
  type ModelProxyUse,
  POOL_PROVIDER_OF_RUNTIME,
  type PoolProvider,
} from "@ocw/contracts";
import { devices, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import {
  listPoolAccounts,
  loadPoolPolicy,
  noAccountSentence,
  openPoolToken,
  type PoolAccountRow,
  storedSessionAccount,
  usableFor,
} from "../account-pool";
import { bearerValue } from "../device";
import type { PermissionService } from "../organization";
import type { ModelProxySessionPort, ProxySession } from "../work-session";

/**
 * Per-request authentication of the model proxy (07.18.1, D-04, D-05, PROXY-04; ADR-0055). Every request, in the
 * credential's own organization (`withTenant({ organizationId: claims.org, userId: null })`, so RLS hides every other
 * tenant's rows):
 *
 * 1. the bearer (`authorization: Bearer`, else `x-api-key`) verifies as a model-proxy JWT (audience, `typ`, expiry,
 *    strict claims) of a use the route accepts, for a runtime of this provider;
 * 2. the device it was sent to exists, is not revoked, announced the proxy, and the resolver allows it `device.link`
 *    (which marks the request's authorization decision);
 * 3. `use: "session"`: the session is live, on that device and runtime, on a pool account (`sessions.resolve`); its
 *    sticky account serves while it is usable, else `sessions.ensure` switches it (or answers why none can);
 *    `use: "catalog"`: the first usable account for the device in the admin's order, read-only (no rotation moved);
 * 4. the account's credential is opened inside the same short transaction, which commits before any upstream call.
 *
 * Any failure is a `ProxyRefusal` in the provider's own error envelope, before any upstream request. A refusal is
 * logged at `info` with a reason and ids only; the credential, the bearer and the headers never reach a log line.
 */

export type ProxyRefusalKind =
  | "authentication_error"
  | "rate_limit_error"
  | "not_found_error"
  | "request_too_large"
  | "invalid_request_error"
  | "api_error";

/** OpenAI's `error.code` for each refusal (plan 12 serves the OpenAI routes). */
const OPENAI_CODE: Readonly<Record<ProxyRefusalKind, string>> = {
  authentication_error: "invalid_api_key",
  rate_limit_error: "rate_limit_exceeded",
  not_found_error: "not_found",
  request_too_large: "request_too_large",
  invalid_request_error: "invalid_request",
  api_error: "server_error",
};

/** A refused proxy request: the status and the provider's error envelope the CLI shows as it would upstream's. */
export class ProxyRefusal extends Error {
  override readonly name = "ProxyRefusal";

  constructor(
    readonly provider: ModelProxyProvider,
    readonly statusCode: number,
    readonly kind: ProxyRefusalKind,
    message: string,
  ) {
    super(message);
  }

  /** Anthropic `{"type":"error","error":{type,message}}`; OpenAI `{"error":{message,type,code}}`. */
  body(): Record<string, unknown> {
    if (this.provider === "anthropic") {
      return { type: "error", error: { type: this.kind, message: this.message } };
    }
    return {
      error: {
        message: this.message,
        type: this.kind === "api_error" ? "server_error" : "invalid_request_error",
        code: OPENAI_CODE[this.kind],
      },
    };
  }
}

export function proxyRefusal(
  provider: ModelProxyProvider,
  status: number,
  kind: ProxyRefusalKind,
  message: string,
): ProxyRefusal {
  return new ProxyRefusal(provider, status, kind, message);
}

/** Sends a refusal as the provider would answer it (never cached). */
export function sendRefusal(reply: FastifyReply, refusal: ProxyRefusal): FastifyReply {
  return reply.status(refusal.statusCode).header("cache-control", "no-store").send(refusal.body());
}

/** The sentence of every authentication refusal: the CLI shows it as an auth error, so the turn fails visibly (D-05). */
const NOT_AUTHORIZED =
  "This Work Zone session's credential is not valid any more. Start or resume the session from OCW.";

/** A caller whose credential, device and session (or catalog) checks passed; no account opened. */
export interface ProxyIdentity {
  claims: ModelProxyTokenClaims;
  /** The proxied session (`use: "session"`); null for a catalog credential. */
  session: ProxySession | null;
}

/**
 * An authenticated proxy caller with the account it runs on and that account's credential. The credential lives in
 * memory only for the one upstream request: never logged, stored, returned or audited.
 */
export interface ProxyCaller extends ProxyIdentity {
  account: { id: string; label: string; provider: PoolProvider };
  credential: string;
}

export interface ProxyAuthDeps {
  core: Pick<Core, "db" | "identity" | "secrets">;
  perms: PermissionService;
  sessions: ModelProxySessionPort;
}

/** The credential a proxy request carries (`authorization: Bearer`, else `x-api-key`), or "". */
export function proxyBearer(req: Pick<FastifyRequest, "headers">): string {
  const bearer = bearerValue(req.headers);
  if (bearer) return bearer;
  const key = req.headers["x-api-key"];
  return typeof key === "string" ? key.trim() : "";
}

/** The rate-limit bucket of a request: a hash of its credential (never the credential), else the caller's address. */
export function proxyRateKey(req: FastifyRequest): string {
  const bearer = proxyBearer(req);
  return bearer ? `model-proxy:${sha256Hex(bearer).slice(0, 32)}` : `model-proxy:ip:${req.ip}`;
}

type Check = { ok: true; identity: ProxyIdentity } | { ok: false; reason: string; refusal: ProxyRefusal };

function refuse(provider: ModelProxyProvider, reason: string): Check {
  return {
    ok: false,
    reason,
    refusal: proxyRefusal(provider, 401, "authentication_error", NOT_AUTHORIZED),
  };
}

/** Steps 1-3 before the transaction: the JWT itself. */
async function verifyBearer(
  deps: ProxyAuthDeps,
  req: FastifyRequest,
  provider: ModelProxyProvider,
  uses: readonly ModelProxyUse[],
): Promise<{ claims: ModelProxyTokenClaims } | { reason: string }> {
  const bearer = proxyBearer(req);
  if (!bearer) return { reason: "missing_credential" };
  if (bearer.length > 4096) return { reason: "invalid_credential" };
  const claims = await deps.core.identity.verifyModelProxyToken(bearer);
  if (!claims) return { reason: "invalid_credential" };
  if (!uses.includes(claims.use)) return { reason: "wrong_use" };
  if (MODEL_PROXY_PROVIDER_OF_RUNTIME[claims.rt] !== provider) return { reason: "wrong_provider" };
  return { claims };
}

/** Steps 2-3 inside the credential's tenant transaction: the device, the resolver, the session. */
async function checkCaller(
  deps: ProxyAuthDeps,
  tx: Tx,
  req: FastifyRequest,
  provider: ModelProxyProvider,
  claims: ModelProxyTokenClaims,
): Promise<Check> {
  const [device] = await tx
    .select({
      ownerUserId: devices.ownerUserId,
      revokedAt: devices.revokedAt,
      modelProxy: devices.modelProxyVersion,
    })
    .from(devices)
    .where(eq(devices.id, claims.dev))
    .limit(1);
  if (!device || device.revokedAt) return refuse(provider, "device_unavailable");
  if (device.modelProxy === null) return refuse(provider, "device_without_proxy");
  req.device = { deviceId: claims.dev, organizationId: claims.org, ownerUserId: device.ownerUserId };
  if (!(await deps.perms.can(req, tx, "device.link"))) return refuse(provider, "device_link_denied");
  if (claims.use === "catalog") {
    // A catalog credential names its own device.
    if (claims.sub !== claims.dev) return refuse(provider, "catalog_subject");
    return { ok: true, identity: { claims, session: null } };
  }
  const session = await deps.sessions.resolve(tx, claims);
  if (!session) return refuse(provider, "session_not_live");
  return { ok: true, identity: { claims, session } };
}

/**
 * A catalog credential's account (`GET /v1/models` only): the first account in the admin's order that may serve the
 * Work Zone on this proxy device now. Read-only: no `selectAccount`, no rotation state moved, no write.
 */
async function catalogAccount(tx: Tx, claims: ModelProxyTokenClaims): Promise<PoolAccountRow | null> {
  const provider = POOL_PROVIDER_OF_RUNTIME[claims.rt];
  const [rows, policy] = await Promise.all([listPoolAccounts(tx, provider), loadPoolPolicy(tx, provider)]);
  const ctx = {
    deviceId: claims.dev,
    consumer: "work_zone" as const,
    scope: policy.scope,
    modelProxy: true,
    now: new Date(),
  };
  return (
    rows.find((r) => usableFor(r, ctx) && storedSessionAccount(r, { modelProxy: true })?.kind === "proxy") ??
    null
  );
}

/** The account's upstream credential, opened server-side; null = it does not open. Plan 12 adds `openai`. */
async function openCredential(
  core: ProxyAuthDeps["core"],
  tx: Tx,
  provider: ModelProxyProvider,
  row: PoolAccountRow,
): Promise<string | null> {
  switch (provider) {
    case "anthropic":
      return openPoolToken(tx, core.secrets, row);
    case "openai":
      return null;
  }
}

function logRefusal(req: FastifyRequest, reason: string, claims: ModelProxyTokenClaims | null): void {
  req.log.info(
    {
      reason,
      sessionId: claims?.use === "session" ? claims.sub : null,
      deviceId: claims?.dev ?? null,
    },
    "model proxy request refused",
  );
}

/**
 * Steps 1-3 only (no account, no credential): for `HEAD /api/hello`, the CLI's startup probe, which never reaches
 * upstream and must never switch an account.
 */
export async function identifyProxyCaller(
  deps: ProxyAuthDeps,
  req: FastifyRequest,
  provider: ModelProxyProvider,
  uses: readonly ModelProxyUse[],
): Promise<ProxyIdentity | ProxyRefusal> {
  const verified = await verifyBearer(deps, req, provider, uses);
  if ("reason" in verified) {
    logRefusal(req, verified.reason, null);
    return proxyRefusal(provider, 401, "authentication_error", NOT_AUTHORIZED);
  }
  const { claims } = verified;
  const check = await deps.core.db.withTenant({ organizationId: claims.org, userId: null }, (tx) =>
    checkCaller(deps, tx, req, provider, claims),
  );
  if (!check.ok) {
    logRefusal(req, check.reason, claims);
    return check.refusal;
  }
  return check.identity;
}

/**
 * Steps 1-4: the caller, the account it runs on now and that account's credential, or the refusal. One short tenant
 * transaction; it commits (with a switch `ensure` made, if any) before this returns.
 */
export async function authenticateProxyRequest(
  deps: ProxyAuthDeps,
  req: FastifyRequest,
  provider: ModelProxyProvider,
  uses: readonly ModelProxyUse[],
): Promise<ProxyCaller | ProxyRefusal> {
  const verified = await verifyBearer(deps, req, provider, uses);
  if ("reason" in verified) {
    logRefusal(req, verified.reason, null);
    return proxyRefusal(provider, 401, "authentication_error", NOT_AUTHORIZED);
  }
  const { claims } = verified;
  const outcome = await deps.core.db.withTenant(
    { organizationId: claims.org, userId: null },
    async (tx): Promise<{ caller: ProxyCaller } | { reason: string; refusal: ProxyRefusal }> => {
      const check = await checkCaller(deps, tx, req, provider, claims);
      if (!check.ok) return check;
      const { session } = check.identity;
      let row: PoolAccountRow | null;
      if (session) {
        if (session.usable && session.account) {
          row = session.account;
        } else {
          // The sticky account cannot serve: the one account rule (switch + line + audit, or why none can).
          const ensured = await deps.sessions.ensure(tx, session.sessionId);
          if ("none" in ensured) {
            return {
              reason: "no_account",
              refusal: proxyRefusal(provider, 429, "rate_limit_error", ensured.message),
            };
          }
          row = ensured.row;
        }
      } else {
        row = await catalogAccount(tx, claims);
      }
      if (!row) {
        return {
          reason: "no_account",
          refusal: proxyRefusal(provider, 429, "rate_limit_error", noAccountSentence(null)),
        };
      }
      const credential = await openCredential(deps.core, tx, provider, row);
      if (!credential) {
        return {
          reason: "credential_unavailable",
          refusal: proxyRefusal(provider, 429, "rate_limit_error", noAccountSentence(null)),
        };
      }
      return {
        caller: {
          ...check.identity,
          account: { id: row.id, label: row.label, provider: row.provider },
          credential,
        },
      };
    },
  );
  if ("caller" in outcome) return outcome.caller;
  logRefusal(req, outcome.reason, claims);
  return outcome.refusal;
}
