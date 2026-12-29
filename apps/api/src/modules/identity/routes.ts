import {
  AppearanceUpdate,
  MeResponse,
  SetupRequest,
  SetupStatusResponse,
  TimeZoneUpdate,
  TourUpdate,
} from "@ocw/contracts";
import { orgMembers, type TenantDb, user } from "@ocw/db";
import { fromNodeHeaders } from "better-auth/node";
import { asc, eq } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App, AuthContext } from "../../core";
import { authOf, tenant } from "../../core";
import { HttpError } from "../../lib/errors";
import { personalAgentsSummary } from "../agent";
import type { AuditService } from "../audit";
import { companyAppearance, createPermissionService, userResource } from "../organization";
import type { RealtimeService } from "../realtime";
import { personAppearance, setPersonAppearance } from "./appearance";
import { headersForAuth } from "./client-ip";
import { clientFromRequest } from "./client-kind";
import type { IdentityService } from "./service";
import { personTimeZone, setPersonTimeZone } from "./time-zone";
import { personTour, setPersonTour } from "./tour";

const SENSITIVE_RATE = { rateLimit: { max: 30, timeWindow: "1 minute" } };
/** RFC 5321 caps an address at 320 characters; anything longer is cut before it reaches the audit log. */
const MAX_AUDITED_EMAIL = 320;
/**
 * The wire shape of `PUT /me/time-zone`; the zone itself is checked against the contract's `TimeZoneUpdate` in the
 * handler, so an unknown, oversized or malformed zone answers one stable code (`invalid_time_zone`), not the generic
 * `validation_error` a schema failure gets.
 */
const TimeZoneBody = z.strictObject({ timeZone: z.string() });
/**
 * The wire shape of `PUT /me/tour` (Phase 35, D-11): loose on purpose, so a missing, unknown or extra field answers the
 * one stable code `invalid_tour_state` from the contract's strict `TourUpdate` in the handler.
 */
const TourBody = z.looseObject({ state: z.unknown().optional() });

/** What every identity route module receives (identity/index.ts). */
export interface IdentityRouteDeps {
  identity: IdentityService;
  db: TenantDb;
  audit: AuditService;
  realtime: RealtimeService;
  apiUrl: string;
  allowedOrigins: ReadonlySet<string>;
  /** Sign-in attempts per IP per minute (env OCW_SIGNIN_RATE_LIMIT_PER_MINUTE, default 30). */
  signInRatePerMinute?: number;
  /**
   * Phase 07.45 (D-10): called once the setup created and committed the organization (the skills module queues its
   * built-in catalog sync; app.ts wires it). Its failure is logged by code and never fails the setup.
   */
  onOrganizationCreated?: (organizationId: string) => Promise<void>;
}

/**
 * better-auth endpoints we expose. Everything else (public sign-up, org create, …) is simply not routed.
 * Never add the session-listing or session-revoking endpoints: they return session tokens (Pitfall 9).
 */
const BETTER_AUTH_ALLOWLIST: Array<{ method: "GET" | "POST"; path: string }> = [
  { method: "POST", path: "/api/auth/sign-in/email" },
  { method: "POST", path: "/api/auth/sign-out" },
  { method: "GET", path: "/api/auth/get-session" },
  // AUTH-06: the session cookie buys a 10-minute access JWT; the JWKS is public by design.
  { method: "GET", path: "/api/auth/token" },
  { method: "GET", path: "/api/auth/jwks" },
];

export function registerIdentityRoutes(app: App, deps: IdentityRouteDeps) {
  const signInRate = { rateLimit: { max: deps.signInRatePerMinute ?? 30, timeWindow: "1 minute" } };
  const { identity } = deps;
  const perms = createPermissionService({ db: deps.db, audit: deps.audit });

  /**
   * ORG-05: a failed sign-in is audited in its own transaction (nothing else is written). The organization is
   * the one of the user owning that e-mail, else the instance's; before setup there is nowhere to write it.
   * The attempted password is never read here.
   */
  const auditFailedSignIn = async (req: FastifyRequest, status: number, json: unknown) => {
    const raw = (req.body as { email?: unknown } | null)?.email;
    const email = typeof raw === "string" ? raw.trim().toLowerCase().slice(0, MAX_AUDITED_EMAIL) : "";
    const [account] = email
      ? await identity.authDb.select({ id: user.id }).from(user).where(eq(user.email, email)).limit(1)
      : [];
    const [membership] = account
      ? await identity.authDb
          .select({ organizationId: orgMembers.organizationId })
          .from(orgMembers)
          .where(eq(orgMembers.userId, account.id))
          .orderBy(asc(orgMembers.joinedAt))
          .limit(1)
      : [];
    const organizationId = membership?.organizationId ?? (await identity.instanceOrganizationId());
    if (!organizationId) return;
    const code = (json as { code?: unknown } | null)?.code;
    const userId = membership ? (account?.id ?? null) : null;
    await deps.db.withTenant({ organizationId, userId: null }, (tx) =>
      deps.audit.record(tx, {
        action: "user.sign_in_failed",
        resourceType: "user",
        resourceId: userId,
        result: "denied",
        actorKind: "system",
        userId,
        sessionId: null,
        clientKind: clientFromRequest(req.headers).kind,
        metadata: { email, ip: req.ip, reason: typeof code === "string" ? code : String(status) },
      }),
    );
  };

  /** ORG-05: sign-out is audited in its own transaction; the session id is flagged revoked everywhere. */
  const auditSignOut = async (principal: AuthContext) => {
    const { organizationId, userId, sessionId, clientKind } = principal;
    await deps.db.withTenant({ organizationId, userId, sessionId, clientKind }, (tx) =>
      deps.audit.record(tx, { action: "user.signed_out", resourceType: "session", resourceId: sessionId }),
    );
    // Session ids only: the user's other sessions stay valid.
    await deps.realtime.publishRevocation({ sessionIds: [sessionId], reason: "signed_out" });
  };

  const setCookies = (reply: FastifyReply, cookies: string[]) => {
    if (cookies.length) reply.header("set-cookie", cookies);
  };

  // ---- better-auth allowlist proxy ----
  for (const route of BETTER_AUTH_ALLOWLIST) {
    app.route({
      method: route.method,
      url: route.path,
      schema: { tags: ["auth"], hide: false },
      config: { authz: "public", ...(route.path.includes("sign-in") ? signInRate : {}) },
      handler: async (req: FastifyRequest, reply: FastifyReply) => {
        // A mobile client follows the same first-party origin list as the
        // web app. Its kind never grants a session or skips the cookie checks.
        if (
          clientFromRequest(req.headers).kind === "mobile" &&
          (!req.headers.origin || !deps.allowedOrigins.has(req.headers.origin))
        )
          throw new HttpError(403, "invalid_origin", "Use the configured workspace origin.");
        const isSignIn = route.path.endsWith("/sign-in/email");
        const isSignOut = route.path.endsWith("/sign-out");
        // Resolve who is signing out before better-auth deletes the session. A failed check (503) only skips the
        // audit row, as before: signing out itself still goes to better-auth.
        const signingOut = isSignOut ? await identity.authenticate(req.headers).catch(() => null) : null;
        const url = new URL(req.url, deps.apiUrl);
        const body = req.method === "GET" ? undefined : JSON.stringify(req.body ?? {});
        // The client IP better-auth stores on a session follows OCW_TRUST_PROXY (client-ip.ts).
        const headers = fromNodeHeaders(headersForAuth(req));
        if (body !== undefined) headers.set("content-type", "application/json");
        headers.delete("content-length");
        const res = await identity.auth.handler(new Request(url, { method: req.method, headers, body }));
        reply.status(res.status);
        res.headers.forEach((value, key) => {
          if (!["set-cookie", "content-length", "content-encoding", "transfer-encoding"].includes(key)) {
            reply.header(key, value);
          }
        });
        setCookies(reply, res.headers.getSetCookie());
        const text = await res.text();
        let json: unknown = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = { message: "Unexpected auth response" };
        }

        if (isSignIn && !res.ok) await auditFailedSignIn(req, res.status, json);
        if (isSignOut && res.ok && signingOut) await auditSignOut(signingOut);
        if (isSignIn && res.ok) {
          // Audit sign-in (no domain write to share, so "same tx" is vacuous here).
          const userId = (json as { user?: { id?: string } } | null)?.user?.id;
          const orgId = userId ? await identity.organizationOf(userId) : null;
          if (userId && orgId) {
            await deps.db.withTenant({ organizationId: orgId, userId }, (tx) =>
              deps.audit.record(tx, {
                action: "user.signed_in",
                resourceType: "user",
                resourceId: userId,
                clientKind: clientFromRequest(req.headers).kind,
              }),
            );
          }
        }
        return reply.type("application/json; charset=utf-8").send(json);
      },
    });
  }

  // ---- setup ----
  app.get(
    "/api/v1/setup/status",
    { config: { authz: "public" }, schema: { tags: ["identity"], response: { 200: SetupStatusResponse } } },
    () => identity.setupStatus(),
  );

  app.post(
    "/api/v1/setup",
    {
      config: { authz: "public", ...SENSITIVE_RATE },
      schema: { tags: ["identity"], body: SetupRequest, response: { 200: MeResponse } },
    },
    async (req, reply) => {
      const { me, cookies } = await identity.setup(req.body, {}, headersForAuth(req));
      if (deps.onOrganizationCreated) {
        try {
          await deps.onOrganizationCreated(me.organization.id);
        } catch (err) {
          const code = (err as { code?: unknown } | null)?.code;
          req.log.warn(
            {
              organizationId: me.organization.id,
              code: typeof code === "string" ? code : err instanceof Error ? err.name : "Error",
            },
            "organization created hook failed",
          );
        }
      }
      setCookies(reply, cookies);
      return me;
    },
  );

  // ---- session ----
  app.get(
    "/api/v1/me",
    {
      config: { authz: "user" },
      preHandler: [identity.requireUser, perms.requirePermission("org.read")],
      schema: { tags: ["identity"], response: { 200: MeResponse } },
    },
    async (req) => meWithTenantData(req),
  );

  // 07.24 (D-18, D-32): the caller's own IANA zone in the current organization. Any member sets their own (the
  // resolver's `account.manage` on themselves, as the profile); the answer is the same `MeResponse` as `GET /me`.
  app.put(
    "/api/v1/me/time-zone",
    {
      config: { authz: "user" },
      onRequest: identity.requireUser,
      schema: { tags: ["identity"], body: TimeZoneBody, response: { 200: MeResponse } },
    },
    async (req) => {
      const parsed = TimeZoneUpdate.safeParse(req.body);
      if (!parsed.success) throw new HttpError(400, "invalid_time_zone", "Pick a time zone from the list");
      const auth = authOf(req);
      await deps.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "account.manage", userResource(auth.userId, auth.userId));
        await setPersonTimeZone(tx, deps.audit, {
          userId: auth.userId,
          organizationId: auth.organizationId,
          timeZone: parsed.data.timeZone,
        });
      });
      return meWithTenantData(req);
    },
  );

  // Phase 35 (D-11): how the caller left the guided tour, on their own preferences row in the current organization
  // (`account.manage` on themselves, as the zone). Not audited: a walkthrough marker (35-RESEARCH A4). Same answer as
  // `GET /me`.
  app.put(
    "/api/v1/me/tour",
    {
      config: { authz: "user" },
      onRequest: identity.requireUser,
      schema: { tags: ["identity"], body: TourBody, response: { 200: MeResponse } },
    },
    async (req) => {
      const parsed = TourUpdate.safeParse(req.body);
      if (!parsed.success) throw new HttpError(400, "invalid_tour_state", "Unknown tour state");
      const auth = authOf(req);
      await deps.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "account.manage", userResource(auth.userId, auth.userId));
        await setPersonTour(tx, {
          userId: auth.userId,
          organizationId: auth.organizationId,
          state: parsed.data.state,
        });
      });
      return meWithTenantData(req);
    },
  );

  // ADR-0163: how the app looks for the caller. Their own row only (`account.manage` on themselves, as the zone).
  app.put(
    "/api/v1/me/appearance",
    {
      config: { authz: "user" },
      onRequest: identity.requireUser,
      schema: { tags: ["identity"], body: AppearanceUpdate, response: { 200: MeResponse } },
    },
    async (req) => {
      const auth = authOf(req);
      await deps.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "account.manage", userResource(auth.userId, auth.userId));
        await setPersonAppearance(tx, auth.userId, req.body);
      });
      return meWithTenantData(req);
    },
  );

  /**
   * `me()` reads the auth plane; what the caller holds in the organization (07.23 personal agents, D-01 R1: the Agent
   * entry is decided on first paint; 07.24 the time zone, D-32; Phase 35 the tour state, D-11) is tenant data, read in the caller's tenant transaction.
   */
  async function meWithTenantData(req: FastifyRequest): Promise<MeResponse> {
    const auth = authOf(req);
    const me = await identity.me(auth);
    const tenantData = await deps.db.withTenant(tenant(req), async (tx) => ({
      personalAgents: await personalAgentsSummary(tx, perms, auth),
      timeZone: await personTimeZone(tx, auth.userId),
      tour: await personTour(tx, auth.userId),
      appearance: { person: await personAppearance(tx, auth.userId), company: await companyAppearance(tx) },
    }));
    return { ...me, ...tenantData };
  }
}
