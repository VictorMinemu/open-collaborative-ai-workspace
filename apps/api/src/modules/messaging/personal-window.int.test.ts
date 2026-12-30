import { randomUUID } from "node:crypto";
import type { MessagingFrame, PersonalText } from "@ocw/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { addMember } from "../../testing-hr";
import { createPermissionService } from "../organization";
import type { Lease } from "./leases";
import { ingestPersonal, personalChatHandle } from "./personal-ingest";
import { PERSONAL_SYNC_JOB, requestPersonalSync } from "./personal-state";
import {
  PERSONAL_HISTORY_MAX_PAGES,
  PERSONAL_HISTORY_PACE_MS,
  PERSONAL_HISTORY_PAGE,
  PERSONAL_WINDOW_IDLE_MS,
  PERSONAL_WINDOW_PROGRESS_MS,
  PersonalBusy,
  PersonalWindows,
} from "./personal-window";
import { eventually } from "./testing-telegram";
import { personalFixture } from "./testing-whatsapp";

// Phase 34 (PWA-03, PWA-05; 34-RESEARCH Pitfalls 2, 10 and 11): a member's WhatsApp worker runs only in short sync
// windows under an installation-wide cap. A window ends a minute after its worker drained with nothing pending, the
// link stays connected, the lease is fenced and one audit row counts what the window did. Windows here idle out after
// 500 ms and history requests are paced 150 ms apart (production: 60 s and 2 s, asserted below). A pairing waits longer
// for its first history (production: 5 minutes).
const IDLE = 500,
  FIRST = 1500,
  PACE = 150,
  PROGRESS = 300;
const f = personalFixture({
  module: true,
  windows: {
    idleMs: IDLE,
    firstHistoryMs: FIRST,
    maxLive: 2,
    paceMs: PACE,
    historyWaitMs: 1500,
    drainMs: 8000,
    progressMs: PROGRESS,
  },
});
afterAll(async () => f.close());

const work = "34600000001@s.whatsapp.net",
  family = "34600000002@s.whatsapp.net",
  team = "120363000000000001@g.us";
let numbers = 0;
const nextIdentity = () => `3461000${String(1000 + ++numbers)}`;
let people = 0;
async function person() {
  const s = f.get();
  return addMember(s.stack, s.admin.client, `Window Person ${++people} ${randomUUID().slice(0, 6)}`);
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
async function row(linkId: string) {
  const { rows } = await f
    .get()
    .su.query(
      "select status, writer, lease_until, epoch, key_revision, revision from app.messaging_links where id = $1",
      [linkId],
    );
  return rows[0] as {
    status: string;
    writer: string | null;
    lease_until: Date | null;
    epoch: number;
    key_revision: number;
    revision: number;
  };
}
async function personalRow(linkId: string) {
  const { rows } = await f
    .get()
    .su.query("select last_sync_at, history_state from app.messaging_personal where link_id = $1", [linkId]);
  return rows[0] as { last_sync_at: Date | null; history_state: string };
}
async function windowAudits(linkId: string) {
  const { rows } = await f
    .get()
    .su.query(
      "select metadata from app.audit_events where action = 'messaging.personal_window' and resource_id = $1 order by occurred_at",
      [linkId],
    );
  return rows.map((r) => r.metadata as Record<string, unknown>);
}
const stops = (received: MessagingFrame[]) => received.filter((fr) => fr.kind === "stop");
const windows = () => f.controller().windows;

/** A linked personal link whose first window (the pairing) already idled out: connected, no worker, fenced. */
async function idleLink(owner: string) {
  const link = await f.link(owner);
  const identity = nextIdentity();
  const peer = await f.connect(link, identity);
  await eventually(async () => stops(peer.received).length === 1, 10_000);
  await eventually(async () => (await row(link.linkId)).writer === null);
  return { ref: { organizationId: link.organizationId, linkId: link.linkId }, identity, first: peer };
}

describe("sync windows", () => {
  it("a pairing waits longer for the first history, and says so when none came", async () => {
    const owner = await person();
    const link = await f.link(owner.userId);
    const drained = Date.now();
    const peer = await f.connect(link, nextIdentity());
    await eventually(async () => stops(peer.received).length === 1, 10_000);
    const stoppedAt = peer.times[peer.received.findIndex((fr) => fr.kind === "stop")] ?? 0;
    expect(stoppedAt - drained).toBeGreaterThanOrEqual(FIRST - 20);
    await eventually(async () => (await personalRow(link.linkId)).history_state === "unavailable");
    expect((await row(link.linkId)).status).toBe("connected");
  });

  it("says what the worker saw while the window is still open, at most once per period (ADR-0190)", async () => {
    expect(PERSONAL_WINDOW_PROGRESS_MS).toBe(60_000);
    const owner = await person();
    const { ref, identity } = await idleLink(owner.userId);
    expect(await windows().sync(ref, "follow_up")).toBe("opened");
    const { peer } = await f.handshake(ref.linkId, identity);
    const closed = (await windowAudits(ref.linkId)).length;
    const progress = async () =>
      (
        await f
          .get()
          .su.query(
            "select metadata from app.audit_events where action = 'messaging.personal_window_progress' and resource_id = $1 order by occurred_at",
            [ref.linkId],
          )
      ).rows.map((r) => r.metadata as Record<string, unknown>);
    // Too early: nothing yet.
    await peer.emit({ kind: "trace", counts: { messages: 2, undecrypted_phone: 1 } });
    expect(await progress()).toEqual([]);
    // The window would idle out after IDLE: keep it open across the wait.
    expect(windows().extend(ref.linkId)).toBe(true);
    await new Promise((r) => setTimeout(r, PROGRESS + 50));
    await peer.emit({ kind: "trace", counts: { no_notice: 1, messages: 1 } });
    expect(windows().extend(ref.linkId)).toBe(true);
    await eventually(async () => (await progress()).length === 1);
    expect((await progress())[0]).toMatchObject({
      trace: { messages: 3, undecrypted_phone: 1, no_notice: 1 },
    });
    // Within the period, another trace waits for the next one.
    await peer.emit({ kind: "trace", counts: { kept: 1 } });
    expect(await progress()).toHaveLength(1);
    expect(JSON.stringify(await progress())).not.toMatch(/whatsapp\.net|g\.us/);
    // Still open: the closing audit is not there yet.
    expect(await windowAudits(ref.linkId)).toHaveLength(closed);
    await windows().close(ref.linkId);
    expect((await windowAudits(ref.linkId)).at(-1)).toMatchObject({ trace: { kept: 1, no_notice: 1 } });
  });

  it("says in the window's audit what the API stored and why it dropped the rest, as counts only", async () => {
    const owner = await person();
    const { ref, identity } = await idleLink(owner.userId);
    expect(await windows().sync(ref, "follow_up")).toBe("opened");
    const { peer } = await f.handshake(ref.linkId, identity);
    const chosen = "90031@lid",
      notChosen = "90032@lid",
      unknown = "90033@lid";
    await peer.emit({
      kind: "chats",
      items: [
        { jid: chosen, group: false, name: "Chosen", lastAt: null },
        { jid: notChosen, group: false, name: "Not chosen", lastAt: null },
      ],
    });
    await f.allow(ref.linkId, chosen);
    // Stored; a chat not allowed; a chat with no row (never announced, or known only under its other id); a group
    // message without its author; history older than the window.
    expect(
      await peer.emit({
        kind: "personal",
        items: [
          item(chosen, { fromMe: false, text: "canary-kept" }),
          item(notChosen, { fromMe: false }),
          item(unknown, { fromMe: false }),
          item(team, { fromMe: false }),
          item(chosen, { source: "history", at: Date.now() - 40 * 86_400_000 }),
        ],
      }),
    ).toEqual({ kind: "ack" });
    await windows().close(ref.linkId);
    const audit = (await windowAudits(ref.linkId)).at(-1);
    expect(audit).toMatchObject({
      ingest: { stored: 1, not_allowed: 1, no_chat: 2, before_window: 1 },
    });
    expect(JSON.stringify(audit)).not.toMatch(/lid|whatsapp\.net|g\.us|canary/);
  });

  it("a later window without history keeps what the pairing brought", async () => {
    const owner = await person();
    const link = await f.link(owner.userId);
    const identity = nextIdentity();
    const peer = await f.connect(link, identity);
    await peer.emit({ kind: "history_done", chats: 1, messages: 0 });
    await eventually(async () => (await row(link.linkId)).writer === null, 10_000);
    const ref = { organizationId: link.organizationId, linkId: link.linkId };
    expect(await windows().sync(ref, "follow_up")).toBe("opened");
    await f.handshake(link.linkId, identity);
    await eventually(async () => (await windowAudits(link.linkId)).length === 2, 10_000);
    expect((await personalRow(link.linkId)).history_state).toBe("done");
  });

  it("a lost part of the first history does not end the wait, and the audit says what the worker saw", async () => {
    const owner = await person();
    const link = await f.link(owner.userId);
    const drained = Date.now();
    const peer = await f.connect(link, nextIdentity());
    // A new link knows no name, so its worker asks WhatsApp for them (ADR-0180).
    expect(peer.started).toMatchObject({ kind: "start", names: true });
    await peer.emit({ kind: "trace", counts: { notice_recent: 1, failed_http: 1 } });
    await peer.emit({ kind: "trace", counts: { notice_recent: 1, contacts: 12 } });
    await peer.emit({ kind: "history_done", chats: 0, messages: 0, unavailable: true });
    await eventually(async () => stops(peer.received).length === 1, 10_000);
    const stoppedAt = peer.times[peer.received.findIndex((fr) => fr.kind === "stop")] ?? 0;
    expect(stoppedAt - drained).toBeGreaterThanOrEqual(FIRST - 20);
    await eventually(async () => (await windowAudits(link.linkId)).length === 1);
    expect((await windowAudits(link.linkId))[0]).toMatchObject({
      trace: { notice_recent: 2, failed_http: 1, contacts: 12 },
    });
    expect((await personalRow(link.linkId)).history_state).toBe("unavailable");
  });

  it("asks for the names again until the link has a contact's name, then never again", async () => {
    const owner = await person();
    const link = await f.link(owner.userId);
    const identity = nextIdentity();
    const peer = await f.connect(link, identity);
    // A chat first seen in live traffic has at most the name the other person chose: not the member's list. A group's
    // subject comes from WhatsApp's server, not from the member's contacts: it does not stop the asking (ADR-0190).
    await peer.emit({
      kind: "chats",
      items: [
        { jid: work, group: false, name: "Someone", nameSource: "push", lastAt: null },
        { jid: team, group: true, name: "Team", nameSource: "subject", lastAt: null },
      ],
    });
    await peer.emit({ kind: "history_done", chats: 0, messages: 0 });
    await eventually(async () => (await row(link.linkId)).writer === null, 10_000);
    const ref = { organizationId: link.organizationId, linkId: link.linkId };
    await windows().sync(ref, "follow_up");
    const second = await f.handshake(link.linkId, identity);
    expect(second.started).toMatchObject({ names: true });
    await second.peer.emit({
      kind: "chats",
      items: [{ jid: family, group: false, name: "Agenda", nameSource: "contact", lastAt: null }],
    });
    await eventually(async () => (await row(link.linkId)).writer === null, 10_000);
    await windows().sync(ref, "follow_up");
    expect((await f.handshake(link.linkId, identity)).started).not.toHaveProperty("names");
  });

  it("ends a window a minute after the worker drained: stop without revoke, connected, fenced, one audit", async () => {
    expect(PERSONAL_WINDOW_IDLE_MS).toBe(60_000);
    const s = f.get();
    const owner = await person();
    const link = await f.link(owner.userId);
    const peer = await f.connect(link, nextIdentity());
    expect(peer.started).toMatchObject({ kind: "start", mode: "personal", scope: { mode: "chosen" } });
    await peer.emit({ kind: "chats", items: [{ jid: work, group: false, name: "Nacho", lastAt: null }] });
    await peer.emit({ kind: "personal", items: [item(work), item(family)] });
    await peer.emit({
      kind: "write",
      batch: { operation: randomUUID(), revision: 2, changes: [{ kind: "creds", id: "creds", value: "{}" }] },
    });
    const done = Date.now();
    expect(await peer.emit({ kind: "history_done", chats: 1, messages: 2 })).toEqual({ kind: "ack" });
    expect(stops(peer.received)).toEqual([]);

    await eventually(async () => stops(peer.received).length === 1, 10_000);
    const stoppedAt = peer.times[peer.received.findIndex((fr) => fr.kind === "stop")] ?? 0;
    expect(stoppedAt - done).toBeGreaterThanOrEqual(IDLE - 20);
    expect(stops(peer.received)).toEqual([{ kind: "stop", revoke: false }]);

    await eventually(async () => (await windowAudits(link.linkId)).length === 1);
    const after = await row(link.linkId);
    expect(after).toMatchObject({ status: "connected", writer: null, lease_until: null });
    expect(after.epoch).toBeGreaterThan(link.epoch);
    expect((await personalRow(link.linkId)).last_sync_at).not.toBeNull();
    const [audit] = await windowAudits(link.linkId);
    // ADR-0201: what the API did with what arrived, as counts per fixed word (`ingest`).
    expect(Object.keys(audit ?? {}).sort()).toEqual(["chats", "ingest", "keyBatches", "messages", "seconds"]);
    expect(audit).toMatchObject({ chats: 1, messages: 2, keyBatches: 1 });
    expect(Object.values((audit as { ingest: Record<string, unknown> }).ingest).every(Number.isInteger)).toBe(
      true,
    );
    expect(JSON.stringify(audit)).not.toMatch(/\d{7}|whatsapp\.net|export feature|Nacho/);
    expect(windows().live()).toBe(0);
    // The fenced lease refuses a late frame from that worker: the wire is closed and the lease is stale.
    await expect(peer.emit({ kind: "personal", items: [item(work)] })).rejects.toThrow();
    const stale = {
      organizationId: link.organizationId,
      linkId: link.linkId,
      epoch: link.epoch,
      writer: link.writer,
    };
    await expect(ingestPersonal(s.core, stale, [item(work)])).rejects.toThrow();
  });

  it("opens a window for a connected link with no worker, and extends a running one", async () => {
    const owner = await person();
    const { ref, identity } = await idleLink(owner.userId);
    const before = f.worker.connects(ref.linkId);
    expect(await windows().sync(ref, "follow_up")).toBe("opened");
    const { started, peer } = await f.handshake(ref.linkId, identity);
    expect(started).toMatchObject({
      kind: "start",
      mode: "personal",
      pairing: false,
      scope: { mode: "chosen" },
    });
    expect(f.worker.connects(ref.linkId)).toBe(before + 1);
    await eventually(async () => (await row(ref.linkId)).status === "connected");
    // A second sync while the window runs extends it: no second worker.
    expect(await windows().sync(ref, "follow_up")).toBe("extended");
    expect(f.worker.connects(ref.linkId)).toBe(before + 1);
    await eventually(async () => stops(peer.received).length === 1, 10_000);
    await eventually(async () => (await windowAudits(ref.linkId)).length === 2);
    expect((await row(ref.linkId)).status).toBe("connected");
  });

  it("caps running workers installation-wide; a window beyond the cap waits (busy) and starts once one ends", async () => {
    const [a, b, c] = [await person(), await person(), await person()];
    const links = [await idleLink(a.userId), await idleLink(b.userId), await idleLink(c.userId)];
    await eventually(async () => windows().live() === 0);
    const [first, second, third] = links as [(typeof links)[0], (typeof links)[0], (typeof links)[0]];
    expect(await windows().sync(first.ref, "follow_up")).toBe("opened");
    expect(await windows().sync(second.ref, "follow_up")).toBe("opened");
    const before = f.worker.connects(third.ref.linkId);
    await expect(windows().sync(third.ref, "follow_up")).rejects.toBeInstanceOf(PersonalBusy);
    expect(f.worker.connects(third.ref.linkId)).toBe(before);
    expect((await row(third.ref.linkId)).writer).toBeNull();
    // One window ends (here: its worker never drains and the test closes it), and the retried job starts.
    await windows().close(first.ref.linkId);
    expect(windows().live()).toBe(1);
    expect(await windows().sync(third.ref, "follow_up")).toBe("opened");
    expect(f.worker.connects(third.ref.linkId)).toBe(before + 1);
    await windows().close(second.ref.linkId);
    await windows().close(third.ref.linkId);
    expect(windows().live()).toBe(0);
    for (const l of links) expect((await row(l.ref.linkId)).writer).toBeNull();
  });

  it("counts pairings against the same cap: a pairing beyond it is busy, and a reserved pairing holds its slot (WR-03)", async () => {
    const [a, b, c] = [await person(), await person(), await person()];
    const links = [await idleLink(a.userId), await idleLink(b.userId), await idleLink(c.userId)];
    await eventually(async () => windows().live() === 0);
    const [first, second, third] = links as [(typeof links)[0], (typeof links)[0], (typeof links)[0]];
    const release = windows().reservePairing(first.ref.linkId);
    expect(windows().live()).toBe(1);
    // Reserving the same link again does not take a second slot.
    windows().reservePairing(first.ref.linkId);
    expect(windows().live()).toBe(1);
    expect(await windows().sync(second.ref, "follow_up")).toBe("opened");
    expect(() => windows().reservePairing(third.ref.linkId)).toThrow(PersonalBusy);
    await expect(windows().sync(third.ref, "follow_up")).rejects.toBeInstanceOf(PersonalBusy);
    release();
    expect(windows().live()).toBe(1);
    const later = windows().reservePairing(third.ref.linkId);
    expect(windows().live()).toBe(2);
    later();
    await windows().close(second.ref.linkId);
    expect(windows().live()).toBe(0);
  });

  it("starts nothing and ends a running window when the grain is denied, the switch is off or the owner left", async () => {
    const s = f.get();
    const [denied, switched, gone] = [await person(), await person(), await person()];
    const d = await idleLink(denied.userId);
    expect(await windows().sync(d.ref, "follow_up")).toBe("opened");
    const { peer } = await f.handshake(d.ref.linkId, d.identity);
    await s.grant(denied.userId, ["personal"], "deny");
    expect(await windows().sync(d.ref, "follow_up")).toBe("denied");
    expect(stops(peer.received)).toEqual([{ kind: "stop", revoke: false }]);
    expect((await row(d.ref.linkId)).writer).toBeNull();
    expect(windows().live()).toBe(0);
    const n = f.worker.connects(d.ref.linkId);
    expect(await windows().sync(d.ref, "follow_up")).toBe("denied");
    expect(f.worker.connects(d.ref.linkId)).toBe(n);

    const g = await idleLink(gone.userId);
    await s.su.query("update app.org_members set deactivated_at = now() where user_id = $1", [gone.userId]);
    const m = f.worker.connects(g.ref.linkId);
    expect(await windows().sync(g.ref, "follow_up")).toBe("denied");
    expect(f.worker.connects(g.ref.linkId)).toBe(m);

    const w = await idleLink(switched.userId);
    expect(await windows().sync(w.ref, "follow_up")).toBe("opened");
    const open = await f.handshake(w.ref.linkId, w.identity);
    await s.su.query(
      "update app.messaging_org_settings set personal_whatsapp = false where organization_id = $1",
      [s.org],
    );
    try {
      expect(await windows().sync(w.ref, "follow_up")).toBe("denied");
      expect(stops(open.peer.received)).toEqual([{ kind: "stop", revoke: false }]);
      expect((await row(w.ref.linkId)).writer).toBeNull();
    } finally {
      await s.su.query(
        "update app.messaging_org_settings set personal_whatsapp = true where organization_id = $1",
        [s.org],
      );
    }
  });

  it("reopens a verified link whose worker was lost mid-window: attention, then connected again (CR-01)", async () => {
    const s = f.get();
    const owner = await person();
    const { ref, identity } = await idleLink(owner.userId);
    expect(await windows().sync(ref, "follow_up")).toBe("opened");
    const { peer } = await f.handshake(ref.linkId, identity);
    await peer.emit({ kind: "chats", items: [{ jid: work, group: false, name: "Nacho", lastAt: null }] });
    // The container or the network drops: no stop, the wire just closes.
    peer.close();
    await eventually(async () => (await row(ref.linkId)).status === "attention");
    const lost = (
      await s.su.query("select reason, key_revision, writer from app.messaging_links where id = $1", [
        ref.linkId,
      ])
    ).rows[0];
    expect(lost).toMatchObject({ reason: "lost", writer: null });
    expect(lost.key_revision).toBeGreaterThan(0);
    // The sweep retries it with no follow-up due, and the next window brings it back.
    const due = await s.su.query<{ link_id: string }>("select link_id from app.messaging_personal_due(100)");
    expect(due.rows.map((r) => r.link_id)).toContain(ref.linkId);
    expect(await windows().sync(ref, "follow_up")).toBe("opened");
    await f.handshake(ref.linkId, identity);
    await eventually(async () => (await row(ref.linkId)).status === "connected");
    expect(
      (await s.su.query("select reason from app.messaging_links where id = $1", [ref.linkId])).rows[0].reason,
    ).toBeNull();
    expect(
      (
        await s.su.query("select count(*)::int as n from app.messaging_personal_chats where link_id = $1", [
          ref.linkId,
        ])
      ).rows[0].n,
    ).toBe(1);
    await windows().close(ref.linkId);
    expect((await row(ref.linkId)).status).toBe("connected");
  });

  it("retries a link the worker stopped for a backlog (sync) after its backoff, never one replaced elsewhere", async () => {
    const s = f.get();
    const due = async () =>
      (await s.su.query<{ link_id: string }>("select link_id from app.messaging_personal_due(100)")).rows.map(
        (r) => r.link_id,
      );
    /** A link whose worker closed with `reason` mid-window: attention, credentials kept. */
    async function closedWith(reason: "sync" | "replaced") {
      const owner = await person();
      const { ref, identity } = await idleLink(owner.userId);
      expect(await windows().sync(ref, "follow_up")).toBe("opened");
      const { peer } = await f.handshake(ref.linkId, identity);
      await peer.emit({ kind: "close", reason });
      peer.close();
      await eventually(async () => (await row(ref.linkId)).status === "attention");
      const closed = (await s.su.query("select reason from app.messaging_links where id = $1", [ref.linkId]))
        .rows[0];
      expect(closed).toEqual({ reason });
      return { ref, identity };
    }
    const backlog = await closedWith("sync");
    const replaced = await closedWith("replaced");
    // The next due tick picks the backlog link (no follow-up needed); right after, its backoff holds it back.
    const first = await due();
    expect(first).toContain(backlog.ref.linkId);
    expect(first).not.toContain(replaced.ref.linkId);
    expect(await due()).not.toContain(backlog.ref.linkId);
    // Once the backoff passed (one failure: 4 minutes), it is due again.
    await s.su.query(
      "update app.messaging_personal set sync_attempt_at = now() - interval '3 minutes' where link_id = $1",
      [backlog.ref.linkId],
    );
    expect(await due()).not.toContain(backlog.ref.linkId);
    await s.su.query(
      "update app.messaging_personal set sync_attempt_at = now() - interval '5 minutes' where link_id = $1",
      [backlog.ref.linkId],
    );
    expect(await due()).toContain(backlog.ref.linkId);
    // Its window brings it back to connected; the replaced link is never reopened.
    expect(await windows().sync(backlog.ref, "follow_up")).toBe("opened");
    await f.handshake(backlog.ref.linkId, backlog.identity);
    await eventually(async () => (await row(backlog.ref.linkId)).status === "connected");
    await windows().close(backlog.ref.linkId);
    expect(await windows().sync(replaced.ref, "follow_up")).toBe("skipped");
    expect(await due()).not.toContain(replaced.ref.linkId);
  });

  it("never extends a window that is closing: the sync waits (busy), then opens a new one (WR-06)", async () => {
    const s = f.get();
    const owner = await person();
    const { ref } = await idleLink(owner.userId);
    // A window manager whose worker stops slowly, so the closing window stays registered meanwhile.
    const running = new Set<string>();
    let unblock = () => {};
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    let slow = true;
    const w: PersonalWindows = new PersonalWindows(
      { core: s.core, perms: createPermissionService(s.core) },
      {
        async start(lease: Lease) {
          running.add(lease.linkId);
          w.attach(lease);
          w.frame(lease.linkId, { kind: "ready", available: true });
          w.frame(lease.linkId, { kind: "drained" });
        },
        async stop(id: string) {
          if (slow) await blocked;
          running.delete(id);
          w.detach(id);
        },
        running: (id: string) => running.has(id),
        personalIds: () => running,
        request: async () => null,
      },
      { idleMs: 600_000, maxLive: 5 },
    );
    expect(await w.sync(ref, "follow_up")).toBe("opened");
    const closing = w.close(ref.linkId);
    await expect(w.sync(ref, "follow_up")).rejects.toBeInstanceOf(PersonalBusy);
    await expect(w.sync(ref, "scope")).rejects.toBeInstanceOf(PersonalBusy);
    slow = false;
    unblock();
    await closing;
    expect(await w.sync(ref, "follow_up")).toBe("opened");
    await w.close(ref.linkId);
  });

  it("the module's sync job opens a window, ids only, retried with backoff", async () => {
    const s = f.get();
    const owner = await person();
    // The module's own controller links this one (the fixture's controller never sees it).
    const link = await f.link(owner.userId);
    await s.core.db.withTenant({ organizationId: link.organizationId, userId: null }, async (tx) => {
      await s.su.query(
        "update app.messaging_links set writer = null, lease_until = null, epoch = epoch + 1, status = 'connected', claimed = true, fingerprint = $2, verified_at = now() where id = $1",
        [link.linkId, randomUUID()],
      );
      await requestPersonalSync({ core: s.core, perms: createPermissionService(s.core) }, tx, {
        organizationId: link.organizationId,
        linkId: link.linkId,
        reason: "follow_up",
      });
    });
    const { rows } = await s.su.query(
      "select data, retry_limit, retry_backoff from pgboss.job where name = $1 and data->>'linkId' = $2",
      [PERSONAL_SYNC_JOB, link.linkId],
    );
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0].data).sort()).toEqual(["linkId", "organizationId", "reason"]);
    expect(rows[0].retry_limit).toBeGreaterThanOrEqual(5);
    expect(rows[0].retry_backoff).toBe(true);
    expect(await s.core.jobs.drain(PERSONAL_SYNC_JOB)).toBe(1);
    await eventually(async () => f.worker.connects(link.linkId) === 1);
    expect(await f.worker.peer(link.linkId).started).toMatchObject({ kind: "start", mode: "personal" });
  });
});

describe("scope pushes, paced history and readiness", () => {
  type Ref = { organizationId: string; linkId: string };
  /** A running window (drained) with three named chats, all allowed. */
  async function openWithChats() {
    const owner = await person();
    const { ref, identity } = await idleLink(owner.userId);
    expect(await windows().sync(ref, "follow_up")).toBe("opened");
    const { peer } = await f.handshake(ref.linkId, identity);
    await peer.emit({
      kind: "chats",
      items: [
        { jid: work, group: false, name: "Nacho", lastAt: null },
        { jid: family, group: false, name: "Mamá", lastAt: null },
        { jid: team, group: true, name: "Equipo", lastAt: null },
      ],
    });
    for (const jid of [work, family, team]) await f.allow(ref.linkId, jid);
    // ADR-0190: the worker reports each chat's newest message (no text); `work` is the most recent.
    expect(await peer.emit({ kind: "anchors", items: anchors })).toEqual({ kind: "ack" });
    return { ref, identity, peer };
  }
  const anchorAt = Date.now() - 600_000;
  const anchors = [
    { chat: work, id: "3EB0WORKNEWEST", fromMe: false, at: anchorAt },
    { chat: family, id: "3EB0FAMILYNEWEST", fromMe: true, at: anchorAt - 60_000 },
    { chat: team, id: "3EB0TEAMNEWEST", fromMe: false, at: anchorAt - 120_000 },
  ];
  async function chatIds(ref: Ref) {
    const s = f.get();
    const { rows } = await s.su.query(
      "select id, handle from app.messaging_personal_chats where link_id = $1",
      [ref.linkId],
    );
    const byHandle = new Map(rows.map((r) => [r.handle as string, r.id as string]));
    const of = (jid: string) => byHandle.get(personalChatHandle(s.core, ref.linkId, jid)) as string;
    return { work: of(work), family: of(family), team: of(team) };
  }
  const historyItems = (chat: string, ages: number[]) =>
    ages.map((age) => item(chat, { source: "history", at: Date.now() - age }));
  const DAY = 86_400_000;

  it("pushes the stored scope to a running worker, and opens a window whose start carries it when none runs", async () => {
    const { ref, peer } = await openWithChats();
    await windows().pushScope(ref);
    const scope = peer.received.filter((fr) => fr.kind === "scope");
    expect(scope).toHaveLength(1);
    expect(scope[0]).toMatchObject({ kind: "scope", scope: { mode: "chosen" } });
    expect((scope[0] as { scope: { chats: string[] } }).scope.chats.sort()).toEqual(
      [family, team, work].sort(),
    );
    await eventually(async () => stops(peer.received).length === 1, 10_000);
    await eventually(async () => (await row(ref.linkId)).writer === null);

    const before = f.worker.connects(ref.linkId);
    await windows().pushScope(ref);
    expect(f.worker.connects(ref.linkId)).toBe(before + 1);
    const started = (await f.worker.peer(ref.linkId).started) as { scope?: { chats: string[] } };
    expect(started.scope?.chats.sort()).toEqual([family, team, work].sort());
    await windows().close(ref.linkId);
  });

  it("fetches history 50 a page, one request per pace, until N days or 10 pages, and marks it done", async () => {
    expect(PERSONAL_HISTORY_PACE_MS).toBe(2_000);
    expect(PERSONAL_HISTORY_PAGE).toBe(50);
    const { ref, peer } = await openWithChats();
    const ids = await chatIds(ref);
    f.worker.answerFetch((linkId, frame) => {
      if (linkId !== ref.linkId) return { reply: { kind: "ack" } };
      if (frame.chat === family)
        return { reply: { kind: "history_done", chats: 0, messages: 0, unavailable: true } };
      // `work`: one page inside the 14 days, then one older than them. `team`: always inside, so 10 pages.
      // The first page starts below the stored newest message; the second below that page's oldest.
      const ages =
        frame.chat === work && frame.before?.id !== "3EB0WORKNEWEST"
          ? [16 * DAY, 20 * DAY]
          : [1 * DAY, 2 * DAY, 3 * DAY];
      const items = historyItems(frame.chat, ages);
      return {
        reply: { kind: "ack" },
        after: [
          { kind: "personal", items },
          { kind: "history_done", chats: 0, messages: items.length },
        ],
      };
    });
    try {
      const run = windows().fetchHistory(ref, [ids.work, ids.family, ids.team]);
      await eventually(async () => (await personalRow(ref.linkId)).history_state === "pending");
      expect(await run).toBe("done");
    } finally {
      f.worker.answerFetch();
    }
    expect((await personalRow(ref.linkId)).history_state).toBe("done");

    const fetches = peer.received
      .map((fr, i) => ({ fr, at: peer.times[i] ?? 0 }))
      .filter(
        (x): x is { fr: Extract<MessagingFrame, { kind: "fetch_history" }>; at: number } =>
          x.fr.kind === "fetch_history",
      );
    for (const [i, x] of fetches.entries()) {
      expect(x.fr.count).toBe(50);
      if (i > 0) expect(x.at - (fetches[i - 1]?.at ?? 0)).toBeGreaterThanOrEqual(PACE - 15);
    }
    const of = (jid: string) => fetches.filter((x) => x.fr.chat === jid).map((x) => x.fr);
    expect(of(work)).toHaveLength(2);
    // The first page of each chat starts below its stored newest message.
    expect(of(work)[0]?.before).toEqual({ id: "3EB0WORKNEWEST", fromMe: false, at: anchorAt });
    expect(of(family)[0]?.before).toEqual({ id: "3EB0FAMILYNEWEST", fromMe: true, at: anchorAt - 60_000 });
    expect(of(work)[1]?.before).toMatchObject({ fromMe: true });
    expect(Date.now() - (of(work)[1]?.before?.at ?? 0)).toBeGreaterThan(2.9 * DAY);
    expect(of(family)).toHaveLength(1);
    expect(of(team)).toHaveLength(PERSONAL_HISTORY_MAX_PAGES);
    // Pages of one chat follow each other; a chat starts once the one before it finished.
    expect(fetches.map((x) => x.fr.chat)).toEqual([
      work,
      work,
      family,
      ...Array.from({ length: PERSONAL_HISTORY_MAX_PAGES }, () => team),
    ]);
    // Nothing of a chat id or a message reached the audit.
    await eventually(async () => stops(peer.received).length === 1, 10_000);
    expect(JSON.stringify(await windowAudits(ref.linkId))).not.toMatch(/whatsapp\.net|g\.us|export feature/);
  });

  it("asks only chats with a stored newest message, and none at all when no chat has one (ADR-0190)", async () => {
    const owner = await person();
    const { ref, identity } = await idleLink(owner.userId);
    expect(await windows().sync(ref, "follow_up")).toBe("opened");
    const { peer } = await f.handshake(ref.linkId, identity);
    await peer.emit({
      kind: "chats",
      items: [
        { jid: work, group: false, name: "Nacho", lastAt: null },
        { jid: family, group: false, name: "Mamá", lastAt: null },
        { jid: team, group: true, name: "Equipo", lastAt: null },
      ],
    });
    for (const jid of [work, family, team]) await f.allow(ref.linkId, jid);
    const ids = await chatIds(ref);
    f.worker.answerFetch(() => ({
      reply: { kind: "history_done", chats: 0, messages: 0, unavailable: true },
    }));
    try {
      const started = Date.now();
      expect(await windows().fetchHistory(ref, [ids.work, ids.family, ids.team])).toBe("unavailable");
      // No request and no pacing: three chats without a known message end at once.
      expect(peer.received.filter((fr) => fr.kind === "fetch_history")).toEqual([]);
      expect(Date.now() - started).toBeLessThan(PACE * 3);
      expect((await personalRow(ref.linkId)).history_state).toBe("unavailable");

      expect(await peer.emit({ kind: "anchors", items: [anchors[2] as (typeof anchors)[number]] })).toEqual({
        kind: "ack",
      });
      expect(await windows().fetchHistory(ref, [ids.work, ids.family, ids.team])).toBe("unavailable");
      expect(peer.received.filter((fr) => fr.kind === "fetch_history")).toEqual([
        {
          kind: "fetch_history",
          chat: team,
          count: PERSONAL_HISTORY_PAGE,
          before: { id: "3EB0TEAMNEWEST", fromMe: false, at: anchorAt - 120_000 },
        },
      ]);
    } finally {
      f.worker.answerFetch();
    }
    await windows().close(ref.linkId);
  });

  it("marks history unavailable when the worker can fetch none of the chats", async () => {
    const { ref, peer } = await openWithChats();
    const ids = await chatIds(ref);
    f.worker.answerFetch(() => ({
      reply: { kind: "history_done", chats: 0, messages: 0, unavailable: true },
    }));
    try {
      expect(await windows().fetchHistory(ref, [ids.work, ids.family])).toBe("unavailable");
    } finally {
      f.worker.answerFetch();
    }
    expect((await personalRow(ref.linkId)).history_state).toBe("unavailable");
    expect(peer.received.filter((fr) => fr.kind === "fetch_history")).toHaveLength(2);
    await windows().close(ref.linkId);
  });

  it("ready opens a window and resolves once its worker drained, and rejects after the timeout", async () => {
    const [a, b] = [await person(), await person()];
    const first = await idleLink(a.userId);
    const before = f.worker.connects(first.ref.linkId);
    const waiting = windows().ready(first.ref, 5000);
    // ready() resolves only after the drain, so wait for the new worker before the handshake.
    await eventually(async () => f.worker.connects(first.ref.linkId) === before + 1);
    const { peer } = await f.handshake(first.ref.linkId, first.identity);
    await waiting;
    const resolvedAt = Date.now();
    await eventually(async () => stops(peer.received).length === 1, 10_000);
    const stoppedAt = peer.times[peer.received.findIndex((fr) => fr.kind === "stop")] ?? 0;
    expect(stoppedAt - resolvedAt).toBeGreaterThanOrEqual(IDLE - 50);

    const second = await idleLink(b.userId);
    const started = Date.now();
    await expect(windows().ready(second.ref, 400)).rejects.toThrow();
    expect(Date.now() - started).toBeGreaterThanOrEqual(380);
    await windows().close(second.ref.linkId);
    expect((await row(second.ref.linkId)).writer).toBeNull();
  });
});
