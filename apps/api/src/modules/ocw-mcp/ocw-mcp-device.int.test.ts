import { randomUUID } from "node:crypto";
import { WorkspaceMcpResultFrame } from "@ocw/contracts";
import { describe, expect, it, vi } from "vitest";
import { eventually } from "../../testing-device";
import { deviceChanges } from "../../testing-device-change";
import { mcpFixture } from "../../testing-workspace-mcp";
import { connectWithProject, pairDevice } from "../../testing-workzone";
import { workspaceHandoff } from "./testing-device-handoff";

const setup = mcpFixture();
it("answers a turn that was sent again with the id its device knows it by", async () => {
  const { device, open } = setup();
  const lease = await open();
  const promptId = lease.promptId.toUpperCase();
  expect(promptId).not.toBe(lease.promptId);
  for (const id of [promptId, lease.promptId]) {
    const requestId = randomUUID();
    const call = { name: "whoami", arguments: {} };
    device.send({ type: "workspace.mcp.call", ...lease, promptId: id, requestId, call });
    const answer = await device.next((m) => m.type === "workspace.mcp.result" && m.requestId === requestId);
    expect(answer).toMatchObject({ promptId: id, response: { status: "ok", name: "whoami" } });
  }
});

it("answers the specific paired socket with a correlated projection and never persists its payload", async () => {
  const { f, device, open } = setup();
  const lease = await open();
  const paired = await pairDevice(f.stack, f.victor, "Synthetic sibling");
  const { device: other } = await connectWithProject(f.stack, f.victor, paired.token, {
    name: "Other synthetic workspace",
    localId: randomUUID(),
  });
  try {
    const frame = {
      type: "workspace.mcp.call",
      ...lease,
      requestId: randomUUID(),
      call: { name: "whoami", arguments: {} },
    };
    other.send(frame);
    device.send({ ...frame, sessionId: randomUUID(), requestId: randomUUID() });
    device.send(frame);
    const answer = WorkspaceMcpResultFrame.parse(
      await device.next((m) => m.type === "workspace.mcp.result" && m.requestId === frame.requestId),
    );
    expect(answer).toMatchObject({
      type: "workspace.mcp.result",
      ...lease,
      requestId: frame.requestId,
      response: {
        status: "ok",
        name: "whoami",
        result: { memberId: f.samId, operations: expect.arrayContaining(["identity:read"]) },
      },
    });
    device.send(frame);
    device.event(lease.sessionId, {
      type: "prompt.completed",
      promptId: lease.promptId,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    await eventually(
      async () =>
        (
          await f.su.query("select mcp_generation is null retired from app.work_sessions where id=$1", [
            lease.sessionId,
          ])
        ).rows[0]?.retired,
    );
    device.send({ ...frame, requestId: randomUUID() });
    await eventually(
      async () =>
        (
          await f.su.query(
            "select count(*) n from app.audit_events where action='workspace_mcp.call' and resource_id=$1",
            [lease.sessionId],
          )
        ).rows[0]?.n === "1",
    );
    expect([other, device].some((d) => d.frames.some((m) => m.type === "workspace.mcp.result"))).toBe(false);
    const leaks = await f.su.query(
      "select count(*) n from app.stream_events where stream_id=$1 and (payload::text like '%workspace.mcp.%' or payload::text like $2)",
      [`ws:${lease.sessionId}`, `%${lease.generation}%`],
    );
    expect(leaks.rows[0].n).toBe("0");
    const stored = await f.su.query(
      "select count(*) n from app.device_commands where work_session_id=$1 and payload ? 'workspaceMcp'",
      [lease.sessionId],
    );
    expect(stored.rows[0].n).toBe("0");
  } finally {
    await other.close();
  }
});

describe("a committed result stays with its original device", () => {
  const fixture = workspaceHandoff();
  it.each(deviceChanges)(
    "drops the held reply on %s",
    async (change) => {
      const ctx = await fixture(change);
      const { device, gate, workspaceMcp } = ctx;
      const dispatch = workspaceMcp.dispatch.bind(workspaceMcp);
      const retain = vi.spyOn(ctx.workSession, "retainMcpSources");
      vi.spyOn(workspaceMcp, "dispatch").mockImplementationOnce(async (...args) => {
        const result = await dispatch(...args);
        expect(result.status).toBe("ok");
        return gate.run(async () => result);
      });
      try {
        device.send(ctx.call());
        await gate.entered();
        await ctx.handoff();
        await ctx.finish();
        expect(retain).toHaveBeenCalledTimes(1);
        expect(await ctx.successes()).toBe(2);
      } finally {
        await ctx.close();
      }
    },
    30_000,
  );
});

for (const phase of ["grant", "retirement", "refusal"] as const) {
  describe(`workspace ${phase} on a replacement link`, () => {
    const fixture = workspaceHandoff();
    it.each(deviceChanges)(
      "retains the physical destination on %s",
      async (change) => {
        const ctx = await fixture(change);
        try {
          const { gate, relay, sessionId, workSession } = ctx;
          const grant = vi.spyOn(workSession, "grantMcpCommand");
          const retire = vi.spyOn(workSession, "retireMcpGeneration");
          // Pause outside the transaction. The old socket has not received the
          // handover notification and the new one has yet to send its inventory.
          const held = gate.run(async () => {
            if (phase === "grant") {
              await expect(relay.grant(ctx.start)).rejects.toThrow("Device authority lost");
            } else if (phase === "retirement") {
              await relay.retire(sessionId, true, ctx.promptId);
            } else {
              await relay.dispatchWorkspaceMcp(ctx.call(), 0);
            }
          });
          await gate.entered();
          await ctx.handoff(true);
          await Promise.all([
            held,
            ctx.finish(() => {
              expect(grant).not.toHaveBeenCalled();
              expect(retire).not.toHaveBeenCalled();
            }),
          ]);
          await eventually(async () => ctx.device.closed);
          expect(grant).not.toHaveBeenCalled();
          // Grant and retirement detach the old lease before waiting. A refused
          // dispatch leaves it for the old socket's normal close handler.
          if (phase === "refusal") {
            await eventually(async () => retire.mock.calls.length > 0);
            expect(retire).toHaveBeenCalledTimes(1);
            const [, , retiredSession, generation] = retire.mock.calls[0]!;
            expect(retiredSession).toBe(sessionId);
            expect(generation).toBe(ctx.grant.generation);
          } else {
            expect(retire).not.toHaveBeenCalled();
          }
          expect(await ctx.successes()).toBe(1);
        } finally {
          await ctx.close();
        }
      },
      30_000,
    );
  });
}
