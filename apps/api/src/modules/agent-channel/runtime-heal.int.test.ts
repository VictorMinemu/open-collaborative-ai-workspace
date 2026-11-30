import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeCellPlugin } from "../../../../../e2e/support/fake-cell-plugin";
import { sha256Hex } from "../../lib/crypto";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";

/**
 * 07.13.1.1.1-06 Task 2 (D-03): `POST /agent-channel/v1/runtime-heal`. The cell reports that it restarts (or, limited
 * on its side, does not restart) its gateway after OpenClaw's agent-database identity error; the API audits it in the
 * cell's own organization with the reason and the bot's id only. A bot of another organization is a 404, the body is
 * strict, and a cell may report at most 10 times an hour. Real PostgreSQL + Redis and the full API.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const CELL_TOKEN = "ocw-test-cell-token-runtime-heal-0123456789abcdef";

let stack: TestStack;
let su: pg.Client;
let cellA: FakeCellPlugin;
let cellB: FakeCellPlugin;
let orgA = "";
let orgB = "";
let botA = "";
let botB = "";

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

const heal = (body: Json, cell = cellA) => cell.request<Json>("POST", "/runtime-heal", body);

const healAudits = async (org: string) =>
  (
    await su.query(
      "select action, resource_type, resource_id, actor_kind, client_kind, metadata from app.audit_events where organization_id = $1 and action like 'agent.runtime_restart%' order by occurred_at, id",
      [org],
    )
  ).rows as Json[];

const insertBot = async (org: string, username: string): Promise<string> =>
  (
    await su.query(
      "insert into app.agents (organization_id, name, username, instructions, model_provider, model_id) values ($1, $2, $3, 'Help', 'mock', 'mock-1') returning id",
      [org, username, username],
    )
  ).rows[0].id as string;

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN, OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  const admin = new TestClient(stack.baseUrl);
  const setup = await ok(
    admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  orgA = setup.organization.id;
  cellA = new FakeCellPlugin({ apiUrl: stack.baseUrl, token: CELL_TOKEN });
  orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Org B', $2)", [
    orgB,
    `b-${orgB}`,
  ]);
  const tokenB = `ocw_cell_${randomUUID()}${randomUUID()}`;
  await su.query(
    "insert into app.agent_credentials (organization_id, kind, token_hash) values ($1, 'channel_plugin', $2)",
    [orgB, sha256Hex(tokenB)],
  );
  cellB = new FakeCellPlugin({ apiUrl: stack.baseUrl, token: tokenB });
  botA = await insertBot(orgA, "scout");
  botB = await insertBot(orgB, "spy");
}, 240_000);

afterAll(async () => {
  await cellA?.stop();
  await cellB?.stop();
  await su?.end();
  await stack?.stop();
});

describe("the cell's gateway restarts are on record (D-03)", () => {
  it("restarting: true audits agent.runtime_restarted in the cell's organization with the reason and the bot only", async () => {
    const res = await heal({ reason: "agent_db_identity", agentId: botA, restarting: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await healAudits(orgA)).toEqual([
      {
        action: "agent.runtime_restarted",
        resource_type: "agent",
        resource_id: botA,
        actor_kind: "system",
        client_kind: "agent",
        metadata: { reason: "agent_db_identity", agentId: botA },
      },
    ]);
  });

  it("restarting: false audits agent.runtime_restart_refused; a report not tied to one bot carries a null id", async () => {
    await ok(heal({ reason: "agent_db_identity", agentId: botA, restarting: false }));
    await ok(heal({ reason: "agent_db_identity", agentId: null, restarting: true }));
    const audits = (await healAudits(orgA)).slice(-2);
    expect(audits.map((a) => [a.action, a.resource_id, a.metadata])).toEqual([
      ["agent.runtime_restart_refused", botA, { reason: "agent_db_identity", agentId: botA }],
      ["agent.runtime_restarted", null, { reason: "agent_db_identity", agentId: null }],
    ]);
  });

  it("another organization's bot is a 404 and nothing is audited anywhere", async () => {
    const before = { a: (await healAudits(orgA)).length, b: (await healAudits(orgB)).length };
    const res = await heal({ reason: "agent_db_identity", agentId: botB, restarting: true });
    expect(res.status).toBe(404);
    expect((await healAudits(orgA)).length).toBe(before.a);
    expect((await healAudits(orgB)).length).toBe(before.b);
  });

  it("the body is strict: an extra key, free text or another reason is a 400", async () => {
    const before = (await healAudits(orgA)).length;
    expect(
      (await heal({ reason: "agent_db_identity", agentId: botA, restarting: true, detail: "x" })).status,
    ).toBe(400);
    expect((await heal({ reason: "something_else", agentId: botA, restarting: true })).status).toBe(400);
    expect(
      (await heal({ reason: "agent_db_identity", agentId: "not-a-uuid", restarting: true })).status,
    ).toBe(400);
    expect((await healAudits(orgA)).length).toBe(before);
  });

  it("needs the cell's own credential", async () => {
    const res = await fetch(`${stack.baseUrl}/agent-channel/v1/runtime-heal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "agent_db_identity", agentId: null, restarting: true }),
    });
    expect(res.status).toBe(401);
  });

  it("at most 10 reports an hour per cell: the 11th is a 429; another cell keeps its own count", async () => {
    // Org B's cell has its own window: 10 accepted, the 11th refused.
    for (let i = 0; i < 10; i++)
      await ok(heal({ reason: "agent_db_identity", agentId: botB, restarting: true }, cellB));
    const refused = await heal({ reason: "agent_db_identity", agentId: botB, restarting: true }, cellB);
    expect(refused.status).toBe(429);
    expect((await healAudits(orgB)).length).toBe(10);
    // Org A's cell has used 4 of its 10 (3 audited, 1 refused 404; a 400 fails validation first): still taken.
    expect((await heal({ reason: "agent_db_identity", agentId: botA, restarting: true })).status).toBe(200);
  });
});
