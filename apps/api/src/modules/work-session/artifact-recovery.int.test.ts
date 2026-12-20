import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { WORK_SESSION_GRAINS as G, SessionArtifactCompletion } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { completionFixture } from "../../testing-artifacts";
import { eventually } from "../../testing-device";
import type { DeviceReplicas } from "../../testing-device-replicas";
import { deviceBarrier } from "../../testing-work-session-core";
import { createPermissionService } from "../organization";
import { createArtifactRecovery } from "./artifact-commit";
import { WorkSessionService } from "./service";

let fixture: Awaited<ReturnType<typeof completionFixture>>;
beforeAll(async () => {
  fixture = await completionFixture();
}, 180000);
afterEach(async () => {
  vi.restoreAllMocks();
  await fixture?.release();
});
afterAll(async () => {
  await fixture?.f.close();
});

async function verified() {
  const e = await fixture.begin();
  await e.put();
  const r = await e.complete();
  expect(r.status).toBe(200);
  const { transferId, receiptId } = SessionArtifactCompletion.parse(await r.json());
  return { id: transferId, receiptId };
}

async function ack(id: string, receiptId: string = randomUUID()) {
  const { peer } = fixture.f;
  peer.send({ type: "ack", commandId: id, ok: true, artifactReceipt: { transferId: id, receiptId } });
  await deviceBarrier(peer);
}

async function reconcile(remote = false) {
  const { f } = fixture;
  const { core, deviceHub: hub } = remote ? (f.stack as DeviceReplicas).peer.built : f.stack.built;
  const worker = createArtifactRecovery({ core, hub, perms: createPermissionService(core) });
  return worker.run();
}

async function successes(transferId: string) {
  const { f } = fixture;
  return f.deps.core.db.withTenant(
    f.actor(),
    async (tx) =>
      (
        await tx.execute<{ n: number }>(
          sql`select count(*)::int n from app.audit_events where session_id=${f.sessionId}
    and action='work_session.artifact_published' and result='success' and metadata->>'transferId'=${transferId}`,
        )
      ).rows[0]!.n,
  );
}

async function interrupted() {
  const e = await verified();
  // Simulate exit after the durable command and receipt commit, before publication.
  const skip = vi.spyOn(WorkSessionService.prototype, "onArtifactAccepted").mockResolvedValueOnce(undefined);
  try {
    await ack(e.id, e.receiptId);
    expect(skip).toHaveBeenCalledWith(fixture.f.group.organizationId, fixture.f.owner.userId, e.id);
    expect(await fixture.inspect(e.id)).toMatchObject({
      ack: "accepted",
      verification: "verified",
      status: "pending",
      active: 0,
      items: 0,
    });
  } finally {
    skip.mockRestore();
  }
  return e;
}

it("recovers a settled receipt on API startup without another host message", async () => {
  const { f } = fixture;
  const e = await interrupted();
  const fresh = await buildApp(f.stack.env, { logger: false, secretStore: f.deps.core.secretStore });
  try {
    await fresh.app.ready();
    expect(await fixture.inspect(e.id)).toMatchObject({ status: "published", active: 2, items: 1 });
  } finally {
    await fresh.close();
  }
}, 30000);

it("reconciles a lost notification on a later periodic pass and stops on close", async () => {
  const { f } = fixture;
  const e = await verified();
  const worker = createArtifactRecovery(f.deps, 100);
  await worker.start();
  const skip = vi.spyOn(WorkSessionService.prototype, "onArtifactAccepted").mockResolvedValueOnce(undefined);
  try {
    expect((await fixture.inspect(e.id)).status).toBe("pending");
    await ack(e.id, e.receiptId);
    await eventually(async () => (await fixture.inspect(e.id)).status === "published");
    expect(await successes(e.id)).toBe(1);
  } finally {
    skip.mockRestore();
    await worker.close();
  }
  const another = await interrupted();
  await worker.run();
  expect((await fixture.inspect(another.id)).status).toBe("pending");
  await reconcile(true);
  expect(await successes(another.id)).toBe(1);
}, 30000);

it("does not reveal due operations or accept a foreign, stale or mismatched publication", async () => {
  const { f } = fixture;
  const e = await interrupted();
  const { candidate_id, generation } = await fixture.inspect(e.id);
  const cases = [
    [
      { organizationId: f.group.foreignOrg, userId: f.group.outsider.userId },
      generation,
      candidate_id,
      e.receiptId,
    ],
    [f.actor(f.preview), generation, candidate_id, e.receiptId],
    [f.actor(), generation - 1, candidate_id, e.receiptId],
    [f.actor(), generation, randomUUID(), e.receiptId],
    [f.actor(), generation, candidate_id, randomUUID()],
  ] as const;
  for (const [actor, attempt, candidate, receipt] of cases) {
    await f.deps.core.db.withTenant(actor, async (tx) => {
      expect(
        (await tx.execute(sql`select * from app.due_session_artifact_publications(null,100)`)).rows,
      ).toEqual([]);
      expect(
        (
          await tx.execute(
            sql`select app.publish_session_artifact(${e.id},${attempt},${candidate},${receipt}) ok`,
          )
        ).rows,
      ).toEqual([{ ok: false }]);
      if (actor.userId !== f.owner.userId)
        expect((await tx.execute(sql`select * from app.refuse_session_artifact(${e.id})`)).rows).toEqual([]);
    });
  }
  expect(await fixture.inspect(e.id)).toMatchObject({
    status: "pending",
    ack: "accepted",
    items: 0,
    active: 0,
  });
  await reconcile();
  expect(await successes(e.id)).toBe(1);
}, 30000);

it("ignores device-created events, early, unknown and wrong receipts before accepting exactly one signed result", async () => {
  const { f } = fixture;
  const { core } = f.deps;
  const actor = f.actor();
  const topic = `ws:${f.sessionId}`;
  const latest = () => core.db.withTenant(actor, (tx) => core.realtime.lastSeq(tx, topic));
  const before = await latest();
  for (const forged of [
    { type: "artifact.created", artifactId: randomUUID() },
    { type: "file.shared", userId: f.owner.userId, fileId: randomUUID() },
    { type: "file.downloaded", userId: f.owner.userId, fileId: randomUUID() },
  ]) {
    f.peer.event(f.sessionId, { ...forged, sessionId: f.sessionId });
    expect(await f.peer.next((x) => x.type === "error")).toMatchObject({ code: "invalid_frame" });
  }
  await deviceBarrier(f.peer);
  expect(await latest()).toBe(before);
  const entry = await fixture.begin();
  await ack(randomUUID());
  await ack(entry.id);
  await entry.put();
  const r = SessionArtifactCompletion.parse(await (await entry.complete()).json());
  f.peer.ack(entry.id);
  f.peer.send({
    type: "ack",
    commandId: entry.id,
    ok: true,
    artifactReceipt: { transferId: randomUUID(), receiptId: r.receiptId },
  });
  expect(await f.peer.next((x) => x.type === "error")).toMatchObject({ code: "invalid_frame" });
  await ack(entry.id);
  expect(await fixture.inspect(entry.id)).toMatchObject({
    status: "pending",
    ack: "pending",
    verification: "verified",
    items: 0,
    active: 0,
  });
  await reconcile();
  expect((await fixture.inspect(entry.id)).status).toBe("pending");
  await ack(entry.id, r.receiptId);
  await ack(entry.id, r.receiptId);
  f.peer.ack(entry.id, false, "cancelled");
  await deviceBarrier(f.peer);
  expect(await fixture.inspect(entry.id)).toMatchObject({
    status: "published",
    ack: "accepted",
    items: 1,
    active: 2,
  });
}, 30000);

it("preserves one committed replay and audit after lost fan-out on concurrent workers", async () => {
  const { f } = fixture;
  const topic = `ws:${f.sessionId}`;
  const { core } = f.deps;
  const actor = f.actor();
  const personal = `user:${actor.userId}`;
  const cursor = (topic: string) => core.db.withTenant(actor, (tx) => core.realtime.lastSeq(tx, topic));
  const sessionCursor = await cursor(topic);
  const publisherCursor = await cursor(personal);
  const e = await interrupted();
  const replica = (f.stack as DeviceReplicas).peer.built;
  const drop = [core, replica.core].map((instance) => {
    const send = instance.bus.publish.bind(instance.bus);
    return vi.spyOn(instance.bus, "publish").mockImplementation(async (channel, body) => {
      if (
        body.includes("artifact.created") ||
        body.includes("file.shared") ||
        body.includes("work_session.access_changed")
      )
        return;
      return send(channel, body);
    });
  });
  try {
    await Promise.all([reconcile(), reconcile(true)]);
    await reconcile(true);
    expect(
      drop.flatMap((h) => h.mock.calls).filter(([, payload]) => payload.includes("artifact.created")),
    ).toHaveLength(3);
  } finally {
    for (const hook of drop) hook.mockRestore();
  }
  expect(await fixture.inspect(e.id)).toMatchObject({ status: "published", items: 1, active: 2 });
  const replay = await replica.core.realtime.replay(actor, personal, publisherCursor);
  const session = await replica.core.realtime.replay(actor, topic, sessionCursor);
  for (const [page, cursor] of [
    [replay, publisherCursor],
    [session, sessionCursor],
  ] as const) {
    expect(page.truncated).toBe(false);
    expect(page.events.map((row) => row.seq)).toEqual(
      Array.from({ length: page.lastSeq - cursor }, (_, i) => cursor + i + 1),
    );
  }
  const creations = replay.events.filter((row) => row.type === "artifact.created");
  expect(creations).toHaveLength(1);
  for (const member of [f.collaborator, f.preview]) {
    const page = await replica.core.realtime.replay(f.actor(member), `user:${member.userId}`, 0);
    const matching = page.events.filter(
      (row) => row.type === "artifact.created" && isDeepStrictEqual(row.data, creations[0]!.data),
    );
    expect(matching).toHaveLength(1);
  }
  expect(
    session.events.filter((row) => row.type === "work_session.access_changed").map((e) => e.data),
  ).toEqual([{ sessionId: f.sessionId }]);
  expect(await successes(e.id)).toBe(1);
}, 30000);

it("rolls back an interrupted event append and retries the original reservation", async () => {
  const { core } = fixture.f.deps;
  const e = await interrupted();
  const append = core.realtime.appendEvent.bind(core.realtime);
  const fail = vi.spyOn(core.realtime, "appendEvent").mockImplementation(async (...args) => {
    if (args[2] === "file.shared") throw Error("Synthetic event interruption");
    return append(...args);
  });
  try {
    await reconcile();
    expect(fail.mock.calls.some(([, , kind]) => kind === "file.shared")).toBe(true);
    expect(await fixture.inspect(e.id)).toMatchObject({ status: "pending", items: 0, active: 0 });
    expect(await successes(e.id)).toBe(0);
  } finally {
    fail.mockRestore();
  }
  await reconcile(true);
  expect(await fixture.inspect(e.id)).toMatchObject({ status: "published", items: 1, active: 2 });
  expect(await successes(e.id)).toBe(1);
}, 30000);

it.each(["negative", "earlier failure", "timeout"] as const)(
  "keeps %s terminal even if a late matching result arrives",
  async (kind) => {
    const { f } = fixture;
    const e = await verified();
    if (kind === "negative") {
      f.peer.ack(e.id, false, "cancelled");
      await deviceBarrier(f.peer);
    } else if (kind === "earlier failure") {
      await f.deps.core.db.withTenant(f.actor(), (tx) =>
        tx.execute(sql`update app.device_commands set status='failed',error='access_denied',acked_at=clock_timestamp()
    where id=${e.id} and status='sent'`),
      );
    } else await fixture.expire(e.id);
    await reconcile(true);
    await ack(e.id, e.receiptId);
    await reconcile();
    expect(await fixture.inspect(e.id)).toMatchObject({
      status: "failed",
      items: 0,
      active: 0,
      objects: 2,
      failure: kind === "negative" ? "cancelled" : kind === "timeout" ? "expired" : "access_denied",
    });
    expect(await successes(e.id)).toBe(0);
  },
  30000,
);

it("discards an old signed socket and a recycled checkout before publication", async () => {
  const { f } = fixture;
  const e = await verified();
  const original = f.deps.hub.onAck.bind(f.deps.hub);
  let held: Parameters<typeof original> | undefined;
  const hold = vi.spyOn(f.deps.hub, "onAck").mockImplementation(async (...args) => {
    if (args[1].commandId === e.id) {
      held = args;
      return;
    }
    return original(...args);
  });
  try {
    await ack(e.id, e.receiptId);
    await f.reconnect(randomUUID());
    if (!held) throw Error("Missing held receipt");
    await original(...held);
    hold.mockRestore();
    await ack(e.id, e.receiptId);
    await fixture.expire(e.id);
    await reconcile();
    expect(await fixture.inspect(e.id)).toMatchObject({ status: "failed", active: 0, items: 0 });
    expect(await successes(e.id)).toBe(0);
  } finally {
    hold.mockRestore();
    await f.reconnect();
  }
}, 30000);

type Change = "membership" | "file denial" | "host" | "policy";

async function reassign(userId: string) {
  const { f } = fixture;
  const admin = new pg.Client({ connectionString: f.stack.db.superuserUrl });
  await admin.connect();
  try {
    const change = await admin.query("update app.devices set owner_user_id=$2 where id=$1", [
      f.group.deviceId,
      userId,
    ]);
    expect(change.rowCount).toBe(1);
  } finally {
    await admin.end();
  }
}

async function changeAccess(kind: Change) {
  const { f } = fixture;
  const { unitId } = f.group;
  switch (kind) {
    case "membership": {
      const path = `/api/v1/units/${unitId}/members`;
      expect((await f.admin.request("DELETE", `${path}/${f.preview.userId}`)).status).toBe(200);
      return async () => {
        expect(
          (await f.admin.request("POST", path, { userId: f.preview.userId, role: "member" })).status,
        ).toBe(200);
      };
    }
    case "file denial": {
      const denied = await f.admin.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: f.owner.userId,
        permission: G.FILES_VIEW,
        effect: "deny",
      });
      expect(denied.status).toBe(200);
      return () => f.revoke(String(denied.body?.id));
    }
    case "host": {
      await reassign(f.collaborator.userId);
      return async () => {
        await reassign(f.host.userId);
        await f.reconnect();
      };
    }
    case "policy": {
      const save = async (mode: string, revision: number) => {
        const result = await f.admin.request("PUT", "/api/v1/work-zone-policy", {
          artifactStorageMode: mode,
          expectedArtifactPolicyRevision: revision,
        });
        expect(result.status).toBe(200);
      };
      await save("disabled", 2);
      return () => save("encrypted_only", 3);
    }
  }
}

// Hold the first publication until the access writer really competes for
// its lock. A second signed operation has settled but has yet to publish.
// Both face the same revocation, on opposite sides of its commit.
it.each(["membership", "file denial", "host", "policy"] as const)(
  "serializes both publication orders against %s changes",
  async (kind) => {
    const { f } = fixture;
    const { core } = f.deps;
    const first = await verified();
    const second = await interrupted();
    const observer = new pg.Client({ connectionString: f.stack.db.superuserUrl });
    await observer.connect();
    const held = Promise.withResolvers<void>();
    let ownerPid: number | undefined;
    const audit = core.audit.record.bind(core.audit);
    const barrier = vi.spyOn(core.audit, "record").mockImplementation(async (tx, e) => {
      await audit(tx, e);
      if (e.action === "work_session.artifact_published" && e.metadata?.transferId === first.id) {
        ownerPid = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() pid`)).rows[0]!.pid;
        await held.promise;
      }
    });
    let change: ReturnType<typeof changeAccess> | undefined;
    const start = ack(first.id, first.receiptId);
    void start.catch(() => {});
    try {
      await eventually(async () => ownerPid);
      change = changeAccess(kind);
      void change.catch(() => {});
      await eventually(async () => {
        const waiting = await observer.query(
          "select 1 from pg_stat_activity a where $1=any(pg_blocking_pids(a.pid))",
          [ownerPid],
        );
        return waiting.rows.length > 0;
      });
      held.resolve();
      await change;
      if (kind !== "host") await start;
      await reconcile(true);
      expect(await successes(first.id)).toBe(1);
      expect(await successes(second.id)).toBe(0);
      expect(await fixture.inspect(second.id)).toMatchObject({
        status: "failed",
        items: 0,
        active: 0,
        objects: 2,
      });
      const published = await fixture.inspect(first.id);
      expect(published.status).toBe("published");
      if (kind === "membership") {
        const visible = async (userId: string) =>
          core.db.withTenant(
            { organizationId: f.group.organizationId, userId },
            async (tx) =>
              (await tx.execute(sql`select id from app.session_artifacts where transfer_id=${first.id}`)).rows
                .length,
          );
        expect(await visible(f.preview.userId)).toBe(0);
        expect(await visible(f.collaborator.userId)).toBe(1);
      } else {
        const result = await f.owner.client.request(
          "GET",
          `/api/v1/work-sessions/${f.sessionId}/artifacts/transfers/${first.id}`,
        );
        expect(result.status).toBe(404);
      }
    } finally {
      held.resolve();
      barrier.mockRestore();
      await observer.end();
      const restore = await change;
      await restore?.();
      await start.catch(() => {});
    }
    await reconcile();
    expect(await successes(second.id)).toBe(0);
  },
  45000,
);
