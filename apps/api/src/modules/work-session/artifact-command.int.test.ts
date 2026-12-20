import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  SessionArtifactTransferStatus,
  SessionFilesQueryFrame,
  WorkHostGrantList,
} from "@ocw/contracts";
import { workSessions } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { artifactFixture } from "../../testing-artifacts";
import { eventually } from "../../testing-device";
import { deviceBarrier } from "../../testing-work-session-core";

let f: Awaited<ReturnType<typeof artifactFixture>>;
const route = () => `/api/v1/work-sessions/${f.sessionId}/artifacts`;
let revision = 1;
async function configure(mode: "encrypted_only" | "disabled" | "enabled") {
  const response = await f.admin.request("PUT", "/api/v1/work-zone-policy", {
    artifactStorageMode: mode,
    expectedArtifactPolicyRevision: revision,
  });
  expect(response.status).toBe(200);
  revision++;
}
beforeAll(async () => {
  f = await artifactFixture({ sessionArtifacts: true, replicas: true });
  await configure("encrypted_only");
}, 180000);
afterAll(async () => {
  await f?.close();
});

type Choice = Awaited<ReturnType<typeof f.select>>[number];
// Pause only the after-commit nudge. Deliver through the real hub after the race.
async function reserve(choice: Choice) {
  const hint = vi.spyOn(f.deps.hub, "requestFlush").mockResolvedValueOnce(undefined);
  try {
    const response = await f.answer(f.owner.client.request("POST", route(), choice.request), [choice.file]);
    expect(response.status).toBe(202);
    expect(hint).toHaveBeenCalledWith(f.group.deviceId);
    return SessionArtifactTransferStatus.parse(response.body).transferId;
  } finally {
    hint.mockRestore();
  }
}
const send = () => f.deps.hub.requestFlush(f.group.deviceId);

async function state(id: string) {
  const receipt = await f.deps.core.db.withTenant(f.actor(), (tx) =>
    tx.execute(sql`
 select t.status as transfer,t.failure,c.status as command,c.error,c.sent_at is not null as sent,
  (select count(*)::int from app.work_prompts p where p.work_session_id=t.work_session_id) as prompts,
  (select count(*)::int from app.session_artifact_transfers other where other.operation_id=t.operation_id) as copies
 from app.session_artifact_transfers t join app.device_commands c on t.command_id=c.id where t.id=${id}
 `),
  );
  expect(receipt.rows).toHaveLength(1);
  return receipt.rows[0]!;
}
async function failed(id: string, reason: string, sent = false) {
  await eventually(async () => (await state(id)).transfer === "failed");
  expect(await state(id)).toEqual({
    transfer: "failed",
    failure: reason,
    command: "failed",
    error: reason,
    sent,
    prompts: 0,
    copies: 1,
  });
  const response = await f.owner.client.request("GET", `${route()}/transfers/${id}`);
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ transferId: id, status: "failed", error: reason });
  await deviceBarrier(f.peer);
  expect(f.peer.pending("session.artifact.publish")).toHaveLength(0);
  expect(f.peer.frames.some((frame) => frame.type === "session.files.query")).toBe(false);
}
it("fails closed before hydration when a recipient loses file access", async () => {
  const choice = (await f.select())[0]!;
  const id = await reserve(choice);
  const result = await f.admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: f.preview.userId,
    permission: G.FILES_VIEW,
    effect: "deny",
  });
  expect(result.status).toBe(200);
  try {
    await send();
    await failed(id, "access_denied");
  } finally {
    await f.revoke(String(result.body?.id));
  }
}, 30000);

it("uses one signed lease across two replicas and accepts no implicit publication acknowledgement", async () => {
  const choice = (await f.select())[0]!;
  const post = f.remote!.request("POST", route(), choice.request);
  const response = await f.answer(post, [choice.file]);
  expect(response.status).toBe(202);
  const id = SessionArtifactTransferStatus.parse(response.body).transferId;
  const command = await f.answer(f.peer.artifactCommand(f.sessionId), [choice.file]);
  expect(command).toEqual({
    type: "command",
    id,
    kind: "session.artifact.publish",
    sessionId: f.sessionId,
    payload: {
      transferId: id,
      sessionId: f.sessionId,
      checkoutGeneration: f.checkoutGeneration,
      selectionIdentity: choice.file.identity,
      expiresAt: choice.file.expiresAt,
      policyRevision: revision,
    },
  });
  const stored = await f.deps.core.db.withTenant(f.actor(), (tx) =>
    tx.execute(sql`
    select payload from app.device_commands where id=${id} and kind='session.artifact.publish'`),
  );
  expect(stored.rows).toEqual([{ payload: command.payload }]);
  f.peer.ack(id);
  f.peer.send({
    type: "ack",
    commandId: id,
    ok: true,
    artifactReceipt: { transferId: id, receiptId: randomUUID() },
  });
  f.peer.ack(id, false, "Synthetic unsafe detail");
  await deviceBarrier(f.peer);
  expect(await state(id)).toEqual({
    command: "sent",
    transfer: "pending",
    sent: true,
    error: null,
    failure: null,
    prompts: 0,
    copies: 1,
  });
  f.peer.ack(id, false, "source_changed");
  await failed(id, "source_changed", true);
  const replay = await f.answer(f.owner.client.request("POST", route(), choice.request), [choice.file]);
  expect(replay.status).toBe(200);
  expect(replay.body).toEqual({ transferId: id, status: "failed", error: "source_changed" });
  expect(f.peer.pending("session.artifact.publish")).toHaveLength(0);
}, 30000);

it("rejects changed host identity and expires a pending command without opening the file", async () => {
  const choice = (await f.select())[0]!;
  const id = await reserve(choice);
  const flush = send();
  const frame = SessionFilesQueryFrame.parse(await f.peer.next((x) => x.type === "session.files.query"));
  expect(frame.query).toEqual({ kind: "validate", selection: choice.file });
  const { requestId, sessionId, checkoutGeneration, deadline } = frame;
  f.peer.send({
    type: "session.files.result",
    requestId,
    sessionId,
    checkoutGeneration,
    deadline,
    result: { ok: false, reason: "unavailable" },
  });
  await flush;
  await failed(id, "source_changed");
  const short = (await f.select(f.owner, 2500))[0]!;
  const expiring = await reserve(short);
  await eventually(async () => Date.parse(short.file.expiresAt) <= Date.now());
  await send();
  await failed(expiring, "expired");
}, 30000);

// The real host read has finished. Hold only the in-memory result, so the
// independent writer must commit before the final device and command fence.
async function pauseAfterHydration(choice: Choice, during: () => Promise<void>) {
  const handler = f.deps.hub.sessionHandler!;
  const original = handler.hydrateCommand!.bind(handler);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const held = vi.spyOn(handler, "hydrateCommand").mockImplementation(async (...args) => {
    const payload = await original(...args);
    if (args[1].kind === "session.artifact.publish") {
      entered.resolve();
      await resume.promise;
    }
    return payload;
  });
  const delivery = f.answer(send(), [choice.file]);
  try {
    await Promise.race([
      entered.promise,
      delivery.then(() => {
        throw Error("Hydration skipped");
      }),
    ]);
    await during();
  } finally {
    resume.resolve();
    held.mockRestore();
    await delivery;
  }
}

it("keeps the final authority fence after a successful host read", async () => {
  for (const mode of ["disabled", "enabled"] as const) {
    const choice = (await f.select())[0]!;
    const id = await reserve(choice);
    await pauseAfterHydration(choice, () => configure(mode));
    await failed(id, mode === "disabled" ? "storage_disabled" : "policy_changed");
    await configure("encrypted_only");
  }
  const choice = (await f.select())[0]!;
  const id = await reserve(choice);
  let rule: string | undefined;
  try {
    await pauseAfterHydration(choice, async () => {
      const block = await f.admin.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: f.owner.userId,
        permission: G.FILES_SHARE,
        effect: "deny",
      });
      expect(block.status).toBe(200);
      rule = String(block.body?.id);
    });
    await failed(id, "access_denied");
  } finally {
    if (rule) await f.revoke(rule);
  }
}, 45000);

it("uses the admitted checkout and observed branch again at final send", async () => {
  const choice = (await f.select())[0]!;
  const id = await reserve(choice);
  const change = (branch: string | null) =>
    f.deps.core.db.withTenant(f.actor(), (tx) =>
      tx.update(workSessions).set({ branch }).where(eq(workSessions.id, f.sessionId)),
    );
  const [session] = await f.deps.core.db.withTenant(f.actor(), (tx) =>
    tx.select({ branch: workSessions.branch }).from(workSessions).where(eq(workSessions.id, f.sessionId)),
  );
  try {
    await pauseAfterHydration(choice, async () => {
      await change("new-branch");
    });
    await failed(id, "access_denied");
  } finally {
    await change(session!.branch);
  }
}, 30000);

it("never replays a pending selection after a signed replacement or capability downgrade", async () => {
  const first = (await f.select())[0]!;
  const id = await reserve(first);
  const prior = f.peer;
  await pauseAfterHydration(first, () => f.reconnect());
  await failed(id, "unavailable");
  expect(prior.pending("session.artifact.publish")).toHaveLength(0);
  const next = (await f.select())[0]!;
  const pending = await reserve(next);
  await f.reconnect(f.checkoutGeneration, false);
  await failed(pending, "unsupported");
  const legacy = (await f.select())[0]!;
  const priorCount = await f.effects();
  expect((await f.owner.client.request("POST", route(), legacy.request)).status).toBe(404);
  expect(await f.effects()).toEqual(priorCount);
  expect(f.peer.frames.some((frame) => frame.type === "session.files.query")).toBe(false);
  await f.reconnect();
}, 45000);

it("fails a revoked original host grant before delivery and never turns it into a prompt", async () => {
  const choice = (await f.select())[0]!;
  const id = await reserve(choice);
  const base = `/api/v1/devices/${f.group.deviceId}/work-host-grants`;
  const { keyGeneration } = WorkHostGrantList.parse((await f.host.client.request("GET", base)).body);
  const revoked = await f.host.client.request("DELETE", `${base}/${f.hostGrant.id}`, {
    keyGeneration,
    expectedRevision: f.hostGrant.revision,
  });
  expect(revoked.status).toBe(200);
  await send();
  await failed(id, "access_denied");
  expect(f.storage?.counts).toEqual({ puts: 0, refused: 0, unexpectedHeaders: 0 });
}, 30000);
