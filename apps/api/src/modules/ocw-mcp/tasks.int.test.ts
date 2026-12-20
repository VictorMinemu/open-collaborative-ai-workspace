import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { keysTask } from "../../testing-keys";
import { workspaceFixture } from "../../testing-ocw-mcp";
import { seedTurn } from "../../testing-tool-approvals";

const setup = workspaceFixture();
it("projects member task state without goals or a hidden conversation and binds every page", async () => {
  const { f, dispatch, id, client, task } = await setup();

  const one = await task(),
    two = await task();
  const hidden = await keysTask(f, await seedTurn(f));
  const list = { op: "list", conversationId: id, limit: 1 };
  const page = await dispatch("tasks", list);
  expect(page).toMatchObject({
    status: "ok",
    name: "tasks",
    result: { op: "list", items: [{ conversationId: id, state: "running" }], cursor: expect.any(String) },
  });
  if (page.status !== "ok" || page.name !== "tasks" || page.result.op !== "list" || !page.result.cursor)
    throw Error("Missing page");
  const next = await dispatch("tasks", { ...list, cursor: page.result.cursor });
  if (next.status !== "ok" || next.name !== "tasks" || next.result.op !== "list")
    throw Error("Missing next page");
  expect([...page.result.items, ...next.result.items].map((x) => x.taskId).sort()).toEqual([one, two].sort());
  expect(JSON.stringify([page, next])).not.toContain("Synthetic task");
  expect(await dispatch("tasks", { op: "inspect", taskId: one })).toEqual({
    status: "ok",
    name: "tasks",
    result: { op: "inspect", task: { taskId: one, conversationId: id, state: "running" } },
  });
  for (const taskId of [hidden, randomUUID()])
    expect(await dispatch("tasks", { op: "inspect", taskId })).toEqual({ status: "denied" });
  expect(await dispatch("tasks", { op: "list", conversationId: f.dm })).toEqual({ status: "denied" });
  expect(await dispatch("tasks", { op: "inspect", taskId: one }, client([]))).toEqual({ status: "denied" });
  const pick = client([
    { kind: "conversation", id },
    { kind: "task", id: one },
  ]);
  expect(await dispatch("tasks", list, pick)).toMatchObject({
    status: "ok",
    result: { items: [{ taskId: one }], cursor: null },
  });
  expect(await dispatch("tasks", list, client())).toMatchObject({
    status: "ok",
    result: { items: [], cursor: null },
  });
  const own = client([
    { kind: "conversation", id: f.dm },
    { kind: "task", id: hidden },
  ]);
  expect(await dispatch("tasks", { op: "inspect", taskId: hidden }, own)).toMatchObject({
    status: "ok",
    result: { task: { taskId: hidden } },
  });
});
