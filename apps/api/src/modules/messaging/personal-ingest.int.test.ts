import { randomUUID } from "node:crypto";
import type { PersonalText } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { addMember } from "../../testing-hr";
import { openAnchor, personalChatHandle } from "./personal-ingest";
import { eventually } from "./testing-telegram";
import { personalFixture } from "./testing-whatsapp";

// Phase 34 tracer (D-01, D-02, D-06): one allowed personal message travels from the synthetic WhatsApp worker through
// the API controller into owner-only storage. Nobody but the owner reads it.
const f = personalFixture();
afterAll(async () => f.close());

const work = "34600000001@s.whatsapp.net",
  family = "34600000002@s.whatsapp.net",
  group = "120363000000000001@g.us";
let numbers = 0;
const nextIdentity = () => `3460000${String(1000 + ++numbers)}`;
function item(chat: string, more: Partial<PersonalText> = {}): PersonalText {
  return {
    op: "add",
    id: `3EB0${randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`,
    chat,
    fromMe: true,
    kind: "text",
    text: "Can you add the export feature?",
    at: Date.now() - 60_000,
    source: "live",
    ...more,
  };
}
type Reader = { organizationId: string; userId: string | null };
async function personalRows(reader: Reader) {
  return f.get().core.db.withTenant(reader, async (tx) => {
    const count = async (table: string) =>
      Number(
        (await tx.execute<{ n: number }>(sql.raw(`select count(*)::int as n from app.${table}`))).rows[0]
          ?.n ?? 0,
      );
    return {
      links: Number(
        (
          await tx.execute<{ n: number }>(
            sql`select count(*)::int as n from app.messaging_links where mode = 'personal'`,
          )
        ).rows[0]?.n ?? 0,
      ),
      personal: await count("messaging_personal"),
      chats: await count("messaging_personal_chats"),
      messages: await count("messaging_personal_messages"),
      drafts: await count("messaging_personal_drafts"),
      cursors: await count("messaging_personal_cursors"),
    };
  });
}

it("stores one allowed personal message that only its owner can read (tracer)", async () => {
  const s = f.get();
  const owner = s.member.userId;
  const link = await f.link(owner);
  const peer = await f.connect(link, nextIdentity());
  expect(peer.started).toMatchObject({
    kind: "start",
    mode: "personal",
    scope: { mode: "chosen", chats: [] },
  });

  await peer.emit({
    kind: "chats",
    items: [
      { jid: work, group: false, name: "Nacho", lastAt: Date.now() - 120_000 },
      { jid: family, group: false, name: "Mamá", lastAt: null },
    ],
  });
  await f.allow(link.linkId, work);
  const message = item(work);
  await peer.emit({ kind: "personal", items: [message] });

  const mine = await s.core.db.withTenant({ organizationId: s.org, userId: owner }, (tx) =>
    tx.execute<{ from_me: boolean; body: string; chat: string }>(
      sql`select m.from_me, m.body, c.name as chat from app.messaging_personal_messages m
        join app.messaging_personal_chats c on c.id = m.chat_id`,
    ),
  );
  expect(mine.rows).toEqual([{ from_me: true, body: message.text, chat: "Nacho" }]);
  expect(await personalRows({ organizationId: s.org, userId: owner })).toMatchObject({
    links: 1,
    personal: 1,
    chats: 2,
    messages: 1,
  });

  const zero = { links: 0, personal: 0, chats: 0, messages: 0, drafts: 0, cursors: 0 };
  const other = await addMember(s.stack, s.admin.client, "Other Reader");
  // The controller's user-less transaction still sees the link row, but none of the personal tables.
  const userless = await personalRows({ organizationId: s.org, userId: null });
  expect(userless).toEqual({ ...zero, links: 1 });
  for (const reader of [
    { organizationId: s.org, userId: s.admin.userId },
    { organizationId: s.org, userId: other.userId },
    { organizationId: randomUUID(), userId: owner },
  ])
    expect(await personalRows(reader)).toEqual(zero);
  // The admin's own account list does not show the member's personal link either.
  const accounts = await s.admin.client.request("GET", "/api/v1/messaging/accounts");
  expect(JSON.stringify(accounts.body)).not.toContain(link.linkId);
});

it("drops messages of chats outside the stored scope, applies edits and deletes, and deduplicates", async () => {
  const s = f.get();
  const owner = s.admin.userId;
  const link = await f.link(owner);
  const peer = await f.connect(link, nextIdentity());
  await peer.emit({
    kind: "chats",
    items: [
      { jid: work, group: false, name: "Work", lastAt: null },
      { jid: family, group: false, name: "Family", lastAt: null },
    ],
  });
  await f.allow(link.linkId, work);
  const read = () =>
    s.core.db.withTenant({ organizationId: s.org, userId: owner }, async (tx) => {
      const rows = await tx.execute<{ body: string | null; edited: boolean; chat: string }>(
        sql`select m.body, m.edited_at is not null as edited, c.name as chat
          from app.messaging_personal_messages m join app.messaging_personal_chats c on c.id = m.chat_id
          where m.link_id = ${link.linkId} order by m.seq`,
      );
      return rows.rows;
    });

  // A worker bug cannot widen the scope: the API re-checks the stored allowlist.
  await peer.emit({ kind: "personal", items: [item(family, { text: "Private" })] });
  await peer.emit({ kind: "personal", items: [item(group, { text: "Unknown group" })] });
  expect(await read()).toEqual([]);

  const first = item(work, { text: "First" });
  await peer.emit({ kind: "personal", items: [first, { ...first, source: "history" }] });
  await peer.emit({ kind: "personal", items: [first] });
  expect(await read()).toEqual([{ body: "First", edited: false, chat: "Work" }]);

  await peer.emit({ kind: "personal", items: [{ ...first, op: "edit", text: "First, edited" }] });
  expect(await read()).toEqual([{ body: "First, edited", edited: true, chat: "Work" }]);

  const second = item(work, { text: "Delete me", fromMe: false, senderName: "Nacho" });
  await peer.emit({ kind: "personal", items: [second] });
  expect(await read()).toHaveLength(2);
  await peer.emit({ kind: "personal", items: [{ ...second, op: "revoke", text: "" }] });
  expect(await read()).toEqual([{ body: "First, edited", edited: true, chat: "Work" }]);

  // Under `none` nothing is stored, even for an allowed chat.
  await s.su.query("update app.messaging_personal set scope = 'none' where link_id = $1", [link.linkId]);
  await peer.emit({ kind: "personal", items: [item(work, { text: "Not now" })] });
  expect(await read()).toHaveLength(1);

  await peer.emit({ kind: "history_done", chats: 2, messages: 3 });
  const [state] = (
    await s.su.query(
      "select history_state, last_sync_at is not null as synced from app.messaging_personal where link_id = $1",
      [link.linkId],
    )
  ).rows;
  expect(state).toEqual({ history_state: "done", synced: true });
});

it("lists chats by name without marking any allowed and never keeps a chat id in clear", async () => {
  const s = f.get();
  const owner = (await addMember(s.stack, s.admin.client, "Chat Lister")).userId;
  const link = await f.link(owner);
  const peer = await f.connect(link, nextIdentity());
  const lastAt = Date.now() - 3_600_000;
  await peer.emit({
    kind: "chats",
    items: [
      { jid: work, group: false, name: "Work", lastAt },
      { jid: group, group: true, name: "Equipo", lastAt: null },
    ],
  });
  await peer.emit({
    kind: "chats",
    // The member renamed the contact (a name from their side replaces; a push name would not, see below).
    items: [{ jid: work, group: false, name: "Work renamed", nameSource: "contact", lastAt: null }],
  });
  const { rows } = await s.su.query(
    "select to_jsonb(c) as row from app.messaging_personal_chats c where link_id = $1 order by name",
    [link.linkId],
  );
  expect(rows.map((r) => [r.row.name, r.row.is_group, r.row.allowed])).toEqual([
    ["Equipo", true, false],
    ["Work renamed", false, false],
  ]);
  const work_ = rows.find((r) => r.row.name === "Work renamed")?.row;
  expect(Date.parse(work_.last_at)).toBe(lastAt);
  for (const r of rows) {
    const text = JSON.stringify(r.row);
    for (const jid of [work, group]) expect(text).not.toContain(jid.split("@")[0]);
    expect(text).not.toContain("whatsapp.net");
    expect(text).not.toContain("g.us");
    expect(r.row.handle).toMatch(/^[0-9a-f]{64}$/);
    expect(r.row.address_id).toBeTruthy();
  }
  const sealed = await s.su.query("select ciphertext from app.secrets where id = any($1::uuid[])", [
    rows.map((r) => r.row.address_id),
  ]);
  expect(sealed.rowCount).toBe(2);
  for (const r of sealed.rows) expect(String(r.ciphertext)).not.toContain("whatsapp");
});

it("refuses personal frames from an org link", async () => {
  const s = f.get();
  const { rows } = await s.su.query(
    `insert into app.messaging_links(organization_id,created_by,provider,mode,label,retention_days,retention_by,
       retention_revision,retention_at,risk_by,risk_at,epoch,writer,lease_until,status,key_revision)
     values ($1,$2,'whatsapp','shared','Desk',7,$2,1,now(),$2,now(),1,uuidv7(),now()+interval '80 seconds','syncing',1)
     returning id, writer`,
    [s.org, s.admin.userId],
  );
  const row = rows[0] as { id: string; writer: string };
  await s.su.query(
    "insert into app.messaging_acl(organization_id,link_id,user_id,operator,dispatcher,inbox) values ($1,$2,$3,true,true,true)",
    [s.org, row.id, s.admin.userId],
  );
  const lease = { organizationId: s.org, linkId: row.id, epoch: 1, writer: row.writer, revision: 1 };
  const peer = await f.connect(lease, nextIdentity());
  expect(peer.started).not.toHaveProperty("mode");
  await expect(
    peer.emit({ kind: "chats", items: [{ jid: work, group: false, name: "X", lastAt: null }] }),
  ).rejects.toThrow();
  expect(
    (await s.su.query("select 1 from app.messaging_personal_chats where link_id=$1", [row.id])).rowCount,
  ).toBe(0);
});

it("keeps each chat's newest message key sealed per chat and owner-only, never older, never with text (ADR-0190)", async () => {
  const s = f.get();
  const owner = (await addMember(s.stack, s.admin.client, "Anchor Owner")).userId;
  const link = await f.link(owner);
  const peer = await f.connect(link, nextIdentity());
  expect(peer.started).toMatchObject({ kind: "start", mode: "personal", frames: 3 });
  // ADR-0193: asking the phone again stays off unless the operator turns it on.
  expect(peer.started).not.toHaveProperty("phoneRetry");
  const at = Date.now() - 600_000;
  const anchor = (chat: string, id: string, ago: number) => ({ chat, id, fromMe: false, at: at - ago });
  for (const items of [
    [anchor(work, "3EB0WORKA", 60_000), anchor(group, "3EB0GROUPA", 0)],
    // Older keys (a page of older history) never replace the stored one; a newer one does, in place.
    [anchor(work, "3EB0WORKOLD", 120_000)],
    [anchor(work, "3EB0WORKB", -30_000)],
  ])
    expect(await peer.emit({ kind: "anchors", items })).toEqual({ kind: "ack" });

  const { rows } = await s.su.query(
    `select c.handle, c.anchor_id, c.last_at, x.kind, x.ciphertext from app.messaging_personal_chats c
       join app.secrets x on x.id = c.anchor_id where c.link_id = $1 order by c.last_at`,
    [link.linkId],
  );
  expect(rows).toHaveLength(2);
  for (const r of rows) {
    expect(r.kind).toBe("messaging_credential");
    expect(JSON.stringify(r)).not.toMatch(/3EB0|whatsapp\.net|g\.us/);
  }
  const byHandle = new Map(rows.map((r) => [r.handle as string, r]));
  const workRow = byHandle.get(personalChatHandle(s.core, link.linkId, work));
  expect(new Date(workRow?.last_at).getTime()).toBe(at + 30_000);
  const secrets = (
    await s.su.query("select count(*)::int as n from app.secrets where id = any($1)", [
      rows.map((r) => r.anchor_id),
    ])
  ).rows[0].n;
  expect(secrets).toBe(2);
  // Only the owner opens it: the anchor of `work` is the newest key, bound to that chat.
  const ref = { organizationId: s.org, id: link.linkId, provider: "whatsapp" as const };
  const opened = await s.core.db.withTenant({ organizationId: s.org, userId: owner }, (tx) =>
    openAnchor(tx, s.core, ref, { handle: workRow?.handle, anchorId: workRow?.anchor_id }),
  );
  expect(opened).toEqual({ id: "3EB0WORKB", fromMe: false, at: at + 30_000 });
  // Bound to its chat: the same secret under another chat's handle does not open.
  const crossed = await s.core.db.withTenant({ organizationId: s.org, userId: owner }, (tx) =>
    openAnchor(tx, s.core, ref, {
      handle: personalChatHandle(s.core, link.linkId, group),
      anchorId: workRow?.anchor_id,
    }),
  );
  expect(crossed).toBeNull();
  const zero = { links: 0, personal: 0, chats: 0, messages: 0, drafts: 0, cursors: 0 };
  const reader = await addMember(s.stack, s.admin.client, "Anchor Reader");
  expect(await personalRows({ organizationId: s.org, userId: reader.userId })).toEqual(zero);
});

it("refuses anchors from an org link", async () => {
  const s = f.get();
  const { rows } = await s.su.query(
    `insert into app.messaging_links(organization_id,created_by,provider,mode,label,retention_days,retention_by,
       retention_revision,retention_at,risk_by,risk_at,epoch,writer,lease_until,status,key_revision)
     values ($1,$2,'whatsapp','shared','Desk',7,$2,1,now(),$2,now(),1,uuidv7(),now()+interval '80 seconds','syncing',1)
     returning id, writer`,
    [s.org, s.admin.userId],
  );
  const row = rows[0] as { id: string; writer: string };
  await s.su.query(
    "insert into app.messaging_acl(organization_id,link_id,user_id,operator,dispatcher,inbox) values ($1,$2,$3,true,true,true)",
    [s.org, row.id, s.admin.userId],
  );
  const lease = { organizationId: s.org, linkId: row.id, epoch: 1, writer: row.writer, revision: 1 };
  const peer = await f.connect(lease, nextIdentity());
  expect(peer.started).not.toHaveProperty("frames");
  await expect(
    peer.emit({ kind: "anchors", items: [{ chat: work, id: "3EB0X", fromMe: false, at: Date.now() }] }),
  ).rejects.toThrow();
  expect(
    (await s.su.query("select 1 from app.messaging_personal_chats where link_id=$1", [row.id])).rowCount,
  ).toBe(0);
});

it("refuses to start or renew a personal link once messaging.personal is denied to its owner", async () => {
  const s = f.get();
  const status = async (linkId: string) =>
    (await s.su.query("select status from app.messaging_links where id=$1", [linkId])).rows[0]?.status;
  const live = (await addMember(s.stack, s.admin.client, "Renewed Owner")).userId;
  const link = await f.link(live);
  const peer = await f.connect(link, nextIdentity());
  expect(await status(link.linkId)).toBe("connected");
  await s.grant(live, ["personal"], "deny");
  // The next lease renewal re-decides the owner's right and closes the worker.
  await eventually(async () => (await status(link.linkId)) === "attention");
  await expect(
    peer.emit({ kind: "chats", items: [{ jid: work, group: false, name: "Late", lastAt: null }] }),
  ).rejects.toThrow();

  const denied = (await addMember(s.stack, s.admin.client, "Denied Owner")).userId;
  await s.grant(denied, ["personal"], "deny");
  const refused = await f.link(denied);
  await expect(f.connect(refused, nextIdentity())).rejects.toThrow("No synthetic worker");
  expect(await status(refused.linkId)).toBe("attention");
});

describe("hardening", () => {
  async function allowedChats(owner: string, retentionDays = 14) {
    const link = await f.link(owner, "chosen", retentionDays);
    const peer = await f.connect(link, nextIdentity());
    await peer.emit({
      kind: "chats",
      items: [
        { jid: work, group: false, name: "Work", lastAt: null },
        { jid: group, group: true, name: "Team", lastAt: null },
      ],
    });
    await f.allow(link.linkId, work);
    await f.allow(link.linkId, group);
    const s = f.get();
    const read = () =>
      s.core.db.withTenant({ organizationId: s.org, userId: owner }, async (tx) =>
        (
          await tx.execute<{ body: string | null }>(
            sql`select body from app.messaging_personal_messages where link_id = ${link.linkId} order by seq`,
          )
        ).rows.map((r) => r.body),
      );
    return { link, peer, read };
  }
  const nacho = "34600000003@s.whatsapp.net",
    ana = "34600000004@s.whatsapp.net";

  it("binds edits and deletes to the message's own author", async () => {
    const s = f.get();
    const { link, peer, read } = await allowedChats(
      (await addMember(s.stack, s.admin.client, "Author Owner")).userId,
    );
    const theirs = item(group, {
      fromMe: false,
      participant: nacho,
      senderName: "Nacho",
      text: "Nacho wrote",
    });
    const mine = item(work, { text: "I wrote" });
    await peer.emit({ kind: "personal", items: [theirs, mine] });
    // Someone else in the group, or the member, cannot rewrite or delete Nacho's message; nor Nacho the member's.
    await peer.emit({
      kind: "personal",
      items: [
        { ...theirs, op: "edit", participant: ana, text: "Forged" },
        { ...theirs, op: "revoke", participant: ana, text: "" },
        { ...theirs, op: "revoke", fromMe: true, participant: undefined, text: "" },
        { ...mine, op: "edit", fromMe: false, text: "Forged" },
        { ...mine, op: "revoke", fromMe: false, text: "" },
      ],
    });
    expect(await read()).toEqual(["Nacho wrote", "I wrote"]);
    // A group message from someone else without its sender is not kept.
    await peer.emit({ kind: "personal", items: [item(group, { fromMe: false, text: "Anonymous" })] });
    expect(await read()).toHaveLength(2);
    await peer.emit({ kind: "personal", items: [{ ...theirs, op: "edit", text: "Nacho edited" }] });
    await peer.emit({ kind: "personal", items: [{ ...mine, op: "revoke", text: "" }] });
    expect(await read()).toEqual(["Nacho edited"]);
    const stored = await s.su.query(
      "select to_jsonb(m) as row from app.messaging_personal_messages m where link_id = $1",
      [link.linkId],
    );
    for (const r of stored.rows) expect(JSON.stringify(r.row)).not.toContain("600000003");
  });

  it("clamps future timestamps so retention still holds", async () => {
    const s = f.get();
    const owner = (await addMember(s.stack, s.admin.client, "Clock Owner")).userId;
    const { link, peer } = await allowedChats(owner, 3);
    const future = Date.now() + 60 * 86_400_000;
    await peer.emit({ kind: "chats", items: [{ jid: work, group: false, name: "Work", lastAt: future }] });
    await peer.emit({ kind: "personal", items: [item(work, { at: future, text: "From the future" })] });
    const [row] = (
      await s.su.query(
        `select extract(epoch from m.sent_at) * 1000 as sent, extract(epoch from m.expires_at) * 1000 as expires,
          extract(epoch from c.last_at) * 1000 as last
         from app.messaging_personal_messages m join app.messaging_personal_chats c on c.id = m.chat_id
         where m.link_id = $1`,
        [link.linkId],
      )
    ).rows;
    const now = Date.now();
    expect(Number(row.sent)).toBeLessThanOrEqual(now);
    expect(Number(row.last)).toBeLessThanOrEqual(now);
    expect(Number(row.expires)).toBeLessThanOrEqual(now + 3 * 86_400_000);
  });

  it("lets a delete from someone else block nothing but its own author's copy", async () => {
    const s = f.get();
    const { peer, read } = await allowedChats(
      (await addMember(s.stack, s.admin.client, "Forged Owner")).userId,
    );
    const real = item(group, { fromMe: false, participant: nacho, text: "Real message" });
    // Ana forges Nacho's message id and deletes it before it arrives.
    await peer.emit({ kind: "personal", items: [{ ...real, op: "revoke", participant: ana, text: "" }] });
    await peer.emit({ kind: "personal", items: [real] });
    expect(await read()).toEqual(["Real message"]);
  });

  it("treats a sender's phone id and lid as one author", async () => {
    const s = f.get();
    const { peer, read } = await allowedChats(
      (await addMember(s.stack, s.admin.client, "Alias Owner")).userId,
    );
    const lid = "88001@lid",
      lid2 = "88002@lid",
      ana2 = "34600000005@s.whatsapp.net";
    const byPhone = item(group, { fromMe: false, participant: nacho, text: "Sent with a phone id" });
    await peer.emit({ kind: "personal", items: [byPhone] });
    // The delete names the lid and the phone id it maps to.
    await peer.emit({
      kind: "personal",
      items: [{ ...byPhone, op: "revoke", participant: lid, participantAlias: nacho, text: "" }],
    });
    expect(await read()).toEqual([]);
    // A mapping learned later reconciles stored rows, so a delete with the lid alone still counts.
    const early = item(group, { fromMe: false, participant: ana2, text: "Before the mapping" });
    await peer.emit({ kind: "personal", items: [early] });
    await peer.emit({
      kind: "personal",
      items: [
        item(group, { fromMe: false, participant: lid2, participantAlias: ana2, text: "After the mapping" }),
      ],
    });
    await peer.emit({ kind: "personal", items: [{ ...early, op: "revoke", participant: lid2, text: "" }] });
    expect(await read()).toEqual(["After the mapping"]);
  });

  // Security follow-up (34-01): tombstones are invisible to the app role, so the alias reconciliation and the
  // tombstone check run in `app.personal_sender` (SECURITY DEFINER), and a learned phone id → lid mapping persists.
  describe("a deleted message stays deleted across a sender's phone id and lid", () => {
    const groupItem = (participant: string, more: Partial<PersonalText> = {}) =>
      item(group, { fromMe: false, participant, text: "Deleted for everyone", ...more });
    async function owner(name: string) {
      const s = f.get();
      return allowedChats((await addMember(s.stack, s.admin.client, name)).userId);
    }

    it("keeps a message revoked under the phone id revoked once the lid is learned (add, then revoke)", async () => {
      const { peer, read } = await owner("Phone Revoke Owner");
      const phone = "34600000011@s.whatsapp.net",
        lid = "88011@lid";
      const gone = groupItem(phone);
      await peer.emit({ kind: "personal", items: [gone] });
      await peer.emit({ kind: "personal", items: [{ ...gone, op: "revoke", text: "" }] });
      expect(await read()).toEqual([]);
      // History later reports the same message with the lid and the phone id it maps to, then each id alone.
      await peer.emit({
        kind: "personal",
        items: [{ ...gone, participant: lid, participantAlias: phone, source: "history" }],
      });
      await peer.emit({ kind: "personal", items: [{ ...gone, participant: lid, source: "history" }] });
      await peer.emit({ kind: "personal", items: [{ ...gone, source: "history" }] });
      await peer.emit({ kind: "personal", items: [{ ...gone, op: "edit", participant: lid, text: "Back" }] });
      expect(await read()).toEqual([]);
    });

    it("keeps a delete that arrived before its message under the phone id (revoke, then add)", async () => {
      const { peer, read } = await owner("Phone Early Owner");
      const phone = "34600000012@s.whatsapp.net",
        lid = "88012@lid";
      const gone = groupItem(phone);
      await peer.emit({ kind: "personal", items: [{ ...gone, op: "revoke", text: "" }] });
      await peer.emit({ kind: "personal", items: [{ ...gone, participant: lid, participantAlias: phone }] });
      await peer.emit({ kind: "personal", items: [{ ...gone, participant: lid }] });
      expect(await read()).toEqual([]);
    });

    it("blocks a later phone-only copy of a message revoked under the lid (revoke, then add)", async () => {
      const { peer, read } = await owner("Lid Early Owner");
      const phone = "34600000013@s.whatsapp.net",
        lid = "88013@lid";
      // Another message teaches the mapping; it stays readable.
      await peer.emit({
        kind: "personal",
        items: [groupItem(lid, { participantAlias: phone, text: "Mapping" })],
      });
      const gone = groupItem(lid);
      await peer.emit({ kind: "personal", items: [{ ...gone, op: "revoke", text: "" }] });
      await peer.emit({ kind: "personal", items: [{ ...gone, participant: phone }] });
      await peer.emit({ kind: "personal", items: [{ ...gone, participant: phone, source: "history" }] });
      expect(await read()).toEqual(["Mapping"]);
    });

    it("blocks a later phone-only copy of a message revoked under the lid (add, then revoke)", async () => {
      const { peer, read } = await owner("Lid Revoke Owner");
      const phone = "34600000014@s.whatsapp.net",
        lid = "88014@lid";
      await peer.emit({
        kind: "personal",
        items: [groupItem(lid, { participantAlias: phone, text: "Mapping" })],
      });
      const gone = groupItem(phone);
      await peer.emit({ kind: "personal", items: [gone] });
      await peer.emit({ kind: "personal", items: [{ ...gone, op: "revoke", participant: lid, text: "" }] });
      await peer.emit({ kind: "personal", items: [{ ...gone, source: "history" }] });
      await peer.emit({ kind: "personal", items: [{ ...gone, participant: lid, participantAlias: phone }] });
      expect(await read()).toEqual(["Mapping"]);
    });

    it("drops the readable copy kept under the lid once a phone-id delete is linked to it", async () => {
      const { link, peer, read } = await owner("Split Owner");
      const s = f.get();
      const phone = "34600000015@s.whatsapp.net",
        lid = "88015@lid";
      const gone = groupItem(lid);
      // The message arrives with the lid only and its delete with the phone id only: nothing links them yet.
      await peer.emit({ kind: "personal", items: [gone] });
      await peer.emit({ kind: "personal", items: [{ ...gone, op: "revoke", participant: phone, text: "" }] });
      // Any item that reports the mapping reconciles both rows: the tombstone wins.
      await peer.emit({
        kind: "personal",
        items: [groupItem(lid, { participantAlias: phone, text: "Mapping" })],
      });
      expect(await read()).toEqual(["Mapping"]);
      const rows = await s.su.query(
        "select count(*)::int as n, count(distinct sender_handle)::int as senders from app.messaging_personal_messages where link_id = $1",
        [link.linkId],
      );
      expect(rows.rows).toEqual([{ n: 2, senders: 1 }]);
      // The mapping is stored as two opaque handles, never an id or a number.
      const aliases = await s.su.query(
        "select to_jsonb(a) as row from app.messaging_personal_aliases a where link_id = $1",
        [link.linkId],
      );
      expect(aliases.rowCount).toBe(1);
      const stored = JSON.stringify(aliases.rows[0].row);
      for (const raw of ["600000015", "88015"]) expect(stored).not.toContain(raw);
    });
  });

  it("stores no chat or sender name that looks like a phone number or a WhatsApp address (CR-04)", async () => {
    const s = f.get();
    const owner = (await addMember(s.stack, s.admin.client, "Name Owner")).userId;
    const { link, peer } = await allowedChats(owner);
    const stranger = "34600000009@s.whatsapp.net";
    await peer.emit({
      kind: "chats",
      items: [
        // A known chat renamed to a number keeps its name; new chats named by a number or an address get none.
        { jid: work, group: false, name: "+34 600 123 456", lastAt: null },
        { jid: stranger, group: false, name: "34600000009@s.whatsapp.net", lastAt: null },
        { jid: family, group: false, name: "Mamá ６００１２３４５６", lastAt: null },
      ],
    });
    await peer.emit({
      kind: "personal",
      items: [
        item(group, { fromMe: false, participant: nacho, senderName: "600 12 34 56", text: "From a number" }),
        item(group, { fromMe: false, participant: ana, senderName: "Ana", text: "From Ana" }),
      ],
    });
    const chats = await s.su.query(
      "select name from app.messaging_personal_chats where link_id = $1 order by name nulls last",
      [link.linkId],
    );
    expect(chats.rows.map((r) => r.name)).toEqual(["Team", "Work", null, null]);
    const senders = await s.su.query(
      "select body, sender_name from app.messaging_personal_messages where link_id = $1 order by seq",
      [link.linkId],
    );
    expect(senders.rows).toEqual([
      { body: "From a number", sender_name: null },
      { body: "From Ana", sender_name: "Ana" },
    ]);
    const stored = JSON.stringify([chats.rows, senders.rows]);
    expect(stored).not.toMatch(/\d{7}|whatsapp\.net|６００/);
  });

  it("never lets a name the other person chose replace a stored one, and keeps where each name came from", async () => {
    // 34 security review, finding 1: someone sets their WhatsApp name to "Laura" and writes; the send card must not
    // then read "To Laura" for a chat the member knows under another name.
    const s = f.get();
    const owner = (await addMember(s.stack, s.admin.client, "Source Owner")).userId;
    const link = await f.link(owner);
    const peer = await f.connect(link, nextIdentity());
    const stranger = "34600000007@s.whatsapp.net",
      older = "34600000008@s.whatsapp.net";
    await peer.emit({
      kind: "chats",
      items: [
        { jid: work, group: false, name: "Nacho (work)", nameSource: "contact", lastAt: null },
        { jid: group, group: true, name: "Team", nameSource: "subject", lastAt: null },
        { jid: stranger, group: false, name: "Mallory", nameSource: "push", lastAt: null },
        // An older worker says nothing about the source: read like a push name.
        { jid: older, group: false, name: "Someone", lastAt: null },
      ],
    });
    const rows = async () =>
      Object.fromEntries(
        (
          await s.su.query(
            "select handle, name, name_source from app.messaging_personal_chats where link_id = $1",
            [link.linkId],
          )
        ).rows.map((r) => [r.handle, [r.name, r.name_source]]),
      );
    const h = (jid: string) => personalChatHandle(s.core, link.linkId, jid);
    await eventually(async () => Object.keys(await rows()).length === 4);
    expect(await rows()).toEqual({
      [h(work)]: ["Nacho (work)", "contact"],
      [h(group)]: ["Team", "subject"],
      [h(stranger)]: ["Mallory", "push"],
      [h(older)]: ["Someone", null],
    });
    // A live first message announces push names: none replaces a stored name, whatever its source.
    await peer.emit({
      kind: "chats",
      items: [
        { jid: work, group: false, name: "Laura", nameSource: "push", lastAt: null },
        { jid: stranger, group: false, name: "Laura", nameSource: "push", lastAt: null },
        { jid: older, group: false, name: "Laura", lastAt: null },
      ],
    });
    // The member's own contact name replaces them, and so does a group's new subject (kept visible, see below).
    await peer.emit({
      kind: "chats",
      items: [
        { jid: group, group: true, name: "Team 2027", nameSource: "subject", lastAt: null },
        { jid: stranger, group: false, name: "Mallory (unknown)", nameSource: "contact", lastAt: null },
      ],
    });
    expect(await rows()).toEqual({
      [h(work)]: ["Nacho (work)", "contact"],
      [h(group)]: ["Team 2027", "subject"],
      [h(stranger)]: ["Mallory (unknown)", "contact"],
      [h(older)]: ["Someone", null],
    });
    // A push name fills a chat that has no name yet, and says so.
    const nameless = "34600000006@s.whatsapp.net";
    await peer.emit({ kind: "chats", items: [{ jid: nameless, group: false, name: null, lastAt: null }] });
    await peer.emit({
      kind: "chats",
      items: [{ jid: nameless, group: false, name: "Laura", nameSource: "push", lastAt: null }],
    });
    expect((await rows())[h(nameless)]).toEqual(["Laura", "push"]);
    // A group's subject is set by its members: a new subject replaces the shown name, but the one stored before is
    // kept, so the send card can say the name changed (follow-up of finding 1); renamed back, nothing is left.
    const previous = async () =>
      (
        await s.su.query(
          "select previous_name from app.messaging_personal_chats where link_id = $1 and handle = $2",
          [link.linkId, h(group)],
        )
      ).rows[0]?.previous_name;
    expect(await previous()).toBe("Team");
    await peer.emit({
      kind: "chats",
      items: [{ jid: group, group: true, name: "Team 2028", nameSource: "subject", lastAt: null }],
    });
    // Two renames in a row keep the name the member knew first.
    expect(await previous()).toBe("Team");
    await peer.emit({
      kind: "chats",
      items: [{ jid: group, group: true, name: "Team", nameSource: "subject", lastAt: null }],
    });
    expect(await previous()).toBeNull();
    // The member renaming their own contact is not a change to warn about.
    await peer.emit({
      kind: "chats",
      items: [{ jid: work, group: false, name: "Nacho", nameSource: "contact", lastAt: null }],
    });
    const contact = await s.su.query(
      "select name, previous_name from app.messaging_personal_chats where link_id = $1 and handle = $2",
      [link.linkId, h(work)],
    );
    expect(contact.rows[0]).toEqual({ name: "Nacho", previous_name: null });
  });

  it("drops history older than the member's history window, whatever the worker sends (IN-01)", async () => {
    const s = f.get();
    const { peer, read } = await allowedChats(
      (await addMember(s.stack, s.admin.client, "History Owner")).userId,
      30,
    );
    const DAY = 86_400_000;
    await peer.emit({
      kind: "personal",
      items: [
        item(work, { source: "history", at: Date.now() - 20 * DAY, text: "Too old history" }),
        item(work, { source: "history", at: Date.now() - 2 * DAY, text: "Recent history" }),
        item(work, { source: "live", at: Date.now() - 20 * DAY, text: "Old live" }),
      ],
    });
    expect((await read()).sort()).toEqual(["Old live", "Recent history"]);
  });

  it("never brings a deleted message back from a later copy", async () => {
    const s = f.get();
    const { link, peer, read } = await allowedChats(
      (await addMember(s.stack, s.admin.client, "Tomb Owner")).userId,
    );
    const gone = item(work, { text: "Deleted for everyone" });
    await peer.emit({ kind: "personal", items: [gone] });
    await peer.emit({ kind: "personal", items: [{ ...gone, op: "revoke", text: "" }] });
    await peer.emit({ kind: "personal", items: [{ ...gone, source: "history" }] });
    await peer.emit({ kind: "personal", items: [{ ...gone, op: "edit", text: "Edited after delete" }] });
    // A delete that arrives before its message also wins.
    const early = item(work, { text: "Deleted before it arrived" });
    await peer.emit({ kind: "personal", items: [{ ...early, op: "revoke", text: "" }] });
    await peer.emit({ kind: "personal", items: [early] });
    expect(await read()).toEqual([]);
    const tombs = await s.su.query(
      "select body, sender_name, revoked_at is not null as revoked from app.messaging_personal_messages where link_id = $1",
      [link.linkId],
    );
    expect(tombs.rows).toEqual([
      { body: null, sender_name: null, revoked: true },
      { body: null, sender_name: null, revoked: true },
    ]);
  });
});
