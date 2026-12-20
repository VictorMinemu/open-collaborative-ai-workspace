/** Local HTTPS proof server. There is no route to load a real account,
 * external identity provider, device profile, or reusable key. */
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import { loadEnv } from "./config/env";
import { createEgress } from "./lib/egress";
import { createEnvFileSecretStore } from "./lib/secret-store";
import { mcpTestBase, reviewedMcp } from "./testing-mcp-profile";

const random = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const seconds = () => Math.floor(Date.now() / 1000);
const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;
const signingPair = async () => ({ ...(await generateKeyPair("RS256")), kid: randomUUID() });

type Code = {
  sub: string;
  redirect: string;
  id: string;
  challenge: string;
  scope: string;
  nonce: string;
  time: number;
};
type Overrides = { claims?: JWTPayload; header?: Record<string, string> };
type Controls = {
  metadata: Record<string, unknown>;
  introspection: Record<string, unknown>;
  discovery: "ok" | "redirect" | "oversize" | "text" | "outage";
  offline: boolean;
  identity: Record<string, unknown>;
  access: Record<string, unknown>;
};
function pendingInspection(nth = 1) {
  const start = Promise.withResolvers<void>(),
    done = Promise.withResolvers<void>();
  return {
    ready: () => --nth === 0,
    entered: start.promise,
    release: () => done.resolve(),
    wait: () => {
      start.resolve();
      return done.promise;
    },
  };
}
export async function startMcpIssuer() {
  if (process.env.NODE_ENV !== "test") throw Error("A local test process is required");
  const name = "issuer.ocw.test";
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs8",
    format: "pem",
  });
  const cert = execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-new",
      "-key",
      "/dev/stdin",
      "-days",
      "1",
      "-subj",
      `/CN=${name}`,
      "-addext",
      `subjectAltName=DNS:${name}`,
    ],
    { input: key, stdio: ["pipe", "pipe", "ignore"], encoding: "utf8" },
  );
  const previous = getCACertificates();
  const subjects = new Set([randomUUID() as string, randomUUID() as string]);
  const [subject, other] = Array.from(subjects);
  const counts = {
    discovery: 0,
    keys: 0,
    authorization: 0,
    token: 0,
    introspection: 0,
    unknown: 0,
    resourceAuthorizations: 0,
    resourceExchanges: 0,
  };
  const controls: Controls = {
    metadata: {},
    introspection: {},
    identity: {},
    access: {},
    discovery: "ok",
    offline: false,
  };
  let inspection: ReturnType<typeof pendingInspection> | undefined;
  let keys = await signingPair();
  const codes = new Map<string, Code>();
  const grants = new Map<string, JWTPayload>();
  const approvals = new Map<string, string>();
  const listener = createServer({ key, cert }, (req, res) => {
    void handle(req, res).catch(() => {
      res.statusCode = 500;
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => resolve());
  });
  const address = listener.address();
  if (!address || typeof address === "string") throw Error("Failed to start local test issuer");
  const { env: settings, profile } = reviewedMcp(`https://${name}:${address.port}/realms/local`);
  const env = {
    ...settings,
    OCW_TRUST_PROXY: "127.0.0.1/32",
    OCW_EGRESS_TEST_HOSTS: `${name}=127.0.0.1`,
    OCW_MCP_LINK_SECRET: random(),
    OCW_MCP_INTROSPECTION_SECRET: random(),
  };
  const core = { env: loadEnv({ ...mcpTestBase, ...env }), secretStore: createEnvFileSecretStore(env) };
  const policy = core.env.mcpOAuth;
  if (!policy.enabled) throw Error("Missing synthetic profile");
  const issuer = policy.issuer,
    resource = policy.resource;
  const [client] = profile.clients;
  if (!client || !other || !subject) throw Error("Incomplete synthetic setup");
  const selectedClient = client;
  const metadata = {
    issuer,
    authorization_endpoint: profile.authorization,
    token_endpoint: profile.token,
    jwks_uri: profile.keys,
    introspection_endpoint: profile.introspection,
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
    grant_types_supported: ["authorization_code"],
    authorization_response_iss_parameter_supported: true,
    token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
    introspection_endpoint_auth_methods_supported: ["client_secret_basic"],
  };
  const transport = createEgress({ platformHosts: [], testHosts: core.env.OCW_EGRESS_TEST_HOSTS });
  setDefaultCACertificates([...previous, cert]);
  async function issue({ claims = {}, header = {} }: Overrides = {}) {
    const now = seconds();
    const payload = {
      iss: issuer,
      aud: resource,
      sub: subject,
      client_id: selectedClient.id,
      iat: now,
      nbf: now,
      exp: now + 300,
      jti: randomUUID(),
      scope: "identity:read",
      grant_type: "authorization_code",
      ...claims,
    };
    const token = await new SignJWT(payload)
      .setProtectedHeader({ typ: "at+jwt", kid: keys.kid, ...header, alg: "RS256" })
      .sign(keys.privateKey);
    grants.set(digest(token), payload);
    return token;
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", issuer);
    const endpoint = url.origin + url.pathname;
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", "application/json");
    const send = (value: unknown, status = 200) => {
      res.statusCode = status;
      res.end(JSON.stringify(value));
    };
    const reject = () => send({ error: "invalid_grant" }, 400);
    if (endpoint === profile.discovery && req.method === "GET") {
      counts.discovery++;
      if (controls.discovery === "redirect") {
        res.setHeader("location", `${issuer}/unknown`);
        return send({}, 302);
      }
      if (controls.discovery === "outage") return send({}, 503);
      if (controls.discovery === "oversize") return send({ ...metadata, extra: "x".repeat(50000) });
      if (controls.discovery === "text") res.setHeader("content-type", "text/plain");
      return send({ ...metadata, ...controls.metadata });
    }
    if (endpoint === profile.keys && req.method === "GET") {
      counts.keys++;
      return send({
        keys: [{ ...(await exportJWK(keys.publicKey)), use: "sig", kid: keys.kid, alg: "RS256" }],
      });
    }
    if (endpoint === profile.authorization && req.method === "GET") {
      counts.authorization++;
      const q = url.searchParams;
      const state = q.get("state") ?? "";
      const user = approvals.get(state);
      approvals.delete(state);
      const id = q.get("client_id") ?? "",
        redirect = q.get("redirect_uri") ?? "",
        challenge = q.get("code_challenge") ?? "";
      const linking = id === profile.linking.id;
      if (
        !user ||
        !state ||
        q.get("response_type") !== "code" ||
        q.get("code_challenge_method") !== "S256" ||
        !/^[-_a-zA-Z0-9]{43}$/.test(challenge) ||
        (linking
          ? redirect !== profile.linking.redirect || !q.get("nonce")
          : id !== selectedClient.id || !selectedClient.redirects.includes(redirect)) ||
        q.getAll("resource").length !== 1 ||
        q.get("resource") !== resource
      )
        return reject();
      counts.resourceAuthorizations++;
      const code = random(),
        callback = new URL(redirect);
      codes.set(digest(code), {
        sub: user,
        redirect,
        id,
        challenge,
        scope: q.get("scope") ?? "",
        nonce: q.get("nonce") ?? "",
        time: seconds(),
      });
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", state);
      callback.searchParams.set("iss", issuer);
      res.setHeader("location", callback.href);
      return send({}, 302);
    }
    let body = "";
    for await (const part of req) {
      body += String(part);
      if (body.length > 32768) return reject();
    }
    const q = new URLSearchParams(body);
    if (endpoint === profile.token && req.method === "POST") {
      counts.token++;
      const codeKey = digest(q.get("code") ?? ""),
        stored = codes.get(codeKey);
      codes.delete(codeKey);
      if (
        !stored ||
        stored.time + 120 < seconds() ||
        q.get("grant_type") !== "authorization_code" ||
        q.getAll("resource").length !== 1 ||
        q.get("resource") !== resource ||
        q.get("redirect_uri") !== stored.redirect ||
        digest(q.get("code_verifier") ?? "") !== stored.challenge
      )
        return reject();
      const linking = stored.id === profile.linking.id;
      if (
        linking
          ? req.headers.authorization !== basic(profile.linking.id, env.OCW_MCP_LINK_SECRET)
          : req.headers.authorization || q.get("client_id") !== stored.id
      )
        return reject();
      counts.resourceExchanges++;
      const access_token = await issue({
        claims: { client_id: stored.id, sub: stored.sub, scope: stored.scope, ...controls.access },
      });
      const now = seconds();
      const id_token = linking
        ? await new SignJWT({
            iss: issuer,
            aud: stored.id,
            sub: stored.sub,
            nonce: stored.nonce,
            iat: now,
            auth_time: stored.time,
            exp: now + 120,
            ...controls.identity,
          })
            .setProtectedHeader({ typ: "JWT", kid: keys.kid, alg: "RS256" })
            .sign(keys.privateKey)
        : undefined;
      return send({ token_type: "Bearer", scope: stored.scope, expires_in: 300, access_token, id_token });
    }
    if (endpoint === profile.introspection && req.method === "POST") {
      counts.introspection++;
      if (controls.offline) return send({}, 503);
      if (req.headers.authorization !== basic(profile.inspector.id, env.OCW_MCP_INTROSPECTION_SECRET))
        return send({}, 401);
      if (inspection?.ready()) {
        const wait = inspection;
        inspection = undefined;
        await wait.wait();
      }
      const claims = grants.get(digest(q.get("token") ?? ""));
      if (!claims) return send({ active: false });
      return send({ ...claims, active: true, token_type: "Bearer", ...controls.introspection });
    }
    counts.unknown++;
    return send({}, 404);
  }
  const request = async (url: string | URL, options?: RequestInit) => {
    if (new URL(url).origin !== new URL(issuer).origin) throw Error("Fixture origin mismatch");
    return transport.fetch(url, options, { timeoutMs: 3000, maxBytes: 32768 });
  };
  return {
    env,
    core,
    policy,
    counts,
    metadata,
    subject,
    other,
    controls,
    issue,
    request,
    rotate: async () => {
      keys = await signingPair();
    },
    revoke: (token: string) => grants.delete(digest(token)),
    active: async (token: string) => {
      const result = await request(profile.introspection, {
        method: "POST",
        headers: { authorization: basic(profile.inspector.id, env.OCW_MCP_INTROSPECTION_SECRET) },
        body: new URLSearchParams({ token }),
      });
      return ((await result.json()) as { active?: unknown }).active === true;
    },
    authorize: async (url: URL, user: string = subject, approved = true) => {
      if (!subjects.has(user)) throw Error("Only the synthetic accounts may authorize");
      const state = url.searchParams.get("state");
      if (approved && state) approvals.set(state, user);
      try {
        return await request(url);
      } finally {
        if (state) approvals.delete(state);
      }
    },
    delayInspection: (nth = 1) => {
      inspection = pendingInspection(nth);
      return inspection;
    },
    stop: async () => {
      setDefaultCACertificates(previous);
      inspection?.release();
      grants.clear();
      codes.clear();
      approvals.clear();
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    },
  };
}
export type McpIssuerFixture = Awaited<ReturnType<typeof startMcpIssuer>>;
