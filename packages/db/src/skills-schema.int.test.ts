import { randomUUID } from "node:crypto";
import { AgentCardKind, MUTABLE_NOTICE_KINDS, NoticeKind } from "@ocw/contracts";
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
 * `brand-voice` (Lia's), Atlas's `atlas-deploy` (published by Fin), Finance's `close-books` (Sam's) and Leo's personal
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
    [SK_ORG, V_ORG, ACME, LIA, "org", null, "brand-voice"],
    [SK_ATLAS, V_ATLAS, ACME, FIN, "project", ATLAS, "atlas-deploy"],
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

  it("message_cards accepts skill_draft and exactly the current contract's card kinds", async () => {
    const kinds = AgentCardKind.options;
    expect(kinds).toContain("skill_draft");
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
    expect(notices).toContain("work_session.follow");
    expect(notices).toEqual([...NoticeKind.options].sort());
    expect(notices).toEqual(expect.arrayContaining(skillKinds));
    const mutes = await checkLiterals("app.notice_mutes", "notice_mutes_kind_check");
    expect(mutes).toContain("work_session.follow");
    expect(mutes).toEqual([...MUTABLE_NOTICE_KINDS].sort());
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
      const follow = {
        kind: "work_session.follow",
        title: "A session you follow has an update",
        source_ref_type: "work_session_event",
        source_ref_id: REV_ANA,
        link_kind: "work_session",
        link_ref_id: SK_ANA,
        dedupe_key: `work_session.follow:mention:${REV_ANA}:${randomUUID()}`,
      };
      expect(await failure(q, () => notice(follow))).toBeNull();
      for (const bad of [
        { source: "agent" },
        { title: "Untrusted" },
        { body: "Untrusted" },
        { link_kind: "skill" },
        { source_ref_id: randomUUID() },
        { dedupe_key: null },
        { dedupe_key: `work_session.follow:unknown:${REV_ANA}:${randomUUID()}` },
      ])
        expect(await failure(q, () => notice({ ...follow, ...bad }))).toMatch(/notices_follow_check/);
      for (const kind of [...skillKinds, "work_session.follow"]) {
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

/** The sixteen 07.27 tables and the policies each carries besides `tenant_isolation`. */
const SKILL_POLICIES: Record<string, string[]> = {
  skills: ["skills_personal_private"],
  skill_versions: ["skill_versions_skill_private"],
  skill_files: ["skill_files_skill_private"],
  skill_shares: ["skill_shares_skill_private"],
  skill_share_offers: ["skill_share_offers_recipient"],
  skill_installs: ["skill_installs_skill_private"],
  skill_reviews: ["skill_reviews_skill_private"],
  skill_uses: ["skill_uses_skill_private"],
  skill_bundles: [],
  skill_drafts: ["skill_drafts_owner_only", "skill_drafts_owner_restrict"],
  skill_working_copies: ["skill_working_copies_owner_only", "skill_working_copies_owner_restrict"],
  skill_working_files: ["skill_working_files_owner_only", "skill_working_files_owner_restrict"],
  skill_imports: ["skill_imports_owner_only", "skill_imports_owner_restrict"],
  skill_import_items: ["skill_import_items_owner_only", "skill_import_items_owner_restrict"],
  skill_import_files: ["skill_import_files_owner_only", "skill_import_files_owner_restrict"],
  conversation_compactions: [],
};
/** The tables whose rows belong to one person (`owner_user_id`). */
const OWNER_TABLES = [
  "skill_drafts",
  "skill_working_copies",
  "skill_working_files",
  "skill_imports",
  "skill_import_items",
  "skill_import_files",
];
/** The SECURITY DEFINER functions the API calls (§ 3.1). */
const SKILL_FUNCTIONS = [
  "skill_access",
  "skill_maintainer",
  "effective_skills",
  "agent_effective_skills",
  "skills_for_audience",
  "skill_rule_impact",
  "skill_review_files",
  "skill_expire_staged",
  "expire_skill_reviews",
  "skill_object_live",
];
const PEOPLE = { ana: ANA, mia: MIA, lia: LIA, sam: SAM, fin: FIN } as const;

/** `app.skill_access` of `skillId` for each of Acme's five people, under the tenant the transaction acts as. */
async function accessMatrix(q: Q, skillId: string): Promise<Record<keyof typeof PEOPLE, string | null>> {
  const out = {} as Record<keyof typeof PEOPLE, string | null>;
  for (const [key, user] of Object.entries(PEOPLE) as [keyof typeof PEOPLE, string][]) {
    out[key] = (await q("select app.skill_access($1, $2) as a", [skillId, user])).rows[0].a;
  }
  return out;
}

/** `app.skill_maintainer` of `skillId` for each of Acme's five people. */
async function maintainerMatrix(q: Q, skillId: string): Promise<Record<keyof typeof PEOPLE, boolean>> {
  const out = {} as Record<keyof typeof PEOPLE, boolean>;
  for (const [key, user] of Object.entries(PEOPLE) as [keyof typeof PEOPLE, string][]) {
    out[key] = (await q("select app.skill_maintainer($1, $2) as m", [skillId, user])).rows[0].m;
  }
  return out;
}

/** A skill (overridable, Ana's personal by default) with one version made stable; returns both ids. */
async function published(q: Q, over: Row = {}): Promise<{ id: string; v: string }> {
  const s = await skill(q, over);
  const v = await version(q, s.id as string, {
    organization_id: s.organization_id,
    author_user_id: s.owner_user_id,
  });
  await q("update app.skills set stable_version_id = $1 where id = $2", [v.id, s.id]);
  return { id: s.id as string, v: v.id as string };
}

/** A mandatory rule installing `skillId` on the org (`subjectId` null), a unit or a project. */
const rule = (q: Q, skillId: string, subject: string, subjectId: string | null, over: Row = {}) =>
  install(q, skillId, { subject, subject_id: subjectId, mandatory: true, installed_by: SAM, ...over });

/** `app.effective_skills` keyed by skill id. */
async function effective(q: Q, user: string, project: string | null = null): Promise<Record<string, Row>> {
  const res = await q(
    "select skill_id, version_id, reason, mandatory, required_unit_id, hidden_by from app.effective_skills($1, $2)",
    [user, project],
  );
  return Object.fromEntries(res.rows.map((r) => [r.skill_id as string, r]));
}

/** One effective row as `effective` answers it. */
const eff = (
  versionId: string,
  reason: string,
  requiredUnit: string | null = null,
  hiddenBy: string | null = null,
) => ({
  version_id: versionId,
  reason,
  mandatory: reason !== "installed",
  required_unit_id: requiredUnit,
  hidden_by: hiddenBy,
});

/** Counts the rows of each table matching `where` (literal ids only, generated by the test). */
async function counts(q: Q, probes: [string, string][]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [table, where] of probes) {
    out[table] = (await q(`select count(*)::int as n from app.${table} where ${where}`)).rows[0].n;
  }
  return out;
}

/** Ana's personal skill and every row hanging from it. */
const ANA_PERSONAL: [string, string][] = [
  ["skills", `id = '${SK_ANA}'`],
  ["skill_versions", `skill_id = '${SK_ANA}'`],
  ["skill_files", `version_id = '${V_ANA}'`],
  ["skill_shares", `skill_id = '${SK_ANA}'`],
  ["skill_installs", `skill_id = '${SK_ANA}'`],
  ["skill_reviews", `skill_id = '${SK_ANA}'`],
  ["skill_uses", `skill_id = '${SK_ANA}'`],
];
const ANA_OWNED: [string, string][] = OWNER_TABLES.map((t) => [t, `owner_user_id = '${ANA}'`]);
const zeroes = (probes: [string, string][]) => Object.fromEntries(probes.map(([t]) => [t, 0]));
const ones = (probes: [string, string][]) => Object.fromEntries(probes.map(([t]) => [t, 1]));

describe("skills privacy and functions (07.27 D-05, D-06, D-07, D-08, D-20, D-21, D-22, D-37, D-38)", () => {
  it("every skill table is forced under RLS with its policy set, and the app role cannot truncate it", async () => {
    for (const [table, extra] of Object.entries(SKILL_POLICIES)) {
      const rel = await db.query(
        "select relrowsecurity, relforcerowsecurity, has_table_privilege('ocw_app', oid, 'TRUNCATE') as truncate from pg_class where oid = $1::regclass",
        [`app.${table}`],
      );
      expect(rel.rows[0], table).toEqual({
        relrowsecurity: true,
        relforcerowsecurity: true,
        truncate: false,
      });
      const pol = await db.query(
        "select policyname from pg_policies where schemaname = 'app' and tablename = $1 order by 1",
        [table],
      );
      expect(
        pol.rows.map((r) => r.policyname),
        table,
      ).toEqual(["tenant_isolation", ...extra].sort());
    }
  });

  it("the ten functions are SECURITY DEFINER as the migrator, pinned to pg_catalog, executable by the app role only", async () => {
    const res = await db.query(
      `select p.proname, p.prosecdef, pg_get_userbyid(p.proowner) as owner, p.proconfig,
              has_function_privilege('ocw_app', p.oid, 'EXECUTE') as app_exec,
              coalesce(array_to_string(p.proacl, ','), '') as acl
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'app' and p.proname = any($1) order by p.proname`,
      [SKILL_FUNCTIONS],
    );
    expect(res.rows.map((r) => r.proname)).toEqual([...SKILL_FUNCTIONS].sort());
    for (const r of res.rows) {
      expect(
        { secdef: r.prosecdef, owner: r.owner, config: r.proconfig, app: r.app_exec },
        r.proname,
      ).toEqual({
        secdef: true,
        owner: "ocw_migrator",
        config: ["search_path=pg_catalog, pg_temp"],
        app: true,
      });
      // No PUBLIC grant (an ACL entry with an empty grantee).
      expect(r.acl, r.proname).not.toMatch(/(^|,)=X/);
    }
  });

  it("versions are immutable except the outside-content review; files are immutable", async () => {
    await inTx(async (q) => {
      expect(
        await failure(q, () => q("update app.skill_versions set semver = '9.9.9' where id = $1", [V_SALES])),
      ).toMatch(/skill version is immutable/);
      expect(
        await failure(q, () =>
          q("update app.skill_versions set outside_content = true where id = $1", [V_SALES]),
        ),
      ).toMatch(/skill version is immutable/);
      const tainted = await version(q, SK_SALES, { seq: 2, changelog: "From a chat", outside_content: true });
      // Clearing the flag needs both review columns, and nothing else may change with it.
      expect(
        await failure(q, () =>
          q("update app.skill_versions set outside_content = false where id = $1", [tainted.id]),
        ),
      ).toMatch(/skill version is immutable/);
      expect(
        await failure(q, () =>
          q(
            "update app.skill_versions set outside_content = false, reviewed_at = now(), reviewed_by = $2, changelog = 'Rewritten' where id = $1",
            [tainted.id, SAM],
          ),
        ),
      ).toMatch(/skill version is immutable/);
      expect(
        await failure(q, () =>
          q(
            "update app.skill_versions set outside_content = false, reviewed_at = now(), reviewed_by = $2 where id = $1",
            [tainted.id, SAM],
          ),
        ),
      ).toBeNull();
      // Once reviewed, the version is frozen again.
      expect(
        await failure(q, () =>
          q("update app.skill_versions set reviewed_by = $2 where id = $1", [tainted.id, LIA]),
        ),
      ).toMatch(/skill version is immutable/);
      expect(
        await failure(q, () =>
          q("update app.skill_files set text = 'changed' where version_id = $1", [V_SALES]),
        ),
      ).toMatch(/skill file is immutable/);
      // The messages are fixed: no row data in them.
      const msg = await failure(q, () =>
        q("update app.skill_files set path = 'other.md' where version_id = $1", [V_SALES]),
      );
      expect(msg).toBe("skill file is immutable");
    });
  });

  it("an admin of the same org reads 0 personal skills, versions, files, shares, installs, reviews and uses of another member", async () => {
    expect(await asApp(ACME, ANA, (q) => counts(q, ANA_PERSONAL))).toEqual(ones(ANA_PERSONAL));
    for (const user of [SAM, LIA, FIN]) {
      expect(await asApp(ACME, user, (q) => counts(q, ANA_PERSONAL)), user).toEqual(zeroes(ANA_PERSONAL));
    }
    // The use share's grantee reads the skill, its versions and its files.
    const mia = await asApp(ACME, MIA, (q) => counts(q, ANA_PERSONAL));
    expect({ skills: mia.skills, skill_versions: mia.skill_versions, skill_files: mia.skill_files }).toEqual({
      skills: 1,
      skill_versions: 1,
      skill_files: 1,
    });
    // Another organization reads nothing of Acme's, even as Ana.
    expect(await asApp(GLOBEX, ANA, (q) => counts(q, ANA_PERSONAL))).toEqual(zeroes(ANA_PERSONAL));
    expect(await asApp(GLOBEX, LEO, (q) => counts(q, ANA_PERSONAL))).toEqual(zeroes(ANA_PERSONAL));
  });

  it("a cell transaction without app.user_id reads 0 personal skills (org skills still read)", async () => {
    expect(await asApp(ACME, null, (q) => counts(q, ANA_PERSONAL))).toEqual(zeroes(ANA_PERSONAL));
    const scoped = await asApp(ACME, null, (q) =>
      q("select scope, count(*)::int as n from app.skills group by scope order by scope"),
    );
    expect(scoped.rows).toEqual([
      { scope: "org", n: 1 },
      { scope: "project", n: 1 },
      { scope: "unit", n: 2 },
    ]);
    const versions = await asApp(ACME, null, (q) =>
      q("select count(*)::int as n from app.skill_versions where skill_id = $1", [SK_ORG]),
    );
    expect(versions.rows[0].n).toBe(1);
  });

  it("a personal skill is written only by its owner and editors; nobody takes it over", async () => {
    await asApp(ACME, MIA, async (q) => {
      // Nobody creates a personal skill for someone else.
      expect(await failure(q, () => skill(q))).toMatch(/row-level security/);
      expect(await failure(q, () => skill(q, { owner_user_id: MIA }))).toBeNull();
      // A use grantee changes nothing of it and adds no version or share, but records her own use.
      expect(
        await failure(q, () => q("update app.skills set title = 'Mine' where id = $1", [SK_ANA])),
      ).toMatch(/row-level security/);
      expect(
        await failure(q, () => version(q, SK_ANA, { seq: 2, changelog: "Sneaky edit", author_user_id: MIA })),
      ).toMatch(/row-level security/);
      expect(
        await failure(q, () =>
          insert(q, "app.skill_shares", {
            organization_id: ACME,
            skill_id: SK_ANA,
            grantee_user_id: FIN,
            access: "use",
            shared_by: MIA,
          }),
        ),
      ).toMatch(/row-level security/);
      expect(
        await failure(q, () =>
          insert(q, "app.skill_uses", {
            organization_id: ACME,
            skill_id: SK_ANA,
            version_id: V_ANA,
            surface: "ai_chat",
            user_id: MIA,
          }),
        ),
      ).toBeNull();
    });
    // An admin does not even see it to change it.
    const sam = await asApp(ACME, SAM, (q) =>
      q("update app.skills set title = 'Admin' where id = $1", [SK_ANA]),
    );
    expect(sam.rowCount).toBe(0);
    await asApp(ACME, ANA, async (q) => {
      expect(
        (await q("update app.skill_shares set access = 'edit' where id = $1", [SH_ANA_MIA])).rowCount,
      ).toBe(1);
      await actAs(q, ACME, MIA);
      expect(
        (await q("update app.skills set title = 'Edited by Mia' where id = $1", [SK_ANA])).rowCount,
      ).toBe(1);
      expect(
        await failure(q, () =>
          version(q, SK_ANA, { seq: 2, changelog: "By the editor", author_user_id: MIA }),
        ),
      ).toBeNull();
      for (const owner of [MIA, LIA]) {
        expect(
          await failure(q, () =>
            q("update app.skills set owner_user_id = $2 where id = $1", [SK_ANA, owner]),
          ),
          owner,
        ).toMatch(/row-level security/);
      }
      await actAs(q, ACME, ANA);
      // The owner keeps it: she cannot hand it to someone else either.
      expect(
        await failure(q, () => q("update app.skills set owner_user_id = $2 where id = $1", [SK_ANA, MIA])),
      ).toMatch(/row-level security/);
    });
  });

  it("skill_access returns owner, editor, shared, unit, org, project, maintainer or null and never grants a personal skill by role", async () => {
    await inTx(async (q) => {
      await actAs(q, ACME, null);
      expect(await accessMatrix(q, SK_ANA)).toEqual({
        ana: "owner",
        mia: "shared",
        lia: null,
        sam: null,
        fin: null,
      });
      await q("update app.skill_shares set access = 'edit' where id = $1", [SH_ANA_MIA]);
      await insert(q, "app.skill_shares", {
        organization_id: ACME,
        skill_id: SK_ANA,
        grantee_unit_id: FINANCE,
        access: "use",
        shared_by: ANA,
      });
      expect(await accessMatrix(q, SK_ANA)).toEqual({
        ana: "owner",
        mia: "editor",
        lia: null,
        sam: null,
        fin: "shared",
      });
      expect(await accessMatrix(q, SK_SALES)).toEqual({
        ana: "owner",
        mia: "unit",
        lia: "maintainer",
        sam: "maintainer",
        fin: null,
      });
      expect(await accessMatrix(q, SK_ORG)).toEqual({
        ana: "org",
        mia: "org",
        lia: "owner",
        sam: "maintainer",
        fin: "org",
      });
      // A project skill: its creator and the leads managing it maintain it; members read it; an admin is not in its
      // audience for being an admin.
      expect(await accessMatrix(q, SK_ATLAS)).toEqual({
        ana: "maintainer",
        mia: null,
        lia: "maintainer",
        sam: null,
        fin: "owner",
      });
      expect(await accessMatrix(q, SK_FIN)).toEqual({
        ana: null,
        mia: null,
        lia: null,
        sam: "owner",
        fin: "unit",
      });

      // A creator who left the project no longer maintains it; a team assigned to it brings its members in.
      await q("delete from app.unit_memberships where unit_id = $1 and user_id = $2", [ATLAS, ANA]);
      expect((await accessMatrix(q, SK_ATLAS)).ana).toBeNull();
      await insert(q, "app.work_project_teams", {
        organization_id: ACME,
        project_unit_id: ATLAS,
        team_unit_id: SALES,
        assigned_by: SAM,
      });
      expect(await accessMatrix(q, SK_ATLAS)).toEqual({
        ana: "project",
        mia: "project",
        lia: "maintainer",
        sam: null,
        fin: "owner",
      });

      // An archived skill answers only its owner, maintainers and editors.
      await q(
        "update app.skills set state = 'archived', archived_at = now(), archived_by = $2 where id = $1",
        [SK_SALES, SAM],
      );
      expect(await accessMatrix(q, SK_SALES)).toEqual({
        ana: "owner",
        mia: null,
        lia: "maintainer",
        sam: "maintainer",
        fin: null,
      });
      await q(
        "update app.skills set state = 'archived', archived_at = now(), archived_by = $2 where id = $1",
        [SK_ANA, ANA],
      );
      expect(await accessMatrix(q, SK_ANA)).toEqual({
        ana: "owner",
        mia: "editor",
        lia: null,
        sam: null,
        fin: null,
      });

      // A deactivated member reads nothing.
      await q(
        "update app.org_members set deactivated_at = now() where organization_id = $1 and user_id = $2",
        [ACME, MIA],
      );
      expect((await accessMatrix(q, SK_ORG)).mia).toBeNull();
      expect((await accessMatrix(q, SK_ANA)).mia).toBeNull();

      // Another organization's skill, an unknown skill and a missing tenant answer null.
      expect((await q("select app.skill_access($1, $2) as a", [SK_LEO, LEO])).rows[0].a).toBeNull();
      expect((await q("select app.skill_access($1, $2) as a", [randomUUID(), ANA])).rows[0].a).toBeNull();
      await actAs(q, GLOBEX, null);
      expect((await q("select app.skill_access($1, $2) as a", [SK_LEO, LEO])).rows[0].a).toBe("owner");
      expect((await q("select app.skill_access($1, $2) as a", [SK_ORG, ANA])).rows[0].a).toBeNull();
      await q("select set_config('app.organization_id', '', true)");
      expect((await q("select app.skill_access($1, $2) as a", [SK_LEO, LEO])).rows[0].a).toBeNull();
    });
  });

  it("skill_maintainer answers owners and editors (personal), leads up the tree and admins (unit, org, project)", async () => {
    await inTx(async (q) => {
      await actAs(q, ACME, null);
      expect(await maintainerMatrix(q, SK_ANA)).toEqual({
        ana: true,
        mia: false,
        lia: false,
        sam: false,
        fin: false,
      });
      await q("update app.skill_shares set access = 'edit' where id = $1", [SH_ANA_MIA]);
      expect(await maintainerMatrix(q, SK_ANA)).toEqual({
        ana: true,
        mia: true,
        lia: false,
        sam: false,
        fin: false,
      });
      expect(await maintainerMatrix(q, SK_SALES)).toEqual({
        ana: true,
        mia: false,
        lia: true,
        sam: true,
        fin: false,
      });
      expect(await maintainerMatrix(q, SK_ORG)).toEqual({
        ana: false,
        mia: false,
        lia: true,
        sam: true,
        fin: false,
      });
      expect(await maintainerMatrix(q, SK_ATLAS)).toEqual({
        ana: true,
        mia: false,
        lia: true,
        sam: true,
        fin: true,
      });
      expect(await maintainerMatrix(q, SK_FIN)).toEqual({
        ana: false,
        mia: false,
        lia: false,
        sam: true,
        fin: false,
      });
      expect((await q("select app.skill_maintainer($1, $2) as m", [SK_LEO, LEO])).rows[0].m).toBe(false);
      await actAs(q, GLOBEX, null);
      expect((await q("select app.skill_maintainer($1, $2) as m", [SK_SALES, SAM])).rows[0].m).toBe(false);
    });
  });

  it("effective_skills returns company and unit mandatory installs, own installs and the D-20 hidden_by winner", async () => {
    await inTx(async (q) => {
      await actAs(q, ACME, null);
      await rule(q, SK_ORG, "org", null);
      await rule(q, SK_SALES, "unit", SALES);
      await rule(q, SK_ATLAS, "project", ATLAS);
      // Ana's own skill named like the Sales one: the mandatory one wins.
      const shadow = await published(q, { name: "pipeline-review" });
      await install(q, shadow.id);
      // A deeper unit beats the company, even when the company's rule is newer.
      const toneOrg = await published(q, { scope: "org", owner_user_id: LIA, name: "tone" });
      const toneSales = await published(q, { scope: "unit", scope_unit_id: SALES, name: "tone" });
      await rule(q, toneSales.id, "unit", SALES, { created_at: at(-DAY) });
      await rule(q, toneOrg.id, "org", null);
      // Between two own installs the newer wins.
      const notesOld = await published(q, { scope: "org", owner_user_id: LIA, name: "notes" });
      const notesNew = await published(q, { name: "notes" });
      await install(q, notesOld.id, { created_at: at(-DAY) });
      await install(q, notesNew.id);
      // Archived skills and skills she can no longer read never appear.
      const old = await published(q, { scope: "org", owner_user_id: LIA, name: "old-voice" });
      await install(q, old.id);
      await q(
        "update app.skills set state = 'archived', archived_at = now(), archived_by = $2 where id = $1",
        [old.id, SAM],
      );
      await install(q, SK_FIN);
      // The version follows the install's channel, or its pin.
      const drafting = await published(q, { scope: "org", owner_user_id: LIA, name: "drafting" });
      const next = await version(q, drafting.id, { seq: 2, changelog: "Second take", author_user_id: LIA });
      await q("update app.skills set candidate_version_id = $1 where id = $2", [next.id, drafting.id]);
      await install(q, drafting.id, { channel: "candidate" });
      const pinned = await published(q, { scope: "org", owner_user_id: LIA, name: "pinned-one" });
      const newer = await version(q, pinned.id, { seq: 2, changelog: "Newer cut", author_user_id: LIA });
      await q("update app.skills set stable_version_id = $1 where id = $2", [newer.id, pinned.id]);
      await install(q, pinned.id, { channel: "candidate", pinned_version_id: pinned.v });

      const strip = (rows: Record<string, Row>) =>
        Object.fromEntries(Object.entries(rows).map(([k, { skill_id: _, ...rest }]) => [k, rest]));
      expect(strip(await effective(q, ANA))).toEqual({
        [SK_ORG]: eff(V_ORG, "mandatory_org"),
        [SK_SALES]: eff(V_SALES, "mandatory_unit", SALES),
        [SK_ANA]: eff(V_ANA, "installed"),
        [shadow.id]: eff(shadow.v, "installed", null, SK_SALES),
        [toneSales.id]: eff(toneSales.v, "mandatory_unit", SALES),
        [toneOrg.id]: eff(toneOrg.v, "mandatory_org", null, toneSales.id),
        [notesNew.id]: eff(notesNew.v, "installed"),
        [notesOld.id]: eff(notesOld.v, "installed", null, notesNew.id),
        [drafting.id]: eff(next.id as string, "installed"),
        [pinned.id]: eff(pinned.v, "installed"),
      });
      // The project's rule applies only inside that project's sessions.
      const inAtlas = await effective(q, ANA, ATLAS);
      expect(inAtlas[SK_ATLAS]).toEqual({ skill_id: SK_ATLAS, ...eff(V_ATLAS, "mandatory_project", ATLAS) });
      expect(Object.keys(inAtlas)).toHaveLength(11);
      // Mia gets the company's and Sales's rules; Fin (no Sales) gets the company's `tone`, hidden by nothing.
      expect(Object.keys(await effective(q, MIA)).sort()).toEqual(
        [SK_ORG, SK_SALES, toneOrg.id, toneSales.id].sort(),
      );
      expect(strip(await effective(q, FIN))).toEqual({
        [SK_ORG]: eff(V_ORG, "mandatory_org"),
        [toneOrg.id]: eff(toneOrg.v, "mandatory_org"),
      });
      // Nobody outside the organization has an effective set in it.
      expect(await effective(q, LEO)).toEqual({});
      await actAs(q, GLOBEX, null);
      expect(await effective(q, ANA)).toEqual({});
    });
  });

  it("effective_skills applies at most 15 mandatory skills to one person, oldest rules first (D-08)", async () => {
    await inTx(async (q) => {
      await actAs(q, ACME, null);
      const made: string[] = [];
      for (let i = 0; i < 16; i += 1) {
        const s = await published(q, { scope: "org", owner_user_id: LIA, name: `rule-${i}` });
        await rule(q, s.id, "org", null, { created_at: at((i - 20) * 60_000) });
        made.push(s.id);
      }
      const rows = await effective(q, FIN);
      expect(Object.keys(rows).sort()).toEqual(made.slice(0, 15).sort());
    });
  });

  it("agent_effective_skills for Finanzas returns company mandatory, Finance mandatory and bot installs only", async () => {
    await inTx(async (q) => {
      await actAs(q, ACME, null);
      await rule(q, SK_ORG, "org", null);
      await rule(q, SK_FIN, "unit", FINANCE);
      await rule(q, SK_SALES, "unit", SALES);
      const help = await published(q, { scope: "org", owner_user_id: LIA, name: "bot-help" });
      await install(q, help.id, { subject: "agent", subject_id: FINANZAS, installed_by: SAM });
      // A personal skill installed on a team bot never loads there.
      await install(q, SK_ANA, { subject: "agent", subject_id: FINANZAS, installed_by: ANA });
      const rows = await q(
        "select skill_id, version_id, reason, mandatory, required_unit_id, hidden_by from app.agent_effective_skills($1)",
        [FINANZAS],
      );
      const byId = Object.fromEntries(rows.rows.map(({ skill_id, ...rest }) => [skill_id, rest]));
      expect(byId).toEqual({
        [SK_ORG]: eff(V_ORG, "mandatory_org"),
        [SK_FIN]: eff(V_FIN, "mandatory_unit", FINANCE),
        [help.id]: eff(help.v, "installed"),
      });
      // A personal agent gets its owner's set through effective_skills, never its own; another org's bot gets none.
      for (const agent of [NOVA, CAJA, randomUUID()]) {
        expect((await q("select * from app.agent_effective_skills($1)", [agent])).rows, agent).toEqual([]);
      }
    });
  });

  it("skills_for_audience returns only org skills for an unbounded audience and only skills every user reads otherwise", async () => {
    await inTx(async (q) => {
      await actAs(q, ACME, null);
      const lone = await published(q, { name: "private-notes" });
      const all = [SK_ANA, SK_SALES, SK_ORG, lone.id, SK_FIN, SK_ATLAS];
      const audience = async (users: string[], unbounded: boolean, skills = all) =>
        (await q("select * from app.skills_for_audience($1, $2, $3) as id", [skills, users, unbounded])).rows
          .map((r) => r.id as string)
          .sort();
      expect(await audience([ANA, MIA], false)).toEqual([SK_ANA, SK_SALES, SK_ORG].sort());
      expect(await audience([ANA], false)).toEqual([SK_ANA, SK_SALES, SK_ORG, lone.id, SK_ATLAS].sort());
      expect(await audience([ANA, MIA], true)).toEqual([SK_ORG]);
      expect(await audience([], false)).toEqual([]);
      // A reader from outside the organization leaves nothing.
      expect(await audience([ANA, LEO], false)).toEqual([]);
      // Archived skills are never listed.
      await q(
        "update app.skills set state = 'archived', archived_at = now(), archived_by = $2 where id = $1",
        [SK_ORG, SAM],
      );
      expect(await audience([ANA, MIA], true)).toEqual([]);
      expect(await audience([ANA, MIA], false)).toEqual([SK_ANA, SK_SALES].sort());
      await actAs(q, GLOBEX, null);
      expect(await audience([LEO], false, [SK_LEO, SK_SALES])).toEqual([SK_LEO]);
    });
  });

  it("skill_rule_impact counts the active members a rule newly covers", async () => {
    await inTx(async (q) => {
      await actAs(q, ACME, null);
      const impact = async (skillId: string, kind: string, unit: string | null) =>
        (await q("select app.skill_rule_impact($1, $2, $3) as n", [skillId, kind, unit])).rows[0].n;
      expect(await impact(SK_SALES, "unit", SALES)).toBe(3);
      expect(await impact(SK_SALES, "org", null)).toBe(5);
      expect(await impact(SK_ATLAS, "project", ATLAS)).toBe(2);
      // Mia is already covered by a rule on a team under Sales.
      const sdr = randomUUID();
      await q(
        "insert into app.org_units (id, organization_id, kind, name, path, parent_id, created_by) values ($1, $2, 'team', 'SDR', $3::uuid[], $4, $5)",
        [sdr, ACME, [SALES, sdr], SALES, SAM],
      );
      await q(
        "insert into app.unit_memberships (organization_id, unit_id, user_id, role) values ($1, $2, $3, 'member')",
        [ACME, sdr, MIA],
      );
      await rule(q, SK_SALES, "unit", sdr);
      expect(await impact(SK_SALES, "unit", SALES)).toBe(2);
      expect(await impact(SK_SALES, "org", null)).toBe(4);
      // Deactivated members count for nothing.
      await q(
        "update app.org_members set deactivated_at = now() where organization_id = $1 and user_id = $2",
        [ACME, LIA],
      );
      expect(await impact(SK_SALES, "unit", SALES)).toBe(1);
      // A company rule covers everyone.
      await rule(q, SK_SALES, "org", null);
      expect(await impact(SK_SALES, "unit", SALES)).toBe(0);
      expect(await impact(SK_SALES, "project", ATLAS)).toBe(0);
      expect(await impact(SK_ORG, "team", SALES)).toBe(0);
      await actAs(q, GLOBEX, null);
      expect(await impact(SK_ORG, "org", null)).toBe(0);
    });
  });

  it("skill_review_files answers a version's files only for a pending review of the current org", async () => {
    await inTx(async (q) => {
      const files = async () =>
        (
          await q(
            "select path, kind, text, object_key, bytes, sha256 from app.skill_review_files($1) order by path",
            [REV_ANA],
          )
        ).rows;
      await actAs(q, ACME, SAM);
      expect(await files()).toEqual([
        {
          path: "SKILL.md",
          kind: "text",
          text: "# Skill\n",
          object_key: null,
          bytes: 8,
          sha256: sha("SKILL.md"),
        },
      ]);
      await actAs(q, GLOBEX, LEO);
      expect(await files()).toEqual([]);
      await actAs(q, ACME, SAM);
      await q(
        "update app.skill_reviews set status = 'approved', decided_by = $2, decided_at = now() where id = $1",
        [REV_ANA, SAM],
      );
      expect(await files()).toEqual([]);
    });
  });

  it("drafts, working copies, imports and offers are visible only to their person (offers also to the skill's maintainers)", async () => {
    expect(await asApp(ACME, ANA, (q) => counts(q, ANA_OWNED))).toEqual(ones(ANA_OWNED));
    for (const user of [MIA, SAM, null]) {
      expect(await asApp(ACME, user, (q) => counts(q, ANA_OWNED)), String(user)).toEqual(zeroes(ANA_OWNED));
    }
    expect(await asApp(GLOBEX, LEO, (q) => counts(q, ANA_OWNED))).toEqual(zeroes(ANA_OWNED));
    expect(await asApp(GLOBEX, ANA, (q) => counts(q, ANA_OWNED))).toEqual(zeroes(ANA_OWNED));
    // Nobody writes a row for someone else.
    await asApp(ACME, MIA, async (q) => {
      expect(await failure(q, () => draft(q))).toMatch(/row-level security/);
      expect(await failure(q, () => skillImport(q))).toMatch(/row-level security/);
    });
    const offer: [string, string][] = [["skill_share_offers", `id = '${OFFER_MIA}'`]];
    for (const [user, n] of [
      [MIA, 1],
      [ANA, 1],
      [SAM, 0],
      [LIA, 0],
      [FIN, 0],
      [null, 0],
    ] as const) {
      expect(await asApp(ACME, user, (q) => counts(q, offer)), String(user)).toEqual({
        skill_share_offers: n,
      });
    }
  });

  it("the sweeps expire staged drafts, imports and reviews of the current org and report live object keys", async () => {
    await inTx(async (q) => {
      const staged = async (now: string) =>
        (await q("select kind, id, owner_user_id from app.skill_expire_staged($1) order by kind, id", [now]))
          .rows;
      const reviews = async (now: string) =>
        (await q("select id, skill_id, requested_by from app.expire_skill_reviews($1)", [now])).rows;
      const later = at(15 * DAY);
      await actAs(q, GLOBEX, null);
      expect(await staged(later)).toEqual([]);
      expect(await reviews(later)).toEqual([]);
      await actAs(q, ACME, null);
      expect(await staged(at(0))).toEqual([]);
      expect(await reviews(at(0))).toEqual([]);

      expect(await staged(later)).toEqual([
        { kind: "draft", id: DRAFT_ANA, owner_user_id: ANA },
        { kind: "import", id: IMP_ANA, owner_user_id: ANA },
      ]);
      const states = await q(
        "select (select state from app.skill_drafts where id = $1) as draft, (select status from app.skill_imports where id = $2) as imp",
        [DRAFT_ANA, IMP_ANA],
      );
      expect(states.rows[0]).toEqual({ draft: "expired", imp: "expired" });
      // An expired import still holding items is answered again until its sweep finished.
      expect(await staged(later)).toEqual([{ kind: "import", id: IMP_ANA, owner_user_id: ANA }]);
      await q("delete from app.skill_import_items where import_id = $1", [IMP_ANA]);
      expect(await staged(later)).toEqual([]);

      expect(await reviews(later)).toEqual([{ id: REV_ANA, skill_id: SK_ANA, requested_by: ANA }]);
      expect((await q("select status from app.skill_reviews where id = $1", [REV_ANA])).rows[0].status).toBe(
        "expired",
      );
      expect(await reviews(later)).toEqual([]);

      const fileKey = `org/${ACME}/skills/${SK_SALES}/${sha("logo")}`;
      const rawKey = `org/${ACME}/skill-imports/${randomUUID()}`;
      const bundleKey = `org/${ACME}/skill-bundles/${sha("bundle-live")}`;
      const deadKey = `org/${ACME}/skills/${SK_SALES}/${sha("gone")}`;
      await file(q, V_SALES, { path: "assets/logo.png", kind: "binary", text: null, object_key: fileKey });
      await q("update app.skill_imports set raw_object_key = $1 where id = $2", [rawKey, IMP_ANA]);
      await insert(q, "app.skill_bundles", {
        organization_id: ACME,
        sha256: sha("bundle-live"),
        object_key: bundleKey,
        version_ids: [V_SALES],
        bytes: 10,
      });
      const live = async () =>
        (
          await q("select * from app.skill_object_live($1) as k", [[fileKey, rawKey, bundleKey, deadKey]])
        ).rows
          .map((r) => r.k as string)
          .sort();
      expect(await live()).toEqual([fileKey, rawKey, bundleKey].sort());
      await actAs(q, GLOBEX, null);
      expect(await live()).toEqual([]);
    });
  });

  it("insert_notice: the four skill kinds honour mutes; skill.required and skill.review_requested go to the digest", async () => {
    await inTx(async (q) => {
      await actAs(q, ACME, null);
      await insert(q, "app.person_preferences", {
        organization_id: ACME,
        user_id: MIA,
        digest_enabled: true,
      });
      const notify = async (kind: string, linkKind = "skill", ref = SK_ANA) =>
        (
          await q(
            "select * from app.insert_notice($1, $2, 'system', null, null, null, 'Title', null, $3, null, $4, null)",
            [MIA, kind, linkKind, ref],
          )
        ).rows.map((r) => r.silent as boolean);
      expect(await notify("skill.offered")).toEqual([false]);
      expect(await notify("skill.review_decided")).toEqual([false]);
      expect(await notify("skill.required")).toEqual([true]);
      expect(await notify("skill.review_requested", "skill_review", REV_ANA)).toEqual([true]);
      for (const kind of [
        "skill.offered",
        "skill.required",
        "skill.review_requested",
        "skill.review_decided",
      ]) {
        await insert(q, "app.notice_mutes", { organization_id: ACME, user_id: MIA, kind });
      }
      expect(await notify("skill.offered")).toEqual([]);
      expect(await notify("skill.review_decided")).toEqual([]);
      expect(await notify("skill.required")).toEqual([]);
      expect(await notify("skill.review_requested", "skill_review", REV_ANA)).toEqual([]);
    });
  });
});
