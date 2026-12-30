"use client";

import {
  chunkTerminalText,
  decodeWorkTerminalOutput,
  WORK_TERMINAL_CLOSE,
  type WorkspaceLiveTarget,
  type WorkTerminalClientFrame,
  type WorkTerminalOutput,
  WorkTerminalServerFrame,
  WS_AUTH_PROTOCOL_PREFIX,
  WS_PROTOCOL,
} from "@ocw/contracts";
import { installedLiveSocket, liveSocketUrl } from "@/components/browser/live-socket";
import { getAccessToken } from "@/lib/auth-token";
import { getRuntimeConfig } from "@/lib/config";

/**
 * One window's connection to a terminal (ADR-0203): `GET /api/v1/live/work-terminal/:id`, authenticated like the realtime
 * socket, or over the desktop bridge in the installed app. It says its size first, then the server sends the screen and
 * goes on from there; after a drop it connects again and gets the screen anew, so nothing is kept here. Nothing typed
 * or shown is logged.
 */

export type TerminalConnection = "connecting" | "open" | "reconnecting" | "ended";

export interface TerminalSocketHandlers {
  /** This window's size now, said on every connection before anything else. */
  size(): { cols: number; rows: number };
  onState(frame: WorkTerminalServerFrame): void;
  onOutput(frame: WorkTerminalOutput): void;
  /** `ended`: the server will not have this window back by itself; the list says whether the terminal still exists. */
  onStatus(status: TerminalConnection): void;
  /** A connection that never opened: the terminal may be gone. */
  onRefused(): void;
}

interface SocketLike {
  binaryType: string;
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number): void;
}
type SocketCtor = new (url: string, protocols: string[]) => SocketLike;

export interface TerminalSocketOptions {
  WebSocketCtor?: SocketCtor;
  url?: string;
  getToken?: (opts: { force?: boolean }) => Promise<string>;
  /** The server speaks at least every 15 s. */
  silenceMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  random?: () => number;
}

export interface TerminalSocket {
  type(data: string): void;
  resize(): void;
  ack(bytes: number): void;
  clear(): void;
  close(): void;
}

const OPEN = 1;
/** Below the wire's limit, and the desktop bridge's for one message, whatever escaping does to it. */
const INPUT_CHARS = 8_192;

export function connectTerminal(
  terminalId: string,
  handlers: TerminalSocketHandlers,
  options: TerminalSocketOptions = {},
): TerminalSocket {
  const target: WorkspaceLiveTarget = { kind: "work_terminal", id: terminalId };
  const bridge = options.WebSocketCtor ? undefined : getRuntimeConfig().workspace;
  const url = options.url ?? liveSocketUrl(target);
  const getToken = options.getToken ?? (bridge ? async () => "" : getAccessToken);
  const Ctor =
    options.WebSocketCtor ??
    (bridge ? (installedLiveSocket(bridge, target) as SocketCtor) : (WebSocket as unknown as SocketCtor));
  const silenceMs = options.silenceMs ?? 40_000;
  const base = options.backoffBaseMs ?? 500;
  const max = options.backoffMaxMs ?? 10_000;
  const random = options.random ?? Math.random;

  let ws: SocketLike | null = null;
  let stopped = false;
  let everOpened = false;
  let attempt = 0;
  let refreshed = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let silence: ReturnType<typeof setTimeout> | null = null;

  const send = (frame: WorkTerminalClientFrame) => {
    if (ws?.readyState === OPEN) ws.send(JSON.stringify(frame));
  };
  const quiet = () => {
    if (silence) clearTimeout(silence);
    silence = setTimeout(giveUp, silenceMs);
  };
  const clear = () => {
    if (retry) clearTimeout(retry);
    if (silence) clearTimeout(silence);
    retry = null;
    silence = null;
  };
  function again() {
    clear();
    if (stopped) return;
    handlers.onStatus(everOpened ? "reconnecting" : "connecting");
    const delay = Math.min(max, base * 2 ** Math.min(attempt++, 10)) * (0.5 + random() / 2);
    retry = setTimeout(() => {
      retry = null;
      void open(false);
    }, delay);
  }
  function giveUp() {
    const socket = ws;
    ws = null;
    if (socket) {
      socket.onclose = null;
      socket.onmessage = null;
      socket.close();
    }
    again();
  }
  /** The network or the page came back: no reason to wait for the next try. */
  function now() {
    if (stopped || !retry) return;
    clear();
    void open(false);
  }
  const onVisible = () => {
    if (document.visibilityState === "visible") now();
  };

  async function open(force: boolean): Promise<void> {
    let token: string;
    try {
      token = await getToken({ force });
    } catch {
      return again();
    }
    if (stopped) return;
    let socket: SocketLike;
    try {
      socket = new Ctor(url, [WS_PROTOCOL, `${WS_AUTH_PROTOCOL_PREFIX}${token}`]);
    } catch {
      return again();
    }
    ws = socket;
    socket.binaryType = "arraybuffer";
    let opened = false;
    /** A Blob (the desktop bridge) is read later: what follows waits for it. */
    let order: Promise<void> | null = null;
    quiet();
    const receive = (data: unknown) => {
      if (ws !== socket) return;
      if (typeof data === "string") {
        try {
          const frame = WorkTerminalServerFrame.safeParse(JSON.parse(data));
          if (frame.success) handlers.onState(frame.data);
        } catch {
          // Not ours.
        }
      } else if (data instanceof ArrayBuffer) {
        const frame = decodeWorkTerminalOutput(new Uint8Array(data));
        if (frame) handlers.onOutput(frame);
      }
    };
    socket.onopen = () => {
      if (ws !== socket) return;
      opened = true;
      everOpened = true;
      attempt = 0;
      refreshed = false;
      quiet();
      handlers.onStatus("open");
      send({ type: "resize", ...handlers.size() });
    };
    socket.onmessage = ({ data }) => {
      if (ws !== socket) return;
      quiet();
      if (!order && !(data instanceof Blob)) return receive(data);
      order = (order ?? Promise.resolve())
        .then(async () => receive(data instanceof Blob ? await data.arrayBuffer() : data))
        .catch(() => {});
    };
    socket.onerror = () => {};
    socket.onclose = ({ code }) => {
      if (ws !== socket) return;
      ws = null;
      clear();
      if (stopped) return;
      if (code === WORK_TERMINAL_CLOSE.done || code === WORK_TERMINAL_CLOSE.noPermission) {
        handlers.onStatus("ended");
        return;
      }
      if (code === WORK_TERMINAL_CLOSE.sessionExpired && !refreshed) {
        refreshed = true;
        void open(true);
        return;
      }
      if (!opened) handlers.onRefused();
      again();
    };
  }

  window.addEventListener("online", now);
  document.addEventListener("visibilitychange", onVisible);
  handlers.onStatus("connecting");
  void open(false);

  return {
    type(data) {
      for (const part of chunkTerminalText(data, INPUT_CHARS)) send({ type: "input", data: part });
    },
    resize: () => send({ type: "resize", ...handlers.size() }),
    ack: (bytes) => send({ type: "ack", bytes }),
    clear: () => send({ type: "clear" }),
    close() {
      stopped = true;
      clear();
      window.removeEventListener("online", now);
      document.removeEventListener("visibilitychange", onVisible);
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
