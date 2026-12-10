/**
 * 07.23 (D-17, Pitfall 3): control frames (`agent.turn_stop.v1`) take a fast path at admission. With the stream's 8
 * events in flight that never finish and a 9th queued behind them, a stop frame is handed to `onControl` at once, its
 * seq is committed like any event (the cursor passes it once the held events complete) and a replayed one is ignored
 * like any duplicate. Driven over the fake Agent Channel API's WebSocket.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentChannelClient } from "./api-client.js";
import { createMemoryCursorStore } from "./cursor-store.js";
import { type DurableFrame, runEventStream } from "./event-stream.js";
import { type FakeAgentChannelApi, startFakeAgentChannelApi } from "./testing/fake-agent-channel-api.js";

const STOP = "agent.turn_stop.v1";
const HOLD = "test.hold";

let api: FakeAgentChannelApi;
let abort: AbortController;
let running: Promise<void> | undefined;
let cursor: ReturnType<typeof createMemoryCursorStore>;
/** Seqs whose `onEvent` started, in order. */
let started: number[];
/** Releases a held event by seq. */
let releases: Map<number, () => void>;
let controls: DurableFrame[];
let logs: string[];
/** What `onControl` does (default: records the frame). */
let onControl: (frame: DurableFrame) => Promise<void>;

function start(opts: { controls?: boolean } = {}) {
  abort = new AbortController();
  const client = createAgentChannelClient({ apiUrl: api.url, token: () => api.token });
  running = runEventStream({
    wsUrl: () => client.wsUrl(),
    authHeader: () => client.authHeader(),
    topic: api.topic,
    cursor,
    baseline: async () => 0,
    onEvent: (frame) => {
      started.push(frame.seq);
      return new Promise<void>((resolve) => releases.set(frame.seq, resolve));
    },
    ...(opts.controls === false
      ? {}
      : { controlTypes: new Set([STOP]), onControl: (frame: DurableFrame) => onControl(frame) }),
    signal: abort.signal,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    backoff: { baseMs: 5, maxMs: 10 },
    heartbeatMs: 1_000,
  }).catch(() => undefined);
}

/** Publishes 8 held events, then a 9th that must wait for a free slot. */
async function saturate() {
  for (let n = 1; n <= 8; n++) api.publish(HOLD, { n });
  await api.waitFor(() => started.length === 8);
  api.publish(HOLD, { n: 9 });
}

function releaseAll() {
  for (const release of releases.values()) release();
}

beforeEach(async () => {
  api = await startFakeAgentChannelApi({ agents: [], providers: [] });
  cursor = createMemoryCursorStore({ topic: api.topic, seq: 0 });
  started = [];
  releases = new Map();
  controls = [];
  logs = [];
  onControl = async (frame) => {
    controls.push(frame);
  };
});

afterEach(async () => {
  releaseAll();
  abort?.abort();
  await running;
  await api.close();
});

describe("runEventStream control fast path (07.23 D-17, Pitfall 3)", () => {
  it("8 events in flight and a 9th queued: a stop frame reaches onControl at once, before the 9th starts; its seq is committed", async () => {
    start();
    await api.waitFor(() => api.openSockets() === 1);
    await saturate();
    api.publish(STOP, { eventId: "evt-3", agentId: "agent-bel" }); // seq 10

    await api.waitFor(() => controls.length === 1, 2_000);
    expect(controls[0]).toMatchObject({ type: STOP, seq: 10 });
    expect((controls[0]?.data as { eventId?: unknown } | undefined)?.eventId).toBe("evt-3");
    expect(started).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // Seqs 1-9 are still open: the cursor cannot pass them yet.
    expect(cursor.current()).toBe(0);

    for (let n = 1; n <= 8; n++) releases.get(n)?.();
    await api.waitFor(() => started.includes(9));
    releases.get(9)?.();
    // No gap and no replay of the stop frame: the cursor passes it.
    await api.waitFor(() => cursor.current() === 10);
    expect(controls).toHaveLength(1);
  });

  it("a replayed (already known) stop frame is ignored like any duplicate", async () => {
    start();
    await api.waitFor(() => api.openSockets() === 1);
    await saturate();
    api.publish(STOP, { eventId: "evt-3", agentId: "agent-bel" });
    await api.waitFor(() => controls.length === 1, 2_000);

    // The cursor is still 0 (seqs 1-9 open): the API replays 1-10 on the new socket.
    api.dropConnections();
    await api.waitFor(() => api.subscriptions.length === 2);
    await api.waitFor(() => api.openSockets() === 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(api.subscriptions[1]).toBe(0);
    expect(controls).toHaveLength(1);
    expect(started).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("a control handler that throws is logged by seq and type and still committed", async () => {
    onControl = async () => {
      throw new Error("boom");
    };
    start();
    await api.waitFor(() => api.openSockets() === 1);
    api.publish(STOP, { eventId: "evt-3", agentId: "agent-bel" }); // seq 1
    await api.waitFor(() => cursor.current() === 1, 2_000);
    expect(logs.some((l) => l.includes(`control seq=1 type=${STOP} failed`))).toBe(true);
    expect(started).toEqual([]);
  });

  it("without control types a stop frame is an ordinary event (admitted in order, behind the running ones)", async () => {
    start({ controls: false });
    await api.waitFor(() => api.openSockets() === 1);
    await saturate();
    api.publish(STOP, { eventId: "evt-3", agentId: "agent-bel" });
    await new Promise((r) => setTimeout(r, 100));
    expect(started).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    releases.get(1)?.();
    releases.get(2)?.();
    await api.waitFor(() => started.includes(10));
    expect(controls).toEqual([]);
  });
});
