import { randomUUID } from "node:crypto";
import { WorkspaceMcpCallFrame } from "@ocw/contracts";
import { expect, it } from "vitest";
import { mcpFixture } from "../../testing-workspace-mcp";

const setup = mcpFixture();
it("resolves the live prompter, device owner and explicit admin and refuses ambiguity, stale leases and revocation", async () => {
  const { f, open, ref, owner } = setup(),
    { core, workSession } = f.stack.built;
  const lease = await open();
  const resolve = (scope = lease, device = ref) =>
    core.db.withTenant({ organizationId: device.organizationId, userId: null }, (tx) =>
      workSession.resolveMcpPrincipal(tx, device, scope),
    );
  const current = await resolve();
  expect(current?.userId).toBe(f.samId);
  expect(current?.readers).toEqual([owner.userId, f.victorId, f.samId].sort());
  expect(current?.source).toMatchObject({
    kind: "device",
    deviceId: ref.deviceId,
    promptId: lease.promptId,
    generation: lease.generation,
  });
  for (const changed of [
    { generation: randomUUID() },
    { promptId: randomUUID() },
    { sessionId: randomUUID() },
  ])
    expect(await resolve({ ...lease, ...changed })).toBeNull();
  for (const changed of [{ ownerUserId: f.samId }, { deviceId: randomUUID() }, { organizationId: f.orgB }])
    expect(await resolve(lease, { ...ref, ...changed })).toBeNull();
  const base = {
    type: "workspace.mcp.call",
    requestId: randomUUID(),
    ...lease,
    call: { name: "whoami", arguments: {} },
  };
  expect(WorkspaceMcpCallFrame.safeParse(base).success).toBe(true);
  expect(WorkspaceMcpCallFrame.safeParse({ ...base, userId: f.victorId }).success).toBe(false);
  await f.su.query(
    "insert into app.work_prompts(organization_id,work_session_id,author_user_id,body,status,position,steered_into) values($1,$2,$3,'Test direction','completed',3,$4)",
    [f.orgA, lease.sessionId, f.victorId, lease.promptId],
  );
  expect(await resolve()).toBeNull();
  await f.su.query("update app.work_prompts set author_user_id=$2 where steered_into=$1", [
    lease.promptId,
    f.samId,
  ]);
  expect((await resolve())?.userId).toBe(f.samId);
  await f.su.query("update app.work_prompts set status='completed' where id=$1", [lease.promptId]);
  expect(await resolve()).toBeNull();
  await f.su.query("update app.work_prompts set status='running' where id=$1", [lease.promptId]);
  await f.su.query(
    "update app.work_session_grants set revoked_at=clock_timestamp() where work_session_id=$1 and subject_id=$2",
    [lease.sessionId, f.samId],
  );
  expect(await resolve()).toBeNull();
  const another = await open();
  expect(await resolve(another)).not.toBeNull();
  await f.su.query("update app.devices set revoked_at=clock_timestamp() where id=$1", [ref.deviceId]);
  expect(await resolve(another)).toBeNull();
});
