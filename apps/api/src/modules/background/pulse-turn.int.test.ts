import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS } from "@ocw/contracts";
import { beforeEach, expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { insertConnectorAccount } from "../../testing-connectors";
import { codeOf, ok, type Res } from "../../testing-sandbox";
import { humanPulse } from "./testing-human-pulse";

/** ADR-0198: what the turn of a wake may do, whatever its agent was granted. */
const f = useBackground();
beforeEach(async () => {
  const p = humanPulse(f);
  await p.reset();
  await p.company(true);
  await p.tick();
  await p.rows("delete from app.agent_usage_daily");
});

const ALLOWED = [
  BUILTIN_TOOLS.search,
  BUILTIN_TOOLS.recall,
  BUILTIN_TOOLS.memorySearch,
  BUILTIN_TOOLS.memoryList,
  BUILTIN_TOOLS.memoryRead,
  BUILTIN_TOOLS.skillRead,
  BUILTIN_TOOLS.pulseReport,
];

const ACTIONS = ["ma11ce001__create_event", "ma11ce001__update_event"];

it("has only the tools that read what Tandem holds and its report, with a connector granted to the agent", async () => {
  const p = humanPulse(f);
  const server = randomUUID();
  await p.rows(
    `insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, status, auth_mode, personal_allowed)
     values ($1, $2, 'Mail', 'ma11ce001', 'streamable-http', 'https://mail.example.test/mcp', 'ready', 'org_secret', true)`,
    [server, p.s.orgA],
  );
  await p.rows(
    "insert into app.mcp_server_tools (organization_id, server_id, name, openclaw_name, read_only) select $1, $2, n, 'ma11ce001__' || n, false from unnest(array['create_event','update_event']) n",
    [p.s.orgA, server],
  );
  await insertConnectorAccount(p.s.su, { organization_id: p.s.orgA, server_id: server, custody: "org" });
  await ok(
    p.s.sam.request("PATCH", `/api/v1/agents/${p.actor.agentId}/capabilities`, {
      tools: ACTIONS.map((tool) => ({ sourceKind: "mcp", sourceId: server, tool })),
    }) as Promise<Res>,
  );
  const asked = await p.s.turnOf(p.s.sam, f.get().dm, p.actor.agentId);
  expect(asked.turn.tools).toEqual(expect.arrayContaining(ACTIONS));

  const { id, ev } = await p.wake();
  const tools = ev.turn.tools as string[];
  expect(tools.filter((t) => !(ALLOWED as string[]).includes(t))).toEqual([]);
  expect(tools).toContain(BUILTIN_TOOLS.pulseReport);
  expect(tools).toContain(BUILTIN_TOOLS.memoryRead);
  const acting = tools.filter((t) => ev.turn.toolFlags[t].sideEffecting);
  expect(acting).toEqual([BUILTIN_TOOLS.pulseReport]);
  expect(ev).toMatchObject({ threadHistory: [], turn: { pulse: { wakeId: id } } });
  expect(ev.turn.tainted ?? false).toBe(false);
  for (const key of ["connectorNotes", "attachments", "workZone", "onboarding", "chatModel", "withheld"])
    expect(ev.turn[key] ?? [], key).toEqual([]);
  // Nor by asking for it: an event, with somebody invited, on a connector that its agent does have.
  const event = { title: "Delivery", start: "2027-01-07T10:00:00Z", attendees: ["ana@cliente.example"] };
  for (const tool of ["create_event", "update_event"])
    for (const path of ["/connectors/call", "/tool-calls"]) {
      const res = await p.s.cell(path, {
        eventId: ev.eventId,
        agentId: p.actor.agentId,
        ...(path === "/tool-calls"
          ? { tool: `ma11ce001__${tool}`, arguments: event, toolCallId: "c1" }
          : { connector: "ma11ce001", tool, arguments: event }),
      });
      if (path === "/tool-calls") expect(res, tool).toMatchObject({ status: 200, body: { allowed: false } });
      else expect([res.status, codeOf(res)], tool).toEqual([409, "not_in_turn"]);
    }
  const [turn] = await p.rows("select * from app.agent_turns where event_id=$1", [ev.eventId]);
  expect(turn).toMatchObject({ user_id: p.s.samId, origin_kind: "pulse", origin_ref: id, tools });
  await p.rows("delete from app.mcp_servers where id=$1", [server]);
});

it("is refused by every route that writes, sends or reads outside, and by a write through one that reads", async () => {
  const p = humanPulse(f);
  const { ev } = await p.wake();
  const calls: [string, object][] = [
    [
      "/messages",
      {
        conversationId: ev.conversation.id,
        threadRootMessageId: ev.message.id,
        text: "Hi",
        inReplyToMessageId: ev.message.id,
        idempotencyKey: `evt:${ev.eventId}:0`,
      },
    ],
    ["/typing", { conversationId: ev.conversation.id, threadRootMessageId: ev.message.id, state: "start" }],
    ["/notices", { text: "Hi" }],
    ["/questions", { question: "Ok?", options: ["Yes", "No"] }],
    ["/chats/open", { key: "k", title: "x", message: "y" }],
    ["/memory/write", { scope: "personal", path: "a.md", mode: "append", content: "x" }],
    ["/memory/propose", { scope: "personal", path: "a.md", op: "append", content: "x" }],
    ["/sandbox/exec", { argv: ["env"] }],
    ["/files/send", { name: "x.md", content: "y" }],
    ["/teammate", { call: { action: "list" } }],
    ["/settings", { action: "read", area: "me" }],
    ["/settings", { action: "change", changes: [{ op: "me.pulse", values: { messagesPerDay: 9 } }] }],
    ["/pulse", { action: "read" }],
    ["/pulse", { action: "less", less: { stop: true } }],
    ["/connectors/call", { connector: "ma11ce001", tool: "create_invoice", arguments: {} }],
    ["/skills/read", { agentId: undefined, name: "about-ocw", toSandbox: true }],
  ];
  for (const [path, body] of calls) {
    const res = await p.s.cell(path, { eventId: ev.eventId, agentId: p.actor.agentId, ...body });
    expect([res.status, codeOf(res)], path).toEqual([409, "not_in_turn"]);
  }
  expect(await p.said()).toEqual([]);
  // A report in a turn of any other kind is nothing.
  const asked = await p.s.turnOf(p.s.sam, f.get().dm, p.actor.agentId);
  expect(await p.report(asked)).toMatchObject({ ok: false, code: "not_in_turn" });
});

it("spends none of the agent's daily turns and works with none left", async () => {
  const p = humanPulse(f);
  const used = async () =>
    (await p.rows("select coalesce(sum(turns),0)::int as n from app.agent_usage_daily"))[0]?.n;
  await ok(
    p.s.sam.request("PATCH", `/api/v1/agents/${p.actor.agentId}/capabilities`, {
      dailyLimit: 1,
    }) as Promise<Res>,
  );
  await p.s.turnOf(p.s.sam, f.get().dm, p.actor.agentId);
  expect(await used()).toBe(1);
  const { ev } = await p.wake();
  await p.report(ev);
  expect(await used()).toBe(1);
  expect(await p.said()).toEqual([]);
  await ok(
    p.s.sam.request("PATCH", `/api/v1/agents/${p.actor.agentId}/capabilities`, {
      dailyLimit: 100,
    }) as Promise<Res>,
  );
});

it("never wakes the agent that holds people's pay", async () => {
  const p = humanPulse(f);
  await p.rows(
    "insert into app.hr_settings(organization_id,agent_id) values ($1,$2) on conflict (organization_id) do update set agent_id=excluded.agent_id",
    [p.s.orgA, p.actor.agentId],
  );
  await p.look();
  expect(await p.wakes()).toMatchObject([{ state: "failed", reason: "unavailable" }]);
  await p.rows("delete from app.hr_settings where organization_id=$1", [p.s.orgA]);
});

it("a message the person writes meanwhile waits for its own turn", async () => {
  const p = humanPulse(f);
  const { ev } = await p.wake();
  const sent = await ok(
    p.s.sam.request("POST", `/api/v1/conversations/${ev.conversation.id}/messages`, {
      body: "Less of this, please",
    }) as Promise<Res>,
  );
  const [turn] = await p.rows("select message_id from app.agent_turns where event_id=$1", [ev.eventId]);
  expect(turn?.message_id).toBe(ev.message.id);
  await p.report(ev);
  await p.done(ev);
  const answers = await p.rows(
    "select payload from app.stream_events where stream_id=$1 and payload->'message'->>'id'=$2",
    [`cell:${p.s.orgA}`, sent.id],
  );
  expect(answers).toHaveLength(1);
  expect(answers[0]?.payload.turn.tools).not.toContain(BUILTIN_TOOLS.pulseReport);
});
