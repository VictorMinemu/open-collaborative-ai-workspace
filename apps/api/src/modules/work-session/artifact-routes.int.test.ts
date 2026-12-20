import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, SessionArtifactTransferStatus } from "@ocw/contracts";
import { workSessions } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { artifactFixture } from "../../testing-artifacts";
import { eventually } from "../../testing-device";

let f: Awaited<ReturnType<typeof artifactFixture>>;
let revision = 1;
const route = () => `/api/v1/work-sessions/${f.sessionId}/artifacts`;
async function policy(mode: "encrypted_only" | "enabled" | "disabled") {
  const response = await f.admin.request("PUT", "/api/v1/work-zone-policy", {
    artifactStorageMode: mode,
    expectedArtifactPolicyRevision: revision,
  });
  expect(response.status).toBe(200);
  revision++;
}
beforeAll(async () => {
  f = await artifactFixture({ sessionArtifacts: true });
  await policy("encrypted_only");
  // Keep the outbox pending in the HTTP suite. The command suite uses real device delivery.
  vi.spyOn(f.deps.hub, "requestFlush").mockResolvedValue(undefined);
}, 180000);
afterAll(async () => {
  vi.restoreAllMocks();
  await f?.close();
});

type Choice = Awaited<ReturnType<typeof f.select>>[number];
async function submit(choice: Choice, during?: () => Promise<void>) {
  let finished = false;
  const request = f.owner.client.request("POST", route(), choice.request).finally(() => {
    finished = true;
  });
  await eventually(
    async () => finished || f.peer.frames.some((frame) => frame.type === "session.files.query"),
  );
  return finished ? request : f.answer(request, [choice.file], during);
}

async function inventory() {
  return f.deps.core.db.withTenant(
    f.actor(),
    async (tx) =>
      (
        await tx.execute(sql`
   select t.id, t.command_id, c.kind, t.status, t.failure, c.status as command_status, c.error, c.device_id, c.work_session_id
   from app.session_artifact_transfers t left join app.device_commands c on t.command_id=c.id
   where t.work_session_id=${f.sessionId} order by t.id
 `)
      ).rows,
  );
}

it("reserves one explicit selection and binds one device command on retry", async () => {
  const choice = (await f.select())[0]!;
  const first = await submit(choice);
  expect(first.status).toBe(202);
  expect(first.headers.get("cache-control")).toContain("no-store");
  const result = SessionArtifactTransferStatus.parse(first.body);
  expect(result).toEqual({
    status: "pending",
    transferId: expect.any(String),
    expiresAt: choice.file.expiresAt,
  });
  const retry = await submit(choice);
  expect(retry.status).toBe(202);
  expect(retry.body).toEqual(first.body);
  const poll = await f.owner.client.request("GET", `${route()}/transfers/${result.transferId}`);
  expect(poll.status).toBe(200);
  expect(poll.headers.get("cache-control")).toContain("no-store");
  expect(poll.body).toEqual(first.body);
  expect(await inventory()).toEqual([
    {
      id: result.transferId,
      command_id: result.transferId,
      kind: "session.artifact.publish",
      status: "pending",
      failure: null,
      command_status: "pending",
      error: null,
      device_id: f.group.deviceId,
      work_session_id: f.sessionId,
    },
  ]);
}, 30000);

it("converges two simultaneous clicks after commit and rejects an altered operation", async () => {
  const before = (await inventory()).length;
  const [one, two] = await f.select();
  const click = () => f.answer(f.owner.client.request("POST", route(), one!.request), [one!.file]);
  const [a, b] = await Promise.all([click(), click()]);
  expect([a.status, b.status]).toEqual([202, 202]);
  expect(a.body).toEqual(b.body);
  const altered = await submit({
    ...two!,
    request: { ...two!.request, operationId: one!.request.operationId },
  });
  expect(altered.status).toBe(409);
  expect(altered.body?.error).toMatchObject({ code: "artifact_operation_changed" });
  expect(await inventory()).toHaveLength(before + 1);
  const transfer = String(a.body?.transferId);
  const again = await f.deps.core.db.withTenant(f.actor(), (tx) =>
    tx.execute(sql`select app.bind_session_artifact_command(${transfer}) as bound`),
  );
  expect(again.rows).toEqual([{ bound: false }]);
}, 30000);

it("keeps the transfer private even from recipients, the host, an admin and a different tenant", async () => {
  const choice = (await f.select())[0]!;
  const request = await submit(choice);
  expect(request.status).toBe(202);
  const path = `${route()}/transfers/${request.body?.transferId}`;
  for (const client of [
    f.collaborator.client,
    f.preview.client,
    f.host.client,
    f.admin,
    f.group.outsider.client,
  ]) {
    const response = await client.request("GET", path);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.body).toEqual({ error: { code: "not_found", message: "Session artifact unavailable" } });
  }
  expect((await f.owner.client.request("GET", path.replace(f.sessionId, randomUUID()))).status).toBe(404);
  expect((await f.owner.client.request("GET", path, undefined, { noCookies: true })).status).toBe(401);
  expect((await f.owner.client.request("POST", route(), choice.request, { noCookies: true })).status).toBe(
    401,
  );
});

it("rejects unavailable protection, malformed requests and unauthorized users before a host request", async () => {
  const before = await inventory();
  const { request } = (await f.select())[0]!;
  const client = f.owner.client;
  for (const body of [
    { ...request, path: "private-synthetic-name.md" },
    { ...request, sensitive: false },
    { ...request, policyRevision: undefined },
    { ...request, protectedStorage: true },
    { ...request, recipientIds: [] },
    { ...request, recipientIds: [f.preview.userId, f.preview.userId.toUpperCase()] },
  ]) {
    const response = await client.request("POST", route(), body);
    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).not.toContain("private-synthetic-name");
  }
  for (const recipient of [f.group.inactive, f.group.denied, f.group.outsider]) {
    expect(
      (await client.request("POST", route(), { ...request, recipientIds: [recipient.userId] })).status,
    ).toBe(404);
  }
  expect((await f.group.outsider.client.request("POST", route(), request)).status).toBe(404);
  expect((await f.collaborator.client.request("POST", route(), request)).status).toBe(404);
  const env = f.deps.core.env;
  const current = env.OCW_S3_PUBLIC_URL;
  try {
    env.OCW_S3_PUBLIC_URL = "http://127.0.0.1:9000";
    expect((await client.request("POST", route(), request)).status).toBe(404);
  } finally {
    env.OCW_S3_PUBLIC_URL = current;
  }
  expect(f.peer.frames.some((frame) => frame.type === "session.files.query")).toBe(false);
  expect(await inventory()).toEqual(before);
}, 30000);

it("persists a path-free refusal and no transfer after rolling back an enqueue", async () => {
  const before = await inventory();
  const choice = (await f.select())[0]!;
  const enqueue = f.deps.hub.enqueue.bind(f.deps.hub);
  const failing = vi.spyOn(f.deps.hub, "enqueue").mockImplementationOnce(async (tx, cmd) => {
    await enqueue(tx, cmd);
    throw new Error("Synthetic enqueue refusal");
  });
  try {
    const response = await submit(choice);
    expect(response.status).toBe(404);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(response.body)).not.toContain("Synthetic");
  } finally {
    failing.mockRestore();
  }
  expect(await inventory()).toEqual(before);
  const rows = await f.deps.core.db.withTenant(f.actor(), (tx) =>
    tx.execute(sql`
 select user_id,actor_id,session_id,device_id,resource_id,metadata,result from app.audit_events
 where action='work_session.artifact_request' and session_id=${f.sessionId} and actor_id=${f.owner.userId}
 order by occurred_at desc,id desc limit 1`),
  );
  expect(rows.rows).toEqual([
    {
      user_id: f.owner.userId,
      actor_id: f.owner.userId,
      device_id: f.group.deviceId,
      session_id: f.sessionId,
      resource_id: f.sessionId,
      metadata: {},
      result: "error",
    },
  ]);
});

it("rechecks recipients and storage policy across validation and denies a restricted checkout", async () => {
  // Exercise retirement even when this test runs without the earlier reservations.
  const [choice, existing] = await f.select();
  if (!choice || !existing) throw new Error("Two selections required");
  const pending = await submit(existing);
  expect(pending.status).toBe(202);
  const before = await inventory();
  expect(before).toContainEqual(
    expect.objectContaining({
      id: pending.body?.transferId,
      status: "pending",
      command_status: "pending",
    }),
  );
  let deny: string | undefined;
  try {
    const response = await submit(choice, async () => {
      const denied = await f.admin.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: f.preview.userId,
        permission: G.FILES_VIEW,
        effect: "deny",
      });
      expect(denied.status).toBe(200);
      deny = String(denied.body?.id);
    });
    expect(response.status).toBe(404);
  } finally {
    if (deny) await f.revoke(deny);
  }
  expect(await inventory()).toEqual(before);
  expect((await submit(choice, () => policy("enabled"))).status).toBe(409);
  // A policy revision closes both sides of every pending transfer. No new reservation is allowed.
  const retired = before.map((row) => ({
    ...row,
    status: "failed",
    failure: "policy_changed",
    command_status: "failed",
    error: "policy_changed",
  }));
  expect(await inventory()).toEqual(retired);
  await policy("disabled");
  expect((await f.owner.client.request("POST", route(), choice.request)).status).toBe(404);
  await policy("encrypted_only");
  const patch = (value: unknown) =>
    f.deps.core.db.withTenant(f.actor(), (tx) =>
      tx.execute(sql`
 update app.work_sessions set settings=${JSON.stringify(value)}::jsonb where id=${f.sessionId}`),
    );
  const [session] = await f.deps.core.db.withTenant(f.actor(), (tx) =>
    tx.select({ settings: workSessions.settings }).from(workSessions).where(eq(workSessions.id, f.sessionId)),
  );
  try {
    for (const restriction of [{ sensitive: true }, { relayOnly: true }, { serverPersistence: false }]) {
      await patch({ ...session!.settings, ...restriction });
      expect((await f.owner.client.request("POST", route(), choice.request)).status).toBe(404);
    }
  } finally {
    await patch(session!.settings);
  }
  expect(f.peer.frames.some((frame) => frame.type === "session.files.query")).toBe(false);
  expect(await inventory()).toEqual(retired);
  expect(f.storage?.counts.puts).toBe(0);
}, 30000);

it("refuses a seven-day confirmation sent after retention goes up without touching the host", async () => {
  const retention = async (days: number) => {
    const response = await f.admin.request("PUT", "/api/v1/work-zone-policy", {
      artifactRetentionDays: days,
      expectedArtifactPolicyRevision: revision,
    });
    expect(response.status).toBe(200);
    revision++;
  };
  await retention(7);
  const choice = (await f.select())[0]!;
  const reviewed = await f.owner.client.request("GET", `${route()}?sharing=true`);
  expect(reviewed.body?.sharing).toMatchObject({ retentionDays: 7, policyRevision: revision });
  const before = await inventory();
  await retention(90);
  let contacted = false;
  const stale = await submit(choice, async () => {
    contacted = true;
  });
  expect(stale.status).toBe(409);
  expect(stale.body?.error).toMatchObject({ code: "artifact_policy_changed" });
  expect(contacted).toBe(false);
  expect(await inventory()).toEqual(before);
}, 30000);
