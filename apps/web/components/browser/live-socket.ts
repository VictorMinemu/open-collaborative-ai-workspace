"use client";

import {
  LIVE_LOST_CLOSE,
  type LiveClientFrame,
  LiveServerFrame,
  WORKSPACE_LIVE_FRAME_BYTES,
  type WorkspaceBridge,
  type WorkspaceLiveTarget,
  WS_AUTH_PROTOCOL_PREFIX,
  WS_PROTOCOL,
  workspaceLivePath,
} from "@ocw/contracts";
import { getAccessToken } from "@/lib/auth-token";
import { getRuntimeConfig } from "@/lib/config";

/**
 * The live-view socket of one browser context (07.8-22; P-08): `GET /api/v1/live/browser/:contextId` on the API's own
 * origin, authenticated exactly like the realtime socket (the short-lived access JWT as the `ocw.auth.<jwt>`
 * subprotocol, never in the URL). Text messages are `LiveServerFrame`s (parsed with the contract; anything else is
 * dropped); binary messages are JPEG frames, handed on as Blobs and never kept here. Each one is confirmed (`ack`), so
 * the server never queues old frames on a slow link (ADR-0153).
 *
 * In the installed app the document reaches no network: the same view goes through the desktop bridge, which proves the
 * session itself (`installedLiveSocket`).
 *
 * Reconnects with full-jitter backoff after a drop. A socket the browser does not report dead (a sleeping laptop, a
 * proxy that stopped forwarding) is caught by silence: the server sends every viewer its state at least every 10 s
 * (its heartbeat), so four 5-second checks without any message close it and reconnect. The checks count messages, not
 * clock time, so a jumping clock never kills a healthy socket. Close codes: 1000 after `ended` and 4403 after
 * `no_permission` are final (no reconnect); 4401 refreshes the token once.
 *
 * Control survives a drop (ADR-0153): a take asks for the lease's key, and the next socket comes back with it before
 * anything else. Until the server answered, the view stays `reconnecting` and what the server says of a page held by
 * "someone else" (this person, a moment ago) is not shown. A server that no longer has the lease leaves the person
 * watching (`onControlLost`).
 *
 * Nothing here logs: not a frame, not an input frame, not an error's message (P-10, Semgrep `ocw.live-input-logging`).
 */

export type LiveSocketStatus = "connecting" | "open" | "reconnecting" | "error" | "closed";

export interface LiveSocketHandlers {
  onServer(frame: LiveServerFrame): void;
  onFrame(jpeg: Blob): void;
  onStatus(status: LiveSocketStatus): void;
  /** The connection came back, but control had ended meanwhile. */
  onControlLost?(): void;
}

interface SocketLike {
  binaryType: string;
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}
type SocketCtor = new (url: string, protocols: string[]) => SocketLike;

export interface LiveSocketOptions {
  /** What is watched (default: the bot page `contextId`). */
  target?: WorkspaceLiveTarget;
  /** `wss://…/api/v1/live/browser/<id>`; default from the runtime config. */
  url?: string;
  getToken?: (opts: { force?: boolean }) => Promise<string>;
  WebSocketCtor?: SocketCtor;
  /** Silence checks (default every 5 s, 4 empty checks = dead). */
  checkMs?: number;
  quietChecks?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Attempts before a never-opened socket shows `error` (default 3), and after a drop (default 60: some minutes). */
  firstAttempts?: number;
  dropAttempts?: number;
  /** A socket that did not open, or a return to control nobody answered, is given up after this (default 10 s). */
  answerMs?: number;
  random?: () => number;
}

export interface LiveConnection {
  /** False when nothing was sent: the socket is not open, or control is still being recovered. */
  send(frame: LiveClientFrame): boolean;
  close(): void;
}

const OPEN = 1;
const FINAL_CLOSE = new Set([1000, 4403]);

export function liveSocketUrl(target: WorkspaceLiveTarget, apiUrl = getRuntimeConfig().apiUrl): string {
  return `${apiUrl.replace(/\/+$/, "").replace(/^http/, "ws")}${workspaceLivePath(target)}`;
}

/**
 * The socket of a live view in the installed app: the same lifecycle over the desktop bridge. The main process builds
 * the address and proves the session, so nothing given here is an address or a token.
 */
export function installedLiveSocket(bridge: WorkspaceBridge, target: WorkspaceLiveTarget): SocketCtor {
  return class InstalledLiveSocket implements SocketLike {
    readonly id = crypto.randomUUID();
    binaryType = "blob";
    readyState = 0;
    onopen: SocketLike["onopen"] = null;
    onmessage: SocketLike["onmessage"] = null;
    onclose: SocketLike["onclose"] = null;
    onerror: SocketLike["onerror"] = null;
    private readonly release: () => void;
    constructor() {
      this.release = bridge.subscribe((event) => {
        if (event.id !== this.id || this.readyState === 3) return;
        if (event.op === "close" || event.op === "ended") this.finish(event.code);
        else if (event.op === "open" && this.readyState === 0) {
          this.readyState = OPEN;
          this.onopen?.({});
        } else if (this.readyState !== OPEN) return;
        else if (event.op === "message") this.onmessage?.({ data: event.data });
        else if (
          event.op === "frame" &&
          event.data instanceof Uint8Array &&
          event.data.byteLength <= WORKSPACE_LIVE_FRAME_BYTES
        )
          this.onmessage?.({
            data: new Blob([event.data as Uint8Array<ArrayBuffer>], { type: "image/jpeg" }),
          });
      });
      if (!bridge.viewer) {
        queueMicrotask(() => this.finish(4401));
        return;
      }
      void bridge.socket({ id: this.id, op: "open", viewer: bridge.viewer, live: target }).then(
        (ok) => {
          if (!ok) this.finish(4401);
        },
        () => this.finish(1006),
      );
    }
    private finish(code: number) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.release();
      this.onclose?.({ code });
    }
    send(data: string) {
      if (this.readyState !== OPEN) return;
      // A refused frame is dropped, as the server drops one it does not accept; a dead bridge ends the socket.
      void bridge.socket({ op: "send", id: this.id, data }).catch(() => this.finish(1006));
    }
    close(code?: number) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.release();
      void bridge
        .socket({ op: "close", id: this.id, ...(code === LIVE_LOST_CLOSE ? { lost: true as const } : {}) })
        .catch(() => {});
    }
  };
}

export function connectLive(
  contextId: string,
  handlers: LiveSocketHandlers,
  options: LiveSocketOptions = {},
): LiveConnection {
  const target: WorkspaceLiveTarget = options.target ?? { kind: "browser", id: contextId };
  const bridge = options.WebSocketCtor ? undefined : getRuntimeConfig().workspace;
  const url = options.url ?? liveSocketUrl(target);
  const getToken = options.getToken ?? (bridge ? async () => "" : getAccessToken);
  const Ctor =
    options.WebSocketCtor ??
    (bridge ? installedLiveSocket(bridge, target) : (WebSocket as unknown as SocketCtor));
  const checkMs = options.checkMs ?? 5_000;
  const quietChecks = options.quietChecks ?? 4;
  const base = options.backoffBaseMs ?? 1_000;
  const max = options.backoffMaxMs ?? 5_000;
  const firstAttempts = options.firstAttempts ?? 3;
  const dropAttempts = options.dropAttempts ?? 60;
  const answerMs = options.answerMs ?? 10_000;
  const random = options.random ?? Math.random;

  let ws: SocketLike | null = null;
  let stopped = false;
  let final = false;
  let everOpened = false;
  let attempt = 0;
  let authRetried = false;
  let received = 0;
  let quiet = 0;
  let checker: ReturnType<typeof setInterval> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let answer: ReturnType<typeof setTimeout> | null = null;
  /** The key of the lease this person holds, and whether the server said they are in control with it. */
  let key: string | null = null;
  let inControl = false;
  let lastTake: Extract<LiveClientFrame, { type: "take" }> | null = null;
  /** A hand back the server did not confirm before the drop: said again once control is back. */
  let handBack: LiveClientFrame | null = null;
  /** The next socket asked for control back and was not answered yet; `held` is the page's state meanwhile. */
  let recovering = false;
  let held: LiveServerFrame | null = null;

  const clearTimers = () => {
    if (checker) clearInterval(checker);
    if (retry) clearTimeout(retry);
    if (answer) clearTimeout(answer);
    checker = null;
    retry = null;
    answer = null;
  };

  const stop = () => {
    stopped = true;
    clearTimers();
    if (typeof window !== "undefined") {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    }
  };

  const fail = () => {
    stop();
    handlers.onStatus("error");
  };

  const scheduleRetry = () => {
    recovering = false;
    held = null;
    attempt++;
    if (attempt >= (everOpened ? dropAttempts : firstAttempts)) {
      fail();
      return;
    }
    handlers.onStatus(everOpened ? "reconnecting" : "connecting");
    const delay = Math.floor(random() * Math.min(max, base * 2 ** (attempt - 1)));
    retry = setTimeout(() => {
      retry = null;
      if (!stopped) open(false);
    }, delay);
  };

  /** Gives a silent socket up: for the server this is a dropped connection, never a person closing the view. */
  const giveUp = (socket: SocketLike) => {
    if (ws !== socket) return;
    ws = null;
    socket.onclose = null;
    socket.close(LIVE_LOST_CLOSE);
    clearTimers();
    scheduleRetry();
  };

  function onOnline() {
    if (stopped || !retry) return;
    clearTimeout(retry);
    retry = null;
    open(false);
  }
  function onOffline() {
    if (ws) giveUp(ws);
  }

  const wire = (socket: SocketLike, frame: LiveClientFrame) => socket.send(JSON.stringify(frame));

  const settle = () => {
    recovering = false;
    held = null;
    if (answer) clearTimeout(answer);
    answer = null;
  };

  /** What the server says while control is being recovered. True when the frame was dealt with here. */
  const recover = (socket: SocketLike, frame: LiveServerFrame): boolean => {
    if (frame.type === "lease" && frame.resume === key) {
      const state = held;
      settle();
      inControl = true;
      handlers.onStatus("open");
      // The page's state may have come before the answer.
      if (state?.type === "state" && state.controller === "self") handlers.onServer(state);
      if (handBack) wire(socket, handBack);
      return false;
    }
    if (frame.type === "refused") {
      const state = held;
      settle();
      key = null;
      inControl = false;
      handBack = null;
      if (state) handlers.onServer(state);
      handlers.onStatus("open");
      handlers.onControlLost?.();
      return true;
    }
    if (frame.type === "state" && !final) {
      held = frame;
      return true;
    }
    return false;
  };

  /** Keeps the key while this person holds the page, and forgets it once the server says they do not. */
  const track = (frame: LiveServerFrame) => {
    if (frame.type === "lease" && frame.resume) key = frame.resume;
    if (frame.type !== "state") return;
    if (frame.state === "controlling" && frame.controller === "self") {
      inControl = true;
    } else if (inControl) {
      inControl = false;
      key = null;
      handBack = null;
    }
  };

  const open = (force: boolean) => {
    getToken({ force }).then(
      (token) => {
        if (stopped) return;
        let socket: SocketLike;
        try {
          socket = new Ctor(url, [WS_PROTOCOL, `${WS_AUTH_PROTOCOL_PREFIX}${token}`]);
        } catch {
          scheduleRetry();
          return;
        }
        ws = socket;
        socket.binaryType = "blob";
        // A network that swallows the handshake would otherwise hold the view for minutes.
        answer = setTimeout(() => giveUp(socket), answerMs);
        socket.onopen = () => {
          if (ws !== socket) return;
          if (answer) clearTimeout(answer);
          answer = null;
          everOpened = true;
          attempt = 0;
          received = 0;
          quiet = 0;
          if (key) {
            recovering = true;
            answer = setTimeout(() => giveUp(socket), answerMs);
            wire(socket, { ...(lastTake ?? { type: "take" }), resume: key });
          } else {
            handlers.onStatus("open");
          }
          checker = setInterval(() => {
            if (received === 0) quiet++;
            else quiet = 0;
            received = 0;
            // Silent for too long: the browser never said so, but nothing arrives. Close and start again.
            if (quiet >= quietChecks) giveUp(socket);
          }, checkMs);
        };
        socket.onmessage = (ev) => {
          if (ws !== socket) return;
          received++;
          const data = ev.data;
          if (typeof data === "string") {
            let parsed: ReturnType<typeof LiveServerFrame.safeParse>;
            try {
              parsed = LiveServerFrame.safeParse(JSON.parse(data));
            } catch {
              return;
            }
            if (!parsed.success) return;
            const frame = parsed.data;
            if (frame.type === "state" && (frame.state === "ended" || frame.state === "no_permission"))
              final = true;
            if (recovering && recover(socket, frame)) return;
            track(frame);
            handlers.onServer(frame);
          } else if (data instanceof Blob) {
            if (socket.readyState === OPEN) wire(socket, { type: "ack" });
            if (!recovering) handlers.onFrame(data);
          }
        };
        socket.onerror = () => {};
        socket.onclose = (ev) => {
          if (ws !== socket) return;
          ws = null;
          clearTimers();
          if (stopped) return;
          if (final || FINAL_CLOSE.has(ev.code)) {
            stop();
            // The state frame before the close says why; a bare final close is an error.
            handlers.onStatus(final ? "closed" : "error");
            return;
          }
          if (ev.code === 4401 && !authRetried) {
            authRetried = true;
            open(true);
            return;
          }
          scheduleRetry();
        };
      },
      (err: unknown) => {
        if (stopped) return;
        if ((err as { status?: unknown } | null)?.status === 401) {
          fail();
          return;
        }
        scheduleRetry();
      },
    );
  };

  if (typeof window !== "undefined") {
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
  }
  handlers.onStatus("connecting");
  open(false);

  return {
    send(frame) {
      const socket = ws;
      if (!socket || socket.readyState !== OPEN || recovering) return false;
      if (frame.type === "take") {
        lastTake = frame;
        wire(socket, { ...frame, resume: null });
        return true;
      }
      if (frame.type === "release") handBack = frame;
      wire(socket, frame);
      return true;
    },
    close() {
      stop();
      const socket = ws;
      ws = null;
      if (socket) {
        socket.onclose = null;
        socket.onmessage = null;
        socket.close(1000);
      }
    },
  };
}
