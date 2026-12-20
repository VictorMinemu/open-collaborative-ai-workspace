import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.25 (D-03, D-07, D-20, D-33, D-38): the storage of Files. A fresh database with every migration and
 * post-migrate applied: `app.saved_files` (one person's Saved files, owner-only), `app.message_file_refs` (at most one
 * structural file reference per message), `attachments.copied_from_kind` (server-made copies) with the copy arm of
 * `app.due_attachment_sweeps`, and `app.purge_saved_files_of` (a departed member's Saved rows). Every rule a bug in the
 * API must never store is refused by a NAMED check or unique index (the name appears in the error), each bad row
 * inserted as the migrator inside a rolled-back transaction; the owner-only policy, the grants and the DEFINER purge
 * are probed as the API's role (`ocw_app`). Every name is fictional: Sam, Ana and the admin Ada in Acme; Mia in Globex
 * (Sam is also a member there).
 */

let tdb: TestDatabase;
let db: pg.Client;
/** The API's role (`ocw_app`): no RLS bypass, tenant and user set transaction-locally as withTenant() does. */
let app: pg.Client;

type Q = (text: string, values?: unknown[]) => Promise<pg.QueryResult>;

const ACME = randomUUID();
const GLOBEX = randomUUID();
const SAM = randomUUID();
const ANA = randomUUID();
const ADA = randomUUID();
const MIA = randomUUID();
const CHANNEL = randomUUID();
const MSG = randomUUID();
const ATTACHMENT = randomUUID();
const GLOBEX_CHANNEL = randomUUID();
/** Sam's two Saved files in Acme, Ana's one, Mia's one and Sam's one in Globex. */
const SAM_PLAN = randomUUID();
const SAM_NOTES = randomUUID();
const ANA_PLAN = randomUUID();
const MIA_PLAN = randomUUID();
const SAM_GLOBEX = randomUUID();
const SHA = "a".repeat(64);

/** Inserts one row of `table` from `row` (column → value) and returns it. */
async function insert(q: Q, table: string, row: Record<string, unknown>): Promise<Record<string, unknown>> {
  const keys = Object.keys(row);
  const res = await q(
    `insert into ${table} (${keys.join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")}) returning *`,
    keys.map((k) => row[k]),
  );
  return res.rows[0] as Record<string, unknown>;
}

/** A Saved file of Sam's in Acme's top folder (overridable). */
const saved = (q: Q, over: Record<string, unknown> = {}) => {
  const id = (over.id as string | undefined) ?? randomUUID();
  return insert(q, "app.saved_files", {
    id,
    organization_id: ACME,
    owner_user_id: SAM,
    folder: "",
    name: `file-${id.slice(0, 8)}.pdf`,
    object_key: `org/${ACME}/saved/${SAM}/${id}/v1`,
    size_bytes: 1234,
    content_type: "application/pdf",
    sha256: SHA,
    ...over,
  });
};

/** A message in Acme's channel by Sam (overridable). */
const message = (q: Q, over: Record<string, unknown> = {}) =>
  insert(q, "app.messages", {
    organization_id: ACME,
    conversation_id: CHANNEL,
    seq: 100 + Math.floor(Math.random() * 1_000_000),
    author_kind: "user",
    author_id: SAM,
    body: "What does clause 4 say?",
    ...over,
  });

/** An attachment of Acme's channel uploaded by Sam (overridable). */
const attachment = (q: Q, over: Record<string, unknown> = {}) =>
  insert(q, "app.attachments", {
    organization_id: ACME,
    conversation_id: CHANNEL,
    uploader_id: SAM,
    filename: "offer.pdf",
    declared_type: "application/pdf",
    size_bytes: 2048,
    ...over,
  });

/** A file reference on `messageId` (overridable; the default is a valid `attachment` reference). */
const ref = (q: Q, messageId: string, over: Record<string, unknown> = {}) =>
  insert(q, "app.message_file_refs", {
    organization_id: ACME,
    message_id: messageId,
    conversation_id: CHANNEL,
    root: "attachment",
    attachment_id: ATTACHMENT,
    name: "offer.pdf",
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
    await app.query(
      "select set_config('app.organization_id', $1, true), set_config('app.user_id', $2, true)",
      [org, user ?? ""],
    );
    return await fn((text, values) => app.query(text, values));
  } finally {
    await app.query("rollback");
  }
}

/** Switches the current ocw_app transaction to another tenant and user (as a new withTenant() would). */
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

/** Counts the rows of `table` the current session sees (optionally narrowed by `where`). */
const count = async (q: Q, table: string, where = "true", values: unknown[] = []) =>
  (await q(`select count(*)::int as n from ${table} where ${where}`, values)).rows[0].n as number;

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
  for (const u of [SAM, ANA, ADA, MIA]) {
    await q("insert into auth.user (id, name, email) values ($1, 'U', $2)", [u, `${u}@files.test`]);
  }
  for (const [org, u, role] of [
    [ACME, SAM, "standard"],
    [ACME, ANA, "standard"],
    [ACME, ADA, "admin"],
    [GLOBEX, MIA, "standard"],
    [GLOBEX, SAM, "standard"],
  ] as const) {
    await q(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Person', $3)",
      [org, u, role],
    );
  }
  for (const [conv, org, creator] of [
    [CHANNEL, ACME, SAM],
    [GLOBEX_CHANNEL, GLOBEX, MIA],
  ] as const) {
    await q(
      "insert into app.conversations (id, organization_id, kind, name, slug, created_by) values ($1, $2, 'channel', 'deals', $3, $4)",
      [conv, org, `deals-${conv.slice(0, 8)}`, creator],
    );
  }
  await q(
    "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body) values ($1, $2, $3, 1, 'user', $4, 'The offer')",
    [MSG, ACME, CHANNEL, SAM],
  );
  await q(
    "insert into app.attachments (id, organization_id, conversation_id, message_id, uploader_id, filename, declared_type, content_type, size_bytes, status) values ($1, $2, $3, $4, $5, 'offer.pdf', 'application/pdf', 'application/pdf', 2048, 'ready')",
    [ATTACHMENT, ACME, CHANNEL, MSG, SAM],
  );
  const row = (id: string, org: string, owner: string, name: string, folder = "") =>
    saved(q, {
      id,
      organization_id: org,
      owner_user_id: owner,
      folder,
      name,
      object_key: `org/${org}/saved/${owner}/${id}/v1`,
    });
  await row(SAM_PLAN, ACME, SAM, "plan.pdf");
  await row(SAM_NOTES, ACME, SAM, "notes.md", "contracts/2026/");
  await row(ANA_PLAN, ACME, ANA, "plan.pdf");
  await row(MIA_PLAN, GLOBEX, MIA, "plan.pdf");
  await row(SAM_GLOBEX, GLOBEX, SAM, "plan.pdf");
  await ref(q, MSG);
});

afterAll(async () => {
  await app?.end();
  await db?.end();
  await tdb?.stop();
});

describe("Files storage (07.25 D-03, D-07, D-20, D-33, D-38)", () => {
  it("creates both tables org-scoped, forced and under the tenant policy, Saved files also under the restrictive owner policy", async () => {
    const res = await db.query(
      `select c.relname as tbl, c.relrowsecurity as rls, c.relforcerowsecurity as force,
              (select array_agg(p.polname::text || ':' || case when p.polpermissive then 'permissive' else 'restrictive' end
                                order by p.polname)
                 from pg_policy p where p.polrelid = c.oid) as policies
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname in ('saved_files','message_file_refs')
        order by 1`,
    );
    expect(res.rows).toEqual([
      { tbl: "message_file_refs", rls: true, force: true, policies: ["tenant_isolation:permissive"] },
      {
        tbl: "saved_files",
        rls: true,
        force: true,
        policies: ["saved_files_owner_only:restrictive", "tenant_isolation:permissive"],
      },
    ]);
    // A reference goes with its message (composite key: foreign keys bypass RLS); it names no Saved file by key (a
    // reference outlives a deleted Saved file and resolves per viewer).
    const fks = await db.query(
      "select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'app.message_file_refs'::regclass and contype = 'f'",
    );
    expect(fks.rows.map((r) => r.def as string).sort()).toEqual([
      "FOREIGN KEY (organization_id) REFERENCES auth.organization(id) ON DELETE CASCADE",
      "FOREIGN KEY (organization_id, message_id) REFERENCES app.messages(organization_id, id) ON DELETE CASCADE",
    ]);
  });

  it("a second saved file with the same (organization, owner, folder, name) refused saved_files_owner_folder_name_uq", async () => {
    await inTx(async (q) => {
      expect(await failure(q, () => saved(q, { name: "plan.pdf" }))).toMatch(
        /saved_files_owner_folder_name_uq/,
      );
      // The same name in another folder, for another person or in another organization is a different file.
      expect(await failure(q, () => saved(q, { name: "plan.pdf", folder: "contracts/" }))).toBeNull();
      expect(await failure(q, () => saved(q, { name: "notes.md" }))).toBeNull();
      expect(
        await failure(q, () => saved(q, { name: "plan.pdf", owner_user_id: ANA, folder: "contracts/2026/" })),
      ).toBeNull();
    });
  });

  it("the folder trigger and saved_files_folder_check accept the same paths up to seven levels", async () => {
    await inTx(async (q) => {
      // The BEFORE trigger now checks the path first. Exercise the table check independently, too.
      await q(
        "create temporary table folder_probe (like app.saved_files including constraints) on commit drop",
      );
      await q("insert into folder_probe select * from app.saved_files where id = $1", [ANA_PLAN]);
      const checkFolder = (folder: string) => q("update folder_probe set folder = $1", [folder]);
      for (const folder of ["", "contracts/2026/", "a/b/c/d/e/f/g/", `${"x".repeat(64)}/`, "offer (2)/"]) {
        expect(await failure(q, () => saved(q, { folder })), `folder ${JSON.stringify(folder)}`).toBeNull();
        expect((await checkFolder(folder)).rowCount).toBe(1);
      }
      for (const folder of [
        "../",
        "./",
        "a/../",
        "a/./b/",
        "contracts",
        "/abs/",
        "a//",
        "a\\b/",
        "a/b/c/d/e/f/g/h/",
        `${"x".repeat(65)}/`,
      ]) {
        expect(await failure(q, () => saved(q, { folder })), `folder ${JSON.stringify(folder)}`).toMatch(
          /invalid_saved_folder/,
        );
        expect(await failure(q, () => checkFolder(folder))).toMatch(/saved_files_folder_check/);
      }
    });
  });

  it("names, sizes, digests and versions are bounded by named checks", async () => {
    await inTx(async (q) => {
      expect(await failure(q, () => saved(q, { name: "x".repeat(255) }))).toBeNull();
      for (const name of ["", "x".repeat(256), "a/b.pdf", "a\\b.pdf"]) {
        expect(await failure(q, () => saved(q, { name })), `name ${JSON.stringify(name)}`).toMatch(
          /saved_files_name_check/,
        );
      }
      expect(await failure(q, () => saved(q, { size_bytes: 0 }))).toBeNull();
      expect(await failure(q, () => saved(q, { size_bytes: -1 }))).toMatch(/saved_files_size_check/);
      for (const sha256 of ["A".repeat(64), "a".repeat(63), `${"a".repeat(63)}g`]) {
        expect(await failure(q, () => saved(q, { sha256 }))).toMatch(/saved_files_sha256_check/);
      }
      expect(await failure(q, () => saved(q, { version: 0 }))).toMatch(/saved_files_version_check/);
      const fresh = await saved(q);
      expect(fresh).toMatchObject({ version: 1, folder: "" });
      expect(fresh.created_at).toBeTruthy();
      expect(fresh.updated_at).toBeTruthy();
    });
  });

  it("a message_file_refs row with root sandbox and no path refused message_file_refs_locator_check; each root carries exactly its locator", async () => {
    await inTx(async (q) => {
      const probe = async (over: Record<string, unknown>) => {
        const m = await message(q);
        return failure(q, () => ref(q, m.id as string, { attachment_id: null, ...over }));
      };
      const scope = randomUUID();
      const file = randomUUID();
      const agent = randomUUID();
      // Accepted: exactly the locator its root needs.
      expect(await probe({ root: "attachment", attachment_id: ATTACHMENT })).toBeNull();
      expect(await probe({ root: "sandbox", agent_id: agent, path: "out/chart.html" })).toBeNull();
      expect(
        await probe({
          root: "memory",
          memory_file_id: file,
          memory_scope_id: scope,
          path: "notes/MEMORY.md",
        }),
      ).toBeNull();
      expect(await probe({ root: "saved", saved_file_id: SAM_PLAN, attachment_id: ATTACHMENT })).toBeNull();
      // Refused: a missing piece.
      expect(await probe({ root: "sandbox", agent_id: agent })).toMatch(/message_file_refs_locator_check/);
      expect(await probe({ root: "sandbox", path: "out/chart.html" })).toMatch(
        /message_file_refs_locator_check/,
      );
      expect(await probe({ root: "memory", memory_file_id: file, path: "MEMORY.md" })).toMatch(
        /message_file_refs_locator_check/,
      );
      expect(await probe({ root: "memory", memory_scope_id: scope, path: "MEMORY.md" })).toMatch(
        /message_file_refs_locator_check/,
      );
      expect(await probe({ root: "memory", memory_file_id: file, memory_scope_id: scope })).toMatch(
        /message_file_refs_locator_check/,
      );
      expect(await probe({ root: "saved", saved_file_id: SAM_PLAN })).toMatch(
        /message_file_refs_locator_check/,
      );
      expect(await probe({ root: "saved", attachment_id: ATTACHMENT })).toMatch(
        /message_file_refs_locator_check/,
      );
      expect(await probe({ root: "attachment" })).toMatch(/message_file_refs_locator_check/);
      // Refused: a locator of another root (a reference never carries two kinds of address).
      expect(await probe({ root: "attachment", attachment_id: ATTACHMENT, agent_id: agent })).toMatch(
        /message_file_refs_locator_check/,
      );
      expect(
        await probe({ root: "sandbox", agent_id: agent, path: "a.txt", attachment_id: ATTACHMENT }),
      ).toMatch(/message_file_refs_locator_check/);
      expect(await probe({ root: "attachment", attachment_id: ATTACHMENT, path: "a.txt" })).toMatch(
        /message_file_refs_locator_check/,
      );
      // An unknown root.
      expect(await probe({ root: "disk", attachment_id: ATTACHMENT })).toMatch(
        /message_file_refs_(root|locator)_check/,
      );
    });
  });

  it("two refs on one message refused message_file_refs_message_uq; deleting the message deletes its ref", async () => {
    await inTx(async (q) => {
      const m = await message(q);
      await ref(q, m.id as string);
      expect(await failure(q, () => ref(q, m.id as string))).toMatch(/message_file_refs_message_uq/);
      expect(await count(q, "app.message_file_refs", "message_id = $1", [m.id])).toBe(1);
      await q("delete from app.messages where id = $1", [m.id]);
      expect(await count(q, "app.message_file_refs", "message_id = $1", [m.id])).toBe(0);
      // A reference only names a message of its own organization.
      const other = await insert(q, "app.messages", {
        organization_id: GLOBEX,
        conversation_id: GLOBEX_CHANNEL,
        seq: 7,
        author_kind: "user",
        author_id: MIA,
        body: "x",
      });
      expect(await failure(q, () => ref(q, other.id as string))).toMatch(/message_file_refs_message_fk/);
    });
  });

  it("copied_from_kind 'upload' refused attachments_copied_from_kind_check; attachment, saved and null accepted", async () => {
    await inTx(async (q) => {
      for (const kind of ["attachment", "saved", null]) {
        expect(await failure(q, () => attachment(q, { copied_from_kind: kind })), String(kind)).toBeNull();
      }
      expect(await failure(q, () => attachment(q, { copied_from_kind: "upload" }))).toMatch(
        /attachments_copied_from_kind_check/,
      );
      // The column is optional: an insert that does not name it (every browser upload) stores null.
      expect((await attachment(q)).copied_from_kind).toBeNull();
    });
  });

  it("a Saved file is its owner's alone: another member, an admin, a user-less session and another tenant read 0 rows", async () => {
    const savedIds = async (q: Q) =>
      (await q("select id from app.saved_files order by id")).rows.map((r) => r.id as string);
    expect(await asApp(ACME, SAM, savedIds)).toEqual([SAM_PLAN, SAM_NOTES].sort());
    expect(await asApp(ACME, ANA, savedIds)).toEqual([ANA_PLAN]);
    expect(await asApp(ACME, ADA, savedIds)).toEqual([]);
    expect(await asApp(ACME, null, savedIds)).toEqual([]);
    expect(await asApp(GLOBEX, MIA, savedIds)).toEqual([MIA_PLAN]);
    // Sam in Globex reads only his Globex row; nobody in Globex reads Acme's.
    expect(await asApp(GLOBEX, SAM, savedIds)).toEqual([SAM_GLOBEX]);
    for (const as of [MIA, SAM, null]) {
      expect(
        await asApp(GLOBEX, as, (q) => count(q, "app.saved_files", "organization_id = $1", [ACME])),
        `Globex as ${as ?? "user-less"}`,
      ).toBe(0);
    }
    await asApp(ACME, ANA, async (q) => {
      // Ana cannot hand herself Sam's file, write one in his name, or rename his.
      expect(await failure(q, () => saved(q, { owner_user_id: SAM }))).toMatch(/row-level security/);
      expect(
        (await q("update app.saved_files set name = 'mine.pdf' where id = $1", [SAM_PLAN])).rowCount,
      ).toBe(0);
      expect((await q("delete from app.saved_files where id = $1", [SAM_PLAN])).rowCount).toBe(0);
      // The ownership trigger refuses the change before the same WITH CHECK as the forbidden insert above.
      expect(
        await failure(q, () =>
          q("update app.saved_files set owner_user_id = $1 where id = $2", [SAM, ANA_PLAN]),
        ),
      ).toMatch(/saved_identity_changed/);
      expect(await savedIds(q)).toEqual([ANA_PLAN]);
      expect(await failure(q, () => saved(q, { owner_user_id: ANA, name: "budget.xlsx" }))).toBeNull();
    });
    // Sam writes his own rows.
    await asApp(ACME, SAM, async (q) => {
      expect(
        (await q("update app.saved_files set name = 'plan v2.pdf' where id = $1", [SAM_PLAN])).rowCount,
      ).toBe(1);
    });
  });

  it("file references are tenant-scoped; the app role never truncates either table", async () => {
    expect(await asApp(ACME, ANA, (q) => count(q, "app.message_file_refs"))).toBe(1);
    expect(await asApp(ACME, null, (q) => count(q, "app.message_file_refs"))).toBe(1);
    for (const as of [MIA, null]) {
      expect(await asApp(GLOBEX, as, (q) => count(q, "app.message_file_refs"))).toBe(0);
    }
    await asApp(GLOBEX, MIA, async (q) => {
      expect(await failure(q, () => ref(q, MSG))).toMatch(/row-level security/);
    });
    for (const tbl of ["app.saved_files", "app.message_file_refs"]) {
      await asApp(ACME, SAM, async (q) => {
        expect(await failure(q, () => q(`truncate ${tbl}`)), tbl).toMatch(/permission denied/);
      });
    }
  });

  it("the attachment sweep returns a copy never sent after 24 h, and keeps today's rules for browser uploads", async () => {
    await inTx(async (q) => {
      const old = "now() - interval '25 hours'";
      const make = async (over: Record<string, unknown>, createdAt = old) => {
        const a = await attachment(q, { status: "ready", ...over });
        await q(`update app.attachments set created_at = ${createdAt} where id = $1`, [a.id]);
        return a.id as string;
      };
      const linkedMsg = await message(q);
      const copy = await make({ copied_from_kind: "saved" });
      const copyOfAttachment = await make({ copied_from_kind: "attachment" });
      const browserUpload = await make({});
      const youngCopy = await make({ copied_from_kind: "saved" }, "now() - interval '23 hours'");
      const sentCopy = await make({ copied_from_kind: "attachment", message_id: linkedMsg.id });
      const pendingUpload = await make({ status: "pending" });
      const purgedCopy = await make({ copied_from_kind: "saved" });
      await q("update app.attachments set purged_at = now() where id = $1", [purgedCopy]);
      const due = new Set(
        (await q("select id from app.due_attachment_sweeps(1000)")).rows.map((r) => r.id as string),
      );
      expect(due.has(copy), "an unsent copy of a Saved file").toBe(true);
      expect(due.has(copyOfAttachment), "an unsent copy of an attachment").toBe(true);
      expect(due.has(browserUpload), "a ready unlinked browser upload").toBe(false);
      expect(due.has(youngCopy), "a copy younger than 24 h").toBe(false);
      expect(due.has(sentCopy), "a copy linked to a message").toBe(false);
      expect(due.has(pendingUpload), "a pending browser upload (today's arm)").toBe(true);
      expect(due.has(purgedCopy), "a copy already purged").toBe(false);
      expect(due.has(ATTACHMENT), "a sent browser upload").toBe(false);
    });
  });

  it("purge_saved_files_of refuses an active member and, once deactivated, deletes only their Saved rows in the caller's organization", async () => {
    const privileges = await db.query(
      `select has_function_privilege('ocw_app', 'app.purge_saved_files_of(uuid)', 'execute') as app,
              has_function_privilege('public', 'app.purge_saved_files_of(uuid)', 'execute') as public,
              (select prosecdef from pg_proc where oid = 'app.purge_saved_files_of(uuid)'::regprocedure) as definer,
              (select proconfig from pg_proc where oid = 'app.purge_saved_files_of(uuid)'::regprocedure) as config`,
    );
    expect(privileges.rows[0]).toEqual({
      app: true,
      public: false,
      definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
    });
    await asApp(ACME, ADA, async (q) => {
      // Active Sam: refused, nothing deleted.
      expect(await failure(q, () => q("select * from app.purge_saved_files_of($1)", [SAM]))).toMatch(
        /purge_saved_files_member_active/,
      );
      // Mia is no member of Acme (deactivated or not elsewhere): refused from Acme.
      expect(await failure(q, () => q("select * from app.purge_saved_files_of($1)", [MIA]))).toMatch(
        /purge_saved_files_member_active/,
      );
      await actAs(q, ACME, SAM);
      expect(await count(q, "app.saved_files")).toBe(2);

      // The admin deactivates Sam in Acme; the purge returns his Acme rows (ids, keys, sizes) and deletes them.
      await actAs(q, ACME, ADA);
      await q(
        "update app.org_members set deactivated_at = now() where organization_id = $1 and user_id = $2",
        [ACME, SAM],
      );
      const purged = await q("select * from app.purge_saved_files_of($1) order by id", [SAM]);
      expect(purged.rows).toEqual(
        [SAM_PLAN, SAM_NOTES].sort().map((id) => ({
          id,
          object_key: `org/${ACME}/saved/${SAM}/${id}/v1`,
          size_bytes: "1234",
        })),
      );
      // A second call finds nothing left.
      expect((await q("select * from app.purge_saved_files_of($1)", [SAM])).rows).toEqual([]);
      await actAs(q, ACME, SAM);
      expect(await count(q, "app.saved_files")).toBe(0);
      // Ana's Acme row, Sam's Globex row and Mia's are untouched.
      await actAs(q, ACME, ANA);
      expect(await count(q, "app.saved_files")).toBe(1);
      await actAs(q, GLOBEX, SAM);
      expect(await count(q, "app.saved_files")).toBe(1);
      await actAs(q, GLOBEX, MIA);
      expect(await count(q, "app.saved_files")).toBe(1);
    });
    // No tenant context: refused.
    await app.query("begin");
    try {
      await expect(app.query("select * from app.purge_saved_files_of($1)", [SAM])).rejects.toThrow(
        /purge_saved_files_member_active/,
      );
    } finally {
      await app.query("rollback");
    }
  });
});
