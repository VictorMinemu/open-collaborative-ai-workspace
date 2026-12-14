import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSchema, createTenantDb, localMigrations } from "@ocw/db";
import { bootstrapRoles, JOB_QUEUE_NAMES, runMigrations } from "@ocw/db/migrate";
import { POSTGRES_TEST_IMAGE, startAllOrNone } from "@ocw/db/testing";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app";
import { loadEnv } from "./config/env";
import { open } from "./lib/crypto";
import { moduleStateOf } from "./modules/organization/module-access";
import { loadPrincipalFacts, loadRules } from "./modules/organization/permissions/facts";
import { orgResource, unitResource } from "./modules/organization/permissions/policy";
import { decide } from "./modules/organization/permissions/resolve";

/**
 * SELF-03 / D-06 / D-18 (plan 07-02): N-1 → N upgrade. N-1 is the Phase 5 merge `3bbcbd9`; its schema and synthetic
 * data are the committed golden dump (regenerate: `pnpm --filter @ocw/db upgrade:baseline 3bbcbd9`). The dump is
 * restored as ocw_migrator with psql inside a fresh PostgreSQL 18 with pgvector testcontainer, HEAD's migrations upgrade it, and the
 * data, tenant isolation, sealed secrets and the API itself must survive. From v0.1.0 on, N-1 = the previous release tag.
 */

const DUMP_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/upgrade/phase-5-3bbcbd9.sql",
);
const DUMP = readFileSync(DUMP_PATH, "utf8");
const PW = { migrator: "upgrade-migrator-pw", app: "upgrade-app-pw", auth: "upgrade-auth-pw" };
const ORG_A = "aaaaaaaa-0000-4000-8000-000000000001";
const ORG_B = "bbbbbbbb-0000-4000-8000-000000000001";
const SECRET_ID = "aaaaaaaa-0000-4000-8000-000000000301";
/** The dump's team bot and its non-admin member: their notes become the member's personal MEMORY.md (Phase 07.2). */
const HELPER_BOT = "aaaaaaaa-0000-4000-8000-000000000321";
const ADA_ADMIN = "aaaaaaaa-0000-4000-8000-000000000101";
const MAX_MEMBER = "aaaaaaaa-0000-4000-8000-000000000102";
/** Two MCP servers registered at N-1 (Phase 07.4: both must come out as `org_secret`). */
const MCP_HTTP = "aaaaaaaa-0000-4000-8000-000000000701";
const MCP_STDIO = "aaaaaaaa-0000-4000-8000-000000000702";
/** Phase 07.4 (WINDOWS #177): the Bots module's catalog patterns before 07.4 added `connector.connect` and `vault.use`. */
const OLD_BOTS_PATTERNS = [
  "bot.read",
  "bot.create_personal",
  "bot.configure",
  "bot.internet",
  "bot.tool.use",
];
const BEA_ADMIN = "bbbbbbbb-0000-4000-8000-000000000101";
/**
 * Phase 07.22 (07.22-01b): the Work Zone module's catalog patterns before 07.22-01 added `work_project.create`, stored
 * exactly as the module toggle writes them (`work_session.*` is one literal pattern row).
 */
const OLD_WORK_ZONE_PATTERNS = ["work_session.*", "device.pair", "device.use", "device.full_access"];
/** Phase 07.5: a Work Zone session with one prompt and one tool-call ledger row, written at N-1. */
const N1_DEVICE = "aaaaaaaa-0000-4000-8000-000000000901";
const N1_PROJECT = "aaaaaaaa-0000-4000-8000-000000000902";
/** The dump's org A channel: a session only needs some conversation, and the dump's conversation count stays exact. */
const N1_SESSION_CONV = "aaaaaaaa-0000-4000-8000-000000000201";
const N1_SESSION = "aaaaaaaa-0000-4000-8000-000000000905";
const N1_PROMPT = "aaaaaaaa-0000-4000-8000-000000000906";
const N1_TOOL_CALL = "aaaaaaaa-0000-4000-8000-000000000907";
/** Phase 07.8: a bot turn delivered at N-1 (it must come out with no sandbox calls and no member data). */
const N1_TURN = "aaaaaaaa-0000-4000-8000-000000000908";
/** Phase 07.17: units and a notification written at N-1 (handles backfilled, no unit on the notification). */
const N1_DEPARTMENT = "aaaaaaaa-0000-4000-8000-000000000911";
const N1_TEAM = "aaaaaaaa-0000-4000-8000-000000000912";
const N1_B_TEAM = "bbbbbbbb-0000-4000-8000-000000000911";
const N1_NOTIFICATION = "aaaaaaaa-0000-4000-8000-000000000913";
/**
 * Phase 07.9 (D-08, D-13): before 07.9 every session update was also stored on the organization stream with the full
 * session DTO (title, branch, device name). One such event, next to an org-stream event of another type and the
 * session's own stream event, written at N-1.
 */
const N1_ORG_STREAM = `org:${ORG_A}`;
const N1_WS_STREAM = `ws:${N1_SESSION}`;
const N1_SESSION_DTO = {
  id: N1_SESSION,
  title: "Fix the build",
  branch: "fix/build",
  device: { id: N1_DEVICE, name: "laptop" },
  status: "idle",
};
const N1_UNITS_EVENT = { unitIds: [] as string[] };
/**
 * Phase 07.23 (D-02): Max's personal agent and its DM with him (two messages), and Ada's DM with the dump's team bot,
 * written at N-1. The personal DM must come out as the agent's first chat; the team DM must not.
 */
const N1_PERSONAL_BOT = "aaaaaaaa-0000-4000-8000-000000000d01";
const N1_PERSONAL_DM = "aaaaaaaa-0000-4000-8000-000000000d02";
const N1_TEAM_DM = "aaaaaaaa-0000-4000-8000-000000000d03";
const N1_DM_FIRST = "aaaaaaaa-0000-4000-8000-000000000d04";
const N1_DM_SECOND = "aaaaaaaa-0000-4000-8000-000000000d05";
const N1_DM_SECOND_AT = "2026-10-06T09:41:00.000Z";
/** Rows the N-1 seed adds to tables the dump already fills (their exact counts then include them). */
const N1_ADDED: Record<string, number> = {
  "app.streams": 2,
  "app.stream_events": 3,
  "app.agents": 1,
  "app.conversations": 2,
  "app.conversation_members": 4,
  "app.messages": 2,
};
const BACKFILL_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/drizzle/20261014042429_bots_off_connector_vault_backfill/migration.sql",
);
/** Phase 07.6 (07.6-01, P-05): the same completion for the two automation grains that joined the Bots module (7 → 9). */
const AUTOMATION_BACKFILL_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/drizzle/20261030071644_bots_off_automation_backfill/migration.sql",
);
/**
 * Phase 07.7 (07.7-02, P-06, ADR-0027): the same completion for `agent.message`, which joined the Bots module (9 → 10).
 */
const AGENT_MESSAGE_BACKFILL_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/drizzle/20261103045700_bots_off_agent_message_backfill/migration.sql",
);
/** Phase 07.22 (07.22-01b): the same completion for `work_project.create`, which joined the Work Zone module (4 → 5). */
const WORK_ZONE_BACKFILL = "20261209020935_work_zone_off_project_create_backfill";
const WORK_ZONE_BACKFILL_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  `../../../packages/db/drizzle/${WORK_ZONE_BACKFILL}/migration.sql`,
);
/** Phase 07.23 (ADR-0059): the Agent section migration, chained after 07.22's backfill. */
const AGENT_SECTION = "20261209173342_agent_section";
/** Phase 07.24 (ADR-0060): approvals, notices and questions, chained after the Agent section. */
const APPROVALS_NOTICES = "20261210191308_approvals_notices";
/** Phase 07.25 (D-07, D-20, D-33): Saved files, message file references and server-made copies, chained after 07.24. */
const FILES = "20261211053537_files";
/**
 * Phase 07.26 (D-02, D-17, D-20, D-27, D-29, D-38): onboarding, assistant imports, connector proposals, bots' fixed
 * accounts and the memory files' `outside_content` flag, chained after 07.25.
 */
const BOOTSTRAP = "20261211172926_bootstrap";
/**
 * Phase 07.27 (D-03, D-04, D-38, D-41, D-46, D-58, D-59): platform skills (the sixteen skill tables), the device's skills
 * version, the session's bundle columns and the messages' invoked skill and system event, chained after 07.26.
 */
const SKILLS = "20261212185517_skills";
const SEARCH = "20261212185518_search";
const POST_MIGRATE = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/sql/post-migrate.sql",
);
/** The seed's fixed test key (32 bytes of 0x07) and plaintext; see packages/db/test/upgrade/seed-phase-5.sql. */
const TEST_KEY_B64 = Buffer.alloc(32, 7).toString("base64");
const SECRET_PLAINTEXT = "sk-upgrade-baseline-fake-provider-key";
/** HEAD's migrations after 3bbcbd9, in order. */
const HEAD_ONLY = [
  "20261007073058_multiplayer_ai",
  "20261007163629_work_prompt_images",
  "20261007173205_work_prompt_image_order",
  "20261010010825_board_channels",
  "20261013025212_memory_files",
  "20261013031658_memory_notes_backfill",
  "20261013095705_memory_scope_immutable",
  "20261013221007_connectors_keychain_templates",
  "20261013233856_agent_template_versions_immutable",
  "20261014020321_connector_oauth_use_cimd",
  "20261014042429_bots_off_connector_vault_backfill",
  "20261014125609_tool_approvals",
  "20261015141842_bot_sandboxes_browser",
  "20261015173538_share_attachment_turn",
  "20261015235124_sandbox_package_pins_immutable",
  "20261021200025_tool_call_requester_decides",
  "20261022040054_signin_card_kind",
  "20261022061052_browser_context_opened_host",
  "20261022070138_agent_member_data",
  "20261022213335_browser_takeover_abandoned",
  "20261023003251_work_zone_visibility",
  "20261028214642_runtime_updates",
  "20261030071129_automations",
  "20261030071644_bots_off_automation_backfill",
  "20261102201704_watched_write_lease",
  "20261102205627_automation_events_board_card_idx",
  "20261102205808_automation_events_purge_thread_key",
  "20261102210622_automation_events_full_message",
  "20261103043136_agent_chains",
  "20261103045700_bots_off_agent_message_backfill",
  "20261103182852_agent_turns_done_at",
  "20261103183214_agent_chains_active_idx",
  "20261103183523_agent_chain_hops_tick_attempts",
  "20261103183822_agent_chain_hops_parent_depth",
  "20261103184214_agent_chain_hops_question_org_fk",
  "20261106163356_org_connector_auth",
  "20261107092259_agent_turns_attachment_budget",
  "20261109173604_bot_work_zone",
  "20261110081210_automation_fan_out",
  "20261110124940_automation_item_waiting",
  "20261111194914_runtime_self_update",
  "20261111225544_bot_work_session_files",
  "20261112230733_bot_tasks",
  "20261113035112_bot_task_process_ends",
  "20261113175346_projects_git",
  "20261113182003_bot_policy_conversations",
  "20261124150907_account_pool",
  "20261125154808_work_prompt_files",
  "20261125164903_work_zone_browser",
  "20261127204827_session_owners_rename",
  "20261130144046_pool_keepalive",
  "20261201161257_session_settled",
  "20261202162741_work_zone_user_preferences",
  "20261203183531_work_prompt_steered_into",
  "20261203225848_dictation",
  "20261207174939_hr_core",
  "20261208001641_hr_time",
  "20261208133033_hr_person_clock_start",
  "20261208134027_hr_unclosed_question_open",
  "20261208134305_hr_time_event_zone",
  "20261208134507_hr_month_tail_reconciled",
  "20261208135050_hr_time_ticked_at",
  "20261208151805_hr_onboarding",
  "20261208173310_hr_profile_confirms_uq",
  "20261208232113_model_proxy",
  "20261209015605_work_zone_for_everyone",
  WORK_ZONE_BACKFILL,
  AGENT_SECTION,
  APPROVALS_NOTICES,
  FILES,
  BOOTSTRAP,
  SKILLS,
  SEARCH,
];
/** Tables the seed fills; each must keep its exact row count. */
const SEEDED = [
  "auth.organization",
  'auth."user"',
  "auth.account",
  "auth.member",
  "app.org_members",
  "app.secrets",
  "app.model_providers",
  "app.agents",
  "app.conversations",
  "app.conversation_members",
  "app.ai_chats",
  "app.messages",
  "app.message_versions",
  "app.ai_generations",
  "app.ai_usage_records",
  "app.attachments",
  "app.streams",
  "app.stream_events",
  "app.audit_events",
];

/** `COPY <table> (<cols>) FROM stdin;` blocks of the plain dump → rows per table. */
function dumpCopies(dump: string): Map<string, { columns: string[]; rows: string[][] }> {
  const out = new Map<string, { columns: string[]; rows: string[][] }>();
  const lines = dump.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const head = /^COPY (\S+) \((.*)\) FROM stdin;$/.exec(lines[i] ?? "");
    if (!head?.[1] || head[2] === undefined) continue;
    const rows: string[][] = [];
    for (i++; i < lines.length && lines[i] !== "\\."; i++) rows.push((lines[i] ?? "").split("\t"));
    out.set(head[1], { columns: head[2].split(", "), rows });
  }
  return out;
}

const COPIES = dumpCopies(DUMP);

describe("N-1 golden dump (3bbcbd9)", () => {
  it("names its git ref and regeneration command in the header", () => {
    const header = DUMP.split("\n").slice(0, 5).join("\n");
    expect(header).toContain("3bbcbd9");
    expect(header).toContain("pnpm --filter @ocw/db upgrade:baseline 3bbcbd9");
  });

  it("holds only append-only history: every migration applied at N-1 is byte-identical at HEAD", () => {
    const copy = COPIES.get("drizzle.__drizzle_migrations");
    expect(copy, "the dump carries the migrations table").toBeDefined();
    const nameIdx = copy?.columns.indexOf("name") ?? -1;
    const hashIdx = copy?.columns.indexOf("hash") ?? -1;
    const applied = (copy?.rows ?? []).map((r) => ({ name: r[nameIdx], hash: r[hashIdx] }));
    const head = new Map(localMigrations().map((m) => [m.name, m.hash]));
    expect(applied.length).toBe(head.size - HEAD_ONLY.length);
    for (const m of applied) {
      expect(head.has(m.name ?? ""), `${m.name} still ships at HEAD`).toBe(true);
      expect(head.get(m.name ?? ""), `${m.name} unchanged since it was applied`).toBe(m.hash);
    }
    expect([...head.keys()].filter((n) => !applied.some((a) => a.name === n))).toEqual(HEAD_ONLY);
  });

  it("contains the seeded data and no real e-mail domain", () => {
    for (const t of SEEDED) expect(COPIES.get(t)?.rows.length ?? 0, t).toBeGreaterThan(0);
    expect(DUMP).not.toMatch(/@(gmail|autofylabs)\./);
  });
});

describe("N-1 → N upgrade on a real PostgreSQL 18", () => {
  let pgc: StartedPostgreSqlContainer;
  let redis: StartedRedisContainer;
  let urls: { superuser: string; migrator: string; app: string; auth: string };
  let before: Map<string, number>;

  async function counts(): Promise<Map<string, number>> {
    const c = new pg.Client({ connectionString: urls.migrator }); // the migrator role sees every row: real row counts
    await c.connect();
    try {
      const m = new Map<string, number>();
      for (const t of SEEDED) m.set(t, (await c.query(`select count(*)::int as n from ${t}`)).rows[0].n);
      return m;
    } finally {
      await c.end();
    }
  }

  /** The pgboss schema's catalog queues (pg-boss's own `__pgboss…` queues aside), or null when it is not installed. */
  async function pgbossQueues(): Promise<string[] | null> {
    const c = new pg.Client({ connectionString: urls.superuser });
    await c.connect();
    try {
      const ns = await c.query("select to_regnamespace('pgboss') is not null as installed");
      if (!ns.rows[0].installed) return null;
      const { rows } = await c.query<{ name: string }>(
        "select name from pgboss.queue where name not like '\\_\\_pgboss%' order by name",
      );
      return rows.map((r) => r.name);
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    [pgc, redis] = await startAllOrNone([
      new PostgreSqlContainer(POSTGRES_TEST_IMAGE)
        .withDatabase("ocw")
        .withUsername("postgres")
        .withPassword("postgres")
        .start(),
      new RedisContainer("redis:8").start(),
    ]);
    const url = (u: string, p: string) => `postgres://${u}:${p}@${pgc.getHost()}:${pgc.getPort()}/ocw`;
    urls = {
      superuser: url("postgres", "postgres"),
      migrator: url("ocw_migrator", PW.migrator),
      app: url("ocw_app", PW.app),
      auth: url("ocw_auth", PW.auth),
    };
    await bootstrapRoles(urls.superuser, PW);
    // Plain PG18 dumps carry psql meta-commands (\restrict): psql inside the container, never node-pg.
    await pgc.copyContentToContainer([{ content: DUMP, target: "/tmp/baseline.sql" }]);
    const restore = await pgc.exec(
      [
        "psql",
        "-v",
        "ON_ERROR_STOP=1",
        "--single-transaction",
        "-q",
        "-U",
        "ocw_migrator",
        "-d",
        "ocw",
        "-f",
        "/tmp/baseline.sql",
      ],
      { env: { PGPASSWORD: PW.migrator } },
    );
    expect(restore.exitCode, restore.stderr).toBe(0);
    expect(restore.stderr).not.toMatch(/collation version mismatch/i);
    // Phase 07.2 (D-02): the N-1 dump has no notes; two notes of Max with the helper bot, written at N-1.
    const seed = new pg.Client({ connectionString: urls.migrator });
    await seed.connect();
    try {
      await seed.query(
        "insert into app.agent_memories (organization_id, agent_id, user_id, text, created_at) values ($1, $2, $3, 'Prefers short answers', '2026-10-06 10:00:00+00'), ($1, $2, $3, 'Owns the billing\nrunbook', '2026-10-06 10:05:00+00')",
        [ORG_A, HELPER_BOT, MAX_MEMBER],
      );
      // Phase 07.4 (D-01): the N-1 dump has no MCP servers; an HTTP one and a stdio-sandbox one registered at N-1.
      await seed.query(
        "insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, sandbox_server, status) values ($1, $3, 'Docs', 'm0a0a0a01', 'streamable-http', 'https://mcp.example.test', null, 'ready'), ($2, $3, 'Files', 'm0a0a0a02', 'sandboxed-stdio', null, 'filesystem', 'ready')",
        [MCP_HTTP, MCP_STDIO, ORG_A],
      );
      // Phase 07.4 (WINDOWS #177): Bots turned off at N-1 with the old 5 patterns, for org A's everyone and for Max
      // in person (a duplicate row too, as a hand-written rule could be); org B holds only 3 of them (a custom set).
      for (const permission of [...OLD_BOTS_PATTERNS, "bot.read"])
        await seed.query(
          "insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect) values ($1, null, 'everyone', null, $2, 'deny'), ($1, null, 'user', $3, $2, 'deny')",
          [ORG_A, permission, MAX_MEMBER],
        );
      for (const permission of OLD_BOTS_PATTERNS.slice(0, 3))
        await seed.query(
          "insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect) values ($1, null, 'everyone', null, $2, 'deny')",
          [ORG_B, permission],
        );
      // Phase 07.5 (D-03, D-04): the N-1 dump has no Work Zone or tool-call ledger rows; a session with one prompt and
      // one ledger row written at N-1, which must come out with no proposer and no approval.
      await seed.query(
        "insert into app.devices (id, organization_id, owner_user_id, name, platform, token_hash) values ($1, $2, $3, 'laptop', 'darwin', 'upgrade-device-token-hash')",
        [N1_DEVICE, ORG_A, ADA_ADMIN],
      );
      await seed.query(
        "insert into app.projects (id, organization_id, device_id, local_id, name) values ($1, $2, $3, 'p1', 'repo')",
        [N1_PROJECT, ORG_A, N1_DEVICE],
      );
      await seed.query(
        "insert into app.work_sessions (id, organization_id, conversation_id, project_id, device_id, title, created_by) values ($1, $2, $3, $4, $5, 'Fix the build', $6)",
        [N1_SESSION, ORG_A, N1_SESSION_CONV, N1_PROJECT, N1_DEVICE, ADA_ADMIN],
      );
      await seed.query(
        "insert into app.work_prompts (id, organization_id, work_session_id, author_user_id, body, position) values ($1, $2, $3, $4, 'Fix the build', 1)",
        [N1_PROMPT, ORG_A, N1_SESSION, ADA_ADMIN],
      );
      await seed.query(
        "insert into app.agent_tool_calls (id, organization_id, event_id, agent_id, user_id, tool, source_kind, target, decision, status) values ($1, $2, $3, $4, $5, 'web_search', 'builtin', 'example.test', 'allowed', 'ok')",
        [N1_TOOL_CALL, ORG_A, "aaaaaaaa-0000-4000-8000-000000000903", HELPER_BOT, MAX_MEMBER],
      );
      // Phase 07.8 (P-06, P-11): the N-1 dump has no bot turns; one delivered at N-1 with two tool calls.
      await seed.query(
        "insert into app.agent_turns (event_id, organization_id, agent_id, user_id, conversation_id, conversation_kind, message_id, tools, tool_calls, tainted) values ($1, $2, $3, $4, $5, 'channel', $6, '{web_search}', 2, true)",
        [N1_TURN, ORG_A, HELPER_BOT, MAX_MEMBER, N1_SESSION_CONV, "aaaaaaaa-0000-4000-8000-000000000909"],
      );
      // Phase 07.16 (D-15, D-16): the N-1 dump has no Work Zone policy row; org A's policy saved at N-1 (Full access on).
      await seed.query(
        "insert into app.work_zone_policies (organization_id, allow_full_access, updated_by) values ($1, true, $2)",
        [ORG_A, ADA_ADMIN],
      );
      // Phase 07.17 (D-11, D-14): the N-1 dump has no units, bot policy or notifications. Org A gets a department and a
      // team named like its live bot's username, org B a team; org A's bot policy saved at N-1 (no automation caps
      // existed yet: 07.6 added them with 15 / 96) and one mention notification of Max.
      await seed.query(
        "insert into app.org_units (id, organization_id, parent_id, kind, name, path, created_at) values ($1, $3, null, 'department', 'Logística Norte', ARRAY[$1]::uuid[], '2026-10-06 11:00:00+00'), ($2, $3, $1, 'team', 'Helper Bot', ARRAY[$1, $2]::uuid[], '2026-10-06 11:05:00+00')",
        [N1_DEPARTMENT, N1_TEAM, ORG_A],
      );
      await seed.query(
        "insert into app.org_units (id, organization_id, kind, name, path) values ($1, $2, 'team', 'Ops', ARRAY[$1]::uuid[])",
        [N1_B_TEAM, ORG_B],
      );
      // Phase 07.22 (07.22-01b): Work Zone turned off at N-1 with the old 4 patterns, at three scopes, each its own
      // subject so the resolver can tell them apart: org A's team for everyone (a duplicate row too) with Max as a
      // direct member, Ada in person across org A, and org B for everyone. Org B's team holds only 3 (a custom set).
      await seed.query(
        "insert into app.unit_memberships (organization_id, unit_id, user_id, role) values ($1, $2, $3, 'member')",
        [ORG_A, N1_TEAM, MAX_MEMBER],
      );
      for (const permission of [...OLD_WORK_ZONE_PATTERNS, "device.use"])
        await seed.query(
          "insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect) values ($1, $2, 'everyone', null, $3, 'deny')",
          [ORG_A, N1_TEAM, permission],
        );
      for (const permission of OLD_WORK_ZONE_PATTERNS)
        await seed.query(
          "insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect) values ($1, null, 'user', $2, $3, 'deny'), ($4, null, 'everyone', null, $3, 'deny')",
          [ORG_A, ADA_ADMIN, permission, ORG_B],
        );
      for (const permission of OLD_WORK_ZONE_PATTERNS.slice(0, 3))
        await seed.query(
          "insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect) values ($1, $2, 'everyone', null, $3, 'deny')",
          [ORG_B, N1_B_TEAM, permission],
        );
      await seed.query(
        "insert into app.bot_policies (organization_id, updated_by, search_provider) values ($1, $2, 'searxng')",
        [ORG_A, ADA_ADMIN],
      );
      await seed.query(
        "insert into app.notifications (id, organization_id, user_id, kind, conversation_id, message_id, actor_kind, actor_id) select $1, organization_id, $3, 'mention', conversation_id, id, 'user', $4 from app.messages where organization_id = $2 order by id limit 1",
        [N1_NOTIFICATION, ORG_A, MAX_MEMBER, ADA_ADMIN],
      );
      // Phase 07.9 (D-13): the session's DTO stored on the org stream and on its own stream, and a units event.
      await seed.query(
        "insert into app.streams (id, organization_id, last_seq) values ($1, $3, 2), ($2, $3, 1)",
        [N1_ORG_STREAM, N1_WS_STREAM, ORG_A],
      );
      await seed.query(
        "insert into app.stream_events (stream_id, seq, organization_id, type, payload, actor_user_id) values ($1, 1, $3, 'work_session.updated', $4, $5), ($1, 2, $3, 'units.updated', $6, $5), ($2, 1, $3, 'work_session.updated', $4, $5)",
        [
          N1_ORG_STREAM,
          N1_WS_STREAM,
          ORG_A,
          JSON.stringify(N1_SESSION_DTO),
          ADA_ADMIN,
          JSON.stringify(N1_UNITS_EVENT),
        ],
      );
      // Phase 07.23 (D-02): Max's personal agent with its DM (members and two messages, the newer one the agent's), and
      // Ada's DM with the team bot, in the N-1 column lists.
      await seed.query(
        "insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id, status, created_by, scope, owner_user_id) values ($1, $2, 'Atlas', 'atlas-max', 'Answer briefly.', 'openai', 'gpt-upgrade-test', 'ready', $3, 'personal', $3)",
        [N1_PERSONAL_BOT, ORG_A, MAX_MEMBER],
      );
      await seed.query(
        "insert into app.conversations (id, organization_id, kind, visibility, created_by, created_at, dm_key) values ($1, $3, 'dm', 'private', $4, '2026-10-06 09:39:00+00', $5), ($2, $3, 'dm', 'private', $6, '2026-10-06 09:39:30+00', $7)",
        [
          N1_PERSONAL_DM,
          N1_TEAM_DM,
          ORG_A,
          MAX_MEMBER,
          `agent:${N1_PERSONAL_BOT}|user:${MAX_MEMBER}`,
          ADA_ADMIN,
          `agent:${HELPER_BOT}|user:${ADA_ADMIN}`,
        ],
      );
      await seed.query(
        "insert into app.conversation_members (conversation_id, organization_id, member_kind, member_id) values ($1, $3, 'user', $4), ($1, $3, 'agent', $5), ($2, $3, 'user', $6), ($2, $3, 'agent', $7)",
        [N1_PERSONAL_DM, N1_TEAM_DM, ORG_A, MAX_MEMBER, N1_PERSONAL_BOT, ADA_ADMIN, HELPER_BOT],
      );
      await seed.query(
        "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body, status, created_at) values ($1, $3, $4, 1, 'user', $5, 'Plan my week', 'sent', '2026-10-06 09:40:00+00'), ($2, $3, $4, 2, 'agent', $6, 'Here is a plan', 'completed', $7)",
        [N1_DM_FIRST, N1_DM_SECOND, ORG_A, N1_PERSONAL_DM, MAX_MEMBER, N1_PERSONAL_BOT, N1_DM_SECOND_AT],
      );
    } finally {
      await seed.end();
    }
    before = await counts();
  });

  afterAll(async () => {
    await Promise.allSettled([pgc?.stop(), redis?.stop()]);
  });

  it("restores the dump with every seeded row (row counts equal the dump's, plus the N-1 seed's own rows)", () => {
    for (const t of SEEDED)
      expect(before.get(t), t).toBe((COPIES.get(t)?.rows.length ?? 0) + (N1_ADDED[t] ?? 0));
  });

  it("is behind by exactly HEAD_ONLY's migrations before the upgrade", async () => {
    const res = await checkSchema(urls.migrator);
    expect(res).toEqual({ status: "behind", pending: HEAD_ONLY, unknown: [], modified: [] });
    // N-1 had no read grant for ocw_app: an N-1 database is "never migrated" to the guard until `migrate` runs.
    expect((await checkSchema(urls.app)).status).toBe("missing");
    // Phase 07.6: N-1 has no job runtime.
    expect(await pgbossQueues()).toBeNull();
  });

  describe("after HEAD's migrations", () => {
    beforeAll(async () => {
      await runMigrations({
        superuserUrl: urls.superuser,
        migratorUrl: urls.migrator,
        passwords: PW,
        log: () => {},
      });
    });

    it("the HEAD baseline upgrades on the new image with no collation version mismatch", async () => {
      const client = new pg.Client({ connectionString: urls.migrator });
      await client.connect();
      try {
        const result = await client.query(`
          select datcollversion = pg_database_collation_actual_version(oid) as matches,
                 (select extversion from pg_extension where extname = 'vector') as vector
            from pg_database where datname = current_database()`);
        expect(result.rows).toEqual([{ matches: true, vector: "0.8.7" }]);
        expect(
          (
            await client.query(`
          select collname from pg_collation where collversion is not null
            and collversion is distinct from pg_collation_actual_version(oid)`)
          ).rows,
        ).toEqual([]);
      } finally {
        await client.end();
      }
    });

    it("the seed sets first_engine searxng exactly where the bot policy chose searxng", async () => {
      expect(
        localMigrations()
          .slice(-2)
          .map((m) => m.name),
      ).toEqual([SKILLS, SEARCH]);
      const client = new pg.Client({ connectionString: urls.migrator });
      await client.connect();
      try {
        const settings = () =>
          client.query("select organization_id, first_engine, version from app.web_research_settings");
        const expected = [{ organization_id: ORG_A, first_engine: "searxng", version: 1 }];
        expect((await settings()).rows).toEqual(expected);
        expect(
          (
            await client.query(
              "select web_searches, web_pages, search_calls from app.agent_turns where event_id=$1",
              [N1_TURN],
            )
          ).rows,
        ).toEqual([{ web_searches: 0, web_pages: 0, search_calls: 0 }]);
        expect(
          (await client.query("select id from app.ai_generations where read_sources is not null")).rowCount,
        ).toBe(0);
        const tables = [
          "web_page_cache",
          "web_sources",
          "web_provider_stats",
          "web_research_settings",
          "web_eval_runs",
          "search_documents",
          "search_chunks",
          "research_runs",
          "research_subquestions",
          "research_notes",
        ];
        const forced = () =>
          client.query(
            "select relname from pg_class where relnamespace = 'app'::regnamespace and relname = any($1) and relrowsecurity and relforcerowsecurity",
            [tables],
          );
        expect((await forced()).rowCount).toBe(tables.length);
        await client.query(readFileSync(POST_MIGRATE, "utf8"));
        expect((await settings()).rows).toEqual(expected);
        expect((await forced()).rowCount).toBe(tables.length);
      } finally {
        await client.end();
      }
      expect(await pgbossQueues()).toEqual(
        expect.arrayContaining([
          "search.embed",
          "search.document",
          "search.backfill",
          "search.sweep",
          "web.eval",
          "web.cache_purge",
        ]),
      );
    });

    it("is ok for the API's own role", async () => {
      expect(await checkSchema(urls.app)).toEqual({ status: "ok", pending: [], unknown: [], modified: [] });
    });

    it("installs pg-boss as the migrator, with every catalog queue, and lets ocw_app use it (Phase 07.6, D-07)", async () => {
      expect(await pgbossQueues()).toEqual([...JOB_QUEUE_NAMES].sort());
      // Phase 07.7 (D-11, ADR-0027): the hop timeouts' global tick queue is created on an upgraded database.
      expect(await pgbossQueues()).toContain("consult.tick");
      const c = new pg.Client({ connectionString: urls.app });
      await c.connect();
      try {
        const { rows } = await c.query(
          "select has_schema_privilege('pgboss', 'USAGE') as usage, has_schema_privilege('pgboss', 'CREATE') as create",
        );
        expect(rows[0]).toEqual({ usage: true, create: false });
      } finally {
        await c.end();
      }
    });

    it("keeps every seeded row", async () => {
      expect(await counts()).toEqual(before);
    });

    it("turns every restored conversation into a text conversation (Phase 07.1 D-01)", async () => {
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const { rows } = await c.query(
          "select layout, count(*)::int as n from app.conversations group by layout order by layout",
        );
        expect(rows).toEqual([{ layout: "text", n: before.get("app.conversations") }]);
      } finally {
        await c.end();
      }
    });

    it("moves legacy bot notes into the member's personal MEMORY.md, owner-only, notes kept (Phase 07.2 D-02)", async () => {
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const { rows } = await c.query(
          `select s.origin, s.personal_owner_user_id as owner, f.path, f.content, f.version
             from app.memory_scopes s join app.memory_files f on f.scope_id = s.id
            where s.kind = 'personal' and s.agent_id = $1 and s.owner_user_id = $2`,
          [HELPER_BOT, MAX_MEMBER],
        );
        expect(rows).toEqual([
          {
            origin: "legacy_notes",
            owner: MAX_MEMBER,
            path: "MEMORY.md",
            content: "# Memory\n\n- Prefers short answers\n- Owns the billing runbook\n",
            version: 1,
          },
        ]);
        const notes = await c.query("select count(*)::int as n from app.agent_memories where agent_id = $1", [
          HELPER_BOT,
        ]);
        expect(notes.rows[0].n).toBe(2);
      } finally {
        await c.end();
      }
      // As the API's role: Max reads his file, Ada (an admin of the same organization) does not.
      const db = createTenantDb(urls.app, { max: 1 });
      try {
        const read = (userId: string) =>
          db.withTenant({ organizationId: ORG_A, userId }, async (tx) => {
            const r = await tx.execute("select count(*)::int as n from app.memory_files");
            return (r.rows[0] as { n: number }).n;
          });
        expect(await read(MAX_MEMBER)).toBe(1);
        expect(await read(ADA_ADMIN)).toBe(0);
      } finally {
        await db.close();
      }
    });

    it("keeps every existing MCP server on the organization's credential, with no member state (Phase 07.4 D-01)", async () => {
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const { rows } = await c.query(
          "select id, transport, auth_mode, oauth_status, member_header_name, oauth_use_cimd, auth_failure from app.mcp_servers order by id",
        );
        expect(rows).toEqual([
          {
            id: MCP_HTTP,
            transport: "streamable-http",
            auth_mode: "org_secret",
            oauth_status: null,
            member_header_name: null,
            // 07.4-10 (WINDOWS #179): existing servers keep the default (CIMD when it applies).
            oauth_use_cimd: true,
            // 07.14 D-15: no organization sign-in has ever failed on an existing server.
            auth_failure: null,
          },
          {
            id: MCP_STDIO,
            transport: "sandboxed-stdio",
            auth_mode: "org_secret",
            oauth_status: null,
            member_header_name: null,
            // 07.4-10 (WINDOWS #179): existing servers keep the default (CIMD when it applies).
            oauth_use_cimd: true,
            auth_failure: null,
          },
        ]);
        const empty = await c.query(
          `select (select count(*)::int from app.connector_connections) + (select count(*)::int from app.vault_items)
                + (select count(*)::int from app.agent_templates) + (select count(*)::int from app.member_account_shares) as n,
                  (select count(*)::int from app.agents where template_id is not null) as linked,
                  (select count(*)::int from app.connector_org_connections) as org_connections`,
        );
        // 07.14 D-12: the upgrade connects no organization account; every server keeps what it had.
        expect(empty.rows).toEqual([{ n: 0, linked: 0, org_connections: 0 }]);
      } finally {
        await c.end();
      }
    });

    it("completes the old Bots-off rule sets, so Bots reads off and denies connections, keys, automations and consults; a custom set is untouched (WINDOWS #177, 07.6-01, 07.7-02)", async () => {
      const db = createTenantDb(urls.app, { max: 1 });
      try {
        const view = (organizationId: string, userId: string) =>
          db.withTenant({ organizationId }, async (tx) => {
            const rules = await loadRules(tx);
            const facts = await loadPrincipalFacts(tx, { kind: "user", userId });
            const allowed = (
              p: "connector.connect" | "vault.use" | "bot.read" | "automation.create" | "automation.webhook",
            ) => decide(facts, orgResource(), rules, p).allowed;
            return {
              everyone: moduleStateOf(rules, "bots", null, { kind: "everyone" }),
              person: moduleStateOf(rules, "bots", null, { kind: "user", userId }),
              connect: allowed("connector.connect"),
              vault: allowed("vault.use"),
              botRead: allowed("bot.read"),
              automation: allowed("automation.create"),
              webhook: allowed("automation.webhook"),
              rows: rules.length,
            };
          });
        expect(await view(ORG_A, MAX_MEMBER)).toEqual({
          everyone: "off",
          person: "off",
          connect: false,
          vault: false,
          botRead: false,
          automation: false,
          webhook: false,
          // 5 + 1 duplicate per subject at N-1, plus the 2 added by 07.4-14, the 2 added by 07.6-01 and the
          // `agent.message` row added by 07.7-02 for each subject (22); plus the Work Zone-off rows of the team (4 + 1
          // duplicate) and of Ada (4) seeded at N-1, and the `work_project.create` row 07.22-01b adds to each (11).
          rows: 33,
        });
        expect(await view(ORG_B, BEA_ADMIN)).toEqual({
          everyone: "custom",
          person: "on",
          connect: true,
          vault: true,
          botRead: false,
          // Bea is an admin: the custom set leaves her automation grains as they were.
          automation: true,
          webhook: true,
          // The 3 Bots rows, plus org B's Work Zone-off set (4 + the `work_project.create` row 07.22-01b adds) and its
          // team's custom Work Zone set (3).
          rows: 11,
        });
        // Idempotent: running the backfill again adds nothing.
        const c = new pg.Client({ connectionString: urls.migrator });
        await c.connect();
        try {
          const n = async () =>
            (await c.query("select count(*)::int as n from app.permission_rules")).rows[0].n as number;
          const before = await n();
          await c.query(readFileSync(BACKFILL_DIR, "utf8"));
          await c.query(readFileSync(AUTOMATION_BACKFILL_DIR, "utf8"));
          await c.query(readFileSync(AGENT_MESSAGE_BACKFILL_DIR, "utf8"));
          expect(await n()).toBe(before);
          // 07.7-02 (ADR-0027): `agent.message` is denied for org A's everyone and for Max in person, by an authorless
          // deny row without tool or folder; Bea's custom set gets none. The backfill never writes an allow row. (The
          // resolver view above reads `off` for the 10-pattern Bots catalog once 07.7-01's grain is merged.)
          const consults = await c.query(
            "select organization_id, scope_unit_id, subject_kind, subject_id, effect, tool, path_prefix, created_by from app.permission_rules where permission = 'agent.message' order by subject_kind",
          );
          expect(consults.rows).toEqual([
            {
              organization_id: ORG_A,
              scope_unit_id: null,
              subject_kind: "everyone",
              subject_id: null,
              effect: "deny",
              tool: null,
              path_prefix: null,
              created_by: null,
            },
            {
              organization_id: ORG_A,
              scope_unit_id: null,
              subject_kind: "user",
              subject_id: MAX_MEMBER,
              effect: "deny",
              tool: null,
              path_prefix: null,
              created_by: null,
            },
          ]);
          const automations = await c.query(
            "select organization_id, subject_kind, permission, created_by from app.permission_rules where permission like 'automation.%' order by subject_kind, permission",
          );
          expect(automations.rows).toEqual([
            {
              organization_id: ORG_A,
              subject_kind: "everyone",
              permission: "automation.create",
              created_by: null,
            },
            {
              organization_id: ORG_A,
              subject_kind: "everyone",
              permission: "automation.webhook",
              created_by: null,
            },
            {
              organization_id: ORG_A,
              subject_kind: "user",
              permission: "automation.create",
              created_by: null,
            },
            {
              organization_id: ORG_A,
              subject_kind: "user",
              permission: "automation.webhook",
              created_by: null,
            },
          ]);
          const added = await c.query(
            "select subject_kind, permission, created_by from app.permission_rules where permission in ('connector.connect', 'vault.use') order by subject_kind, permission",
          );
          expect(added.rows).toEqual([
            { subject_kind: "everyone", permission: "connector.connect", created_by: null },
            { subject_kind: "everyone", permission: "vault.use", created_by: null },
            { subject_kind: "user", permission: "connector.connect", created_by: null },
            { subject_kind: "user", permission: "vault.use", created_by: null },
          ]);
        } finally {
          await c.end();
        }
      } finally {
        await db.close();
      }
    });

    it("keeps every bot turn outside any chain and adds no chain or hop (Phase 07.7, D-04, D-14)", async () => {
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const turns = await c.query(
          "select event_id, chain_id, chain_depth, answering_hop_id, returning_hop_id, reply_message_id from app.agent_turns order by event_id",
        );
        expect(turns.rows).toEqual([
          {
            event_id: N1_TURN,
            chain_id: null,
            chain_depth: 0,
            answering_hop_id: null,
            returning_hop_id: null,
            reply_message_id: null,
          },
        ]);
        const empty = await c.query(
          "select (select count(*)::int from app.agent_chains) as chains, (select count(*)::int from app.agent_chain_hops) as hops",
        );
        expect(empty.rows).toEqual([{ chains: 0, hops: 0 }]);
      } finally {
        await c.end();
      }
    });

    it("keeps Work Zone prompts and tool-call ledger rows, with no proposer and no approval, and no approval data (Phase 07.5)", async () => {
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const prompts = await c.query(
          "select id, body, author_user_id, proposed_by_agent_id from app.work_prompts order by id",
        );
        expect(prompts.rows).toEqual([
          { id: N1_PROMPT, body: "Fix the build", author_user_id: ADA_ADMIN, proposed_by_agent_id: null },
        ]);
        const calls = await c.query(
          "select id, tool, decision, approval_id from app.agent_tool_calls order by id",
        );
        expect(calls.rows).toEqual([
          { id: N1_TOOL_CALL, tool: "web_search", decision: "allowed", approval_id: null },
        ]);
        const empty = await c.query(
          `select (select count(*)::int from app.tool_approval_policies) as policies,
                  (select count(*)::int from app.tool_call_approvals) as approvals,
                  (select count(*)::int from app.work_zone_proposals) as proposals`,
        );
        expect(empty.rows).toEqual([{ policies: 0, approvals: 0, proposals: 0 }]);
      } finally {
        await c.end();
      }
    });

    it("keeps bot turns with no sandbox calls and no member data, adds no sandbox or browser data, and every secret passes the kind check (Phase 07.8)", async () => {
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const turns = await c.query(
          "select event_id, tool_calls, tainted, sandbox_calls, member_data from app.agent_turns order by event_id",
        );
        expect(turns.rows).toEqual([
          { event_id: N1_TURN, tool_calls: 2, tainted: true, sandbox_calls: 0, member_data: false },
        ]);
        // No deny rule seeded and no backfill (D-12): every new table starts empty.
        const empty = await c.query(
          `select (select count(*)::int from app.sandbox_policies) as policies,
                  (select count(*)::int from app.bot_sandboxes) as sandboxes,
                  (select count(*)::int from app.sandbox_usage_daily) as usage,
                  (select count(*)::int from app.sandbox_event_cursor) as cursors,
                  (select count(*)::int from app.browser_contexts) as contexts,
                  (select count(*)::int from app.browser_sessions) as sessions,
                  (select count(*)::int from app.browser_signin_requests) as signins,
                  (select count(*)::int from app.bot_turn_activity) as activity,
                  (select count(*)::int from app.sandbox_packages) as packages,
                  (select count(*)::int from app.sandbox_package_installs) as installs,
                  (select count(*)::int from app.permission_rules where permission like 'sandbox.%' or permission like 'browser.%') as rules`,
        );
        expect(empty.rows).toEqual([
          {
            policies: 0,
            sandboxes: 0,
            usage: 0,
            cursors: 0,
            contexts: 0,
            sessions: 0,
            signins: 0,
            activity: 0,
            packages: 0,
            installs: 0,
            rules: 0,
          },
        ]);
        // The new kind check was validated against the restored secrets (it would have failed the migration otherwise).
        const kinds = await c.query(
          "select c.convalidated from pg_constraint c where c.conrelid = 'app.secrets'::regclass and c.conname = 'secrets_kind_check'",
        );
        expect(kinds.rows).toEqual([{ convalidated: true }]);
        expect(
          (await c.query("select count(*)::int as n from app.secrets where id = $1", [SECRET_ID])).rows,
        ).toEqual([{ n: 1 }]);
      } finally {
        await c.end();
      }
    });

    it("starts every bot turn with an empty attachment budget and keeps its other counters (Phase 07.15, D-11, D-17)", async () => {
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const turns = await c.query(
          "select event_id, tool_calls, sandbox_calls, tainted, attachment_reads, attachment_chars from app.agent_turns order by event_id",
        );
        expect(turns.rows).toEqual([
          {
            event_id: N1_TURN,
            tool_calls: 2,
            sandbox_calls: 0,
            tainted: true,
            attachment_reads: 0,
            attachment_chars: 0,
          },
        ]);
      } finally {
        await c.end();
      }
    });

    it("starts every existing device, session, prompt, policy and turn with no bot facts, and adds no bot Work Zone rows (Phase 07.16, D-16)", async () => {
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const devices = await c.query(
          "select id, name, full_access_opt_in, host_kind, isolated_server from app.devices order by id",
        );
        expect(devices.rows).toEqual([
          {
            id: N1_DEVICE,
            name: "laptop",
            full_access_opt_in: false,
            host_kind: null,
            isolated_server: false,
          },
        ]);
        const sessions = await c.query(
          "select id, title, created_by, started_by_agent_id, tainted_at from app.work_sessions order by id",
        );
        expect(sessions.rows).toEqual([
          {
            id: N1_SESSION,
            title: "Fix the build",
            created_by: ADA_ADMIN,
            started_by_agent_id: null,
            tainted_at: null,
          },
        ]);
        const prompts = await c.query(
          "select id, body, author_user_id, author_agent_id, tainted from app.work_prompts order by id",
        );
        expect(prompts.rows).toEqual([
          {
            id: N1_PROMPT,
            body: "Fix the build",
            author_user_id: ADA_ADMIN,
            author_agent_id: null,
            tainted: false,
          },
        ]);
        const policies = await c.query(
          "select organization_id, allow_full_access, bot_sessions_max from app.work_zone_policies order by organization_id",
        );
        expect(policies.rows).toEqual([
          { organization_id: ORG_A, allow_full_access: true, bot_sessions_max: 10 },
        ]);
        const turns = await c.query(
          "select event_id, tool_calls, tainted, session_output_read from app.agent_turns order by event_id",
        );
        expect(turns.rows).toEqual([
          { event_id: N1_TURN, tool_calls: 2, tainted: true, session_output_read: false },
        ]);
        // `work_zone_proposals` is newer than N-1 (none can exist there): its new column is NOT NULL DEFAULT false, so a
        // proposal stored by N-1 code against this schema reads untainted too.
        const proposalCol = await c.query(
          "select is_nullable, column_default from information_schema.columns where table_schema = 'app' and table_name = 'work_zone_proposals' and column_name = 'tainted'",
        );
        expect(proposalCol.rows).toEqual([{ is_nullable: "NO", column_default: "false" }]);
        const empty = await c.query(
          `select (select count(*)::int from app.bot_work_zone_profiles) as profiles,
                  (select count(*)::int from app.bot_work_zone_profile_projects) as projects,
                  (select count(*)::int from app.device_bot_consents) as consents,
                  (select count(*)::int from app.bot_work_sessions) as bot_sessions`,
        );
        expect(empty.rows).toEqual([{ profiles: 0, projects: 0, consents: 0, bot_sessions: 0 }]);
      } finally {
        await c.end();
      }
      expect(await pgbossQueues()).toContain("work_session.bot_sync");
    });

    it("starts every automation with fan-out off, gives every unit a handle, moves default caps to 5 / 288 and opens nothing (Phase 07.17, D-11, D-14)", async () => {
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const units = await c.query("select id, handle from app.org_units order by id");
        expect(units.rows).toEqual([
          { id: N1_DEPARTMENT, handle: "logistica-norte" },
          // The dump's live team bot is `helper-bot`: a unit never takes a bot's username.
          { id: N1_TEAM, handle: "helper-bot-2" },
          { id: N1_B_TEAM, handle: "ops" },
        ]);
        const policies = await c.query(
          "select organization_id, min_schedule_minutes, max_runs_per_day_cap from app.bot_policies order by organization_id",
        );
        expect(policies.rows).toEqual([
          { organization_id: ORG_A, min_schedule_minutes: 5, max_runs_per_day_cap: 288 },
        ]);
        const notifications = await c.query("select id, kind, unit_id from app.notifications order by id");
        expect(notifications.rows).toEqual([{ id: N1_NOTIFICATION, kind: "mention", unit_id: null }]);
        // `automations` is newer than N-1 (none can exist there): its new columns are defaulted, so an automation stored
        // by N-1 code against this schema reads fan-out off, 10 / 100, no escalation and no run log.
        const cols = await c.query(
          "select column_name, is_nullable, column_default from information_schema.columns where table_schema = 'app' and table_name = 'automations' and column_name in ('fan_out_enabled','fan_out_per_run','fan_out_per_day','escalation_targets','run_log_message_id') order by column_name",
        );
        expect(cols.rows).toEqual([
          { column_name: "escalation_targets", is_nullable: "NO", column_default: "'[]'::jsonb" },
          { column_name: "fan_out_enabled", is_nullable: "NO", column_default: "false" },
          { column_name: "fan_out_per_day", is_nullable: "NO", column_default: "100" },
          { column_name: "fan_out_per_run", is_nullable: "NO", column_default: "10" },
          { column_name: "run_log_message_id", is_nullable: "YES", column_default: null },
        ]);
        const empty = await c.query(
          "select (select count(*)::int from app.automations where fan_out_enabled) as fan_out, (select count(*)::int from app.automation_conversations) as opened",
        );
        expect(empty.rows).toEqual([{ fan_out: 0, opened: 0 }]);
      } finally {
        await c.end();
      }
      expect(await pgbossQueues()).toContain("automation.item");
    });

    it("starts every policy at a 25 MiB bot file limit, every profile at the organization's and an empty file ledger (Phase 07.17.1.1, D-05, D-07)", async () => {
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const policies = await c.query(
          "select organization_id, bot_file_max_bytes::text as bot_file_max_bytes from app.work_zone_policies order by organization_id",
        );
        expect(policies.rows).toEqual([{ organization_id: ORG_A, bot_file_max_bytes: "26214400" }]);
        // `bot_work_zone_profiles` is newer than N-1 (none can exist there): its new column is nullable with no default,
        // so a profile stored by N-1 code against this schema reads the organization's limit.
        const cols = await c.query(
          "select table_name, is_nullable, column_default from information_schema.columns where table_schema = 'app' and ((table_name = 'bot_work_zone_profiles' and column_name = 'file_max_bytes') or (table_name = 'work_zone_policies' and column_name = 'bot_file_max_bytes')) order by table_name",
        );
        expect(cols.rows).toEqual([
          { table_name: "bot_work_zone_profiles", is_nullable: "YES", column_default: null },
          { table_name: "work_zone_policies", is_nullable: "NO", column_default: "26214400" },
        ]);
        const empty = await c.query(
          "select (select count(*)::int from app.bot_work_zone_profiles where file_max_bytes is not null) as profile_limits, (select count(*)::int from app.bot_work_session_files) as transfers",
        );
        expect(empty.rows).toEqual([{ profile_limits: 0, transfers: 0 }]);
      } finally {
        await c.end();
      }
    });

    it("starts every policy at 40 turns, 8 hours and 10 running tasks, links no turn or session to a task, opens no task and accepts a task card (Phase 07.17.1.1.2, D-01, D-04, D-05)", async () => {
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const policies = await c.query(
          "select organization_id, task_max_turns, task_max_hours, max_running_tasks from app.bot_policies order by organization_id",
        );
        expect(policies.rows).toEqual([
          { organization_id: ORG_A, task_max_turns: 40, task_max_hours: 8, max_running_tasks: 10 },
        ]);
        const cols = await c.query(
          "select table_name, is_nullable, column_default from information_schema.columns where table_schema = 'app' and column_name = 'task_id' and table_name in ('agent_turns','bot_work_sessions') order by table_name",
        );
        expect(cols.rows).toEqual([
          { table_name: "agent_turns", is_nullable: "YES", column_default: null },
          { table_name: "bot_work_sessions", is_nullable: "YES", column_default: null },
        ]);
        const empty = await c.query(
          "select (select count(*)::int from app.bot_tasks) as tasks, (select count(*)::int from app.bot_task_processes) as processes, (select count(*)::int from app.agent_turns where task_id is not null) as turns, (select count(*)::int from app.bot_work_sessions where task_id is not null) as sessions",
        );
        expect(empty.rows).toEqual([{ tasks: 0, processes: 0, turns: 0, sessions: 0 }]);
        // The widened kind check takes a platform-owned task card on an existing message (rolled back: the row counts
        // the other cases read stay the dump's).
        const msg = await c.query(
          "select m.id, m.conversation_id from app.messages m where m.organization_id = $1 and not exists (select 1 from app.message_cards k where k.message_id = m.id) order by m.id limit 1",
          [ORG_A],
        );
        expect(msg.rows).toHaveLength(1);
        await c.query("begin");
        try {
          const card = await c.query(
            "insert into app.message_cards (message_id, organization_id, conversation_id, agent_id, kind, title, status, platform_owned) values ($1, $2, $3, $4, 'task', 'Read the knowledge pack', 'running', true)",
            [msg.rows[0].id, ORG_A, msg.rows[0].conversation_id, HELPER_BOT],
          );
          expect(card.rowCount).toBe(1);
        } finally {
          await c.query("rollback");
        }
      } finally {
        await c.end();
      }
      const queues = await pgbossQueues();
      expect(queues).toContain("bot_task.continue");
      expect(queues).toContain("bot_task.tick");
    });

    it("applies the HR migration, opens every HR table empty under its policies, keeps the settings and accepts an hr card (Phase 07.19, D-24, D-26, D-28)", async () => {
      // 07.20's hr_time follows it (next case).
      expect(HEAD_ONLY.indexOf("20261208001641_hr_time")).toBe(
        HEAD_ONLY.indexOf("20261207174939_hr_core") + 1,
      );
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const tables = await c.query(
          `select c.relname as tbl, c.relforcerowsecurity as force,
                  (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies
             from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'app' and c.relkind = 'r' and c.relname like 'hr\\_%' order by 1`,
        );
        // Fifteen from 07.19, seven from 07.20, four from 07.21.
        expect(tables.rows).toHaveLength(26);
        for (const t of tables.rows) {
          expect(t.force, t.tbl).toBe(true);
          expect(t.policies, t.tbl).toBeGreaterThan(1);
          const n = await c.query(`select count(*)::int as n from app.${t.tbl}`);
          expect(n.rows[0].n, t.tbl).toBe(0);
        }
        // No organization is due for HR until someone sets it up.
        const due = await c.query("select * from app.due_hr_orgs(10, now())");
        expect(due.rows).toEqual([]);
        // The earlier rows the migration touches keep their values: the restored agents and messages are counted by
        // "keeps every seeded row"; the widened kind check takes a platform-owned hr card on an existing message
        // (rolled back: the row counts the other cases read stay the dump's).
        const msg = await c.query(
          "select m.id, m.conversation_id from app.messages m where m.organization_id = $1 and not exists (select 1 from app.message_cards k where k.message_id = m.id) order by m.id limit 1",
          [ORG_A],
        );
        expect(msg.rows).toHaveLength(1);
        await c.query("begin");
        try {
          const card = await c.query(
            "insert into app.message_cards (message_id, organization_id, conversation_id, agent_id, kind, title, status, platform_owned) values ($1, $2, $3, $4, 'hr', 'Route R1 payouts', 'pending', true)",
            [msg.rows[0].id, ORG_A, msg.rows[0].conversation_id, HELPER_BOT],
          );
          expect(card.rowCount).toBe(1);
        } finally {
          await c.query("rollback");
        }
      } finally {
        await c.end();
      }
      const queues = await pgbossQueues();
      for (const q of ["hr.tick", "hr.month_build", "hr.notify"]) expect(queues).toContain(q);
    });

    it("applies the HR time migration last, opens seven empty time tables, and a 07.19-shaped HR write keeps its values and gets the time defaults (Phase 07.20, D-20 … D-35)", async () => {
      // 07.20's code-review migrations, 07.21's hr_onboarding (with its code-review index), 07.18.1's model_proxy and
      // 07.22's work_zone_for_everyone with its Work Zone-off backfill, 07.23's agent_section, 07.24's
      // approvals_notices, 07.25's files and 07.26's bootstrap follow it (the cases below).
      expect(HEAD_ONLY.at(-17)).toBe("20261208001641_hr_time");
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const tables = await c.query(
          `select c.relname as tbl, c.relforcerowsecurity as force,
                  (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies
             from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'app' and c.relkind = 'r' and c.relname = any($1) order by 1`,
          [
            [
              "hr_time_events",
              "hr_time_corrections",
              "hr_absence_types",
              "hr_absence_policies",
              "hr_absences",
              "hr_calendars",
              "hr_holidays",
            ],
          ],
        );
        expect(tables.rows).toHaveLength(7);
        for (const t of tables.rows) {
          expect(t.force, t.tbl).toBe(true);
          expect(t.policies, t.tbl).toBeGreaterThan(1);
          const n = await c.query(`select count(*)::int as n from app.${t.tbl}`);
          expect(n.rows[0].n, t.tbl).toBe(0);
        }
        expect((await c.query("select * from app.due_hr_time_orgs(10)")).rows).toEqual([]);
        // The phase-5 dump holds no HR row, so N-1 (07.19) code's writes are replayed in their own column lists, rolled
        // back: every value they set is kept, every new column takes its default, and a 07.19 ledger source still fits.
        await c.query("begin");
        try {
          const person = "aaaaaaaa-0000-4000-8000-000000000a01";
          await c.query("insert into app.hr_settings (organization_id, calc_day) values ($1, 20)", [ORG_A]);
          await c.query(
            "insert into app.hr_groups (id, organization_id, name, time_policy) values ('aaaaaaaa-0000-4000-8000-000000000a02', $1, 'Group G1', 'deduct')",
            [ORG_A],
          );
          await c.query(
            "insert into app.hr_people (id, organization_id, display_name, start_date) values ($1, $2, 'Person A1', '2026-01-01')",
            [person, ORG_A],
          );
          await c.query(
            "insert into app.hr_terms (organization_id, person_id, effective_from, basis, amount_minor, currency) values ($1, $2, '2026-01-01', 'daily', 7000, 'EUR')",
            [ORG_A, person],
          );
          await c.query(
            "insert into app.hr_ledger (organization_id, period, person_id, kind, stage, amount_minor, currency, breakdown, source) values ($1, '2026-12', $2, 'adjustment', 'agreed', 100, 'EUR', 'Adjustment', 'adjustment')",
            [ORG_A, person],
          );
          await c.query(
            "insert into app.hr_questions (organization_id, kind, person_id, text) values ($1, 'missing_info', $2, 'How many days did you work?')",
            [ORG_A, person],
          );
          const read = await c.query(
            `select s.calc_day, s.time_check_time, s.break_types, s.min_worked_minutes, s.clock_from,
                    g.time_policy, g.work_days, g.daily_minutes, g.calendar_id, p.time_zone, t.amount_minor,
                    t.weekly_minutes, l.source, q.kind, q.day, q.ref, q.escalated_at
               from app.hr_settings s, app.hr_groups g, app.hr_people p
               join app.hr_terms t on t.person_id = p.id
               join app.hr_ledger l on l.person_id = p.id
               join app.hr_questions q on q.person_id = p.id
              where s.organization_id = $1 and g.organization_id = $1 and p.id = $2`,
            [ORG_A, person],
          );
          expect(read.rows).toEqual([
            {
              calc_day: 20,
              time_check_time: "09:00",
              break_types: ["Break", "Meal", "Personal"],
              min_worked_minutes: 240,
              clock_from: null,
              time_policy: "deduct",
              work_days: [1, 2, 3, 4, 5],
              daily_minutes: 480,
              calendar_id: null,
              time_zone: null,
              amount_minor: "7000",
              weekly_minutes: null,
              source: "adjustment",
              kind: "missing_info",
              day: null,
              ref: null,
              escalated_at: null,
            },
          ]);
        } finally {
          await c.query("rollback");
        }
      } finally {
        await c.end();
      }
      const queues = await pgbossQueues();
      for (const q of ["hr.time_tick", "hr.time_notify", "hr.time_changed"]) expect(queues).toContain(q);
    });

    it("applies the model proxy migration before 07.22's two: every device stays on the 07.18 path, no usage row changes, and a server_chatgpt account and a work_zone usage row are accepted (Phase 07.18.1, D-02, D-03, D-10)", async () => {
      expect(localMigrations().map((m) => m.name)).toContain("20261208232113_model_proxy");
      // 07.22's work_zone_for_everyone, its Work Zone-off backfill, 07.23's agent_section, 07.24's approvals_notices,
      // 07.25's files and 07.26's bootstrap follow it (the cases below).
      expect(HEAD_ONLY.at(-9)).toBe("20261208232113_model_proxy");
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const devices = await c.query("select id, model_proxy_version from app.devices order by id");
        expect(devices.rows).toEqual([{ id: N1_DEVICE, model_proxy_version: null }]);
        const usage = await c.query(
          "select count(*)::int as n from app.ai_usage_records where work_session_id is not null or pool_account_id is not null or kind = 'work_zone'",
        );
        expect(usage.rows[0].n).toBe(0);
        // Review pool WR-03: a server-held ChatGPT account can need a sign-in because plan usage was removed.
        const reason = await c.query(
          "select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'account_pool_accounts_needs_sign_in_reason_ck'",
        );
        expect(reason.rows[0]?.def).toContain("plan_usage_disabled");
        // The widened checks take the new shapes (rolled back: the row counts the other cases read stay the dump's).
        await c.query("begin");
        try {
          const secret = randomUUID();
          await c.query(
            "insert into app.secrets (id, organization_id, name, kind, provider, ciphertext, iv, tag) values ($1, $2, 'pool token', 'pool_token', 'chatgpt', 'c', 'i', 't')",
            [secret, ORG_A],
          );
          const account = await c.query(
            "insert into app.account_pool_accounts (organization_id, provider, kind, label, secret_id) values ($1, 'chatgpt', 'server_chatgpt', 'Server', $2)",
            [ORG_A, secret],
          );
          expect(account.rowCount).toBe(1);
          const record = await c.query(
            "insert into app.ai_usage_records (organization_id, kind, requester_user_id, backend, provider, model_id, input_tokens, output_tokens, subject_id, work_session_id, pool_account_id) values ($1, 'work_zone', $2, 'pool_claude', 'anthropic', 'claude-sonnet', 1, 1, $3, $4, $5)",
            [ORG_A, ADA_ADMIN, randomUUID(), N1_SESSION, randomUUID()],
          );
          expect(record.rowCount).toBe(1);
        } finally {
          await c.query("rollback");
        }
      } finally {
        await c.end();
      }
    });

    it("applies the HR onboarding migration, opens four empty tables, and a 07.20-shaped HR write keeps its values and gets the onboarding defaults (Phase 07.21, D-20 … D-25, D-41, D-45)", async () => {
      // 07.21's code review (IN-02) added the profile confirmation index right after it; 07.18.1's model proxy and
      // 07.22's two migrations, 07.23's agent_section, 07.24's approvals_notices, 07.25's files and 07.26's bootstrap
      // follow.
      expect(localMigrations().map((m) => m.name)).toContain("20261208173310_hr_profile_confirms_uq");
      expect(HEAD_ONLY.slice(-11, -9)).toEqual([
        "20261208151805_hr_onboarding",
        "20261208173310_hr_profile_confirms_uq",
      ]);
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const tables = await c.query(
          `select c.relname as tbl, c.relforcerowsecurity as force,
                  (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies
             from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'app' and c.relkind = 'r' and c.relname = any($1) order by 1`,
          [["hr_person_profile", "hr_imports", "hr_import_templates", "hr_agenda_runs"]],
        );
        expect(tables.rows).toHaveLength(4);
        const confirmsUq = await c.query(
          "select indexdef from pg_indexes where schemaname = 'app' and indexname = 'hr_person_profile_confirms_uq'",
        );
        expect(confirmsUq.rows[0]?.indexdef).toMatch(/UNIQUE INDEX .* WHERE \(confirms IS NOT NULL\)/);
        for (const t of tables.rows) {
          expect(t.force, t.tbl).toBe(true);
          expect(t.policies, t.tbl).toBeGreaterThan(1);
          const n = await c.query(`select count(*)::int as n from app.${t.tbl}`);
          expect(n.rows[0].n, t.tbl).toBe(0);
        }
        // The phase-5 dump holds no HR row, so N-1 (07.20) code's writes are replayed in their own column lists, rolled
        // back: every value they set is kept, every new column takes its default, and a 07.20 ledger source still fits.
        await c.query("begin");
        try {
          const ids = {
            route: "aaaaaaaa-0000-4000-8000-000000000b01",
            person: "aaaaaaaa-0000-4000-8000-000000000b02",
            month: "aaaaaaaa-0000-4000-8000-000000000b03",
            payout: "aaaaaaaa-0000-4000-8000-000000000b04",
          };
          await c.query(
            "insert into app.hr_settings (organization_id, preset, calc_day, chase_day, time_check_time, break_types) values ($1, 'A', 20, 28, '10:00', '[\"Break\"]')",
            [ORG_A],
          );
          await c.query(
            "insert into app.hr_pay_routes (id, organization_id, name, kind, payer_user_id, pay_currency, pay_by_day) values ($1, $2, 'Route R1', 'direct', $3, 'EUR', 25)",
            [ids.route, ORG_A, ADA_ADMIN],
          );
          await c.query(
            "insert into app.hr_people (id, organization_id, user_id, display_name, start_date, time_zone) values ($1, $2, $3, 'Person A1', '2026-01-01', 'Europe/Madrid')",
            [ids.person, ORG_A, MAX_MEMBER],
          );
          await c.query(
            "insert into app.hr_months (id, organization_id, period, status, confirmation_seq) values ($1, $2, '2026-11', 'confirmed', 1)",
            [ids.month, ORG_A],
          );
          await c.query(
            "insert into app.hr_ledger (organization_id, month_id, period, person_id, route_id, kind, stage, amount_minor, currency, breakdown, source, confirmation_seq) values ($1, $2, '2026-11', $3, $4, 'deduction', 'confirmed', -2500, 'EUR', 'Missed time: 1 day', 'time', 1)",
            [ORG_A, ids.month, ids.person, ids.route],
          );
          await c.query(
            "insert into app.hr_payouts (id, organization_id, month_id, route_id, person_id, confirmation_seq, payee_label, operator_user_id, amount_minor, currency, status, paid_at, paid_by) values ($1, $2, $3, $4, $5, 1, 'Person A1', $6, 97500, 'EUR', 'paid', now(), $6)",
            [ids.payout, ORG_A, ids.month, ids.route, ids.person, ADA_ADMIN],
          );
          const read = await c.query(
            `select s.preset, s.calc_day, s.chase_day as org_chase_day, s.time_check_time, s.break_types,
                    s.profile_fields, s.raise_lead_days, r.pay_by_day, r.chase_day, p.time_zone, p.invitation_id,
                    p.invite_issue, m.status as month_status, m.imported_at, m.import_id, l.source, l.amount_minor,
                    y.status, y.amount_minor as paid_minor, y.receipt_status, y.received_at, y.received_note
               from app.hr_settings s, app.hr_pay_routes r, app.hr_people p, app.hr_months m
               join app.hr_ledger l on l.month_id = m.id
               join app.hr_payouts y on y.month_id = m.id
              where s.organization_id = $1 and r.id = $2 and p.id = $3 and m.id = $4`,
            [ORG_A, ids.route, ids.person, ids.month],
          );
          expect(read.rows).toEqual([
            {
              preset: "A",
              calc_day: 20,
              org_chase_day: 28,
              time_check_time: "10:00",
              break_types: ["Break"],
              profile_fields: [],
              raise_lead_days: 3,
              pay_by_day: 25,
              chase_day: null,
              time_zone: "Europe/Madrid",
              invitation_id: null,
              invite_issue: null,
              month_status: "confirmed",
              imported_at: null,
              import_id: null,
              source: "time",
              amount_minor: "-2500",
              status: "paid",
              paid_minor: "97500",
              receipt_status: null,
              received_at: null,
              received_note: null,
            },
          ]);
        } finally {
          await c.query("rollback");
        }
      } finally {
        await c.end();
      }
      const queues = await pgbossQueues();
      for (const q of ["hr.onboarding_start", "hr.onboarding_notify", "hr.receipt_notify"])
        expect(queues).toContain(q);
    });

    it("applies the Work Zone for everyone migration, opens two empty tables, and keeps every policy, device and project setting with the new defaults (Phase 07.22, D-04, D-06, D-14, D-17, D-21)", async () => {
      // 07.22-01b's data-only Work Zone-off backfill follows it (the next case), then 07.23's agent_section, 07.24's
      // approvals_notices, 07.25's files and 07.26's bootstrap.
      expect(HEAD_ONLY.at(-8)).toBe("20261209015605_work_zone_for_everyone");
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const tables = await c.query(
          `select c.relname as tbl, c.relforcerowsecurity as force,
                  array(select p.polname::text from pg_policy p where p.polrelid = c.oid order by 1) as policies
             from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'app' and c.relkind = 'r' and c.relname = any($1) order by 1`,
          [["work_project_creations", "invitation_units"]],
        );
        expect(tables.rows).toEqual([
          { tbl: "invitation_units", force: true, policies: ["tenant_isolation"] },
          { tbl: "work_project_creations", force: true, policies: ["requester_only", "tenant_isolation"] },
        ]);
        for (const t of tables.rows) {
          const n = await c.query(`select count(*)::int as n from app.${t.tbl}`);
          expect(n.rows[0].n, t.tbl).toBe(0);
        }
        // Org A's policy row saved at N-1 keeps its values and allows the four public Git hosts.
        const policies = await c.query(
          "select organization_id, allow_full_access, updated_by, allowed_clone_hosts from app.work_zone_policies order by organization_id",
        );
        expect(policies.rows).toEqual([
          {
            organization_id: ORG_A,
            allow_full_access: true,
            updated_by: ADA_ADMIN,
            allowed_clone_hosts: ["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"],
          },
        ]);
        // The N-1 device keeps its values, may create projects by its switch and announces no capability.
        const devices = await c.query(
          "select id, name, platform, owner_user_id, project_create_version, project_root_configured, project_clone_supported, project_create_enabled from app.devices order by id",
        );
        expect(devices.rows).toEqual([
          {
            id: N1_DEVICE,
            name: "laptop",
            platform: "darwin",
            owner_user_id: ADA_ADMIN,
            project_create_version: null,
            project_root_configured: false,
            project_clone_supported: false,
            project_create_enabled: true,
          },
        ]);
        // The phase-5 dump holds no team project, so a 07.21-shaped team project and its settings are written in their
        // own column lists, rolled back: every value is kept and the project is not archived.
        await c.query("begin");
        try {
          const project = "aaaaaaaa-0000-4000-8000-000000000c01";
          await c.query(
            "insert into app.org_units (id, organization_id, parent_id, kind, name, path, created_by) values ($1, $2, $3, 'project', 'Atlas', ARRAY[$4, $3, $1]::uuid[], $5)",
            [project, ORG_A, N1_TEAM, N1_DEPARTMENT, ADA_ADMIN],
          );
          await c.query(
            "insert into app.work_project_settings (organization_id, unit_id, default_visibility, updated_by, naming_rule) values ($1, $2, 'owner', $3, 'Name sessions by ticket')",
            [ORG_A, project, ADA_ADMIN],
          );
          const settings = await c.query(
            "select default_visibility, updated_by, naming_rule, archived_at, archived_by from app.work_project_settings where unit_id = $1",
            [project],
          );
          expect(settings.rows).toEqual([
            {
              default_visibility: "owner",
              updated_by: ADA_ADMIN,
              naming_rule: "Name sessions by ticket",
              archived_at: null,
              archived_by: null,
            },
          ]);
        } finally {
          await c.query("rollback");
        }
      } finally {
        await c.end();
      }
      expect(await pgbossQueues()).toContain("work_project.creation_expire");
    });

    it("completes the old Work Zone-off rule sets at org, unit and person scope, so Work Zone reads off and project creation is denied there; a custom set is untouched (Phase 07.22, 07.22-01b, D-01, ADR-0024)", async () => {
      expect(localMigrations().at(-7)?.name).toBe(WORK_ZONE_BACKFILL);
      expect(HEAD_ONLY.at(-7)).toBe(WORK_ZONE_BACKFILL);
      const db = createTenantDb(urls.app, { max: 1 });
      try {
        const view = (organizationId: string, userId: string) =>
          db.withTenant({ organizationId }, async (tx) => {
            const rules = await loadRules(tx);
            const facts = await loadPrincipalFacts(tx, { kind: "user", userId });
            const create = (u: { id: string; path: string[] }) =>
              decide(facts, unitResource(u), rules, "work_project.create").allowed;
            return { rules, create };
          });
        // Unit scope: org A's team reads off for everyone; Max, a developer and a direct member of it, may no longer
        // create projects there (before the backfill he could: he holds the grain and the 4 rows did not deny it).
        const a = await view(ORG_A, MAX_MEMBER);
        expect(moduleStateOf(a.rules, "work_zone", N1_TEAM, { kind: "everyone" })).toBe("off");
        expect(a.create({ id: N1_TEAM, path: [N1_DEPARTMENT, N1_TEAM] })).toBe(false);
        // Person scope: Ada's own set reads off; she is an admin, so only her person rows stop her in the department,
        // which the team's unit rows do not reach.
        expect(moduleStateOf(a.rules, "work_zone", null, { kind: "user", userId: ADA_ADMIN })).toBe("off");
        expect(moduleStateOf(a.rules, "work_zone", null, { kind: "everyone" })).toBe("on");
        expect((await view(ORG_A, ADA_ADMIN)).create({ id: N1_DEPARTMENT, path: [N1_DEPARTMENT] })).toBe(
          false,
        );
        // Organization scope: org B reads off for everyone and stops its admin in its team. The team's own 3-row set
        // stays custom and gains nothing.
        const b = await view(ORG_B, BEA_ADMIN);
        expect(moduleStateOf(b.rules, "work_zone", null, { kind: "everyone" })).toBe("off");
        expect(moduleStateOf(b.rules, "work_zone", N1_B_TEAM, { kind: "everyone" })).toBe("custom");
        expect(b.create({ id: N1_B_TEAM, path: [N1_B_TEAM] })).toBe(false);
      } finally {
        await db.close();
      }
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        // Exactly one authorless deny row without tool or folder per complete set, with its scope and subject; never
        // an allow row, nothing for the custom set.
        const added = await c.query(
          "select organization_id, scope_unit_id, subject_kind, subject_id, effect, tool, path_prefix, created_by from app.permission_rules where permission = 'work_project.create' order by organization_id, subject_kind",
        );
        const row = (
          organization_id: string,
          scope_unit_id: string | null,
          subject_kind: string,
          subject_id: string | null,
        ) => ({
          organization_id,
          scope_unit_id,
          subject_kind,
          subject_id,
          effect: "deny",
          tool: null,
          path_prefix: null,
          created_by: null,
        });
        expect(added.rows).toEqual([
          row(ORG_A, N1_TEAM, "everyone", null),
          row(ORG_A, null, "user", ADA_ADMIN),
          row(ORG_B, null, "everyone", null),
        ]);
        const custom = await c.query(
          "select permission from app.permission_rules where scope_unit_id = $1 order by permission",
          [N1_B_TEAM],
        );
        expect(custom.rows.map((r) => r.permission)).toEqual(["device.pair", "device.use", "work_session.*"]);
        // Idempotent: running the backfill again adds nothing.
        const n = async () =>
          (await c.query("select count(*)::int as n from app.permission_rules")).rows[0].n as number;
        const before = await n();
        await c.query(readFileSync(WORK_ZONE_BACKFILL_DIR, "utf8"));
        expect(await n()).toBe(before);
      } finally {
        await c.end();
      }
    });

    it("applies the Agent section migration before 07.24's: the personal agent's DM becomes its first chat, its owner's alone, the team bot's DM does not, and every existing turn, message, automation, member and agent keeps its meaning; post-migrate re-runs idempotently (Phase 07.23, D-02, D-05, D-07, D-08, D-15)", async () => {
      expect(localMigrations().at(-6)?.name).toBe(AGENT_SECTION);
      expect(HEAD_ONLY.at(-6)).toBe(AGENT_SECTION);
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const policies = async () =>
          (
            await c.query(
              "select tablename, policyname, permissive, cmd from pg_policies where schemaname = 'app' and tablename in ('agent_chats', 'conversations') order by 1, 2",
            )
          ).rows;
        const expectedPolicies = [
          {
            tablename: "agent_chats",
            policyname: "agent_chats_owner_backstop",
            permissive: "RESTRICTIVE",
            cmd: "ALL",
          },
          { tablename: "agent_chats", policyname: "tenant_isolation", permissive: "PERMISSIVE", cmd: "ALL" },
          {
            tablename: "conversations",
            policyname: "conversations_agent_chat_owner_backstop",
            permissive: "RESTRICTIVE",
            cmd: "SELECT",
          },
          {
            tablename: "conversations",
            policyname: "tenant_isolation",
            permissive: "PERMISSIVE",
            cmd: "ALL",
          },
        ];
        expect(await policies()).toEqual(expectedPolicies);
        const chats = async () =>
          (
            await c.query(
              "select conversation_id, organization_id, agent_id, owner_user_id, title, title_source, emoji, origin_kind, origin_ref, open_key, tainted, archived_at, last_activity_at from app.agent_chats order by conversation_id",
            )
          ).rows;
        // Exactly one chat: Max's personal agent's DM, its last activity the newer of its two messages.
        const expectedChats = [
          {
            conversation_id: N1_PERSONAL_DM,
            organization_id: ORG_A,
            agent_id: N1_PERSONAL_BOT,
            owner_user_id: MAX_MEMBER,
            title: "First chat",
            title_source: "auto",
            emoji: "chat",
            origin_kind: "dm",
            origin_ref: null,
            open_key: null,
            tainted: false,
            archived_at: null,
            last_activity_at: new Date(N1_DM_SECOND_AT),
          },
        ];
        expect(await chats()).toEqual(expectedChats);
        // The DMs themselves are not migrated (D-02): same kind, same key.
        const dms = await c.query(
          "select id, kind, dm_key from app.conversations where id = any($1::uuid[]) order by id",
          [[N1_PERSONAL_DM, N1_TEAM_DM]],
        );
        expect(dms.rows).toEqual([
          { id: N1_PERSONAL_DM, kind: "dm", dm_key: `agent:${N1_PERSONAL_BOT}|user:${MAX_MEMBER}` },
          { id: N1_TEAM_DM, kind: "dm", dm_key: `agent:${HELPER_BOT}|user:${ADA_ADMIN}` },
        ]);
        // Every stored turn reads `mention` with no source or stop; no message carries an origin; no agent has a stored
        // colour (derived); no member has pinned anything.
        const meaning = await c.query(
          `select (select array_agg(distinct origin_kind) from app.agent_turns) as turn_origins,
                  (select count(*)::int from app.agent_turns
                    where origin_ref is not null or stopped_at is not null or stopped_by_user_id is not null) as turn_refs,
                  (select count(*)::int from app.messages
                    where origin_kind is not null or origin_ref is not null or turn_event_id is not null) as origins,
                  (select count(*)::int from app.agents where color is not null) as colors,
                  (select count(*)::int from app.conversation_members where pinned_at is not null) as pins`,
        );
        expect(meaning.rows).toEqual([
          { turn_origins: ["mention"], turn_refs: 0, origins: 0, colors: 0, pins: 0 },
        ]);
        // The phase-5 dump has no automation and one turn: a 07.22-shaped turn in the personal DM and an automation to
        // the personal agent's DM, in their own column lists (rolled back), get `mention` and `same` (existing
        // automations keep their target, D-03).
        await c.query("begin");
        try {
          const turn = "aaaaaaaa-0000-4000-8000-000000000d06";
          await c.query(
            "insert into app.agent_turns (event_id, organization_id, agent_id, user_id, conversation_id, conversation_kind, message_id, tools, tool_calls, tainted) values ($1, $2, $3, $4, $5, 'dm', $6, '{web_search}', 1, false)",
            [turn, ORG_A, N1_PERSONAL_BOT, MAX_MEMBER, N1_PERSONAL_DM, N1_DM_FIRST],
          );
          const automation = await c.query(
            "insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, schedule_cron, time_zone, target_kind, max_runs_per_day) values ($1, 'Morning summary', $2, $3, $3, 'schedule', '0 8 * * *', 'Europe/Madrid', 'dm', 24) returning dm_delivery",
            [ORG_A, N1_PERSONAL_BOT, MAX_MEMBER],
          );
          expect(automation.rows).toEqual([{ dm_delivery: "same" }]);
          const turns = await c.query(
            "select event_id, origin_kind, origin_ref, stopped_at, stopped_by_user_id from app.agent_turns order by event_id",
          );
          expect(turns.rows).toEqual([
            {
              event_id: N1_TURN,
              origin_kind: "mention",
              origin_ref: null,
              stopped_at: null,
              stopped_by_user_id: null,
            },
            {
              event_id: turn,
              origin_kind: "mention",
              origin_ref: null,
              stopped_at: null,
              stopped_by_user_id: null,
            },
          ]);
        } finally {
          await c.query("rollback");
        }
        // Post-migrate runs on every `migrate`: a second run changes no policy and no chat.
        await c.query(readFileSync(POST_MIGRATE, "utf8"));
        expect(await policies()).toEqual(expectedPolicies);
        expect(await chats()).toEqual(expectedChats);
      } finally {
        await c.end();
      }
      // As the API's role: Max reads his first chat and its DM; Ada, an admin of the same organization, reads no chat.
      const db = createTenantDb(urls.app, { max: 1 });
      try {
        const read = (userId: string) =>
          db.withTenant({ organizationId: ORG_A, userId }, async (tx) => {
            const r = await tx.execute("select count(*)::int as n from app.agent_chats");
            return (r.rows[0] as { n: number }).n;
          });
        expect(await read(MAX_MEMBER)).toBe(1);
        expect(await read(ADA_ADMIN)).toBe(0);
      } finally {
        await db.close();
      }
    });

    it("applies the approvals and notices migration before 07.25's: every automation and proposal keeps its meaning (cron, not ended, no instant, no model, its action), the four new tables start empty and nothing uses the new values; post-migrate re-runs idempotently (Phase 07.24, D-05, D-10, D-13, D-16, D-26)", async () => {
      expect(localMigrations().at(-5)?.name).toBe(APPROVALS_NOTICES);
      expect(HEAD_ONLY.at(-5)).toBe(APPROVALS_NOTICES);
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const untouched = async () =>
          (
            await c.query(
              `select (select count(*)::int from app.notices) as notices,
                      (select count(*)::int from app.person_preferences) as preferences,
                      (select count(*)::int from app.notice_mutes) as mutes,
                      (select count(*)::int from app.agent_questions) as questions,
                      (select count(*)::int from app.messages where answers_question_id is not null) as answers,
                      (select count(*)::int from app.messages where origin_kind = 'question_answer') as message_origins,
                      (select count(*)::int from app.agent_turns where origin_kind = 'question_answer') as turn_origins,
                      (select count(*)::int from app.message_cards where kind = 'question') as cards`,
            )
          ).rows;
        const nothing = [
          {
            notices: 0,
            preferences: 0,
            mutes: 0,
            questions: 0,
            answers: 0,
            message_origins: 0,
            turn_origins: 0,
            cards: 0,
          },
        ];
        expect(await untouched()).toEqual(nothing);
        // The phase-5 dump has no automation and no proposal: a 07.23-shaped agent run to the personal agent's DM ("A new
        // chat each run"), a digest, a webhook automation to a channel and a 07.23-shaped proposal, each in its own
        // column list (rolled back), read `cron`, not ended, no instant, no end date, no board date, no model and no
        // note, and keep their action.
        await c.query("begin");
        try {
          const automation = (cols: string, values: unknown[]) =>
            c.query(
              `insert into app.automations (organization_id, ${cols}) values ($1, ${values.map((_, i) => `$${i + 2}`).join(", ")})`,
              [ORG_A, ...values],
            );
          await automation(
            "name, agent_id, run_as_user_id, created_by, trigger_kind, schedule_cron, time_zone, target_kind, dm_delivery, instructions",
            [
              "Morning summary",
              N1_PERSONAL_BOT,
              MAX_MEMBER,
              MAX_MEMBER,
              "schedule",
              "0 8 * * *",
              "Europe/Madrid",
              "dm",
              "new_chat",
              "Summarise my inbox",
            ],
          );
          await automation(
            "name, agent_id, run_as_user_id, created_by, action_kind, trigger_kind, schedule_cron, time_zone, target_kind, config",
            [
              "Daily digest",
              N1_PERSONAL_BOT,
              MAX_MEMBER,
              MAX_MEMBER,
              "digest",
              "schedule",
              "0 8 * * 1-5",
              "Europe/Madrid",
              "dm",
              { sections: ["mentions"] },
            ],
          );
          await automation(
            "name, agent_id, run_as_user_id, created_by, trigger_kind, target_kind, conversation_id, inbound_action",
            ["Orders hook", HELPER_BOT, ADA_ADMIN, ADA_ADMIN, "webhook", "channel", N1_SESSION_CONV, "post"],
          );
          await c.query(
            "insert into app.automation_drafts (organization_id, agent_id, run_as_user_id, event_id, name, instructions, schedule_cron, time_zone, target_kind, max_runs_per_day) values ($1, $2, $3, $4, 'Friday check', 'Check the open orders', '0 17 * * 5', 'Europe/Madrid', 'dm', 24)",
            [ORG_A, N1_PERSONAL_BOT, MAX_MEMBER, randomUUID()],
          );
          const rows = await c.query(
            "select name, action_kind, schedule_kind, schedule_cron, run_once_at, ends_on, ended_at, end_reason, board_date_field, board_date_offset_days, model_provider, model_id, reminder_note from app.automations order by name",
          );
          const kept = { run_once_at: null, ends_on: null, ended_at: null, end_reason: null };
          const none = {
            board_date_field: null,
            board_date_offset_days: null,
            model_provider: null,
            model_id: null,
            reminder_note: null,
          };
          expect(rows.rows).toEqual([
            {
              name: "Daily digest",
              action_kind: "digest",
              schedule_kind: "cron",
              schedule_cron: "0 8 * * 1-5",
              ...kept,
              ...none,
            },
            {
              name: "Morning summary",
              action_kind: "agent_turn",
              schedule_kind: "cron",
              schedule_cron: "0 8 * * *",
              ...kept,
              ...none,
            },
            {
              name: "Orders hook",
              action_kind: "agent_turn",
              schedule_kind: "cron",
              schedule_cron: null,
              ...kept,
              ...none,
            },
          ]);
          const drafts = await c.query(
            "select action_kind, schedule_kind, schedule_cron, run_once_at, ends_on, board_date_field, board_date_offset_days, reminder_note from app.automation_drafts",
          );
          expect(drafts.rows).toEqual([
            {
              action_kind: "agent_turn",
              schedule_kind: "cron",
              schedule_cron: "0 17 * * 5",
              run_once_at: null,
              ends_on: null,
              board_date_field: null,
              board_date_offset_days: null,
              reminder_note: null,
            },
          ]);
        } finally {
          await c.query("rollback");
        }
        // Post-migrate runs on every `migrate`: a second run keeps the four tables forced under the tenant policy and
        // changes no row.
        const rls = async () =>
          (
            await c.query(
              `select c.relname as tbl, c.relrowsecurity as rls, c.relforcerowsecurity as force,
                      exists (select 1 from pg_policy p where p.polrelid = c.oid and p.polname = 'tenant_isolation') as tenant
                 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                where n.nspname = 'app' and c.relname in ('notices','person_preferences','notice_mutes','agent_questions')
                order by 1`,
            )
          ).rows;
        const forced = ["agent_questions", "notice_mutes", "notices", "person_preferences"].map((tbl) => ({
          tbl,
          rls: true,
          force: true,
          tenant: true,
        }));
        expect(await rls()).toEqual(forced);
        await c.query(readFileSync(POST_MIGRATE, "utf8"));
        expect(await rls()).toEqual(forced);
        expect(await untouched()).toEqual(nothing);
      } finally {
        await c.end();
      }
    });

    it("applies the files migration before 07.26's: the two new tables start empty, every existing attachment keeps working as a browser upload (no copy marker, never swept as a copy) and a 07.24-shaped upload stores none; post-migrate re-runs idempotently (Phase 07.25, D-07, D-20, D-33, D-38)", async () => {
      expect(localMigrations().at(-4)?.name).toBe(FILES);
      expect(HEAD_ONLY.at(-4)).toBe(FILES);
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const state = async () =>
          (
            await c.query(
              `select (select count(*)::int from app.saved_files) as saved,
                      (select count(*)::int from app.message_file_refs) as refs,
                      (select count(*)::int from app.attachments) as attachments,
                      (select count(*)::int from app.attachments where copied_from_kind is not null) as copies`,
            )
          ).rows[0];
        const expected = { saved: 0, refs: 0, attachments: before.get("app.attachments"), copies: 0 };
        expect(expected.attachments).toBeGreaterThan(0);
        expect(await state()).toEqual(expected);
        // The dump's attachments are browser uploads already sent: the copy arm of the sweep never returns them.
        const due = await c.query(
          "select id from app.due_attachment_sweeps(1000, now() + interval '7 days')",
        );
        const ids = new Set(due.rows.map((r) => r.id as string));
        const dumped = await c.query("select id from app.attachments where status = 'ready'");
        expect(dumped.rows.length).toBeGreaterThan(0);
        for (const r of dumped.rows) expect(ids.has(r.id as string), r.id as string).toBe(false);
        // A 07.24-shaped upload (its column list, rolled back) stores no copy marker.
        await c.query("begin");
        try {
          const row = await c.query(
            "insert into app.attachments (organization_id, conversation_id, uploader_id, filename, declared_type, size_bytes) values ($1, $2, $3, 'brief.pdf', 'application/pdf', 4096) returning copied_from_kind",
            [ORG_A, N1_SESSION_CONV, MAX_MEMBER],
          );
          expect(row.rows).toEqual([{ copied_from_kind: null }]);
        } finally {
          await c.query("rollback");
        }
        // Post-migrate runs on every `migrate`: a second run keeps both tables forced under the tenant policy, the Saved
        // files under their owner policy, and changes no row.
        const rls = async () =>
          (
            await c.query(
              `select c.relname as tbl, c.relrowsecurity as rls, c.relforcerowsecurity as force,
                      (select array_agg(p.polname::text order by p.polname::text) from pg_policy p
                        where p.polrelid = c.oid) as policies
                 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                where n.nspname = 'app' and c.relname in ('saved_files','message_file_refs')
                order by 1`,
            )
          ).rows;
        const forced = [
          { tbl: "message_file_refs", rls: true, force: true, policies: ["tenant_isolation"] },
          {
            tbl: "saved_files",
            rls: true,
            force: true,
            policies: ["saved_files_owner_only", "tenant_isolation"],
          },
        ];
        expect(await rls()).toEqual(forced);
        await c.query(readFileSync(POST_MIGRATE, "utf8"));
        expect(await rls()).toEqual(forced);
        expect(await state()).toEqual(expected);
      } finally {
        await c.end();
      }
    });

    it("applies the bootstrap migration: the five new tables start empty, every existing memory file and revision reads outside_content false, the eight 07.26 queues exist, post-migrate re-runs idempotently (Phase 07.26, D-17, D-38)", async () => {
      expect(localMigrations().at(-3)?.name).toBe(BOOTSTRAP);
      expect(HEAD_ONLY.at(-3)).toBe(BOOTSTRAP);
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const state = async () =>
          (
            await c.query(
              `select (select count(*)::int from app.agent_onboarding) as onboarding,
                      (select count(*)::int from app.assistant_imports) as imports,
                      (select count(*)::int from app.assistant_import_files) as import_files,
                      (select count(*)::int from app.connector_proposals) as proposals,
                      (select count(*)::int from app.connector_bot_connections) as bot_accounts,
                      (select count(*)::int from app.memory_files) as files,
                      (select count(*)::int from app.memory_files where outside_content) as flagged_files,
                      (select count(*)::int from app.memory_file_revisions) as revisions,
                      (select count(*)::int from app.memory_file_revisions where outside_content) as flagged_revisions`,
            )
          ).rows[0];
        const now = await state();
        // The dump's legacy notes became memory files (07.2) before this migration: they exist, none is flagged.
        expect(now.files).toBeGreaterThan(0);
        expect(now).toEqual({
          onboarding: 0,
          imports: 0,
          import_files: 0,
          proposals: 0,
          bot_accounts: 0,
          files: now.files,
          flagged_files: 0,
          revisions: now.revisions,
          flagged_revisions: 0,
        });
        // Post-migrate runs on every `migrate`: a second run keeps the five tables forced under the tenant policy, the
        // owner tables under their two owner policies, the proposals under the proposer policy, and changes no row.
        const rls = async () =>
          (
            await c.query(
              `select c.relname as tbl, c.relrowsecurity as rls, c.relforcerowsecurity as force,
                      (select array_agg(p.polname::text order by p.polname::text) from pg_policy p
                        where p.polrelid = c.oid) as policies
                 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                where n.nspname = 'app' and c.relname in ('agent_onboarding','assistant_imports',
                      'assistant_import_files','connector_proposals','connector_bot_connections')
                order by 1`,
            )
          ).rows;
        const owner = (tbl: string) => ({
          tbl,
          rls: true,
          force: true,
          policies: [`${tbl}_owner_only`, `${tbl}_owner_restrict`, "tenant_isolation"],
        });
        const forced = [
          owner("agent_onboarding"),
          owner("assistant_import_files"),
          owner("assistant_imports"),
          { tbl: "connector_bot_connections", rls: true, force: true, policies: ["tenant_isolation"] },
          {
            tbl: "connector_proposals",
            rls: true,
            force: true,
            policies: ["connector_proposals_proposer_only", "tenant_isolation"],
          },
        ];
        expect(await rls()).toEqual(forced);
        await c.query(readFileSync(POST_MIGRATE, "utf8"));
        expect(await rls()).toEqual(forced);
        expect(await state()).toEqual(now);
      } finally {
        await c.end();
      }
      // As the API's role: Max still reads his MEMORY.md (unflagged), Ada (an admin of the same organization) does not.
      const db = createTenantDb(urls.app, { max: 1 });
      try {
        const read = (userId: string) =>
          db.withTenant({ organizationId: ORG_A, userId }, async (tx) => {
            const r = await tx.execute(
              "select path, outside_content from app.memory_files where path = 'MEMORY.md' order by id",
            );
            return r.rows;
          });
        expect(await read(MAX_MEMBER)).toEqual([{ path: "MEMORY.md", outside_content: false }]);
        expect(await read(ADA_ADMIN)).toEqual([]);
      } finally {
        await db.close();
      }
      const queues = await pgbossQueues();
      for (const q of [
        "agent.onboarding_start",
        "onboarding.sweep",
        "assistant_import.parse",
        "assistant_import.turn",
        "assistant_import.sweep",
        "connector_proposal.discover",
        "connector_proposal.approved",
        "connector_proposal.expire",
      ]) {
        expect(queues, q).toContain(q);
      }
    });

    it("applies the skills migration before unified search: the sixteen new tables start empty, existing messages read invoked_skill and system_event null, devices read skills_version null, the five 07.27 queues exist, post-migrate re-runs idempotently (Phase 07.27, D-38, D-41)", async () => {
      expect(localMigrations().at(-2)?.name).toBe(SKILLS);
      expect(HEAD_ONLY.at(-2)).toBe(SKILLS);
      const TABLES = [
        "conversation_compactions",
        "skill_bundles",
        "skill_drafts",
        "skill_files",
        "skill_import_files",
        "skill_import_items",
        "skill_imports",
        "skill_installs",
        "skill_reviews",
        "skill_share_offers",
        "skill_shares",
        "skill_uses",
        "skill_versions",
        "skill_working_copies",
        "skill_working_files",
        "skills",
      ];
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const state = async () => {
          const counts: Record<string, number> = {};
          for (const tbl of TABLES) {
            counts[tbl] = (await c.query(`select count(*)::int as n from app.${tbl}`)).rows[0].n;
          }
          const columns = (
            await c.query(
              `select (select count(*)::int from app.messages) as messages,
                      (select count(*)::int from app.messages where invoked_skill is not null or system_event is not null) as marked_messages,
                      (select count(*)::int from app.devices) as devices,
                      (select count(*)::int from app.devices where skills_version is not null) as versioned_devices,
                      (select count(*)::int from app.work_sessions) as sessions,
                      (select count(*)::int from app.work_sessions where skill_bundle_id is not null or skill_bundle_applied_id is not null) as bundled_sessions`,
            )
          ).rows[0];
          return { counts, columns };
        };
        const now = await state();
        // The dump's rows exist and none gained a value from the new columns.
        expect(now.columns.messages).toBeGreaterThan(0);
        expect(now.columns.devices).toBeGreaterThan(0);
        expect(now.columns.sessions).toBeGreaterThan(0);
        expect(now).toEqual({
          counts: Object.fromEntries(TABLES.map((t) => [t, 0])),
          columns: {
            messages: now.columns.messages,
            marked_messages: 0,
            devices: now.columns.devices,
            versioned_devices: 0,
            sessions: now.columns.sessions,
            bundled_sessions: 0,
          },
        });
        // Post-migrate runs on every `migrate`: a second run keeps the sixteen tables forced with the same policies,
        // the two immutability triggers and the functions, and changes no row.
        const rls = async () =>
          (
            await c.query(
              `select c.relname as tbl, c.relrowsecurity as rls, c.relforcerowsecurity as force,
                      (select array_agg(p.polname::text order by p.polname::text) from pg_policy p
                        where p.polrelid = c.oid) as policies
                 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                where n.nspname = 'app' and c.relname = any($1)
                order by 1`,
              [TABLES],
            )
          ).rows;
        const forced = (tbl: string, ...policies: string[]) => ({
          tbl,
          rls: true,
          force: true,
          policies: [...policies, "tenant_isolation"].sort(),
        });
        const owner = (tbl: string) => forced(tbl, `${tbl}_owner_only`, `${tbl}_owner_restrict`);
        const privateRows = (tbl: string) => forced(tbl, `${tbl}_skill_private`);
        const expected = [
          forced("conversation_compactions"),
          forced("skill_bundles"),
          owner("skill_drafts"),
          privateRows("skill_files"),
          owner("skill_import_files"),
          owner("skill_import_items"),
          owner("skill_imports"),
          privateRows("skill_installs"),
          privateRows("skill_reviews"),
          forced("skill_share_offers", "skill_share_offers_recipient"),
          privateRows("skill_shares"),
          privateRows("skill_uses"),
          privateRows("skill_versions"),
          owner("skill_working_copies"),
          owner("skill_working_files"),
          forced("skills", "skills_personal_private"),
        ];
        const extras = async () =>
          (
            await c.query(
              `select (select array_agg(t.tgname::text order by t.tgname::text) from pg_trigger t
                        where t.tgrelid in ('app.skill_versions'::regclass, 'app.skill_files'::regclass)
                          and not t.tgisinternal) as triggers,
                      (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                        where n.nspname = 'app' and p.prosecdef
                          and p.proname in ('skill_access', 'skill_maintainer', 'effective_skills',
                                            'agent_effective_skills', 'skills_for_audience', 'skill_rule_impact',
                                            'skill_review_files', 'skill_expire_staged', 'expire_skill_reviews',
                                            'skill_object_live')) as functions`,
            )
          ).rows[0];
        expect(await rls()).toEqual(expected);
        expect(await extras()).toEqual({
          triggers: ["skill_files_immutable", "skill_versions_immutable"],
          functions: 10,
        });
        await c.query(readFileSync(POST_MIGRATE, "utf8"));
        expect(await rls()).toEqual(expected);
        expect(await extras()).toEqual({
          triggers: ["skill_files_immutable", "skill_versions_immutable"],
          functions: 10,
        });
        expect(await state()).toEqual(now);
      } finally {
        await c.end();
      }
      // As the API's role: the dump's member reads no skill yet, and their effective set is empty.
      const db = createTenantDb(urls.app, { max: 1 });
      try {
        const rows = await db.withTenant({ organizationId: ORG_A, userId: MAX_MEMBER }, async (tx) => {
          const skills = await tx.execute("select count(*)::int as n from app.skills");
          const effective = await tx.execute(
            `select count(*)::int as n from app.effective_skills('${MAX_MEMBER}'::uuid)`,
          );
          return { skills: skills.rows[0]?.n, effective: effective.rows[0]?.n };
        });
        expect(rows).toEqual({ skills: 0, effective: 0 });
      } finally {
        await db.close();
      }
      const queues = await pgbossQueues();
      for (const q of [
        "skill_import.parse",
        "skill_offer.fanout",
        "skill_required.fanout",
        "skill_object.sweep",
        "skill_review.expire",
      ]) {
        expect(queues, q).toContain(q);
      }
    });

    it("keeps every existing device, session and prompt as it was, on no pool account, opens an empty pool and accepts a pool token (Phase 07.18, D-01, D-03, PD-04, PD-15, PD-21)", async () => {
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const devices = await c.query(
          "select id, name, platform, host_kind, account_pool_version from app.devices order by id",
        );
        expect(devices.rows).toEqual([
          { id: N1_DEVICE, name: "laptop", platform: "darwin", host_kind: null, account_pool_version: null },
        ]);
        const sessions = await c.query(
          "select id, title, device_id, created_by, pool_account_id from app.work_sessions order by id",
        );
        expect(sessions.rows).toEqual([
          {
            id: N1_SESSION,
            title: "Fix the build",
            device_id: N1_DEVICE,
            created_by: ADA_ADMIN,
            pool_account_id: null,
          },
        ]);
        const prompts = await c.query(
          "select id, body, author_user_id, position, account_switches from app.work_prompts order by id",
        );
        expect(prompts.rows).toEqual([
          {
            id: N1_PROMPT,
            body: "Fix the build",
            author_user_id: ADA_ADMIN,
            position: 1,
            account_switches: 0,
          },
        ]);
        const empty = await c.query(
          "select (select count(*)::int from app.account_pool_accounts) as accounts, (select count(*)::int from app.account_pool_policies) as policies",
        );
        expect(empty.rows).toEqual([{ accounts: 0, policies: 0 }]);
        // The widened kind check takes a sealed pool token and its account (rolled back: the row counts the other cases
        // read stay the dump's).
        await c.query("begin");
        try {
          const secret = await c.query(
            "insert into app.secrets (organization_id, name, kind, provider, ciphertext, iv, tag) values ($1, 'pool token', 'pool_token', 'claude', 'c', 'i', 't') returning id",
            [ORG_A],
          );
          const account = await c.query(
            "insert into app.account_pool_accounts (organization_id, provider, kind, label, secret_id) values ($1, 'claude', 'token', 'Max', $2)",
            [ORG_A, secret.rows[0].id],
          );
          expect(account.rowCount).toBe(1);
        } finally {
          await c.query("rollback");
        }
      } finally {
        await c.end();
      }
    });

    it("keeps every existing device and policy with the browser off and no version, opens no session browser or sign-in and accepts one (Phase 07.13, D-10, D-16, D-23, PD-04, PD-20)", async () => {
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const devices = await c.query(
          "select id, name, browser_opt_in, browser_version, account_pool_version from app.devices order by id",
        );
        expect(devices.rows).toEqual([
          {
            id: N1_DEVICE,
            name: "laptop",
            browser_opt_in: false,
            browser_version: null,
            account_pool_version: null,
          },
        ]);
        const policies = await c.query(
          "select organization_id, allow_full_access, allow_browser from app.work_zone_policies order by organization_id",
        );
        expect(policies.rows).toEqual([
          { organization_id: ORG_A, allow_full_access: true, allow_browser: false },
        ]);
        const empty = await c.query(
          "select (select count(*)::int from app.work_browsers) as browsers, (select count(*)::int from app.work_browser_signins) as signins",
        );
        expect(empty.rows).toEqual([{ browsers: 0, signins: 0 }]);
        // The new tables take the existing session's browser and a member's sealed sign-in (rolled back: the row counts
        // the other cases read stay the dump's).
        await c.query("begin");
        try {
          const secret = await c.query(
            "insert into app.secrets (organization_id, name, kind, ciphertext, iv, tag) values ($1, 'work zone sign-in', 'browser_session', 'c', 'i', 't') returning id",
            [ORG_A],
          );
          const signin = await c.query(
            "insert into app.work_browser_signins (organization_id, user_id, site_key, secret_id, expires_at) values ($1, $2, 'github.com', $3, now() + interval '30 days') returning id",
            [ORG_A, ADA_ADMIN, secret.rows[0].id],
          );
          const browser = await c.query(
            "insert into app.work_browsers (work_session_id, organization_id, signin_id, signin_user_id) values ($1, $2, $3, $4)",
            [N1_SESSION, ORG_A, signin.rows[0].id, ADA_ADMIN],
          );
          expect(browser.rowCount).toBe(1);
        } finally {
          await c.query("rollback");
        }
      } finally {
        await c.end();
      }
    });

    it("narrows existing sessions to their personal audience and blanks stored org-stream session snapshots (Phase 07.9, D-06, D-13)", async () => {
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const sessions = await c.query("select id, visibility from app.work_sessions order by id");
        expect(sessions.rows).toEqual([{ id: N1_SESSION, visibility: "project" }]);
        // The org-stream session event keeps its seq and loses its payload; every other event is untouched.
        const events = await c.query(
          "select stream_id, seq::int as seq, type, payload from app.stream_events where stream_id = any($1) order by stream_id, seq",
          [[N1_ORG_STREAM, N1_WS_STREAM]],
        );
        expect(events.rows).toEqual([
          { stream_id: N1_ORG_STREAM, seq: 1, type: "work_session.updated", payload: {} },
          { stream_id: N1_ORG_STREAM, seq: 2, type: "units.updated", payload: N1_UNITS_EVENT },
          { stream_id: N1_WS_STREAM, seq: 1, type: "work_session.updated", payload: N1_SESSION_DTO },
        ]);
        const streams = await c.query(
          "select id, last_seq::int as last_seq from app.streams where id = any($1) order by id",
          [[N1_ORG_STREAM, N1_WS_STREAM]],
        );
        expect(streams.rows).toEqual([
          { id: N1_ORG_STREAM, last_seq: 2 },
          { id: N1_WS_STREAM, last_seq: 1 },
        ]);
        // No team project links the repo: the session is personal. Its creator, the device owner and admins (Ada is
        // all three) see it; Max, a member with no relation to the device, no longer does (the deliberate narrowing).
        expect((await c.query("select count(*)::int as n from app.work_project_repos")).rows[0].n).toBe(0);
      } finally {
        await c.end();
      }
      const db = createTenantDb(urls.app, { max: 1 });
      try {
        const access = (org: string, user: string) =>
          db.withTenant({ organizationId: org }, async (tx) => {
            const r = await tx.execute(`select app.work_session_access('${N1_SESSION}', '${user}') as f`);
            return [...((r.rows[0] as { f: string[] }).f ?? [])].sort();
          });
        expect(await access(ORG_A, ADA_ADMIN)).toEqual(["admin", "creator", "device_owner", "viewer"]);
        expect(await access(ORG_A, MAX_MEMBER)).toEqual([]);
        expect(await access(ORG_B, BEA_ADMIN)).toEqual([]);
        expect(await access(ORG_A, BEA_ADMIN)).toEqual([]);
      } finally {
        await db.close();
      }
    });

    it("keeps tenant isolation: org A reads its rows, never org B's, and nothing without a tenant", async () => {
      const db = createTenantDb(urls.app, { max: 1 });
      try {
        const read = (org: string) =>
          db.withTenant({ organizationId: org }, async (tx) => {
            const r = await tx.execute(
              "select id::text as id, organization_id::text as org from app.messages order by id",
            );
            return r.rows as { id: string; org: string }[];
          });
        const a = await read(ORG_A);
        expect(a).toHaveLength(8); // the dump's six and the 07.23 seed's two

        expect(a.every((r) => r.org === ORG_A)).toBe(true);
        const b = await read(ORG_B);
        expect(b.map((r) => r.id)).toEqual(["bbbbbbbb-0000-4000-8000-000000000501"]);
        expect((await db.pool.query("select count(*)::int as n from app.messages")).rows[0].n).toBe(0);
        const cross = await db.withTenant({ organizationId: ORG_B }, async (tx) => {
          const r = await tx.execute(
            `select count(*)::int as n from app.secrets where organization_id = '${ORG_A}'`,
          );
          return (r.rows[0] as { n: number }).n;
        });
        expect(cross).toBe(0);
      } finally {
        await db.close();
      }
    });

    it("has RLS enabled and FORCED, with the tenant policy, on every organization-scoped table", async () => {
      const c = new pg.Client({ connectionString: urls.migrator });
      await c.connect();
      try {
        const { rows } = await c.query<{ tbl: string; rls: boolean; force: boolean; policy: boolean }>(`
          select c.oid::regclass::text as tbl, c.relrowsecurity as rls, c.relforcerowsecurity as force,
                 exists (select 1 from pg_policies p where p.schemaname = 'app' and p.tablename = c.relname
                         and p.policyname = 'tenant_isolation') as policy
          from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
          join pg_attribute a on a.attrelid = c.oid and a.attname = 'organization_id' and not a.attisdropped
          where c.relkind in ('r', 'p') and n.nspname = 'app'
          order by 1`);
        expect(rows.length).toBeGreaterThan(40);
        expect(rows.map((r) => r.tbl)).toEqual(
          expect.arrayContaining(["app.ai_chat_grants", "app.message_cards"]),
        );
        // 07.14 D-06: the organization connection table is covered by the same loop, with no code of its own.
        expect(rows.map((r) => r.tbl)).toContain("app.connector_org_connections");
        expect(rows.filter((r) => !(r.rls && r.force && r.policy))).toEqual([]);
      } finally {
        await c.end();
      }
    });

    it("still decrypts the sealed secret with the test key, inside its tenant", async () => {
      const db = createTenantDb(urls.app, { max: 1 });
      try {
        const row = await db.withTenant({ organizationId: ORG_A }, async (tx) => {
          const r = await tx.execute(`select ciphertext, iv, tag from app.secrets where id = '${SECRET_ID}'`);
          return r.rows[0] as { ciphertext: string; iv: string; tag: string } | undefined;
        });
        expect(row).toBeDefined();
        if (!row) return;
        expect(open(Buffer.from(TEST_KEY_B64, "base64"), row, ORG_A)).toBe(SECRET_PLAINTEXT);
      } finally {
        await db.close();
      }
    });

    it("boots the API against the upgraded database: /health 200", async () => {
      const env = loadEnv({
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        DATABASE_URL: urls.app,
        AUTH_DATABASE_URL: urls.auth,
        REDIS_URL: redis.getConnectionUrl(),
        BETTER_AUTH_SECRET: "upgrade-test-better-auth-secret-0123456789",
        OCW_SETUP_TOKEN: "upgrade-test-setup-token",
        OCW_ENCRYPTION_KEY: TEST_KEY_B64,
        OCW_PUBLIC_WEB_URL: "http://localhost:3999",
        OCW_PUBLIC_API_URL: "http://localhost:4999",
      });
      const built = await buildApp(env, { logger: false });
      try {
        // Ready starts the job runtime as ocw_app (Phase 07.6): a missing or older pgboss schema would reject here.
        await built.app.ready();
        const res = await built.app.inject({ method: "GET", url: "/health" });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ status: "ok", checks: { db: "ok", redis: "ok" } });
      } finally {
        await built.close();
      }
    });
  });
});
