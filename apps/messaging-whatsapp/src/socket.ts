import type { EventEmitter } from "node:events";
import { PERSONAL_SYNC_TYPES } from "./personal";
import { socketEndpoint, type Transport } from "./transport";

// Narrow structural port reviewed against the 7.1.0 Socket, Auth and Events declarations.
// Only this worker knows the provider API. There is no client fallback or implicit package load.
export type KeySet = Record<string, Record<string, unknown | null>>;
export interface AuthState {
  creds: Record<string, unknown>;
  keys: {
    get(kind: string, ids: string[]): Promise<Record<string, unknown>>;
    set(data: KeySet): Promise<void>;
  };
}
export type EventName =
  | "connection.update"
  | "creds.update"
  | "messages.upsert"
  | "messages.update"
  | "message-receipt.update"
  | "messaging-history.set"
  | "lid-mapping.update";
export interface Peer {
  ws: Pick<EventEmitter, "prependListener" | "off" | "listenerCount">;
  ev: {
    on(event: EventName, fn: (data: unknown) => void): void;
    off(event: EventName, fn: (data: unknown) => void): void;
    isBuffering?(): boolean;
  };
  user?: { id: string; lid?: string };
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  destroy(): Promise<void>;
  logout(): Promise<void>;
  /**
   * Phase 34: link by an 8-character code typed on the member's phone. Baileys stores the code and a placeholder
   * identity in the mutable creds; auth-state never persists either before registration.
   */
  requestPairingCode(phone: string, code?: string): Promise<string>;
  /** Phase 34: ask the phone for up to 50 messages older than the given one (results arrive as ON_DEMAND history). */
  fetchMessageHistory(
    count: number,
    key: { remoteJid: string; fromMe: boolean; id: string },
    timestampMs: number,
  ): Promise<string>;
  sendMessage(
    jid: string,
    content: { text: string; linkPreview: null },
    opts: { messageId: string },
  ): Promise<
    { key?: { id?: string | null; remoteJid?: string | null; fromMe?: boolean | null } } | undefined
  >;
}
const ignore = () => {};
const silent = {
  level: "silent",
  trace: ignore,
  debug: ignore,
  info: ignore,
  warn: ignore,
  error: ignore,
  fatal: ignore,
  child: () => silent,
};

// The initial inline bootstrap carries the LID mappings needed to apply an
// opt-out across sender aliases. We never fetch a history archive. The event
// boundary retains only mappings, never the included chats or messages.
function allowBootstrap(message: unknown) {
  if (
    !message ||
    typeof message !== "object" ||
    !("syncType" in message) ||
    message.syncType !== 0 ||
    !("initialHistBootstrapInlinePayload" in message)
  )
    return false;
  const inline = message.initialHistBootstrapInlinePayload;
  return inline instanceof Uint8Array && inline.byteLength > 0 && inline.byteLength <= 256 * 1024;
}
// Phase 34 personal mode: the member's own history, filtered in personal.ts before anything leaves. The bootstrap,
// recent and on-demand chunks only, inline or downloaded, at most 16 MiB (the transport's response cap). The phone sends
// a small account's first chunk inline with no fixed bound, and refusing it leaves the member with no chats at all. An
// archive is downloaded only from the exact path its notification announces (ADR-0170).
const HISTORY_BYTES = 16 * 1024 * 1024;
function allowPersonalHistory(message: unknown, network: Transport) {
  const m = message && typeof message === "object" ? (message as Record<string, unknown>) : {};
  if (m.syncType == null || !PERSONAL_SYNC_TYPES.includes(Number(m.syncType))) return false;
  const inline = m.initialHistBootstrapInlinePayload;
  if (
    inline != null &&
    !(inline instanceof Uint8Array && inline.byteLength > 0 && inline.byteLength <= HISTORY_BYTES)
  )
    return false;
  const size = Number(String(m.fileLength ?? 0));
  if (!Number.isSafeInteger(size) || size < 0 || size > HISTORY_BYTES) return false;
  // The release also asks with a sync type alone, to know whether to wait for history: nothing to download there.
  return m.directPath == null || network.allowArchive(m.directPath);
}
function configuration(auth: AuthState, network: Transport, personal = false) {
  return {
    auth,
    logger: silent,
    autoConnect: false,
    reconnect: false,
    markOnlineOnConnect: false,
    printQRInTerminal: false,
    emitOwnEvents: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: personal
      ? (message: unknown) => allowPersonalHistory(message, network)
      : allowBootstrap,
    generateHighQualityLinkPreview: false,
    enableAutoSessionRecreation: false,
    enableRecentMessageCache: false,
    getMessage: async () => undefined,
    waWebSocketUrl: socketEndpoint,
    connectTimeoutMs: 15000,
    defaultQueryTimeoutMs: 15000,
    agent: network.agent,
    options: { dispatcher: network.dispatcher, redirect: "error" as const },
  };
}
export type SocketConfig = ReturnType<typeof configuration>;
export interface Candidate {
  makeWASocket(options: SocketConfig): Peer;
  initAuthCreds(): Record<string, unknown>;
  BufferJSON: {
    replacer(key: string, value: unknown): unknown;
    reviver(key: string, value: unknown): unknown;
  };
  proto: { Message: { AppStateSyncKeyData: { fromObject(value: Record<string, unknown>): unknown } } };
}
export function makePeer(provider: Candidate, auth: AuthState, network: Transport, personal = false) {
  return provider.makeWASocket(configuration(auth, network, personal));
}
