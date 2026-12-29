import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import {
  type AgentChannelClientFrame,
  AgentChannelEventTypes,
  AgentChannelServerFrame,
  PrivateEvent,
  type PrivateTurns,
} from "./agent-channel-protocol.js";
import { backoffDelayMs, sleep } from "./backoff.js";
import type { CursorStore } from "./cursor-store.js";
import { STEER_SUPPORTED } from "./steer.js";
import { withPrivateTurn } from "./turn-auth.js";

export type DurableFrame = {
  type: string;
  seq: number;
  data: unknown;
  connectionId?: string;
  replay?: () => void;
};

export type EventStreamLogger = {
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
};

type PrivateHandler = (event: PrivateEvent, signal: AbortSignal) => Promise<void>;
const reserved = (name: unknown) =>
  typeof name === "string" && /^agent\.(helper|background)(?:\.|$)/.test(name);

export type EventStreamOptions = {
  steerSupported?: boolean;
  /** ADR-0156: the host offers completions, so the API may ask this cell for a chat's name. */
  titlesSupported?: boolean;
  /** Each installed handler owns a separate execution lane. No handlers means no capability. */
  privateTurns?: { helper?: PrivateHandler; review?: PrivateHandler };
  /** `ws(s)://…/agent-channel/v1/ws` */
  wsUrl: () => string;
  authHeader: () => string;
  /** `cell:<cellId>` (from GET /cell). */
  topic: string;
  cursor: CursorStore;
  /**
   * Returns the live baseline (`GET /cell` → lastSeq). Used when no cursor was persisted (start live,
   * never re-answer old mentions) and after a server `resync` (gap too large to replay).
   */
  baseline: () => Promise<number>;
  /** Handles one durable event. Business failures must not throw; a throw is logged and the event committed. */
  onEvent: (frame: DurableFrame) => Promise<void>;
  /**
   * 07.23 (D-17, Pitfall 3): event types handled on the control fast path (`agent.turn_stop.v1`): at admission, never
   * queued behind the ordered admission chain, never counted against `concurrency`, committed like any event. Absent =
   * every event is ordinary.
   */
  controlTypes?: ReadonlySet<string>;
  /** Handles one control frame (short: it only signals running work). A throw is logged and the frame committed. */
  onControl?: (frame: DurableFrame) => Promise<void>;
  signal: AbortSignal;
  log?: EventStreamLogger;
  onStatus?: (status: { connected: boolean; lastError?: string; lastSeq: number }) => void;
  /** Max events processed concurrently (OpenClaw still serialises per session lane). Default 8. */
  concurrency?: number;
  backoff?: { baseMs?: number; maxMs?: number };
  /** App-level `{op:"ping"}` + ws ping interval; the socket is dropped when nothing comes back. Default 25 s. */
  heartbeatMs?: number;
};

/**
 * Tracks in-flight seqs so the persisted cursor only moves past contiguous completed events.
 * Out-of-order completion never skips an unfinished event on replay.
 */
export class CommitTracker {
  private readonly pending = new Set<number>();
  private maxSeen: number;
  constructor(private committed: number) {
    this.maxSeen = committed;
  }
  get cursor(): number {
    return this.committed;
  }
  isKnown(seq: number): boolean {
    return seq <= this.maxSeen || this.pending.has(seq);
  }
  begin(seq: number): void {
    this.pending.add(seq);
    if (seq > this.maxSeen) this.maxSeen = seq;
  }
  /** Returns the new committable cursor. */
  complete(seq: number): number {
    this.pending.delete(seq);
    const lowestPending = this.pending.size === 0 ? Number.POSITIVE_INFINITY : Math.min(...this.pending);
    const next = Math.min(this.maxSeen, lowestPending - 1);
    if (next > this.committed) this.committed = next;
    return this.committed;
  }
}

function send(socket: WebSocket, frame: AgentChannelClientFrame): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
}

/**
 * Long-lived outbound WebSocket to the Agent Channel API: subscribe to the cell topic with the
 * persisted cursor (exactly-once replay), process events concurrently, commit contiguously,
 * reconnect with jittered backoff. Resolves only when `signal` aborts.
 */
export async function runEventStream(opts: EventStreamOptions): Promise<void> {
  const log = opts.log ?? {};
  const concurrency = Math.max(1, opts.concurrency ?? 8);
  const heartbeatMs = opts.heartbeatMs ?? 25_000;
  const persisted = await opts.cursor.load(opts.topic);
  let tracker = new CommitTracker(persisted ?? (await opts.baseline()));
  if (persisted === null) log.info?.(`no cursor for ${opts.topic}; starting live at seq ${tracker.cursor}`);
  const inflight = new Set<Promise<void>>();
  /** Control frames being handled (outside `inflight`: they never take an event slot). */
  const controls = new Set<Promise<void>>();
  const onControl = opts.onControl;
  let attempt = 0;

  /**
   * Runs one handler and commits its seq unless the account is stopping (then the successor replays it from the
   * cursor). The cursor only moves past contiguous completed seqs (CommitTracker).
   */
  async function runAndCommit(
    current: CommitTracker,
    durable: DurableFrame,
    handle: (frame: DurableFrame) => Promise<void>,
    kind: "event" | "control",
  ): Promise<void> {
    try {
      await handle(durable);
    } catch (error) {
      if (durable.type === AgentChannelEventTypes.external) {
        // Reconnect from the last contiguous acknowledgment. Only the API can grant the same operation again.
        if (current === tracker && !opts.signal.aborted) {
          tracker = new CommitTracker(current.cursor);
          durable.replay?.();
        }
        return;
      }
      log.error?.(
        `${kind} seq=${durable.seq} type=${durable.type} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // The account is stopping (e.g. OpenClaw replaced the plugin instance): leave the
    // event uncommitted so the successor instance replays it from the cursor.
    if (!opts.signal.aborted) {
      const cursor = current.complete(durable.seq);
      if (current === tracker) {
        await opts.cursor.save(opts.topic, cursor).catch((error: unknown) => {
          log.warn?.(`cursor save failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    }
  }

  while (!opts.signal.aborted) {
    let opened = false;
    let lastError: string | undefined;
    let resync = false;

    await new Promise<void>((resolve) => {
      let settled = false;
      const connection = new AbortController();
      const helper = opts.privateTurns?.helper,
        review = opts.privateTurns?.review;
      const offer: PrivateTurns | undefined =
        helper || review
          ? { version: 1, connectionId: randomUUID(), helpers: Boolean(helper), reviews: Boolean(review) }
          : undefined;
      let alive = true;
      let queue: Promise<void> = Promise.resolve();
      const connectionId = randomUUID();
      const socket = new WebSocket(opts.wsUrl(), {
        headers: { authorization: opts.authHeader() },
        handshakeTimeout: 15_000,
      });
      const heartbeat = setInterval(() => {
        if (!alive) {
          lastError = "heartbeat timeout";
          socket.terminate();
          return;
        }
        alive = false;
        try {
          socket.ping();
          send(socket, { op: "ping" });
        } catch {
          /* not open yet */
        }
      }, heartbeatMs);

      const finish = () => {
        if (settled) return;
        settled = true;
        connection.abort();
        clearInterval(heartbeat);
        opts.signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        socket.close(1000, "shutdown");
        finish();
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });

      socket.on("open", () => {
        opened = true;
        attempt = 0;
        send(socket, {
          op: "sub",
          topic: opts.topic,
          afterSeq: tracker.cursor,
          external: { version: 1, connectionId },
          ...(offer ? { privateTurns: offer } : {}),
          caps: {
            ...((opts.steerSupported ?? STEER_SUPPORTED) ? { steer: 1 as const } : {}),
            ...(opts.titlesSupported ? { titles: 1 as const } : {}),
          },
        });
        log.info?.(`agent channel connected (${opts.topic}, afterSeq=${tracker.cursor})`);
        opts.onStatus?.({ connected: true, lastSeq: tracker.cursor });
      });
      socket.on("pong", () => {
        alive = true;
      });
      socket.on("message", (raw) => {
        alive = true;
        let json: unknown;
        try {
          json = JSON.parse(raw.toString());
        } catch {
          log.warn?.("skipped malformed agent channel frame");
          return;
        }
        const parsed = AgentChannelServerFrame.safeParse(json);
        if (!parsed.success) return;
        const frame = parsed.data;
        switch (frame.op) {
          case "ev": {
            if (frame.topic !== opts.topic) return;
            const current = tracker;
            if (current.isKnown(frame.seq)) return; // replay overlap / duplicate delivery
            current.begin(frame.seq);
            const durable: DurableFrame = { type: frame.type, seq: frame.seq, data: frame.data };
            let handle = opts.onEvent;
            const inner = frame.data;
            if (
              reserved(frame.type) ||
              (inner && typeof inner === "object" && "type" in inner && reserved(inner.type))
            ) {
              // Unknown private versions and invalid bindings are committed as
              // withheld. They never enter the ordinary event or control bridge.
              const parsed = PrivateEvent.safeParse(inner);
              handle = async () => {
                if (!parsed.success || !offer || connection.signal.aborted) return;
                const e = parsed.data;
                if (
                  e.type !== durable.type ||
                  e.seq !== durable.seq ||
                  e.connectionId !== offer.connectionId ||
                  e.organizationId !== e.cellId ||
                  `cell:${e.cellId}` !== opts.topic
                )
                  return;
                const run = e.type === "agent.helper.v1" ? helper : review;
                if (!run) return;
                try {
                  await withPrivateTurn(e, () => run(e, connection.signal));
                } catch {
                  log.warn?.("Private turn ended without a result");
                }
              };
            } else if (durable.type === AgentChannelEventTypes.external) {
              durable.connectionId = connectionId;
              durable.replay = () => socket.close(4000, "resume");
            } else if (onControl && opts.controlTypes?.has(durable.type)) {
              // 07.23 (D-17, Pitfall 3): a control frame (a Stop) is handled now, at admission: it never waits behind
              // the admission chain or for a free slot, so it reaches the turn it targets even with every slot taken.
              const control = runAndCommit(current, durable, onControl, "control");
              controls.add(control);
              void control.finally(() => controls.delete(control));
              return;
            }
            // Admission is ordered; execution is concurrent up to `concurrency`.
            queue = queue.then(async () => {
              while (inflight.size >= concurrency) await Promise.race(inflight);
              const task = runAndCommit(current, durable, handle, "event");
              inflight.add(task);
              void task.finally(() => inflight.delete(task));
            });
            return;
          }
          case "subscribed":
            log.info?.(`subscribed to ${frame.topic} (server lastSeq=${frame.lastSeq ?? "?"})`);
            return;
          case "resync":
            log.warn?.(`server requested resync of ${frame.topic} (gap too large); re-baselining`);
            resync = true;
            socket.close(4000, "resync");
            return;
          case "err":
            lastError = `${frame.code}${frame.message ? `: ${frame.message}` : ""}`;
            log.error?.(`agent channel error: ${lastError}`);
            if (frame.code === "forbidden" || frame.code === "subscribe_failed")
              socket.close(4001, frame.code);
            return;
          default:
            return;
        }
      });
      socket.on("unexpected-response", (_req, res) => {
        lastError = `handshake rejected: HTTP ${res.statusCode}`;
        log.warn?.(`agent channel ${lastError}`);
        res.resume();
        socket.terminate();
      });
      socket.on("error", (error) => {
        lastError = error.message;
        if (!settled && !opts.signal.aborted) log.warn?.(`agent channel socket error: ${error.message}`);
      });
      socket.on("close", () => {
        if (!opts.signal.aborted) opts.onStatus?.({ connected: false, lastError, lastSeq: tracker.cursor });
        finish();
      });
    });

    if (opts.signal.aborted) break;
    if (resync) {
      try {
        const base = await opts.baseline();
        tracker = new CommitTracker(base);
        await opts.cursor.save(opts.topic, base);
        continue; // resubscribe immediately from the new baseline
      } catch (error) {
        lastError = `resync baseline failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    const delay = backoffDelayMs(opened ? 0 : attempt, opts.backoff);
    attempt = opened ? 1 : attempt + 1;
    log.info?.(`agent channel reconnecting in ${delay} ms${lastError ? ` (${lastError})` : ""}`);
    try {
      await sleep(delay, opts.signal);
    } catch {
      break;
    }
  }
  // Let in-flight replies (and control frames) finish before the account stops.
  await Promise.allSettled([...inflight, ...controls]);
}
