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
import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import {
  listPoolAccounts,
  loadPoolPolicy,
  noAccountSentence,
  openPoolToken,
  type PoolAccountRow,
  PoolCredentialUnavailableError,
  serverChatgptAccessToken,
  storedSessionAccount,
  usableFor,
} from "../account-pool";
import { bearerValue } from "../device";
import type { PermissionService } from "../organization";
import type { ModelProxySessionPort, ProxyRefusalReason, ProxySession } from "../work-session";
import type { AccountVerdict } from "./limits";

declare module "fastify" {
  interface FastifyRequest {
    /**
     * The verified model-proxy claims of this request, set only by the proxy scope's `onRequest` hook
     * (`proxyCredentialHook`) before the body is read; absent everywhere else.
     */
    modelProxyClaims?: ModelProxyTokenClaims;
  }
}

/**
 * Per-request authentication of the model proxy (07.18.1, D-04, D-05, PROXY-04; ADR-0057). Every request, in the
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
 * 4. the account's credential: Anthropic's setup-token is opened inside the same short transaction; a server-held
 *    ChatGPT account's access token is asked of `serverChatgptAccessToken` only after that transaction committed (it
 *    refreshes under its own lock and transactions, D-03). Either way no transaction is open across the upstream call.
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

/** OpenAI's `error.code` for each refusal (unless the refusal names its own). */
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
    /** OpenAI's `error.code` when it is not the kind's own (e.g. `upstream_unavailable`). */
    readonly openaiCode: string | null = null,
    /** ADR-0178: asking again answers the same, so the CLI ends the turn now and the platform decides how it goes on. */
    readonly final = false,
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
        code: this.openaiCode ?? OPENAI_CODE[this.kind],
      },
    };
  }
}

export function proxyRefusal(
  provider: ModelProxyProvider,
  status: number,
  kind: ProxyRefusalKind,
  message: string,
  openaiCode: string | null = null,
): ProxyRefusal {
  return new ProxyRefusal(provider, status, kind, message, openaiCode);
}

/** The sentence of a 429 from the proxy's own per-credential rate limit. */
export const PROXY_RATE_LIMITED = "Too many requests to the model proxy. Try again shortly.";

/**
 * The refusal a 4xx/5xx thrown inside a provider scope becomes (body limit, rate limit, unknown path, a bug): the
 * provider's own envelope, never the API's `{ error: { code } }`.
 */
export function refusalOfError(provider: ModelProxyProvider, err: FastifyError | Error): ProxyRefusal {
  if (err instanceof ProxyRefusal) return err;
  const status = err instanceof HttpError ? err.statusCode : ((err as FastifyError).statusCode ?? 500);
  if (status === 413) {
    return proxyRefusal(provider, 413, "request_too_large", "The request is larger than 32 MB.");
  }
  if (status === 429) return proxyRefusal(provider, 429, "rate_limit_error", PROXY_RATE_LIMITED);
  if (status === 404) return proxyRefusal(provider, 404, "not_found_error", "Not found.");
  if (status < 500) return proxyRefusal(provider, status, "invalid_request_error", "Invalid request.");
  return proxyRefusal(provider, 500, "api_error", "Internal error in the model proxy.");
}

/** Sends a refusal as the provider would answer it (never cached). */
export function sendRefusal(reply: FastifyReply, refusal: ProxyRefusal): FastifyReply {
  if (refusal.final) reply.header("x-should-retry", "false");
  return reply.status(refusal.statusCode).header("cache-control", "no-store").send(refusal.body());
}

/** A credential that proves nothing (missing, not ours, another use or provider): no session is named. */
const NOT_AUTHORIZED = "This request carries no valid Work Zone credential.";
const LOST = "This session may no longer use the model here: its access or its place changed.";

/**
 * ADR-0178: what the CLI shows for each refusal of a session's credential. Each says what happened; what the platform
 * then does (it goes on by itself, or a new message is needed) is on the session, not in the CLI's error.
 */
const REFUSAL_TEXT: Readonly<Partial<Record<ProxyRefusalReason, string>>> = {
  session_ended: "This session has ended.",
  credential_expired: "This session's sign-in expired. Tandem renews it for the next turn.",
  epoch_changed: "This session has a new owner. Its next turn starts with a new sign-in.",
  account_moved: "This session no longer runs on a pool account. Its next turn uses its new sign-in.",
  turns_overlap: "Two turns were running at once. The next turn starts with a new sign-in.",
  turn_changed: "This turn changed hands. The next turn starts with a new sign-in.",
  turn_not_proxied: "This turn does not use a pool account.",
  turn_ended: "This turn has ended, so the work it left running can no longer use the model.",
  author_not_allowed: "The person who asked for this work may no longer run it here.",
  folder_closed: "This folder session has closed.",
};

/** How long after its expiry a credential is still read, for the turn it already serves (`executionOf`). */
export const EXPIRED_CREDENTIAL_SECONDS = 7 * 24 * 3600;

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
  /** The whole core: a server-held ChatGPT account's refresh uses its Redis lock, audit and realtime (D-03). */
  core: Core;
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

/**
 * The rate-limit bucket of a request (review CR-01): the verified claims' organization, device and subject (the
 * session, or the device for a catalog credential), so every credential minted for one session shares one bucket and
 * an unverified bearer never gets a bucket of its own; the caller's address only if no claims were verified (the
 * scope's `onRequest` hook refuses those before the limiter runs).
 */
export function proxyRateKey(req: FastifyRequest): string {
  const c = req.modelProxyClaims;
  return c ? `model-proxy:${c.org}:${c.dev}:${c.sub}` : `model-proxy:ip:${req.ip}`;
}

type Check = { ok: true; identity: ProxyIdentity } | { ok: false; reason: string; refusal: ProxyRefusal };

function refuse(provider: ModelProxyProvider, reason: string, message = LOST): Check {
  return {
    ok: false,
    reason,
    refusal: new ProxyRefusal(provider, 401, "authentication_error", message, null, true),
  };
}

/**
 * Step 1 alone, no database: the bearer verifies as a model-proxy JWT (signature against the in-process JWKS copy,
 * audience, `typ`, expiry with ADR-0178's margin, strict claims).
 */
async function verifyProxyCredential(
  core: Pick<Core, "identity">,
  req: FastifyRequest,
): Promise<{ claims: ModelProxyTokenClaims } | { reason: string }> {
  const bearer = proxyBearer(req);
  if (!bearer) return { reason: "missing_credential" };
  if (bearer.length > 4096) return { reason: "invalid_credential" };
  const claims = await core.identity.verifyModelProxyToken(bearer, EXPIRED_CREDENTIAL_SECONDS);
  if (!claims) return { reason: "invalid_credential" };
  // Only a session's credential outlives its expiry, and only for a turn it already serves (decided with the session).
  if (claims.use !== "session" && claims.exp * 1000 <= Date.now()) return { reason: "credential_expired" };
  return { claims };
}

/**
 * The proxy scope's `onRequest` hook (review CR-01): runs before the route's rate limit and before Fastify reads the
 * body, so a caller without a valid server-signed credential gets the provider's 401 without the API ever buffering
 * its (up to 32 MiB) body or holding a rate-limit bucket for it. The verified claims are kept on the request for the
 * rate-limit key and the handler (`verifyBearer`); the full per-request check (device, resolver, session, D-05) still
 * runs in the handler.
 */
export function proxyCredentialHook(
  core: Pick<Core, "identity">,
  provider: ModelProxyProvider,
): (req: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined> {
  return async (req, reply) => {
    const verified = await verifyProxyCredential(core, req);
    if ("reason" in verified) {
      logRefusal(req, verified.reason, null);
      return sendRefusal(reply, proxyRefusal(provider, 401, "authentication_error", NOT_AUTHORIZED));
    }
    req.modelProxyClaims = verified.claims;
    return undefined;
  };
}

/** Steps 1-3 before the transaction: the JWT itself (already verified by the scope's hook), its use and provider. */
async function verifyBearer(
  deps: ProxyAuthDeps,
  req: FastifyRequest,
  provider: ModelProxyProvider,
  uses: readonly ModelProxyUse[],
): Promise<{ claims: ModelProxyTokenClaims } | { reason: string }> {
  let claims = req.modelProxyClaims;
  if (!claims) {
    const verified = await verifyProxyCredential(deps.core, req);
    if ("reason" in verified) return verified;
    claims = verified.claims;
  }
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
  generating: boolean,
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
  const session = await deps.sessions.resolve(tx, claims, generating);
  if ("refused" in session) {
    if (generating) await deps.sessions.refused(tx, claims.sub, session.refused);
    return refuse(provider, session.refused, REFUSAL_TEXT[session.refused]);
  }
  // A session on a device's own sign-in slot (a 07.18 Codex session) or a cell profile never runs through the proxy.
  if (session.account && storedSessionAccount(session.account, { modelProxy: true })?.kind !== "proxy") {
    return refuse(provider, "account_not_proxied");
  }
  return { ok: true, identity: { claims, session } };
}

/**
 * A catalog credential's account (`GET /v1/models` only): the first account in the admin's order that may serve the
 * Work Zone on this proxy device now. Read-only: no `selectAccount`, no rotation state moved, no write.
 */
async function catalogAccount(tx: Tx, claims: ModelProxyTokenClaims): Promise<PoolAccountRow | null> {
  const provider = POOL_PROVIDER_OF_RUNTIME[claims.rt];
  const rows = await listPoolAccounts(tx, provider);
  const policy = await loadPoolPolicy(tx, provider);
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

type Refused = { reason: string; refusal: ProxyRefusal };

/** The ChatGPT sign-in service was unreachable: Codex retries a 503 as a passing outage. */
const CHATGPT_UNAVAILABLE = "The ChatGPT sign-in service could not be reached. Try again shortly.";

/**
 * A server-held ChatGPT account's access token (D-03, D-09), asked of `serverChatgptAccessToken` after the proxy's
 * tenant transaction committed (never inside it: the refresh takes its own lock and transactions). The server is the
 * only refresher, so concurrent requests near expiry cause one refresh. An account that needs a new sign-in (its grant
 * died just now) moves the session on once through `sessions.ensure` (switch, line and audit as a turn's dispatch), or
 * a catalog credential to the next usable account, as does one that was removed; an issuer outage is a 503 and changes
 * nothing.
 */
async function openServerChatgpt(
  deps: ProxyAuthDeps,
  identity: ProxyIdentity,
  first: PoolAccountRow,
): Promise<{ row: PoolAccountRow; credential: string } | Refused> {
  const { claims, session } = identity;
  const noAccount = (message: string = noAccountSentence(null)): Refused => ({
    reason: "no_account",
    refusal: proxyRefusal("openai", 429, "rate_limit_error", message),
  });
  let row = first;
  for (let attempt = 0; ; attempt++) {
    if (row.kind !== "server_chatgpt") return noAccount();
    try {
      const credential = await serverChatgptAccessToken(deps.core, {
        organizationId: claims.org,
        accountId: row.id,
      });
      return { row, credential };
    } catch (err) {
      if (!(err instanceof PoolCredentialUnavailableError)) throw err;
      if (err.reason === "transient") {
        return {
          reason: "credential_transient",
          refusal: proxyRefusal("openai", 503, "api_error", CHATGPT_UNAVAILABLE, "upstream_unavailable"),
        };
      }
      // needs_sign_in, or removed just now: the one account rule, once (another usable account, or why none can serve).
      if (attempt > 0) return noAccount();
      const next = await deps.core.db.withTenant(
        { organizationId: claims.org, userId: null },
        async (tx): Promise<PoolAccountRow | Refused> => {
          if (!session) return (await catalogAccount(tx, claims)) ?? noAccount();
          const ensured = await deps.sessions.ensure(tx, session.sessionId);
          return "none" in ensured ? noAccount(ensured.message) : ensured.row;
        },
      );
      if ("refusal" in next) return next;
      if (next.id === row.id) return noAccount();
      row = next;
    }
  }
}

/** The refusals that say no account can serve this request now. */
const WITHOUT_ACCOUNT: ReadonlySet<string> = new Set(["no_account", "credential_unavailable"]);

/**
 * ADR-0178: a generation refused because no account can serve: the running turn notes it (it waits and goes on by
 * itself once one can), and the CLI is told so instead of asking again for minutes.
 */
async function noteWithoutAccount(
  deps: ProxyAuthDeps,
  provider: ModelProxyProvider,
  claims: ModelProxyTokenClaims,
  refused: Refused,
): Promise<ProxyRefusal> {
  if (claims.use !== "session" || !WITHOUT_ACCOUNT.has(refused.reason)) return refused.refusal;
  await deps.core.db.withTenant({ organizationId: claims.org, userId: null }, (tx) =>
    deps.sessions.refused(tx, claims.sub, "no_account"),
  );
  const { statusCode, kind, message } = refused.refusal;
  return new ProxyRefusal(
    provider,
    statusCode,
    kind,
    `${message} This session goes on by itself when an account is ready.`,
    null,
    true,
  );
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
    checkCaller(deps, tx, req, provider, claims, false),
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
  /** A generation route: it needs a turn that pays for it (a model list or a token count does not). */
  generating: boolean,
): Promise<ProxyCaller | ProxyRefusal> {
  const verified = await verifyBearer(deps, req, provider, uses);
  if ("reason" in verified) {
    logRefusal(req, verified.reason, null);
    return proxyRefusal(provider, 401, "authentication_error", NOT_AUTHORIZED);
  }
  const { claims } = verified;
  const outcome = await deps.core.db.withTenant(
    { organizationId: claims.org, userId: null },
    async (
      tx,
    ): Promise<{ identity: ProxyIdentity; row: PoolAccountRow; credential: string | null } | Refused> => {
      const check = await checkCaller(deps, tx, req, provider, claims, generating);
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
      if (provider === "openai") return { identity: check.identity, row, credential: null };
      const credential = await openPoolToken(tx, deps.core.secrets, row);
      if (!credential) {
        return {
          reason: "credential_unavailable",
          refusal: proxyRefusal(provider, 429, "rate_limit_error", noAccountSentence(null)),
        };
      }
      return { identity: check.identity, row, credential };
    },
  );
  if ("refusal" in outcome) {
    logRefusal(req, outcome.reason, claims);
    return generating ? noteWithoutAccount(deps, provider, claims, outcome) : outcome.refusal;
  }
  const { identity, row, credential } = outcome;
  if (credential !== null) return callerOn(identity, row, credential);
  // The tenant transaction above has committed: the ChatGPT token is had (and refreshed) outside it.
  const opened = await openCredential(deps, identity, provider, row);
  if ("refusal" in opened) {
    logRefusal(req, opened.reason, claims);
    return generating ? noteWithoutAccount(deps, provider, claims, opened) : opened.refusal;
  }
  return opened;
}

/** The caller on `row` with its opened credential (the session, if any, now runs on `row`). */
function callerOn(identity: ProxyIdentity, row: PoolAccountRow, credential: string): ProxyCaller {
  const session =
    identity.session && identity.session.poolAccountId !== row.id
      ? { ...identity.session, poolAccountId: row.id, account: row, usable: true }
      : identity.session;
  return {
    claims: identity.claims,
    session,
    account: { id: row.id, label: row.label, provider: row.provider },
    credential,
  };
}

/**
 * The credential of `row` for an already authenticated caller, with no transaction held by the caller (07.18.1-16):
 * Anthropic's setup-token opened in its own short tenant transaction; a server-held ChatGPT account's access token
 * through `openServerChatgpt` (its refresh takes its own lock and transactions, D-03). The credential lives in memory
 * for the one upstream request only.
 */
export async function openCredential(
  deps: ProxyAuthDeps,
  identity: ProxyIdentity,
  provider: ModelProxyProvider,
  row: PoolAccountRow,
): Promise<ProxyCaller | Refused> {
  if (provider === "openai") {
    const opened = await openServerChatgpt(deps, identity, row);
    if ("refusal" in opened) return opened;
    return callerOn(identity, opened.row, opened.credential);
  }
  const credential = await deps.core.db.withTenant(
    { organizationId: identity.claims.org, userId: null },
    (tx) => openPoolToken(tx, deps.core.secrets, row),
  );
  if (!credential) {
    return {
      reason: "credential_unavailable",
      refusal: proxyRefusal(provider, 429, "rate_limit_error", noAccountSentence(null)),
    };
  }
  return callerOn(identity, row, credential);
}

/**
 * The upstream said the caller's account reached its plan limit or holds a dead credential (07.18.1-16, D-09,
 * PROXY-05): the session port cools or retires it in one short tenant transaction (the server-side
 * `onAccountLimited`: `markLimited` / `markNeedsSignIn`, then with `move` the one account rule, `ensureAccount`, with
 * its switch line and audit), committed before the next account's credential is opened. The answer is the caller on the
 * session's next account, or null: a catalog credential, `move` false (the switch cap), no account left, or one whose
 * credential would not open; the upstream answer then passes through. Logs ids, the verdict and the reason only.
 */
export async function failOverProxyCaller(
  deps: ProxyAuthDeps,
  req: FastifyRequest,
  provider: ModelProxyProvider,
  caller: ProxyCaller,
  verdict: AccountVerdict,
  move: boolean,
  /** The limit cut an answer already under way (`ProxyLimitedInput.cut`). */
  cut = false,
): Promise<ProxyCaller | null> {
  const session = caller.session;
  if (!session) return null;
  const result = await deps.core.db.withTenant({ organizationId: caller.claims.org, userId: null }, (tx) =>
    deps.sessions.limited(tx, {
      sessionId: session.sessionId,
      accountId: caller.account.id,
      verdict,
      now: new Date(),
      move,
      cut,
    }),
  );
  const nextId = "row" in result ? result.row.id : null;
  req.log.info(
    {
      sessionId: session.sessionId,
      accountId: caller.account.id,
      verdict: verdict.kind,
      reason: verdict.kind === "limited" ? verdict.reason : null,
      nextAccountId: move ? nextId : null,
    },
    "model proxy account limited",
  );
  if (!move || nextId === null || nextId === caller.account.id || !("row" in result)) return null;
  const next = await openCredential(deps, caller, provider, result.row);
  if ("refusal" in next) {
    logRefusal(req, next.reason, caller.claims);
    return null;
  }
  return next;
}
