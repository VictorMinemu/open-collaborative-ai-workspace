import { randomUUID } from "node:crypto";
import { type AgentMentionEvent, BUILTIN_TOOLS, type PersonalText, WHATSAPP_SENTENCES } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BotChatStack, startBotChatStack } from "../../testing-bot-chat";
import { personalChatHandle } from "../messaging/personal-ingest";
import { PersonalBusy } from "../messaging/personal-window";
import { PairingFrames } from "../messaging/qr";
import type { MessagingFixture } from "../messaging/testing";
import { eventually } from "../messaging/testing-telegram";
import { personalWorker, seedPersonalLink } from "../messaging/testing-whatsapp";
import { createWhatsAppController, LEGACY_START_MS } from "../messaging/whatsapp";
import { createPermissionService } from "../organization";
import type { CellPrincipal } from "./auth";
import { FRESH_WAIT_MS, whatsappReadCall } from "./personal-whatsapp";

// The owner's own question on a link whose last sync is stale (report A): the read opens the link's one sync window
// and waits, bounded and outside any transaction, for the worker to deliver what WhatsApp queued, then reads. An
// unavailable action names the actions that work (report B) and still opens the window. Chats are neutral lids.
let s: BotChatStack;
let link: { organizationId: string; linkId: string; epoch: number; writer: string; revision: number };
const worker = personalWorker();
let controller: ReturnType<typeof createWhatsAppController>;
const identity = "9001";
const work = "90021@lid",
  other = "90022@lid";
let cell: CellPrincipal;

async function chatId(jid: string) {
  return (
    await s.su.query("select id from app.messaging_personal_chats where link_id = $1 and handle = $2", [
      link.linkId,
      personalChatHandle(s.core, link.linkId, jid),
    ])
  ).rows[0]?.id as string | undefined;
}
async function stale() {
  await s.su.query(
    "update app.messaging_personal set last_sync_at = now() - interval '10 minutes' where link_id = $1",
    [link.linkId],
  );
}
/** A stored turn of the owner's personal agent in their DM: their own message, or a follow-up item. */
async function storedTurn(originKind: "mention" | "automation_item", originRef: string | null = null) {
  const eventId = randomUUID();
  await s.su.query(
    `insert into app.agent_turns(event_id,organization_id,agent_id,user_id,conversation_id,conversation_kind,message_id,
       tools,tool_flags,origin_kind,origin_ref)
     values ($1,$2,$3,$4,$5,'dm',$6,$7,'{}'::jsonb,$8,$9)`,
    [
      eventId,
      s.orgA,
      s.botId,
      s.samId,
      s.personalDm,
      randomUUID(),
      [BUILTIN_TOOLS.whatsappRead, BUILTIN_TOOLS.whatsappDraft],
      originKind,
      originRef,
    ],
  );
  return { eventId, agent: { id: s.botId } } as AgentMentionEvent;
}
const deps = (
  ready = (ref: { organizationId: string; linkId: string }, ms: number) => controller.windows.ready(ref, ms),
) => ({
  core: s.core,
  perms: createPermissionService(s.core),
  ready,
});
const ask = (ready?: Parameters<typeof deps>[0], since?: string) =>
  storedTurn("mention").then((event) =>
    whatsappReadCall(
      deps(ready),
      cell,
      { eventId: event.eventId, agentId: s.botId, action: "new", ...(since ? { since } : {}) },
      3,
    ),
  );
const incoming = (chat: string, text: string, ago = 30_000): PersonalText => ({
  op: "add",
  id: `3EB0${randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`,
  chat,
  fromMe: false,
  kind: "text",
  text,
  at: Date.now() - ago,
  source: "offline",
});
/** The next worker the window starts: answers the handshake, delivers `items`, then says it drained. */
async function nextWorker(before: number, items: PersonalText[], drain = true) {
  await eventually(async () => worker.connects(link.linkId) > before, 10_000);
  const peer = worker.peer(link.linkId);
  await peer.started;
  expect((await peer.emit({ kind: "identity", identity })).kind).toBe("ack");
  if (items.length) expect((await peer.emit({ kind: "personal", items })).kind).toBe("ack");
  if (drain) expect((await peer.emit({ kind: "drained" })).kind).toBe("ack");
  return peer;
}

beforeAll(async () => {
  s = await startBotChatStack();
  controller = createWhatsAppController(
    { core: s.core, perms: createPermissionService(s.core) },
    new PairingFrames(),
    worker.connect,
    60_000,
    { idleMs: 600_000 },
  );
  link = await seedPersonalLink({ su: s.su, org: s.orgA } as unknown as MessagingFixture, s.samId);
  const { revision, ...lease } = link;
  await controller.start(lease, revision);
  const peer = worker.peer(link.linkId);
  await peer.started;
  for (const frame of [{ kind: "identity", identity }, { kind: "drained" }] as const)
    expect((await peer.emit(frame)).kind).toBe("ack");
  await peer.emit({
    kind: "chats",
    items: [
      { jid: work, group: false, name: "Work", nameSource: "contact", lastAt: null },
      { jid: other, group: false, name: "Other", nameSource: "contact", lastAt: null },
    ],
  });
  await eventually(async () => !!(await chatId(work)) && !!(await chatId(other)));
  await s.su.query(
    "update app.messaging_personal_chats set allowed = true, allowed_at = now() where id = $1",
    [await chatId(work)],
  );
  // The pairing window ends: no worker runs until a read (or the schedule) opens the next one.
  await controller.windows.close(link.linkId);
  await eventually(
    async () =>
      (await s.su.query("select writer from app.messaging_links where id = $1", [link.linkId])).rows[0]
        ?.writer === null,
  );
  cell = { organizationId: s.orgA, cellId: s.orgA, credentialId: "env", source: "env" };
}, 240_000);
afterAll(async () => {
  await controller?.close();
  await s?.stop();
});

describe("an owner's read on a stale link", () => {
  it("waits for the sync window, so the first question returns what WhatsApp queued (report A)", async () => {
    expect(FRESH_WAIT_MS).toBeLessThan(35_000);
    await stale();
    const before = worker.connects(link.linkId);
    const event = await storedTurn("mention");
    const asked = whatsappReadCall(
      deps(),
      cell,
      { eventId: event.eventId, agentId: s.botId, action: "new" },
      3,
    );
    await nextWorker(before, [
      incoming(work, "canary-fresh queued while offline"),
      incoming(other, "canary-not-chosen"),
    ]);
    const answer = await asked;
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.messages.map((m) => m.text)).toEqual(["canary-fresh queued while offline"]);
    expect(answer.status).toMatchObject({ syncing: false, link: "connected" });
    expect(Date.parse(answer.status?.currentAt ?? "")).toBeGreaterThan(Date.now() - 60_000);
    // The owner's `new` moves no follow-up cursor.
    expect(
      (
        await s.su.query("select 1 from app.messaging_personal_cursors where chat_id = $1", [
          await chatId(work),
        ])
      ).rowCount,
    ).toBe(0);
  });

  it("a second question in the same burst joins the open window: no second worker", async () => {
    const before = worker.connects(link.linkId);
    const event = await storedTurn("mention");
    const answer = await whatsappReadCall(
      deps(),
      cell,
      { eventId: event.eventId, agentId: s.botId, action: "chats", scope: "allowed" },
      3,
    );
    expect(answer.ok).toBe(true);
    expect(worker.connects(link.linkId)).toBe(before);
    await controller.windows.close(link.linkId);
  });

  it("says it is still syncing, and up to when, when the window does not catch up in time", async () => {
    await stale();
    const before = worker.connects(link.linkId);
    const event = await storedTurn("mention");
    const asked = whatsappReadCall(
      // A short wait stands in for FRESH_WAIT_MS.
      deps((ref) => controller.windows.ready(ref, 1_500)),
      cell,
      { eventId: event.eventId, agentId: s.botId, action: "new" },
      3,
    );
    // The worker connects but never drains in time.
    await nextWorker(before, [], false);
    const answer = await asked;
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.status).toMatchObject({ syncing: true, link: "connected" });
    expect(answer.status?.currentAt).not.toBeNull();
    expect(Date.parse(answer.status?.currentAt ?? "")).toBeLessThan(Date.now() - 5 * 60_000);
    await controller.windows.close(link.linkId);
  });

  it("a Stop ends the wait at once: the aborted read answers nothing and claims nothing", async () => {
    await stale();
    const event = await storedTurn("mention");
    const stopped = new AbortController();
    const started = Date.now();
    const asked = whatsappReadCall(
      // A wait that would never end by itself.
      deps(() => new Promise(() => {})),
      cell,
      { eventId: event.eventId, agentId: s.botId, action: "new" },
      3,
      stopped.signal,
    );
    setTimeout(() => stopped.abort(), 100);
    await expect(asked).rejects.toMatchObject({ statusCode: 404 });
    expect(Date.now() - started).toBeLessThan(FRESH_WAIT_MS / 2);
    const claims = await s.su.query(
      "select 1 from app.audit_events where action = 'bot.tool_call' and metadata->>'eventId' = $1",
      [event.eventId],
    );
    expect(claims.rowCount).toBe(0);
  });

  it("an older plugin gets the same messages without the view-3 fields", async () => {
    const event = await storedTurn("mention");
    const answer = await whatsappReadCall(
      deps(async () => {}),
      cell,
      {
        eventId: event.eventId,
        agentId: s.botId,
        action: "new",
        since: new Date(Date.now() - 3_600_000).toISOString(),
      },
      2,
    );
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.messages.some((m) => m.text === "canary-fresh queued while offline")).toBe(true);
    expect(answer.status).not.toHaveProperty("currentAt");
    expect(answer.status).not.toHaveProperty("link");
  });
});

describe("an action this turn does not offer (report B)", () => {
  it("answers action_unavailable with the actions that work, still opens the window, and audits the action word", async () => {
    await stale();
    const auto = (
      await s.su.query(
        `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, schedule_cron,
           time_zone, target_kind, source_kind, next_run_at)
         values ($1, 'Follow-up', $2, $3, $3, 'schedule', '*/10 * * * *', 'UTC', 'dm', 'personal_whatsapp', now()) returning id`,
        [s.orgA, s.botId, s.samId],
      )
    ).rows[0].id as string;
    // A follow-up item turn reads and searches, but never `new` or `chats`.
    const event = await storedTurn("automation_item", auto);
    const body = { eventId: event.eventId, agentId: s.botId, action: "new" as const };
    const answer = await whatsappReadCall(
      deps(async () => {}),
      cell,
      body,
      3,
    );
    expect(answer).toEqual({
      ok: false,
      code: "action_unavailable",
      sentence: `${WHATSAPP_SENTENCES.action_unavailable} Actions that work here: read, search.`,
    });
    expect(answer.ok === false && answer.sentence).not.toMatch(/owner's own chats/);
    // An older plugin gets the same sentence under a code it knows.
    const older = await whatsappReadCall(
      deps(async () => {}),
      cell,
      body,
      2,
    );
    expect(older).toMatchObject({
      ok: false,
      code: "not_owner_turn",
      sentence: answer.ok ? "" : answer.sentence,
    });
    const jobs = await s.su.query(
      "select 1 from pgboss.job where name = 'messaging.personal.sync' and data->>'linkId' = $1 and data->>'reason' = 'read'",
      [link.linkId],
    );
    expect(jobs.rowCount).toBeGreaterThan(0);
    const audit = await s.su.query(
      `select metadata from app.audit_events where action = 'bot.tool_call' and metadata->>'eventId' = $1
         and metadata->>'reason' = 'action_unavailable'`,
      [event.eventId],
    );
    expect(audit.rows.map((r) => (r.metadata as { action: string }).action)).toEqual(["new", "new"]);
  });

  it("in the owner's own chat, `new` is offered and not refused", async () => {
    const event = await storedTurn("mention");
    const answer = await whatsappReadCall(
      deps(async () => {}),
      cell,
      { eventId: event.eventId, agentId: s.botId, action: "new" },
      3,
    );
    expect(answer.ok).toBe(true);
  });
});

describe("messages that could not be decrypted (ADR-0201)", () => {
  /** The link's stored count of undecrypted messages its owner was not told yet. */
  const untold = async () =>
    (
      await s.su.query("select undecrypted_untold from app.messaging_personal where link_id = $1", [
        link.linkId,
      ])
    ).rows[0]?.undecrypted_untold as number;
  /** A sync window whose worker sends `traces`, then says it drained, and then closes before anyone asks. */
  async function windowWith(traces: Record<string, number>[], expected: number) {
    await stale();
    const before = worker.connects(link.linkId);
    expect(
      await controller.windows.sync(
        { organizationId: link.organizationId, linkId: link.linkId },
        "follow_up",
      ),
    ).toBe("opened");
    await eventually(async () => worker.connects(link.linkId) > before, 10_000);
    const peer = worker.peer(link.linkId);
    await peer.started;
    expect((await peer.emit({ kind: "identity", identity })).kind).toBe("ack");
    for (const counts of traces) expect((await peer.emit({ kind: "trace", counts })).kind).toBe("ack");
    expect((await peer.emit({ kind: "drained" })).kind).toBe("ack");
    // Stored at the drain, before anyone asks.
    await eventually(async () => (await untold()) === expected);
    await controller.windows.close(link.linkId);
    expect(await untold()).toBe(expected);
  }
  const noWait = async () => {
    throw new Error("A recent sync needs no wait");
  };

  it("7 arrived, 4 could not be decrypted, 0 stored: the next question says 4, from no chat, even after an API restart", async () => {
    const counts = { messages: 7, undecrypted: 4, undecrypted_direct: 3, undecrypted_group: 1 };
    await windowWith([counts], 4);
    // The API restarts between the window and the question: a new controller holds nothing of the old one.
    const restarted = createWhatsAppController(
      { core: s.core, perms: createPermissionService(s.core) },
      new PairingFrames(),
      worker.connect,
      60_000,
      { idleMs: 600_000 },
    );
    try {
      // Nothing was stored from this window: asking for what came since now shows no message at all.
      const since = new Date().toISOString();
      const first = await ask((ref, ms) => restarted.windows.ready(ref, ms).then(noWait), since);
      if (!first.ok) throw new Error(first.code);
      expect(first.messages).toEqual([]);
      expect(first.status).toMatchObject({ undecrypted: 4, syncing: false, link: "connected" });
      // Told once: the next question no longer carries them.
      expect(await untold()).toBe(0);
      const second = await ask(noWait, since);
      if (!second.ok) throw new Error(second.code);
      expect(second.status).not.toHaveProperty("undecrypted");
    } finally {
      await restarted.close();
    }
    // The window's own record: counts only, nothing stored from it.
    const audit = (
      await s.su.query(
        `select metadata from app.audit_events where action = 'messaging.personal_window' and resource_id = $1
          order by occurred_at desc limit 1`,
        [link.linkId],
      )
    ).rows[0]?.metadata as { trace?: Record<string, number>; ingest?: Record<string, number> };
    expect(audit.trace).toMatchObject(counts);
    expect(audit.ingest?.stored ?? 0).toBe(0);
  });

  it("one that could not be decrypted, was sent again and then read is not mentioned", async () => {
    await windowWith(
      [
        { undecrypted: 1, undecrypted_direct: 1 },
        { messages: 1, undecrypted_recovered: 1 },
      ],
      0,
    );
    const answer = await ask(noWait, new Date().toISOString());
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.status).not.toHaveProperty("undecrypted");
    // A recovery never takes the count below zero.
    await windowWith([{ messages: 1, undecrypted_recovered: 3 }], 0);
  });

  it("only what an answer told comes off: one that came meanwhile is told next time", async () => {
    await windowWith([{ undecrypted: 2, undecrypted_group: 2 }], 2);
    const first = await ask(noWait, new Date().toISOString());
    if (!first.ok) throw new Error(first.code);
    expect(first.status).toMatchObject({ undecrypted: 2 });
    await windowWith([{ undecrypted: 1, undecrypted_direct: 1 }], 1);
    const second = await ask(noWait, new Date().toISOString());
    if (!second.ok) throw new Error(second.code);
    expect(second.status).toMatchObject({ undecrypted: 1 });
    expect(await untold()).toBe(0);
  });

  it("the count stops at 1,000,000, and the column refuses more", async () => {
    await s.su.query("update app.messaging_personal set undecrypted_untold = 999998 where link_id = $1", [
      link.linkId,
    ]);
    await windowWith([{ undecrypted: 5, undecrypted_direct: 5 }], 1_000_000);
    await expect(
      s.su.query("update app.messaging_personal set undecrypted_untold = 1000001 where link_id = $1", [
        link.linkId,
      ]),
    ).rejects.toThrow(/messaging_personal_undecrypted_check/);
    await expect(
      s.su.query("update app.messaging_personal set undecrypted_untold = -1 where link_id = $1", [
        link.linkId,
      ]),
    ).rejects.toThrow(/messaging_personal_undecrypted_check/);
    const answer = await ask(noWait, new Date().toISOString());
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.status).toMatchObject({ undecrypted: 1_000_000 });
    expect(await untold()).toBe(0);
  });

  it("a read that waits on the window sees the count the drain already stored", async () => {
    expect(await untold()).toBe(0);
    await stale();
    const before = worker.connects(link.linkId);
    const asked = ask();
    await eventually(async () => worker.connects(link.linkId) > before, 10_000);
    const peer = worker.peer(link.linkId);
    await peer.started;
    expect((await peer.emit({ kind: "identity", identity })).kind).toBe("ack");
    expect((await peer.emit({ kind: "trace", counts: { undecrypted: 2, undecrypted_group: 2 } })).kind).toBe(
      "ack",
    );
    expect((await peer.emit({ kind: "drained" })).kind).toBe("ack");
    const answer = await asked;
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.status).toMatchObject({ undecrypted: 2, syncing: false, link: "connected" });
    expect(await untold()).toBe(0);
    await controller.windows.close(link.linkId);
  });

  it("only the link's owner reads or changes the count", async () => {
    await s.su.query("update app.messaging_personal set undecrypted_untold = 3 where link_id = $1", [
      link.linkId,
    ]);
    try {
      const seen = await s.core.db.withTenant({ organizationId: s.orgA, userId: s.alexId }, async (tx) => {
        const read = await tx.execute(
          sql`select undecrypted_untold from app.messaging_personal where link_id = ${link.linkId}`,
        );
        await tx.execute(
          sql`update app.messaging_personal set undecrypted_untold = 0 where link_id = ${link.linkId}`,
        );
        return read.rows.length;
      });
      expect(seen).toBe(0);
      expect(await untold()).toBe(3);
    } finally {
      await s.su.query("update app.messaging_personal set undecrypted_untold = 0 where link_id = $1", [
        link.linkId,
      ]);
    }
  });
});

describe("what a failed wait says (ADR-0201)", () => {
  it("no free worker slot: still syncing, up to the last sync", async () => {
    await stale();
    const answer = await ask(async () => {
      throw new PersonalBusy();
    });
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.status).toMatchObject({ syncing: true, link: "connected" });
  });

  it("a window that could not open (denied, skipped, none): not syncing, up to the last sync", async () => {
    await stale();
    const answer = await ask(async () => {
      throw new Error("WhatsApp is not available right now.");
    });
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.status).toMatchObject({ syncing: false, link: "connected" });
    expect(Date.parse(answer.status?.currentAt ?? "")).toBeLessThan(Date.now() - 5 * 60_000);
  });

  it("a paused link opens no window and is not synced by a question: paused, not syncing, up to its last sync", async () => {
    await stale();
    await s.su.query("update app.messaging_links set status = 'paused' where id = $1", [link.linkId]);
    try {
      const before = worker.connects(link.linkId);
      let waited = false;
      const jobsBefore = (
        await s.su.query(
          "select count(*)::int as n from pgboss.job where name = 'messaging.personal.sync' and data->>'linkId' = $1",
          [link.linkId],
        )
      ).rows[0]?.n as number;
      const answer = await ask(async () => {
        waited = true;
      });
      if (!answer.ok) throw new Error(answer.code);
      expect(waited).toBe(false);
      expect(worker.connects(link.linkId)).toBe(before);
      expect(answer.status).toMatchObject({ syncing: false, link: "paused" });
      expect(Date.parse(answer.status?.currentAt ?? "")).toBeLessThan(Date.now() - 5 * 60_000);
      const jobsAfter = (
        await s.su.query(
          "select count(*)::int as n from pgboss.job where name = 'messaging.personal.sync' and data->>'linkId' = $1",
          [link.linkId],
        )
      ).rows[0]?.n as number;
      expect(jobsAfter).toBe(jobsBefore);
    } finally {
      await s.su.query("update app.messaging_links set status = 'connected' where id = $1", [link.linkId]);
    }
  });
});

// Last in this file: the controller then starts workers with the older frame for LEGACY_START_MS.
describe("a worker image older than the API, during a half-finished deploy (ADR-0201)", () => {
  it("answers syncing with the last finished sync, leaves the link as it was, and starts the next worker with the older frame", async () => {
    expect(LEGACY_START_MS).toBeGreaterThan(FRESH_WAIT_MS);
    await stale();
    const lastSync = (
      await s.su.query("select last_sync_at from app.messaging_personal where link_id = $1", [link.linkId])
    ).rows[0]?.last_sync_at as Date;
    // The previous release's image: it reads frames 3 (and holdLive), not 4.
    worker.olderImage(3);
    try {
      const before = worker.connects(link.linkId);
      const startsBefore = worker.starts.length;
      const first = await whatsappReadCall(
        deps((ref) => controller.windows.ready(ref, 5_000)),
        cell,
        { eventId: (await storedTurn("mention")).eventId, agentId: s.botId, action: "new" },
        3,
      );
      if (!first.ok) throw new Error(first.code);
      expect(worker.connects(link.linkId)).toBeGreaterThan(before);
      expect(worker.starts[startsBefore]).toMatchObject({ kind: "start", frames: 4 });
      // Not an error, and not "attention": still syncing, complete up to the last finished sync.
      expect(first.status).toMatchObject({ syncing: true, link: "connected" });
      expect(Date.parse(first.status?.currentAt ?? "")).toBe(new Date(lastSync).getTime());
      await eventually(
        async () =>
          (await s.su.query("select writer from app.messaging_links where id = $1", [link.linkId])).rows[0]
            ?.writer === null,
      );
      const row = (
        await s.su.query("select status, reason from app.messaging_links where id = $1", [link.linkId])
      ).rows[0];
      expect(row?.status).toBe("connected");
      expect(row?.reason).toBeNull();
      const closed = await s.su.query(
        `select metadata from app.audit_events where action = 'messaging.whatsapp_closed' and resource_id = $1
          order by occurred_at desc limit 1`,
        [link.linkId],
      );
      expect(closed.rows[0]?.metadata).toMatchObject({ reason: "older_worker" });
      // The next window: one frame older (3), which that image reads.
      const refused = worker.connects(link.linkId);
      const again = whatsappReadCall(
        deps(),
        cell,
        { eventId: (await storedTurn("mention")).eventId, agentId: s.botId, action: "new" },
        3,
      );
      await nextWorker(refused, [incoming(work, "canary-after-older-worker")]);
      expect(worker.starts.at(-1)).toMatchObject({ kind: "start", frames: 3 });
      const answer = await again;
      if (!answer.ok) throw new Error(answer.code);
      expect(answer.status).toMatchObject({ syncing: false, link: "connected" });
      expect(answer.messages.map((m) => m.text)).toContain("canary-after-older-worker");
      await controller.windows.close(link.linkId);
      await eventually(
        async () =>
          (await s.su.query("select writer from app.messaging_links where id = $1", [link.linkId])).rows[0]
            ?.writer === null,
      );
      // An image older still (frames 2, no holdLive) refuses frames 3 as well: the window after that gets frames 2.
      worker.olderImage(2);
      await stale();
      const third = await whatsappReadCall(
        deps((ref) => controller.windows.ready(ref, 5_000)),
        cell,
        { eventId: (await storedTurn("mention")).eventId, agentId: s.botId, action: "new" },
        3,
      );
      if (!third.ok) throw new Error(third.code);
      expect(worker.starts.at(-1)).toMatchObject({ kind: "start", frames: 3 });
      expect(third.status).toMatchObject({ syncing: true, link: "connected" });
      await eventually(
        async () =>
          (await s.su.query("select writer from app.messaging_links where id = $1", [link.linkId])).rows[0]
            ?.writer === null,
      );
      const oldest = worker.connects(link.linkId);
      const fourth = whatsappReadCall(
        deps(),
        cell,
        { eventId: (await storedTurn("mention")).eventId, agentId: s.botId, action: "new" },
        3,
      );
      await nextWorker(oldest, [incoming(work, "canary-after-oldest-worker")]);
      const start = worker.starts.at(-1);
      expect(start).toMatchObject({ kind: "start", frames: 2 });
      expect(start).not.toHaveProperty("holdLive");
      const last = await fourth;
      if (!last.ok) throw new Error(last.code);
      expect(last.messages.map((m) => m.text)).toContain("canary-after-oldest-worker");
    } finally {
      worker.olderImage(null);
      await controller.windows.close(link.linkId);
    }
  });
});
