import { randomUUID } from "node:crypto";
import { CONNECT_LIMITS, connectModelSentence, connectText } from "@ocw/contracts";
import { connectSessionCards } from "@ocw/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CONNECT_TOOL,
  CONNECTIONS_TOOL,
  type ConnectFixture,
  seedSharedZendesk,
  startConnectFixture,
} from "../../testing-connect";
import { assertNoGlobalFetch, type Json, ok } from "../../testing-connectors";
import { pairDevice, shareDevice } from "../../testing-workzone";
import { createPermissionService } from "../organization";
import {
  type ConnectAnswer,
  type ConnectInput,
  type ConnectionsAnswer,
  type ConnectionsInput,
  startConnect,
  startConnections,
  type WorkPromptOrigin,
} from ".";
import { advanceConnect } from "./connect";
import { loadAnyConnectRequest, loadConnectRequest, transition } from "./connect-requests";
import { updateConnectCard } from "./connect-view";
import { resumeConnectionsChoice } from "./connections";

/**
 * 07.42-14 (ADR-0117 §6; D-04, CC-23): a Work Zone prompt starts 07.41's connect and manage pipelines as its author, and
 * the card lives in the session. Real PostgreSQL and Redis, a real session and prompt, the in-process OAuth service.
 * No device takes part: nothing here depends on one being online.
 *
 * Víctor (admin) owns the device and creates the sessions. Ana and Ben, standard members, may use the device, so they
 * read its sessions and prompt them; Sam may not. Eve is in organization B.
 */

let f: ConnectFixture;
let deviceId: string;
let zendesk: Json;
let soporteAt: Json;
let soporteUnit: string;

/** A key someone types by mistake where a name goes. Synthetic. */
const TYPED_KEY = `sk-proj-${"a1B2c3D4e5F6".repeat(4)}`;

const core = () => f.s.stack.built.core;
const perms = () => createPermissionService(core());
const q = async (text: string, values: unknown[] = []) => (await f.s.su.query(text, values)).rows as Json[];

interface PromptSeed {
  author?: string;
  status?: string;
  tainted?: boolean;
  steeredInto?: string;
  authorAgentId?: string;
  proposedByAgentId?: string;
}

/** A running session of Víctor's on the shared device, in a folder of its own. */
async function newSession(over: { startedByAgentId?: string } = {}): Promise<string> {
  const [project, conversation, session] = [randomUUID(), randomUUID(), randomUUID()];
  await q(
    "insert into app.projects (id, organization_id, device_id, local_id, name) values ($1, $2, $3, $4, 'repo')",
    [project, f.s.orgA, deviceId, randomUUID()],
  );
  await q(
    "insert into app.conversations (id, organization_id, kind, name) values ($1, $2, 'work_session', 'ws')",
    [conversation, f.s.orgA],
  );
  await q(
    `insert into app.work_sessions
       (id, organization_id, conversation_id, project_id, device_id, title, created_by, status, started_by_agent_id)
     values ($1, $2, $3, $4, $5, 'T', $6, 'running', $7)`,
    [session, f.s.orgA, conversation, project, deviceId, f.s.victorId, over.startedByAgentId ?? null],
  );
  return session;
}

let position = 0;
async function newPrompt(sessionId: string, seed: PromptSeed = {}): Promise<WorkPromptOrigin> {
  const promptId = randomUUID();
  const authorUserId = seed.author ?? f.anaId;
  position += 1;
  await q(
    `insert into app.work_prompts
       (id, organization_id, work_session_id, author_user_id, body, status, position, permission_mode, tainted,
        steered_into, author_agent_id, proposed_by_agent_id)
     values ($1, $2, $3, $4, 'do it', $5, $6, 'default', $7, $8, $9, $10)`,
    [
      promptId,
      f.s.orgA,
      sessionId,
      authorUserId,
      seed.status ?? "running",
      position,
      seed.tainted ?? false,
      seed.steeredInto ?? null,
      seed.authorAgentId ?? null,
      seed.proposedByAgentId ?? null,
    ],
  );
  return { kind: "work_prompt", organizationId: f.s.orgA, authorUserId, workSessionId: sessionId, promptId };
}

const anaPrompt = async (seed: PromptSeed = {}) => newPrompt(await newSession(), seed);

const connect = (origin: WorkPromptOrigin, input: ConnectInput): Promise<ConnectAnswer> =>
  startConnect(core(), perms(), origin, input);
const connections = (origin: WorkPromptOrigin, input: ConnectionsInput): Promise<ConnectionsAnswer> =>
  startConnections(core(), perms(), origin, input);

/** Runs `call` and answers the request behind the card it must post. */
async function cardOf(answer: Promise<ConnectAnswer | ConnectionsAnswer>, widget: string): Promise<Json> {
  const got = await answer;
  expect(got, JSON.stringify(got)).toMatchObject({ kind: "card", widget });
  const { requestId } = got as { requestId: string };
  const [row] = await q("select * from app.connect_requests where id = $1", [requestId]);
  expect(row, "the request of the card").toBeTruthy();
  return row as Json;
}

const refusal = (code: Parameters<typeof connectModelSentence>[1], service = "Notion") => ({
  kind: "refused",
  code,
  sentence: connectModelSentence("en", code, { service }),
  language: "en",
});

/** Everything a call may leave behind, but the audit. */
async function world(): Promise<Json> {
  const [row] = await q(
    `select (select count(*)::int from app.connect_requests) as requests,
            (select count(*)::int from app.connect_session_cards) as cards,
            (select count(*)::int from app.connect_work_calls) as calls,
            (select count(*)::int from app.messages) as messages,
            (select count(*)::int from app.agent_tool_calls) as tool_calls,
            (select count(*)::int from app.stream_events where type = 'work_session.event') as events`,
  );
  return row as Json;
}

/** The `connector.card` events of a session, oldest first: the whole payload but its time. */
const cardEvents = async (sessionId: string) =>
  (
    await q("select type, payload from app.stream_events where stream_id = $1 order by seq", [
      `ws:${sessionId}`,
    ])
  ).map(({ type, payload: { at, ...rest } }) => {
    expect(Number.isNaN(Date.parse(at))).toBe(false);
    return { type, ...rest };
  });
const cardEvent = (cardId: string) => ({
  type: "work_session.event",
  event: { type: "connector.card", cardId },
});

const cardRow = async (requestId: string) =>
  (await q("select * from app.connect_session_cards where request_id = $1", [requestId]))[0];

const audits = async (promptId: string) =>
  q(
    `select action, actor_kind, actor_id, user_id, agent_id, session_id, device_id, resource_type, resource_id, result,
            metadata
       from app.audit_events where organization_id = $1 and metadata->>'promptId' = $2 order by occurred_at`,
    [f.s.orgA, promptId],
  );

const inTenant = <T>(userId: string, fn: Parameters<ReturnType<typeof core>["db"]["withTenant"]>[1]) =>
  core().db.withTenant({ organizationId: f.s.orgA, userId }, fn) as Promise<T>;

const chatConnect = async (body: Json) =>
  (await f.connect(await f.turnOf(f.ana, f.novaDm, f.novaId), body)).body as Json;

/** Ana's `n` earlier Work Zone calls, from prompts of their own. */
const earlierWorkCalls = (n: number, tool: "connect" | "connections") =>
  q(
    `insert into app.connect_work_calls (organization_id, user_id, work_session_id, prompt_id, tool)
     select $1, $2, gen_random_uuid(), gen_random_uuid(), $3 from generate_series(1, $4::int)`,
    [f.s.orgA, f.anaId, tool, n],
  );

/** Ana's `n` earlier calls through a bot. */
async function earlierBotCalls(n: number, tool: string) {
  const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
  await q(
    `insert into app.agent_tool_calls (organization_id, event_id, agent_id, user_id, tool, source_kind, decision)
     select $1, $2, $3, $4, $5, 'builtin', 'allowed' from generate_series(1, $6::int)`,
    [f.s.orgA, ev.eventId, f.novaId, f.anaId, tool, n],
  );
}

beforeAll(async () => {
  f = await startConnectFixture();
  await f.registerService("Notion");
  await f.registerService("Trello");
  ({ deviceId } = await pairDevice(f.s.stack, f.s.victor, "Service host"));
  for (const userId of [f.anaId, f.benId]) await shareDevice(f.s.victor, deviceId, userId);
  const unit = async (kind: string, name: string, parentId: string | null) =>
    (await ok(f.s.victor.request("POST", "/api/v1/units", { kind, name, parentId }))).id as string;
  const ops = await unit("department", "Ops", null);
  soporteUnit = await unit("team", "Soporte", ops);
  const ventasUnit = await unit("team", "Ventas", ops);
  await ok(
    f.s.victor.request("POST", `/api/v1/units/${soporteUnit}/members`, { userId: f.benId, role: "member" }),
  );
  ({ server: zendesk, account: soporteAt } = await seedSharedZendesk(f, {
    label: "soporte@",
    audience: { kind: "units", unitIds: [soporteUnit, ventasUnit] },
  }));
}, 240_000);

beforeEach(async () => {
  // Many calls by the same people in one file: each case starts its own day.
  await q("delete from app.connect_requests");
  await q("delete from app.connect_work_calls");
  await q("delete from app.agent_tool_calls where tool = any($1)", [[CONNECT_TOOL, CONNECTIONS_TOOL]]);
});

afterEach(() => {
  assertNoGlobalFetch(f.s);
  f.s.fake.setScenario({});
});

afterAll(async () => {
  await f?.stop();
});

describe("one person's day is one limit, in chat and in Work Zone", () => {
  it(`${CONNECT_LIMITS.connectPerDay} connect calls from Work Zone refuse the next one in chat`, async () => {
    await earlierWorkCalls(CONNECT_LIMITS.connectPerDay - 1, "connect");
    expect(await chatConnect({ service: "Notion" })).toMatchObject({ outcome: "card_posted" });
    expect(await chatConnect({ service: "Trello" })).toMatchObject({ ok: false, code: "limit_reached" });
  });

  it("connect and connections are counted apart, and yesterday's calls not at all", async () => {
    await earlierWorkCalls(CONNECT_LIMITS.connectPerDay, "connections");
    expect(await chatConnect({ service: "Notion" })).toMatchObject({ outcome: "card_posted" });
    await earlierWorkCalls(CONNECT_LIMITS.connectPerDay, "connect");
    await q("update app.connect_work_calls set created_at = now() - interval '25 hours'");
    expect(await chatConnect({ service: "Trello" })).toMatchObject({ outcome: "card_posted" });
  });

  it("the person's chat calls refuse the next one from Work Zone, for both tools", async () => {
    const origin = await anaPrompt();
    await earlierBotCalls(CONNECT_LIMITS.connectPerDay, CONNECT_TOOL);
    await earlierBotCalls(CONNECT_LIMITS.connectionsPerDay, CONNECTIONS_TOOL);
    const before = await world();
    expect(await connect(origin, { service: "Notion" })).toEqual(refusal("limit_reached"));
    expect(await connections(origin, { action: "list", service: "Zendesk" })).toEqual(
      refusal("limit_reached", "Zendesk"),
    );
    expect(await world()).toEqual(before);
  });

  it("calls that arrive together, half in chat and half in Work Zone, take the last one once", async () => {
    await earlierWorkCalls(CONNECT_LIMITS.connectPerDay - 1, "connect");
    const [a, b, turn] = [await anaPrompt(), await anaPrompt(), await f.turnOf(f.ana, f.novaDm, f.novaId)];
    const chat = (service: string) => f.connect(turn, { service }).then((r) => r.body?.ok === true);
    const work = (origin: WorkPromptOrigin, service: string) =>
      connect(origin, { service }).then((r) => r.kind === "card");
    const taken = await Promise.all([
      work(a, "Notion"),
      chat("Notion"),
      work(b, "Trello"),
      chat("Trello"),
      work(a, "Trello"),
    ]);
    expect(taken.filter(Boolean)).toHaveLength(1);
    const [used] = await q(
      `select (select count(*)::int from app.connect_work_calls)
            + (select count(*)::int from app.agent_tool_calls where tool = $1 and decision = 'allowed') as n`,
      [CONNECT_TOOL],
    );
    expect(used?.n).toBe(CONNECT_LIMITS.connectPerDay);
  });

  it("calls of one prompt that arrive together stop at the prompt's limit", async () => {
    const origin = await anaPrompt();
    const answers = await Promise.all(
      ["Notion", "Trello", "Nowhere", "Notion", "Trello"].map((service) => connect(origin, { service })),
    );
    const refused = answers.filter((a) => a.kind === "refused");
    expect(refused.map((a) => a.code)).toEqual(["limit_reached", "limit_reached"]);
    expect(await world()).toMatchObject({ calls: CONNECT_LIMITS.connectPerTurn });
  });
});

describe("who may start one", () => {
  const nothing = async (origin: WorkPromptOrigin) => {
    const before = await world();
    expect(await connect(origin, { service: "Notion" })).toEqual(refusal("not_in_turn"));
    expect(await connections(origin, { action: "list", service: "Zendesk" })).toEqual(
      refusal("not_in_turn", "Zendesk"),
    );
    expect(await world()).toEqual(before);
  };

  it("the author does; the request, its card and its call are theirs, not the session creator's", async () => {
    const origin = await anaPrompt();
    const row = await cardOf(connect(origin, { service: "Notion" }), "sign_in");
    expect(row).toMatchObject({
      asker_user_id: f.anaId,
      work_session_id: origin.workSessionId,
      prompt_id: origin.promptId,
      agent_id: null,
      turn_event_id: null,
      conversation_id: null,
      card_message_id: null,
      intent: "connect",
      state: "idle",
      audience: { kind: "owner" },
      tainted: false,
    });
    expect(await cardRow(row.id)).toMatchObject({ asker_user_id: f.anaId });
    expect(await q("select user_id, prompt_id, tool from app.connect_work_calls")).toEqual([
      { user_id: f.anaId, prompt_id: origin.promptId, tool: "connect" },
    ]);
  });

  it("nobody in the author's place: the creator and device owner, another reader, someone who can't read", async () => {
    const origin = await anaPrompt();
    for (const authorUserId of [f.s.victorId, f.benId, f.s.samId]) await nothing({ ...origin, authorUserId });
    await nothing({ ...origin, organizationId: f.s.orgB, authorUserId: f.s.eveId });
    await nothing({ ...origin, promptId: randomUUID() });
    await nothing({ ...origin, workSessionId: await newSession() });
  });

  it("no prompt a bot wrote or proposed, and none of a session a bot started", async () => {
    await nothing(await anaPrompt({ authorAgentId: f.novaId }));
    await nothing(await anaPrompt({ proposedByAgentId: f.novaId }));
    await nothing(await newPrompt(await newSession({ startedByAgentId: f.novaId })));
  });

  it("no prompt that is not the session's running one, or that holds someone else's text", async () => {
    for (const status of ["queued", "dispatched", "completed", "failed", "cancelled"])
      await nothing(await anaPrompt({ status }));
    const steered = await anaPrompt();
    await newPrompt(steered.workSessionId, { author: f.benId, steeredInto: steered.promptId });
    await nothing(steered);
    const byBot = await anaPrompt();
    await newPrompt(byBot.workSessionId, { steeredInto: byBot.promptId, authorAgentId: f.novaId });
    await nothing(byBot);
  });

  it("the author's own steer keeps the turn theirs", async () => {
    const origin = await anaPrompt();
    await newPrompt(origin.workSessionId, { steeredInto: origin.promptId, status: "completed" });
    await cardOf(connect(origin, { service: "Notion" }), "sign_in");
  });

  it("no author who lost the session, and none on a device or folder that is gone", async () => {
    const lost = await anaPrompt();
    await q(
      "update app.device_grants set revoked_at = now() where device_id = $1 and principal_id = $2 and revoked_at is null",
      [deviceId, f.anaId],
    );
    try {
      await nothing(lost);
    } finally {
      await shareDevice(f.s.victor, deviceId, f.anaId);
    }
    const removed = await anaPrompt();
    await q(
      "update app.projects set removed_at = now() where id = (select project_id from app.work_sessions where id = $1)",
      [removed.workSessionId],
    );
    await nothing(removed);
  });
});

describe("the checks before anything is looked up", () => {
  it("a key typed as any name is refused, never stored nor audited", async () => {
    const origin = await anaPrompt();
    const before = await world();
    const typed: ConnectInput[] = [
      { service: TYPED_KEY },
      { service: "Notion", account: TYPED_KEY.slice(0, 60) },
      { service: "Notion", workspace: TYPED_KEY.slice(0, 60) },
      { service: "Notion", for: { kind: "teams", names: [TYPED_KEY.slice(0, 60)] } },
      { service: "Notion", for: { kind: "bot", name: TYPED_KEY.slice(0, 60) } },
    ];
    for (const input of typed)
      expect(await connect(origin, input)).toMatchObject({ kind: "refused", code: "key_in_chat" });
    expect(
      await connections(origin, {
        action: "disconnect",
        service: "Zendesk",
        account: TYPED_KEY.slice(0, 60),
      }),
    ).toMatchObject({ kind: "refused", code: "key_in_chat" });
    expect(await world()).toEqual(before);
    const rows = await audits(origin.promptId);
    expect(rows).toHaveLength(typed.length + 1);
    expect(JSON.stringify(rows)).not.toContain(TYPED_KEY.slice(0, 20));
  });

  it("the prompt's limit is 3 connect and 5 connections calls; a refused call is not counted", async () => {
    const origin = await anaPrompt();
    for (let i = 0; i < CONNECT_LIMITS.connectPerTurn; i++)
      expect(await connect(origin, { service: "Nowhere" })).toMatchObject({ outcome: "not_found" });
    expect(await connect(origin, { service: "Notion" })).toEqual(refusal("limit_reached"));
    for (let i = 0; i < CONNECT_LIMITS.connectionsPerTurn; i++)
      expect(await connections(origin, { action: "list", service: "Nowhere" })).toMatchObject({
        outcome: "not_found",
      });
    expect(await connections(origin, { action: "list", service: "Zendesk" })).toEqual(
      refusal("limit_reached", "Zendesk"),
    );
    const other = await newPrompt(await newSession());
    await cardOf(connect(other, { service: "Notion" }), "sign_in");
    expect(await world()).toMatchObject({
      calls: CONNECT_LIMITS.connectPerTurn + CONNECT_LIMITS.connectionsPerTurn + 1,
    });
  });
});

describe("after outside content", () => {
  const marks: Record<string, (o: WorkPromptOrigin) => Promise<unknown>> = {
    "a connector or bridge answer": (o) =>
      q("update app.work_sessions set mcp_tainted = true where id = $1", [o.workSessionId]),
    "the session's own mark": (o) =>
      q("update app.work_sessions set tainted_at = now() where id = $1", [o.workSessionId]),
    "the prompt's text": (o) => q("update app.work_prompts set tainted = true where id = $1", [o.promptId]),
  };

  it.each(Object.keys(marks))("%s: only the author's own account connects", async (mark) => {
    const origin = await anaPrompt();
    await marks[mark]?.(origin);
    const before = await world();
    for (const words of [
      { kind: "company" },
      { kind: "teams", names: ["Soporte"] },
      { kind: "people", names: ["Ben Ortega"] },
      { kind: "bot", name: "Nova" },
    ] satisfies ConnectInput["for"][])
      expect(await connect(origin, { service: "Notion", for: words })).toEqual(refusal("outside_content"));
    expect(await world()).toEqual(before);
    expect(await cardOf(connect(origin, { service: "Notion" }), "sign_in")).toMatchObject({ tainted: true });
  });

  it("a grant is refused, a bot's too; reading and narrowing go on", async () => {
    const origin = await newPrompt(await newSession(), { author: f.s.victorId, tainted: true });
    for (const words of [
      { kind: "people", names: ["Ana Ruiz"] },
      { kind: "bot", name: "Soporte" },
    ] satisfies ConnectInput["for"][])
      expect(await connections(origin, { action: "grant", service: "Zendesk", for: words })).toEqual(
        refusal("outside_content", "Zendesk"),
      );
    expect(await connections(origin, { action: "list", service: "Zendesk" })).toMatchObject({
      kind: "listed",
    });
    const row = await cardOf(connections(origin, { action: "disconnect", service: "Zendesk" }), "confirm");
    expect(row).toMatchObject({ tainted: true, change: { kind: "disconnect" } });
  });

  it("content that arrives while the service is checked still stops a card for others", async () => {
    const origin = await newPrompt(await newSession(), { author: f.s.victorId });
    const readDuringPreview = whilePreviewing(() =>
      q("update app.work_sessions set mcp_tainted = true where id = $1", [origin.workSessionId]),
    );
    try {
      const answer = await connect(origin, { service: "Notion", for: { kind: "company" } });
      expect(readDuringPreview.ran()).toBe(1);
      expect(answer).toEqual(refusal("outside_content"));
      expect(await world()).toMatchObject({ requests: 0, cards: 0 });
    } finally {
      readDuringPreview.stop();
    }
  });
});

/** Runs `then` once, when the API asks the service how people sign in: between the checks and the card. */
function whilePreviewing(then: () => Promise<unknown>) {
  const { fake } = f.s;
  const { handle } = fake;
  let ran = 0;
  fake.handle = (req, res, url) => {
    if (ran > 0) return handle(req, res, url);
    ran += 1;
    void then().then(() => handle(req, res, url));
    return true;
  };
  return {
    ran: () => ran,
    stop: () => {
      fake.handle = handle;
    },
  };
}

describe("who it is for", () => {
  it("a member's words follow the chat rule: over-reach asks, an unknown name and an unseen bot read as not found", async () => {
    const origin = await anaPrompt();
    const row = await cardOf(connect(origin, { service: "Notion", for: { kind: "company" } }), "choice");
    expect(row).toMatchObject({ change: { question: "over_reach" }, audience: null });
    expect(
      await connect(origin, { service: "Notion", for: { kind: "teams", names: ["Nadie"] } }),
    ).toMatchObject({
      kind: "refused",
      sentence: connectText("en", "model_name_not_found", { name: "Nadie" }),
    });
    expect(await connect(origin, { service: "Notion", for: { kind: "bot", name: "Ghost" } })).toMatchObject({
      kind: "refused",
      code: "not_allowed",
      sentence: connectText("en", "model_bot_not_found", { name: "Ghost" }),
    });
  });

  it("an admin connects a bot's account, asked either way", async () => {
    const origin = await newPrompt(await newSession(), { author: f.s.victorId });
    const words = { kind: "bot", name: "Soporte" } as const;
    const asked = await cardOf(connect(origin, { service: "Notion", for: words }), "sign_in");
    expect(asked.audience).toEqual({ kind: "bot", agentId: f.soporteId });
    const granted = await cardOf(
      connections(origin, { action: "grant", service: "Trello", for: words }),
      "sign_in",
    );
    expect(granted).toMatchObject({ intent: "connect", audience: { kind: "bot", agentId: f.soporteId } });
  });
});

describe("the card in the session", () => {
  it("is one record with the coarse fields and one event that says its id; no chat hears of it", async () => {
    const origin = await anaPrompt();
    const messages = (await world()).messages;
    const row = await cardOf(connect(origin, { service: "Notion", account: "ana@private.test" }), "sign_in");
    expect(row.label).toBe("ana@private.test");
    const card = await cardRow(row.id);
    expect(card).toEqual({
      request_id: row.id,
      organization_id: f.s.orgA,
      work_session_id: origin.workSessionId,
      asker_user_id: f.anaId,
      widget: "sign_in",
      state: "idle",
      service: "Notion",
      expires_at: row.expires_at,
      outcome: null,
      change: null,
      updated_at: row.updated_at,
    });
    expect(await cardEvents(origin.workSessionId)).toEqual([cardEvent(row.id)]);
    expect((await world()).messages).toBe(messages);
  });

  it("is read by the session's readers and by nobody else", async () => {
    const origin = await anaPrompt();
    const row = await cardOf(connect(origin, { service: "Notion" }), "sign_in");
    const read = (userId: string) =>
      inTenant<Json[]>(userId, (tx) =>
        tx.select({ id: connectSessionCards.requestId }).from(connectSessionCards),
      );
    for (const reader of [f.anaId, f.benId, f.s.victorId])
      expect(await read(reader)).toEqual([{ id: row.id }]);
    expect(await read(f.s.samId)).toEqual([]);
  });

  it("the same ask from the same prompt answers the same request; another ask is another", async () => {
    const origin = await anaPrompt();
    const first = await cardOf(connect(origin, { service: "Notion" }), "sign_in");
    const again = await cardOf(connect(origin, { service: "notion" }), "sign_in");
    expect(again.id).toBe(first.id);
    expect(await cardEvents(origin.workSessionId)).toEqual([cardEvent(first.id)]);
    const other = await cardOf(connect(origin, { service: "Notion", account: "ventas@" }), "sign_in");
    expect(other.id).not.toBe(first.id);
    expect(await world()).toMatchObject({ requests: 2, cards: 2, calls: 3 });
  });

  it("the same ask twice at once is one card", async () => {
    const origin = await anaPrompt();
    const [a, b] = await Promise.all([
      cardOf(connect(origin, { service: "Notion" }), "sign_in"),
      cardOf(connect(origin, { service: "Notion" }), "sign_in"),
    ]);
    expect(a.id).toBe(b.id);
    expect(await cardEvents(origin.workSessionId)).toEqual([cardEvent(a.id)]);
  });

  it("a new ask replaces the author's open card in the same session only, and says so", async () => {
    const session = await newSession();
    const old = await cardOf(connect(await newPrompt(session), { service: "Notion" }), "sign_in");
    const bens = await (async () => {
      await q("update app.work_prompts set status = 'completed' where work_session_id = $1", [session]);
      return cardOf(connect(await newPrompt(session, { author: f.benId }), { service: "Notion" }), "sign_in");
    })();
    const elsewhere = await cardOf(connect(await anaPrompt(), { service: "Notion" }), "sign_in");
    expect(await chatConnect({ service: "Notion" })).toMatchObject({ outcome: "card_posted" });
    const [inChat] = await q("select id from app.connect_requests where work_session_id is null");
    const stateOf = async (id: string) =>
      (await q("select state from app.connect_requests where id = $1", [id]))[0]?.state;
    expect(await stateOf(old.id)).toBe("idle");

    await q("update app.work_prompts set status = 'completed' where work_session_id = $1", [session]);
    const fresh = await cardOf(connect(await newPrompt(session), { service: "Notion" }), "sign_in");
    expect(await stateOf(old.id)).toBe("superseded");
    expect(await cardRow(old.id)).toMatchObject({ state: "superseded" });
    for (const open of [bens.id, elsewhere.id, inChat?.id, fresh.id])
      expect(await stateOf(open)).toBe("idle");
    expect(await cardEvents(session)).toEqual([old.id, bens.id, fresh.id, old.id].map((id) => cardEvent(id)));
  });

  it("a prompt stopped while the service is checked answers turn_stopped and leaves nothing but its call", async () => {
    const origin = await anaPrompt();
    const stopped = whilePreviewing(() =>
      q("update app.work_prompts set status = 'cancelled', completed_at = now() where id = $1", [
        origin.promptId,
      ]),
    );
    try {
      const answer = await connect(origin, { service: "Notion" });
      expect(stopped.ran()).toBe(1);
      expect(answer).toEqual(refusal("turn_stopped"));
      expect(await world()).toMatchObject({ requests: 0, cards: 0, calls: 1 });
      expect(await cardEvents(origin.workSessionId)).toEqual([]);
      expect((await audits(origin.promptId)).at(-1)).toMatchObject({
        result: "denied",
        metadata: { outcome: "turn_stopped" },
      });
    } finally {
      stopped.stop();
    }
  });

  it("speaks the language of the author's newest card on either surface", async () => {
    expect((await connect(await anaPrompt(), { service: "Nowhere" })).language).toBe("en");
    expect(await chatConnect({ service: "Trello", language: "es" })).toMatchObject({
      outcome: "card_posted",
    });
    const origin = await anaPrompt();
    const answer = await connect(origin, { service: "Notion" });
    expect(answer).toMatchObject({ kind: "card", language: "es" });
    expect(await cardOf(Promise.resolve(answer), "sign_in")).toMatchObject({ language: "es" });
    const again = await connect(origin, { service: TYPED_KEY });
    expect(again).toMatchObject({ language: "es", sentence: expect.stringContaining("clave") });
  });

  it("a request and its record move together, every time, in one event each", async () => {
    const origin = await anaPrompt();
    const row = await cardOf(connect(origin, { service: "Notion" }), "sign_in");
    await inTenant(f.anaId, async (tx) => {
      const loaded = await loadAnyConnectRequest(tx, row.id, { lock: true });
      if (!loaded) throw new Error("no request");
      const pending = await transition(tx, loaded, { widget: "sign_in", state: "pending" });
      if (!pending) throw new Error("not moved");
      await updateConnectCard(tx, core(), pending);
      const done = await transition(
        tx,
        pending,
        { widget: "receipt", state: "done" },
        { outcome: "connected", providerLabel: "ana@private.test", expiresAt: null },
      );
      if (!done) throw new Error("not moved");
      await updateConnectCard(tx, core(), done);
    });
    const [request] = await q("select * from app.connect_requests where id = $1", [row.id]);
    expect(await cardRow(row.id)).toMatchObject({
      widget: "receipt",
      state: "done",
      outcome: "connected",
      expires_at: null,
      updated_at: request?.updated_at,
    });
    expect(await cardEvents(origin.workSessionId)).toEqual(
      [row.id, row.id, row.id].map((id) => cardEvent(id)),
    );
  });

  it("an author who lost the session still closes their card", async () => {
    const origin = await anaPrompt();
    const row = await cardOf(connect(origin, { service: "Notion" }), "sign_in");
    await q(
      "update app.device_grants set revoked_at = now() where device_id = $1 and principal_id = $2 and revoked_at is null",
      [deviceId, f.anaId],
    );
    try {
      await inTenant(f.anaId, async (tx) => {
        const loaded = await loadAnyConnectRequest(tx, row.id, { lock: true });
        const closed = loaded && (await transition(tx, loaded, { widget: "sign_in", state: "expired" }));
        if (!closed) throw new Error("not moved");
        await updateConnectCard(tx, core(), closed);
      });
      expect(await cardRow(row.id)).toMatchObject({ state: "expired" });
    } finally {
      await shareDevice(f.s.victor, deviceId, f.anaId);
    }
  });
});

describe("connections from a prompt", () => {
  it("a list answers inline: no request, no card, no event", async () => {
    const origin = await newPrompt(await newSession(), { author: f.s.victorId });
    const before = await world();
    expect(await connections(origin, { action: "list", service: "zendesk" })).toEqual({
      kind: "listed",
      service: "Zendesk",
      accounts: [
        {
          label: "soporte@",
          audience: { kind: "teams", names: ["Soporte", "Ventas"], more: 0 },
          canUse: false,
        },
      ],
      language: "en",
    });
    expect(await world()).toEqual({ ...before, calls: before.calls + 1 });
  });

  it("grant, revoke and disconnect each ask once and apply nothing", async () => {
    const origin = await newPrompt(await newSession(), { author: f.s.victorId });
    const audience = () =>
      q("select kind, target_id from app.connector_account_audiences where account_id = $1", [soporteAt.id]);
    const before = await audience();
    const cards = [
      await cardOf(
        connections(origin, { action: "grant", service: "Zendesk", for: { kind: "company" } }),
        "confirm",
      ),
      await cardOf(
        connections(origin, {
          action: "revoke",
          service: "Zendesk",
          for: { kind: "teams", names: ["Ventas"] },
        }),
        "confirm",
      ),
      await cardOf(connections(origin, { action: "disconnect", service: "Zendesk" }), "confirm"),
    ];
    expect(cards.map((c) => c.change.kind)).toEqual(["grant", "revoke", "disconnect"]);
    for (const card of cards) {
      expect(card).toMatchObject({
        intent: "connections",
        server_id: zendesk.id,
        account_id: soporteAt.id,
        work_session_id: origin.workSessionId,
        state: "idle",
      });
      const record = await cardRow(card.id);
      expect(record).toMatchObject({ widget: "confirm", change: card.change.kind, service: "Zendesk" });
      expect(JSON.stringify(record)).not.toContain("soporte@");
    }
    expect(await audience()).toEqual(before);
    expect(await cardEvents(origin.workSessionId)).toEqual(cards.map((c) => cardEvent(c.id)));
  });

  it("a choice between accounts resumes from its row, with the prompt long over", async () => {
    await seedSharedZendesk(f, { label: "ventas@", audience: { kind: "units", unitIds: [soporteUnit] } });
    try {
      const origin = await newPrompt(await newSession(), { author: f.s.victorId });
      const asked = await cardOf(connections(origin, { action: "disconnect", service: "Zendesk" }), "choice");
      await q("update app.work_prompts set status = 'completed', completed_at = now() where id = $1", [
        origin.promptId,
      ]);
      const option = asked.options.find((o: Json) => o.label === "ventas@");
      const victor = { organizationId: f.s.orgA, userId: f.s.victorId };
      expect(await resumeConnectionsChoice(core(), perms(), victor, asked.id, option.id)).toMatchObject({
        kind: "card",
        widget: "confirm",
        requestId: asked.id,
        label: "ventas@",
      });
      expect(await cardRow(asked.id)).toMatchObject({ widget: "confirm", change: "disconnect" });
    } finally {
      await q("delete from app.connector_accounts where label = 'ventas@'");
    }
  });
});

describe("the audit", () => {
  it("names the author as a person, the session and the device, and holds ids and codes only", async () => {
    const origin = await anaPrompt();
    const row = await cardOf(connect(origin, { service: "Notion", account: "ana@private.test" }), "sign_in");
    await connect(origin, { service: "Nowhere" });
    await connections(origin, { action: "list", service: "Zendesk" });
    const rows = await audits(origin.promptId);
    const base = {
      actor_kind: "user",
      actor_id: f.anaId,
      user_id: f.anaId,
      agent_id: null,
      session_id: origin.workSessionId,
      device_id: deviceId,
      resource_type: "connect_request",
      result: "success",
    };
    expect(rows).toEqual([
      {
        ...base,
        action: "connector.connect_requested",
        resource_id: row.id,
        metadata: {
          promptId: origin.promptId,
          requestId: row.id,
          serverId: row.server_id,
          outcome: "card_posted",
          station: 6,
        },
      },
      expect.objectContaining({ ...base, resource_id: origin.promptId }),
      expect.objectContaining({
        ...base,
        action: "connector.connections_requested",
        metadata: expect.objectContaining({ action: "list", requestId: null }),
      }),
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/Notion|Nowhere|Zendesk|private\.test|https?:/u);
  });
});

describe("a person's decision", () => {
  it("the chat loader reads no session request; the other reads it for its asker alone", async () => {
    const row = await cardOf(connect(await anaPrompt(), { service: "Notion" }), "sign_in");
    const load = (userId: string) =>
      inTenant<unknown[]>(userId, async (tx) => [
        await loadConnectRequest(tx, row.id),
        (await loadAnyConnectRequest(tx, row.id))?.id ?? null,
      ]);
    expect(await load(f.anaId)).toEqual([null, row.id]);
    for (const other of [f.s.victorId, f.benId]) expect(await load(other)).toEqual([null, null]);
  });

  it("every decision route answers 404 to another reader of the session and moves nothing", async () => {
    const row = await cardOf(connect(await anaPrompt(), { service: "Notion" }), "sign_in");
    const { action_hash: actionHash } = row;
    const routes: Record<string, Json> = {
      "sign-in": { actionHash },
      secret: { actionHash, value: "not-a-real-key" },
      choose: { actionHash, optionIds: ["A".repeat(22)] },
      confirm: { actionHash },
      cancel: { actionHash },
      undo: { undoHash: actionHash },
      "connect-again": { actionHash },
    };
    for (const [route, body] of Object.entries(routes)) {
      const res = await f.ben.request("POST", `/api/v1/connect/${row.id}/${route}`, body);
      expect(res.status, `${route}: ${JSON.stringify(res.body)}`).toBe(404);
    }
    expect((await f.ben.request("GET", `/api/v1/connect/${row.id}/options?q=`)).status).toBe(404);
    expect((await q("select state from app.connect_requests"))[0]).toEqual({ state: "idle" });
  });

  it("a decision resumes the pipeline from the row after the prompt ended, and only for its asker", async () => {
    const origin = await anaPrompt();
    const row = await cardOf(connect(origin, { service: "Notion", for: { kind: "company" } }), "choice");
    await q("update app.work_prompts set status = 'completed', completed_at = now() where id = $1", [
      origin.promptId,
    ]);
    await q("update app.work_sessions set status = 'idle' where id = $1", [origin.workSessionId]);
    const justMe = { optionId: row.options[0].id as string };
    const advance = (userId: string) =>
      advanceConnect(core(), { organizationId: f.s.orgA, userId }, row.id, justMe);
    for (const other of [f.benId, f.s.victorId])
      expect(await advance(other)).toMatchObject({ kind: "refused", code: "not_in_turn" });
    expect(await advance(f.anaId)).toMatchObject({ kind: "card", widget: "sign_in", requestId: row.id });
    expect(await cardRow(row.id)).toMatchObject({ widget: "sign_in", state: "idle" });
    expect(await cardEvents(origin.workSessionId)).toEqual([cardEvent(row.id), cardEvent(row.id)]);
  });
});
