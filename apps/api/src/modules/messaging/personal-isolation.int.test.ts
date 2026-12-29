import { randomUUID } from "node:crypto";
import type { MessagingFrame, PersonalText } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import type { TestClient } from "../../testing";
import { addMember } from "../../testing-hr";
import { personalChatHandle } from "./personal-ingest";
import { seedBot } from "./testing";
import { eventually } from "./testing-telegram";
import { personalFixture } from "./testing-whatsapp";

/**
 * Phase 34-20 (PWA-04, D-01, D-02): the isolation matrix of every personal WhatsApp route, derived from the authz
 * registry (the route table the onRoute hook records). Every registered `/api/v1/me/whatsapp*` route and every admin
 * `/api/v1/messaging/personal*` route has two cases:
 *
 * - `member`: member B of organization A and A's admin (who holds `messaging.manage`) on member A's ids. They get only
 *   their own state: no answer names member A's link, chats, messages or draft, the frame routes return none of a
 *   mid-pairing member's QR or code, and no write touches A's rows. The admin switch refuses a member without
 *   `messaging.manage` (403).
 * - `tenant`: a member of organization B (B's switch on) on the same ids, and B's admin on the admin switch (B's own
 *   switch, `linkedCount: 0`, a PUT changes only B's).
 *
 * The registered set must equal `CASES` and every entry must carry both halves (checked at runtime by `uncovered`), a
 * `whatsapp` route outside the scope fails the sweep, and member A's whole personal state is the same after the matrix
 * as before it. A route added later without both cases fails here until it gets them.
 */
const f = personalFixture({ module: true });
afterAll(async () => f.close());

const me = "/api/v1/me/whatsapp";
const adminPath = "/api/v1/messaging/personal-settings";
/**
 * Personal routes: `/api/v1/me/whatsapp` and below, `/api/v1/messaging/personal` followed by `-` or `/`, and the link
 * card's owner decision `/api/v1/cards/:messageId/whatsapp` (34-12), the one personal route the sweep found elsewhere.
 */
const PERSONAL_SCOPE =
  /^[A-Z]+ \/api\/v1\/(?:me\/whatsapp(?:\/|$)|messaging\/personal[-/]|cards\/:messageId\/whatsapp$)/u;

type Res = Awaited<ReturnType<TestClient["request"]>>;
type Half = (key: string) => Promise<void>;
type Case = { member: Half; tenant: Half };

/**
 * What the gate refuses: a registered route without an entry, an entry without a registered route, and an entry that
 * lacks either half. Pure, so the self-check can feed it a made-up registry and a half-written entry.
 */
function uncovered(registered: readonly string[], cases: Record<string, Partial<Case>>): string[] {
  const problems: string[] = [];
  const reg = new Set(registered);
  for (const key of registered) if (!(key in cases)) problems.push(`no case: ${key}`);
  for (const [key, c] of Object.entries(cases)) {
    if (!reg.has(key)) problems.push(`no route: ${key}`);
    if (typeof c?.member !== "function") problems.push(`no member half: ${key}`);
    if (typeof c?.tenant !== "function") problems.push(`no tenant half: ${key}`);
  }
  return problems.sort();
}

// ---- fixtures: test numbers only (Ofcom's reserved drama range), fictional chats and canary texts.
const IDENTITY_A = "447700900101";
const PAIR_PHONE = "+44 7700 900103";
const workJid = "447700900111@s.whatsapp.net";
const CHAT_NAME = "Canary Isolation Chat";
const MESSAGE_TEXT = "canary-isolation message text";
const DRAFT_TEXT = "canary-isolation draft text";
const QR_VALUE = `canary-qr-${randomUUID()}`;
const CODE_VALUE = "ABCD2EFG";

type Person = { client: TestClient; userId: string };
type Challenge = { challengeId: string; epoch: number };
type View = { id: string; revision: number; settingsRevision: number; status: string };

/** Member A's objects every case names, and the mid-pairing members' frames. */
const a = {
  linkId: "",
  revision: 0,
  settingsRevision: 0,
  chatId: "",
  draftId: "",
  digest: sha256Hex(DRAFT_TEXT),
  approvalId: "",
  /** Member A's open link card (an offer) in their private chat with their agent. */
  cardMessageId: "",
  agentId: "",
};
const pairing = {
  qr: { linkId: "", revision: 0, challenge: { challengeId: "", epoch: 0 } as Challenge },
  code: { linkId: "", revision: 0, challenge: { challengeId: "", epoch: 0 } as Challenge },
};
let owner: Person;
let qrPerson: Person;
let codePerson: Person;
let memberB: Person;
let orgB = "";
let adminOfB: Person;
let memberOfB: Person;

const view = async (c: TestClient) => ((await c.request("GET", me)).body as { link: View | null }).link;
async function linkFor(p: Person) {
  const r = await p.client.request("POST", `${me}/link`, { scope: "chosen", riskAcknowledged: true });
  if (r.status !== 200) throw new Error(`link refused (${r.status})`);
  return (r.body as { link: View }).link;
}
async function peerOf(linkId: string) {
  await eventually(async () => {
    try {
      f.worker.peer(linkId);
      return true;
    } catch {
      return false;
    }
  });
  const peer = f.worker.peer(linkId);
  await peer.started;
  return peer;
}
const keys = (): MessagingFrame => ({
  kind: "write",
  batch: { operation: randomUUID(), revision: 1, changes: [{ kind: "creds", id: "creds", value: "{}" }] },
});
function item(chat: string, text: string): PersonalText {
  return {
    op: "add",
    id: `3EB0${randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`,
    chat,
    fromMe: false,
    kind: "text",
    text,
    at: Date.now() - 60_000,
    source: "live",
  };
}

/** Moves `userId` out of organization A into `org` (the 07.5 / 07.9 matrix pattern). */
async function moveTo(userId: string, org: string, role: "admin" | "standard") {
  const { su } = f.get();
  await su.query("delete from auth.member where user_id = $1", [userId]);
  await su.query("delete from app.org_members where user_id = $1", [userId]);
  await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, $3)", [
    org,
    userId,
    role === "admin" ? "owner" : "member",
  ]);
  await su.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, $3, $4)",
    [org, userId, role === "admin" ? "B admin" : "B member", role],
  );
  await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [org, userId]);
}
async function switchOn(org: string) {
  await f.get().su.query(
    `insert into app.messaging_org_settings(organization_id, personal_whatsapp) values ($1, true)
     on conflict (organization_id) do update set personal_whatsapp = true`,
    [org],
  );
}

beforeAll(async () => {
  const s = f.get();
  await switchOn(s.org);
  const person = (name: string) => addMember(s.stack, s.admin.client, `${name} ${randomUUID().slice(0, 6)}`);
  owner = await person("Isolation Owner");
  qrPerson = await person("Isolation Qr");
  codePerson = await person("Isolation Code");
  memberB = await person("Isolation Member B");
  adminOfB = await person("Isolation Admin Of B");
  memberOfB = await person("Isolation Member Of B");
  orgB = randomUUID();
  await s.su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
    orgB,
    `o-${orgB}`,
  ]);
  await moveTo(adminOfB.userId, orgB, "admin");
  await moveTo(memberOfB.userId, orgB, "standard");
  await switchOn(orgB);

  // ---- member A: linked through the synthetic worker, with one chat, one message, one cursor and one draft
  const link = await linkFor(owner);
  expect((await owner.client.request("POST", `${me}/pair`, { expectedRevision: link.revision })).status).toBe(
    200,
  );
  const peer = await peerOf(link.id);
  expect(await peer.emit(keys())).toMatchObject({ kind: "committed" });
  expect(await peer.emit({ kind: "identity", identity: IDENTITY_A })).toEqual({ kind: "ack" });
  expect(await peer.emit({ kind: "drained" })).toEqual({ kind: "ack" });
  await eventually(async () => (await view(owner.client))?.status === "connected", 15_000);
  await peer.emit({
    kind: "chats",
    items: [{ jid: workJid, group: false, name: CHAT_NAME, lastAt: Date.now() - 1000 }],
  });
  const handle = personalChatHandle(s.core, link.id, workJid);
  await eventually(
    async () =>
      (await s.su.query("select 1 from app.messaging_personal_chats where handle = $1", [handle]))
        .rowCount === 1,
  );
  a.linkId = link.id;
  a.chatId = (
    await s.su.query("select id from app.messaging_personal_chats where handle = $1", [handle])
  ).rows[0].id;
  const before = (await view(owner.client)) as View;
  const saved = await owner.client.request("PUT", `${me}/scope`, {
    expectedRevision: before.settingsRevision,
    mode: "chosen",
    chats: [a.chatId],
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  await peer.emit({ kind: "personal", items: [item(workJid, MESSAGE_TEXT)] });
  await eventually(
    async () =>
      (await s.su.query("select 1 from app.messaging_personal_messages where chat_id = $1", [a.chatId]))
        .rowCount === 1,
  );
  a.agentId = await seedBot(s, owner.userId);
  const automation = (
    await s.su.query(
      `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind,
         schedule_cron, time_zone, target_kind, source_kind, next_run_at)
       values ($1, 'Follow-up', $2, $3, $3, 'schedule', '*/5 * * * *', 'UTC', 'dm', 'personal_whatsapp', now())
       returning id`,
      [s.org, a.agentId, owner.userId],
    )
  ).rows[0].id as string;
  await s.su.query(
    "insert into app.messaging_personal_cursors(organization_id,automation_id,chat_id,owner_user_id,last_seq) values ($1,$2,$3,$4,1)",
    [s.org, automation, a.chatId, owner.userId],
  );
  a.draftId = (
    await s.su.query(
      `insert into app.messaging_personal_drafts(organization_id,link_id,chat_id,owner_user_id,agent_id,event_id,body,digest)
       values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
      [s.org, a.linkId, a.chatId, owner.userId, a.agentId, randomUUID(), DRAFT_TEXT, a.digest],
    )
  ).rows[0].id;
  a.approvalId = (
    await s.su.query(
      `insert into app.approval_requests (organization_id, kind, mode, resource_type, resource_id, action_hash,
         requested_by_agent_id, requested_for_user_id, expires_at)
       values ($1, 'whatsapp.send', 'server_apply', 'messaging_personal_draft', $2, $3, $4, $5, now() + interval '1 hour')
       returning id`,
      [s.org, a.draftId, "0".repeat(64), a.agentId, owner.userId],
    )
  ).rows[0].id;
  a.cardMessageId = await seedOfferCard(owner.userId, a.agentId);
  const settled = (await view(owner.client)) as View;
  a.revision = settled.revision;
  a.settingsRevision = settled.settingsRevision;

  // ---- two members of A mid-pairing: one QR frame and one pairing code published to their own sessions
  const q = await linkFor(qrPerson);
  const qrPair = await qrPerson.client.request("POST", `${me}/pair`, { expectedRevision: q.revision });
  expect(qrPair.status).toBe(200);
  expect(await (await peerOf(q.id)).emit({ kind: "qr", value: QR_VALUE })).toEqual({ kind: "ack" });
  pairing.qr = { linkId: q.id, revision: q.revision, challenge: qrPair.body as Challenge };
  const c = await linkFor(codePerson);
  const codePair = await codePerson.client.request("POST", `${me}/pair-code`, {
    expectedRevision: c.revision,
    phone: PAIR_PHONE,
  });
  expect(codePair.status, JSON.stringify(codePair.body)).toBe(200);
  expect(await (await peerOf(c.id)).emit({ kind: "code", value: CODE_VALUE })).toEqual({ kind: "ack" });
  pairing.code = { linkId: c.id, revision: c.revision, challenge: codePair.body as Challenge };
}, 240_000);

/** Member A's private chat with their agent holding one open WhatsApp link card (`offer`), as 34-12 posts it. */
async function seedOfferCard(ownerId: string, agentId: string) {
  const { su, org } = f.get();
  const conversation = randomUUID(),
    message = randomUUID();
  await su.query(
    "insert into app.conversations (id, organization_id, kind, name, dm_key) values ($1, $2, 'dm', null, $3)",
    [conversation, org, [`agent:${agentId}`, `user:${ownerId}`].sort().join("|")],
  );
  await su.query(
    "insert into app.conversation_members (conversation_id, organization_id, member_kind, member_id) values ($1, $2, 'user', $3), ($1, $2, 'agent', $4)",
    [conversation, org, ownerId, agentId],
  );
  await su.query(
    "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body, status) values ($1, $2, $3, 1, 'agent', $4, 'Connect WhatsApp', 'completed')",
    [message, org, conversation, agentId],
  );
  const header = JSON.stringify({ v: 1, ownerId, state: "offer", lang: "en" });
  await su.query(
    `insert into app.message_cards (message_id, organization_id, conversation_id, agent_id, kind, title, status,
       platform_owned, fields) values ($1, $2, $3, $4, 'whatsapp', 'Connect WhatsApp', 'pending', true, $5::jsonb)`,
    [message, org, conversation, agentId, JSON.stringify([{ label: "whatsapp", value: header }])],
  );
  return message;
}

/** Member A's whole personal state, read as the superuser (hidden rows too), and organization A's switch. */
async function snapshotOfA() {
  const { su, org } = f.get();
  const one = async (sql: string, params: unknown[]) => (await su.query(sql, params)).rows;
  return {
    link: await one(
      `select status, revision, reason, masked, fingerprint, key_revision, claimed, generation, owner_user_id
       from app.messaging_links where id = $1`,
      [a.linkId],
    ),
    personal: await one(
      `select scope, revision, history_days, retention_days, allow_send, suggested, suggest_requested
       from app.messaging_personal where link_id = $1`,
      [a.linkId],
    ),
    chats: await one(
      "select id, name, allowed, is_group, owner_user_id from app.messaging_personal_chats where link_id = $1 order by id",
      [a.linkId],
    ),
    messages: await one(
      "select id, body, from_me, chat_id from app.messaging_personal_messages where chat_id = $1 order by id",
      [a.chatId],
    ),
    cursors: await one(
      "select automation_id, last_seq from app.messaging_personal_cursors where chat_id = $1 order by automation_id",
      [a.chatId],
    ),
    drafts: await one(
      "select id, state, body, digest, edited from app.messaging_personal_drafts where link_id = $1 order by id",
      [a.linkId],
    ),
    approval: await one("select status, action_hash from app.approval_requests where id = $1", [
      a.approvalId,
    ]),
    card: await one("select status, fields from app.message_cards where message_id = $1", [a.cardMessageId]),
    pairing: await one(
      "select id, status, revision from app.messaging_links where id = any($1::uuid[]) order by id",
      [[pairing.qr.linkId, pairing.code.linkId]],
    ),
    switchA: await one(
      "select personal_whatsapp, revision from app.messaging_org_settings where organization_id = $1",
      [org],
    ),
  };
}

/** Nothing of member A (or of a mid-pairing member) in any answer. */
function expectNoLeak(key: string, r: Res) {
  const text = JSON.stringify(r.body ?? {});
  for (const secret of [
    a.linkId,
    a.chatId,
    a.draftId,
    a.approvalId,
    a.cardMessageId,
    a.digest,
    CHAT_NAME,
    MESSAGE_TEXT,
    DRAFT_TEXT,
    QR_VALUE,
    CODE_VALUE,
    pairing.qr.linkId,
    pairing.code.linkId,
    IDENTITY_A.slice(-7),
  ])
    expect(text, `${key} leaks ${secret}`).not.toContain(secret);
}

/** `who` names member A's (or a mid-pairing member's) object: 404, and nothing of theirs in the body. */
const notFound =
  (method: string, path: () => string, body?: () => unknown) =>
  async (key: string, who: Person): Promise<void> => {
    const r = await who.client.request(method, path(), body?.());
    expect(r.status, `${key}: ${JSON.stringify(r.body)}`).toBe(404);
    expectNoLeak(key, r);
  };
/** Run one check as each caller of a half. */
const as =
  (callers: () => Person[], check: (key: string, who: Person) => Promise<void>): Half =>
  async (key) => {
    for (const who of callers()) await check(key, who);
  };
const inA = () => [memberB, { client: f.get().admin.client, userId: f.get().admin.userId }];
const inB = () => [memberOfB];
/** The same check for member B and A's admin (member half) and for B's member (tenant half). */
const both = (check: (key: string, who: Person) => Promise<void>): Case => ({
  member: as(inA, check),
  tenant: as(inB, check),
});

const qrRead = (p: { revision: number; challenge: Challenge }) => ({
  expectedRevision: p.revision,
  challengeId: p.challenge.challengeId,
  epoch: p.challenge.epoch,
  after: 0,
});

const CASES: Record<string, Case> = {
  // ---- the member's own status: never A's link
  [`GET ${me}`]: both(async (key, who) => {
    const r = await who.client.request("GET", me);
    expect(r.status, key).toBe(200);
    expectNoLeak(key, r);
    expect((r.body as { link: unknown }).link, key).toBeNull();
  }),
  // ---- pairing: every write names A's revision (or a mid-pairing member's challenge) and finds nothing
  [`POST ${me}/pair`]: both(
    notFound(
      "POST",
      () => `${me}/pair`,
      () => ({ expectedRevision: a.revision }),
    ),
  ),
  [`POST ${me}/pair-code`]: both(
    notFound(
      "POST",
      () => `${me}/pair-code`,
      () => ({ expectedRevision: a.revision, phone: "+44 7700 900104" }),
    ),
  ),
  [`POST ${me}/qr`]: both(
    notFound(
      "POST",
      () => `${me}/qr`,
      () => qrRead(pairing.qr),
    ),
  ),
  [`POST ${me}/code`]: both(
    notFound(
      "POST",
      () => `${me}/code`,
      () => ({
        expectedRevision: pairing.code.revision,
        challengeId: pairing.code.challenge.challengeId,
        epoch: pairing.code.challenge.epoch,
      }),
    ),
  ),
  [`POST ${me}/pair/cancel`]: both(async (key, who) => {
    for (const p of [pairing.qr, pairing.code])
      await notFound(
        "POST",
        () => `${me}/pair/cancel`,
        () => qrRead(p),
      )(key, who);
  }),
  [`POST ${me}/disconnect`]: both(
    notFound(
      "POST",
      () => `${me}/disconnect`,
      () => ({ expectedRevision: a.revision }),
    ),
  ),
  // ---- what Alter reads: the caller's own (empty) chat list, never A's names
  [`GET ${me}/chats`]: both(async (key, who) => {
    for (const q of ["", `?q=${encodeURIComponent("Canary")}`, "?filter=chosen"]) {
      const r = await who.client.request("GET", `${me}/chats${q}`);
      expect(r.status, `${key}${q}`).toBe(200);
      expectNoLeak(key, r);
      expect(r.body, key).toEqual({ chats: [], total: 0, nextCursor: null });
    }
  }),
  [`PUT ${me}/scope`]: both(async (key, who) => {
    for (const body of [
      { expectedRevision: a.settingsRevision, mode: "all", chats: [a.chatId] },
      { expectedRevision: a.settingsRevision, mode: "none", chats: [], dryRun: true },
      { expectedRevision: a.settingsRevision, mode: "chosen", chats: [] },
    ])
      await notFound(
        "PUT",
        () => `${me}/scope`,
        () => body,
      )(key, who);
  }),
  [`PATCH ${me}/settings`]: both(async (key, who) => {
    for (const body of [
      { expectedRevision: a.settingsRevision, allowSend: true },
      { expectedRevision: a.settingsRevision, retentionDays: 1 },
    ])
      await notFound(
        "PATCH",
        () => `${me}/settings`,
        () => body,
      )(key, who);
  }),
  // ---- the send approval and its draft: owner only
  [`GET ${me}/sends/:approvalId`]: both(notFound("GET", () => `${me}/sends/${a.approvalId}`)),
  [`PATCH ${me}/drafts/:id`]: both(
    notFound(
      "PATCH",
      () => `${me}/drafts/${a.draftId}`,
      () => ({ body: "Intruder text", expectedDigest: a.digest }),
    ),
  ),
  // ---- the organization switch: messaging.manage only, and only one's own organization
  [`GET ${adminPath}`]: {
    member: async (key) => {
      const r = await memberB.client.request("GET", adminPath);
      expect(r.status, key).toBe(403);
      expectNoLeak(key, r);
    },
    tenant: async (key) => {
      const r = await adminOfB.client.request("GET", adminPath);
      expect(r.status, key).toBe(200);
      expectNoLeak(key, r);
      expect(r.body, key).toMatchObject({ enabled: true, linkedCount: 0 });
    },
  },
  [`PUT ${adminPath}`]: {
    member: async (key) => {
      const r = await memberB.client.request("PUT", adminPath, { expectedRevision: 1, enabled: false });
      expect(r.status, key).toBe(403);
      expectNoLeak(key, r);
    },
    tenant: async (key) => {
      const { su } = f.get();
      const read = await adminOfB.client.request("GET", adminPath);
      const revision = (read.body as { revision: number }).revision;
      const r = await adminOfB.client.request("PUT", adminPath, {
        expectedRevision: revision,
        enabled: true,
      });
      expect(r.status, `${key}: ${JSON.stringify(r.body)}`).toBe(200);
      expectNoLeak(key, r);
      expect(r.body, key).toMatchObject({ enabled: true, revision: revision + 1, linkedCount: 0 });
      const rows = (
        await su.query("select revision from app.messaging_org_settings where organization_id = $1", [orgB])
      ).rows;
      expect(rows, key).toEqual([{ revision: revision + 1 }]);
    },
  },
  // ---- the link card's "Not now": owner only (34-12), whoever reads the conversation or names the id
  "POST /api/v1/cards/:messageId/whatsapp": both(
    notFound(
      "POST",
      () => `/api/v1/cards/${a.cardMessageId}/whatsapp`,
      () => ({ action: "decline" }),
    ),
  ),
  // ---- linking last: it creates the caller's own link (never A's row), so every case above ran with no link
  [`POST ${me}/link`]: both(async (key, who) => {
    const r = await who.client.request("POST", `${me}/link`, {
      scope: "all",
      riskAcknowledged: true,
      expectedRevision: a.revision,
    });
    expect(r.status, `${key}: ${JSON.stringify(r.body)}`).toBe(200);
    expectNoLeak(key, r);
    const link = (r.body as { link: View }).link;
    expect(link.id, key).not.toBe(a.linkId);
    expect(link.status, key).toBe("setup");
    const { rows } = await f
      .get()
      .su.query("select owner_user_id from app.messaging_links where id = $1", [link.id]);
    expect(rows, key).toEqual([{ owner_user_id: who.userId }]);
  }),
};

describe("the personal-route isolation matrix, derived from the authz registry (PWA-04)", () => {
  const registered = () =>
    [...f.get().stack.built.authz.routes.keys()]
      .filter((k) => !k.startsWith("HEAD ") && PERSONAL_SCOPE.test(k))
      .sort();

  it("the gate fails on a made-up route and on an entry missing a half (self-check)", () => {
    const real = registered();
    expect(real.length).toBeGreaterThan(10);
    expect(uncovered(real, CASES)).toEqual([]);
    const extra = "GET /api/v1/me/whatsapp/extra";
    expect(uncovered([...real, extra], CASES)).toEqual([`no case: ${extra}`]);
    const halfKey = `GET ${me}/chats`;
    const half: Record<string, Partial<Case>> = { ...CASES, [halfKey]: { member: CASES[halfKey]?.member } };
    expect(uncovered(real, half)).toEqual([`no tenant half: ${halfKey}`]);
    const memberless: Record<string, Partial<Case>> = {
      ...CASES,
      [halfKey]: { tenant: CASES[halfKey]?.tenant },
    };
    expect(uncovered(real, memberless)).toEqual([`no member half: ${halfKey}`]);
    expect(uncovered(real, { ...CASES, [extra]: CASES[halfKey] as Case })).toEqual([`no route: ${extra}`]);
    expect(PERSONAL_SCOPE.test("GET /api/v1/messaging/personalized")).toBe(false);
    expect(PERSONAL_SCOPE.test("GET /api/v1/me/whatsappish")).toBe(false);
    expect(PERSONAL_SCOPE.test("POST /api/v1/cards/:messageId/whatsapp/extra")).toBe(false);
  });

  it("every whatsapp route under /api/v1 is a personal route, and every personal route is a user route", () => {
    const routes = f.get().stack.built.authz.routes;
    const all = [...routes.keys()].filter((k) => !k.startsWith("HEAD "));
    const whatsapp = all.filter((k) => k.split(" ")[1]?.startsWith("/api/v1/") && /whatsapp/iu.test(k));
    expect(whatsapp.filter((k) => !PERSONAL_SCOPE.test(k))).toEqual([]);
    for (const key of registered()) expect(routes.get(key), key).toBe("user");
  });

  it("the owner and the mid-pairing members still read their own state (positive controls)", async () => {
    const mine = await owner.client.request("GET", `${me}/chats`);
    expect(mine.status).toBe(200);
    expect((mine.body as { chats: { id: string; name: string }[] }).chats).toEqual([
      expect.objectContaining({ id: a.chatId, name: CHAT_NAME }),
    ]);
    const send = await owner.client.request("GET", `${me}/sends/${a.approvalId}`);
    expect(send.status, JSON.stringify(send.body)).toBe(200);
    expect(send.body).toMatchObject({ approvalId: a.approvalId, draftId: a.draftId });
    expect((await view(owner.client))?.id).toBe(a.linkId);
    expect((await view(qrPerson.client))?.status).toBe("pairing");
    expect((await view(codePerson.client))?.status).toBe("pairing");
  });

  it("every registered personal route has a cross-member and a cross-tenant case; none reaches member A", async () => {
    expect(uncovered(registered(), CASES)).toEqual([]);
    const before = await snapshotOfA();
    for (const [key, c] of Object.entries(CASES)) {
      await c.member(key);
      await c.tenant(key);
    }
    expect(await snapshotOfA()).toEqual(before);
    // The intruders consumed nothing: the mid-pairing members still read their own QR frame and code.
    const qr = await qrPerson.client.request("POST", `${me}/qr`, qrRead(pairing.qr));
    expect(qr.status).toBe(200);
    expect(JSON.stringify(qr.body)).toContain(QR_VALUE);
    const code = await codePerson.client.request("POST", `${me}/code`, {
      expectedRevision: pairing.code.revision,
      challengeId: pairing.code.challenge.challengeId,
      epoch: pairing.code.challenge.epoch,
    });
    expect(code.status).toBe(200);
    expect((code.body as { code: string }).code).toBe(CODE_VALUE);
    // The owner's link answers the owner as before, and only the owner declines the card (it was still an offer).
    expect((await view(owner.client))?.revision).toBe(a.revision);
    const declined = await owner.client.request("POST", `/api/v1/cards/${a.cardMessageId}/whatsapp`, {
      action: "decline",
    });
    expect(declined.status, JSON.stringify(declined.body)).toBe(200);
    expect(declined.body).toEqual({ state: "declined" });
  });
});
