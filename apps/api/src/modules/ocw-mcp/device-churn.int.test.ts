import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { eventually, FakeDevice } from "../../testing-device";
import { deviceChanges } from "../../testing-device-change";
import { fixtureMcp, mcpFixture } from "../../testing-workspace-mcp";
import { workspaceHandoff } from "./testing-device-handoff";

const setup = mcpFixture();
it("bounds concurrency, drops stale socket generations and rechecks authority after a database wait", async () => {
  const { f, device, open, token } = setup();
  const lease = await open();
  const call = () => ({
    type: "workspace.mcp.call",
    ...lease,
    requestId: randomUUID(),
    call: { name: "whoami", arguments: {} },
  });
  const frames = Array.from({ length: 5 }, call);
  await f.su.query("begin");
  try {
    await f.su.query("select id from app.work_sessions where id=$1 for update", [lease.sessionId]);
    for (const frame of frames) device.send(frame);
    await eventually(async () =>
      device.frames.some((m) => m.type === "workspace.mcp.result" && m.requestId === frames[4]?.requestId),
    );
    const denied = await device.next((m) => m.requestId === frames[4]?.requestId);
    expect(denied.response).toEqual({ status: "unavailable" });
  } finally {
    await f.su.query("rollback");
  }
  for (const frame of frames.slice(0, 4)) {
    expect((await device.next((m) => m.requestId === frame.requestId)).response).toMatchObject({
      status: "ok",
      name: "whoami",
    });
  }
  await f.su.query("begin");
  try {
    await f.su.query("select id from app.work_sessions where id=$1 for update", [lease.sessionId]);
    device.send(call());
    await f.su.query(
      "update app.work_session_grants set revoked_at=now() where work_session_id=$1 and subject_id=$2",
      [lease.sessionId, f.samId],
    );
    await f.su.query("commit");
  } finally {
    await f.su.query("rollback");
  }
  const replacement = await FakeDevice.connect(f.stack.baseUrl, token, [lease.sessionId], {
    host: "service",
    workspaceMcp: fixtureMcp,
  });
  try {
    await eventually(async () => device.closed);
    replacement.send(frames[0]!);
    replacement.send(call());
    await eventually(
      async () =>
        (
          await f.su.query("select mcp_generation is null retired from app.work_sessions where id=$1", [
            lease.sessionId,
          ])
        ).rows[0]?.retired,
    );
    expect([...device.frames, ...replacement.frames].some((m) => m.type === "workspace.mcp.result")).toBe(
      false,
    );
  } finally {
    await replacement.close();
  }
});

describe("dispatch checks a signed workspace again before the operation", () => {
  const fixture = workspaceHandoff();
  it.each(deviceChanges)(
    "drops the held call on %s",
    async (change) => {
      const ctx = await fixture(change);
      const { device, gate, workspaceMcp } = ctx;
      const dispatch = workspaceMcp.dispatch.bind(workspaceMcp);
      const retain = vi.spyOn(ctx.workSession, "retainMcpSources");
      vi.spyOn(workspaceMcp, "dispatch").mockImplementationOnce((...args) =>
        gate.run(() => dispatch(...args)),
      );
      try {
        device.send(ctx.call());
        await gate.entered();
        await ctx.handoff();
        await ctx.finish();
        expect(retain).toHaveBeenCalledTimes(0);
        expect(await ctx.successes()).toBe(1);
      } finally {
        await ctx.close();
      }
    },
    30_000,
  );
});

describe("prepared workspace changes", () => {
  const fixture = workspaceHandoff();
  it.each(deviceChanges)(
    "checks again after the external scan on %s",
    async (change) => {
      const ctx = await fixture(change);
      try {
        const { device, gate, workSession } = ctx;
        const { memory, frame, state } = await ctx.proposal();
        const scan = memory.prescan.bind(memory);
        const retain = vi.spyOn(workSession, "retainMcpSources");
        vi.spyOn(memory, "prescan").mockImplementationOnce(async (...args) => {
          const result = await scan(...args);
          return gate.run(async () => result);
        });
        device.send(frame);
        await gate.entered();
        await ctx.handoff();
        await ctx.finish();
        expect(retain).not.toHaveBeenCalled();
        expect(await ctx.successes()).toBe(1);
        expect(await state()).toEqual({ proposals: 0, sources: 0 });
      } finally {
        await ctx.close();
      }
    },
    30_000,
  );
  it("commits one proposal and one retained source on a live link", async () => {
    const ctx = await fixture("reconnect", "live");
    try {
      const { device } = ctx;
      const { frame, state } = await ctx.proposal();
      device.send(frame);
      expect((await device.next((m) => m.requestId === frame.requestId)).response).toMatchObject({
        status: "ok",
        name: "memory",
        result: { op: "propose", state: "pending" },
      });
      expect(await ctx.successes()).toBe(2);
      expect(await state()).toEqual({ proposals: 1, sources: 1 });
    } finally {
      await ctx.close();
    }
  }, 30_000);
});
