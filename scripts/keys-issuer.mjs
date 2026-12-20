/** No provider URL, registration or username can be supplied to this local proof. */
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "node:tls";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { chromium } from "@playwright/test";
import {
  caddy,
  checkedProfile,
  issuerPlan,
  keycloak,
  policy,
  realmFor,
} from "../infra/keys-issuer/profile.mjs";
import { privateResourceBusy, runKeysE2e } from "./keys-e2e.mjs";

const compose = "infra/keys-issuer/compose.yaml";
const sdk = createRequire(new URL("../apps/api/package.json", import.meta.url));
const { startAuthorization, exchangeAuthorization } = sdk("@modelcontextprotocol/sdk/client/auth.js");
const { OAuthMetadataSchema } = sdk("@modelcontextprotocol/sdk/shared/auth.js");
const failure = () => new Error("Private issuer proof failed");
function check(ok) {
  if (!ok) throw failure();
}
const save = (path, data) => writeFileSync(path, data, { mode: 0o600, flag: "wx" });
function docker(env, ...args) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 90000,
    env,
  }).trim();
}
function projects(plan) {
  return [
    ["ps", "-aq"],
    ["network", "ls", "-q"],
    ["volume", "ls", "-q"],
  ].map((cmd) => docker(process.env, ...cmd, "--filter", `label=com.docker.compose.project=${plan.project}`));
}
function ensureOwned(plan) {
  for (const [index, ids] of projects(plan).entries()) {
    if (!ids) continue;
    const kind = ["container", "network", "volume"][index];
    const labels = docker(
      process.env,
      kind,
      "inspect",
      "--format",
      index === 0 ? '{{index .Config.Labels "ocw.keys-lease"}}' : '{{index .Labels "ocw.keys-lease"}}',
      ...ids.split("\n"),
    );
    check(labels.split("\n").every((v) => v === plan.id));
  }
}
export function checkIssuerStack(plan, source, busy = privateResourceBusy) {
  check(isDeepStrictEqual(plan, issuerPlan(plan.block, plan.id)));
  check(source === readFileSync(compose, "utf8"));
  const images = Array.from(source.matchAll(/^[ ]+image: (\S+)$/gm), (m) => m[1]);
  check(isDeepStrictEqual(images, [keycloak, policy, caddy]));
  check(
    (source.match(/"127\.0\.0\.1:/g) || []).length === 2 &&
      !source.includes("0.0.0.0") &&
      !source.includes("network_mode:"),
  );
  check(!busy("project", plan.project));
  for (const network of ["default", "protected"]) check(!busy("network", `${plan.project}_${network}`));
  for (const service of ["issuer", "policy", "proxy"])
    check(!busy("container", `${plan.project}-${service}-1`));
  return true;
}
export async function withIssuerRun(claim, run, release) {
  check(await claim());
  try {
    return await run();
  } finally {
    await release();
  }
}
function privateContext() {
  const {
    OCW_KEYS_RUN_DIR: dir,
    OCW_KEYS_BLOCK: block,
    OCW_KEYS_RUN_ID: id,
    OCW_E2E_ENV_FILE: file,
  } = process.env;
  check(
    dir &&
      id &&
      file === join(dir, ".env") &&
      process.env.OCW_KEYS_PRIVATE === "1" &&
      !(statSync(dir).mode & 0o077) &&
      readFileSync(join(dir, "claimed"), "utf8") === id,
  );
  const plan = issuerPlan(Number(block), id);
  const env = {
    ...process.env,
    KEYS_ISSUER_ORIGIN: new URL(plan.issuer).origin,
    KEYS_SITE: plan.site,
    KEYS_SITE_PORT: String(plan.sitePort),
    KEYS_ISSUER_PORT: String(plan.issuerPort),
    KEYS_NETWORK: plan.subnet,
    KEYS_BACKEND_NETWORK: plan.backendSubnet,
  };
  const dc = (...args) =>
    docker(env, "compose", "--env-file", file, "-p", plan.project, "-f", compose, ...args);
  const stage = (label) => writeFileSync(join(dir, "issuer-stage"), label, { mode: 0o600 });
  return { dir, plan, stage, dc };
}
function pinnedFetch(plan, ca) {
  const origins = [new URL(plan.issuer).origin, plan.site];
  return async (input, init = {}) => {
    const url = new URL(input);
    check(origins.includes(url.origin) && !url.username && !url.password);
    const headers = Object.fromEntries(new Headers(init.headers));
    const body = init.body ? String(init.body) : "";
    if (body) headers["content-length"] = String(Buffer.byteLength(body));
    return new Promise((resolve, reject) => {
      const req = request(
        url,
        {
          method: init.method || "GET",
          headers,
          ca,
          lookup: (_host, _opts, cb) => cb(null, "127.0.0.1", 4),
          family: 4,
          signal: AbortSignal.timeout(5000),
        },
        (res) => {
          const parts = [];
          let size = 0;
          res.on("data", (part) => {
            size += part.length;
            if (size > 262144) {
              req.destroy();
              reject(failure());
            } else parts.push(part);
          });
          res.on("error", () => reject(failure()));
          res.on("end", () =>
            resolve(
              new Response([204, 304].includes(res.statusCode) ? null : Buffer.concat(parts), {
                status: res.statusCode,
                headers: res.headers,
              }),
            ),
          );
        },
      );
      req.on("error", () => reject(failure()));
      req.end(body);
    });
  };
}
async function metadataFor(plan, profile, fetchFn) {
  for (let step = 0; step < 210; step++) {
    const response = await fetchFn(profile.discovery).catch(() => null);
    if (response?.ok) {
      const parsed = await response.json();
      check(
        parsed.issuer === plan.issuer &&
          parsed.authorization_endpoint === profile.authorization &&
          parsed.token_endpoint === profile.token &&
          parsed.jwks_uri === profile.keys &&
          parsed.introspection_endpoint === profile.introspection,
      );
      check(
        parsed.authorization_response_iss_parameter_supported &&
          parsed.code_challenge_methods_supported.includes("S256"),
      );
      return OAuthMetadataSchema.parse(parsed);
    }
    await delay(1000);
  }
  throw failure();
}
// Pin the two short-lived leaf keys after validating the process-owned
// chain. A browser is never told to ignore arbitrary certificate errors.
async function leafPin(url, ca) {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port: Number(port), servername: hostname, ca }, () => {
      try {
        check(socket.authorized);
        const cert = new X509Certificate(socket.getPeerCertificate().raw);
        resolve(
          createHash("sha256")
            .update(cert.publicKey.export({ format: "der", type: "spki" }))
            .digest("base64"),
        );
      } catch {
        reject(failure());
      } finally {
        socket.end();
      }
    });
    socket.setTimeout(5000, () => socket.destroy(failure()));
    socket.on("error", () => reject(failure()));
  });
}
async function start(ctx) {
  const { plan, dir, stage, dc } = ctx;
  stage("preflight");
  checkIssuerStack(plan, readFileSync(compose, "utf8"));
  for (const image of [caddy, keycloak, policy]) {
    const digests = JSON.parse(
      docker(process.env, "image", "inspect", image, "--format", "{{json .RepoDigests}}"),
    );
    check(digests.some((d) => d.endsWith(`@${image.split("@")[1]}`)));
  }
  check(
    docker(
      process.env,
      "image",
      "inspect",
      keycloak,
      "--format",
      '{{index .Config.Labels "org.opencontainers.image.version"}}',
    ) === "26.8.2",
  );
  check(docker(process.env, "image", "inspect", policy, "--format", "{{.Config.User}}") === "haproxy");
  const tags = JSON.parse(
    docker(process.env, "image", "inspect", policy, "--format", "{{json .Config.Env}}"),
  );
  check(
    tags.includes("HAPROXY_VERSION=3.4.9") &&
      tags.includes("HAPROXY_SHA256=896c55b6029ec2a841617e92a327a335f36a8968e7d51a47eada159673c2f320"),
  );
  const fixture = realmFor(plan);
  const profile = checkedProfile(plan, fixture);
  // A private parent contains the two read-only mounts. Only the disposable
  // non-root container needs traversable permissions inside the mounted folder.
  const imported = join(dir, "issuer-import");
  mkdirSync(imported, { mode: 0o755 });
  writeFileSync(join(imported, `${fixture.realm.realm}-realm.json`), JSON.stringify(fixture.realm), {
    mode: 0o644,
    flag: "wx",
  });
  const config = readFileSync("infra/caddy/Caddyfile", "utf8");
  check(config.includes("reverse_proxy api:4000") && config.includes("reverse_proxy web:3000"));
  const proxy = config
    .replace("reverse_proxy api:4000", `reverse_proxy host.docker.internal:${plan.block * 100 + 90}`)
    .replace("reverse_proxy web:3000", `reverse_proxy host.docker.internal:${plan.block * 100 + 89}`);
  writeFileSync(
    join(dir, "Caddyfile"),
    `${proxy}
${new URL(plan.issuer).origin} {
 tls internal
 reverse_proxy policy:8080
}
`,
    { mode: 0o644, flag: "wx" },
  );
  save(join(dir, "issuer-claim"), plan.id);
  stage("launch");
  dc("up", "-d", "--pull", "never", "--no-build");
  ensureOwned(plan);
  stage("trust");
  let ca;
  for (let n = 0; n < 30; n++) {
    try {
      ca = dc("exec", "-T", "proxy", "cat", "/data/caddy/pki/authorities/local/root.crt");
      if (ca) break;
    } catch {}
    await delay(500);
  }
  const certificate = new X509Certificate(ca);
  check(certificate.ca);
  const fetchFn = pinnedFetch(plan, ca);
  stage("discovery");
  const metadata = await metadataFor(plan, profile, fetchFn);
  stage("pin-leaves");
  const spki = (await Promise.all([leafPin(plan.issuer, ca), leafPin(plan.site, ca)])).join(",");
  save(join(dir, "issuer-ca.crt"), ca);
  save(join(dir, "issuer-spki"), spki);
  return { fixture, profile, metadata, spki, fetchFn };
}
function close(ctx) {
  const { dir, plan, dc } = ctx;
  if (!existsSync(join(dir, "issuer-claim"))) return;
  check(readFileSync(join(dir, "issuer-claim"), "utf8") === plan.id);
  ensureOwned(plan);
  dc("down", "--volumes", "--timeout", "6");
  check(!projects(plan).some(Boolean));
}
export function exactResource(plan, audience) {
  return audience === plan.resource || isDeepStrictEqual(audience, [plan.resource]);
}

// This is the installed public client on a synthetic realm. The denial cases
// change one standard OAuth input each. Only an issuer refusal or a verifiably
// unusable token counts as a negative result. A network error fails the proof.
export async function localAuthorization(browser, ctx, server, variant = "normal") {
  const { stage, plan } = ctx;
  const { fixture, profile, metadata, fetchFn } = server;
  const client = profile.clients[0];
  const redirectUrl = client.redirects[0];
  const regular = variant === "normal";
  const step = (label) =>
    stage(
      regular
        ? label
        : `${variant
            .split("-")
            .map((part) => part.slice(0, 3))
            .join("-")}-${label}`,
    );
  step("browser");
  const page = await browser.newPage({ serviceWorkers: "block", acceptDownloads: false });
  try {
    page.setDefaultTimeout(15000);
    await page.route(`${redirectUrl}?*`, (r) => r.fulfill({ status: 200, body: "Local client" }));
    step("authorize");
    const state = crypto.randomUUID();
    const clientInformation = { client_id: client.id };
    const { authorizationUrl, codeVerifier } = await startAuthorization(plan.issuer, {
      metadata,
      clientInformation,
      redirectUrl,
      state,
      resource: plan.resource,
      scope: "identity:read",
    });
    check(authorizationUrl.origin + authorizationUrl.pathname === profile.authorization);
    const q = authorizationUrl.searchParams;
    check(q.get("resource") === plan.resource && q.get("code_challenge_method") === "S256");
    q.set("prompt", "consent");
    if (variant === "missing-authorization") q.delete("resource");
    if (variant === "different-authorization") q.set("resource", `${plan.site}/another`);
    if (variant === "wrong-callback") q.set("redirect_uri", `${plan.site}/private-client/unlisted`);
    if (variant === "missing-challenge") removeChallenge(q);
    // Missing PKCE and an unregistered callback must be rejected before
    // login. Read the initial TLS response only. Never follow an unchecked
    // redirect from these deliberately invalid local requests.
    if (variant === "missing-challenge" || variant === "wrong-callback") {
      step("refusal");
      const answer = await fetchFn(authorizationUrl);
      if (answer.status === 400) return null;
      check(variant === "missing-challenge" && [302, 303].includes(answer.status));
      step("error-location");
      const rejected = new URL(answer.headers.get("location"));
      check(rejected.origin + rejected.pathname === redirectUrl);
      const result = rejected.searchParams;
      step("error-fields");
      check(
        !result.has("code") &&
          !rejected.hash &&
          result.get("error") === "invalid_request" &&
          result.get("state") === state,
      );
      return null;
    }
    step("navigate");
    const response = await page.goto(authorizationUrl.href);
    const atProvider = () => new URL(page.url()).origin === new URL(plan.issuer).origin;
    if (!regular && atProvider() && response?.status() === 400) return null;
    check(response?.ok());
    step("identity");
    if (atProvider()) {
      await page.locator("#username").fill(fixture.username);
      await page.locator("#password").fill(fixture.password);
      await page.locator("#kc-login").click();
      step("consent");
      if (atProvider()) await page.getByRole("button", { name: /^(?:Yes|Accept|Allow)$/i }).click();
    }
    step("callback");
    await page.waitForURL(`${redirectUrl}?*`);
    const issued = new URL(page.url());
    const result = issued.searchParams;
    step("response");
    // Some providers return errors before a code (or response issuer)
    // exists. A local negative control can only classify this as a refusal.
    if (
      !regular &&
      !result.has("code") &&
      ["invalid_target", "invalid_request", "access_denied"].includes(result.get("error"))
    ) {
      check(result.get("state") === state && (!result.has("iss") || result.get("iss") === plan.issuer));
      return null;
    }
    check(result.get("iss") === plan.issuer && result.get("state") === state && !result.has("error"));
    const authorizationCode = issued.searchParams.get("code");
    check(authorizationCode);
    step("exchange");
    let refused = false;
    const exchange = async (input, init) => {
      check(new URL(input).href === profile.token);
      const body = new URLSearchParams(init.body);
      check(body.get("resource") === plan.resource && body.get("code_verifier") === codeVerifier);
      if (variant === "missing-exchange") body.delete("resource");
      if (variant === "different-exchange") body.set("resource", `${plan.site}/another`);
      if (variant === "wrong-redirect") body.set("redirect_uri", `${plan.site}/private-client/unlisted`);
      if (variant === "wrong-verifier") body.set("code_verifier", "z".repeat(64));
      const answer = await fetchFn(input, { ...init, body });
      if (!regular && answer.status === 400) {
        const error = (await answer.clone().json()).error;
        refused = ["invalid_grant", "invalid_target", "invalid_request"].includes(error);
      }
      return answer;
    };
    const tokens = await exchangeAuthorization(plan.issuer, {
      metadata,
      clientInformation,
      authorizationCode,
      codeVerifier,
      redirectUri: redirectUrl,
      resource: plan.resource,
      fetchFn: exchange,
    }).catch((e) => {
      if (refused) return null;
      throw e;
    });
    if (!tokens) return null;
    check(tokens.access_token && !tokens.refresh_token);
    step("signature");
    const { jwtVerify, createLocalJWKSet } = sdk("jose");
    const keys = await fetchFn(profile.keys);
    check(keys.ok);
    const { payload, protectedHeader } = await jwtVerify(
      tokens.access_token,
      createLocalJWKSet(await keys.json()),
      {
        issuer: plan.issuer,
        algorithms: ["RS256"],
        requiredClaims: ["sub", "exp", "iat", "iss", "jti"],
      },
    );
    check(
      protectedHeader.typ === "JWT" && payload.typ === "Bearer" && payload.azp === client.id && payload.sid,
    );
    const validAudience = exactResource(plan, payload.aud);
    if (!regular && !validAudience) return null;
    check(validAudience);
    step("inspect");
    const inspector = fixture.realm.clients[3];
    const active = async () => {
      const status = await fetchFn(profile.introspection, {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`${encodeURIComponent(inspector.clientId)}:${inspector.secret}`).toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ token: tokens.access_token, token_type_hint: "access_token" }),
      });
      check(status.ok);
      return status.json();
    };
    const proof = await active();
    const checks = {
      active: proof.active === true,
      issuer: proof.iss === plan.issuer,
      client: proof.client_id === client.id,
      scope: proof.scope === "identity:read" && proof.scope === payload.scope,
      subject: proof.sub === payload.sub,
      identifier: proof.jti === payload.jti,
      audience: exactResource(plan, proof.aud),
      type: proof.token_type === "Bearer",
      expiration: proof.iat === payload.iat && proof.exp === payload.exp,
    };
    for (const [name, ok] of Object.entries(checks)) {
      step(`binding-${name}`);
      check(ok);
    }
    const revoke = async () => {
      step("revoke");
      const revoked = await fetchFn(`${plan.issuer}/protocol/openid-connect/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: tokens.access_token,
          client_id: client.id,
          token_type_hint: "access_token",
        }),
      });
      check(revoked.ok && (await active()).active === false);
    };
    return { revoke, active, accessToken: tokens.access_token };
  } finally {
    await page.close();
  }
}
function removeChallenge(q) {
  q.delete("code_challenge");
  q.delete("code_challenge_method");
}
async function exercise(ctx, server) {
  const { stage, plan, dc } = ctx;
  const { spki, profile, fetchFn } = server;
  stage("launch-browser");
  const browser = await chromium.launch({
    args: [
      "--host-resolver-rules=MAP issuer.ocw.test 127.0.0.1, MAP workspace.ocw.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE localhost",
      `--ignore-certificate-errors-spki-list=${spki}`,
    ],
  });
  try {
    const current = await localAuthorization(browser, ctx, server);
    check(current);
    await current.revoke();
    const accepted = [];
    for (const variant of [
      "missing-authorization",
      "missing-exchange",
      "different-authorization",
      "different-exchange",
      "wrong-callback",
      "wrong-redirect",
      "missing-challenge",
      "wrong-verifier",
    ]) {
      const wrong = await localAuthorization(browser, ctx, server, variant);
      if (wrong) {
        accepted.push(variant);
        await wrong.revoke();
      }
    }
    if (accepted.length) {
      stage(accepted.length > 1 ? "multiple-unbound" : `accepted-${accepted[0]}`);
      throw failure();
    }
    stage("restart");
    ensureOwned(plan);
    dc("restart", "issuer");
    await metadataFor(plan, profile, fetchFn);
    check((await current.active()).active === false);
    stage("new-grant");
    const again = await localAuthorization(browser, ctx, server);
    check(again && again.accessToken !== current.accessToken);
    await again.revoke();
    stage("complete");
  } finally {
    await browser.close();
  }
}
// Only safe, fixed actions cross the test boundary. The synthetic credentials
// and short-lived grants stay inside the private authorization exchange.
export async function openPrivateClient(browser) {
  check(process.env.OCW_KEYS_ISSUER === "verify" && browser.isConnected?.());
  const ctx = privateContext();
  const { plan, dir, stage, dc } = ctx;
  check(
    process.env.OCW_E2E_BASE_URL === plan.site && readFileSync(join(dir, "issuer-claim"), "utf8") === plan.id,
  );
  ensureOwned(plan);
  const realm = JSON.parse(readFileSync(join(dir, "issuer-import", `ocw-${plan.id}-realm.json`), "utf8"));
  const member = realm.users[0];
  check(realm.realm === `ocw-${plan.id}` && member.username === `member-${plan.id}`);
  const fixture = { realm, username: member.username, password: member.credentials[0].value };
  const profile = checkedProfile(plan, fixture);
  const fetchFn = pinnedFetch(plan, readFileSync(join(dir, "issuer-ca.crt")));
  const server = { fixture, profile, fetchFn, metadata: await metadataFor(plan, profile, fetchFn) };
  const { Client } = sdk("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = sdk("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { LATEST_PROTOCOL_VERSION } = sdk("@modelcontextprotocol/sdk/types.js");
  const endpoint = new URL(plan.resource);
  const metadataUrl = new URL(`/.well-known/oauth-protected-resource${endpoint.pathname}`, endpoint);
  const raw = (accessToken) =>
    fetchFn(endpoint, {
      method: "POST",
      headers: {
        origin: plan.site,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": LATEST_PROTOCOL_VERSION,
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
  stage("metadata");
  const challenge = await raw();
  check(
    challenge.status === 401 &&
      challenge.headers.get("www-authenticate") === `Bearer resource_metadata="${metadataUrl.href}"`,
  );
  const response = await fetchFn(metadataUrl);
  check(response.ok);
  const metadata = await response.json();
  check(
    metadata.resource === plan.resource &&
      isDeepStrictEqual(metadata.authorization_servers, [plan.issuer]) &&
      isDeepStrictEqual(metadata.bearer_methods_supported, ["header"]) &&
      metadata.scopes_supported.includes("identity:read"),
  );
  return {
    async link(page) {
      stage("member-link");
      const onIssuer = (url) => url.origin === new URL(plan.issuer).origin;
      await page.waitForURL(onIssuer, { timeout: 20000 });
      const target = new URL(page.url());
      check(
        target.origin + target.pathname === profile.authorization &&
          target.searchParams.get("client_id") === profile.linking.id &&
          target.searchParams.get("resource") === plan.resource &&
          target.searchParams.get("redirect_uri") === profile.linking.redirect &&
          target.searchParams.get("code_challenge_method") === "S256" &&
          target.searchParams.get("scope") === "openid" &&
          target.searchParams.get("max_age") === "0" &&
          target.searchParams.get("prompt") === "login",
      );
      stage("member-login");
      await page.locator("#username").fill(fixture.username, { timeout: 15000 });
      stage("member-confirm");
      await page.locator("#password").fill(fixture.password, { timeout: 15000 });
      await page.locator("#kc-login").click({ timeout: 15000 });
      stage("link-consent");
      if (onIssuer(new URL(page.url())))
        await page.getByRole("button", { name: /^(?:Yes|Accept|Allow)$/i }).click({ timeout: 15000 });
      await page.waitForURL(`${plan.site}/settings/security`, { timeout: 20000 });
      stage("member-return");
    },
    async issue() {
      const grant = await localAuthorization(browser, ctx, server);
      check(grant);
      return {
        async refused() {
          stage("refused");
          return (await raw(grant.accessToken)).status === 401;
        },
        revoke: grant.revoke,
        async checkMember(memberId, conversationId) {
          const client = new Client({ name: "ocw-proof", version: "1.0.0" });
          const transport = new StreamableHTTPClientTransport(endpoint, {
            requestInit: { headers: { origin: plan.site, authorization: `Bearer ${grant.accessToken}` } },
            fetch: async (input, init) => {
              check(
                String(input) === plan.resource && (typeof init?.body === "string" || init?.body == null),
              );
              return fetchFn(input, init);
            },
          });
          try {
            stage("connect");
            await client.connect(transport);
            stage("list");
            check(
              isDeepStrictEqual(
                (await client.listTools()).tools.map((t) => t.name),
                ["whoami"],
              ),
            );
            stage("identity");
            const me = (await client.callTool({ name: "whoami", arguments: {} })).structuredContent;
            check(
              me?.status === "ok" &&
                me.result.memberId === memberId &&
                isDeepStrictEqual(me.result.operations, ["identity:read"]),
            );
            stage("denied-write");
            const write = await client.callTool({
              name: "post",
              arguments: {
                conversationId,
                clientMessageId: crypto.randomUUID(),
                body: "Synthetic refused write",
              },
            });
            check(write.isError && write.structuredContent?.status === "denied");
          } finally {
            await client.close();
          }
        },
      };
    },
    async restart() {
      stage("restart");
      ensureOwned(plan);
      dc("restart", "issuer");
      server.metadata = await metadataFor(plan, profile, fetchFn);
      stage("restarted");
    },
  };
}

export async function runIssuerProof(mode) {
  check(["--probe", "--verify"].includes(mode));
  return runKeysE2e(
    mode === "--probe" ? ["--issuer-probe"] : ["--spec", "e2e/tests/keys-oauth.spec.ts", "--issuer"],
  );
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const mode = process.argv[2];
    if (mode === "--internal-start") {
      const ctx = privateContext();
      await start(ctx);
      ctx.stage("ready");
    } else if (mode === "--internal-stop") {
      close(privateContext());
    } else if (mode === "--internal-probe") {
      const ctx = privateContext();
      await withIssuerRun(
        () => true,
        async () => exercise(ctx, await start(ctx)),
        () => close(ctx),
      );
    } else await runIssuerProof(mode);
  } catch {
    console.error("Private issuer proof failed");
    process.exitCode = 1;
  }
}
