import { randomBytes, randomUUID } from "node:crypto";
import type { MessagingFrame, PersonalText } from "@ocw/contracts";
import { afterAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { addMember } from "../../testing-hr";
import { opaque } from "./credentials";
import { personalChatHandle } from "./personal-ingest";
import { seedBot } from "./testing";
import { eventually } from "./testing-telegram";
import { personalFixture } from "./testing-whatsapp";

// Phase 34 (D-02, D-03, PWA-03, PWA-04): the member decides what Alter reads. They list their own chat names, save the
// scope (all, chosen, none) and change history, retention and sending after approval. Removing a chat purges its
// stored messages, drafts and cursors in the same transaction; newly allowed chats get their history; the running
// worker hears the new scope at once. Nobody but the owner, an admin included, lists or changes any of it.
const f = personalFixture({ module: true });
afterAll(async () => f.close());
const me = "/api/v1/me/whatsapp";

const work = "34600000101@s.whatsapp.net",
  family = "34600000102@s.whatsapp.net",
  team = "120363000000000101@g.us";
let people = 0,
  numbers = 0;
async function person() {
  const s = f.get();
  return addMember(s.stack, s.admin.client, `Scope Person ${++people} ${randomUUID().slice(0, 6)}`);
}
/** A connected, verified link with no worker running, as a link looks between two sync windows. */
async function idleLink(owner: string, scope: "all" | "chosen" | "none" = "chosen", retentionDays = 14) {
  const s = f.get();
  const link = await f.link(owner, scope, retentionDays);
  const identity = `3462000${String(1000 + ++numbers)}`;
  await s.su.query(
    `update app.messaging_links set writer = null, lease_until = null, epoch = epoch + 1, status = 'connected',
       claimed = true, fingerprint = $2, verified_at = now() where id = $1`,
    [link.linkId, opaque(s.core, "identity", "whatsapp", identity)],
  );
  return { ...link, identity };
}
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
async function settingsRevision(c: TestClient) {
  const r = await c.request("GET", me);
  return (r.body as { link: { settingsRevision: number } | null }).link?.settingsRevision ?? 0;
}
const save = (c: TestClient, body: Record<string, unknown>) => c.request("PUT", `${me}/scope`, body);
async function chatIdsOf(linkId: string) {
  const s = f.get();
  const { rows } = await s.su.query(
    "select id, handle from app.messaging_personal_chats where link_id = $1",
    [linkId],
  );
  const byHandle = new Map(rows.map((r) => [r.handle as string, r.id as string]));
  const of = (jid: string) => byHandle.get(personalChatHandle(s.core, linkId, jid)) as string;
  return { work: of(work), family: of(family), team: of(team) };
}
/** Stored rows per chat, read as the superuser (so hidden rows count too). */
async function stored(linkId: string) {
  const s = f.get();
  const { rows } = await s.su.query(
    `select c.id,
       (select count(*)::int from app.messaging_personal_messages m where m.chat_id = c.id) as messages,
       (select count(*)::int from app.messaging_personal_drafts d where d.chat_id = c.id) as drafts,
       (select count(*)::int from app.messaging_personal_cursors k where k.chat_id = c.id) as cursors
     from app.messaging_personal_chats c where c.link_id = $1`,
    [linkId],
  );
  return new Map(
    rows.map((r) => [r.id as string, { messages: r.messages, drafts: r.drafts, cursors: r.cursors }]),
  );
}
async function personalRow(linkId: string) {
  const { rows } = await f
    .get()
    .su.query(
      "select scope, revision, history_state, suggested, suggest_requested, history_days, retention_days, allow_send from app.messaging_personal where link_id = $1",
      [linkId],
    );
  return rows[0] as {
    scope: string;
    revision: number;
    history_state: string;
    suggested: string[] | null;
    suggest_requested: boolean;
    history_days: number;
    retention_days: number;
    allow_send: boolean;
  };
}
async function audits(action: string, linkId: string) {
  const { rows } = await f
    .get()
    .su.query(
      "select user_id, metadata from app.audit_events where action = $1 and resource_id = $2 order by occurred_at",
      [action, linkId],
    );
  return rows as { user_id: string; metadata: Record<string, unknown> }[];
}
const scopeFrames = (received: MessagingFrame[]) =>
  received.filter((fr): fr is Extract<MessagingFrame, { kind: "scope" }> => fr.kind === "scope");
const fetches = (received: MessagingFrame[]) =>
  received.filter(
    (fr): fr is Extract<MessagingFrame, { kind: "fetch_history" }> => fr.kind === "fetch_history",
  );
const hex = () => randomBytes(32).toString("hex");

/** An owner-only draft and a follow-up cursor on `chatId`, as the send and follow-up paths leave them. */
async function draftAndCursor(owner: string, linkId: string, chatId: string) {
  const s = f.get();
  const agent = await seedBot(s, owner);
  const automation = (
    await s.su.query(
      `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, schedule_cron,
        time_zone, target_kind, source_kind, next_run_at)
       values ($1, 'Follow-up', $2, $3, $3, 'schedule', '*/5 * * * *', 'UTC', 'dm', 'personal_whatsapp', now()) returning id`,
      [s.org, agent, owner],
    )
  ).rows[0].id as string;
  await s.su.query(
    "insert into app.messaging_personal_cursors(organization_id,automation_id,chat_id,owner_user_id,last_seq) values ($1,$2,$3,$4,1)",
    [s.org, automation, chatId, owner],
  );
  await s.su.query(
    "insert into app.messaging_personal_drafts(organization_id,link_id,chat_id,owner_user_id,agent_id,event_id,body,digest) values ($1,$2,$3,$4,$5,$6,'Reply',$7)",
    [s.org, linkId, chatId, owner, agent, randomUUID(), "c".repeat(64)],
  );
  return agent;
}

/** The owner's private chat with their agent holding one open whatsapp card in `state`. */
async function seedCard(owner: string, agent: string, state: string) {
  const s = f.get();
  const conversation = randomUUID(),
    message = randomUUID();
  await s.su.query(
    "insert into app.conversations (id, organization_id, kind, name, dm_key) values ($1, $2, 'dm', null, $3)",
    [conversation, s.org, [`agent:${agent}`, `user:${owner}`].sort().join("|")],
  );
  await s.su.query(
    "insert into app.conversation_members (conversation_id, organization_id, member_kind, member_id) values ($1, $2, 'user', $3), ($1, $2, 'agent', $4)",
    [conversation, s.org, owner, agent],
  );
  await s.su.query(
    "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body, status) values ($1, $2, $3, 1, 'agent', $4, 'Connect WhatsApp', 'completed')",
    [message, s.org, conversation, agent],
  );
  const header = JSON.stringify({ v: 1, ownerId: owner, state, lang: "en" });
  await s.su.query(
    `insert into app.message_cards (message_id, organization_id, conversation_id, agent_id, kind, title, status,
       platform_owned, fields) values ($1, $2, $3, $4, 'whatsapp', 'Connect WhatsApp', 'pending', true, $5::jsonb)`,
    [message, s.org, conversation, agent, JSON.stringify([{ label: "whatsapp", value: header }])],
  );
  return message;
}
async function cardState(message: string) {
  const { rows } = await f
    .get()
    .su.query("select fields from app.message_cards where message_id = $1", [message]);
  const fields = rows[0]?.fields as { value: string }[];
  return (JSON.parse(fields[0]?.value ?? "{}") as { state?: string }).state;
}

describe("chat names", () => {
  it("lists the owner's chat names 50 a page with a total, by search and filter; nobody else sees them", async () => {
    const s = f.get();
    const owner = await person();
    const link = await idleLink(owner.userId);
    const ids: string[] = [];
    for (let i = 0; i < 60; i++) {
      const group = i < 5;
      const { rows } = await s.su.query(
        `insert into app.messaging_personal_chats(organization_id,link_id,owner_user_id,handle,is_group,name,allowed,allowed_at,last_at)
         values ($1,$2,$3,$4,$5,$6,$7,case when $7 then now() end, now() - make_interval(mins => $8)) returning id`,
        [
          s.org,
          link.linkId,
          owner.userId,
          hex(),
          group,
          group ? `Équipo ${i}` : `Persona ${i}`,
          i % 10 === 0,
          i,
        ],
      );
      ids.push(rows[0].id as string);
    }
    await s.su.query("update app.messaging_personal set suggested = $2 where link_id = $1", [
      link.linkId,
      [ids[7]],
    ]);
    await s.su.query(
      `insert into app.messaging_personal_messages(organization_id,link_id,chat_id,owner_user_id,provider_key,from_me,kind,body,
         sent_at,source,expires_at) values ($1,$2,$3,$4,$5,true,'text','Hola',now(),'live',now() + interval '1 day')`,
      [s.org, link.linkId, ids[10], owner.userId, hex()],
    );

    const first = await owner.client.request("GET", `${me}/chats`);
    expect(first.status).toBe(200);
    const page = first.body as {
      chats: { id: string; allowed: boolean; suggested: boolean; hasMessages: boolean; group: boolean }[];
      total: number;
      nextCursor: string | null;
    };
    expect(page.chats).toHaveLength(50);
    expect(page.total).toBe(60);
    expect(page.nextCursor).toBe("50");
    expect(page.chats[0]?.id).toBe(ids[0]);
    expect(page.chats.find((c) => c.id === ids[7])).toMatchObject({ suggested: true, allowed: false });
    expect(page.chats.find((c) => c.id === ids[10])).toMatchObject({ allowed: true, hasMessages: true });
    const second = await owner.client.request("GET", `${me}/chats?cursor=50`);
    expect(second.body).toMatchObject({ total: 60, nextCursor: null });
    expect((second.body as typeof page).chats).toHaveLength(10);

    const groups = (await owner.client.request("GET", `${me}/chats?filter=groups`)).body as typeof page;
    expect(groups.total).toBe(5);
    expect(groups.chats.every((c) => c.group)).toBe(true);
    expect(((await owner.client.request("GET", `${me}/chats?filter=people`)).body as typeof page).total).toBe(
      55,
    );
    const chosen = (await owner.client.request("GET", `${me}/chats?filter=chosen`)).body as typeof page;
    expect(chosen.total).toBe(6);
    expect(chosen.chats.every((c) => c.allowed)).toBe(true);
    const searched = (await owner.client.request("GET", `${me}/chats?q=equipo`)).body as typeof page;
    expect(searched.total).toBe(5);
    expect((await owner.client.request("GET", `${me}/chats?cursor=abc`)).status).toBe(400);

    // Another member (no link) and an admin get an empty list of their own, never the owner's names.
    const other = await person();
    for (const c of [other.client, s.admin.client]) {
      const r = await c.request("GET", `${me}/chats`);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ chats: [], total: 0, nextCursor: null });
    }
    // A member with a link of their own sees only theirs.
    const linked = await person();
    await idleLink(linked.userId);
    expect((await linked.client.request("GET", `${me}/chats`)).body).toEqual({
      chats: [],
      total: 0,
      nextCursor: null,
    });
  });
});

describe("the scope", () => {
  it("tells the worker, fetches history for added chats, purges removed ones in the same transaction and audits counts", async () => {
    const s = f.get();
    const owner = await person();
    const link = await idleLink(owner.userId);
    f.worker.answerFetch((linkId) =>
      linkId === link.linkId
        ? { reply: { kind: "history_done", chats: 0, messages: 0, unavailable: true } }
        : { reply: { kind: "ack" } },
    );
    try {
      // No worker runs: the save opens a window whose start carries the stored scope.
      const opened = await save(owner.client, { expectedRevision: 1, mode: "chosen", chats: [] });
      expect(opened.status).toBe(200);
      const { started, peer } = await f.handshake(link.linkId, link.identity);
      expect(started).toMatchObject({
        kind: "start",
        mode: "personal",
        scope: { mode: "chosen", chats: [] },
      });
      await peer.emit({
        kind: "chats",
        items: [
          { jid: work, group: false, name: "Nacho", lastAt: Date.now() - 1000 },
          { jid: family, group: false, name: "Mamá", lastAt: Date.now() - 2000 },
          { jid: team, group: true, name: "Equipo", lastAt: Date.now() - 3000 },
        ],
      });
      const chats = await chatIdsOf(link.linkId);
      await s.su.query(
        "update app.messaging_personal set suggested = $2, suggest_requested = true where link_id = $1",
        [link.linkId, [chats.family]],
      );

      // A running worker gets exactly one scope frame; the added chats get their history.
      const before = scopeFrames(peer.received).length;
      const added = await save(owner.client, {
        expectedRevision: 2,
        mode: "chosen",
        chats: [chats.work, chats.family],
      });
      expect(added.status).toBe(200);
      expect(added.body).toMatchObject({
        removedWithMessages: 0,
        status: { link: { scope: "chosen", chosenCount: 2, historyState: "pending", settingsRevision: 3 } },
      });
      await eventually(async () => scopeFrames(peer.received).length === before + 1);
      expect(scopeFrames(peer.received).at(-1)?.scope).toMatchObject({ mode: "chosen" });
      expect([...(scopeFrames(peer.received).at(-1)?.scope.chats ?? [])].sort()).toEqual(
        [family, work].sort(),
      );
      // ADR-0190: neither chat has a known message (no anchor), so WhatsApp cannot be asked for older ones: nothing
      // is requested and history says so at once.
      await eventually(async () => (await personalRow(link.linkId)).history_state === "unavailable", 15_000);
      expect(fetches(peer.received)).toEqual([]);
      expect(await personalRow(link.linkId)).toMatchObject({ suggested: null, suggest_requested: false });

      await peer.emit({ kind: "personal", items: [item(work), item(family), item(team)] });
      const ownerAgent = await draftAndCursor(owner.userId, link.linkId, chats.family);
      expect(await stored(link.linkId)).toEqual(
        new Map([
          [chats.work, { messages: 1, drafts: 0, cursors: 0 }],
          [chats.family, { messages: 1, drafts: 1, cursors: 1 }],
          // Not allowed: the ingest never stored it.
          [chats.team, { messages: 0, drafts: 0, cursors: 0 }],
        ]),
      );
      const card = await seedCard(owner.userId, ownerAgent, "choosing");

      // The dry run counts and changes nothing.
      const frames = scopeFrames(peer.received).length;
      const dry = await save(owner.client, {
        expectedRevision: 3,
        mode: "chosen",
        chats: [chats.work],
        dryRun: true,
      });
      expect(dry.status).toBe(200);
      expect(dry.body).toEqual({ removedWithMessages: 1 });
      expect((await personalRow(link.linkId)).revision).toBe(3);
      expect((await stored(link.linkId)).get(chats.family)).toEqual({ messages: 1, drafts: 1, cursors: 1 });
      expect(await cardState(card)).toBe("choosing");

      // The save removes the chat's messages, drafts and cursors at once and keeps the others.
      const removed = await save(owner.client, { expectedRevision: 3, mode: "chosen", chats: [chats.work] });
      expect(removed.status).toBe(200);
      expect(removed.body).toMatchObject({
        removedWithMessages: 1,
        status: { link: { settingsRevision: 4 } },
      });
      expect(await stored(link.linkId)).toEqual(
        new Map([
          [chats.work, { messages: 1, drafts: 0, cursors: 0 }],
          [chats.family, { messages: 0, drafts: 0, cursors: 0 }],
          [chats.team, { messages: 0, drafts: 0, cursors: 0 }],
        ]),
      );
      // Nothing was added: the open card is done, and the worker hears the narrower scope.
      expect(await cardState(card)).toBe("done");
      await eventually(async () => scopeFrames(peer.received).length === frames + 1);
      expect(scopeFrames(peer.received).at(-1)?.scope.chats).toEqual([work]);
      const audit = await audits("messaging.personal_scope_changed", link.linkId);
      expect(audit.at(-1)).toEqual({
        user_id: owner.userId,
        metadata: { mode: "chosen", chats: 1, removed: 1 },
      });
      // Only the metadata: a random user id can hold seven digits in a row.
      expect(JSON.stringify(audit.map((a) => a.metadata))).not.toMatch(
        /whatsapp\.net|g\.us|Nacho|Mamá|export feature|\d{7}/,
      );

      // A stale revision, too many chats and chats that are not the owner's are refused.
      expect((await save(owner.client, { expectedRevision: 3, mode: "chosen", chats: [] })).status).toBe(409);
      const many = Array.from({ length: 501 }, () => randomUUID());
      expect((await save(owner.client, { expectedRevision: 4, mode: "chosen", chats: many })).status).toBe(
        400,
      );
      const other = await person();
      const theirs = await idleLink(other.userId);
      const theirChat = (
        await s.su.query(
          `insert into app.messaging_personal_chats(organization_id,link_id,owner_user_id,handle,name) values ($1,$2,$3,$4,'Theirs') returning id`,
          [s.org, theirs.linkId, other.userId, hex()],
        )
      ).rows[0].id as string;
      const foreign = await save(owner.client, {
        expectedRevision: 4,
        mode: "chosen",
        chats: [chats.work, theirChat],
      });
      expect(foreign.status).toBe(400);
      expect(
        (await save(owner.client, { expectedRevision: 4, mode: "chosen", chats: [randomUUID()] })).status,
      ).toBe(400);
      // Nobody else reaches it: the other member saves their own link only, an admin has none.
      const own = await save(other.client, { expectedRevision: 1, mode: "chosen", chats: [chats.work] });
      expect(own.status).toBe(400);
      expect((await save(s.admin.client, { expectedRevision: 4, mode: "none", chats: [] })).status).toBe(404);
      expect((await personalRow(link.linkId)).revision).toBe(4);
      expect((await stored(link.linkId)).get(chats.work)).toEqual({ messages: 1, drafts: 0, cursors: 0 });
    } finally {
      f.worker.answerFetch();
    }
  });

  it("switching to all purges nothing and fetches the newly readable chats; switching to none purges every message", async () => {
    const owner = await person();
    const link = await idleLink(owner.userId);
    f.worker.answerFetch((linkId) =>
      linkId === link.linkId
        ? { reply: { kind: "history_done", chats: 0, messages: 0, unavailable: true } }
        : { reply: { kind: "ack" } },
    );
    try {
      await save(owner.client, { expectedRevision: 1, mode: "chosen", chats: [] });
      const { peer } = await f.handshake(link.linkId, link.identity);
      await peer.emit({
        kind: "chats",
        items: [
          { jid: work, group: false, name: "Nacho", lastAt: Date.now() - 1000 },
          { jid: family, group: false, name: "Mamá", lastAt: Date.now() - 2000 },
          { jid: team, group: true, name: "Equipo", lastAt: Date.now() - 3000 },
        ],
      });
      // ADR-0190: each chat's newest message is known (no text), so each can be asked for older ones.
      await peer.emit({
        kind: "anchors",
        items: [work, family, team].map((chat, i) => ({
          chat,
          id: `3EB0ANCHOR${i}`,
          fromMe: false,
          at: Date.now() - 1000 * (i + 1),
        })),
      });
      const chats = await chatIdsOf(link.linkId);
      expect(
        (await save(owner.client, { expectedRevision: 2, mode: "chosen", chats: [chats.work] })).status,
      ).toBe(200);
      await eventually(async () => fetches(peer.received).length === 1, 15_000);
      await peer.emit({ kind: "personal", items: [item(work)] });

      const all = await save(owner.client, { expectedRevision: 3, mode: "all", chats: [chats.work] });
      expect(all.status).toBe(200);
      expect(all.body).toMatchObject({ removedWithMessages: 0, status: { link: { scope: "all" } } });
      expect((await stored(link.linkId)).get(chats.work)?.messages).toBe(1);
      await eventually(async () => fetches(peer.received).length === 3, 15_000);
      expect(
        fetches(peer.received)
          .slice(1)
          .map((fr) => fr.chat)
          .sort(),
      ).toEqual([family, team].sort());
      await eventually(async () => scopeFrames(peer.received).at(-1)?.scope.mode === "all");
      await peer.emit({ kind: "personal", items: [item(family), item(team)] });
      const total = async () =>
        [...(await stored(link.linkId)).values()].reduce((n, row) => n + row.messages, 0);
      expect(await total()).toBe(3);

      expect(
        (await save(owner.client, { expectedRevision: 4, mode: "none", chats: [chats.work], dryRun: true }))
          .body,
      ).toEqual({ removedWithMessages: 3 });
      const none = await save(owner.client, { expectedRevision: 4, mode: "none", chats: [chats.work] });
      expect(none.status).toBe(200);
      expect(none.body).toMatchObject({ removedWithMessages: 3, status: { link: { scope: "none" } } });
      expect(await total()).toBe(0);
      await eventually(async () => scopeFrames(peer.received).at(-1)?.scope.mode === "none");
      expect((await audits("messaging.personal_scope_changed", link.linkId)).at(-1)?.metadata).toEqual({
        mode: "none",
        chats: 1,
        removed: 3,
      });
    } finally {
      f.worker.answerFetch();
    }
  });
});

describe("history, retention and sending", () => {
  const patch = (c: TestClient, body: Record<string, unknown>) => c.request("PATCH", `${me}/settings`, body);
  const DAY = 86_400_000;

  it("keeps history within retention, and a shorter retention shortens every stored expiry at once", async () => {
    const s = f.get();
    const owner = await person();
    const link = await idleLink(owner.userId);
    const chat = (
      await s.su.query(
        `insert into app.messaging_personal_chats(organization_id,link_id,owner_user_id,handle,name,allowed,allowed_at)
         values ($1,$2,$3,$4,'Nacho',true,now()) returning id`,
        [s.org, link.linkId, owner.userId, hex()],
      )
    ).rows[0].id as string;
    for (const age of [1, 5, 10])
      await s.su.query(
        `insert into app.messaging_personal_messages(organization_id,link_id,chat_id,owner_user_id,provider_key,from_me,kind,body,
           sent_at,source,expires_at) values ($1,$2,$3,$4,$5,true,'text','Hola',$6,'live',$7)`,
        [
          s.org,
          link.linkId,
          chat,
          owner.userId,
          hex(),
          new Date(Date.now() - age * DAY).toISOString(),
          new Date(Date.now() + (14 - age) * DAY).toISOString(),
        ],
      );
    const rev = await settingsRevision(owner.client);
    expect((await patch(owner.client, { expectedRevision: rev, historyDays: 30 })).status).toBe(400);
    expect(
      (await patch(owner.client, { expectedRevision: rev, historyDays: 7, retentionDays: 3 })).status,
    ).toBe(400);
    expect((await patch(owner.client, { expectedRevision: rev })).status).toBe(400);
    expect((await personalRow(link.linkId)).revision).toBe(rev);

    const shorter = await patch(owner.client, { expectedRevision: rev, retentionDays: 3 });
    expect(shorter.status).toBe(200);
    // History follows retention down when the request does not name it.
    expect(shorter.body).toMatchObject({
      link: { retentionDays: 3, historyDays: 3, settingsRevision: rev + 1 },
    });
    const late = await s.su.query(
      "select count(*)::int as n from app.messaging_personal_messages where chat_id = $1 and expires_at > sent_at + interval '3 days'",
      [chat],
    );
    expect(late.rows[0].n).toBe(0);
    const visibleNow = (await owner.client.request("GET", `${me}/chats?filter=chosen`)).body as {
      chats: { hasMessages: boolean }[];
    };
    expect(visibleNow.chats[0]?.hasMessages).toBe(true);
    const expiries = async () =>
      (
        await s.su.query(
          "select expires_at from app.messaging_personal_messages where chat_id = $1 order by sent_at",
          [chat],
        )
      ).rows.map((r) => (r.expires_at as Date).getTime());
    const trimmed = await expiries();
    // A longer retention extends nothing already stored.
    const longer = await patch(owner.client, {
      expectedRevision: rev + 1,
      retentionDays: 14,
      historyDays: 7,
    });
    expect(longer.status).toBe(200);
    expect(longer.body).toMatchObject({ link: { retentionDays: 14, historyDays: 7 } });
    expect(await expiries()).toEqual(trimmed);
    expect((await patch(owner.client, { expectedRevision: rev + 1, historyDays: 1 })).status).toBe(409);

    const audit = await audits("messaging.personal_settings_changed", link.linkId);
    expect(audit.map((a) => a.metadata)).toEqual([
      { fields: ["historyDays", "retentionDays"], historyDays: 3, retentionDays: 3 },
      { fields: ["historyDays", "retentionDays"], historyDays: 7, retentionDays: 14 },
    ]);
    expect(audit.every((a) => a.user_id === owner.userId)).toBe(true);
  });

  it("sending after approval is off by default; only the owner turns it on, and never without access", async () => {
    const s = f.get();
    const owner = await person();
    const link = await idleLink(owner.userId);
    const view = async (c: TestClient) =>
      ((await c.request("GET", me)).body as { link: { allowSend: boolean; settingsRevision: number } | null })
        .link;
    expect((await view(owner.client))?.allowSend).toBe(false);
    const on = await patch(owner.client, {
      expectedRevision: (await view(owner.client))?.settingsRevision,
      allowSend: true,
    });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ link: { allowSend: true } });
    const off = await patch(owner.client, {
      expectedRevision: (await view(owner.client))?.settingsRevision,
      allowSend: false,
    });
    expect(off.body).toMatchObject({ link: { allowSend: false } });
    expect((await audits("messaging.personal_settings_changed", link.linkId)).map((a) => a.metadata)).toEqual(
      [
        { fields: ["allowSend"], allowSend: true },
        { fields: ["allowSend"], allowSend: false },
      ],
    );

    // Another member without a link, and an admin, reach nothing; a member with a link changes only their own.
    const stranger = await person();
    expect((await patch(stranger.client, { expectedRevision: 1, allowSend: true })).status).toBe(404);
    expect((await patch(s.admin.client, { expectedRevision: 1, allowSend: true })).status).toBe(404);
    const other = await person();
    const theirs = await idleLink(other.userId);
    expect((await patch(other.client, { expectedRevision: 1, allowSend: true })).status).toBe(200);
    expect((await personalRow(theirs.linkId)).allow_send).toBe(true);
    expect((await personalRow(link.linkId)).allow_send).toBe(false);

    // With the organization switch off, only narrowing changes pass: a member can always keep less.
    await s.su.query(
      "update app.messaging_org_settings set personal_whatsapp = false where organization_id = $1",
      [s.org],
    );
    try {
      const rev = (await view(owner.client))?.settingsRevision;
      expect((await patch(owner.client, { expectedRevision: rev, allowSend: true })).status).toBe(403);
      expect((await patch(owner.client, { expectedRevision: rev, retentionDays: 7 })).status).toBe(200);
      const chosenNone = await save(owner.client, {
        expectedRevision: (rev ?? 0) + 1,
        mode: "all",
        chats: [],
      });
      expect(chosenNone.status).toBe(403);
      expect(
        (await save(owner.client, { expectedRevision: (rev ?? 0) + 1, mode: "none", chats: [] })).status,
      ).toBe(200);
    } finally {
      await s.su.query(
        "update app.messaging_org_settings set personal_whatsapp = true where organization_id = $1",
        [s.org],
      );
    }
  });
});

describe("hand-offs from the sync windows (34-10)", () => {
  async function linkRow(linkId: string) {
    const { rows } = await f
      .get()
      .su.query("select status, reason, writer, lease_until from app.messaging_links where id = $1", [
        linkId,
      ]);
    return rows[0] as {
      status: string;
      reason: string | null;
      writer: string | null;
      lease_until: Date | null;
    };
  }

  it("the minute tick fences a personal pairing whose lease expired, and leaves a live one alone", async () => {
    const s = f.get();
    const [a, b] = [await person(), await person()];
    const stale = await f.link(a.userId);
    const live = await f.link(b.userId);
    await s.su.query(
      "update app.messaging_links set status = 'pairing', lease_until = now() - interval '1 minute', checked_at = null where id = $1",
      [stale.linkId],
    );
    await s.su.query("update app.messaging_links set status = 'pairing', checked_at = null where id = $1", [
      live.linkId,
    ]);
    await s.core.db.withTenant({ organizationId: s.org, userId: null }, (tx) =>
      s.core.jobs.sendInTx(tx, "messaging.tick", {}),
    );
    await s.core.jobs.drain("messaging.tick");
    await eventually(async () => (await linkRow(stale.linkId)).writer === null);
    expect(await linkRow(stale.linkId)).toMatchObject({
      status: "attention",
      reason: "lost",
      lease_until: null,
    });
    expect(await audits("messaging.lease_expired", stale.linkId)).toHaveLength(1);
    expect(await linkRow(live.linkId)).toMatchObject({ status: "pairing", writer: live.writer });
    expect(await audits("messaging.lease_expired", live.linkId)).toHaveLength(0);
  });

  it("disconnect between windows opens one to log the phone out, and answers unconfirmed when none can open", async () => {
    const s = f.get();
    const owner = await person();
    const link = await idleLink(owner.userId);
    const revision = async (c: TestClient) =>
      ((await c.request("GET", me)).body as { link: { revision: number } }).link.revision;
    const pending = owner.client.request("POST", `${me}/disconnect`, {
      expectedRevision: await revision(owner.client),
    });
    const { peer } = await f.handshake(link.linkId, link.identity);
    const done = await pending;
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ remote: "revoked", status: { link: { status: "disconnected" } } });
    expect(peer.received).toContainEqual({ kind: "stop", revoke: true });
    expect((await linkRow(link.linkId)).writer).toBeNull();

    // The switch off: no window may open, so the answer comes at once as unconfirmed and no worker started.
    const other = await person();
    const off = await idleLink(other.userId);
    await s.su.query(
      "update app.messaging_org_settings set personal_whatsapp = false where organization_id = $1",
      [s.org],
    );
    try {
      const before = f.worker.connects(off.linkId);
      const started = Date.now();
      const r = await other.client.request("POST", `${me}/disconnect`, {
        expectedRevision: await revision(other.client),
      });
      expect(r.body).toMatchObject({ remote: "unconfirmed", status: { link: { status: "disconnected" } } });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(f.worker.connects(off.linkId)).toBe(before);
    } finally {
      await s.su.query(
        "update app.messaging_org_settings set personal_whatsapp = true where organization_id = $1",
        [s.org],
      );
    }
  });
});
