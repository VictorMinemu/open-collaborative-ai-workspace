// node --test scripts/gate/proxy-check.test.mjs
//
// The runtime file body step of the proxy gate (07.17.1.1-15, A-02), without Docker: the verdict on what the proxy
// answered, the streamed body (never one 30 MiB buffer), and the request against loopback servers that behave like
// the API (an early 401) and like a proxy with a body limit (nginx's 413).
//
// The model proxy route step (07.18.1-17, Pitfall 2): the verdicts on the proxy's 401 and 404 (never compressed), the
// adapted Caddy config (the `encode` route excludes /api/v1/model-proxy/*) and the raw request (no decompression).
import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import {
  bodyChunks,
  encodeExcludesModelProxy,
  MODEL_PROXY_PATH,
  modelProxyAnonymousVerdict,
  modelProxyNotFoundVerdict,
  modelProxyRouteVerdict,
  putRuntimeFileBody,
  RUNTIME_FILE_BODY_BYTES,
  requestModelProxy,
  runtimeFileBodyVerdict,
} from "./proxy-check.mjs";

const UNAUTHORIZED = JSON.stringify({ error: { code: "unauthorized", message: "Invalid device token" } });
const JSON_TYPE = "application/json; charset=utf-8";

/** A loopback server; `handler(req, res, seen)` where `seen` records the request line, headers and bytes read. */
async function server(handler) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    const entry = { method: req.method, url: req.url, headers: req.headers, received: 0 };
    seen.push(entry);
    handler(req, res, entry);
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise((resolve) => {
        srv.closeAllConnections();
        srv.close(resolve);
      }),
  };
}

describe("runtimeFileBodyVerdict", () => {
  it("passes only the API's own JSON 401", () => {
    assert.deepEqual(runtimeFileBodyVerdict({ status: 401, contentType: JSON_TYPE, body: UNAUTHORIZED }), {
      ok: true,
      reason: "api_401",
    });
  });

  it("fails a proxy's 413, 502 and 504, naming them", () => {
    for (const [status, reason] of [
      [413, "proxy_body_limit"],
      [502, "proxy_error"],
      [504, "proxy_error"],
    ]) {
      const verdict = runtimeFileBodyVerdict({ status, contentType: "text/html", body: "<html>nope</html>" });
      assert.deepEqual(verdict, { ok: false, reason }, `status ${status}`);
    }
  });

  it("fails a 401 that is not the API's JSON (a proxy's own page or an empty body)", () => {
    assert.equal(
      runtimeFileBodyVerdict({ status: 401, contentType: "text/html", body: "<h1>401</h1>" }).ok,
      false,
    );
    assert.equal(runtimeFileBodyVerdict({ status: 401, contentType: JSON_TYPE, body: "" }).ok, false);
    assert.equal(runtimeFileBodyVerdict({ status: 401, contentType: JSON_TYPE, body: "{}" }).ok, false);
    assert.equal(
      runtimeFileBodyVerdict({ status: 401, contentType: JSON_TYPE, body: "not json" }).reason,
      "not_json",
    );
  });

  it("fails any other answer and a request that got none", () => {
    assert.deepEqual(runtimeFileBodyVerdict({ status: 200, contentType: JSON_TYPE, body: "{}" }), {
      ok: false,
      reason: "unexpected_status",
    });
    assert.deepEqual(
      runtimeFileBodyVerdict({ status: null, contentType: null, body: "", error: "ECONNRESET" }),
      {
        ok: false,
        reason: "no_answer",
      },
    );
  });
});

describe("bodyChunks", () => {
  it("yields exactly the requested bytes in chunks of at most 1 MiB", () => {
    let total = 0;
    let largest = 0;
    let count = 0;
    for (const chunk of bodyChunks(RUNTIME_FILE_BODY_BYTES)) {
      total += chunk.length;
      largest = Math.max(largest, chunk.length);
      count += 1;
    }
    assert.equal(RUNTIME_FILE_BODY_BYTES, 30 * 1024 * 1024);
    assert.equal(total, RUNTIME_FILE_BODY_BYTES);
    assert.ok(largest <= 1024 * 1024, `largest chunk ${largest}`);
    assert.equal(count, 30);
  });

  it("handles a size that is not a whole number of chunks", () => {
    const sizes = [...bodyChunks(2.5 * 1024 * 1024)].map((c) => c.length);
    assert.deepEqual(sizes, [1024 * 1024, 1024 * 1024, 512 * 1024]);
  });
});

describe("putRuntimeFileBody", () => {
  it("PUTs the declared length to /api/v1/runtime/files/<uuid>, octet-stream, with no authorization", async () => {
    const srv = await server((req, res, entry) => {
      req.on("data", (c) => {
        entry.received += c.length;
      });
      req.on("end", () => {
        res.writeHead(401, { "content-type": JSON_TYPE });
        res.end(UNAUTHORIZED);
      });
    });
    try {
      const bytes = 3 * 1024 * 1024 + 7;
      const res = await putRuntimeFileBody(srv.origin, { bytes, timeoutMs: 20_000 });
      const [req] = srv.seen;
      assert.equal(req.method, "PUT");
      assert.match(
        req.url,
        /^\/api\/v1\/runtime\/files\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      assert.equal(req.headers["content-type"], "application/octet-stream");
      assert.equal(req.headers["content-length"], String(bytes));
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.received, bytes);
      assert.equal(res.status, 401);
      assert.equal(res.sentBytes, bytes);
      assert.equal(runtimeFileBodyVerdict(res).ok, true);
    } finally {
      await srv.close();
    }
  });

  it("returns the API's early 401 even when it answers before reading the body", async () => {
    const srv = await server((_req, res) => {
      res.writeHead(401, { "content-type": JSON_TYPE });
      res.end(UNAUTHORIZED);
    });
    try {
      const res = await putRuntimeFileBody(srv.origin, { bytes: 8 * 1024 * 1024, timeoutMs: 20_000 });
      assert.equal(res.status, 401);
      assert.deepEqual(runtimeFileBodyVerdict(res), { ok: true, reason: "api_401" });
    } finally {
      await srv.close();
    }
  });

  it("a proxy that limits bodies (413 on the declared length, body discarded) fails the verdict", async () => {
    const srv = await server((req, res) => {
      if (Number(req.headers["content-length"]) > 1024 * 1024) {
        // nginx answers 413 from the declared length and discards the rest (lingering close).
        res.writeHead(413, { "content-type": "text/html" });
        res.end("<html><body>413 Request Entity Too Large</body></html>");
        req.resume();
        return;
      }
      res.writeHead(401, { "content-type": JSON_TYPE });
      res.end(UNAUTHORIZED);
    });
    try {
      const res = await putRuntimeFileBody(srv.origin, { bytes: 4 * 1024 * 1024, timeoutMs: 20_000 });
      assert.equal(res.status, 413);
      assert.deepEqual(runtimeFileBodyVerdict(res), { ok: false, reason: "proxy_body_limit" });
    } finally {
      await srv.close();
    }
  });
});

// ---- 07.18.1-17: the model proxy is never compressed or buffered by the bundled Caddy (Pitfall 2, A9).

const AUTH_ERROR = {
  type: "error",
  error: {
    type: "authentication_error",
    message: "This Work Zone session's credential is not valid any more.",
  },
};
const PROXY_401 = {
  status: 401,
  headers: { "content-type": JSON_TYPE, "cache-control": "no-store, no-transform" },
  body: AUTH_ERROR,
};

describe("modelProxyRouteVerdict", () => {
  it("passes the proxy's own uncompressed 401 authentication_error", () => {
    assert.deepEqual(modelProxyRouteVerdict(PROXY_401), { ok: true, reason: "proxy_401" });
    // The body as the raw text the request returns.
    assert.equal(modelProxyRouteVerdict({ ...PROXY_401, body: JSON.stringify(AUTH_ERROR) }).ok, true);
  });

  it("fails any content-encoding, naming it", () => {
    for (const encoding of ["gzip", "zstd", "br"]) {
      const verdict = modelProxyRouteVerdict({
        ...PROXY_401,
        headers: { ...PROXY_401.headers, "content-encoding": encoding },
      });
      assert.deepEqual(
        verdict,
        { ok: false, reason: "compressed", message: "the model proxy answer was compressed" },
        encoding,
      );
    }
  });

  it("fails a 200, a 502 and no answer", () => {
    assert.equal(modelProxyRouteVerdict({ ...PROXY_401, status: 200 }).reason, "unexpected_status");
    assert.equal(modelProxyRouteVerdict({ ...PROXY_401, status: 502 }).reason, "unexpected_status");
    assert.equal(modelProxyRouteVerdict({ status: null, headers: {}, body: "" }).reason, "no_answer");
  });

  it("fails a 401 that is not the proxy's authentication_error (the API's envelope, a proxy page, not JSON)", () => {
    for (const body of [
      { error: { code: "unauthorized" } },
      { type: "error", error: { type: "permission_error" } },
      "<h1>401</h1>",
      "",
    ]) {
      assert.deepEqual(modelProxyRouteVerdict({ ...PROXY_401, body }), { ok: false, reason: "not_proxy" });
    }
  });
});

describe("modelProxyAnonymousVerdict", () => {
  const response = {
    status: 401,
    headers: { "cache-control": "no-store" },
    body: { error: { code: "invalid_api_key", type: "invalid_request_error", message: "Sign in required" } },
  };
  it("requires the uncompressed OpenAI refusal before route dispatch", () => {
    assert.deepEqual(modelProxyAnonymousVerdict(response), { ok: true, reason: "proxy_401" });
    for (const changed of [
      { status: 200 },
      { status: 404, body: { error: { code: "not_found" } } },
      { status: null },
      { headers: { "cache-control": "no-store", "content-encoding": "gzip" } },
      { headers: {} },
      { headers: { "cache-control": "public" } },
      { body: { error: { code: "invalid_api_key" } } },
      { body: { error: { type: "authentication_error" } } },
      { body: "<html>Not Found</html>" },
    ]) {
      assert.equal(modelProxyAnonymousVerdict({ ...response, ...changed }).ok, false);
    }
  });
});

describe("modelProxyNotFoundVerdict", () => {
  it("passes the proxy's 404 in OpenAI's envelope", () => {
    assert.deepEqual(modelProxyNotFoundVerdict({ status: 404, body: { error: { code: "not_found" } } }), {
      ok: true,
      reason: "proxy_404",
    });
    assert.equal(
      modelProxyNotFoundVerdict({
        status: 404,
        headers: { "content-type": JSON_TYPE },
        body: JSON.stringify({
          error: { message: "Not found.", type: "invalid_request_error", code: "not_found" },
        }),
      }).ok,
      true,
    );
  });

  it("fails a compressed 404, the web app's 404 and any other status", () => {
    assert.equal(
      modelProxyNotFoundVerdict({
        status: 404,
        headers: { "content-encoding": "gzip" },
        body: { error: { code: "not_found" } },
      }).reason,
      "compressed",
    );
    assert.equal(modelProxyNotFoundVerdict({ status: 404, body: "<html>404</html>" }).reason, "not_proxy");
    assert.equal(
      modelProxyNotFoundVerdict({ status: 401, body: { error: { code: "not_found" } } }).reason,
      "unexpected_status",
    );
  });
});

/** The relevant part of `caddy adapt` on infra/caddy/Caddyfile (caddy 2.11.7). */
function adapted(encodeRoute) {
  return {
    admin: { disabled: true },
    apps: {
      http: {
        servers: {
          srv0: {
            listen: [":443"],
            routes: [
              {
                match: [{ host: ["ocw.example.com"] }],
                handle: [
                  {
                    handler: "subroute",
                    routes: [
                      ...(encodeRoute ? [encodeRoute] : []),
                      {
                        handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "api:4000" }] }],
                        match: [{ path: ["/api/*"] }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
    },
  };
}
const ENCODE = { encodings: { gzip: {}, zstd: {} }, handler: "encode", prefer: ["zstd", "gzip"] };

describe("encodeExcludesModelProxy", () => {
  it("passes an encode route matched by `not path /api/v1/model-proxy/*`", () => {
    const config = adapted({ handle: [ENCODE], match: [{ not: [{ path: [MODEL_PROXY_PATH] }] }] });
    assert.deepEqual(encodeExcludesModelProxy(config), { ok: true, reason: "excluded", encodeRoutes: 1 });
    assert.equal(MODEL_PROXY_PATH, "/api/v1/model-proxy/*");
  });

  it("fails an encode route without a matcher (`encode zstd gzip` compresses everything)", () => {
    assert.deepEqual(encodeExcludesModelProxy(adapted({ handle: [ENCODE] })), {
      ok: false,
      reason: "model_proxy_compressible",
      encodeRoutes: 1,
    });
  });

  it("fails a matcher that excludes some other path", () => {
    const config = adapted({ handle: [ENCODE], match: [{ not: [{ path: ["/api/v1/runtime/*"] }] }] });
    assert.equal(encodeExcludesModelProxy(config).ok, false);
  });

  it("passes a config without compression at all", () => {
    assert.deepEqual(encodeExcludesModelProxy(adapted(null)), {
      ok: true,
      reason: "no_encode",
      encodeRoutes: 0,
    });
  });
});

describe("requestModelProxy", () => {
  it("POSTs the bearer, accept-encoding and the JSON body, and returns the raw answer without decompressing", async () => {
    const srv = await server((req, res, entry) => {
      const parts = [];
      req.on("data", (c) => {
        entry.received += c.length;
        parts.push(c);
      });
      req.on("end", () => {
        entry.body = Buffer.concat(parts).toString("utf8");
        res.writeHead(401, {
          "content-type": JSON_TYPE,
          "cache-control": "no-store",
          "set-cookie": "x=never-printed",
        });
        res.end(JSON.stringify(AUTH_ERROR));
      });
    });
    try {
      const res = await requestModelProxy(srv.origin, {
        method: "POST",
        path: "/api/v1/model-proxy/anthropic/v1/messages",
        bearer: "gate-not-a-token",
        bodyBytes: 2048,
      });
      const [req] = srv.seen;
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/api/v1/model-proxy/anthropic/v1/messages");
      assert.equal(req.headers.authorization, "Bearer gate-not-a-token");
      assert.equal(req.headers["accept-encoding"], "gzip, zstd");
      assert.equal(req.headers["content-type"], "application/json");
      assert.ok(req.received >= 2048, `body ${req.received} bytes`);
      assert.doesNotThrow(() => JSON.parse(req.body));
      assert.equal(res.status, 401);
      // Only the headers the step reads; never set-cookie or anything else.
      assert.deepEqual(Object.keys(res.headers).sort(), [
        "cache-control",
        "content-encoding",
        "content-type",
      ]);
      assert.equal(res.headers["content-encoding"], null);
      assert.deepEqual(modelProxyRouteVerdict(res), { ok: true, reason: "proxy_401" });
    } finally {
      await srv.close();
    }
  });

  it("a proxy that compresses the answer fails the verdict", async () => {
    const srv = await server((_req, res) => {
      res.writeHead(401, { "content-type": JSON_TYPE, "content-encoding": "gzip" });
      res.end(gzipSync(JSON.stringify(AUTH_ERROR)));
    });
    try {
      const res = await requestModelProxy(srv.origin, {
        method: "POST",
        path: "/api/v1/model-proxy/anthropic/v1/messages",
        bearer: "gate-not-a-token",
        bodyBytes: 2048,
      });
      assert.equal(res.headers["content-encoding"], "gzip");
      assert.equal(modelProxyRouteVerdict(res).reason, "compressed");
    } finally {
      await srv.close();
    }
  });

  it("GETs an unknown path with no body", async () => {
    const srv = await server((req, res, entry) => {
      req.on("data", (c) => {
        entry.received += c.length;
      });
      req.on("end", () => {
        res.writeHead(404, { "content-type": JSON_TYPE });
        res.end(
          JSON.stringify({
            error: { message: "Not found.", type: "invalid_request_error", code: "not_found" },
          }),
        );
      });
    });
    try {
      const res = await requestModelProxy(srv.origin, {
        method: "GET",
        path: "/api/v1/model-proxy/openai/v1/nope",
      });
      const [req] = srv.seen;
      assert.equal(req.method, "GET");
      assert.equal(req.received, 0);
      assert.equal(req.headers.authorization, undefined);
      assert.deepEqual(modelProxyNotFoundVerdict(res), { ok: true, reason: "proxy_404" });
    } finally {
      await srv.close();
    }
  });
});
