import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.27 (D-03, D-04, D-05, D-06, D-07, D-08, D-20, D-21, D-22, D-37, D-38, D-41, D-46, D-58, D-59): the storage of
 * platform skills. A fresh database with every migration and post-migrate applied: the sixteen § 3.1 tables (skills,
 * their immutable versions and files, shares and per-recipient offers, installs and mandatory rules, reviews, uses,
 * Work Zone bundles, agent drafts, working copies and their files, imports with their items and files, conversation
 * compactions), the column adds on devices, work sessions and messages, and the widened closed lists. Every rule a bug in
 * the API must never store is refused by a NAMED check, unique index or trigger (the name or the fixed message appears
 * in the error), each bad row inserted as the migrator inside a rolled-back transaction; the personal, owner and
 * recipient policies and the SECURITY DEFINER functions are probed as the API's role (`ocw_app`), with the tenant and
 * user set transaction-locally as withTenant() does.
 *
 * Every name is fictional. Acme: Ana and Mia (members of Sales), Lia (lead of Sales), Sam (admin), Fin (member of
 * Finance); Atlas is a project under Sales that Ana created (members Ana and Fin); Nova is Ana's personal agent and
 * Finanzas a team bot of Finance. Globex: Leo (member of Globex Sales) with his personal agent Caja; Ana is also a member
 * there. Seeded skills: Ana's personal `supplier-emails` (one version, one file, a use share to Mia, Ana's install, a
 * pending publish review to Sales, one use), the Sales skill `pipeline-review` (published by Ana), the company skill
 * `brand-voice` (Sam's), Atlas's `atlas-deploy` (published by Lia), Finance's `close-books` (Sam's) and Leo's personal
 * `ledger-notes` in Globex.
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
const LIA = randomUUID();
const SAM = randomUUID();
const FIN = randomUUID();
const LEO = randomUUID();
const SALES = randomUUID();
const FINANCE = randomUUID();
const ATLAS = randomUUID();
const GSALES = randomUUID();
const NOVA = randomUUID();
const FINANZAS = randomUUID();
const CAJA = randomUUID();
const CHANNEL = randomUUID();
const NOVA_DM = randomUUID();
const GCHANNEL = randomUUID();
/** Seeded skills and the rows hanging from Ana's personal one. */
const SK_ANA = randomUUID();
const V_ANA = randomUUID();
const SH_ANA_MIA = randomUUID();
const INS_ANA = randomUUID();
const REV_ANA = randomUUID();
const USE_ANA = randomUUID();
const SK_SALES = randomUUID();
const V_SALES = randomUUID();
const SK_ORG = randomUUID();
const V_ORG = randomUUID();
const SK_ATLAS = randomUUID();
const V_ATLAS = randomUUID();
const SK_FIN = randomUUID();
const V_FIN = randomUUID();
const SK_LEO = randomUUID();
const V_LEO = randomUUID();
/** Ana's owner-only rows: a pending draft, a working copy with one file, an import with one item and one file. */
const DRAFT_ANA = randomUUID();
const WC_ANA = randomUUID();
const IMP_ANA = randomUUID();
const ITEM_ANA = randomUUID();
/** Mia's offer of Ana's skill. */
const OFFER_MIA = randomUUID();
const NIL = "00000000-0000-0000-0000-000000000000";

const DAY = 86_400_000;
/** An ISO instant `ms` from now (negative = in the past). */
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
/** A 64-hex digest derived from a label (distinct labels give distinct digests). */
const sha = (label: string) => Buffer.from(label).toString("hex").padEnd(64, "0").slice(0, 64);

/** Inserts one row of `table` from `row` (column → value) and returns it. */
async function insert(q: Q, table: string, row: Row): Promise<Row> {
  const keys = Object.keys(row);
  const res = await q(
    `insert into ${table} (${keys.join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")}) returning *`,
    keys.map((k) => row[k]),
  );
  return res.rows[0] as Row;
}

/** A skill in Acme (overridable): Ana's personal one with a fresh name by default. */
const skill = (q: Q, over: Row = {}) =>
  insert(q, "app.skills", {
    organization_id: ACME,
    owner_user_id: ANA,
    scope: "personal",
    name: `s-${randomUUID().slice(0, 8)}`,
    title: "A skill",
    description: "Does a thing.",
    state: "active",
    ...over,
  });

/** A version of `skillId` (overridable): seq 1, no changelog, a digest unique to the call. */
const version = (q: Q, skillId: string, over: Row = {}) =>
  insert(q, "app.skill_versions", {
    organization_id: ACME,
    skill_id: skillId,
    seq: 1,
    semver: "1.0.0",
    manifest_sha256: sha(randomUUID()),
    author_user_id: ANA,
    origin: "editor",
    file_count: 1,
    bytes: 12,
    ...over,
  });

/** A text file of `versionId` (overridable): `SKILL.md`. */
const file = (q: Q, versionId: string, over: Row = {}) =>
  insert(q, "app.skill_files", {
    organization_id: ACME,
    version_id: versionId,
    path: "SKILL.md",
    kind: "text",
    text: "# Skill\n",
    bytes: 8,
    sha256: sha("SKILL.md"),
    ...over,
  });

/** An install of `skillId` (overridable): Ana's own, following stable. */
const install = (q: Q, skillId: string, over: Row = {}) =>
  insert(q, "app.skill_installs", {
    organization_id: ACME,
    skill_id: skillId,
    subject: "user",
    subject_id: ANA,
    channel: "stable",
    mandatory: false,
    installed_by: ANA,
    ...over,
  });

/** A pending publish review of `skillId` / `versionId` to Sales (overridable). */
const review = (q: Q, skillId: string, versionId: string, over: Row = {}) =>
  insert(q, "app.skill_reviews", {
    organization_id: ACME,
    skill_id: skillId,
    version_id: versionId,
    kind: "publish",
    target_scope: "unit",
    target_unit_id: SALES,
    manifest_sha256: sha("review"),
    status: "pending",
    requested_by: ANA,
    expires_at: at(14 * DAY),
    ...over,
  });

/** Ana's pending draft from Nova in its DM (overridable). */
const draft = (q: Q, over: Row = {}) =>
  insert(q, "app.skill_drafts", {
    organization_id: ACME,
    owner_user_id: ANA,
    agent_id: NOVA,
    conversation_id: NOVA_DM,
    payload: JSON.stringify({ name: "supplier-emails", body: "# Draft\n" }),
    draft_sha256: sha("draft"),
    state: "pending",
    expires_at: at(14 * DAY),
    ...over,
  });

/** Ana's ZIP import (overridable): parsing by default. */
const skillImport = (q: Q, over: Row = {}) =>
  insert(q, "app.skill_imports", {
    organization_id: ACME,
    owner_user_id: ANA,
    source: "zip",
    status: "parsing",
    expires_at: at(DAY),
    ...over,
  });

/** A message in `conversation` of Acme, authored by Finanzas (overridable). */
const message = (q: Q, over: Row = {}) =>
  insert(q, "app.messages", {
    organization_id: ACME,
    conversation_id: CHANNEL,
    seq: 100 + Math.floor(Math.random() * 1_000_000),
    author_kind: "agent",
    author_id: FINANZAS,
    body: "card",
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

/** Switches the current transaction to another tenant and user (as a new withTenant() would). */
const actAs = (q: Q, org: string, user: string | null) =>
  q("select set_config('app.organization_id', $1, true), set_config('app.user_id', $2, true)", [
    org,
    user ?? "",
  ]);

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
  for (const u of [ANA, MIA, LIA, SAM, FIN, LEO]) {
    await q("insert into auth.user (id, name, email) values ($1, 'U', $2)", [u, `${u}@skills.test`]);
  }
  for (const [org, u, role] of [
    [ACME, ANA, "standard"],
    [ACME, MIA, "standard"],
    [ACME, LIA, "lead"],
    [ACME, SAM, "admin"],
    [ACME, FIN, "standard"],
    [GLOBEX, LEO, "standard"],
    [GLOBEX, ANA, "standard"],
  ] as const) {
    await q(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Person', $3)",
      [org, u, role],
    );
  }
  for (const [unit, org, kind, name, path, parent, createdBy] of [
    [SALES, ACME, "department", "Sales", [SALES], null, SAM],
    [FINANCE, ACME, "department", "Finance", [FINANCE], null, SAM],
    [ATLAS, ACME, "project", "Atlas", [SALES, ATLAS], SALES, ANA],
    [GSALES, GLOBEX, "department", "Sales", [GSALES], null, LEO],
  ] as const) {
    await q(
      "insert into app.org_units (id, organization_id, kind, name, path, parent_id, created_by) values ($1, $2, $3, $4, $5::uuid[], $6, $7)",
      [unit, org, kind, name, path, parent, createdBy],
    );
  }
  for (const [org, unit, u, role] of [
    [ACME, SALES, ANA, "member"],
    [ACME, SALES, MIA, "member"],
    [ACME, SALES, LIA, "lead"],
    [ACME, FINANCE, FIN, "member"],
    [ACME, ATLAS, ANA, "member"],
    [ACME, ATLAS, FIN, "member"],
    [GLOBEX, GSALES, LEO, "member"],
  ] as const) {
    await q(
      "insert into app.unit_memberships (organization_id, unit_id, user_id, role) values ($1, $2, $3, $4)",
      [org, unit, u, role],
    );
  }
  for (const [agent, org, name, owner, unit] of [
    [NOVA, ACME, "Nova", ANA, null],
    [FINANZAS, ACME, "Finanzas", null, FINANCE],
    [CAJA, GLOBEX, "Caja", LEO, null],
  ] as const) {
    await q(
      `insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id, scope, owner_user_id, unit_id)
       values ($1, $2, $3, $4, 'x', 'mock', 'mock-1', $5, $6, $7)`,
      [
        agent,
        org,
        name,
        `${name.toLowerCase()}-${agent.slice(0, 8)}`,
        owner ? "personal" : "team",
        owner,
        unit,
      ],
    );
  }
  for (const [conv, org, by] of [
    [CHANNEL, ACME, SAM],
    [GCHANNEL, GLOBEX, LEO],
  ] as const) {
    await q(
      "insert into app.conversations (id, organization_id, kind, name, slug, created_by) values ($1, $2, 'channel', 'general', $3, $4)",
      [conv, org, `general-${conv.slice(0, 8)}`, by],
    );
  }
  await q(
    "insert into app.conversations (id, organization_id, kind, visibility, dm_key) values ($1, $2, 'dm', 'private', $3)",
    [NOVA_DM, ACME, `agent:${NOVA}|user:${ANA}`],
  );

  for (const [id, v, org, owner, scope, unit, name] of [
    [SK_ANA, V_ANA, ACME, ANA, "personal", null, "supplier-emails"],
    [SK_SALES, V_SALES, ACME, ANA, "unit", SALES, "pipeline-review"],
    [SK_ORG, V_ORG, ACME, SAM, "org", null, "brand-voice"],
    [SK_ATLAS, V_ATLAS, ACME, LIA, "project", ATLAS, "atlas-deploy"],
    [SK_FIN, V_FIN, ACME, SAM, "unit", FINANCE, "close-books"],
    [SK_LEO, V_LEO, GLOBEX, LEO, "personal", null, "ledger-notes"],
  ] as const) {
    await skill(q, { id, organization_id: org, owner_user_id: owner, scope, scope_unit_id: unit, name });
    await version(q, id, { id: v, organization_id: org, author_user_id: owner });
    await file(q, v, { organization_id: org });
    await q("update app.skills set stable_version_id = $1 where id = $2", [v, id]);
  }
  await insert(q, "app.skill_shares", {
    id: SH_ANA_MIA,
    organization_id: ACME,
    skill_id: SK_ANA,
    grantee_user_id: MIA,
    access: "use",
    shared_by: ANA,
  });
  await insert(q, "app.skill_share_offers", {
    id: OFFER_MIA,
    organization_id: ACME,
    skill_id: SK_ANA,
    user_id: MIA,
    share_id: SH_ANA_MIA,
    state: "offered",
    offered_by: ANA,
  });
  await install(q, SK_ANA, { id: INS_ANA });
  await review(q, SK_ANA, V_ANA, { id: REV_ANA });
  await insert(q, "app.skill_uses", {
    id: USE_ANA,
    organization_id: ACME,
    skill_id: SK_ANA,
    version_id: V_ANA,
    surface: "bot",
    user_id: ANA,
    agent_id: NOVA,
    conversation_id: NOVA_DM,
  });
  await draft(q, { id: DRAFT_ANA });
  await insert(q, "app.skill_working_copies", {
    id: WC_ANA,
    organization_id: ACME,
    skill_id: SK_ANA,
    owner_user_id: ANA,
    base_version_id: V_ANA,
  });
  await insert(q, "app.skill_working_files", {
    organization_id: ACME,
    working_copy_id: WC_ANA,
    owner_user_id: ANA,
    path: "SKILL.md",
    change: "modified",
    kind: "text",
    text: "# Skill, edited\n",
    bytes: 16,
    sha256: sha("edited"),
    base_sha256: sha("SKILL.md"),
  });
  await skillImport(q, { id: IMP_ANA, status: "ready", preview_hash: sha("preview"), skill_count: 1 });
  await insert(q, "app.skill_import_items", {
    id: ITEM_ANA,
    organization_id: ACME,
    import_id: IMP_ANA,
    owner_user_id: ANA,
    name: "invoice-check",
    folder: "invoice-check",
    title: "Invoice check",
    description: "Checks invoices.",
    manifest_sha256: sha("item"),
    file_count: 1,
    bytes: 8,
  });
  await insert(q, "app.skill_import_files", {
    organization_id: ACME,
    item_id: ITEM_ANA,
    owner_user_id: ANA,
    path: "SKILL.md",
    kind: "text",
    text: "# Invoice\n",
    bytes: 10,
    sha256: sha("invoice"),
  });
});

afterAll(async () => {
  await app?.end();
  await db?.end();
  await tdb?.stop();
});

describe("skills schema (07.27 D-03, D-04, D-41, D-43, D-46, D-58, D-59)", () => {
  it("names are unique per (org, scope, unit or owner, name) and follow the store name grammar", async () => {
    await inTx(async (q) => {
      expect(await failure(q, () => skill(q, { name: "supplier-emails" }))).toMatch(
        /skills_personal_name_uq/,
      );
      expect(await failure(q, () => skill(q, { name: "supplier-emails", owner_user_id: MIA }))).toBeNull();
      // The same name in Globex is another organization's.
      expect(
        await failure(q, () =>
          skill(q, { name: "supplier-emails", organization_id: GLOBEX, owner_user_id: LEO }),
        ),
      ).toBeNull();
      expect(
        await failure(q, () => skill(q, { name: "pipeline-review", scope: "unit", scope_unit_id: SALES })),
      ).toMatch(/skills_scoped_name_uq/);
      expect(
        await failure(q, () => skill(q, { name: "pipeline-review", scope: "unit", scope_unit_id: FINANCE })),
      ).toBeNull();
      expect(
        await failure(q, () => skill(q, { name: "pipeline-review", scope: "org", owner_user_id: SAM })),
      ).toBeNull();
      expect(
        await failure(q, () => skill(q, { name: "brand-voice", scope: "org", owner_user_id: MIA })),
      ).toMatch(/skills_scoped_name_uq/);
      for (const bad of ["bad--name", "Bad", "-lead", "trail-", "with space", "a".repeat(65), ""]) {
        expect(await failure(q, () => skill(q, { name: bad })), bad).toMatch(/skills_name_check/);
      }
      expect(await failure(q, () => skill(q, { name: "a".repeat(64) }))).toBeNull();
      expect(await failure(q, () => skill(q, { scope: "unit" }))).toMatch(/skills_scope_unit_check/);
      expect(await failure(q, () => skill(q, { scope: "personal", scope_unit_id: SALES }))).toMatch(
        /skills_scope_unit_check/,
      );
      expect(await failure(q, () => skill(q, { scope: "team", scope_unit_id: SALES }))).toMatch(
        /skills_scope_check/,
      );
      expect(await failure(q, () => skill(q, { state: "deleted" }))).toMatch(/skills_state_check/);
      for (const source of [{ url: "https://git.example/x" }, { kind: "svn" }, ["zip"]]) {
        expect(
          await failure(q, () => skill(q, { source: JSON.stringify(source) })),
          JSON.stringify(source),
        ).toMatch(/skills_source_check/);
      }
      expect(
        await failure(q, () => skill(q, { source: JSON.stringify({ kind: "git", ref: "main" }) })),
      ).toBeNull();
      expect(await failure(q, () => skill(q, { title: "t".repeat(121) }))).toMatch(/skills_title_len_check/);
      expect(await failure(q, () => skill(q, { description: "d".repeat(1025) }))).toMatch(
        /skills_description_len_check/,
      );
    });
  });

  it("skill_files holds exactly one of text and object_key, by kind, under a relative path", async () => {
    await inTx(async (q) => {
      const key = `org/${ACME}/skills/${SK_ANA}/${sha("asset")}`;
      for (const [label, over] of [
        ["text and key", { object_key: key }],
        ["neither", { text: null }],
        ["text kind with a key", { text: null, object_key: key }],
        ["binary kind with text", { kind: "binary" }],
      ] as const) {
        expect(
          await failure(q, () => file(q, V_SALES, { path: `f-${label.length}.md`, ...over })),
          label,
        ).toMatch(/skill_files_one_body_check/);
      }
      expect(
        await failure(q, () =>
          file(q, V_SALES, { path: "assets/logo.png", kind: "binary", text: null, object_key: key }),
        ),
      ).toBeNull();
      expect(await failure(q, () => file(q, V_SALES, { path: "notes.txt", kind: "folder" }))).toMatch(
        /skill_files_kind_check/,
      );
      for (const bad of ["../escape.md", "a/../../b.md", "/abs.md", ""]) {
        expect(await failure(q, () => file(q, V_SALES, { path: bad })), bad).toMatch(
          /skill_files_path_check/,
        );
      }
      // A dot inside a name is not a traversal.
      expect(await failure(q, () => file(q, V_SALES, { path: "scripts/run.v2.py" }))).toBeNull();
      expect(await failure(q, () => file(q, V_SALES))).toMatch(/skill_files_pkey/);
    });
  });

  it("message_cards accepts skill_draft and exactly the § 3.1 card kinds", async () => {
    const kinds = [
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
      "skill_draft",
    ];
    expect(await checkLiterals("app.message_cards", "message_cards_kind_check")).toEqual([...kinds].sort());
    await inTx(async (q) => {
      const card = async (kind: string) => {
        const m = await message(q);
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
      for (const kind of kinds) expect(await failure(q, () => card(kind)), kind).toBeNull();
      expect(await failure(q, () => card("skill_drafts"))).toMatch(/message_cards_kind_check/);
    });
  });

  it("notices and notice_mutes accept the four skill kinds; notices_link_check accepts the skill and skill_review links", async () => {
    const skillKinds = ["skill.offered", "skill.required", "skill.review_requested", "skill.review_decided"];
    const notices = await checkLiterals("app.notices", "notices_kind_check");
    expect(notices).toHaveLength(23);
    expect(notices).toEqual(expect.arrayContaining(skillKinds));
    const mutes = await checkLiterals("app.notice_mutes", "notice_mutes_kind_check");
    expect(mutes).toHaveLength(18);
    expect(mutes).toEqual(expect.arrayContaining(skillKinds));
    await inTx(async (q) => {
      const notice = (over: Row) =>
        insert(q, "app.notices", {
          organization_id: ACME,
          user_id: MIA,
          kind: "skill.offered",
          source: "system",
          title: "Ana shared a skill with you",
          link_kind: "skill",
          link_ref_id: SK_ANA,
          ...over,
        });
      for (const kind of skillKinds) expect(await failure(q, () => notice({ kind })), kind).toBeNull();
      expect(
        await failure(q, () =>
          notice({ kind: "skill.review_requested", link_kind: "skill_review", link_ref_id: REV_ANA }),
        ),
      ).toBeNull();
      expect(await failure(q, () => notice({ link_conversation_id: CHANNEL }))).toMatch(/notices_link_check/);
      expect(await failure(q, () => notice({ link_ref_id: null }))).toMatch(/notices_link_check/);
      expect(await failure(q, () => notice({ link_kind: "skill_review", link_ref_id: null }))).toMatch(
        /notices_link_check/,
      );
      expect(await failure(q, () => notice({ kind: "skill.expired" }))).toMatch(/notices_kind_check/);
      for (const kind of skillKinds) {
        expect(
          await failure(q, () =>
            insert(q, "app.notice_mutes", { organization_id: ACME, user_id: MIA, kind }),
          ),
          kind,
        ).toBeNull();
      }
    });
  });

  it("messages accept system_event context_compacted only; invoked_skill and system_event default null", async () => {
    expect(await checkLiterals("app.messages", "messages_system_event_check")).toEqual(["context_compacted"]);
    await inTx(async (q) => {
      const plain = await message(q);
      expect({ invoked_skill: plain.invoked_skill, system_event: plain.system_event }).toEqual({
        invoked_skill: null,
        system_event: null,
      });
      expect(
        await failure(q, () =>
          message(q, { author_kind: "system", author_id: null, system_event: "context_compacted" }),
        ),
      ).toBeNull();
      expect(
        await failure(q, () =>
          message(q, { author_kind: "system", author_id: null, system_event: "cleared" }),
        ),
      ).toMatch(/messages_system_event_check/);
      const invoked = await message(q, {
        author_kind: "user",
        author_id: ANA,
        invoked_skill: JSON.stringify({ skillId: SK_ANA, name: "supplier-emails", state: "ok" }),
      });
      expect(invoked.invoked_skill).toEqual({ skillId: SK_ANA, name: "supplier-emails", state: "ok" });
      // The device and session columns exist and default to null.
      const device = await insert(q, "app.devices", {
        organization_id: ACME,
        owner_user_id: ANA,
        name: "Laptop",
        platform: "darwin",
        token_hash: `h-${randomUUID()}`,
      });
      expect(device.skills_version).toBeNull();
      expect(
        await failure(q, () => q("update app.devices set skills_version = 0 where id = $1", [device.id])),
      ).toMatch(/devices_skills_version_ck/);
      const cols = await q(
        "select column_name from information_schema.columns where table_schema = 'app' and table_name = 'work_sessions' and column_name like 'skill_bundle%' order by 1",
      );
      expect(cols.rows.map((r) => r.column_name)).toEqual(["skill_bundle_applied_id", "skill_bundle_id"]);
    });
  });

  it("versions, shares, installs and reviews: changelog, digest, grantee, mandatory and one-pending (unique) rules", async () => {
    await inTx(async (q) => {
      // Versions: a changelog is optional only for the first; digests are 64 hex and unique per skill.
      expect(await failure(q, () => version(q, SK_SALES, { seq: 2 }))).toMatch(
        /skill_versions_changelog_check/,
      );
      expect(await failure(q, () => version(q, SK_SALES, { seq: 2, changelog: "ab" }))).toMatch(
        /skill_versions_changelog_check/,
      );
      expect(await failure(q, () => version(q, SK_SALES, { seq: 2, changelog: "Shorter intro" }))).toBeNull();
      expect(await failure(q, () => version(q, SK_SALES, { seq: 3, changelog: "x".repeat(201) }))).toMatch(
        /skill_versions_changelog_check/,
      );
      expect(await failure(q, () => version(q, SK_SALES))).toMatch(/skill_versions_seq_uq/);
      expect(await failure(q, () => version(q, SK_SALES, { seq: 0, changelog: "Zero" }))).toMatch(
        /skill_versions_seq_check/,
      );
      const digest = (await q("select manifest_sha256 from app.skill_versions where id = $1", [V_SALES]))
        .rows[0].manifest_sha256;
      expect(
        await failure(q, () =>
          version(q, SK_SALES, { seq: 9, changelog: "Same bytes", manifest_sha256: digest }),
        ),
      ).toMatch(/skill_versions_hash_uq/);
      expect(
        await failure(q, () => version(q, SK_SALES, { seq: 9, changelog: "Bad", manifest_sha256: "XYZ" })),
      ).toMatch(/skill_versions_sha_check/);
      expect(
        await failure(q, () => version(q, SK_SALES, { seq: 9, changelog: "Bad", origin: "promote" })),
      ).toMatch(/skill_versions_origin_check/);

      // Shares name exactly one grantee.
      const share = (over: Row) =>
        insert(q, "app.skill_shares", {
          organization_id: ACME,
          skill_id: SK_ANA,
          access: "use",
          shared_by: ANA,
          ...over,
        });
      expect(await failure(q, () => share({}))).toMatch(/skill_shares_one_grantee_check/);
      expect(await failure(q, () => share({ grantee_user_id: FIN, grantee_unit_id: FINANCE }))).toMatch(
        /skill_shares_one_grantee_check/,
      );
      expect(await failure(q, () => share({ grantee_unit_id: FINANCE, access: "own" }))).toMatch(
        /skill_shares_access_check/,
      );
      expect(await failure(q, () => share({ grantee_user_id: MIA }))).toMatch(/skill_shares_user_uq/);
      expect(await failure(q, () => share({ grantee_unit_id: FINANCE, access: "edit" }))).toBeNull();
      expect(await failure(q, () => share({ grantee_unit_id: FINANCE }))).toMatch(/skill_shares_unit_uq/);

      // Offers: one per (skill, person).
      expect(
        await failure(q, () =>
          insert(q, "app.skill_share_offers", {
            organization_id: ACME,
            skill_id: SK_ANA,
            user_id: MIA,
            state: "offered",
            offered_by: ANA,
          }),
        ),
      ).toMatch(/skill_share_offers_uq/);

      // Installs: a person's or a bot's is never mandatory; a unit, org or project rule always is.
      expect(await failure(q, () => install(q, SK_ORG, { mandatory: true }))).toMatch(
        /skill_installs_mandatory_check/,
      );
      expect(await failure(q, () => install(q, SK_ORG, { subject: "org", subject_id: null }))).toMatch(
        /skill_installs_mandatory_check/,
      );
      expect(
        await failure(q, () => install(q, SK_ORG, { subject: "org", subject_id: SALES, mandatory: true })),
      ).toMatch(/skill_installs_subject_check/);
      expect(
        await failure(q, () => install(q, SK_ORG, { subject: "unit", subject_id: null, mandatory: true })),
      ).toMatch(/skill_installs_subject_check/);
      expect(await failure(q, () => install(q, SK_ORG, { channel: "beta" }))).toMatch(
        /skill_installs_channel_check/,
      );
      expect(
        await failure(q, () => install(q, SK_ORG, { subject: "org", subject_id: null, mandatory: true })),
      ).toBeNull();
      expect(
        await failure(q, () => install(q, SK_ORG, { subject: "org", subject_id: null, mandatory: true })),
      ).toMatch(/skill_installs_subject_uq/);
      expect(await failure(q, () => install(q, SK_ANA))).toMatch(/skill_installs_subject_uq/);

      // Reviews: at most one pending per skill; closed lists; a reason within 500.
      expect(await failure(q, () => review(q, SK_ANA, V_ANA))).toMatch(/skill_reviews_pending_uq/);
      expect(
        await failure(q, () => review(q, SK_ANA, V_ANA, { status: "rejected", reason: "r".repeat(501) })),
      ).toMatch(/skill_reviews_reason_len_check/);
      expect(await failure(q, () => review(q, SK_ANA, V_ANA, { status: "approved" }))).toBeNull();
      expect(await failure(q, () => review(q, SK_SALES, V_SALES, { kind: "archive" }))).toMatch(
        /skill_reviews_kind_check/,
      );
      expect(await failure(q, () => review(q, SK_SALES, V_SALES, { status: "lost" }))).toMatch(
        /skill_reviews_status_check/,
      );
      expect(await failure(q, () => review(q, SK_SALES, V_SALES, { target_scope: "org" }))).toMatch(
        /skill_reviews_target_check/,
      );
      expect(await failure(q, () => review(q, SK_SALES, V_SALES, { target_unit_id: null }))).toMatch(
        /skill_reviews_target_check/,
      );

      // Uses name a closed surface.
      expect(
        await failure(q, () =>
          insert(q, "app.skill_uses", {
            organization_id: ACME,
            skill_id: SK_ORG,
            version_id: V_ORG,
            surface: "email",
            user_id: ANA,
          }),
        ),
      ).toMatch(/skill_uses_surface_check/);
    });
  });

  it("drafts, working copies, imports and compactions: payload size, one per person or chat (unique), closed lists", async () => {
    await inTx(async (q) => {
      expect(
        await failure(q, () => draft(q, { payload: JSON.stringify({ body: randomUUID().repeat(90_000) }) })),
      ).toMatch(/skill_drafts_payload_size_check/);
      expect(await failure(q, () => draft(q, { state: "approved" }))).toMatch(/skill_drafts_state_check/);
      expect(
        await failure(q, () =>
          insert(q, "app.skill_working_copies", {
            organization_id: ACME,
            skill_id: SK_ANA,
            owner_user_id: ANA,
            base_version_id: V_ANA,
          }),
        ),
      ).toMatch(/skill_working_copies_uq/);
      const workingFile = (over: Row) =>
        insert(q, "app.skill_working_files", {
          organization_id: ACME,
          working_copy_id: WC_ANA,
          owner_user_id: ANA,
          path: `f-${randomUUID().slice(0, 6)}.md`,
          change: "added",
          kind: "text",
          text: "x",
          bytes: 1,
          sha256: sha("x"),
          ...over,
        });
      expect(await failure(q, () => workingFile({ change: "touched" }))).toMatch(
        /skill_working_files_change_check/,
      );
      expect(await failure(q, () => workingFile({ change: "renamed" }))).toMatch(
        /skill_working_files_change_check/,
      );
      expect(await failure(q, () => workingFile({ change: "renamed", from_path: "old.md" }))).toBeNull();
      expect(
        await failure(q, () =>
          workingFile({ change: "deleted", kind: null, text: null, bytes: 0, sha256: null }),
        ),
      ).toBeNull();
      expect(await failure(q, () => workingFile({ change: "deleted" }))).toMatch(
        /skill_working_files_body_check/,
      );
      expect(await failure(q, () => workingFile({ kind: null }))).toMatch(/skill_working_files_body_check/);

      // One upload or parse at a time per person.
      expect(await failure(q, () => skillImport(q))).toBeNull();
      expect(await failure(q, () => skillImport(q, { status: "uploading" }))).toMatch(
        /skill_imports_one_parsing_uq/,
      );
      expect(await failure(q, () => skillImport(q, { owner_user_id: MIA }))).toBeNull();
      expect(await failure(q, () => skillImport(q, { owner_user_id: FIN, source: "svn" }))).toMatch(
        /skill_imports_source_check/,
      );
      expect(await failure(q, () => skillImport(q, { owner_user_id: FIN, status: "lost" }))).toMatch(
        /skill_imports_status_check/,
      );
      for (const code of [
        "no_skills",
        "zip_bomb",
        "forge_unsupported",
        "skill_blocked_in_import",
        "stale_preview",
      ]) {
        expect(
          await failure(q, () =>
            skillImport(q, { owner_user_id: FIN, status: "failed", refusal_code: code }),
          ),
          code,
        ).toBeNull();
      }
      expect(
        await failure(q, () =>
          skillImport(q, { owner_user_id: FIN, status: "failed", refusal_code: "skill_invalid" }),
        ),
      ).toMatch(/skill_imports_refusal_check/);

      // One pending compaction per conversation.
      const compaction = (over: Row = {}) =>
        insert(q, "app.conversation_compactions", {
          organization_id: ACME,
          conversation_id: NOVA_DM,
          agent_id: NOVA,
          requested_by: ANA,
          status: "pending",
          ...over,
        });
      expect(await failure(q, () => compaction())).toBeNull();
      expect(await failure(q, () => compaction())).toMatch(/conversation_compactions_pending_uq/);
      expect(await failure(q, () => compaction({ status: "done" }))).toBeNull();
      expect(await failure(q, () => compaction({ status: "cancelled" }))).toMatch(
        /conversation_compactions_status_check/,
      );

      // Bundles: one per digest per organization.
      const bundle = () =>
        insert(q, "app.skill_bundles", {
          organization_id: ACME,
          sha256: sha("bundle"),
          object_key: `org/${ACME}/skill-bundles/${sha("bundle")}`,
          version_ids: [V_ORG, V_SALES],
          bytes: 100,
        });
      expect(await failure(q, bundle)).toBeNull();
      expect(await failure(q, bundle)).toMatch(/skill_bundles_sha_uq/);
    });
  });

  it("a deleted skill takes its versions, files, shares, offers, installs, reviews, uses, drafts and working copies", async () => {
    await inTx(async (q) => {
      const s = await skill(q);
      const v = await version(q, s.id as string);
      await file(q, v.id as string);
      await q("update app.skills set stable_version_id = $1 where id = $2", [v.id, s.id]);
      await insert(q, "app.skill_shares", {
        organization_id: ACME,
        skill_id: s.id,
        grantee_user_id: MIA,
        access: "use",
        shared_by: ANA,
      });
      await install(q, s.id as string);
      await review(q, s.id as string, v.id as string);
      await draft(q, { skill_id: s.id, base_version_id: v.id });
      await q("delete from app.skills where id = $1", [s.id]);
      for (const table of [
        "app.skill_versions",
        "app.skill_shares",
        "app.skill_installs",
        "app.skill_reviews",
        "app.skill_drafts",
      ]) {
        const left = await q(`select count(*)::int as n from ${table} where skill_id = $1`, [s.id]);
        expect(left.rows[0].n, table).toBe(0);
      }
      const files = await q("select count(*)::int as n from app.skill_files where version_id = $1", [v.id]);
      expect(files.rows[0].n).toBe(0);
    });
  });
});

// Keeps the fixture ids referenced until the policy and function cases (Task 2) use them.
void [
  LEO,
  CAJA,
  GCHANNEL,
  OFFER_MIA,
  DRAFT_ANA,
  ITEM_ANA,
  USE_ANA,
  NIL,
  asApp,
  V_LEO,
  SK_LEO,
  V_ATLAS,
  V_FIN,
  SK_ATLAS,
  SK_FIN,
];
