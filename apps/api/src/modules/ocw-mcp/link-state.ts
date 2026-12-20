import { createHash, createHmac, randomUUID } from "node:crypto";
import { canonicalJson, Id, McpClientId } from "@ocw/contracts";
import { z } from "zod";
import { decodeKey } from "../../config/env";
import type { AuthContext, Core } from "../../core";
import { open, randomToken, safeEqual, seal, sha256Hex } from "../../lib/crypto";
import { conflict } from "../../lib/errors";
import { issuerAuthorization, issuerJson } from "./oauth-discovery";
import type { InstalledMcp } from "./oauth-policy";
import { verifyMcpLinkProof } from "./oauth-verify";

const expirySeconds = 300;
const Failure = () => conflict("Start a new connection and try again.", "mcp_link_changed");
const common = {
  id: Id,
  clientId: McpClientId,
  generation: z.int().positive(),
  policyId: Id,
  revision: z.int().positive(),
  expires: z.int().positive(),
};
const LinkState = z.discriminatedUnion("phase", [
  z.strictObject({
    ...common,
    phase: z.literal("awaiting"),
    verifier: z.string(),
    nonce: z.string(),
    stateHash: z.string(),
  }),
  z.strictObject({ ...common, phase: z.enum(["exchanging", "failed"]) }),
  z.strictObject({ ...common, phase: z.literal("verified"), subjectKey: z.string().regex(/^[0-9a-f]{64}$/) }),
]);
type State = z.infer<typeof LinkState>;
type Current = { state: State; raw: string };
const Envelope = z.strictObject({ ciphertext: z.string(), iv: z.string(), tag: z.string() });
function channel(core: Core, auth: AuthContext) {
  const master = decodeKey(core.env.OCW_ENCRYPTION_KEY);
  if (!master) throw Failure();
  const key = createHmac("sha256", master).update("mcp-identity-proof-v1").digest();
  const tag = createHmac("sha256", key)
    .update(canonicalJson([auth.organizationId, auth.userId, auth.sessionId]))
    .digest("hex");
  return { key, name: `mcp-link:v1:${tag}` };
}
const replace = `if redis.call('get',KEYS[1]) ~= ARGV[1] then return 0 end
 if ARGV[2] == '' then return redis.call('del',KEYS[1]) end
 redis.call('set',KEYS[1],ARGV[2],'KEEPTTL')
 return 1`;
export async function pendingLink(core: Core, auth: AuthContext): Promise<Current | null> {
  const { key, name } = channel(core, auth);
  const raw = await core.bus.pub.get(name);
  if (!raw) return null;
  try {
    const state = LinkState.parse(JSON.parse(open(key, Envelope.parse(JSON.parse(raw)), name)));
    return state.expires > Date.now() ? { state, raw } : null;
  } catch {
    return null;
  }
}
/** Compare the complete encrypted state, including the current phase.
 * Stale browser returns cannot overwrite cancellation or a later attempt. */
async function transition(core: Core, auth: AuthContext, expected: string, next: State | null) {
  const { key, name } = channel(core, auth);
  const raw = next ? JSON.stringify(seal(key, JSON.stringify(next), name)) : "";
  const result = await core.bus.pub.eval(replace, { keys: [name], arguments: [expected, raw] });
  if (result !== 1) throw Failure();
  return raw;
}
export async function consumePending(core: Core, auth: AuthContext, current: Current) {
  await transition(core, auth, current.raw, null);
  if (current.state.expires <= Date.now()) throw Failure();
}
export async function beginMcpLink(
  core: Core,
  auth: AuthContext,
  installed: InstalledMcp,
  client: { id: string; clientId: string; revision: number },
) {
  const { key, name } = channel(core, auth);
  const { policy, generation } = installed;
  const state = randomToken(),
    nonce = randomToken(),
    verifier = randomToken();
  const pending: State = {
    id: randomUUID(),
    phase: "awaiting",
    clientId: client.clientId,
    policyId: client.id,
    generation,
    revision: client.revision,
    expires: Date.now() + expirySeconds * 1000,
    stateHash: sha256Hex(state),
    nonce,
    verifier,
  };
  const authorization = new URL(policy.profile.authorization);
  authorization.search = new URLSearchParams({
    client_id: policy.profile.linking.id,
    scope: "openid",
    response_type: "code",
    redirect_uri: policy.profile.linking.redirect,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    resource: policy.resource,
    state,
    nonce,
    max_age: "0",
    prompt: "login",
  }).toString();
  await core.bus.pub.set(name, JSON.stringify(seal(key, JSON.stringify(pending), name)), {
    EX: expirySeconds,
  });
  return { url: authorization.href };
}
const Callback = z.strictObject({
  state: z.string().max(128),
  code: z.string().regex(/^[!-~]{1,2048}$/),
  iss: z.string().max(512),
  session_state: z.string().max(256).optional(),
});
const Proof = z.object({
  id_token: z.string().min(1).max(16384),
  access_token: z.string().min(1).max(16384),
  token_type: z.string().regex(/^Bearer$/i),
});
export async function returnMcpLink(
  core: Core,
  auth: AuthContext,
  installed: InstalledMcp,
  query: unknown,
  verify: (clientId: string, policyId: string, revision: number) => Promise<boolean>,
) {
  const pending = await pendingLink(core, auth);
  const existing = pending?.state;
  if (!pending || !existing || existing.phase !== "awaiting") return;
  const callback = Callback.safeParse(query);
  const { id, clientId, policyId, revision, generation, expires } = existing;
  const base = { id, clientId, policyId, revision, generation, expires };
  const { policy } = installed;
  if (!callback.success || !safeEqual(existing.stateHash, sha256Hex(callback.data.state))) return;
  const current = await transition(core, auth, pending.raw, { ...base, phase: "exchanging" });
  let verified: string | null = null;
  try {
    if (
      callback.data.iss !== policy.issuer ||
      generation !== installed.generation ||
      !(await verify(clientId, policyId, revision))
    )
      throw Failure();
    const signal = AbortSignal.timeout(12000);
    const response = Proof.parse(
      await issuerJson(
        core,
        {
          purpose: "token",
          authorization: issuerAuthorization(core, policy.profile.linking),
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: callback.data.code,
            redirect_uri: policy.profile.linking.redirect,
            code_verifier: existing.verifier,
            resource: policy.resource,
          }),
        },
        signal,
      ),
    );
    const candidate = await verifyMcpLinkProof(
      core,
      {
        accessToken: response.access_token,
        idToken: response.id_token,
        clientId,
        nonce: existing.nonce,
        startedAt: Math.floor(expires / 1000) - expirySeconds,
      },
      signal,
    );
    if (candidate && expires > Date.now() && (await verify(clientId, policyId, revision)))
      verified = candidate;
  } catch {
    /* Opaque failure. Do not put a provider response or callback in a diagnostic. */
  }
  await transition(
    core,
    auth,
    current,
    verified ? { ...base, phase: "verified", subjectKey: verified } : { ...base, phase: "failed" },
  );
}
