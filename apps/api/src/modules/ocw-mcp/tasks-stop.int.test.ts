import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { keysTask } from "../../testing-keys";
import { workspaceFixture } from "../../testing-ocw-mcp";
import { seedTurn } from "../../testing-tool-approvals";

const setup = workspaceFixture();
it("uses the member stop path once under contention and rejects changed requests or grants", async () => {
  const { f, id, dispatch, client, link, task } = await setup();

  const taskId = await task(),
    other = await task();
  const requestId = randomUUID(),
    call = { op: "stop", taskId, requestId };
  const targets = [
    { kind: "task" as const, id: taskId },
    { kind: "task" as const, id: other },
    { kind: "conversation" as const, id },
  ];
  const actor = client(targets);
  expect(await dispatch("tasks", call, client(targets, undefined, ["tasks:read"]))).toEqual({
    status: "denied",
  });
  const replies = await Promise.all([dispatch("tasks", call, actor), dispatch("tasks", call, actor)]);
  expect(replies[0]).toMatchObject({
    status: "ok",
    result: { op: "stop", task: { taskId, state: "stopped" } },
  });
  expect(replies[1]).toEqual(replies[0]);
  expect(await dispatch("tasks", { ...call, taskId: other }, actor)).toEqual({ status: "conflict" });
  expect(
    await dispatch("tasks", call, client(targets, undefined, undefined, { ...link, revision: 2 })),
  ).toEqual({ status: "conflict" });
  expect(
    (
      await f.su.query(
        "select count(*) n from app.audit_events where action='bot.task_stopped' and resource_id=$1",
        [taskId],
      )
    ).rows[0].n,
  ).toBe("1");
  const receipt = (
    await f.su.query("select * from app.mcp_call_receipts where invocation_id=$1", [requestId])
  ).rows;
  expect(receipt).toHaveLength(1);
  expect(receipt[0]).toMatchObject({ status: "committed", result_id: taskId, user_id: f.samId });
  expect(JSON.stringify(receipt)).not.toContain("Synthetic task");
  await f.su.query("update app.bot_tasks set requester_user_id=$1 where id=$2", [f.luisId, taskId]);
  expect(await dispatch("tasks", call, actor)).toEqual({ status: "denied" });
  await f.su.query("update app.bot_tasks set status='done',outcome='done',finished_at=now() where id=$1", [
    other,
  ]);
  expect(await dispatch("tasks", { ...call, taskId: other, requestId: randomUUID() }, actor)).toMatchObject({
    status: "ok",
    result: { task: { state: "done" } },
  });
});
it("a reader alone cannot stop an unrelated member's personal task", async () => {
  const { f, dispatch, id, client, add } = await setup();
  await add(f.luisId);
  const taskId = await keysTask(f, await seedTurn(f, { conversationId: id, conversationKind: "channel" }));
  const viewer = client(
    [
      { kind: "conversation", id },
      { kind: "task", id: taskId },
    ],
    f.luisId,
  );
  expect(await dispatch("tasks", { op: "inspect", taskId }, viewer)).toMatchObject({ status: "ok" });
  expect(await dispatch("tasks", { op: "stop", taskId, requestId: randomUUID() }, viewer)).toEqual({
    status: "denied",
  });
  expect((await f.su.query("select status from app.bot_tasks where id=$1", [taskId])).rows[0].status).toBe(
    "running",
  );
});
