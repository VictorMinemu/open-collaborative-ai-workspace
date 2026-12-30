import type { EventEmitter } from "node:events";
import type { PersonalTrace } from "@ocw/contracts";
import { PERSONAL_SYNC_TYPES } from "./personal";
import { type ReleaseLog, releaseLog, silent } from "./release-log";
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
  | "contacts.upsert"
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
  /** ADR-0180: read one of the account's synced collections again; its actions arrive as events. */
  resyncAppState(collections: readonly string[], isInitialSync: boolean): Promise<void>;
  /** ADR-0180: the groups the member is in, by id. */
  groupFetchAllParticipating(): Promise<Record<string, unknown>>;
  sendMessage(
    jid: string,
    content: { text: string; linkPreview: null },
    opts: { messageId: string },
  ): Promise<
    { key?: { id?: string | null; remoteJid?: string | null; fromMe?: boolean | null } } | undefined
  >;
}
const ignore = () => {};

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
function refusedHistory(m: Record<string, unknown>, network: Transport) {
  if (m.syncType == null || !PERSONAL_SYNC_TYPES.includes(Number(m.syncType))) return "refused_type";
  const inline = m.initialHistBootstrapInlinePayload;
  if (
    inline != null &&
    !(inline instanceof Uint8Array && inline.byteLength > 0 && inline.byteLength <= HISTORY_BYTES)
  )
    return "refused_size";
  const size = Number(String(m.fileLength ?? 0));
  if (!Number.isSafeInteger(size) || size < 0 || size > HISTORY_BYTES) return "refused_size";
  if (m.directPath != null && !network.allowArchive(m.directPath)) return "refused_path";
}
const NOTICES: Record<number, PersonalTrace> = {
  0: "notice_bootstrap",
  2: "notice_full",
  3: "notice_recent",
  6: "notice_on_demand",
};
// Conversations travel in these types only. Refusing another one (statuses, push names) loses no chat.
const CHAT_NOTICES: readonly number[] = [0, 2, 3];
/** What the session wants to know about a personal socket. The org inbox passes none. */
export interface PersonalWatch {
  trace(event: PersonalTrace): void;
  /** Whether a printed message is one the session saw arrive from the member's own phone. */
  fromPhone(line: string): boolean;
  /** A history that had chats was refused or could not be read. */
  historyLost(): void;
  /** Whether an address is the member's own account (any of its devices). */
  own(jid: unknown): boolean;
}
function allowPersonalHistory(message: unknown, network: Transport, watch: PersonalWatch) {
  const m = message && typeof message === "object" ? (message as Record<string, unknown>) : {};
  const refused = refusedHistory(m, network);
  // The release also asks with a sync type alone, to know whether to wait for history: that is no notice.
  if ([m.mediaKey, m.directPath, m.initialHistBootstrapInlinePayload].every((v) => v == null))
    return !refused;
  watch.trace(NOTICES[Number(m.syncType ?? -1)] ?? "notice_other");
  if (!refused) return true;
  watch.trace(refused);
  if (CHAT_NOTICES.includes(Number(m.syncType ?? -1))) watch.historyLost();
  return false;
}
const unwatched: PersonalWatch = {
  trace: ignore,
  historyLost: ignore,
  fromPhone: () => false,
  own: () => false,
};
function configuration(
  auth: AuthState,
  network: Transport,
  personal = false,
  watch: PersonalWatch = unwatched,
  phoneRetry = false,
) {
  return {
    auth,
    // ADR-0193 (reviewed patch): ask the member's own phone again for its message that could not be decrypted, at
    // most twice. Off unless the operator turned it on; never on an org inbox.
    ocwPhoneRetry: personal && phoneRetry,
    logger: (personal ? releaseLog(watch) : silent) as ReleaseLog,
    autoConnect: false,
    reconnect: false,
    markOnlineOnConnect: false,
    printQRInTerminal: false,
    emitOwnEvents: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: personal
      ? (message: unknown) => allowPersonalHistory(message, network, watch)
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
  proto: {
    Message: { AppStateSyncKeyData: { fromObject(value: Record<string, unknown>): unknown } };
    ExternalBlobReference: { decode(bytes: Uint8Array): { directPath?: string | null } };
    SyncdPatch: { decode(bytes: Uint8Array): { externalMutations?: { directPath?: string | null } | null } };
  };
}
export function makePeer(
  provider: Candidate,
  auth: AuthState,
  network: Transport,
  personal = false,
  watch?: PersonalWatch,
  phoneRetry = false,
) {
  return provider.makeWASocket(configuration(auth, network, personal, watch, phoneRetry));
}
