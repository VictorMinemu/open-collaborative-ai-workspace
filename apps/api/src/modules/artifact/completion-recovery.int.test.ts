import { randomUUID } from "node:crypto";
import { SessionArtifactClaim, SessionArtifactCompletion } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { completionFixture } from "../../testing-artifacts";
import { eventually, FakeDevice } from "../../testing-device";
import { moveToNewOrganization } from "../../testing-dictation";
import { invite, pairDevice } from "../../testing-workzone";
import * as documentCheck from "./sniff";
import * as backend from "./storage";

let fixture: Awaited<ReturnType<typeof completionFixture>>;
beforeAll(async () => {
  fixture = await completionFixture();
}, 180000);
afterEach(async () => {
  await fixture?.release();
});
afterAll(async () => {
  await fixture?.f.close();
});

function holdCopy(phase: "before" | "after") {
  const store = backend.createObjectStorage;
  const release = Promise.withResolvers<void>();
  let reached = false;
  let held = false;
  const hook = vi.spyOn(backend, "createObjectStorage").mockImplementation((...args) => {
    const live = store(...args);
    if (!live) return null;
    return {
      ...live,
      async copy(...params) {
        if (held) return live.copy(...params);
        held = true;
        if (phase === "after") await live.copy(...params);
        reached = true;
        await release.promise;
        if (phase === "before") await live.copy(...params);
      },
    };
  });
  return {
    ready: () => eventually(async () => reached),
    resume: () => {
      release.resolve();
      hook.mockRestore();
    },
  };
}

it("uses a single verification deadline for the copy and both authenticated reads", async () => {
  const entry = await fixture.begin();
  await entry.put();
  const create = backend.createObjectStorage;
  const signals: (AbortSignal | undefined)[] = [];
  const watch = vi.spyOn(backend, "createObjectStorage").mockImplementation((...args) => {
    const live = create(...args);
    if (!live) return null;
    return {
      ...live,
      async copy(...args) {
        signals.push(args[3]);
        return live.copy(...args);
      },
      async stream(...args) {
        signals.push(args[1]);
        return live.stream(...args);
      },
    };
  });
  try {
    expect((await entry.complete()).status).toBe(200);
    expect(signals).toHaveLength(3);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    for (const signal of signals) expect(signal).toBe(signals[0]);
  } finally {
    watch.mockRestore();
  }
});

// A physical expiry in the disposable database avoids sleeping for a lease or
// skewing the clock of either API. The update must not wait for the object store.
async function expireLease(id: string) {
  const su = new pg.Client({ connectionString: fixture.f.stack.db.superuserUrl });
  await su.connect();
  try {
    await su.query("set lock_timeout='1s'");
    const r = await su.query(
      "update app.session_artifact_transfers set claim_until=clock_timestamp()-interval '1 second' where id=$1 and attempt_state='verifying' and verification='pending'",
      [id],
    );
    expect(r.rowCount).toBe(1);
  } finally {
    await su.end();
  }
}

it.each(["before", "after"] as const)(
  "recovers a stalled worker %s the copy with a different owned object",
  async (phase) => {
    const e = await fixture.begin();
    await e.put();
    const gate = holdCopy(phase);
    const stale = e.complete();
    try {
      await gate.ready();
      const old = await fixture.inspect(e.id);
      expect(old).toMatchObject({
        generation: 2,
        state: "verifying",
        status: "pending",
        objects: 2,
        items: 0,
      });
      expect((await e.complete(true)).ok).toBe(false);
      expect(await fixture.inspect(e.id)).toStrictEqual(old);
      await expireLease(e.id);
      const retry = await e.claim();
      expect(retry.status).toBe(200);
      const progress = SessionArtifactClaim.parse(await retry.json());
      expect(progress.state).toBe("verifying");
      expect(progress.authority.attemptId).toBe(e.attemptId);
      expect(Date.parse(progress.authority.expiresAt)).toBeGreaterThan(Date.now());
      const r = await e.complete(true);
      expect(r.status).toBe(200);
      const verified = SessionArtifactCompletion.parse(await r.json());
      const current = await fixture.inspect(e.id);
      expect(current).toMatchObject({
        generation: 3,
        verification: "verified",
        receipt_id: verified.receiptId,
        items: 0,
        active: 0,
        objects: 3,
      });
      expect(current.candidate_id).not.toBe(old.candidate_id);
      gate.resume();
      expect((await stale).status).toBe(404);
      expect(await fixture.inspect(e.id)).toStrictEqual(current);
      expect(await (await e.complete()).json()).toEqual(verified);
    } finally {
      gate.resume();
      await stale;
    }
  },
  30000,
);

it.each(["before", "after"] as const)(
  "does not follow a repeated staging write %s the copy",
  async (phase) => {
    const entry = await fixture.begin();
    await entry.put();
    const gate = holdCopy(phase);
    const pending = entry.complete();
    try {
      await gate.ready();
      await entry.put(Buffer.alloc(entry.body.manifest.sizeBytes, 65));
      gate.resume();
      expect((await pending).status).toBe(phase === "before" ? 404 : 200);
      const current = await fixture.inspect(entry.id);
      expect(current).toMatchObject({
        active: 0,
        items: 0,
        objects: 2,
        verification: phase === "before" ? "failed" : "verified",
      });
    } finally {
      gate.resume();
      await pending;
    }
  },
);

it("rejects a corrupted private copy before recording success", async () => {
  const entry = await fixture.begin();
  await entry.put();
  const gate = holdCopy("after");
  const pending = entry.complete();
  try {
    await gate.ready();
    const { candidate_id } = await fixture.inspect(entry.id);
    await fixture.f
      .storage!.objects()
      .put(
        `session-artifacts/candidate/${candidate_id}`,
        Buffer.alloc(entry.body.manifest.sizeBytes + 29),
        "application/octet-stream",
      );
    gate.resume();
    expect((await pending).status).toBe(404);
    expect(await fixture.inspect(entry.id)).toMatchObject({
      items: 0,
      active: 0,
      verification: "failed",
      objects: 2,
    });
  } finally {
    gate.resume();
    await pending;
  }
});

it("never records a receipt if the independent document check cannot run", async () => {
  const entry = await fixture.begin();
  await entry.put();
  const stopped = vi.spyOn(documentCheck, "sniff").mockRejectedValueOnce(new Error("Unavailable"));
  try {
    expect((await entry.complete()).status).toBe(404);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(await fixture.inspect(entry.id)).toMatchObject({
      status: "failed",
      receipt_id: null,
      active: 0,
      items: 0,
    });
  } finally {
    stopped.mockRestore();
  }
});

it("returns a committed receipt after a lost response without reading or copying again", async () => {
  const entry = await fixture.begin();
  await entry.put();
  const { f } = fixture;
  let held = false;
  const audit = f.deps.core.audit;
  const original = audit.record.bind(audit);
  const release = Promise.withResolvers<void>();
  const hook = vi.spyOn(audit, "record").mockImplementation(async (tx, event) => {
    const saved = await original(tx, event);
    if (event.action === "work_session.artifact_complete" && event.resourceId === entry.id) {
      const state = await tx.execute<{ ready: boolean }>(
        sql`select verification='verified' as ready from app.session_artifact_transfers where id=${entry.id}`,
      );
      if (state.rows[0]?.ready) {
        held = true;
        await release.promise;
      }
    }
    return saved;
  });
  const pending = entry.complete();
  try {
    await eventually(async () => held);
    expect(await fixture.inspect(entry.id)).toMatchObject({
      verification: "pending",
      receipt_id: null,
      items: 0,
    });
    release.resolve();
    const first = await pending;
    expect(first.status).toBe(200);
    await first.body?.cancel();
    const saved = await fixture.inspect(entry.id);
    expect(saved.receipt_id).toBeTruthy();
    await f.storage!.objects().remove([`session-artifacts/staging/${entry.stagingId}`]);
    const duplicate = await entry.complete(true);
    expect(duplicate.status).toBe(200);
    expect(SessionArtifactCompletion.parse(await duplicate.json())).toEqual({
      transferId: entry.id,
      attemptId: entry.attemptId,
      receiptId: saved.receipt_id,
    });
    expect(await fixture.inspect(entry.id)).toStrictEqual(saved);
  } finally {
    release.resolve();
    hook.mockRestore();
    await pending;
  }
});

it("does not accept completion by another registered device or organization", async () => {
  const { f } = fixture;
  const entry = await fixture.begin();
  await entry.put();
  const before = await fixture.inspect(entry.id);
  const otherDevice = await pairDevice(f.stack, f.admin, "Other device");
  const local = await FakeDevice.exchange(f.stack.baseUrl, otherDevice.token);
  expect((await fixture.post(entry.id, "complete", entry.body, false, local)).status).toBe(404);
  const other = await invite(
    f.stack,
    f.admin,
    "reader-completion@example.test",
    "Another publisher",
    "developer",
  );
  const su = new pg.Client({ connectionString: f.stack.db.superuserUrl });
  await su.connect();
  try {
    await moveToNewOrganization(su, other.userId, "developer");
  } finally {
    await su.end();
  }
  const device = await pairDevice(f.stack, other.client, "Other workspace");
  const remote = await FakeDevice.exchange(f.stack.baseUrl, device.token);
  expect((await fixture.post(entry.id, "complete", entry.body, true, remote)).status).toBe(404);
  expect(await fixture.inspect(entry.id)).toStrictEqual(before);
  expect((await entry.complete()).status).toBe(200);
});

it("loses a pending verification if the signed checkout is replaced", async () => {
  const { f } = fixture;
  const entry = await fixture.begin();
  await entry.put();
  const gate = holdCopy("after");
  const pending = entry.complete();
  try {
    await gate.ready();
    await f.reconnect(randomUUID());
    gate.resume();
    expect((await pending).ok).toBe(false);
    expect(await fixture.inspect(entry.id)).toMatchObject({ receipt_id: null, active: 0, items: 0 });
  } finally {
    gate.resume();
    await pending;
    await f.reconnect();
  }
}, 30000);

it("checks the live policy again after inspection, outside any database lock", async () => {
  const { f } = fixture;
  const entry = await fixture.begin();
  await entry.put();
  const release = Promise.withResolvers<void>();
  let checked = false;
  const sniff = documentCheck.sniff;
  const pause = vi.spyOn(documentCheck, "sniff").mockImplementationOnce(async (...args) => {
    const result = await sniff(...args);
    checked = true;
    await release.promise;
    return result;
  });
  const pending = entry.complete();
  try {
    await eventually(async () => checked);
    const disabled = await f.admin.request("PUT", "/api/v1/work-zone-policy", {
      artifactStorageMode: "disabled",
      expectedArtifactPolicyRevision: 2,
    });
    expect(disabled.status).toBe(200);
    release.resolve();
    expect((await pending).status).toBe(404);
    expect(await fixture.inspect(entry.id)).toMatchObject({
      receipt_id: null,
      active: 0,
      items: 0,
      objects: 2,
    });
  } finally {
    release.resolve();
    pause.mockRestore();
    await pending;
  }
}, 30000);
