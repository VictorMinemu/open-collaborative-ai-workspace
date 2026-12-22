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

// ---------------------------------------------------------------- 07.41-03 (D-04, CC-13): incremental sync for the mirror

/** The 07.26 fixtures, in order: their names, statuses and timestamps never change (T-07.41-03-01). */
const FIXTURES_0726 = [
  "com.holded/mcp",
  ...HOLDED_LOOKALIKE_NAMES,
  "io.github.old-holded/holded",
  "io.github.plain-http/holded",
  "io.github.tenant-proxy/holded",
  "io.github.ocw-e2e/fake-mcp",
  "io.github.ocw-e2e/fakecrm",
];
const NEW_FIXTURES = ["io.github.fake/zendesk-like", "io.github.fake/keyed", "io.github.fake/tasks"];
const list = (query) => fetch(`${base}/registry/v0.1/servers?${query}`);
const state = async () => (await fetch(`${base}/registry/__control`)).json();

/** Follows every `nextCursor` with the same query; answers the names in order and the pages' sizes. */
async function walk(query) {
  const names = [];
  const sizes = [];
  const entries = [];
  let cursor = null;
  for (let i = 0; i < 50; i += 1) {
    const res = await list(cursor ? `${query}&cursor=${encodeURIComponent(cursor)}` : query);
    assert.equal(res.status, 200, query);
    const body = await res.json();
    assert.equal(body.metadata.count, body.servers.length);
    sizes.push(body.servers.length);
    for (const entry of body.servers) {
      names.push(entry.server.name);
      entries.push(entry);
    }
    if (!body.metadata.nextCursor) return { names, sizes, entries };
    cursor = body.metadata.nextCursor;
  }
  throw new Error("walk: too many pages");
}

describe("incremental listing for the registry mirror (07.41-03)", () => {
  const all = [...FIXTURES_0726, ...NEW_FIXTURES];
  const active = all.filter((name) => name !== "io.github.old-holded/holded");

  it("without updated_since, a listing answers only active records, paged by limit with nextCursor until the last page", async () => {
    const { names, sizes, entries } = await walk("version=latest&limit=4");
    assert.deepEqual(names, active);
    assert.deepEqual(sizes, [4, 4, 4, 1]);
    for (const entry of entries) assert.equal(entry._meta[OFFICIAL].status, "active");
    // The default page is 30: one page, no cursor.
    const first = await (await list("version=latest&include_deleted=false")).json();
    assert.deepEqual(
      first.servers.map((e) => e.server.name),
      active,
    );
    assert.equal(first.metadata.nextCursor, undefined);
    assert.equal((await list("limit=101")).status, 422);
    assert.equal((await list("limit=4&cursor=not-a-cursor")).status, 422);
    // A bare `version=latest` is still the 07.26 refusal (search missing).
    assert.equal((await list("version=latest")).status, 422);
  });

  it("the pageSize knob caps every page (up to 100) and reset restores it", async () => {
    assert.equal((await control({ pageSize: 3 })).status, 200);
    assert.equal((await state()).pageSize, 3);
    const { names, sizes } = await walk("version=latest&limit=100");
    assert.deepEqual(names, active);
    assert.deepEqual(sizes, [3, 3, 3, 3, 1]);
    assert.equal((await control({ pageSize: 101 })).status, 400);
    assert.equal((await control({ pageSize: 0 })).status, 400);
    assert.equal((await control({ reset: true })).status, 200);
    assert.equal((await state()).pageSize, null);
    assert.deepEqual((await walk("limit=100")).sizes, [active.length]);
  });

  it("with updated_since, deprecated and deleted records are included, only those changed at or after it, and the cursor keeps the window", async () => {
    const everything = await walk(`updated_since=${encodeURIComponent("2026-01-01T00:00:00Z")}&limit=4`);
    assert.deepEqual(everything.names, all);
    const deprecated = everything.entries.filter((e) => e._meta[OFFICIAL].status === "deprecated");
    assert.deepEqual(
      deprecated.map((e) => e.server.name),
      ["io.github.old-holded/holded"],
    );

    // At or after: the keyed record's own updatedAt is inside the window.
    const keyed = FAKE_MCP_REGISTRY_RECORDS.find((e) => e.server.name === "io.github.fake/keyed");
    const since = keyed._meta[OFFICIAL].updatedAt;
    const recent = await walk(`updated_since=${encodeURIComponent(since)}&limit=1`);
    assert.deepEqual(recent.names, ["io.github.fake/keyed", "io.github.fake/tasks"]);
    assert.deepEqual(recent.sizes, [1, 1]);
    for (const entry of recent.entries) assert.ok(entry._meta[OFFICIAL].updatedAt >= since);

    // Nothing changed after now.
    const none = await (await list(`updated_since=${encodeURIComponent(new Date().toISOString())}`)).json();
    assert.deepEqual(none, { servers: [], metadata: { count: 0 } });
    assert.equal((await list("updated_since=yesterday")).status, 422);

    const seen = await state();
    // Four pages, two pages and one empty answer; the 422 is not counted.
    assert.equal(seen.incrementalHits, 7);
    assert.ok(seen.sinceValues.includes(since));
  });

  it("touch(name, status) bumps a record's updatedAt to now and sets its status; reset restores the fixtures", async () => {
    const checkpoint = new Date(Date.now() - 1000).toISOString();
    const touched = await control({
      touch: [
        { name: "io.github.ocw-e2e/fakecrm", status: "deleted" },
        { name: "io.github.fake/tasks", status: "active" },
      ],
    });
    assert.equal(touched.status, 200);

    const changed = await walk(`updated_since=${encodeURIComponent(checkpoint)}&limit=100`);
    assert.deepEqual(changed.names, ["io.github.ocw-e2e/fakecrm", "io.github.fake/tasks"]);
    const [crm, tasks] = changed.entries;
    assert.equal(crm._meta[OFFICIAL].status, "deleted");
    assert.equal(tasks._meta[OFFICIAL].status, "active");
    for (const entry of changed.entries) assert.ok(entry._meta[OFFICIAL].updatedAt >= checkpoint);

    // A full listing no longer carries the deleted record.
    assert.ok(!(await walk("limit=100")).names.includes("io.github.ocw-e2e/fakecrm"));

    // Single object form, status optional (kept).
    assert.equal((await control({ touch: { name: "com.holded/mcp" } })).status, 200);
    const holded = (await walk(`updated_since=${encodeURIComponent(checkpoint)}&limit=100`)).entries.find(
      (e) => e.server.name === "com.holded/mcp",
    );
    assert.equal(holded._meta[OFFICIAL].status, "active");

    assert.equal((await control({ touch: { name: "io.github.nobody/none" } })).status, 400);
    assert.equal((await control({ touch: { name: "com.holded/mcp", status: "gone" } })).status, 400);

    await control({ reset: true });
    const restored = await walk(`updated_since=${encodeURIComponent(checkpoint)}&limit=100`);
    assert.deepEqual(restored.names, []);
    assert.deepEqual((await walk("limit=100")).names, active);
    assert.equal((await state()).incrementalHits, 1);
  });

  it("include_deleted=true without updated_since lists every status", async () => {
    await control({ touch: { name: "io.github.ocw-e2e/fakecrm", status: "deleted" } });
    const { names } = await walk("include_deleted=true&limit=100");
    assert.deepEqual(names, all);
  });

  it("the templated remote: one free required variable and one with choices", async () => {
    const body = await (await search("search=zendesk&version=latest")).json();
    assert.equal(body.servers.length, 1);
    const remote = body.servers[0].server.remotes[0];
    assert.equal(remote.type, "streamable-http");
    assert.equal(remote.url, "https://{subdomain}.zendesk-like.test/{region}/mcp");
    assert.equal(remote.variables.subdomain.isRequired, true);
    assert.equal(remote.variables.subdomain.choices, undefined);
    assert.equal(remote.variables.subdomain.isSecret, false);
    assert.deepEqual(remote.variables.region.choices, ["eu", "us"]);
    assert.equal(remote.variables.region.isSecret, false);
    assert.deepEqual(Object.keys(remote.variables).sort(), ["region", "subdomain"]);
  });

  it("the keyed remote needs a secret X-Api-Key header", async () => {
    const body = await (await search("search=fake/keyed")).json();
    assert.equal(body.servers.length, 1);
    const remote = body.servers[0].server.remotes[0];
    assert.equal(remote.type, "streamable-http");
    assert.equal(remote.url, `${base}/keyed/mcp`);
    assert.equal(remote.headers.length, 1);
    assert.equal(remote.headers[0].name, "X-Api-Key");
    assert.equal(remote.headers[0].isSecret, true);
    assert.equal(remote.headers[0].isRequired, true);
  });

  it("the tasks record signs in directly: its remote is the fake OAuth MCP on the request's origin", async () => {
    const body = await (await search("search=fake/tasks")).json();
    assert.equal(body.servers.length, 1);
    assert.equal(body.servers[0].server.title, "Tasks");
    assert.deepEqual(body.servers[0].server.remotes, [
      { type: "streamable-http", url: `${base}/mcp-oauth/mcp` },
    ]);
    // The fake OAuth MCP is mounted on the same server and protects that path.
    const meta = await fetch(`${base}/.well-known/oauth-protected-resource/mcp-oauth/mcp`);
    assert.equal(meta.status, 200);
    assert.equal((await meta.json()).resource, `${base}/mcp-oauth/mcp`);
  });

  it("the 07.26 fixtures keep their names, order, fields and answers", async () => {
    assert.deepEqual(
      FAKE_MCP_REGISTRY_RECORDS.map((e) => e.server.name),
      [...FIXTURES_0726, ...NEW_FIXTURES],
    );
    for (const entry of FAKE_MCP_REGISTRY_RECORDS.slice(0, FIXTURES_0726.length)) {
      assert.deepEqual(entry._meta[OFFICIAL], {
        status: entry.server.name === "io.github.old-holded/holded" ? "deprecated" : "active",
        publishedAt: "2026-10-02T09:15:00Z",
        updatedAt: "2026-11-20T16:40:00Z",
        isLatest: true,
      });
      for (const remote of entry.server.remotes) assert.deepEqual(Object.keys(remote), ["type", "url"]);
    }
    const holded = await (await search("search=holded&version=latest&limit=20")).json();
    const expected = FAKE_MCP_REGISTRY_RECORDS.filter((e) => e.server.name.includes("holded"));
    assert.equal(JSON.stringify(holded.servers), JSON.stringify(expected));
    // search=fake still finds exactly one record on the fake MCP host (the new ones live on the request's origin).
    const fake = await (await search("search=fake&version=latest&limit=20")).json();
    assert.equal(
      fake.servers.filter((e) => new URL(remoteOf(e).replace(/[{}]/g, "")).hostname === "fake-mcp").length,
      1,
    );
  });

  it("in-process: the keyed and tasks remotes follow their options", async () => {
    const registry = createFakeMcpRegistry({
      keyedMcpUrl: "http://fake-mcp:6000/keyed/mcp",
      tasksMcpUrl: "http://fake-mcp:6001/mcp-oauth/mcp",
    });
    const bare = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!registry(req, res, url)) {
        res.writeHead(404);
        res.end();
      }
    });
    const bareBase = await listen(bare);
    try {
      const body = await (await fetch(`${bareBase}/registry/v0.1/servers?search=io.github.fake/`)).json();
      assert.deepEqual(
        body.servers.map((e) => remoteOf(e)),
        [
          "https://{subdomain}.zendesk-like.test/{region}/mcp",
          "http://fake-mcp:6000/keyed/mcp",
          "http://fake-mcp:6001/mcp-oauth/mcp",
        ],
      );
      registry.control({ touch: { name: "io.github.fake/keyed", status: "deprecated" } });
      assert.equal(registry.state().incrementalHits, 0);
    } finally {
      await close(bare);
    }
  });
});
