import type { IncomingHttpHeaders } from "node:http";
import {
  canonicalJson,
  INSTALLED_WORKSPACE_ORIGIN,
  OWN_PAIRING_ROUTE,
  PRIVATE_CONFIRMATION_HEADER,
  PRIVATE_CONFIRMATION_SECONDS,
  type PrivateAction,
  PrivateActionProof,
  PrivateActionRequest,
  workspaceOperation,
  workspaceViewerKey,
} from "@ocw/contracts";
import { session } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { type App, type AuthContext, type Core, tenant } from "../../core";
import { randomToken, sha256Hex } from "../../lib/crypto";
import { forbidden, HttpError } from "../../lib/errors";
import { createPermissionService, userResource } from "../organization";
import { verifyCurrentPassword } from "./password";

type PrivateRequest = {
  url?: string;
  method?: string;
  auth?: AuthContext | undefined;
  headers: IncomingHttpHeaders;
};
type Context = Pick<Core, "identity" | "bus" | "db" | "audit">;
const refused = () => forbidden("Confirm this change again.", "confirmation_required");
const proofKey = (proof: string) => `private-action:v1:${sha256Hex(proof)}`;
const binding = (auth: AuthContext, action: PrivateAction) =>
  sha256Hex(canonicalJson([auth.organizationId, auth.userId, auth.sessionId, action]));

/**
 * ADR-0116: an installed member request from the original cookie session, bound to the exact viewer. app.ts has
 * already bound that viewer to the cookie owner. Personal exports additionally keep their desktop and primary rule.
 */
export function installedMemberRequest(req: PrivateRequest, auth: AuthContext) {
  const { method, url, headers } = req;
  if (
    !method ||
    !url ||
    headers.origin !== INSTALLED_WORKSPACE_ORIGIN ||
    headers["x-ocw-workspace"] !== "installed" ||
    headers["x-ocw-viewer"] !== workspaceViewerKey(auth)
  )
    return false;
  // ADR-0185: the desktop's main process, never its page (which has no such operation), for the pairing it started.
  if (url === OWN_PAIRING_ROUTE) return method === "POST" && headers["x-ocw-client"] === "desktop";
  const operation = workspaceOperation(method, url);
  if (operation?.scope !== "member") return false;
  if (/^\/api\/v1\/me\/exports(?:[/?]|$)/.test(url))
    return headers["x-ocw-client"] === "desktop" && operation.primary === true;
  return true;
}

/** The original, current cookie session only. A different API credential is never a substitute. */
export async function privatePerson(core: Pick<Core, "identity">, req: PrivateRequest): Promise<AuthContext> {
  const { auth, headers } = req;
  if (
    !auth ||
    headers.authorization !== undefined ||
    !headers.cookie ||
    (!installedMemberRequest(req, auth) &&
      headers.origin !== new URL(core.identity.env.OCW_PUBLIC_WEB_URL).origin &&
      !(req.method === "GET" && headers.origin === undefined && headers["sec-fetch-site"] === "same-origin"))
  )
    throw refused();
  const current = await core.identity.auth.api
    .getSession({ headers: new Headers({ cookie: headers.cookie }) })
    .catch(() => null);
  if (
    !current ||
    current.session.id !== auth.sessionId ||
    current.user.id !== auth.userId ||
    current.session.activeOrganizationId !== auth.organizationId ||
    ("impersonatedBy" in current.session && current.session.impersonatedBy != null) ||
    !(await core.identity.isMemberActive(auth.organizationId, auth.userId))
  )
    throw refused();
  return auth;
}

const CONSUME = "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) end return 0";

/** After the owner module locks its target and reconstructs its public choices. A rollback requires a new confirmation. */
export async function confirmPrivateAction(
  core: Pick<Core, "identity" | "bus">,
  req: PrivateRequest,
  expected: PrivateAction,
): Promise<void> {
  const auth = await privatePerson(core, req);
  return consumeProof(core, req, auth, expected);
}

async function consumeProof(
  core: Pick<Core, "bus">,
  req: PrivateRequest,
  auth: AuthContext,
  expected: PrivateAction,
) {
  const proof = req.headers[PRIVATE_CONFIRMATION_HEADER];
  if (typeof proof !== "string" || !PrivateActionProof.shape.proof.safeParse(proof).success) throw refused();
  const used = await core.bus.pub.eval(CONSUME, {
    keys: [proofKey(proof)],
    arguments: [binding(auth, expected)],
  });
  if (used !== 1) throw refused();
}

/** Serialize a private multi-row commit against sign-out and organization switch.
 * The identity connection holds only a shared lock, never an application write.
 * Parse and validate slow input before entering this critical section. */
export async function withPrivateSession<T>(
  core: Pick<Core, "identity" | "bus">,
  req: PrivateRequest,
  commit: (confirm: (expected: PrivateAction) => Promise<void>) => Promise<T>,
): Promise<T> {
  const auth = await privatePerson(core, req);
  return core.identity.authDb.transaction(async (tx) => {
    const [current] = await tx
      .select({ id: session.id })
      .from(session)
      .where(
        and(
          eq(session.id, auth.sessionId),
          eq(session.userId, auth.userId),
          eq(session.activeOrganizationId, auth.organizationId),
          sql`${session.expiresAt}>clock_timestamp()`,
        ),
      )
      .for("share");
    if (!current) throw refused();
    return commit(async (expected) => {
      const [live] = await tx
        .select({ id: session.id })
        .from(session)
        .where(and(eq(session.id, current.id), sql`${session.expiresAt}>clock_timestamp()`));
      if (!live) throw refused();
      await consumeProof(core, req, auth, expected);
    });
  });
}

export function registerPrivateActions(app: App, core: Context) {
  const perms = createPermissionService(core);
  app.post(
    "/api/v1/me/private-actions",
    {
      config: {
        authz: "user",
        rateLimit: { max: core.identity.env.OCW_SIGNIN_RATE_LIMIT_PER_MINUTE, timeWindow: "1 minute" },
      },
      bodyLimit: 4096,
      preHandler: core.identity.requireUser,
      schema: { tags: ["identity"], body: PrivateActionRequest, response: { 200: PrivateActionProof } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
      const auth = await privatePerson(core, req);
      const { action, currentPassword } = req.body;
      await core.db.withTenant(tenant(req), (tx) =>
        perms.assertCan(req, tx, "account.manage", userResource(auth.userId, auth.userId)),
      );
      const verified = await verifyCurrentPassword(core.identity, auth.userId, currentPassword).catch(
        () => false,
      );
      await core.db.withTenant(tenant(req), (tx) =>
        core.audit.record(tx, {
          action: "private_action.verified",
          resourceType: "user",
          resourceId: auth.userId,
          result: verified ? "success" : "denied",
          metadata: { purpose: action.purpose },
        }),
      );
      if (!verified) throw forbidden("Unable to verify this change.", "verification_failed");
      const proof = randomToken(32);
      const expiresAt = new Date(Date.now() + PRIVATE_CONFIRMATION_SECONDS * 1000).toISOString();
      const saved = await core.bus.pub.set(proofKey(proof), binding(auth, action), {
        condition: "NX",
        expiration: { type: "EX", value: PRIVATE_CONFIRMATION_SECONDS },
      });
      if (!saved) throw new HttpError(503, "confirmation_unavailable", "Confirmation is unavailable.");
      return { proof, expiresAt };
    },
  );
}
