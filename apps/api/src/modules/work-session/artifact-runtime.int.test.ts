import { randomUUID } from "node:crypto";
import {
  RUNTIME_ARTIFACT_ROUTE,
  SessionArtifactClaim,
  type SessionArtifactPublishPayload,
  SessionArtifactTransferStatus,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { artifactFixture } from "../../testing-artifacts";
import { eventually, FakeDevice } from "../../testing-device";
import type { DeviceReplicas } from "../../testing-device-replicas";
import { moveToNewOrganization } from "../../testing-dictation";
import { deviceBarrier } from "../../testing-work-session-core";
import { invite, pairDevice } from "../../testing-workzone";

let f: Awaited<ReturnType<typeof artifactFixture>>;
let host: string;
beforeAll(async () => {
  f = await artifactFixture({ sessionArtifacts: true, replicas: true });
  const response = await f.admin.request("PUT", "/api/v1/work-zone-policy", {
    artifactStorageMode: "encrypted_only",
    expectedArtifactPolicyRevision: 1,
  });
  expect(response.status).toBe(200);
  host = await FakeDevice.exchange(f.stack.baseUrl, f.group.token);
}, 180000);
afterAll(async () => {
  await f?.close();
});

async function sent(lifetime = 60_000) {
  const [choice] = await f.select(f.owner, lifetime);
  if (!choice) throw new Error("missing selection");
  const route = `/api/v1/work-sessions/${f.sessionId}/artifacts`;
  const reserved = await f.answer(f.remote!.request("POST", route, choice.request), [choice.file]);
  expect(reserved.status).toBe(202);
  const command = await f.answer(f.peer.artifactCommand(f.sessionId), [choice.file]);
  expect(command.id).toBe(SessionArtifactTransferStatus.parse(reserved.body).transferId);
  return { payload: command.payload, file: choice.file };
}
const path = (id: string, action = "claim") => `${RUNTIME_ARTIFACT_ROUTE}/${id}/${action}`;
function request(id: string, body: unknown, action = "claim", base = f.stack.baseUrl) {
  return fetch(base + path(id, action), {
    method: "POST",
    headers: { authorization: `Bearer ${host}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
const claim = (p: SessionArtifactPublishPayload) => request(p.transferId, p);

it("leases the exact sent selection once across two instances, without storage instructions", async () => {
  const { payload, file } = await sent();
  const other = (f.stack as DeviceReplicas).peer.baseUrl;
  if (!other || other === f.stack.baseUrl) throw new Error("expected a separate instance");
  const [a, b] = await Promise.all([claim(payload), request(payload.transferId, payload, "claim", other)]);
  expect([a.status, b.status]).toEqual([200, 200]);
  expect(a.headers.get("cache-control")).toBe("no-store");
  const answer = SessionArtifactClaim.parse(await a.json());
  expect(answer).toEqual(await b.json());
  expect(answer).toEqual({
    authority: {
      attemptId: expect.any(String),
      stagingId: expect.any(String),
      organizationId: f.actor().organizationId,
      sessionId: f.sessionId,
      transferId: payload.transferId,
      expiresAt: file.expiresAt,
      policyRevision: 2,
      storageOrigin: f.storage!.origin,
      bucket: f.storage!.env.OCW_S3_BUCKET,
    },
    operationId: expect.any(String),
    selection: file,
    policy: { ...payload, mode: "encrypted_only", maxBytes: 1048576 },
    state: "claimed",
  });
  expect(Date.parse(answer.authority.expiresAt)).toBeLessThanOrEqual(Date.parse(payload.expiresAt));
  const state = await f.deps.core.db.withTenant(f.actor(), (tx) =>
    tx.execute(sql`
 select attempt_id,attempt_state,attempt_generation,key_ref,manifest from app.session_artifact_transfers where id=${payload.transferId}`),
  );
  expect(state.rows).toEqual([
    {
      attempt_id: answer.authority.attemptId,
      attempt_state: "claimed",
      attempt_generation: 1,
      key_ref: null,
      manifest: null,
    },
  ]);
  await discard(payload.transferId);
});

async function discard(id: string) {
  f.peer.ack(id, false, "cancelled");
  await deviceBarrier(f.peer);
}
it("requires the original device and exact command and refuses a changed selection before any host read", async () => {
  const { payload } = await sent();
  const id = payload.transferId;
  const route = path(id);
  expect((await f.owner.client.request("POST", route, payload)).status).toBe(401);
  const sibling = await pairDevice(f.stack, f.admin, "Another registered device");
  const delegated = await FakeDevice.exchange(f.stack.baseUrl, sibling.token);
  const check = (value: string) =>
    f.admin.request("POST", route, payload, {
      noCookies: true,
      headers: { authorization: `Bearer ${value}` },
    });
  expect((await check(delegated)).status).toBe(404);
  expect((await f.admin.request("DELETE", `/api/v1/devices/${sibling.deviceId}`)).status).toBe(200);
  expect((await check(delegated)).status).toBe(401);
  const su = new pg.Client({ connectionString: f.stack.db.superuserUrl });
  await su.connect();
  try {
    const member = await invite(f.stack, f.admin, "reader-b@example.test", "Reader B", "developer");
    await moveToNewOrganization(su, member.userId, "developer");
    const peer = await pairDevice(f.stack, member.client, "Other workspace");
    const other = await FakeDevice.exchange(f.stack.baseUrl, peer.token);
    expect((await check(other)).status).toBe(404);
  } finally {
    await su.end();
  }
  for (const change of [
    { sessionId: randomUUID() },
    { checkoutGeneration: randomUUID() },
    { selectionIdentity: "c".repeat(43) },
    { policyRevision: 3 },
    { transferId: randomUUID() },
  ]) {
    const rejected = await claim({ ...payload, ...change });
    expect(rejected.status).toBe(404);
    expect(rejected.headers.get("cache-control")).toBe("no-store");
  }
  expect((await request(id, { ...payload, path: "results.txt" })).status).toBe(400);
  const res = await f.deps.core.db.withTenant(f.actor(), (tx) =>
    tx.execute(sql`select attempt_state,attempt_id from app.session_artifact_transfers where id=${id}`),
  );
  expect(res.rows).toEqual([{ attempt_state: "reserved", attempt_id: null }]);
  await deviceBarrier(f.peer);
  expect(f.peer.frames.some((frame) => frame.type === "session.files.query")).toBe(false);
  expect((await claim(payload)).status).toBe(200);
  await discard(id);
  expect((await claim(payload)).status).toBe(404);
});
it("does not extend an expired operation or silently move it to a replacement checkout", async () => {
  const { payload: short } = await sent(3500);
  expect((await claim(short)).status).toBe(200);
  await eventually(async () => Date.now() >= Date.parse(short.expiresAt));
  expect((await claim(short)).status).toBe(400);
  await discard(short.transferId);
  const { payload } = await sent();
  expect((await claim(payload)).status).toBe(200);
  await f.reconnect(randomUUID());
  expect((await claim(payload)).status).toBe(404);
  await f.reconnect();
}, 30000);
it("rechecks the original publication policy after a valid claim", async () => {
  const { payload } = await sent();
  expect((await claim(payload)).status).toBe(200);
  const changed = await f.admin.request("PUT", "/api/v1/work-zone-policy", {
    artifactStorageMode: "disabled",
    expectedArtifactPolicyRevision: 2,
  });
  expect(changed.status).toBe(200);
  expect((await claim(payload)).status).toBe(404);
  const restored = await f.admin.request("PUT", "/api/v1/work-zone-policy", {
    artifactStorageMode: "encrypted_only",
    expectedArtifactPolicyRevision: 3,
  });
  expect(restored.status).toBe(200);
  expect((await claim(payload)).status).toBe(404);
});
