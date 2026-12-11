import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CONNECTOR_PROPOSAL_LIMITS, normalizeConnectorUrl, PROPOSAL_SENTENCES } from "@ocw/contracts";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeMcp } from "../../../../../infra/fake-model/fake-mcp.mjs";
import {
  createFakeMcpRegistry,
  type FakeMcpRegistryHandler,
} from "../../../../../infra/fake-model/fake-mcp-registry.mjs";
import { HttpError } from "../../lib/errors";
import type { TestClient } from "../../testing";
import {
  assertNoGlobalFetch,
  auditRows,
  type ConnectorsStack,
  fails,
  type Json,
  join,
  ok,
  startConnectorsStack,
} from "../../testing-connectors";
import { createConnectorProposal } from "./proposals";

/**
 * The D-27 / D-51 limits of connector proposals (07.26-29; AGS4-05). Proposals cannot pile up or duplicate: nothing the
 * organization already has (`already_available`), one pending proposal per URL (`already_proposed`), at most 5 pending
 * per member (`member_pending_cap`) and 50 per organization (`org_pending_cap`, under one advisory lock), and only safe
 * public addresses (`url_not_allowed`). Every refusal leaves no row, no job, no audit and no notice; an accepted
 * proposal is scheduled to expire at its `expires_at`. Real PostgreSQL + Redis; the open fake MCP server and the fake
 * MCP registry run in-process behind the `fake-mcp` test host.
 */

let s: ConnectorsStack;
let open: Server;
let openBase: string;
let registry: FakeMcpRegistryHandler;
let registryServer: Server;
/** Sam is the stack's admin (Víctor); Leo is org B's admin (Eve). */
let sam: TestClient;
let leo: TestClient;
let ana: TestClient;
let anaId: string;
let mia: TestClient;
let miaId: string;
let bea: TestClient;
let beaId: string;

const propose = (as: TestClient, body: Json) => as.request("POST", "/api/v1/connector-proposals", body);
const redis = () => s.stack.built.core.bus.pub;
const openUrl = (path: string) => `${openBase}${path}`;

const rowsOf = async (userId: string) =>
  (
    await s.su.query(
      "select id, url_key, status, expires_at from app.connector_proposals where proposer_user_id = $1 order by created_at",
      [userId],
    )
  ).rows as Json[];
const pendingWithKey = async (url: string) =>
  (
    await s.su.query(
      "select id, proposer_user_id from app.connector_proposals where url_key = $1 and status = 'pending'",
      [normalizeConnectorUrl(url)],
    )
  ).rows as Json[];
const expireJobs = async () =>
  (
    await s.su.query(
      "select data, singleton_key, start_after from pgboss.job where name = 'connector_proposal.expire' order by created_on",
    )
  ).rows as Json[];
const discoverJobs = async () =>
  (await s.su.query("select data from pgboss.job where name = 'connector_proposal.discover'")).rows as Json[];
const proposedAudits = async () => auditRows(s, s.orgA, ["connector.proposed"]);
const noticeCount = async () =>
  Number(
    (await s.su.query("select count(*)::int as n from app.notices where kind = 'connector.proposed'")).rows[0]
      ?.n,
  );

/** Everything a refused proposal must not have left behind (compared before and after). */
async function footprint() {
  return {
    rows: Number((await s.su.query("select count(*)::int as n from app.connector_proposals")).rows[0]?.n),
    requests: Number(
      (await s.su.query("select count(*)::int as n from app.approval_requests where kind = 'connector.add'"))
        .rows[0]?.n,
    ),
    discover: (await discoverJobs()).length,
    expire: (await expireJobs()).length,
    audits: (await proposedAudits()).length,
    notices: await noticeCount(),
  };
}

/**
 * Test reset: every pending proposal of the organization (and its open `connector.add` request, and any request row a
 * test inserted) is closed, so each case starts from an empty queue.
 */
async function clearPending(): Promise<void> {
  await s.su.query(
    "update app.connector_proposals set status = 'withdrawn', decided_at = now() where status = 'pending'",
  );
  await s.su.query(
    "update app.approval_requests set status = 'failed', result_code = 'proposal_withdrawn' where kind = 'connector.add' and status = 'pending'",
  );
}

/** Forgets the per-person rate-limit buckets of the proposal routes (a file's many calls are not one minute's). */
async function resetLimits(): Promise<void> {
  const keys = await redis().keys("ocw:rl:*proposal-*");
  if (keys.length > 0) await redis().del(keys);
}

beforeAll(async () => {
  registry = createFakeMcpRegistry();
  registryServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake-mcp");
    if (!registry(req, res, url)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => registryServer.listen(0, "127.0.0.1", resolve));
  const registryPort = (registryServer.address() as AddressInfo).port;
  try {
    s = await startConnectorsStack({
      env: { OCW_MCP_REGISTRY_URL: `http://fake-mcp:${registryPort}/registry` },
    });
  } catch (err) {
    registryServer.close();
    throw err;
  }
  const handle = createFakeMcp();
  open = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake-mcp");
    // Any path under the fake answers as `/mcp`, so each test proposes its own URL.
    const mcp = new URL("/mcp", "http://fake-mcp");
    mcp.search = url.search;
    if (!handle(req, res, mcp)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => open.listen(0, "127.0.0.1", resolve));
  openBase = `http://fake-mcp:${(open.address() as AddressInfo).port}`;
  sam = s.victor;
  leo = s.eve;
  [ana, anaId] = await join(s, "ana@example.test", "Ana García");
  [mia, miaId] = await join(s, "mia@example.test", "Mia Ortiz");
  [bea, beaId] = await join(s, "bea@example.test", "Bea Núñez");
}, 240_000);

afterAll(async () => {
  open?.closeAllConnections();
  await new Promise<void>((resolve) => (open ? open.close(() => resolve()) : resolve()));
  try {
    await s?.stop();
  } finally {
    registryServer?.closeAllConnections();
    await new Promise<void>((resolve) =>
      registryServer ? registryServer.close(() => resolve()) : resolve(),
    );
  }
});

beforeEach(async () => {
  await resetLimits();
});

afterEach(() => {
  assertNoGlobalFetch(s);
});

describe("nothing the organization already has", () => {
  it("a URL equal to a catalog server's after normalisation is already_available with its id and name; nothing is stored", async () => {
    await clearPending();
    const server = await ok(
      sam.request("POST", "/api/v1/mcp-servers", {
        name: "Open tools",
        transport: "streamable-http",
        url: openUrl("/mcp"),
        authMode: "per_member_secret",
        memberHeaderName: "Authorization",
      }),
    );
    const before = await footprint();
    // A trailing slash and an upper-case host are the same server.
    const typed = `${openBase.replace("fake-mcp", "FAKE-MCP")}/mcp/`;
    const res = await fails(propose(ana, { url: typed, note: "We need it." }), 409, "already_available");
    expect(res.error.message).toBe(PROPOSAL_SENTENCES.already_available);
    expect(res.error.details).toEqual({ serverId: server.id, name: "Open tools" });
    expect(await footprint()).toEqual(before);
    expect(await rowsOf(anaId)).toEqual([]);
  });
});

describe("one pending proposal per URL", () => {
  it("a second proposer of the same pending URL is already_proposed; once it is decided, the URL can be proposed again", async () => {
    await clearPending();
    const url = openUrl("/mcp-a");
    const first = await ok(propose(ana, { url }));
    const before = await footprint();
    const res = await fails(propose(mia, { url: `${url}/` }), 409, "already_proposed");
    expect(res.error.message).toBe(PROPOSAL_SENTENCES.already_proposed);
    expect(await footprint()).toEqual(before);
    expect(await pendingWithKey(url)).toEqual([{ id: first.id, proposer_user_id: anaId }]);
    expect(await rowsOf(miaId)).toEqual([]);

    // The unique index covers pending proposals only.
    await s.su.query(
      "update app.connector_proposals set status = 'rejected', decided_at = now() where id = $1",
      [first.id],
    );
    const again = await ok(propose(mia, { url }));
    expect(again.status).toBe("pending");
    expect(await pendingWithKey(url)).toEqual([{ id: again.id, proposer_user_id: miaId }]);
  });
});

describe("at most 5 pending per member", () => {
  it("Ana's 6th pending proposal is member_pending_cap; withdrawing one makes room", async () => {
    await clearPending();
    const ids: string[] = [];
    for (let i = 0; i < CONNECTOR_PROPOSAL_LIMITS.perMember; i++) {
      ids.push((await ok(propose(ana, { url: openUrl(`/cap-${i}`) }))).id as string);
    }
    const before = await footprint();
    const res = await fails(propose(ana, { url: openUrl("/cap-6") }), 409, "member_pending_cap");
    expect(res.error.message).toBe(PROPOSAL_SENTENCES.member_pending_cap);
    expect(await footprint()).toEqual(before);
    // Another member is not held by Ana's cap.
    await ok(propose(mia, { url: openUrl("/cap-mia") }));

    await s.su.query(
      "update app.connector_proposals set status = 'withdrawn', decided_at = now() where id = $1",
      [ids[0]],
    );
    expect((await ok(propose(ana, { url: openUrl("/cap-6") }))).status).toBe("pending");
  });
});

describe("at most 50 pending per organization", () => {
  /** `n` copies of a real `connector.add` request in `org` for `userId` (expiring in a day unless told otherwise). */
  async function insertRequests(org: string, userId: string, n: number, expiresIn = "1 day"): Promise<void> {
    await s.su.query(
      `insert into app.approval_requests
         (organization_id, kind, mode, resource_type, resource_id, action_hash, requested_for_user_id, expires_at)
       select $1, 'connector.add', 'server_apply', 'connector_proposal', gen_random_uuid(), repeat('a', 64), $2,
              now() + $4::interval
         from generate_series(1, $3)`,
      [org, userId, n, expiresIn],
    );
  }
  const pendingCount = async (org: string) =>
    Number(
      (
        await s.su.query(
          "select count(*)::int as n from app.approval_requests where organization_id = $1 and kind = 'connector.add' and status = 'pending' and expires_at > now()",
          [org],
        )
      ).rows[0]?.n,
    );

  it("with 50 pending unexpired requests Bea is refused org_pending_cap; expired ones and Leo's organization's do not count", async () => {
    await clearPending();
    // 4 real proposals, 46 more requests, 10 expired ones (not counted) and 60 in Leo's organization (not counted).
    for (const [who, path] of [
      [ana, "/org-1"],
      [ana, "/org-2"],
      [mia, "/org-3"],
      [mia, "/org-4"],
    ] as const) {
      await ok(propose(who, { url: openUrl(path) }));
    }
    await insertRequests(s.orgA, anaId, 46);
    await insertRequests(s.orgA, anaId, 10, "-1 minute");
    await insertRequests(s.orgB, s.eveId, 60);
    expect(await pendingCount(s.orgA)).toBe(CONNECTOR_PROPOSAL_LIMITS.perOrg);

    const before = await footprint();
    const res = await fails(propose(bea, { url: openUrl("/org-bea") }), 409, "org_pending_cap");
    expect(res.error.message).toBe(PROPOSAL_SENTENCES.org_pending_cap);
    expect(await footprint()).toEqual(before);
    expect(await rowsOf(beaId)).toEqual([]);
    // Leo's organization is not held by Acme's queue (and its own 60 fake rows are its own business).
    expect(await pendingCount(s.orgB)).toBe(60);
    void leo;
  });

  it("two concurrent proposals at 49 leave exactly 50 (the advisory lock)", async () => {
    // One fake request fewer: 49 pending.
    await s.su.query(
      `update app.approval_requests set status = 'failed', result_code = 'proposal_withdrawn'
        where id = (select id from app.approval_requests
                     where organization_id = $1 and kind = 'connector.add' and status = 'pending'
                       and resource_id not in (select id from app.connector_proposals)
                       and expires_at > now()
                     limit 1)`,
      [s.orgA],
    );
    expect(await pendingCount(s.orgA)).toBe(CONNECTOR_PROPOSAL_LIMITS.perOrg - 1);
    // Force the overlap: hold Sam's `user:` stream (every proposal locks it after reading the caps), so both requests
    // are in flight at once. Without the advisory lock both would read 49 before either inserts.
    const holder = new pg.Client({ connectionString: s.stack.db.superuserUrl });
    await holder.connect();
    let results: Awaited<ReturnType<typeof propose>>[];
    try {
      await holder.query("begin");
      await holder.query("select 1 from app.streams where id = $1 for update", [`user:${s.victorId}`]);
      const racing = Promise.all([
        propose(bea, { url: openUrl("/race-bea") }),
        propose(mia, { url: openUrl("/race-mia") }),
      ]);
      // Both requests are waiting on a lock (the stream, or the organization's advisory lock) before it is released.
      const deadline = Date.now() + 10_000;
      for (;;) {
        const waiting = Number(
          (
            await holder.query(
              "select count(*)::int as n from pg_locks l join pg_stat_activity a on a.pid = l.pid where not l.granted and a.datname = current_database()",
            )
          ).rows[0]?.n,
        );
        if (waiting >= 2) break;
        if (Date.now() > deadline) throw new Error("the two proposals never waited together");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await holder.query("commit");
      results = await racing;
    } finally {
      await holder.end();
    }
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((results.find((r) => r.status === 409)?.body?.error as Json | undefined)?.code).toBe(
      "org_pending_cap",
    );
    expect(await pendingCount(s.orgA)).toBe(CONNECTOR_PROPOSAL_LIMITS.perOrg);
    await clearPending();
  });
});

describe("only safe public addresses (D-51, regression lock of plan 15)", () => {
  it("http, private, link-local and local addresses are url_not_allowed; nothing is stored or enqueued", async () => {
    await clearPending();
    const before = await footprint();
    for (const url of ["http://10.0.0.5/mcp", "https://localhost/mcp", "https://169.254.169.254/"]) {
      const res = await fails(propose(ana, { url }), 400, "url_not_allowed");
      expect(res.error.message).toBe(PROPOSAL_SENTENCES.url_not_allowed);
    }
    // An address with a password fails the shared contract at the route's boundary (the web form checks it the same
    // way and shows the url_not_allowed sentence) …
    await fails(propose(ana, { url: "https://user:pw@example.com/mcp" }), 400, "validation_error");
    expect(await footprint()).toEqual(before);
    // … and the service itself (the offer card's path) refuses it as url_not_allowed.
    const core = s.stack.built.core;
    const err = await core.db
      .withTenant({ organizationId: s.orgA, userId: anaId }, (tx) =>
        createConnectorProposal(core, tx, {
          proposerUserId: anaId,
          url: "https://user:pw@example.com/mcp",
          source: "url",
        }),
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).code).toBe("url_not_allowed");
    expect(await footprint()).toEqual(before);
  });
});

describe("expiry is scheduled", () => {
  it("a created proposal has one connector_proposal.expire job at its expires_at, carrying no data", async () => {
    await clearPending();
    const p = await ok(propose(ana, { url: openUrl("/expiry") }));
    const row = (await rowsOf(anaId)).find((r) => r.id === p.id);
    const jobs = (await expireJobs()).filter((j) => j.singleton_key === p.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toEqual({});
    expect(new Date(jobs[0]?.start_after).getTime()).toBe(new Date(row?.expires_at).getTime());
  });
});

describe("the trust labels are the server's (orchestrator review of plan 15)", () => {
  const holded = "https://mcp.holded.com/mcp";
  const lookalike = { name: "io.github.holded-tools/holded-mcp", url: "https://holded-tools.example/mcp" };

  it("a directory label must name a curated MCP entry whose URL is the proposed one", async () => {
    await clearPending();
    const before = await footprint();
    for (const body of [
      // Holded's label on an arbitrary address.
      { url: openUrl("/evil-dir"), source: "directory", directoryId: "holded-mcp" },
      // An entry that does not exist.
      { url: holded, source: "directory", directoryId: "nope-mcp" },
      // A REST entry is not an MCP server, even on its own address.
      { url: "https://api.holded.com/api", source: "directory", directoryId: "holded-api" },
    ]) {
      const res = await fails(propose(ana, body), 400, "source_mismatch");
      expect(res.error.message).toBe(PROPOSAL_SENTENCES.source_mismatch);
    }
    expect(await footprint()).toEqual(before);

    // The honest card: Holded's own address (a trailing slash is the same URL).
    const p = await ok(propose(ana, { url: `${holded}/`, source: "directory", directoryId: "holded-mcp" }));
    expect(p).toMatchObject({ source: "directory", directoryId: "holded-mcp", registryName: null });
  });

  it("a registry label must name a registry record whose remote is the proposed URL; the record's version is kept", async () => {
    await clearPending();
    registry.control({ reset: true });
    const before = await footprint();
    for (const body of [
      // Holded's official record name on an arbitrary address.
      { url: "https://evil.example/mcp", source: "registry", registryName: "com.holded/mcp" },
      // A real record's name on another record's (real) address.
      { url: holded, source: "registry", registryName: lookalike.name },
      // A record that does not exist.
      { url: lookalike.url, source: "registry", registryName: "io.github.nobody/none" },
    ]) {
      const res = await fails(propose(ana, body), 400, "source_mismatch");
      expect(res.error.message).toBe(PROPOSAL_SENTENCES.source_mismatch);
    }
    expect(await footprint()).toEqual(before);

    // The honest card: the record's own remote. The version shown to the admin is the registry's, not the body's.
    const hits = registry.state().hits;
    const p = await ok(
      propose(ana, {
        url: lookalike.url,
        source: "registry",
        registryName: lookalike.name,
        registryVersion: "9.9.9",
      }),
    );
    expect(p).toMatchObject({
      source: "registry",
      registryName: lookalike.name,
      registryVersion: "1.0.0",
      directoryId: null,
    });
    // The record was read through the client's cache (the second spoof above asked for the same name).
    expect(registry.state().hits).toBe(hits);
  });

  it("a registry that cannot answer verifies nothing: the label is refused", async () => {
    await clearPending();
    registry.control({ reset: true, mode: "fail" });
    try {
      const before = await footprint();
      await fails(
        propose(ana, {
          url: "https://mcp.fakecrm.example/mcp",
          source: "registry",
          registryName: "io.github.ocw-e2e/fakecrm",
        }),
        400,
        "source_mismatch",
      );
      expect(await footprint()).toEqual(before);
    } finally {
      registry.control({ reset: true });
    }
  });

  it("a URL proposal carries no label at all (the contract), and is not looked up", async () => {
    await clearPending();
    registry.control({ reset: true });
    await fails(
      propose(ana, { url: holded, source: "url", directoryId: "holded-mcp" }),
      400,
      "validation_error",
    );
    const p = await ok(propose(ana, { url: holded }));
    expect(p).toMatchObject({ source: "url", registryName: null, registryVersion: null, directoryId: null });
    expect(registry.state().hits).toBe(0);
  });
});
