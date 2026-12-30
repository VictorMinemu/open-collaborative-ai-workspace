import { randomBytes, randomUUID } from "node:crypto";
import { AgentCardKind } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.26 (D-02, D-17, D-20, D-27, D-29, D-37, D-38, D-45, D-52, D-55, D-58): the storage of bootstrap and connect.
 * A fresh database with every migration and post-migrate applied: `app.agent_onboarding` (the interview, one row per
 * agent × owner), `app.assistant_imports` and `app.assistant_import_files` (an import from another assistant and the
 * memory files it wrote), `app.connector_proposals` (a member's proposed MCP server), a bot's fixed account on a
 * per-member server (since 07.40 a bot-custody row of `app.connector_accounts`), the `outside_content` flag on memory files and revisions, and the
 * widened closed lists. Every rule a bug in the API must never store is refused by a NAMED check or unique index (the
 * name appears in the error), each bad row inserted as the migrator inside a rolled-back transaction; the owner and
 * proposer policies, the grants and the five SECURITY DEFINER functions are probed as the API's role (`ocw_app`).
 * Every name is fictional: Acme with Ana (owner of the personal agent Nova), Mia (another member) and the admin Sam;
 * Globex with Leo (owner of the personal agent Caja), and Ana also a member there; Finanzas a team bot in Acme; Holded
 * and Factorial MCP servers in Acme, Ledger one in Globex.
 */

let tdb: TestDatabase;
let db: pg.Client;
/** The API's role (`ocw_app`): no RLS bypass, tenant and user set transaction-locally as withTenant() does. */
let app: pg.Client;

type Q = (text: string, values?: unknown[]) => Promise<pg.QueryResult>;
type Row = Record<string, unknown>;

const ACME = randomUUID();
const GLOBEX = randomUUID();
const ANA = randomUUID();
const MIA = randomUUID();
const SAM = randomUUID();
const LEO = randomUUID();
const NOVA = randomUUID();
const CAJA = randomUUID();
const FINANZAS = randomUUID();
const HOLDED = randomUUID();
const FACTORIAL = randomUUID();
const LEDGER = randomUUID();
const CHANNEL = randomUUID();
const NOVA_DM = randomUUID();
const CAJA_DM = randomUUID();
/** The sealed `connector_credential` secrets of the four seeded bot accounts. */
const S_FIN_HOLDED = randomUUID();
const S_NOVA_HOLDED = randomUUID();
const S_FIN_FACTORIAL = randomUUID();
const S_CAJA_LEDGER = randomUUID();
/** Ana's personal scope with Nova and its file; Leo's with Caja and its file. */
const SCOPE_ANA = randomUUID();
const FILE_ANA = randomUUID();
const SCOPE_LEO = randomUUID();
const FILE_LEO = randomUUID();
/** Seeded rows: one interview each, an applied import of Ana's (with its file row), a ready one of Leo's. */
const ONB_ANA = randomUUID();
const ONB_LEO = randomUUID();
const IMP_ANA = randomUUID();
const IMPF_ANA = randomUUID();
const IMP_LEO = randomUUID();
/** Ana's pending proposal, Mia's approved one (Acme) and Leo's pending one of the same URL (Globex). */
const PROP_ANA = randomUUID();
const PROP_MIA = randomUUID();
const PROP_LEO = randomUUID();
const BC_FIN_HOLDED = randomUUID();
const BC_NOVA_HOLDED = randomUUID();
const BC_FIN_FACTORIAL = randomUUID();
const BC_CAJA_LEDGER = randomUUID();
const HOLDED_URL = "https://mcp.holded.example/mcp";
const FACTORIAL_URL = "https://mcp.factorial.example/mcp";

const DAY = 86_400_000;
/** An ISO instant `ms` from now (negative = in the past). */
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

/** Inserts one row of `table` from `row` (column → value) and returns it. */
async function insert(q: Q, table: string, row: Row): Promise<Row> {
  const keys = Object.keys(row);
  const res = await q(
    `insert into ${table} (${keys.join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")}) returning *`,
    keys.map((k) => row[k]),
  );
  return res.rows[0] as Row;
}

/** Ana's running interview with Nova in Acme (overridable). */
const onboarding = (q: Q, over: Row = {}) =>
  insert(q, "app.agent_onboarding", {
    organization_id: ACME,
    agent_id: NOVA,
    owner_user_id: ANA,
    status: "running",
    conversation_id: NOVA_DM,
    ...over,
  });

/** Ana's ready ChatGPT import into Nova in Acme (overridable). */
const assistantImport = (q: Q, over: Row = {}) =>
  insert(q, "app.assistant_imports", {
    organization_id: ACME,
    agent_id: NOVA,
    owner_user_id: ANA,
    source: "chatgpt",
    status: "ready",
    expires_at: at(30 * DAY),
    ...over,
  });

/** A file row of `importId`: Ana's Nova file, version 1 (overridable). */
const importFile = (q: Q, importId: string, over: Row = {}) =>
  insert(q, "app.assistant_import_files", {
    organization_id: ACME,
    import_id: importId,
    owner_user_id: ANA,
    memory_file_id: FILE_ANA,
    scope_id: SCOPE_ANA,
    path: "imported/chatgpt/2026-12-11/memory.md",
    version_written: 1,
    ...over,
  });

/** Ana's pending proposal of a fresh URL in Acme (overridable). */
const proposal = (q: Q, over: Row = {}) => {
  const url = `https://mcp-${randomUUID().slice(0, 8)}.example/mcp`;
  return insert(q, "app.connector_proposals", {
    organization_id: ACME,
    proposer_user_id: ANA,
    url,
    url_key: url,
    source: "url",
    status: "pending",
    expires_at: at(30 * DAY),
    ...over,
  });
};

/**
 * Finanzas's fixed account on Holded in Acme (overridable): since 07.40 a bot-custody `connector_accounts` row (audience
 * `bot`, AAD form 5), with its creator in `created_by` and the provider's name in `account_label`.
 */
const botConnection = (q: Q, over: Row = {}) =>
  insert(q, "app.connector_accounts", {
    organization_id: ACME,
    agent_id: FINANZAS,
    server_id: HOLDED,
    custody: "bot",
    method: "oauth",
    audience_kind: "bot",
    label: "Bot account",
    label_key: "bot account",
    aad_form: 5,
    status: "connected",
    created_by: SAM,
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

/** Runs `fn` as ocw_app in the tenant transaction withTenant() would open (user-less when `user` is null); rolled back. */
async function asApp<T>(org: string, user: string | null, fn: (q: Q) => Promise<T>): Promise<T> {
  await app.query("begin");
  try {
    await actAs((text, values) => app.query(text, values), org, user);
    return await fn((text, values) => app.query(text, values));
  } finally {
    await app.query("rollback");
  }
}

/** Switches the current transaction to another tenant and user (as a new withTenant() would). */
const actAs = (q: Q, org: string, user: string | null) =>
  q("select set_config('app.organization_id', $1, true), set_config('app.user_id', $2, true)", [
    org,
    user ?? "",
  ]);

/** Runs `fn` inside a savepoint and returns the PostgreSQL error message it failed with, or null when it succeeded. */
async function failure(q: Q, fn: () => Promise<unknown>): Promise<string | null> {
  await q("savepoint probe");
  try {
    await fn();
    await q("release savepoint probe");
    return null;
  } catch (err) {
    await q("rollback to savepoint probe");
    return (err as { message?: string }).message ?? "unknown";
  }
}

/** The ids of `table` the current session sees, sorted. */
const ids = async (q: Q, table: string, where = "true", values: unknown[] = []) =>
  (await q(`select id from ${table} where ${where} order by id`, values)).rows.map((r) => r.id as string);

/** The quoted literals of a CHECK constraint's definition, sorted (`notices_kind_check` → its kinds). */
async function checkLiterals(table: string, constraint: string): Promise<string[]> {
  const res = await db.query(
    "select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = $1::regclass and conname = $2 and contype = 'c'",
    [table, constraint],
  );
  expect(res.rows, `${table}.${constraint} exists`).toHaveLength(1);
  const def = res.rows[0].def as string;
  return [...new Set([...def.matchAll(/'([^']*)'/g)].map((m) => m[1] as string))].sort();
}

/** The policies of `app.<table>` as `name:permissive|restrictive`, sorted. */
async function policies(table: string): Promise<string[]> {
  const res = await db.query(
    `select p.polname::text || ':' || case when p.polpermissive then 'permissive' else 'restrictive' end as p
       from pg_policy p where p.polrelid = $1::regclass`,
    [`app.${table}`],
  );
  return res.rows.map((r) => r.p as string).sort();
}

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  app = new pg.Client({ connectionString: tdb.appUrl });
  await db.connect();
  await app.connect();
  const q: Q = (text, values) => db.query(text, values);
  for (const org of [ACME, GLOBEX]) {
    await q("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [org, `o-${org}`]);
  }
  for (const u of [ANA, MIA, SAM, LEO]) {
    await q("insert into auth.user (id, name, email) values ($1, 'U', $2)", [u, `${u}@bootstrap.test`]);
  }
  for (const [org, u, role] of [
    [ACME, ANA, "standard"],
    [ACME, MIA, "standard"],
    [ACME, SAM, "admin"],
    [GLOBEX, LEO, "standard"],
    [GLOBEX, ANA, "standard"],
  ] as const) {
    await q(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Person', $3)",
      [org, u, role],
    );
  }
  for (const [agent, org, name, owner] of [
    [NOVA, ACME, "Nova", ANA],
    [CAJA, GLOBEX, "Caja", LEO],
    [FINANZAS, ACME, "Finanzas", null],
  ] as const) {
    await q(
      `insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id, scope, owner_user_id)
       values ($1, $2, $3, $4, 'x', 'mock', 'mock-1', $5, $6)`,
      [agent, org, name, `${name.toLowerCase()}-${agent.slice(0, 8)}`, owner ? "personal" : "team", owner],
    );
  }
  await q(
    "insert into app.conversations (id, organization_id, kind, name, slug, created_by) values ($1, $2, 'channel', 'finance', $3, $4)",
    [CHANNEL, ACME, `finance-${CHANNEL.slice(0, 8)}`, SAM],
  );
  for (const [conv, org, agent, owner] of [
    [NOVA_DM, ACME, NOVA, ANA],
    [CAJA_DM, GLOBEX, CAJA, LEO],
  ] as const) {
    await q(
      "insert into app.conversations (id, organization_id, kind, visibility, dm_key) values ($1, $2, 'dm', 'private', $3)",
      [conv, org, `agent:${agent}|user:${owner}`],
    );
  }
  for (const [server, org, name, url] of [
    [HOLDED, ACME, "Holded", HOLDED_URL],
    [FACTORIAL, ACME, "Factorial", FACTORIAL_URL],
    [LEDGER, GLOBEX, "Ledger", "https://mcp.ledger.example/mcp"],
  ] as const) {
    await q(
      "insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, auth_mode, oauth_status) values ($1, $2, $3, $4, 'streamable-http', $5, 'per_member_oauth', 'ready')",
      [server, org, name, `m${server.replace(/-/g, "").slice(0, 8)}`, url],
    );
  }
  for (const [secret, org] of [
    [S_FIN_HOLDED, ACME],
    [S_NOVA_HOLDED, ACME],
    [S_FIN_FACTORIAL, ACME],
    [S_CAJA_LEDGER, GLOBEX],
  ] as const) {
    await q(
      "insert into app.secrets (id, organization_id, name, kind, ciphertext, iv, tag) values ($1, $2, 'bot', 'connector_credential', 'c', 'i', 't')",
      [secret, org],
    );
  }
  for (const [scope, file, org, agent, owner] of [
    [SCOPE_ANA, FILE_ANA, ACME, NOVA, ANA],
    [SCOPE_LEO, FILE_LEO, GLOBEX, CAJA, LEO],
  ] as const) {
    await q(
      "insert into app.memory_scopes (id, organization_id, kind, agent_id, owner_user_id) values ($1, $2, 'personal', $3, $4)",
      [scope, org, agent, owner],
    );
    await q(
      "insert into app.memory_files (id, organization_id, scope_id, path, content, bytes, updated_by_kind, updated_by_id) values ($1, $2, $3, 'imported/chatgpt/2026-12-11/memory.md', '# Memory\n', 9, 'user', $4)",
      [file, org, scope, owner],
    );
  }
  await onboarding(q, { id: ONB_ANA });
  await onboarding(q, {
    id: ONB_LEO,
    organization_id: GLOBEX,
    agent_id: CAJA,
    owner_user_id: LEO,
    conversation_id: CAJA_DM,
  });
  await assistantImport(q, {
    id: IMP_ANA,
    status: "applied",
    applied_at: at(0),
    item_count: 3,
    file_count: 1,
  });
  await importFile(q, IMP_ANA, { id: IMPF_ANA });
  await assistantImport(q, {
    id: IMP_LEO,
    organization_id: GLOBEX,
    agent_id: CAJA,
    owner_user_id: LEO,
    source: "claude",
  });
  await proposal(q, { id: PROP_ANA, url: HOLDED_URL, url_key: HOLDED_URL, note: "We invoice with Holded" });
  await proposal(q, {
    id: PROP_MIA,
    proposer_user_id: MIA,
    url: FACTORIAL_URL,
    url_key: FACTORIAL_URL,
    status: "approved",
    server_id: FACTORIAL,
    decided_by: SAM,
    decided_at: at(0),
  });
  await proposal(q, {
    id: PROP_LEO,
    organization_id: GLOBEX,
    proposer_user_id: LEO,
    url: HOLDED_URL,
    url_key: HOLDED_URL,
  });
  await botConnection(q, { id: BC_FIN_HOLDED, secret_id: S_FIN_HOLDED, account_label: "finanzas@acme.test" });
  await botConnection(q, { id: BC_NOVA_HOLDED, agent_id: NOVA, secret_id: S_NOVA_HOLDED, created_by: ANA });
  await botConnection(q, { id: BC_FIN_FACTORIAL, server_id: FACTORIAL, secret_id: S_FIN_FACTORIAL });
  await botConnection(q, {
    id: BC_CAJA_LEDGER,
    organization_id: GLOBEX,
    agent_id: CAJA,
    server_id: LEDGER,
    secret_id: S_CAJA_LEDGER,
    created_by: LEO,
  });
});

afterAll(async () => {
  await app?.end();
  await db?.end();
  await tdb?.stop();
});

describe("bootstrap schema (07.26 D-02, D-20, D-27, D-29, D-38)", () => {
  it("a second agent_onboarding row for (org, Nova, Ana) refused agent_onboarding_agent_owner_uq", async () => {
    await inTx(async (q) => {
      expect(await failure(q, () => onboarding(q))).toMatch(/agent_onboarding_agent_owner_uq/);
      // Another person's interview with the same agent is its own row.
      expect(await failure(q, () => onboarding(q, { owner_user_id: MIA }))).toBeNull();
    });
  });

  it("status 'paused' refused agent_onboarding_status_check (and the runs, turns and locale checks)", async () => {
    await inTx(async (q) => {
      const mia = (over: Row) => () => onboarding(q, { owner_user_id: MIA, ...over });
      for (const [over, constraint] of [
        [{ status: "paused" }, "agent_onboarding_status_check"],
        [{ runs: 0 }, "agent_onboarding_runs_check"],
        [{ turns: -1 }, "agent_onboarding_turns_check"],
        [{ locale: "en_US!" }, "agent_onboarding_locale_check"],
        [{ locale: `es-${"abcdefgh-".repeat(3)}abcdefg` }, "agent_onboarding_locale_check"],
        [{ locale: "a".repeat(36) }, "agent_onboarding_locale_check"],
      ] as const) {
        expect(await failure(q, mia(over)), JSON.stringify(over)).toMatch(new RegExp(constraint));
      }
      const row = await onboarding(q, { owner_user_id: MIA, locale: "es-ES" });
      expect(row).toMatchObject({ status: "running", runs: 1, turns: 0, locale: "es-ES" });
      expect(row.started_at).not.toBeNull();
      expect(row.updated_at).not.toBeNull();
    });
  });

  it("two parsing imports for Ana refused assistant_imports_one_parsing_uq (and the import checks)", async () => {
    await inTx(async (q) => {
      expect(await failure(q, () => assistantImport(q, { status: "parsing" }))).toBeNull();
      expect(await failure(q, () => assistantImport(q, { status: "parsing" }))).toMatch(
        /assistant_imports_one_parsing_uq/,
      );
      expect(await failure(q, () => assistantImport(q, { status: "uploading" }))).toMatch(
        /assistant_imports_one_parsing_uq/,
      );
      // Finished imports never block a new one; Mia's parse is her own.
      expect(await failure(q, () => assistantImport(q, { status: "ready" }))).toBeNull();
      expect(
        await failure(q, () => assistantImport(q, { status: "failed", refusal_code: "too_large" })),
      ).toBeNull();
      expect(
        await failure(q, () => assistantImport(q, { owner_user_id: MIA, status: "parsing" })),
      ).toBeNull();

      const sam = (over: Row) => () => assistantImport(q, { owner_user_id: SAM, ...over });
      for (const [over, constraint] of [
        [{ source: "gemini" }, "assistant_imports_source_check"],
        [{ status: "paused" }, "assistant_imports_status_check"],
        [
          { preview: JSON.stringify({ items: randomBytes(2_300_000).toString("hex") }) },
          "assistant_imports_preview_size_check",
        ],
        [{ preview_hash: "XYZ" }, "assistant_imports_preview_hash_check"],
        [{ raw_object_key: `org/${ACME}/imports/${SAM}/../raw` }, "assistant_imports_raw_key_check"],
        [
          { raw_object_key: `/org/${ACME}/imports/${SAM}/${randomUUID()}/raw` },
          "assistant_imports_raw_key_check",
        ],
        [{ refusal_code: "Not A Code" }, "assistant_imports_refusal_code_check"],
        [{ raw_bytes: -1 }, "assistant_imports_raw_bytes_check"],
        [{ item_count: -1 }, "assistant_imports_counts_check"],
        [{ file_count: -1 }, "assistant_imports_counts_check"],
      ] as const) {
        expect(await failure(q, sam(over)), Object.keys(over).join()).toMatch(new RegExp(constraint));
      }
      const ok = await assistantImport(q, {
        owner_user_id: SAM,
        source: "paste",
        raw_object_key: `org/${ACME}/imports/${SAM}/${randomUUID()}/raw`,
        raw_bytes: 2048,
        preview: JSON.stringify({ items: [] }),
        preview_hash: "a".repeat(64),
      });
      expect(ok).toMatchObject({ raw_bytes: "2048", item_count: 0, file_count: 0 });
      expect(ok.expires_at).not.toBeNull();
    });
  });

  it("an import file goes with its import and its memory file, and keeps a relative path and a version", async () => {
    await inTx(async (q) => {
      expect(await failure(q, () => importFile(q, IMP_ANA, { path: "" }))).toMatch(
        /assistant_import_files_path_check/,
      );
      expect(await failure(q, () => importFile(q, IMP_ANA, { path: "x".repeat(256) }))).toMatch(
        /assistant_import_files_path_check/,
      );
      expect(await failure(q, () => importFile(q, IMP_ANA, { version_written: 0 }))).toMatch(
        /assistant_import_files_version_check/,
      );
      await q("delete from app.assistant_imports where id = $1", [IMP_ANA]);
      expect(
        (await q("select count(*)::int as n from app.assistant_import_files where id = $1", [IMPF_ANA]))
          .rows[0].n,
      ).toBe(0);
    });
    await inTx(async (q) => {
      await q("delete from app.memory_files where id = $1", [FILE_ANA]);
      expect(
        (await q("select count(*)::int as n from app.assistant_import_files where id = $1", [IMPF_ANA]))
          .rows[0].n,
      ).toBe(0);
    });
  });

  it("a second pending proposal for the same (org, url_key) refused connector_proposals_pending_url_uq while an approved one does not block", async () => {
    await inTx(async (q) => {
      expect(
        await failure(q, () => proposal(q, { proposer_user_id: MIA, url: HOLDED_URL, url_key: HOLDED_URL })),
      ).toMatch(/connector_proposals_pending_url_uq/);
      // Factorial's proposal was approved: a new pending one of the same URL is allowed.
      expect(await failure(q, () => proposal(q, { url: FACTORIAL_URL, url_key: FACTORIAL_URL }))).toBeNull();
      // The same URL pending in another organization is that organization's own proposal.
      const fresh = (await proposal(q)).url_key as string;
      expect(
        await failure(q, () =>
          proposal(q, { organization_id: GLOBEX, proposer_user_id: LEO, url: fresh, url_key: fresh }),
        ),
      ).toBeNull();
    });
  });

  it("refuses a long note, reason or URL, an unknown source or status and an unknown auth hint shape", async () => {
    await inTx(async (q) => {
      const withdrawn = (over: Row) => () => proposal(q, { status: "withdrawn", ...over });
      for (const [over, constraint] of [
        [{ note: "n".repeat(281) }, "connector_proposals_note_len_check"],
        [{ reason: "r".repeat(281) }, "connector_proposals_reason_len_check"],
        [{ url: `https://a.example/${"u".repeat(2000)}` }, "connector_proposals_url_len_check"],
        [{ url_key: "" }, "connector_proposals_url_len_check"],
        [{ source: "clawhub" }, "connector_proposals_source_check"],
        [{ status: "open" }, "connector_proposals_status_check"],
        [{ auth_hint: '{"kind":"x"}' }, "connector_proposals_auth_hint_check"],
        [{ auth_hint: '{"kind":"oauth"}' }, "connector_proposals_auth_hint_check"],
        [{ auth_hint: '{"kind":"oauth","host":7}' }, "connector_proposals_auth_hint_check"],
        [{ auth_hint: '{"kind":"none"}' }, "connector_proposals_auth_hint_check"],
        [{ auth_hint: '{"kind":"unreachable","why":"x"}' }, "connector_proposals_auth_hint_check"],
        [{ auth_hint: '{"host":"app.holded.com"}' }, "connector_proposals_auth_hint_check"],
        [{ auth_hint: '{"kind":"none","tools":3,"secret":"x"}' }, "connector_proposals_auth_hint_check"],
        [{ auth_hint: '"oauth"' }, "connector_proposals_auth_hint_check"],
        [{ auth_hint: "[]" }, "connector_proposals_auth_hint_check"],
        [{ registry_name: "r".repeat(201) }, "connector_proposals_refs_len_check"],
      ] as const) {
        expect(await failure(q, withdrawn(over)), JSON.stringify(over).slice(0, 80)).toMatch(
          new RegExp(constraint),
        );
      }
      for (const hint of [
        '{"kind":"oauth","host":"app.holded.com"}',
        '{"kind":"none","tools":3}',
        '{"kind":"unreachable"}',
        null,
      ]) {
        expect(await failure(q, withdrawn({ auth_hint: hint })), String(hint)).toBeNull();
      }
      expect(await failure(q, withdrawn({ note: "n".repeat(280), reason: "r".repeat(280) }))).toBeNull();
      for (const source of ["registry", "directory", "url"]) {
        expect(await failure(q, withdrawn({ source })), source).toBeNull();
      }
      for (const status of ["pending", "approved", "rejected", "withdrawn", "expired"]) {
        expect(await failure(q, () => proposal(q, { status })), status).toBeNull();
      }
    });
  });

  it("a second bot account for (org, Finanzas, Holded) refused connector_accounts_bot_uq", async () => {
    await inTx(async (q) => {
      expect(await failure(q, () => botConnection(q))).toMatch(/connector_accounts_bot_uq/);
      expect(await failure(q, () => botConnection(q, { server_id: LEDGER }))).toMatch(
        /connector_accounts_mcp_server_fk/,
      );
      expect(await failure(q, () => botConnection(q, { agent_id: CAJA, server_id: FACTORIAL }))).toMatch(
        /connector_accounts_agent_fk/,
      );
      for (const [over, constraint] of [
        [{ status: "paused" }, "connector_accounts_status_ck"],
        [{ account_label: "x".repeat(201) }, "connector_accounts_lengths_ck"],
        [{ last_error: "e".repeat(65) }, "connector_accounts_lengths_ck"],
      ] as const) {
        expect(
          await failure(q, () => botConnection(q, { agent_id: NOVA, server_id: FACTORIAL, ...over })),
          Object.keys(over).join(),
        ).toMatch(new RegExp(constraint));
      }
      const pending = await botConnection(q, { agent_id: NOVA, server_id: FACTORIAL, status: "pending" });
      expect(pending).toMatchObject({ status: "pending", secret_id: null, scopes: [] });
    });
    // Deleting the server deletes its bot accounts; deleting a secret leaves the row without one.
    await inTx(async (q) => {
      await q("delete from app.mcp_servers where id = $1", [HOLDED]);
      expect(await ids(q, "app.connector_accounts", "server_id = $1", [HOLDED])).toEqual([]);
      expect(await ids(q, "app.connector_accounts", "organization_id = $1", [ACME])).toEqual([
        BC_FIN_FACTORIAL,
      ]);
    });
    await inTx(async (q) => {
      await q("delete from app.secrets where id = $1", [S_FIN_HOLDED]);
      const row = (await q("select secret_id from app.connector_accounts where id = $1", [BC_FIN_HOLDED]))
        .rows[0];
      expect(row).toEqual({ secret_id: null });
    });
  });

  it("memory_files.outside_content defaults false and revisions keep it", async () => {
    await inTx(async (q) => {
      expect(
        (await q("select outside_content from app.memory_files where id = $1", [FILE_ANA])).rows[0],
      ).toEqual({ outside_content: false });
      const file = await insert(q, "app.memory_files", {
        organization_id: ACME,
        scope_id: SCOPE_ANA,
        path: "notes.md",
        content: "# Notes\n",
        bytes: 8,
        updated_by_kind: "user",
        updated_by_id: ANA,
      });
      expect(file.outside_content).toBe(false);
      const revision = (over: Row) =>
        insert(q, "app.memory_file_revisions", {
          organization_id: ACME,
          file_id: file.id,
          scope_id: SCOPE_ANA,
          op: "create",
          path: "notes.md",
          content: "# Notes\n",
          author_kind: "user",
          author_id: ANA,
          ...over,
        });
      expect((await revision({ version: 1 })).outside_content).toBe(false);
      const flagged = await revision({ version: 2, op: "update", outside_content: true });
      expect(flagged.outside_content).toBe(true);
      await q(
        "update app.memory_files set outside_content = true, content = 'x', version = 2 where id = $1",
        [file.id],
      );
      expect(
        (await q("select outside_content from app.memory_file_revisions where id = $1", [flagged.id]))
          .rows[0],
      ).toEqual({ outside_content: true });
      expect(
        (await q("select outside_content from app.memory_files where id = $1", [file.id])).rows[0],
      ).toEqual({ outside_content: true });
    });
  });

  it("message_cards_kind_check accepts profile, connector_offer, connector_setup", async () => {
    await inTx(async (q) => {
      const card = async (kind: string) => {
        const m = await insert(q, "app.messages", {
          organization_id: ACME,
          conversation_id: CHANNEL,
          seq: 100 + Math.floor(Math.random() * 1_000_000),
          author_kind: "agent",
          author_id: FINANZAS,
          body: "card",
        });
        return insert(q, "app.message_cards", {
          message_id: m.id,
          organization_id: ACME,
          conversation_id: CHANNEL,
          agent_id: FINANZAS,
          kind,
          title: "Card",
          status: "info",
        });
      };
      // 07.41 (D-03): the connect card too.
      for (const kind of ["profile", "connector_offer", "connector_setup", "connect"]) {
        expect(await failure(q, () => card(kind)), kind).toBeNull();
      }
      expect(await failure(q, () => card("onboarding"))).toMatch(/message_cards_kind_check/);
    });
  });

  it("the origin, card, notice, mute, link and agent-chat-origin checks accept exactly the § 3.1 lists", async () => {
    const origins = [
      "automation",
      "automation_item",
      "chat_open",
      "consult",
      "import",
      "mention",
      "onboarding",
      "question_answer",
      "reply_mode",
      "task",
      "work_session",
      "workspace_mcp",
      // ADR-0151: a colleague's request.
      "person_request",
    ].sort();
    expect(await checkLiterals("app.messages", "messages_origin_kind_check")).toEqual(origins);
    expect(await checkLiterals("app.agent_turns", "agent_turns_origin_kind_check")).toEqual(origins);
    expect(await checkLiterals("app.message_cards", "message_cards_kind_check")).toEqual(
      [
        "work_zone",
        "approval",
        "report",
        "artifact",
        "automation",
        "deployment",
        "pr",
        "generic",
        "browser",
        "task",
        "hr",
        "question",
        "profile",
        "connector_offer",
        "connector_setup",
        // Phase 07.27 (D-12) widened the list once more.
        "skill_draft",
        "work_project",
        "work_project_update",
        "mini_app_draft",
        "mini_app",
        // Phase 07.41 (D-03): the connect card, one kind for its five widgets.
        "connect",
        // Phase 07.45 (D-25, D-36): the skill suggestion card.
        "skill_suggestion",
        // Phase 34 (ADR-0145): the personal WhatsApp card (offer, link, chats, follow-up and send widgets).
        "whatsapp",
        // ADR-0151: a colleague's request, and what the person allows them.
        "person_request",
        "person_trust",
        // ADR-0185: connects a computer or chooses a folder on it.
        "computer",
      ].sort(),
    );
    /** Phase 07.27 (D-46): the four skill kinds, all mutable, appended after 07.26's. */
    const skillNoticeKinds = [
      "skill.offered",
      "skill.required",
      "skill.review_requested",
      "skill.review_decided",
    ];
    const newNoticeKinds = [
      "onboarding.paused",
      "connector.proposed",
      "connector.approved",
      "connector.rejected",
      "connector.expired",
      "connections.advanced_requested",
      "work_session.scratch_expiring",
      "messaging.assigned",
      "meeting.due",
      "usage.budget",
      "work_session.follow",
    ];
    expect(await checkLiterals("app.notices", "notices_kind_check")).toEqual(
      [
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
        "approval.waiting",
        // ADR-0154: a kind nobody can mute, so it is not in the mutes check below.
        "work_session.host_request",
        ...newNoticeKinds,
        ...skillNoticeKinds,
      ].sort(),
    );
    expect(await checkLiterals("app.notices", "notices_kind_check")).toHaveLength(31);
    expect(await checkLiterals("app.notice_mutes", "notice_mutes_kind_check")).toEqual(
      [
        "agent.notice",
        "automation.run_failed",
        "automation.paused",
        "automation.budget_hit",
        "automation.model_refused",
        "automation.done",
        "task.finished",
        "task.stopped",
        "system.agent_chat_opened",
        ...newNoticeKinds,
        ...skillNoticeKinds,
      ].sort(),
    );
    expect(await checkLiterals("app.agent_chats", "agent_chats_origin_kind_check")).toEqual([
      "automation",
      "chat_open",
      "dm",
      "human",
      "import",
      "person",
    ]);

    await inTx(async (q) => {
      const notice = (over: Row) =>
        insert(q, "app.notices", {
          organization_id: ACME,
          user_id: SAM,
          kind: "connector.proposed",
          source: "system",
          title: "Ana proposed Holded",
          ...over,
        });
      expect(
        await failure(q, () => notice({ link_kind: "connector_proposal", link_ref_id: PROP_ANA })),
      ).toBeNull();
      expect(
        await failure(q, () =>
          notice({ kind: "connector.approved", link_kind: "connector", link_ref_id: HOLDED }),
        ),
      ).toBeNull();
      expect(
        await failure(q, () =>
          notice({ link_kind: "connector_proposal", link_ref_id: PROP_ANA, link_conversation_id: CHANNEL }),
        ),
      ).toMatch(/notices_link_check/);
      expect(await failure(q, () => notice({ link_kind: "connector" }))).toMatch(/notices_link_check/);
      expect(await failure(q, () => notice({ kind: "onboarding.paused", user_id: ANA }))).toBeNull();
      for (const kind of newNoticeKinds) {
        expect(
          await failure(q, () =>
            insert(q, "app.notice_mutes", { organization_id: ACME, user_id: MIA, kind }),
          ),
          kind,
        ).toBeNull();
      }

      const chat = async (originRef: string | null) => {
        const conv = randomUUID();
        await q(
          "insert into app.conversations (id, organization_id, kind, visibility, created_by) values ($1, $2, 'agent_chat', 'private', $3)",
          [conv, ACME, ANA],
        );
        return insert(q, "app.agent_chats", {
          conversation_id: conv,
          organization_id: ACME,
          agent_id: NOVA,
          owner_user_id: ANA,
          title: "Imported from ChatGPT",
          title_source: "auto",
          emoji: "inbox",
          origin_kind: "import",
          origin_ref: originRef,
        });
      };
      expect(await failure(q, () => chat(null))).toMatch(/agent_chats_origin_ref_check/);
      expect(await failure(q, () => chat(IMP_ANA))).toBeNull();
    });
  });

  it("owner tables: only the owner reads or writes a row; nobody truncates them", async () => {
    const owned: Array<[string, string]> = [
      ["agent_onboarding", ONB_ANA],
      ["assistant_imports", IMP_ANA],
      ["assistant_import_files", IMPF_ANA],
    ];
    for (const [table] of owned) {
      expect(await policies(table), table).toEqual([
        `${table}_owner_only:permissive`,
        `${table}_owner_restrict:restrictive`,
        "tenant_isolation:permissive",
      ]);
    }
    for (const [table, row] of owned) {
      expect(await asApp(ACME, ANA, (q) => ids(q, `app.${table}`)), `${table} Ana`).toEqual([row]);
      for (const [org, as, who] of [
        [ACME, MIA, "Mia"],
        [ACME, SAM, "the admin Sam"],
        [ACME, null, "a user-less session"],
        [GLOBEX, LEO, "Leo in Globex"],
        [GLOBEX, null, "Globex user-less"],
        [GLOBEX, ANA, "Ana's own id in Globex"],
      ] as const) {
        expect(
          await asApp(org, as, (q) => ids(q, `app.${table}`, "organization_id = $1", [ACME])),
          `${table} ${who}`,
        ).toEqual([]);
      }
    }
    // Leo reads his own Globex rows; Ana's id there reads none of them.
    expect(await asApp(GLOBEX, LEO, (q) => ids(q, "app.agent_onboarding"))).toEqual([ONB_LEO]);
    expect(await asApp(GLOBEX, ANA, (q) => ids(q, "app.agent_onboarding"))).toEqual([]);

    await asApp(ACME, ANA, async (q) => {
      // Ana cannot write a row in Mia's name, take hers over, or touch anyone else's.
      expect(await failure(q, () => onboarding(q, { owner_user_id: MIA }))).toMatch(/row-level security/);
      expect(await failure(q, () => assistantImport(q, { owner_user_id: MIA }))).toMatch(
        /row-level security/,
      );
      expect(await failure(q, () => importFile(q, IMP_ANA, { owner_user_id: MIA }))).toMatch(
        /row-level security/,
      );
      expect(
        await failure(q, () =>
          q("update app.agent_onboarding set owner_user_id = $1 where id = $2", [MIA, ONB_ANA]),
        ),
      ).toMatch(/row-level security/);
      // In Globex she writes nothing in Leo's name either.
      await actAs(q, GLOBEX, ANA);
      expect(
        await failure(q, () =>
          onboarding(q, {
            organization_id: GLOBEX,
            agent_id: CAJA,
            owner_user_id: LEO,
            conversation_id: CAJA_DM,
          }),
        ),
      ).toMatch(/row-level security/);
      expect((await q("delete from app.assistant_imports where id = $1", [IMP_LEO])).rowCount).toBe(0);
    });
    await asApp(ACME, MIA, async (q) => {
      expect((await q("update app.agent_onboarding set turns = 5 where id = $1", [ONB_ANA])).rowCount).toBe(
        0,
      );
      expect((await q("delete from app.assistant_import_files where id = $1", [IMPF_ANA])).rowCount).toBe(0);
      // Her own rows are hers.
      expect(await failure(q, () => onboarding(q, { owner_user_id: MIA }))).toBeNull();
    });
  });

  it("a proposal is its proposer's; the admin reads the organization's only through connector_proposals_for_admin", async () => {
    expect(await policies("connector_proposals")).toEqual([
      "connector_proposals_proposer_only:restrictive",
      "tenant_isolation:permissive",
    ]);
    expect(await asApp(ACME, ANA, (q) => ids(q, "app.connector_proposals"))).toEqual([PROP_ANA]);
    expect(await asApp(ACME, MIA, (q) => ids(q, "app.connector_proposals"))).toEqual([PROP_MIA]);
    expect(await asApp(ACME, SAM, (q) => ids(q, "app.connector_proposals"))).toEqual([]);
    expect(await asApp(ACME, null, (q) => ids(q, "app.connector_proposals"))).toEqual([]);
    expect(await asApp(GLOBEX, ANA, (q) => ids(q, "app.connector_proposals"))).toEqual([]);
    expect(await asApp(GLOBEX, LEO, (q) => ids(q, "app.connector_proposals"))).toEqual([PROP_LEO]);

    const forAdmin = (q: Q, status: string | null) =>
      q("select id, organization_id, status from app.connector_proposals_for_admin($1)", [status]).then((r) =>
        r.rows.map((x) => x.id as string).sort(),
      );
    expect(await asApp(ACME, SAM, (q) => forAdmin(q, null))).toEqual([PROP_ANA, PROP_MIA].sort());
    expect(await asApp(ACME, SAM, (q) => forAdmin(q, "pending"))).toEqual([PROP_ANA]);
    expect(await asApp(ACME, SAM, (q) => forAdmin(q, "rejected"))).toEqual([]);
    // In Globex the same call returns Globex's rows, never Acme's; without a tenant it returns nothing.
    expect(await asApp(GLOBEX, LEO, (q) => forAdmin(q, null))).toEqual([PROP_LEO]);
    await app.query("begin");
    try {
      expect(await forAdmin((text, values) => app.query(text, values), null)).toEqual([]);
    } finally {
      await app.query("rollback");
    }

    await asApp(ACME, MIA, async (q) => {
      // Mia cannot propose in Ana's name, withdraw Ana's, or see it by id.
      expect(await failure(q, () => proposal(q))).toMatch(/row-level security/);
      expect(
        (await q("update app.connector_proposals set status = 'withdrawn' where id = $1", [PROP_ANA]))
          .rowCount,
      ).toBe(0);
      expect(await failure(q, () => proposal(q, { proposer_user_id: MIA }))).toBeNull();
    });
  });

  it("a bot account is readable by every member of its organization and by nobody outside it", async () => {
    // The owner-only restriction binds member custody alone: a bot's account stays tenant-readable.
    expect(await policies("connector_accounts")).toEqual([
      "personal_owner_only:restrictive",
      "tenant_isolation:permissive",
    ]);
    const acme = [BC_FIN_HOLDED, BC_NOVA_HOLDED, BC_FIN_FACTORIAL].sort();
    for (const as of [ANA, MIA, SAM, null]) {
      expect(
        await asApp(ACME, as, (q) => ids(q, "app.connector_accounts", "custody = 'bot'")),
        String(as),
      ).toEqual(acme);
    }
    for (const as of [LEO, ANA, null]) {
      expect(
        await asApp(GLOBEX, as, (q) => ids(q, "app.connector_accounts", "organization_id = $1", [ACME])),
        String(as),
      ).toEqual([]);
    }
    await asApp(GLOBEX, LEO, async (q) => {
      expect(await failure(q, () => botConnection(q, { agent_id: NOVA, server_id: FACTORIAL }))).toMatch(
        /row-level security/,
      );
    });
  });

  it("the app role never truncates any of the five tables", async () => {
    for (const table of [
      "agent_onboarding",
      "assistant_imports",
      "assistant_import_files",
      "connector_proposals",
      "connector_accounts",
    ]) {
      await asApp(ACME, ANA, async (q) => {
        expect(await failure(q, () => q(`truncate app.${table} cascade`)), table).toMatch(
          /permission denied/,
        );
      });
    }
  });

  it("the five functions are SECURITY DEFINER with a fixed search_path, owned by the migrator, executable by ocw_app only", async () => {
    const res = await db.query(
      `select p.proname, p.prosecdef, p.provolatile as volatility, pg_get_userbyid(p.proowner) as owner, p.proconfig,
              pg_get_function_identity_arguments(p.oid) as args, pg_get_function_result(p.oid) as result,
              has_function_privilege('ocw_app', p.oid, 'execute') as app,
              has_function_privilege('ocw_auth', p.oid, 'execute') as auth,
              has_function_privilege('public', p.oid, 'execute') as public
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'app'
          and p.proname in ('connector_proposals_for_admin', 'clear_connector_accounts', 'expire_onboarding',
                            'due_assistant_import_sweeps', 'expire_connector_proposals')
        order by 1`,
    );
    // The two readers are STABLE (they cannot write a row); the clearing and the two expiries are VOLATILE.
    const fn = (proname: string, args: string, result: string) => ({
      proname,
      prosecdef: true,
      volatility: ["connector_proposals_for_admin", "due_assistant_import_sweeps"].includes(proname)
        ? "s"
        : "v",
      owner: "ocw_migrator",
      proconfig: ["search_path=pg_catalog, pg_temp"],
      args,
      result,
      app: true,
      auth: false,
      public: false,
    });
    expect(res.rows).toEqual([
      fn(
        "clear_connector_accounts",
        "p_server uuid, p_agent uuid, p_custodies text[]",
        "TABLE(secret_id uuid)",
      ),
      fn("connector_proposals_for_admin", "p_status text", "SETOF app.connector_proposals"),
      fn(
        "due_assistant_import_sweeps",
        "p_now timestamp with time zone",
        "TABLE(organization_id uuid, owner_user_id uuid, id uuid, kind text)",
      ),
      fn(
        "expire_connector_proposals",
        "p_now timestamp with time zone",
        "TABLE(organization_id uuid, id uuid, proposer_user_id uuid, url text)",
      ),
      fn(
        "expire_onboarding",
        "p_now timestamp with time zone",
        "TABLE(organization_id uuid, id uuid, agent_id uuid, owner_user_id uuid, conversation_id uuid)",
      ),
    ]);
  });

  it("clear_connector_accounts (bot custody) deletes the caller's organization's bot accounts by server or bot and returns their secrets", async () => {
    const clear = (q: Q, server: string | null, agent: string | null) =>
      q("select secret_id from app.clear_connector_accounts($1, $2, '{bot}')", [server, agent]).then((r) =>
        r.rows.map((x) => x.secret_id as string).sort(),
      );
    const bots = (q: Q) => ids(q, "app.connector_accounts", "custody = 'bot'");
    await asApp(ACME, SAM, async (q) => {
      expect(await clear(q, HOLDED, null)).toEqual([S_FIN_HOLDED, S_NOVA_HOLDED].sort());
      expect(await bots(q)).toEqual([BC_FIN_FACTORIAL]);
      // Globex's account is untouched.
      await actAs(q, GLOBEX, LEO);
      expect(await bots(q)).toEqual([BC_CAJA_LEDGER]);
    });
    await asApp(ACME, SAM, async (q) => {
      expect(await clear(q, null, FINANZAS)).toEqual([S_FIN_HOLDED, S_FIN_FACTORIAL].sort());
      expect(await bots(q)).toEqual([BC_NOVA_HOLDED]);
    });
    await asApp(ACME, SAM, async (q) => {
      // Both keys narrow; a row whose secret is already gone clears without returning a null id.
      await q("update app.connector_accounts set secret_id = null where id = $1", [BC_FIN_FACTORIAL]);
      expect(await clear(q, FACTORIAL, NOVA)).toEqual([]);
      expect(await clear(q, FACTORIAL, FINANZAS)).toEqual([]);
      expect(await bots(q)).toEqual([BC_FIN_HOLDED, BC_NOVA_HOLDED].sort());
      expect(await failure(q, () => clear(q, null, null))).toMatch(/clear_connector_accounts_needs_a_key/);
    });
    await asApp(GLOBEX, LEO, async (q) => {
      expect(await clear(q, HOLDED, null)).toEqual([]);
      expect(await clear(q, null, FINANZAS)).toEqual([]);
    });
    // Nothing above committed: every account is still there.
    expect(
      (await db.query("select count(*)::int as n from app.connector_accounts where custody = 'bot'")).rows[0]
        .n,
    ).toBe(4);
  });

  it("expire_onboarding skips the idle running interviews across organizations, once, and returns ids only", async () => {
    await asApp(ACME, ANA, async (q) => {
      await q("update app.agent_onboarding set last_turn_at = now() - interval '15 days' where id = $1", [
        ONB_ANA,
      ]);
      await actAs(q, ACME, MIA);
      const fresh = await onboarding(q, { owner_user_id: MIA, last_turn_at: at(-1 * DAY) });
      const neverTalked = await onboarding(q, {
        agent_id: FINANZAS,
        owner_user_id: MIA,
        started_at: at(-13 * DAY),
      });
      await actAs(q, GLOBEX, LEO);
      await q("update app.agent_onboarding set last_turn_at = now() - interval '20 days' where id = $1", [
        ONB_LEO,
      ]);

      const expired = (await q("select * from app.expire_onboarding(null)")).rows;
      expect(expired.sort((a, b) => String(a.id).localeCompare(String(b.id)))).toEqual(
        [
          {
            organization_id: ACME,
            id: ONB_ANA,
            agent_id: NOVA,
            owner_user_id: ANA,
            conversation_id: NOVA_DM,
          },
          {
            organization_id: GLOBEX,
            id: ONB_LEO,
            agent_id: CAJA,
            owner_user_id: LEO,
            conversation_id: CAJA_DM,
          },
        ].sort((a, b) => a.id.localeCompare(b.id)),
      );
      expect((await q("select * from app.expire_onboarding(null)")).rows).toEqual([]);
      expect((await q("select status from app.agent_onboarding where id = $1", [ONB_LEO])).rows).toEqual([
        { status: "skipped" },
      ]);
      await actAs(q, ACME, MIA);
      expect((await q("select id, status from app.agent_onboarding order by id")).rows).toEqual(
        [
          { id: fresh.id, status: "running" },
          { id: neverTalked.id, status: "running" },
        ].sort((a, b) => String(a.id).localeCompare(String(b.id))),
      );
      await actAs(q, ACME, ANA);
      expect((await q("select status from app.agent_onboarding where id = $1", [ONB_ANA])).rows).toEqual([
        { status: "skipped" },
      ]);
    });
    // A done or skipped interview is never touched, whatever its age.
    await inTx(async (q) => {
      const old = { started_at: at(-40 * DAY), last_turn_at: at(-30 * DAY) };
      await onboarding(q, {
        agent_id: FINANZAS,
        owner_user_id: SAM,
        status: "done",
        completed_at: at(-30 * DAY),
        ...old,
      });
      await onboarding(q, { agent_id: FINANZAS, owner_user_id: ANA, status: "skipped", ...old });
      expect((await q("select * from app.expire_onboarding(null)")).rows).toEqual([]);
      expect(
        (await q("select status from app.agent_onboarding where agent_id = $1 order by status", [FINANZAS]))
          .rows,
      ).toEqual([{ status: "done" }, { status: "skipped" }]);
    });
  });

  it("due_assistant_import_sweeps lists raw objects, stale previews and old file lists across organizations, and changes nothing", async () => {
    await asApp(ACME, ANA, async (q) => {
      const rawKey = (id: string, org = ACME, user = ANA) => `org/${org}/imports/${user}/${id}/raw`;
      const oldRaw = randomUUID();
      await assistantImport(q, {
        id: oldRaw,
        raw_object_key: rawKey(oldRaw),
        created_at: at(-25 * 3_600_000),
        parsed_at: at(-25 * 3_600_000),
      });
      const youngRaw = randomUUID();
      await assistantImport(q, {
        id: youngRaw,
        raw_object_key: rawKey(youngRaw),
        created_at: at(-3_600_000),
      });
      const stale = (await assistantImport(q, { created_at: at(-8 * DAY), parsed_at: at(-8 * DAY) }))
        .id as string;
      const fresh = (await assistantImport(q, { created_at: at(-8 * DAY), parsed_at: at(-6 * DAY) }))
        .id as string;
      const appliedNoFiles = (await assistantImport(q, { status: "applied", applied_at: at(-31 * DAY) })).id;
      await actAs(q, GLOBEX, LEO);
      const oldFiles = (
        await assistantImport(q, {
          organization_id: GLOBEX,
          agent_id: CAJA,
          owner_user_id: LEO,
          status: "applied",
          applied_at: at(-31 * DAY),
          created_at: at(-31 * DAY),
        })
      ).id as string;
      await importFile(q, oldFiles, {
        organization_id: GLOBEX,
        owner_user_id: LEO,
        memory_file_id: FILE_LEO,
        scope_id: SCOPE_LEO,
      });

      // Every import of both owners, read through each owner's own lens (the transaction's rows included).
      const snapshot = async () => {
        const rows: Row[] = [];
        for (const [org, owner] of [
          [ACME, ANA],
          [GLOBEX, LEO],
        ] as const) {
          await actAs(q, org, owner);
          rows.push(
            ...(
              await q(
                "select id, status, updated_at, raw_object_key, preview from app.assistant_imports order by id",
              )
            ).rows,
          );
        }
        return rows;
      };
      const before = await snapshot();
      expect(before.length).toBe(8);
      const due = (await q("select * from app.due_assistant_import_sweeps(null)")).rows;
      expect(due.map((r) => `${r.kind}:${r.id}`).sort()).toEqual(
        [`raw:${oldRaw}`, `preview:${stale}`, `files:${oldFiles}`].sort(),
      );
      expect(due.find((r) => r.id === oldFiles)).toEqual({
        organization_id: GLOBEX,
        owner_user_id: LEO,
        id: oldFiles,
        kind: "files",
      });
      expect(due.find((r) => r.id === oldRaw)).toMatchObject({ organization_id: ACME, owner_user_id: ANA });
      for (const notDue of [youngRaw, fresh, appliedNoFiles, IMP_ANA, IMP_LEO]) {
        expect(
          due.some((r) => r.id === notDue),
          String(notDue),
        ).toBe(false);
      }
      expect(await snapshot()).toEqual(before);
    });
  });

  it("expire_connector_proposals expires the pending proposals past their date across organizations", async () => {
    await asApp(ACME, ANA, async (q) => {
      const old = (await proposal(q, { expires_at: at(-60_000) })).id as string;
      const fresh = (await proposal(q, { expires_at: at(DAY) })).id as string;
      const approved = (await proposal(q, { status: "approved", expires_at: at(-DAY) })).id as string;
      await actAs(q, GLOBEX, LEO);
      const leoUrl = "https://mcp.leo.example/mcp";
      const leoOld = (
        await proposal(q, {
          organization_id: GLOBEX,
          proposer_user_id: LEO,
          url: leoUrl,
          url_key: leoUrl,
          expires_at: at(-DAY),
        })
      ).id as string;

      const expired = (await q("select * from app.expire_connector_proposals(null)")).rows;
      expect(expired.map((r) => r.id).sort()).toEqual([old, leoOld].sort());
      expect(expired.find((r) => r.id === leoOld)).toEqual({
        organization_id: GLOBEX,
        id: leoOld,
        proposer_user_id: LEO,
        url: leoUrl,
      });
      expect((await q("select * from app.expire_connector_proposals(null)")).rows).toEqual([]);
      const status = async (id: string) =>
        (await db.query("select status from app.connector_proposals where id = $1", [id])).rows[0]?.status;
      // The migrator's own connection sees committed rows only: check the flips through Ana's lens.
      await actAs(q, ACME, ANA);
      const mine = (await q("select id, status from app.connector_proposals order by id")).rows;
      expect(mine).toEqual(
        [
          { id: PROP_ANA, status: "pending" },
          { id: old, status: "expired" },
          { id: fresh, status: "pending" },
          { id: approved, status: "approved" },
        ].sort((a, b) => a.id.localeCompare(b.id)),
      );
      expect(await status(PROP_ANA)).toBe("pending");
    });
  });
});

describe("card-kind parity with @ocw/contracts (runs at the W1 wave merge)", () => {
  it("message_cards_kind_check equals AgentCardKind", async () => {
    expect(await checkLiterals("app.message_cards", "message_cards_kind_check")).toEqual(
      [...AgentCardKind.options].sort(),
    );
  });
});
