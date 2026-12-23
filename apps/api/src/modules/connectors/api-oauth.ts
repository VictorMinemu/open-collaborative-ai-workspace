import { ApiConnectorDefinition, connectorLabelKey, isApiConnector } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import { hostPortOf } from "../../lib/egress";
import { apiHostFindings } from "./api-host";
import { apiOAuthEgress } from "./api-oauth-egress";
import { latestApiVersion } from "./api-versions";
import { accountVersionOf, type ClientCredentialsBundle, ccBundleFrom, memberAccounts } from "./credentials";
import { type FlowRecord, serverClientsOf } from "./flow";
import { ConnectorOAuthError, clientCredentialsGrant, type DiscoveredAuth } from "./oauth";

export type ApiDiscoveredAuth = DiscoveredAuth & { apiVersionId?: string };

/** A card may reconnect only the specific failed credential it identified. An unbound
 * sign-in may create an account but must never replace a default that appeared meanwhile. */
export async function apiMemberTargetCurrent(tx: Tx, flow: FlowRecord, lock = false) {
  if (!flow.apiVersionId) return true;
  const rows = await memberAccounts(tx, flow.userId, flow.serverId, lock);
  const { account } = flow;
  if (!account) return !rows.some((row) => row.isDefault);
  if (account.mode === "new") return !rows.some((row) => row.labelKey === connectorLabelKey(account.label));
  const bound = account.apiReconnect;
  const row = rows.find((r) => r.id === account.connectionId);
  return (
    !!bound &&
    row?.status === "needs_reconnect" &&
    row.audienceKind === "owner" &&
    row.method === "oauth" &&
    (bound.label === null ? row.isDefault : row.labelKey === connectorLabelKey(bound.label)) &&
    accountVersionOf(row) === bound.accountVersion
  );
}

export function apiDiscoveredAuth(version: { id?: string; definition: unknown }): ApiDiscoveredAuth {
  const { auth, baseUrl } = ApiConnectorDefinition.parse(version.definition);
  if (auth.kind !== "oauth_company_app" || auth.flow !== "authorization_code" || !auth.authorizationUrl)
    throw new ConnectorOAuthError("discovery_failed");
  const issuer = new URL(auth.tokenUrl).origin;
  return {
    ...(version.id ? { apiVersionId: version.id } : {}),
    serverUrl: baseUrl,
    resource: baseUrl,
    issuer,
    scopes: auth.scopes,
    sameOrigin: hostPortOf(baseUrl),
    metadata: {
      issuer,
      authorization_endpoint: auth.authorizationUrl,
      token_endpoint: auth.tokenUrl,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
    },
  };
}

/** Only the administrator's registration for the exact issuer is eligible. The caller cannot read its secret. */
export async function apiOAuthClientOf(tx: Tx, core: Core, serverId: string) {
  const version = await latestApiVersion(tx, serverId);
  if (!version) return null;
  const { issuer } = apiDiscoveredAuth(version);
  const { preRegistered } = await serverClientsOf(tx, core, serverId, { revealSecrets: false });
  return preRegistered.find((c) => c.issuer === issuer) ?? null;
}

/** Check again before redeeming the code and in the transaction that seals the bundle. */
export async function apiFlowCurrent(
  tx: Tx,
  core: Core,
  flow: FlowRecord,
  server: { transport: string; orgEnabled: boolean },
) {
  if (!isApiConnector(server.transport)) return flow.apiVersionId === undefined;
  if (!flow.apiVersionId || !server.orgEnabled || flow.client.method !== "pre_registered") return false;
  const latest = await latestApiVersion(tx, flow.serverId);
  if (latest?.id !== flow.apiVersionId) return false;
  const { preRegistered } = await serverClientsOf(tx, core, flow.serverId, { revealSecrets: false });
  return preRegistered.some((c) => c.issuer === flow.client.issuer && c.clientId === flow.client.clientId);
}

export async function grantApiClientCredentials(
  core: Core,
  definition: ApiConnectorDefinition,
  value: string,
): Promise<ClientCredentialsBundle | null> {
  const { auth, baseUrl } = definition;
  const split = value.indexOf(":");
  if (
    auth.kind !== "oauth_company_app" ||
    auth.flow !== "client_credentials" ||
    split <= 0 ||
    split === value.length - 1 ||
    apiHostFindings(auth.tokenUrl, { env: core.env }).length ||
    apiHostFindings(baseUrl, { env: core.env }).length
  )
    return null;
  const input = {
    tokenEndpoint: auth.tokenUrl,
    clientId: value.slice(0, split),
    clientSecret: value.slice(split + 1),
    scopes: auth.scopes,
  };
  const discovery = { issuer: null, resource: baseUrl, revocationEndpoint: null };
  try {
    const token = await clientCredentialsGrant(apiOAuthEgress(core), {
      ...input,
      ...discovery,
      mcpOrigin: new URL(baseUrl).origin,
      sameOrigin: hostPortOf(baseUrl),
      authMethods: ["client_secret_basic", "client_secret_post"],
    });
    return ccBundleFrom(discovery, input, token);
  } catch {
    return null;
  }
}
