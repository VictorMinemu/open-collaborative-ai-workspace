import { PRESENCE_CLIENT_THROTTLE_MS } from "@ocw/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { backoffDelay } from "./backoff";
import { RealtimeClient, type TopicFrame, type WebSocketLike } from "./client";

const T = "conv:0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e5f";

class FakeWS implements WebSocketLike {
  static last: FakeWS | null = null;
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  static all: FakeWS[] = [];
  constructor(
    public url: string,
    public protocols?: string | string[],
  ) {
    FakeWS.last = this;
    FakeWS.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  push(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const ev = (seq: number) => ({ op: "ev", topic: T, seq, type: "message.created", data: { seq } });

afterEach(() => {
  vi.useRealTimers();
  FakeWS.last = null;
  FakeWS.all = [];
});

/** Let pending promise callbacks (getToken) run. */
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("RealtimeClient", () => {
  it("resumes a truncated Work Zone replay only at the consumer's actual cut", () => {
    const topic = T.replace("conv:", "ws:");
    const client = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    const received = vi.fn(),
      resync = vi.fn();
    client.subscribe(topic, received, { afterSeq: 6, onResync: resync });
    client.connect();
    const ws = FakeWS.last!;
    ws.open();
    ws.push({ op: "resync", topic });
    ws.push({ op: "resync", topic });
    ws.push({ op: "subscribed", topic, lastSeq: 1608 });
    ws.push({ ...ev(1609), topic });
    ws.push({ op: "eph", topic, type: "assistant.delta", data: {} });
    expect(resync).toHaveBeenCalledOnce();
    expect(received).not.toHaveBeenCalled();
    expect(client.lastSeq(topic)).toBe(6);
    client.setLastSeq(topic, 1607);
    expect(ws.sent.at(-1)).toEqual({ op: "sub", topic, afterSeq: 1607 });
    ws.push({ ...ev(1608), topic });
    ws.push({ ...ev(1609), topic });
    expect(received).toHaveBeenCalledTimes(2);
    expect(client.lastSeq(topic)).toBe(1609);
    client.close();
  });

  it("accepts one replacement snapshot per gap from the original Work Zone subscriber only", () => {
    const topic = T.replace("conv:", "ws:");
    const client = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    const delivered: number[] = [];
    const snapshots: ((seq: number) => void)[] = [];
    const watch = () =>
      client.subscribe(topic, () => {}, { presence: true, onResync: (resume) => snapshots.push(resume) });
    client.subscribe(
      topic,
      (frame) => {
        if (frame.op === "ev") delivered.push(frame.seq);
      },
      { afterSeq: 6 },
    );
    const stop = watch();
    client.connect();
    try {
      const ws = FakeWS.last!;
      ws.open();
      ws.push({ op: "resync", topic });
      ws.push({ op: "subscribed", topic, lastSeq: 1608 });
      snapshots[0]?.(1607);
      ws.push({ ...ev(1608), topic });
      expect(delivered).toEqual([1608]);
      ws.push({ op: "resync", topic });
      snapshots[0]?.(5000);
      expect(client.lastSeq(topic)).toBe(1608);
      stop();
      watch();
      snapshots[1]?.(5000);
      expect(client.lastSeq(topic)).toBe(1608);
      client.setNetwork(false);
      client.setNetwork(true);
      const next = FakeWS.last!;
      next.open();
      next.push({ op: "resync", topic });
      client.setNetwork(false);
      client.setNetwork(true);
      const current = FakeWS.last!;
      current.open();
      current.push({ op: "resync", topic });
      snapshots[2]?.(5000);
      snapshots[3]?.(3211);
      expect(current.sent.at(-1)).toEqual({ op: "sub", topic, afterSeq: 3211, presence: true });
      current.push({ ...ev(3212), topic });
      expect(delivered).toEqual([1608, 3212]);
    } finally {
      client.close();
    }
  });

  it("forgets a refused Work Zone subscription on reconnect and ignores the retired socket", () => {
    const topic = T.replace("conv:", "ws:");
    const client = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    const received = vi.fn(),
      revoked = vi.fn();
    client.subscribe(topic, received, { afterSeq: 6, onRevoked: revoked, presence: true });
    client.connect();
    const ws = FakeWS.last!;
    ws.open();
    const deliverLate = ws.onmessage!;
    client.setNetwork(false);
    client.setNetwork(true);
    const replacement = FakeWS.last!;
    replacement.open();
    deliverLate({ data: JSON.stringify({ ...ev(7), topic }) });
    replacement.push({ op: "err", topic, code: "forbidden" });
    replacement.push({ ...ev(7), topic });
    expect(revoked).toHaveBeenCalledWith({ op: "revoked", topic, reason: "forbidden" });
    expect(received).not.toHaveBeenCalled();
    expect(client.lastSeq(topic)).toBe(0);
    client.close();
  });
  it("drops a single Work Zone generation on unsubscribe and all generations on network or account reset", () => {
    const wsTopic = T.replace("conv:", "ws:");
    const other = `${wsTopic.slice(0, -1)}0`;
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    const off = c.subscribe(wsTopic, vi.fn(), { presence: true });
    c.subscribe(other, vi.fn(), { presence: true });
    c.connect();
    const ws = FakeWS.last!;
    ws.open();
    const value = {
      op: "presence",
      full: true,
      generation: 5,
      entries: [
        {
          conn: "0190d5e2-7c3a-7cc2-9d2e-0000000000c1",
          userId: "0190d5e2-7c3a-7cc2-9d2e-000000000001",
          state: "online",
          activity: "typing",
        },
      ],
    };
    for (const topic of [wsTopic, other]) {
      ws.push({ op: "subscribed", topic, lastSeq: 0 });
      ws.push({ ...value, topic });
    }
    off();
    expect(c.presence.getState().generations).toEqual({ [other]: 5 });
    ws.push({ ...value, topic: other, generation: 3, entries: [] });
    expect(Object.values(c.presence.getState().topics[other] ?? {})).toHaveLength(1);
    const late = ws.onmessage!;
    c.setNetwork(false);
    expect(c.presence.getState()).toEqual({ topics: {} });
    c.setNetwork(true);
    const next = FakeWS.last!;
    next.open();
    next.push({ op: "subscribed", topic: other, lastSeq: 0 });
    next.push({ ...value, topic: other, generation: 1 });
    late({ data: JSON.stringify({ ...value, topic: other, generation: 7, entries: [] }) });
    expect(c.presence.getState().generations).toEqual({ [other]: 1 });
    c.close();
    expect(c.presence.getState()).toEqual({ topics: {} });
  });

  it("subscribes with afterSeq, dedupes and delivers in order", () => {
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    const got: TopicFrame[] = [];
    c.subscribe(T, (f) => got.push(f), { afterSeq: 5 });
    c.connect();
    const ws = FakeWS.last!;
    ws.open();
    expect(ws.sent).toContainEqual({ op: "sub", topic: T, afterSeq: 5 });
    ws.push(ev(5)); // duplicate of snapshot
    ws.push(ev(6));
    ws.push(ev(6)); // duplicate
    ws.push({ op: "eph", topic: T, type: "user.typing", data: {} });
    expect(got.map((f) => (f.op === "ev" ? f.seq : "eph"))).toEqual([6, "eph"]);
    expect(c.lastSeq(T)).toBe(6);
  });

  it("requests replay on gap and resumes after reconnect", () => {
    vi.useFakeTimers();
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, backoffBaseMs: 10 });
    const seqs: number[] = [];
    c.subscribe(T, (f) => f.op === "ev" && seqs.push(f.seq));
    c.connect();
    let ws = FakeWS.last!;
    ws.open();
    ws.push(ev(1));
    ws.push(ev(3)); // gap → resubscribe from 1
    expect(ws.sent.at(-1)).toEqual({ op: "sub", topic: T, afterSeq: 1 });
    ws.push(ev(2));
    ws.push(ev(3));
    expect(seqs).toEqual([1, 2, 3]);

    ws.drop();
    expect(c.status.getState().status).toBe("reconnecting");
    vi.advanceTimersByTime(50);
    ws = FakeWS.last!;
    ws.open();
    expect(ws.sent).toContainEqual({ op: "sub", topic: T, afterSeq: 3 });
    expect(c.status.getState().status).toBe("open");
  });

  it("after a resync (replay truncated) the cursor moves to the server's lastSeq so live events keep flowing", () => {
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    const seqs: number[] = [];
    let resyncs = 0;
    c.subscribe(T, (f) => f.op === "ev" && seqs.push(f.seq), { onResync: () => resyncs++ });
    c.connect();
    const ws = FakeWS.last!;
    ws.open();
    expect(ws.sent).toContainEqual({ op: "sub", topic: T, afterSeq: 0 });
    // More than REPLAY_LIMIT events since afterSeq: the server skips them, then goes live at its lastSeq.
    ws.push({ op: "resync", topic: T });
    ws.push(ev(901)); // buffered live event sent before `subscribed`: covered by the consumer's refetch
    ws.push({ op: "subscribed", topic: T, lastSeq: 901 });
    expect(resyncs).toBe(1);
    expect(c.lastSeq(T)).toBe(901);
    const subsBefore = ws.sent.filter((f) => f.op === "sub").length;
    ws.push(ev(902));
    ws.push(ev(903));
    expect(seqs).toEqual([902, 903]);
    // No re-subscribe loop: contiguous live events are delivered, not treated as a gap from seq 0.
    expect(ws.sent.filter((f) => f.op === "sub").length).toBe(subsBefore);
  });

  it("a plain subscribed frame never moves the cursor past events the client has not seen", () => {
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    const seqs: number[] = [];
    c.subscribe(T, (f) => f.op === "ev" && seqs.push(f.seq), { afterSeq: 5 });
    c.connect();
    const ws = FakeWS.last!;
    ws.open();
    ws.push({ op: "subscribed", topic: T, lastSeq: 9 });
    expect(c.lastSeq(T)).toBe(5);
    ws.push(ev(6));
    expect(seqs).toEqual([6]);
  });

  it("on 4401 with getToken forces one token refresh and reconnects; a second 4401 before subscribing stops", async () => {
    let n = 0;
    const getToken = vi.fn(async (_o: { force: boolean }) => `tok${++n}`);
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, getToken });
    c.subscribe(T, () => {});
    c.connect();
    await flush();
    FakeWS.last!.open();
    FakeWS.last!.drop(4401);
    await flush();
    expect(getToken).toHaveBeenLastCalledWith({ force: true });
    expect(FakeWS.all).toHaveLength(2);
    expect(FakeWS.last!.protocols).toEqual(["ocw.v1", "ocw.auth.tok2"]);
    expect(c.status.getState().status).not.toBe("closed");

    FakeWS.last!.open();
    FakeWS.last!.drop(4401); // still refused: give up and let the app re-authenticate
    await flush();
    expect(c.status.getState().status).toBe("closed");
    expect(FakeWS.all).toHaveLength(2);
    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it("a successful subscribe re-arms the one-shot 4401 refresh", async () => {
    const getToken = vi.fn(async (_o: { force: boolean }) => "tok");
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, getToken });
    c.subscribe(T, () => {});
    c.connect();
    await flush();
    for (let i = 0; i < 3; i++) {
      FakeWS.last!.open();
      FakeWS.last!.push({ op: "subscribed", topic: T, lastSeq: 0 });
      FakeWS.last!.drop(4401);
      await flush();
    }
    expect(FakeWS.all).toHaveLength(4);
    expect(c.status.getState().status).not.toBe("closed");
  });

  it("on 4401 a forced refresh rejected with 401 (signed out) stops the client", async () => {
    const getToken = vi
      .fn<(o: { force: boolean }) => Promise<string>>()
      .mockResolvedValueOnce("tok")
      .mockRejectedValueOnce(Object.assign(new Error("signed out"), { status: 401 }));
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, getToken });
    c.connect();
    await flush();
    FakeWS.last!.open();
    FakeWS.last!.drop(4401);
    await flush();
    expect(getToken).toHaveBeenLastCalledWith({ force: true });
    expect(c.status.getState().status).toBe("closed");
    expect(FakeWS.all).toHaveLength(1);
  });

  it("stops on 4401 (client without getToken)", () => {
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    c.connect();
    FakeWS.last!.open();
    FakeWS.last!.drop(4401);
    expect(c.status.getState().status).toBe("closed");
  });

  it("without getToken connects with no subprotocols (unchanged behaviour)", () => {
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    c.connect();
    expect(FakeWS.last!.protocols).toBeUndefined();
  });

  it("with getToken offers [ocw.v1, ocw.auth.<token>] and fetches a token before every (re)connect", async () => {
    vi.useFakeTimers();
    let n = 0;
    const getToken = vi.fn(async (_o: { force: boolean }) => `tok${++n}`);
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, getToken, backoffBaseMs: 10 });
    c.subscribe(T, () => {});
    c.connect();
    expect(FakeWS.last).toBeNull(); // the socket waits for the token
    await flush();
    let ws = FakeWS.last!;
    expect(ws.url).toBe("ws://x/ws");
    expect(ws.protocols).toEqual(["ocw.v1", "ocw.auth.tok1"]);
    expect(getToken).toHaveBeenLastCalledWith({ force: false });
    ws.open();
    expect(ws.sent).toContainEqual({ op: "sub", topic: T, afterSeq: 0 });

    ws.drop();
    vi.advanceTimersByTime(50);
    await flush();
    ws = FakeWS.last!;
    expect(FakeWS.all).toHaveLength(2);
    expect(ws.protocols).toEqual(["ocw.v1", "ocw.auth.tok2"]);
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(getToken).toHaveBeenLastCalledWith({ force: false });
  });

  it("a token resolving after close() never opens a socket", async () => {
    let release: (t: string) => void = () => {};
    const getToken = () => new Promise<string>((r) => (release = r));
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, getToken });
    c.connect();
    c.close();
    release("late");
    await flush();
    expect(FakeWS.all).toHaveLength(0);
    expect(c.status.getState().status).toBe("closed");
  });

  it("a failing getToken backs off and retries; a 401 rejection stops the client", async () => {
    vi.useFakeTimers();
    const getToken = vi
      .fn<(o: { force: boolean }) => Promise<string>>()
      .mockRejectedValueOnce(new Error("network"))
      .mockRejectedValueOnce(Object.assign(new Error("signed out"), { status: 401 }));
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, getToken, backoffBaseMs: 10 });
    c.connect();
    await flush();
    expect(c.status.getState().status).toBe("reconnecting");
    vi.advanceTimersByTime(50);
    await flush();
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(c.status.getState().status).toBe("closed");
    expect(FakeWS.all).toHaveLength(0);
  });

  it("presence frames of subscribed topics update client.presence; unknown topics are ignored", () => {
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    c.subscribe(T, () => {}, { presence: true });
    c.connect();
    const ws = FakeWS.last!;
    ws.open();
    const conn = "0190d5e2-7c3a-7cc2-9d2e-0000000000c1";
    const userId = "0190d5e2-7c3a-7cc2-9d2e-000000000001";
    ws.push({ op: "presence", topic: T, full: true, entries: [{ conn, userId, state: "online" }] });
    expect(c.presence.getState().topics[T]).toEqual({ [conn]: { userId, state: "online" } });
    const other = "conv:0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e60";
    ws.push({ op: "presence", topic: other, full: true, entries: [{ conn, userId, state: "online" }] });
    expect(c.presence.getState().topics[other]).toBeUndefined();
    ws.push({ op: "presence", topic: T, full: false, entries: [{ conn, userId, state: "offline" }] });
    expect(c.presence.getState().topics[T]).toEqual({});
  });

  it("a socket close clears every topic's presence; the last unsubscribe deletes the topic's presence", () => {
    vi.useFakeTimers();
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, backoffBaseMs: 10 });
    const T2 = "ws:0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e60";
    c.subscribe(T, () => {}, { presence: true });
    const off2a = c.subscribe(T2, () => {}, { presence: true });
    const off2b = c.subscribe(T2, () => {}, { presence: true });
    c.connect();
    let ws = FakeWS.last!;
    ws.open();
    const entry = {
      conn: "0190d5e2-7c3a-7cc2-9d2e-0000000000c1",
      userId: "0190d5e2-7c3a-7cc2-9d2e-000000000001",
      state: "online",
    };
    ws.push({ op: "presence", topic: T, full: true, entries: [entry] });
    ws.push({ op: "presence", topic: T2, full: true, entries: [entry] });
    ws.drop();
    expect(c.presence.getState().topics).toEqual({});

    vi.advanceTimersByTime(50);
    ws = FakeWS.last!;
    ws.open();
    ws.push({ op: "presence", topic: T2, full: true, entries: [entry] });
    off2a();
    expect(c.presence.getState().topics[T2]).toBeDefined(); // one listener left
    off2b();
    expect(c.presence.getState().topics[T2]).toBeUndefined();

    ws.push({ op: "presence", topic: T, full: true, entries: [entry] });
    c.close();
    expect(c.presence.getState().topics).toEqual({});
  });

  it("presence is opt-in per listener: the sub carries it while any listener wants it, and flips by re-subscribing", () => {
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    c.connect();
    const ws = FakeWS.last!;
    ws.open();
    // A background watcher (unread dot) never counts as "here" and ignores presence frames.
    const offWatcher = c.subscribe(T, () => {}, { afterSeq: 4 });
    expect(ws.sent.at(-1)).toEqual({ op: "sub", topic: T, afterSeq: 4 });
    const entry = {
      conn: "0190d5e2-7c3a-7cc2-9d2e-0000000000c1",
      userId: "0190d5e2-7c3a-7cc2-9d2e-000000000001",
      state: "online",
    };
    ws.push({ op: "presence", topic: T, full: true, entries: [entry] });
    expect(c.presence.getState().topics[T]).toBeUndefined();

    // The view opens: one re-sub with presence, from the topic's cursor.
    ws.push(ev(5));
    const offView = c.subscribe(T, () => {}, { presence: true });
    expect(ws.sent.at(-1)).toEqual({ op: "sub", topic: T, afterSeq: 5, presence: true });
    const subs = ws.sent.length;
    const offView2 = c.subscribe(T, () => {}, { presence: true });
    expect(ws.sent).toHaveLength(subs); // already present: no new frame
    ws.push({ op: "presence", topic: T, full: true, entries: [entry] });
    expect(c.presence.getState().topics[T]).toBeDefined();

    // The view closes while the watcher stays: re-sub without presence, local presence dropped.
    offView2();
    expect(ws.sent).toHaveLength(subs);
    offView();
    expect(ws.sent.at(-1)).toEqual({ op: "sub", topic: T, afterSeq: 5 });
    expect(c.presence.getState().topics[T]).toBeUndefined();
    offWatcher();
    expect(ws.sent.at(-1)).toEqual({ op: "unsub", topic: T });
  });

  it("reconnect re-subscribes with presence for topics a listener is present in", () => {
    vi.useFakeTimers();
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, backoffBaseMs: 10 });
    c.subscribe(T, () => {}, { presence: true });
    c.connect();
    FakeWS.last!.open();
    expect(FakeWS.last!.sent).toContainEqual({ op: "sub", topic: T, afterSeq: 0, presence: true });
    FakeWS.last!.drop();
    vi.advanceTimersByTime(50);
    FakeWS.last!.open();
    expect(FakeWS.last!.sent).toContainEqual({ op: "sub", topic: T, afterSeq: 0, presence: true });
  });

  it("setPresence sends one presence frame on change and nothing for an identical state", () => {
    vi.useFakeTimers();
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    c.connect();
    const ws = FakeWS.last!;
    ws.open();
    c.setPresence("online"); // already online on a fresh connection
    expect(ws.sent.filter((f) => f.op === "presence")).toEqual([]);
    c.setPresence("away");
    expect(ws.sent.filter((f) => f.op === "presence")).toEqual([{ op: "presence", state: "away" }]);
    vi.advanceTimersByTime(1000);
    c.setPresence("away");
    vi.advanceTimersByTime(1000);
    expect(ws.sent.filter((f) => f.op === "presence")).toEqual([{ op: "presence", state: "away" }]);
  });

  it("changes inside the throttle window are coalesced into one trailing send of the latest state", () => {
    vi.useFakeTimers();
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    c.connect();
    const ws = FakeWS.last!;
    ws.open();
    const presence = () => ws.sent.filter((f) => f.op === "presence");
    c.setPresence("away"); // leading edge
    vi.advanceTimersByTime(100);
    c.setPresence("online");
    vi.advanceTimersByTime(100);
    c.setPresence("away");
    vi.advanceTimersByTime(100);
    c.setPresence("online");
    expect(presence()).toEqual([{ op: "presence", state: "away" }]);
    vi.advanceTimersByTime(PRESENCE_CLIENT_THROTTLE_MS);
    expect(presence()).toEqual([
      { op: "presence", state: "away" },
      { op: "presence", state: "online" },
    ]);
    // A quick flip after the window: leading away, then one trailing online, so the server ends on the final state.
    vi.advanceTimersByTime(PRESENCE_CLIENT_THROTTLE_MS);
    c.setPresence("away");
    vi.advanceTimersByTime(50);
    c.setPresence("online");
    vi.advanceTimersByTime(PRESENCE_CLIENT_THROTTLE_MS);
    expect(presence()).toHaveLength(4);
    expect(presence().at(-1)).toEqual({ op: "presence", state: "online" });
  });

  it("while disconnected nothing is sent; the next open sends away before the subscriptions", () => {
    vi.useFakeTimers();
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    c.subscribe(T, () => {}, { presence: true });
    c.setPresence("away");
    c.connect();
    const ws = FakeWS.last!;
    c.setPresence("away");
    vi.advanceTimersByTime(1000);
    expect(ws.sent).toEqual([]);
    ws.open();
    expect(ws.sent[0]).toEqual({ op: "presence", state: "away" });
    expect(ws.sent[1]).toMatchObject({ op: "sub", topic: T, presence: true });
    expect(ws.sent.filter((f) => f.op === "presence")).toHaveLength(1);
  });

  it("after a dropped socket an away client reports away again before its subscriptions; an online one sends nothing", () => {
    vi.useFakeTimers();
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, backoffBaseMs: 10 });
    c.subscribe(T, () => {}, { presence: true });
    c.connect();
    FakeWS.last!.open();
    c.setPresence("away");
    expect(FakeWS.last!.sent.filter((f) => f.op === "presence")).toEqual([{ op: "presence", state: "away" }]);

    FakeWS.last!.drop();
    vi.advanceTimersByTime(50);
    const second = FakeWS.last!;
    second.open();
    expect(second.sent[0]).toEqual({ op: "presence", state: "away" });
    expect(second.sent[1]).toMatchObject({ op: "sub", topic: T, presence: true });

    vi.advanceTimersByTime(PRESENCE_CLIENT_THROTTLE_MS);
    c.setPresence("online");
    expect(second.sent.at(-1)).toEqual({ op: "presence", state: "online" });
    second.drop();
    vi.advanceTimersByTime(50);
    const third = FakeWS.last!;
    third.open();
    expect(third.sent.filter((f) => f.op === "presence")).toEqual([]);
    expect(third.sent[0]).toMatchObject({ op: "sub", topic: T });
  });

  it("a trailing send that fires after a reconnect goes to the new socket, once", () => {
    vi.useFakeTimers();
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, backoffBaseMs: 10 });
    c.connect();
    const first = FakeWS.last!;
    first.open();
    c.setPresence("away"); // leading, on the first socket
    vi.advanceTimersByTime(50);
    c.setPresence("online"); // trailing, scheduled
    first.drop();
    vi.advanceTimersByTime(20);
    const second = FakeWS.last!;
    second.open(); // a new connection starts online: nothing to report
    expect(second.sent.filter((f) => f.op === "presence")).toEqual([]);
    c.setPresence("away"); // still inside the window: rides on the pending trailing send
    vi.advanceTimersByTime(PRESENCE_CLIENT_THROTTLE_MS);
    expect(first.sent.filter((f) => f.op === "presence")).toEqual([{ op: "presence", state: "away" }]);
    expect(second.sent.filter((f) => f.op === "presence")).toEqual([{ op: "presence", state: "away" }]);
  });

  it("close() cancels a pending trailing presence send", () => {
    vi.useFakeTimers();
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    c.connect();
    const ws = FakeWS.last!;
    ws.open();
    c.setPresence("away");
    c.setPresence("online");
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    c.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(ws.sent.filter((f) => f.op === "presence")).toEqual([{ op: "presence", state: "away" }]);
  });

  it("a revoked frame calls onRevoked once, forgets the topic and its presence, and leaves other topics alone", () => {
    vi.useFakeTimers();
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, backoffBaseMs: 10 });
    const T2 = "conv:0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e60";
    const revoked = vi.fn();
    const revoked2 = vi.fn();
    const got: TopicFrame[] = [];
    const off = c.subscribe(T, (f) => got.push(f), { presence: true, onRevoked: revoked });
    c.subscribe(T, () => {}); // background watcher on the same topic, no callback
    c.subscribe(T2, () => {}, { presence: true, onRevoked: revoked2 });
    c.connect();
    let ws = FakeWS.last!;
    ws.open();
    const entry = {
      conn: "0190d5e2-7c3a-7cc2-9d2e-0000000000c1",
      userId: "0190d5e2-7c3a-7cc2-9d2e-000000000001",
      state: "online",
    };
    ws.push({ op: "presence", topic: T, full: true, entries: [entry] });
    ws.push({ op: "presence", topic: T2, full: true, entries: [entry] });
    ws.push(ev(1));
    ws.sent = [];

    ws.push({ op: "revoked", topic: T, reason: "forbidden" });
    expect(revoked).toHaveBeenCalledTimes(1);
    expect(revoked2).not.toHaveBeenCalled();
    expect(c.presence.getState().topics[T]).toBeUndefined();
    expect(c.presence.getState().topics[T2]).toBeDefined();
    expect(ws.sent).toEqual([]); // the server already dropped it: no unsub
    ws.push(ev(2)); // a late frame for the forgotten topic is ignored
    expect(got).toHaveLength(1);
    ws.push({ op: "revoked", topic: T, reason: "forbidden" }); // a duplicate is a no-op
    expect(revoked).toHaveBeenCalledTimes(1);

    // The old unsubscribe is harmless once the topic is gone.
    off();
    expect(ws.sent).toEqual([]);

    // After a reconnect only the remaining topic is re-subscribed.
    ws.drop();
    vi.advanceTimersByTime(50);
    ws = FakeWS.last!;
    ws.open();
    expect(ws.sent.filter((f) => f.op === "sub").map((f) => f.topic)).toEqual([T2]);

    // A later subscribe to the same topic starts fresh, and a stale unsubscribe never touches it.
    const fresh = vi.fn();
    c.subscribe(T, () => {}, { onRevoked: fresh });
    expect(ws.sent.at(-1)).toEqual({ op: "sub", topic: T, afterSeq: 0 });
    off();
    expect(ws.sent.at(-1)).toEqual({ op: "sub", topic: T, afterSeq: 0 });
    ws.push({ op: "revoked", topic: T, reason: "forbidden" });
    expect(fresh).toHaveBeenCalledTimes(1);
    expect(revoked).toHaveBeenCalledTimes(1);
  });

  it("onRevoked listeners receive the revoked frame, with its cause when the server gave one (07.9, D-13)", () => {
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, backoffBaseMs: 10 });
    const WS = "ws:0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e70";
    const withCause = vi.fn();
    const withoutCause = vi.fn();
    c.subscribe(WS, () => {}, { onRevoked: withCause });
    c.subscribe(T, () => {}, { onRevoked: withoutCause });
    c.connect();
    const ws = FakeWS.last!;
    ws.open();
    ws.push({ op: "revoked", topic: WS, reason: "forbidden", cause: "visibility" });
    expect(withCause).toHaveBeenCalledWith({
      op: "revoked",
      topic: WS,
      reason: "forbidden",
      cause: "visibility",
    });
    ws.push({ op: "revoked", topic: T, reason: "forbidden" });
    expect(withoutCause).toHaveBeenCalledWith({ op: "revoked", topic: T, reason: "forbidden" });
    // A code outside the fixed set is not a valid frame: nothing is dropped and nobody is told.
    const other = vi.fn();
    c.subscribe(T, () => {}, { onRevoked: other });
    ws.push({ op: "revoked", topic: T, reason: "forbidden", cause: "Ana removed you" });
    expect(other).not.toHaveBeenCalled();
    c.close();
  });

  it("setNetwork(false) drops the socket at once, shows closed and retries nothing; setNetwork(true) resumes from the cursors", () => {
    vi.useFakeTimers();
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, backoffBaseMs: 10 });
    const seqs: number[] = [];
    c.subscribe(T, (f) => f.op === "ev" && seqs.push(f.seq), { afterSeq: 4, presence: true });
    c.connect();
    const first = FakeWS.last!;
    first.open();
    first.push(ev(5));
    const conn = "0190d5e2-7c3a-7cc2-9d2e-0000000000c1";
    const userId = "0190d5e2-7c3a-7cc2-9d2e-000000000001";
    first.push({ op: "presence", topic: T, full: true, entries: [{ conn, userId, state: "online" }] });
    expect(c.presence.getState().topics[T]).toEqual({ [conn]: { userId, state: "online" } });

    // The browser reports no network: a dead network can keep a socket "open" for minutes, so it goes now.
    c.setNetwork(false);
    expect(first.readyState).toBe(3);
    expect(c.status.getState().status).toBe("closed");
    expect(c.presence.getState().topics).toEqual({});
    first.push(ev(6)); // a late frame of the dropped socket is never delivered
    first.drop(); // and its close never schedules a retry
    vi.advanceTimersByTime(60_000);
    expect(FakeWS.all).toHaveLength(1);
    c.setNetwork(false); // repeated: nothing changes
    expect(FakeWS.all).toHaveLength(1);

    // Back online: reconnect at once (no backoff wait), re-subscribe from the cursor, so the server replays.
    c.setNetwork(true);
    const second = FakeWS.last!;
    expect(second).not.toBe(first);
    expect(c.status.getState().status).toBe("connecting");
    second.open();
    expect(second.sent).toContainEqual({ op: "sub", topic: T, afterSeq: 5, presence: true });
    second.push(ev(6));
    expect(seqs).toEqual([5, 6]);
    expect(c.status.getState().status).toBe("open");
    c.setNetwork(true); // already online: nothing new
    expect(FakeWS.all).toHaveLength(2);
  });

  it("setNetwork(true) while waiting out a backoff retries now", () => {
    vi.useFakeTimers();
    const c = new RealtimeClient({
      url: "ws://x/ws",
      WebSocket: FakeWS,
      backoffBaseMs: 20_000,
      backoffMaxMs: 20_000,
    });
    c.subscribe(T, () => {});
    c.connect();
    FakeWS.last!.open();
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    FakeWS.last!.drop();
    expect(c.status.getState().status).toBe("reconnecting");
    expect(FakeWS.all).toHaveLength(1);
    c.setNetwork(true);
    expect(FakeWS.all).toHaveLength(2);
    expect(c.status.getState().status).toBe("reconnecting");
    FakeWS.last!.open();
    vi.advanceTimersByTime(24_000); // the cancelled backoff timer never opens a third socket
    expect(FakeWS.all).toHaveLength(2);
    vi.restoreAllMocks();
  });

  it("a client the app closed stays closed through network changes; close() while offline ends it too", () => {
    const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    c.connect();
    FakeWS.last!.open();
    c.close();
    c.setNetwork(false);
    c.setNetwork(true);
    expect(FakeWS.all).toHaveLength(1);
    expect(c.status.getState().status).toBe("closed");

    const d = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
    d.connect();
    FakeWS.last!.open();
    d.setNetwork(false);
    d.close();
    d.setNetwork(true);
    expect(FakeWS.all).toHaveLength(2);
    expect(d.status.getState().status).toBe("closed");
  });

  it("backoff is bounded with full jitter", () => {
    expect(backoffDelay(0, 1000, 30_000, () => 0.999)).toBeLessThan(1000);
    expect(backoffDelay(10, 1000, 30_000, () => 0.999)).toBeLessThan(30_000);
    expect(backoffDelay(3, 1000, 30_000, () => 0)).toBe(0);
  });
});

it("lets an isolated consumer retire on the first missing frame or denied subscription", () => {
  const client = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
  const topic = T.replace("conv:", "map:");
  const ready = vi.fn(),
    failed = vi.fn();
  const unsubscribe = client.subscribe(topic, vi.fn(), {
    afterSeq: 7,
    onSubscribed: ready,
    onInterrupted: failed,
  });
  client.connect();
  const ws = FakeWS.last!;
  ws.open();
  ws.push({ op: "subscribed", topic, lastSeq: 7 });
  expect(ready).toHaveBeenCalledWith(7);
  ws.push({ ...ev(9), topic });
  expect(failed).toHaveBeenCalledOnce();
  ws.push({ op: "err", topic: T, code: "denied" });
  expect(failed).toHaveBeenCalledOnce();
  ws.push({ op: "err", topic, code: "denied" });
  expect(failed).toHaveBeenCalledTimes(2);
  unsubscribe();
  ws.push({ op: "err", topic, code: "denied" });
  expect(failed).toHaveBeenCalledTimes(2);
  client.close();
});

it("sends Work Zone activity only after foreground confirmation and leaves chat typing alone", () => {
  const topic = T.replace("conv:", "ws:");
  const c = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS });
  const signal = () => c.sendEphemeral(topic, "work_session.activity", { state: "typing" });
  const off = c.subscribe(topic, vi.fn(), { presence: true });
  c.connect();
  const ws = FakeWS.last!;
  ws.open();
  const sent = () => ws.sent.filter((f) => f.op === "eph");
  signal();
  expect(sent()).toHaveLength(0);
  ws.push({ op: "subscribed", topic, lastSeq: 0 });
  signal();
  expect(sent()).toHaveLength(1);
  off();
  signal();
  c.subscribe(topic, vi.fn());
  ws.push({ op: "subscribed", topic, lastSeq: 0 });
  signal();
  c.sendEphemeral(T, "user.typing", {});
  expect(sent().map((f) => f.topic)).toEqual([topic, T]);
  c.close();
});

describe("a connection that looks open but is not", () => {
  const setup = (over: Record<string, unknown> = {}) => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const client = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, ...over });
    const got: number[] = [];
    client.subscribe(T, (f) => f.op === "ev" && got.push(f.seq), { afterSeq: 3 });
    client.connect();
    return { client, got };
  };
  afterEach(() => vi.restoreAllMocks());

  it("drops a socket that answers no ping, reconnects and resumes from the cursor", () => {
    const { client, got } = setup();
    const dead = FakeWS.last!;
    dead.open();
    dead.push({ op: "subscribed", topic: T, lastSeq: 3 });
    dead.push(ev(4));
    vi.advanceTimersByTime(25_000);
    expect(dead.sent.at(-1)).toEqual({ op: "ping" });
    vi.advanceTimersByTime(9_999);
    expect(client.status.getState().status).toBe("open");
    vi.advanceTimersByTime(1);
    expect(client.status.getState().status).toBe("reconnecting");
    vi.advanceTimersByTime(1);
    const next = FakeWS.last!;
    expect(next).not.toBe(dead);
    next.open();
    expect(next.sent[0]).toEqual({ op: "sub", topic: T, afterSeq: 4 });
    // Whatever the dead socket still says is not delivered.
    dead.push(ev(5));
    next.push(ev(5));
    expect(got).toEqual([4, 5]);
    client.close();
  });

  it("any frame answers a ping, so a busy or healthy socket stays", () => {
    const { client } = setup();
    const ws = FakeWS.last!;
    ws.open();
    ws.push({ op: "subscribed", topic: T, lastSeq: 3 });
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(25_000);
      ws.push(i % 2 ? { op: "pong" } : ev(4 + i));
    }
    vi.advanceTimersByTime(10_000);
    expect(FakeWS.all).toHaveLength(1);
    expect(client.status.getState().status).toBe("open");
    client.close();
  });

  it("gives up on a socket that never opens and on a token that never comes", async () => {
    const { client } = setup();
    vi.advanceTimersByTime(15_000);
    expect(client.status.getState().status).toBe("reconnecting");
    vi.advanceTimersByTime(1);
    expect(FakeWS.all).toHaveLength(2);
    client.close();

    FakeWS.all = [];
    let calls = 0;
    const withToken = new RealtimeClient({
      url: "ws://x/ws",
      WebSocket: FakeWS,
      getToken: () => (++calls === 1 ? new Promise<string>(() => {}) : Promise.resolve("t")),
    });
    withToken.connect();
    vi.advanceTimersByTime(15_000);
    vi.advanceTimersByTime(1);
    await flush();
    expect(calls).toBe(2);
    expect(FakeWS.all).toHaveLength(1);
    withToken.close();
  });

  it("asks again for a topic the server could not decide, on the same socket", () => {
    const { client, got } = setup();
    const ws = FakeWS.last!;
    ws.open();
    ws.push({ op: "err", code: "subscribe_failed", topic: T });
    expect(ws.sent.filter((f) => f.op === "sub")).toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    expect(ws.sent.filter((f) => f.op === "sub")).toHaveLength(2);
    ws.push({ op: "subscribed", topic: T, lastSeq: 3 });
    ws.push(ev(4));
    vi.advanceTimersByTime(20_000);
    expect(ws.sent.filter((f) => f.op === "sub")).toHaveLength(2);
    expect(got).toEqual([4]);
    client.close();
  });

  it("asks again when nobody answered the sub, and never insists after a denial", () => {
    const { client } = setup();
    const ws = FakeWS.last!;
    ws.open();
    vi.advanceTimersByTime(15_000);
    expect(ws.sent.filter((f) => f.op === "sub")).toHaveLength(2);
    ws.push({ op: "err", code: "forbidden", topic: T });
    vi.advanceTimersByTime(20_000);
    expect(ws.sent.filter((f) => f.op === "sub")).toHaveLength(2);
    client.close();
  });

  it("a gap whose replay failed does not leave the topic deaf", () => {
    const { client, got } = setup();
    const ws = FakeWS.last!;
    ws.open();
    ws.push({ op: "subscribed", topic: T, lastSeq: 3 });
    ws.push(ev(6)); // gap: asks for a replay
    ws.push({ op: "err", code: "subscribe_failed", topic: T });
    vi.advanceTimersByTime(1_000);
    for (const n of [4, 5, 6]) ws.push(ev(n));
    ws.push({ op: "subscribed", topic: T, lastSeq: 6 });
    expect(got).toEqual([4, 5, 6]);
    client.close();
  });

  it("wake(): reconnects now, and checks an open socket with a short deadline", () => {
    const { client } = setup();
    const ws = FakeWS.last!;
    ws.open();
    client.wake();
    expect(ws.sent.at(-1)).toEqual({ op: "ping" });
    vi.mocked(Math.random).mockReturnValue(0.99);
    vi.advanceTimersByTime(4_000);
    expect(client.status.getState().status).toBe("reconnecting");
    expect(FakeWS.all).toHaveLength(1);
    client.wake();
    expect(FakeWS.all).toHaveLength(2);
    client.close();
    client.wake();
    expect(FakeWS.all).toHaveLength(2);
  });
});

describe("4401 on a client without a token source (the installed app)", () => {
  it("keeps going while the session is still good, and stops only when it is not", async () => {
    vi.useFakeTimers();
    let signedIn: boolean | Error = true;
    const verifySession = vi.fn(async () => {
      if (signedIn instanceof Error) throw signedIn;
      return signedIn;
    });
    const client = new RealtimeClient({ url: "ws://x/ws", WebSocket: FakeWS, verifySession });
    client.connect();
    FakeWS.last!.drop(4401);
    expect(client.status.getState().status).toBe("reconnecting");
    await flush();
    vi.advanceTimersByTime(1_000);
    expect(FakeWS.all).toHaveLength(2);
    signedIn = new Error("server restarting");
    FakeWS.last!.drop(4401);
    await flush();
    vi.advanceTimersByTime(4_000);
    expect(FakeWS.all).toHaveLength(3);
    signedIn = false;
    FakeWS.last!.drop(4401);
    await flush();
    vi.advanceTimersByTime(60_000);
    expect(FakeWS.all).toHaveLength(3);
    expect(client.status.getState().status).toBe("closed");
    // The person comes back to the window: one more try.
    client.wake();
    expect(FakeWS.all).toHaveLength(4);
    client.close();
  });
});
