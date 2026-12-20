import { randomUUID } from "node:crypto";
import type { FolderExecution, FolderExecutionPermit } from "@ocw/contracts";
import { expect, it } from "vitest";
import { FolderDispatch, folderFrame } from "./dispatch.js";
import { fenceKey } from "./stage.js";
import { stageFixture } from "./stage-fixture.js";

async function fixture() {
  const f = await stageFixture();
  await f.stages.materialize(f.grant);
  const generation: FolderExecution = { ...f.grant.generation, phase: "execution", sessionId: randomUUID() };
  const permit: FolderExecutionPermit = {
    generation,
    runtime: f.grant.runtime,
    model: f.grant.model,
    deadline: new Date(Date.now() + 30000).toISOString(),
  };
  const frame = {
    type: "command" as const,
    id: randomUUID(),
    sessionId: generation.sessionId,
    kind: "session.start" as const,
    payload: {
      folderGeneration: generation,
      folderDeadline: permit.deadline,
      runtime: permit.runtime,
      model: permit.model,
      projectLocalId: `folder:${generation.preparationId}`,
      permissionMode: "default",
      account: {
        kind: "proxy",
        provider: "chatgpt",
        accountId: randomUUID(),
        label: "Synthetic",
        token: "synthetic-value-for-fixture",
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
      },
    },
  };
  return { ...f, generation, permit, frame };
}

it("keeps the private project outside the ordinary registry and validates the server's independent command grant at use", async () => {
  const { stages, frame, generation, permit } = await fixture();
  const gate = new FolderDispatch(stages);
  const received: string[] = [];
  const bound = await gate.authorize(frame, async (id, g) => {
    received.push(id);
    expect(g).toEqual(generation);
    return permit;
  });
  expect(received).toEqual([frame.id]);
  expect(bound.generation).toEqual(generation);
  expect(bound.root).toBe(await stages.verifiedTree(generation));
  await bound.assertCurrent();
  const control = {
    ...frame,
    id: randomUUID(),
    kind: "interrupt" as const,
    payload: { folderGeneration: generation, folderDeadline: permit.deadline },
  };
  await expect(new FolderDispatch(stages).authorize(control, async () => permit)).rejects.toThrow();
  const repeat = await gate.authorize(control, async () => permit);
  expect(repeat).toBe(bound);
  await stages.fenceFirst(generation);
  await expect(bound.assertCurrent()).rejects.toThrow();
  await expect(gate.authorize(frame, async () => permit)).rejects.toThrow();
  await bound.release();
});

it("refuses a missing, stale or cross-device grant, raw account, browser, project substitution and late control", async () => {
  const { stages, frame, generation, permit } = await fixture();
  const gate = new FolderDispatch(stages);
  expect(folderFrame(frame)).toBe(true);
  expect(folderFrame({ ...frame, payload: { projectLocalId: frame.payload.projectLocalId } })).toBe(true);
  expect(folderFrame({ ...frame, payload: { projectLocalId: "repo:normal" } })).toBe(false);
  for (const wrong of [
    { generation: 2 },
    { serviceDeviceId: randomUUID() },
    { ownerId: randomUUID() },
    { sessionId: randomUUID() },
    { organizationId: randomUUID() },
  ]) {
    await expect(
      gate.authorize(frame, async () => ({ ...permit, generation: { ...generation, ...wrong } })),
    ).rejects.toThrow();
  }
  for (const change of [
    { browser: {} },
    { sessionTools: {} },
    { worktree: true },
    { account: { kind: "token" } },
    { account: null },
    { permissionMode: "fullAccess" },
    { projectLocalId: "repo:other" },
    { folderGeneration: null },
    { folderDeadline: new Date(1).toISOString() },
  ])
    await expect(
      gate.authorize({ ...frame, payload: { ...frame.payload, ...change } }, async () => permit),
    ).rejects.toThrow();
  await expect(gate.authorize(frame, async () => null)).rejects.toThrow();
  await expect(
    gate.authorize(frame, async () => ({ ...permit, deadline: new Date(1).toISOString() })),
  ).rejects.toThrow();
  expect((await stages.fence.read(fenceKey(generation)))?.status).toBe("active");
  const bound = await gate.authorize(frame, async () => permit);
  await expect(
    gate.authorize({ ...frame, id: randomUUID(), kind: "session.file.write" }, async () => permit),
  ).rejects.toThrow();
  await expect(
    gate.authorize(
      {
        ...frame,
        id: randomUUID(),
        kind: "approval.resolve",
        payload: { decision: "session", folderGeneration: generation, folderDeadline: permit.deadline },
      },
      async () => permit,
    ),
  ).rejects.toThrow();
  await bound.release();
});

it("fails queued work when closing wins during the grant read, including a steer or a late resume", async () => {
  const { stages, frame, generation, permit } = await fixture();
  const dispatch = new FolderDispatch(stages);
  await expect(
    dispatch.authorize(
      { ...frame, payload: { ...frame.payload, resumeRuntimeSessionId: randomUUID() } },
      async () => permit,
    ),
  ).rejects.toThrow();
  const admitted = await dispatch.authorize(frame, async () => permit);
  try {
    const common = { folderGeneration: generation, folderDeadline: permit.deadline };
    const steer = {
      ...frame,
      id: randomUUID(),
      kind: "prompt" as const,
      payload: { ...common, promptId: randomUUID(), text: "Check changes", delivery: "steer" },
    };
    const requested = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<unknown>();
    const waiting = dispatch.authorize(steer, async () => {
      requested.resolve();
      return answer.promise;
    });
    await requested.promise;
    await stages.fenceFirst(generation);
    answer.resolve(permit);
    await expect(waiting).rejects.toThrow();
    await expect(
      dispatch.authorize(
        {
          ...frame,
          id: randomUUID(),
          kind: "approval.resolve",
          payload: { ...common, folderPromptId: randomUUID(), approvalId: randomUUID(), decision: "once" },
        },
        async () => permit,
      ),
    ).rejects.toThrow();
    await expect(
      admitted.renew({ ...permit, deadline: new Date(Date.now() + 60000).toISOString() }),
    ).rejects.toThrow();
  } finally {
    await admitted.release();
  }
});
