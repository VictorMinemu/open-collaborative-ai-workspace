import { IdParams, McpAccess, McpBeginResponse, McpConsent, McpLinkStart, Ok } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { type App, authOf, tenant } from "../../core";
import { forbidden, notFound } from "../../lib/errors";
import { privatePerson, withPrivateSession } from "../identity";
import { userResource } from "../organization";
import { beginMcpLink, consumePending, pendingLink, returnMcpLink } from "./link-state";
import {
  changed,
  consentToMcp,
  type LinkDeps,
  listMcpAccess,
  memberPolicies,
  revokeMcpAccess,
} from "./links";
import { discoverMcpIssuer } from "./oauth-discovery";
import type { InstalledMcp } from "./oauth-policy";

export function registerMcpLinks(app: App, deps: LinkDeps, installation: () => InstalledMcp | null) {
  const { core, perms } = deps;
  const path = "/me/external-mcp";
  const user = { config: { authz: "user" as const }, preHandler: [core.identity.requireUser] };
  const limited = { ...user, config: { ...user.config, rateLimit: { max: 15, timeWindow: "1 minute" } } };
  const owner = async <T>(req: FastifyRequest, f: (tx: Tx) => Promise<T>) => {
    const auth = authOf(req);
    return core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "account.manage", userResource(auth.userId, auth.userId));
      return f(tx);
    });
  };
  const active = () => {
    const state = installation();
    if (!state) throw changed();
    return state;
  };
  app.get(path, { ...user, schema: { response: { 200: McpAccess } } }, async (req) => {
    const auth = await privatePerson(core, req);
    return owner(req, (tx) => listMcpAccess(tx, deps, auth, installation()));
  });
  // Disabled installations have no callback or credential-accepting endpoint.
  // Existing owners may always cancel or revoke without reaching the issuer.
  app.delete(
    `${path}/grants/:id`,
    { ...user, schema: { params: IdParams, response: { 200: Ok } } },
    async (req) =>
      withPrivateSession(core, req, () =>
        owner(req, (tx) => revokeMcpAccess(tx, core, authOf(req), req.params.id)),
      ),
  );
  app.delete(
    `${path}/pending/:id`,
    { ...user, schema: { params: IdParams, response: { 200: Ok } } },
    async (req) =>
      withPrivateSession(core, req, () =>
        owner(req, async () => {
          const auth = authOf(req);
          const current = await pendingLink(core, auth);
          if (!current || current.state.id !== req.params.id) throw notFound();
          await consumePending(core, auth, current);
          return { ok: true as const };
        }),
      ),
  );
  if (!core.env.mcpOAuth.enabled) return;
  app.post(
    `${path}/link`,
    { ...limited, schema: { body: McpLinkStart, response: { 200: McpBeginResponse } } },
    async (req) => {
      const auth = await privatePerson(core, req);
      const installed = active();
      const policy = async (tx: Tx) => {
        const [p] = await memberPolicies(tx, perms, installed, req.body.clientId);
        if (!p || p.revision !== req.body.expectedRevision || req.body.generation !== installed.generation)
          throw changed();
        return p;
      };
      await owner(req, policy);
      if (!(await discoverMcpIssuer(core))) throw changed();
      return withPrivateSession(core, req, () =>
        owner(req, async (tx) => {
          const result = await beginMcpLink(core, auth, installed, await policy(tx));
          await core.audit.record(tx, {
            action: "external_mcp.started",
            resourceType: "user",
            resourceId: auth.userId,
            result: "success",
          });
          return result;
        }),
      );
    },
  );
  app.get(`${path}/callback`, limited, async (req, reply) => {
    const auth = authOf(req);
    // A navigation from the issuer is intentionally cross-site. Require the
    // original live cookie in addition to the session-bound one-use state.
    if (req.headers.authorization !== undefined || !req.headers.cookie) throw forbidden();
    const current = await core.identity.auth.api
      .getSession({ headers: new Headers({ cookie: req.headers.cookie }) })
      .catch(() => null);
    if (
      !current ||
      current.session.id !== auth.sessionId ||
      current.user.id !== auth.userId ||
      current.session.activeOrganizationId !== auth.organizationId ||
      ("impersonatedBy" in current.session && current.session.impersonatedBy != null)
    )
      throw forbidden();
    const installed = active();
    await owner(req, async () => null);
    await returnMcpLink(core, auth, installed, req.query, async (clientId, id, revision) =>
      owner(req, async (tx) => {
        const [p] = await memberPolicies(tx, perms, installed, clientId);
        return p?.id === id && p.revision === revision;
      }),
    ).catch(() => {});
    return reply.redirect(`${new URL(core.env.OCW_PUBLIC_WEB_URL).origin}/settings/security`, 303);
  });
  app.post(
    `${path}/consent`,
    { ...limited, schema: { body: McpConsent, response: { 200: Ok } } },
    async (req) =>
      withPrivateSession(core, req, (confirm) =>
        owner(req, (tx) => consentToMcp(tx, deps, authOf(req), active(), req.body, confirm)),
      ),
  );
}
