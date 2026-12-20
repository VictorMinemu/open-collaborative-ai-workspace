import { z } from "zod";
import { type IssuerCore, issuerAuthorization, issuerJson } from "./oauth-discovery";
import type { EnabledMcpPolicy } from "./oauth-policy";

const Active = z.object({
  active: z.literal(true),
  iss: z.string(),
  sub: z.string(),
  client_id: z.string(),
  aud: z.union([z.string(), z.tuple([z.string()])]),
  scope: z.string(),
  exp: z.int(),
  iat: z.int(),
  jti: z.string(),
  token_type: z.string().regex(/^Bearer$/i),
  azp: z.string().optional(),
  nbf: z.int().optional(),
});
export type SignedGrant = {
  sub: string;
  client: string;
  issuedAt: number;
  expiresAt: number;
  jti: string;
  scope: string;
  nbf?: number | undefined;
};

export function sameScope(a: string, b: string) {
  const norm = (s: string) => s.split(" ").sort().join(" ");
  return norm(a) === norm(b);
}
/** One request, one live status. No positive cache, fallback or retry. */
export async function introspectMcp(
  core: IssuerCore,
  policy: EnabledMcpPolicy,
  token: string,
  grant: SignedGrant,
  signal?: AbortSignal,
) {
  try {
    const data = Active.parse(
      await issuerJson(
        core,
        {
          purpose: "introspection",
          authorization: issuerAuthorization(core, policy.profile.inspector),
          body: new URLSearchParams({ token, token_type_hint: "access_token" }),
        },
        signal,
      ),
    );
    const audience = typeof data.aud === "string" ? data.aud : data.aud[0];
    return (
      !signal?.aborted &&
      data.iss === policy.issuer &&
      data.sub === grant.sub &&
      audience === policy.resource &&
      data.client_id === grant.client &&
      (!data.azp || data.azp === grant.client) &&
      data.iat === grant.issuedAt &&
      data.exp === grant.expiresAt &&
      data.exp > Math.floor(Date.now() / 1000) &&
      data.jti === grant.jti &&
      (data.nbf === undefined || data.nbf === grant.nbf) &&
      sameScope(grant.scope, data.scope)
    );
  } catch {
    return false;
  }
}
