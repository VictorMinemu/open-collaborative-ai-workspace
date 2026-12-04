import type { IncomingHttpHeaders } from "node:http";
import type { ClientKind, OrgRole } from "@ocw/contracts";
import { member, orgMembers } from "@ocw/db";
import { isAPIError } from "better-auth/api";
import { fromNodeHeaders } from "better-auth/node";
import { and, asc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AuthContext } from "../../core";
import { HttpError, unauthorized } from "../../lib/errors";
import type { Auth } from "./auth";
import { clientFromUserAgent } from "./client-kind";

const ROLES: readonly OrgRole[] = ["standard", "developer", "lead", "admin"];
/** Unknown or missing roles fall back to the least privileged role. */
export const asRole = (r: string | null | undefined): OrgRole =>
  ROLES.includes(r as OrgRole) ? (r as OrgRole) : "standard";

const SESSION_CLIENT_KINDS: readonly ClientKind[] = ["web", "desktop", "mobile"];

/** Three base64url segments: a compact JWS. Hashed device/cell tokens never look like this. */
const COMPACT_JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** The `Bearer <jwt>` credential of an Authorization header, or null when absent or not a JWT. */
export function bearerJwt(headers: IncomingHttpHeaders): string | null {
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(headers.authorization ?? "");
  const value = m?.[1];
  return value && COMPACT_JWT.test(value) ? value : null;
}

/**
 * A failure while checking a cookie session (database error, pool timeout, dropped connection): a retryable 503,
 * never "Sign in required". Only a missing, invalid, expired or ended session is a 401. It carries the stage and the
 * error's class and code for the log, never its message (a driver message may quote the query or the cookie).
 */
export class SessionCheckError extends HttpError {
  constructor(
    readonly stage: "session" | "membership",
    readonly errorClass: string,
    readonly errorCode: string | undefined,
  ) {
    super(503, "auth_unavailable", "The server could not check your session. Try again.");
  }
}

/** A short code-like identifier (SQLSTATE, better-auth code, errno name); anything else is dropped. */
const CODE_LIKE = /^[A-Za-z0-9_]{1,64}$/;

function sessionCheckError(stage: SessionCheckError["stage"], err: unknown): SessionCheckError {
  const e = err as { code?: unknown; body?: { code?: unknown }; cause?: { code?: unknown } } | null;
  const errorClass = err instanceof Error ? err.name : typeof err;
  const errorCode = [e?.code, e?.body?.code, e?.cause?.code].find(
    (c): c is string => typeof c === "string" && CODE_LIKE.test(c),
  );
  return new SessionCheckError(stage, errorClass, errorCode);
}

export interface Authenticator {
  /**
   * `Authorization: Bearer <access JWT>` or the session cookie → principal; null when unauthenticated, not a
   * member, or deactivated. A presented Bearer JWT is authoritative: when it fails, the cookie is not tried.
   * Rejects with `SessionCheckError` (503) when the cookie session could not be checked at all.
   */
  authenticate(headers: IncomingHttpHeaders): Promise<AuthContext | null>;
  /** Fastify preHandler: 401 unless signed in, 503 when the session could not be checked; sets `req.auth`. */
  requireUser(req: FastifyRequest, reply: FastifyReply): Promise<void>;
}

export function createAuthenticator(
  auth: Auth,
  authDb: NodePgDatabase,
  verifyAccessToken: (token: string) => Promise<AuthContext | null>,
): Authenticator {
  async function authenticate(headers: IncomingHttpHeaders): Promise<AuthContext | null> {
    // AUTH-06 / D-01: every user route accepts a short-lived access JWT. Non-JWT bearer values (device or
    // cell tokens) are not user credentials and fall through to the cookie, which they never carry.
    const jwt = bearerJwt(headers);
    if (jwt) return verifyAccessToken(jwt);
    return cookieSession(headers);
  }

  /**
   * better-auth answers null for a missing, badly signed, unknown or expired session, and throws its own 401 when
   * the session vanished while it was being refreshed: those are "not signed in". Anything else it throws (its 500
   * wraps every database error) means the session could not be checked, which is not the same as signed out.
   */
  async function readSession(headers: IncomingHttpHeaders) {
    try {
      return await auth.api.getSession({ headers: fromNodeHeaders(headers) });
    } catch (err) {
      if (isAPIError(err) && err.statusCode === 401) return null;
      throw sessionCheckError("session", err);
    }
  }

  async function cookieSession(headers: IncomingHttpHeaders): Promise<AuthContext | null> {
    const result = await readSession(headers);
    if (!result) return null;
    try {
      return await memberContext(result);
    } catch (err) {
      throw sessionCheckError("membership", err);
    }
  }

  /** The session's member in its active (else first) organization; null when not a member or deactivated. */
  async function memberContext(
    result: NonNullable<Awaited<ReturnType<typeof readSession>>>,
  ): Promise<AuthContext | null> {
    // auth.member says which organizations the user belongs to (existence only); the deactivation flag comes
    // from the app.org_members projection, the single source of truth (D-06). The principal carries no role:
    // every authorization decision goes through the permission resolver, which loads it as a fact.
    const rows = await authDb
      .select({ organizationId: member.organizationId })
      .from(member)
      .where(eq(member.userId, result.user.id))
      .orderBy(asc(member.createdAt))
      .limit(5);
    const active = result.session.activeOrganizationId;
    const m = rows.find((r) => r.organizationId === active) ?? rows[0];
    if (!m) return null;
    const [projection] = await authDb
      .select({ deactivatedAt: orgMembers.deactivatedAt })
      .from(orgMembers)
      .where(and(eq(orgMembers.organizationId, m.organizationId), eq(orgMembers.userId, result.user.id)))
      .limit(1);
    // A deactivated member's existing sessions stop authenticating immediately (T-02-03-04).
    if (!projection || projection.deactivatedAt) return null;
    const stored = SESSION_CLIENT_KINDS.find((k) => k === result.session.clientKind);
    return {
      userId: result.user.id,
      organizationId: m.organizationId,
      sessionId: result.session.id,
      name: result.user.name,
      email: result.user.email,
      clientKind: stored ?? clientFromUserAgent(result.session.userAgent).kind,
    };
  }

  const requireUser = async (req: FastifyRequest, _reply: FastifyReply) => {
    let ctx: AuthContext | null;
    try {
      ctx = await authenticate(req.headers);
    } catch (err) {
      if (err instanceof SessionCheckError) {
        // Ids only: the request id comes with req.log; never the cookie, a token or the driver's message.
        req.log.warn(
          {
            auth: { code: err.code, stage: err.stage, errorClass: err.errorClass, errorCode: err.errorCode },
          },
          "session check failed",
        );
      }
      throw err;
    }
    if (!ctx) throw unauthorized();
    req.auth = ctx;
  };

  return { authenticate, requireUser };
}
