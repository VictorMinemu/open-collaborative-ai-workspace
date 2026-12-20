#!/usr/bin/env node
// Proxy gate step (SELF-05, D-07, D-18): the instance behind Caddy on one HTTPS origin, checked from outside the
// compose network (this host, through the published Caddy port) with TLS verification on (Caddy's local root is
// trusted for the run, never `rejectUnauthorized: false`).
//
//   node scripts/gate/proxy-check.mjs --up [--run-id <id>] [--keep] [--block NN]   # own gate stack (ports NN00-NN99,
//                                                                                  # default 34), then `ocw enable proxy`
//   node scripts/gate/proxy-check.mjs --attach <envFile>              # a stack left by --keep (proxy enabled if not)
//
// Enabling: `node -- scripts/ocw.mjs enable proxy --site-address localhost --env-file <gate env>` (what an operator
// runs), with infra/caddy/compose.loopback.yaml added to the gate's COMPOSE_FILE first, so Caddy publishes on
// 127.0.0.1 only like every other gate port. Checks (one step each in the JSON summary on stdout; exit 0 = all ok):
//   proxy-enabled, ports-loopback, tls-trust, web-login, api-health, docs, ws-upgrade (Task 1)
//   presign-put-get, presign-tampered-403, presign-unsigned-403, xff-ignored, secure-cookie, agent-channel-404 (Task 2)
//   runtime-files-body: a 30 MiB PUT on /api/v1/runtime/files/<uuid> reaches the API uncut (07.17.1.1-15, A-02)
//   model-proxy-route: the running Caddy's adapted config excludes /api/v1/model-proxy/* from `encode`, a model proxy
//     both provider checks receive the proxy's own uncompressed 401 before route dispatch (07.18.1-17)
// The forged client IP is 203.0.113.77 (SPOOFED_IP); presigned URLs are never printed, only their origin.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  ADMIN,
  demoSnapshot,
  diffDemo,
  ensureAdmin,
  newRunId,
  REPO_ROOT,
  setEnvKeys,
  withGateStack,
} from "./lib.mjs";

const OCW = path.join(REPO_ROOT, "scripts", "ocw.mjs");
const LOOPBACK_OVERRIDE = "infra/caddy/compose.loopback.yaml";
const CADDY_ROOT = "/data/caddy/pki/authorities/local/root.crt";
/** Documentation range (RFC 5737): what a client forges in X-Forwarded-For. */
export const SPOOFED_IP = "203.0.113.77";
/** A 1×1 PNG (same bytes as e2e/tests/attachments-api.spec.ts). */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// ---- 07.17.1.1-15 (A-02): runtime file bodies are not limited by the proxy.
/** The body the step sends: above the 25 MiB default limit, below Cloudflare's 100 MB (reverse-proxy.md rule 5). */
export const RUNTIME_FILE_BODY_BYTES = 30 * 1024 * 1024;
const BODY_CHUNK_BYTES = 1024 * 1024;

/** `total` zero bytes as chunks of at most 1 MiB, one shared buffer: the body is streamed, never held whole. */
export function* bodyChunks(total, chunkBytes = BODY_CHUNK_BYTES) {
  const chunk = Buffer.alloc(Math.min(chunkBytes, total));
  for (let sent = 0; sent < total; sent += chunk.length) {
    const n = Math.min(chunk.length, total - sent);
    yield n === chunk.length ? chunk : chunk.subarray(0, n);
  }
}

/**
 * `PUT <origin>/api/v1/runtime/files/<random uuid>` with a declared `content-length` of `bytes`, octet-stream and no
 * authorization, the body streamed with backpressure. Resolves with the answer (status, content type, body text) and
 * the bytes written. The API answers 401 before reading the body, so the write may end early once the answer is in;
 * a write error after the answer is reported, not fatal. TLS uses the process's default CAs (tls-trust adds Caddy's).
 */
export function putRuntimeFileBody(origin, { bytes = RUNTIME_FILE_BODY_BYTES, timeoutMs = 120_000 } = {}) {
  const url = new URL(`/api/v1/runtime/files/${randomUUID()}`, origin);
  const client = url.protocol === "https:" ? https : http;
  return new Promise((resolve) => {
    let sentBytes = 0;
    let answer = null;
    let writeError = null;
    let settled = false;
    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ...(answer ?? { status: null, contentType: null, body: "" }),
        sentBytes,
        writeError,
        ...extra,
      });
      req.destroy();
    };
    const req = client.request(url, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream", "content-length": String(bytes) },
    });
    const timer = setTimeout(() => finish({ error: `no answer within ${timeoutMs} ms` }), timeoutMs);
    req.on("response", (res) => {
      const parts = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => {
        answer = {
          status: res.statusCode,
          contentType: res.headers["content-type"] ?? null,
          body: Buffer.concat(parts).toString("utf8").slice(0, 2000),
        };
        finish();
      });
      res.on("error", (err) => finish({ error: String(err.code ?? err.message) }));
    });
    req.on("error", (err) => {
      // After the answer started, a reset is the server closing a body it will not read: not the step's failure.
      writeError = String(err.code ?? err.message);
      if (answer === null && !req.res) finish({ error: writeError });
    });
    (async () => {
      for (const chunk of bodyChunks(bytes)) {
        if (settled || req.destroyed) return;
        const more = req.write(chunk);
        sentBytes += chunk.length;
        if (!more) await once(req, "drain").catch(() => {});
      }
      if (!settled && !req.destroyed) req.end();
    })();
  });
}

/**
 * What the proxy did with the 30 MiB body. Only the API's own JSON 401 (`unauthorized`, from the device-JWT check
 * that runs before the body is read) proves the request reached it uncut; a proxy's 413 (body limit), 502 or 504, its
 * own 401 page, or no answer at all fails the step.
 */
export function runtimeFileBodyVerdict({ status, contentType, body }) {
  if (status === null || status === undefined) return { ok: false, reason: "no_answer" };
  if (status === 413) return { ok: false, reason: "proxy_body_limit" };
  if (status === 502 || status === 503 || status === 504) return { ok: false, reason: "proxy_error" };
  if (status !== 401) return { ok: false, reason: "unexpected_status" };
  if (!/^application\/json\b/i.test(contentType ?? "")) return { ok: false, reason: "not_json" };
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, reason: "not_json" };
  }
  return parsed?.error?.code === "unauthorized"
    ? { ok: true, reason: "api_401" }
    : { ok: false, reason: "not_api" };
}

// ---- 07.18.1-17 (Pitfall 2, A9): the model proxy is never compressed or buffered by the bundled Caddy.
/** The path the Caddyfile excludes from `encode`: Claude Code and Codex stream their turns from it as SSE. */
export const MODEL_PROXY_PATH = "/api/v1/model-proxy/*";
/** The only response headers the step reads; it prints only content-encoding and cache-control. */
const MODEL_PROXY_HEADERS = ["content-type", "content-encoding", "cache-control"];

/**
 * A raw request to the model proxy through `origin`, never decompressed (fetch would decode a compressed answer and
 * hide it). POST sends `authorization: Bearer <bearer>` and a JSON body of at least `bodyBytes`; both ask for
 * `gzip, zstd`. Resolves with the status, the three headers above (null when absent) and the body text (≤ 64 KiB).
 */
export function requestModelProxy(
  origin,
  { method, path: urlPath, bearer, bodyBytes = 0, timeoutMs = 30_000 },
) {
  const url = new URL(urlPath, origin);
  const client = url.protocol === "https:" ? https : http;
  const body =
    method === "POST"
      ? Buffer.from(
          JSON.stringify({
            model: "claude-sonnet-4-5",
            max_tokens: 16,
            stream: true,
            messages: [{ role: "user", content: "x".repeat(Math.max(1, bodyBytes)) }],
          }),
        )
      : null;
  const headers = { "accept-encoding": "gzip, zstd" };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (body) {
    headers["content-type"] = "application/json";
    headers["content-length"] = String(body.length);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
      req.destroy();
    };
    const req = client.request(url, { method, headers });
    const timer = setTimeout(
      () => finish({ status: null, headers: {}, body: "", error: `no answer within ${timeoutMs} ms` }),
      timeoutMs,
    );
    req.on("response", (res) => {
      const parts = [];
      let size = 0;
      res.on("data", (c) => {
        if (size < 64 * 1024) parts.push(c);
        size += c.length;
      });
      res.on("end", () =>
        finish({
          status: res.statusCode,
          headers: Object.fromEntries(MODEL_PROXY_HEADERS.map((h) => [h, res.headers[h] ?? null])),
          body: Buffer.concat(parts)
            .toString("utf8")
            .slice(0, 64 * 1024),
        }),
      );
      res.on("error", (err) =>
        finish({ status: res.statusCode, headers: {}, body: "", error: String(err.code ?? err.message) }),
      );
    });
    req.on("error", (err) =>
      finish({ status: null, headers: {}, body: "", error: String(err.code ?? err.message) }),
    );
    req.end(body ?? undefined);
  });
}

/** The body as an object: already parsed, or JSON text; null when it is neither. */
function jsonBody(body) {
  if (body !== null && typeof body === "object") return body;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** True when the answer carries a content-encoding other than identity. */
function compressed(headers) {
  const encoding = headers?.["content-encoding"];
  return (
    typeof encoding === "string" && encoding.trim() !== "" && encoding.trim().toLowerCase() !== "identity"
  );
}

const COMPRESSED = { ok: false, reason: "compressed", message: "the model proxy answer was compressed" };

/**
 * The model proxy's answer to a request with a credential that is not one (`Bearer gate-not-a-token`): only its own
 * 401 `authentication_error` in Anthropic's envelope, uncompressed, proves the request reached the proxy through
 * Caddy untouched. Any content-encoding, another status (200, 502, …) or another body fails.
 */
export function modelProxyRouteVerdict({ status, headers, body }) {
  if (compressed(headers)) return COMPRESSED;
  if (status === null || status === undefined) return { ok: false, reason: "no_answer" };
  if (status !== 401) return { ok: false, reason: "unexpected_status" };
  const parsed = jsonBody(body);
  return parsed?.type === "error" && parsed?.error?.type === "authentication_error"
    ? { ok: true, reason: "proxy_401" }
    : { ok: false, reason: "not_proxy" };
}

/**
 * The gate never has a session credential. The proxy checks authentication
 * before it dispatches even an unknown path. The authenticated 404 for this
 * same URL is exercised in model-proxy/openai.int.test.ts.
 */
export function modelProxyAnonymousVerdict({ status, headers, body }) {
  if (compressed(headers)) return COMPRESSED;
  if (status === null || status === undefined) return { ok: false, reason: "no_answer" };
  if (status !== 401) return { ok: false, reason: "unexpected_status" };
  if (headers?.["cache-control"] !== "no-store") return { ok: false, reason: "cacheable" };
  const error = jsonBody(body)?.error;
  return error?.code === "invalid_api_key" &&
    error.type === "invalid_request_error" &&
    typeof error.message === "string" &&
    error.message.length > 0
    ? { ok: true, reason: "proxy_401" }
    : { ok: false, reason: "not_proxy" };
}

/** An authenticated unknown path under the OpenAI side: the proxy's own 404 `not_found` (OpenAI's envelope), never the web app's. */
export function modelProxyNotFoundVerdict({ status, headers, body }) {
  if (compressed(headers)) return COMPRESSED;
  if (status === null || status === undefined) return { ok: false, reason: "no_answer" };
  if (status !== 404) return { ok: false, reason: "unexpected_status" };
  return jsonBody(body)?.error?.code === "not_found"
    ? { ok: true, reason: "proxy_404" }
    : { ok: false, reason: "not_proxy" };
}

/** Every route object (`{ handle: [...] }`) in an adapted Caddy JSON config, at any depth (subroutes included). */
function* caddyRoutes(node) {
  if (Array.isArray(node)) {
    for (const item of node) yield* caddyRoutes(item);
    return;
  }
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node.handle)) yield node;
  for (const value of Object.values(node)) yield* caddyRoutes(value);
}

/** True when every matcher set of `match` excludes the model proxy path (`not path /api/v1/model-proxy/*`). */
function excludesModelProxy(match) {
  return (
    Array.isArray(match) &&
    match.length > 0 &&
    match.every(
      (set) =>
        Array.isArray(set?.not) &&
        set.not.some((n) => Array.isArray(n?.path) && n.path.includes(MODEL_PROXY_PATH)),
    )
  );
}

/**
 * `caddy adapt` of the running Caddyfile: every route with an `encode` handler must be matched by `not path
 * /api/v1/model-proxy/*`. Small answers (the two 401 responses the step provokes) are below Caddy's 512-byte minimum and
 * would never be compressed anyway, so this is what proves a model stream cannot be.
 */
export function encodeExcludesModelProxy(config) {
  const routes = [...caddyRoutes(config)].filter((r) => r.handle.some((h) => h?.handler === "encode"));
  if (routes.length === 0) return { ok: true, reason: "no_encode", encodeRoutes: 0 };
  return routes.every((r) => excludesModelProxy(r.match))
    ? { ok: true, reason: "excluded", encodeRoutes: routes.length }
    : { ok: false, reason: "model_proxy_compressible", encodeRoutes: routes.length };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function poll(fn, { timeoutMs, intervalMs = 1000 }) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last.ok) return last;
    } catch (err) {
      last = { ok: false, error: String(err.cause?.code ?? err.message ?? err) };
    }
    if (Date.now() >= deadline) return last;
    await sleep(intervalMs);
  }
}

/** Only what docker needs (same rule as lib.mjs): inherited OCW_* / COMPOSE_* would override the env file. */
function minimalEnv() {
  const env = {};
  for (const k of [
    "PATH",
    "HOME",
    "USER",
    "TMPDIR",
    "LANG",
    "DOCKER_HOST",
    "DOCKER_CONFIG",
    "DOCKER_CONTEXT",
  ]) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  return env;
}

/**
 * `ocw enable proxy --site-address localhost` on the gate env (after adding the loopback override to COMPOSE_FILE),
 * unless the env already has the proxy profile. Reloads ctx. Returns what it did.
 */
export function enableProxy(ctx, { log = (m) => process.stderr.write(`[proxy] ${m}\n`) } = {}) {
  const profiles = (ctx.env.COMPOSE_PROFILES ?? "").split(",").filter(Boolean);
  if (profiles.includes("proxy") && ctx.env.OCW_PUBLIC_WEB_URL?.startsWith("https://")) {
    // Gate stacks get the proxy from `ocw enable proxy --no-up` at env creation (lib.mjs createGateEnv): check
    // what it wrote and that Caddy runs published on loopback only.
    const env = ctx.env;
    const origin = env.OCW_PUBLIC_WEB_URL;
    const files = (env.COMPOSE_FILE || "").split(":");
    return {
      ok:
        origin === `https://localhost:${ctx.ports.proxyHttps}` &&
        env.OCW_PUBLIC_API_URL === origin &&
        env.OCW_S3_PUBLIC_URL === origin &&
        env.OCW_TRUST_PROXY === "1" &&
        env.OCW_PUBLISH_ADDRESS === "127.0.0.1" &&
        files.includes(LOOPBACK_OVERRIDE) &&
        ctx.compose(["port", "caddy", "443"]).stdout.trim() === `127.0.0.1:${ctx.ports.proxyHttps}`,
      alreadyEnabled: true,
      origin,
    };
  }
  const files = (ctx.env.COMPOSE_FILE || "compose.yaml").split(":").filter(Boolean);
  if (!files.includes(LOOPBACK_OVERRIDE)) {
    setEnvKeys(ctx.envFile, { COMPOSE_FILE: [...files, LOOPBACK_OVERRIDE].join(":") });
    ctx.reload(); // runs assertSafe on the updated env
  }
  log(`ocw enable proxy --site-address localhost (${ctx.project})`);
  const res = spawnSync(
    process.execPath,
    ["--", OCW, "enable", "proxy", "--site-address", "localhost", "--env-file", ctx.envFile],
    {
      cwd: REPO_ROOT,
      env: minimalEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 20 * 60_000,
    },
  );
  process.stderr.write(res.stderr ?? "");
  ctx.reload();
  const env = ctx.env;
  const origin = env.OCW_PUBLIC_WEB_URL;
  const ok =
    res.status === 0 &&
    origin === `https://localhost:${ctx.ports.proxyHttps}` &&
    env.OCW_PUBLIC_API_URL === origin &&
    env.OCW_S3_PUBLIC_URL === origin &&
    env.OCW_TRUST_PROXY === "1" &&
    env.OCW_PUBLISH_ADDRESS === "127.0.0.1";
  return { ok, exit: res.status, origin, stdout: (res.stdout ?? "").trim().split("\n") };
}

/** Caddy's local root certificate (PEM), read from its container. */
function caddyRoot(ctx) {
  const res = ctx.compose(["exec", "-T", "caddy", "cat", CADDY_ROOT]);
  const pem = res.status === 0 ? res.stdout.trim() : "";
  return pem.startsWith("-----BEGIN CERTIFICATE-----") ? pem : null;
}

/** Non-loopback IPv4 addresses of this host (where a LAN client would connect). */
function hostAddresses() {
  return Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => i.address);
}

/** True when a TCP connection to host:port is refused (or times out). */
function refused(host, port) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    s.once("connect", () => {
      s.destroy();
      resolve(false);
    });
    s.once("error", () => resolve(true));
    s.setTimeout(2000, () => {
      s.destroy();
      resolve(true);
    });
  });
}

// ---------------------------------------------------------------- minimal WebSocket client (RFC 6455, client side)

/** Encodes one masked client text frame. */
function wsFrame(text) {
  const payload = Buffer.from(text);
  const mask = randomBytes(4);
  let head;
  if (payload.length < 126) head = Buffer.from([0x81, 0x80 | payload.length]);
  else if (payload.length < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x81;
    head[1] = 0x80 | 126;
    head.writeUInt16BE(payload.length, 2);
  } else throw new Error("frame too large for this client");
  const body = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
  return Buffer.concat([head, mask, body]);
}

/** Masked control frame (pong/close). */
function wsControl(opcode, payload = Buffer.alloc(0)) {
  const mask = randomBytes(4);
  const body = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | payload.length]), mask, body]);
}

/**
 * Opens `wss://<origin>/ws` with the access JWT as a subprotocol entry (as the browser does). Resolves to
 * `{ status, protocol, send(obj), next(pred, ms), close() }` after a 101, or `{ status }` for any other answer.
 */
export function openWs(origin, token, { timeoutMs = 15_000 } = {}) {
  const url = new URL("/ws", origin);
  const key = randomBytes(16).toString("base64");
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: url.hostname,
      port: url.port || 443,
      path: url.pathname,
      method: "GET",
      servername: url.hostname,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Protocol": `ocw.v1, ocw.auth.${token}`,
        Origin: origin,
      },
      timeout: timeoutMs,
    });
    req.once("timeout", () => req.destroy(new Error("WebSocket handshake timed out")));
    req.once("error", reject);
    req.once("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode });
    });
    req.once("upgrade", (res, socket, head) => {
      const accept = createHash("sha1")
        .update(key + WS_GUID)
        .digest("base64");
      const frames = [];
      const waiters = [];
      let buf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
      let fragments = [];
      const deliver = (text) => {
        let frame;
        try {
          frame = JSON.parse(text);
        } catch {
          frame = { op: "?", raw: text };
        }
        frames.push(frame);
        for (const w of [...waiters]) {
          if (w.pred(frame)) {
            waiters.splice(waiters.indexOf(w), 1);
            clearTimeout(w.timer);
            w.resolve(frame);
          }
        }
      };
      const parse = () => {
        for (;;) {
          if (buf.length < 2) return;
          const fin = (buf[0] & 0x80) !== 0;
          const opcode = buf[0] & 0x0f;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          if (buf.length < off + len) return;
          const payload = buf.subarray(off, off + len);
          buf = buf.subarray(off + len);
          if (opcode === 0x9) socket.write(wsControl(0xa, payload));
          else if (opcode === 0x8) socket.end();
          else if (opcode === 0x1 || opcode === 0x0) {
            fragments.push(Buffer.from(payload));
            if (fin) {
              deliver(Buffer.concat(fragments).toString("utf8"));
              fragments = [];
            }
          }
        }
      };
      socket.on("data", (d) => {
        buf = Buffer.concat([buf, d]);
        parse();
      });
      socket.on("error", () => {});
      parse();
      resolve({
        status: res.statusCode,
        protocol: res.headers["sec-websocket-protocol"],
        acceptOk: res.headers["sec-websocket-accept"] === accept,
        send: (obj) => socket.write(wsFrame(JSON.stringify(obj))),
        next: (pred, ms = 15_000) => {
          const seen = frames.find(pred);
          if (seen) return Promise.resolve(seen);
          return new Promise((res2, rej2) => {
            const w = { pred, resolve: res2 };
            w.timer = setTimeout(() => {
              waiters.splice(waiters.indexOf(w), 1);
              rej2(
                new Error(
                  `no matching frame within ${ms} ms (got ops: ${frames.map((f) => f.op).join(",")})`,
                ),
              );
            }, ms);
            waiters.push(w);
          });
        },
        close: () => {
          try {
            socket.write(wsControl(0x8, Buffer.from([0x03, 0xe8])));
          } catch {
            // already closed
          }
          socket.destroy();
        },
      });
    });
    req.end();
  });
}

// ---------------------------------------------------------------- checks

/** SQL string literal (values here are generated or come from the gate env, never from a response). */
const sqlText = (v) => `'${String(v).replaceAll("'", "''")}'`;

/** `cookie` header for an ApiClient's jar, for requests that need the raw response (redirects, Set-Cookie). */
const cookieOf = (client) => [...client.cookies].map(([k, v]) => `${k}=${v}`).join("; ");

/** The proxy checks (gate step convention): pushes one step per check to ctx.steps. */
export async function run(ctx) {
  const checks = [];
  const check = async (name, fn) => {
    const t0 = Date.now();
    let res;
    try {
      res = await fn();
    } catch (err) {
      res = { ok: false, error: String(err.message ?? err).slice(0, 2000) };
    }
    const { ok, ...details } = res;
    const step = { name, ok: ok === true, ms: Date.now() - t0, details };
    checks.push(step);
    ctx.steps.push(step);
    return step;
  };
  const shared = {};

  const enabled = await check("proxy-enabled", () => enableProxy(ctx));
  if (!enabled.ok) return { name: "proxy", ok: false, details: { checks: checks.map((c) => c.name) } };
  const origin = ctx.urls.public;

  await check("ports-loopback", async () => {
    const port = (svc, target) => ctx.compose(["port", svc, String(target)]).stdout.trim();
    const api = port("api", 4000);
    const web = port("web", 3000);
    // From the network, api and web cannot be reached at all: a client can only talk to Caddy, which overwrites
    // X-Forwarded-For, so the one hop the API trusts (OCW_TRUST_PROXY=1) is always Caddy's.
    const lan = hostAddresses();
    const reachable = [];
    for (const host of lan) {
      for (const p of [ctx.ports.api, ctx.ports.web])
        if (!(await refused(host, p))) reachable.push(`${host}:${p}`);
    }
    return {
      ok:
        api === `127.0.0.1:${ctx.ports.api}` &&
        web === `127.0.0.1:${ctx.ports.web}` &&
        reachable.length === 0,
      api,
      web,
      lanAddressesTried: lan.length,
      reachableFromNetwork: reachable,
    };
  });

  await check("tls-trust", async () => {
    // Verification is on: before trusting Caddy's local root the origin must be refused.
    let untrusted = "accepted";
    try {
      await fetch(`${origin}/health`, { signal: AbortSignal.timeout(10_000) });
    } catch (err) {
      untrusted = String(err.cause?.code ?? err.message);
    }
    const root = await poll(
      async () => {
        const pem = caddyRoot(ctx);
        return { ok: pem !== null, pem };
      },
      { timeoutMs: 60_000 },
    );
    if (!root.ok) return { ok: false, error: `no ${CADDY_ROOT} in the caddy container`, untrusted };
    tls.setDefaultCACertificates([...tls.getCACertificates("default"), root.pem]);
    return {
      ok: /CERT|SIGNATURE|ISSUER|SELF_SIGNED/i.test(untrusted),
      untrustedRefusedWith: untrusted,
      root: createHash("sha256").update(root.pem).digest("hex").slice(0, 16),
    };
  });

  const status = async (pathname, want = 200) => {
    const res = await fetch(`${origin}${pathname}`, { signal: AbortSignal.timeout(15_000) });
    await res.arrayBuffer();
    return { ok: res.status === want, status: res.status, url: res.url.replace(origin, "") };
  };
  await check("web-login", () => poll(() => status("/login"), { timeoutMs: 120_000 }));
  await check("api-health", () => poll(() => status("/health"), { timeoutMs: 60_000 }));
  await check("docs", () => poll(() => status("/docs"), { timeoutMs: 30_000 }));

  // The shared gate admin, created (fresh stack) or signed in through the proxy only, and its #general.
  const viaProxy = Object.defineProperty({ urls: { ...ctx.urls, api: origin } }, "env", { value: ctx.env });
  const adminSession = async () => {
    shared.admin ??= await ensureAdmin(viaProxy);
    return shared.admin;
  };
  const generalChannel = async () => {
    if (shared.general) return shared.general;
    const channels = await (await adminSession()).client.request("GET", "/api/v1/channels");
    const general = channels.body?.channels?.find((c) => c.slug === "general");
    if (!general) throw new Error(`no #general (channels: ${channels.status})`);
    shared.general = general;
    return general;
  };

  await check("ws-upgrade", async () => {
    const admin = await adminSession();
    const tokenRes = await admin.client.request("GET", "/api/auth/token");
    if (tokenRes.status !== 200 || !tokenRes.body?.token) throw new Error(`token: ${tokenRes.status}`);
    const general = await generalChannel();
    const ws = await openWs(origin, tokenRes.body.token);
    if (ws.status !== 101) return { ok: false, status: ws.status };
    try {
      const topic = `conv:${general.id}`;
      ws.send({ op: "sub", topic });
      await ws.next((f) => f.op === "subscribed" && f.topic === topic);
      const body = `proxy ws check ${randomBytes(4).toString("hex")}`;
      const posted = await admin.client.request("POST", `/api/v1/conversations/${general.id}/messages`, {
        body,
      });
      if (posted.status !== 200 && posted.status !== 201) throw new Error(`post message: ${posted.status}`);
      const frame = await ws.next(
        (f) =>
          f.op === "ev" &&
          f.topic === topic &&
          f.type === "message.created" &&
          JSON.stringify(f.data).includes(body),
      );
      return {
        ok: ws.acceptOk && ws.protocol === "ocw.v1",
        status: ws.status,
        protocol: ws.protocol,
        frame: { op: frame.op, type: frame.type, seq: frame.seq },
        adminCreated: admin.created,
      };
    } finally {
      ws.close();
    }
  });

  // ---- Task 2: presigned object URLs reachable from outside the compose network (SigV4 over Host and path)
  const bucketPrefix = `${origin}/${ctx.env.OCW_S3_BUCKET || "ocw-attachments"}/`;
  await check("presign-put-get", async () => {
    const admin = await adminSession();
    const general = await generalChannel();
    const presign = await admin.client.request("POST", `/api/v1/conversations/${general.id}/attachments`, {
      filename: `proxy-${randomBytes(4).toString("hex")}.png`,
      contentType: "image/png",
      size: PNG.length,
    });
    if (presign.status !== 200) return { ok: false, presign: presign.status };
    const { upload, attachment } = presign.body;
    // Presigned URLs are bearer credentials: only their origin is ever reported.
    const put = await fetch(upload.url, { method: "PUT", headers: upload.headers, body: PNG });
    await put.arrayBuffer();
    const complete = await admin.client.request("POST", `/api/v1/attachments/${attachment.id}/complete`);
    const download = await fetch(`${origin}/api/v1/attachments/${attachment.id}/download`, {
      redirect: "manual",
      headers: { origin, cookie: cookieOf(admin.client) },
    });
    await download.arrayBuffer();
    const location = download.headers.get("location") ?? "";
    const get = location.startsWith(bucketPrefix) ? await fetch(location) : null;
    const bytes = get ? Buffer.from(await get.arrayBuffer()) : Buffer.alloc(0);
    shared.objectUrl = get?.status === 200 ? location : undefined;
    return {
      ok:
        upload.url.startsWith(bucketPrefix) &&
        put.status === 200 &&
        complete.status === 200 &&
        complete.body?.status === "ready" &&
        download.status === 302 &&
        get?.status === 200 &&
        bytes.equals(PNG),
      signedFor: new URL(upload.url).origin,
      put: put.status,
      complete: complete.status,
      download: download.status,
      redirectOrigin: location ? new URL(location).origin : null,
      get: get?.status ?? null,
      identicalBytes: bytes.equals(PNG),
    };
  });

  await check("presign-tampered-403", async () => {
    if (!shared.objectUrl) return { ok: false, error: "no presigned GET from presign-put-get" };
    const url = new URL(shared.objectUrl);
    const sig = url.searchParams.get("X-Amz-Signature") ?? "";
    // One character of the signature changed.
    url.searchParams.set("X-Amz-Signature", `${sig.slice(0, -1)}${sig.at(-1) === "0" ? "1" : "0"}`);
    const signature = await fetch(url);
    await signature.arrayBuffer();
    // The original signature on another key (path changed).
    const other = new URL(shared.objectUrl);
    other.pathname = `${other.pathname}-x`;
    const path = await fetch(other);
    await path.arrayBuffer();
    return {
      ok: sig.length > 0 && signature.status === 403 && path.status === 403,
      signature: signature.status,
      path: path.status,
    };
  });

  await check("presign-unsigned-403", async () => {
    if (!shared.objectUrl) return { ok: false, error: "no presigned GET from presign-put-get" };
    const url = new URL(shared.objectUrl);
    const res = await fetch(`${url.origin}${url.pathname}`);
    await res.arrayBuffer();
    return { ok: res.status === 403, status: res.status };
  });

  // ---- Task 2: trusted proxy headers and cookies
  await check("xff-ignored", async () => {
    const email = `proxy-xff-${randomBytes(4).toString("hex")}@ocw.test`;
    const failed = await fetch(`${origin}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", "x-forwarded-for": SPOOFED_IP },
      body: JSON.stringify({ email, password: "definitely-not-the-password" }),
    });
    await failed.arrayBuffer();
    const auditIp = ctx
      .psql(
        `select metadata->>'ip' from app.audit_events where action = 'user.sign_in_failed' ` +
          `and metadata->>'email' = ${sqlText(email)} order by occurred_at desc limit 1`,
      )
      .trim();
    // A successful sign-in with the same forged header: the IP better-auth stores on the session.
    const signIn = await fetch(`${origin}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", "x-forwarded-for": SPOOFED_IP },
      body: JSON.stringify({ email: ADMIN.email, password: ADMIN.password }),
    });
    await signIn.arrayBuffer();
    shared.signInCookies = signIn.headers.getSetCookie();
    const sessionIp = ctx
      .psql(
        `select s.ip_address from auth.session s join auth."user" u on u.id = s.user_id ` +
          `where u.email = ${sqlText(ADMIN.email.toLowerCase())} order by s.created_at desc limit 1`,
      )
      .trim();
    // Informational, not part of `ok`: a process on this host that reaches the loopback-published API directly is
    // one hop away like Caddy, so OCW_TRUST_PROXY=1 believes its header (docs/self-hosting/reverse-proxy.md).
    const directEmail = `proxy-xff-direct-${randomBytes(4).toString("hex")}@ocw.test`;
    const direct = await fetch(`${ctx.urls.api}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", "x-forwarded-for": SPOOFED_IP },
      body: JSON.stringify({ email: directEmail, password: "definitely-not-the-password" }),
    });
    await direct.arrayBuffer();
    const directAuditIp = ctx
      .psql(
        `select metadata->>'ip' from app.audit_events where action = 'user.sign_in_failed' ` +
          `and metadata->>'email' = ${sqlText(directEmail)} order by occurred_at desc limit 1`,
      )
      .trim();
    return {
      ok:
        failed.status === 401 &&
        auditIp !== "" &&
        auditIp !== SPOOFED_IP &&
        signIn.status === 200 &&
        sessionIp !== "" &&
        sessionIp !== SPOOFED_IP,
      signInFailed: failed.status,
      auditIp,
      signIn: signIn.status,
      sessionIp,
      residualDirectLoopback: { status: direct.status, auditIp: directAuditIp },
    };
  });

  await check("secure-cookie", async () => {
    const session = (shared.signInCookies ?? []).find((c) => /session_token=/.test(c.split(";")[0]));
    if (!session) return { ok: false, error: "no session cookie in the sign-in response" };
    const name = session.slice(0, session.indexOf("="));
    const attributes = session
      .split(";")
      .slice(1)
      .map((a) => a.trim().split("=")[0].toLowerCase());
    return {
      ok: name.startsWith("__Secure-") && attributes.includes("secure") && attributes.includes("httponly"),
      name,
      attributes,
    };
  });

  await check("agent-channel-404", async () => {
    // Caddy answers with an empty 404; the API itself (reached on loopback only) answers differently.
    const via = await fetch(`${origin}/agent-channel/v1/anything`);
    const body = await via.text();
    const bare = await fetch(`${origin}/agent-channel`);
    await bare.arrayBuffer();
    const direct = await fetch(`${ctx.urls.api}/agent-channel/v1/anything`);
    await direct.arrayBuffer();
    return {
      ok: via.status === 404 && body.length === 0 && bare.status === 404,
      viaProxy: via.status,
      bodyBytes: body.length,
      bare: bare.status,
      directOnLoopback: direct.status,
    };
  });

  // ---- 07.17.1.1-15 (A-02): runtime file bodies are not limited by the proxy. A device PUTs the file a bot downloads
  // to /api/v1/runtime/files/<id>, streamed, up to the organization's limit; a proxy body limit (nginx's 1 MB default)
  // or a buffering proxy would cut it. Without a token the API answers its JSON 401 before reading the body.
  await check("runtime-files-body", async () => {
    const res = await putRuntimeFileBody(origin, { bytes: RUNTIME_FILE_BODY_BYTES });
    const verdict = runtimeFileBodyVerdict(res);
    return {
      ok: verdict.ok,
      reason: verdict.reason,
      status: res.status,
      contentType: res.contentType,
      declaredBytes: RUNTIME_FILE_BODY_BYTES,
      sentBytes: res.sentBytes,
      ...(verdict.ok ? {} : { body: res.body.slice(0, 200) }),
      ...(res.writeError ? { writeError: res.writeError } : {}),
      ...(res.error ? { error: res.error } : {}),
    };
  });

  // ---- 07.18.1-17 (Pitfall 2, A9): Claude Code and Codex stream their turns from /api/v1/model-proxy/* as SSE; a
  // compressing or buffering proxy would hold events back. The running Caddy's config must exclude the path from
  // `encode`, and requests through the origin must reach the proxy itself (both 401 envelopes, uncompressed). No
  // header value other than content-encoding and cache-control is printed.
  await check("model-proxy-route", async () => {
    const adapt = ctx.compose(["exec", "-T", "caddy", "caddy", "adapt", "--config", "/etc/caddy/Caddyfile"]);
    let encode;
    try {
      encode = adapt.status === 0 ? encodeExcludesModelProxy(JSON.parse(adapt.stdout)) : null;
    } catch {
      encode = null;
    }
    encode ??= { ok: false, reason: "adapt_failed", exit: adapt.status };
    const messages = await requestModelProxy(origin, {
      method: "POST",
      path: "/api/v1/model-proxy/anthropic/v1/messages",
      bearer: "gate-not-a-token",
      bodyBytes: 2048,
    });
    const route = modelProxyRouteVerdict(messages);
    const unknown = await requestModelProxy(origin, {
      method: "GET",
      path: "/api/v1/model-proxy/openai/v1/nope",
    });
    const anonymous = modelProxyAnonymousVerdict(unknown);
    const shown = (res, verdict) => ({
      status: res.status,
      reason: verdict.reason,
      contentEncoding: res.headers?.["content-encoding"] ?? null,
      cacheControl: res.headers?.["cache-control"] ?? null,
      ...(res.error ? { error: res.error } : {}),
    });
    return {
      ok: encode.ok && route.ok && anonymous.ok,
      encode,
      messages: shown(messages, route),
      anonymous: shown(unknown, anonymous),
    };
  });

  return { name: "proxy", ok: checks.every((c) => c.ok), details: { checks: checks.map((c) => c.name) } };
}

async function main() {
  const { values } = parseArgs({
    options: {
      up: { type: "boolean", default: false },
      attach: { type: "string" },
      "run-id": { type: "string" },
      keep: { type: "boolean", default: false },
      block: { type: "string", default: "34" },
    },
  });
  if (!values.up && !values.attach) {
    process.stderr.write("Usage: proxy-check.mjs --up [--run-id <id>] [--keep] | --attach <envFile>\n");
    process.exitCode = 2;
    return;
  }
  const runId = values["run-id"] ?? newRunId();
  const steps = [];
  const started = Date.now();
  const before = await demoSnapshot();
  let error;
  let target = {};
  try {
    await withGateStack(
      { runId, keep: values.keep, attachEnvFile: values.attach, block: Number(values.block), steps },
      async (ctx) => {
        target = { project: ctx.project, imageTag: ctx.imageTag };
        await run(ctx);
        target.urls = ctx.urls;
      },
    );
  } catch (err) {
    error = String(err.message ?? err).slice(0, 2000);
  }
  const after = await demoSnapshot();
  const diff = diffDemo(before, after);
  steps.push({
    name: "demo-untouched",
    ok: diff.length === 0,
    details: diff.length
      ? { diff }
      : { localImages: after.images.length, demoContainers: after.containers.length },
  });
  const ok = !error && steps.every((s) => s.ok);
  const summary = { ok, runId, ...target, totalMs: Date.now() - started, steps, ...(error ? { error } : {}) };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  process.exitCode = ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
