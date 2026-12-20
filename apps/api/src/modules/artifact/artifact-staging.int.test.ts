import { createHash, randomUUID } from "node:crypto";
import {
  RUNTIME_ARTIFACT_ROUTE,
  SessionArtifactClaim,
  type SessionArtifactManifest,
  SessionArtifactUploadInstruction,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { encryptArtifact } from "../../testing-artifact-storage";
import { artifactFixture } from "../../testing-artifacts";
import { FakeDevice } from "../../testing-device";
import type { DeviceReplicas } from "../../testing-device-replicas";
import { deviceBarrier } from "../../testing-work-session-core";
import { sessionArtifactAad } from "./session-storage";

let f: Awaited<ReturnType<typeof artifactFixture>>;
let token: string;
beforeAll(async () => {
  f = await artifactFixture({ sessionArtifacts: true, replicas: true });
  const change = await f.admin.request("PUT", "/api/v1/work-zone-policy", {
    artifactStorageMode: "encrypted_only",
    expectedArtifactPolicyRevision: 1,
  });
  expect(change.status).toBe(200);
  token = await FakeDevice.exchange(f.stack.baseUrl, f.group.token);
}, 180000);
afterAll(async () => {
  await f?.close();
});

const text = Buffer.from("# Summary\nReady for review.\n");
const manifest: SessionArtifactManifest = {
  contentType: "text/markdown",
  sizeBytes: text.length,
  sha256: createHash("sha256").update(text).digest("hex"),
  policyRevision: 2,
  checks: "passed",
};

function post(id: string, action: string, body: unknown, replica = false) {
  const base = replica ? (f.stack as DeviceReplicas).peer.baseUrl : f.stack.baseUrl;
  return fetch(`${base}${RUNTIME_ARTIFACT_ROUTE}/${id}/${action}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });
}
const pending = new Set<string>();
afterEach(async () => {
  for (const id of pending) await release(id);
});
async function publish() {
  const [item] = await f.select(f.owner, 120000);
  if (!item) throw new Error("Missing fixture entry");
  const root = `/api/v1/work-sessions/${f.sessionId}/artifacts`;
  const created = await f.answer(f.remote!.request("POST", root, item.request), [item.file]);
  expect(created.status).toBe(202);
  const { id, payload } = await f.answer(f.peer.artifactCommand(f.sessionId), [item.file]);
  pending.add(id);
  expect(id).toBe(created.body?.transferId);
  return { id, claim: () => post(id, "claim", payload) };
}
async function reserve() {
  const started = await publish();
  const answer = await started.claim();
  expect(answer.status).toBe(200);
  const granted = SessionArtifactClaim.parse(await answer.json());
  expect(granted.state).toBe("claimed");
  const { attemptId, stagingId } = granted.authority;
  const body = { attemptId, manifest };
  return {
    ...started,
    attemptId,
    stagingId,
    body,
    expires: Date.parse(granted.authority.expiresAt),
    issue: (replica = false) => post(started.id, "upload", body, replica),
  };
}
async function release(id: string) {
  f.peer.ack(id, false, "cancelled");
  pending.delete(id);
  await deviceBarrier(f.peer);
}
async function inspect(id: string) {
  const record = await f.deps.core.db.withTenant(f.actor(), (tx) =>
    tx.execute<{
      attempt_state: string;
      generation: number;
      stages: number;
      keys: number;
      covered: boolean;
      deadline: string;
      stored: boolean;
    }>(sql`
   select t.attempt_state,t.attempt_generation as generation,
   (select count(*)::int from app.session_artifact_cleanup q where q.transfer_id=t.id) stages,
   (select count(*)::int from app.secrets s where s.id=t.key_ref and s.kind='session_artifact_key' and s.created_by=t.actor_id) keys,
   exists(select from app.session_artifact_cleanup q where q.transfer_id=t.id and q.kind='staging'
       and q.object_id=t.staging_id and q.deleted_at is null and q.claim_id is null
       and q.due_at>=t.upload_until and t.upload_until<=t.expires_at) covered,
   t.upload_until as deadline,t.manifest is not null as stored
   from app.session_artifact_transfers t where t.id=${id}`),
  );
  expect(record.rows).toHaveLength(1);
  return record.rows[0]!;
}
async function checked(r: Response) {
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toBe("no-store");
  const parsed = SessionArtifactUploadInstruction.safeParse(await r.json());
  if (!parsed.success) throw new Error("Expected one bounded staging instruction");
  return parsed.data;
}

it("commits a single staging object and cleanup before signing on either API instance", async () => {
  const entry = await reserve();
  const { id, attemptId, stagingId, issue, expires } = entry;
  const [a, b] = await Promise.all([issue().then(checked), issue(true).then(checked)]);
  expect(a.key === b.key).toBe(true);
  for (const value of [a, b]) {
    expect(value.attemptId).toBe(attemptId);
    expect(value.transferId).toBe(id);
    expect(value.stagingId).toBe(stagingId);
    expect(value.sessionId).toBe(f.sessionId);
    expect(value.manifest).toEqual(manifest);
    expect(Date.parse(value.expiresAt)).toBeLessThanOrEqual(expires);
    expect(value.headers).toEqual({
      "content-type": "application/octet-stream",
      "content-length": String(text.length + 29),
    });
    const target = new URL(value.url);
    expect(target.origin === f.storage!.origin).toBe(true);
    expect(
      target.pathname === `/${f.storage!.env.OCW_S3_BUCKET}/session-artifacts/staging/${stagingId}`,
    ).toBe(true);
  }
  const saved = await inspect(id);
  expect(saved).toMatchObject({
    attempt_state: "uploading",
    generation: 1,
    keys: 1,
    stages: 2,
    covered: true,
    stored: true,
  });
  expect(Date.parse(a.expiresAt)).toBeLessThanOrEqual(new Date(saved.deadline).getTime());
  const key = Buffer.from(a.key, "base64");
  try {
    const bytes = encryptArtifact(
      key,
      sessionArtifactAad({
        organizationId: f.actor().organizationId,
        sessionId: f.sessionId,
        transferId: id,
        sizeBytes: text.length,
        sha256: manifest.sha256,
      }),
      text,
    );
    expect(await f.storage!.put(a.url, bytes, a.headers["content-type"])).toBe(200);
  } finally {
    key.fill(0);
  }
  const state = SessionArtifactClaim.parse(await (await entry.claim()).json());
  expect(state.state).toBe("uploading");
  expect(state.authority.attemptId).toBe(attemptId);
  expect("manifest" in state && state.manifest).toEqual(manifest);
  await release(id);
  expect((await issue()).status).toBe(404);
});

it("rejects a divergent manifest, destination or attempt without replacing a previously bound key", async () => {
  const { id, body, issue } = await reserve();
  for (const altered of [{ contentType: "text/plain" }, { policyRevision: 3 }]) {
    expect((await post(id, "upload", { ...body, manifest: { ...manifest, ...altered } })).status).toBe(404);
  }
  for (const altered of [
    { ...body, url: "https://example.test" },
    { ...body, manifest: { ...manifest, sizeBytes: 1048577 } },
    { ...body, manifest: { ...manifest, checks: "pending" } },
  ]) {
    expect((await post(id, "upload", altered)).status).toBe(400);
  }
  expect((await post(id, "upload", { ...body, attemptId: randomUUID() })).status).toBe(404);
  expect(await inspect(id)).toMatchObject({ attempt_state: "claimed", keys: 0, stored: false });
  await checked(await issue());
  const current = await inspect(id);
  for (const altered of [
    { sizeBytes: text.length + 1 },
    { sha256: "c".repeat(64) },
    { contentType: "text/plain" },
    { policyRevision: 3 },
  ]) {
    expect((await post(id, "upload", { ...body, manifest: { ...manifest, ...altered } }, true)).status).toBe(
      404,
    );
  }
  expect(await inspect(id)).toEqual(current);
  await release(id);
});

it("recovers an interrupted issuance on the peer only with the committed manifest and deadline", async () => {
  const { id, issue } = await reserve();
  let committed = false;
  const interrupted = vi.spyOn(f.deps.core.secrets, "revealSealed").mockImplementationOnce(async () => {
    const saved = await inspect(id);
    committed = saved.covered && saved.stored && saved.keys === 1;
    throw new Error("Synthetic unavailable signer");
  });
  try {
    const lost = await issue();
    expect(lost.status).toBe(503);
    expect((await lost.text()).includes("Synthetic")).toBe(false);
    expect(committed).toBe(true);
  } finally {
    interrupted.mockRestore();
  }
  const prior = await inspect(id);
  const replacement = await checked(await issue(true));
  expect(Date.parse(replacement.expiresAt)).toBeLessThanOrEqual(new Date(prior.deadline).getTime());
  expect(await inspect(id)).toEqual(prior);
  await release(id);
});

it("accounts for active transfers across replicas without allocating a third key", async () => {
  const first = await reserve();
  const second = await reserve();
  const waiting = await publish();
  expect((await waiting.claim()).status).toBe(404);
  expect(await inspect(waiting.id)).toMatchObject({ attempt_state: "reserved", keys: 0, generation: 0 });
  expect((await second.claim()).status).toBe(200);
  await release(first.id);
  expect((await waiting.claim()).status).toBe(200);
});
