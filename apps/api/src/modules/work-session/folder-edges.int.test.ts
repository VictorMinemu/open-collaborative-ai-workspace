import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { type SnapshotStack, snapshotStack } from "../local-folders/testing-snapshot";

let f: SnapshotStack;
let binding: Awaited<ReturnType<SnapshotStack["bind"]>>;
beforeAll(async () => {
  f = await snapshotStack({ shared: true });
  binding = await f.bind();
  const { start, session, intent } = binding;
  const grant = "execution/" + start.id + "/grant";
  expect((await f.post(grant, { generation: binding.execution })).ok).toBe(false);
  expect((await f.server(grant, { generation: { ...binding.execution, ownerId: randomUUID() } })).ok).toBe(
    false,
  );
  const permit = await f.server(grant, { generation: binding.execution });
  expect(permit.status).toBe(200);
  expect(await permit.json()).toMatchObject({
    generation: binding.execution,
    runtime: intent.runtime,
    model: intent.model,
  });
  f.host.ack(start.id);
  f.host.event(session, {
    type: "session.started",
    runtime: "codex",
    runtimeSessionId: randomUUID(),
    model: intent.model,
    permissionMode: "default",
  });
  f.host.event(session, { type: "session.state", status: "idle" });
  await eventually(
    async () =>
      (await f.seed.query("select status from app.work_sessions where id=$1", [session])).rows[0].status ===
      "idle",
  );
}, 240000);
afterAll(async () => {
  await f?.close();
});

it("blocks ordinary attachment uploads, prompt files, external controls and direct diffs on a reserved session", async () => {
  const { session } = binding;
  const path = `/api/v1/work-sessions/${session}`;
  const conversation = (
    await f.seed.query("select conversation_id from app.work_sessions where id=$1", [session])
  ).rows[0].conversation_id;
  for (const user of [f.owner, f.admin, f.operator.client]) {
    const up = await user.request("POST", `/api/v1/conversations/${conversation}/attachments`, {
      filename: "sample.txt",
      contentType: "text/plain",
      size: 50,
    });
    expect(up.status).toBe(404);
    expect((await user.request("GET", path + "/diff")).status).toBe(404);
  }
  expect(
    (await f.owner.request("POST", path + "/prompts", { body: "See file", attachmentIds: [randomUUID()] }))
      .status,
  ).toBe(409);
  expect((await f.owner.request("PATCH", path + "/settings", { permissionMode: "fullAccess" })).status).toBe(
    409,
  );
  expect(
    (await f.seed.query("select id from app.attachments where conversation_id=$1", [conversation])).rows,
  ).toHaveLength(0);
  expect(
    (await f.seed.query("select id from app.bot_work_session_files where work_session_id=$1", [session]))
      .rows,
  ).toHaveLength(0);
  expect(f.host.pending("diff.request")).toHaveLength(0);
}, 45000);

it("allows the owner's one-time decision only for the same running generation and refuses late authority", async () => {
  const { session, execution } = binding;
  const path = `/api/v1/work-sessions/${session}`;
  const reply = await f.owner.request("POST", path + "/prompts", { body: "Check this update." });
  expect(reply.status).toBe(200);
  const command = await f.host.command("prompt", session);
  f.host.ack(command.id);
  f.host.event(session, { type: "prompt.started", promptId: reply.body!.id });
  const ask = async () => {
    const approvalId = randomUUID();
    f.host.emitApproval(session, { approvalId, tool: "Edit", paths: ["synthetic.txt"] });
    await eventually(
      async () =>
        (await f.seed.query("select status from app.work_approvals where id=$1", [approvalId])).rows[0]
          ?.status === "pending",
    );
    return { approvalId, url: `${path}/approvals/${approvalId}` };
  };
  const first = await ask();
  for (const user of [f.admin, f.operator.client])
    expect((await user.request("POST", first.url, { decision: "once" })).status).toBe(403);
  expect((await f.owner.request("POST", first.url, { decision: "session" })).status).toBe(409);
  expect((await f.owner.request("POST", first.url, { decision: "once" })).status).toBe(200);
  const resolved = await f.host.command("approval.resolve", session);
  expect(resolved.payload).toMatchObject({
    approvalId: first.approvalId,
    decision: "once",
    folderGeneration: execution,
  });
  f.host.ack(resolved.id);
  expect((await f.owner.request("POST", first.url, { decision: "once" })).status).toBe(409);
  const next = await ask();
  const audit = (
    await f.seed.query("select metadata from app.audit_events where resource_id=$1", [next.approvalId])
  ).rows;
  expect(JSON.stringify(audit)).not.toContain("synthetic.txt");
  await f.seed.query(
    "update app.local_folder_leases set phase='closing',closing_at=now(),stop_id=uuidv7() where preparation_id=$1",
    [execution.preparationId],
  );
  expect((await f.owner.request("POST", next.url, { decision: "once" })).status).toBe(409);
  expect(f.host.pending("approval.resolve")).toHaveLength(0);
}, 60000);
