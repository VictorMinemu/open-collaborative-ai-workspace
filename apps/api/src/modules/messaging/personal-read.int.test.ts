import { randomBytes, randomUUID } from "node:crypto";
import { WHATSAPP_LIMITS, WhatsAppChatView, WhatsAppMessageView } from "@ocw/contracts";
import { createTenantDb, type TenantDb, type Tx } from "@ocw/db";
import { startTestDatabase } from "@ocw/db/testing";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  hasNewSince,
  listAllowedChats,
  listChatNames,
  PERSONAL_CHAT_LABELS,
  readMessages,
  readNew,
  searchMessages,
} from "./personal-read";

// Phase 34 (D-02, D-03): the personal read model. Only the owner's transaction reads anything, only allowed chats and
// unexpired, visible messages come back, and every name that looks like an address or a number is replaced.
let db: Awaited<ReturnType<typeof startTestDatabase>>;
let mig: pg.Client;
let app: TenantDb;
const org = randomUUID(),
  otherOrg = randomUUID(),
  owner = randomUUID(),
  member = randomUUID(),
  pager = randomUUID(),
  follower = randomUUID(),
  foreign = randomUUID(),
  agent = randomUUID(),
  memberAgent = randomUUID();
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const hex = () => randomBytes(32).toString("hex");

function as<T>(userId: string | null, fn: (tx: Tx) => Promise<T>, organizationId = org) {
  return app.withTenant({ organizationId, userId }, fn);
}
async function seedLink(user: string, scope: "all" | "chosen" | "none", tenant = org) {
  const link = (
    await mig.query(
      `insert into app.messaging_links(organization_id,created_by,owner_user_id,provider,mode,label,retention_days,retention_by,
        retention_revision,retention_at,risk_by,risk_at)
       values ($1,$2,$2,'whatsapp','personal','WhatsApp',14,$2,1,now(),$2,now()) returning id`,
      [tenant, user],
    )
  ).rows[0].id as string;
  await mig.query(
    "insert into app.messaging_personal(organization_id,link_id,owner_user_id,scope,retention_days) values ($1,$2,$3,$4,14)",
    [tenant, link, user, scope],
  );
  return link;
}
async function setScope(link: string, scope: "all" | "chosen" | "none") {
  await mig.query("update app.messaging_personal set scope = $2 where link_id = $1", [link, scope]);
}
type ChatSeed = { name?: string | null; group?: boolean; allowed?: boolean; lastAt?: number | null };
async function seedChat(link: string, user: string, c: ChatSeed = {}, tenant = org) {
  return (
    await mig.query(
      `insert into app.messaging_personal_chats(organization_id,link_id,owner_user_id,handle,is_group,name,allowed,allowed_at,last_at)
       values ($1,$2,$3,$4,$5,$6,$7,case when $7 then now() end,$8) returning id`,
      [
        tenant,
        link,
        user,
        hex(),
        c.group ?? false,
        c.name === undefined ? "Chat name" : c.name,
        c.allowed ?? false,
        c.lastAt ? iso(c.lastAt) : null,
      ],
    )
  ).rows[0].id as string;
}
type MessageSeed = {
  body?: string | null;
  fromMe?: boolean;
  senderName?: string | null;
  at?: number;
  expiresAt?: number;
  revoked?: boolean;
  edited?: boolean;
  kind?: "text" | "photo" | "video" | "file";
};
async function seedMessage(link: string, chat: string, user: string, m: MessageSeed = {}, tenant = org) {
  const at = m.at ?? Date.now() - 60_000;
  const revoked = m.revoked ?? false;
  const row = (
    await mig.query(
      `insert into app.messaging_personal_messages(organization_id,link_id,chat_id,owner_user_id,provider_key,from_me,
         sender_name,kind,body,sent_at,source,expires_at,edited_at,revoked_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'live',$11,$12,$13) returning id, seq`,
      [
        tenant,
        link,
        chat,
        user,
        hex(),
        m.fromMe ?? false,
        revoked ? null : (m.senderName ?? null),
        m.kind ?? "text",
        revoked ? null : m.body === undefined ? "Hello" : m.body,
        iso(at),
        iso(m.expiresAt ?? at + 14 * DAY),
        m.edited ? iso(at + 1_000) : null,
        revoked ? iso(at + 2_000) : null,
      ],
    )
  ).rows[0] as { id: string; seq: string };
  return { id: row.id, seq: Number(row.seq) };
}

beforeAll(async () => {
  db = await startTestDatabase();
  mig = new pg.Client({ connectionString: db.migratorUrl });
  await mig.connect();
  app = createTenantDb(db.appUrl, { max: 4 });
  for (const id of [org, otherOrg])
    await mig.query("insert into auth.organization(id,name,slug) values ($1,'Test',$2)", [id, id]);
  for (const [id, tenant] of [
    [owner, org],
    [member, org],
    [pager, org],
    [follower, org],
    [foreign, otherOrg],
  ] as const) {
    await mig.query("insert into auth.user(id,name,email) values ($1,'Test',$2)", [id, `${id}@example.test`]);
    await mig.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Member','standard')",
      [tenant, id],
    );
  }
  for (const [id, user, username] of [
    [agent, follower, "alter"],
    [memberAgent, member, "alter-member"],
  ] as const)
    await mig.query(
      "insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id, scope, owner_user_id) values ($1, $2, 'Alter', $3, 'x', 'mock', 'mock-1', 'personal', $4)",
      [id, org, username, user],
    );
}, 240_000);
afterAll(async () => {
  await app?.close();
  await mig?.end();
  await db?.stop();
});

describe("personal chats, messages and search for the owner", () => {
  let link: string;
  const chats = {} as Record<"work" | "team" | "family" | "dinner" | "phone" | "bidi" | "unnamed", string>;
  const now = Date.now();
  beforeAll(async () => {
    link = await seedLink(owner, "chosen");
    chats.work = await seedChat(link, owner, { name: "Nacho", allowed: true, lastAt: now - 60_000 });
    chats.team = await seedChat(link, owner, {
      name: "Equipo producto",
      group: true,
      allowed: true,
      lastAt: now - 10_000,
    });
    chats.family = await seedChat(link, owner, { name: "Mamá", allowed: false, lastAt: now - 5_000 });
    chats.dinner = await seedChat(link, owner, {
      name: "Cena 28.12.2026",
      group: true,
      allowed: true,
      lastAt: now - 120_000,
    });
    chats.phone = await seedChat(link, owner, {
      name: "+34 600 11 22 33",
      allowed: true,
      lastAt: now - 180_000,
    });
    chats.bidi = await seedChat(link, owner, { name: "\u202Eabc", allowed: true, lastAt: now - 240_000 });
    chats.unnamed = await seedChat(link, owner, { name: null, allowed: true, lastAt: null });
  });

  it("lists only allowed chats, newest activity first, and replaces names that look like numbers", async () => {
    const page = await as(owner, (tx) => listAllowedChats(tx, { linkId: link }));
    expect(page.chats.map((c) => c.chatRef)).toEqual([
      chats.team,
      chats.work,
      chats.dinner,
      chats.phone,
      chats.bidi,
      chats.unnamed,
    ]);
    expect(page).toMatchObject({ more: false, nextCursor: null });
    for (const c of page.chats) expect(WhatsAppChatView.safeParse(c).success, c.name).toBe(true);
    const byRef = new Map(page.chats.map((c) => [c.chatRef, c]));
    expect(byRef.get(chats.work)).toEqual({
      chatRef: chats.work,
      name: "Nacho",
      group: false,
      allowed: true,
      lastAt: iso(now - 60_000),
    });
    expect(byRef.get(chats.dinner)?.name).toBe(PERSONAL_CHAT_LABELS.group);
    expect(byRef.get(chats.phone)?.name).toBe(PERSONAL_CHAT_LABELS.chat);
    expect(byRef.get(chats.bidi)?.name).toBe(PERSONAL_CHAT_LABELS.chat);
    expect(byRef.get(chats.unnamed)).toMatchObject({ name: PERSONAL_CHAT_LABELS.chat, lastAt: null });
    expect(JSON.stringify(page)).not.toMatch(/600|28\.12|\u202E/u);
  });

  it("lists every chat under scope all and none under scope none", async () => {
    try {
      await setScope(link, "all");
      const all = await as(owner, (tx) => listAllowedChats(tx, { linkId: link }));
      expect(all.chats).toHaveLength(7);
      expect(all.chats.map((c) => c.chatRef)).toContain(chats.family);
      await setScope(link, "none");
      expect((await as(owner, (tx) => listAllowedChats(tx, { linkId: link }))).chats).toEqual([]);
    } finally {
      await setScope(link, "chosen");
    }
  });

  it("reads an allowed chat newest first, pages with before, and never returns expired or deleted rows", async () => {
    const at = (min: number) => now - min * 60_000;
    const first = await seedMessage(link, chats.team, owner, {
      body: "First",
      senderName: "Ana",
      at: at(50),
    });
    const second = await seedMessage(link, chats.team, owner, {
      body: "Second",
      fromMe: true,
      at: at(40),
      edited: true,
    });
    const third = await seedMessage(link, chats.team, owner, {
      body: "Third",
      senderName: "+34 600 11 22 33",
      at: at(30),
    });
    const photo = await seedMessage(link, chats.team, owner, {
      body: null,
      senderName: "Luis",
      kind: "photo",
      at: at(20),
    });
    await seedMessage(link, chats.team, owner, { body: "Gone", at: at(10), revoked: true });
    const expired = await seedMessage(link, chats.team, owner, {
      body: "Old",
      at: now - 20 * DAY,
      expiresAt: now - 6 * DAY,
    });

    const read = await as(owner, (tx) => readMessages(tx, { linkId: link, chatRef: chats.team }));
    if (!read.ok) throw new Error(read.code);
    expect(read.messages.map((m) => m.messageRef)).toEqual([photo.id, third.id, second.id, first.id]);
    expect(read.more).toBe(false);
    for (const m of read.messages) expect(WhatsAppMessageView.safeParse(m).success, m.text).toBe(true);
    expect(read.messages[3]).toEqual({
      messageRef: first.id,
      chatRef: chats.team,
      chatName: "Equipo producto",
      sender: "Ana",
      fromMe: false,
      at: iso(at(50)),
      kind: "text",
      text: "First",
      edited: false,
    });
    expect(read.messages[2]).toMatchObject({ fromMe: true, sender: null, edited: true, text: "Second" });
    expect(read.messages[1]).toMatchObject({ sender: null, text: "Third" });
    expect(read.messages[0]).toMatchObject({ kind: "photo", text: "", sender: "Luis" });
    expect(JSON.stringify(read)).not.toMatch(/Gone|Old|\+34|600 11/u);

    const page = await as(owner, (tx) => readMessages(tx, { linkId: link, chatRef: chats.team, limit: 2 }));
    expect(page).toMatchObject({ ok: true, more: true });
    const next = await as(owner, (tx) =>
      readMessages(tx, { linkId: link, chatRef: chats.team, limit: 2, before: third.id }),
    );
    if (!next.ok) throw new Error(next.code);
    expect(next.messages.map((m) => m.messageRef)).toEqual([second.id, first.id]);
    expect(next.more).toBe(false);
    // An expired message as the page anchor is gone, not a way to read around retention.
    expect(
      await as(owner, (tx) => readMessages(tx, { linkId: link, chatRef: chats.team, before: expired.id })),
    ).toEqual({ ok: false, code: "expired" });
    // A group message named after a date reads under the neutral group label.
    await seedMessage(link, chats.dinner, owner, { body: "Mesa para 6", senderName: "Eva" });
    const dinner = await as(owner, (tx) => readMessages(tx, { linkId: link, chatRef: chats.dinner }));
    expect(dinner).toMatchObject({
      ok: true,
      messages: [{ chatName: PERSONAL_CHAT_LABELS.group, sender: "Eva" }],
    });
  });

  it("refuses a chat that is not allowed, unknown or under scope none", async () => {
    await seedMessage(link, chats.family, owner, { body: "Private" });
    const refused = { ok: false, code: "chat_not_allowed" };
    expect(await as(owner, (tx) => readMessages(tx, { linkId: link, chatRef: chats.family }))).toEqual(
      refused,
    );
    expect(await as(owner, (tx) => readMessages(tx, { linkId: link, chatRef: randomUUID() }))).toEqual(
      refused,
    );
    try {
      await setScope(link, "none");
      expect(await as(owner, (tx) => readMessages(tx, { linkId: link, chatRef: chats.work }))).toEqual(
        refused,
      );
    } finally {
      await setScope(link, "chosen");
    }
  });

  it("searches allowed chats accent-insensitively and narrows to one chat", async () => {
    const song = await seedMessage(link, chats.work, owner, { body: "Te paso la canción mañana" });
    await seedMessage(link, chats.family, owner, { body: "La canción de la boda" });
    const other = await seedMessage(link, chats.team, owner, { body: "CANCION nueva para el vídeo" });
    const found = await as(owner, (tx) => searchMessages(tx, { linkId: link, query: "cancion" }));
    if (!found.ok) throw new Error(found.code);
    expect(found.messages.map((m) => m.messageRef).sort()).toEqual([song.id, other.id].sort());
    expect(JSON.stringify(found)).not.toContain("boda");
    const narrowed = await as(owner, (tx) =>
      searchMessages(tx, { linkId: link, query: "canción", chatRef: chats.work }),
    );
    expect(narrowed).toMatchObject({ ok: true, messages: [{ messageRef: song.id, chatName: "Nacho" }] });
    expect(
      await as(owner, (tx) => searchMessages(tx, { linkId: link, query: "cancion", chatRef: chats.family })),
    ).toEqual({ ok: false, code: "chat_not_allowed" });
    const accents = await as(owner, (tx) => searchMessages(tx, { linkId: link, query: "VIDEO" }));
    expect(accents).toMatchObject({ ok: true, messages: [{ messageRef: other.id }] });
  });

  it("lists every chat name with its flags, filters, accent-insensitive search and a total", async () => {
    await mig.query("update app.messaging_personal set suggested = $2 where link_id = $1", [
      link,
      [chats.team, chats.family],
    ]);
    const all = await as(owner, (tx) => listChatNames(tx, { linkId: link }));
    expect(all.total).toBe(7);
    expect(all.chats).toHaveLength(7);
    const family = all.chats.find((c) => c.chatRef === chats.family);
    expect(family).toEqual({
      chatRef: chats.family,
      name: "Mamá",
      group: false,
      allowed: false,
      chosen: false,
      suggested: true,
      hasMessages: true,
      lastAt: iso(now - 5_000),
    });
    expect(all.chats.find((c) => c.chatRef === chats.unnamed)).toMatchObject({
      allowed: true,
      suggested: false,
      hasMessages: false,
    });
    expect(all.chats.find((c) => c.chatRef === chats.phone)?.name).toBe(PERSONAL_CHAT_LABELS.chat);
    expect(JSON.stringify(all)).not.toMatch(/600|28\.12|\u202E/u);

    const mama = await as(owner, (tx) => listChatNames(tx, { linkId: link, q: "MAMA" }));
    expect(mama).toMatchObject({ total: 1, chats: [{ chatRef: chats.family }] });
    const equipo = await as(owner, (tx) => listChatNames(tx, { linkId: link, q: "équipo" }));
    expect(equipo.chats.map((c) => c.chatRef)).toEqual([chats.team]);
    // LIKE wildcards are matched literally.
    expect((await as(owner, (tx) => listChatNames(tx, { linkId: link, q: "%" }))).total).toBe(0);
    const groups = await as(owner, (tx) => listChatNames(tx, { linkId: link, filter: "groups" }));
    expect(groups.chats.map((c) => c.chatRef).sort()).toEqual([chats.team, chats.dinner].sort());
    const people = await as(owner, (tx) => listChatNames(tx, { linkId: link, filter: "people" }));
    expect(people.total).toBe(5);
    const chosen = await as(owner, (tx) => listChatNames(tx, { linkId: link, filter: "chosen" }));
    expect(chosen.total).toBe(6);
    expect(chosen.chats.map((c) => c.chatRef)).not.toContain(chats.family);

    // Under scope none the names stay listable (to choose chats) but nothing reads as allowed.
    try {
      await setScope(link, "none");
      const none = await as(owner, (tx) => listChatNames(tx, { linkId: link }));
      expect(none.total).toBe(7);
      expect(none.chats.every((c) => !c.allowed)).toBe(true);
      expect(none.chats.find((c) => c.chatRef === chats.work)?.chosen).toBe(true);
    } finally {
      await setScope(link, "chosen");
    }
  });

  it("pages chats and chat names by 50", async () => {
    const big = await seedLink(pager, "all");
    for (let i = 0; i < 55; i++)
      await seedChat(big, pager, { name: `Chat ${i}`, lastAt: now - i * 1_000, group: i % 2 === 0 });
    const first = await as(pager, (tx) => listAllowedChats(tx, { linkId: big }));
    expect(first).toMatchObject({ more: true, nextCursor: 50 });
    expect(first.chats).toHaveLength(50);
    expect(first.chats[0]?.name).toBe("Chat 0");
    const rest = await as(pager, (tx) => listAllowedChats(tx, { linkId: big, cursor: 50 }));
    expect(rest).toMatchObject({ more: false, nextCursor: null });
    expect(rest.chats.map((c) => c.name)).toEqual(["Chat 50", "Chat 51", "Chat 52", "Chat 53", "Chat 54"]);
    const names = await as(pager, (tx) => listChatNames(tx, { linkId: big }));
    expect(names).toMatchObject({ total: 55, nextCursor: 50 });
    expect(names.chats).toHaveLength(50);
    const more = await as(pager, (tx) => listChatNames(tx, { linkId: big, cursor: 50 }));
    expect(more).toMatchObject({ total: 55, nextCursor: null });
    expect(more.chats).toHaveLength(5);
  });

  it("returns nothing in another member's transaction or another organization's", async () => {
    const refused = { ok: false, code: "chat_not_allowed" };
    for (const [userId, organizationId] of [
      [member, org],
      [null, org],
      [owner, otherOrg],
      [foreign, otherOrg],
    ] as const) {
      const run = <T>(fn: (tx: Tx) => Promise<T>) => as(userId, fn, organizationId);
      expect((await run((tx) => listAllowedChats(tx, { linkId: link }))).chats).toEqual([]);
      expect(await run((tx) => listChatNames(tx, { linkId: link }))).toMatchObject({ total: 0, chats: [] });
      expect(await run((tx) => readMessages(tx, { linkId: link, chatRef: chats.work }))).toEqual(refused);
      expect(await run((tx) => searchMessages(tx, { linkId: link, query: "cancion" }))).toEqual({
        ok: true,
        messages: [],
        more: false,
      });
      expect(
        await run((tx) => searchMessages(tx, { linkId: link, query: "cancion", chatRef: chats.work })),
      ).toEqual(refused);
    }
  });
});

describe("follow-up cursors: hasNewSince and readNew", () => {
  let link: string;
  const chats = {} as Record<"work" | "team" | "family", string>;
  const HOUR = 3_600_000;
  const start = Date.now();
  async function seedAutomation(user: string, agentId: string) {
    return (
      await mig.query(
        `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, schedule_cron,
          time_zone, target_kind, source_kind, next_run_at)
         values ($1, 'Follow-up', $2, $3, $3, 'schedule', '*/10 * * * *', 'UTC', 'dm', 'personal_whatsapp', now()) returning id`,
        [org, agentId, user],
      )
    ).rows[0].id as string;
  }
  async function cursors(automationId: string, userId = follower) {
    return as(userId, async (tx) =>
      (
        await tx.execute<{ chat_id: string; last_seq: string }>(
          sql`select chat_id, last_seq from app.messaging_personal_cursors where automation_id = ${automationId}`,
        )
      ).rows
        .map((r) => ({ chatId: r.chat_id, lastSeq: Number(r.last_seq) }))
        .sort((a, b) => a.lastSeq - b.lastSeq),
    );
  }
  const incoming = (chat: string, at: number, body = "Can you add the export?") =>
    seedMessage(link, chat, follower, { body, at, senderName: "Nacho" });
  beforeAll(async () => {
    link = await seedLink(follower, "chosen");
    chats.work = await seedChat(link, follower, { name: "Nacho", allowed: true });
    chats.team = await seedChat(link, follower, { name: "Equipo", group: true, allowed: true });
    chats.family = await seedChat(link, follower, { name: "Mamá", allowed: false });
  });

  it("says whether an incoming message in an allowed chat is newer than the automation", async () => {
    const created = start - 6 * HOUR;
    const automationId = await seedAutomation(follower, agent);
    const input = { automationId, linkId: link, createdAt: iso(created) };
    const has = () => as(follower, (tx) => hasNewSince(tx, input));
    await incoming(chats.work, created - 60_000, "Before the follow-up existed");
    expect(await has()).toBe(false);
    await incoming(chats.family, created + 60_000, "Not allowed");
    await seedMessage(link, chats.work, follower, { body: "Mine", fromMe: true, at: created + 60_000 });
    await seedMessage(link, chats.work, follower, {
      body: "Expired",
      at: created + 60_000,
      expiresAt: Date.now() - 1_000,
    });
    await seedMessage(link, chats.work, follower, { at: created + 60_000, revoked: true });
    expect(await has()).toBe(false);
    const fresh = await incoming(chats.work, created + 120_000);
    expect(await has()).toBe(true);

    // readNew returns it once and moves the chat's cursor to it.
    const first = await as(follower, (tx) => readNew(tx, { ...input, limit: 100 }));
    expect(first.messages.map((m) => m.messageRef)).toEqual([fresh.id]);
    expect(first.more).toBe(false);
    expect(first.messages[0]).toMatchObject({ chatRef: chats.work, chatName: "Nacho", sender: "Nacho" });
    for (const m of first.messages) expect(WhatsAppMessageView.safeParse(m).success).toBe(true);
    expect(await cursors(automationId)).toEqual([{ chatId: chats.work, lastSeq: fresh.seq }]);
    expect(await has()).toBe(false);
    expect((await as(follower, (tx) => readNew(tx, { ...input, limit: 100 }))).messages).toEqual([]);

    // A later message in each allowed chat comes once, oldest first, and each chat gets its own cursor.
    const a = await incoming(chats.team, created + 180_000);
    const b = await incoming(chats.work, created + 170_000);
    expect(await has()).toBe(true);
    const next = await as(follower, (tx) => readNew(tx, { ...input, limit: 100 }));
    expect(next.messages.map((m) => m.messageRef)).toEqual([a.id, b.id]);
    expect(await cursors(automationId)).toEqual([
      { chatId: chats.team, lastSeq: a.seq },
      { chatId: chats.work, lastSeq: b.seq },
    ]);
    expect((await as(follower, (tx) => readNew(tx, { ...input, limit: 100 }))).messages).toEqual([]);
  });

  it("returns at most the limit, oldest first, and advances cursors only to what it returned", async () => {
    const created = start - 4 * HOUR;
    const automationId = await seedAutomation(follower, agent);
    const input = { automationId, linkId: link, createdAt: iso(created) };
    const seeded = [];
    for (let i = 0; i < 5; i++)
      seeded.push(await incoming(i % 2 ? chats.team : chats.work, created + (i + 1) * 60_000, `Item ${i}`));
    const first = await as(follower, (tx) => readNew(tx, { ...input, limit: 3 }));
    expect(first.messages.map((m) => m.text)).toEqual(["Item 0", "Item 1", "Item 2"]);
    expect(first.more).toBe(true);
    expect(await cursors(automationId)).toEqual([
      { chatId: chats.team, lastSeq: seeded[1]?.seq },
      { chatId: chats.work, lastSeq: seeded[2]?.seq },
    ]);
    expect(await as(follower, (tx) => hasNewSince(tx, input))).toBe(true);
    const rest = await as(follower, (tx) => readNew(tx, { ...input, limit: 3 }));
    expect(rest.messages.map((m) => m.text)).toEqual(["Item 3", "Item 4"]);
    expect(rest.more).toBe(false);
    expect(await as(follower, (tx) => hasNewSince(tx, input))).toBe(false);
  });

  it("never goes past the newPerRun cap and cuts by answer size without losing a message", async () => {
    const created = start - 2 * HOUR;
    const automationId = await seedAutomation(follower, agent);
    const input = { automationId, linkId: link, createdAt: iso(created) };
    const long = "x".repeat(1_000);
    for (let i = 0; i < 3; i++) await incoming(chats.work, created + (i + 1) * 60_000, `${i}${long}`);
    const capped = await as(follower, (tx) => readNew(tx, { ...input, limit: 500, maxBytes: 2_800 }));
    expect(capped.messages.map((m) => m.text[0])).toEqual(["0", "1"]);
    expect(capped.more).toBe(true);
    const rest = await as(follower, (tx) => readNew(tx, { ...input, limit: 500 }));
    expect(rest.messages.map((m) => m.text[0])).toEqual(["2"]);
    expect(WHATSAPP_LIMITS.newPerRun).toBe(100);
    for (let i = 0; i < 101; i++) await incoming(chats.team, created + HOUR / 2 + i * 1_000, `Bulk ${i}`);
    const bulk = await as(follower, (tx) => readNew(tx, { ...input, limit: 500 }));
    expect(bulk.messages).toHaveLength(100);
    expect(bulk.more).toBe(true);
    expect((await as(follower, (tx) => readNew(tx, input))).messages.map((m) => m.text)).toEqual([
      "Bulk 100",
    ]);
  });

  it("keeps cursors owner-only: another member neither sees nor advances them", async () => {
    const created = start - HOUR;
    const automationId = await seedAutomation(follower, agent);
    const input = { automationId, linkId: link, createdAt: iso(created) };
    const pending = await incoming(chats.work, created + 60_000);
    await as(follower, (tx) => readNew(tx, { ...input, limit: 100 }));
    const mine = await cursors(automationId);
    expect(mine).toEqual([{ chatId: chats.work, lastSeq: pending.seq }]);
    const later = await incoming(chats.work, created + 120_000);

    // The member's transaction sees no cursor, nothing new, and cannot move the owner's cursors.
    expect(await cursors(automationId, member)).toEqual([]);
    expect(await as(member, (tx) => hasNewSince(tx, input))).toBe(false);
    expect((await as(member, (tx) => readNew(tx, { ...input, limit: 100 }))).messages).toEqual([]);
    expect(await as(member, (tx) => hasNewSince(tx, input), otherOrg)).toBe(false);
    expect(await cursors(automationId)).toEqual(mine);

    // Another member's automation reads nothing of the owner's link, even in the owner's own transaction.
    const theirs = await seedAutomation(member, memberAgent);
    const foreignInput = { automationId: theirs, linkId: link, createdAt: iso(created) };
    expect(await as(follower, (tx) => hasNewSince(tx, foreignInput))).toBe(false);
    expect((await as(follower, (tx) => readNew(tx, { ...foreignInput, limit: 100 }))).messages).toEqual([]);
    expect(await cursors(theirs)).toEqual([]);
    expect(await cursors(theirs, member)).toEqual([]);

    // The owner still gets the later message exactly once.
    const after = await as(follower, (tx) => readNew(tx, { ...input, limit: 100 }));
    expect(after.messages.map((m) => m.messageRef)).toEqual([later.id]);
  });
});
