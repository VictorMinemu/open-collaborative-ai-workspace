import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CONNECTOR_PROPOSAL_LIMITS, normalizeConnectorUrl } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeMcp } from "../../../../../infra/fake-model/fake-mcp.mjs";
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

/**
 * The connector proposals tracer (07.26-15; D-27, D-28, D-47, D-51, D-58; AGS4-05, AGS4-07). A member (Ana) proposes an
 * MCP server by URL; the API discovers how it signs in through egress without any private-host exception; the admins
 * (Sam, holder of `mcp.manage`) get a `connector.add` request in their approvals inbox and a notice; Sam tests the
 * pinned URL with his settings (headers held for that request only), then approves with the fresh test id, which
 * creates the MCP server with exactly Ana's URL and tells her. Mia (a member) and Leo (another organization) see none
 * of it. Real PostgreSQL + Redis; the open fake MCP server and the OAuth fake run in-process behind the `fake-mcp`
 * test host.
 */

let s: ConnectorsStack;
let open: Server;
let openBase: string;
let ana: TestClient;
let anaId: string;
let mia: TestClient;
let miaId: string;
/** Sam is the stack's admin (Víctor); Leo is org B's admin (Eve). */
let sam: TestClient;
let samId: string;
let leo: TestClient;

const OPEN_TOOLS = ["echo", "write_note"];

const propose = (as: TestClient, body: Json) => as.request("POST", "/api/v1/connector-proposals", body);
const proposalRow = async (id: string) =>
  (await s.su.query("select * from app.connector_proposals where id = $1", [id])).rows[0] as Json | undefined;
const requestRow = async (id: string) =>
  (await s.su.query("select * from app.approval_requests where id = $1", [id])).rows[0] as Json | undefined;
const noticesOf = async (userId: string, kind: string) =>
  (
    await s.su.query("select * from app.notices where user_id = $1 and kind = $2 order by created_at", [
      userId,
      kind,
    ])
  ).rows as Json[];
const userEvents = async (userId: string, type: string) =>
  (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = $2 order by seq",
      [`user:${userId}`, type],
    )
  ).rows.map((r) => r.payload as Json);
const serversWithUrl = async (url: string) =>
  (await s.su.query("select id, url from app.mcp_servers where url = $1", [url])).rows as Json[];
const drainDiscovery = () => s.stack.built.core.jobs.drain("connector_proposal.discover");
const redis = () => s.stack.built.core.bus.pub;

/** Forgets the per-person rate-limit buckets of the proposal routes (a file's many calls are not one minute's). */
async function resetLimits(): Promise<void> {
  const keys = await redis().keys("ocw:rl:*proposal-*");
  if (keys.length > 0) await redis().del(keys);
}

/**
 * Test reset between groups: every pending proposal is closed (and its open request), so Ana's earlier cases never hold
 * her under the 5-pending cap (D-27, plan 29). Runs in each group's `beforeAll`, never between the steps of one group.
 */
async function clearPending(): Promise<void> {
  await s.su.query(
    "update app.connector_proposals set status = 'withdrawn', decided_at = now() where status = 'pending'",
  );
  await s.su.query(
    "update app.approval_requests set status = 'failed', result_code = 'proposal_withdrawn' where kind = 'connector.add' and status = 'pending'",
  );
}

/** A fresh proposal path on the open fake (one pending proposal per URL). */
const openUrl = (path = "/mcp") => `${openBase}${path}`;

/** Ana proposes `url`; the discovery job runs. */
async function anaProposes(url: string, note = "We send invoices from Holded."): Promise<Json> {
  const p = await ok(propose(ana, { url, note }));
  await drainDiscovery();
  return p;
}

const testBody = (extra: Json = {}) => ({
  transport: "streamable-http",
  authMode: "org_secret",
  settings: {},
  ...extra,
});
const runTest = (as: TestClient, id: string, body: Json = testBody()) =>
  as.request("POST", `/api/v1/connector-proposals/${id}/test`, body);
const approve = (as: TestClient, id: string, body: Json) =>
  as.request("POST", `/api/v1/connector-proposals/${id}/approve`, body);

beforeAll(async () => {
  s = await startConnectorsStack();
  const handle = createFakeMcp();
  open = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake-mcp");
    // Any path under the fake answers as `/mcp`, so each test proposes its own URL.
    const mcp = new URL(url.pathname.startsWith("/sse") ? url.href : "/mcp", "http://fake-mcp");
    mcp.search = url.search;
    if (!handle(req, res, mcp)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => open.listen(0, "127.0.0.1", resolve));
  openBase = `http://fake-mcp:${(open.address() as AddressInfo).port}`;
  sam = s.victor;
  samId = s.victorId;
  leo = s.eve;
  [ana, anaId] = await join(s, "ana@example.test", "Ana García");
  [mia, miaId] = await join(s, "mia@example.test", "Mia Ortiz");
}, 240_000);

afterAll(async () => {
  open?.closeAllConnections();
  await new Promise<void>((resolve) => (open ? open.close(() => resolve()) : resolve()));
  await s?.stop();
});

beforeEach(async () => {
  await resetLimits();
});

afterEach(() => {
  assertNoGlobalFetch(s);
});

describe("Ana proposes, Sam tests and approves (tracer)", () => {
  let proposal: Json;
  const url = () => openUrl("/holded/mcp");

  it("propose: a pending proposal with the normalised URL key, audited and announced to Ana", async () => {
    proposal = await ok(propose(ana, { url: url(), note: "We send invoices from Holded." }));
    expect(proposal).toMatchObject({
      status: "pending",
      url: url(),
      host: "fake-mcp",
      note: "We send invoices from Holded.",
      source: "url",
      authHint: null,
      serverId: null,
    });
    const row = await proposalRow(proposal.id);
    expect(row?.url_key).toBe(normalizeConnectorUrl(url()));
    expect(row?.proposer_user_id).toBe(anaId);
    const days = (new Date(row?.expires_at).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(CONNECTOR_PROPOSAL_LIMITS.days - 0.01);
    expect(days).toBeLessThan(CONNECTOR_PROPOSAL_LIMITS.days + 0.01);
    const audits = (await auditRows(s, s.orgA, ["connector.proposed"])).filter(
      (a) => a.resource_id === proposal.id,
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toEqual({ proposalId: proposal.id });
    expect(audits[0]?.user_id).toBe(anaId);
    expect(await userEvents(anaId, "connector_proposal.updated")).toContainEqual({ proposalId: proposal.id });
    // The request is in the approvals table, made for Ana, by no agent.
    const req = await requestRow(row?.approval_request_id);
    expect(req).toMatchObject({ kind: "connector.add", status: "pending", requested_by_agent_id: null });
    expect(req?.requested_for_user_id).toBe(anaId);
    expect(req?.resource_id).toBe(proposal.id);
  });

  it("discovery: an open server is `none` with its tool count", async () => {
    await drainDiscovery();
    expect((await proposalRow(proposal.id))?.auth_hint).toEqual({ kind: "none", tools: OPEN_TOOLS.length });
    const mine = await ok(ana.request("GET", `/api/v1/connector-proposals/${proposal.id}`));
    expect(mine.authHint).toEqual({ kind: "none", tools: 2 });
    expect(mine.proposer).toBeUndefined();
  });

  it("admins are asked: one open `connector.add` inbox item and one notice for Sam, none for Ana or Mia", async () => {
    const inbox = await ok(sam.request("GET", "/api/v1/approvals-inbox"));
    const items = (inbox.items as Json[]).filter((i) => i.approval?.kind === "connector.add");
    expect(items).toHaveLength(1);
    expect(items[0]?.decision).toBe("open");
    expect(items[0]?.approval.headline.title).toBe("Add fake-mcp?");
    expect(items[0]?.approval.headline.context).toBe("Proposed by Ana García");
    const notices = await noticesOf(samId, "connector.proposed");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      title: "Ana García proposed a connector: fake-mcp",
      body: "We send invoices from Holded.",
      link_kind: "connector_proposal",
      link_ref_id: proposal.id,
    });
    expect(await noticesOf(anaId, "connector.proposed")).toEqual([]);
    expect(await noticesOf(miaId, "connector.proposed")).toEqual([]);
    const detail = await ok(sam.request("GET", `/api/v1/approvals/${items[0]?.approval.id}`));
    expect(detail.view.type).toBe("fields");
    expect(detail.view.title).toBe("Add fake-mcp?");
    const fields = Object.fromEntries((detail.view.fields as Json[]).map((f) => [f.label, f.value]));
    expect(fields).toMatchObject({
      Address: url(),
      "Proposed by": "Ana García",
      Why: "We send invoices from Holded.",
      "What OCW saw": "Answers without sign-in and lists 2 tools.",
    });
  });

  let testId: string;

  it("test: Sam's test answers the tools and a test id valid 15 minutes, bound in Redis", async () => {
    const res = await ok(runTest(sam, proposal.id));
    expect(res.result).toMatchObject({ kind: "tools", ok: true, toolCount: 2 });
    expect((res.result.tools as Json[]).map((t) => t.name).sort()).toEqual(OPEN_TOOLS);
    expect(res.testId).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const minutes = (new Date(res.expiresAt).getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(14.5);
    expect(minutes).toBeLessThanOrEqual(15);
    testId = res.testId;
    const key = `connector-test:${testId}`;
    const record = JSON.parse((await redis().get(key)) ?? "null") as Json;
    expect(Object.keys(record).sort()).toEqual(
      ["adminId", "authMode", "proposalId", "toolsHash", "transport", "urlKey"].sort(),
    );
    expect(record).toMatchObject({
      proposalId: proposal.id,
      urlKey: normalizeConnectorUrl(url()),
      authMode: "org_secret",
      transport: "streamable-http",
      adminId: samId,
    });
    const ttl = await redis().ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(900);
  });

  it("approve pins the URL: a body URL is refused, the server gets Ana's URL, Ana is told", async () => {
    const evil = "https://evil.example/mcp";
    const body = {
      testId,
      name: "Holded",
      transport: "streamable-http",
      authMode: "org_secret",
      settings: {},
    };
    await fails(approve(sam, proposal.id, { ...body, url: evil }), 400);
    expect(await serversWithUrl(evil)).toEqual([]);
    expect(await serversWithUrl(url())).toEqual([]);

    const server = await ok(approve(sam, proposal.id, body));
    expect(server).toMatchObject({ name: "Holded", url: url(), authMode: "org_secret" });
    expect(await serversWithUrl(url())).toEqual([{ id: server.id, url: url() }]);
    expect(await serversWithUrl(evil)).toEqual([]);

    const row = await proposalRow(proposal.id);
    expect(row).toMatchObject({ status: "approved", server_id: server.id, decided_by: samId });
    expect(row?.decided_at).not.toBeNull();
    expect((await requestRow(row?.approval_request_id))?.status).toBe("applied");
    const audits = (await auditRows(s, s.orgA, ["connector.approved"])).filter(
      (a) => a.resource_id === proposal.id,
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toEqual({ proposalId: proposal.id, serverId: server.id });
    const notices = await noticesOf(anaId, "connector.approved");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      title: "fake-mcp was added. You can connect it now.",
      link_kind: "connector",
      link_ref_id: server.id,
    });
    expect(await redis().get(`connector-test:${testId}`)).toBeNull();
    // Decided once: approving again is refused and nothing more is created.
    await fails(approve(sam, proposal.id, body), 409, "already_decided");
    expect(await serversWithUrl(url())).toHaveLength(1);
  });
});

describe("discovery hints", () => {
  beforeAll(clearPending);

  it("an OAuth-protected server is `oauth` with its authorization server's host", async () => {
    const p = await anaProposes(`${s.fakeBase}/mcp-oauth/mcp`);
    expect((await proposalRow(p.id))?.auth_hint).toEqual({ kind: "oauth", host: "fake-mcp" });
  });

  it("a row whose URL is a private address records unreachable and opens no connection", async () => {
    const p = await ok(propose(ana, { url: openUrl("/private/mcp") }));
    await s.su.query("update app.connector_proposals set url = 'https://10.0.0.5/mcp' where id = $1", [p.id]);
    await drainDiscovery();
    expect((await proposalRow(p.id))?.auth_hint).toEqual({ kind: "unreachable" });
  });

  it("a member cannot propose a private or local address", async () => {
    for (const url of ["https://10.0.0.5/mcp", "http://mcp/mcp", "https://169.254.169.254/"]) {
      await fails(propose(ana, { url }), 400, "url_not_allowed");
    }
  });
});

describe("no approval without a fresh test", () => {
  beforeAll(clearPending);

  it("the generic decision fails test_required and creates nothing; an unknown test id is stale", async () => {
    const url = openUrl("/no-test/mcp");
    const p = await anaProposes(url);
    const row = await proposalRow(p.id);
    const detail = await ok(sam.request("GET", `/api/v1/approvals/${row?.approval_request_id}`));
    const decided = await ok(
      sam.request("POST", `/api/v1/approvals/${row?.approval_request_id}/decision`, {
        outcome: "approved",
        actionHash: detail.actionHash,
      }),
    );
    expect(decided).toMatchObject({ status: "failed", resultCode: "test_required" });
    expect(await serversWithUrl(url)).toEqual([]);
    expect((await proposalRow(p.id))?.status).toBe("pending");

    const q = await anaProposes(openUrl("/stale/mcp"));
    await fails(
      approve(sam, q.id, {
        testId: "z".repeat(43),
        name: "Stale",
        transport: "streamable-http",
        authMode: "org_secret",
        settings: {},
      }),
      409,
      "test_stale",
    );
    expect(await serversWithUrl(openUrl("/stale/mcp"))).toEqual([]);
  });

  it("a test of other settings does not approve these ones", async () => {
    const p = await anaProposes(openUrl("/other-settings/mcp"));
    const t = await ok(runTest(sam, p.id));
    await fails(
      approve(sam, p.id, {
        testId: t.testId,
        name: "Other",
        transport: "sse",
        authMode: "org_secret",
        settings: {},
      }),
      409,
      "test_stale",
    );
    expect(await serversWithUrl(openUrl("/other-settings/mcp"))).toEqual([]);
    expect((await proposalRow(p.id))?.status).toBe("pending");
  });
});

describe("isolation", () => {
  beforeAll(clearPending);

  it("Mia reads 404 and is refused the test and the approval; Leo sees nothing", async () => {
    const p = await anaProposes(openUrl(`/isolation-${randomUUID().slice(0, 8)}/mcp`));
    await fails(mia.request("GET", `/api/v1/connector-proposals/${p.id}`), 404, "proposal_not_found");
    await fails(runTest(mia, p.id), 403);
    await fails(
      approve(mia, p.id, {
        testId: "z".repeat(43),
        name: "Mine",
        transport: "streamable-http",
        authMode: "org_secret",
        settings: {},
      }),
      403,
    );
    await fails(leo.request("GET", `/api/v1/connector-proposals/${p.id}`), 404);
    const inbox = await ok(leo.request("GET", "/api/v1/approvals-inbox"));
    expect((inbox.items as Json[]).filter((i) => i.approval?.kind === "connector.add")).toEqual([]);
    await fails(runTest(leo, p.id), 404);
  });
});

/** Runs `sql` as the app role (`ocw_app`, no RLS bypass) in a rolled-back transaction with this tenant and user. */
async function asApp<T extends Json>(
  org: string,
  userId: string | null,
  sql: string,
  params: unknown[] = [],
) {
  await s.appRole.query("begin");
  try {
    await s.appRole.query("select set_config('app.organization_id', $1, true)", [org]);
    await s.appRole.query("select set_config('app.user_id', $1, true)", [userId ?? ""]);
    return (await s.appRole.query(sql, params)).rows as T[];
  } finally {
    await s.appRole.query("rollback");
  }
}

describe("the admin lens is resolver-gated", () => {
  beforeAll(clearPending);

  it("Sam reads the admin view only while the resolver allows him mcp.manage", async () => {
    const p = await anaProposes(openUrl("/lens/mcp"), "For the finance team.");
    const view = await ok(sam.request("GET", `/api/v1/connector-proposals/${p.id}`));
    expect(view).toMatchObject({
      id: p.id,
      proposer: { id: anaId, name: "Ana García" },
      note: "For the finance team.",
      authHint: { kind: "none", tools: 2 },
      decidedBy: null,
    });
    expect(view.approvalRequestId).toBe((await proposalRow(p.id))?.approval_request_id);

    const rule = await ok(
      sam.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: samId,
        permission: "mcp.manage",
        effect: "deny",
      }),
    );
    try {
      // The next request decides again: the proposer lens hides Ana's row from Sam, and the admin routes refuse him.
      await fails(sam.request("GET", `/api/v1/connector-proposals/${p.id}`), 404, "proposal_not_found");
      await fails(runTest(sam, p.id), 403);
      await fails(
        approve(sam, p.id, {
          testId: "z".repeat(43),
          name: "Lens",
          transport: "streamable-http",
          authMode: "org_secret",
          settings: {},
        }),
        403,
      );
    } finally {
      await ok(sam.request("DELETE", `/api/v1/permission-rules/${rule.id}`));
    }
    expect((await ok(sam.request("GET", `/api/v1/connector-proposals/${p.id}`))).proposer.id).toBe(anaId);
    // A member without mcp.manage never gets the admin view, even of a proposal they could guess.
    await fails(mia.request("GET", `/api/v1/connector-proposals/${p.id}`), 404, "proposal_not_found");
  });

  it("RLS is proposer-only and the DEFINER lens is the caller's organization only", async () => {
    const p = await anaProposes(openUrl("/rls/mcp"));
    const select = "select id from app.connector_proposals where id = $1";
    expect(await asApp(s.orgA, anaId, select, [p.id])).toHaveLength(1);
    expect(await asApp(s.orgA, miaId, select, [p.id])).toEqual([]);
    expect(await asApp(s.orgA, samId, select, [p.id])).toEqual([]);
    expect(await asApp(s.orgA, null, select, [p.id])).toEqual([]);
    // The admins' lens: Acme's rows in Acme's tenant, none of them in Leo's.
    const lens = "select id, organization_id from app.connector_proposals_for_admin(null)";
    expect((await asApp(s.orgA, samId, lens)).map((r) => r.id)).toContain(p.id);
    const inLeos = await asApp(s.orgB, s.eveId, lens);
    expect(inLeos.filter((r) => r.organization_id === s.orgA)).toEqual([]);
    expect(inLeos.map((r) => r.id)).not.toContain(p.id);
  });
});

describe("test headers leave no trace", () => {
  beforeAll(clearPending);

  const CANARY = "CANARY-HDR-7f3a";
  const headers = [{ name: "X-Test-Key", value: CANARY }];

  /** Every place a typed header value could have landed: audit, logs, Redis test records, the proposal rows. */
  async function assertNoCanary(proposalIds: string[]): Promise<void> {
    const audit = await s.su.query(
      "select row_to_json(a)::text as j from app.audit_events a where organization_id = $1",
      [s.orgA],
    );
    expect(audit.rows.filter((r) => String(r.j).includes(CANARY))).toEqual([]);
    expect(s.logs.filter((l) => l.includes(CANARY))).toEqual([]);
    for (const key of await redis().keys("connector-test:*")) {
      expect(await redis().get(key)).not.toContain(CANARY);
    }
    for (const id of proposalIds) {
      const row = await s.su.query(
        "select row_to_json(p)::text as j from app.connector_proposals p where id = $1",
        [id],
      );
      expect(String(row.rows[0]?.j)).not.toContain(CANARY);
    }
    const requests = await s.su.query(
      "select row_to_json(r)::text as j from app.approval_requests r where organization_id = $1",
      [s.orgA],
    );
    expect(requests.rows.filter((r) => String(r.j).includes(CANARY))).toEqual([]);
  }

  it("a passing test with a typed header stores and logs none of it", async () => {
    const p = await anaProposes(openUrl("/canary/mcp"));
    const res = await ok(runTest(sam, p.id, testBody({ settings: { headers } })));
    expect(res.result).toMatchObject({ kind: "tools", ok: true, toolCount: 2 });
    expect(JSON.stringify(res)).not.toContain(CANARY);
    expect(await redis().get(`connector-test:${res.testId}`)).not.toBeNull();
    await assertNoCanary([p.id]);
  });

  it("a failing test (an OAuth server) answers signin_required, stores no record and leaks nothing", async () => {
    const p = await ok(propose(ana, { url: `${s.fakeBase}/mcp-oauth/mcp?canary=1` }));
    const before = (await redis().keys("connector-test:*")).sort();
    const res = await ok(runTest(sam, p.id, testBody({ settings: { headers } })));
    expect(res).toEqual({
      testId: null,
      expiresAt: null,
      result: { kind: "failed", ok: false, failure: "signin_required" },
    });
    expect((await redis().keys("connector-test:*")).sort()).toEqual(before);
    await assertNoCanary([p.id]);
  });
});
