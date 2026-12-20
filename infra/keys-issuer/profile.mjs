// Test-only provider. The immutable release images are checked before Docker
// creates the two loopback listeners. Never derive an issuer from a CLI URL.
import { randomBytes } from "node:crypto";
export const keycloak =
  "quay.io/keycloak/keycloak:26.8.2@sha256:b12c63c23040beff917078db3d32acfefae21383dc96362cd4b47dd7a9e3ec43";
export const caddy =
  "caddy:2.11.7-alpine@sha256:d8542f48d34a9cf4e4c11a478865229840e87e4c96ea3f439101f31a5d35f75f";
export const policy =
  "haproxy:3.4.9-alpine3.25@sha256:6e95fb84d945cac83ce618e2223dee6ce2fca126f87c20e5186cd131c773d642";
const temporary = () => randomBytes(32).toString("base64url");
export function issuerPlan(block, id) {
  if (!Number.isInteger(block) || block < 10 || block > 654 || !/^[0-9a-f]{12}$/.test(id))
    throw Error("invalid issuer slot");
  const base = block * 100;
  const site = `https://workspace.ocw.test:${base + 98}`;
  return {
    block,
    id,
    site,
    resource: `${site}/api/v1/ocw-mcp`,
    project: `ocw-keys-${block}-issuer-${id}`,
    issuer: `https://issuer.ocw.test:${base + 97}/realms/ocw-${id}`,
    issuerPort: base + 97,
    sitePort: base + 98,
    backendSubnet: `10.${250 - Math.floor(block / 256)}.${block % 256}.64/28`,
    subnet: `10.${250 - Math.floor(block / 256)}.${block % 256}.32/28`,
  };
}
export function realmFor(plan) {
  const { site, id, resource } = plan;
  const name = `ocw-${id}`;
  const username = `member-${id}`;
  const password = temporary();
  const server = `ocw-resource-${id}`;
  const link = `ocw-link-${id}`;
  const shared = {
    enabled: true,
    protocol: "openid-connect",
    directAccessGrantsEnabled: false,
    implicitFlowEnabled: false,
    serviceAccountsEnabled: false,
    fullScopeAllowed: false,
    authorizationServicesEnabled: false,
    frontchannelLogout: false,
    defaultClientScopes: [],
    optionalClientScopes: [],
  };
  const party = (clientId, display, redirect, confidential = false) => ({
    ...shared,
    clientId,
    name: display,
    publicClient: !confidential,
    standardFlowEnabled: true,
    consentRequired: true,
    ...(confidential ? { secret: temporary(), clientAuthenticatorType: "client-secret" } : {}),
    redirectUris: [site + redirect],
    webOrigins: [site],
    optionalClientScopes: confidential ? [] : ["identity:read", "chat:read"],
    attributes: {
      "pkce.code.challenge.method": "S256",
      "use.refresh.tokens": "false",
      "exclude.issuer.from.auth.response": "false",
      "standard.token.exchange.enabled": "false",
    },
    protocolMappers: [
      // Match Keycloak's basic scope explicitly in the import, excluding the
      // account roles, profile and email scopes that are unnecessary here.
      {
        name: "Subject",
        protocol: "openid-connect",
        protocolMapper: "oidc-sub-mapper",
        config: { "access.token.claim": "true", "introspection.token.claim": "true" },
      },
      {
        name: "Authentication time",
        protocol: "openid-connect",
        protocolMapper: "oidc-usersessionmodel-note-mapper",
        config: {
          "user.session.note": "AUTH_TIME",
          "claim.name": "auth_time",
          "jsonType.label": "long",
          "id.token.claim": "true",
          "access.token.claim": "true",
          "introspection.token.claim": "true",
        },
      },
      {
        name: "Workspace resource",
        protocol: "openid-connect",
        protocolMapper: "oidc-audience-mapper",
        config: {
          "included.client.audience": server,
          "id.token.claim": "false",
          "access.token.claim": "true",
          // Keep the actual resource audience at introspection. Re-running
          // this mapper would also add its internal client identifier.
          "introspection.token.claim": "false",
        },
      },
    ],
  });
  const client = party(`workspace-one-${id}`, "Local client", "/private-client/first");
  const other = party(`workspace-two-${id}`, "Other local client", "/private-client/second");
  const linking = party(link, "Link workspace account", "/api/v1/me/external-mcp/callback", true);
  const status = {
    ...shared,
    standardFlowEnabled: false,
    publicClient: false,
    clientId: resource,
    name: "Workspace",
    clientAuthenticatorType: "client-secret",
    secret: temporary(),
    attributes: {},
  };
  // The registered resource has a distinct internal ID. A token from an
  // exchange without a resource can never use its default audience here.
  const audience = {
    ...shared,
    standardFlowEnabled: false,
    publicClient: false,
    bearerOnly: true,
    clientId: server,
    attributes: { resource_url: resource },
  };
  return {
    username,
    password,
    realm: {
      realm: name,
      enabled: true,
      registrationAllowed: false,
      resetPasswordAllowed: false,
      bruteForceProtected: true,
      sslRequired: "all",
      accessTokenLifespan: 300,
      users: [
        {
          username,
          enabled: true,
          emailVerified: true,
          email: `${username}@ocw.test`,
          firstName: "Test",
          lastName: "Member",
          credentials: [{ type: "password", value: password, temporary: false }],
        },
      ],
      clients: [client, other, linking, status, audience],
      clientScopes: ["identity:read", "chat:read"].map((name) => ({
        name,
        protocol: "openid-connect",
        attributes: {
          "include.in.token.scope": "true",
          "display.on.consent.screen": "true",
          "consent.screen.text": name,
        },
      })),
    },
  };
}
export function checkedProfile(plan, fixture) {
  const { issuer, site, resource } = plan;
  const [one, two, linking, inspector, audience] = fixture.realm.clients;
  if (
    audience.attributes.resource_url !== resource ||
    inspector.clientId !== resource ||
    audience.clientId === resource ||
    !inspector.secret ||
    !linking.secret ||
    inspector.secret === linking.secret
  )
    throw Error("unbound provider");
  const root = `${issuer}/protocol/openid-connect`;
  return {
    discovery: `${issuer}/.well-known/openid-configuration`,
    authorization: `${root}/auth`,
    token: `${root}/token`,
    keys: `${root}/certs`,
    introspection: `${root}/token/introspect`,
    algorithm: "RS256",
    tokenClass: "keycloak",
    subjectType: "public",
    grant: "authorization_code",
    clients: [one, two].map((c) => ({ id: c.clientId, name: c.name, redirects: c.redirectUris })),
    origins: [site],
    linking: { id: linking.clientId, secretRef: "OCW_MCP_LINK_SECRET", redirect: linking.redirectUris[0] },
    inspector: { id: inspector.clientId, secretRef: "OCW_MCP_INTROSPECTION_SECRET" },
  };
}

/** Explicit input for the API child only. No web build, public profile or client
 * is given the confidential registrations. */
export function serverEnvironment(plan, realm) {
  const expected = issuerPlan(plan.block, plan.id);
  if (Object.keys(expected).some((k) => expected[k] !== plan[k]) || realm.realm !== `ocw-${plan.id}`)
    throw Error("Unowned issuer");
  const profile = checkedProfile(plan, { realm });
  return {
    OCW_MCP_EXTERNAL: "on",
    OCW_MCP_ISSUER: plan.issuer,
    OCW_MCP_RESOURCE: plan.resource,
    OCW_PUBLIC_API_URL: plan.site,
    OCW_PUBLIC_WEB_URL: plan.site,
    OCW_MCP_GENERATION: "1",
    OCW_MCP_PROFILE: JSON.stringify(profile),
    OCW_MCP_LINK_SECRET: realm.clients[2].secret,
    OCW_MCP_INTROSPECTION_SECRET: realm.clients[3].secret,
    OCW_TRUST_PROXY: "1",
  };
}
