import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR } from "./migrate";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.23 (D-02, D-05, D-07, D-08, D-09, D-13, D-15; ADR-0059): Agent section storage. A fresh database with every
 * migration and post-migrate applied: the new `app.agent_chats` table (one row per chat a person has with a personal
 * agent, keyed by its conversation), the per-member pin, the agent colour, the turn origin and stop, the message origin,
 * the automation's DM delivery choice and the two widened checks, with their named checks and defaults; the migration's
 * backfill of the existing personal-agent DM as the agent's first chat; then as `ocw_app` the tenant policy. Every name
 * is fictional.
 */

let tdb: TestDatabase;
let db: pg.Client;
let app: pg.Client;

type Q = (text: string, values?: unknown[]) => Promise<pg.QueryResult>;

const ORG_A = randomUUID();
const ORG_B = randomUUID();
/** Org A: owner U, member V, admin W. Org B: owner X. */
const U = randomUUID();
const V = randomUUID();
const W = randomUUID();
const X = randomUUID();

/** Org A's committed fixture (inserted as the migrator). */
const A_ = {
  /** U's personal agent P, U's second personal agent C, team bot T, U's deleted personal agent D. */
  personal: randomUUID(),
  personal2: randomUUID(),
  team: randomUUID(),
  deleted: randomUUID(),
  /** U's DM with P (two messages), U's DM with T, U and V's DM, D's DM with U, a channel of V. */
  dmP: randomUUID(),
  dmT: randomUUID(),
  dmUV: randomUUID(),
  dmD: randomUUID(),
  channel: randomUUID(),
  /** U's agent chat with P (committed, members U and P) and a spare agent_chat conversation without a row. */
  chat: randomUUID(),
  spare: randomUUID(),
  /** The DM's first (older) and second (newer) message. */
  msg1: randomUUID(),
  msg2: randomUUID(),
};
const B_ = { personal: randomUUID(), chat: randomUUID() };

const DM_FIRST_AT = "2026-11-01T09:00:00.000Z";
const DM_SECOND_AT = "2026-11-02T10:30:00.000Z";

const TURN_ORIGINS = [
  "mention",
  "reply_mode",
  "automation",
  "automation_item",
  "consult",
  "work_session",
  "task",
  "chat_open",
] as const;
const COLORS = ["indigo", "violet", "fuchsia", "rose", "amber", "emerald", "sky", "slate"] as const;

const AGENT =
  "insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id, scope, owner_user_id, deleted_at) values ($1, $2, $3, $4, 'x', 'mock', 'mock-1', $5, $6, $7)";
const CONVERSATION =
  "insert into app.conversations (id, organization_id, kind, visibility, dm_key, created_at) values ($1, $2, $3, 'private', $4, coalesce($5::timestamptz, now()))";
const AGENT_CHAT_CONVERSATION =
  "insert into app.conversations (id, organization_id, kind, visibility, created_by) values ($1, $2, 'agent_chat', 'private', $3)";
const CHAT =
  "insert into app.agent_chats (conversation_id, organization_id, agent_id, owner_user_id, title, title_source, emoji, origin_kind, origin_ref, open_key) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)";
const MEMBER =
  "insert into app.conversation_members (conversation_id, organization_id, member_kind, member_id, role) values ($1, $2, $3, $4, $5)";
const TURN =
  "insert into app.agent_turns (event_id, organization_id, agent_id, user_id, conversation_id, conversation_kind, message_id, origin_kind, stopped_at, stopped_by_user_id) values ($1, $2, $3, $4, $5, 'agent_chat', $6, coalesce($7, 'mention'), $8, $9)";
const MESSAGE =
  "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body, origin_kind, origin_ref, turn_event_id) values ($1, $2, $3, $4, 'agent', $5, 'hi', $6, $7, $8)";
const AUTOMATION =
  "insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, schedule_cron, time_zone, target_kind, conversation_id, dm_delivery) values ($1, 'Morning summary', $2, $3, $3, 'schedule', '0 8 * * *', 'Europe/Madrid', $4, $5, coalesce($6, 'same'))";
const USAGE =
  "insert into app.ai_usage_records (organization_id, kind, requester_user_id, backend, provider, model_id, input_tokens, output_tokens, subject_id, generation_id) values ($1, $2, $3, 'org_key', 'openai', 'gpt-test', 1, 1, $4, $5)";
const NOTIFICATION =
  "insert into app.notifications (organization_id, user_id, kind, conversation_id, message_id, actor_kind, actor_id) values ($1, $2, $3, $4, $5, 'agent', $6)";

type Chat = {
  conversation: string;
  org: string;
  agent: string;
  owner: string;
  title: string;
  titleSource: string;
  emoji: string;
  originKind: string;
  originRef: string | null;
  openKey: string | null;
};

/** U's person-started chat with P on the spare conversation, with `over` applied. */
function chat(over: Partial<Chat> = {}): unknown[] {
  const c: Chat = {
    conversation: A_.spare,
    org: ORG_A,
    agent: A_.personal,
    owner: U,
    title: "Q1 plan",
    titleSource: "pending",
    emoji: "target",
    originKind: "human",
    originRef: null,
    openKey: null,
    ...over,
  };
  return [
    c.conversation,
    c.org,
    c.agent,
    c.owner,
    c.title,
    c.titleSource,
    c.emoji,
    c.originKind,
    c.originRef,
    c.openKey,
  ];
}

/** The migration's backfill statement (the INSERT after the generated DDL), read from the migration folder. */
function backfillSql(): string {
  const dirs = readdirSync(MIGRATIONS_DIR).filter((d) => d.endsWith("_agent_section"));
  expect(dirs, "exactly one *_agent_section migration").toHaveLength(1);
  const text = readFileSync(join(MIGRATIONS_DIR, dirs[0] as string, "migration.sql"), "utf8");
  const at = text.indexOf("INSERT INTO app.agent_chats");
  expect(at, "the migration carries the backfill").toBeGreaterThan(0);
  return text.slice(at);
}

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  app = new pg.Client({ connectionString: tdb.appUrl });
  await db.connect();
  await app.connect();
  const q = (text: string, values: unknown[]) => db.query(text, values);
  for (const org of [ORG_A, ORG_B]) {
    await q("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [org, `o-${org}`]);
  }
  for (const u of [U, V, W, X]) {
    await q("insert into auth.user (id, name, email) values ($1, 'U', $2)", [u, `${u}@agent-chats.test`]);
  }
  for (const [org, u, role] of [
    [ORG_A, U, "standard"],
    [ORG_A, V, "standard"],
    [ORG_A, W, "admin"],
    [ORG_B, X, "standard"],
  ] as const) {
    await q(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Person', $3)",
      [org, u, role],
    );
  }
  await q(AGENT, [A_.personal, ORG_A, "Atlas", `atlas-${A_.personal.slice(0, 8)}`, "personal", U, null]);
  await q(AGENT, [A_.personal2, ORG_A, "Orion", `orion-${A_.personal2.slice(0, 8)}`, "personal", U, null]);
  await q(AGENT, [A_.team, ORG_A, "Helper", `helper-${A_.team.slice(0, 8)}`, "team", null, null]);
  await q(AGENT, [
    A_.deleted,
    ORG_A,
    "Gone",
    `gone-${A_.deleted.slice(0, 8)}`,
    "personal",
    U,
    "2026-11-03T00:00:00Z",
  ]);
  await q(AGENT, [B_.personal, ORG_B, "Vega", `vega-${B_.personal.slice(0, 8)}`, "personal", X, null]);
  await q(CONVERSATION, [A_.dmP, ORG_A, "dm", `agent:${A_.personal}|user:${U}`, "2026-10-30T08:00:00Z"]);
  await q(CONVERSATION, [A_.dmT, ORG_A, "dm", `agent:${A_.team}|user:${U}`, "2026-10-30T08:00:00Z"]);
  await q(CONVERSATION, [A_.dmUV, ORG_A, "dm", [`user:${U}`, `user:${V}`].sort().join("|"), null]);
  await q(CONVERSATION, [A_.dmD, ORG_A, "dm", `agent:${A_.deleted}|user:${U}`, null]);
  await q(
    "insert into app.conversations (id, organization_id, kind, name, slug, created_by) values ($1, $2, 'channel', 'general', $3, $4)",
    [A_.channel, ORG_A, `general-${A_.channel.slice(0, 8)}`, V],
  );
  await q(MEMBER, [A_.channel, ORG_A, "user", V, "owner"]);
  await q(MEMBER, [A_.dmP, ORG_A, "user", U, "member"]);
  await q(MEMBER, [A_.dmP, ORG_A, "agent", A_.personal, "member"]);
  await q(
    "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body, created_at) values ($1, $2, $3, 1, 'user', $4, 'Plan my week', $5), ($6, $2, $3, 2, 'agent', $7, 'Here is a plan', $8)",
    [A_.msg1, ORG_A, A_.dmP, U, DM_FIRST_AT, A_.msg2, A_.personal, DM_SECOND_AT],
  );
  // U's committed agent chat with P (members U and P), the spare agent_chat conversation, X's chat in org B.
  await q(AGENT_CHAT_CONVERSATION, [A_.chat, ORG_A, U]);
  await q(
    CHAT,
    chat({ conversation: A_.chat, title: "Trip to Lisbon", titleSource: "auto", emoji: "plane" }),
  );
  await q(MEMBER, [A_.chat, ORG_A, "user", U, "owner"]);
  await q(MEMBER, [A_.chat, ORG_A, "agent", A_.personal, "member"]);
  await q(AGENT_CHAT_CONVERSATION, [A_.spare, ORG_A, U]);
  await q(AGENT_CHAT_CONVERSATION, [B_.chat, ORG_B, X]);
  await q(CHAT, chat({ conversation: B_.chat, org: ORG_B, agent: B_.personal, owner: X, title: "Budget" }));
});

afterAll(async () => {
  await app?.end();
  await db?.end();
  await tdb?.stop();
});

/** Runs `fn` as ocw_app in the tenant transaction withTenant() would open (user-less when `user` is null); rolled back. */
async function asApp<T>(org: string, user: string | null, fn: (q: Q) => Promise<T>): Promise<T> {
  await app.query("begin");
  try {
    await app.query(
      "select set_config('app.organization_id', $1, true), set_config('app.user_id', $2, true)",
      [org, user ?? ""],
    );
    return await fn((text, values) => app.query(text, values));
  } finally {
    await app.query("rollback");
  }
}

/** Runs `fn` as the migrator in a transaction that is always rolled back. */
async function asMigrator<T>(fn: (q: Q) => Promise<T>): Promise<T> {
  await db.query("begin");
  try {
    return await fn((text, values) => db.query(text, values));
  } finally {
    await db.query("rollback");
  }
}

/** Runs one statement as the migrator inside a rolled-back transaction and expects `code` on `constraint`. */
async function refusedBy(
  code: string,
  sqlText: string,
  params: unknown[],
  constraint: string,
): Promise<void> {
  await db.query("begin");
  try {
    await expect(db.query(sqlText, params), constraint).rejects.toMatchObject({ code, constraint });
  } finally {
    await db.query("rollback");
  }
}
const refused = (sqlText: string, params: unknown[], constraint: string) =>
  refusedBy("23514", sqlText, params, constraint);

/** Runs `fn` inside a savepoint and returns the PostgreSQL error code it failed with, or null when it succeeded. */
async function errorCode(q: Q, fn: () => Promise<unknown>): Promise<string | null> {
  await q("savepoint probe");
  try {
    await fn();
    await q("release savepoint probe");
    return null;
  } catch (err) {
    await q("rollback to savepoint probe");
    return (err as { code?: string }).code ?? "unknown";
  }
}

/** Like `errorCode`, with the error's message (the member guard raises a fixed one). */
async function failure(q: Q, fn: () => Promise<unknown>): Promise<{ code: string; message: string } | null> {
  await q("savepoint probe");
  try {
    await fn();
    await q("release savepoint probe");
    return null;
  } catch (err) {
    await q("rollback to savepoint probe");
    const e = err as { code?: string; message?: string };
    return { code: e.code ?? "unknown", message: e.message ?? "" };
  }
}

const GUARD_REFUSAL = { code: "23514", message: "agent_chat_members_fixed" };
const AGENT_GUARD_REFUSAL = { code: "23514", message: "agent_chat_agent_mismatch" };

describe("Agent section storage (07.23 D-02, D-05, D-07, D-08, D-09, D-13, D-15)", () => {
  it("creates agent_chats org-scoped, forced and under the tenant policy, keyed by its conversation", async () => {
    const res = await db.query(
      `select c.relrowsecurity as rls, c.relforcerowsecurity as force,
              exists (select 1 from pg_policy p where p.polrelid = c.oid and p.polname = 'tenant_isolation') as tenant
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname = 'agent_chats'`,
    );
    expect(res.rows).toEqual([{ rls: true, force: true, tenant: true }]);
    const pk = await db.query(
      "select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'app.agent_chats'::regclass and contype = 'p'",
    );
    expect(pk.rows[0]?.def).toBe("PRIMARY KEY (conversation_id)");
    // The chat goes with its conversation and with its agent (composite keys: foreign keys bypass RLS).
    const fks = await db.query(
      "select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'app.agent_chats'::regclass and contype = 'f' order by conname",
    );
    expect(fks.rows.map((r) => r.def as string)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /FOREIGN KEY \(organization_id, conversation_id\) REFERENCES app\.conversations\(organization_id, id\) ON DELETE CASCADE/,
        ),
        expect.stringMatching(
          /FOREIGN KEY \(organization_id, agent_id\) REFERENCES app\.agents\(organization_id, id\) ON DELETE CASCADE/,
        ),
      ]),
    );
  });

  it("as the owner, an agent_chat conversation (pre-generated id) and its chat row are stored and read back", async () => {
    const out = await asApp(ORG_A, U, async (q) => {
      const id = randomUUID();
      await q(AGENT_CHAT_CONVERSATION, [id, ORG_A, U]);
      await q(CHAT, chat({ conversation: id }));
      const read = await q(
        "select c.kind, c.layout, c.visibility, a.agent_id, a.owner_user_id, a.title, a.title_source, a.emoji, a.origin_kind, a.origin_ref, a.open_key, a.tainted, a.archived_at, a.last_activity_at is not null as active from app.agent_chats a join app.conversations c on c.id = a.conversation_id where a.conversation_id = $1",
        [id],
      );
      return read.rows;
    });
    expect(out).toEqual([
      {
        kind: "agent_chat",
        layout: "text",
        visibility: "private",
        agent_id: A_.personal,
        owner_user_id: U,
        title: "Q1 plan",
        title_source: "pending",
        emoji: "target",
        origin_kind: "human",
        origin_ref: null,
        open_key: null,
        tainted: false,
        archived_at: null,
        active: true,
      },
    ]);
  });

  it("the named checks refuse bad agent chat values and accept the bounds", async () => {
    await refused(CHAT, chat({ title: "" }), "agent_chats_title_check");
    await refused(CHAT, chat({ title: "t".repeat(81) }), "agent_chats_title_check");
    await refused(CHAT, chat({ titleSource: "heuristic" }), "agent_chats_title_source_check");
    for (const emoji of ["🚀", "Rocket", "", "a".repeat(33), "rocket-ship"]) {
      await refused(CHAT, chat({ emoji }), "agent_chats_emoji_check");
    }
    await refused(CHAT, chat({ originKind: "bot" }), "agent_chats_origin_kind_check");
    await refused(CHAT, chat({ openKey: "k".repeat(201) }), "agent_chats_open_key_check");
    await refused(CHAT, chat({ openKey: "" }), "agent_chats_open_key_check");
    for (const originKind of ["chat_open", "automation"]) {
      await refused(CHAT, chat({ originKind }), "agent_chats_origin_ref_check");
    }
    // The bounds and every title source and origin are accepted.
    const made = await asMigrator(async (q) => {
      let n = 0;
      for (const over of [
        { title: "t" },
        { title: "t".repeat(80), emoji: "rocket" },
        { titleSource: "auto", emoji: "a".repeat(32) },
        { titleSource: "agent", originKind: "chat_open", originRef: randomUUID(), openKey: "k".repeat(200) },
        { titleSource: "user", originKind: "automation", originRef: randomUUID() },
        { originKind: "dm", emoji: "chat" },
      ] satisfies Partial<Chat>[]) {
        const id = randomUUID();
        await q(AGENT_CHAT_CONVERSATION, [id, ORG_A, U]);
        await q(CHAT, chat({ conversation: id, ...over }));
        n++;
      }
      return n;
    });
    expect(made).toBe(6);
  });

  it("the named checks refuse a bad colour, turn origin or stop, message origin, delivery choice, usage or notification kind", async () => {
    await refused("update app.agents set color = 'pink' where id = $1", [A_.personal], "agents_color_check");
    await refused(
      TURN,
      [randomUUID(), ORG_A, A_.personal, U, A_.chat, randomUUID(), "boom", null, null],
      "agent_turns_origin_kind_check",
    );
    await refused(
      TURN,
      [randomUUID(), ORG_A, A_.personal, U, A_.chat, randomUUID(), null, null, U],
      "agent_turns_stopped_check",
    );
    await refused(
      MESSAGE,
      [randomUUID(), ORG_A, A_.chat, 90, A_.personal, "boom", null, null],
      "messages_origin_kind_check",
    );
    await refused(AUTOMATION, [ORG_A, A_.personal, U, "dm", null, "maybe"], "automations_dm_delivery_check");
    await refused(
      AUTOMATION,
      [ORG_A, A_.team, V, "channel", A_.channel, "new_chat"],
      "automations_dm_delivery_target_check",
    );
    await refused(USAGE, [ORG_A, "agent_chat_title", U, null, null], "ai_usage_records_kind_check");
    await refused(
      USAGE,
      [ORG_A, "agent_chat_title", U, A_.chat, randomUUID()],
      "ai_usage_records_kind_check",
    );
    await refused(
      NOTIFICATION,
      [ORG_A, U, "agent_chat_open", A_.dmP, A_.msg2, A_.personal],
      "notifications_kind_check",
    );
    // Every value of the closed lists is accepted.
    await asMigrator(async (q) => {
      for (const color of COLORS)
        await q("update app.agents set color = $2 where id = $1", [A_.personal, color]);
      for (const [i, origin] of TURN_ORIGINS.entries()) {
        await q(TURN, [randomUUID(), ORG_A, A_.personal, U, A_.chat, randomUUID(), origin, null, null]);
        await q(MESSAGE, [
          randomUUID(),
          ORG_A,
          A_.chat,
          100 + i,
          A_.personal,
          origin,
          randomUUID(),
          randomUUID(),
        ]);
      }
      const at = new Date().toISOString();
      await q(TURN, [randomUUID(), ORG_A, A_.personal, U, A_.chat, randomUUID(), null, at, U]);
      await q(TURN, [randomUUID(), ORG_A, A_.personal, U, A_.chat, randomUUID(), null, at, null]);
      await q(AUTOMATION, [ORG_A, A_.personal, U, "dm", null, "new_chat"]);
      await q(AUTOMATION, [ORG_A, A_.team, V, "channel", A_.channel, "same"]);
      await q(USAGE, [ORG_A, "agent_chat_title", U, A_.chat, null]);
      await q(NOTIFICATION, [ORG_A, U, "agent_chat_opened", A_.dmP, A_.msg2, A_.personal]);
    });
  });

  it("one chat per (organization, agent, open key); chats without a key coexist", async () => {
    await asMigrator(async (q) => {
      const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const;
      for (const id of ids) await q(AGENT_CHAT_CONVERSATION, [id, ORG_A, U]);
      const ref = randomUUID();
      const key = `${randomUUID()}:weekly`;
      const opened = { originKind: "chat_open", originRef: ref, openKey: key };
      await q(CHAT, chat({ conversation: ids[0], ...opened }));
      const dup = await errorCode(q, () => q(CHAT, chat({ conversation: ids[1], ...opened })));
      expect(dup).toBe("23505");
      // The same key for another agent is another chat.
      await q(CHAT, chat({ conversation: ids[1], agent: A_.personal2, ...opened }));
      await q(CHAT, chat({ conversation: ids[2] }));
      await q(CHAT, chat({ conversation: ids[3] }));
      const n = await q(
        "select count(*)::int as n from app.agent_chats where conversation_id = any($1::uuid[])",
        [[...ids]],
      );
      expect(n.rows[0].n).toBe(4);
    });
    const idx = await db.query(
      "select indexdef from pg_indexes where schemaname = 'app' and indexname = 'agent_chats_open_key_uq'",
    );
    expect(idx.rows[0]?.indexdef).toMatch(
      /UNIQUE INDEX .* \(organization_id, agent_id, open_key\) WHERE \(open_key IS NOT NULL\)/,
    );
  });

  it("existing rows keep their meaning: defaults for a turn, a message, an automation, a member, an agent and a chat", async () => {
    const out = await asMigrator(async (q) => {
      const turn = randomUUID();
      await q(
        "insert into app.agent_turns (event_id, organization_id, agent_id, user_id, conversation_id, conversation_kind, message_id) values ($1, $2, $3, $4, $5, 'dm', $6)",
        [turn, ORG_A, A_.personal, U, A_.dmP, A_.msg1],
      );
      const automation = await q(
        "insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, schedule_cron, time_zone, target_kind) values ($1, 'Digest', $2, $3, $3, 'schedule', '0 8 * * *', 'UTC', 'dm') returning dm_delivery",
        [ORG_A, A_.personal, U],
      );
      const agent = randomUUID();
      await q(AGENT, [agent, ORG_A, "Nova", `nova-${agent.slice(0, 8)}`, "personal", V, null]);
      const conv = randomUUID();
      await q(AGENT_CHAT_CONVERSATION, [conv, ORG_A, V]);
      await q(
        "insert into app.agent_chats (conversation_id, organization_id, agent_id, owner_user_id, title, title_source, emoji, origin_kind) values ($1, $2, $3, $4, 'New chat', 'pending', 'chat', 'human')",
        [conv, ORG_A, agent, V],
      );
      await q(MEMBER, [A_.dmUV, ORG_A, "user", V, "member"]);
      const read = async (text: string, values: unknown[]) => (await q(text, values)).rows;
      return {
        turn: await read(
          "select origin_kind, origin_ref, stopped_at, stopped_by_user_id from app.agent_turns where event_id = $1",
          [turn],
        ),
        messages: await read(
          "select origin_kind, origin_ref, turn_event_id from app.messages where id = any($1::uuid[]) order by seq",
          [[A_.msg1, A_.msg2]],
        ),
        automation: automation.rows,
        member: await read(
          "select pinned_at from app.conversation_members where conversation_id = $1 and member_id = $2",
          [A_.dmUV, V],
        ),
        agent: await read("select color from app.agents where id = $1", [agent]),
        chat: await read(
          "select tainted, archived_at, origin_ref, open_key, last_activity_at > now() - interval '1 minute' as fresh, created_at is not null as created from app.agent_chats where conversation_id = $1",
          [conv],
        ),
      };
    });
    expect(out.turn).toEqual([
      { origin_kind: "mention", origin_ref: null, stopped_at: null, stopped_by_user_id: null },
    ]);
    expect(out.messages).toEqual([
      { origin_kind: null, origin_ref: null, turn_event_id: null },
      { origin_kind: null, origin_ref: null, turn_event_id: null },
    ]);
    expect(out.automation).toEqual([{ dm_delivery: "same" }]);
    expect(out.member).toEqual([{ pinned_at: null }]);
    expect(out.agent).toEqual([{ color: null }]);
    expect(out.chat).toEqual([
      { tainted: false, archived_at: null, origin_ref: null, open_key: null, fresh: true, created: true },
    ]);
  });

  it("the backfill gives the personal agent's DM exactly one chat (First chat, chat, auto, dm, its newest message time); team, person and deleted-agent DMs get none; a second run adds nothing", async () => {
    const backfill = backfillSql();
    const out = await asMigrator(async (q) => {
      await q(backfill);
      const dmChats = await q(
        "select a.conversation_id, a.organization_id, a.agent_id, a.owner_user_id, a.title, a.title_source, a.emoji, a.origin_kind, a.origin_ref, a.open_key, a.tainted, a.archived_at, a.last_activity_at, a.created_at = c.created_at as created_with_dm from app.agent_chats a join app.conversations c on c.id = a.conversation_id where c.kind = 'dm' order by a.conversation_id",
      );
      const total = async () =>
        (await q("select count(*)::int as n from app.agent_chats")).rows[0].n as number;
      const before = await total();
      await q(backfill);
      const after = await total();
      const kinds = await q(
        "select distinct c.kind from app.agent_chats a join app.conversations c on c.id = a.conversation_id order by 1",
      );
      // A DM without messages takes its creation time.
      const lone = randomUUID();
      await q(AGENT, [lone, ORG_B, "Lyra", `lyra-${lone.slice(0, 8)}`, "personal", X, null]);
      const loneDm = randomUUID();
      await q(CONVERSATION, [loneDm, ORG_B, "dm", `agent:${lone}|user:${X}`, "2026-10-01T07:00:00Z"]);
      await q(backfill);
      const loneChat = await q(
        "select owner_user_id, last_activity_at from app.agent_chats where conversation_id = $1",
        [loneDm],
      );
      return { dmChats: dmChats.rows, before, after, kinds: kinds.rows, lone: loneChat.rows };
    });
    expect(out.dmChats).toEqual([
      {
        conversation_id: A_.dmP,
        organization_id: ORG_A,
        agent_id: A_.personal,
        owner_user_id: U,
        title: "First chat",
        title_source: "auto",
        emoji: "chat",
        origin_kind: "dm",
        origin_ref: null,
        open_key: null,
        tainted: false,
        archived_at: null,
        last_activity_at: new Date(DM_SECOND_AT),
        created_with_dm: true,
      },
    ]);
    expect(out.after).toBe(out.before);
    expect(out.kinds.map((r) => r.kind)).toEqual(["agent_chat", "dm"]);
    expect(out.lone).toEqual([{ owner_user_id: X, last_activity_at: new Date("2026-10-01T07:00:00Z") }]);
  });

  it("tenant B reads none of A's agent chats, with or without a user, and cannot write one with A's organization", async () => {
    for (const user of [null, X]) {
      const out = await asApp(ORG_B, user, async (q) => {
        const chats = await q("select conversation_id, organization_id from app.agent_chats order by 1");
        const crossRead = await q(
          "select count(*)::int as n from app.agent_chats where organization_id = $1",
          [ORG_A],
        );
        const crossWrite = await errorCode(q, () => q(CHAT, chat({ conversation: randomUUID() })));
        return { chats: chats.rows, crossRead: crossRead.rows[0].n, crossWrite };
      });
      expect(out.chats, String(user)).toEqual([{ conversation_id: B_.chat, organization_id: ORG_B }]);
      expect(out.crossRead).toBe(0);
      expect(out.crossWrite).toBe("42501");
    }
  });
});

describe("An agent chat is its owner's alone, with exactly its owner and its agent as members (07.23 D-02, Pitfall 4)", () => {
  it("the owner reads, renames and archives their chat and reads its conversation", async () => {
    const out = await asApp(ORG_A, U, async (q) => {
      const renamed = await q(
        "update app.agent_chats set title = 'Lisbon trip', title_source = 'user' where conversation_id = $1",
        [A_.chat],
      );
      const archived = await q("update app.agent_chats set archived_at = now() where conversation_id = $1", [
        A_.chat,
      ]);
      const chats = await q(
        "select conversation_id, title, title_source, archived_at is not null as archived from app.agent_chats order by conversation_id",
      );
      const conv = await q("select id, kind from app.conversations where id = $1", [A_.chat]);
      return {
        renamed: renamed.rowCount,
        archived: archived.rowCount,
        chats: chats.rows,
        conv: conv.rows,
      };
    });
    expect(out.renamed).toBe(1);
    expect(out.archived).toBe(1);
    expect(out.chats).toEqual([
      { conversation_id: A_.chat, title: "Lisbon trip", title_source: "user", archived: true },
    ]);
    expect(out.conv).toEqual([{ id: A_.chat, kind: "agent_chat" }]);
  });

  it("another member and an admin of the same organization see no agent chat row or agent_chat conversation of the owner and change nothing; every other kind stays visible to them", async () => {
    for (const other of [V, W]) {
      const out = await asApp(ORG_A, other, async (q) => {
        const chats = await q("select count(*)::int as n from app.agent_chats where owner_user_id = $1", [U]);
        const byId = await q("select id from app.conversations where id = any($1::uuid[])", [
          [A_.chat, A_.spare],
        ]);
        const kinds = await q("select count(*)::int as n from app.conversations where kind = 'agent_chat'");
        const chatUpdate = await q(
          "update app.agent_chats set title = 'Mine now' where conversation_id = $1",
          [A_.chat],
        );
        const convUpdate = await q("update app.conversations set name = 'Mine now' where id = $1", [A_.chat]);
        const convDelete = await q("delete from app.conversations where id = $1", [A_.chat]);
        // Every other kind is untouched by the backstop: the committed channel and DMs, and a group and an AI chat
        // written (with RETURNING) in this transaction.
        const group = randomUUID();
        const ai = randomUUID();
        const inserted = await q(
          "insert into app.conversations (id, organization_id, kind, visibility, dm_key) values ($1, $2, 'group', 'private', $3), ($4, $2, 'ai_chat', 'private', null) returning id",
          [group, ORG_A, `group:${group}`, ai],
        );
        const others = await q("select id from app.conversations where id = any($1::uuid[]) order by id", [
          [A_.channel, A_.dmP, A_.dmT, A_.dmUV, group, ai],
        ]);
        return {
          chats: chats.rows[0].n,
          byId: byId.rows,
          kinds: kinds.rows[0].n,
          updates: [chatUpdate.rowCount, convUpdate.rowCount, convDelete.rowCount],
          inserted: inserted.rowCount,
          others: others.rows.length,
        };
      });
      expect(out, other === V ? "member" : "admin").toEqual({
        chats: 0,
        byId: [],
        kinds: 0,
        updates: [0, 0, 0],
        inserted: 2,
        others: 6,
      });
    }
    // Nothing changed for the owner.
    const title = await db.query("select title from app.agent_chats where conversation_id = $1", [A_.chat]);
    expect(title.rows).toEqual([{ title: "Trip to Lisbon" }]);
  });

  it("another member cannot write a chat row for the owner", async () => {
    const code = await asApp(ORG_A, V, (q) => errorCode(q, () => q(CHAT, chat())));
    expect(code).toBe("42501");
  });

  it("a user-less transaction (the cell, a job) reads and updates every agent chat and its conversation", async () => {
    const out = await asApp(ORG_A, null, async (q) => {
      const chats = await q("select conversation_id from app.agent_chats order by 1");
      const convs = await q(
        "select id from app.conversations where kind = 'agent_chat' and id = any($1::uuid[]) order by id",
        [[A_.chat, A_.spare]],
      );
      const touched = await q(
        "update app.agent_chats set last_activity_at = now() where conversation_id = $1",
        [A_.chat],
      );
      const conv = await q("update app.conversations set name = null where id = $1", [A_.chat]);
      return { chats: chats.rows, convs: convs.rows.length, touched: touched.rowCount, conv: conv.rowCount };
    });
    expect(out).toEqual({ chats: [{ conversation_id: A_.chat }], convs: 2, touched: 1, conv: 1 });
  });

  it("the member guard admits only the owner (user) and the chat's agent, for everyone; DM and channel members are unaffected", async () => {
    // As the owner, in the order createAgentChat uses: conversation (pre-generated id, no RETURNING), chat row, members.
    const created = await asApp(ORG_A, U, async (q) => {
      const id = randomUUID();
      await q(AGENT_CHAT_CONVERSATION, [id, ORG_A, U]);
      await q(CHAT, chat({ conversation: id }));
      await q(MEMBER, [id, ORG_A, "user", U, "owner"]);
      await q(MEMBER, [id, ORG_A, "agent", A_.personal, "member"]);
      const members = await q(
        "select member_kind, member_id from app.conversation_members where conversation_id = $1 order by member_kind",
        [id],
      );
      // The owner's read cursor and pin still move (an update of other columns never re-runs the guard's lookup).
      const read = await q(
        "update app.conversation_members set last_read_seq = 3, pinned_at = now() where conversation_id = $1 and member_kind = 'user'",
        [id],
      );
      return { members: members.rows, read: read.rowCount };
    });
    expect(created).toEqual({
      members: [
        { member_kind: "agent", member_id: A_.personal },
        { member_kind: "user", member_id: U },
      ],
      read: 1,
    });
    // A third person, another agent (even the owner's own), the owner as an agent or the agent as a user: refused, as
    // the owner, as another member, user-less and as the migrator.
    const intruders: Array<[string, string]> = [
      ["user", V],
      ["user", W],
      ["agent", A_.personal2],
      ["agent", A_.team],
      ["agent", U],
      ["user", A_.personal],
    ];
    for (const as of [U, V, null]) {
      const out = await asApp(ORG_A, as, async (q) => {
        const results = [];
        for (const [kind, id] of intruders) {
          results.push(await failure(q, () => q(MEMBER, [A_.chat, ORG_A, kind, id, "member"])));
        }
        // An existing member row cannot be turned into someone else.
        results.push(
          await failure(q, () =>
            q(
              "update app.conversation_members set member_id = $2 where conversation_id = $1 and member_kind = 'user'",
              [A_.chat, V],
            ),
          ),
        );
        return results;
      });
      expect(out, String(as)).toEqual(intruders.map(() => GUARD_REFUSAL).concat(GUARD_REFUSAL));
    }
    await asMigrator(async (q) => {
      const r = await failure(q, () => q(MEMBER, [A_.chat, ORG_A, "user", V, "member"]));
      expect(r).toMatchObject(GUARD_REFUSAL);
      // An agent_chat conversation without its chat row admits nobody.
      const spare = await failure(q, () => q(MEMBER, [A_.spare, ORG_A, "user", U, "owner"]));
      expect(spare).toMatchObject(GUARD_REFUSAL);
    });
    // Other kinds are unaffected: a third member joins a DM row and a channel as before.
    await asApp(ORG_A, null, async (q) => {
      await q(MEMBER, [A_.dmUV, ORG_A, "user", W, "member"]);
      await q(MEMBER, [A_.channel, ORG_A, "agent", A_.team, "member"]);
      await q(MEMBER, [A_.channel, ORG_A, "user", W, "member"]);
    });
  });

  it("an agent chat names a live personal agent of its owner and a DM of the two or an agent_chat conversation; its identity never changes", async () => {
    const bad = await asApp(ORG_A, null, async (q) => {
      const fresh = async () => {
        const id = randomUUID();
        await q(AGENT_CHAT_CONVERSATION, [id, ORG_A, U]);
        return id;
      };
      return [
        // Another person's agent, a team bot, a deleted agent.
        await failure(q, async () => q(CHAT, chat({ conversation: await fresh(), owner: V }))),
        await failure(q, async () => q(CHAT, chat({ conversation: await fresh(), agent: A_.team }))),
        await failure(q, async () => q(CHAT, chat({ conversation: await fresh(), agent: A_.deleted }))),
        // A channel, a DM between people, another agent's DM.
        await failure(q, () => q(CHAT, chat({ conversation: A_.channel }))),
        await failure(q, () => q(CHAT, chat({ conversation: A_.dmUV, originKind: "dm" }))),
        await failure(q, () => q(CHAT, chat({ conversation: A_.dmT, originKind: "dm" }))),
        await failure(q, () =>
          q(CHAT, chat({ conversation: A_.dmP, agent: A_.personal2, originKind: "dm" })),
        ),
        // The agent, owner or conversation of an existing chat.
        await failure(q, () =>
          q("update app.agent_chats set agent_id = $2 where conversation_id = $1", [A_.chat, A_.personal2]),
        ),
        await failure(q, () =>
          q("update app.agent_chats set owner_user_id = $2 where conversation_id = $1", [A_.chat, V]),
        ),
        await failure(q, () =>
          q("update app.agent_chats set conversation_id = $2 where conversation_id = $1", [
            A_.chat,
            A_.spare,
          ]),
        ),
      ];
    });
    for (const r of bad) expect(r).toMatchObject(AGENT_GUARD_REFUSAL);
    // The personal agent's own DM with its owner is accepted (the backfill's shape).
    await asApp(ORG_A, U, async (q) => {
      await q(
        CHAT,
        chat({
          conversation: A_.dmP,
          title: "First chat",
          titleSource: "auto",
          emoji: "chat",
          originKind: "dm",
        }),
      );
    });
  });

  it("creation order: a RETURNING on the agent_chat conversation insert is refused for a user (the row is not visible before its chat row), accepted user-less", async () => {
    const asOwner = await asApp(ORG_A, U, (q) =>
      errorCode(q, () => q(`${AGENT_CHAT_CONVERSATION} returning id`, [randomUUID(), ORG_A, U])),
    );
    expect(asOwner).toBe("42501");
    const userLess = await asApp(ORG_A, null, async (q) => {
      const id = randomUUID();
      return (await q(`${AGENT_CHAT_CONVERSATION} returning id`, [id, ORG_A, U])).rows[0]?.id === id;
    });
    expect(userLess).toBe(true);
  });

  it("the app role cannot truncate agent chats", async () => {
    const code = await asApp(ORG_A, null, (q) => errorCode(q, () => q("truncate app.agent_chats")));
    expect(code).toBe("42501");
  });

  it("post-migrate installs the two RESTRICTIVE owner backstops and the SECURITY DEFINER guards", async () => {
    const policies = await db.query(
      "select tablename, policyname, permissive, cmd from pg_policies where schemaname = 'app' and policyname in ('agent_chats_owner_backstop', 'conversations_agent_chat_owner_backstop') order by policyname",
    );
    expect(policies.rows).toEqual([
      {
        tablename: "agent_chats",
        policyname: "agent_chats_owner_backstop",
        permissive: "RESTRICTIVE",
        cmd: "ALL",
      },
      {
        tablename: "conversations",
        policyname: "conversations_agent_chat_owner_backstop",
        permissive: "RESTRICTIVE",
        cmd: "SELECT",
      },
    ]);
    const fns = await db.query(
      "select p.proname, p.prosecdef, r.rolname as owner, p.proconfig from pg_proc p join pg_roles r on r.oid = p.proowner join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'app' and p.proname in ('agent_chat_members_guard', 'agent_chat_agent_guard') order by 1",
    );
    expect(fns.rows).toEqual([
      {
        proname: "agent_chat_agent_guard",
        prosecdef: true,
        owner: "ocw_migrator",
        proconfig: ["search_path=pg_catalog, pg_temp"],
      },
      {
        proname: "agent_chat_members_guard",
        prosecdef: true,
        owner: "ocw_migrator",
        proconfig: ["search_path=pg_catalog, pg_temp"],
      },
    ]);
  });
});
