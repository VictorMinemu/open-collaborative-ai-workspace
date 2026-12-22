import { randomUUID } from "node:crypto";
import {
  type BridgeTool,
  CONNECTOR_BRIDGE_LIMITS,
  ConnectorBridgeGrant,
  ConnectorCallFrame,
  type ConnectorCallResponse,
  type ConnectorResultFrame,
} from "@ocw/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceLink } from "../device-link.js";
import { signedDeviceFixture } from "../testing-signed-device.js";
import { ConnectorBridgeRelay } from "./relay.js";

const READ = "linear_list_issues";
const WRITE = "linear_create_issue";
const tool = (name: string, readOnly: boolean): BridgeTool => ({
  name,
  title: `Linear · ${name}`,
  description: "Synthetic tool",
  inputSchema: { type: "object", properties: { query: { type: "string" } } },
  readOnly,
});
const grant = (tools = [tool(READ, true), tool(WRITE, false)], digest = "a".repeat(64)) =>
  ConnectorBridgeGrant.parse({ version: 1, generation: randomUUID(), digest, tools });
const ok: ConnectorCallResponse = {
  status: "ok",
  content: "Synthetic answer",
  truncated: false,
  isError: false,
};
const answer = (frame: ConnectorCallFrame, response: ConnectorCallResponse = ok): ConnectorResultFrame => ({
  type: "connector.result",
  sessionId: frame.sessionId,
  promptId: frame.promptId,
  generation: frame.generation,
  requestId: frame.requestId,
  response,
});

function fixture(send?: (frame: ConnectorCallFrame) => boolean) {
  const frames: ConnectorCallFrame[] = [];
  const relay = new ConnectorBridgeRelay({
    send: send ?? ((frame) => !!frames.push(frame)),
    rootsFor: () => ["/fixture-home/staged"],
  });
  const id = randomUUID();
  const handle = relay.forSession(id);
  const live = (value = grant()) => {
    const promptId = randomUUID();
    relay.onPrompt(id, promptId, value);
    relay.onTurnStarted(id, promptId);
    const snapshot = handle.snapshot();
    if (!snapshot) throw new Error("no snapshot");
    return { promptId, grant: value, snapshot };
  };
  return { relay, id, handle, frames, live };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ConnectorBridgeRelay: the grant", () => {
  it("shows a start grant's tools but answers every call unavailable until a prompt binds and starts", async () => {
    const { relay, id, handle, frames } = fixture();
    expect(handle.snapshot()).toBeNull();
    const g = grant();
    relay.onPrompt(id, null, g);
    const start = handle.snapshot();
    expect(start?.tools).toEqual(g.tools);
    expect(start).toMatchObject({ generation: g.generation, digest: g.digest });
    expect(await start?.invoke(READ, {})).toEqual({ status: "unavailable" });
    const promptId = randomUUID();
    relay.onPrompt(id, promptId, grant());
    expect(await handle.snapshot()?.invoke(READ, {})).toEqual({ status: "unavailable" });
    relay.onTurnStarted(id, randomUUID());
    expect(await handle.snapshot()?.invoke(READ, {})).toEqual({ status: "unavailable" });
    expect(frames).toHaveLength(0);
  });

  it("retires on an unreadable or absent grant, and never keeps the earlier prompt's one", async () => {
    const { relay, id, handle, frames, live } = fixture();
    const first = live();
    const bad = { ...grant(), tools: [{ ...tool(READ, true), url: "https://x.test" }] };
    relay.onPrompt(id, randomUUID(), bad as unknown as ConnectorBridgeGrant);
    expect(handle.snapshot()).toBeNull();
    expect(await first.snapshot.invoke(READ, {})).toEqual({ status: "unavailable" });
    live();
    relay.onPrompt(id, randomUUID(), undefined);
    expect(handle.snapshot()).toBeNull();
    expect(frames).toHaveLength(0);
  });

  it.each(["no grant", "another generation"])(
    "retires the running turn's grant on a steer with %s",
    async (c) => {
      const { relay, id, handle, frames, live } = fixture();
      const turn = live();
      const write = turn.snapshot.invoke(WRITE, {});
      relay.onPrompt(id, randomUUID(), c === "no grant" ? undefined : grant(), { steer: true });
      // Never the steer's own grant either: the turn that runs is not its turn.
      expect(handle.snapshot()).toBeNull();
      expect(await write).toEqual({ status: "unknown" });
      expect(await turn.snapshot.invoke(READ, {})).toEqual({ status: "unavailable" });
      expect(frames).toHaveLength(1);
    },
  );

  it("a steer never installs a grant where none is live", () => {
    const { relay, id, handle } = fixture();
    relay.onPrompt(id, randomUUID(), grant(), { steer: true });
    expect(handle.snapshot()).toBeNull();
  });

  it("keeps the running turn's grant on a steer that carries the same generation", async () => {
    const { relay, id, handle, frames, live } = fixture();
    const turn = live();
    const steer = randomUUID();
    relay.onPrompt(id, steer, turn.grant, { steer: true });
    expect(handle.snapshot()).toBe(turn.snapshot);
    const pending = turn.snapshot.invoke(READ, {});
    expect(frames[0]).toMatchObject({ promptId: turn.promptId, generation: turn.grant.generation });
    // A joined steer completes with its own id: the turn's grant ends with the turn only.
    relay.onTurnEnded(id, steer);
    relay.onServerFrame(answer(frames[0] as ConnectorCallFrame));
    expect(await pending).toEqual(ok);
    relay.onTurnEnded(id, turn.promptId);
    expect(handle.snapshot()).toBeNull();
  });

  it("clears on a revoke of the current generation only, and tells the adapter", () => {
    const { relay, id, handle, live } = fixture();
    const old = live();
    const now = live();
    const changed = vi.fn();
    const off = handle.onChange(changed);
    relay.onServerFrame({ type: "connector.revoke", sessionId: id, generation: old.grant.generation });
    expect(handle.snapshot()).toBe(now.snapshot);
    expect(changed).not.toHaveBeenCalled();
    relay.onServerFrame({ type: "connector.revoke", sessionId: id, generation: now.grant.generation });
    expect(handle.snapshot()).toBeNull();
    expect(changed).toHaveBeenCalledTimes(1);
    off();
    live();
    expect(changed).toHaveBeenCalledTimes(1);
  });
});

describe("ConnectorBridgeRelay: a grant cut short", () => {
  it("counts a prompt that loses its grant before it ends, and nothing that ends as it should", () => {
    const { relay, id, handle, live } = fixture();
    relay.onPrompt(id, null, grant());
    // The daemon retires what is there before each prompt: a start grant ran nothing.
    relay.retire(id);
    const first = live();
    expect(first.snapshot.promptId).toBe(first.promptId);
    relay.onTurnEnded(id, first.promptId);
    const same = live();
    // The same author's next prompt, already bound while this one still runs.
    live(grant(undefined, same.grant.digest));
    expect(handle.cuts()).toBe(0);
    live(grant(undefined, "b".repeat(64)));
    expect(handle.cuts()).toBe(1);
    relay.onPrompt(id, randomUUID(), undefined, { steer: true });
    expect(handle.cuts()).toBe(2);
    relay.disconnect();
    expect(handle.cuts()).toBe(2);
  });
});

describe("ConnectorBridgeRelay: a call", () => {
  it("sends one strict frame and resolves only with the answer to that request of that lease", async () => {
    const { relay, id, frames, live } = fixture();
    const { promptId, grant: g, snapshot } = live();
    const args = { query: "open", nested: { page: 2 } };
    const call = snapshot.invoke(READ, args);
    const other = snapshot.invoke(READ, {});
    expect(frames).toHaveLength(2);
    const frame = frames[0] as ConnectorCallFrame;
    expect(ConnectorCallFrame.parse(frame)).toEqual({
      type: "connector.call",
      sessionId: id,
      promptId,
      generation: g.generation,
      requestId: frame.requestId,
      name: READ,
      arguments: args,
    });
    expect(frames[1]?.requestId).not.toBe(frame.requestId);
    let settled = false;
    void call.then(() => {
      settled = true;
    });
    for (const field of ["sessionId", "promptId", "generation", "requestId"])
      relay.onServerFrame({ ...answer(frame, { status: "denied" }), [field]: randomUUID() });
    await Promise.resolve();
    expect(settled).toBe(false);
    relay.onServerFrame(answer(frames[1] as ConnectorCallFrame, { status: "denied" }));
    relay.onServerFrame(answer(frame));
    relay.onServerFrame(answer(frame, { status: "denied" }));
    expect(await call).toEqual(ok);
    expect(await other).toEqual({ status: "denied" });
  });

  it("refuses unknown names, oversized or unshaped arguments, host paths and secrets without a frame", async () => {
    const { frames, live } = fixture();
    const { snapshot } = live();
    const invalid = { status: "invalid" };
    expect(await snapshot.invoke("linear_delete_everything", {})).toEqual(invalid);
    for (const args of [
      null,
      [],
      "text",
      { query: "x".repeat(CONNECTOR_BRIDGE_LIMITS.argumentsBytes) },
      { query: "See /fixture-home/staged/private.md" },
      { nested: [{ path: "/Users/ana/notes.md" }] },
      // A key is chosen by the model too.
      { "/Users/ana/notes.md": true },
      { nested: { "/fixture-home/staged/a": 1 } },
      { token: `sk-${"x".repeat(50)}` },
    ])
      expect(await snapshot.invoke(WRITE, args)).toEqual(invalid);
    expect(frames).toHaveLength(0);
    void snapshot.invoke(WRITE, { path: "docs/notes.md", url: "https://linear.app/x" });
    expect(frames).toHaveLength(1);
  });

  it("holds at most the contract's calls at a time", async () => {
    const { relay, frames, live } = fixture();
    const { snapshot } = live();
    const waiting = Array.from({ length: CONNECTOR_BRIDGE_LIMITS.inflight }, () => snapshot.invoke(READ, {}));
    expect(await snapshot.invoke(READ, {})).toEqual({ status: "unavailable" });
    expect(frames).toHaveLength(CONNECTOR_BRIDGE_LIMITS.inflight);
    relay.onServerFrame(answer(frames[0] as ConnectorCallFrame));
    expect(await waiting[0]).toEqual(ok);
    void snapshot.invoke(READ, {});
    expect(frames).toHaveLength(CONNECTOR_BRIDGE_LIMITS.inflight + 1);
  });

  it.each(["timeout", "cancel", "revoke", "retire", "turn end", "next grant", "disconnect", "end", "stop"])(
    "ends a waiting call on %s: a write may have run, a read has no answer",
    async (cause) => {
      vi.useFakeTimers();
      const { relay, id, frames, live } = fixture();
      const { promptId, grant: g, snapshot } = live();
      const cancel = new AbortController();
      const write = snapshot.invoke(WRITE, {}, cancel.signal);
      const read = snapshot.invoke(READ, {}, cancel.signal);
      if (cause === "timeout") {
        await vi.advanceTimersByTimeAsync(CONNECTOR_BRIDGE_LIMITS.deviceTimeoutMs - 1);
        expect(vi.getTimerCount()).toBe(2);
        await vi.advanceTimersByTimeAsync(1);
      } else if (cause === "cancel") cancel.abort();
      else if (cause === "revoke")
        relay.onServerFrame({ type: "connector.revoke", sessionId: id, generation: g.generation });
      else if (cause === "retire") relay.retire(id);
      else if (cause === "turn end") relay.onTurnEnded(id, promptId);
      else if (cause === "next grant") relay.onPrompt(id, randomUUID(), grant());
      else if (cause === "disconnect") relay.disconnect();
      else if (cause === "end") relay.endSession(id);
      else relay.stop();
      expect(await write).toEqual({ status: "unknown" });
      expect(await read).toEqual({ status: "unavailable" });
      expect(vi.getTimerCount()).toBe(0);
      relay.onServerFrame(answer(frames[0] as ConnectorCallFrame));
      if (cause !== "timeout" && cause !== "cancel")
        expect(await snapshot.invoke(WRITE, {})).toEqual({ status: "unavailable" });
    },
  );

  it("answers unavailable when the link is down, and never surfaces a transport error", async () => {
    const down = fixture(() => false).live().snapshot;
    expect(await down.invoke(WRITE, {})).toEqual({ status: "unavailable" });
    const broken = fixture(() => {
      throw new Error("/fixture-home/staged/private");
    }).live().snapshot;
    expect(await broken.invoke(WRITE, {})).toEqual({ status: "unknown" });
    expect(await broken.invoke(READ, {})).toEqual({ status: "unavailable" });
  });
});

it("a call is never queued for a later connection, even on the ordinary link path", async () => {
  const peer = await signedDeviceFixture("http://127.0.0.1");
  const link = new DeviceLink({
    url: "ws://127.0.0.1",
    getSignedCredential: peer.credential,
    onOpenFrames: () => [],
    onCommand: () => {},
  });
  const frame: ConnectorCallFrame = {
    type: "connector.call",
    sessionId: randomUUID(),
    promptId: randomUUID(),
    generation: randomUUID(),
    requestId: randomUUID(),
    name: READ,
    arguments: {},
  };
  expect(link.sendConnectorCall(frame)).toBe(false);
  link.send(frame);
  expect(link.queuedFrames).toBe(0);
});
