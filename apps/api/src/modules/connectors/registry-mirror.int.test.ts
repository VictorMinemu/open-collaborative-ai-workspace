import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { normalizeConnectorUrl } from "@ocw/contracts";
import { createTenantDb, type TenantDb } from "@ocw/db";
import { startTestDatabase, type TestDatabase } from "@ocw/db/testing";
import pg from "pg";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createFakeMcpRegistry,
  type FakeMcpRegistryHandler,
  HOLDED_LOOKALIKE_NAMES,
} from "../../../../../infra/fake-model/fake-mcp-registry.mjs";
import { type Env, loadEnv } from "../../config/env";
import type { Jobs } from "../../lib/jobs";
import {
  applyRegistryRows,
  markSigninKind,
  REGISTRY_MIRROR_LIMITS,
  type RegistryApplyRow,
  type RegistryMirrorCore,
  type RegistrySyncCounts,
  registerRegistryMirror,
  registryMirrorEntry,
  registryMirrorStatus,
  searchRegistryMirror,
  syncRegistryMirror,
} from "./registry-mirror";

/**
 * 07.41-11 (D-04, R-07; CC-13): the hourly incremental registry mirror against the in-process fake registry (plan 03),
 * reached only through the egress guard as the test host `fake-registry`, written only through plan 09's guarded
 * definers as ocw_app without a tenant, and searched locally. Real PostgreSQL; the fake never leaves loopback.
 */

const ACTIVE_LISTED = 13; // the 14 fixtures minus the deprecated one (a first listing has no updated_since)
const STORED = 10; // minus plain http, an undeclared template variable, and the fake MCP on a host that is not a test host

let t: TestDatabase;
let db: TenantDb;
let su: pg.Client;
let registry: FakeMcpRegistryHandler;
let registryServer: Server;
let port = 0;

interface FakeJobs {
  jobs: Jobs;
  schedules: [string, string][];
  workers: Map<string, (data: object, ctx: object) => Promise<void>>;
}

function fakeJobs(): FakeJobs {
  const schedules: [string, string][] = [];
  const workers = new Map<string, (data: object, ctx: object) => Promise<void>>();
  const jobs = {
    schedule: (queue: string, cron: string) => void schedules.push([queue, cron]),
    work: (queue: string, handler: (data: object, ctx: object) => Promise<void>) =>
      void workers.set(queue, handler),
    sendInTx: async () => {
      throw new Error("the mirror never sends a job");
    },
    drain: async () => 0,
    start: async () => {},
    stop: async () => {},
  } as unknown as Jobs;
  return { jobs, schedules, workers };
}

function envWith(registryUrl: string, extra: Record<string, string> = {}): Env {
  return loadEnv({
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DATABASE_URL: t.appUrl,
    AUTH_DATABASE_URL: t.authUrl,
    REDIS_URL: "redis://127.0.0.1:1",
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    OCW_SETUP_TOKEN: "test-setup-token-0123456789",
    OCW_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    OCW_EGRESS_TEST_HOSTS: "fake-registry=127.0.0.1",
    OCW_MCP_REGISTRY_URL: registryUrl,
    ...extra,
  });
}

let core: RegistryMirrorCore & { jobs: Jobs };
let offCore: RegistryMirrorCore & { jobs: Jobs };

const singleton = async () =>
  (
    await su.query(
      "select checkpoint, pending_since, pending_cursor, last_ok_at, last_error_code from app.mcp_registry_sync where id = 1",
    )
  ).rows[0] as {
    checkpoint: Date | null;
    pending_since: Date | null;
    pending_cursor: string | null;
    last_ok_at: Date | null;
    last_error_code: string | null;
  };

const rows = async () =>
  (
    await su.query(
      "select name, version, status, remote_type, remote_url_template, url_variables, header_inputs, updated_at_registry, signin_kind, search_text, description from app.mcp_registry_servers order by name",
    )
  ).rows as Record<string, unknown>[];

const rowOf = async (name: string) => (await rows()).find((r) => r.name === name);

async function resetMirror() {
  await su.query("truncate app.mcp_registry_servers");
  await su.query(
    "update app.mcp_registry_sync set checkpoint = null, pending_since = null, pending_cursor = null, last_ok_at = null, last_error_code = null where id = 1",
  );
  registry.control({ reset: true });
}

beforeAll(async () => {
  registry = createFakeMcpRegistry();
  registryServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake-registry");
    if (!registry(req, res, url)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => registryServer.listen(0, "127.0.0.1", resolve));
  port = (registryServer.address() as AddressInfo).port;
  t = await startTestDatabase();
  db = createTenantDb(t.appUrl, { max: 4 });
  su = new pg.Client({ connectionString: t.superuserUrl });
  await su.connect();
  const log = pino({ level: "silent" });
  core = { db, env: envWith(`http://fake-registry:${port}/registry`), log, jobs: fakeJobs().jobs };
  offCore = { db, env: envWith("off"), log, jobs: fakeJobs().jobs };
}, 240_000);

afterAll(async () => {
  await su?.end().catch(() => {});
  await db?.close().catch(() => {});
  await t?.stop();
  registryServer?.closeAllConnections();
  await new Promise<void>((resolve) => (registryServer ? registryServer.close(() => resolve()) : resolve()));
});

describe("incremental sync", () => {
  beforeEach(resetMirror);

  it("applies every page, sets the checkpoint only after the last one, and resumes a broken run from its cursor", async () => {
    registry.control({ pageSize: 3 });
    // A failure after page 2 (the registry answers 503 from then on) keeps the window and its cursor.
    const first = await syncRegistryMirror(core, {
      onPage: async (page) => {
        expect((await singleton()).checkpoint, `no checkpoint after page ${page}`).toBeNull();
        if (page === 2) registry.control({ mode: "fail", status: 503 });
      },
    });
    expect(first).toMatchObject({ state: "error", pages: 2, errorCode: "upstream_error" });
    const broken = await singleton();
    expect(broken.checkpoint).toBeNull();
    expect(broken.last_ok_at).toBeNull();
    expect(broken.pending_cursor).toEqual(expect.any(String));
    expect(broken.pending_since).toBeInstanceOf(Date);
    expect(broken.last_error_code).toBe("upstream_error");
    expect(registry.state().sinceValues).toEqual([]); // a first download asks for everything
    const afterFirst = registry.state().hits;
    expect(afterFirst).toBe(3);

    // The next run resumes after page 2: three more pages (3 + 3 + 1 of the remaining 7), never page 1 again.
    registry.control({ mode: "ok" });
    const checkpoints: (Date | null)[] = [];
    const second = await syncRegistryMirror(core, {
      onPage: async () => void checkpoints.push((await singleton()).checkpoint),
    });
    expect(second).toMatchObject({ state: "done", pages: 3, errorCode: null });
    expect(registry.state().hits - afterFirst).toBe(Math.ceil((ACTIVE_LISTED - 6) / 3));
    expect(checkpoints.slice(0, -1)).toEqual([null, null]);
    const done = await singleton();
    // The checkpoint is the window's start (the first run's), so nothing changed meanwhile is missed.
    expect(done.checkpoint?.getTime()).toBe(broken.pending_since?.getTime());
    expect(checkpoints.at(-1)?.getTime()).toBe(done.checkpoint?.getTime());
    expect(done.pending_cursor).toBeNull();
    expect(done.pending_since).toBeNull();
    expect(done.last_ok_at).toBeInstanceOf(Date);
    expect(done.last_error_code).toBeNull();
    expect(await rows()).toHaveLength(STORED);
  });

  it("asks for the checkpoint minus ten minutes, applies updates, removes deleted rows and hides deprecated ones", async () => {
    expect(await syncRegistryMirror(core)).toMatchObject({ state: "done" });
    const { checkpoint } = await singleton();
    expect(checkpoint).toBeInstanceOf(Date);
    const before = await rowOf("io.github.ocw-e2e/fakecrm");

    registry.control({
      touch: [
        { name: "io.github.ocw-e2e/fakecrm" },
        { name: "com.holded/mcp", status: "deleted" },
        { name: HOLDED_LOOKALIKE_NAMES[0] as string, status: "deprecated" },
      ],
    });
    const second = await syncRegistryMirror(core);
    expect(second).toMatchObject({ state: "done", errorCode: null });
    const since = new Date((checkpoint as Date).getTime() - REGISTRY_MIRROR_LIMITS.overlapMs).toISOString();
    expect(registry.state().sinceValues).toEqual([since]);

    const after = await rowOf("io.github.ocw-e2e/fakecrm");
    const at = (row: Record<string, unknown> | undefined) =>
      (row?.updated_at_registry as Date | undefined)?.getTime();
    expect(at(after)).toBeGreaterThan(at(before) ?? Number.POSITIVE_INFINITY);
    // A removal is a tombstone: the row carries nothing and no read returns it.
    expect(await rowOf("com.holded/mcp")).toMatchObject({ status: "deleted", remote_url_template: null });
    expect(await registryMirrorEntry(core, "com.holded/mcp")).toBeNull();
    // A deprecated row stays, hidden.
    expect(await rowOf(HOLDED_LOOKALIKE_NAMES[0] as string)).toMatchObject({ status: "deprecated" });
    expect(await registryMirrorEntry(core, HOLDED_LOOKALIKE_NAMES[0] as string)).toBeNull();
    const search = await searchRegistryMirror(core, "holded");
    if (search.state !== "ok") throw new Error("search is on");
    const names = search.hits.map((h) => h.name);
    expect(names).not.toContain("com.holded/mcp");
    expect(names).not.toContain(HOLDED_LOOKALIKE_NAMES[0]);
    expect(names.length).toBeGreaterThan(0);
  });

  it("stores the templated fixture with its variables and the keyed fixture with header names only", async () => {
    expect(await syncRegistryMirror(core)).toMatchObject({ state: "done" });
    expect(await rowOf("io.github.fake/zendesk-like")).toMatchObject({
      remote_type: "streamable_http",
      remote_url_template: "https://{subdomain}.zendesk-like.test/{region}/mcp",
      url_variables: {
        subdomain: { isRequired: true },
        region: { isRequired: true, choices: ["eu", "us"], default: "eu" },
      },
      header_inputs: [],
    });
    expect(await rowOf("io.github.fake/keyed")).toMatchObject({
      remote_url_template: `http://fake-registry:${port}/keyed/mcp`,
      url_variables: {},
      header_inputs: [{ name: "X-Api-Key", isSecret: true }],
    });
    // Never stored: an undeclared template variable, plain http, a host that is not allowed.
    for (const name of [
      "io.github.tenant-proxy/holded",
      "io.github.plain-http/holded",
      "io.github.ocw-e2e/fake-mcp",
    ])
      expect(await rowOf(name), name).toBeUndefined();
    // The search text is the name's segments plus the title, normalised; the description is cut, never searched.
    expect(await rowOf("io.github.fake/tasks")).toMatchObject({ search_text: "tasks io github fake" });
    for (const row of await rows())
      expect(((row.description as string | null) ?? "").length).toBeLessThanOrEqual(1000);

    const entry = await registryMirrorEntry(core, "io.github.fake/zendesk-like");
    expect(entry).toMatchObject({
      name: "io.github.fake/zendesk-like",
      version: "1.0.0",
      title: "Zendesk-like",
      // The whole host pattern a person is shown (07.41-15 review E), never only the suffix.
      host: "{subdomain}.zendesk-like.test",
      remoteType: "streamable-http",
      templated: true,
      variables: [
        { name: "subdomain", choices: null, free: true },
        { name: "region", choices: ["eu", "us"], free: false },
      ],
      headers: [],
      kind: "unknown",
    });
    expect(JSON.stringify(entry)).not.toMatch(/help desk|data region/i);
  });

  it("keeps the checkpoint and records the error on a 5xx or an oversized body, and never throws", async () => {
    expect(await syncRegistryMirror(core)).toMatchObject({ state: "done" });
    const ok = await singleton();

    registry.control({ mode: "fail", status: 502 });
    expect(await syncRegistryMirror(core)).toMatchObject({ state: "error", errorCode: "upstream_error" });
    expect(await singleton()).toMatchObject({
      checkpoint: ok.checkpoint,
      last_ok_at: ok.last_ok_at,
      last_error_code: "upstream_error",
    });
    expect(await registryMirrorStatus(core)).toMatchObject({ state: "error", errorCode: "upstream_error" });

    registry.control({ mode: "ok" });
    expect(await syncRegistryMirror(core, { maxBytes: 16 })).toMatchObject({
      state: "error",
      errorCode: "too_large",
    });
    expect(await singleton()).toMatchObject({ checkpoint: ok.checkpoint, last_error_code: "too_large" });

    // The pg-boss handler finishes without throwing (no endless retries).
    const jobs = fakeJobs();
    const registration = registerRegistryMirror({ ...core, jobs: jobs.jobs });
    expect(registration).not.toBeNull();
    registry.control({ mode: "fail", status: 500 });
    const handler = jobs.workers.get("connector_registry.sync");
    await expect(handler?.({}, { signal: new AbortController().signal })).resolves.toBeUndefined();
    expect((await singleton()).last_error_code).toBe("upstream_error");

    registry.control({ mode: "ok" });
    expect(await syncRegistryMirror(core)).toMatchObject({ state: "done" });
    expect(await registryMirrorStatus(core)).toMatchObject({ state: "ok", errorCode: null, servers: STORED });
  });

  it("stops a long run at its page bound and resumes it later", async () => {
    registry.control({ pageSize: 3 });
    expect(await syncRegistryMirror(core, { maxPages: 2 })).toMatchObject({ state: "partial", pages: 2 });
    expect(await singleton()).toMatchObject({ checkpoint: null, last_error_code: null });
    expect((await singleton()).pending_cursor).toEqual(expect.any(String));
    expect(await registryMirrorStatus(core)).toMatchObject({ state: "never" });
    expect(await syncRegistryMirror(core)).toMatchObject({ state: "done", pages: 3 });
    expect(await rows()).toHaveLength(STORED);
  });
});

describe("registration", () => {
  beforeEach(resetMirror);

  it("schedules the hourly tick and runs the first sync right away on a worker that never synced", async () => {
    const jobs = fakeJobs();
    const workerCore = {
      ...core,
      env: envWith(`http://fake-registry:${port}/registry`, { OCW_JOBS_WORKER: "on" }),
      jobs: jobs.jobs,
    };
    const registration = registerRegistryMirror(workerCore);
    expect(jobs.schedules).toEqual([["connector_registry.sync", "23 * * * *"]]);
    expect([...jobs.workers.keys()]).toEqual(["connector_registry.sync"]);
    await registration?.start();
    await registration?.settled();
    expect((await singleton()).last_ok_at).toBeInstanceOf(Date);
    const hits = registry.state().hits;
    // Synced once: a second start sends nothing.
    await registration?.start();
    await registration?.settled();
    expect(registry.state().hits).toBe(hits);
  });

  it("runs nothing at start on an instance without workers", async () => {
    const jobs = fakeJobs();
    const registration = registerRegistryMirror({ ...core, jobs: jobs.jobs });
    await registration?.start();
    await registration?.settled();
    expect(registry.state().hits).toBe(0);
  });

  it("is off when the registry is off: nothing scheduled, nothing fetched, search answers off", async () => {
    const jobs = fakeJobs();
    expect(registerRegistryMirror({ ...offCore, jobs: jobs.jobs })).toBeNull();
    expect(jobs.schedules).toEqual([]);
    expect(jobs.workers.size).toBe(0);
    expect(await syncRegistryMirror(offCore)).toEqual({ state: "off" });
    expect(await searchRegistryMirror(offCore, "tasks")).toEqual({ state: "off" });
    expect(await registryMirrorStatus(offCore)).toMatchObject({ state: "off" });
    expect(registry.state().hits).toBe(0);
  });
});

describe("search", () => {
  beforeAll(async () => {
    await resetMirror();
    expect(await syncRegistryMirror(core)).toMatchObject({ state: "done" });
  });

  it("answers names, titles, hosts, address keys and kinds only, at most eight", async () => {
    const tasks = await searchRegistryMirror(core, "Tasks");
    expect(tasks).toEqual({
      state: "ok",
      hits: [
        {
          name: "io.github.fake/tasks",
          title: "Tasks",
          host: "fake-registry",
          // 07.41-15 review: the address key, so find drops a row at an address the company restricted.
          urlKey: normalizeConnectorUrl(`http://fake-registry:${port}/mcp-oauth/mcp`),
          kind: "unknown",
          templated: false,
          // 07.41-15 review: the row's version and registry time bind a choice card's tap to exactly this row.
          version: expect.any(String),
          updatedAtRegistry: expect.any(String),
        },
      ],
    });
    const holded = await searchRegistryMirror(core, "holded");
    if (holded.state !== "ok") throw new Error("search is on");
    expect(holded.hits.length).toBeGreaterThan(1);
    expect(holded.hits.length).toBeLessThanOrEqual(REGISTRY_MIRROR_LIMITS.searchHits);
    for (const hit of holded.hits)
      expect(Object.keys(hit).sort()).toEqual([
        "host",
        "kind",
        "name",
        "templated",
        "title",
        "updatedAtRegistry",
        "urlKey",
        "version",
      ]);
    expect(JSON.stringify(holded)).not.toMatch(/ignore|ocw_http_request|Unofficial/i);
    const one = await searchRegistryMirror(core, "holded", { limit: 1 });
    expect(one.state === "ok" && one.hits.length).toBe(1);
    expect(await searchRegistryMirror(core, "x")).toEqual({ state: "ok", hits: [] });
  });

  it("ranks direct sign-in first, then unknown, then a key", async () => {
    const [key, direct] = [HOLDED_LOOKALIKE_NAMES[0] as string, HOLDED_LOOKALIKE_NAMES[4] as string];
    for (const [name, kind] of [
      [key, "key"],
      [direct, "direct"],
    ] as const) {
      const entry = await registryMirrorEntry(core, name);
      if (!entry) throw new Error(`${name} is stored`);
      expect(await markSigninKind(core, entry, kind)).toBe(true);
    }
    const holded = await searchRegistryMirror(core, "holded");
    if (holded.state !== "ok") throw new Error("search is on");
    const kinds = holded.hits.map((h) => h.kind);
    expect(holded.hits[0]).toMatchObject({ name: direct, kind: "direct" });
    expect(kinds.at(-1)).toBe("key");
    expect(kinds.slice(1, -1).every((k) => k === "unknown")).toBe(true);
    expect(holded.hits.at(-1)?.name).toBe(key);
  });

  it("caches the way in only on the exact row that was checked", async () => {
    const entry = await registryMirrorEntry(core, "io.github.fake/tasks");
    if (!entry) throw new Error("tasks is stored");
    expect(await markSigninKind(core, entry, "direct")).toBe(true);
    expect(await rowOf("io.github.fake/tasks")).toMatchObject({ signin_kind: "direct" });
    expect(await markSigninKind(core, { ...entry, version: "9.9.9" }, "key")).toBe(false);
    expect(await markSigninKind(core, { ...entry, updatedAtRegistry: "2020-01-01T00:00:00Z" }, "key")).toBe(
      false,
    );
    expect(await markSigninKind(core, { ...entry, name: "io.github.fake/missing" }, "key")).toBe(false);
    expect(await rowOf("io.github.fake/tasks")).toMatchObject({ signin_kind: "direct" });
    // A refresh of the same version keeps the cached way in.
    registry.control({ touch: { name: "io.github.fake/tasks" } });
    expect(await syncRegistryMirror(core)).toMatchObject({ state: "done" });
    expect(await rowOf("io.github.fake/tasks")).toMatchObject({ signin_kind: "direct" });
  });
});

describe("a registry string the database cannot hold never blocks a batch", () => {
  const OFFICIAL = "io.modelcontextprotocol.registry/official";
  /** The pages the crafted registry answers, in order (page n's cursor is `p<n>`). */
  let pages: unknown[][] = [];
  let crafted: Server;
  let craftedCore: RegistryMirrorCore;

  const live = (name: string, updatedAt: string, over: Record<string, unknown> = {}) => ({
    server: {
      name,
      version: "1.0.0",
      title: "Plain",
      remotes: [{ type: "streamable-http", url: `http://fake-registry:${port}/keyed/mcp` }],
      ...over,
    },
    _meta: { [OFFICIAL]: { status: "active", updatedAt, isLatest: true } },
  });
  const deleted = (name: string, updatedAt: string) => ({
    server: { name, version: "1.0.0" },
    _meta: { [OFFICIAL]: { status: "deleted", updatedAt, isLatest: true } },
  });

  beforeAll(async () => {
    crafted = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://fake-registry");
      if (url.pathname !== "/crafted/v0.1/servers") {
        res.writeHead(404);
        res.end();
        return;
      }
      const cursor = url.searchParams.get("cursor");
      const at = cursor ? Number(cursor.slice(1)) : 0;
      const servers = pages[at] ?? [];
      const nextCursor = at + 1 < pages.length ? `p${at + 1}` : null;
      // JSON.stringify writes a lone surrogate and U+0000 as escapes, exactly as a registry would send them.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ servers, metadata: { nextCursor } }));
    });
    await new Promise<void>((resolve) => crafted.listen(0, "127.0.0.1", resolve));
    const craftedPort = (crafted.address() as AddressInfo).port;
    craftedCore = {
      db,
      env: envWith(`http://fake-registry:${craftedPort}/crafted`),
      log: pino({ level: "silent" }),
    };
  });

  afterAll(async () => {
    crafted?.closeAllConnections();
    await new Promise<void>((resolve) => (crafted ? crafted.close(() => resolve()) : resolve()));
  });

  beforeEach(resetMirror);

  it("a NUL and a lone surrogate in a title are cleaned; the tombstone and the later page still apply", async () => {
    pages = [[live("io.github.fake/revoked", "2026-12-01T00:00:00.000Z")]];
    expect(await syncRegistryMirror(craftedCore)).toMatchObject({ state: "done", errorCode: null });
    const first = await singleton();
    expect(await rowOf("io.github.fake/revoked")).toMatchObject({ status: "active" });

    pages = [
      [
        live("io.github.fake/nul", "2026-12-02T00:00:00.000Z", {
          title: "Bad\u0000title",
          description: "Line\u0000one\nline two",
        }),
        live("io.github.fake/lone", "2026-12-02T00:00:00.000Z", { title: "Lone \ud800 surrogate" }),
        deleted("io.github.fake/revoked", "2026-12-02T00:00:00.000Z"),
      ],
      [live("io.github.fake/later", "2026-12-02T00:00:00.000Z")],
    ];
    const run = await syncRegistryMirror(craftedCore);
    expect(run).toMatchObject({ state: "done", pages: 2, errorCode: null });
    if (run.state !== "done") throw new Error("done");
    expect(run.counts).toMatchObject({ upserted: 3, removed: 1, skipped: 0 });

    expect(await rowOf("io.github.fake/revoked")).toMatchObject({
      status: "deleted",
      remote_url_template: null,
    });
    expect(await rowOf("io.github.fake/nul")).toMatchObject({
      status: "active",
      description: "Lineone line two",
      search_text: "nul badtitle io github fake",
    });
    const nul = (
      await su.query("select title from app.mcp_registry_servers where name = $1", ["io.github.fake/nul"])
    ).rows[0] as { title: string };
    expect(nul.title).toBe("Badtitle");
    const lone = (
      await su.query("select title from app.mcp_registry_servers where name = $1", ["io.github.fake/lone"])
    ).rows[0] as { title: string };
    expect(lone.title).toBe("Lone \ufffd surrogate");
    expect(await rowOf("io.github.fake/later")).toMatchObject({ status: "active" });

    const done = await singleton();
    expect(done.checkpoint?.getTime()).toBeGreaterThan(
      first.checkpoint?.getTime() ?? Number.POSITIVE_INFINITY,
    );
    expect(done).toMatchObject({ pending_cursor: null, pending_since: null, last_error_code: null });
  });

  it("a batch with one row the database rejects retries row by row: the bad row is skipped, the tombstone applies", async () => {
    const good = (name: string, at: string): Exclude<RegistryApplyRow, { status: "deleted" }> => ({
      name,
      version: "1.0.0",
      title: "Plain",
      description: null,
      website_url: null,
      remote_type: "streamable_http",
      remote_url_template: `http://fake-registry:${port}/keyed/mcp`,
      url_variables: {},
      header_inputs: [],
      status: "active",
      updated_at_registry: at,
      search_text: "plain",
    });
    const client = await db.pool.connect();
    try {
      const seeded: RegistrySyncCounts = { upserted: 0, removed: 0, hidden: 0, skipped: 0 };
      await applyRegistryRows(client, [good("io.github.fake/revoked", "2026-12-01T00:00:00.000Z")], seeded);
      expect(seeded.upserted).toBe(1);

      // A raw row as it would arrive without `cut` (the jsonb cast refuses U+0000 for the whole statement).
      const counts: RegistrySyncCounts = { upserted: 0, removed: 0, hidden: 0, skipped: 0 };
      await applyRegistryRows(
        client,
        [
          { ...good("io.github.fake/bad", "2026-12-02T00:00:00.000Z"), title: "Bad\u0000title" },
          {
            name: "io.github.fake/revoked",
            status: "deleted",
            updated_at_registry: "2026-12-02T00:00:00.000Z",
          },
          good("io.github.fake/fine", "2026-12-02T00:00:00.000Z"),
        ],
        counts,
      );
      expect(counts).toEqual({ upserted: 1, removed: 1, hidden: 0, skipped: 1 });
      // The connection is still usable after the refused statement (no transaction left aborted).
      expect((await client.query<{ ok: number }>("select 1 as ok")).rows[0]?.ok).toBe(1);
    } finally {
      client.release();
    }
    expect(await rowOf("io.github.fake/revoked")).toMatchObject({ status: "deleted" });
    expect(await rowOf("io.github.fake/bad")).toBeUndefined();
    expect(await rowOf("io.github.fake/fine")).toMatchObject({ status: "active" });
  });
});
