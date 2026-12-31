// Device Link client: one OUTBOUND WebSocket to `${serverUrl}/runtime/ws`. A bound device uses a
// fresh signed exchange and then proves possession on the exact socket.
// The daemon never listens on a TCP port. Frames produced while offline go to an in-memory append
// log and are replayed, in order, after the next successful connect.
// Server → device frames are capped at `DEVICE_LINK_MAX_COMMAND_FRAME_BYTES` (06.1, P-01): a larger one closes the
// socket with 1009 and the link reconnects; the API's hub refuses to send anything above the same limit.

import { randomUUID } from "node:crypto";
import {
  type ConfirmPromptOrigin,
  type ConnectorCallFrame,
  LOCAL_CONTROL_PENDING,
  LOCAL_CONTROL_PROOF_MS,
  LOCAL_CONTROL_RECENT_IDS,
  offersPromptOrigin,
  PROMPT_ORIGIN_TTL_MS,
  type PromptOriginConfirmFrame,
  type PromptOriginReceiptFrame,
} from "@ocw/contracts";
import {
  type AckFrame,
  type AssistantResend,
  type AssistantSegment,
  CommandFrame,
  DEVICE_CHECKOUT_VERSION,
  DEVICE_EVENT_RECEIPTS_VERSION,
  DEVICE_LINK_MAX_COMMAND_FRAME_BYTES,
  DEVICE_LINK_MAX_DEVICE_FRAME_BYTES,
  DEVICE_PARK_TIMEOUT_MS,
  DEVICE_PARK_VERSION,
  DEVICE_PROMPT_FILE_REFS_VERSION,
  DEVICE_RESUME_MAX_SESSIONS,
  DEVICE_RESUME_TIMEOUT_MS,
  DEVICE_RESUME_VERSION,
  DEVICE_SESSION_EDITOR_VERSION,
  DEVICE_SESSION_FILES_VERSION,
  DEVICE_SOCKET_PROOF_MAX_BYTES,
  DEVICE_SOCKET_PROOF_TIMEOUT_MS,
  type DeviceProof,
  type DeviceSocketChallenge,
  type DeviceToServerFrame,
  DrainAckFrame,
  type HelloFrame,
  offersSessionEditor,
  ParkAckFrame,
  type ResumeAckFrame,
  ResumeFrame,
  ServerToDeviceFrame,
  SessionEditorClaimFrame,
  SocketChallengeFrame,
  SocketProofFrame,
  type WorkspaceMcpCallFrame,
} from "@ocw/protocol";
import WebSocket from "ws";
import { errorMessage, type Logger, silentLogger } from "./logger.js";

export interface SignedDeviceCredential {
  token: string;
  expiresAtMs: number;
  refreshAtMs: number;
  deviceId: string;
  organizationId: string;
  sign: (challenge: DeviceSocketChallenge) => DeviceProof;
}

/**
 * ADR-0104 transition mode (`OCW_ACCEPT_LEGACY_DEVICE_TOKEN`): an unbound device JWT exchanged for a v0.6.8 `ocwd_`
 * token. The server sends no `socket.challenge` and expects no proof: `hello` goes first, as in v0.6.8. The ids are
 * checked against `welcome` only when this device knows them (a v0.6.8 install never saved its organization).
 */
export interface LegacyDeviceCredential {
  legacy: true;
  token: string;
  expiresAtMs: number;
  refreshAtMs: number;
  deviceId?: string;
  organizationId?: string;
}

export type DeviceLinkCredential = SignedDeviceCredential | LegacyDeviceCredential;

const isLegacy = (c: DeviceLinkCredential): c is LegacyDeviceCredential =>
  (c as LegacyDeviceCredential).legacy === true;

export interface DeviceLinkOptions {
  url: string;
  /** Each transport obtains an independent, time-bound signed credential (or, in transition mode, a legacy one). */
  getSignedCredential: (signal: AbortSignal) => Promise<DeviceLinkCredential>;
  onRevoked?: () => void;
  /**
   * ADR-0210: whatever `onOpenFrames` needs and may take long (asking each agent's CLI for its version). It runs before a
   * socket is opened, because the server waits only `DEVICE_SOCKET_PROOF_TIMEOUT_MS` for hello.
   */
  prepare?: () => Promise<void>;
  /** Hello first. Send the remaining initialization frames only after the handshake, before offline replay. */
  onOpenFrames: () => Promise<DeviceToServerFrame[]> | DeviceToServerFrame[];
  /** Re-read the live sessions after welcome. Omission means the inventory is unknown. */
  onResumeSessions?: () => string[] | undefined;
  onResumeCheckouts?: () => NonNullable<ResumeFrame["checkouts"]>;
  /** Run before replay or command delivery. Includes uncommitted entries the daemon must sequence past. */
  onEventSequences?: (floors: ReadonlyMap<string, number>) => void;
  /** Boot reports may be retired only after initialization frames were written on this socket. */
  onReady?: (committed?: ReadonlyMap<string, number>) => void;
  /** A partial message lost a segment to the queue bound. Only a real final may replace its prefix. */
  onAssistantGap?: (sessionId: string, attemptId: string, messageId: string) => void;
  /**
   * A negotiated power transition can pause a question, never authorize it. So can `renew`: the link closed only to open
   * again with a new credential, which it already has.
   */
  onDisconnect?: (reason: "park" | "disconnect" | "renew") => void;
  /** The link is about to close only to renew its credential: from now on nothing can be sent over it. */
  onRenewing?: () => void;
  /** The park lost its transport, expired or was interrupted before confirmation. */
  onParkFailed?: () => void;
  /** A negotiated recovery request carries identities only. It cannot revive a delivery. */
  onPromptReceipt?: (
    request: NonNullable<ResumeAckFrame["promptReceipts"]>[number],
    reply: (ack: AckFrame) => void,
  ) => void;
  /** A command reply belongs only to this delivery. */
  onCommand: (command: CommandFrame, reply: (ack: AckFrame) => void, current: () => boolean) => void;
  /**
   * Every other server frame that parses (`welcome`, `projects.ack`, `error`, and 07.11's `runtime.config`, PD-03).
   * A frame that does not parse is ignored with a debug log, as before.
   */
  onServerFrame?: (frame: Exclude<ServerToDeviceFrame, CommandFrame>) => void;
  logger?: Logger;
  heartbeatMs?: number;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  maxOfflineFrames?: number;
  maxOfflineBytes?: number;
  /** Largest server message accepted, in bytes. Default (and production value): `DEVICE_LINK_MAX_COMMAND_FRAME_BYTES`. */
  maxPayload?: number;
  /** Injection point for tests. */
  createSocket?: (url: string, headers: Record<string, string>) => WebSocket;
}

/** Between two tries of getting the next credential while the link still works. */
const RENEW_RETRY_MS = 10_000;
/** A server that does not answer the end of the old link must not hold the next one. */
const RENEW_CLOSE_MS = 1_000;

/** One immutable copy of the wire data. Never hold a retired socket in the log. */
interface QueuedFrame {
  json: string;
  bytes: number;
  type: DeviceToServerFrame["type"];
  sessionId?: string;
  localSeq?: number;
  sentOn?: number;
  segment?: Pick<AssistantSegment, "attemptId" | "messageId" | "start">;
  keyedFinal?: boolean;
  replayedOn?: number;
}

/** A checkout observation and a recovery decision belong only to their original command delivery.
 * Preserve ordinary starts and sequence numbers for receipt replay, even across a downgrade. */
function withoutCheckout(frame: DeviceToServerFrame): DeviceToServerFrame {
  if (
    frame.type === "event" &&
    frame.event.type === "session.started" &&
    (frame.event.checkout !== undefined || frame.event.startCommandId !== undefined)
  ) {
    const {
      checkout: _checkout,
      startCommandId: _start,
      checkoutGeneration: _generation,
      ...event
    } = frame.event;
    return { ...frame, event };
  }
  if (frame.type === "ack" && frame.checkoutConflict)
    return { type: "ack", commandId: frame.commandId, ok: false, error: "checkout_busy" };
  return frame;
}

export class DeviceLink {
  private ws: WebSocket | null = null;
  private readonly offline: QueuedFrame[] = [];
  private queuedBytes = 0;
  private readonly pendingSessions = new Map<string, number>();
  private connection = 0;
  private receipts = false;
  private assistantSegments = false;
  private terminalOutput = false;
  private checkoutSelected = false;
  private sessionFilesSelected = false;
  private editorSocket?: AbortController;
  private originSelected = false;
  private readonly pendingOrigins = new Map<string, (receipt?: PromptOriginReceiptFrame) => void>();
  private readonly usedOrigins = new Map<string, number>();
  private receiptOwner?: string;
  private attempts = 0;
  private stopped = true;
  private revoked = false;
  private exchange?: AbortController;
  private signed?: DeviceLinkCredential;
  private renewal?: NodeJS.Timeout;
  /** The credential of the link that replaces this one. */
  private next?: { exchange: AbortController; signed?: DeviceLinkCredential };
  private proofTimeout?: NodeJS.Timeout;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private ready = false;
  private handshake: {
    hello: HelloFrame;
    initial: DeviceToServerFrame[];
    welcome?: Extract<ServerToDeviceFrame, { type: "welcome" }>;
    deadline: NodeJS.Timeout;
  } | null = null;
  private drainSupported = false;
  private parkRequestId?: string;
  private parking?: { done: Promise<void>; finish: () => void };
  private wakeTimer?: NodeJS.Timeout;
  private lastWake?: number;
  private lastHeartbeat?: number;
  /** Every retirement invalidates outstanding exchanges and queued reconnect callbacks. */
  private generation = 0;
  private readonly log: Logger;
  droppedFrames = 0;

  constructor(private readonly opts: DeviceLinkOptions) {
    if (typeof opts.getSignedCredential !== "function") throw new Error("Signed device source required");
    this.log = opts.logger ?? silentLogger;
  }

  get connected(): boolean {
    return (
      !this.revoked &&
      !this.wakeTimer &&
      !this.clockGap() &&
      this.ready &&
      this.ws?.readyState === WebSocket.OPEN &&
      !!this.signed &&
      Date.now() < this.signed.expiresAtMs
    );
  }

  /** One abort signal per negotiated and resumed socket. Retirement is final,
   * even when the client reconnects as the same device. */
  get editorConnection(): AbortSignal | undefined {
    return !this.stopped && this.connected ? this.editorSocket?.signal : undefined;
  }

  private retireEditor() {
    this.editorSocket?.abort();
    this.editorSocket = undefined;
  }

  /** Another number for each socket that was opened. */
  get connectionId(): number {
    return this.connection;
  }

  /** HTTP transfers use only the JWT accepted by this live, fully initialized socket. */
  signedBearer(): string | undefined {
    return this.connected ? this.signed?.token : undefined;
  }

  /** True only while a live socket was admitted with a signed (bound) credential, never a legacy one. */
  signedConnection(): boolean {
    return this.connected && !!this.signed && !isLegacy(this.signed);
  }

  get queuedFrames(): number {
    return this.offline.length;
  }

  /** An origin confirmation is never replayable or eligible for the offline queue.
   * The receipt must arrive on this exact authenticated, resumed socket before both deadlines. */
  async confirmPromptOrigin(
    request: ConfirmPromptOrigin,
    signal: AbortSignal,
  ): Promise<PromptOriginReceiptFrame> {
    const ws = this.ws;
    const generation = this.generation;
    const { challengeId, operationId, expiresAt } = request;
    const now = Date.now();
    const deadline = Math.min(expiresAt, now + LOCAL_CONTROL_PROOF_MS);
    for (const [id, until] of this.usedOrigins) if (until <= now) this.usedOrigins.delete(id);
    if (
      !ws ||
      !this.connected ||
      this.stopped ||
      !this.originSelected ||
      signal.aborted ||
      !this.signed ||
      isLegacy(this.signed) ||
      this.signed.deviceId !== request.deviceId ||
      this.signed.organizationId !== request.organizationId ||
      deadline <= now ||
      expiresAt > now + PROMPT_ORIGIN_TTL_MS ||
      this.pendingOrigins.size >= LOCAL_CONTROL_PENDING ||
      this.usedOrigins.size >= LOCAL_CONTROL_RECENT_IDS ||
      this.pendingOrigins.has(challengeId) ||
      this.usedOrigins.has(challengeId)
    )
      throw new Error("Prompt origin unavailable");
    this.usedOrigins.set(challengeId, expiresAt);
    return new Promise((resolve, reject) => {
      const cancel = () => finish();
      const timer = setTimeout(cancel, deadline - now);
      const finish = (receipt?: PromptOriginReceiptFrame) => {
        if (this.pendingOrigins.get(challengeId) !== finish) return;
        this.pendingOrigins.delete(challengeId);
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        if (
          !receipt?.accepted ||
          receipt.challengeId !== challengeId ||
          receipt.operationId !== operationId ||
          signal.aborted ||
          Date.now() >= deadline ||
          this.generation !== generation ||
          this.ws !== ws ||
          !this.connected ||
          this.stopped ||
          !this.originSelected
        )
          reject(new Error("Prompt origin unavailable"));
        else resolve(receipt);
      };
      this.pendingOrigins.set(challengeId, finish);
      signal.addEventListener("abort", cancel, { once: true });
      const frame: PromptOriginConfirmFrame = { type: "prompt.origin.confirm", challengeId, operationId };
      try {
        ws.send(JSON.stringify(frame), (error) => {
          if (error) cancel();
        });
      } catch {
        cancel();
      }
    });
  }

  private retireOrigins() {
    this.originSelected = false;
    for (const finish of this.pendingOrigins.values()) finish();
  }

  start(): void {
    if (!this.stopped || this.revoked) return;
    this.stopped = false;
    this.connect();
  }

  /** Stop admission synchronously. Keep adapters and the receipt log alive.
   * A detached shell may never deliver resume. The first active heartbeat
   * after the bounded park window then performs the same fresh exchange. */
  suspend(): Promise<void> {
    if (this.stopped || this.wakeTimer) return this.parking?.done ?? Promise.resolve();
    const ws = this.ws;
    const requestId = this.connected ? this.parkRequestId : undefined;
    const wake = setTimeout(
      () => {
        if (this.wakeTimer === wake) this.resume();
      },
      Math.max(DEVICE_PARK_TIMEOUT_MS + 1, this.opts.heartbeatMs ?? 15_000),
    );
    this.wakeTimer = wake;
    wake.unref();
    this.retireAdmission(requestId ? "park" : "disconnect");
    if (!ws || !requestId) {
      this.dropTransport();
      return Promise.resolve();
    }
    const { promise: done, resolve } = Promise.withResolvers<void>();
    let confirmed = false;
    const finish = () => {
      if (this.parking?.finish !== finish) return;
      this.parking = undefined;
      clearTimeout(deadline);
      ws.off("message", receive);
      ws.off("close", finish);
      if (this.ws === ws) this.dropTransport();
      if (!confirmed) this.opts.onParkFailed?.();
      resolve();
    };
    const receive = (data: WebSocket.RawData, binary: boolean) => {
      if (binary || this.ws !== ws) return;
      try {
        const ack = ParkAckFrame.safeParse(JSON.parse(data.toString()));
        if (ack.success && ack.data.requestId === requestId) {
          confirmed = true;
          finish();
        }
      } catch {
        // Only the matching acknowledgement on this peer can confirm a park.
      }
    };
    const deadline = setTimeout(finish, DEVICE_PARK_TIMEOUT_MS);
    deadline.unref();
    this.parking = { done, finish };
    ws.on("message", receive);
    ws.once("close", finish);
    try {
      ws.send(JSON.stringify({ type: "park", requestId } satisfies DeviceToServerFrame), (error) => {
        if (error) finish();
      });
    } catch {
      finish();
    }
    return done;
  }

  /** The old network may still look open. Invalidate its callbacks before
   * opening another socket, even if suspend was lost or park is outstanding. */
  resume(): void {
    if (this.stopped) return;
    const now = Date.now();
    if (
      !this.wakeTimer &&
      this.lastWake !== undefined &&
      now >= this.lastWake &&
      now - this.lastWake < DEVICE_PARK_TIMEOUT_MS
    )
      return;
    this.lastWake = now;
    this.cancelSuspend();
    this.retireAdmission();
    this.dropTransport();
    this.attempts = 0;
    this.connect();
  }

  private cancelSuspend() {
    clearTimeout(this.wakeTimer);
    this.wakeTimer = undefined;
    this.parking?.finish();
  }

  private dropTransport() {
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState !== WebSocket.CLOSED) ws.terminate();
  }

  private retireAdmission(reason: "park" | "disconnect" = "disconnect") {
    this.generation++;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.clearHandshake();
    this.stopHeartbeat();
    this.clearAuthority();
    const wasReady = this.ready;
    this.ready = false;
    if (wasReady) this.opts.onDisconnect?.(reason);
  }

  /** End admission immediately. Keep an already negotiated writer available for the final ordered drain. */
  beginShutdown(): void {
    this.stopped = true;
    this.retireOrigins();
    this.retireEditor();
    this.cancelSuspend();
    this.lastWake = undefined;
    this.generation++;
    this.exchange?.abort();
    this.next?.exchange.abort();
    clearTimeout(this.renewal);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.clearHandshake();
    this.stopHeartbeat();
  }

  async stop({ drain = false }: { drain?: boolean } = {}): Promise<void> {
    this.beginShutdown();
    const ws = this.ws;
    const waitForEvents = drain && this.drainSupported && this.connected;
    this.ws = null;
    this.clearAuthority();
    if (this.ready) this.opts.onDisconnect?.("disconnect");
    this.ready = false;
    if (ws && waitForEvents) await drainSessionEvents(ws);
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close(1000, "daemon stopping");
        setTimeout(() => {
          ws.terminate();
          resolve();
        }, 1000).unref();
      });
    }
  }

  /**
   * Send a frame now, or append it to the offline log. Ephemeral frames (heartbeats,
   * `assistant.delta`) are dropped instead of logged.
   */
  send(frame: DeviceToServerFrame): void {
    if (this.revoked || frame.type === "prompt.origin.confirm" || frame.type === "session.editor.claim")
      return;
    if (
      frame.type === "session.files.result" &&
      (!this.sessionFilesSelected ||
        this.stopped ||
        !this.ws ||
        this.ws.bufferedAmount >= DEVICE_LINK_MAX_DEVICE_FRAME_BYTES ||
        Date.parse(frame.deadline) <= Date.now())
    )
      return;
    // Handshake, park and shutdown markers belong to a single socket and have dedicated writers.
    if (frame.type === "hello" || frame.type === "resume" || frame.type === "drain" || frame.type === "park")
      return;
    if (frame.type === "event" && frame.event.type === "command.output") {
      // Shed live output before it can compete with acknowledgements or enter the resend log.
      if (
        this.terminalOutput &&
        this.connected &&
        this.ws &&
        this.ws.bufferedAmount < DEVICE_LINK_MAX_DEVICE_FRAME_BYTES
      )
        this.trySend(frame);
      return;
    }
    if (frame.type === "event" && this.connected && !this.assistantSegments) {
      const { event } = frame;
      if (event.type === "assistant.segment" || (event.type === "assistant.delta" && event.attemptId)) return;
      if (event.type === "assistant.message" && event.attemptId)
        frame = { ...frame, event: { type: event.type, messageId: event.messageId, text: event.text } };
    }
    const ephemeral = isEphemeral(frame);
    const durable = frame.type === "event" && !ephemeral && frame.localSeq !== undefined;
    const retained = withoutCheckout(frame);
    const live = this.checkoutSelected && this.connected && !this.stopped ? frame : retained;
    if (this.connected && !(this.receipts && durable) && this.trySend(live)) return;
    if (ephemeral) return;
    const json = JSON.stringify(retained);
    const first = live !== retained ? JSON.stringify(live) : undefined;
    const queued: QueuedFrame = {
      type: frame.type,
      json,
      bytes: Buffer.byteLength(first ?? json),
      ...(durable && frame.type === "event" ? { sessionId: frame.sessionId, localSeq: frame.localSeq } : {}),
    };
    if (frame.type === "event") {
      const event = frame.event;
      if (event.type === "assistant.segment")
        queued.segment = { attemptId: event.attemptId, messageId: event.messageId, start: event.start };
      if (event.type === "assistant.message" && event.attemptId) queued.keyedFinal = true;
    }
    this.retain(queued);
    if (this.connected && this.ws && this.receipts && durable && this.offline.at(-1) === queued) {
      try {
        this.writeEvent(this.ws, queued, first);
      } catch {
        this.ws.close(1011, "event send failed");
      }
    }
  }

  private retain(item: QueuedFrame) {
    const maxBytes = this.opts.maxOfflineBytes ?? 8 * 1024 * 1024;
    const maxFrames = this.opts.maxOfflineFrames ?? 10_000;
    const before = this.droppedFrames;
    if (item.bytes > Math.min(maxBytes, DEVICE_LINK_MAX_DEVICE_FRAME_BYTES)) {
      // A single oversize frame cannot be recovered by evicting otherwise replayable events.
      this.droppedFrames++;
      this.discardSuffix(item);
    } else {
      this.offline.push(item);
      this.queuedBytes += item.bytes;
      if (item.sessionId)
        this.pendingSessions.set(item.sessionId, (this.pendingSessions.get(item.sessionId) ?? 0) + 1);
      while (
        this.offline.length &&
        (this.offline.length > maxFrames ||
          this.queuedBytes > maxBytes ||
          this.pendingSessions.size > DEVICE_RESUME_MAX_SESSIONS)
      ) {
        // Prefer maintenance audit records under pressure. A full queue still has a hard memory bound.
        const oldest = this.offline.findIndex((f) => f.type !== "runtime.update.run");
        const index = oldest === -1 ? 0 : oldest;
        const lost = this.offline[index]!;
        this.removeAt(index);
        this.droppedFrames++;
        this.discardSuffix(lost);
      }
    }
    if (before === this.droppedFrames) return;
    if (before === 0 || Math.floor(before / 1000) !== Math.floor(this.droppedFrames / 1000))
      this.log.warn("device history gap, requesting reconciliation", { dropped: this.droppedFrames });
    // An offline peer already has a fresh inventory exchange pending.
    if (this.connected && this.receipts) this.ws?.close(1011, "history gap");
  }

  /** Once a byte range is unavailable, a later segment would permanently block
   * the receipt cursor. Preserve other messages and the authoritative final. */
  private discardSuffix(lost: QueuedFrame) {
    if (!lost.segment || !lost.sessionId) return;
    const { attemptId, messageId, start } = lost.segment;
    for (let i = this.offline.length - 1; i >= 0; i--) {
      const row = this.offline[i]!;
      if (
        row.sessionId === lost.sessionId &&
        row.segment?.attemptId === attemptId &&
        row.segment.messageId === messageId &&
        row.segment.start >= start
      ) {
        this.removeAt(i);
        this.droppedFrames++;
      }
    }
    this.opts.onAssistantGap?.(lost.sessionId, attemptId, messageId);
  }

  /** A gap holds subsequent events for this session, so replay the retained
   * suffix in its original order. Never reconstruct bytes or change a localSeq. */
  private resendAssistant(ws: WebSocket, request: AssistantResend) {
    if (!this.receipts || !this.assistantSegments || this.ws !== ws || !this.connected) return;
    const { sessionId, messageId, attemptId, start } = request;
    const first = this.offline.findIndex(
      (row) =>
        row.sentOn === this.connection &&
        row.sessionId === sessionId &&
        row.segment?.messageId === messageId &&
        row.segment.attemptId === attemptId &&
        row.segment.start === start,
    );
    if (first < 0 || this.offline[first]!.replayedOn === this.connection) return;
    this.offline[first]!.replayedOn = this.connection;
    try {
      for (let i = first; i < this.offline.length; i++) {
        const row = this.offline[i]!;
        if (row.sessionId === sessionId && row.sentOn === this.connection) this.writeEvent(ws, row);
      }
    } catch {
      ws.close(1011, "assistant replay failed");
    }
  }

  private removeAt(index: number) {
    const item = this.offline[index]!;
    this.offline.splice(index, 1);
    this.queuedBytes -= item.bytes;
    if (!item.sessionId) return;
    const count = this.pendingSessions.get(item.sessionId)!;
    if (count === 1) this.pendingSessions.delete(item.sessionId);
    else this.pendingSessions.set(item.sessionId, count - 1);
  }

  private writeEvent(ws: WebSocket, queued: QueuedFrame, first?: string) {
    queued.sentOn = this.connection;
    ws.send(first ?? queued.json, (error) => {
      if (error && this.ws === ws && ws.readyState === WebSocket.OPEN) ws.close(1011, "event send failed");
    });
  }

  /**
   * 07.13 (D-15, PD-12): one binary message (a live browser frame) now, or nothing: false when the socket is not open
   * or the bytes exceed `DEVICE_LINK_MAX_DEVICE_FRAME_BYTES` (the API's inbound limit, which would close the link).
   * Never queued offline, unlike JSON frames: a stale frame is worth nothing.
   */
  sendBinary(bytes: Uint8Array): boolean {
    if (!this.connected || bytes.length > DEVICE_LINK_MAX_DEVICE_FRAME_BYTES) return false;
    try {
      this.ws?.send(bytes, { binary: true });
      return true;
    } catch (err) {
      this.log.debug("binary send failed", { error: errorMessage(err) });
      return false;
    }
  }

  /** A claim belongs to an already pending local operation. Never replay it. */
  sendEditorClaim(frame: SessionEditorClaimFrame, connection: AbortSignal): boolean {
    const parsed = SessionEditorClaimFrame.safeParse(frame);
    if (
      !parsed.success ||
      connection.aborted ||
      connection !== this.editorConnection ||
      !this.ws ||
      this.ws.bufferedAmount >= DEVICE_LINK_MAX_DEVICE_FRAME_BYTES
    )
      return false;
    return this.trySend(parsed.data);
  }

  /** Never fall back to the offline log, even on a send failure. */
  sendWorkspaceCall(frame: WorkspaceMcpCallFrame): boolean {
    return this.connected && this.trySend(frame);
  }

  /** 07.42 (ADR-0117): one connector call now, or nothing: it holds a person's data and belongs to the running prompt. */
  sendConnectorCall(frame: ConnectorCallFrame): boolean {
    return this.connected && this.trySend(frame);
  }

  private trySend(frame: DeviceToServerFrame): boolean {
    try {
      this.ws?.send(JSON.stringify(frame));
      return true;
    } catch (err) {
      this.log.warn("send failed", { error: errorMessage(err) });
      return false;
    }
  }

  private connect(): void {
    if (this.stopped || this.wakeTimer) return;
    const generation = ++this.generation;
    const exchange = new AbortController();
    this.exchange = exchange;
    void this.authorize(generation, exchange);
  }

  private async authorize(generation: number, exchange: AbortController): Promise<void> {
    const current = () =>
      this.generation === generation && !this.stopped && !exchange.signal.aborted && !this.ws;
    try {
      const signed = await this.credential(exchange.signal);
      if (!current()) return;
      this.openSocket(signed);
    } catch {
      if (!current()) return;
      this.clearAuthority();
      this.log.warn("signed device exchange failed");
      this.scheduleReconnect();
    }
  }

  private async credential(signal: AbortSignal): Promise<DeviceLinkCredential> {
    // A failure here comes back in `onOpenFrames`, which reports it.
    if (this.opts.prepare) await this.opts.prepare().catch(() => {});
    signal.throwIfAborted();
    const signed = await this.opts.getSignedCredential(signal);
    if (
      !signed.token ||
      (!isLegacy(signed) && typeof signed.sign !== "function") ||
      !Number.isSafeInteger(signed.refreshAtMs) ||
      !Number.isSafeInteger(signed.expiresAtMs) ||
      signed.refreshAtMs <= Date.now() ||
      signed.refreshAtMs >= signed.expiresAtMs
    )
      throw new Error("Invalid signed device response");
    return signed;
  }

  /**
   * ADR-0210: the next link has all it needs before this one closes, so the computer is away for a moment only. While the
   * credential of this one still counts, a failed try is repeated.
   */
  private async renew(ws: WebSocket, signed: DeviceLinkCredential): Promise<void> {
    const current = () => this.ws === ws && this.signed === signed && !this.stopped && !this.wakeTimer;
    if (!current() || this.next) return;
    // A credential counts only while its own exchange does, and this link's ends with the link.
    const exchange = new AbortController();
    this.next = { exchange };
    try {
      const next = await this.credential(exchange.signal);
      if (!current()) return;
      this.next.signed = next;
    } catch {
      if (!current()) return;
      this.next = undefined;
      this.log.warn("device credential could not be renewed yet");
      if (signed.expiresAtMs - Date.now() > 2 * RENEW_RETRY_MS) {
        this.renewal = setTimeout(() => void this.renew(ws, signed), RENEW_RETRY_MS);
        this.renewal.unref();
        return;
      }
    }
    if (this.next?.signed) this.opts.onRenewing?.();
    ws.close(1000, "renewing device credential");
    setTimeout(() => {
      if (this.ws === ws) ws.terminate();
    }, RENEW_CLOSE_MS).unref();
  }

  private clearAuthority() {
    this.retireOrigins();
    this.retireEditor();
    this.parkRequestId = undefined;
    this.checkoutSelected = false;
    this.sessionFilesSelected = false;
    this.terminalOutput = false;
    this.exchange?.abort();
    this.exchange = undefined;
    clearTimeout(this.renewal);
    clearTimeout(this.proofTimeout);
    this.renewal = undefined;
    this.next?.exchange.abort();
    this.next = undefined;
    this.proofTimeout = undefined;
    this.signed = undefined;
  }

  private openSocket(signed: DeviceLinkCredential): void {
    const headers = { Authorization: `Bearer ${signed.token}` };
    let ws: WebSocket;
    try {
      ws = this.opts.createSocket
        ? this.opts.createSocket(this.opts.url, headers)
        : new WebSocket(this.opts.url, {
            headers,
            handshakeTimeout: 10_000,
            perMessageDeflate: false,
            maxPayload: this.opts.maxPayload ?? DEVICE_LINK_MAX_COMMAND_FRAME_BYTES,
          });
    } catch (err) {
      this.clearAuthority();
      this.log.error("cannot create websocket", { error: errorMessage(err) });
      this.scheduleReconnect();
      return;
    }
    this.drainSupported = false;
    this.receipts = false;
    this.checkoutSelected = false;
    this.connection++;
    this.ws = ws;
    this.signed = signed;
    // A legacy (unbound) socket gets no challenge: hello goes first, as in v0.6.8.
    let waitingForProof = !isLegacy(signed);
    this.renewal = setTimeout(
      () => void this.renew(ws, signed),
      Math.max(0, signed.refreshAtMs - Date.now()),
    );
    this.renewal.unref();

    ws.on("open", () => {
      if (this.ws !== ws || this.stopped) return;
      if (!waitingForProof) {
        void this.onOpen(ws);
        return;
      }
      this.proofTimeout = setTimeout(() => {
        if (this.ws === ws && !this.ready) ws.close(4401, "socket proof timeout");
      }, DEVICE_SOCKET_PROOF_TIMEOUT_MS);
      this.proofTimeout.unref();
    });
    ws.on("message", (data, binary) => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN || this.stopped || this.wakeTimer) return;
      if (this.clockGap()) return this.resume();
      if (Date.now() >= signed.expiresAtMs) return ws.close(4401, "credential expired");
      if (waitingForProof && !isLegacy(signed)) {
        waitingForProof = false;
        try {
          if (binary || Buffer.byteLength(data.toString()) > DEVICE_SOCKET_PROOF_MAX_BYTES) throw new Error();
          const { challenge } = SocketChallengeFrame.parse(JSON.parse(data.toString()));
          if (
            challenge.deviceId !== signed.deviceId ||
            challenge.organizationId !== signed.organizationId ||
            challenge.expiresAt <= Date.now() ||
            challenge.expiresAt > Date.now() + DEVICE_SOCKET_PROOF_TIMEOUT_MS
          )
            throw new Error();
          const proof = SocketProofFrame.parse({
            type: "socket.proof",
            challengeId: challenge.challengeId,
            proof: signed.sign(challenge),
          });
          if (this.ws !== ws || this.stopped || Date.now() >= challenge.expiresAt) throw new Error();
          ws.send(JSON.stringify(proof));
          void this.onOpen(ws);
        } catch {
          ws.close(4426, "invalid socket challenge");
        }
        return;
      }
      if (!binary) this.onMessage(ws, data);
    });
    ws.on("unexpected-response", (_req, res) => {
      if (this.ws !== ws) return;
      const status = res.statusCode ?? 0;
      if (status === 401 || status === 403) {
        this.log.error("device token rejected by server", { status });
      } else this.log.warn("unexpected handshake response", { status });
      ws.terminate();
    });
    ws.on("error", (err) => this.log.debug("websocket error", { error: errorMessage(err) }));
    ws.on("close", (code) => {
      if (this.ws !== ws) return;
      const wasReady = this.ready;
      const revoked = code === 4403;
      if (revoked) {
        // Seal all outbound traffic and replay before invoking any asynchronous cleanup.
        this.revoked = true;
        this.stopped = true;
        this.generation++;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        this.offline.length = 0;
        this.pendingSessions.clear();
        this.queuedBytes = 0;
      }
      this.clearHandshake();
      this.ready = false;
      this.ws = null;
      const next = this.stopped || this.wakeTimer || !this.next?.signed ? undefined : this.next;
      if (next) this.next = undefined;
      this.clearAuthority();
      this.stopHeartbeat();
      if (revoked) {
        this.cancelSuspend();
        this.opts.onRevoked?.();
      }
      if (wasReady) {
        this.opts.onDisconnect?.(next ? "renew" : "disconnect");
        this.log.info("disconnected from server", { code });
      } else if (!this.stopped) this.log.warn("connection closed before the handshake finished", { code });
      if (next?.signed) {
        this.generation++;
        this.exchange = next.exchange;
        this.openSocket(next.signed);
      } else this.scheduleReconnect();
    });
  }

  private async onOpen(ws: WebSocket): Promise<void> {
    try {
      const [hello, ...initial] = await this.opts.onOpenFrames();
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN || this.stopped) return;
      if (!this.signed || Date.now() >= this.signed.expiresAtMs) return ws.close(4401, "credential expired");
      if (hello?.type !== "hello") throw new Error("hello required");
      if (
        initial.some(
          (frame) =>
            frame.type === "prompt.origin.confirm" ||
            frame.type === "session.editor.claim" ||
            frame.type === "session.files.result",
        )
      )
        throw new Error("Invalid initial frame");
      const deadline = setTimeout(() => {
        if (this.ws === ws && !this.ready) ws.close(4400, "handshake timeout");
      }, DEVICE_RESUME_TIMEOUT_MS);
      deadline.unref();
      const offered: HelloFrame = {
        ...hello,
        resume: DEVICE_RESUME_VERSION,
        eventReceipts: DEVICE_EVENT_RECEIPTS_VERSION,
        replayBoundary: 1 as const,
        ...(this.opts.onPromptReceipt ? { promptReceipts: 1 as const } : {}),
        park: DEVICE_PARK_VERSION,
      };
      this.handshake = { hello: offered, initial, deadline };
      ws.send(JSON.stringify(offered));
    } catch {
      if (this.ws !== ws) return;
      this.log.error("handshake failed");
      ws.close(1011, "handshake failed");
    }
  }

  private clearHandshake(): void {
    clearTimeout(this.proofTimeout);
    this.proofTimeout = undefined;
    if (this.handshake) clearTimeout(this.handshake.deadline);
    this.handshake = null;
  }

  private advanceHandshake(ws: WebSocket, frame: ServerToDeviceFrame): void {
    const pending = this.handshake;
    if (!pending) return;
    let committed: Map<string, number> | undefined;
    if (!pending.welcome) {
      if (frame.type !== "welcome") return;
      const s = this.signed;
      if (
        !s ||
        (isLegacy(s)
          ? (!!s.deviceId && frame.deviceId !== s.deviceId) ||
            (!!s.organizationId && frame.organizationId !== s.organizationId)
          : frame.deviceId !== s.deviceId || frame.organizationId !== s.organizationId) ||
        frame.resume !== DEVICE_RESUME_VERSION ||
        frame.eventReceipts !== DEVICE_EVENT_RECEIPTS_VERSION
      )
        throw new Error("Signed device handshake mismatch");
      if (frame.eventReceipts && !frame.resume) return;
      const owner = `${frame.organizationId}/${frame.deviceId}`;
      if (this.receiptOwner && this.receiptOwner !== owner) throw new Error("Device changed");
      // An unsolicited echo cannot enable reporting or privileged recovery.
      if (pending.hello.checkout !== DEVICE_CHECKOUT_VERSION) delete frame.checkout;
      if (!frame.checkout || pending.hello.sessionFiles !== DEVICE_SESSION_FILES_VERSION)
        delete frame.sessionFiles;
      if (!frame.sessionFiles || pending.hello.promptFileRefs !== DEVICE_PROMPT_FILE_REFS_VERSION)
        delete frame.promptFileRefs;
      if (!frame.sessionFiles || !offersSessionEditor(pending.hello)) delete frame.sessionEditor;
      if (!offersPromptOrigin(pending.hello)) delete frame.promptOrigin;
      if (!pending.hello.promptReceipts) delete frame.promptReceipts;
      if (pending.hello.controlTargets !== 1) delete frame.controlTargets;
      if (pending.hello.assistantSegments !== 1 || !frame.controlTargets) delete frame.assistantSegments;
      if (pending.hello.terminalOutput !== 1 || !frame.controlTargets) delete frame.terminalOutput;
      // A valid welcome confirms the proof. The resume deadline still bounds the remaining handshake.
      clearTimeout(this.proofTimeout);
      this.proofTimeout = undefined;
      pending.welcome = frame;
      if (frame.resume === DEVICE_RESUME_VERSION) {
        const sessions = this.opts.onResumeSessions ? this.opts.onResumeSessions() : pending.hello.sessions;
        const retained = frame.eventReceipts ? [...this.pendingSessions.keys()] : [];
        // A disconnected runtime can finish while its answer is still awaiting delivery.
        // Report the highest local sequence, independent of log order or duplicate entries.
        const through = new Map<string, number>();
        if (pending.hello.replayBoundary && frame.replayBoundary && retained.length) {
          for (const { sessionId, localSeq } of this.offline)
            if (sessionId && localSeq !== undefined)
              through.set(sessionId, Math.max(localSeq, through.get(sessionId) ?? 0));
        }
        const resume = ResumeFrame.parse({
          type: "resume",
          sessions,
          ...(retained.length ? { retained } : {}),
          ...(through.size
            ? { retainedThrough: Array.from(through, ([sessionId, localSeq]) => ({ sessionId, localSeq })) }
            : {}),
          ...(frame.sessionFiles && this.opts.onResumeCheckouts
            ? { checkouts: this.opts.onResumeCheckouts() }
            : {}),
        });
        ws.send(JSON.stringify(resume));
        return;
      }
    } else {
      if (frame.type !== "resume.ack") return;
      if (!!pending.welcome.eventReceipts !== !!frame.cursors) return;
      if (frame.promptReceipts && !pending.welcome.promptReceipts) return;
      if (frame.cursors) {
        this.receipts = true;
        this.receiptOwner = `${pending.welcome.organizationId}/${pending.welcome.deviceId}`;
        committed = new Map(frame.cursors.map((c) => [c.sessionId, c.localSeq]));
        this.reconcile(committed);
      }
    }

    const { welcome, initial } = pending;
    this.assistantSegments = welcome.assistantSegments === 1;
    this.terminalOutput = welcome.terminalOutput === 1;
    this.clearHandshake();
    if (pending.hello.checkout === DEVICE_CHECKOUT_VERSION)
      this.receiptOwner = `${welcome.organizationId}/${welcome.deviceId}`;
    for (const item of initial) ws.send(JSON.stringify(withoutCheckout(item)));
    // Negotiated events remain in order until receipt. Everything else keeps its legacy send semantics.
    for (let i = 0; i < this.offline.length && this.ws === ws && ws.readyState === WebSocket.OPEN; ) {
      const item = this.offline[i]!;
      if (!this.assistantSegments && item.segment && item.sessionId) {
        this.opts.onAssistantGap?.(item.sessionId, item.segment.attemptId, item.segment.messageId);
        this.removeAt(i);
        continue;
      }
      if (this.receipts && item.localSeq !== undefined) {
        let legacy: string | undefined;
        if (!this.assistantSegments && item.keyedFinal) {
          const frame = JSON.parse(item.json) as { event: { attemptId?: string } };
          delete frame.event.attemptId;
          legacy = JSON.stringify(frame);
        }
        this.writeEvent(ws, item, legacy);
        i++;
      } else {
        ws.send(item.json);
        this.removeAt(i);
      }
    }
    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
    this.parkRequestId = welcome.park?.requestId;
    this.drainSupported = welcome.drain === 1;
    this.checkoutSelected = welcome.checkout === DEVICE_CHECKOUT_VERSION;
    this.sessionFilesSelected = welcome.sessionFiles === DEVICE_SESSION_FILES_VERSION;
    if (this.sessionFilesSelected && welcome.sessionEditor === DEVICE_SESSION_EDITOR_VERSION)
      this.editorSocket = new AbortController();
    this.originSelected = welcome.promptOrigin === 1;
    this.ready = true;
    this.attempts = 0;
    this.startHeartbeat();
    this.log.info("connected to server");
    this.opts.onServerFrame?.(welcome);
    // Use the server's committed cursors, never the higher local replay floors.
    if (this.ws === ws && this.connected) this.opts.onReady?.(committed);
    if (frame.type === "resume.ack" && welcome.promptReceipts) {
      for (const request of frame.promptReceipts ?? []) {
        if (this.ws !== ws || !this.connected || this.stopped) return;
        this.opts.onPromptReceipt?.(request, (ack) => {
          if (this.ws !== ws || !this.connected || this.stopped || ack.commandId !== request.commandId)
            return;
          if (!this.trySend(ack)) ws.close(1011, "command receipt failed");
        });
      }
    }
  }

  private reconcile(committed: Map<string, number>) {
    // Preserve unrelated frame ordering. Sort and collapse overlap only within the slots of each session.
    const floors = new Map(committed);
    const groups = new Map<string, Map<number, QueuedFrame>>();
    for (let i = 0; i < this.offline.length; ) {
      const item = this.offline[i]!;
      const { sessionId, localSeq } = item;
      if (sessionId && localSeq !== undefined) {
        const group = groups.get(sessionId) ?? new Map<number, QueuedFrame>();
        if (localSeq <= (committed.get(sessionId) ?? -1) || group.has(localSeq)) {
          this.removeAt(i);
          continue;
        }
        group.set(localSeq, item);
        groups.set(sessionId, group);
        floors.set(sessionId, Math.max(localSeq, floors.get(sessionId) ?? 0));
      }
      i++;
    }
    const sorted = new Map(
      [...groups].map(([id, group]) => [id, [...group.values()].sort((a, b) => b.localSeq! - a.localSeq!)]),
    );
    for (let i = 0; i < this.offline.length; i++) {
      const id = this.offline[i]!.sessionId;
      if (id) this.offline[i] = sorted.get(id)!.pop()!;
    }
    this.opts.onEventSequences?.(floors);
  }

  private onMessage(ws: WebSocket, data: WebSocket.RawData): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      this.log.warn("ignoring non-JSON frame");
      return;
    }
    const type = (parsed as { type?: unknown } | null)?.type;
    if (type === "socket.challenge" || type === "socket.proof") {
      ws.close(4426, "unexpected socket challenge");
      return;
    }
    if (!this.ready) {
      if (type !== "welcome" && type !== "resume.ack") return;
      const frame = ServerToDeviceFrame.safeParse(parsed);
      if (!frame.success) return;
      try {
        this.advanceHandshake(ws, frame.data);
      } catch {
        this.log.error("handshake failed");
        ws.close(1011, "handshake failed");
      }
      return;
    }
    if (type === "welcome" || type === "resume.ack") return;
    if (type !== "command") {
      const frame = ServerToDeviceFrame.safeParse(parsed);
      if (!frame.success || frame.data.type === "command") {
        this.log.debug("ignoring server frame", { type: String(type) });
        return;
      }
      if (frame.data.type === "prompt.origin.receipt") {
        this.pendingOrigins.get(frame.data.challengeId)?.(frame.data);
        return;
      }
      if (frame.data.type === "session.editor.receipt" && (this.ws !== ws || !this.editorConnection)) return;
      if (frame.data.type === "session.files.query" && !this.sessionFilesSelected) return;
      if (frame.data.type === "assistant.resend") {
        this.resendAssistant(ws, frame.data);
        return;
      }
      if (frame.data.type === "event.ack") {
        const { sessionId, localSeq } = frame.data;
        if (this.receipts) {
          const index = this.offline.findIndex(
            (f) => f.sentOn === this.connection && f.sessionId === sessionId && f.localSeq === localSeq,
          );
          if (index >= 0) this.removeAt(index);
        }
        return;
      }
      try {
        this.opts.onServerFrame?.(frame.data);
      } catch (err) {
        this.log.warn("server frame handler failed", { type: frame.data.type, error: errorMessage(err) });
      }
      return;
    }
    const cmd = CommandFrame.safeParse(parsed);
    if (!cmd.success) {
      const id = (parsed as { id?: unknown }).id;
      this.log.warn("invalid command frame", { id: typeof id === "string" ? id : undefined });
      if (typeof id === "string")
        this.send({ type: "ack", commandId: id, ok: false, error: "invalid command frame" });
      return;
    }
    const current = () => this.ws === ws && this.connected && !this.stopped;
    this.opts.onCommand(
      cmd.data,
      (ack) => {
        if (!current()) return;
        if (!this.trySend(this.checkoutSelected ? ack : withoutCheckout(ack)))
          ws.close(1011, "command receipt failed");
      },
      current,
    );
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.wakeTimer || this.reconnectTimer) return;
    const min = this.opts.backoffMinMs ?? 500;
    const max = this.opts.backoffMaxMs ?? 30_000;
    const base = Math.min(max, min * 2 ** this.attempts);
    const delay = Math.round(base / 2 + Math.random() * (base / 2));
    this.attempts++;
    const generation = this.generation;
    this.reconnectTimer = setTimeout(() => {
      if (generation !== this.generation || this.stopped) return;
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  /** Detect a stalled process or an unannounced sleep before accepting more
   * work, including when a frame is delivered before the first timer turn. */
  private clockGap() {
    if (this.lastHeartbeat === undefined) return false;
    const elapsed = Date.now() - this.lastHeartbeat;
    return elapsed < 0 || elapsed > 2 * (this.opts.heartbeatMs ?? 15_000);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.lastHeartbeat = Date.now();
    const generation = this.generation;
    this.heartbeatTimer = setInterval(() => {
      if (this.generation !== generation || this.stopped || this.wakeTimer) return;
      if (this.clockGap()) return this.resume();
      this.lastHeartbeat = Date.now();
      this.send({ type: "heartbeat" });
    }, this.opts.heartbeatMs ?? 15_000);
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    this.lastHeartbeat = undefined;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }
}

/**
 * The server handles Device Link frames in order. A WebSocket close handshake
 * alone can finish before the last session event gets its database turn.
 * Wait on the retiring socket only, without dispatching new commands. A
 * disconnected or unresponsive peer must not hold up the daemon indefinitely.
 */
function drainSessionEvents(ws: WebSocket): Promise<void> {
  const requestId = randomUUID();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(deadline);
      ws.off("message", receive);
      ws.off("close", finish);
      resolve();
    };
    const receive = (data: WebSocket.RawData, binary: boolean) => {
      if (binary) return;
      let value: unknown;
      try {
        value = JSON.parse(data.toString());
      } catch {
        return;
      }
      const ack = DrainAckFrame.safeParse(value);
      if (ack.success && ack.data.requestId === requestId) finish();
    };
    const deadline = setTimeout(finish, 3_000);
    deadline.unref();
    ws.on("message", receive);
    ws.once("close", finish);
    try {
      ws.send(JSON.stringify({ type: "drain", requestId } satisfies DeviceToServerFrame), (error) => {
        if (error) finish();
      });
    } catch {
      finish();
    }
  });
}

function isEphemeral(frame: DeviceToServerFrame): boolean {
  if (
    frame.type === "heartbeat" ||
    frame.type === "workspace.mcp.call" ||
    frame.type === "connector.call" ||
    frame.type === "session.files.result" ||
    // ADR-0128: folder names answer one waiting request and are never kept.
    frame.type === "folders.list.result"
  )
    return true;
  return frame.type === "event" && frame.event.type === "assistant.delta";
}
