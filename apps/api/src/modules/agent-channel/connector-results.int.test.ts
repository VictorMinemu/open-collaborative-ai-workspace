import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns } from "../../testing";
import {
  auditRows,
  type ConnectorsStack,
  connectOAuth,
  type Json,
  ok,
  type Res,
  registerConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { endInterviewForTest } from "../../testing-onboarding";
import { type FakeSandboxdServer, startFakeSandboxd } from "../../testing-sandbox";
import { pushPolicy } from "../sandbox";
import { RESULTS_DIR, RESULTS_KEPT } from "./connector-results";

/**
 * ADR-0183: a connector answer longer than the model's 32 KB is saved whole in the sandbox of a personal agent that
 * answers its owner, and nowhere else. Real PostgreSQL and Redis, the fake MCP server behind the egress guard and the
 * in-memory sandboxd.
 */

const CELL_TOKEN = "ocw-test-cell-token-results-0123456789abcdef";
const ROWS = JSON.stringify(Array.from({ length: 9_000 }, (_, i) => ({ id: i, client: `Café ${i}` })));

let s: ConnectorsStack;
let sandboxd: FakeSandboxdServer;
let safe = "";
let personal = { id: "", dm: "" };
const team = { id: "", dm: "" };

async function cell(path: string, body: unknown): Promise<Res> {
  const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

/** Víctor asks `bot`, which calls the connector once. */
async function ask(bot: { id: string; dm: string }): Promise<{ ev: Json; answer: Json }> {
  await finishFixtureTurns(s.stack, s.su, bot.dm, bot.id);
  await s.su.query("delete from app.agent_usage_daily");
  const msg = await ok(
    s.victor.request("POST", `/api/v1/conversations/${bot.dm}/messages`, { body: `rows ${randomUUID()}` }),
  );
  const { rows } = await s.su.query(
    "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2",
    [`cell:${s.orgA}`, msg.id],
  );
  const ev = rows[0].payload as Json;
  const answer = await ok(
    cell("/connectors/call", {
      eventId: ev.eventId,
      agentId: bot.id,
      connector: safe,
      tool: "whoami",
      arguments: {},
    }),
  );
  return { ev, answer };
}

const target = (agentId: string) => ({ orgId: s.orgA, agentId });
const imports = () => sandboxd.stats().calls.filesImport ?? 0;
async function resultsOf(agentId: string): Promise<string[]> {
  const list = await s.stack.built.sandbox.client!.call("filesList", {
    target: target(agentId),
    path: RESULTS_DIR,
    hidden: true,
  });
  return list.entries.map((e) => e.path);
}

beforeAll(async () => {
  sandboxd = await startFakeSandboxd();
  s = await startConnectorsStack({
    env: { OCW_CELL_TOKEN: CELL_TOKEN, OCW_SANDBOX_URL: sandboxd.url, OCW_SANDBOX_TOKEN: sandboxd.token },
  });
  await s.su.query("insert into app.sandbox_policies (organization_id, enabled) values ($1, true)", [s.orgA]);
  await pushPolicy(s.stack.built.core, s.stack.built.sandbox.client, s.orgA);
  const model = { instructions: "Answer briefly.", modelProvider: "mock", modelId: "mock-1" };
  const server = await registerConnector(s, { name: "Acme CRM" });
  safe = server.safeName;
  await s.su.query("update app.mcp_servers set personal_allowed = true where id = $1", [server.id]);
  expect((await connectOAuth(s, s.victor, server.id)).status).toBe(302);

  const mine = await ok(s.victor.request("POST", "/api/v1/agents/personal", { name: "Nova", ...model }));
  personal = { id: mine.agent.id, dm: mine.dmId };
  await endInterviewForTest(s.su, personal.id);
  team.id = (
    await ok(s.victor.request("POST", "/api/v1/agents", { name: "Scout", username: "scout", ...model }))
  ).id;
  team.dm = (
    await ok(s.victor.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: team.id }] }))
  ).id;
  for (const id of [personal.id, team.id])
    await ok(
      s.victor.request("PATCH", `/api/v1/agents/${id}/capabilities`, {
        sandbox: true,
        tools: [{ sourceKind: "mcp", sourceId: server.id, tool: `${safe}__whoami` }],
      }),
    );
}, 240_000);

afterEach(() => s.fake.setScenario({}));

afterAll(async () => {
  try {
    await s?.stop();
  } finally {
    await sandboxd?.stop();
  }
});

describe("a connector answer longer than 32 KB (ADR-0183)", () => {
  it("is saved whole, without the credential, in the personal agent's sandbox", async () => {
    s.fake.setScenario({ whoami_text: ROWS });
    const { ev, answer } = await ask(personal);
    expect(answer.truncated).toBe(true);
    expect(Buffer.byteLength(answer.content)).toBeLessThanOrEqual(32 * 1024);
    expect(answer.savedAs).toMatch(/^connector-results\/acme-crm-whoami-[0-9a-f]{12}\.txt$/u);
    expect(answer).not.toHaveProperty("full");

    const file = await s.stack.built.sandbox.client!.call("filesDownload", {
      target: target(personal.id),
      path: answer.savedAs,
    });
    const saved = Buffer.from(file.data, "base64").toString("utf8");
    expect(saved.startsWith(ROWS)).toBe(true);
    expect(saved).toContain("[redacted]");
    expect(saved).not.toContain("fakeat_");
    expect(answer.totalBytes).toBe(Buffer.byteLength(saved));

    // One sandbox call of a turn that already carries outside content; the audit has ids and the size only.
    const turn = await s.su.query("select tainted, sandbox_calls from app.agent_turns where event_id = $1", [
      ev.eventId,
    ]);
    expect(turn.rows[0]).toEqual({ tainted: true, sandbox_calls: 1 });
    const audits = await auditRows(s, s.orgA, ["sandbox.connector_result_saved"]);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toMatchObject({ eventId: ev.eventId, size: answer.totalBytes });
    expect(JSON.stringify(audits)).not.toMatch(/acme|whoami|Café|connector-results/iu);
  });

  it("a short answer saves nothing", async () => {
    const before = imports();
    const { answer } = await ask(personal);
    expect(answer).toMatchObject({ truncated: false });
    expect(answer).not.toHaveProperty("savedAs");
    expect(answer).not.toHaveProperty("totalBytes");
    expect(imports()).toBe(before);
  });

  it("a team bot's workspace is read by others: the answer is only marked, with its size", async () => {
    s.fake.setScenario({ whoami_text: ROWS });
    const before = imports();
    const { ev, answer } = await ask(team);
    expect(ev.turn.tools).toContain("ocw_sandbox_write");
    expect(answer.truncated).toBe(true);
    expect(answer.totalBytes).toBeGreaterThan(Buffer.byteLength(ROWS));
    expect(answer).not.toHaveProperty("savedAs");
    expect(imports()).toBe(before);
  });

  it("keeps the newest files only, and nothing else of the workspace is touched", async () => {
    const seed = Array.from({ length: RESULTS_KEPT + 3 }, (_, i) => ({
      path: `${RESULTS_DIR}/old-${i}.json`,
      base64: "e30=",
    }));
    sandboxd.fake.seedFiles({
      target: target(personal.id),
      files: [...seed, { path: "notes.txt", base64: "bWluZQ==" }],
    });
    await new Promise((r) => setTimeout(r, 5));
    s.fake.setScenario({ whoami_text: ROWS });
    const { answer } = await ask(personal);
    const left = await resultsOf(personal.id);
    expect(left).toHaveLength(RESULTS_KEPT);
    expect(left).toContain(answer.savedAs);
    const notes = await s.stack.built.sandbox.client!.call("filesStat", {
      target: target(personal.id),
      path: "notes.txt",
    });
    expect(notes.size).toBe(4);
  });

  it("an answer over the transport's 4 MB says so instead of a bare error", async () => {
    s.fake.setScenario({ whoami_text: "x".repeat(4 * 1024 * 1024 + 10) });
    const { answer } = await ask(personal);
    expect(answer).toMatchObject({ isError: true, truncated: false });
    expect(answer.content).toContain("over 4 MB");
  });

  it("where a person approves every sandbox write, none is made or asked for on its own", async () => {
    await ok(
      s.victor.request("POST", "/api/v1/tool-approval-policies", {
        scopeUnitId: null,
        toolPattern: "ocw_sandbox_write",
        mode: "always",
        approverKind: "requester",
      }),
      201,
    );
    s.fake.setScenario({ whoami_text: ROWS });
    const before = imports();
    const { answer } = await ask(personal);
    expect(answer.truncated).toBe(true);
    expect(answer).not.toHaveProperty("savedAs");
    expect(imports()).toBe(before);
    const { rows } = await s.su.query("select count(*)::int as n from app.approval_requests");
    expect(rows[0].n).toBe(0);
  });

  it("a sandbox that is switched off, or does not answer, leaves the call answered", async () => {
    await s.su.query("delete from app.tool_approval_policies");
    s.fake.setScenario({ whoami_text: ROWS });
    const enabled = "update app.sandbox_policies set enabled = $2 where organization_id = $1";
    await s.su.query(enabled, [s.orgA, false]);
    const off = await ask(personal);
    await s.su.query(enabled, [s.orgA, true]);
    await sandboxd.stop();
    const down = await ask(personal);
    expect(down.ev.turn.tools).toContain("ocw_sandbox_write");
    for (const { answer } of [off, down]) {
      expect(answer).toMatchObject({ truncated: true, isError: false });
      expect(answer.totalBytes).toBeGreaterThan(32 * 1024);
      expect(answer).not.toHaveProperty("savedAs");
    }
    const failed = (await auditRows(s, s.orgA, ["sandbox.connector_result_saved"])).at(-1);
    expect(failed?.metadata).toMatchObject({ eventId: down.ev.eventId, reason: "service_unavailable" });
  });
});
