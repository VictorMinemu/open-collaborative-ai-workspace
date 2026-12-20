import { z } from "zod";
import type { Core } from "../../core";
import { fetchMcpIssuer } from "../../lib/egress";
import { type EnabledMcpPolicy, issuerSecret } from "./oauth-policy";
export type IssuerCore = Pick<Core, "env" | "secretStore">;
export async function issuerJson(
  core: IssuerCore,
  call: Parameters<typeof fetchMcpIssuer>[1],
  signal?: AbortSignal,
) {
  const response = await fetchMcpIssuer(core.env, call, signal);
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (
    response.status !== 200 ||
    (type !== "application/json" && !(call.purpose === "keys" && type === "application/jwk-set+json"))
  ) {
    await response.body?.cancel();
    throw new Error("Issuer response unavailable");
  }
  const value: unknown = await response.json();
  return value;
}

const includes = (value: string) =>
  z
    .array(z.string().max(256))
    .max(128)
    .refine((entries) => entries.includes(value));
const Metadata = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  introspection_endpoint: z.string(),
  jwks_uri: z.string(),
  response_types_supported: includes("code"),
  grant_types_supported: includes("authorization_code"),
  subject_types_supported: includes("public"),
  code_challenge_methods_supported: includes("S256"),
  id_token_signing_alg_values_supported: includes("RS256"),
  authorization_response_iss_parameter_supported: z.literal(true),
  token_endpoint_auth_methods_supported: includes("client_secret_basic"),
  introspection_endpoint_auth_methods_supported: includes("client_secret_basic"),
});

/** Discovery is only a compatibility check. No URL obtained here becomes
 * a network destination. Ignore any offer to dynamically register a client. */
export async function discoverMcpIssuer(
  core: IssuerCore,
  signal?: AbortSignal,
): Promise<EnabledMcpPolicy | null> {
  const policy = core.env.mcpOAuth;
  if (!policy.enabled) return null;
  try {
    const metadata = Metadata.parse(await issuerJson(core, { purpose: "discovery" }, signal));
    const { profile } = policy;
    if (
      metadata.issuer !== policy.issuer ||
      metadata.authorization_endpoint !== profile.authorization ||
      metadata.token_endpoint !== profile.token ||
      metadata.jwks_uri !== profile.keys ||
      metadata.introspection_endpoint !== profile.introspection ||
      signal?.aborted
    )
      return null;
    return policy;
  } catch {
    return null;
  }
}

export function issuerAuthorization(
  core: IssuerCore,
  client: EnabledMcpPolicy["profile"]["linking"] | EnabledMcpPolicy["profile"]["inspector"],
) {
  const encode = (s: string) => new URLSearchParams([["", s]]).toString().slice(1);
  const secret = issuerSecret(core, client.secretRef);
  return `Basic ${Buffer.from(`${encode(client.id)}:${encode(secret)}`).toString("base64")}`;
}
