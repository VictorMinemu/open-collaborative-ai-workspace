import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import {
  AdvancedSignInRequest,
  AdvancedSignInResponse,
  CONNECT_SIGN_IN_WAIT_MS,
  ComposioToolkitSlug,
  ConnectorAccountAudience,
  ConnectorAccountLabel,
  type ConnectorErrorCode,
  ConnectorLoopback,
  connectorOAuthUrls,
  Id,
  IdParams,
  isAgentCardRoute,
  isProviderHostedMode,
  McpServerAudience,
} from "@ocw/contracts";
import { connectionProviders, connectRequests, mcpServers, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core } from "../../../core";
import { conflict, HttpError } from "../../../lib/errors";
import { installedMemberRequest } from "../../identity";
import { mcpServerUsable } from "../../mcp";
import { orgResource, type PermissionService } from "../../organization";
import { decideAccountAudience } from "../account-rights";
import { storeProviderAccount } from "../account-store";
import { sameServerAudience, serverAudienceFit, wideningOf, widenServerAudience } from "../connect-api";
import {
  accountCapReached,
  accountVersionOf,
  memberAccounts,
  revokeProviderAccount,
  roomForOwnAccount,
} from "../credentials";
import { FlowConnect, openInstalledFlow, settingsUrl } from "../flow";
import { parkInstalledOutcome } from "../installed-completion";
import { probeHostedAccount } from "../probe";
import { isProviderUrl } from "../providers/composio";
import { connectionProviderFor, markNeedsKey } from "../providers/registry";
import { ConnectionProviderError } from "../providers/types";
import { addressOfHosted } from "./address";
import { advancedLimit } from "./key-routes";
import { mayConnectProviderServer } from "./servers";

const Flow = z.strictObject({
  organizationId: Id,
  userId: Id,
  serverId: Id,
  accountId: Id,
  toolkit: ComposioToolkitSlug,
  externalAccountId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  label: ConnectorAccountLabel.nullable(),
  audience: ConnectorAccountAudience,
  connect: FlowConnect.optional(),
  serverAudience: McpServerAudience.optional(),
  keyVersion: z.string(),
  /** ADR-0169: set when the installed app started it, and only then. */
  installed: z.strictObject({ flowId: Id, sessionId: Id, loopback: ConnectorLoopback }).optional(),
});
type Flow = z.infer<typeof Flow>;
type Start = Pick<
  Flow,
  "organizationId" | "userId" | "serverId" | "label" | "audience" | "connect" | "serverAudience"
>;
type Installed = { sessionId: string; loopback: ConnectorLoopback };
const PROBE_RETRY_MS = 1_000;
const flowKey = (state: string) => `ocw:advanced:flow:${state}`;
const refused = () => conflict("This connection is no longer available", "not_allowed");
async function eligible(tx: Tx, core: Core, perms: PermissionService, p: Start, finish = false) {
  const [server] = await tx
    .select()
    .from(mcpServers)
    .where(eq(mcpServers.id, p.serverId))
    .for(finish ? "update" : "share");
  if (
    !server?.orgEnabled ||
    !isProviderHostedMode(server.authMode) ||
    !server.providerToolkit ||
    server.url !== core.env.composioBaseUrl ||
    !(await mcpServerUsable(tx, p.serverId, p.userId)) ||
    !(await mayConnectProviderServer(tx, perms, server, p.userId))
  )
    throw refused();
  const [key] = await tx
    .select()
    .from(connectionProviders)
    .where(eq(connectionProviders.provider, "composio"))
    .for("share");
  if (key?.status !== "on") throw refused();
  const principal = { kind: "user" as const, userId: p.userId };
  if (!(await perms.decide(tx, principal, "connector.connect", orgResource())).allowed) throw refused();
  const allowed = await decideAccountAudience(tx, perms, principal, p.audience);
  if (!allowed.allowed || allowed.audience.kind !== p.audience.kind) throw refused();
  if (p.audience.kind !== "bot" && p.audience.kind !== "owner") {
    const check = { serverId: p.serverId, askerId: p.userId, audience: p.audience };
    if (finish) {
      if (!(await widenServerAudience(core, tx, perms, { ...check, consented: p.serverAudience ?? null })))
        throw refused();
    } else {
      const fit = await serverAudienceFit(tx, perms, check);
      if (
        fit.kind === "refused" ||
        (fit.kind !== "covered" && !sameServerAudience(wideningOf(fit), p.serverAudience ?? null))
      )
        throw refused();
    }
  }
  if (finish && p.connect) {
    const [row] = await tx
      .select()
      .from(connectRequests)
      .where(eq(connectRequests.id, p.connect.requestId))
      .for("update");
    if (
      !row ||
      row.askerUserId !== p.userId ||
      row.serverId !== server.id ||
      row.actionHash !== p.connect.actionHash ||
      row.wayIn !== "advanced" ||
      row.state !== "pending" ||
      row.widget !== "sign_in" ||
      (row.expiresAt && Date.parse(row.expiresAt) <= Date.now())
    )
      throw refused();
  }
  return { toolkit: server.providerToolkit, keyVersion: key.updatedAt };
}
/** The installed app's part of a start: null unless it is that app's own member request with a loopback (ADR-0116). */
export function installedStart(req: FastifyRequest, loopback?: ConnectorLoopback): Installed | null {
  const auth = authOf(req);
  return loopback && installedMemberRequest(req, auth) ? { sessionId: auth.sessionId, loopback } : null;
}
export async function startAdvancedSignIn(
  core: Core,
  perms: PermissionService,
  { installed, ...input }: Start & { installed?: Installed | null },
) {
  const { organizationId, userId } = input;
  const ctx = { organizationId, userId };
  const provider = connectionProviderFor(core);
  const base = core.env.composioBaseUrl;
  if (!provider || !base || !connectorOAuthUrls(core.env.OCW_PUBLIC_API_URL).oauthAvailable) throw refused();
  const facts = await core.db.withTenant(ctx, async (tx) => {
    const allowed = await eligible(tx, core, perms, input);
    // Before the provider is asked for anything: an account that could not be saved is never signed in to.
    if (
      input.audience.kind === "owner" &&
      !roomForOwnAccount(await memberAccounts(tx, userId, input.serverId), {
        label: input.label,
        hosted: true,
      })
    )
      throw accountCapReached();
    return allowed;
  });
  const accountId = randomUUID();
  const state = randomBytes(32).toString("base64url");
  const callbackUrl = `${core.env.OCW_PUBLIC_API_URL.replace(/\/+$/u, "")}/api/v1/connectors/advanced/callback?state=${state}`;
  const link = await provider
    .connectLink(ctx, { toolkit: facts.toolkit, accountId, callbackUrl })
    .catch(async (error: unknown) => {
      if (error instanceof ConnectionProviderError && error.code === "invalid_key")
        await markNeedsKey(core, ctx, new Date(facts.keyVersion));
      throw new HttpError(503, "provider_unreachable", "Could not start sign-in");
    });
  const ttl = Math.min(
    input.connect ? CONNECT_SIGN_IN_WAIT_MS / 1000 : 1800,
    Math.floor((link.expiresAt.getTime() - Date.now()) / 1000),
  );
  if (!Number.isFinite(ttl) || ttl <= 0 || !isProviderUrl(base, link.authorizeUrl)) throw refused();
  const flowId = installed ? randomUUID() : undefined;
  const flow = Flow.parse({
    ...input,
    ...facts,
    accountId,
    externalAccountId: link.externalAccountId,
    ...(installed ? { installed: { flowId, ...installed } } : {}),
  });
  if (flowId && installed)
    await openInstalledFlow(
      core,
      flowId,
      { ...ctx, sessionId: installed.sessionId, serverId: input.serverId },
      ttl,
    );
  if (
    !(await core.bus.pub.set(flowKey(state), JSON.stringify(flow), {
      condition: "NX",
      expiration: { type: "EX", value: ttl },
    }))
  )
    throw refused();
  return {
    kind: "started" as const,
    authorizeUrl: link.authorizeUrl,
    flowId,
    discard: () => core.bus.pub.del(flowKey(state)),
  };
}
const Query = z.object({
  state: z.string().regex(/^[\w-]{43}$/),
  connected_account_id: z.string().optional(),
  status: z.string().optional(),
});
export function registerAdvancedSignIn(app: App, core: Core, perms: PermissionService) {
  const tags = ["connectors"];
  app.post(
    "/connectors/:id/advanced/sign-in",
    {
      logLevel: "info",
      config: { authz: "user", rateLimit: advancedLimit("advanced-signin") },
      preHandler: [core.identity.requireUser, perms.requirePermission("connector.connect")],
      schema: {
        tags,
        body: AdvancedSignInRequest,
        params: IdParams,
        response: { 200: AdvancedSignInResponse },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { organizationId, userId } = authOf(req);
      const { authorizeUrl } = await startAdvancedSignIn(core, perms, {
        organizationId,
        userId,
        serverId: req.params.id,
        label: req.body.label ?? null,
        audience: { kind: "owner" },
      });
      return { authorizeUrl };
    },
  );
  app.get(
    "/connectors/advanced/callback",
    { config: { authz: "public" }, logLevel: "info", schema: { tags, hide: true } },
    async (req, reply) => {
      reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
      const q = Query.safeParse(req.query);
      const raw = q.success ? await core.bus.pub.getDel(flowKey(q.data.state)) : null;
      let f: Flow;
      try {
        f = Flow.parse(JSON.parse(raw ?? "null"));
      } catch {
        return reply.redirect(settingsUrl(core, "member", { error: "flow_expired" }), 302);
      }
      const { userId, organizationId, serverId } = f;
      const returned = q.success ? q.data : null;
      const link = (route: string | null, fallback: string) =>
        reply.redirect(
          route && isAgentCardRoute(route)
            ? core.env.OCW_PUBLIC_WEB_URL.replace(/\/+$/u, "") + route
            : fallback,
          302,
        );
      if (f.installed) {
        const { flowId, sessionId, loopback } = f.installed;
        // Decided now, not at the redemption: a release must never wait for a consent that comes after it.
        const refusal = await consentRefusal(core, f, returned);
        return parkInstalledOutcome(
          core,
          reply,
          { flowId, loopback },
          (releaseHash) => ({
            status: "hosted",
            userId,
            organizationId,
            sessionId,
            serverId,
            releaseHash,
            flow: f,
            returned,
            refusal,
          }),
          { expired: () => req.log.info({ serverId, code: "flow_expired" }, "connector callback refused") },
        );
      }
      const session = await core.identity.authenticate(req.headers).catch(() => null);
      const done =
        session?.organizationId !== organizationId || session.userId !== userId
          ? await failAdvanced(core, f, "session_mismatch")
          : await finishAdvanced(core, perms, f, returned);
      if (!done.ok)
        return link(done.route, settingsUrl(core, "member", { error: done.reason, connector: serverId }));
      return link(done.route, settingsUrl(core, "member", { connected: serverId }));
    },
  );
}

/** What saving the account can refuse and the card says in its own words. */
const SAVING_REFUSALS = ["account_label_taken", "connector_account_cap"] as const;
type SavingRefusal = (typeof SAVING_REFUSALS)[number];
const isSavingRefusal = (code: string): code is SavingRefusal =>
  (SAVING_REFUSALS as readonly string[]).includes(code);
type Reason = "session_mismatch" | "access_denied" | "token_exchange_failed" | "not_allowed" | SavingRefusal;
type Finished =
  | { ok: true; accountId: string; route: string | null }
  | { ok: false; reason: Reason; route: string | null };

/** Audits a sign-in that ended without an account and fails its card. A session mismatch never touches the card. */
async function failAdvanced(core: Core, f: Flow, reason: Reason): Promise<Extract<Finished, { ok: false }>> {
  const { organizationId, userId, serverId, connect } = f;
  const cards = connect ? core.chatAgent.connectCards() : null;
  const route = await core.db.withTenant({ organizationId, userId }, async (tx) => {
    await core.audit.record(tx, {
      action: "connector.connect_failed",
      resourceType: "mcp_server",
      resourceId: serverId,
      metadata: { serverId, code: reason },
    });
    if (!cards || !connect || reason === "session_mismatch") return null;
    return (
      await cards.fail(tx, {
        ...connect,
        userId,
        code:
          reason === "access_denied"
            ? "vendor_cancel"
            : reason === "not_allowed" || isSavingRefusal(reason)
              ? reason
              : "service_down",
      })
    ).route;
  });
  return { ok: false, reason, route };
}

/** Why this return is no proof that the person consented to this flow's own account; null when it is. */
async function consentRefusal(
  core: Core,
  f: Flow,
  returned: z.infer<typeof Query> | null,
): Promise<"access_denied" | "token_exchange_failed" | null> {
  const { userId, organizationId, accountId, externalAccountId, toolkit } = f;
  const ctx = { organizationId, userId };
  if (!returned || returned.status === "failed" || returned.connected_account_id !== externalAccountId)
    return "access_denied";
  const status = await connectionProviderFor(core)
    ?.status(ctx, { accountId, externalAccountId, toolkit })
    .catch(async (error: unknown) => {
      if (error instanceof ConnectionProviderError && error.code === "invalid_key")
        await markNeedsKey(core, ctx, new Date(f.keyVersion));
      return null;
    });
  return status === "active" ? null : "token_exchange_failed";
}

/**
 * Saves the account a hosted sign-in came back with, for the flow's own person. The caller has proved who came back:
 * the cookie session on the web, the starting session with its release in the installed app.
 */
async function finishAdvanced(
  core: Core,
  perms: PermissionService,
  f: Flow,
  returned: z.infer<typeof Query> | null,
): Promise<Finished> {
  const { userId, organizationId, serverId, accountId, externalAccountId, toolkit, connect } = f;
  const ctx = { organizationId, userId };
  const cards = connect ? core.chatAgent.connectCards() : null;
  const fail = (reason: Reason) => failAdvanced(core, f, reason);
  const refusal = await consentRefusal(core, f, returned);
  if (refusal) return fail(refusal);
  const provider = connectionProviderFor(core);
  const ref = { provider: "composio" as const, accountId, externalAccountId, toolkit };
  if (!provider) return fail("token_exchange_failed");
  // Only the person's own account is asked who it is; a shared one keeps the name it was given.
  const address = f.audience.kind === "owner" ? await addressOfHosted(core, ctx, ref) : null;
  let saved: Awaited<ReturnType<typeof storeProviderAccount>>;
  try {
    saved = await core.db.withTenant(ctx, async (tx) => {
      const current = await eligible(tx, core, perms, f, true);
      if (current.toolkit !== toolkit || current.keyVersion !== f.keyVersion) throw refused();
      return storeProviderAccount(tx, core, { ...f, address });
    });
  } catch (error) {
    // A known refusal rolls back the transaction. A lost commit acknowledgement
    // is ambiguous, so never delete a remote grant on an unknown storage error.
    if (!(error instanceof HttpError)) return fail("token_exchange_failed");
    await provider.revoke(ctx, ref).catch(() => undefined);
    return fail(isSavingRefusal(error.code) ? error.code : "not_allowed");
  }
  const { row: stored, replaced } = saved;
  if (replaced?.providerExternalId)
    await revokeProviderAccount(core, ctx, serverId, {
      ...ref,
      accountId: replaced.id,
      externalAccountId: replaced.providerExternalId,
    });
  let probed = await probeHostedAccount(core, f);
  // A grant given a moment ago may not be ready at the provider yet: ask once more before the agent hears of it.
  if (!probed.ok) {
    await setTimeout(PROBE_RETRY_MS);
    probed = await probeHostedAccount(core, f);
  }
  const route =
    cards && connect
      ? (
          await core.db.withTenant(ctx, (tx) =>
            cards.complete(tx, {
              ...connect,
              userId,
              serverId,
              accountId,
              accountVersion: accountVersionOf(stored),
              providerLabel: address,
            }),
          )
        ).route
      : null;
  return { ok: true, accountId, route: probed.ok ? route : null };
}

/** ADR-0169: the installed app's return, already released to its own session: the parked flow and query, read again. */
export async function finishAdvancedSignIn(
  core: Core,
  perms: PermissionService,
  { flow, returned, refusal }: { flow: unknown; returned?: unknown; refusal: string | null },
): Promise<{ ok: true; accountId: string } | { ok: false; code: ConnectorErrorCode }> {
  const f = Flow.safeParse(flow);
  if (!f.success) return { ok: false, code: "flow_expired" };
  const done = refusal
    ? await failAdvanced(core, f.data, refusal === "access_denied" ? refusal : "token_exchange_failed")
    : await finishAdvanced(core, perms, f.data, Query.nullable().catch(null).parse(returned));
  if (done.ok) return done;
  const { reason } = done;
  // The closed codes of the completion say less than the card does, which carries its own sentence.
  return {
    ok: false,
    code: reason === "not_allowed" || isSavingRefusal(reason) ? "token_exchange_failed" : reason,
  };
}
