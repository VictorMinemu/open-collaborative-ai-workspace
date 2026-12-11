import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Egress, type EgressPolicy, EgressRefusedError } from "./egress";
import {
  createMcpRegistryClient,
  MCP_REGISTRY_LIMITS,
  type McpRegistryCache,
  mcpRegistryCacheKey,
} from "./mcp-registry";

const BASE = "https://registry.example";
const OFFICIAL = "io.modelcontextprotocol.registry/official";

interface Call {
  url: string;
  init: RequestInit | undefined;
  policy: EgressPolicy | undefined;
}

type Answer = Response | Error | (() => Response | Error);

/** A recording fake `Egress`: answers canned responses in order (the last one repeats) and records every call. */
function fakeEgress(...answers: Answer[]): Egress & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async fetch(input, init, policy) {
      calls.push({ url: String(input), init, policy });
      const next = answers.length > 1 ? answers.shift() : answers[0];
      const answer = typeof next === "function" ? next() : next;
      if (answer === undefined) throw new Error("no canned answer");
      if (answer instanceof Error) throw answer;
      return answer;
    },
    bound() {
      throw new Error("not used");
    },
  };
}

/** A `Map`-backed cache recording every `set` and its ttl. */
function mapCache(): McpRegistryCache & { store: Map<string, string>; sets: { key: string; ttl: number }[] } {
  const store = new Map<string, string>();
  const sets: { key: string; ttl: number }[] = [];
  return {
    store,
    sets,
    async get(key) {
      return store.get(key) ?? null;
    },
    async set(key, value, ttlSeconds) {
      sets.push({ key, ttl: ttlSeconds });
      store.set(key, value);
    },
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Remote {
  type: string;
  url: string;
}

function entry(
  name: string,
  remotes: Remote[],
  extra: { status?: string | null; server?: Record<string, unknown> } = {},
) {
  const meta =
    extra.status === null ? undefined : { [OFFICIAL]: { status: extra.status ?? "active", isLatest: true } };
  return {
    server: { name, version: "1.0.0", description: `${name} server`, remotes, ...extra.server },
    ...(meta ? { _meta: meta } : {}),
  };
}

const envelope = (...servers: unknown[]) => ({ servers, metadata: { count: servers.length } });
const http = (url: string): Remote => ({ type: "streamable-http", url });

describe("the official MCP registry client (07.26 D-25 step 2, D-26)", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });
  afterEach(() => {
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("a search goes through egress with no privateAllow, 5 s and 1 MiB", async () => {
    const egress = fakeEgress(json(envelope(entry("com.holded/mcp", [http("https://mcp.holded.com/mcp")]))));
    const client = createMcpRegistryClient({ egress, cache: mapCache(), baseUrl: BASE });
    const result = await client.search("holded");
    expect(result.state).toBe("ok");
    expect(egress.calls).toHaveLength(1);
    const [call] = egress.calls;
    expect(call?.url).toBe("https://registry.example/v0.1/servers?search=holded&version=latest&limit=20");
    expect(call?.policy).toStrictEqual({ timeoutMs: 5000, maxBytes: 1048576 });
    expect(call?.init?.method).toBe("GET");
    const headers = call?.init?.headers as Record<string, string> | undefined;
    expect(headers?.accept).toBe("application/json");
    expect(headers?.["user-agent"]).toBe("ocw-connector-find");
    expect(MCP_REGISTRY_LIMITS).toEqual({
      timeoutMs: 5000,
      maxBytes: 1024 * 1024,
      limit: 20,
      ttlSeconds: 3600,
      emptyTtlSeconds: 600,
      minChars: 3,
    });
  });

  it("sends the normalised query and joins a base with a path or a trailing slash", async () => {
    const egress = fakeEgress(json(envelope()));
    const client = createMcpRegistryClient({
      egress,
      cache: mapCache(),
      baseUrl: "http://fake-registry:4291/registry/",
    });
    await client.search("  Holded   ERP ");
    expect(egress.calls[0]?.url).toBe(
      "http://fake-registry:4291/registry/v0.1/servers?search=holded+erp&version=latest&limit=20",
    );
  });

  it("only official status active, an https streamable-http or sse remote without { and a pattern-valid name survive", async () => {
    const egress = fakeEgress(
      json(
        envelope(
          entry("com.holded/mcp", [http("https://mcp.holded.com/mcp")], {
            server: {
              title: "T".repeat(150),
              description: "D".repeat(400),
              repository: { url: "https://github.com/holded/mcp", source: "github" },
              websiteUrl: "https://www.holded.com",
            },
          }),
          entry("io.github.old/holded", [http("https://old.example/mcp")], { status: "deprecated" }),
          entry("io.github.nometa/holded", [http("https://nometa.example/mcp")], { status: null }),
          entry("io.github.plain/holded", [http("http://plain.example/mcp")]),
          entry("io.github.tmpl/holded", [http("https://{tenant}.x.example/mcp")]),
          entry("io.github.stdio/holded", [], { server: { packages: [{ registryType: "npm" }] } }),
          {
            server: { name: "io.github.stdio2/holded", version: "1.0.0" },
            _meta: { [OFFICIAL]: { status: "active" } },
          },
          entry("holded", [http("https://bad-name.example/mcp")]),
          entry("io.github.blocked/holded", [http("https://blocked.example/mcp")]),
          entry("io.github.fake/holded", [http("http://fake-mcp:4291/mcp")]),
          entry("io.github.creds/holded", [http("https://u:p@creds.example/mcp")]),
          entry("io.github.badver/holded", [http("https://badver.example/mcp")], {
            server: { version: "1 0" },
          }),
          "not an object",
          { server: { name: 42 }, _meta: { [OFFICIAL]: { status: "active" } } },
        ),
      ),
    );
    const client = createMcpRegistryClient({
      egress,
      cache: mapCache(),
      baseUrl: BASE,
      remoteAllowed: (url) => !url.includes("blocked.example"),
    });
    const result = await client.search("holded");
    expect(result.state).toBe("ok");
    expect(result.records.map((r) => r.name)).toEqual(["com.holded/mcp"]);
    const [holded] = result.records;
    expect(holded).toEqual({
      name: "com.holded/mcp",
      version: "1.0.0",
      url: "https://mcp.holded.com/mcp",
      host: "mcp.holded.com",
      transport: "streamable-http",
      title: "T".repeat(100),
      description: "D".repeat(300),
      repository: "https://github.com/holded/mcp",
      websiteUrl: "https://www.holded.com",
    });
  });

  it("an http remote on a test host survives only when it is in testHosts", async () => {
    const body = () => json(envelope(entry("io.github.fake/holded", [http("http://fake-mcp:4291/mcp")])));
    const without = createMcpRegistryClient({ egress: fakeEgress(body), cache: mapCache(), baseUrl: BASE });
    expect((await without.search("holded")).records).toEqual([]);
    const withHost = createMcpRegistryClient({
      egress: fakeEgress(body),
      cache: mapCache(),
      baseUrl: BASE,
      testHosts: new Map([["fake-mcp", "127.0.0.1"]]),
    });
    const records = (await withHost.search("holded")).records;
    expect(records.map((r) => [r.url, r.host])).toEqual([["http://fake-mcp:4291/mcp", "fake-mcp"]]);
  });

  it("prefers the streamable-http remote and drops links that are not short https URLs", async () => {
    const egress = fakeEgress(
      json(
        envelope(
          entry("io.github.both/x", [
            { type: "sse", url: "https://both.example/sse" },
            http("https://both.example/mcp"),
          ]),
          entry("io.github.sse/x", [{ type: "sse", url: "https://sse.example/sse" }], {
            server: {
              repository: { url: "http://github.com/x/y" },
              websiteUrl: `https://x.example/${"a".repeat(500)}`,
              title: "  ",
            },
          }),
        ),
      ),
    );
    const client = createMcpRegistryClient({ egress, cache: mapCache(), baseUrl: BASE });
    const records = (await client.search("xyz")).records;
    expect(records.map((r) => [r.name, r.transport, r.url])).toEqual([
      ["io.github.both/x", "streamable-http", "https://both.example/mcp"],
      ["io.github.sse/x", "sse", "https://sse.example/sse"],
    ]);
    expect(records[1]).toMatchObject({ repository: null, websiteUrl: null, title: null });
  });

  it("results are deduped by normalised remote URL", async () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      entry(`io.github.n${i}/x`, [http(`https://n${i}.example/mcp`)]),
    );
    const egress = fakeEgress(
      json(
        envelope(
          entry("io.github.first/x", [http("https://MCP.x.example/mcp/")]),
          entry("io.github.second/x", [http("https://mcp.x.example/mcp")]),
          ...many,
        ),
      ),
    );
    const client = createMcpRegistryClient({ egress, cache: mapCache(), baseUrl: BASE });
    const records = (await client.search("xyz")).records;
    expect(records).toHaveLength(MCP_REGISTRY_LIMITS.limit);
    expect(records[0]).toMatchObject({ name: "io.github.first/x", url: "https://mcp.x.example/mcp" });
    expect(records.filter((r) => r.url === "https://mcp.x.example/mcp")).toHaveLength(1);
  });

  it("the cache key is mcp-registry:v1:<sha256(normalised q)> for 3600 s, 600 s when empty or failed", async () => {
    const sha = createHash("sha256").update("holded").digest("hex");
    expect(mcpRegistryCacheKey(" Holded ")).toBe(`mcp-registry:v1:${sha}`);
    expect(mcpRegistryCacheKey("holded")).toBe(`mcp-registry:v1:${sha}`);
    expect(mcpRegistryCacheKey("HOLDED  erp")).toBe(mcpRegistryCacheKey("holded erp"));

    const cache = mapCache();
    const egress = fakeEgress(json(envelope(entry("com.holded/mcp", [http("https://mcp.holded.com/mcp")]))));
    const client = createMcpRegistryClient({ egress, cache, baseUrl: BASE });
    const first = await client.search("Holded");
    expect(cache.sets).toEqual([{ key: `mcp-registry:v1:${sha}`, ttl: 3600 }]);
    const second = await client.search(" holded ");
    expect(egress.calls).toHaveLength(1);
    expect(second).toEqual(first);

    const emptyCache = mapCache();
    const empty = createMcpRegistryClient({
      egress: fakeEgress(json(envelope())),
      cache: emptyCache,
      baseUrl: BASE,
    });
    expect(await empty.search("nothing")).toEqual({ state: "ok", records: [] });
    expect(emptyCache.sets.map((s) => s.ttl)).toEqual([600]);

    const failCache = mapCache();
    const failEgress = fakeEgress(json({ error: "down" }, 503));
    const failing = createMcpRegistryClient({ egress: failEgress, cache: failCache, baseUrl: BASE });
    expect(await failing.search("holded")).toEqual({ state: "failed", records: [] });
    expect(failCache.sets.map((s) => s.ttl)).toEqual([600]);
    expect(await failing.search("holded")).toEqual({ state: "failed", records: [] });
    expect(failEgress.calls).toHaveLength(1);
  });

  it("a cached value that fails its schema is a miss; cache errors are a miss and set errors are ignored", async () => {
    const cache = mapCache();
    cache.store.set(
      mcpRegistryCacheKey("holded"),
      JSON.stringify({ v: 1, state: "ok", records: [{ name: "x" }] }),
    );
    const egress = fakeEgress(json(envelope(entry("com.holded/mcp", [http("https://mcp.holded.com/mcp")]))));
    const client = createMcpRegistryClient({ egress, cache, baseUrl: BASE });
    expect((await client.search("holded")).records).toHaveLength(1);
    expect(egress.calls).toHaveLength(1);

    cache.store.set(mcpRegistryCacheKey("other"), "{not json");
    await client.search("other");
    expect(egress.calls).toHaveLength(2);

    const broken: McpRegistryCache = {
      get: async () => {
        throw new Error("redis down");
      },
      set: async () => {
        throw new Error("redis down");
      },
    };
    const brokenEgress = fakeEgress(
      json(envelope(entry("com.holded/mcp", [http("https://mcp.holded.com/mcp")]))),
    );
    const brokenClient = createMcpRegistryClient({ egress: brokenEgress, cache: broken, baseUrl: BASE });
    expect((await brokenClient.search("holded")).records).toHaveLength(1);
    expect(brokenEgress.calls).toHaveLength(1);
  });

  it("base null (off) returns state off without a call; a query under 3 chars returns too_short", async () => {
    const egress = fakeEgress(json(envelope()));
    const cache = mapCache();
    const getSpy = vi.spyOn(cache, "get");
    const off = createMcpRegistryClient({ egress, cache, baseUrl: null });
    expect(await off.search("holded")).toEqual({ state: "off", records: [] });
    expect(egress.calls).toHaveLength(0);
    expect(getSpy).not.toHaveBeenCalled();
    expect(cache.sets).toEqual([]);

    const on = createMcpRegistryClient({ egress, cache, baseUrl: BASE });
    expect(await on.search("ho")).toEqual({ state: "too_short", records: [] });
    expect(await on.search("  Ho\u00a0 ")).toEqual({ state: "too_short", records: [] });
    expect(egress.calls).toHaveLength(0);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("a refused egress, a timeout, a non-JSON body and a truncated body are failed", async () => {
    const big = `{"servers":[${" ".repeat(MCP_REGISTRY_LIMITS.maxBytes)}]}`;
    for (const [label, answer] of [
      ["refused", new EgressRefusedError("private_address", "registry.example")],
      ["timeout", new EgressRefusedError("timeout", "registry.example")],
      ["network", new TypeError("fetch failed")],
      ["not json", new Response("<html>", { status: 200 })],
      ["no servers", json({ items: [] })],
      ["truncated", new Response(big, { status: 200 })],
      ["404", json({}, 404)],
    ] as const) {
      const client = createMcpRegistryClient({
        egress: fakeEgress(answer),
        cache: mapCache(),
        baseUrl: BASE,
      });
      expect(await client.search("holded"), label).toEqual({ state: "failed", records: [] });
    }
  });
});
