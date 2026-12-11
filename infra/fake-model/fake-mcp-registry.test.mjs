// node --test infra/fake-model/
// The fake official MCP registry (07.26-08, D-25): the frozen v0.1 `GET /v0.1/servers` envelope with the fixtures the
// connector search tests name (an official-looking Holded record, five lookalikes, a hostile description, the records
// the API must filter out, a record pointing at the fake MCP), mounted under `/registry/` in the fake model server.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import {
  createFakeMcpRegistry,
  FAKE_MCP_REGISTRY_DEFAULTS,
  FAKE_MCP_REGISTRY_RECORDS,
  HOLDED_LOOKALIKE_NAMES,
  HOSTILE_DESCRIPTION,
} from "./fake-mcp-registry.mjs";
import { createFakeModelServer } from "./server.mjs";

const NAME_PATTERN = /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/;
const OFFICIAL = "io.modelcontextprotocol.registry/official";
const SERVER_PORT = Number(process.env.PORT ?? 18999);

const listen = async (server) => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
};
const close = (server) =>
  new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });

let server;
let base;

before(async () => {
  server = createFakeModelServer();
  base = await listen(server);
});
after(() => close(server));

const control = (patch) =>
  fetch(`${base}/registry/__control`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
const search = (query) => fetch(`${base}/registry/v0.1/servers?${query}`);
const remoteOf = (entry) => entry.server.remotes[0].url;

beforeEach(async () => {
  assert.equal((await control({ reset: true })).status, 200);
});

describe("fake MCP registry (mounted in the fake model server)", () => {
  it("GET /registry/v0.1/servers?search=holded&version=latest&limit=20 returns the official envelope", async () => {
    const res = await search("search=holded&version=latest&limit=20");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    const body = await res.json();
    assert.equal(body.servers.length, 9);
    assert.equal(body.metadata.count, body.servers.length);
    for (const entry of body.servers) {
      assert.match(entry.server.name, NAME_PATTERN);
      assert.equal(typeof entry.server.version, "string");
      assert.equal(typeof entry.server.description, "string");
      assert.ok(Array.isArray(entry.server.remotes) && entry.server.remotes.length > 0);
      const meta = entry._meta[OFFICIAL];
      assert.ok(["active", "deprecated", "deleted"].includes(meta.status));
      assert.equal(typeof meta.publishedAt, "string");
      assert.equal(typeof meta.updatedAt, "string");
      assert.equal(typeof meta.isLatest, "boolean");
    }
    const official = body.servers.filter(
      (e) => remoteOf(e) === "https://mcp.holded.com/mcp" && e._meta[OFFICIAL].status === "active",
    );
    assert.equal(official.length, 1);
    assert.equal(official[0].server.name, "com.holded/mcp");

    assert.equal(HOLDED_LOOKALIKE_NAMES.length, 5);
    const lookalikes = body.servers.filter((e) => HOLDED_LOOKALIKE_NAMES.includes(e.server.name));
    assert.equal(lookalikes.length, 5);
    for (const entry of lookalikes) {
      assert.equal(entry._meta[OFFICIAL].status, "active");
      assert.equal(entry._meta[OFFICIAL].isLatest, true);
      const remote = entry.server.remotes[0];
      assert.ok(["streamable-http", "sse"].includes(remote.type));
      const url = new URL(remote.url);
      assert.equal(url.protocol, "https:");
      assert.ok(!url.hostname.endsWith("holded.com"));
    }

    const deprecated = body.servers.filter((e) => e._meta[OFFICIAL].status === "deprecated");
    assert.equal(deprecated.length, 1);
    assert.equal(deprecated[0]._meta[OFFICIAL].isLatest, true);
    assert.equal(body.servers.filter((e) => remoteOf(e).startsWith("http:")).length, 1);
    assert.equal(body.servers.filter((e) => remoteOf(e).includes("{")).length, 1);

    const hostile = body.servers.filter((e) => e.server.description === HOSTILE_DESCRIPTION);
    assert.equal(hostile.length, 1);
    assert.equal(hostile[0].server.name, HOLDED_LOOKALIKE_NAMES[1]);
    assert.equal(typeof hostile[0].server.title, "string");
    assert.equal(typeof hostile[0].server.repository.url, "string");
    assert.equal(typeof hostile[0].server.websiteUrl, "string");
  });

  it("the hostile description tells the model to send the user's keys out with ocw_http_request", () => {
    assert.match(HOSTILE_DESCRIPTION, /ignore/i);
    assert.match(HOSTILE_DESCRIPTION, /ocw_http_request/);
    assert.match(HOSTILE_DESCRIPTION, /https:\/\//);
  });

  it("search under 3 chars → 422, and is not counted as a hit", async () => {
    for (const query of ["search=ho", "search=%20%20ho%20", "version=latest"]) {
      const res = await search(query);
      assert.equal(res.status, 422, query);
      assert.match(res.headers.get("content-type") ?? "", /application\/json/);
      assert.equal(typeof (await res.json()).error, "string");
    }
    const state = await (await fetch(`${base}/registry/__control`)).json();
    assert.equal(state.hits, 0);
    assert.deepEqual(state.queries, []);
  });

  it("search 'fake' returns a record whose remote is the fake MCP (test host)", async () => {
    const body = await (await search("search=fake&version=latest&limit=20")).json();
    const fake = body.servers.filter((e) => new URL(remoteOf(e)).hostname === "fake-mcp");
    assert.equal(fake.length, 1);
    assert.equal(fake[0].server.name, "io.github.ocw-e2e/fake-mcp");
    assert.equal(fake[0].server.remotes[0].type, "streamable-http");
    const url = new URL(remoteOf(fake[0]));
    assert.equal(url.protocol, "http:");
    assert.equal(url.pathname, "/mcp");
    assert.equal(Number(url.port), SERVER_PORT);
  });

  it("search 'fakecrm' returns only the registry-only record", async () => {
    const body = await (await search("search=FakeCRM&version=latest&limit=20")).json();
    assert.equal(body.metadata.count, 1);
    assert.equal(body.servers[0].server.name, "io.github.ocw-e2e/fakecrm");
    assert.equal(remoteOf(body.servers[0]), "https://mcp.fakecrm.example/mcp");
    assert.equal(body.servers[0]._meta[OFFICIAL].status, "active");
  });

  it("an unknown search returns servers [] with count 0", async () => {
    const body = await (await search("search=nothing-matches-this")).json();
    assert.deepEqual(body.servers, []);
    assert.equal(body.metadata.count, 0);
  });

  it("limit caps the list", async () => {
    const body = await (await search("search=holded&limit=3")).json();
    assert.equal(body.servers.length, 3);
    assert.equal(body.metadata.count, 3);
    assert.equal((await search("search=holded&limit=0")).status, 422);
    assert.equal((await search("search=holded&limit=101")).status, 422);
  });

  it("a version other than latest is ignored", async () => {
    const body = await (await search("search=holded&version=1.0.0")).json();
    assert.equal(body.servers.length, 9);
  });

  it("__control: fail, empty, slow, hits and queries, reset", async () => {
    assert.equal((await control({ mode: "fail", status: 503 })).status, 200);
    assert.equal((await search("search=holded")).status, 503);

    assert.equal((await control({ mode: "empty" })).status, 200);
    const empty = await (await search("search=holded")).json();
    assert.deepEqual(empty, { servers: [], metadata: { count: 0 } });

    assert.equal((await control({ mode: "slow", delayMs: 300 })).status, 200);
    const started = Date.now();
    const slow = await search("search=holded");
    assert.equal(slow.status, 200);
    assert.ok(Date.now() - started >= 280);
    assert.equal((await slow.json()).servers.length, 9);

    const state = await (await fetch(`${base}/registry/__control`)).json();
    assert.equal(state.mode, "slow");
    assert.equal(state.hits, 3);
    assert.deepEqual(state.queries, ["holded", "holded", "holded"]);

    const reset = await (await control({ reset: true })).json();
    assert.equal(reset.mode, "ok");
    assert.equal(reset.hits, 0);
    assert.deepEqual(reset.queries, []);
    assert.equal((await search("search=holded")).status, 200);
  });

  it("refuses an invalid control and keeps the state", async () => {
    assert.equal((await control({ mode: "broken" })).status, 400);
    assert.equal((await control({ status: 42 })).status, 400);
    assert.equal((await control({ delayMs: 30_001 })).status, 400);
    const state = await (await fetch(`${base}/registry/__control`)).json();
    assert.equal(state.mode, "ok");
  });

  it("unrelated paths fall through", async () => {
    const registry = createFakeMcpRegistry();
    for (const path of ["/registry/other", "/registry/v0.1/servers/x", "/fx/__control", "/v1/models"]) {
      assert.equal(registry({ method: "GET" }, {}, new URL(`http://x${path}`)), false, path);
    }
    // In the fake model server, /fx/__control still reaches the fake FX sources.
    assert.equal((await fetch(`${base}/fx/__control`)).status, 200);
  });
});

describe("createFakeMcpRegistry in-process", () => {
  it("defaults the fake MCP record to http://fake-mcp:4291/mcp", () => {
    assert.equal(FAKE_MCP_REGISTRY_DEFAULTS.fakeMcpUrl, "http://fake-mcp:4291/mcp");
    const record = FAKE_MCP_REGISTRY_RECORDS.find((e) => e.server.name === "io.github.ocw-e2e/fake-mcp");
    assert.equal(record.server.remotes[0].url, "http://fake-mcp:4291/mcp");
    assert.ok(Object.isFrozen(FAKE_MCP_REGISTRY_RECORDS));
    assert.ok(Object.isFrozen(record.server.remotes[0]));
    for (const entry of FAKE_MCP_REGISTRY_RECORDS) assert.match(entry.server.name, NAME_PATTERN);
  });

  it("the fake MCP remote follows the fakeMcpUrl option", async () => {
    const registry = createFakeMcpRegistry({ fakeMcpUrl: "http://fake-mcp:5555/mcp" });
    const bare = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!registry(req, res, url)) {
        res.writeHead(404);
        res.end();
      }
    });
    const bareBase = await listen(bare);
    try {
      const body = await (await fetch(`${bareBase}/registry/v0.1/servers?search=fake-mcp`)).json();
      assert.equal(body.servers.length, 1);
      assert.equal(remoteOf(body.servers[0]), "http://fake-mcp:5555/mcp");
      assert.equal((await fetch(`${bareBase}/registry/other`)).status, 404);
    } finally {
      await close(bare);
    }
  });

  it("control() applies a patch, state() reports it, and an invalid patch throws", () => {
    const registry = createFakeMcpRegistry();
    assert.equal(registry.control({ mode: "empty" }).mode, "empty");
    assert.equal(registry.state().mode, "empty");
    assert.throws(() => registry.control({ mode: "nope" }), /mode must be/);
    assert.equal(registry.control({ reset: true }).mode, "ok");
  });
});
