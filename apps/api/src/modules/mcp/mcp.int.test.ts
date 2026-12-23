import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { type AgentChannelMcpProbeResult, McpServer } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HttpError } from "../../lib/errors";
import {
  finishFixtureTurns,
  startTestStack,
  TEST_SETUP_TOKEN,
  TestClient,
  type TestStack,
} from "../../testing";
import { insertConnectorAccount } from "../../testing-connectors";
import { loadCatalog } from "../bot-capabilities";
import { type SharedAccountAudience, storeSharedAccount } from "../connectors";
import {
  cellMcpServers,
  getMcpServer,
  listMcpServers,
  oauthClientsOf,
  orgSecretHeaders,
  recordProbeResult,
  replaceServerTools,
  setAuthFailure,
  setOAuthStatus,
} from "./index";

/**
 * 03.1-09 (BOT-08, BOT-10, SC6 registry half): Organization Admins register MCP servers with write-only
 * credentials; the cell is asked to discover the tools; recorded tools become grantable, policy-capped bot
 * capabilities. Real PostgreSQL + Redis.
 */

const CELL_TOKEN = "ocw-test-cell-token-mcp-registry-0123456789ab";
const SECRET = "s3cr3t-token";
const ADMIN = {
  name: "Víctor Ruiz",
  email: "victor@example.test",
  password: "correct-horse-battery",
  orgName: "Autofy Labs",
};

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let sam: TestClient;
let orgId: string;
let samId: string;
const logLines: string[] = [];

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

async function ok(res: Promise<{ status: number; body: Record<string, unknown> | null }>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

const codeOf = (r: { body: Record<string, unknown> | null }) =>
  (r.body as { error?: { code?: string } } | null)?.error?.code;

async function joinAs(email: string, name: string, role: "developer" | "standard") {
  const inv = await ok(admin.request("POST", "/api/v1/invitations", { email, role }));
  const c = new TestClient(stack.baseUrl);
  const acc = await ok(
    c.request("POST", `/api/v1/invitations/${inv.id}/accept`, { name, password: "another-long-password" }),
  );
  return [c, acc.user.id as string] as const;
}

const audits = async (action: string) =>
  (
    await su.query(
      "select resource_id, user_id, metadata from app.audit_events where action = $1 and organization_id = $2 order by occurred_at",
      [action, orgId],
    )
  ).rows as Array<{ resource_id: string; user_id: string | null; metadata: Json }>;

const cellEvents = async (type: string) =>
  (
    await su.query("select payload from app.stream_events where stream_id = $1 and type = $2 order by seq", [
      `cell:${orgId}`,
      type,
    ])
  ).rows.map((r) => r.payload as Json);

const asTenant = <T>(fn: Parameters<TestStack["built"]["core"]["db"]["withTenant"]>[1]) =>
  stack.built.core.db.withTenant({ organizationId: orgId, userId: null }, fn) as Promise<T>;

const DOCS = {
  name: "Docs",
  transport: "streamable-http",
  url: "https://mcp.example.com/mcp",
  headers: [{ name: "Authorization", value: `Bearer ${SECRET}` }],
};

beforeAll(async () => {
  stack = await startTestStack({
    env: { OCW_CELL_TOKEN: CELL_TOKEN, OCW_MODEL_PROVIDER: "mock", LOG_LEVEL: "info" },
    logStream: { write: (line: string) => void logLines.push(line) },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await ok(admin.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...ADMIN }));
  orgId = setup.organization.id;
  [sam, samId] = await joinAs("sam@example.test", "Sam Lee", "developer");
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("registry (D-13, BOT-08)", () => {
  let docsId: string;

  it("an admin registers a server: safe name, probing, header names only, secret stored as mcp_credential", async () => {
    const res = await admin.request("POST", "/api/v1/mcp-servers", DOCS);
    expect(res.status).toBe(200);
    const body = res.body as Json;
    docsId = body.id;
    expect(body).toMatchObject({
      name: "Docs",
      transport: "streamable-http",
      url: "https://mcp.example.com/mcp",
      sandboxServer: null,
      headers: [{ name: "Authorization", hasValue: true }],
      orgEnabled: true,
      personalAllowed: false,
      trustedChaining: false,
      status: "probing",
      tools: [],
    });
    expect(body.safeName).toMatch(/^m[0-9a-f]{8}$/);
    // The credential never comes back.
    expect(JSON.stringify(body)).not.toContain("s3cr3t-token");

    const stored = (await su.query("select headers from app.mcp_servers where id = $1", [docsId]))
      .rows[0] as Json;
    expect(stored.headers).toHaveLength(1);
    expect(JSON.stringify(stored.headers)).not.toContain(SECRET);
    const secret = (
      await su.query("select kind, ciphertext from app.secrets where id = $1", [stored.headers[0].secretId])
    ).rows[0] as Json;
    expect(secret.kind).toBe("mcp_credential");
    expect(secret.ciphertext).not.toContain(SECRET);

    // Audited with names and host only; the probe event carries ids only.
    const created = await audits("mcp.server.created");
    expect(created).toHaveLength(1);
    expect(created[0]?.metadata).toMatchObject({
      name: "Docs",
      transport: "streamable-http",
      host: "mcp.example.com",
      headerNames: ["Authorization"],
    });
    const allAudits = (
      await su.query("select metadata from app.audit_events where organization_id = $1", [orgId])
    ).rows;
    expect(JSON.stringify(allAudits)).not.toContain("s3cr3t-token");
    const probes = await cellEvents("mcp.probe");
    expect(probes).toHaveLength(1);
    expect(probes[0]).toMatchObject({
      type: "mcp.probe",
      organizationId: orgId,
      cellId: orgId,
      serverId: docsId,
    });
    expect(JSON.stringify(probes)).not.toContain("s3cr3t-token");
    expect((await cellEvents("cell.config.changed")).at(-1)).toMatchObject({ reason: "tools.updated" });
    expect(logLines.join("\n")).not.toContain(SECRET);
  });

  it("GET lists and reads the server without the value; the sandbox is reported unavailable", async () => {
    const list = await ok(admin.request("GET", "/api/v1/mcp-servers"));
    expect(list.sandbox).toEqual({ available: false, servers: [] });
    expect(list.servers.map((s: Json) => s.id)).toEqual([docsId]);
    const one = await ok(admin.request("GET", `/api/v1/mcp-servers/${docsId}`));
    expect(one.headers).toEqual([{ name: "Authorization", hasValue: true }]);
    expect(JSON.stringify([list, one])).not.toContain(SECRET);
    expect((await admin.request("GET", `/api/v1/mcp-servers/${randomUUID()}`)).status).toBe(404);
  });

  it("only the cell snapshot builder reveals the credential, as an env-var reference", async () => {
    const [docs] = await asTenant<Json[]>((tx) => cellMcpServers(stack.built.core, tx));
    const safe = (await ok(admin.request("GET", `/api/v1/mcp-servers/${docsId}`))).safeName as string;
    expect(docs).toEqual({
      id: docsId,
      safeName: safe,
      transport: "streamable-http",
      url: "https://mcp.example.com/mcp",
      headers: [
        { name: "Authorization", envName: `OCW_MCP_${safe.toUpperCase()}_0`, value: `Bearer ${SECRET}` },
      ],
      tools: [],
    });
  });

  it("refuses unsafe URLs, missing values, reserved and duplicate headers", async () => {
    const bad = async (body: Json, code: string) => {
      const r = await admin.request("POST", "/api/v1/mcp-servers", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(codeOf(r)).toBe(code);
    };
    await bad({ ...DOCS, url: "http://169.254.169.254/latest" }, "invalid_url");
    await bad({ ...DOCS, url: "http://mcp.example.com/mcp" }, "invalid_url");
    await bad({ name: "No url", transport: "sse" }, "url_required");
    await bad({ ...DOCS, headers: [{ name: "Authorization", keep: true }] }, "header_value_required");
    await bad({ ...DOCS, headers: [{ name: "Host", value: "evil" }] }, "reserved_header");
    await bad(
      {
        ...DOCS,
        headers: [
          { name: "X-Key", value: "a" },
          { name: "x-key", value: "b" },
        ],
      },
      "duplicate_header",
    );
    await bad({ ...DOCS, headers: [{ name: "X-Key", value: "a\r\nX-Evil: 1" }] }, "invalid_header_value");
    await bad({ ...DOCS, sandboxServer: "everything" }, "sandbox_server_not_allowed");
  });

  it("developers get 403 mcp.manage on every route", async () => {
    const denied = await sam.request("POST", "/api/v1/mcp-servers", DOCS);
    expect(denied.status).toBe(403);
    expect((denied.body as Json).error.details).toMatchObject({ permission: "mcp.manage" });
    expect((await sam.request("GET", "/api/v1/mcp-servers")).status).toBe(403);
    expect((await sam.request("GET", `/api/v1/mcp-servers/${docsId}`)).status).toBe(403);
    expect((await sam.request("PATCH", `/api/v1/mcp-servers/${docsId}`, { orgEnabled: false })).status).toBe(
      403,
    );
    expect((await sam.request("POST", `/api/v1/mcp-servers/${docsId}/probe`)).status).toBe(403);
    expect((await sam.request("DELETE", `/api/v1/mcp-servers/${docsId}`)).status).toBe(403);
  });

  it("cross-tenant: another organization sees nothing (RLS → 404)", async () => {
    const orgB = randomUUID();
    const userB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Evil', $2)", [
      orgB,
      `evil-${orgB}`,
    ]);
    await su.query("insert into auth.user (id, name, email) values ($1, 'Eve', $2)", [
      userB,
      `${userB}@evil.test`,
    ]);
    await su.query(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Eve', 'admin')",
      [orgB, userB],
    );
    const { core } = stack.built;
    const ctxB = { organizationId: orgB, userId: userB };
    expect(await core.db.withTenant(ctxB, (tx) => listMcpServers(tx))).toEqual([]);
    expect(await core.db.withTenant(ctxB, (tx) => cellMcpServers(core, tx))).toEqual([]);
    const err = await core.db.withTenant(ctxB, (tx) => getMcpServer(tx, docsId)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).statusCode).toBe(404);
    // Not vacuous: the right tenant finds it.
    expect((await asTenant<Json>((tx) => getMcpServer(tx, docsId))).id).toBe(docsId);
  });

  it("PATCH keep reuses the secret; a new value replaces it and removes the old secret row", async () => {
    const secretIdOf = async () =>
      ((await su.query("select headers from app.mcp_servers where id = $1", [docsId])).rows[0] as Json)
        .headers[0].secretId as string;
    const before = await secretIdOf();
    const probesBefore = (await cellEvents("mcp.probe")).length;

    const kept = await ok(
      admin.request("PATCH", `/api/v1/mcp-servers/${docsId}`, {
        name: "Docs v2",
        headers: [{ name: "Authorization", keep: true }],
      }),
    );
    expect(kept).toMatchObject({ name: "Docs v2", headers: [{ name: "Authorization", hasValue: true }] });
    expect(await secretIdOf()).toBe(before);
    // Nothing that reaches the cell changed: no re-probe.
    expect((await cellEvents("mcp.probe")).length).toBe(probesBefore);

    const replaced = await ok(
      admin.request("PATCH", `/api/v1/mcp-servers/${docsId}`, {
        headers: [{ name: "Authorization", value: "Bearer rotated-token" }],
      }),
    );
    expect(JSON.stringify(replaced)).not.toContain("rotated-token");
    const after = await secretIdOf();
    expect(after).not.toBe(before);
    expect((await su.query("select 1 from app.secrets where id = $1", [before])).rowCount).toBe(0);
    // New credentials: the cell probes again.
    expect((await cellEvents("mcp.probe")).length).toBe(probesBefore + 1);

    const updated = await audits("mcp.server.updated");
    expect(updated.at(-1)?.metadata).toMatchObject({ changed: ["headers"], headerNames: ["Authorization"] });
    expect(JSON.stringify(updated)).not.toContain("rotated-token");

    // A flag-only PATCH keeps the headers (no create defaults leak into an update).
    const flagged = await ok(
      admin.request("PATCH", `/api/v1/mcp-servers/${docsId}`, { trustedChaining: true }),
    );
    expect(flagged.headers).toEqual([{ name: "Authorization", hasValue: true }]);
    expect(await secretIdOf()).toBe(after);
    await ok(admin.request("PATCH", `/api/v1/mcp-servers/${docsId}`, { trustedChaining: false }));

    // keep on a header that was never stored is refused.
    const r = await admin.request("PATCH", `/api/v1/mcp-servers/${docsId}`, {
      headers: [{ name: "X-Other", keep: true }],
    });
    expect(r.status).toBe(400);
    expect(codeOf(r)).toBe("header_value_required");
  });

  it("POST /:id/probe asks the cell again and audits the request", async () => {
    const before = (await cellEvents("mcp.probe")).length;
    const body = await ok(admin.request("POST", `/api/v1/mcp-servers/${docsId}/probe`));
    expect(body.status).toBe("probing");
    const probes = await cellEvents("mcp.probe");
    expect(probes.length).toBe(before + 1);
    const requested = await audits("mcp.server.probe_requested");
    expect(requested.at(-1)).toMatchObject({ resource_id: docsId });
    expect(requested.at(-1)?.metadata.probeId).toBe(probes.at(-1)?.probeId);
  });

  it("an org-disabled server is not probed and is not sent to the cell", async () => {
    await ok(admin.request("PATCH", `/api/v1/mcp-servers/${docsId}`, { orgEnabled: false }));
    expect(await asTenant<Json[]>((tx) => cellMcpServers(stack.built.core, tx))).toEqual([]);
    const r = await admin.request("POST", `/api/v1/mcp-servers/${docsId}/probe`);
    expect(r.status).toBe(409);
    expect(codeOf(r)).toBe("server_disabled");
    const before = (await cellEvents("mcp.probe")).length;
    await ok(admin.request("PATCH", `/api/v1/mcp-servers/${docsId}`, { orgEnabled: true }));
    // Re-enabled: probed again.
    expect((await cellEvents("mcp.probe")).length).toBe(before + 1);
  });
});

describe("sandboxed stdio servers (D-13)", () => {
  const env = () => stack.built.core.env;

  it("without OCW_MCP_SANDBOX_URL: 409 sandbox_unavailable", async () => {
    const r = await admin.request("POST", "/api/v1/mcp-servers", {
      name: "Everything",
      transport: "sandboxed-stdio",
      sandboxServer: "everything",
    });
    expect(r.status).toBe(409);
    expect(codeOf(r)).toBe("sandbox_unavailable");
  });

  it("with the sandbox: a vetted server is exposed to the cell as streamable HTTP on the sidecar", async () => {
    env().OCW_MCP_SANDBOX_URL = "http://mcp-sandbox:8080/";
    env().OCW_MCP_SANDBOX_SERVERS = ["everything"];
    try {
      const list = await ok(admin.request("GET", "/api/v1/mcp-servers"));
      expect(list.sandbox).toEqual({ available: true, servers: ["everything"] });

      const unknown = await admin.request("POST", "/api/v1/mcp-servers", {
        name: "Shell",
        transport: "sandboxed-stdio",
        sandboxServer: "shell",
      });
      expect(unknown.status).toBe(400);
      expect(codeOf(unknown)).toBe("unknown_sandbox_server");

      const created = await ok(
        admin.request("POST", "/api/v1/mcp-servers", {
          name: "Everything",
          transport: "sandboxed-stdio",
          sandboxServer: "everything",
        }),
      );
      expect(created).toMatchObject({ transport: "sandboxed-stdio", sandboxServer: "everything", url: null });
      const cell = await asTenant<Json[]>((tx) => cellMcpServers(stack.built.core, tx));
      expect(cell.find((s) => s.id === created.id)).toEqual({
        id: created.id,
        safeName: created.safeName,
        transport: "streamable-http",
        url: "http://mcp-sandbox:8080/everything/mcp",
        headers: [],
        tools: [],
      });
      await ok(admin.request("DELETE", `/api/v1/mcp-servers/${created.id}`));
    } finally {
      env().OCW_MCP_SANDBOX_URL = null;
      env().OCW_MCP_SANDBOX_SERVERS = [];
    }
  });
});

describe("DELETE (D-13)", () => {
  it("removes the server, its secrets, tools and every grant; tells the cell; audits", async () => {
    const created = await ok(admin.request("POST", "/api/v1/mcp-servers", { ...DOCS, name: "Temp" }));
    const id = created.id as string;
    const secretIds = (
      ((await su.query("select headers from app.mcp_servers where id = $1", [id])).rows[0] as Json)
        .headers as Json[]
    ).map((h) => h.secretId);
    const team = await ok(
      admin.request("POST", "/api/v1/agents", {
        name: "Deleter",
        instructions: "You are a test bot.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    );
    await su.query(
      `insert into app.mcp_server_tools (organization_id, server_id, name, openclaw_name, read_only)
       values ($1, $2, 'echo', $3, true)`,
      [orgId, id, `${created.safeName}__echo`],
    );
    await su.query(
      `insert into app.bot_tool_grants (organization_id, agent_id, source_kind, source_id, tool_name)
       values ($1, $2, 'mcp', $3, $4)`,
      [orgId, team.id, id, `${created.safeName}__echo`],
    );
    const changesBefore = (await cellEvents("cell.config.changed")).length;

    expect(await ok(admin.request("DELETE", `/api/v1/mcp-servers/${id}`))).toEqual({ ok: true });

    expect((await su.query("select 1 from app.mcp_servers where id = $1", [id])).rowCount).toBe(0);
    expect((await su.query("select 1 from app.mcp_server_tools where server_id = $1", [id])).rowCount).toBe(
      0,
    );
    expect((await su.query("select 1 from app.bot_tool_grants where source_id = $1", [id])).rowCount).toBe(0);
    expect(
      (await su.query("select 1 from app.secrets where id = any($1::uuid[])", [secretIds])).rowCount,
    ).toBe(0);
    const changes = await cellEvents("cell.config.changed");
    expect(changes.length).toBe(changesBefore + 1);
    expect(changes.at(-1)).toMatchObject({ reason: "tools.updated", agentId: null });
    expect((await audits("mcp.server.deleted")).at(-1)).toMatchObject({ resource_id: id });
    expect((await admin.request("GET", `/api/v1/mcp-servers/${id}`)).status).toBe(404);
  });
});

// ---------------------------------------------------------------- Task 3: probe → catalog → grants → policy

const FAKE_SERVER = fileURLToPath(new URL("../../../../../infra/fake-model/server.mjs", import.meta.url));
const FAKE_TOKEN = "fake-mcp-int-token";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/** What the cell does in a probe, against the real fake MCP server: initialize, initialized, tools/list. */
async function probeFakeMcp(base: string): Promise<NonNullable<AgentChannelMcpProbeResult["tools"]>> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${FAKE_TOKEN}`,
  };
  const init = await fetch(`${base}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "ocw-int", version: "1" },
      },
    }),
  });
  expect(init.status).toBe(200);
  const session = init.headers.get("mcp-session-id") as string;
  const withSession = { ...headers, "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" };
  await fetch(`${base}/mcp`, {
    method: "POST",
    headers: withSession,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  const list = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: withSession,
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  });
  const body = (await list.json()) as Json;
  return (body.result.tools as Json[]).map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    annotations: {
      readOnlyHint: t.annotations?.readOnlyHint,
      destructiveHint: t.annotations?.destructiveHint,
    },
  }));
}

const mentionsFor = async (agentId: string) =>
  (
    await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'agent'->>'id' = $2 order by seq",
      [`cell:${orgId}`, agentId],
    )
  ).rows.map((r) => r.payload as Json);

async function turnFor(agentId: string, messageId: string): Promise<Json> {
  const ev = (await mentionsFor(agentId)).at(-1);
  expect(ev?.message.id).toBe(messageId);
  return ev?.turn as Json;
}

const say = async (c: TestClient, conversationId: string, body: string, mentions: Json[] = []) => {
  await finishFixtureTurns(stack, su, conversationId);
  return (await ok(c.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body, mentions })))
    .id as string;
};

describe("probe results become policy-capped bot capabilities (BOT-10, SC6)", () => {
  let fake: ChildProcess;
  let fakeBase: string;
  let notes: Json;
  let safe: string;
  let echoName: string;
  let noteName: string;
  let samBotId: string;
  let samDmId: string;
  let teamBotId: string;
  let channelId: string;

  const latestProbe = async () =>
    (await cellEvents("mcp.probe")).filter((p) => p.serverId === notes.id).at(-1);
  const record = (r: AgentChannelMcpProbeResult) =>
    asTenant<{ applied: boolean }>((tx) => recordProbeResult(stack.built.core, tx, r));
  const view = async (c: TestClient, botId: string) =>
    ok(c.request("GET", `/api/v1/agents/${botId}/capabilities`));
  const toolOf = (v: Json, name: string) => (v.tools as Json[]).find((t) => t.tool === name);

  beforeAll(async () => {
    const port = await freePort();
    fake = spawn(process.execPath, [FAKE_SERVER], {
      env: { ...process.env, PORT: String(port), FAKE_MCP_TOKEN: FAKE_TOKEN },
      stdio: "ignore",
    });
    fakeBase = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
      const up = await fetch(`${fakeBase}/health`).then(
        (r) => r.ok,
        () => false,
      );
      if (up) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    notes = await ok(
      admin.request("POST", "/api/v1/mcp-servers", {
        name: "Notes",
        transport: "streamable-http",
        url: "http://fake-model:18999/mcp",
        headers: [{ name: "Authorization", value: `Bearer ${SECRET}` }],
      }),
    );
    safe = notes.safeName;
    echoName = `${safe}__echo`;
    noteName = `${safe}__write_note`;
    const personal = await ok(sam.request("POST", "/api/v1/agents/personal", {}));
    samBotId = personal.agent.id;
    samDmId = personal.dmId;
    const team = await ok(
      admin.request("POST", "/api/v1/agents", {
        name: "Scribe",
        instructions: "You are Scribe.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    );
    teamBotId = team.id;
    channelId = (await ok(admin.request("POST", "/api/v1/channels", { name: "notes" }))).id;
  });

  afterAll(() => {
    fake?.kill();
  });

  it("a failed probe stores a redacted reason; the tools stay unusable", async () => {
    const probe = await latestProbe();
    const res = await record({
      probeId: probe?.probeId,
      serverId: notes.id,
      ok: false,
      error: `401 Unauthorized for Authorization: Bearer ${SECRET}`,
    });
    expect(res).toEqual({ applied: true });
    const s = await ok(admin.request("GET", `/api/v1/mcp-servers/${notes.id}`));
    expect(s).toMatchObject({ status: "error", tools: [] });
    expect(s.statusDetail).toContain("[redacted]");
    expect(s.statusDetail).not.toContain(SECRET);
    expect((await audits("mcp.server.probed")).at(-1)?.metadata).toEqual({ ok: false, toolCount: 0 });
  });

  it("the fake MCP's tool list, recorded: ready, two catalog entries named <safe>__<tool>", async () => {
    await ok(admin.request("POST", `/api/v1/mcp-servers/${notes.id}/probe`));
    const probe = await latestProbe();
    const tools = await probeFakeMcp(fakeBase);
    expect(tools.map((t) => t.name)).toEqual(["echo", "write_note"]);
    const changes = (await cellEvents("cell.config.changed")).length;
    expect(await record({ probeId: probe?.probeId, serverId: notes.id, ok: true, tools })).toEqual({
      applied: true,
    });

    const s = await ok(admin.request("GET", `/api/v1/mcp-servers/${notes.id}`));
    expect(s.status).toBe("ready");
    expect(s.statusDetail).toBeNull();
    expect(s.probedAt).not.toBeNull();
    expect(s.tools).toEqual([
      {
        name: "echo",
        openclawName: echoName,
        title: "Echo",
        description: expect.any(String),
        readOnly: true,
        destructive: false,
      },
      {
        name: "write_note",
        openclawName: noteName,
        title: "Write note",
        description: expect.any(String),
        readOnly: false,
        destructive: true,
      },
    ]);
    const rows = (
      await su.query(
        "select name, openclaw_name, read_only, destructive from app.mcp_server_tools where server_id = $1 order by name",
        [notes.id],
      )
    ).rows;
    expect(rows).toEqual([
      { name: "echo", openclaw_name: echoName, read_only: true, destructive: false },
      { name: "write_note", openclaw_name: noteName, read_only: false, destructive: true },
    ]);
    expect((await audits("mcp.server.probed")).at(-1)?.metadata).toEqual({ ok: true, toolCount: 2 });
    expect((await cellEvents("cell.config.changed")).length).toBe(changes + 1);
  });

  it("a stale probe report (not the newest probe) is ignored", async () => {
    const res = await record({ probeId: randomUUID(), serverId: notes.id, ok: true, tools: [] });
    expect(res).toEqual({ applied: false });
    expect((await ok(admin.request("GET", `/api/v1/mcp-servers/${notes.id}`))).tools).toHaveLength(2);
  });

  it("Sam grants echo to his personal bot: personal_policy until the admin allows the server for personal bots", async () => {
    const patched = await ok(
      sam.request("PATCH", `/api/v1/agents/${samBotId}/capabilities`, {
        tools: [{ sourceKind: "mcp", sourceId: notes.id, tool: echoName }],
      }),
    );
    expect(toolOf(patched, echoName)).toMatchObject({
      sourceName: "Notes",
      granted: true,
      effective: false,
      reason: "personal_policy",
      sideEffecting: false,
    });
    const blocked = await say(sam, samDmId, "Echo?");
    expect((await turnFor(samBotId, blocked)).tools).not.toContain(echoName);

    await ok(admin.request("PATCH", `/api/v1/mcp-servers/${notes.id}`, { personalAllowed: true }));
    expect(toolOf(await view(sam, samBotId), echoName)).toMatchObject({ effective: true, reason: null });
    const allowed = await say(sam, samDmId, "Echo now?");
    const turn = await turnFor(samBotId, allowed);
    expect(turn.tools).toContain(echoName);
    expect(turn.toolFlags[echoName]).toEqual({ untrustedOutput: true, sideEffecting: false });

    // The cell's toolFilter.include now names echo (raw MCP name), never write_note (granted nowhere).
    const cell = await asTenant<Json[]>((tx) => cellMcpServers(stack.built.core, tx));
    expect(cell.find((c) => c.id === notes.id)?.tools).toEqual(["echo"]);
  });

  it("write_note on a team bot is side-effecting unless the server is trusted for chained calls", async () => {
    await ok(
      admin.request("PATCH", `/api/v1/agents/${teamBotId}/capabilities`, {
        tools: [{ sourceKind: "mcp", sourceId: notes.id, tool: noteName }],
      }),
    );
    const mention = [{ kind: "agent", id: teamBotId }];
    const first = await say(admin, channelId, "@scribe note this", mention);
    const turn = await turnFor(teamBotId, first);
    // 07.5-08: the admin may start Work Zone sessions, so the Work Zone proposal tools follow the card tool.
    expect(turn.tools).toEqual([
      "ocw_agent_card",
      "ocw_work_zone_projects",
      "ocw_start_work_zone",
      "ocw_automation_propose",
      noteName,
      // 07.17.1.1.2 (PD-07): the task tools come after every catalog tool.
      "ocw_task_start",
      "ocw_task_continue",
      "ocw_task_finish",
      // 07.24-08 (D-10, D-31): then `ocw_ask`, on every turn with a human to ask.
      "ocw_ask",
      "ocw_react",
      // 07.25-16 (D-06, D-46): then `ocw_file_send`, on every turn the bot replies in.
      "ocw_file_send",
      // 07.26-10 (D-22, D-25): then the system-skill reader and the connector finder, on every bot.
      "ocw_skill_read",
      "ocw_connector_find",
      // 07.41-02 (D-01): then the connect tool, on every bot.
      "ocw_connect",
      "ocw_api_draft",
      // 07.41-13 (D-01): then the connections tool, on every bot.
      "ocw_connections",
      // 07.27-10 (D-11): then the skill drafter, on every bot.
      "ocw_skill_draft",
      "ocw_search",
      "ocw_recall",
      "ocw_memory_search",
      "ocw_mission_propose",
    ]);
    expect(turn.toolFlags[noteName]).toEqual({ untrustedOutput: true, sideEffecting: true });

    await ok(admin.request("PATCH", `/api/v1/mcp-servers/${notes.id}`, { trustedChaining: true }));
    try {
      const trusted = await say(admin, channelId, "@scribe and this", mention);
      expect((await turnFor(teamBotId, trusted)).toolFlags[noteName]).toEqual({
        untrustedOutput: true,
        sideEffecting: false,
      });
    } finally {
      await ok(admin.request("PATCH", `/api/v1/mcp-servers/${notes.id}`, { trustedChaining: false }));
    }
    const cell = await asTenant<Json[]>((tx) => cellMcpServers(stack.built.core, tx));
    expect(cell.find((c) => c.id === notes.id)?.tools).toEqual(["echo", "write_note"]);
  });

  it("an admin denies one MCP tool to Sam through the rules API: denied_for_you, absent from his turn", async () => {
    const created = await ok(
      admin.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: samId,
        permission: "bot.tool.use",
        tool: echoName,
        effect: "deny",
      }),
    );
    expect(created).toMatchObject({ permission: "bot.tool.use", tool: echoName, effect: "deny" });
    try {
      expect(toolOf(await view(sam, samBotId), echoName)).toMatchObject({
        granted: true,
        effective: false,
        reason: "denied_for_you",
      });
      const denied = await say(sam, samDmId, "Echo again?");
      expect((await turnFor(samBotId, denied)).tools).not.toContain(echoName);
    } finally {
      await ok(admin.request("DELETE", `/api/v1/permission-rules/${created.id}`));
    }
    const back = await say(sam, samDmId, "Echo once more?");
    expect((await turnFor(samBotId, back)).tools).toContain(echoName);
  });

  it("a later probe without echo deletes the tool and every grant of it", async () => {
    await ok(admin.request("POST", `/api/v1/mcp-servers/${notes.id}/probe`));
    const probe = await latestProbe();
    const tools = (await probeFakeMcp(fakeBase)).filter((t) => t.name !== "echo");
    expect(await record({ probeId: probe?.probeId, serverId: notes.id, ok: true, tools })).toEqual({
      applied: true,
    });

    const s = await ok(admin.request("GET", `/api/v1/mcp-servers/${notes.id}`));
    expect(s.tools.map((t: Json) => t.openclawName)).toEqual([noteName]);
    expect(
      (
        await su.query("select 1 from app.bot_tool_grants where source_id = $1 and tool_name = $2", [
          notes.id,
          echoName,
        ])
      ).rowCount,
    ).toBe(0);
    // The team bot's write_note grant survives.
    expect(
      (
        await su.query("select 1 from app.bot_tool_grants where source_id = $1 and tool_name = $2", [
          notes.id,
          noteName,
        ])
      ).rowCount,
    ).toBe(1);
    expect(toolOf(await view(sam, samBotId), echoName)).toBeUndefined();
    expect((await audits("mcp.server.probed")).at(-1)?.metadata).toEqual({
      ok: true,
      toolCount: 1,
      removedTools: [echoName],
    });
    const next = await say(sam, samDmId, "Echo gone?");
    expect((await turnFor(samBotId, next)).tools).not.toContain(echoName);
  });
});

// ---------------------------------------------------------------- Phase 07.4-06: connector auth modes (D-01, CONN-01)

const CANARY = "CLIENT-SECRET-CANARY";
const CRM = {
  name: "Acme CRM",
  transport: "streamable-http",
  url: "https://mcp.example.com/mcp",
  authMode: "per_member_oauth",
  oauthScopes: ["crm.read", "crm.write"],
  oauthClient: { issuer: "https://auth.example.com", clientId: "ocw-production", clientSecret: CANARY },
};

describe("per-member connectors on the registry (07.4-06 tracer, D-01, C-01)", () => {
  let crmId: string;

  it("an admin registers a per-member OAuth connector: mode, scopes and the pre-registered client; the secret is sealed and write-only", async () => {
    const probesBefore = (await cellEvents("mcp.probe")).length;
    const body = await ok(admin.request("POST", "/api/v1/mcp-servers", CRM));
    crmId = body.id;
    expect(body).toMatchObject({
      name: "Acme CRM",
      authMode: "per_member_oauth",
      headers: [],
      status: "pending",
      oauthScopes: ["crm.read", "crm.write"],
      oauthStatus: "ready",
      oauthClients: [
        {
          issuer: "https://auth.example.com",
          clientId: "ocw-production",
          hasSecret: true,
          method: "pre_registered",
        },
      ],
      memberHeaderName: null,
      memberHeaderPrefix: null,
      memberConnections: 0,
    });
    // The cell is never asked to probe it.
    expect((await cellEvents("mcp.probe")).length).toBe(probesBefore);

    const list = await ok(admin.request("GET", "/api/v1/mcp-servers"));
    expect(list.oauth).toEqual({
      redirectUri: "http://localhost:4999/api/v1/connectors/oauth/callback",
      clientMetadataUrl: null,
      oauthAvailable: true,
    });
    const listed = (list.servers as Json[]).find((s) => s.id === crmId);
    expect(listed).toMatchObject({ authMode: "per_member_oauth", oauthClients: [{ hasSecret: true }] });
    const one = await ok(admin.request("GET", `/api/v1/mcp-servers/${crmId}`));
    expect(one.oauthClients).toEqual(body.oauthClients);
    expect(JSON.stringify([body, list, one])).not.toContain(CANARY);

    const client = (
      await su.query(
        "select issuer, client_id, client_secret_id, method from app.connector_oauth_clients where server_id = $1",
        [crmId],
      )
    ).rows as Json[];
    expect(client).toHaveLength(1);
    expect(client[0]).toMatchObject({ issuer: "https://auth.example.com", method: "pre_registered" });
    const secret = (
      await su.query("select kind, ciphertext from app.secrets where id = $1", [client[0]?.client_secret_id])
    ).rows[0] as Json;
    expect(secret.kind).toBe("mcp_credential");
    expect(secret.ciphertext).not.toContain(CANARY);
    const stored = (
      await su.query("select auth_mode, oauth_scopes, headers from app.mcp_servers where id = $1", [crmId])
    ).rows[0] as Json;
    expect(stored).toEqual({
      auth_mode: "per_member_oauth",
      oauth_scopes: ["crm.read", "crm.write"],
      headers: [],
    });

    expect((await audits("mcp.server.created")).at(-1)?.metadata).toMatchObject({
      name: "Acme CRM",
      authMode: "per_member_oauth",
      preRegisteredClient: true,
    });
    const allAudits = (
      await su.query("select metadata from app.audit_events where organization_id = $1", [orgId])
    ).rows;
    expect(JSON.stringify(allAudits)).not.toContain(CANARY);
    expect(logLines.join("\n")).not.toContain(CANARY);
  });

  it("the cell snapshot never carries it, enabled or not", async () => {
    const cell = await asTenant<Json[]>((tx) => cellMcpServers(stack.built.core, tx));
    expect(cell.map((s) => s.id)).not.toContain(crmId);
    expect(cell.length).toBeGreaterThan(0);
  });

  it("without HTTPS (a plain-http LAN URL) the list says member sign-in is unavailable and the connector reads https_required", async () => {
    const env = stack.built.core.env;
    const before = env.OCW_PUBLIC_API_URL;
    env.OCW_PUBLIC_API_URL = "http://ocw.lan:4000";
    try {
      const list = await ok(admin.request("GET", "/api/v1/mcp-servers"));
      expect(list.oauth).toEqual({
        redirectUri: "http://ocw.lan:4000/api/v1/connectors/oauth/callback",
        clientMetadataUrl: null,
        oauthAvailable: false,
      });
      expect((list.servers as Json[]).find((s) => s.id === crmId)?.oauthStatus).toBe("https_required");
    } finally {
      env.OCW_PUBLIC_API_URL = before;
    }
  });
});

// ---------------------------------------------------------------- 07.4-06 Task 2: the registry's rules under every edit

/** A sealed-looking member credential (the connectors module seals real ones; only its existence matters here). */
async function seedConnection(org: string, userId: string, serverId: string): Promise<string> {
  const secret = (
    await su.query(
      `insert into app.secrets (organization_id, name, kind, ciphertext, iv, tag)
       values ($1, 'member connector credential', 'connector_credential', 'c', 'i', 't') returning id`,
      [org],
    )
  ).rows[0].id as string;
  // The member's own default account, with the method the server's mode takes (a per-member key server holds keys).
  const mode = (await su.query("select auth_mode from app.mcp_servers where id = $1", [serverId])).rows[0]
    ?.auth_mode;
  if (mode === "org_secret") throw new Error("an organization-secret server holds no member account");
  await insertConnectorAccount(su, {
    organization_id: org,
    server_id: serverId,
    custody: "member",
    owner_user_id: userId,
    method: mode === "per_member_secret" ? "secret" : "oauth",
    secret_id: secret,
  });
  return secret;
}

const rowsOf = async (sqlText: string, params: unknown[]) => (await su.query(sqlText, params)).rows as Json[];

describe("connector rules (07.4-06 Task 2, D-01, D-06, R4)", () => {
  let std: TestClient;
  let stdId: string;
  let crm: Json;
  /** Another organization's server with one member account (seeded by the memberConnections case). */
  let otherServer: string;

  beforeAll(async () => {
    [std, stdId] = await joinAs("stan@example.test", "Stan Doe", "standard");
    crm = await ok(
      admin.request("POST", "/api/v1/mcp-servers", {
        name: "Rules CRM",
        transport: "streamable-http",
        url: "https://rules.example.com/mcp",
        authMode: "per_member_oauth",
        oauthClient: {
          issuer: "https://auth.rules.example",
          clientId: "ocw",
          clientSecret: "rules-client-secret",
        },
      }),
    );
  });

  it("refuses the modes' broken combinations, and a member key header that could smuggle a request", async () => {
    const bad = async (body: Json, code: string) => {
      const r = await admin.request("POST", "/api/v1/mcp-servers", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(codeOf(r), JSON.stringify(body)).toBe(code);
    };
    const base = { name: "Bad", transport: "streamable-http", url: "https://bad.example.com/mcp" };
    await bad(
      { name: "Bad", transport: "sandboxed-stdio", sandboxServer: "x", authMode: "per_member_oauth" },
      "validation_error",
    );
    await bad(
      { ...base, authMode: "per_member_oauth", headers: [{ name: "Authorization", value: "Bearer x" }] },
      "validation_error",
    );
    await bad({ ...base, authMode: "per_member_secret" }, "validation_error");
    await bad({ ...base, oauthScopes: ["crm.read"] }, "validation_error");
    // isAllowedInjectionHeader (contracts) plus the transport's reserved headers, checked by the API (ledger 178).
    for (const header of [
      "Cookie",
      "Host",
      "Proxy-Authorization",
      "Transfer-Encoding",
      "Mcp-Session-Id",
      "Content-Type",
    ]) {
      await bad(
        { ...base, authMode: "per_member_secret", memberHeaderName: header },
        "member_header_forbidden",
      );
    }
    await bad({ ...base, authMode: "per_member_oauth", oauthScopes: ['crm"read'] }, "invalid_scope");
    const r = await admin.request("PATCH", `/api/v1/mcp-servers/${crm.id}`, {
      authMode: "per_member_secret",
      memberHeaderName: "Cookie",
    });
    expect(r.status).toBe(400);
    expect(codeOf(r)).toBe("member_header_forbidden");
    // A PATCH without authMode is checked against the stored mode.
    const headerOnOauth = await admin.request("PATCH", `/api/v1/mcp-servers/${crm.id}`, {
      memberHeaderName: "X-Key",
    });
    expect(codeOf(headerOnOauth)).toBe("member_header_not_allowed");
    const orgHeaders = await admin.request("PATCH", `/api/v1/mcp-servers/${crm.id}`, {
      headers: [{ name: "Authorization", value: "Bearer x" }],
    });
    expect(codeOf(orgHeaders)).toBe("headers_not_allowed");
    // Nothing was stored for the refused requests.
    expect((await rowsOf("select 1 from app.mcp_servers where name = 'Bad'", [])).length).toBe(0);
  });

  it("a stdio sandbox server cannot switch to a member mode", async () => {
    const env = stack.built.core.env;
    env.OCW_MCP_SANDBOX_URL = "http://mcp-sandbox:8080/";
    env.OCW_MCP_SANDBOX_SERVERS = ["everything"];
    try {
      const stdio = await ok(
        admin.request("POST", "/api/v1/mcp-servers", {
          name: "Stdio rules",
          transport: "sandboxed-stdio",
          sandboxServer: "everything",
        }),
      );
      const r = await admin.request("PATCH", `/api/v1/mcp-servers/${stdio.id}`, {
        authMode: "per_member_oauth",
      });
      expect(r.status).toBe(400);
      expect(codeOf(r)).toBe("per_member_needs_remote");
      await ok(admin.request("DELETE", `/api/v1/mcp-servers/${stdio.id}`));
    } finally {
      env.OCW_MCP_SANDBOX_URL = null;
      env.OCW_MCP_SANDBOX_SERVERS = [];
    }
  });

  it("a standard member gets 403 mcp.manage on every route (resolver)", async () => {
    const calls: Array<[string, string, unknown?]> = [
      ["GET", "/api/v1/mcp-servers"],
      ["POST", "/api/v1/mcp-servers", { ...CRM, name: "Stan's" }],
      ["GET", `/api/v1/mcp-servers/${crm.id}`],
      ["PATCH", `/api/v1/mcp-servers/${crm.id}`, { authMode: "org_secret", clearConnections: true }],
      ["DELETE", `/api/v1/mcp-servers/${crm.id}?clearConnections=true`],
      ["POST", `/api/v1/mcp-servers/${crm.id}/probe`],
    ];
    for (const [method, path, body] of calls) {
      const r = await std.request(method as "GET", path, body);
      expect(r.status, `${method} ${path}`).toBe(403);
      expect((r.body as Json).error.details).toMatchObject({ permission: "mcp.manage" });
    }
    expect((await getMcpServer_(crm.id)).authMode).toBe("per_member_oauth");
  });

  it("memberConnections counts this organization's connections only, and is 0 for organization-secret servers (R4)", async () => {
    await seedConnection(orgId, samId, crm.id);
    await seedConnection(orgId, stdId, crm.id);
    // Another organization's row pointing at this server (database FKs ignore RLS): never counted, never touched.
    const orgB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
      orgB,
      `other-${orgB}`,
    ]);
    // The account model refuses such a row outright: an account's server is always one of its own organization's.
    await expect(seedConnection(orgB, randomUUID(), crm.id)).rejects.toThrow(
      /connector_accounts_mcp_server_fk/u,
    );
    // The other organization's own account, on its own server: never counted here, never touched by this one's edits.
    otherServer = randomUUID();
    await su.query(
      `insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, status, auth_mode)
       values ($1, $2, 'Rules CRM', 'rules_crm', 'streamable-http', 'https://rules.example.com/mcp', 'ready',
         'per_member_oauth')`,
      [otherServer, orgB],
    );
    await seedConnection(orgB, randomUUID(), otherServer);
    const list = await ok(admin.request("GET", "/api/v1/mcp-servers"));
    const byId = new Map((list.servers as Json[]).map((s) => [s.id, s]));
    expect(byId.get(crm.id)?.memberConnections).toBe(2);
    for (const s of list.servers as Json[])
      if (s.authMode === "org_secret") expect(s.memberConnections).toBe(0);
    expect((await ok(admin.request("GET", `/api/v1/mcp-servers/${crm.id}`))).memberConnections).toBe(2);
  });

  it("switching away from member sign-in refuses with the count, then clears every connection and its secret on confirmation", async () => {
    const before = await rowsOf(
      "select secret_id from app.connector_accounts where custody = 'member' and server_id = $1 and organization_id = $2",
      [crm.id, orgId],
    );
    expect(before).toHaveLength(2);
    const refused = await admin.request("PATCH", `/api/v1/mcp-servers/${crm.id}`, { authMode: "org_secret" });
    expect(refused.status).toBe(409);
    expect((refused.body as Json).error).toMatchObject({ code: "connections_exist", details: { count: 2 } });
    expect((await getMcpServer_(crm.id)).authMode).toBe("per_member_oauth");
    expect(
      (
        await rowsOf(
          "select 1 from app.connector_accounts where custody = 'member' and server_id = $1 and organization_id = $2",
          [crm.id, orgId],
        )
      ).length,
    ).toBe(2);

    const clientSecretIds = (
      await rowsOf("select client_secret_id from app.connector_oauth_clients where server_id = $1", [crm.id])
    ).map((r) => r.client_secret_id);
    const switched = await ok(
      admin.request("PATCH", `/api/v1/mcp-servers/${crm.id}`, {
        authMode: "org_secret",
        clearConnections: true,
      }),
    );
    expect(switched).toMatchObject({
      authMode: "org_secret",
      memberConnections: 0,
      oauthClients: [],
      oauthScopes: null,
      oauthStatus: null,
      status: "probing",
    });
    expect(
      (
        await rowsOf(
          "select 1 from app.connector_accounts where custody = 'member' and server_id = $1 and organization_id = $2",
          [crm.id, orgId],
        )
      ).length,
    ).toBe(0);
    const gone = [...before.map((r) => r.secret_id), ...clientSecretIds];
    expect((await rowsOf("select 1 from app.secrets where id = any($1::uuid[])", [gone])).length).toBe(0);
    const cleared = await audits("connector.connections_cleared");
    expect(cleared.at(-1)).toMatchObject({
      resource_id: crm.id,
      metadata: { serverId: crm.id, count: 2, reason: "mode_changed" },
    });
    expect((await audits("mcp.server.updated")).at(-1)?.metadata).toMatchObject({
      authMode: "org_secret",
      previousAuthMode: "per_member_oauth",
    });
    // The other organization's account is out of reach of this transaction (RLS): no account of another organization
    // ever names this server, and the cleanup still finds exactly that organization's own one.
    expect(
      (
        await rowsOf("select 1 from app.connector_accounts where server_id = $1 and organization_id <> $2", [
          crm.id,
          orgId,
        ])
      ).length,
    ).toBe(0);
    expect(
      (await su.query("delete from app.connector_accounts where server_id = $1 returning 1", [otherServer]))
        .rowCount,
    ).toBe(1);
  });

  it("switching between the two member modes needs the confirmation too; with no members it just switches", async () => {
    const svc = await ok(
      admin.request("POST", "/api/v1/mcp-servers", {
        name: "Two modes",
        transport: "streamable-http",
        url: "https://two.example.com/mcp",
        authMode: "per_member_oauth",
        oauthScopes: ["a"],
      }),
    );
    await seedConnection(orgId, samId, svc.id);
    const refused = await admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, {
      authMode: "per_member_secret",
      memberHeaderName: "X-Api-Key",
    });
    expect(refused.status).toBe(409);
    expect((refused.body as Json).error.details).toEqual({ count: 1 });
    const switched = await ok(
      admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, {
        authMode: "per_member_secret",
        memberHeaderName: "X-Api-Key",
        memberHeaderPrefix: "Token ",
        clearConnections: true,
      }),
    );
    expect(switched).toMatchObject({
      authMode: "per_member_secret",
      memberHeaderName: "X-Api-Key",
      memberHeaderPrefix: "Token ",
      oauthScopes: null,
      memberConnections: 0,
      status: "pending",
    });
    // Back to sign-in with nobody connected: no confirmation needed.
    const back = await ok(
      admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, { authMode: "per_member_oauth" }),
    );
    expect(back).toMatchObject({
      authMode: "per_member_oauth",
      memberHeaderName: null,
      memberHeaderPrefix: null,
    });
    await ok(admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}`));
  });

  it("DELETE with members refuses, then removes the server, its connections, their secrets and its client secrets", async () => {
    const svc = await ok(
      admin.request("POST", "/api/v1/mcp-servers", {
        name: "Doomed",
        transport: "sse",
        url: "https://doomed.example.com/sse",
        authMode: "per_member_oauth",
        oauthClient: {
          issuer: "https://auth.doomed.example",
          clientId: "ocw",
          clientSecret: "doomed-secret",
        },
      }),
    );
    const memberSecrets = [
      await seedConnection(orgId, samId, svc.id),
      await seedConnection(orgId, stdId, svc.id),
    ];
    const [client] = await rowsOf(
      "select client_secret_id from app.connector_oauth_clients where server_id = $1",
      [svc.id],
    );
    const refused = await admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}`);
    expect(refused.status).toBe(409);
    expect((refused.body as Json).error).toMatchObject({ code: "connections_exist", details: { count: 2 } });
    expect((await rowsOf("select 1 from app.mcp_servers where id = $1", [svc.id])).length).toBe(1);

    expect(await ok(admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}?clearConnections=true`))).toEqual({
      ok: true,
    });
    expect((await rowsOf("select 1 from app.mcp_servers where id = $1", [svc.id])).length).toBe(0);
    expect(
      (
        await rowsOf("select 1 from app.connector_accounts where custody = 'member' and server_id = $1", [
          svc.id,
        ])
      ).length,
    ).toBe(0);
    expect(
      (await rowsOf("select 1 from app.connector_oauth_clients where server_id = $1", [svc.id])).length,
    ).toBe(0);
    expect(
      (
        await rowsOf("select 1 from app.secrets where id = any($1::uuid[])", [
          [...memberSecrets, client?.client_secret_id],
        ])
      ).length,
    ).toBe(0);
    expect((await audits("connector.connections_cleared")).at(-1)).toMatchObject({
      resource_id: svc.id,
      metadata: { serverId: svc.id, count: 2, reason: "server_deleted" },
    });
  });

  it("oauthClient null removes the pre-registered client and its secret; a new client replaces the old one", async () => {
    const svc = await ok(
      admin.request("POST", "/api/v1/mcp-servers", {
        name: "Clients",
        transport: "streamable-http",
        url: "https://clients.example.com/mcp",
        authMode: "per_member_oauth",
        oauthClient: { issuer: "https://a.example", clientId: "one", clientSecret: "first-client-secret" },
      }),
    );
    const [first] = await rowsOf(
      "select client_secret_id from app.connector_oauth_clients where server_id = $1",
      [svc.id],
    );
    const replaced = await ok(
      admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, {
        oauthClient: { issuer: "https://b.example", clientId: "two" },
      }),
    );
    expect(replaced.oauthClients).toEqual([
      { issuer: "https://b.example", clientId: "two", hasSecret: false, method: "pre_registered" },
    ]);
    expect((await rowsOf("select 1 from app.secrets where id = $1", [first?.client_secret_id])).length).toBe(
      0,
    );
    // 07.4-10's view of the clients: the secret stays a reference.
    expect(await asTenant<Json[]>((tx) => oauthClientsOf(tx, svc.id))).toEqual([
      { issuer: "https://b.example", clientId: "two", clientSecretId: null, method: "pre_registered" },
    ]);
    // An admin's new client answers a needs_client status.
    await asTenant((tx) => setOAuthStatus(tx, svc.id, "needs_client"));
    expect((await ok(admin.request("GET", `/api/v1/mcp-servers/${svc.id}`))).oauthStatus).toBe(
      "needs_client",
    );
    const fixed = await ok(
      admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, {
        oauthClient: { issuer: "https://b.example", clientId: "two", clientSecret: "third-client-secret" },
      }),
    );
    expect(fixed).toMatchObject({ oauthStatus: "ready", oauthClients: [{ hasSecret: true }] });
    const removed = await ok(admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, { oauthClient: null }));
    expect(removed.oauthClients).toEqual([]);
    expect(
      (await rowsOf("select 1 from app.connector_oauth_clients where server_id = $1", [svc.id])).length,
    ).toBe(0);
    expect((await audits("mcp.server.updated")).at(-1)?.metadata.changed).toEqual(["oauthClient"]);
    expect(JSON.stringify(await audits("mcp.server.updated"))).not.toMatch(/client-secret/);
    await ok(admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}`));
  });

  it("a per-member connector is never probed by the cell: the admin probe refuses and a cell report is ignored", async () => {
    const svc = await ok(
      admin.request("POST", "/api/v1/mcp-servers", {
        name: "No cell probe",
        transport: "streamable-http",
        url: "https://nocell.example.com/mcp",
        authMode: "per_member_secret",
        memberHeaderName: "X-Api-Key",
      }),
    );
    const r = await admin.request("POST", `/api/v1/mcp-servers/${svc.id}/probe`);
    expect(r.status).toBe(409);
    expect(codeOf(r)).toBe("member_connector");
    const res = await asTenant<Json>((tx) =>
      recordProbeResult(stack.built.core, tx, {
        probeId: randomUUID(),
        serverId: svc.id,
        ok: true,
        tools: [],
      }),
    );
    expect(res).toEqual({ applied: false });
    // Toggling it on for bots does not ask the cell either.
    const probes = (await cellEvents("mcp.probe")).length;
    await ok(admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, { orgEnabled: false }));
    await ok(admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, { orgEnabled: true }));
    expect((await cellEvents("mcp.probe")).length).toBe(probes);
    await ok(admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}`));
  });

  it("replaceServerTools (the API-side probe): input schemas, OpenClaw names, removed tools lose their grants, ready, audited; the catalog carries authMode", async () => {
    const svc = await ok(
      admin.request("POST", "/api/v1/mcp-servers", {
        name: "Probed by members",
        transport: "streamable-http",
        url: "https://members.example.com/mcp",
        authMode: "per_member_secret",
        memberHeaderName: "Authorization",
        memberHeaderPrefix: "Bearer ",
      }),
    );
    const schema = { type: "object", properties: { q: { type: "string" } }, required: ["q"] };
    const huge = { type: "object", description: "x".repeat(17 * 1024) };
    const changes = (await cellEvents("cell.config.changed")).length;
    const first = await asTenant<Json>((tx) =>
      replaceServerTools(stack.built.core, tx, svc.id, [
        {
          name: "search",
          title: "Search",
          description: "Finds records",
          readOnly: true,
          destructive: false,
          inputSchema: schema,
        },
        { name: "update", readOnly: false, destructive: true, inputSchema: huge },
      ]),
    );
    expect(first).toEqual({ toolCount: 2, removedTools: [] });
    const s = await ok(admin.request("GET", `/api/v1/mcp-servers/${svc.id}`));
    expect(s.status).toBe("ready");
    expect(s.tools).toEqual([
      {
        name: "search",
        openclawName: `${svc.safeName}__search`,
        title: "Search",
        description: "Finds records",
        readOnly: true,
        destructive: false,
        inputSchema: schema,
      },
      {
        name: "update",
        openclawName: `${svc.safeName}__update`,
        title: null,
        description: null,
        readOnly: false,
        destructive: true,
      },
    ]);
    expect((await cellEvents("cell.config.changed")).length).toBe(changes + 1);

    // Granted to a team bot: the capability rules are the same as for any MCP server.
    const team = await ok(
      admin.request("POST", "/api/v1/agents", {
        name: "Member-account bot",
        instructions: "You are a test bot.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    );
    const view = await ok(
      admin.request("PATCH", `/api/v1/agents/${team.id}/capabilities`, {
        tools: [
          { sourceKind: "mcp", sourceId: svc.id, tool: `${svc.safeName}__search` },
          { sourceKind: "mcp", sourceId: svc.id, tool: `${svc.safeName}__update` },
        ],
      }),
    );
    expect((view.tools as Json[]).find((t) => t.tool === `${svc.safeName}__search`)).toMatchObject({
      granted: true,
      effective: true,
      reason: null,
    });
    const catalog = await asTenant<Json[]>((tx) => loadCatalog(tx));
    expect(catalog.find((c) => c.sourceId === svc.id)).toMatchObject({
      authMode: "per_member_secret",
      status: "ready",
    });
    expect(catalog.find((c) => c.sourceId === crm.id)?.authMode).toBe("org_secret");

    // A later probe without `update`: the tool and its grant go; audited with the removed name.
    const second = await asTenant<Json>((tx) =>
      replaceServerTools(stack.built.core, tx, svc.id, [
        { name: "search", readOnly: true, destructive: false },
      ]),
    );
    expect(second).toEqual({ toolCount: 1, removedTools: [`${svc.safeName}__update`] });
    expect(
      (await rowsOf("select tool_name from app.bot_tool_grants where source_id = $1", [svc.id])).map(
        (r) => r.tool_name,
      ),
    ).toEqual([`${svc.safeName}__search`]);
    expect((await audits("mcp.server.probed")).at(-1)).toMatchObject({
      resource_id: svc.id,
      metadata: { ok: true, toolCount: 1, removedTools: [`${svc.safeName}__update`] },
    });
    await ok(admin.request("DELETE", `/api/v1/agents/${team.id}`));
    await ok(admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}`));
  });
});

describe("cross-tenant: another organization's admin cannot read, change or delete a connector (07.4-06, T-07.4-06-05)", () => {
  let eve: TestClient;
  let target: Json;

  beforeAll(async () => {
    target = await ok(
      admin.request("POST", "/api/v1/mcp-servers", {
        name: "Tenant A connector",
        transport: "streamable-http",
        url: "https://tenant-a.example.com/mcp",
        authMode: "per_member_oauth",
        oauthClient: {
          issuer: "https://auth.tenant-a.example",
          clientId: "tenant-a-client",
          clientSecret: "tenant-a-sec",
        },
      }),
    );
    await seedConnection(orgId, samId, target.id);
    // Eve: invited into org A, then moved into her own organization as its admin.
    const [client, eveId] = await joinAs("eve@example.test", "Eve", "developer");
    eve = client;
    const orgB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Evil Corp', $2)", [
      orgB,
      `evil-corp-${orgB}`,
    ]);
    await su.query("delete from auth.member where user_id = $1", [eveId]);
    await su.query("delete from app.org_members where user_id = $1", [eveId]);
    await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
      orgB,
      eveId,
    ]);
    await su.query(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Eve', 'admin')",
      [orgB, eveId],
    );
    await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgB, eveId]);
    expect((await ok(eve.request("GET", "/api/v1/me/permissions"))).role).toBe("admin");
  });

  it("org B's admin gets 404 on GET, PATCH (incl. clearConnections) and DELETE, and org A's rows are untouched", async () => {
    const snapshot = async () => ({
      server: await rowsOf("select auth_mode, name, oauth_scopes from app.mcp_servers where id = $1", [
        target.id,
      ]),
      clients: await rowsOf(
        "select issuer, client_id, client_secret_id from app.connector_oauth_clients where server_id = $1",
        [target.id],
      ),
      connections: await rowsOf(
        "select owner_user_id as user_id, secret_id from app.connector_accounts where custody = 'member' and server_id = $1",
        [target.id],
      ),
    });
    const before = await snapshot();
    const cases: Array<[string, string, unknown?]> = [
      ["GET", `/api/v1/mcp-servers/${target.id}`],
      ["PATCH", `/api/v1/mcp-servers/${target.id}`, { name: "Pwned" }],
      ["PATCH", `/api/v1/mcp-servers/${target.id}`, { authMode: "org_secret", clearConnections: true }],
      ["PATCH", `/api/v1/mcp-servers/${target.id}`, { oauthClient: null }],
      ["DELETE", `/api/v1/mcp-servers/${target.id}?clearConnections=true`],
      ["POST", `/api/v1/mcp-servers/${target.id}/probe`],
    ];
    for (const [method, path, body] of cases) {
      const r = await eve.request(method as "GET", path, body);
      expect(r.status, `${method} ${path}`).toBe(404);
      expect(JSON.stringify(r.body)).not.toContain("tenant-a");
    }
    expect(await snapshot()).toEqual(before);
  });

  it("org B's list shows none of org A's connectors or OAuth clients", async () => {
    const list = await ok(eve.request("GET", "/api/v1/mcp-servers"));
    expect(list.servers).toEqual([]);
    expect(JSON.stringify(list)).not.toContain("tenant-a");
    expect(
      (await eve.request("PUT", "/api/v1/mcp-servers/" + target.id + "/audience", { kind: "everyone" }))
        .status,
    ).toBe(404);
    expect(
      (
        await eve.request(
          "GET",
          "/api/v1/mcp-servers/" +
            target.id +
            "/audience/impact?audience=" +
            encodeURIComponent(JSON.stringify({ kind: "everyone" })),
        )
      ).status,
    ).toBe(404);
    // Not vacuous: org A's admin sees it with its client and its member.
    const mine = await ok(admin.request("GET", `/api/v1/mcp-servers/${target.id}`));
    expect(mine).toMatchObject({ memberConnections: 1, oauthClients: [{ clientId: "tenant-a-client" }] });
  });

  it("every MCP server route (the authz registry) has an org-B case above, and org B's own create stays in org B (WINDOWS #169)", async () => {
    const covered = [
      "GET /api/v1/mcp-servers",
      "POST /api/v1/mcp-servers",
      "GET /api/v1/mcp-servers/:p/audience/impact",
      "PUT /api/v1/mcp-servers/:p/audience",
      "GET /api/v1/mcp-servers/:p",
      "PATCH /api/v1/mcp-servers/:p",
      "DELETE /api/v1/mcp-servers/:p",
      "POST /api/v1/mcp-servers/:p/probe",
    ].sort();
    const registered = [...stack.built.authz.routes.keys()]
      .filter((k) => / \/api\/v1\/mcp-servers/u.test(k))
      .map((k) => k.replace(/:[A-Za-z]+/gu, ":p"))
      .sort();
    expect(registered).toEqual(covered);
    // The one route without an id: a create always lands in the caller's own organization.
    const created = await ok(
      eve.request("POST", "/api/v1/mcp-servers", {
        name: "Evil CRM",
        transport: "streamable-http",
        url: "https://crm.evil.example/mcp",
        authMode: "per_member_secret",
        memberHeaderName: "X-Api-Key",
      }),
    );
    const placed = await rowsOf("select organization_id from app.mcp_servers where id = $1", [created.id]);
    expect(placed).toHaveLength(1);
    expect(placed[0]?.organization_id).not.toBe(orgId);
    expect(
      ((await ok(admin.request("GET", "/api/v1/mcp-servers"))).servers as Json[]).map((x) => x.id),
    ).not.toContain(created.id);
  });
});

/** Org A's tenant read, for assertions that must not go through HTTP (no request-scoped decision). */
async function getMcpServer_(id: string): Promise<Json> {
  return asTenant<Json>((tx) => getMcpServer(tx, id));
}

// ---------------------------------------------------------------- Phase 07.14-05: organization modes (D-01, D-04, D-06, D-08, D-14)

const ORG_TOKEN = "ORG-ACCESS-TOKEN-CANARY";
const ORG_CLIENT_SECRET = "ORG-CLIENT-SECRET-CANARY";

/**
 * The organization's account on a server, as the connectors module stores it (07): a sealed bundle (AAD
 * `<org>:org:connector:<server>`) and one company account of organization custody in AAD form 3. Returns the secret id.
 */
async function seedOrgConnection(
  serverId: string,
  row: {
    method: "oauth" | "client_credentials";
    status?: "connected" | "needs_reconnect";
    connectedBy: string | null;
    accountLabel?: string | null;
    clientId?: string | null;
    tokenEndpoint?: string | null;
    scopes?: string[];
    lastError?: string | null;
    lastUsedAt?: string | null;
  },
): Promise<string> {
  const secretId = await asTenant<string>((tx) =>
    stack.built.core.secrets.putSealed(tx, {
      name: "organization connector credential",
      kind: "connector_credential",
      value: JSON.stringify({ kind: row.method, accessToken: ORG_TOKEN }),
      aad: `${orgId}:org:connector:${serverId}`,
    }),
  );
  await insertConnectorAccount(su, {
    organization_id: orgId,
    server_id: serverId,
    custody: "org",
    audience_kind: "company",
    aad_form: 3,
    label: row.accountLabel ?? "Company",
    method: row.method,
    status: row.status ?? "connected",
    secret_id: secretId,
    issuer: "https://auth.org.example",
    client_id: row.clientId ?? null,
    token_endpoint: row.tokenEndpoint ?? null,
    scopes: row.scopes ?? [],
    account_label: row.accountLabel ?? null,
    last_error: row.lastError ?? null,
    created_by: row.connectedBy,
    last_used_at: row.lastUsedAt ?? null,
  });
  return secretId;
}

describe("organization modes on the registry (07.14-05)", () => {
  let adminId: string;
  let olga: TestClient;
  let signIn: Json;
  let cc: Json;

  const SIGN_IN = {
    name: "Org Drive",
    transport: "streamable-http",
    url: "https://drive.example.com/mcp",
    authMode: "org_oauth",
    oauthScopes: ["files.read", "files.read"],
    oauthUseCimd: false,
    oauthClient: {
      issuer: "https://auth.drive.example",
      clientId: "ocw-org",
      clientSecret: ORG_CLIENT_SECRET,
    },
  };
  const CC = {
    name: "Org Reports",
    transport: "sse",
    url: "https://reports.example.com/sse",
    authMode: "org_client_credentials",
    oauthScopes: ["reports.read"],
  };

  beforeAll(async () => {
    adminId = (
      await rowsOf("select user_id from app.org_members where organization_id = $1 and display_name = $2", [
        orgId,
        ADMIN.name,
      ])
    )[0]?.user_id as string;
    // Olga: invited into org A, then moved into her own organization as its admin (the 07.4 cross-tenant recipe).
    const [client, olgaId] = await joinAs("olga@example.test", "Olga", "developer");
    olga = client;
    const orgC = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other Org', $2)", [
      orgC,
      `other-org-${orgC}`,
    ]);
    await su.query("delete from auth.member where user_id = $1", [olgaId]);
    await su.query("delete from app.org_members where user_id = $1", [olgaId]);
    await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
      orgC,
      olgaId,
    ]);
    await su.query(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Olga', 'admin')",
      [orgC, olgaId],
    );
    await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgC, olgaId]);
  });

  it("an admin registers an organization sign-in server: pending, never probed by the cell, the client sealed and write-only", async () => {
    const probesBefore = (await cellEvents("mcp.probe")).length;
    signIn = await ok(admin.request("POST", "/api/v1/mcp-servers", SIGN_IN));
    expect(signIn).toMatchObject({
      name: "Org Drive",
      authMode: "org_oauth",
      headers: [],
      status: "pending",
      oauthStatus: "ready",
      oauthScopes: ["files.read"],
      oauthUseCimd: false,
      oauthClients: [
        {
          issuer: "https://auth.drive.example",
          clientId: "ocw-org",
          hasSecret: true,
          method: "pre_registered",
        },
      ],
      memberConnections: 0,
      orgConnection: null,
      authFailure: null,
    });
    expect((await cellEvents("mcp.probe")).length).toBe(probesBefore);
    const client = await rowsOf(
      "select s.kind, s.ciphertext from app.connector_oauth_clients c join app.secrets s on s.id = c.client_secret_id where c.server_id = $1",
      [signIn.id],
    );
    expect(client).toHaveLength(1);
    expect(client[0]?.kind).toBe("mcp_credential");
    expect(client[0]?.ciphertext).not.toContain(ORG_CLIENT_SECRET);
    expect((await audits("mcp.server.created")).at(-1)?.metadata).toMatchObject({
      name: "Org Drive",
      authMode: "org_oauth",
      preRegisteredClient: true,
      oauthUseCimd: false,
    });
    const allAudits = await rowsOf("select metadata from app.audit_events where organization_id = $1", [
      orgId,
    ]);
    expect(JSON.stringify([signIn, allAudits])).not.toContain(ORG_CLIENT_SECRET);
  });

  it("a client-credentials server takes scopes but no OAuth client; neither mode takes headers or the stdio sandbox", async () => {
    const probesBefore = (await cellEvents("mcp.probe")).length;
    cc = await ok(admin.request("POST", "/api/v1/mcp-servers", CC));
    expect(cc).toMatchObject({
      authMode: "org_client_credentials",
      transport: "sse",
      status: "pending",
      oauthStatus: null,
      oauthScopes: ["reports.read"],
      oauthClients: [],
      orgConnection: null,
      authFailure: null,
      memberConnections: 0,
    });
    expect((await cellEvents("mcp.probe")).length).toBe(probesBefore);
    const refused = async (body: Json) => {
      const r = await admin.request("POST", "/api/v1/mcp-servers", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    };
    await refused({ ...CC, name: "CC client", oauthClient: SIGN_IN.oauthClient });
    for (const mode of ["org_oauth", "org_client_credentials"]) {
      await refused({
        ...CC,
        name: "Headers",
        authMode: mode,
        headers: [{ name: "Authorization", value: "x" }],
      });
      await refused({
        name: "Stdio",
        transport: "sandboxed-stdio",
        sandboxServer: "everything",
        authMode: mode,
      });
    }
    expect(
      (await rowsOf("select 1 from app.mcp_servers where name in ('CC client', 'Headers', 'Stdio')", []))
        .length,
    ).toBe(0);
  });

  it("neither reaches the cell, enabled or not; their credential is never revealed and a cell report is ignored", async () => {
    const cellIds = async () =>
      (await asTenant<Json[]>((tx) => cellMcpServers(stack.built.core, tx))).map((s) => s.id);
    expect(signIn.orgEnabled).toBe(true);
    expect(await cellIds()).not.toContain(signIn.id);
    expect(await cellIds()).not.toContain(cc.id);
    await ok(admin.request("PATCH", `/api/v1/mcp-servers/${cc.id}`, { orgEnabled: false }));
    expect(await cellIds()).not.toContain(cc.id);
    await ok(admin.request("PATCH", `/api/v1/mcp-servers/${cc.id}`, { orgEnabled: true }));
    expect(await cellIds()).not.toContain(cc.id);
    // Not vacuous: the organization-headers servers are still there.
    expect((await cellIds()).length).toBeGreaterThan(0);
    for (const id of [signIn.id, cc.id]) {
      expect(await asTenant((tx) => orgSecretHeaders(stack.built.core, tx, id))).toBeNull();
      expect(
        await asTenant((tx) =>
          recordProbeResult(stack.built.core, tx, {
            probeId: randomUUID(),
            serverId: id,
            ok: true,
            tools: [],
          }),
        ),
      ).toEqual({ applied: false });
    }
  });

  it("the organization connection shows in the DTO (method, status, label, who connected it, hasSecret), never a token or a secret id", async () => {
    const secretId = await seedOrgConnection(signIn.id, {
      method: "oauth",
      connectedBy: adminId,
      accountLabel: "ops@acme.example",
      scopes: ["files.read"],
      lastUsedAt: "2026-11-01T10:00:00.000Z",
    });
    const one = await ok(admin.request("GET", `/api/v1/mcp-servers/${signIn.id}`));
    expect(one.orgConnection).toEqual({
      method: "oauth",
      status: "connected",
      accountLabel: "ops@acme.example",
      clientId: null,
      tokenEndpoint: null,
      scopes: ["files.read"],
      connectedBy: { id: adminId, name: ADMIN.name },
      connectedAt: expect.any(String),
      lastUsedAt: "2026-11-01T10:00:00.000Z",
      reconnectReason: null,
      hasSecret: true,
    });
    const list = await ok(admin.request("GET", "/api/v1/mcp-servers"));
    const listed = (list.servers as Json[]).find((s) => s.id === signIn.id);
    expect(listed?.orgConnection).toEqual(one.orgConnection);
    // No other server shows it.
    for (const s of list.servers as Json[]) if (s.id !== signIn.id) expect(s.orgConnection).toBeNull();
    for (const text of [ORG_TOKEN, secretId]) expect(JSON.stringify([one, list])).not.toContain(text);

    // Client credentials: the client id and token URL show; a connection whose admin left reads `connectedBy: null`.
    await seedOrgConnection(cc.id, {
      method: "client_credentials",
      status: "needs_reconnect",
      connectedBy: randomUUID(),
      clientId: "ocw-reports",
      tokenEndpoint: "https://auth.reports.example/token",
      lastError: "invalid_client",
    });
    expect((await ok(admin.request("GET", `/api/v1/mcp-servers/${cc.id}`))).orgConnection).toMatchObject({
      method: "client_credentials",
      status: "needs_reconnect",
      accountLabel: null,
      clientId: "ocw-reports",
      tokenEndpoint: "https://auth.reports.example/token",
      connectedBy: null,
      lastUsedAt: null,
      reconnectReason: "revoked",
      hasSecret: true,
    });
  });

  it("the last sign-in failure shows as authFailure until it is cleared", async () => {
    await asTenant((tx) => setAuthFailure(tx, cc.id, "scope_rejected"));
    expect((await ok(admin.request("GET", `/api/v1/mcp-servers/${cc.id}`))).authFailure).toBe(
      "scope_rejected",
    );
    await asTenant((tx) => setAuthFailure(tx, cc.id, null));
    expect((await ok(admin.request("GET", `/api/v1/mcp-servers/${cc.id}`))).authFailure).toBeNull();
  });

  it("the admin probe refuses an organization-account server with org_connector (a member one keeps member_connector)", async () => {
    for (const id of [signIn.id, cc.id]) {
      const r = await admin.request("POST", `/api/v1/mcp-servers/${id}/probe`);
      expect(r.status).toBe(409);
      expect(codeOf(r)).toBe("org_connector");
    }
  });

  it("another organization's admin reads none of it", async () => {
    for (const id of [signIn.id, cc.id]) {
      const r = await olga.request("GET", `/api/v1/mcp-servers/${id}`);
      expect(r.status).toBe(404);
    }
    const list = await ok(olga.request("GET", "/api/v1/mcp-servers"));
    expect(list.servers).toEqual([]);
    for (const text of ["ops@acme.example", "ocw-reports", "drive.example.com"])
      expect(JSON.stringify(list)).not.toContain(text);
  });
});

describe("organization modes: edits, mode switches and the organization's credential (07.14-05 Task 2, D-01, D-08, D-14)", () => {
  let adminId: string;
  const remote = (name: string, authMode: string, extra: Json = {}) => ({
    name,
    transport: "streamable-http",
    url: `https://${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.example.com/mcp`,
    authMode,
    ...extra,
  });
  const CLIENT = {
    issuer: "https://auth.switch.example",
    clientId: "ocw-switch",
    clientSecret: "switch-secret",
  };
  const orgRow = (serverId: string) =>
    rowsOf("select method, secret_id from app.connector_accounts where custody = 'org' and server_id = $1", [
      serverId,
    ]);
  const secretExists = async (id: string) =>
    (await rowsOf("select 1 from app.secrets where id = $1", [id])).length === 1;

  beforeAll(async () => {
    adminId = (
      await rowsOf("select user_id from app.org_members where organization_id = $1 and display_name = $2", [
        orgId,
        ADMIN.name,
      ])
    )[0]?.user_id as string;
  });

  it("each edit is checked against the resulting mode and the stored transport", async () => {
    const env = stack.built.core.env;
    env.OCW_MCP_SANDBOX_URL = "http://mcp-sandbox:8080/";
    env.OCW_MCP_SANDBOX_SERVERS = ["everything"];
    try {
      const stdio = await ok(
        admin.request("POST", "/api/v1/mcp-servers", {
          name: "Stdio org",
          transport: "sandboxed-stdio",
          sandboxServer: "everything",
        }),
      );
      for (const authMode of ["org_oauth", "org_client_credentials"]) {
        const r = await admin.request("PATCH", `/api/v1/mcp-servers/${stdio.id}`, { authMode });
        expect(r.status).toBe(400);
        expect(codeOf(r)).toBe("per_member_needs_remote");
        expect((r.body as Json).error.message).toContain("remote server");
      }
      await ok(admin.request("DELETE", `/api/v1/mcp-servers/${stdio.id}`));
    } finally {
      env.OCW_MCP_SANDBOX_URL = null;
      env.OCW_MCP_SANDBOX_SERVERS = [];
    }

    const signIn = await ok(
      admin.request("POST", "/api/v1/mcp-servers", remote("Rules sign-in", "org_oauth")),
    );
    const cc = await ok(
      admin.request("POST", "/api/v1/mcp-servers", remote("Rules cc", "org_client_credentials")),
    );
    const headers = await admin.request("PATCH", `/api/v1/mcp-servers/${signIn.id}`, {
      headers: [{ name: "Authorization", value: "Bearer x" }],
    });
    expect(codeOf(headers)).toBe("headers_not_allowed");
    for (const body of [{ oauthClient: CLIENT }, { oauthUseCimd: false }]) {
      const r = await admin.request("PATCH", `/api/v1/mcp-servers/${cc.id}`, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(codeOf(r), JSON.stringify(body)).toBe("oauth_not_allowed");
    }
    // Client credentials take scopes; organization headers take none.
    expect(
      (await ok(admin.request("PATCH", `/api/v1/mcp-servers/${cc.id}`, { oauthScopes: ["reports.read"] })))
        .oauthScopes,
    ).toEqual(["reports.read"]);
    const docs = await ok(admin.request("POST", "/api/v1/mcp-servers", { ...DOCS, name: "Rules headers" }));
    const scopes = await admin.request("PATCH", `/api/v1/mcp-servers/${docs.id}`, { oauthScopes: ["a"] });
    expect(codeOf(scopes)).toBe("oauth_not_allowed");
    for (const s of [signIn, cc, docs]) await ok(admin.request("DELETE", `/api/v1/mcp-servers/${s.id}`));
  });

  it("member sign-in → organization sign-in keeps the OAuth clients (D-14) and still asks the member confirmation", async () => {
    const svc = await ok(
      admin.request(
        "POST",
        "/api/v1/mcp-servers",
        remote("Keep clients", "per_member_oauth", { oauthClient: CLIENT, oauthScopes: ["a"] }),
      ),
    );
    // A dynamically registered client of another issuer, as 07.4-10 stores one.
    await su.query(
      `insert into app.connector_oauth_clients (organization_id, server_id, issuer, client_id, method)
       values ($1, $2, 'https://dcr.switch.example', 'dcr-client', 'dcr')`,
      [orgId, svc.id],
    );
    await asTenant((tx) => setOAuthStatus(tx, svc.id, "needs_client"));
    await seedConnection(orgId, samId, svc.id);
    await seedConnection(orgId, adminId, svc.id);
    const refused = await admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, { authMode: "org_oauth" });
    expect(refused.status).toBe(409);
    expect((refused.body as Json).error).toMatchObject({ code: "connections_exist", details: { count: 2 } });

    const switched = await ok(
      admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, {
        authMode: "org_oauth",
        clearConnections: true,
      }),
    );
    expect(switched).toMatchObject({
      authMode: "org_oauth",
      status: "pending",
      oauthStatus: "ready",
      oauthScopes: ["a"],
      memberConnections: 0,
      orgConnection: null,
    });
    expect((switched.oauthClients as Json[]).map((c) => c.clientId).sort()).toEqual([
      "dcr-client",
      "ocw-switch",
    ]);
    expect(
      (
        await rowsOf("select 1 from app.connector_accounts where custody = 'member' and server_id = $1", [
          svc.id,
        ])
      ).length,
    ).toBe(0);
    expect((await audits("connector.connections_cleared")).at(-1)).toMatchObject({
      resource_id: svc.id,
      metadata: { count: 2, reason: "mode_changed" },
    });
    // And back, with nobody connected: no confirmation, the clients still kept.
    const back = await ok(
      admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, { authMode: "per_member_oauth" }),
    );
    expect(back.oauthClients).toHaveLength(2);
    await ok(admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}`));
  });

  it("leaving an organization mode with its connection asks first, then destroys it locally and audits it (D-08)", async () => {
    const cases: Array<[from: string, to: Json, method: string]> = [
      ["org_oauth", { authMode: "org_secret" }, "oauth"],
      ["org_oauth", { authMode: "per_member_oauth" }, "oauth"],
      ["org_oauth", { authMode: "org_client_credentials" }, "oauth"],
      ["org_client_credentials", { authMode: "org_oauth" }, "client_credentials"],
      [
        "org_client_credentials",
        { authMode: "per_member_secret", memberHeaderName: "X-Api-Key" },
        "client_credentials",
      ],
    ];
    for (const [from, to, method] of cases) {
      const label = `${from} → ${to.authMode}`;
      const svc = await ok(
        admin.request(
          "POST",
          "/api/v1/mcp-servers",
          remote(`Leave ${from} ${to.authMode}`, from, from === "org_oauth" ? { oauthClient: CLIENT } : {}),
        ),
      );
      const secretId = await seedOrgConnection(svc.id, {
        method: method as "oauth" | "client_credentials",
        connectedBy: adminId,
      });
      await asTenant((tx) => setAuthFailure(tx, svc.id, "token_exchange_failed"));

      const refused = await admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, to);
      expect(refused.status, label).toBe(409);
      expect((refused.body as Json).error, label).toMatchObject({
        code: "org_connection_exists",
        details: { method },
      });
      expect((await getMcpServer_(svc.id)).authMode, label).toBe(from);
      expect(await orgRow(svc.id), label).toHaveLength(1);

      const switched = await ok(
        admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, { ...to, clearConnections: true }),
      );
      expect(switched, label).toMatchObject({
        authMode: to.authMode,
        orgConnection: null,
        authFailure: null,
      });
      expect(await orgRow(svc.id), label).toHaveLength(0);
      expect(await secretExists(secretId), label).toBe(false);
      const disconnected = (
        await rowsOf(
          "select resource_type, metadata from app.audit_events where organization_id = $1 and action = 'connector.org_disconnected' and metadata->>'serverId' = $2",
          [orgId, svc.id],
        )
      )[0];
      expect(disconnected, label).toEqual({
        resource_type: "connector_org_connection",
        metadata: { serverId: svc.id, method, revoked: false, reason: "mode_changed" },
      });
      // OAuth client registrations survive only between the two sign-in modes (D-14).
      const keepsClients = from === "org_oauth" && to.authMode === "per_member_oauth";
      expect((switched.oauthClients as Json[]).length, label).toBe(keepsClients ? 1 : 0);
      await ok(admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}`));
    }
  });

  it("without a connection the switch needs no confirmation; leaving both sign-in modes removes the clients and the failure", async () => {
    const svc = await ok(
      admin.request(
        "POST",
        "/api/v1/mcp-servers",
        remote("No connection", "org_oauth", { oauthClient: CLIENT, oauthScopes: ["files.read"] }),
      ),
    );
    const clientSecret = (
      await rowsOf("select client_secret_id from app.connector_oauth_clients where server_id = $1", [svc.id])
    )[0]?.client_secret_id as string;
    await asTenant((tx) => setAuthFailure(tx, svc.id, "discovery_failed"));
    const switched = await ok(
      admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, {
        authMode: "org_secret",
        headers: [{ name: "Authorization", value: "Bearer org" }],
      }),
    );
    expect(switched).toMatchObject({
      authMode: "org_secret",
      oauthClients: [],
      oauthStatus: null,
      oauthScopes: null,
      authFailure: null,
      orgConnection: null,
      status: "probing",
    });
    expect(await secretExists(clientSecret)).toBe(false);
    expect((await audits("connector.org_disconnected")).some((a) => a.metadata.serverId === svc.id)).toBe(
      false,
    );
    await ok(admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}`));
  });

  it("an edit that keeps the mode keeps the organization's connection", async () => {
    const svc = await ok(
      admin.request("POST", "/api/v1/mcp-servers", remote("Keep connection", "org_oauth")),
    );
    const secretId = await seedOrgConnection(svc.id, { method: "oauth", connectedBy: adminId });
    for (const body of [{ name: "Keep connection 2" }, { authMode: "org_oauth" }, { orgEnabled: false }]) {
      const r = await ok(admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, body));
      expect(r.orgConnection, JSON.stringify(body)).toMatchObject({ method: "oauth", hasSecret: true });
    }
    expect(await secretExists(secretId)).toBe(true);
    await ok(admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}?clearConnections=true`));
  });

  it("the registry destroys the organization's credential locally only: the mcp module imports no provider client", async () => {
    // D-08: a switch or a delete never revokes at the provider (only the admin's Disconnect, in connectors, does).
    for (const file of ["service.ts", "index.ts", "routes.ts"]) {
      const src = readFileSync(fileURLToPath(new URL(`./${file}`, import.meta.url)), "utf8");
      expect(src, file).not.toMatch(/from "\.\.\/connectors|lib\/egress"/u);
    }
  });
});

describe("organization modes: delete and isolation (07.14-05 Task 3, D-08)", () => {
  let adminId: string;
  let mallory: TestClient;

  beforeAll(async () => {
    adminId = (
      await rowsOf("select user_id from app.org_members where organization_id = $1 and display_name = $2", [
        orgId,
        ADMIN.name,
      ])
    )[0]?.user_id as string;
    // Mallory: admin of her own organization (the 07.4 cross-tenant recipe).
    const [client, malloryId] = await joinAs("mallory@example.test", "Mallory", "developer");
    mallory = client;
    const orgM = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Mallory Org', $2)", [
      orgM,
      `mallory-${orgM}`,
    ]);
    await su.query("delete from auth.member where user_id = $1", [malloryId]);
    await su.query("delete from app.org_members where user_id = $1", [malloryId]);
    await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
      orgM,
      malloryId,
    ]);
    await su.query(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Mallory', 'admin')",
      [orgM, malloryId],
    );
    await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [
      orgM,
      malloryId,
    ]);
  });

  const createCc = async (name: string) =>
    ok(
      admin.request("POST", "/api/v1/mcp-servers", {
        name,
        transport: "streamable-http",
        url: `https://${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.example.com/mcp`,
        authMode: "org_client_credentials",
      }),
    );

  it("DELETE with the organization's connection asks first, then removes the server, the row and its sealed bundle", async () => {
    const svc = await createCc("Delete cc");
    const secretId = await seedOrgConnection(svc.id, {
      method: "client_credentials",
      connectedBy: adminId,
      clientId: "ocw-delete",
    });
    const refused = await admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}`);
    expect(refused.status).toBe(409);
    expect((refused.body as Json).error).toMatchObject({
      code: "org_connection_exists",
      details: { method: "client_credentials" },
    });
    expect((await getMcpServer_(svc.id)).orgConnection).toMatchObject({ clientId: "ocw-delete" });

    await ok(admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}?clearConnections=true`));
    expect((await rowsOf("select 1 from app.mcp_servers where id = $1", [svc.id])).length).toBe(0);
    expect(
      (
        await rowsOf("select 1 from app.connector_accounts where custody = 'org' and server_id = $1", [
          svc.id,
        ])
      ).length,
    ).toBe(0);
    expect((await rowsOf("select 1 from app.secrets where id = $1", [secretId])).length).toBe(0);
    // Disconnected (locally, not revoked), then deleted.
    const trail = await rowsOf(
      `select action, metadata from app.audit_events
       where organization_id = $1 and action in ('connector.org_disconnected', 'mcp.server.deleted')
         and (metadata->>'serverId' = $2 or resource_id = $2)
       order by id`,
      [orgId, svc.id],
    );
    expect(trail.map((a) => a.action)).toEqual(["connector.org_disconnected", "mcp.server.deleted"]);
    expect(trail[0]?.metadata).toEqual({
      serverId: svc.id,
      method: "client_credentials",
      revoked: false,
      reason: "server_deleted",
    });

    // Repeating it finds nothing: same end state, no second audit.
    const again = await admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}?clearConnections=true`);
    expect(again.status).toBe(404);
    expect(codeOf(again)).toBe("mcp_server_not_found");
    expect(
      (await audits("connector.org_disconnected")).filter((a) => a.metadata.serverId === svc.id),
    ).toHaveLength(1);
  });

  it("DELETE of an organization-mode server without a connection needs no confirmation; member servers keep connections_exist", async () => {
    const svc = await createCc("Delete bare cc");
    await ok(admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}`));
    const member = await ok(
      admin.request("POST", "/api/v1/mcp-servers", {
        name: "Delete member",
        transport: "streamable-http",
        url: "https://delete-member.example.com/mcp",
        authMode: "per_member_secret",
        memberHeaderName: "X-Api-Key",
      }),
    );
    await seedConnection(orgId, samId, member.id);
    const refused = await admin.request("DELETE", `/api/v1/mcp-servers/${member.id}`);
    expect((refused.body as Json).error).toMatchObject({ code: "connections_exist", details: { count: 1 } });
    await ok(admin.request("DELETE", `/api/v1/mcp-servers/${member.id}?clearConnections=true`));
  });

  it("another organization's admin cannot change or delete an organization-mode server, and its connection survives", async () => {
    const svc = await createCc("Tenant cc");
    const secretId = await seedOrgConnection(svc.id, {
      method: "client_credentials",
      connectedBy: adminId,
      clientId: "ocw-tenant",
    });
    const snapshot = async () => ({
      server: await rowsOf("select name, auth_mode from app.mcp_servers where id = $1", [svc.id]),
      connection: await rowsOf(
        "select method, secret_id, client_id from app.connector_accounts where custody = 'org' and server_id = $1",
        [svc.id],
      ),
    });
    const before = await snapshot();
    const cases: Array<[string, string, unknown?]> = [
      ["PATCH", `/api/v1/mcp-servers/${svc.id}`, { name: "Pwned" }],
      ["PATCH", `/api/v1/mcp-servers/${svc.id}`, { authMode: "org_secret", clearConnections: true }],
      ["DELETE", `/api/v1/mcp-servers/${svc.id}?clearConnections=true`],
    ];
    for (const [method, path, body] of cases) {
      const r = await mallory.request(method as "PATCH", path, body);
      expect(r.status, `${method} ${path}`).toBe(404);
      expect(JSON.stringify(r.body)).not.toContain("ocw-tenant");
    }
    expect(await snapshot()).toEqual(before);
    expect((await rowsOf("select 1 from app.secrets where id = $1", [secretId])).length).toBe(1);
    await ok(admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}?clearConnections=true`));
  });
});

describe("a mode switch or delete racing the organization's connect (07.14-09, 07.14-07 deferred item)", () => {
  let adminId: string;

  beforeAll(async () => {
    adminId = (
      await rowsOf("select user_id from app.org_members where organization_id = $1 and display_name = $2", [
        orgId,
        ADMIN.name,
      ])
    )[0]?.user_id as string;
  });

  /**
   * Plays the connect transaction (07.14-07: `orgAccountServer(tx, id, true)`, then the store): holds the server row,
   * waits until the request queues on it, then stores the organization's connection and commits. The request must
   * then see that connection, as if it had arrived after the commit.
   */
  async function racingConnect(
    serverId: string,
    request: () => Promise<{ status: number; body: Record<string, unknown> | null }>,
  ) {
    const holder = new pg.Client({ connectionString: stack.db.superuserUrl });
    await holder.connect();
    try {
      await holder.query("begin");
      await holder.query("select id from app.mcp_servers where id = $1 for update", [serverId]);
      const pending = request();
      const waiting = async () =>
        Number(
          (
            await su.query(
              `select count(*)::int as n from pg_stat_activity
               where datname = current_database() and wait_event_type = 'Lock' and query ilike '%mcp_servers%'
                 and pid <> pg_backend_pid()`,
            )
          ).rows[0].n,
        );
      for (let i = 0; i < 200 && (await waiting()) < 1; i++) await new Promise((r) => setTimeout(r, 25));
      expect(await waiting()).toBe(1);
      await insertConnectorAccount(holder, {
        organization_id: orgId,
        server_id: serverId,
        custody: "org",
        aad_form: 3,
        method: "client_credentials",
        client_id: "ocw-race",
        created_by: adminId,
      });
      await holder.query("commit");
      return await pending;
    } finally {
      await holder.end();
    }
  }

  const createCc = async (name: string) =>
    ok(
      admin.request("POST", "/api/v1/mcp-servers", {
        name,
        transport: "streamable-http",
        url: `https://${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.example.com/mcp`,
        authMode: "org_client_credentials",
      }),
    );
  const orgRows = (serverId: string) =>
    rowsOf("select client_id from app.connector_accounts where custody = 'org' and server_id = $1", [
      serverId,
    ]);

  it("a mode switch queued behind the connect asks first (org_connection_exists) and leaves the connection in place", async () => {
    const svc = await createCc("Race switch");
    const r = await racingConnect(svc.id, () =>
      admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, { authMode: "org_oauth" }),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect((r.body as Json).error).toMatchObject({
      code: "org_connection_exists",
      details: { method: "client_credentials" },
    });
    expect(
      (await rowsOf("select auth_mode from app.mcp_servers where id = $1", [svc.id]))[0]?.auth_mode,
    ).toBe("org_client_credentials");
    expect(await orgRows(svc.id)).toEqual([{ client_id: "ocw-race" }]);
    await ok(admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}?clearConnections=true`));
  });

  it("a delete queued behind the connect asks first (org_connection_exists) and deletes nothing", async () => {
    const svc = await createCc("Race delete");
    const r = await racingConnect(svc.id, () => admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}`));
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect((r.body as Json).error).toMatchObject({ code: "org_connection_exists" });
    expect(await rowsOf("select 1 from app.mcp_servers where id = $1", [svc.id])).toHaveLength(1);
    expect(await orgRows(svc.id)).toEqual([{ client_id: "ocw-race" }]);
    await ok(admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}?clearConnections=true`));
  });
});

// ---------------------------------------------------------------- Phase 07.40-09: settings on the account model (D-05, D-06)

describe("the organization connection read from connector accounts (07.40-09, D-05, D-06)", () => {
  const SHARED_TOKEN = "SHARED-ACCOUNT-TOKEN-CANARY";
  let adminId: string;
  let soporte: string;

  beforeAll(async () => {
    adminId = (
      await rowsOf("select user_id from app.org_members where organization_id = $1 and display_name = $2", [
        orgId,
        ADMIN.name,
      ])
    )[0]?.user_id as string;
    soporte = (
      await ok(
        admin.request("POST", "/api/v1/units", { kind: "department", name: "Soporte", parentId: null }),
      )
    ).id;
  });

  const createCc = async (name: string) =>
    ok(
      admin.request("POST", "/api/v1/mcp-servers", {
        name,
        transport: "streamable-http",
        url: `https://${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.example.com/mcp`,
        authMode: "org_client_credentials",
      }),
    );

  /** A shared organization account (AAD form 4) stored the way the connectors module stores one. */
  const storeShared = (
    serverId: string,
    label: string,
    clientId: string,
    audience: SharedAccountAudience,
  ) => {
    const { core } = stack.built;
    return core.db.withTenant({ organizationId: orgId, userId: adminId }, (tx) =>
      storeSharedAccount(tx, core, {
        serverId,
        label,
        audience,
        method: "client_credentials",
        bundle: {
          kind: "client_credentials",
          clientId,
          clientSecret: "shared-client-secret",
          tokenEndpoint: "https://auth.shared.example/token",
          issuer: "https://auth.shared.example",
          resource: "https://shared.example/mcp",
          revocationEndpoint: null,
          authMethod: "client_secret_post",
          scopes: ["tickets.read"],
          accessToken: SHARED_TOKEN,
        },
        createdBy: adminId,
      }),
    );
  };
  const getServer = (id: string) => ok(admin.request("GET", `/api/v1/mcp-servers/${id}`));

  it("adding a Soporte account neither replaces nor hides the organization connection, and the contract still parses", async () => {
    const svc = await createCc("Primary cc");
    await seedOrgConnection(svc.id, {
      method: "client_credentials",
      connectedBy: adminId,
      clientId: "ocw-primary",
      tokenEndpoint: "https://auth.primary.example/token",
      scopes: ["reports.read"],
      lastUsedAt: "2026-11-02T09:00:00.000Z",
    });
    const before = await getServer(svc.id);
    expect(before.orgConnection).toEqual({
      method: "client_credentials",
      status: "connected",
      accountLabel: null,
      clientId: "ocw-primary",
      tokenEndpoint: "https://auth.primary.example/token",
      scopes: ["reports.read"],
      connectedBy: { id: adminId, name: ADMIN.name },
      connectedAt: expect.any(String),
      lastUsedAt: "2026-11-02T09:00:00.000Z",
      reconnectReason: null,
      hasSecret: true,
    });

    await storeShared(svc.id, "soporte@", "ocw-soporte", { kind: "units", unitIds: [soporte] });
    const after = await getServer(svc.id);
    expect(after.orgConnection).toEqual(before.orgConnection);
    expect(McpServer.parse(after)).toEqual(after);
    const list = await ok(admin.request("GET", "/api/v1/mcp-servers"));
    expect((list.servers as Json[]).find((s) => s.id === svc.id)?.orgConnection).toEqual(
      before.orgConnection,
    );
    for (const text of [SHARED_TOKEN, "ocw-soporte", "soporte@"])
      expect(JSON.stringify([after, list])).not.toContain(text);
    await ok(admin.request("DELETE", `/api/v1/mcp-servers/${svc.id}?clearConnections=true`));
  });

  it("a server with only a Soporte account reports no organization connection", async () => {
    const svc = await createCc("Soporte only cc");
    await storeShared(svc.id, "soporte@", "ocw-soporte", { kind: "units", unitIds: [soporte] });
    const one = await getServer(svc.id);
    expect(one.orgConnection).toBeNull();
    expect(McpServer.parse(one).orgConnection).toBeNull();
  });

  it("without a sign-in the oldest company account is the organization connection; the admin's sign-in wins once made", async () => {
    const svc = await createCc("Shared company cc");
    await storeShared(svc.id, "soporte@", "ocw-soporte", { kind: "units", unitIds: [soporte] });
    await storeShared(svc.id, "ops@", "ocw-shared", { kind: "company" });
    await storeShared(svc.id, "ops 2@", "ocw-shared-2", { kind: "company" });
    const shared = await getServer(svc.id);
    expect(shared.orgConnection).toEqual({
      method: "client_credentials",
      status: "connected",
      accountLabel: null,
      clientId: "ocw-shared",
      tokenEndpoint: "https://auth.shared.example/token",
      scopes: ["tickets.read"],
      connectedBy: { id: adminId, name: ADMIN.name },
      connectedAt: expect.any(String),
      lastUsedAt: null,
      reconnectReason: null,
      hasSecret: true,
    });
    expect(JSON.stringify(shared)).not.toContain(SHARED_TOKEN);

    await seedOrgConnection(svc.id, {
      method: "client_credentials",
      connectedBy: adminId,
      clientId: "ocw-signed-in",
      tokenEndpoint: "https://auth.primary.example/token",
    });
    expect((await getServer(svc.id)).orgConnection).toMatchObject({ clientId: "ocw-signed-in" });
  });

  it("leaving the organization mode asks first when the organization connection is a shared company account", async () => {
    const svc = await createCc("Shared switch cc");
    await storeShared(svc.id, "ops@", "ocw-shared", { kind: "company" });
    const r = await admin.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, { authMode: "org_oauth" });
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect((r.body as Json).error).toMatchObject({
      code: "org_connection_exists",
      details: { method: "client_credentials" },
    });
    expect((await getServer(svc.id)).authMode).toBe("org_client_credentials");
  });
});
