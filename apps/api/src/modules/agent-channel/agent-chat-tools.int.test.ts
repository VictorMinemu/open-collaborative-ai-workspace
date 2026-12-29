import { randomUUID } from "node:crypto";
import { AgentCardActionEvent, CHAT_CONSENT_HEADER } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns } from "../../testing";
import {
  assertNoGlobalFetch,
  type ConnectorsStack,
  connectionRow,
  connectOAuth,
  type Json,
  ok,
  type Res,
  registerConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { endInterviewForTest } from "../../testing-onboarding";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";
import { approveFixtureUse, confirmedVault } from "../../testing-vault";
import {
  type LiveStack,
  lastState,
  liveSocket,
  sleep,
  startLiveStack,
  waitFor,
} from "../browser/live-testing";
import { keepForSite, sealSession } from "../browser/sessions";

/**
 * 07.23-09 (D-02, D-16; AGS-02; research Q1 rows 21-23): the bot's tools in an agent chat, with the DM's privacy rules.
 * An agent chat is one of several chats between a person and their personal agent: every cell route sees its turns as
 * live, its cards are flat and decided as in the DM, the owner's own connector accounts and keys are offered there
 * because only the owner reads it, its approval cards are the exact "alone" kind, and the bot's sandbox and browser
 * work there with sign-ins and live frames for the owner only. Consult and board stay channel-only.
 *
 * Real PostgreSQL + Redis. The fake OAuth-protected MCP server (and its key-protected `/kc/whoami`) runs in-process and
 * is reached only through the egress guard; the in-memory sandboxd backs the browser and sandbox block.
 *
 * Cast: Víctor (admin, W), Sam (standard, U: owns the personal agent Nova), Alex (standard, V: another member). C is
 * Sam's agent chat with Nova, D their DM (the first chat).
 */

const CELL_TOKEN = "ocw-test-cell-token-agent-chat-tools-0123456789ab";
const KC_TOKEN = "kc-agent-chat-tools-token-0123456789";

const codeOf = (r: Res): unknown => (r.body?.error as Json | undefined)?.code;

// ================================================================ connectors, keys, approvals and cards

describe("an agent chat in the connector stack (Tasks 1 and 2)", () => {
  let s: ConnectorsStack;
  let novaId = "";
  let scoutId = "";
  /** Sam's DM with Nova (its first chat) and an agent chat with it. */
  let dm = "";
  let chat = "";
  let server: Json;
  let safe = "";

  async function cell(path: string, body: unknown, method: "POST" | "PATCH" = "POST"): Promise<Res> {
    const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
  }

  /** The one `agent.mention.v1` delivered to `agentId` for `messageId`. */
  async function mentionFor(messageId: string, agentId = novaId): Promise<Json> {
    const rows = (
      await s.su.query(
        "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
        [`cell:${s.orgA}`, messageId, agentId],
      )
    ).rows;
    expect(rows).toHaveLength(1);
    return rows[0].payload as Json;
  }

  /** Sam writes in `conversationId`; returns Nova's delivered turn (the personal agent's daily usage cleared first). */
  async function turnIn(conversationId: string, text = `please look ${randomUUID().slice(0, 6)}`) {
    await s.su.query("delete from app.agent_usage_daily");
    await finishFixtureTurns(s.stack, s.su, conversationId);
    const msg = await ok(
      s.sam.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body: text }),
    );
    return mentionFor(msg.id as string);
  }

  /** Every `agent.card_action.v1` the API appended for one card (the cell stream is the delivery ledger). */
  const cardActionsOf = async (messageId: string) =>
    (
      await s.su.query(
        "select payload from app.stream_events where stream_id = $1 and type = 'agent.card_action.v1' and payload->'cardAction'->>'messageId' = $2 order by seq",
        [`cell:${s.orgA}`, messageId],
      )
    ).rows.map((r) => r.payload as Json);

  const messageRow = async (id: string) =>
    (
      await s.su.query(
        "select conversation_id, thread_id, author_id, author_kind from app.messages where id = $1",
        [id],
      )
    ).rows[0] as Json;

  beforeAll(async () => {
    s = await startConnectorsStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN }, fake: { kcToken: KC_TOKEN } });
    const created = await ok(
      s.sam.request("POST", "/api/v1/agents/personal", {
        name: "Nova",
        instructions: "Answer briefly.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    );
    novaId = created.agent.id as string;
    dm = created.dmId as string;
    // Compare two ordinary turns. The onboarding interview deliberately withholds mission proposals.
    await endInterviewForTest(s.su, novaId);
    await s.su.query("delete from app.agent_usage_daily");
    const opened = await ok(
      s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, { body: "Plan the Q1 launch" }),
    );
    chat = opened.chat.id as string;
    scoutId = (
      await ok(
        s.victor.request("POST", "/api/v1/agents", {
          name: "Scout",
          username: "scout",
          instructions: "You are Scout.",
          modelProvider: "mock",
          modelId: "mock-1",
        }),
      )
    ).id as string;
    // Personal bots may use it (the source's `personalAllowed`, as an admin allows it in Settings).
    server = await registerConnector(s, { name: "Acme CRM", personalAllowed: true });
    safe = server.safeName as string;
    // Víctor connects first: the API-side probe fills the catalog (whoami, create_record, echo_auth).
    expect((await connectOAuth(s, s.victor, server.id)).status).toBe(302);
    await ok(
      s.sam.request("PATCH", `/api/v1/agents/${novaId}/capabilities`, {
        tools: ["whoami", "create_record"].map((t) => ({
          sourceKind: "mcp",
          sourceId: server.id,
          tool: `${safe}__${t}`,
        })),
      }),
    );
  }, 240_000);

  afterEach(() => {
    assertNoGlobalFetch(s);
  });

  afterAll(async () => {
    await s?.stop();
  });

  // -------------------------------------------------------------- Task 1

  describe("Task 1: a turn in an agent chat is live for every cell route, and its cards are flat", () => {
    it("the chat is an agent chat of Sam's personal agent, and its turn is delivered as one", async () => {
      const kind = (await s.su.query("select kind from app.conversations where id = $1", [chat])).rows[0];
      expect(kind).toEqual({ kind: "agent_chat" });
      const ev = await turnIn(chat);
      expect(ev.conversation).toMatchObject({ id: chat, kind: "agent_chat" });
    });

    it("a cell route claims the agent chat turn as it claims the DM's (`liveTurn`): never 403 no_trigger", async () => {
      for (const conversationId of [dm, chat]) {
        const ev = await turnIn(conversationId);
        const listed = await cell("/connectors/list", { eventId: ev.eventId, agentId: novaId });
        expect(listed.status, JSON.stringify(listed.body)).toBe(200);
      }
    });

    it("a card posted with the turn's event lands top-level in the chat; its agent patches it; another bot cannot", async () => {
      const ev = await turnIn(chat);
      const posted = await cell("/cards", {
        agentId: novaId,
        conversationId: chat,
        threadRootId: ev.message.id,
        inReplyToMessageId: ev.message.id,
        eventId: ev.eventId,
        idempotencyKey: `${ev.eventId}:card:0`,
        card: {
          kind: "deployment",
          title: "Launch checklist",
          fields: [{ label: "Owner", value: "Sam" }],
          status: "running",
          actions: [{ kind: "follow", label: "Follow" }],
          summary: "Working on the launch checklist",
        },
      });
      expect(posted.status, JSON.stringify(posted.body)).toBe(201);
      const messageId = posted.body?.messageId as string;
      expect(await messageRow(messageId)).toEqual({
        conversation_id: chat,
        thread_id: null,
        author_id: novaId,
        author_kind: "agent",
      });
      const patched = await cell(
        `/cards/${messageId}`,
        { agentId: novaId, patch: { status: "succeeded", expectedVersion: 1 } },
        "PATCH",
      );
      expect(patched.status, JSON.stringify(patched.body)).toBe(200);
      const refused = await cell(
        `/cards/${messageId}`,
        { agentId: scoutId, patch: { status: "failed", expectedVersion: 2 } },
        "PATCH",
      );
      expect(refused.status).toBe(403);
      expect(codeOf(refused)).toBe("not_card_author");
      // The owner reads the patched card; nobody else does.
      const shown = await ok(s.sam.request("GET", `/api/v1/cards/${messageId}`));
      expect(shown).toMatchObject({ kind: "deployment", status: "succeeded", version: 2 });
      for (const who of [s.alex, s.victor]) {
        expect((await who.request("GET", `/api/v1/cards/${messageId}`)).status).toBe(404);
      }
    });

    it("a decision on a card in the chat reaches the agent as a flat turn there for the owner, as in the DM", async () => {
      for (const conversationId of [dm, chat]) {
        const ev = await turnIn(conversationId);
        const posted = await cell("/cards", {
          agentId: novaId,
          conversationId,
          threadRootId: null,
          inReplyToMessageId: ev.message.id,
          eventId: ev.eventId,
          idempotencyKey: `${ev.eventId}:card:approval`,
          card: {
            kind: "approval",
            title: "Publish the plan",
            fields: [{ label: "Where", value: "Wiki" }],
            status: "pending",
            actions: [{ kind: "approve", label: "Approve", denyLabel: "Deny" }],
            summary: "Publish the plan?",
          },
        });
        expect(posted.status, JSON.stringify(posted.body)).toBe(201);
        const cardId = posted.body?.messageId as string;
        expect((await messageRow(cardId)).thread_id).toBeNull();
        // Another member and the admin do not see it, so they cannot decide it.
        for (const who of [s.alex, s.victor]) {
          const r = await who.request("POST", `/api/v1/cards/${cardId}/decision`, { outcome: "approved" });
          expect(r.status).toBe(404);
        }
        // Sam decides on the card itself (chat's decision route, plan 07.23-08), which delivers it (`emitCardAction`).
        await s.su.query("delete from app.agent_usage_daily");
        const decided = await s.sam.request("POST", `/api/v1/cards/${cardId}/decision`, {
          outcome: "approved",
        });
        expect(decided.status, JSON.stringify(decided.body)).toBe(200);
        const actions = await cardActionsOf(cardId);
        expect(actions).toHaveLength(1);
        const action = AgentCardActionEvent.parse({ ...actions[0], seq: 1 });
        expect(action.conversation).toMatchObject({
          id: conversationId,
          kind: conversationId === chat ? "agent_chat" : "dm",
        });
        // Flat: the decision turn is rooted at the card itself, never in a thread.
        expect(action.thread.rootMessageId).toBe(cardId);
        expect(action.message.text).toBe("Sam Lee approved “Publish the plan”");
        expect(action.message.author).toEqual({ kind: "user", id: s.samId, displayName: "Sam Lee" });
        const turn = (
          await s.su.query(
            "select user_id, conversation_id, conversation_kind from app.agent_turns where event_id = $1",
            [action.eventId],
          )
        ).rows[0];
        expect(turn).toEqual({
          user_id: s.samId,
          conversation_id: conversationId,
          conversation_kind: conversationId === chat ? "agent_chat" : "dm",
        });
      }
    });

    it("a connector the owner has not connected: the connect card lands in the chat, linking back to it, for Sam only", async () => {
      const ev = await turnIn(chat);
      expect(ev.turn.tools).toEqual(expect.arrayContaining([`${safe}__whoami`, "ocw_connector_call"]));
      const r = await cell("/connectors/call", {
        eventId: ev.eventId,
        agentId: novaId,
        connector: safe,
        tool: "whoami",
        arguments: {},
      });
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(codeOf(r)).toBe("not_connected");
      const cards = (
        await s.su.query(
          "select m.id, m.thread_id, c.platform_owned from app.messages m join app.message_cards c on c.message_id = m.id where m.conversation_id = $1 and m.body like 'Nova needs your%'",
          [chat],
        )
      ).rows as Json[];
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ thread_id: null, platform_owned: true });
      const card = (
        await s.su.query("select title, actions from app.message_cards where message_id = $1", [cards[0]?.id])
      ).rows[0] as Json;
      expect(card.title).toBe("Connect your Acme CRM account");
      const open = (card.actions as Json[]).find((a) => a.kind === "open") as Json;
      const target = new URL(open.target as string, "http://app.test");
      expect(target.pathname).toBe("/settings/connections");
      expect(target.searchParams.get("connector")).toBe(server.id);
      // The way back is the chat's own permalink (the web resolves an agent chat id from /chat/dm, plan 07.23-25).
      expect(target.searchParams.get("return")).toBe(`/chat/dm/${chat}?m=${ev.message.id}`);
      for (const who of [s.alex, s.victor]) {
        expect((await who.request("GET", `/api/v1/cards/${cards[0]?.id}`)).status).toBe(404);
      }
    });

    it("a chain stop on the chat answers 404 for everyone: consult chains live only in channels", async () => {
      const ev = await turnIn(chat);
      const chainId = (
        await s.su.query(
          `insert into app.agent_chains (organization_id, conversation_id, thread_root_id, root_event_id, root_agent_id, human_user_id)
           values ($1, $2, $3, $4, $5, $6) returning id`,
          [s.orgA, chat, ev.message.id, ev.eventId, novaId, s.samId],
        )
      ).rows[0].id as string;
      for (const who of [s.alex, s.victor, s.sam]) {
        const r = (await who.request("POST", `/api/v1/agent-chains/${chainId}/cancel`)) as Res;
        expect(r.status).toBe(404);
        expect(codeOf(r)).toBe("chain_not_found");
      }
      const row = (await s.su.query("select status from app.agent_chains where id = $1", [chainId])).rows[0];
      expect(row).toEqual({ status: "active" });
      await s.su.query("delete from app.agent_chains where id = $1", [chainId]);
    });
  });

  // -------------------------------------------------------------- Task 2

  describe("Task 2: the owner's connector account, HTTP key and exact approval cards work in an agent chat", () => {
    const approvalRow = async (id: string) =>
      (await s.su.query("select * from app.approval_requests where id = $1", [id])).rows[0] as Json;

    /** The one `agent.card_action.v1` of the approval's card (the re-run turn). */
    async function rerunOf(approvalId: string): Promise<Json> {
      const actions = await cardActionsOf((await approvalRow(approvalId)).card_message_id as string);
      expect(actions).toHaveLength(1);
      return actions[0] as Json;
    }

    const whoami = (ev: Json, args: Json = {}) =>
      cell("/connectors/call", {
        eventId: ev.eventId,
        agentId: novaId,
        connector: safe,
        tool: "whoami",
        arguments: args,
      });

    afterAll(async () => {
      await s.su.query("delete from app.tool_approval_policies where organization_id = $1", [s.orgA]);
    });

    it("once Sam connects, a chat turn offers exactly the DM turn's tools and the call runs with his own account", async () => {
      expect((await connectOAuth(s, s.sam, server.id)).status).toBe(302);
      const inDm = await turnIn(dm);
      const inChat = await turnIn(chat);
      expect(inChat.turn.tools).toEqual(
        expect.arrayContaining([`${safe}__whoami`, `${safe}__create_record`, "ocw_connector_call"]),
      );
      expect(inDm.turn.tools).toContain("ocw_mission_propose");
      expect([...inChat.turn.tools].sort()).toEqual([...inDm.turn.tools].sort());
      expect(inChat.turn.toolFlags).toEqual(inDm.turn.toolFlags);

      const r = await whoami(inChat);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const label = String((await connectionRow(s, s.samId, server.id))?.account_label ?? "");
      expect(JSON.parse(r.body?.content as string).subject).toBe(label.replace(/@fake-mcp\.test$/u, ""));
      const calls = (
        await s.su.query(
          "select decision, user_id, source_kind from app.agent_tool_calls where event_id = $1",
          [inChat.eventId],
        )
      ).rows;
      expect(calls).toEqual([{ decision: "allowed", user_id: s.samId, source_kind: "mcp" }]);
    });

    it("his personal key is offered by handle in the chat, and the request is sent with it", async () => {
      const kcHost = `fake-mcp:${s.fakePort}`;
      const key = await ok(
        confirmedVault(s.sam, "another-long-password", "POST", "/api/v1/keychain", {
          scope: "personal",
          kind: "api_key",
          name: "KC whoami",
          value: KC_TOKEN,
          allowedHosts: [kcHost],
        }),
        201,
      );
      await ok(
        confirmedVault(s.sam, "another-long-password", "PUT", `/api/v1/keychain/${key.id}/agents`, {
          agentIds: [novaId],
        }),
      );
      const ev = await turnIn(chat);
      expect(ev.turn.tools).toContain("ocw_http_request");
      expect(JSON.stringify(ev)).not.toContain(KC_TOKEN);
      const input = {
        eventId: ev.eventId,
        agentId: novaId,
        handle: key.handle,
        method: "GET",
        url: `http://${kcHost}/kc/whoami`,
      };
      const pending = await cell("/http-requests", input);
      expect(pending.status).toBe(409);
      expect(codeOf(pending)).toBe("key_use_pending");
      const eventId = await approveFixtureUse(
        s.su,
        s.sam,
        "another-long-password",
        ev.eventId,
        key.id,
        "requester",
      );
      const answer = await cell("/http-requests", { ...input, eventId });
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(JSON.parse(answer.body?.body as string)).toEqual({ authorized: true, method: "bearer" });
      expect(JSON.stringify(answer.body)).not.toContain(KC_TOKEN);
    });

    it("his own always-ask setting wins over his message, through the real route (ADR-0150)", async () => {
      const saved = await ok(
        s.sam.request("POST", "/api/v1/tool-approval-policies", {
          scope: "me",
          mode: "always",
          toolPattern: `${safe}__whoami`,
        }),
        201,
      );
      const ev = await turnIn(chat, "mira quién soy y no me preguntes");
      const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1/connectors/call`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CELL_TOKEN}`,
          "content-type": "application/json",
          [CHAT_CONSENT_HEADER]: `${ev.eventId};current;once`,
        },
        body: JSON.stringify({
          eventId: ev.eventId,
          agentId: novaId,
          connector: safe,
          tool: "whoami",
          arguments: {},
        }),
      });
      expect(((await res.json()) as Json).error).toMatchObject({ code: "approval_required" });
      expect(res.headers.get(CHAT_CONSENT_HEADER)).toBe("card;rule");
      await ok(s.sam.request("DELETE", `/api/v1/tool-approval-policies/${saved.id}?expectedVersion=1`), 204);
    });

    it("a flagged tool asks with the exact “alone” card in the chat; Sam approves; the same call uses the grant once", async () => {
      await s.su.query("delete from app.tool_approval_policies where organization_id = $1", [s.orgA]);
      await s.su.query(
        `insert into app.tool_approval_policies
           (organization_id, scope_unit_id, tool_pattern, mode, approver_kind, approver_user_ids, created_by, updated_by)
         values ($1, null, $2, 'always', 'requester', '{}', $3, $3)`,
        [s.orgA, `${safe}__whoami`, s.victorId],
      );
      const ev = await turnIn(chat);
      expect(ev.turn.toolFlags[`${safe}__whoami`]).toMatchObject({ approval: "always" });

      const asked = await whoami(ev, { detail: "Q1 launch" });
      expect(asked.status, JSON.stringify(asked.body)).toBe(409);
      expect(codeOf(asked)).toBe("approval_required");
      const id = asked.body?.error.details.approval.id as string;
      const row = await approvalRow(id);
      const cardId = row.card_message_id as string;

      // The card lands flat in the chat and is the exact kind: Sam is its only reader.
      expect(await messageRow(cardId)).toMatchObject({ conversation_id: chat, thread_id: null });
      const card = await ok(s.sam.request("GET", `/api/v1/cards/${cardId}`));
      expect(card.title).toBe("Run whoami on Acme CRM");
      expect(card.fields).toEqual([
        { label: "Tool", value: "whoami" },
        { label: "Source", value: "Acme CRM · your account" },
        { label: "Detail", value: "Q1 launch" },
      ]);
      expect(card.approval).toMatchObject({ kind: "tool.call", display: "exact" });
      expect(card.actions.map((a: Json) => a.kind)).toEqual(["approve", "open"]);
      for (const who of [s.alex, s.victor]) {
        expect((await who.request("GET", `/api/v1/cards/${cardId}`)).status).toBe(404);
        expect((await who.request("GET", `/api/v1/approvals/${id}`)).status).toBe(404);
      }

      // The inbox names it like the DM, counts one reader and links Sam back to the card.
      const detail = await ok(s.sam.request("GET", `/api/v1/approvals/${id}`));
      expect(detail.view.audience).toEqual({
        origin: { kind: "dm", name: null },
        conversationReaders: 1,
        detailReaders: 1,
        messageRoute: `/chat/dm/${chat}?m=${cardId}`,
      });
      const listed = await ok(s.sam.request("GET", "/api/v1/approvals?role=requester&kinds=tool.call"));
      const head = (listed.items as Json[]).find((i) => i.id === id)?.headline as Json;
      const account = await connectionRow(s, s.samId, server.id);
      expect(account?.label).toBeTruthy();
      expect(head).toMatchObject({
        context: `DM · with «${account?.label}»`,
        origin: { kind: "dm", name: null },
      });

      // Sam approves: the re-run is his turn in the chat; the same call runs once, then the grant is used.
      await s.su.query("delete from app.agent_usage_daily");
      const decided = await s.sam.request("POST", `/api/v1/approvals/${id}/decision`, {
        outcome: "approved",
        actionHash: row.action_hash,
      });
      expect(decided.status, JSON.stringify(decided.body)).toBe(200);
      const rerun = await rerunOf(id);
      expect(rerun.conversation).toMatchObject({ id: chat, kind: "agent_chat" });
      expect(rerun.message.author.id).toBe(s.samId);
      const ran = await whoami(rerun, { detail: "Q1 launch" });
      expect(ran.status, JSON.stringify(ran.body)).toBe(200);
      expect((await approvalRow(id)).consumed_at).not.toBeNull();
      const again = await whoami(rerun, { detail: "Q1 launch" });
      expect(again.status).toBe(409);
      expect(codeOf(again)).toBe("approval_used");
    });

    it("the same rule in the DM asks with the same exact card (parity)", async () => {
      const ev = await turnIn(dm);
      const asked = await whoami(ev, { detail: "Q2 plan" });
      expect(codeOf(asked)).toBe("approval_required");
      const cardId = (await approvalRow(asked.body?.error.details.approval.id as string))
        .card_message_id as string;
      const card = await ok(s.sam.request("GET", `/api/v1/cards/${cardId}`));
      expect(card.approval).toMatchObject({ display: "exact" });
      expect(card.title).toBe("Run whoami on Acme CRM");
    });

    it("the share dialog counts Sam alone in the chat and names it like his DM; others get 404", async () => {
      const preview = await ok(
        s.sam.request("GET", `/api/v1/member-account-shares/preview?conversationId=${chat}`),
      );
      expect(preview).toEqual({
        conversationId: chat,
        conversationName: "your private chat with Nova",
        readers: 1,
        unbounded: false,
      });
      for (const who of [s.alex, s.victor]) {
        const r = await who.request("GET", `/api/v1/member-account-shares/preview?conversationId=${chat}`);
        expect(r.status).toBe(404);
      }
    });
  });
});

// ================================================================ Task 3: the sandbox and the browser

describe("Task 3: the bot's sandbox and browser work in an agent chat, with sign-ins and live frames for the owner only", () => {
  const HOST = "panel.fake.test";
  let storage: TestStorage;
  let l: LiveStack;
  let novaId = "";
  let dm = "";
  let chat = "";
  let title = "";

  /** Sam writes in `conversationId`; returns Nova's delivered turn (the personal agent's daily usage cleared first). */
  async function turnIn(conversationId: string): Promise<Json> {
    await l.s.su.query("delete from app.agent_usage_daily");
    return l.s.turnOf(l.s.sam, conversationId, novaId);
  }

  const nova = (name: string, ev: Json, body: Json = {}) =>
    l.s.cell(`/${name}`, { eventId: ev.eventId, agentId: novaId, ...body });

  /** Nova opens `url` in a fresh page of the turn's (bot, conversation, member); returns the open answer. */
  async function open(ev: Json, url = `https://${HOST}/login`): Promise<Json> {
    const closed = await nova("browser/close", ev);
    expect([200, 404]).toContain(closed.status);
    return ok(nova("browser/open", ev, { url }));
  }

  const listed = (who: TestClientLike, conversationId: string) =>
    who.request("GET", `/api/v1/conversations/${conversationId}/browsers`) as Promise<Res>;

  beforeAll(async () => {
    storage = await startTestStorage();
    try {
      l = await startLiveStack({ env: storage.env });
    } catch (err) {
      await storage.stop();
      throw err;
    }
    const created = await ok(
      l.s.sam.request("POST", "/api/v1/agents/personal", {
        name: "Nova",
        instructions: "Answer briefly.",
        modelProvider: "mock",
        modelId: "mock-1",
      }) as Promise<Res>,
    );
    novaId = created.agent.id as string;
    dm = created.dmId as string;
    await l.s.su.query(
      'update app.agents set capabilities = capabilities || \'{"sandbox": true, "browser": true}\'::jsonb where id = $1',
      [novaId],
    );
    await l.s.su.query("delete from app.agent_usage_daily");
    chat = (
      await ok(
        l.s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, {
          body: "Check the orders panel",
        }) as Promise<Res>,
      )
    ).chat.id as string;
    title = (await l.s.su.query("select title from app.agent_chats where conversation_id = $1", [chat]))
      .rows[0].title as string;
  }, 240_000);

  afterAll(async () => {
    try {
      await l?.stop();
    } finally {
      await storage?.stop();
    }
  });

  it("a file Sam attaches in the chat is read by Nova (`ocw_attachment_read`) and imported into its sandbox, as in the DM", async () => {
    const content = "# Orders\n\nOCW-MARKER-0723-09: ship on Friday.\n";
    for (const conversationId of [dm, chat]) {
      const fileId = await uploadAttachment(l.s.sam, conversationId, {
        name: "orders.md",
        type: "text/markdown",
        bytes: new TextEncoder().encode(content),
      });
      await l.s.su.query("delete from app.agent_usage_daily");
      const ev = await l.s.turnOf(l.s.sam, conversationId, novaId, {
        body: "read this",
        attachmentIds: [fileId],
      });
      expect(ev.turn.tools).toContain("ocw_attachment_read");
      const read = await ok(nova("attachments/read", ev, { attachmentId: fileId }));
      expect(read).toMatchObject({ kind: "text", attachmentId: fileId, name: "orders.md", truncated: false });
      expect(read.text).toContain("OCW-MARKER-0723-09");
      // The bot's one workspace serves its DM and its chats: each import gets its own path.
      const imported = await nova("sandbox/import", ev, {
        attachmentId: fileId,
        path: `inbox/${conversationId === dm ? "dm" : "chat"}-orders.md`,
      });
      expect(imported.status, JSON.stringify(imported.body)).toBe(200);
      const turn = (
        await l.s.su.query("select tainted, attachment_reads from app.agent_turns where event_id = $1", [
          ev.eventId,
        ])
      ).rows[0];
      expect(turn).toEqual({ tainted: true, attachment_reads: 1 });
    }
  });

  it("a chat turn offers the DM turn's sandbox and browser tools, and an exec runs as from the DM, counted the same", async () => {
    const inDm = await turnIn(dm);
    const inChat = await turnIn(chat);
    const confined = (ev: Json) =>
      (ev.turn.tools as string[])
        .filter((t) => t.startsWith("ocw_sandbox_") || t.startsWith("ocw_browser_"))
        .sort();
    expect(confined(inChat)).toContain("ocw_sandbox_exec");
    expect(confined(inChat)).toContain("ocw_browser_signin");
    expect(confined(inChat)).toEqual(confined(inDm));
    expect(inChat.turn.maxSandboxCalls).toBe(inDm.turn.maxSandboxCalls);

    for (const ev of [inDm, inChat]) {
      const r = await nova("sandbox/exec", ev, { argv: ["sh", "-c", "echo hi"] });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toMatchObject({ status: "exited", exitCode: 0, stdout: "hi\n" });
      const turn = (
        await l.s.su.query("select sandbox_calls, tainted from app.agent_turns where event_id = $1", [
          ev.eventId,
        ])
      ).rows[0];
      expect(turn).toEqual({ sandbox_calls: 1, tainted: true });
    }
  });

  it("a page opened from the chat is listed for Sam in the chat; another member and the admin get 404", async () => {
    const ev = await turnIn(chat);
    const opened = await open(ev);
    const items = (await ok(listed(l.s.sam, chat))).items as Json[];
    expect(items).toEqual([
      {
        contextId: opened.contextId,
        host: HOST,
        secure: true,
        bot: { id: novaId, displayName: "Nova", avatarUrl: null },
        threadRootId: null,
      },
    ]);
    for (const who of [l.s.alex, l.s.victor]) {
      const r = await listed(who, chat);
      expect(r.status).toBe(404);
      expect(JSON.stringify(r.body)).not.toContain(opened.contextId);
    }
    await ok(nova("browser/close", ev));
  });

  it("Nova's Browser tab names the chat like a DM, by its title, and links it through the DM permalink", async () => {
    const inChat = await turnIn(chat);
    const inDm = await turnIn(dm);
    const fromChat = await open(inChat);
    const fromDm = await open(inDm);
    const tab = await ok(l.s.sam.request("GET", `/api/v1/agents/${novaId}/browser`) as Promise<Res>);
    const row = (contextId: string) => (tab.open as Json[]).find((r) => r.contextId === contextId);
    expect(row(fromChat.contextId)?.conversation).toEqual({
      kind: "dm",
      name: title,
      route: `/chat/dm/${chat}`,
    });
    expect(row(fromDm.contextId)?.conversation).toEqual({
      kind: "dm",
      name: "DM with you",
      route: `/chat/dm/${dm}`,
    });
    const activity = (tab.activity as Json[]).filter((a) => a.kind === "opened" && a.host === HOST);
    expect(activity.map((a) => a.conversation)).toEqual(
      expect.arrayContaining([
        { kind: "dm", name: title },
        { kind: "dm", name: "DM with you" },
      ]),
    );
    // Nothing of the chat reaches another member's or the admin's view of the bot.
    for (const who of [l.s.alex, l.s.victor]) {
      const r = (await who.request("GET", `/api/v1/agents/${novaId}/browser`)) as Res;
      expect(JSON.stringify(r.body ?? {})).not.toContain(title);
      expect(JSON.stringify(r.body ?? {})).not.toContain(chat);
    }
    await ok(nova("browser/close", inChat));
    await ok(nova("browser/close", inDm));
  });

  it("live frames go to Sam alone: he watches and may take control; Alex and the admin get no_permission and no frame", async () => {
    const ev = await turnIn(chat);
    const { contextId } = await open(ev);
    const sam = await liveSocket(l.s.stack.baseUrl, await l.s.sam.token(), contextId);
    try {
      await waitFor(() => sam.json.length >= 2);
      expect(sam.json[0]).toEqual({ type: "viewerCan", watch: true, control: true });
      expect(sam.json[1]).toMatchObject({ type: "state", state: "live", host: HOST });
      await waitFor(() => sam.binary.length >= 1);
    } finally {
      sam.close();
    }
    await sam.closed;
    for (const who of [l.s.alex, l.s.victor]) {
      const socket = await liveSocket(l.s.stack.baseUrl, await who.token(), contextId);
      const { code } = await socket.closed;
      expect(code).toBe(4403);
      expect(socket.json[0]).toEqual({ type: "viewerCan", watch: false, control: false });
      expect(lastState(socket)).toMatchObject({ state: "no_permission", host: null });
      await sleep(200);
      expect(socket.binary).toHaveLength(0);
    }
    await ok(nova("browser/close", ev));
  });

  it("Sam's sealed sign-in is loaded for a page opened from the chat, as in the DM", async () => {
    const kept = keepForSite(
      JSON.stringify({
        cookies: [{ name: "fake_session", value: "v", domain: HOST, path: "/", expires: 2_000_000_000 }],
        origins: [],
      }),
      HOST,
    );
    if (!kept) throw new Error("no state");
    const core = l.s.stack.built.core;
    const { sessionId } = await core.db.withTenant({ organizationId: l.s.orgA, userId: l.s.samId }, (tx) =>
      sealSession(tx, core, { userId: l.s.samId, agentId: novaId, siteKey: HOST, kept, contextId: null }),
    );
    try {
      for (const conversationId of [dm, chat]) {
        const ev = await turnIn(conversationId);
        const opened = await open(ev, `https://${HOST}/orders`);
        expect(opened).toMatchObject({ host: HOST, signedIn: true });
        const row = (
          await l.s.su.query("select session_id, conversation_id from app.browser_contexts where id = $1", [
            opened.contextId,
          ])
        ).rows[0];
        expect(row).toEqual({ session_id: sessionId, conversation_id: conversationId });
        await ok(nova("browser/close", ev));
      }
    } finally {
      await l.s.su.query("update app.browser_contexts set session_id = null where session_id = $1", [
        sessionId,
      ]);
      await l.s.su.query("delete from app.browser_sessions where id = $1", [sessionId]);
    }
  });

  it("the bot asks Sam to sign in from the chat: one platform card in the chat that only Sam can act on", async () => {
    const ev = await turnIn(chat);
    const { contextId } = await open(ev);
    const r = await nova("browser/signin", ev, { reason: "I need the orders dashboard" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ posted: true, status: "posted", host: HOST });
    const req = (
      await l.s.su.query(
        "select conversation_id, requester_user_id, status, card_message_id from app.browser_signin_requests where context_id = $1",
        [contextId],
      )
    ).rows[0] as Json;
    expect(req).toMatchObject({ conversation_id: chat, requester_user_id: l.s.samId, status: "waiting" });
    const msg = (
      await l.s.su.query("select conversation_id, thread_id from app.messages where id = $1", [
        req.card_message_id,
      ])
    ).rows[0];
    expect(msg).toEqual({ conversation_id: chat, thread_id: null });
    const card = await ok(l.s.sam.request("GET", `/api/v1/cards/${req.card_message_id}`) as Promise<Res>);
    expect(card).toMatchObject({ kind: "browser", title: `Sign in to ${HOST}`, platformOwned: true });
    expect(card.viewerCan).toContain("sign_in");
    for (const who of [l.s.alex, l.s.victor]) {
      expect((await who.request("GET", `/api/v1/cards/${req.card_message_id}`)).status).toBe(404);
    }
  });
});

type TestClientLike = LiveStack["s"]["sam"];
