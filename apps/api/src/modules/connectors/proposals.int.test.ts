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
import { actionHash } from "../approval";
import { expireProposals } from "./proposals";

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
    // Sam reads it with its link, so the notice opens the proposal (07.26-38).
    const samList = await ok(sam.request("GET", "/api/v1/me/notices"));
    expect((samList.items as Json[]).find((n) => n.id === notices[0]?.id)?.link).toEqual({
      kind: "connector_proposal",
      proposalId: proposal.id,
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
      "What Tandem saw": "Answers without sign-in and lists 2 tools.",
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
    expect(server.audience).toMatchObject({ kind: "user", userId: anaId });
    expect(await serversWithUrl(url())).toEqual([{ id: server.id, url: url() }]);
    expect(await serversWithUrl(evil)).toEqual([]);

    const row = await proposalRow(proposal.id);
    expect(row).toMatchObject({ status: "approved", server_id: server.id, decided_by: samId });
    expect(row?.decided_at).not.toBeNull();
    expect((await requestRow(row?.approval_request_id))?.status).toBe("applied");
    expect((await requestRow(row?.approval_request_id))?.action_hash).toBe(
      actionHash("connector.add", [
        proposal.id,
        normalizeConnectorUrl(url()),
        anaId,
        "audience:user:" + anaId,
      ]),
    );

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
    const anaList = await ok(ana.request("GET", "/api/v1/me/notices"));
    expect((anaList.items as Json[]).find((n) => n.id === notices[0]?.id)?.link).toEqual({
      kind: "connector",
      serverId: server.id,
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

// ---------------------------------------------------------------- 07.26-29: every outcome reaches Ana

const reject = (as: TestClient, id: string, body: Json = {}) =>
  as.request("POST", `/api/v1/connector-proposals/${id}/reject`, body);
const withdraw = (as: TestClient, id: string) =>
  as.request("POST", `/api/v1/connector-proposals/${id}/withdraw`);
const auditsOf = async (action: string, proposalId: string) =>
  (await auditRows(s, s.orgA, [action])).filter((a) => a.resource_id === proposalId);
const inboxIds = async (as: TestClient) =>
  ((await ok(as.request("GET", "/api/v1/approvals-inbox"))).items as Json[])
    .filter((i) => i.approval?.kind === "connector.add")
    .map((i) => i.approval.id as string);
const approveBody = (testId: string, extra: Json = {}) => ({
  testId,
  name: "Tools",
  transport: "streamable-http",
  authMode: "org_secret",
  settings: {},
  ...extra,
});
const jobsOf = async (name: string, proposalId: string) =>
  (
    await s.su.query("select data, singleton_key from pgboss.job where name = $1 and singleton_key = $2", [
      name,
      proposalId,
    ])
  ).rows as Json[];

describe("reject", () => {
  beforeAll(clearPending);

  it("Sam rejects with a reason: Ana's proposal is rejected, audited by id only, and Ana is told why", async () => {
    const p = await anaProposes(openUrl("/reject/mcp"));
    const reqId = (await proposalRow(p.id))?.approval_request_id as string;
    const eventsBefore = (await userEvents(anaId, "connector_proposal.updated")).length;
    await fails(reject(sam, p.id, { reason: "x".repeat(281) }), 400);
    const view = await ok(reject(sam, p.id, { reason: "We use another tool." }));
    expect(view).toMatchObject({
      id: p.id,
      status: "rejected",
      reason: "We use another tool.",
      decidedBy: { id: samId, name: "Víctor Ruiz" },
    });
    const row = await proposalRow(p.id);
    expect(row).toMatchObject({ status: "rejected", reason: "We use another tool.", decided_by: samId });
    expect(row?.decided_at).not.toBeNull();
    expect(await requestRow(reqId)).toMatchObject({ status: "denied", decided_by: samId });
    // The approval service audits the private note as its length only.
    const decided = (await auditRows(s, s.orgA, ["approval.decided"])).filter((a) => a.resource_id === reqId);
    expect(decided).toHaveLength(1);
    expect(decided[0]?.metadata).toMatchObject({ outcome: "denied", noteChars: 20 });
    expect(JSON.stringify(decided[0]?.metadata)).not.toContain("another tool");
    const audits = await auditsOf("connector.rejected", p.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toEqual({ proposalId: p.id });
    expect(audits[0]?.user_id).toBe(samId);
    const notices = await noticesOf(anaId, "connector.rejected");
    expect(notices.filter((n) => n.link_ref_id === p.id)).toEqual([
      expect.objectContaining({
        title: "Your proposal for fake-mcp wasn't approved",
        body: "We use another tool.",
        link_kind: "connector_proposal",
        link_ref_id: p.id,
      }),
    ]);
    expect((await userEvents(anaId, "connector_proposal.updated")).length).toBeGreaterThan(eventsBefore);
    expect(await inboxIds(sam)).not.toContain(reqId);
    // Ana's own view shows the reason.
    expect(await ok(ana.request("GET", `/api/v1/connector-proposals/${p.id}`))).toMatchObject({
      status: "rejected",
      reason: "We use another tool.",
    });
  });

  it("a denial through the generic approvals decision ends the same way", async () => {
    const p = await anaProposes(openUrl("/deny-generic/mcp"));
    const reqId = (await proposalRow(p.id))?.approval_request_id as string;
    const detail = await ok(sam.request("GET", `/api/v1/approvals/${reqId}`));
    const decided = await ok(
      sam.request("POST", `/api/v1/approvals/${reqId}/decision`, {
        outcome: "denied",
        actionHash: detail.actionHash,
        note: "Not this quarter.",
      }),
    );
    expect(decided.status).toBe("denied");
    expect(await proposalRow(p.id)).toMatchObject({
      status: "rejected",
      reason: "Not this quarter.",
      decided_by: samId,
    });
    expect((await auditsOf("connector.rejected", p.id)).map((a) => a.metadata)).toEqual([
      { proposalId: p.id },
    ]);
    expect((await noticesOf(anaId, "connector.rejected")).filter((n) => n.link_ref_id === p.id)).toEqual([
      expect.objectContaining({ body: "Not this quarter." }),
    ]);
  });

  it("a decided proposal is already_decided for reject and approve; Mia cannot reject", async () => {
    const p = await anaProposes(openUrl("/decided/mcp"));
    await fails(reject(mia, p.id), 403);
    await ok(reject(sam, p.id));
    expect(await proposalRow(p.id)).toMatchObject({ status: "rejected", reason: null });
    expect((await noticesOf(anaId, "connector.rejected")).filter((n) => n.link_ref_id === p.id)).toEqual([
      expect.objectContaining({ body: null }),
    ]);
    await fails(reject(sam, p.id, { reason: "Again." }), 409, "already_decided");
    await fails(approve(sam, p.id, approveBody("z".repeat(43))), 409, "already_decided");
    expect(await auditsOf("connector.rejected", p.id)).toHaveLength(1);
  });
});

describe("stale tests never approve", () => {
  beforeAll(clearPending);

  it("another proposal's test id, a reused one and one of another mode are all test_stale; nothing is created", async () => {
    const a = await anaProposes(openUrl("/stale-a/mcp"));
    const b = await anaProposes(openUrl("/stale-b/mcp"));
    const t = await ok(runTest(sam, a.id));
    await fails(approve(sam, b.id, approveBody(t.testId)), 409, "test_stale");
    // The record was consumed by that attempt: it cannot approve its own proposal afterwards.
    await fails(approve(sam, a.id, approveBody(t.testId)), 409, "test_stale");
    // A test of org_secret does not approve per_member_secret.
    const t2 = await ok(runTest(sam, a.id));
    await fails(
      approve(
        sam,
        a.id,
        approveBody(t2.testId, {
          authMode: "per_member_secret",
          settings: { memberHeaderName: "Authorization" },
        }),
      ),
      409,
      "test_stale",
    );
    expect(await serversWithUrl(openUrl("/stale-a/mcp"))).toEqual([]);
    expect(await serversWithUrl(openUrl("/stale-b/mcp"))).toEqual([]);
    expect((await proposalRow(a.id))?.status).toBe("pending");
    expect((await proposalRow(b.id))?.status).toBe("pending");
  });
});

describe("an approval without a test never strands the proposal", () => {
  beforeAll(clearPending);

  it("the generic approval fails test_required, a fresh request takes its place in the inbox, and the proposal can still be approved", async () => {
    const url = openUrl("/stranded/mcp");
    const p = await anaProposes(url);
    const first = (await proposalRow(p.id))?.approval_request_id as string;
    const detail = await ok(sam.request("GET", `/api/v1/approvals/${first}`));
    const decided = await ok(
      sam.request("POST", `/api/v1/approvals/${first}/decision`, {
        outcome: "approved",
        actionHash: detail.actionHash,
      }),
    );
    expect(decided).toMatchObject({ status: "failed", resultCode: "test_required" });
    const row = await proposalRow(p.id);
    expect(row?.status).toBe("pending");
    expect(row?.approval_request_id).not.toBe(first);
    expect(await requestRow(row?.approval_request_id)).toMatchObject({
      kind: "connector.add",
      status: "pending",
      requested_for_user_id: anaId,
    });
    // The fresh request expires with the proposal, never later.
    expect(new Date((await requestRow(row?.approval_request_id))?.expires_at).getTime()).toBeLessThanOrEqual(
      new Date(row?.expires_at).getTime(),
    );
    const inbox = await inboxIds(sam);
    expect(inbox).toContain(row?.approval_request_id);
    expect(inbox).not.toContain(first);
    // No second "proposed" notice for the same proposal.
    expect((await noticesOf(samId, "connector.proposed")).filter((n) => n.link_ref_id === p.id)).toHaveLength(
      1,
    );

    const t = await ok(runTest(sam, p.id));
    const server = await ok(approve(sam, p.id, approveBody(t.testId)));
    expect(await proposalRow(p.id)).toMatchObject({ status: "approved", server_id: server.id });
  });
});

describe("approve enqueues the follow-up", () => {
  beforeAll(clearPending);

  it("a tested approval leaves one connector_proposal.approved job carrying ids only", async () => {
    const p = await anaProposes(openUrl("/approved-job/mcp"));
    const t = await ok(runTest(sam, p.id));
    await ok(approve(sam, p.id, approveBody(t.testId)));
    expect(await jobsOf("connector_proposal.approved", p.id)).toEqual([
      { data: { organizationId: s.orgA, proposalId: p.id }, singleton_key: p.id },
    ]);
  });
});

describe("withdraw", () => {
  beforeAll(clearPending);

  it("Ana withdraws her pending proposal; Mia cannot; its request closes and Sam's inbox no longer lists it", async () => {
    const p = await anaProposes(openUrl("/withdraw/mcp"));
    const reqId = (await proposalRow(p.id))?.approval_request_id as string;
    expect(await inboxIds(sam)).toContain(reqId);
    await fails(withdraw(mia, p.id), 404, "proposal_not_found");
    await fails(withdraw(sam, p.id), 404, "proposal_not_found");
    const eventsBefore = (await userEvents(anaId, "connector_proposal.updated")).length;
    const mine = await ok(withdraw(ana, p.id));
    expect(mine).toMatchObject({ id: p.id, status: "withdrawn" });
    expect(mine.decidedAt).not.toBeNull();
    expect(await proposalRow(p.id)).toMatchObject({ status: "withdrawn" });
    expect(await requestRow(reqId)).toMatchObject({ status: "failed", result_code: "proposal_withdrawn" });
    expect((await auditsOf("connector.withdrawn", p.id)).map((a) => [a.metadata, a.user_id])).toEqual([
      [{ proposalId: p.id }, anaId],
    ]);
    expect((await userEvents(anaId, "connector_proposal.updated")).length).toBeGreaterThan(eventsBefore);
    expect(await inboxIds(sam)).not.toContain(reqId);
    await fails(withdraw(ana, p.id), 409, "already_decided");
  });
});

describe("expiry", () => {
  beforeAll(clearPending);

  /** Moves a pending proposal's expiry (and its request's) into the past. */
  async function makeDue(proposalId: string): Promise<void> {
    await s.su.query(
      "update app.connector_proposals set expires_at = now() - interval '1 minute' where id = $1",
      [proposalId],
    );
    await s.su.query(
      "update app.approval_requests set expires_at = now() - interval '1 minute' where resource_id = $1 and kind = 'connector.add'",
      [proposalId],
    );
  }

  it("after 30 days the sweep expires the proposal, closes its request, audits and tells Ana; a second run does nothing", async () => {
    const p = await anaProposes(openUrl("/expire/mcp"));
    const reqId = (await proposalRow(p.id))?.approval_request_id as string;
    await makeDue(p.id);
    const core = s.stack.built.core;
    expect(await expireProposals(core)).toBe(1);
    const row = await proposalRow(p.id);
    expect(row?.status).toBe("expired");
    expect(row?.decided_at).not.toBeNull();
    expect(await requestRow(reqId)).toMatchObject({ status: "failed", result_code: "proposal_expired" });
    expect((await auditsOf("connector.expired", p.id)).map((a) => [a.metadata, a.user_id])).toEqual([
      [{ proposalId: p.id }, null],
    ]);
    expect((await noticesOf(anaId, "connector.expired")).filter((n) => n.link_ref_id === p.id)).toEqual([
      expect.objectContaining({
        title: "Your proposal for fake-mcp expired without a decision",
        body: null,
        link_kind: "connector_proposal",
      }),
    ]);
    expect(await expireProposals(core)).toBe(0);
    expect(await auditsOf("connector.expired", p.id)).toHaveLength(1);
  });

  it("the proposal's own connector_proposal.expire job runs the same sweep", async () => {
    const p = await anaProposes(openUrl("/expire-job/mcp"));
    await makeDue(p.id);
    // The job was scheduled at the original expiry: bring it forward to now.
    await s.su.query(
      "update pgboss.job set start_after = now() where name = 'connector_proposal.expire' and singleton_key = $1",
      [p.id],
    );
    expect(await s.stack.built.core.jobs.drain("connector_proposal.expire")).toBeGreaterThanOrEqual(1);
    expect((await proposalRow(p.id))?.status).toBe("expired");
    expect((await noticesOf(anaId, "connector.expired")).filter((n) => n.link_ref_id === p.id)).toHaveLength(
      1,
    );
  });
});

describe("lists", () => {
  beforeAll(clearPending);

  it("Ana lists hers (waiting first, decided kept 30 days, with the agent's name); Mia lists none of them", async () => {
    const nova = await ok(ana.request("POST", "/api/v1/agents/personal", { name: "Nova" }));
    const older = await anaProposes(openUrl("/list-1/mcp"));
    const newer = await anaProposes(openUrl("/list-2/mcp"));
    await s.su.query("update app.connector_proposals set agent_id = $2, conversation_id = $3 where id = $1", [
      newer.id,
      nova.agent.id,
      nova.dmId,
    ]);
    const recent = await anaProposes(openUrl("/list-3/mcp"));
    await ok(reject(sam, recent.id, { reason: "No." }));
    const old = await anaProposes(openUrl("/list-4/mcp"));
    await ok(reject(sam, old.id));
    await s.su.query(
      "update app.connector_proposals set decided_at = now() - interval '31 days' where id = $1",
      [old.id],
    );

    const list = (await ok(ana.request("GET", "/api/v1/me/connector-proposals"))).proposals as Json[];
    const ids = list.map((p) => p.id);
    expect(ids.slice(0, 2)).toEqual([newer.id, older.id]);
    expect(ids).toContain(recent.id);
    expect(ids).not.toContain(old.id);
    const firstDecided = list.findIndex((p) => p.status !== "pending");
    expect(list.slice(firstDecided).every((p) => p.status !== "pending")).toBe(true);
    expect(list.find((p) => p.id === newer.id)).toMatchObject({ agentName: "Nova", agentId: nova.agent.id });
    expect(list.find((p) => p.id === recent.id)).toMatchObject({ status: "rejected", reason: "No." });
    expect(list.every((p) => p.proposer === undefined)).toBe(true);

    const mias = (await ok(mia.request("GET", "/api/v1/me/connector-proposals"))).proposals as Json[];
    for (const id of [older.id, newer.id, recent.id]) expect(mias.map((p) => p.id)).not.toContain(id);
  });

  it("Sam lists the organization's by status with names and the pending count; Mia is refused; Leo sees none of Acme's", async () => {
    const pending = (
      await s.su.query(
        "select id from app.connector_proposals where organization_id = $1 and status = 'pending'",
        [s.orgA],
      )
    ).rows.map((r) => r.id as string);
    expect(pending.length).toBeGreaterThan(0);
    const byStatus = await ok(sam.request("GET", "/api/v1/connector-proposals?status=pending"));
    expect((byStatus.proposals as Json[]).map((p) => p.id).sort()).toEqual([...pending].sort());
    expect(byStatus.pendingCount).toBe(pending.length);
    for (const p of byStatus.proposals as Json[]) {
      expect(p.status).toBe("pending");
      expect(p.proposer).toEqual({ id: anaId, name: "Ana García" });
      expect(p.approvalRequestId).toBe((await proposalRow(p.id))?.approval_request_id);
    }
    const all = await ok(sam.request("GET", "/api/v1/connector-proposals"));
    const rejected = (all.proposals as Json[]).filter((p) => p.status === "rejected");
    expect(rejected.length).toBeGreaterThan(0);
    expect(rejected[0]?.decidedBy).toEqual({ id: samId, name: "Víctor Ruiz" });
    // Decided more than 30 days ago: only with an explicit status.
    const stale = (
      await s.su.query(
        "select id from app.connector_proposals where organization_id = $1 and decided_at < now() - interval '30 days'",
        [s.orgA],
      )
    ).rows.map((r) => r.id as string);
    expect(stale.length).toBeGreaterThan(0);
    for (const id of stale) expect((all.proposals as Json[]).map((p) => p.id)).not.toContain(id);
    expect(all.pendingCount).toBe(pending.length);
    await fails(sam.request("GET", "/api/v1/connector-proposals?status=nope"), 400);

    await fails(mia.request("GET", "/api/v1/connector-proposals"), 403);
    const leos = await ok(leo.request("GET", "/api/v1/connector-proposals"));
    const acme = new Set(
      (
        await s.su.query("select id from app.connector_proposals where organization_id = $1", [s.orgA])
      ).rows.map((r) => r.id as string),
    );
    expect((leos.proposals as Json[]).filter((p) => acme.has(p.id))).toEqual([]);
    expect(leos.pendingCount).toBe(0);
  });
});

it("the reviewed teams are part of the exact approved action, and a proposal cannot target an unrelated individual", async () => {
  const url = openUrl("/scoped-proposal/mcp");
  const p = await anaProposes(url);
  const unit = await ok(
    sam.request("POST", "/api/v1/units", { name: "Support", kind: "department", parentId: null }),
  );
  const a = await ok(runTest(sam, p.id));
  await fails(
    approve(
      sam,
      p.id,
      testBody({ name: "Scoped", testId: a.testId, audience: { kind: "user", userId: miaId } }),
    ),
    400,
    "invalid_audience",
  );
  const b = await ok(runTest(sam, p.id));
  const server = await ok(
    approve(
      sam,
      p.id,
      testBody({ name: "Scoped", testId: b.testId, audience: { kind: "units", unitIds: [unit.id] } }),
    ),
  );
  expect(server.audience).toEqual({ kind: "units", units: [{ id: unit.id, name: "Support" }] });
  const row = await proposalRow(p.id);
  const approval = await requestRow(row?.approval_request_id);
  expect(approval?.action_hash).toBe(
    actionHash("connector.add", [p.id, normalizeConnectorUrl(url), anaId, "audience:units:" + unit.id]),
  );
  expect((await ana.request("GET", "/api/v1/connectors/" + server.id)).status).toBe(404);
});
