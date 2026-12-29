import {
  ClientFrame,
  type DurableFrame,
  type EphemeralFrame,
  EphemeralTypes,
  PRESENCE_CLIENT_THROTTLE_MS,
  type PresenceState,
  type RevokedFrame,
  ServerFrame,
  WS_AUTH_PROTOCOL_PREFIX,
  WS_PROTOCOL,
} from "@ocw/contracts";
import { createStore, type StoreApi } from "zustand/vanilla";
import { backoffDelay } from "./backoff";
import { applyPresenceFrame, type PresenceSnapshot } from "./presence";

export type ConnectionStatus = "idle" | "connecting" | "open" | "reconnecting" | "closed";

export interface ConnectionState {
  status: ConnectionStatus;
  attempt: number;
  lastError: string | null;
}

export type TopicFrame = DurableFrame | EphemeralFrame;
export type TopicListener = (frame: TopicFrame) => void;

/** Minimal WebSocket surface shared by the browser global and the `ws` package. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
}
export type WebSocketCtor = new (url: string, protocols?: string | string[]) => WebSocketLike;

export interface RealtimeClientOptions {
  url: string;
  /** Injected constructor (browser global by default; pass `ws` in Node). */
  WebSocket?: WebSocketCtor;
  pingIntervalMs?: number;
  /** No frame at all this long after a ping: the connection is dead, whatever the socket says. Default 10 s. */
  pongTimeoutMs?: number;
  /** A socket or a token that is not there after this long is given up and tried again. Default 15 s. */
  connectTimeoutMs?: number;
  /** A `sub` the server neither answered nor refused after this long is sent again. Default 15 s. */
  subscribeTimeoutMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Called for `err` frames (e.g. forbidden topic). */
  onError?: (code: string, topic?: string, message?: string) => void;
  /**
   * Short-lived access JWT source, awaited before every (re)connect. The token travels as the
   * `ocw.auth.<jwt>` Sec-WebSocket-Protocol entry (never in the URL). A rejection carrying `status: 401`
   * means signed out and stops the client; any other rejection counts as a failed attempt (backoff).
   */
  getToken?: (opts: { force: boolean }) => Promise<string>;
  /**
   * For a client without `getToken` (the installed app, whose main process holds the proof): asked when the server
   * closes the socket as unauthorized. Only `false` stops the client; true or a rejection means the session was not
   * refused, so it reconnects with backoff. Without it such a close stops the client.
   */
  verifySession?: () => Promise<boolean>;
}

type ResyncListener = (resume: (lastSeq: number) => void) => void;

interface TopicState {
  listeners: Set<TopicListener>;
  lastSeq: number;
  subscribed: boolean;
  /** A refusal during the subscription handshake revokes the previous Work Zone read. */
  pendingSub: boolean;
  onResync: Set<ResyncListener>;
  onSubscribed: Set<(lastSeq: number) => void>;
  onInterrupted: Set<() => void>;
  /** Called once when the server drops the topic because access was lost (`revoked`), with that frame (its `cause`). */
  onRevoked: Set<(frame: RevokedFrame) => void>;
  /** A replay is in flight because we observed a gap. */
  replaying: boolean;
  /**
   * After replay truncation Work Zone needs the HTTP cutoff, including assistant prefixes.
   * Other topics continue from the server's next subscribed frame.
   */
  awaitingCursor: symbol | false;
  /** Listeners that show this conversation (RT-04): while > 0 the `sub` carries `presence: true`. */
  presence: number;
  /** Sends the `sub` again: after a transient refusal, or when nobody answered the last one. */
  retry: ReturnType<typeof setTimeout> | null;
  /** Transient refusals in a row, for the backoff; reset by `subscribed`. */
  refusals: number;
}

const OPEN = 1;
/** Refusals of a topic that say nothing about access: asked again on the same socket. */
const TRANSIENT_REFUSALS: ReadonlySet<string> = new Set(["subscribe_failed"]);
/** A probe after waking up waits less than an ordinary ping: somebody is looking at the screen. */
const WAKE_PONG_MS = 4_000;

/**
 * One socket, many topics. Durable frames are de-duplicated by (topic, seq) and delivered in order; a gap
 * (seq > lastSeq + 1) triggers a re-subscribe with afterSeq = lastSeq so the server replays what is missing.
 * On reconnect every topic is re-subscribed with its lastSeq (resume).
 */
export class RealtimeClient {
  readonly status: StoreApi<ConnectionState>;
  /** Who is here now per subscribed `conv`/`ws` topic (RT-04): topic → conn → member. */
  readonly presence: StoreApi<PresenceSnapshot>;
  private readonly opts: Required<
    Omit<RealtimeClientOptions, "onError" | "WebSocket" | "getToken" | "verifySession">
  > &
    Pick<RealtimeClientOptions, "onError" | "getToken" | "verifySession">;
  private readonly Ctor: WebSocketCtor;
  private ws: WebSocketLike | null = null;
  private topics = new Map<string, TopicState>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  /** Runs from a ping until any frame arrives. */
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  /** Runs while a token or a socket is on its way. */
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  /** Bumped on every open() and close(): a token that resolves for an older attempt is ignored. */
  private generation = 0;
  /** One forced token refresh per 4401; re-armed by a successful subscribe. */
  private authRetried = false;
  /** RT-04 away: the state this tab wants to show, and the last one the current socket was told. */
  private desiredPresence: PresenceState = "online";
  private sentPresence: PresenceState = "online";
  private presenceSentAt = Number.NEGATIVE_INFINITY;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  /** The socket was dropped because the browser reported no network (`setNetwork(false)`); undone by `setNetwork(true)`. */
  private offline = false;
  /** The client stopped because it was told the session is over; `wake()` asks once more. */
  private refused = false;

  constructor(options: RealtimeClientOptions) {
    const Ctor = options.WebSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
    if (!Ctor) throw new Error("No WebSocket implementation available; pass options.WebSocket");
    this.Ctor = Ctor;
    this.opts = {
      url: options.url,
      pingIntervalMs: options.pingIntervalMs ?? 25_000,
      pongTimeoutMs: options.pongTimeoutMs ?? 10_000,
      connectTimeoutMs: options.connectTimeoutMs ?? 15_000,
      subscribeTimeoutMs: options.subscribeTimeoutMs ?? 15_000,
      backoffBaseMs: options.backoffBaseMs ?? 1000,
      backoffMaxMs: options.backoffMaxMs ?? 30_000,
      onError: options.onError,
      getToken: options.getToken,
      verifySession: options.verifySession,
    };
    this.status = createStore<ConnectionState>(() => ({ status: "idle", attempt: 0, lastError: null }));
    this.presence = createStore<PresenceSnapshot>(() => ({ topics: {} }));
  }

  connect(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.open();
  }

  close(): void {
    this.stopped = true;
    this.offline = false;
    this.refused = false;
    this.generation++;
    this.clearTimers();
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    this.presenceTimer = null;
    const ws = this.ws;
    this.ws = null;
    ws?.close(1000, "client closed");
    this.suspendTopics();
    this.clearPresence();
    this.status.setState({ status: "closed" });
  }

  /**
   * The browser's network state (`online` / `offline` events). Offline drops the socket at once, because a dead network
   * can keep a socket "open" for minutes, and retries nothing until the network is back; status is `closed`. Online
   * reconnects at once, without waiting out a backoff. Topics keep their cursors either way, so the new socket's
   * subscriptions replay every frame that was missed. A client the app closed stays closed.
   */
  setNetwork(online: boolean): void {
    if (!online) {
      if (this.stopped) return;
      this.offline = true;
      this.stopped = true;
      this.generation++;
      this.clearTimers();
      const ws = this.ws;
      this.ws = null;
      if (ws) {
        ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
        ws.close(1000, "offline");
      }
      this.suspendTopics();
      this.clearPresence();
      this.status.setState({ status: "closed" });
      return;
    }
    if (this.offline) {
      this.offline = false;
      this.stopped = false;
      this.open();
      return;
    }
    if (!this.stopped && this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.open();
    }
  }

  /**
   * The person is back (the tab is visible, the window focused, the computer awake). A waiting reconnect runs now. An
   * open socket is asked for a sign of life with a short deadline, because after a sleep it can look open for minutes.
   * A client that stopped because its session was refused asks once more. A client the app closed stays closed.
   */
  wake(): void {
    if (this.offline) return;
    if (this.stopped) {
      if (!this.refused) return;
      this.refused = false;
      this.stopped = false;
      this.open();
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.open();
      return;
    }
    if (this.ws?.readyState === OPEN) this.probe(Math.min(WAKE_PONG_MS, this.opts.pongTimeoutMs));
  }

  lastSeq(topic: string): number {
    return this.topics.get(topic)?.lastSeq ?? 0;
  }

  /**
   * Subscribe to a topic. `afterSeq` is the seq of the snapshot you already hold (from the REST response);
   * events after it are replayed. `presence: true` marks a listener that shows the conversation: the user counts
   * as "here" and `client.presence` tracks the topic while at least one such listener is subscribed (background
   * watchers leave it out). `onRevoked` runs once if the server drops the topic because access was lost (RT-01):
   * the topic is then forgotten (no resubscribe on reconnect) and a later `subscribe` starts fresh. Returns an
   * unsubscribe function.
   */
  subscribe(
    topic: string,
    listener: TopicListener,
    opts: {
      afterSeq?: number;
      /** Resume from the completed HTTP snapshot only while this subscription owns the gap. */
      onResync?: ResyncListener;
      /** Sensitive surfaces may wait for authorization or close immediately on an uncertain cursor. */
      onSubscribed?: (lastSeq: number) => void;
      onInterrupted?: () => void;
      presence?: boolean;
      onRevoked?: (frame: RevokedFrame) => void;
    } = {},
  ): () => void {
    let state = this.topics.get(topic);
    if (!state) {
      state = {
        listeners: new Set(),
        lastSeq: opts.afterSeq ?? 0,
        subscribed: false,
        pendingSub: false,
        onResync: new Set(),
        onSubscribed: new Set(),
        onInterrupted: new Set(),
        onRevoked: new Set(),
        replaying: false,
        awaitingCursor: false,
        presence: 0,
        retry: null,
        refusals: 0,
      };
      this.topics.set(topic, state);
    } else if (opts.afterSeq !== undefined && opts.afterSeq > state.lastSeq) {
      state.lastSeq = opts.afterSeq;
      if (state.awaitingCursor) {
        state.awaitingCursor = false;
        state.subscribed = false;
      }
    }
    state.listeners.add(listener);
    // A caller may reuse the same function when mounting a replacement view.
    const onResync: ResyncListener = (resume) => opts.onResync?.(resume);
    if (opts.onResync) state.onResync.add(onResync);
    if (opts.onSubscribed) state.onSubscribed.add(opts.onSubscribed);
    if (opts.onInterrupted) state.onInterrupted.add(opts.onInterrupted);
    if (opts.onRevoked) state.onRevoked.add(opts.onRevoked);
    const becamePresent = opts.presence === true && state.presence++ === 0;
    // Not subscribed yet, or already subscribed without presence: (re-)send the sub with the current flag.
    if (!state.subscribed || becamePresent) this.sendSub(topic);

    const own = state;
    return () => {
      const s = this.topics.get(topic);
      // Gone (revoked) or replaced by a fresh subscription after a revoke: nothing of ours is left to undo.
      if (!s || s !== own) return;
      s.listeners.delete(listener);
      s.onResync.delete(onResync);
      if (opts.onSubscribed) s.onSubscribed.delete(opts.onSubscribed);
      if (opts.onInterrupted) s.onInterrupted.delete(opts.onInterrupted);
      if (opts.onRevoked) s.onRevoked.delete(opts.onRevoked);
      const leftPresence = opts.presence === true && --s.presence === 0;
      if (s.listeners.size === 0) {
        this.topics.delete(topic);
        this.clearRetry(s);
        this.send({ op: "unsub", topic });
        this.dropPresence(topic);
      } else if (leftPresence) {
        // Background listeners remain: keep the stream, stop being "here".
        this.dropPresence(topic);
        if (s.subscribed) this.sendSub(topic);
      }
    };
  }

  /** Reset the cursor for a topic after refetching its snapshot (e.g. after `resync`). */
  setLastSeq(topic: string, seq: number): void {
    const s = this.topics.get(topic);
    if (!s || !Number.isSafeInteger(seq) || seq < s.lastSeq) return;
    s.lastSeq = seq;
    s.awaitingCursor = false;
    this.sendSub(topic);
  }

  sendEphemeral(topic: string, type: string, data: unknown): void {
    if (type === EphemeralTypes.workSessionActivity) {
      const sub = this.topics.get(topic);
      if (!sub?.presence || !sub.subscribed || sub.pendingSub || sub.awaitingCursor) return;
    }
    this.send({ op: "eph", topic, type, data });
  }

  /**
   * This tab's own state in every conversation it shows (RT-04, D-04). Sent on the leading edge when it differs
   * from what the socket was last told; changes inside PRESENCE_CLIENT_THROTTLE_MS collapse into one trailing send
   * of the latest state. While disconnected it is only remembered: the next connection reports `away` before
   * re-subscribing (a new server connection starts online).
   */
  setPresence(state: PresenceState): void {
    this.desiredPresence = state;
    if (this.presenceTimer) return; // the trailing send picks up the latest state
    const wait = this.presenceSentAt + PRESENCE_CLIENT_THROTTLE_MS - Date.now();
    if (wait <= 0) {
      this.flushPresence();
      return;
    }
    if (state === this.sentPresence) return;
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      this.flushPresence();
    }, wait);
  }

  // ---- internals ----

  /** `force` bypasses the token cache (after the server closed the socket with 4401). */
  private open({ force }: { force: boolean } = { force: false }): void {
    const prev = this.status.getState();
    this.status.setState({ status: prev.attempt > 0 ? "reconnecting" : "connecting" });
    const generation = ++this.generation;
    const getToken = this.opts.getToken;
    if (!getToken) {
      this.construct();
      return;
    }
    // A token request that hangs (a proxy holding it during a restart) must not hold the connection with it.
    this.startConnectTimer(() => {
      this.generation++;
      this.status.setState({ lastError: "token timeout" });
      this.scheduleReconnect();
    });
    getToken({ force }).then(
      (token) => {
        if (this.stopped || generation !== this.generation) return;
        this.clearConnectTimer();
        this.construct([WS_PROTOCOL, `${WS_AUTH_PROTOCOL_PREFIX}${token}`]);
      },
      (err: unknown) => {
        if (this.stopped || generation !== this.generation) return;
        this.clearConnectTimer();
        if ((err as { status?: unknown } | null)?.status === 401) {
          // Signed out: there is no session to fetch a token for.
          this.refuse("unauthorized");
          return;
        }
        this.status.setState({ lastError: "token unavailable" });
        this.scheduleReconnect();
      },
    );
  }

  private construct(protocols?: string[]): void {
    let ws: WebSocketLike;
    try {
      ws = protocols ? new this.Ctor(this.opts.url, protocols) : new this.Ctor(this.opts.url);
    } catch (err) {
      this.status.setState({ lastError: String(err) });
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.startConnectTimer(() => this.drop("connect timeout"));
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.clearConnectTimer();
      this.status.setState({ status: "open", attempt: 0, lastError: null });
      // A new server connection starts online: report away first, so every join below is stored as away.
      this.sentPresence = "online";
      if (this.desiredPresence === "away") this.flushPresence();
      for (const topic of this.topics.keys()) this.sendSub(topic);
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => this.probe(this.opts.pongTimeoutMs), this.opts.pingIntervalMs);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      // Any frame proves the connection, not only a pong: a busy stream may put many frames before it.
      if (this.pongTimer) clearTimeout(this.pongTimer);
      this.pongTimer = null;
      this.onMessage(ev.data);
    };
    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.status.setState({ lastError: "socket error" });
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearTimers();
      this.suspendTopics();
      // Nobody is "here" for us while we are disconnected; the next `subscribed` brings a fresh snapshot.
      this.clearPresence();
      if (this.stopped) return;
      // 4401 = session revoked or token rejected. With a token source, refresh it once and reconnect: a
      // revoked session then fails the refresh with 401 and stops; a second 4401 before any successful
      // subscribe stops too. Without one, stop and let the app re-authenticate.
      if (ev.code === 4401 && this.opts.getToken && !this.authRetried) {
        this.authRetried = true;
        this.open({ force: true });
        return;
      }
      if (ev.code === 4401 || ev.code === 1008) {
        const verify = this.opts.verifySession;
        if (!verify) {
          this.refuse(ev.reason ?? "unauthorized");
          return;
        }
        // The installed app says 4401 for more than an ended session. Ask before giving up for good.
        const generation = ++this.generation;
        this.status.setState({ status: "reconnecting", lastError: ev.reason ?? "unauthorized" });
        const again = (signedIn: boolean) => {
          if (this.stopped || generation !== this.generation) return;
          this.clearConnectTimer();
          if (signedIn) this.scheduleReconnect();
          else this.refuse("unauthorized");
        };
        this.startConnectTimer(() => again(true));
        verify().then(again, () => again(true));
        return;
      }
      this.scheduleReconnect();
    };
  }

  /** The session is over (or the server says so): stop until the app signs in again or the person comes back. */
  private refuse(reason: string): void {
    this.stopped = true;
    this.refused = true;
    this.status.setState({ status: "closed", lastError: reason });
  }

  /** Gives up on the current socket without waiting for its close event, which a dead network never sends. */
  private drop(reason: string): void {
    const ws = this.ws;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    this.ws = null;
    ws.close(1000, reason);
    this.clearTimers();
    this.suspendTopics();
    this.clearPresence();
    this.status.setState({ lastError: reason });
    if (!this.stopped) this.scheduleReconnect();
  }

  /** Ping, and drop the socket unless something arrives within `deadline`. An earlier, closer deadline stands. */
  private probe(deadline: number): void {
    if (!this.send({ op: "ping" })) return;
    if (this.pongTimer) return;
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      this.drop("no answer");
    }, deadline);
  }

  private startConnectTimer(onTimeout: () => void): void {
    this.clearConnectTimer();
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (!this.stopped) onTimeout();
    }, this.opts.connectTimeoutMs);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  /** No socket: every topic keeps its cursor and is subscribed again on the next one. */
  private suspendTopics(): void {
    for (const t of this.topics.values()) {
      t.subscribed = false;
      t.replaying = false;
      t.awaitingCursor = false;
      t.refusals = 0;
      this.clearRetry(t);
    }
  }

  private clearRetry(s: TopicState): void {
    if (s.retry) clearTimeout(s.retry);
    s.retry = null;
  }

  private retrySub(topic: string, s: TopicState, delay: number): void {
    this.clearRetry(s);
    s.retry = setTimeout(() => {
      s.retry = null;
      if (this.topics.get(topic) === s && s.pendingSub) this.sendSub(topic);
    }, delay);
  }

  private scheduleReconnect(): void {
    const attempt = this.status.getState().attempt + 1;
    this.status.setState({ status: "reconnecting", attempt });
    const delay = backoffDelay(attempt - 1, this.opts.backoffBaseMs, this.opts.backoffMaxMs);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) this.open();
    }, delay);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.clearConnectTimer();
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.pongTimer = null;
  }

  /** Sends the desired state when the current socket was told something else (no-op while disconnected). */
  private flushPresence(): void {
    const state = this.desiredPresence;
    if (state === this.sentPresence) return;
    if (!this.send({ op: "presence", state })) return;
    this.sentPresence = state;
    this.presenceSentAt = Date.now();
  }

  private dropPresence(topic: string): void {
    const p = this.presence.getState();
    if (!p.topics[topic]) return;
    const { [topic]: _gone, ...rest } = p.topics;
    const { [topic]: _expired, ...generations } = p.generations ?? {};
    this.presence.setState(
      { topics: rest, ...(Object.keys(generations).length ? { generations } : {}) },
      true,
    );
  }

  private clearPresence(): void {
    if (Object.keys(this.presence.getState().topics).length) this.presence.setState({ topics: {} }, true);
  }

  private sendSub(topic: string): void {
    const s = this.topics.get(topic);
    if (!s) return;
    const frame: ClientFrame = {
      op: "sub",
      topic,
      afterSeq: s.lastSeq,
      ...(s.presence > 0 ? { presence: true } : {}),
    };
    if (this.send(frame)) {
      s.subscribed = true;
      s.pendingSub = true;
      this.retrySub(topic, s, this.opts.subscribeTimeoutMs);
    }
  }

  private revoke(frame: RevokedFrame) {
    const s = this.topics.get(frame.topic);
    if (!s) return;
    this.topics.delete(frame.topic);
    this.clearRetry(s);
    this.dropPresence(frame.topic);
    for (const cb of s.onRevoked) cb(frame);
  }

  /**
   * The server answered a `sub` with an error, so it holds no subscription for us. A transient one is asked again on
   * this socket, with backoff; a denial waits for the next connection.
   */
  private refusedSub(topic: string, s: TopicState, transient: boolean): void {
    s.replaying = false;
    if (!transient) {
      this.clearRetry(s);
      return;
    }
    s.pendingSub = true;
    const delay = 1_000 + backoffDelay(s.refusals++, this.opts.backoffBaseMs, this.opts.backoffMaxMs);
    this.retrySub(topic, s, delay);
  }

  private send(frame: ClientFrame): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== OPEN) return false;
    ws.send(JSON.stringify(ClientFrame.parse(frame)));
    return true;
  }

  private onMessage(raw: unknown): void {
    let parsed: ServerFrame;
    try {
      const text = typeof raw === "string" ? raw : String(raw);
      const r = ServerFrame.safeParse(JSON.parse(text));
      if (!r.success) return;
      parsed = r.data;
    } catch {
      return;
    }
    switch (parsed.op) {
      case "ev": {
        const s = this.topics.get(parsed.topic);
        if (!s || s.awaitingCursor) return;
        if (parsed.seq <= s.lastSeq) return; // duplicate
        if (parsed.seq > s.lastSeq + 1) {
          for (const cb of s.onInterrupted) cb();
          if (this.topics.get(parsed.topic) !== s) return;
          // Gap: ask the server to replay from our cursor; frames after the gap will be re-sent.
          if (!s.replaying) {
            s.replaying = true;
            this.sendSub(parsed.topic);
          }
          return;
        }
        s.lastSeq = parsed.seq;
        for (const l of s.listeners) l(parsed);
        return;
      }
      case "eph": {
        const s = this.topics.get(parsed.topic);
        if (!s || (s.awaitingCursor && parsed.topic.startsWith("ws:"))) return;
        for (const l of s.listeners) l(parsed);
        return;
      }
      case "subscribed": {
        this.authRetried = false;
        const s = this.topics.get(parsed.topic);
        if (s) {
          s.pendingSub = false;
          s.subscribed = true;
          s.replaying = false;
          s.refusals = 0;
          this.clearRetry(s);
          // Buffered live events can postdate the HTTP read. Replay from that read,
          // never from a later server head which would skip the buffered interval.
          if (s.awaitingCursor && parsed.topic.startsWith("ws:") && s.onResync.size) return;
          if (s.awaitingCursor && parsed.lastSeq > s.lastSeq) s.lastSeq = parsed.lastSeq;
          s.awaitingCursor = false;
          for (const cb of s.onSubscribed) cb(parsed.lastSeq);
        }
        return;
      }
      case "resync": {
        const s = this.topics.get(parsed.topic);
        if (!s || s.awaitingCursor) return;
        s.replaying = false;
        const request = Symbol();
        s.awaitingCursor = request;
        for (const cb of s.onResync) {
          cb((lastSeq) => {
            if (this.topics.get(parsed.topic) === s && s.awaitingCursor === request && s.onResync.has(cb))
              this.setLastSeq(parsed.topic, lastSeq);
          });
        }
        return;
      }
      case "err":
        if (parsed.topic) {
          const s = this.topics.get(parsed.topic);
          if (s?.pendingSub) this.refusedSub(parsed.topic, s, TRANSIENT_REFUSALS.has(parsed.code));
          if (parsed.code === "forbidden" && parsed.topic.startsWith("ws:") && s?.pendingSub)
            this.revoke({ op: "revoked", topic: parsed.topic, reason: "forbidden" });
          else for (const cb of s?.onInterrupted ?? []) cb();
        } else {
          for (const state of this.topics.values()) for (const cb of state.onInterrupted) cb();
        }
        this.opts.onError?.(parsed.code, parsed.topic, parsed.message);
        return;
      case "presence": {
        const sub = this.topics.get(parsed.topic);
        if (!sub?.presence || (parsed.generation !== undefined && sub.pendingSub)) return;
        const prev = this.presence.getState();
        const next = applyPresenceFrame(prev, parsed);
        if (next !== prev) this.presence.setState(next, true);
        return;
      }
      case "revoked": {
        // The server already dropped the subscription (and our presence): forget the topic, never unsub.
        this.revoke(parsed);
        return;
      }
      case "pong":
        return;
    }
  }
}
