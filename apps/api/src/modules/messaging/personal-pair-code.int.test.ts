import { randomUUID } from "node:crypto";
import type { MessagingFrame } from "@ocw/contracts";
import pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { TestClient } from "../../testing";
import { addMember } from "../../testing-hr";
import { opaque } from "./credentials";
import { PAIR_CODE_LIMITS, PAIR_QR_LIMITS, pairLimitKeys, pairTargetKey } from "./personal-pair-limits";
import { PairingFrames } from "./qr";
import { messagingTest, seedBot } from "./testing";
import { eventually } from "./testing-telegram";
import { personalWorker } from "./testing-whatsapp";

// Phase 34 (D-01, D-02, PWA-01, PWA-02): a member links their own WhatsApp by QR or by pairing code. The number they
// type crosses the API once, in memory, to the worker's `start` frame: no table, audit row, job, log line, response or
// URL keeps it. Frames and codes reach only the session that started the pairing. Disconnect leaves nothing personal.
const worker = personalWorker();
const lines: string[] = [];
const get = messagingTest({
  messagingWorker: worker.connect,
  env: { LOG_LEVEL: "debug" },
  logStream: { write: (line) => void lines.push(line) },
});
const me = "/api/v1/me/whatsapp";
const responses: unknown[] = [];

type Person = { client: TestClient; userId: string; email: string };
let people = 0;
async function person(): Promise<Person> {
  const s = get();
  const name = `Pairing Person ${++people} ${randomUUID().slice(0, 6)}`;
  const m = await addMember(s.stack, s.admin.client, name);
  const email = `${name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ".")
    .replace(/^\.|\.$/g, "")}@example.test`;
  return { ...m, email };
}
/** The same member signed in a second time: another session. */
async function secondSession(p: Person) {
  const s = get();
  const c = new TestClient(s.stack.baseUrl, s.stack.env.OCW_PUBLIC_WEB_URL);
  const r = await c.request("POST", "/api/auth/sign-in/email", {
    email: p.email,
    password: "yet-another-long-password",
  });
  if (r.status !== 200) throw new Error(`second session refused (${r.status})`);
  return c;
}
async function call(c: TestClient, method: string, path: string, body?: unknown) {
  const r = await c.request(method, path, body);
  responses.push(r.body);
  return r;
}
type View = { id: string; revision: number; status: string; attention: string | null; masked: string | null };
async function view(c: TestClient) {
  return ((await call(c, "GET", me)).body as { link: View | null }).link;
}
async function linkFor(p: Person) {
  const r = await call(p.client, "POST", `${me}/link`, { scope: "chosen", riskAcknowledged: true });
  if (r.status !== 200) throw new Error(`link refused (${r.status})`);
  return (r.body as { link: View }).link;
}
async function peerOf(linkId: string) {
  await eventually(async () => {
    try {
      worker.peer(linkId);
      return true;
    } catch {
      return false;
    }
  });
  const peer = worker.peer(linkId);
  await peer.started;
  return peer;
}
const keys = (revision = 1): MessagingFrame => ({
  kind: "write",
  batch: { operation: randomUUID(), revision, changes: [{ kind: "creds", id: "creds", value: "{}" }] },
});
/** Completes the pairing from the worker's side: the keys, the identity and the drained barrier. */
async function complete(linkId: string, identity: string) {
  const peer = worker.peer(linkId);
  expect(await peer.emit(keys())).toMatchObject({ kind: "committed" });
  expect(await peer.emit({ kind: "identity", identity })).toEqual({ kind: "ack" });
  expect(await peer.emit({ kind: "drained" })).toEqual({ kind: "ack" });
}

// A fictional number; the scan looks for it and for every 7-digit run inside it.
const typed = "+34 655 918 274";
const digits = "34655918274";
const runs = Array.from({ length: digits.length - 6 }, (_, i) => digits.slice(i, i + 7));
const anyRun = new RegExp(runs.join("|"));

beforeAll(async () => {
  const s = get();
  await s.su.query(
    `insert into app.messaging_org_settings(organization_id, personal_whatsapp) values ($1, true)
     on conflict (organization_id) do update set personal_whatsapp = true`,
    [s.org],
  );
});

describe("pairing by code", () => {
  it("hands the number to the worker once and the code only to the starting session", async () => {
    const s = get();
    const p = await person();
    const link = await linkFor(p);
    const invalid = await call(p.client, "POST", `${me}/pair-code`, {
      expectedRevision: link.revision,
      phone: "+34 655 918 27x",
    });
    expect(invalid.status).toBe(400);
    expect(JSON.stringify(invalid.body)).not.toMatch(/655|918|27x/);
    const before = Date.now();
    const pair = await call(p.client, "POST", `${me}/pair-code`, {
      expectedRevision: link.revision,
      phone: typed,
    });
    expect(pair.status).toBe(200);
    const challenge = pair.body as { challengeId: string; epoch: number; expiresAt: string; method: string };
    expect(challenge.method).toBe("code");
    const window = Date.parse(challenge.expiresAt) - before;
    expect(window).toBeGreaterThan(160_000);
    expect(window).toBeLessThanOrEqual(171_000);

    const peer = await peerOf(link.id);
    expect(await peer.started).toMatchObject({
      kind: "start",
      pairing: true,
      mode: "personal",
      phone: digits,
    });
    expect(worker.starts.filter((f) => f.kind === "start" && f.phone !== undefined)).toHaveLength(1);
    expect(await peer.emit({ kind: "code", value: "ABCD2EFG" })).toEqual({ kind: "ack" });

    const read = {
      expectedRevision: link.revision,
      challengeId: challenge.challengeId,
      epoch: challenge.epoch,
    };
    const code = await call(p.client, "POST", `${me}/code`, read);
    expect(code.status).toBe(200);
    expect(code.body).toEqual({ code: "ABCD2EFG", expiresAt: challenge.expiresAt });
    expect(code.headers.get("cache-control")).toBe("private, no-store");
    const other = await secondSession(p);
    expect((await call(other, "POST", `${me}/code`, read)).body).toBeNull();
    const stranger = await person();
    expect((await call(stranger.client, "POST", `${me}/code`, read)).status).toBe(404);
    expect((await call(s.admin.client, "POST", `${me}/code`, read)).status).toBe(404);

    await complete(link.id, digits);
    await eventually(async () => (await view(p.client))?.status === "connected");
    expect(await view(p.client)).toMatchObject({ status: "connected", masked: "•••• 274", attention: null });
    // A later read of the code shows nothing: the pairing is over.
    expect((await call(p.client, "POST", `${me}/code`, read)).body).toBeNull();
  });

  it("never gives the number to a second ready, and forgets it when the pairing ends", async () => {
    const s = get();
    const p = await person();
    const link = await linkFor(p);
    await call(p.client, "POST", `${me}/pair-code`, {
      expectedRevision: link.revision,
      phone: "+34 655 918 275",
    });
    const peer = await peerOf(link.id);
    expect(await peer.started).toMatchObject({ phone: "34655918275" });
    // A worker that says `ready` again is refused and its session ends: no second start, no number.
    await expect(peer.emit({ kind: "ready", available: true })).rejects.toBeTruthy();
    await eventually(async () => (await view(p.client))?.status === "attention");
    expect(worker.starts.filter((f) => f.kind === "start" && f.phone === "34655918275")).toHaveLength(1);
    // The in-memory pairing hands a number out exactly once.
    const frames = new PairingFrames();
    const l = (await s.su.query("select * from app.messaging_links where id = $1", [link.id])).rows[0];
    const fake = {
      ...camel(l),
      writer: randomUUID(),
      leaseUntil: new Date(Date.now() + 60_000).toISOString(),
    } as never;
    frames.begin(
      fake,
      { userId: p.userId, sessionId: randomUUID() },
      { method: "code", phone: "34655918276" },
    );
    expect(frames.takePhone(link.id)).toBe("34655918276");
    expect(frames.takePhone(link.id)).toBeUndefined();
    frames.begin(
      fake,
      { userId: p.userId, sessionId: randomUUID() },
      { method: "code", phone: "34655918276" },
    );
    frames.cancel(link.id);
    expect(frames.takePhone(link.id)).toBeUndefined();
    frames.close();
  });

  it("puts the link in attention when the number is already an organization inbox or WhatsApp has no device slot", async () => {
    const s = get();
    // An organization inbox already holds this number (the claim spans tenants; the member is never told where).
    const claimedNumber = "34655000111";
    await s.su.query(
      `insert into app.messaging_links(organization_id,created_by,provider,mode,label,status,claimed,fingerprint)
       values ($1,$2,'whatsapp','shared','Inbox','disconnected',true,$3)`,
      [s.org, s.admin.userId, opaque(s.core, "identity", "whatsapp", claimedNumber)],
    );
    const p = await person();
    const link = await linkFor(p);
    await call(p.client, "POST", `${me}/pair`, { expectedRevision: link.revision });
    const peer = await peerOf(link.id);
    expect(await peer.started).toMatchObject({ kind: "start", pairing: true, mode: "personal" });
    expect(
      (await peer.started).kind === "start" && ((await peer.started) as { phone?: string }).phone,
    ).toBeFalsy();
    expect(await peer.emit(keys())).toMatchObject({ kind: "committed" });
    await expect(peer.emit({ kind: "identity", identity: claimedNumber })).rejects.toBeTruthy();
    await eventually(async () => (await view(p.client))?.status === "attention");
    const after = await view(p.client);
    expect(after).toMatchObject({ attention: "already_linked", masked: null });
    const row = (
      await s.su.query("select fingerprint, claimed, key_revision from app.messaging_links where id = $1", [
        link.id,
      ])
    ).rows[0];
    expect(row).toEqual({ fingerprint: null, claimed: false, key_revision: 0 });

    // Another member, WhatsApp refuses the companion before it is verified.
    const q = await person();
    const second = await linkFor(q);
    await call(q.client, "POST", `${me}/pair-code`, {
      expectedRevision: second.revision,
      phone: "+34 655 918 277",
    });
    const peer2 = await peerOf(second.id);
    await peer2.emit({ kind: "close", reason: "logout" });
    peer2.close();
    await eventually(async () => (await view(q.client))?.status === "attention");
    expect(await view(q.client)).toMatchObject({ attention: "no_device_slot" });
    expect(
      (await s.su.query("select count(*)::int as n from app.notices where user_id = $1", [q.userId])).rows[0]
        .n,
    ).toBe(0);
  });
});

describe("pairing by QR", () => {
  it("shows the QR only to the starting session and never writes it anywhere", async () => {
    const s = get();
    const p = await person();
    const link = await linkFor(p);
    const pair = await call(p.client, "POST", `${me}/pair`, { expectedRevision: link.revision });
    expect(pair.status).toBe(200);
    const challenge = pair.body as { challengeId: string; epoch: number; method: string };
    expect(challenge.method).toBe("qr");
    const peer = await peerOf(link.id);
    const qr = `2@QRSECRET${randomUUID().replaceAll("-", "")}`;
    expect(await peer.emit({ kind: "qr", value: qr })).toEqual({ kind: "ack" });
    const read = {
      expectedRevision: link.revision,
      challengeId: challenge.challengeId,
      epoch: challenge.epoch,
      after: 0,
    };
    const other = await secondSession(p);
    expect((await other.request("POST", `${me}/qr`, read)).body).toBeNull();
    const stranger = await person();
    expect((await stranger.client.request("POST", `${me}/qr`, read)).status).toBe(404);
    const frame = await p.client.request("POST", `${me}/qr`, read);
    expect(frame.body).toMatchObject({ value: qr, frame: 1 });
    // Cancel ends the pairing; the worker stops.
    const cancelled = await call(p.client, "POST", `${me}/pair/cancel`, read);
    expect(cancelled.status).toBe(200);
    expect((cancelled.body as { link: View }).link).toMatchObject({ status: "disconnected" });
    await eventually(async () => peer.received.some((f) => f.kind === "stop"));

    const marker = qr.slice(10);
    const columns = await textColumns();
    for (const { table, column } of columns) {
      const hit = await s.su.query(`select 1 from app.${q(table)} where ${q(column)}::text like $1 limit 1`, [
        `%${marker}%`,
      ]);
      expect(hit.rowCount, `${table}.${column}`).toBe(0);
    }
    expect(lines.join("\n")).not.toContain(marker);
  });
});

describe("disconnect and access", () => {
  it("logs the device out, clears the credentials and purges every personal row of the member", async () => {
    const s = get();
    const p = await person();
    const link = await linkFor(p);
    await call(p.client, "POST", `${me}/pair-code`, {
      expectedRevision: link.revision,
      phone: "+34 655 918 278",
    });
    await peerOf(link.id);
    await complete(link.id, "34655918278");
    await eventually(async () => (await view(p.client))?.status === "connected");
    const peer = worker.peer(link.id);
    const chat = "34600000009@s.whatsapp.net";
    await peer.emit({
      kind: "chats",
      items: [{ jid: chat, group: false, name: "Nacho", lastAt: Date.now() - 1000 }],
    });
    await s.su.query(
      "update app.messaging_personal_chats set allowed = true, allowed_at = now() where link_id = $1 and handle = $2",
      [link.id, opaque(s.core, "personal-chat", link.id, chat)],
    );
    await peer.emit({
      kind: "personal",
      items: [
        {
          op: "add",
          id: "3EB0AAAAAAAAAAAAAAA1",
          chat,
          fromMe: false,
          kind: "text",
          text: "Can you add the export feature?",
          at: Date.now() - 500,
          source: "live",
        },
      ],
    });
    const agent = await seedBot(s, p.userId);
    const chatId = (
      await s.su.query("select id from app.messaging_personal_chats where link_id = $1", [link.id])
    ).rows[0].id as string;
    const automation = (
      await s.su.query(
        `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, schedule_cron,
          time_zone, target_kind, source_kind, next_run_at)
         values ($1, 'Follow-up', $2, $3, $3, 'schedule', '*/5 * * * *', 'UTC', 'dm', 'personal_whatsapp', now()) returning id`,
        [s.org, agent, p.userId],
      )
    ).rows[0].id as string;
    await s.su.query(
      "insert into app.messaging_personal_cursors(organization_id,automation_id,chat_id,owner_user_id,last_seq) values ($1,$2,$3,$4,1)",
      [s.org, automation, chatId, p.userId],
    );
    await s.su.query(
      "insert into app.messaging_personal_drafts(organization_id,link_id,chat_id,owner_user_id,agent_id,event_id,body,digest) values ($1,$2,$3,$4,$5,$6,'Reply',$7)",
      [s.org, link.id, chatId, p.userId, agent, randomUUID(), "c".repeat(64)],
    );
    const counts = async () =>
      (
        await s.su.query(
          `select (select count(*)::int from app.messaging_personal_chats where owner_user_id = $1) as chats,
                  (select count(*)::int from app.messaging_personal_messages where owner_user_id = $1) as messages,
                  (select count(*)::int from app.messaging_personal_cursors where owner_user_id = $1) as cursors,
                  (select count(*)::int from app.messaging_personal_drafts where owner_user_id = $1) as drafts,
                  (select count(*)::int from app.messaging_credentials where link_id = $2) as credentials`,
          [p.userId, link.id],
        )
      ).rows[0];
    expect(await counts()).toEqual({ chats: 1, messages: 1, cursors: 1, drafts: 1, credentials: 1 });

    // WR-04: sending after approval was on and the windows were changed before the disconnect.
    await s.su.query(
      "update app.messaging_personal set allow_send = true, history_days = 20, retention_days = 30 where link_id = $1",
      [link.id],
    );
    const current = await view(p.client);
    const stranger = await person();
    expect(
      (await call(stranger.client, "POST", `${me}/disconnect`, { expectedRevision: current?.revision }))
        .status,
    ).toBe(404);
    expect((await call(s.admin.client, "POST", `${me}/disconnect`, { expectedRevision: 1 })).status).toBe(
      404,
    );
    const done = await call(p.client, "POST", `${me}/disconnect`, { expectedRevision: current?.revision });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      remote: "revoked",
      status: { link: { status: "disconnected", masked: null } },
    });
    expect(peer.received).toContainEqual({ kind: "stop", revoke: true });
    expect(await counts()).toEqual({ chats: 0, messages: 0, cursors: 0, drafts: 0, credentials: 0 });
    const row = (
      await s.su.query("select fingerprint, claimed, writer, status from app.messaging_links where id = $1", [
        link.id,
      ])
    ).rows[0];
    expect(row).toEqual({ fingerprint: null, claimed: false, writer: null, status: "disconnected" });
    const audit = await s.su.query(
      "select user_id, metadata from app.audit_events where action = 'messaging.personal_disconnected' and resource_id = $1",
      [link.id],
    );
    expect(audit.rows).toEqual([{ user_id: p.userId, metadata: expect.anything() }]);
    // The same row links again later, and without a running worker the phone cannot confirm. Sending starts off
    // again and the windows are the ones asked for now (WR-04).
    const relinked = await call(p.client, "POST", `${me}/link`, {
      scope: "chosen",
      riskAcknowledged: true,
      historyDays: 3,
      retentionDays: 5,
    });
    expect(relinked.status).toBe(200);
    const again = (relinked.body as { link: View }).link;
    expect(again.id).toBe(link.id);
    expect(again).toMatchObject({ allowSend: false, historyDays: 3, retentionDays: 5 });
    expect(
      (await s.su.query("select retention_days from app.messaging_links where id = $1", [link.id])).rows[0],
    ).toEqual({ retention_days: 5 });
    const offline = await call(p.client, "POST", `${me}/disconnect`, { expectedRevision: again.revision });
    expect(offline.body).toMatchObject({ remote: "unconfirmed" });
  });

  it("links again from attention without a disconnect, and keeps the member's chats (CR-01)", async () => {
    const s = get();
    const p = await person();
    const link = await linkFor(p);
    await call(p.client, "POST", `${me}/pair`, { expectedRevision: link.revision });
    await peerOf(link.id);
    await complete(link.id, "34655918277");
    await eventually(async () => (await view(p.client))?.status === "connected");
    const peer = worker.peer(link.id);
    await peer.emit({
      kind: "chats",
      items: [{ jid: "34600000011@s.whatsapp.net", group: false, name: "Nacho", lastAt: null }],
    });
    // The worker is lost (no logout): the link needs attention but keeps its credentials.
    peer.close();
    await eventually(async () => (await view(p.client))?.status === "attention");
    const lost = await view(p.client);
    expect(lost).toMatchObject({ attention: "lost" });
    // A link-again the member cancels goes back to attention with the chats kept.
    const first = await call(p.client, "POST", `${me}/pair`, { expectedRevision: lost?.revision });
    expect(first.status).toBe(200);
    const challenge = first.body as { challengeId: string; epoch: number };
    const cancelled = await call(p.client, "POST", `${me}/pair/cancel`, {
      expectedRevision: lost?.revision,
      challengeId: challenge.challengeId,
      epoch: challenge.epoch,
      after: 0,
    });
    expect(cancelled.status).toBe(200);
    expect((cancelled.body as { link: View }).link).toMatchObject({ status: "attention", attention: "lost" });
    const retry = await view(p.client);
    const again = await call(p.client, "POST", `${me}/pair`, { expectedRevision: retry?.revision });
    expect(again.status).toBe(200);
    const next = await peerOf(link.id);
    expect(next).not.toBe(peer);
    await complete(link.id, "34655918277");
    await eventually(async () => (await view(p.client))?.status === "connected");
    expect(await view(p.client)).toMatchObject({ attention: null, masked: "•••• 277" });
    expect(
      (
        await s.su.query("select count(*)::int as n from app.messaging_personal_chats where link_id = $1", [
          link.id,
        ])
      ).rows[0].n,
    ).toBe(1);
  });

  it("notifies only the owner when WhatsApp logs a linked device out", async () => {
    const s = get();
    const p = await person();
    const link = await linkFor(p);
    await call(p.client, "POST", `${me}/pair`, { expectedRevision: link.revision });
    await peerOf(link.id);
    await complete(link.id, "34655918279");
    await eventually(async () => (await view(p.client))?.status === "connected");
    const notices = async (userId?: string) =>
      (
        await s.su.query(
          `select count(*)::int as n from app.notices where organization_id = $1 and ($2::uuid is null or user_id = $2)`,
          [s.org, userId ?? null],
        )
      ).rows[0].n as number;
    const everyone = await notices();
    const peer = worker.peer(link.id);
    await peer.emit({ kind: "close", reason: "logout" });
    peer.close();
    await eventually(async () => (await view(p.client))?.status === "attention");
    expect(await view(p.client)).toMatchObject({ attention: "logout" });
    expect(await notices(p.userId)).toBe(1);
    expect(await notices()).toBe(everyone + 1);
  });

  it("stops a running personal worker when the switch goes off and refuses a new pairing, deleting nothing", async () => {
    const s = get();
    const p = await person();
    const link = await linkFor(p);
    await call(p.client, "POST", `${me}/pair`, { expectedRevision: link.revision });
    await peerOf(link.id);
    await complete(link.id, "34655918280");
    await eventually(async () => (await view(p.client))?.status === "connected");
    const peer = worker.peer(link.id);
    await peer.emit({
      kind: "chats",
      items: [{ jid: "34600000010@s.whatsapp.net", group: false, name: "Ana", lastAt: null }],
    });
    const revision = (await s.admin.client.request("GET", "/api/v1/messaging/personal-settings")).body
      ?.revision as number;
    const off = await s.admin.client.request("PUT", "/api/v1/messaging/personal-settings", {
      expectedRevision: revision,
      enabled: false,
    });
    expect(off.status).toBe(200);
    await eventually(async () => peer.received.some((f) => f.kind === "stop" && !f.revoke));
    await eventually(async () => (await view(p.client))?.status === "paused");
    expect(
      (
        await s.su.query("select count(*)::int as n from app.messaging_personal_chats where link_id = $1", [
          link.id,
        ])
      ).rows[0].n,
    ).toBe(1);
    const refused = await call(p.client, "POST", `${me}/pair`, {
      expectedRevision: (await view(p.client))?.revision,
    });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: { code: "not_enabled" } });
    await s.admin.client.request("PUT", "/api/v1/messaging/personal-settings", {
      expectedRevision: revision + 1,
      enabled: true,
    });
    // CR-02: the switch back on resumes the paused link (no worker needed until the next sync window).
    await eventually(async () => (await view(p.client))?.status === "connected");
  });
});

describe("QR pairing limits (WR-03)", () => {
  it("limits one member's QR pairings per 10 minutes, counted whatever the answer", async () => {
    const p = await person();
    await linkFor(p);
    const other = await person();
    for (let i = 0; i < PAIR_QR_LIMITS.perUser; i++)
      expect((await call(p.client, "POST", `${me}/pair`, { expectedRevision: 999 })).status).toBe(409);
    expect((await call(p.client, "POST", `${me}/pair`, { expectedRevision: 999 })).status).toBe(429);
    // Another member is not affected.
    expect((await call(other.client, "POST", `${me}/pair`, { expectedRevision: 999 })).status).toBe(404);
  });
});

describe("pairing-code limits (a number gets WhatsApp's pairing notification)", () => {
  const phone = (n: number) => `+34 655 918 ${280 + n}`;
  type Challenge = { challengeId: string; epoch: number };
  async function cancel(p: Person, linkId: string, challenge: Challenge) {
    await peerOf(linkId);
    const revision = (await view(p.client))?.revision;
    const r = await call(p.client, "POST", `${me}/pair/cancel`, {
      expectedRevision: revision,
      challengeId: challenge.challengeId,
      epoch: challenge.epoch,
    });
    expect(r.status).toBe(200);
  }
  const code = async (p: Person, n: number) =>
    call(p.client, "POST", `${me}/pair-code`, {
      expectedRevision: (await view(p.client))?.revision,
      phone: phone(n),
    });
  const coolDown = (p: Person) => get().core.bus.pub.del(pairLimitKeys(get().org, p.userId).cooldown);

  it("limits one member to a few requests per 10 minutes, without touching another member", async () => {
    const p = await person();
    await linkFor(p);
    expect((await code(p, 1)).status).toBe(200);
    // The route limit counts every request, refused or not (here: a pairing is already running).
    for (let i = 1; i < PAIR_CODE_LIMITS.perUser; i++) expect((await code(p, 1)).status).toBe(409);
    await coolDown(p);
    const over = await code(p, 1);
    expect(over.status).toBe(429);
    expect(over.body).not.toMatchObject({ error: { code: "pair_cooldown" } });
    const other = await person();
    await linkFor(other);
    expect((await code(other, 2)).status).toBe(200);
  });

  it("keeps the cooldown across a cancel, so cancel-and-retry cannot reset it", async () => {
    const p = await person();
    const link = await linkFor(p);
    const first = await code(p, 3);
    expect(first.status).toBe(200);
    await cancel(p, link.id, first.body as Challenge);
    const retry = await code(p, 3);
    expect(retry.status).toBe(429);
    expect(retry.body).toMatchObject({ error: { code: "pair_cooldown" } });
    const ttl = await get().core.bus.pub.ttl(pairLimitKeys(get().org, p.userId).cooldown);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(PAIR_CODE_LIMITS.cooldownSeconds);
    await coolDown(p);
    expect((await code(p, 3)).status).toBe(200);
  });

  it("caps the distinct numbers one member can try in a day, counted by a keyed digest", async () => {
    const s = get();
    const p = await person();
    const link = await linkFor(p);
    for (let n = 4; n < 4 + PAIR_CODE_LIMITS.numbersPerDay; n++) {
      const r = await code(p, n);
      expect(r.status).toBe(200);
      await cancel(p, link.id, r.body as Challenge);
      await coolDown(p);
    }
    const fourth = await code(p, 9);
    expect(fourth.status).toBe(429);
    expect(fourth.body).toMatchObject({ error: { code: "pair_numbers_limit" } });
    // A number already tried today is not a new one.
    expect((await code(p, 4)).status).toBe(200);
    const keys = pairLimitKeys(s.org, p.userId);
    const stored = await s.core.bus.pub.sMembers(keys.numbers);
    expect(stored).toHaveLength(PAIR_CODE_LIMITS.numbersPerDay);
    for (const value of stored) expect(value).toMatch(/^[0-9a-f]{64}$/);
    const ttl = await s.core.bus.pub.ttl(keys.numbers);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(86_400);
  });

  it("limits the whole organization", async () => {
    const s = get();
    const key = pairLimitKeys(s.org, randomUUID()).org;
    const before = await s.core.bus.pub.get(key);
    await s.core.bus.pub.set(key, String(PAIR_CODE_LIMITS.perOrg), {
      expiration: { type: "EX", value: 600 },
    });
    try {
      const p = await person();
      await linkFor(p);
      const r = await code(p, 1);
      expect(r.status).toBe(429);
      expect(r.body).toMatchObject({ error: { code: "pair_org_limit" } });
      expect((await view(p.client))?.status).toBe("setup");
    } finally {
      if (before === null) await s.core.bus.pub.del(key);
      else await s.core.bus.pub.set(key, before, { expiration: { type: "EX", value: 600 } });
    }
  });
});

describe("pairing-code limits that protect the number's owner", () => {
  const target = "+34 655 918 300";
  const code = async (p: Person, phone: string) =>
    call(p.client, "POST", `${me}/pair-code`, { expectedRevision: (await view(p.client))?.revision, phone });

  it("caps the requests for one number across members, recording nothing for a refused one", async () => {
    const s = get();
    for (let i = 0; i < PAIR_CODE_LIMITS.perTargetDay; i++) {
      const p = await person();
      await linkFor(p);
      expect((await code(p, target)).status).toBe(200);
    }
    const late = await person();
    await linkFor(late);
    const r = await code(late, target);
    expect(r.status).toBe(429);
    expect(r.body).toMatchObject({ error: { code: "pair_target_limit" } });
    expect((await view(late.client))?.status).toBe("setup");
    const keys = pairLimitKeys(s.org, late.userId);
    expect(await s.core.bus.pub.exists([keys.cooldown, keys.numbers, keys.daily])).toBe(0);
    // The target counter is keyed by a digest that no member is bound to; it holds a count, never the number.
    const key = pairTargetKey(s.core, "34655918300");
    expect(key).toMatch(/^ocw:wa-pair:target:[0-9a-f]{64}$/);
    expect(await s.core.bus.pub.get(key)).toBe(String(PAIR_CODE_LIMITS.perTargetDay));
    const ttl = await s.core.bus.pub.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(86_400);
  });

  it("caps each member's accepted requests in a day, a number already tried included", async () => {
    const s = get();
    const p = await person();
    const link = await linkFor(p);
    const first = await code(p, "+34 655 918 301");
    expect(first.status).toBe(200);
    await peerOf(link.id);
    const challenge = first.body as { challengeId: string; epoch: number };
    const cancelled = await call(p.client, "POST", `${me}/pair/cancel`, {
      expectedRevision: (await view(p.client))?.revision,
      challengeId: challenge.challengeId,
      epoch: challenge.epoch,
    });
    expect(cancelled.status).toBe(200);
    const keys = pairLimitKeys(s.org, p.userId);
    expect(await s.core.bus.pub.get(keys.daily)).toBe("1");
    await s.core.bus.pub.del(keys.cooldown);
    await s.core.bus.pub.set(keys.daily, String(PAIR_CODE_LIMITS.perMemberDay), {
      expiration: { type: "EX", value: 86_400 },
    });
    const again = await code(p, "+34 655 918 301");
    expect(again.status).toBe(429);
    expect(again.body).toMatchObject({ error: { code: "pair_daily_limit" } });
    expect(await s.core.bus.pub.exists(keys.cooldown)).toBe(0);
    expect(await s.core.bus.pub.get(pairTargetKey(s.core, "34655918301"))).toBe("1");
  });

  it("answers 503 at once when Redis is not ready", async () => {
    const s = get();
    const p = await person();
    await linkFor(p);
    const pub = s.core.bus.pub;
    Object.defineProperty(pub, "isReady", { configurable: true, get: () => false });
    let r: Awaited<ReturnType<typeof code>>;
    try {
      r = await code(p, "+34 655 918 302");
    } finally {
      delete (pub as { isReady?: boolean }).isReady;
    }
    expect(r.status).toBe(503);
    expect(r.body).toMatchObject({ error: { code: "pairing_unavailable" } });
    expect((await view(p.client))?.status).toBe("setup");
  });

  it("answers 503 promptly when Redis hangs, without holding the link's row lock meanwhile", async () => {
    const s = get();
    const p = await person();
    const link = await linkFor(p);
    // The test swaps the client's eval for one that never answers (and probes the row lock meanwhile).
    const pub = s.core.bus.pub as unknown as { eval: unknown };
    const original = pub.eval;
    let lockFree: boolean | undefined;
    pub.eval = async () => {
      const probe = new pg.Client({ connectionString: s.stack.db.superuserUrl });
      try {
        await probe.connect();
        await probe.query("begin");
        await probe.query("select 1 from app.messaging_links where id = $1 for update nowait", [link.id]);
        lockFree = true;
      } catch {
        lockFree = false;
      } finally {
        await probe.end().catch(() => undefined);
      }
      return new Promise(() => undefined);
    };
    const started = Date.now();
    let r: Awaited<ReturnType<typeof code>>;
    try {
      r = await code(p, "+34 655 918 303");
    } finally {
      pub.eval = original;
    }
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(r.status).toBe(503);
    expect(r.body).toMatchObject({ error: { code: "pairing_unavailable" } });
    expect(lockFree).toBe(true);
    expect((await view(p.client))?.status).toBe("setup");
  });
});

describe("the pairing number is kept nowhere", () => {
  it("appears in no app column, audit row, job payload, log line or response", async () => {
    const s = get();
    const columns = await textColumns();
    expect(columns.length).toBeGreaterThan(100);
    const pattern = runs.join("|");
    for (const { table, column } of columns) {
      const hit = await s.su.query(`select 1 from app.${q(table)} where ${q(column)}::text ~ $1 limit 1`, [
        pattern,
      ]);
      expect(hit.rowCount, `${table}.${column}`).toBe(0);
    }
    const audit = await s.su.query(
      "select count(*)::int as n from app.audit_events where metadata::text ~ $1",
      [pattern],
    );
    expect(audit.rows[0].n).toBe(0);
    const jobs = await s.su.query(
      "select count(*)::int as n from pgboss.job where data::text ~ $1 or coalesce(output::text, '') ~ $1",
      [pattern],
    );
    expect(jobs.rows[0].n).toBe(0);
    expect(lines.length).toBeGreaterThan(10);
    expect(lines.filter((l) => anyRun.test(l))).toEqual([]);
    expect(responses.filter((r) => anyRun.test(JSON.stringify(r)))).toEqual([]);
    // Nor in Redis, the limits' store included: its keys and every string and set value.
    const redis = s.core.bus.pub;
    const found: string[] = [];
    let limitKeys = 0;
    for await (const batch of redis.scanIterator({ COUNT: 500 })) {
      for (const key of batch) {
        if (key.startsWith("ocw:wa-pair:")) limitKeys++;
        const type = await redis.type(key);
        const values =
          type === "string"
            ? [(await redis.get(key)) ?? ""]
            : type === "set"
              ? await redis.sMembers(key)
              : type === "hash"
                ? Object.values(await redis.hGetAll(key))
                : [];
        if ([key, ...values].some((v) => anyRun.test(v))) found.push(key);
      }
    }
    expect(limitKeys).toBeGreaterThan(0);
    expect(found).toEqual([]);
  });
});

const q = (name: string) => `"${name.replaceAll('"', '""')}"`;
async function textColumns() {
  const { rows } = await get().su.query<{ table: string; column: string }>(
    `select c.table_name as table, c.column_name as column
       from information_schema.columns c
       join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
      where c.table_schema = 'app' and t.table_type = 'BASE TABLE'
        and (c.data_type in ('text', 'character varying', 'character', 'json', 'jsonb')
             or (c.data_type = 'ARRAY' and c.udt_name in ('_text', '_varchar')))
      order by 1, 2`,
  );
  return rows;
}
function camel(row: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(row).map(([k, v]) => [
      k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
      v instanceof Date ? v.toISOString() : v,
    ]),
  );
}
