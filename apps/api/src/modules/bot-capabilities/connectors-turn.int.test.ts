import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns, TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { type AiStack, seedPlan, startAiStack } from "../../testing-ai";
import { insertConnectorAccount } from "../../testing-connectors";
import { confirmedVault } from "../../testing-vault";
import { invite } from "../../testing-workzone";
import { claimToolCall } from "../agent-channel/claim";
import { storeSharedAccount } from "../connectors";
import { createPermissionService } from "../organization";
import { currentTurnTools, memberAccountAllowed } from "./index";

/**
 * 07.4-11 Task 2 (D-03, D-07, C-01; CONN-03, SC2): tools that act with a member's own account (per-member connectors,
 * personal keys) follow the audience rule on every delivery. They are offered in that member's DM with the bot (exactly
 * one human), in an AI chat nobody else reads, or where the member shared that resource with that conversation;
 * elsewhere they are withheld as `member_account`, one entry per connector or key with its resource (UI-SPEC R7), and
 * the rule is re-decided at call time so revoking a share bites mid-turn. The cell-wide view (`/cell` alsoAllow) carries
 * the three static tool names only, never a per-member logical name. Real PostgreSQL + Redis, the in-process fake model.
 */

const CELL_TOKEN = "ocw-test-cell-token-connectors-turn-0123456789";
const PLAN_MODEL = { backend: "chatgpt_plan", provider: "openai", modelId: "gpt-6-astra" } as const;
const CRM = "m0a1b2c3d";
const DOCS = "m4e5f6a7b";
const WHOAMI = `${CRM}__whoami`;
const CREATE = `${CRM}__create_record`;
const ECHO = `${DOCS}__echo`;
const STATIC = ["ocw_connector_list", "ocw_connector_call", "ocw_http_request"];

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;
type Res = { status: number; body: Json | null };

let stack: AiStack;
let su: pg.Client;
let victor: TestClient;
let sam: TestClient;
let orgId = "";
let victorId = "";
let samId = "";
let scoutId = "";
let victorBot = "";
let crmId = "";
let docsId = "";
let personalKey: Json;
let dmId = "";
let groupDmId = "";
let channelId = "";

async function ok(res: Promise<Res>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

async function cellCall(method: "GET" | "POST", path: string, body?: unknown): Promise<Res> {
  const res = await fetch(`${stack.baseUrl}/agent-channel/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${CELL_TOKEN}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

const cid = () => `cm-${randomUUID()}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The single `agent.mention.v1` the API appended for one message. */
async function deliveryOf(messageId: string): Promise<Json> {
  const rows = (
    await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2",
      [`cell:${orgId}`, messageId],
    )
  ).rows;
  expect(rows).toHaveLength(1);
  return rows[0].payload as Json;
}

/** `who` mentions Scout in a chat conversation; returns the delivered event. */
async function turnIn(who: TestClient, conversationId: string, text = "@scout who am I on the CRM?") {
  await finishFixtureTurns(stack, su, conversationId);
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: text,
      mentions: [{ kind: "agent", id: scoutId }],
    }),
  );
  return deliveryOf(msg.id as string);
}

async function settled(generationId: string): Promise<void> {
  const until = Date.now() + 20_000;
  for (;;) {
    const g = (await su.query("select status from app.ai_generations where id = $1", [generationId])).rows[0];
    if (g && g.status !== "running") return;
    if (Date.now() > until) throw new Error(`generation ${generationId} still running`);
    await sleep(50);
  }
}

/** `who` mentions Scout in an AI chat; returns the delivered event. */
async function turnInAiChat(who: TestClient, chatId: string): Promise<Json> {
  const r = await who.request("POST", `/api/v1/ai-chats/${chatId}/messages`, {
    clientMessageId: cid(),
    body: "@scout who am I on the CRM?",
    model: PLAN_MODEL,
  });
  expect([201, 202], JSON.stringify(r.body)).toContain(r.status);
  return deliveryOf(((r.body as Json).userMessage as Json).id as string);
}

const share = async (
  userId: string,
  conversationId: string,
  kind: "connector" | "vault_item",
  id: string,
) => {
  const shareId = randomUUID();
  if (kind === "connector") {
    const row = await insertConnectorAccount(su, {
      organization_id: orgId,
      server_id: id,
      custody: "member",
      owner_user_id: userId,
      status: "needs_reconnect",
    });
    id = row.id as string;
  }
  await su.query(
    `insert into app.member_account_shares (id, organization_id, user_id, conversation_id, resource_kind, resource_id, readers_at_grant)
     values ($1, $2, $3, $4, $5, $6, 2)`,
    [shareId, orgId, userId, conversationId, kind, id],
  );
  return async () => {
    await su.query("update app.member_account_shares set revoked_at = now() where id = $1", [shareId]);
  };
};

const crmWithheld = () => ({
  tool: expect.stringMatching(new RegExp(`^${CRM}__`)),
  reason: "member_account",
  resource: { kind: "connector", id: crmId, name: "Acme CRM" },
});
const keyWithheld = () => ({
  tool: "ocw_http_request",
  reason: "member_account",
  resource: { kind: "vault_item", id: personalKey.id, name: "Víctor CRM key" },
});

beforeAll(async () => {
  stack = await startAiStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  victor = new TestClient(stack.baseUrl);
  const setup = await ok(
    victor.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  orgId = setup.organization.id;
  victorId = setup.user.id;
  ({ client: sam, userId: samId } = await invite(
    stack,
    victor,
    "sam@example.test",
    "Sam Rivera",
    "standard",
  ));
  await seedPlan(victor);

  scoutId = (
    await ok(
      victor.request("POST", "/api/v1/agents", {
        name: "Scout",
        username: "scout",
        instructions: "You are Scout.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    )
  ).id;
  victorBot = (await ok(victor.request("POST", "/api/v1/agents/personal", {}))).agent.id;

  // A per-member sign-in connector (Víctor's own CRM account) and an organization-credential one, both probed.
  crmId = randomUUID();
  docsId = randomUUID();
  for (const [id, name, safe, mode] of [
    [crmId, "Acme CRM", CRM, "per_member_oauth"],
    [docsId, "Docs", DOCS, "org_secret"],
  ] as const) {
    await su.query(
      `insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, status, auth_mode)
       values ($1, $2, $3, $4, 'streamable-http', $5, 'ready', $6)`,
      [id, orgId, name, safe, `https://${safe}.example.test/mcp`, mode],
    );
  }
  for (const [server, name, safe, readOnly] of [
    [crmId, "whoami", CRM, true],
    [crmId, "create_record", CRM, false],
    [docsId, "echo", DOCS, true],
  ] as const) {
    await su.query(
      `insert into app.mcp_server_tools (organization_id, server_id, name, openclaw_name, read_only)
       values ($1, $2, $3, $4, $5)`,
      [orgId, server, name, `${safe}__${name}`, readOnly],
    );
  }
  await ok(
    victor.request("PATCH", `/api/v1/agents/${scoutId}/capabilities`, {
      tools: [
        { sourceKind: "mcp", sourceId: crmId, tool: WHOAMI },
        { sourceKind: "mcp", sourceId: crmId, tool: CREATE },
        { sourceKind: "mcp", sourceId: docsId, tool: ECHO },
      ],
    }),
  );

  personalKey = await ok(
    confirmedVault(victor, "correct-horse-battery", "POST", "/api/v1/keychain", {
      scope: "personal",
      kind: "api_key",
      name: "Víctor CRM key",
      value: "VICTOR-KEY-CANARY",
      allowedHosts: ["api.crm.example"],
    }),
    201,
  );
  await ok(
    confirmedVault(victor, "correct-horse-battery", "PUT", `/api/v1/keychain/${personalKey.id}/agents`, {
      agentIds: [scoutId, victorBot],
    }),
  );

  dmId = (await ok(victor.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: scoutId }] })))
    .id;
  groupDmId = (
    await ok(
      victor.request("POST", "/api/v1/dms", {
        participants: [
          { kind: "user", id: samId },
          { kind: "agent", id: scoutId },
        ],
      }),
    )
  ).id;
  channelId = (await ok(victor.request("POST", "/api/v1/channels", { name: "ops", visibility: "private" })))
    .id;
  await ok(victor.request("POST", `/api/v1/channels/${channelId}/members`, { kind: "user", id: samId }));
  await ok(victor.request("POST", `/api/v1/channels/${channelId}/members`, { kind: "agent", id: scoutId }));
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("memberAccountAllowed: DM, unshared AI chat or an active share", () => {
  it("decides the three cases and refuses everything else", () => {
    expect(memberAccountAllowed({ scopeKind: "dm", aiChatShared: null, hasShare: false })).toBe(true);
    expect(memberAccountAllowed({ scopeKind: "ai_chat", aiChatShared: false, hasShare: false })).toBe(true);
    expect(memberAccountAllowed({ scopeKind: "ai_chat", aiChatShared: true, hasShare: false })).toBe(false);
    expect(memberAccountAllowed({ scopeKind: "ai_chat", aiChatShared: null, hasShare: false })).toBe(false);
    expect(memberAccountAllowed({ scopeKind: "dm_shared", aiChatShared: null, hasShare: false })).toBe(false);
    expect(memberAccountAllowed({ scopeKind: "channel", aiChatShared: null, hasShare: false })).toBe(false);
    expect(memberAccountAllowed({ scopeKind: "channel", aiChatShared: null, hasShare: true })).toBe(true);
    expect(memberAccountAllowed({ scopeKind: "dm_shared", aiChatShared: null, hasShare: true })).toBe(true);
  });
});

describe("member-account tools follow the audience rule on every delivery", () => {
  it("Víctor's DM with Scout: logical connector tools, list and call, his key and the org connector", async () => {
    const ev = await turnIn(victor, dmId);
    expect(ev.turn.tools).toEqual(
      expect.arrayContaining([
        WHOAMI,
        CREATE,
        ECHO,
        "ocw_connector_list",
        "ocw_connector_call",
        "ocw_http_request",
      ]),
    );
    // ocw_connector_call carries the strictest flags of the turn's per-member tools (create_record changes things).
    expect(ev.turn.toolFlags.ocw_connector_call).toEqual({ untrustedOutput: true, sideEffecting: true });
    expect(ev.turn.toolFlags[WHOAMI]).toEqual({ untrustedOutput: true, sideEffecting: false });
    expect(ev.turn.withheld).toBeUndefined();
  });

  it("a channel with Víctor and Sam: withheld member_account, one entry per connector and key; the org tool stays", async () => {
    const ev = await turnIn(victor, channelId);
    expect(ev.turn.tools).toContain(ECHO);
    for (const t of [WHOAMI, CREATE, ...STATIC]) expect(ev.turn.tools).not.toContain(t);
    expect(ev.turn.withheld).toEqual([crmWithheld(), keyWithheld()]);
    // Never a value anywhere in the delivery.
    expect(JSON.stringify(ev)).not.toContain("VICTOR-KEY-CANARY");
  });

  it("a group DM (two humans) is not a private chat: withheld", async () => {
    const ev = await turnIn(victor, groupDmId);
    expect(ev.turn.tools).not.toContain(WHOAMI);
    expect(ev.turn.tools).not.toContain("ocw_http_request");
    expect(ev.turn.withheld).toEqual([crmWithheld(), keyWithheld()]);
  });

  it("Sam asking in the channel: no member-account entry of Víctor's (his key is never Sam's), Sam's own connector withheld", async () => {
    const ev = await turnIn(sam, channelId, "@scout what's new?");
    expect(ev.turn.tools).not.toContain("ocw_http_request");
    expect(ev.turn.withheld).toEqual([crmWithheld()]);
  });

  it("Víctor's AI chat nobody else reads, with Scout: offered; once shared with Sam: withheld", async () => {
    const created = await ok(
      victor.request("POST", "/api/v1/ai-chats", {
        clientMessageId: cid(),
        body: "Check my CRM",
        model: PLAN_MODEL,
      }),
      201,
    );
    const chatId = (created.chat as Json).id as string;
    await settled((created.generation as Json).id as string);
    await ok(victor.request("POST", `/api/v1/ai-chats/${chatId}/agents`, { agentId: scoutId }), 201);

    const alone = await turnInAiChat(victor, chatId);
    expect(alone.turn.tools).toEqual(
      expect.arrayContaining([WHOAMI, "ocw_connector_call", "ocw_http_request"]),
    );
    expect(alone.turn.withheld).toEqual([]);

    await ok(
      victor.request("POST", `/api/v1/ai-chats/${chatId}/grants`, {
        subject: { kind: "user", id: samId },
        level: "chat",
      }),
      201,
    );
    const shared = await turnInAiChat(victor, chatId);
    for (const t of [WHOAMI, CREATE, ...STATIC]) expect(shared.turn.tools).not.toContain(t);
    expect(shared.turn.withheld).toEqual(expect.arrayContaining([crmWithheld(), keyWithheld()]));
  });

  it("an active share for the connector in the channel offers it; revoking it bites at call time", async () => {
    const revoke = await share(victorId, channelId, "connector", crmId);
    const ev = await turnIn(victor, channelId);
    expect(ev.turn.tools).toEqual(expect.arrayContaining([WHOAMI, CREATE, "ocw_connector_call"]));
    expect(ev.turn.withheld).toEqual([keyWithheld()]);

    const now = () =>
      stack.built.core.db.withTenant({ organizationId: orgId, userId: victorId }, (tx) =>
        currentTurnTools(
          tx,
          createPermissionService(stack.built.core),
          { agentId: scoutId, humanUserId: victorId, conversationKind: "channel", conversationId: channelId },
          stack.built.core.env,
        ),
      );
    expect((await now()).tools).toContain(WHOAMI);
    await revoke();
    expect((await now()).tools).not.toContain(WHOAMI);
    // The gate re-decides it for the delivered turn too.
    const gate = await cellCall("POST", "/tool-calls", {
      eventId: ev.eventId,
      agentId: scoutId,
      tool: WHOAMI,
      params: {},
    });
    expect(gate.body).toMatchObject({ allowed: false, reason: "policy_changed" });
  });

  it("a share of the personal key offers ocw_http_request in the channel; a unit key is offered there anyway", async () => {
    const revoke = await share(victorId, channelId, "vault_item", personalKey.id);
    const shared = await turnIn(victor, channelId);
    expect(shared.turn.tools).toContain("ocw_http_request");
    expect(shared.turn.withheld).toEqual([crmWithheld()]);
    await revoke();

    const orgKey = await ok(
      confirmedVault(victor, "correct-horse-battery", "POST", "/api/v1/keychain", {
        scope: "unit",
        unitId: null,
        kind: "api_key",
        name: "Org ERP",
        value: "ORG-KEY-CANARY",
        allowedHosts: ["erp.example"],
      }),
      201,
    );
    await ok(
      confirmedVault(victor, "correct-horse-battery", "PUT", `/api/v1/keychain/${orgKey.id}/agents`, {
        agentIds: [scoutId],
      }),
    );
    const ev = await turnIn(victor, channelId);
    expect(ev.turn.tools).toContain("ocw_http_request");
    // The personal key is still withheld by name, even though the tool stays offered for the unit key.
    expect(ev.turn.withheld).toEqual([crmWithheld(), keyWithheld()]);
    await ok(victor.request("DELETE", `/api/v1/keychain/${orgKey.id}`));
  });
});

describe("flags and the cell-wide view", () => {
  it("ocw_connector_list taints once a per-member connector is listed (third-party tool descriptions)", async () => {
    const ev = await turnIn(victor, dmId);
    expect(ev.turn.toolFlags.ocw_connector_list).toEqual({ untrustedOutput: true, sideEffecting: false });
    const turn = (await su.query("select * from app.agent_turns where event_id = $1", [ev.eventId])).rows[0];
    await stack.built.core.db.withTenant({ organizationId: orgId, userId: victorId }, (tx) =>
      claimToolCall(tx, stack.built.core, {
        cell: { organizationId: orgId, cellId: orgId, credentialId: "env", source: "env" },
        turn: {
          eventId: turn.event_id,
          privateKind: turn.private_kind,
          backgroundScopeHash: turn.background_scope_hash,
          organizationId: turn.organization_id,
          agentId: turn.agent_id,
          userId: turn.user_id,
          conversationId: turn.conversation_id,
          conversationKind: turn.conversation_kind,
          messageId: turn.message_id,
          tools: turn.tools,
          toolFlags: turn.tool_flags,
          toolCalls: turn.tool_calls,
          webCalls: turn.web_calls,
          webSearches: turn.web_searches,
          webPages: turn.web_pages,
          searchCalls: turn.search_calls,
          tainted: turn.tainted,
          createdAt: turn.created_at,
          sandboxCalls: turn.sandbox_calls,
          attachmentReads: turn.attachment_reads,
          attachmentChars: turn.attachment_chars,
          contextReads: turn.context_reads,
          modelRef: turn.model_ref,
          modelChoice: turn.model_choice,
          effort: turn.effort,
          memberData: turn.member_data,
          chainId: turn.chain_id,
          chainDepth: turn.chain_depth,
          answeringHopId: turn.answering_hop_id,
          returningHopId: turn.returning_hop_id,
          replyMessageId: turn.reply_message_id,
          doneAt: turn.done_at,
          sessionOutputRead: turn.session_output_read,
          taskId: turn.task_id,
          originKind: turn.origin_kind,
          originRef: turn.origin_ref,
          stoppedAt: turn.stopped_at,
          stoppedByUserId: turn.stopped_by_user_id,
          lostAt: null,
          taintInherited: false,
        },
        tool: "ocw_connector_list",
        flags: ev.turn.toolFlags.ocw_connector_list,
        web: false,
        sourceKind: "builtin",
        sourceId: null,
        target: null,
        reason: null,
      }),
    );
    expect(
      (await su.query("select tainted from app.agent_turns where event_id = $1", [ev.eventId])).rows[0]
        .tainted,
    ).toBe(true);
  });

  it("with keys only, the list names handles people wrote: trusted", async () => {
    const ownDm = await personalDm();
    await finishFixtureTurns(stack, su, ownDm);
    const msg = await ok(
      victor.request("POST", `/api/v1/conversations/${ownDm}/messages`, {
        body: "hi",
      }),
    );
    const ev = await deliveryOf(msg.id as string);
    expect(ev.turn.tools).toEqual(expect.arrayContaining(["ocw_http_request", "ocw_connector_list"]));
    expect(ev.turn.tools).not.toContain("ocw_connector_call");
    expect(ev.turn.toolFlags.ocw_connector_list).toEqual({ untrustedOutput: false, sideEffecting: false });
  });

  it("/cell alsoAllow: the three static names, never a per-member logical name; keys alone add list and http", async () => {
    const agents = (await cellCall("GET", "/cell")).body?.agents as Json[];
    const scout = agents.find((a) => a.id === scoutId)?.capabilities.tools as string[];
    expect(scout).toEqual(expect.arrayContaining([...STATIC, ECHO]));
    expect(scout.filter((t) => t.startsWith(`${CRM}__`))).toEqual([]);
    const mine = agents.find((a) => a.id === victorBot)?.capabilities.tools as string[];
    expect(mine).toEqual(expect.arrayContaining(["ocw_connector_list", "ocw_http_request"]));
    expect(mine).not.toContain("ocw_connector_call");
  });
});

let victorPersonalDm = "";
async function personalDm(): Promise<string> {
  if (!victorPersonalDm) {
    victorPersonalDm = (
      await su.query(
        `select c.id from app.conversations c join app.conversation_members m on m.conversation_id = c.id
         where c.kind = 'dm' and m.member_kind = 'agent' and m.member_id = $1 limit 1`,
        [victorBot],
      )
    ).rows[0].id as string;
  }
  return victorPersonalDm;
}

// ---------------------------------------------------------------- 07.14-08 (D-04, D-05, PD-09)

describe("organization-account tools (07.14)", () => {
  const DRIVE = "m8c9d0e1f";
  const DRIVE_WHOAMI = `${DRIVE}__whoami`;
  let driveId = "";

  const grantsOf = async (agentId: string) =>
    (await ok(victor.request("GET", `/api/v1/agents/${agentId}/capabilities`))).tools
      .filter((t: Json) => t.granted)
      .map((t: Json) => ({ sourceKind: t.sourceKind, sourceId: t.sourceId, tool: t.tool }));

  /** Superuser-inserted deny of a permission for one user; returns its removal. */
  async function deny(userId: string, permission: string) {
    const id = randomUUID();
    await su.query(
      `insert into app.permission_rules (id, organization_id, subject_kind, subject_id, permission, effect)
       values ($1, $2, 'user', $3, $4, 'deny')`,
      [id, orgId, userId, permission],
    );
    return async () => {
      await su.query("delete from app.permission_rules where id = $1", [id]);
    };
  }

  beforeAll(async () => {
    // An organization sign-in server, probed, never connected: its tools are offered anyway (PD-09; the call fails
    // with the organization's sentence).
    driveId = randomUUID();
    await su.query(
      `insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, status, auth_mode)
       values ($1, $2, 'Shared Drive', $3, 'streamable-http', $4, 'ready', 'org_oauth')`,
      [driveId, orgId, DRIVE, `https://${DRIVE}.example.test/mcp`],
    );
    await su.query(
      `insert into app.mcp_server_tools (organization_id, server_id, name, openclaw_name, read_only)
       values ($1, $2, 'whoami', $3, true)`,
      [orgId, driveId, DRIVE_WHOAMI],
    );
    await ok(
      victor.request("PATCH", `/api/v1/agents/${scoutId}/capabilities`, {
        tools: [...(await grantsOf(scoutId)), { sourceKind: "mcp", sourceId: driveId, tool: DRIVE_WHOAMI }],
      }),
    );
  });

  it("Víctor's DM: the logical tool with ocw_connector_list and ocw_connector_call", async () => {
    const ev = await turnIn(victor, dmId);
    expect(ev.turn.tools).toEqual(
      expect.arrayContaining([DRIVE_WHOAMI, "ocw_connector_list", "ocw_connector_call"]),
    );
    expect(ev.turn.toolFlags[DRIVE_WHOAMI]).toEqual({ untrustedOutput: true, sideEffecting: false });
    expect(ev.turn.withheld).toBeUndefined();
  });

  it("a channel with Víctor and Sam: offered like an organization-headers tool, never withheld member_account", async () => {
    const ev = await turnIn(victor, channelId);
    expect(ev.turn.tools).toEqual(expect.arrayContaining([DRIVE_WHOAMI, ECHO, "ocw_connector_call"]));
    // Víctor's own CRM account and key are still withheld by the member audience rule; the drive is not.
    expect(ev.turn.withheld).toEqual([crmWithheld(), keyWithheld()]);
  });

  it("a shared AI chat: not_every_participant when a reader may not use it, shared_with_group with a group grant", async () => {
    const created = await ok(
      victor.request("POST", "/api/v1/ai-chats", {
        clientMessageId: cid(),
        body: "Check the drive",
        model: PLAN_MODEL,
      }),
      201,
    );
    const chatId = (created.chat as Json).id as string;
    await settled((created.generation as Json).id as string);
    await ok(victor.request("POST", `/api/v1/ai-chats/${chatId}/agents`, { agentId: scoutId }), 201);
    await ok(
      victor.request("POST", `/api/v1/ai-chats/${chatId}/grants`, {
        subject: { kind: "user", id: samId },
        level: "chat",
      }),
      201,
    );

    // Every reader may use it: offered, with no member-account entry for the drive.
    const shared = await turnInAiChat(victor, chatId);
    expect(shared.turn.tools).toEqual(expect.arrayContaining([DRIVE_WHOAMI, "ocw_connector_call"]));
    expect((shared.turn.withheld as Json[]).filter((w) => w.resource?.id === driveId)).toEqual([]);

    // A reader (Sam) may not use bot tools: withheld for everyone asking there.
    const undo = await deny(samId, "bot.tool.use");
    try {
      const denied = await turnInAiChat(victor, chatId);
      expect(denied.turn.tools).not.toContain(DRIVE_WHOAMI);
      expect(denied.turn.withheld).toEqual(
        expect.arrayContaining([{ tool: DRIVE_WHOAMI, reason: "not_every_participant" }]),
      );
    } finally {
      await undo();
    }

    // The organization reads it (a group grant): withheld shared_with_group.
    await ok(
      victor.request("POST", `/api/v1/ai-chats/${chatId}/grants`, {
        subject: { kind: "org" },
        level: "chat",
      }),
      201,
    );
    const group = await turnInAiChat(victor, chatId);
    expect(group.turn.tools).not.toContain(DRIVE_WHOAMI);
    expect(group.turn.withheld).toEqual(
      expect.arrayContaining([{ tool: DRIVE_WHOAMI, reason: "shared_with_group" }]),
    );
    expect(JSON.stringify(group.turn.withheld)).not.toContain(`"id":"${driveId}"`);
  });

  it("/cell alsoAllow: the static names only, never the organization server's logical name", async () => {
    const agents = (await cellCall("GET", "/cell")).body?.agents as Json[];
    const scout = agents.find((a) => a.id === scoutId)?.capabilities.tools as string[];
    expect(scout).toEqual(expect.arrayContaining(["ocw_connector_list", "ocw_connector_call"]));
    expect(scout.filter((t) => t.startsWith(`${DRIVE}__`))).toEqual([]);
  });

  it("orgEnabled false: offered in no turn; personalAllowed false: never to a personal bot", async () => {
    await su.query("update app.mcp_servers set org_enabled = false where id = $1", [driveId]);
    try {
      expect((await turnIn(victor, dmId)).turn.tools).not.toContain(DRIVE_WHOAMI);
      expect((await turnIn(victor, channelId)).turn.tools).not.toContain(DRIVE_WHOAMI);
    } finally {
      await su.query("update app.mcp_servers set org_enabled = true where id = $1", [driveId]);
    }
    expect((await turnIn(victor, dmId)).turn.tools).toContain(DRIVE_WHOAMI);

    await ok(
      victor.request("PATCH", `/api/v1/agents/${victorBot}/capabilities`, {
        tools: [...(await grantsOf(victorBot)), { sourceKind: "mcp", sourceId: driveId, tool: DRIVE_WHOAMI }],
      }),
    );
    const inPersonalDm = async () => {
      const ownDm = await personalDm();
      await finishFixtureTurns(stack, su, ownDm);
      const msg = await ok(
        victor.request("POST", `/api/v1/conversations/${ownDm}/messages`, {
          body: "the drive?",
        }),
      );
      return deliveryOf(msg.id as string);
    };
    // personal_allowed defaults to false.
    expect((await inPersonalDm()).turn.tools).not.toContain(DRIVE_WHOAMI);
    await su.query("update app.mcp_servers set personal_allowed = true where id = $1", [driveId]);
    try {
      const ev = await inPersonalDm();
      expect(ev.turn.tools).toEqual(expect.arrayContaining([DRIVE_WHOAMI, "ocw_connector_call"]));
    } finally {
      await su.query("update app.mcp_servers set personal_allowed = false where id = $1", [driveId]);
    }
  });
});

// ---------------------------------------------------------------- 07.26-27 (D-31, D-46; AGS4-06)

describe("in a group conversation a per-member Holded tool is withheld as member_account for Nova but offered to Finanzas, which has a fixed account", () => {
  // Outline deviation (07.26-27 PLAN): a personal agent cannot join a group conversation, so two team bots stand in:
  // Scout plays Finanzas (it gets a fixed Holded account) and Ledger plays the bot without one (Nova's case).
  const HOLDED = "m6b7c8d9e";
  const HOLDED_READ = `${HOLDED}__list_invoices`;
  let holdedId = "";
  let ledgerId = "";

  const holdedWithheld = () => ({
    tool: HOLDED_READ,
    reason: "member_account",
    resource: { kind: "connector", id: holdedId, name: "Holded" },
  });
  const holdedEntries = (ev: Json) =>
    ((ev.turn.withheld ?? []) as Json[]).filter((w) => w.tool === HOLDED_READ || w.resource?.id === holdedId);

  /** `who` mentions `botId` in `ops`; the delivered event. */
  async function botTurn(who: TestClient, botId: string, handle: string): Promise<Json> {
    await su.query("delete from app.agent_usage_daily");
    const msg = await ok(
      who.request("POST", `/api/v1/conversations/${channelId}/messages`, {
        body: `@${handle} which invoices are open in Holded?`,
        mentions: [{ kind: "agent", id: botId }],
      }),
    );
    const rows = (
      await su.query(
        "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
        [`cell:${orgId}`, msg.id, botId],
      )
    ).rows;
    expect(rows).toHaveLength(1);
    return rows[0].payload as Json;
  }

  const grantsOf = async (agentId: string) =>
    (await ok(victor.request("GET", `/api/v1/agents/${agentId}/capabilities`))).tools
      .filter((t: Json) => t.granted)
      .map((t: Json) => ({ sourceKind: t.sourceKind, sourceId: t.sourceId, tool: t.tool }));

  beforeAll(async () => {
    ledgerId = (
      await ok(
        victor.request("POST", "/api/v1/agents", {
          name: "Ledger",
          username: "ledger",
          instructions: "You are Ledger.",
          modelProvider: "mock",
          modelId: "mock-1",
        }),
      )
    ).id;
    await ok(
      victor.request("POST", `/api/v1/channels/${channelId}/members`, { kind: "agent", id: ledgerId }),
    );
    // A per-member key connector (each person's own Holded account), its one read-only tool already listed.
    holdedId = randomUUID();
    await su.query(
      `insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, status, auth_mode)
       values ($1, $2, 'Holded', $3, 'streamable-http', $4, 'ready', 'per_member_secret')`,
      [holdedId, orgId, HOLDED, `https://${HOLDED}.example.test/mcp`],
    );
    await su.query(
      `insert into app.mcp_server_tools (organization_id, server_id, name, openclaw_name, read_only)
       values ($1, $2, 'list_invoices', $3, true)`,
      [orgId, holdedId, HOLDED_READ],
    );
    for (const bot of [scoutId, ledgerId]) {
      await ok(
        victor.request("PATCH", `/api/v1/agents/${bot}/capabilities`, {
          tools: [...(await grantsOf(bot)), { sourceKind: "mcp", sourceId: holdedId, tool: HOLDED_READ }],
        }),
      );
    }
  });

  it("before any fixed account, Víctor's turns in ops withhold Holded as member_account for both bots", async () => {
    for (const [bot, handle] of [
      [scoutId, "scout"],
      [ledgerId, "ledger"],
    ] as const) {
      const ev = await botTurn(victor, bot, handle);
      expect(ev.turn.tools).not.toContain(HOLDED_READ);
      expect(holdedEntries(ev)).toEqual([holdedWithheld()]);
    }
  });

  it("once Víctor sets Scout's fixed account, Víctor's and Sam's turns with Scout offer it; Ledger still withholds it", async () => {
    const summary = await ok(
      victor.request("PUT", `/api/v1/agents/${scoutId}/connectors/${holdedId}/secret`, {
        value: "HOLDED-BOT-KEY-CANARY",
      }),
    );
    expect(summary.status).toBe("connected");
    expect(
      (
        await su.query(
          "select status from app.connector_accounts where custody = 'bot' and agent_id = $1 and server_id = $2",
          [scoutId, holdedId],
        )
      ).rows,
    ).toEqual([{ status: "connected" }]);

    for (const who of [victor, sam]) {
      const ev = await botTurn(who, scoutId, "scout");
      expect(ev.turn.tools).toEqual(expect.arrayContaining([HOLDED_READ, "ocw_connector_call"]));
      expect(holdedEntries(ev)).toEqual([]);
      // The fixed account is only for Holded: Víctor's own CRM account stays withheld (Sam has none of his).
      expect(((ev.turn.withheld ?? []) as Json[]).some((w) => w.resource?.id === crmId)).toBe(true);
      expect(JSON.stringify(ev)).not.toContain("HOLDED-BOT-KEY-CANARY");
    }
    const ledger = await botTurn(victor, ledgerId, "ledger");
    expect(ledger.turn.tools).not.toContain(HOLDED_READ);
    expect(holdedEntries(ledger)).toEqual([holdedWithheld()]);

    // The call-time re-decision agrees with the delivery.
    const now = await stack.built.core.db.withTenant({ organizationId: orgId, userId: samId }, (tx) =>
      currentTurnTools(
        tx,
        createPermissionService(stack.built.core),
        { agentId: scoutId, humanUserId: samId, conversationKind: "channel", conversationId: channelId },
        stack.built.core.env,
      ),
    );
    expect(now.tools).toContain(HOLDED_READ);
  });

  // 07.40 review LO-04: the fixed account still excludes every other account (as the call keeps it), so the tool is
  // withheld because it needs reconnecting, not decided on the asker's own account.
  it("a fixed account that needs reconnecting withholds Scout's tool as needs_reconnect, as the call refuses", async () => {
    await su.query(
      "update app.connector_accounts set status = 'needs_reconnect' where agent_id = $1 and server_id = $2",
      [scoutId, holdedId],
    );
    try {
      const ev = await botTurn(victor, scoutId, "scout");
      expect(ev.turn.tools).not.toContain(HOLDED_READ);
      expect(holdedEntries(ev)).toEqual([{ tool: HOLDED_READ, reason: "needs_reconnect" }]);
    } finally {
      await su.query(
        "update app.connector_accounts set status = 'connected' where agent_id = $1 and server_id = $2",
        [scoutId, holdedId],
      );
    }
  });
});

// ---------------------------------------------------------------- 07.40-11 (D-04, R-02; CC-03, CC-04)

describe("connector offers are decided per account: a team account only where every reader is in its audience", () => {
  // Sam and Víctor are in Soporte, Lee is not. `desk` is read by Víctor and Sam (all Soporte), `mixed` also by Lee, and
  // `lobby` is a public channel (its readers are not a list).
  const HELP = "m1f2e3d4c";
  const MAIL = "m2f3e4d5c";
  const NOTES = "m3f4e5d6c";
  const TICKETS = "m4f5e6d7c";
  const WIKI = "m5f6e7d8c";
  const BOOKS = "m7f8e9d0c";
  const DRIVE_WHOAMI = "m8c9d0e1f__whoami";
  const whoami = (safe: string) => `${safe}__whoami`;
  const BUNDLE = {
    kind: "oauth",
    accessToken: "fakeat_TEAM-ACCOUNT-CANARY",
    expiresAt: null,
    scopes: [],
    issuer: "https://issuer.example.test",
    clientId: "client-test",
    resource: "https://issuer.example.test/mcp",
    tokenEndpoint: "https://issuer.example.test/token",
    revocationEndpoint: null,
    authMethod: "none",
    accountLabel: null,
  } as const;

  let lee: TestClient;
  let leeId = "";
  let soporte = "";
  let deskId = "";
  let mixedId = "";
  let lobbyId = "";
  let samDmId = "";
  const ids: Record<string, string> = {};
  let notesAccount = "";

  const grantsOf = async (agentId: string) =>
    (await ok(victor.request("GET", `/api/v1/agents/${agentId}/capabilities`))).tools
      .filter((t: Json) => t.granted)
      .map((t: Json) => ({ sourceKind: t.sourceKind, sourceId: t.sourceId, tool: t.tool }));

  async function server(name: string, safe: string, mode: string): Promise<string> {
    const id = randomUUID();
    await su.query(
      `insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, status, auth_mode)
       values ($1, $2, $3, $4, 'streamable-http', $5, 'ready', $6)`,
      [id, orgId, name, safe, `https://${safe}.example.test/mcp`, mode],
    );
    await su.query(
      `insert into app.mcp_server_tools (organization_id, server_id, name, openclaw_name, read_only)
       values ($1, $2, 'whoami', $3, true)`,
      [orgId, id, whoami(safe)],
    );
    return id;
  }

  /** A shared organization-custody account sealed through the account store, as the account routes do. */
  async function sharedAccount(
    serverId: string,
    label: string,
    audience: { kind: "company" } | { kind: "units"; unitIds: string[] },
  ): Promise<string> {
    const { core } = stack.built;
    const row = await core.db.withTenant({ organizationId: orgId, userId: victorId }, (tx) =>
      storeSharedAccount(tx, core, {
        serverId,
        label,
        audience,
        method: "oauth",
        bundle: { ...BUNDLE, scopes: [] },
        createdBy: victorId,
      }),
    );
    return row.id;
  }

  /** A member's own default account (custody member, audience owner), seeded directly in connector_accounts. */
  async function ownAccount(userId: string, serverId: string): Promise<string> {
    const row = await insertConnectorAccount(su, {
      organization_id: orgId,
      server_id: serverId,
      custody: "member",
      owner_user_id: userId,
      status: "needs_reconnect",
    });
    return row.id as string;
  }

  /** `who` mentions Scout in `conversationId` (the daily limit reset first); the delivered event. */
  async function ask(who: TestClient, conversationId: string): Promise<Json> {
    await su.query("delete from app.agent_usage_daily");
    return turnIn(who, conversationId, "@scout which account answers here?");
  }

  const entriesOf = (ev: Json, safe: string) =>
    ((ev.turn.withheld ?? []) as Json[]).filter(
      (w) => w.tool === whoami(safe) || w.resource?.id === ids[safe],
    );

  async function channel(name: string, visibility: "private" | "public", users: string[]): Promise<string> {
    const id = (await ok(victor.request("POST", "/api/v1/channels", { name, visibility }))).id as string;
    for (const userId of users)
      await ok(victor.request("POST", `/api/v1/channels/${id}/members`, { kind: "user", id: userId }));
    await ok(victor.request("POST", `/api/v1/channels/${id}/members`, { kind: "agent", id: scoutId }));
    return id;
  }

  beforeAll(async () => {
    ({ client: lee, userId: leeId } = await invite(
      stack,
      victor,
      "lee@example.test",
      "Lee Park",
      "standard",
    ));
    soporte = (
      await ok(
        victor.request("POST", "/api/v1/units", { kind: "department", name: "Soporte", parentId: null }),
      )
    ).id;
    for (const userId of [samId, victorId])
      await ok(victor.request("POST", `/api/v1/units/${soporte}/members`, { userId }));
    deskId = await channel("desk", "private", [samId]);
    mixedId = await channel("desk-mixed", "private", [samId, leeId]);
    lobbyId = await channel("lobby", "public", [samId]);
    samDmId = (
      await ok(sam.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: scoutId }] }))
    ).id;

    // HELP: an organization sign-in server with only a Soporte account. MAIL: only a company account.
    ids[HELP] = await server("Helpdesk", HELP, "org_oauth");
    await sharedAccount(ids[HELP], "soporte@", { kind: "units", unitIds: [soporte] });
    ids[MAIL] = await server("Mail", MAIL, "org_oauth");
    await sharedAccount(ids[MAIL], "info@", { kind: "company" });
    // NOTES: a per-member server where Víctor has his own account. WIKI: a per-member server nobody connected.
    ids[NOTES] = await server("Notes", NOTES, "per_member_oauth");
    notesAccount = await ownAccount(victorId, ids[NOTES]);
    ids[WIKI] = await server("Wiki", WIKI, "per_member_oauth");
    // TICKETS: one server holding Sam's own account and a Soporte account (D-01: a server is only a catalog entry). The
    // account store seals shared accounts on organization sign-in servers only, so the server is switched to the
    // per-member mode after the Soporte account is sealed: the offer must not depend on the server's mode.
    ids[TICKETS] = await server("Tickets", TICKETS, "org_oauth");
    await sharedAccount(ids[TICKETS], "soporte@", { kind: "units", unitIds: [soporte] });
    await su.query("update app.mcp_servers set auth_mode = 'per_member_oauth' where id = $1", [ids[TICKETS]]);
    await ownAccount(samId, ids[TICKETS]);
    // BOOKS: a per-member key server where Scout gets a fixed account below.
    ids[BOOKS] = await server("Books", BOOKS, "per_member_secret");

    await ok(
      victor.request("PATCH", `/api/v1/agents/${scoutId}/capabilities`, {
        tools: [
          ...(await grantsOf(scoutId)),
          ...[HELP, MAIL, NOTES, WIKI, TICKETS, BOOKS].map((safe) => ({
            sourceKind: "mcp",
            sourceId: ids[safe],
            tool: whoami(safe),
          })),
        ],
      }),
    );
  });

  it("a Soporte account only: offered in Sam's DM and in a channel every reader of which is in Soporte", async () => {
    for (const conversation of [samDmId, deskId]) {
      const ev = await ask(sam, conversation);
      expect(ev.turn.tools).toEqual(expect.arrayContaining([whoami(HELP), "ocw_connector_call"]));
      expect(entriesOf(ev, HELP)).toEqual([]);
      expect(JSON.stringify(ev)).not.toContain("TEAM-ACCOUNT-CANARY");
    }
  });

  it("a Soporte account only: not_every_participant when a reader is outside Soporte, shared_with_group in a public channel", async () => {
    const mixed = await ask(sam, mixedId);
    expect(mixed.turn.tools).not.toContain(whoami(HELP));
    expect(entriesOf(mixed, HELP)).toEqual([{ tool: whoami(HELP), reason: "not_every_participant" }]);

    const lobby = await ask(sam, lobbyId);
    expect(lobby.turn.tools).not.toContain(whoami(HELP));
    expect(entriesOf(lobby, HELP)).toEqual([{ tool: whoami(HELP), reason: "shared_with_group" }]);
    // The withheld entry never names the account or the server.
    expect(JSON.stringify(lobby.turn.withheld)).not.toContain(ids[HELP]);
  });

  it("a company account only: the same answer as today's organization account (Drive) in every conversation", async () => {
    for (const [who, conversation] of [
      [sam, samDmId],
      [sam, deskId],
      [sam, mixedId],
      [sam, lobbyId],
      [victor, dmId],
    ] as const) {
      const ev = await ask(who, conversation);
      expect(ev.turn.tools).toContain(whoami(MAIL));
      expect(ev.turn.tools.includes(whoami(MAIL))).toBe(ev.turn.tools.includes(DRIVE_WHOAMI));
      expect(entriesOf(ev, MAIL)).toEqual([]);
    }

    const created = await ok(
      victor.request("POST", "/api/v1/ai-chats", {
        clientMessageId: cid(),
        body: "Mail?",
        model: PLAN_MODEL,
      }),
      201,
    );
    const chatId = (created.chat as Json).id as string;
    await settled((created.generation as Json).id as string);
    await ok(victor.request("POST", `/api/v1/ai-chats/${chatId}/agents`, { agentId: scoutId }), 201);
    await ok(
      victor.request("POST", `/api/v1/ai-chats/${chatId}/grants`, {
        subject: { kind: "org" },
        level: "chat",
      }),
      201,
    );
    await su.query("delete from app.agent_usage_daily");
    const group = await turnInAiChat(victor, chatId);
    for (const tool of [whoami(MAIL), DRIVE_WHOAMI]) {
      expect(group.turn.tools).not.toContain(tool);
      expect(group.turn.withheld).toEqual(expect.arrayContaining([{ tool, reason: "shared_with_group" }]));
    }
  });

  it("a personal account only: DM and private AI chat yes, a group no unless shared (today's rule)", async () => {
    const notesWithheld = {
      tool: whoami(NOTES),
      reason: "member_account",
      resource: { kind: "connector", id: ids[NOTES], name: "Notes" },
    };
    const dm = await ask(victor, dmId);
    expect(dm.turn.tools).toContain(whoami(NOTES));
    expect(entriesOf(dm, NOTES)).toEqual([]);

    const created = await ok(
      victor.request("POST", "/api/v1/ai-chats", {
        clientMessageId: cid(),
        body: "Notes?",
        model: PLAN_MODEL,
      }),
      201,
    );
    const chatId = (created.chat as Json).id as string;
    await settled((created.generation as Json).id as string);
    await ok(victor.request("POST", `/api/v1/ai-chats/${chatId}/agents`, { agentId: scoutId }), 201);
    await su.query("delete from app.agent_usage_daily");
    const alone = await turnInAiChat(victor, chatId);
    expect(alone.turn.tools).toContain(whoami(NOTES));
    expect(entriesOf(alone, NOTES)).toEqual([]);

    for (const conversation of [deskId, groupDmId]) {
      const ev = await ask(victor, conversation);
      expect(ev.turn.tools).not.toContain(whoami(NOTES));
      expect(entriesOf(ev, NOTES)).toEqual([notesWithheld]);
    }

    // An active share of that exact account in `desk` offers it there; revoked, it is withheld again.
    const shareId = randomUUID();
    await su.query(
      `insert into app.member_account_shares (id, organization_id, user_id, conversation_id, resource_kind, resource_id, readers_at_grant)
       values ($1, $2, $3, $4, 'connector', $5, 2)`,
      [shareId, orgId, victorId, deskId, notesAccount],
    );
    const shared = await ask(victor, deskId);
    expect(shared.turn.tools).toContain(whoami(NOTES));
    expect(entriesOf(shared, NOTES)).toEqual([]);
    await su.query("update app.member_account_shares set revoked_at = now() where id = $1", [shareId]);
    expect(entriesOf(await ask(victor, deskId), NOTES)).toEqual([notesWithheld]);
  });

  it("a personal account and a Soporte account on one server: the Soporte account keeps the tool in a Soporte-only channel", async () => {
    const desk = await ask(sam, deskId);
    expect(desk.turn.tools).toEqual(expect.arrayContaining([whoami(TICKETS), "ocw_connector_call"]));
    // The personal account is not usable there, and the turn does not say so: another account answers.
    expect(entriesOf(desk, TICKETS)).toEqual([]);

    expect((await ask(sam, samDmId)).turn.tools).toContain(whoami(TICKETS));

    // Neither account may answer where Lee reads: the personal one is named (Sam can share it), the team one is not.
    const mixed = await ask(sam, mixedId);
    expect(mixed.turn.tools).not.toContain(whoami(TICKETS));
    expect(entriesOf(mixed, TICKETS)).toEqual([
      {
        tool: whoami(TICKETS),
        reason: "member_account",
        resource: { kind: "connector", id: ids[TICKETS], name: "Tickets" },
      },
    ]);
  });

  it("a Soporte account in a shared AI chat: every reader in Soporte is not enough when one of them may not use the tool", async () => {
    const created = await ok(
      victor.request("POST", "/api/v1/ai-chats", {
        clientMessageId: cid(),
        body: "Check the desk",
        model: PLAN_MODEL,
      }),
      201,
    );
    const chatId = (created.chat as Json).id as string;
    await settled((created.generation as Json).id as string);
    await ok(victor.request("POST", `/api/v1/ai-chats/${chatId}/agents`, { agentId: scoutId }), 201);
    await ok(
      victor.request("POST", `/api/v1/ai-chats/${chatId}/grants`, {
        subject: { kind: "user", id: samId },
        level: "chat",
      }),
      201,
    );
    // Víctor and Sam are both in Soporte: the Soporte account answers.
    const shared = await turnInAiChat(victor, chatId);
    expect(shared.turn.tools).toEqual(expect.arrayContaining([whoami(HELP), "ocw_connector_call"]));

    // Sam may not use bot tools: the organization's per-tool check still applies to a team account (gate parity).
    const rule = randomUUID();
    await su.query(
      `insert into app.permission_rules (id, organization_id, subject_kind, subject_id, permission, effect)
       values ($1, $2, 'user', $3, 'bot.tool.use', 'deny')`,
      [rule, orgId, samId],
    );
    try {
      const denied = await turnInAiChat(victor, chatId);
      expect(denied.turn.tools).not.toContain(whoami(HELP));
      expect(denied.turn.withheld).toEqual(
        expect.arrayContaining([{ tool: whoami(HELP), reason: "not_every_participant" }]),
      );
    } finally {
      await su.query("delete from app.permission_rules where id = $1", [rule]);
    }
  });

  it("a bot's fixed account keeps today's rule: offered to anyone in any channel while connected", async () => {
    const booksWithheld = {
      tool: whoami(BOOKS),
      reason: "member_account",
      resource: { kind: "connector", id: ids[BOOKS], name: "Books" },
    };
    expect(entriesOf(await ask(sam, mixedId), BOOKS)).toEqual([booksWithheld]);
    await ok(
      victor.request("PUT", `/api/v1/agents/${scoutId}/connectors/${ids[BOOKS]}/secret`, {
        value: "BOOKS-BOT-KEY-CANARY",
      }),
    );
    for (const [who, conversation] of [
      [sam, mixedId],
      [lee, mixedId],
      [sam, lobbyId],
    ] as const) {
      const ev = await ask(who, conversation);
      expect(ev.turn.tools).toContain(whoami(BOOKS));
      expect(entriesOf(ev, BOOKS)).toEqual([]);
      expect(JSON.stringify(ev)).not.toContain("BOOKS-BOT-KEY-CANARY");
    }
    await su.query(
      "update app.connector_accounts set status = 'needs_reconnect' where agent_id = $1 and server_id = $2",
      [scoutId, ids[BOOKS]],
    );
    try {
      // 07.40 review LO-04: withheld while the fixed account needs reconnecting (the call refuses the same way).
      const dead = await ask(sam, mixedId);
      expect(dead.turn.tools).not.toContain(whoami(BOOKS));
      expect(entriesOf(dead, BOOKS)).toEqual([{ tool: whoami(BOOKS), reason: "needs_reconnect" }]);
    } finally {
      await su.query(
        "update app.connector_accounts set status = 'connected' where agent_id = $1 and server_id = $2",
        [scoutId, ids[BOOKS]],
      );
    }
  });

  it("gate parity (07.40-14): a kept personal account never lets a company account answer where the organization's checks withhold it", async () => {
    // LEDGER: Víctor's own (default) account and a company account on one per-member server.
    const LEDGER = "m9a8b7c6d";
    ids[LEDGER] = await server("Ledger", LEDGER, "per_member_oauth");
    const own = await ownAccount(victorId, ids[LEDGER]);
    const company = await sharedAccount(ids[LEDGER], "info@", { kind: "company" });
    await ok(
      victor.request("PATCH", `/api/v1/agents/${scoutId}/capabilities`, {
        tools: [
          ...(await grantsOf(scoutId)),
          { sourceKind: "mcp", sourceId: ids[LEDGER], tool: whoami(LEDGER) },
        ],
      }),
    );
    const callIn = (ev: Json, account?: string) =>
      cellCall("POST", "/connectors/call", {
        eventId: ev.eventId,
        agentId: scoutId,
        connector: LEDGER,
        tool: "whoami",
        arguments: {},
        ...(account ? { account } : {}),
      });
    const lastClaim = async () =>
      (
        await su.query(
          "select metadata from app.audit_events where organization_id=$1 and action='bot.tool_call' and metadata->>'tool'=$2 order by occurred_at desc limit 1",
          [orgId, whoami(LEDGER)],
        )
      ).rows[0]?.metadata as Json;

    // An AI chat anyone in the organization may read, where Víctor shared his own Ledger account.
    const created = await ok(
      victor.request("POST", "/api/v1/ai-chats", {
        clientMessageId: cid(),
        body: "Ledger?",
        model: PLAN_MODEL,
      }),
      201,
    );
    const chatId = (created.chat as Json).id as string;
    await settled((created.generation as Json).id as string);
    await ok(victor.request("POST", `/api/v1/ai-chats/${chatId}/agents`, { agentId: scoutId }), 201);
    await ok(
      victor.request("POST", `/api/v1/ai-chats/${chatId}/grants`, {
        subject: { kind: "org" },
        level: "chat",
      }),
      201,
    );
    await su.query(
      `insert into app.member_account_shares (id, organization_id, user_id, conversation_id, resource_kind, resource_id, readers_at_grant)
       values ($1, $2, $3, $4, 'connector', $5, 2)`,
      [randomUUID(), orgId, victorId, chatId, own],
    );
    await su.query("delete from app.agent_usage_daily");
    const group = await turnInAiChat(victor, chatId);
    // Offered: the shared personal account may answer there.
    expect(group.turn.tools).toContain(whoami(LEDGER));
    // The default pick is the personal account (it needs reconnecting here: refused, never the company account).
    const plain = await callIn(group);
    expect(plain.body?.error?.code, JSON.stringify(plain.body)).toBe("needs_reconnect");
    expect(await lastClaim()).toMatchObject({ accountId: own, audience: "owner" });
    // Naming the company account: refused with today's code, it is not usable where anyone may read.
    const named = await callIn(group, "info@");
    expect(named.status).toBe(409);
    expect(named.body?.error).toMatchObject({ code: "account_not_found" });
    expect(named.body?.error.details.accounts).not.toContain("info@");

    // In Víctor's DM the company account may answer: naming it reaches the call (the fake host is unreachable).
    const dm = await ask(victor, dmId);
    expect(dm.turn.tools).toContain(whoami(LEDGER));
    const inDm = await callIn(dm, "info@");
    expect(inDm.body?.error?.code).not.toBe("account_not_found");
    expect(await lastClaim()).toMatchObject({ accountId: company, audience: "company" });
  });

  it("no account at all on a per-member server: offered in the DM as today (the call answers with a connect card)", async () => {
    const dm = await ask(victor, dmId);
    expect(dm.turn.tools).toEqual(expect.arrayContaining([whoami(WIKI), "ocw_connector_call"]));
    expect(entriesOf(dm, WIKI)).toEqual([]);
    expect(entriesOf(await ask(victor, deskId), WIKI)).toEqual([
      {
        tool: whoami(WIKI),
        reason: "member_account",
        resource: { kind: "connector", id: ids[WIKI], name: "Wiki" },
      },
    ]);
  });
});
