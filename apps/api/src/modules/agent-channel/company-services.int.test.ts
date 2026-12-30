import { randomUUID } from "node:crypto";
import { TURN_CATALOG_TOOLS_MAX } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { CONNECT_CELL_TOKEN, type ConnectFixture, startConnectFixture } from "../../testing-connect";
import {
  connectOrgOAuth,
  insertConnectorAccount,
  type Json,
  ok,
  registerOrgConnector,
} from "../../testing-connectors";
import { computeTurn } from "../bot-capabilities/turn-policy";
import { createPermissionService } from "../organization";

/**
 * ADR-0182: a service the company installed works in the owner's private chat with their personal agent, with nothing
 * switched on in Agent Settings. Ana is a standard member and Nova her agent. Víctor, the admin, installs the services.
 * Every narrowing is checked beside it: the server's audience, the organization, the switches, unattended work, content
 * from outside, team bots, and a change that always asks.
 */

let f: ConnectFixture;
/** The organization's account (`org_oauth`): proxied tools. */
let drive: Json;
/** The organization's headers (`org_secret`): tools the cell runs itself. */
const docs = { id: randomUUID(), safe: `m${randomUUID().slice(0, 8)}` };
/** A per-person service somebody shared with the company. */
let desk: Json;

const DAY_TOOLS = [
  ["search", true],
  ["create_page", false],
] as const;

async function seedTools(
  serverId: string,
  safe: string,
  tools: readonly (readonly [string, boolean])[] = DAY_TOOLS,
) {
  for (const [name, readOnly] of tools) {
    await f.s.su.query(
      `insert into app.mcp_server_tools (organization_id, server_id, name, openclaw_name, read_only)
       select organization_id, id, $2, $3, $4 from app.mcp_servers where id = $1`,
      [serverId, name, `${safe}__${name}`, readOnly],
    );
  }
}

async function seedServer(p: {
  id: string;
  safe: string;
  name: string;
  mode: string;
  org?: string;
  allowed?: boolean;
}) {
  await f.s.su.query(
    `insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, status, auth_mode, personal_allowed)
     values ($1, $2, $3, $4, 'streamable-http', $5, 'ready', $6, $7)`,
    [
      p.id,
      p.org ?? f.s.orgA,
      p.name,
      p.safe,
      `https://${p.safe}.example.test/mcp`,
      p.mode,
      p.allowed ?? true,
    ],
  );
  await seedTools(p.id, p.safe);
}

const turn = (who: TestClient = f.ana, dm = f.novaDm, agentId = f.novaId) => f.turnOf(who, dm, agentId);
const toolsOf = (ev: Json) => ev.turn.tools as string[];
const flagsOf = (ev: Json, tool: string) => ev.turn.toolFlags[tool] as Json | undefined;
const set = (id: string, column: "org_enabled" | "personal_allowed", value: boolean) =>
  f.s.su.query(`update app.mcp_servers set ${column} = $2 where id = $1`, [id, value]);

const callProxy = (ev: Json, server: Json, tool: string, args: Json = {}) =>
  f.cell("/connectors/call", {
    eventId: ev.eventId,
    agentId: ev.agent.id,
    connector: server.safeName,
    tool,
    arguments: args,
  });
const callInCell = (ev: Json, tool: string, args?: Json) =>
  f.cell("/tool-calls", {
    eventId: ev.eventId,
    agentId: ev.agent.id,
    tool,
    toolCallId: `call-${randomUUID()}`,
    ...(args ? { arguments: args } : {}),
  });

/** Runs `body` while only `userId` may use the server. */
async function onlyFor(serverId: string, userId: string, body: () => Promise<void>) {
  await f.s.su.query(
    `insert into app.mcp_server_audiences (organization_id, server_id, kind, target_id, created_by)
     select organization_id, id, 'user', $2, $3 from app.mcp_servers where id = $1`,
    [serverId, userId, f.s.victorId],
  );
  try {
    await body();
  } finally {
    await f.s.su.query("delete from app.mcp_server_audiences where server_id = $1", [serverId]);
  }
}

beforeAll(async () => {
  f = await startConnectFixture();
  drive = await registerOrgConnector(f.s, { name: "Company Drive", personalAllowed: true });
  expect((await connectOrgOAuth(f.s, f.s.victor, drive.id)).status).toBe(302);
  await seedServer({ ...docs, name: "Company Docs", mode: "org_secret" });
  desk = await f.registerService("Company Desk", { personalAllowed: true });
  await f.s.su.query("update app.mcp_servers set status = 'ready' where id = $1", [desk.id]);
  await seedTools(desk.id, desk.safeName);
  await insertConnectorAccount(f.s.su, {
    organization_id: f.s.orgA,
    server_id: desk.id,
    custody: "org",
    audience_kind: "company",
    created_by: f.s.victorId,
    label: "help@",
    status: "connected",
  });
}, 240_000);

afterAll(async () => {
  await f?.stop();
});

describe("a company service works in the owner's chat with nothing granted", () => {
  it("offers the organization's account, the tools the cell runs and the account shared with the company", async () => {
    const ev = await turn();
    expect(toolsOf(ev)).toEqual(
      expect.arrayContaining([
        `${drive.safeName}__whoami`,
        `${docs.safe}__search`,
        `${docs.safe}__create_page`,
        `${desk.safeName}__search`,
        "ocw_connector_call",
      ]),
    );
    const stored = await f.s.su.query(
      "select count(*)::int as n from app.bot_tool_grants where agent_id = $1",
      [f.novaId],
    );
    expect(stored.rows[0].n).toBe(0);
  });

  it("a read runs with the organization's account and in the cell", async () => {
    const ev = await turn();
    const answer = await callProxy(ev, drive, "whoami");
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const decision = await callInCell(await turn(), `${docs.safe}__search`);
    expect(decision.body).toMatchObject({ allowed: true });
  });

  it("a change always asks, in the proxy and in the cell, and runs only once a person approved it", async () => {
    const ev = await turn();
    for (const tool of [`${drive.safeName}__create_record`, `${docs.safe}__create_page`])
      expect(flagsOf(ev, tool)).toMatchObject({ approval: "always", sideEffecting: true });
    const proxied = await callProxy(ev, drive, "create_record", { title: "x" });
    expect(proxied.status).toBe(409);
    expect(proxied.body?.error).toMatchObject({ code: "approval_required" });
    const inCell = await callInCell(ev, `${docs.safe}__create_page`, { title: "x" });
    expect(inCell.body).toMatchObject({ allowed: false, reason: "approval_required" });
  });

  it("a change its owner approved runs once, exactly as approved", async () => {
    const ev = await turn();
    const edit = { title: "Report" };
    const asked = [
      (await callProxy(ev, drive, "create_record", edit)).body?.error?.details?.approval?.id,
      (await callInCell(ev, `${docs.safe}__create_page`, edit)).body?.approval?.id,
    ];
    const replayed: Json[] = [];
    for (const id of asked) {
      const [request] = (
        await f.s.su.query("select card_message_id, action_hash from app.approval_requests where id = $1", [
          id,
        ])
      ).rows as Json[];
      await ok(
        f.ana.request("POST", `/api/v1/cards/${request?.card_message_id}/decision`, {
          outcome: "approved",
          actionHash: request?.action_hash,
        }),
      );
      const [row] = (
        await f.s.su.query(
          "select payload from app.stream_events where type = 'agent.card_action.v1' and payload->'cardAction'->>'messageId' = $1",
          [request?.card_message_id],
        )
      ).rows as Json[];
      replayed.push(row?.payload as Json);
    }
    const [proxied, inCell] = replayed as [Json, Json];
    expect((await callProxy(proxied, drive, "create_record", edit)).body).toMatchObject({ isError: false });
    expect((await callProxy(proxied, drive, "create_record", edit)).status).toBe(409);
    expect((await callInCell(inCell, `${docs.safe}__create_page`, edit)).body).toMatchObject({
      allowed: true,
    });
    expect((await callInCell(inCell, `${docs.safe}__create_page`, edit)).body).toMatchObject({
      allowed: false,
    });
  });

  it("the cell is configured with the tools it runs itself, and never with a proxied name", async () => {
    const res = await fetch(`${f.s.stack.baseUrl}/agent-channel/v1/cell`, {
      headers: { authorization: `Bearer ${CONNECT_CELL_TOKEN}` },
    });
    const body = (await res.json()) as Json;
    const agents = body.agents as Json[];
    const toolsIn = (id: string) => agents.find((a) => a.id === id)?.capabilities.tools as string[];
    expect(toolsIn(f.novaId)).toContain(`${docs.safe}__search`);
    expect(toolsIn(f.novaId).filter((t) => t.startsWith(drive.safeName))).toEqual([]);
    const server = (body.mcpServers as Json[]).find((s) => s.id === docs.id);
    expect(server?.tools).toEqual(["create_page", "search"]);
    expect(toolsIn(f.soporteId).filter((t) => t.startsWith(docs.safe))).toEqual([]);
  });
});

describe("nobody gets more than they had", () => {
  it("a person outside the server's audience neither sees nor calls it, also mid-turn", async () => {
    const before = await turn();
    for (const [id, safe] of [
      [drive.id, drive.safeName],
      [docs.id, docs.safe],
      [desk.id, desk.safeName],
    ] as const) {
      await onlyFor(id, f.benId, async () => {
        expect(toolsOf(await turn()).filter((t) => t.startsWith(safe))).toEqual([]);
        const view = await ok(f.ana.request("GET", `/api/v1/agents/${f.novaId}/capabilities`));
        expect((view.tools as Json[]).filter((t) => t.sourceId === id && t.granted)).toEqual([]);
      });
    }
    await onlyFor(docs.id, f.benId, async () => {
      expect((await callInCell(before, `${docs.safe}__search`)).body).toMatchObject({
        allowed: false,
        reason: "policy_changed",
      });
    });
    await onlyFor(drive.id, f.benId, async () => {
      expect((await callProxy(before, drive, "whoami")).status).not.toBe(200);
    });
  });

  it("another organization's service is never there", async () => {
    const other = { id: randomUUID(), safe: `m${randomUUID().slice(0, 8)}` };
    await seedServer({ ...other, name: "Other Docs", mode: "org_secret", org: f.s.orgB });
    expect(toolsOf(await turn()).filter((t) => t.startsWith(other.safe))).toEqual([]);
  });

  it("an admin's switches hold", async () => {
    for (const column of ["org_enabled", "personal_allowed"] as const) {
      for (const [id, safe] of [
        [drive.id, drive.safeName],
        [docs.id, docs.safe],
      ] as const) {
        await set(id, column, false);
        try {
          expect(
            toolsOf(await turn()).filter((t) => t.startsWith(safe)),
            column,
          ).toEqual([]);
        } finally {
          await set(id, column, true);
        }
      }
    }
  });

  it("the cap on tools holds, and a tool somebody chose never loses its place to a default", async () => {
    const big = { id: randomUUID(), safe: "m00000000" };
    await seedServer({ ...big, name: "Big Catalog", mode: "org_secret" });
    await seedTools(
      big.id,
      big.safe,
      Array.from({ length: TURN_CATALOG_TOOLS_MAX }, (_, i) => [`read_${i}`, true] as const),
    );
    await f.s.su.query(
      `insert into app.bot_tool_grants (organization_id, agent_id, source_kind, source_id, tool_name, created_by)
       values ($1, $2, 'mcp', $3, $4, $5)`,
      [f.s.orgA, f.novaId, docs.id, `${docs.safe}__search`, f.anaId],
    );
    try {
      const tools = toolsOf(await turn());
      expect(tools).toContain(`${docs.safe}__search`);
      const fromCell = tools.filter((t) => t.startsWith(big.safe) || t.startsWith(docs.safe));
      expect(fromCell.length).toBeGreaterThan(1);
      expect(fromCell.length).toBeLessThanOrEqual(TURN_CATALOG_TOOLS_MAX);
    } finally {
      await f.s.su.query("delete from app.bot_tool_grants where agent_id = $1", [f.novaId]);
      await set(big.id, "org_enabled", false);
    }
  });

  it("a large service this person may not use never takes the cell's room from one they may", async () => {
    const closed = { id: randomUUID(), safe: "m00000001" };
    await seedServer({ ...closed, name: "Accounting", mode: "org_secret" });
    await seedTools(
      closed.id,
      closed.safe,
      Array.from({ length: TURN_CATALOG_TOOLS_MAX }, (_, i) => [`read_${i}`, true] as const),
    );
    try {
      await onlyFor(closed.id, f.benId, async () => {
        const res = await fetch(`${f.s.stack.baseUrl}/agent-channel/v1/cell`, {
          headers: { authorization: `Bearer ${CONNECT_CELL_TOKEN}` },
        });
        const agents = ((await res.json()) as Json).agents as Json[];
        const tools = agents.find((a) => a.id === f.novaId)?.capabilities.tools as string[];
        expect(tools).toEqual(expect.arrayContaining([`${docs.safe}__search`, `${docs.safe}__create_page`]));
      });
    } finally {
      await set(closed.id, "org_enabled", false);
    }
  });

  it("a call of an unattended turn is decided without the company's services, whatever the turn carried", async () => {
    for (const origin of [
      "automation",
      "automation_item",
      "consult",
      "work_session",
      "task",
      "person_request",
    ]) {
      const ev = await turn();
      await f.s.su.query("update app.agent_turns set origin_kind = $2 where event_id = $1", [
        ev.eventId,
        origin,
      ]);
      expect((await callProxy(ev, drive, "whoami")).status, origin).not.toBe(200);
      expect((await callInCell(ev, `${docs.safe}__search`)).body, origin).toMatchObject({ allowed: false });
    }
  });

  it("a change the service calls read-only still asks", async () => {
    const names = ["archive_item", "trigger_build", "run_report", "get_page"];
    await seedTools(
      docs.id,
      docs.safe,
      names.map((n) => [n, true] as const),
    );
    try {
      const ev = await turn();
      for (const n of names.slice(0, 3))
        expect(flagsOf(ev, `${docs.safe}__${n}`), n).toMatchObject({ approval: "always" });
      expect(flagsOf(ev, `${docs.safe}__get_page`)).not.toMatchObject({ approval: "always" });
    } finally {
      await f.s.su.query("delete from app.mcp_server_tools where server_id = $1 and name = any($2)", [
        docs.id,
        names,
      ]);
    }
  });

  it("a denied tool stays denied", async () => {
    const rule = randomUUID();
    await f.s.su.query(
      `insert into app.permission_rules (id, organization_id, subject_kind, subject_id, permission, effect)
       values ($1, $2, 'user', $3, 'bot.tool.use', 'deny')`,
      [rule, f.s.orgA, f.anaId],
    );
    try {
      expect(toolsOf(await turn()).filter((t) => t.startsWith(docs.safe))).toEqual([]);
    } finally {
      await f.s.su.query("delete from app.permission_rules where id = $1", [rule]);
    }
  });

  it("what the owner turned off stays off; only a tool they turn on again is stored as a grant", async () => {
    const path = `/api/v1/agents/${f.novaId}/capabilities`;
    const save = (names: string[]) =>
      ok(f.ana.request("PATCH", path, { toolSelection: { sourceKind: "mcp", sourceId: docs.id, names } }));
    await save([`${docs.safe}__search`]);
    const stored = async () =>
      (
        await f.s.su.query("select tool_name from app.bot_tool_grants where agent_id = $1", [f.novaId])
      ).rows.map((r) => r.tool_name);
    let mine = toolsOf(await turn()).filter((t) => t.startsWith(docs.safe));
    expect(mine).toEqual([`${docs.safe}__search`]);
    expect(await stored()).toEqual([]);
    await save([]);
    mine = toolsOf(await turn()).filter((t) => t.startsWith(docs.safe));
    expect(mine).toEqual([]);
    await save(DAY_TOOLS.map(([name]) => `${docs.safe}__${name}`));
    expect(toolsOf(await turn())).toContain(`${docs.safe}__create_page`);
    expect((await stored()).sort()).toEqual([`${docs.safe}__create_page`, `${docs.safe}__search`]);
    await f.s.su.query("delete from app.bot_tool_grants where agent_id = $1", [f.novaId]);
    await f.s.su.query(
      "update app.agents set capabilities = capabilities - 'connectorReadSelections' where id = $1",
      [f.novaId],
    );
  });

  it("unattended work, and a delivery that brings content from outside, get none; an inherited mark changes nothing", async () => {
    const { core } = f.s.stack.built;
    const perms = createPermissionService(core);
    const offered = async (how: {
      unattended?: boolean;
      ownerRun?: boolean;
      tainted?: boolean;
      broughtOutside?: boolean;
    }) => {
      const computed = await core.db.withTenant({ organizationId: f.s.orgA, userId: f.anaId }, (tx) =>
        computeTurn(
          tx,
          perms,
          {
            agentId: f.novaId,
            humanUserId: f.anaId,
            conversationId: f.novaDm,
            conversationKind: "dm",
            ...how,
          },
          core.env,
        ),
      );
      return [drive.safeName, docs.safe, desk.safeName].filter((safe) =>
        computed?.tools.some((t) => t.startsWith(safe)),
      ).length;
    };
    expect(await offered({})).toBe(3);
    expect(await offered({ tainted: true })).toBe(3);
    expect(await offered({ tainted: true, broughtOutside: true })).toBe(0);
    expect(await offered({ unattended: true })).toBe(0);
    expect(await offered({ unattended: true, ownerRun: true })).toBe(0);
  });

  it("a team bot gets nothing it was not given, whoever asks", async () => {
    const ev = await f.turnOf(f.ana, f.supportChannel, f.soporteId, {
      mention: true,
      text: "@soporte busca en la empresa",
    });
    for (const safe of [drive.safeName, docs.safe, desk.safeName])
      expect(toolsOf(ev).filter((t) => t.startsWith(safe))).toEqual([]);
  });

  it("an agent somebody else designed waits for its owner's yes", async () => {
    await f.s.su.query("update app.agents set created_by = $2 where id = $1", [f.novaId, f.s.victorId]);
    try {
      expect(toolsOf(await turn()).filter((t) => t.startsWith(drive.safeName))).toEqual([]);
    } finally {
      await f.s.su.query("update app.agents set created_by = $2 where id = $1", [f.novaId, f.anaId]);
    }
  });
});
