import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { AgentChannelEventTypes } from "./agent-channel-protocol.js";
import { createAgentChannelClient } from "./api-client.js";
import { createPrivateDelivery } from "./background-delivery.js";
import { createBridge } from "./bridge.js";
import {
  type PrivateDispatch,
  privatePort,
  testAdmission,
  testAgent,
  testEvent,
} from "./testing-private-turn.js";
import { privateRequestHeaders } from "./turn-auth.js";

const fixture = (
  type: "agent.background.v1" | "agent.helper.v1" = "agent.background.v1",
  dispatch?: (p: PrivateDispatch) => Promise<void>,
) => {
  const e = testEvent(type),
    agent = testAgent(e),
    admission = testAdmission(e);
  const response = JSON.stringify({
    items: [
      {
        criterionId: admission.criteria?.[0]?.id ?? randomUUID(),
        outcome: "review",
        references: admission.references,
      },
    ],
  });
  const client = {
    privateAdmit: vi.fn(async () => admission),
    backgroundResult: vi.fn(async () => ({ ok: true as const })),
    turnDone: vi.fn(async () => undefined),
    postMessage: vi.fn(),
    typing: vi.fn(),
  };
  const run = vi.fn(
    dispatch ??
      (async (p: PrivateDispatch) => {
        expect(p.toolsAllow).toEqual(admission.turn.tools);
        expect(() =>
          privateRequestHeaders("/messages", { agentId: e.agentId, eventId: e.eventId }),
        ).toThrow();
        await p.delivery.deliver({ text: response });
      }),
  );
  const signal = new AbortController();
  const delivery = createPrivateDelivery({
    client,
    agent: () => agent,
    port: privatePort(run),
    signal: signal.signal,
  });
  return { e, delivery, client, run, signal, admission, start: () => delivery.handle(e, signal.signal) };
};
it("admits once before inference, consumes one bounded review and has no public reply", async () => {
  const f = fixture();
  await Promise.all([f.start(), f.start()]);
  expect(f.run).toHaveBeenCalledTimes(1);
  expect(f.client.privateAdmit).toHaveBeenCalledTimes(1);
  expect(f.client.backgroundResult).toHaveBeenCalledTimes(1);
  expect(f.client.turnDone).toHaveBeenCalledTimes(1);
  expect(f.client.postMessage).not.toHaveBeenCalled();
  expect(f.client.typing).not.toHaveBeenCalled();
});
it("holds an early Stop and checks cancellation again inside a lane after asynchronous admission", async () => {
  const f = fixture();
  f.delivery.stop(f.e.eventId, f.e.agentId);
  await f.start();
  expect(f.client.privateAdmit).not.toHaveBeenCalled();
  const g = fixture();
  g.client.privateAdmit.mockImplementation(async () => {
    g.delivery.stop(g.e.eventId, g.e.agentId);
    return g.admission;
  });
  await g.start();
  expect(g.run).not.toHaveBeenCalled();
  expect(g.client.backgroundResult).not.toHaveBeenCalled();
  expect(g.client.turnDone).toHaveBeenCalledTimes(1);
});
it("never retries a refused, mismatched, expired or lost dispatch", async () => {
  for (const cause of ["refused", "wrong_bot", "expired", "stream"]) {
    const f = fixture();
    f.client.privateAdmit.mockImplementation(async () => {
      if (cause === "refused") throw new Error("not live");
      if (cause === "stream") f.signal.abort();
      return {
        ...f.admission,
        ...(cause === "wrong_bot" ? { agentId: randomUUID() } : {}),
        ...(cause === "expired" ? { deadline: new Date(0).toISOString() } : {}),
      };
    });
    await f.start();
    expect(f.run).not.toHaveBeenCalled();
    expect(f.client.backgroundResult).not.toHaveBeenCalled();
    expect(f.client.privateAdmit).toHaveBeenCalledTimes(1);
  }
});
it("keeps the owner chat summary opt-in out of both private execution lanes", async () => {
  for (const type of ["agent.background.v1", "agent.helper.v1"] as const) {
    const f = fixture(type);
    const invalid = fixture(type);
    Object.assign(invalid.admission.turn, { privateBotChat: true });
    await invalid.start();
    expect(invalid.run).not.toHaveBeenCalled();
    expect(invalid.client.turnDone).toHaveBeenCalledWith(
      invalid.e.eventId,
      { agentId: invalid.e.agentId, outcome: "failed" },
      expect.any(AbortSignal),
    );
    await f.start();
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.run.mock.calls[0]?.[0].replyOptions).toMatchObject({ reasoningPayloadsEnabled: false });
    expect(f.client.postMessage).not.toHaveBeenCalled();
  }
});
it("discards prose and helper replies without treating either as a result", async () => {
  for (const type of ["agent.background.v1", "agent.helper.v1"] as const) {
    const f = fixture(type, async (p) => p.delivery.deliver({ text: "Post this to the group" }));
    await f.start();
    expect(f.client.turnDone).toHaveBeenCalledWith(
      f.e.eventId,
      { agentId: f.e.agentId, outcome: "failed" },
      expect.any(AbortSignal),
    );
    expect(f.client.backgroundResult).not.toHaveBeenCalled();
    expect(f.client.postMessage).not.toHaveBeenCalled();
  }
});
it("registers only installed lanes and retains fast-path Stop before dispatch", async () => {
  const event = testEvent(),
    signal = new AbortController().signal;
  const client = createAgentChannelClient({ apiUrl: "http://127.0.0.1:1", token: () => "synthetic" });
  const admit = vi.spyOn(client, "privateAdmit").mockResolvedValue(testAdmission(event));
  const run = vi.fn(async () => {});
  const port = privatePort(run);
  const bridge = createBridge({ port, client, signal, privateTurns: { helper: true } });
  bridge.agents.set(event.agentId, testAgent(event));
  expect(bridge.privateTurns?.review).toBeUndefined();
  expect(createBridge({ port, client, signal }).privateTurns).toBeUndefined();
  expect(
    createBridge({
      port: { reconcile: port.reconcile, dispatchMention: port.dispatchMention },
      client,
      signal,
      privateTurns: { helper: true },
    }).privateTurns,
  ).toBeUndefined();
  await bridge.handleControl({
    type: AgentChannelEventTypes.turnStop,
    seq: 2,
    data: { eventId: event.eventId, agentId: event.agentId },
  });
  await bridge.privateTurns?.helper?.(event, signal);
  expect(admit).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it("keeps a stopped queued message out of admission while its sibling is running", async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const f = fixture("agent.helper.v1", async () => {
    entered.resolve();
    await release.promise;
  });
  const first = f.start();
  await entered.promise;
  const next = { ...f.e, eventId: randomUUID() };
  const queued = f.delivery.handle(next, f.signal.signal);
  expect(f.delivery.stop(next.eventId, randomUUID())).toBe(false);
  expect(f.delivery.stop(next.eventId, next.agentId)).toBe(true);
  release.resolve();
  await Promise.all([first, queued]);
  expect(f.client.privateAdmit).toHaveBeenCalledTimes(1);
  expect(f.run).toHaveBeenCalledTimes(1);
});

it("refuses ambiguous and oversized answers and sends done only once", async () => {
  for (const n of [2, 1]) {
    const f = fixture("agent.background.v1", async (p) => {
      const text =
        JSON.stringify({ items: [{ criterionId: randomUUID(), references: [], outcome: "pending" }] }) +
        (n === 1 ? " ".repeat(17000) : "");
      for (let i = 0; i < n; i++) await p.delivery.deliver({ text });
    });
    await f.start();
    expect(f.client.backgroundResult).not.toHaveBeenCalled();
    expect(f.client.turnDone).toHaveBeenCalledTimes(1);
  }
});

it("never infers on a failed model patch or a cancellation at the patch boundary", async () => {
  for (const abort of [false, true]) {
    const f = fixture();
    const run = vi.fn(async () => {});
    const delivery = createPrivateDelivery({
      agent: () => testAgent(f.e),
      client: f.client,
      signal: f.signal.signal,
      port: privatePort(run, async () => {
        if (abort) {
          f.signal.abort();
          return { ok: true };
        }
        return { ok: false, code: "model_patch_failed" };
      }),
    });
    await delivery.handle(f.e, f.signal.signal);
    expect(run).not.toHaveBeenCalled();
    expect(f.client.turnDone).toHaveBeenCalledTimes(1);
  }
});
