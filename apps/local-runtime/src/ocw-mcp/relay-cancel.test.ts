import { randomUUID } from "node:crypto";
import { OCW_MCP_PROTOCOL, OcwMcpScope, type WorkspaceMcpCallFrame } from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import { WorkspaceMcpRelay } from "./relay.js";

const read = { name: "whoami", arguments: {} };
const write = {
  name: "post",
  arguments: { conversationId: randomUUID(), clientMessageId: randomUUID(), body: "Synthetic message" },
};
function fixture() {
  const frames: WorkspaceMcpCallFrame[] = [];
  const relay = new WorkspaceMcpRelay({
    send: (f) => !!frames.push(f),
    rootsFor: () => ["/fixture-home/staged"],
  });
  const id = randomUUID(),
    p = randomUUID(),
    gen = randomUUID();
  const handle = relay.forSession(id);
  relay.onPrompt(id, p, {
    generation: gen,
    protocol: OCW_MCP_PROTOCOL,
    version: 1,
    scopes: OcwMcpScope.options.slice(),
  });
  relay.onTurnStarted(id, p);
  return { relay, id, p, gen, handle, frames, lease: handle.snapshot()! };
}
it.each(["disconnect", "refresh", "end", "stop", "revoke", "handover"])(
  "retires outstanding calls on %s and ignores late delivery",
  async (cause) => {
    const { relay, id, p, gen, lease, frames, handle } = fixture();
    const changed = vi.fn();
    const off = handle.onChange(changed);
    const pending = lease.invoke(read),
      sent = lease.invoke(write);
    relay.onServerFrame({ type: "workspace.mcp.revoke", sessionId: id, generation: randomUUID() });
    expect(changed).not.toHaveBeenCalled();
    if (cause === "end") relay.onTurnEnded(id, p);
    else if (cause === "disconnect") relay.disconnect();
    else if (cause === "revoke")
      relay.onServerFrame({ type: "workspace.mcp.revoke", sessionId: id, generation: gen });
    else if (cause === "handover") await relay.stop();
    else if (cause === "stop") await relay.endSession(id);
    else relay.retire(id);
    expect(changed).toHaveBeenCalled();
    off();
    relay.onServerFrame({
      type: "workspace.mcp.result",
      sessionId: id,
      generation: gen,
      promptId: p,
      requestId: frames[0]!.requestId,
      response: { status: "conflict" },
    });
    expect(await pending).toEqual({ status: "unavailable" });
    expect(await sent).toEqual({ status: "unknown" });
    expect(await lease.invoke(write)).toEqual({ status: "unavailable" });
    expect(frames).toHaveLength(2);
  },
);
it("bounds in-flight work and distinguishes indeterminate effects after cancellation or timeout", async () => {
  vi.useFakeTimers();
  try {
    const { lease, frames } = fixture();
    const cancel = new AbortController();
    const outstanding = [
      lease.invoke(write),
      lease.invoke(read),
      lease.invoke(write, cancel.signal),
      lease.invoke(read),
    ];
    expect(await lease.invoke(read)).toEqual({ status: "unavailable" });
    cancel.abort();
    expect(await outstanding[2]).toEqual({ status: "unknown" });
    await vi.advanceTimersByTimeAsync(15000);
    expect((await Promise.all(outstanding)).map((x) => x.status)).toEqual([
      "unknown",
      "unavailable",
      "unknown",
      "unavailable",
    ]);
    expect(frames.length).toBe(4);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
it("rejects local material before sending and never surfaces a transport exception", async () => {
  const { lease, frames, relay, id } = fixture();
  for (const body of ["Read /fixture-home/staged/private", `sk-${"x".repeat(50)}`]) {
    expect(await lease.invoke({ ...write, arguments: { ...write.arguments, body } })).toEqual({
      status: "invalid",
    });
  }
  expect(frames).toHaveLength(0);
  await relay.endSession(id);
  const offline = new WorkspaceMcpRelay({
    send: () => {
      throw new Error("/fixture-home/staged/private");
    },
  });
  const p = randomUUID();
  offline.onPrompt(id, p, {
    generation: randomUUID(),
    protocol: OCW_MCP_PROTOCOL,
    version: 1,
    scopes: ["identity:read"],
  });
  offline.onTurnStarted(id, p);
  expect(await offline.forSession(id).snapshot()!.invoke(read)).toEqual({ status: "unavailable" });
});
