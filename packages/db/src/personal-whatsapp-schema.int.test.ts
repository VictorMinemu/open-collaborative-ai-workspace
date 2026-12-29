import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase } from "./testing";

// Phase 34 (D-01, D-02, D-06): every personal WhatsApp table is its owner's alone. An admin of the same organization,
// another member, a user-less transaction and another organization read nothing, and the purge functions return ids
// or counts only.
const PERSONAL = [
  "messaging_personal",
  "messaging_personal_chats",
  "messaging_personal_messages",
  "messaging_personal_cursors",
  "messaging_personal_drafts",
  "messaging_personal_aliases",
] as const;
const hex = (c: string) => c.repeat(64);
const POST_MIGRATE = join(import.meta.dirname, "../sql/post-migrate.sql");
/** A fresh member of `org` (no link yet). */
async function newMember() {
  const id = randomUUID();
  await mig.query("insert into auth.user(id,name,email) values ($1,'Test',$2)", [id, `${id}@example.test`]);
  await mig.query(
    "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'M','standard')",
    [org, id],
  );
  return id;
}

let db: Awaited<ReturnType<typeof startTestDatabase>>;
let mig: pg.Client, app: pg.Client;
const org = randomUUID(),
  other = randomUUID(),
  owner = randomUUID(),
  admin = randomUUID(),
  member = randomUUID(),
  foreign = randomUUID(),
  agent = randomUUID();
async function as<T extends pg.QueryResultRow = Record<string, unknown>>(
  tenant: string,
  user: string | null,
  statement: string,
  params: unknown[] = [],
) {
  await app.query("begin");
  try {
    await app.query("select set_config('app.organization_id',$1,true),set_config('app.user_id',$2,true)", [
      tenant,
      user ?? "",
    ]);
    const result = await app.query<T>(statement, params);
    await app.query("commit");
    return result;
  } catch (error) {
    await app.query("rollback");
    throw error;
  }
}
type Seed = { link: string; chat: string; message: string; automation: string; draft: string };
async function seed(user: string, at = "now()"): Promise<Seed> {
  const link = (
    await mig.query(
      `insert into app.messaging_links(organization_id,created_by,owner_user_id,provider,mode,label,retention_days,retention_by,
        retention_revision,retention_at,risk_by,risk_at)
       values ($1,$2,$2,'whatsapp','personal','WhatsApp',14,$2,1,now(),$2,now()) returning id`,
      [org, user],
    )
  ).rows[0].id as string;
  await mig.query(
    "insert into app.messaging_personal(organization_id,link_id,owner_user_id,retention_days) values ($1,$2,$3,14)",
    [org, link, user],
  );
  const secret = (
    await mig.query(
      "insert into app.secrets(organization_id,name,kind,ciphertext,iv,tag) values ($1,$2,'messaging_address','x','x','x') returning id",
      [org, randomUUID()],
    )
  ).rows[0].id as string;
  const chat = (
    await mig.query(
      "insert into app.messaging_personal_chats(organization_id,link_id,owner_user_id,handle,address_id,name,allowed,allowed_at) values ($1,$2,$3,$4,$5,'Work',true,now()) returning id",
      [org, link, user, randomBytes(32).toString("hex"), secret],
    )
  ).rows[0].id as string;
  const message = (
    await mig.query(
      `insert into app.messaging_personal_messages(organization_id,link_id,chat_id,owner_user_id,provider_key,from_me,kind,body,sent_at,source,expires_at)
       values ($1,$2,$3,$4,$5,true,'text','Hello',${at},'live',${at}+interval '14 days') returning id`,
      [org, link, chat, user, hex("b")],
    )
  ).rows[0].id as string;
  const automation = (
    await mig.query(
      `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, schedule_cron,
        time_zone, target_kind, source_kind, next_run_at)
       values ($1, 'Follow-up', $2, $3, $3, 'schedule', '*/5 * * * *', 'UTC', 'dm', 'personal_whatsapp', now()) returning id`,
      [org, agent, user],
    )
  ).rows[0].id as string;
  await mig.query(
    "insert into app.messaging_personal_cursors(organization_id,automation_id,chat_id,owner_user_id,last_seq) values ($1,$2,$3,$4,1)",
    [org, automation, chat, user],
  );
  const draft = (
    await mig.query(
      "insert into app.messaging_personal_drafts(organization_id,link_id,chat_id,owner_user_id,agent_id,event_id,body,digest) values ($1,$2,$3,$4,$5,$6,'Reply',$7) returning id",
      [org, link, chat, user, agent, randomUUID(), hex("c")],
    )
  ).rows[0].id as string;
  // A group sender's phone id handle and the lid handle it maps to (opaque HMACs, never ids).
  await mig.query(
    "insert into app.messaging_personal_aliases(organization_id,link_id,owner_user_id,alias_handle,canonical_handle) values ($1,$2,$3,$4,$5)",
    [org, link, user, randomBytes(32).toString("hex"), randomBytes(32).toString("hex")],
  );
  return { link, chat, message, automation, draft };
}

beforeAll(async () => {
  db = await startTestDatabase();
  mig = new pg.Client({ connectionString: db.migratorUrl });
  app = new pg.Client({ connectionString: db.appUrl });
  await mig.connect();
  await app.connect();
  for (const id of [org, other])
    await mig.query("insert into auth.organization(id,name,slug) values ($1,'Test',$2)", [id, id]);
  for (const [id, tenant, role] of [
    [owner, org, "standard"],
    [admin, org, "admin"],
    [member, org, "standard"],
    [foreign, other, "admin"],
  ] as const) {
    await mig.query("insert into auth.user(id,name,email) values ($1,'Test',$2)", [id, `${id}@example.test`]);
    await mig.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Member',$3)",
      [tenant, id, role],
    );
  }
  await mig.query(
    "insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id, scope, owner_user_id) values ($1, $2, 'Alter', 'alter', 'x', 'mock', 'mock-1', 'personal', $3)",
    [agent, org, owner],
  );
}, 240_000);
afterAll(async () => {
  await app?.end();
  await mig?.end();
  await db?.stop();
});

describe("personal WhatsApp schema", () => {
  it("lets only the owner read or write any personal row", async () => {
    const mine = await seed(owner);
    const count = async (tenant: string, user: string | null, table: string) =>
      Number(
        (await as<{ n: number }>(tenant, user, `select count(*)::int as n from app.${table}`)).rows[0]?.n,
      );
    for (const table of PERSONAL) {
      expect(await count(org, owner, table), table).toBe(1);
      for (const [tenant, user] of [
        [org, admin],
        [org, member],
        [org, null],
        [other, foreign],
        [other, owner],
      ] as const)
        expect(await count(tenant, user, table), `${table} as ${user ?? "user-less"} in ${tenant}`).toBe(0);
      await expect(as(org, owner, `truncate app.${table}`), `${table} truncate`).rejects.toThrow(
        /permission/,
      );
    }
    // The link row: hidden from other members (admins included), visible user-less (the controller).
    const links = (tenant: string, user: string | null) =>
      as(tenant, user, "select id from app.messaging_links where mode = 'personal'");
    expect((await links(org, owner)).rowCount).toBe(1);
    expect((await links(org, null)).rowCount).toBe(1);
    expect((await links(org, admin)).rowCount).toBe(0);
    expect((await links(org, member)).rowCount).toBe(0);
    expect((await links(other, foreign)).rowCount).toBe(0);
    // Another member cannot write a row in the owner's name, nor hand their own over.
    await expect(
      as(
        org,
        member,
        "insert into app.messaging_personal_chats(organization_id,link_id,owner_user_id,handle) values ($1,$2,$3,$4)",
        [org, mine.link, owner, hex("d")],
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      as(org, owner, "update app.messaging_personal_chats set owner_user_id = $1", [member]),
    ).rejects.toThrow();
    expect((await as(org, member, "update app.messaging_personal_messages set body = 'x'")).rowCount).toBe(0);
    expect((await as(org, admin, "delete from app.messaging_personal_drafts")).rowCount).toBe(0);
    // Message rows change only in body, expiry and edit time.
    await expect(
      as(org, owner, "update app.messaging_personal_messages set from_me = false"),
    ).rejects.toThrow(/permission/);
  });

  it("shows the organization switch to every member and to nobody elsewhere", async () => {
    await mig.query(
      "insert into app.messaging_org_settings(organization_id, personal_whatsapp) values ($1, true)",
      [org],
    );
    for (const user of [owner, member, admin])
      expect((await as(org, user, "select personal_whatsapp from app.messaging_org_settings")).rows).toEqual([
        { personal_whatsapp: true },
      ]);
    expect((await as(other, foreign, "select * from app.messaging_org_settings")).rowCount).toBe(0);
    await expect(as(org, admin, "truncate app.messaging_org_settings")).rejects.toThrow(/permission/);
  });

  it("refuses links, windows and texts outside the model", async () => {
    const link = (mode: string, ownerId: string | null, provider = "whatsapp") =>
      mig.query(
        "insert into app.messaging_links(organization_id,created_by,owner_user_id,provider,mode,label) values ($1,$2,$3,$4,$5,'X')",
        [org, member, ownerId, provider, mode],
      );
    await expect(link("personal", null)).rejects.toThrow(/messaging_link_personal/);
    await expect(link("shared", member)).rejects.toThrow(/messaging_link_personal/);
    await expect(link("personal", member, "telegram")).rejects.toThrow(/messaging_link_personal/);
    await link("personal", member);
    await expect(link("personal", member)).rejects.toThrow(/messaging_personal_owner_uq/);
    const { rows } = await mig.query("select id from app.messaging_links where owner_user_id = $1", [member]);
    const id = rows[0].id as string;
    const personal = (history: number, retention: number) =>
      mig.query(
        "insert into app.messaging_personal(organization_id,link_id,owner_user_id,history_days,retention_days) values ($1,$2,$3,$4,$5)",
        [org, id, member, history, retention],
      );
    await expect(personal(20, 14)).rejects.toThrow(/messaging_personal_window_check/);
    await expect(personal(14, 31)).rejects.toThrow(/messaging_personal_window_check/);
    await personal(7, 14);
    const chat = (
      await mig.query(
        "insert into app.messaging_personal_chats(organization_id,link_id,owner_user_id,handle) values ($1,$2,$3,$4) returning id",
        [org, id, member, hex("e")],
      )
    ).rows[0].id as string;
    await expect(
      mig.query(
        `insert into app.messaging_personal_messages(organization_id,link_id,chat_id,owner_user_id,provider_key,from_me,kind,body,sent_at,source,expires_at)
         values ($1,$2,$3,$4,$5,true,'text',$6,now(),'live',now()+interval '1 day')`,
        [org, id, chat, member, hex("f"), "x".repeat(4097)],
      ),
    ).rejects.toThrow(/messaging_personal_message_check/);
    await expect(
      mig.query(
        "insert into app.messaging_personal_drafts(organization_id,link_id,chat_id,owner_user_id,agent_id,event_id,digest,state) values ($1,$2,$3,$4,$5,$6,$7,'sent')",
        [org, id, chat, member, agent, randomUUID(), hex("a")],
      ),
    ).rejects.toThrow(/messaging_personal_draft_check/);
    // A chat of another member's link cannot be attached to this one.
    await expect(
      mig.query(
        "insert into app.messaging_personal_chats(organization_id,link_id,owner_user_id,handle) values ($1,$2,$3,$4)",
        [org, id, owner, hex("1")],
      ),
    ).rejects.toThrow(/messaging_personal_chats_link_fk/);
  });

  it("keeps the owner fixed and lets a personal fingerprint go only once released", async () => {
    const extra = randomUUID();
    await mig.query("insert into auth.user(id,name,email) values ($1,'Test',$2)", [
      extra,
      `${extra}@example.test`,
    ]);
    await mig.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'M','standard')",
      [org, extra],
    );
    const id = (
      await mig.query(
        "insert into app.messaging_links(organization_id,created_by,owner_user_id,provider,mode,label,fingerprint,claimed,status) values ($1,$2,$2,'whatsapp','personal','X','fp-1',true,'connected') returning id",
        [org, extra],
      )
    ).rows[0].id as string;
    await expect(
      mig.query("update app.messaging_links set owner_user_id = $1 where id = $2", [admin, id]),
    ).rejects.toThrow(/invalid account transition/);
    await expect(
      mig.query("update app.messaging_links set fingerprint = null where id = $1", [id]),
    ).rejects.toThrow(/invalid account transition/);
    await expect(
      mig.query(
        "update app.messaging_links set fingerprint = 'fp-2', claimed = false, status = 'disconnected' where id = $1",
        [id],
      ),
    ).rejects.toThrow(/invalid account transition/);
    await mig.query(
      "update app.messaging_links set fingerprint = null, masked = null, claimed = false, status = 'disconnected' where id = $1",
      [id],
    );
    await mig.query(
      "update app.messaging_links set fingerprint = 'fp-3', claimed = true, status = 'connected' where id = $1",
      [id],
    );
    // Org links keep today's rule: a fingerprint never changes or clears.
    const desk = (
      await mig.query(
        "insert into app.messaging_links(organization_id,created_by,provider,mode,label,fingerprint) values ($1,$2,'whatsapp','shared','Desk','fp-desk') returning id",
        [org, admin],
      )
    ).rows[0].id as string;
    await expect(
      mig.query(
        "update app.messaging_links set fingerprint = null, claimed = false, status = 'disconnected' where id = $1",
        [desk],
      ),
    ).rejects.toThrow(/invalid account transition/);
  });

  it("shortens stored text with a lower retention and never lengthens it", async () => {
    const extra = randomUUID();
    await mig.query("insert into auth.user(id,name,email) values ($1,'Test',$2)", [
      extra,
      `${extra}@example.test`,
    ]);
    await mig.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'M','standard')",
      [org, extra],
    );
    const s = await seed(extra, "now() - interval '1 day'");
    const expiry = async () =>
      Date.parse(
        (await mig.query("select expires_at from app.messaging_personal_messages where id = $1", [s.message]))
          .rows[0].expires_at,
      );
    const before = await expiry();
    await as(org, extra, "update app.messaging_personal set retention_days = 3, history_days = 3");
    const shorter = await expiry();
    expect(shorter).toBeLessThan(before);
    const sent = Date.parse(
      (await mig.query("select sent_at from app.messaging_personal_messages where id = $1", [s.message]))
        .rows[0].sent_at,
    );
    expect(shorter).toBeLessThanOrEqual(sent + 3 * 86_400_000);
    await as(org, extra, "update app.messaging_personal set retention_days = 20");
    expect(await expiry()).toBe(shorter);
  });

  it("purges expired text and stale drafts, a member's whole personal data, and old key receipts", async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    for (const id of [a, b]) {
      await mig.query("insert into auth.user(id,name,email) values ($1,'Test',$2)", [
        id,
        `${id}@example.test`,
      ]);
      await mig.query(
        "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'M','standard')",
        [org, id],
      );
    }
    const sa = await seed(a, "now() - interval '20 days'");
    const sb = await seed(b);
    await mig.query(
      "update app.messaging_personal_drafts set created_at = now() - interval '2 hours' where id = $1",
      [sa.draft],
    );
    const purged = await as(org, null, "select * from app.purge_expired_personal_messages()");
    expect(purged.rows[0]).toMatchObject({ messages: expect.any(Number), drafts: expect.any(Number) });
    expect(Number(purged.rows[0]?.messages)).toBeGreaterThanOrEqual(1);
    expect(Number(purged.rows[0]?.drafts)).toBeGreaterThanOrEqual(1);
    const left = await mig.query(
      "select (select count(*)::int from app.messaging_personal_messages where id = $1) as old, (select count(*)::int from app.messaging_personal_messages where id = $2) as fresh, (select body from app.messaging_personal_drafts where id = $3) as draft, (select body from app.messaging_personal_drafts where id = $4) as recent",
      [sa.message, sb.message, sa.draft, sb.draft],
    );
    expect(left.rows[0]).toEqual({ old: 0, fresh: 1, draft: null, recent: "Reply" });

    // The whole personal data of one member, nobody else's; in the caller's organization only.
    await expect(
      as(other, null, "select * from app.purge_personal_whatsapp_of($1,$2)", [org, b]),
    ).rejects.toThrow();
    await expect(
      as(org, a, "select * from app.purge_personal_whatsapp_of($1,$2)", [org, b]),
    ).rejects.toThrow();
    const gone = await as(org, b, "select * from app.purge_personal_whatsapp_of($1,$2)", [org, b]);
    expect(gone.rows).toEqual([{ link_id: sb.link }]);
    const rest = async (user: string) =>
      (
        await mig.query(
          `select (select count(*)::int from app.messaging_personal_chats where owner_user_id = $1) as chats,
            (select count(*)::int from app.messaging_personal_messages where owner_user_id = $1) as messages,
            (select count(*)::int from app.messaging_personal_cursors where owner_user_id = $1) as cursors,
            (select count(*)::int from app.messaging_personal_drafts where owner_user_id = $1) as drafts,
            (select count(*)::int from app.messaging_personal_aliases where owner_user_id = $1) as aliases`,
          [user],
        )
      ).rows[0];
    expect(await rest(b)).toEqual({ chats: 0, messages: 0, cursors: 0, drafts: 0, aliases: 0 });
    expect(await rest(a)).toEqual({ chats: 1, messages: 0, cursors: 1, drafts: 1, aliases: 1 });
    expect(
      (
        await mig.query(
          "select count(*)::int as n from app.secrets where kind = 'messaging_address' and id in (select address_id from app.messaging_personal_chats where owner_user_id = $1)",
          [a],
        )
      ).rows[0].n,
    ).toBe(1);

    // Key receipts: past generations go, and only the newest `keep` of the current one stay.
    await mig.query("update app.messaging_links set generation = 2 where id = $1", [sa.link]);
    for (const [generation, revision] of [
      [1, 1],
      [2, 1],
      [2, 2],
      [2, 3],
    ])
      await mig.query(
        "insert into app.messaging_key_receipts(organization_id,link_id,generation,operation,revision,digest) values ($1,$2,$3,$4,$5,'d')",
        [org, sa.link, generation, randomUUID(), revision],
      );
    const pruned = await as<{ n: number }>(org, null, "select app.prune_messaging_key_receipts($1, 2) as n", [
      sa.link,
    ]);
    expect(Number(pruned.rows[0]?.n)).toBe(2);
    expect(
      (
        await mig.query(
          "select generation, revision from app.messaging_key_receipts where link_id = $1 order by revision",
          [sa.link],
        )
      ).rows,
    ).toEqual([
      { generation: 2, revision: 2 },
      { generation: 2, revision: 3 },
    ]);
    await expect(
      as(other, null, "select app.prune_messaging_key_receipts($1, 0)", [sa.link]),
    ).resolves.toMatchObject({
      rows: [{ prune_messaging_key_receipts: 0 }],
    });
  });

  it("reconciles a sender's phone id and lid, tombstones first, only for the link's owner (security follow-up)", async () => {
    const extra = randomUUID();
    await mig.query("insert into auth.user(id,name,email) values ($1,'Test',$2)", [
      extra,
      `${extra}@example.test`,
    ]);
    await mig.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'M','standard')",
      [org, extra],
    );
    const s = await seed(extra);
    const [phone, lid, k1, k2] = [hex("1"), hex("2"), hex("3"), hex("4")];
    const insert = (key: string, sender: string, revoked: boolean) =>
      mig.query(
        `insert into app.messaging_personal_messages(organization_id,link_id,chat_id,owner_user_id,provider_key,from_me,
          sender_handle,kind,body,sent_at,source,expires_at,revoked_at)
         values ($1,$2,$3,$4,$5,false,$6,'text',$7,now(),'live',now()+interval '14 days',$8)`,
        [org, s.link, s.chat, extra, key, sender, revoked ? null : "Readable", revoked ? new Date() : null],
      );
    // k1: read under the lid, deleted under the phone id (nothing linked them); k2: read under the phone id.
    await insert(k1, lid, false);
    await insert(k1, phone, true);
    await insert(k2, phone, false);
    const call = (
      tenant: string,
      user: string | null,
      p: string | null,
      l: string | null,
      key: string,
      chat = s.chat,
    ) =>
      as<{ sender_handle: string; revoked: boolean }>(
        tenant,
        user,
        "select * from app.personal_sender($1, $2, $3, $4, $5, false)",
        [s.link, p, l, chat, key],
      );

    // Refused for anyone but the owner, in the owner's organization, on the owner's own chat.
    for (const [tenant, user] of [
      [org, member],
      [org, admin],
      [org, null],
      [other, foreign],
      [other, extra],
    ] as const)
      await expect(call(tenant, user, phone, lid, k1), `${user ?? "user-less"} in ${tenant}`).rejects.toThrow(
        /personal_sender_denied/,
      );
    // Another member's chat (the owner seeded by the first test), even with the caller's own link.
    const ownerChat = (
      await mig.query("select id from app.messaging_personal_chats where owner_user_id = $1 limit 1", [owner])
    ).rows[0].id as string;
    await expect(call(org, extra, phone, lid, k1, ownerChat)).rejects.toThrow(/personal_sender_denied/);
    await expect(call(org, extra, "not-a-handle", lid, k1)).rejects.toThrow(/personal_sender_invalid/);
    await expect(call(org, extra, null, null, k1)).rejects.toThrow(/personal_sender_invalid/);
    // The mapping is written only through the function.
    await expect(
      as(
        org,
        extra,
        "insert into app.messaging_personal_aliases(organization_id,link_id,owner_user_id,alias_handle,canonical_handle) values ($1,$2,$3,$4,$5)",
        [org, s.link, extra, hex("5"), hex("6")],
      ),
    ).rejects.toThrow(/permission/);
    await expect(
      as(org, extra, "update app.messaging_personal_aliases set canonical_handle = $1", [hex("6")]),
    ).rejects.toThrow(/permission/);

    // The owner: the tombstone wins over the readable copy, every row moves to the lid, the mapping is kept.
    expect((await call(org, extra, phone, lid, k1)).rows).toEqual([{ sender_handle: lid, revoked: true }]);
    const rows = await mig.query(
      "select provider_key, sender_handle, revoked_at is not null as revoked, body from app.messaging_personal_messages where link_id = $1 and sender_handle is not null order by provider_key",
      [s.link],
    );
    expect(rows.rows).toEqual([
      { provider_key: k1, sender_handle: lid, revoked: true, body: null },
      { provider_key: k2, sender_handle: lid, revoked: false, body: "Readable" },
    ]);
    // A later item with the phone id alone resolves to the lid, and sees the tombstone.
    expect((await call(org, extra, phone, null, k1)).rows).toEqual([{ sender_handle: lid, revoked: true }]);
    expect((await call(org, extra, phone, null, k2)).rows).toEqual([{ sender_handle: lid, revoked: false }]);
    expect((await call(org, extra, null, lid, k1)).rows).toEqual([{ sender_handle: lid, revoked: true }]);
    // An unknown phone id stays its own handle.
    expect((await call(org, extra, hex("7"), null, k1)).rows).toEqual([
      { sender_handle: hex("7"), revoked: false },
    ]);
    const aliases = await as(
      org,
      extra,
      "select alias_handle, canonical_handle from app.messaging_personal_aliases where link_id = $1 and alias_handle = $2",
      [s.link, phone],
    );
    expect(aliases.rows).toEqual([{ alias_handle: phone, canonical_handle: lid }]);
  });

  it("erases a draft's text once it is cancelled or refused", async () => {
    const extra = randomUUID();
    await mig.query("insert into auth.user(id,name,email) values ($1,'Test',$2)", [
      extra,
      `${extra}@example.test`,
    ]);
    await mig.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'M','standard')",
      [org, extra],
    );
    const s = await seed(extra);
    const second = (
      await mig.query(
        "insert into app.messaging_personal_drafts(organization_id,link_id,chat_id,owner_user_id,agent_id,event_id,body,digest) values ($1,$2,$3,$4,$5,$6,'Other',$7) returning id",
        [org, s.link, s.chat, extra, agent, randomUUID(), hex("c")],
      )
    ).rows[0].id as string;
    await as(org, extra, "update app.messaging_personal_drafts set state = 'cancelled' where id = $1", [
      s.draft,
    ]);
    await as(org, extra, "update app.messaging_personal_drafts set state = 'refused' where id = $1", [
      second,
    ]);
    const { rows } = await mig.query(
      "select body from app.messaging_personal_drafts where id = any($1::uuid[])",
      [[s.draft, second]],
    );
    expect(rows).toEqual([{ body: null }, { body: null }]);
  });

  it("prunes key receipts of personal links only, never an organization link's (WR-05)", async () => {
    const shared = (
      await mig.query(
        `insert into app.messaging_links(organization_id,created_by,provider,mode,label,retention_days,retention_by,
          retention_revision,retention_at,risk_by,risk_at,generation)
         values ($1,$2,'whatsapp','shared','Inbox',14,$2,1,now(),$2,now(),2) returning id`,
        [org, admin],
      )
    ).rows[0].id as string;
    for (const [generation, revision] of [
      [1, 1],
      [2, 1],
      [2, 2],
    ])
      await mig.query(
        "insert into app.messaging_key_receipts(organization_id,link_id,generation,operation,revision,digest) values ($1,$2,$3,$4,$5,'d')",
        [org, shared, generation, randomUUID(), revision],
      );
    const pruned = await as<{ n: number }>(org, null, "select app.prune_messaging_key_receipts($1, 0) as n", [
      shared,
    ]);
    expect(Number(pruned.rows[0]?.n)).toBe(0);
    expect(
      (
        await mig.query("select count(*)::int as n from app.messaging_key_receipts where link_id = $1", [
          shared,
        ])
      ).rows[0].n,
    ).toBe(3);
  });

  it("settles drafts stuck before or during their one attempt, erasing their text, never resending (WR-01)", async () => {
    const user = await newMember();
    const s = await seed(user);
    const draft = async (state: string, set: string) => {
      const id = (
        await mig.query(
          "insert into app.messaging_personal_drafts(organization_id,link_id,chat_id,owner_user_id,agent_id,event_id,body,digest) values ($1,$2,$3,$4,$5,$6,'Text',$7) returning id",
          [org, s.link, s.chat, user, agent, randomUUID(), hex("d")],
        )
      ).rows[0].id as string;
      await mig.query(`update app.messaging_personal_drafts set state = $2, ${set} where id = $1`, [
        id,
        state,
      ]);
      return id;
    };
    const ids = {
      oldAttempt: await draft(
        "attempting",
        "attempt_id = gen_random_uuid(), attempted_at = now() - interval '10 minutes'",
      ),
      newAttempt: await draft(
        "attempting",
        "attempt_id = gen_random_uuid(), attempted_at = now() - interval '1 minute'",
      ),
      oldQueued: await draft("queued", "updated_at = now() - interval '20 minutes'"),
      newQueued: await draft("queued", "updated_at = now() - interval '1 minute'"),
    };
    // The tick finds the organizations with stuck drafts (ids only), then settles each in its own tenant.
    const orgs = await as<{ organization_id: string }>(
      org,
      null,
      "select organization_id from app.personal_stale_draft_orgs(100)",
    );
    expect(orgs.rows).toContainEqual({ organization_id: org });
    await expect(as(org, user, "select * from app.settle_stale_personal_drafts()")).rejects.toThrow();
    expect((await as(other, null, "select * from app.settle_stale_personal_drafts()")).rows).toEqual([]);
    const settled = await as(org, null, "select * from app.settle_stale_personal_drafts()");
    expect(settled.rows).toEqual(
      expect.arrayContaining([
        {
          organization_id: org,
          draft_id: ids.oldAttempt,
          owner_user_id: user,
          agent_id: agent,
          attempt_id: expect.any(String),
          outcome: "unknown",
        },
        {
          organization_id: org,
          draft_id: ids.oldQueued,
          owner_user_id: user,
          agent_id: agent,
          attempt_id: null,
          outcome: "refused",
        },
      ]),
    );
    expect(settled.rows.map((r) => r.draft_id)).not.toContain(ids.newAttempt);
    expect(settled.rows.map((r) => r.draft_id)).not.toContain(ids.newQueued);
    const { rows } = await mig.query<{ id: string; state: string; body: string | null }>(
      "select id, state, body from app.messaging_personal_drafts where id = any($1::uuid[])",
      [Object.values(ids)],
    );
    const byId = new Map(rows.map((r) => [r.id, { state: r.state, body: r.body }]));
    expect(byId.get(ids.oldAttempt)).toEqual({ state: "unknown", body: null });
    expect(byId.get(ids.newAttempt)).toEqual({ state: "attempting", body: "Text" });
    expect(byId.get(ids.oldQueued)).toEqual({ state: "refused", body: null });
    expect(byId.get(ids.newQueued)).toEqual({ state: "queued", body: "Text" });
  });

  it("clears stored chat and sender names that carry a phone number or an address on upgrade (CR-04)", async () => {
    const user = await newMember();
    const s = await seed(user);
    const named = async (name: string) =>
      (
        await mig.query(
          "insert into app.messaging_personal_chats(organization_id,link_id,owner_user_id,handle,name) values ($1,$2,$3,$4,$5) returning id",
          [org, s.link, user, randomBytes(32).toString("hex"), name],
        )
      ).rows[0].id as string;
    const chats = {
      number: await named("+34 600 123 456"),
      jid: await named("Ana 34600000009@S.WHATSAPP.NET"),
      wide: await named("Mamá ６００１２３４５６"),
      hidden: await named("600\u200B123\u200B456"),
      short: await named("Team 2026"),
    };
    await mig.query("update app.messaging_personal_messages set sender_name = '600 12 34 56' where id = $1", [
      s.message,
    ]);
    await mig.query(readFileSync(POST_MIGRATE, "utf8"));
    const names = await mig.query<{ id: string; name: string | null }>(
      "select id, name from app.messaging_personal_chats where link_id = $1",
      [s.link],
    );
    const byId = new Map(names.rows.map((r) => [r.id, r.name]));
    expect(Object.fromEntries(Object.entries(chats).map(([k, id]) => [k, byId.get(id)]))).toEqual({
      number: null,
      jid: null,
      wide: null,
      hidden: null,
      short: "Team 2026",
    });
    expect(byId.get(s.chat)).toBe("Work");
    const sender = await mig.query("select sender_name from app.messaging_personal_messages where id = $1", [
      s.message,
    ]);
    expect(sender.rows).toEqual([{ sender_name: null }]);
  }, 120_000);

  it("lists connected personal links that need a sync, ids only", async () => {
    const due = await as<{ organization_id: string; link_id: string }>(
      org,
      null,
      "select * from app.messaging_personal_due(100)",
    );
    for (const row of due.rows) expect(Object.keys(row).sort()).toEqual(["link_id", "organization_id"]);
    const connected = (
      await mig.query(
        "select l.id from app.messaging_links l join app.messaging_personal p on p.link_id = l.id where l.owner_user_id = $1",
        [owner],
      )
    ).rows[0].id as string;
    expect(due.rows.map((r) => r.link_id)).not.toContain(connected);
    await mig.query("update app.messaging_links set status = 'connected' where id = $1", [connected]);
    const after = await as<{ link_id: string }>(org, null, "select * from app.messaging_personal_due(100)");
    expect(after.rows.map((r) => r.link_id)).toContain(connected);
    await mig.query("update app.messaging_personal set last_sync_at = now() where link_id = $1", [connected]);
    const synced = await as<{ link_id: string }>(org, null, "select * from app.messaging_personal_due(100)");
    expect(synced.rows.map((r) => r.link_id)).not.toContain(connected);
  });
});
