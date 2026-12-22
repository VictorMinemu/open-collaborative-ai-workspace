import {
  type ConnectErrorCode,
  type ConnectorErrorCode,
  type ConnectorOAuthStatus,
  connectorOAuthUrls,
  usesOAuthSignIn,
} from "@ocw/contracts";
import { mcpServers } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type Core, tenant } from "../../core";
import { egressFor } from "../../lib/egress";
import { mcpServerUsable, setOAuthStatus } from "../mcp";
import { perMemberServer } from "./credentials";
import { connectFlowKey, type FlowConnect, STATE_RE, serverClientsOf, startOAuthFlow } from "./flow";
import { ConnectorOAuthError, discover, previewClient } from "./oauth";

/**
 * Phase 07.41 (D-02 station 4; CC-11): what the connect pipeline needs from the connectors module, so agent-channel
 * never reaches into OAuth internals.
 *
 * `previewWayIn` is the way-in decision of a member sign-in server without a side effect at the provider: the same
 * order `startOAuthFlow` uses (the instance's public URL, then discovery, then `previewClient`, which registers
 * nothing), so the card's promise and the real sign-in never drift. Discovery goes only through the egress guard
 * (`discover` with `egressFor`), outside any transaction. The answer is a closed kind: never a URL, an issuer or a
 * client id.
 */

export type WayInPreviewResult =
  | { kind: "direct"; method: "cimd" | "dcr" }
  | { kind: "company_app" }
  | { kind: "stop"; code: "needs_client" | "https_required" | "unreachable" };

/** The member-visible sign-in state a stop leaves on the server (as `startOAuthFlow`'s refusals do), else none. */
function statusOf(result: WayInPreviewResult, terminal: boolean): ConnectorOAuthStatus | null {
  if (result.kind !== "stop") return null;
  if (result.code === "needs_client") return "needs_client";
  if (result.code === "https_required") return "https_required";
  return terminal ? "error" : null;
}

const STOP_STATES: ReadonlySet<string> = new Set(["needs_client", "https_required", "error"]);

/**
 * The way in to `serverId` for the transaction's user (`ctx`): `direct` (a client ID metadata document or dynamic
 * registration), `company_app` (the admin's pre-registered client for this issuer), or a stop: `needs_client` (no
 * client the company could use), `https_required` (this workspace cannot receive a sign-in), `unreachable` (discovery
 * failed). The result is cached on the server's sign-in state like the Test sign-in and the member start do (a stop is
 * recorded; a success clears an earlier stop), best-effort in its own transaction (a member may not write the server).
 */
export async function previewWayIn(
  core: Core,
  ctx: { organizationId: string; userId: string },
  serverId: string,
): Promise<WayInPreviewResult> {
  const loaded = await core.db.withTenant(ctx, async (tx) => {
    const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, serverId));
    if (!server) return null;
    // The dry run never decrypts a client secret: only which client would be used matters.
    return { server, clients: await serverClientsOf(tx, core, serverId, { revealSecrets: false }) };
  });
  if (!loaded) return { kind: "stop", code: "unreachable" };
  const { server, clients } = loaded;
  const urls = connectorOAuthUrls(core.env.OCW_PUBLIC_API_URL);

  let result: WayInPreviewResult;
  let terminal = false;
  if (!urls.oauthAvailable || !urls.redirectUri) {
    result = { kind: "stop", code: "https_required" };
  } else if (!server.url) {
    result = { kind: "stop", code: "unreachable" };
  } else {
    try {
      const d = await discover(egressFor(core.env), server.url);
      const preview = previewClient(d, {
        preRegistered: clients.preRegistered,
        stored: clients.stored,
        urls,
        allowCimd: server.oauthUseCimd,
      });
      result =
        preview.method === "pre_registered"
          ? { kind: "company_app" }
          : { kind: "direct", method: preview.method };
    } catch (err) {
      const code = err instanceof ConnectorOAuthError ? err.code : "discovery_failed";
      // As `startOAuthFlow`'s refusals: a missing PKCE or a terminal discovery failure is an error the admin sees.
      terminal =
        code === "pkce_unsupported" ||
        (code === "discovery_failed" && err instanceof ConnectorOAuthError && err.terminal);
      result =
        code === "needs_client"
          ? { kind: "stop", code: "needs_client" }
          : code === "https_required"
            ? { kind: "stop", code: "https_required" }
            : { kind: "stop", code: "unreachable" };
    }
  }

  const status = statusOf(result, terminal);
  const clear = result.kind !== "stop" && server.oauthStatus !== null && STOP_STATES.has(server.oauthStatus);
  if ((status !== null && status !== server.oauthStatus) || clear) {
    await core.db.withTenant(ctx, (tx) => setOAuthStatus(tx, server.id, status)).catch(() => {});
  }
  return result;
}

// ---------------------------------------------------------------- the sign-in tap (07.41-05, D-02 station 7, R-03)

/** What the tap gets back: the authorize URL, or `unavailable` when the asker can no longer sign in to this server. */
export type ConnectSignInStart = { kind: "started"; authorizeUrl: string } | { kind: "unavailable" };

/**
 * Starts the member sign-in a `connect` card's tap consented to, for the request's user (`req`'s session): the same
 * `startOAuthFlow` the Settings Connect button uses (principal `member`; a new account named `label`, or, without a
 * label, the button's own default account), with `connect` carried in the flow record so the callback completes that
 * request. `unavailable` when the server is gone, is no longer a member sign-in server, or is not usable for the asker
 * (nothing is written then). A connector refusal (no HTTPS, discovery, no client) throws its 409 as the button does.
 * The shared-audience branch (an organization sign-in that creates a shared account) is plan 18's.
 */
export async function startConnectSignIn(
  core: Core,
  req: FastifyRequest,
  p: { serverId: string; label: string | null; connect: FlowConnect },
): Promise<ConnectSignInStart> {
  const userId = req.auth?.userId ?? "";
  const server = await core.db.withTenant(tenant(req), async (tx) => {
    const row = await perMemberServer(tx, p.serverId);
    if (!row || !usesOAuthSignIn(row.authMode) || !(await mcpServerUsable(tx, row.id, userId))) return null;
    return row;
  });
  if (!server) return { kind: "unavailable" };
  const started = await startOAuthFlow(core, req, {
    server,
    principal: "member",
    ...(p.label ? { account: { mode: "new" as const, label: p.label } } : {}),
    connect: p.connect,
  });
  return { kind: "started", authorizeUrl: started.authorizeUrl };
}

/**
 * Forgets a sign-in started by `startConnectSignIn` that lost its race (another decision moved the request first):
 * the flow record named by the authorize URL's `state` is deleted, so it can never complete anything.
 */
export async function discardConnectSignIn(core: Core, authorizeUrl: string): Promise<void> {
  let state: string | null = null;
  try {
    state = new URL(authorizeUrl).searchParams.get("state");
  } catch {
    state = null;
  }
  if (state && STATE_RE.test(state)) await core.bus.pub.del(connectFlowKey(state));
}

/**
 * How a member sign-in's failure reads on its `connect` card (a `ConnectErrorCode`): the person said no or cancelled
 * at the provider (`vendor_cancel`, Try again), the asker may no longer connect this server (`not_allowed`, final),
 * anything else is the provider's or the exchange's failure (`service_down`, Try again).
 */
export function connectFailureOf(
  code: ConnectorErrorCode,
): Extract<ConnectErrorCode, "vendor_cancel" | "service_down" | "not_allowed"> {
  if (code === "access_denied") return "vendor_cancel";
  if (code === "flow_expired") return "not_allowed";
  return "service_down";
}
