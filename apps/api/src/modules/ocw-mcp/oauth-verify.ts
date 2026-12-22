import { createHmac } from "node:crypto";
import { canonicalJson, ExternalMcpScope, McpClientId } from "@ocw/contracts";
import { decodeProtectedHeader, importJWK, type JWTPayload, jwtVerify } from "jose";
import { z } from "zod";
import { discoverMcpIssuer, type IssuerCore, issuerJson } from "./oauth-discovery";
import { introspectMcp, type SignedGrant } from "./oauth-introspect";
import { type EnabledMcpPolicy, RESOURCE_PATH } from "./oauth-policy";

const maxTokenBytes = 16384;
const compact = /^[-_A-Za-z0-9]+\.[-_A-Za-z0-9]+\.[-_A-Za-z0-9]+$/;
const visible = z.string().regex(/^[!-~]{1,255}$/);
const Header = z.strictObject({ alg: z.literal("RS256"), kid: visible, typ: z.string().max(32) });
const KeySet = z.object({ keys: z.array(z.record(z.string(), z.unknown())).min(1).max(32) });
const PublicKey = z.object({
  kid: visible,
  kty: z.literal("RSA"),
  alg: z.literal("RS256"),
  use: z.literal("sig"),
  n: z.string().regex(/^[-_a-zA-Z0-9]{342,1366}$/),
  e: z.literal("AQAB"),
  key_ops: z.tuple([z.literal("verify")]).optional(),
});

export function parseMcpBearer(rawHeaders: readonly string[], url: string): string | null {
  if (url !== RESOURCE_PATH) return null;
  let value: string | undefined;
  for (let n = 0; n < rawHeaders.length; n += 2) {
    const name = rawHeaders[n]?.toLowerCase();
    if (name === "cookie" || name === "proxy-authorization" || name === "x-api-key") return null;
    if (name !== "authorization") continue;
    if (value !== undefined) return null;
    value = rawHeaders[n + 1] ?? "";
  }
  if (!value || value.length > maxTokenBytes + 7 || !/^Bearer /i.test(value)) return null;
  const token = value.slice(7);
  return compact.test(token) ? token : null;
}

export type McpIdentity = {
  issuer: string;
  resource: string;
  subjectKey: string;
  clientId: string;
  issuedAt: number;
  expiresAt: number;
  scopes: ExternalMcpScope[];
};
function routeKey(core: IssuerCore, policy: EnabledMcpPolicy, client: string, subject: string) {
  return createHmac("sha256", core.env.OCW_ENCRYPTION_KEY)
    .update(canonicalJson(["mcp-subject-v1", policy.issuer, policy.resource, client, subject]))
    .digest("hex");
}

async function signed(
  core: IssuerCore,
  policy: EnabledMcpPolicy,
  token: string,
  kind: "access" | "identity",
  signal?: AbortSignal,
): Promise<(JWTPayload & { sub: string; iat: number; exp: number }) | null> {
  if (token.length > maxTokenBytes || !compact.test(token)) return null;
  const header = Header.parse(decodeProtectedHeader(token));
  const identity = kind === "identity";
  if (identity || policy.profile.tokenClass === "keycloak") {
    if (header.typ !== "JWT") return null;
  } else if (!["at+jwt", "application/at+jwt"].includes(header.typ.toLowerCase())) return null;
  // The header chooses one ID from the one pinned set. It cannot select an
  // algorithm, a network destination, an embedded key or a second candidate.
  const matches = KeySet.parse(await issuerJson(core, { purpose: "keys" }, signal)).keys.filter(
    (k) => k.kid === header.kid,
  );
  if (matches.length !== 1 || matches[0]?.d !== undefined) return null;
  const pub = PublicKey.parse(matches[0]);
  const key = await importJWK({ kty: pub.kty, e: pub.e, n: pub.n, alg: pub.alg }, policy.profile.algorithm);
  const audience = identity ? policy.profile.linking.id : policy.resource;
  const { payload } = await jwtVerify(token, key, {
    issuer: policy.issuer,
    audience,
    algorithms: [policy.profile.algorithm],
    requiredClaims: ["exp", "iat", "sub", "aud", "iss"],
    clockTolerance: 0,
  });
  const now = Math.floor(Date.now() / 1000);
  const aud =
    typeof payload.aud === "string" ? payload.aud : payload.aud?.length === 1 ? payload.aud[0] : null;
  if (
    aud !== audience ||
    !visible.safeParse(payload.sub).success ||
    !payload.iat ||
    !payload.exp ||
    !Number.isSafeInteger(payload.exp) ||
    !Number.isSafeInteger(payload.iat) ||
    payload.iat > now ||
    payload.exp <= now ||
    payload.exp <= payload.iat ||
    payload.exp - payload.iat > (identity ? 600 : 3600) ||
    (payload.nbf !== undefined && (!Number.isSafeInteger(payload.nbf) || payload.nbf > now)) ||
    signal?.aborted
  )
    return null;
  return { ...payload, sub: visible.parse(payload.sub), iat: payload.iat, exp: payload.exp };
}
async function access(
  core: IssuerCore,
  policy: EnabledMcpPolicy,
  token: string,
  linking: boolean,
  signal?: AbortSignal,
) {
  const data = await signed(core, policy, token, "access", signal);
  if (
    !data ||
    data.cnf !== undefined ||
    data.act !== undefined ||
    data.authorization_details !== undefined ||
    (data.grant_type !== undefined && data.grant_type !== "authorization_code") ||
    (data.gty !== undefined && data.gty !== "authorization_code")
  )
    return null;
  const keycloak = policy.profile.tokenClass === "keycloak";
  if (keycloak && (data.typ !== "Bearer" || !visible.safeParse(data.sid).success)) return null;
  const client = McpClientId.parse(keycloak ? data.azp : data.client_id);
  if (
    (data.client_id !== undefined && data.client_id !== client) ||
    (data.azp !== undefined && data.azp !== client)
  )
    return null;
  if (linking ? client !== policy.profile.linking.id : !policy.profile.clients.some((c) => c.id === client))
    return null;
  if (typeof data.scope !== "string" || data.scope.length > 512) return null;
  const entries = data.scope.split(" ");
  if (!entries.length || new Set(entries).size !== entries.length) return null;
  if (linking && (entries.length !== 1 || entries[0] !== "openid")) return null;
  const scopes = linking ? [] : entries.map((s) => ExternalMcpScope.parse(s));
  const grant: SignedGrant = {
    client,
    sub: data.sub,
    jti: visible.parse(data.jti),
    issuedAt: data.iat,
    expiresAt: data.exp,
    scope: data.scope,
    nbf: data.nbf,
  };
  if (!(await introspectMcp(core, policy, token, grant, signal))) return null;
  return { grant, scopes };
}
/** The only value handed to the resolver is an authenticated routing fact.
 * Neither the bearer nor a provider subject is a domain identity. */
export async function verifyMcpBearer(
  core: IssuerCore,
  token: string,
  signal?: AbortSignal,
): Promise<McpIdentity | null> {
  try {
    if (token.length > maxTokenBytes || !compact.test(token)) return null;
    const policy = await discoverMcpIssuer(core, signal);
    if (!policy) return null;
    const verified = await access(core, policy, token, false, signal);
    if (!verified) return null;
    const { grant, scopes } = verified;
    return {
      issuer: policy.issuer,
      resource: policy.resource,
      clientId: grant.client,
      subjectKey: routeKey(core, policy, grant.client, grant.sub),
      issuedAt: grant.issuedAt,
      expiresAt: grant.expiresAt,
      scopes,
    };
  } catch {
    return null;
  }
}

/** Both signed proofs must identify the same public subject in the same
 * issuer namespace, and the identity proof must belong to this interaction. */
export async function verifyMcpLinkProof(
  core: IssuerCore,
  proof: { idToken: string; accessToken: string; nonce: string; startedAt: number; clientId: string },
  signal?: AbortSignal,
) {
  try {
    const policy = await discoverMcpIssuer(core, signal);
    if (!policy?.profile.clients.some((c) => c.id === proof.clientId)) return null;
    const identity = await signed(core, policy, proof.idToken, "identity", signal);
    if (
      !identity ||
      identity.nonce !== proof.nonce ||
      identity.iat < proof.startedAt ||
      typeof identity.auth_time !== "number" ||
      !Number.isSafeInteger(identity.auth_time) ||
      identity.auth_time < proof.startedAt ||
      identity.auth_time > identity.iat ||
      (identity.azp !== undefined && identity.azp !== policy.profile.linking.id)
    )
      return null;
    const live = await access(core, policy, proof.accessToken, true, signal);
    if (!live || live.grant.sub !== identity.sub || live.grant.issuedAt < proof.startedAt) return null;
    return routeKey(core, policy, proof.clientId, identity.sub);
  } catch {
    return null;
  }
}
