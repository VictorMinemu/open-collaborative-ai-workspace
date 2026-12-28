import { randomUUID } from "node:crypto";
import type { MessagingFrame, PersonalText } from "@ocw/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { addMember } from "../../testing-hr";
import { createPermissionService } from "../organization";
import { ingestPersonal } from "./personal-ingest";
import { PERSONAL_SYNC_JOB, requestPersonalSync } from "./personal-state";
import { PERSONAL_WINDOW_IDLE_MS, PersonalBusy } from "./personal-window";
import { eventually } from "./testing-telegram";
import { personalFixture } from "./testing-whatsapp";

// Phase 34 (PWA-03, PWA-05; 34-RESEARCH Pitfalls 2, 10 and 11): a member's WhatsApp worker runs only in short sync
// windows under an installation-wide cap. A window ends a minute after its worker drained with nothing pending, the
// link stays connected, the lease is fenced and one audit row counts what the window did. Windows here idle out after
// 500 ms and history requests are paced 150 ms apart (production: 60 s and 2 s, asserted below).
const IDLE = 500,
  PACE = 150;
const f = personalFixture({
  module: true,
  windows: { idleMs: IDLE, maxLive: 2, paceMs: PACE, historyWaitMs: 1500, drainMs: 8000 },
});
afterAll(async () => f.close());

const work = "34600000001@s.whatsapp.net",
  family = "34600000002@s.whatsapp.net";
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
    expect(Object.keys(audit ?? {}).sort()).toEqual(["chats", "keyBatches", "messages", "seconds"]);
    expect(audit).toMatchObject({ chats: 1, messages: 2, keyBatches: 1 });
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
