import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.24 (D-05, D-10, D-11, D-12, D-32, D-35; ADR-0060): the storage of approvals, notices and questions. A fresh
 * database with every migration and post-migrate applied: the four new tables (`notices`, `person_preferences`,
 * `notice_mutes`, `agent_questions`), the answer link on `messages`, the `question_answer` turn origin and the `question`
 * card kind. Every rule a bug in the API must never store is refused by a NAMED check or unique index (the name appears
 * in the error), each bad row inserted as the migrator inside a rolled-back transaction. The closed lists below mirror
 * `@ocw/contracts` (`NOTICE_KINDS`, `MUTABLE_NOTICE_KINDS`, `NoticeSource`; outline § 3.1, § 3.4). Owner policies,
 * grants and the SECURITY DEFINER writers are plan 07's; tenant isolation is proven in rls-isolation.int.test.ts. Every
 * name is fictional.
 */

let tdb: TestDatabase;
let db: pg.Client;
/** The API's role (`ocw_app`): no RLS bypass, tenant and user set transaction-locally as withTenant() does. */
let app: pg.Client;

type Q = (text: string, values?: unknown[]) => Promise<pg.QueryResult>;

/** The § 3.4 notice kinds, their sources and the kinds a person may mute. */
const NOTICE_KINDS = [
  "agent.notice",
  "automation.run_failed",
  "automation.paused",
  "automation.budget_hit",
  "automation.model_refused",
  "automation.done",
  "task.finished",
  "task.stopped",
  "reminder",
  "system.account_needs_sign_in",
  "system.setup_token_expiring",
  "system.agent_chat_opened",
  "digest.daily",
  "follow_up.due",
] as const;
const NOTICE_SOURCES = ["agent", "automation", "task", "reminder", "system", "follow_up"] as const;
const MUTABLE_NOTICE_KINDS = [
  "agent.notice",
  "automation.run_failed",
  "automation.paused",
  "automation.budget_hit",
  "automation.model_refused",
  "automation.done",
  "task.finished",
  "task.stopped",
  "system.agent_chat_opened",
] as const;
const SOURCE_REF_TYPES = [
  "agent_turn",
  "automation",
  "automation_run",
  "bot_task",
  "pool_account",
  "conversation",
] as const;

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
/** Ana owns the personal agent Atlas; Ben is another member. */
const ANA = randomUUID();
const BEN = randomUUID();
const ATLAS = randomUUID();
const DM = randomUUID();
const CHANNEL = randomUUID();
const MSG = randomUUID();
const TURN = randomUUID();

/**
 * Plan 07 (D-05, D-11, D-29): committed rows the `ocw_app` probes read. Sam owns the personal agent Sol, an agent chat
 * with it, a notice from it, preferences and a mute, and a question Sol asked him in that chat; Ada is an admin of the
 * same organization; Carl is a deactivated member; Xavi is the other tenant's member with the same four rows.
 */
const SAM = randomUUID();
const ADA = randomUUID();
const CARL = randomUUID();
const XAVI = randomUUID();
const SOL = randomUUID();
const SAM_CHAT = randomUUID();
const SAM_NOTICE = randomUUID();
const SAM_QUESTION = randomUUID();
const CHANNEL_QUESTION = randomUUID();
const VEGA = randomUUID();
const XAVI_DM = randomUUID();

/** Inserts one row of `table` from `row` (column → value) and returns it. */
async function insert(q: Q, table: string, row: Record<string, unknown>): Promise<Record<string, unknown>> {
  const keys = Object.keys(row);
  const res = await q(
    `insert into ${table} (${keys.join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")}) returning *`,
    keys.map((k) => row[k]),
  );
  return res.rows[0] as Record<string, unknown>;
}

/** Ana's open agent notice (overridable). */
const notice = (q: Q, over: Record<string, unknown> = {}) =>
  insert(q, "app.notices", {
    organization_id: ORG,
    user_id: ANA,
    agent_id: ATLAS,
    kind: "agent.notice",
    source: "agent",
    title: "Atlas sent you a notice",
    body: "The quarterly numbers are in.",
    link_kind: "conversation",
    link_conversation_id: DM,
    ...over,
  });

/** An open question Atlas asked Ana in her DM during TURN (overridable). */
const question = (q: Q, over: Record<string, unknown> = {}) =>
  insert(q, "app.agent_questions", {
    organization_id: ORG,
    agent_id: ATLAS,
    asked_user_id: ANA,
    conversation_id: DM,
    card_message_id: randomUUID(),
    event_id: TURN,
    question: "Which day suits you?",
    options: JSON.stringify(["Monday", "Tuesday"]),
    expires_at: "2026-12-17T09:00:00Z",
    ...over,
  });

/** A message in Ana's DM (overridable). */
const message = (q: Q, over: Record<string, unknown> = {}) =>
  insert(q, "app.messages", {
    organization_id: ORG,
    conversation_id: DM,
    seq: 100 + Math.floor(Math.random() * 1_000_000),
    author_kind: "user",
    author_id: ANA,
    body: "Tuesday",
    ...over,
  });

/** Runs `fn` as the migrator inside a transaction that is always rolled back. */
async function inTx<T>(fn: (q: Q) => Promise<T>): Promise<T> {
  await db.query("begin");
  try {
    return await fn((text, values) => db.query(text, values));
  } finally {
    await db.query("rollback");
  }
}

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  app = new pg.Client({ connectionString: tdb.appUrl });
  await db.connect();
  await app.connect();
  const q: Q = (text, values) => db.query(text, values);
  for (const org of [ORG, OTHER_ORG]) {
    await q("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [org, `o-${org}`]);
  }
  for (const u of [ANA, BEN, SAM, ADA, CARL, XAVI]) {
    await q("insert into auth.user (id, name, email) values ($1, 'U', $2)", [u, `${u}@notices.test`]);
  }
  for (const [org, u, role, deactivated] of [
    [ORG, ANA, "standard", null],
    [ORG, BEN, "standard", null],
    [ORG, SAM, "standard", null],
    [ORG, ADA, "admin", null],
    [ORG, CARL, "standard", "2026-12-01T00:00:00Z"],
    [OTHER_ORG, XAVI, "standard", null],
  ] as const) {
    await q(
      "insert into app.org_members (organization_id, user_id, display_name, role, deactivated_at) values ($1, $2, 'Person', $3, $4)",
      [org, u, role, deactivated],
    );
  }
  await q(
    "insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id, scope, owner_user_id) values ($1, $2, 'Atlas', $3, 'x', 'mock', 'mock-1', 'personal', $4)",
    [ATLAS, ORG, `atlas-${ATLAS.slice(0, 8)}`, ANA],
  );
  await q(
    "insert into app.conversations (id, organization_id, kind, visibility, dm_key) values ($1, $2, 'dm', 'private', $3)",
    [DM, ORG, `agent:${ATLAS}|user:${ANA}`],
  );
  await q(
    "insert into app.conversations (id, organization_id, kind, name, slug, created_by) values ($1, $2, 'channel', 'general', $3, $4)",
    [CHANNEL, ORG, `general-${CHANNEL.slice(0, 8)}`, BEN],
  );
  await q(
    "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body) values ($1, $2, $3, 1, 'user', $4, 'Plan my week')",
    [MSG, ORG, DM, ANA],
  );
  await q(
    "insert into app.agent_turns (event_id, organization_id, agent_id, user_id, conversation_id, conversation_kind, message_id) values ($1, $2, $3, $4, $5, 'dm', $6)",
    [TURN, ORG, ATLAS, ANA, DM, MSG],
  );

  // Plan 07 fixture: Sam's agent Sol and their agent chat (its two fixed members), Xavi's agent Vega and their DM.
  const AGENT =
    "insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id, scope, owner_user_id) values ($1, $2, $3, $4, 'x', 'mock', 'mock-1', 'personal', $5)";
  await q(AGENT, [SOL, ORG, "Sol", `sol-${SOL.slice(0, 8)}`, SAM]);
  await q(AGENT, [VEGA, OTHER_ORG, "Vega", `vega-${VEGA.slice(0, 8)}`, XAVI]);
  await q(
    "insert into app.conversations (id, organization_id, kind, visibility, created_by) values ($1, $2, 'agent_chat', 'private', $3)",
    [SAM_CHAT, ORG, SAM],
  );
  await q(
    "insert into app.agent_chats (conversation_id, organization_id, agent_id, owner_user_id, title, title_source, emoji, origin_kind) values ($1, $2, $3, $4, 'Trip to Lisbon', 'auto', 'plane', 'human')",
    [SAM_CHAT, ORG, SOL, SAM],
  );
  await q(
    "insert into app.conversation_members (conversation_id, organization_id, member_kind, member_id, role) values ($1, $2, 'user', $3, 'owner'), ($1, $2, 'agent', $4, 'member')",
    [SAM_CHAT, ORG, SAM, SOL],
  );
  await q(
    "insert into app.conversations (id, organization_id, kind, visibility, dm_key) values ($1, $2, 'dm', 'private', $3)",
    [XAVI_DM, OTHER_ORG, `agent:${VEGA}|user:${XAVI}`],
  );
  // One notice, preferences row, mute and question per owner and tenant (Sam in ORG, Xavi in OTHER_ORG), and a
  // question Atlas asked Ben in the team channel.
  for (const [org, owner, agent, chat, noticeId, questionId] of [
    [ORG, SAM, SOL, SAM_CHAT, SAM_NOTICE, SAM_QUESTION],
    [OTHER_ORG, XAVI, VEGA, XAVI_DM, randomUUID(), randomUUID()],
  ] as const) {
    await q(
      "insert into app.notices (id, organization_id, user_id, agent_id, kind, source, title, link_kind, link_conversation_id) values ($1, $2, $3, $4, 'agent.notice', 'agent', 'A note', 'conversation', $5)",
      [noticeId, org, owner, agent, chat],
    );
    await q(
      "insert into app.person_preferences (organization_id, user_id, time_zone) values ($1, $2, 'Europe/Madrid')",
      [org, owner],
    );
    await q(
      "insert into app.notice_mutes (organization_id, user_id, kind) values ($1, $2, 'task.finished')",
      [org, owner],
    );
    await q(
      "insert into app.agent_questions (id, organization_id, agent_id, asked_user_id, conversation_id, event_id, question, options, expires_at) values ($1, $2, $3, $4, $5, $6, 'Window or aisle?', '[\"Window\",\"Aisle\"]', now() + interval '7 days')",
      [questionId, org, agent, owner, chat, randomUUID()],
    );
  }
  await q(
    "insert into app.agent_questions (id, organization_id, agent_id, asked_user_id, conversation_id, event_id, question, options, expires_at) values ($1, $2, $3, $4, $5, $6, 'Ship it?', '[\"Yes\",\"No\"]', now() + interval '7 days')",
    [CHANNEL_QUESTION, ORG, ATLAS, BEN, CHANNEL, randomUUID()],
  );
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

/** Runs `fn` inside a savepoint and returns the PostgreSQL error it failed with, or null when it succeeded. */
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

/** Counts the rows of `table` the current session sees (optionally narrowed by `where`). */
const count = async (q: Q, table: string, where = "true", values: unknown[] = []) =>
  (await q(`select count(*)::int as n from ${table} where ${where}`, values)).rows[0].n as number;

describe("approvals, notices and questions storage (07.24 D-05, D-10, D-11, D-12, D-32, D-35)", () => {
  it("creates the four tables org-scoped, forced and under the tenant policy, with their keys and foreign keys", async () => {
    const res = await db.query(
      `select c.relname as tbl, c.relrowsecurity as rls, c.relforcerowsecurity as force,
              exists (select 1 from pg_policy p where p.polrelid = c.oid and p.polname = 'tenant_isolation') as tenant
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname in ('notices','person_preferences','notice_mutes','agent_questions')
        order by 1`,
    );
    expect(res.rows).toEqual(
      ["agent_questions", "notice_mutes", "notices", "person_preferences"].map((tbl) => ({
        tbl,
        rls: true,
        force: true,
        tenant: true,
      })),
    );
    const defs = async (table: string, type: "p" | "f" | "u") =>
      (
        await db.query(
          "select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = $1::regclass and contype = $2 order by conname",
          [table, type],
        )
      ).rows.map((r) => r.def as string);
    expect(await defs("app.person_preferences", "p")).toEqual(["PRIMARY KEY (organization_id, user_id)"]);
    expect(await defs("app.notice_mutes", "p")).toEqual(["PRIMARY KEY (organization_id, user_id, kind)"]);
    // A notice outlives its agent (single-column key: a composite set null would clear the organization).
    expect(await defs("app.notices", "f")).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^FOREIGN KEY \(agent_id\) REFERENCES app\.agents\(id\) ON DELETE SET NULL$/),
      ]),
    );
    // A question goes with its agent and its conversation (composite keys: foreign keys bypass RLS).
    expect(await defs("app.agent_questions", "f")).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /FOREIGN KEY \(organization_id, agent_id\) REFERENCES app\.agents\(organization_id, id\) ON DELETE CASCADE/,
        ),
        expect.stringMatching(
          /FOREIGN KEY \(organization_id, conversation_id\) REFERENCES app\.conversations\(organization_id, id\) ON DELETE CASCADE/,
        ),
      ]),
    );
    expect(await defs("app.agent_questions", "u")).toEqual(["UNIQUE (card_message_id)"]);
    const uq = await db.query(
      "select conname from pg_constraint where conrelid = 'app.agent_questions'::regclass and contype = 'u'",
    );
    expect(uq.rows).toEqual([{ conname: "agent_questions_card_message_uq" }]);
    const indexes = await db.query(
      "select indexname, indexdef from pg_indexes where schemaname = 'app' and indexname = any($1::text[]) order by 1",
      [
        [
          "notices_dedupe_uq",
          "notices_owner_state_idx",
          "notices_snoozed_idx",
          "notices_done_idx",
          "agent_questions_open_per_turn_uq",
          "agent_questions_pending_idx",
          "agent_questions_conversation_open_idx",
          "messages_answers_question_uq",
        ],
      ],
    );
    const byName = new Map(indexes.rows.map((r) => [r.indexname as string, r.indexdef as string]));
    expect(byName.size).toBe(8);
    expect(byName.get("notices_dedupe_uq")).toMatch(
      /UNIQUE INDEX .* \(organization_id, user_id, dedupe_key\) WHERE \(dedupe_key IS NOT NULL\)/,
    );
    expect(byName.get("notices_owner_state_idx")).toMatch(
      /\(organization_id, user_id, state, created_at DESC( NULLS LAST)?\)/,
    );
    expect(byName.get("notices_snoozed_idx")).toMatch(/\(snoozed_until\) WHERE \(state = 'snoozed'::text\)/);
    expect(byName.get("notices_done_idx")).toMatch(/\(done_at\) WHERE \(state = 'done'::text\)/);
    expect(byName.get("agent_questions_open_per_turn_uq")).toMatch(
      /UNIQUE INDEX .* \(organization_id, agent_id, event_id\) WHERE \(\(answered_at IS NULL\) AND \(expired_at IS NULL\)\)/,
    );
    expect(byName.get("agent_questions_pending_idx")).toMatch(/\(organization_id, asked_user_id\) WHERE/);
    expect(byName.get("agent_questions_conversation_open_idx")).toMatch(
      /\(organization_id, conversation_id\) WHERE/,
    );
    expect(byName.get("messages_answers_question_uq")).toMatch(
      /UNIQUE INDEX .* \(answers_question_id\) WHERE \(answers_question_id IS NOT NULL\)/,
    );
  });

  it("a notice is stored with its defaults, every kind and source of the closed lists, and each source reference type", async () => {
    await inTx(async (q) => {
      const row = await notice(q);
      expect(row).toMatchObject({
        state: "open",
        silent: false,
        snoozed_until: null,
        seen_at: null,
        done_at: null,
        dedupe_key: null,
        source_ref_type: null,
        source_ref_id: null,
      });
      expect(row.created_at).not.toBeNull();
      expect(row.updated_at).not.toBeNull();
      for (const kind of NOTICE_KINDS) await notice(q, { kind });
      for (const source of NOTICE_SOURCES) await notice(q, { source });
      for (const type of SOURCE_REF_TYPES) {
        await notice(q, { source_ref_type: type, source_ref_id: randomUUID() });
      }
      // Every link shape, and none.
      await notice(q, { link_kind: null, link_conversation_id: null });
      await notice(q, { link_kind: "message", link_conversation_id: DM, link_ref_id: MSG });
      await notice(q, { link_kind: "automation", link_conversation_id: null, link_ref_id: randomUUID() });
      await notice(q, { link_kind: "scheduled", link_conversation_id: null, link_ref_id: randomUUID() });
      await notice(q, { link_kind: "account_pool", link_conversation_id: null });
      // Each state with its time.
      await notice(q, { state: "seen", seen_at: "2026-12-10T09:00:00Z" });
      await notice(q, { state: "snoozed", snoozed_until: "2026-12-11T09:00:00Z" });
      await notice(q, { state: "done", done_at: "2026-12-10T09:00:00Z" });
      // A 120-character title, a 500-character body, a 200-character dedupe key, no body.
      await notice(q, { title: "t".repeat(120), body: "b".repeat(500), dedupe_key: "k".repeat(200) });
      await notice(q, { body: null });
    });
  });

  it("refuses a notice of an unknown kind, source, state or source reference", async () => {
    await expect(inTx((q) => notice(q, { kind: "agent.shout" }))).rejects.toThrow(/notices_kind_check/);
    await expect(inTx((q) => notice(q, { source: "webhook" }))).rejects.toThrow(/notices_source_check/);
    await expect(inTx((q) => notice(q, { state: "archived" }))).rejects.toThrow(/notices_state_check/);
    await expect(inTx((q) => notice(q, { source_ref_type: "automation" }))).rejects.toThrow(
      /notices_source_ref_check/,
    );
    await expect(inTx((q) => notice(q, { source_ref_id: randomUUID() }))).rejects.toThrow(
      /notices_source_ref_check/,
    );
    await expect(
      inTx((q) => notice(q, { source_ref_type: "message", source_ref_id: randomUUID() })),
    ).rejects.toThrow(/notices_source_ref_check/);
  });

  it("refuses a title outside 1..120, a body over 500 and a dedupe key over 200 characters", async () => {
    await expect(inTx((q) => notice(q, { title: "t".repeat(121) }))).rejects.toThrow(
      /notices_title_len_check/,
    );
    await expect(inTx((q) => notice(q, { title: "" }))).rejects.toThrow(/notices_title_len_check/);
    await expect(inTx((q) => notice(q, { body: "b".repeat(501) }))).rejects.toThrow(/notices_body_len_check/);
    await expect(inTx((q) => notice(q, { dedupe_key: "k".repeat(201) }))).rejects.toThrow(
      /notices_dedupe_len_check/,
    );
  });

  it("refuses a link without the ids its kind needs, or with ids it must not carry", async () => {
    await expect(inTx((q) => notice(q, { link_kind: "message", link_ref_id: null }))).rejects.toThrow(
      /notices_link_check/,
    );
    await expect(inTx((q) => notice(q, { link_kind: "account_pool" }))).rejects.toThrow(/notices_link_check/);
    await expect(
      inTx((q) => notice(q, { link_kind: "conversation", link_conversation_id: null })),
    ).rejects.toThrow(/notices_link_check/);
    await expect(
      inTx((q) => notice(q, { link_kind: "automation", link_conversation_id: null, link_ref_id: null })),
    ).rejects.toThrow(/notices_link_check/);
    await expect(inTx((q) => notice(q, { link_kind: null }))).rejects.toThrow(/notices_link_check/);
    await expect(
      inTx((q) => notice(q, { link_kind: "board", link_conversation_id: CHANNEL })),
    ).rejects.toThrow(/notices_link_check/);
  });

  it("snoozed without snoozed_until refused notices_snooze_check; done without done_at refused notices_done_check", async () => {
    await expect(inTx((q) => notice(q, { state: "snoozed" }))).rejects.toThrow(/notices_snooze_check/);
    await expect(inTx((q) => notice(q, { snoozed_until: "2026-12-11T09:00:00Z" }))).rejects.toThrow(
      /notices_snooze_check/,
    );
    await expect(inTx((q) => notice(q, { state: "done" }))).rejects.toThrow(/notices_done_check/);
    await expect(inTx((q) => notice(q, { done_at: "2026-12-10T09:00:00Z" }))).rejects.toThrow(
      /notices_done_check/,
    );
  });

  it("one notice per person and dedupe key (notices_dedupe_uq); notices without a key never collide", async () => {
    await expect(
      inTx(async (q) => {
        await notice(q, { dedupe_key: "run:1:failed" });
        await notice(q, { dedupe_key: "run:1:failed" });
      }),
    ).rejects.toThrow(/notices_dedupe_uq/);
    await inTx(async (q) => {
      await notice(q, { dedupe_key: null });
      await notice(q, { dedupe_key: null });
      // Another person may hold the same key.
      await notice(q, { dedupe_key: "run:1:failed" });
      await notice(q, { dedupe_key: "run:1:failed", user_id: BEN });
    });
  });

  it("a notice outlives its agent: deleting the agent clears agent_id and keeps the notice", async () => {
    await inTx(async (q) => {
      const n = await notice(q);
      // Turns reference the agent with cascade; nothing else of this fixture blocks the delete.
      await q("delete from app.agents where id = $1", [ATLAS]);
      const after = await q("select agent_id, organization_id from app.notices where id = $1", [n.id]);
      expect(after.rows).toEqual([{ agent_id: null, organization_id: ORG }]);
    });
  });

  it("person preferences: defaults, a zone up to 64 characters and an HH:MM digest time", async () => {
    await inTx(async (q) => {
      const row = await insert(q, "app.person_preferences", { organization_id: ORG, user_id: ANA });
      expect(row).toMatchObject({
        time_zone: null,
        digest_enabled: false,
        digest_time: "09:00",
        last_digest_on: null,
      });
      expect(row.updated_at).not.toBeNull();
      await insert(q, "app.person_preferences", {
        organization_id: ORG,
        user_id: BEN,
        time_zone: "America/Argentina/ComodRivadavia",
        digest_enabled: true,
        digest_time: "23:59",
        last_digest_on: "2026-12-09",
      });
    });
    await expect(
      inTx((q) =>
        insert(q, "app.person_preferences", {
          organization_id: ORG,
          user_id: ANA,
          time_zone: "z".repeat(65),
        }),
      ),
    ).rejects.toThrow(/person_preferences_time_zone_len_check/);
    await expect(
      inTx((q) => insert(q, "app.person_preferences", { organization_id: ORG, user_id: ANA, time_zone: "" })),
    ).rejects.toThrow(/person_preferences_time_zone_len_check/);
    for (const bad of ["9:00", "24:00", "09:60", "0900", "09:00:00"]) {
      await expect(
        inTx((q) =>
          insert(q, "app.person_preferences", { organization_id: ORG, user_id: ANA, digest_time: bad }),
        ),
        bad,
      ).rejects.toThrow(/person_preferences_digest_time_check/);
    }
  });

  it("notice mutes: only the mutable kinds, once per person and kind", async () => {
    await inTx(async (q) => {
      for (const kind of MUTABLE_NOTICE_KINDS) {
        await insert(q, "app.notice_mutes", { organization_id: ORG, user_id: ANA, kind });
      }
    });
    for (const kind of NOTICE_KINDS.filter((k) => !(MUTABLE_NOTICE_KINDS as readonly string[]).includes(k))) {
      await expect(
        inTx((q) => insert(q, "app.notice_mutes", { organization_id: ORG, user_id: ANA, kind })),
        kind,
      ).rejects.toThrow(/notice_mutes_kind_check/);
    }
    await expect(
      inTx(async (q) => {
        await insert(q, "app.notice_mutes", { organization_id: ORG, user_id: ANA, kind: "agent.notice" });
        await insert(q, "app.notice_mutes", { organization_id: ORG, user_id: ANA, kind: "agent.notice" });
      }),
    ).rejects.toThrow(/notice_mutes_pkey/);
  });

  it("a question is stored with its defaults; outside_content defaults to false and true is stored as given", async () => {
    await inTx(async (q) => {
      const row = await question(q);
      expect(row).toMatchObject({
        allow_other: false,
        outside_content: false,
        thread_root_message_id: null,
        answered_at: null,
        answered_by: null,
        answer_option: null,
        answer_message_id: null,
        expired_at: null,
        options: ["Monday", "Tuesday"],
      });
      expect(row.created_at).not.toBeNull();
      // A second turn of the same agent may ask too; this one had read outside content.
      const tainted = await question(q, { event_id: randomUUID(), outside_content: true });
      expect(tainted.outside_content).toBe(true);
      // Six options, a 500-character question, a channel thread.
      await question(q, {
        event_id: randomUUID(),
        options: JSON.stringify(["1", "2", "3", "4", "5", "6"]),
        question: "q".repeat(500),
        conversation_id: CHANNEL,
        thread_root_message_id: randomUUID(),
      });
    });
  });

  it("a second open question in the same turn refused agent_questions_open_per_turn_uq; after the first is answered (or expired), another passes", async () => {
    await expect(
      inTx(async (q) => {
        await question(q);
        await question(q);
      }),
    ).rejects.toThrow(/agent_questions_open_per_turn_uq/);
    await inTx(async (q) => {
      const first = await question(q);
      await q(
        "update app.agent_questions set answered_at = now(), answered_by = $2, answer_option = 1 where id = $1",
        [first.id, ANA],
      );
      const second = await question(q);
      await q("update app.agent_questions set expired_at = now() where id = $1", [second.id]);
      await question(q);
    });
  });

  it("card_message_id is nullable until the card is posted and unique once set", async () => {
    await inTx(async (q) => {
      await question(q, { card_message_id: null });
      await question(q, { card_message_id: null, event_id: randomUUID() });
    });
    const card = randomUUID();
    await expect(
      inTx(async (q) => {
        await question(q, { card_message_id: card });
        await question(q, { card_message_id: card, event_id: randomUUID() });
      }),
    ).rejects.toThrow(/agent_questions_card_message_uq/);
  });

  it("refuses 1 or 7 options, a non-array, a question outside 1..500 characters", async () => {
    await expect(inTx((q) => question(q, { options: JSON.stringify(["Only"]) }))).rejects.toThrow(
      /agent_questions_options_check/,
    );
    await expect(
      inTx((q) => question(q, { options: JSON.stringify(["1", "2", "3", "4", "5", "6", "7"]) })),
    ).rejects.toThrow(/agent_questions_options_check/);
    await expect(inTx((q) => question(q, { options: JSON.stringify({ a: "Monday" }) }))).rejects.toThrow(
      /agent_questions_options_check/,
    );
    await expect(inTx((q) => question(q, { question: "q".repeat(501) }))).rejects.toThrow(
      /agent_questions_question_len_check/,
    );
    await expect(inTx((q) => question(q, { question: "" }))).rejects.toThrow(
      /agent_questions_question_len_check/,
    );
  });

  it("an answer is one of the options (or Other… where allowed), by someone, at a time; never answered and expired at once", async () => {
    const answered = { answered_at: "2026-12-10T10:00:00Z", answered_by: ANA };
    await inTx(async (q) => {
      await question(q, { ...answered, answer_option: 1 });
      // Other… (free text in the answer message): no option, only where the question allows it.
      await question(q, { ...answered, event_id: randomUUID(), allow_other: true });
      await question(q, { event_id: randomUUID(), expired_at: "2026-12-17T09:00:00Z" });
    });
    await expect(inTx((q) => question(q, { ...answered, answer_option: 6 }))).rejects.toThrow(
      /agent_questions_answer_check/,
    );
    // Option 2 of a two-option question does not exist.
    await expect(inTx((q) => question(q, { ...answered, answer_option: 2 }))).rejects.toThrow(
      /agent_questions_answer_check/,
    );
    await expect(inTx((q) => question(q, { ...answered, answer_option: -1 }))).rejects.toThrow(
      /agent_questions_answer_check/,
    );
    await expect(inTx((q) => question(q, { ...answered }))).rejects.toThrow(/agent_questions_answer_check/);
    await expect(
      inTx((q) => question(q, { answered_at: "2026-12-10T10:00:00Z", answer_option: 0 })),
    ).rejects.toThrow(/agent_questions_answer_check/);
    await expect(inTx((q) => question(q, { answered_by: ANA }))).rejects.toThrow(
      /agent_questions_answer_check/,
    );
    await expect(inTx((q) => question(q, { answer_option: 0 }))).rejects.toThrow(
      /agent_questions_answer_check/,
    );
    await expect(
      inTx((q) => question(q, { ...answered, answer_option: 0, expired_at: "2026-12-17T09:00:00Z" })),
    ).rejects.toThrow(/agent_questions_closed_check/);
  });

  it("a question goes with its agent and with its conversation", async () => {
    await inTx(async (q) => {
      const a = await question(q);
      await q("delete from app.agents where id = $1", [ATLAS]);
      expect(
        (await q("select count(*)::int as n from app.agent_questions where id = $1", [a.id])).rows[0].n,
      ).toBe(0);
    });
    await inTx(async (q) => {
      const a = await question(q, { conversation_id: CHANNEL });
      await q("delete from app.conversations where id = $1", [CHANNEL]);
      expect(
        (await q("select count(*)::int as n from app.agent_questions where id = $1", [a.id])).rows[0].n,
      ).toBe(0);
    });
  });

  it("one answer message per question (messages_answers_question_uq), the question_answer origin on messages and turns, and the question card kind", async () => {
    const questionId = randomUUID();
    await expect(
      inTx(async (q) => {
        await message(q, { answers_question_id: questionId });
        await message(q, { answers_question_id: questionId });
      }),
    ).rejects.toThrow(/messages_answers_question_uq/);
    await inTx(async (q) => {
      const answer = await message(q, { answers_question_id: questionId, origin_kind: "question_answer" });
      expect(answer.answers_question_id).toBe(questionId);
      // Messages without the link never collide; old messages read null.
      await message(q);
      await message(q);
      expect((await q("select answers_question_id from app.messages where id = $1", [MSG])).rows[0]).toEqual({
        answers_question_id: null,
      });
      await q(
        "insert into app.agent_turns (event_id, organization_id, agent_id, user_id, conversation_id, conversation_kind, message_id, origin_kind, origin_ref) values ($1, $2, $3, $4, $5, 'dm', $6, 'question_answer', $7)",
        [randomUUID(), ORG, ATLAS, ANA, DM, answer.id, questionId],
      );
      const card = await message(q, { author_kind: "agent", author_id: ATLAS, body: "Which day suits you?" });
      await q(
        "insert into app.message_cards (message_id, organization_id, conversation_id, agent_id, kind, title, status, platform_owned) values ($1, $2, $3, $4, 'question', 'Which day suits you?', 'pending', true)",
        [card.id, ORG, DM, ATLAS],
      );
    });
  });
});

describe("owner-only notices and audience-bound questions (07.24-07: D-05, D-08, D-11, D-29, D-32)", () => {
  it("the owner reads her notice; another member, an admin of the same org and a user-less session read 0 rows", async () => {
    expect(await asApp(ORG, SAM, (q) => count(q, "app.notices"))).toBe(1);
    for (const as of [ANA, ADA, null]) {
      expect(await asApp(ORG, as, (q) => count(q, "app.notices")), `as ${as ?? "user-less"}`).toBe(0);
    }
  });

  it("the owner marks her notice seen and deletes it; another member's UPDATE and DELETE affect 0 rows", async () => {
    for (const as of [ANA, ADA, null]) {
      const touched = await asApp(ORG, as, async (q) => ({
        updated: (
          await q("update app.notices set state = 'seen', seen_at = now() where id = $1", [SAM_NOTICE])
        ).rowCount,
        deleted: (await q("delete from app.notices where id = $1", [SAM_NOTICE])).rowCount,
      }));
      expect(touched, `as ${as ?? "user-less"}`).toEqual({ updated: 0, deleted: 0 });
    }
    await asApp(ORG, SAM, async (q) => {
      const seen = await q(
        "update app.notices set state = 'seen', seen_at = now() where id = $1 returning state",
        [SAM_NOTICE],
      );
      expect(seen.rows).toEqual([{ state: "seen" }]);
      // The owner cannot hand her notice to someone else.
      expect(
        await failure(q, () => q("update app.notices set user_id = $2 where id = $1", [SAM_NOTICE, ANA])),
      ).toMatchObject({ code: "42501", message: expect.stringMatching(/row-level security/) });
      expect((await q("delete from app.notices where id = $1", [SAM_NOTICE])).rowCount).toBe(1);
    });
  });

  it("INSERT into app.notices as ocw_app fails with permission denied (as the owner, a user-less session and another tenant)", async () => {
    for (const [org, as] of [
      [ORG, SAM],
      [ORG, null],
      [OTHER_ORG, XAVI],
    ] as const) {
      const refused = await asApp(org, as, (q) =>
        failure(q, () =>
          q(
            "insert into app.notices (organization_id, user_id, kind, source, title) values ($1, $2, 'reminder', 'reminder', 'Reminder «Pay rent»')",
            [org, as ?? SAM],
          ),
        ),
      );
      expect(refused, `as ${as ?? "user-less"}`).toMatchObject({
        code: "42501",
        message: expect.stringMatching(/permission denied/),
      });
    }
  });

  it("a user-less session reads person_preferences and notice_mutes (digest) but another member reads 0", async () => {
    for (const tbl of ["app.person_preferences", "app.notice_mutes"]) {
      expect(await asApp(ORG, null, (q) => count(q, tbl)), `${tbl} user-less`).toBe(1);
      expect(await asApp(ORG, SAM, (q) => count(q, tbl)), `${tbl} owner`).toBe(1);
      for (const as of [ANA, ADA]) {
        expect(await asApp(ORG, as, (q) => count(q, tbl)), `${tbl} as ${as}`).toBe(0);
        const touched = await asApp(ORG, as, async (q) => ({
          updated: (await q(`update ${tbl} set user_id = user_id where user_id = $1`, [SAM])).rowCount,
          deleted: (await q(`delete from ${tbl} where user_id = $1`, [SAM])).rowCount,
        }));
        expect(touched, `${tbl} written as ${as}`).toEqual({ updated: 0, deleted: 0 });
      }
    }
  });

  it("the owner upserts her own preferences and mutes; nobody writes them for someone else", async () => {
    await asApp(ORG, SAM, async (q) => {
      const upsert = await q(
        `insert into app.person_preferences (organization_id, user_id, digest_enabled, digest_time) values ($1, $2, true, '08:30')
           on conflict (organization_id, user_id) do update set digest_enabled = excluded.digest_enabled,
             digest_time = excluded.digest_time, updated_at = now()
           returning digest_enabled, digest_time, time_zone`,
        [ORG, SAM],
      );
      expect(upsert.rows).toEqual([
        { digest_enabled: true, digest_time: "08:30", time_zone: "Europe/Madrid" },
      ]);
      await q(
        "insert into app.notice_mutes (organization_id, user_id, kind) values ($1, $2, 'agent.notice')",
        [ORG, SAM],
      );
      expect(await count(q, "app.notice_mutes")).toBe(2);
    });
    await asApp(ORG, ANA, async (q) => {
      for (const sqlText of [
        "insert into app.person_preferences (organization_id, user_id) values ($1, $2)",
        "insert into app.notice_mutes (organization_id, user_id, kind) values ($1, $2, 'agent.notice')",
      ]) {
        expect(await failure(q, () => q(sqlText, [ORG, BEN])), sqlText).toMatchObject({
          code: "42501",
          message: expect.stringMatching(/row-level security/),
        });
      }
    });
  });

  it("a member who cannot read the conversation reads 0 agent_questions; a team channel's question is readable by the tenant", async () => {
    const read = (as: string | null) =>
      asApp(ORG, as, async (q) => ({
        chat: await count(q, "app.agent_questions", "id = $1", [SAM_QUESTION]),
        channel: await count(q, "app.agent_questions", "id = $1", [CHANNEL_QUESTION]),
      }));
    // Sam's agent chat is his alone (07.23 D-02): Ana and an admin see neither the conversation nor its question.
    expect(await read(SAM)).toEqual({ chat: 1, channel: 1 });
    expect(await read(ANA)).toEqual({ chat: 0, channel: 1 });
    expect(await read(ADA)).toEqual({ chat: 0, channel: 1 });
    expect(await read(null)).toEqual({ chat: 1, channel: 1 });
    // Another member can neither settle nor remove a question she cannot see.
    const touched = await asApp(ORG, ANA, async (q) => ({
      updated: (await q("update app.agent_questions set expired_at = now() where id = $1", [SAM_QUESTION]))
        .rowCount,
      deleted: (await q("delete from app.agent_questions where id = $1", [SAM_QUESTION])).rowCount,
    }));
    expect(touched).toEqual({ updated: 0, deleted: 0 });
    // Nor ask one in someone else's agent chat.
    const asked = await asApp(ORG, ANA, (q) =>
      failure(q, () =>
        q(
          "insert into app.agent_questions (organization_id, agent_id, asked_user_id, conversation_id, event_id, question, options, expires_at) values ($1, $2, $3, $4, $5, 'Sneaky?', '[\"Yes\",\"No\"]', now() + interval '7 days')",
          [ORG, SOL, SAM, SAM_CHAT, randomUUID()],
        ),
      ),
    );
    expect(asked).toMatchObject({ code: "42501", message: expect.stringMatching(/row-level security/) });
  });

  it("cross-tenant reads 0 on all four tables, with or without a user", async () => {
    for (const tbl of ["app.notices", "app.person_preferences", "app.notice_mutes", "app.agent_questions"]) {
      for (const as of [XAVI, null]) {
        expect(
          await asApp(OTHER_ORG, as, (q) => count(q, tbl, "organization_id = $1", [ORG])),
          `${tbl} from the other tenant as ${as ?? "user-less"}`,
        ).toBe(0);
      }
      // Sam's own session in his tenant never reaches the other tenant's row.
      expect(await asApp(ORG, SAM, (q) => count(q, tbl, "organization_id = $1", [OTHER_ORG])), tbl).toBe(0);
    }
  });

  it("the app role never truncates the four tables", async () => {
    for (const tbl of ["app.notices", "app.person_preferences", "app.notice_mutes", "app.agent_questions"]) {
      expect(await asApp(ORG, SAM, (q) => failure(q, () => q(`truncate ${tbl}`))), tbl).toMatchObject({
        code: "42501",
      });
    }
  });

  it("names its four policies RESTRICTIVE, ANDed with the tenant policy", async () => {
    const res = await db.query(
      `select tablename, policyname, permissive, cmd from pg_policies
        where schemaname = 'app' and tablename in ('notices','person_preferences','notice_mutes','agent_questions')
          and policyname <> 'tenant_isolation' order by 1`,
    );
    expect(res.rows).toEqual([
      {
        tablename: "agent_questions",
        policyname: "agent_questions_audience",
        permissive: "RESTRICTIVE",
        cmd: "ALL",
      },
      {
        tablename: "notice_mutes",
        policyname: "notice_mutes_owner_backstop",
        permissive: "RESTRICTIVE",
        cmd: "ALL",
      },
      { tablename: "notices", policyname: "notices_owner_only", permissive: "RESTRICTIVE", cmd: "ALL" },
      {
        tablename: "person_preferences",
        policyname: "person_preferences_owner_backstop",
        permissive: "RESTRICTIVE",
        cmd: "ALL",
      },
    ]);
  });
});
