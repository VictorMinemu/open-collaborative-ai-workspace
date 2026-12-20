import { randomUUID } from "node:crypto";
import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { api } from "./api";
import { backgroundKey, invalidateHelperDecision } from "./background-keys";
import { helperStopId, stopTaskHelper } from "./task-queries";

it("refreshes only task details containing this decision and belonging to this signed-in viewer", async () => {
  const qc = new QueryClient(),
    viewer = randomUUID(),
    agentId = randomUUID(),
    approvalId = randomUUID();
  const keys = [
    backgroundKey(viewer, agentId, "tasks", "A"),
    backgroundKey(viewer, agentId, "tasks", "B"),
    backgroundKey(viewer, agentId, "missions"),
    backgroundKey(randomUUID(), agentId, "tasks", "A"),
  ];
  for (const [i, k] of keys.entries())
    qc.setQueryData(k, { helpers: [{ approvalId: i === 1 ? randomUUID() : approvalId }] });
  await invalidateHelperDecision(qc, viewer, approvalId);
  expect(keys.map((k) => qc.getQueryState(k)?.isInvalidated)).toEqual([true, false, false, false]);
  qc.clear();
});
it("binds one stop to one task, one helper and one fresh idempotency key", async () => {
  const taskId = randomUUID(),
    helperId = randomUUID(),
    requestId = helperStopId(helperId);
  expect(helperStopId(helperId, requestId)).toEqual(requestId);
  expect(helperStopId(randomUUID(), requestId).requestId).not.toBe(requestId.requestId);
  const post = vi.spyOn(api, "post").mockResolvedValue({ ok: true, helperId, status: "stopped" });
  try {
    expect(await stopTaskHelper(taskId, requestId)).toMatchObject({ helperId, status: "stopped" });
    expect(post).toHaveBeenCalledWith(
      `/api/v1/bot-tasks/${taskId}/helpers/${helperId}/stop`,
      expect.objectContaining({ body: { requestId: requestId.requestId } }),
    );
    post.mockResolvedValue({ ok: true, helperId: randomUUID(), status: "stopped" });
    await expect(stopTaskHelper(taskId, requestId)).rejects.toThrow();
    post.mockResolvedValue({ ok: false, code: "stopped" });
    await expect(stopTaskHelper(taskId, requestId)).rejects.toThrow("This task has stopped.");
  } finally {
    post.mockRestore();
  }
});
