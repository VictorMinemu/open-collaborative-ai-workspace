import { randomUUID } from "node:crypto";
import {
  ActivityStep,
  AgentCardRoute,
  AgentChannelEventTypes,
  BROWSER_LIMITS,
  type BrowserEndReason,
  decodeFrameHeader,
  FRAME_HEADER_BYTES,
  FRAME_TYPES,
  INSTALLED_WORKSPACE_ORIGIN,
  LiveClientFrame,
  type LiveInputFrame,
  type LiveServerFrame,
  type LiveStateFrame,
  type SandboxdFrameControl,
  SandboxdFrameControl as SandboxdFrameControlSchema,
} from "@ocw/contracts";
import { agents, botTurnActivity, orgMembers, sandboxPolicies, type Tx, tenantOf } from "@ocw/db";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { markDecided } from "../../authz";
import type { App, AuthContext, Core } from "../../core";
import { BOT_TURN_KINDS, type ConversationAccess } from "../chat";
import { browserContextResource, orgResource, type PermissionService } from "../organization";
import { authenticateUpgrade, SESSION_RECHECK_MS } from "../realtime";
import { type SandboxdClient, SandboxdRefusedError } from "../sandbox";
import { auditClosed, type BrowserContextRecord, closeContext, contextById } from "./contexts";
import { backToWaiting, captureSignInBaseline, markSigningIn, onHandBack } from "./signin";
import {
  announce,
  auditEnded,
  clearExpired,
  connectionLost,
  detach,
  keep,
  LEASE_CHANNEL,
  LEASE_RENEW_MS,
  type LeaseEndReason,
  leaseLive,
  markInput,
  parseAnnouncement,
  RESUME_GRACE_MS,
  release,
  resume,
  take,
  VIEW_IDLE_MS,
  VIEW_WARN_MS,
} from "./takeover";

/**
 * The live view of a bot's browser (07.8-16; BRW-02, BRW-03; D-06, D-07, D-11 F-5, D-12 U-2; P-08, P-10).
 *
 * `GET /api/v1/live/browser/:contextId` is a dedicated binary WebSocket on the API's own origin (no WebRTC, no extra
 * port). It is opened exactly like `/ws`: an allowed Origin and the `ocw.auth.<jwt>` subprotocol, checked before the
 * upgrade (`authenticateUpgrade`). What the person may do is the resolver's alone: `browser.watch` and `browser.control`
 * on a browser-context resource (policy.ts) whose facts are the person's own `channel.read` of the conversation (the
 * readable set), the bot's owner, the requester and the member-session flag. Server → client: JSON text control frames
 * (`LiveServerFrame`) and binary JPEG frames. Client → server: JSON text `LiveClientFrame` (lease, resize, input).
 *
 * One `Hub` per API instance: one upstream `contextFrames` stream per watched context (only while at least one viewer
 * may receive frames), fanned out to viewers through a one-frame slot each (latest wins; a slow socket never buffers more
 * than the frame being written). The privacy filter decides per viewer, per frame:
 * - **takeover (F-5):** while a person holds the lease, frames go only to the socket that took it; every other viewer
 *   (the same person's other devices included) gets `state: private` (`takeover`) and no binary frame;
 * - **member session (U-2):** while a member's sealed session is loaded, the resolver lets only that member watch; the
 *   bot's owner and other readers get `state: private` (`member_session`, with the member's name) and no frame;
 * - **transitions fail closed (proof pipeline 55):** the hand back ends the lease in the same transaction as the seal,
 *   so the row is never public in between; a viewer's answer made before the member session was loaded (or unloaded)
 *   lets no frame through until the resolver answered again; and the gate is asked per frame when it is sent.
 *
 * Live re-authorization (ADR-0009): the gateway's invalidation bus (membership, rules, units, AI chat grants), the cell's
 * `cell.config.changed` events (the bot's switch, the organization's switch), the lease channel, a per-context poll of
 * the context row (the bot's close, a crash, holds, activity, a loaded session) and the per-socket session recheck each
 * re-decide; a viewer that lost access gets `no_permission` (or `ended`) and no frame after.
 *
 * Staying connected (ADR-0153): while the holder's socket is connected, control ends only after an hour without input,
 * warned five minutes before; a holder whose connection dropped keeps the lease for the grace (the page private, the bot
 * waiting) and comes back to it with the lease's own key, on this instance or another one. A holder who leaves on
 * purpose, or does not come back, ends it as ADR-0029 says. A socket that stopped answering pings is a dropped one.
 *
 * Nothing here is persisted or logged except ids and error names: frames, input frames and typed text never reach a
 * log line, a span, the audit, a stream event or Redis (P-10; Semgrep `ocw.live-input-logging`).
 */

const SMALL = { width: BROWSER_LIMITS.frameWidth, height: BROWSER_LIMITS.frameHeight };
const EXPANDED = { width: BROWSER_LIMITS.expandedWidth, height: BROWSER_LIMITS.expandedHeight };
/** The holder's screen learns their new idle deadline at most this often while they send input. */
const KEEP_EVERY_MS = 30_000;
/** Pings (one per heartbeat) a socket may leave unanswered before it counts as dropped. */
const MISSED_PINGS_MAX = 3;
/** The row outlives the grace by this much, so this instance ends the lease and the shared sweep is only the backstop. */
const GRACE_MARGIN_MS = 5_000;
/** Frames on their way to one viewer that confirms them (ADR-0153). */
const FRAMES_IN_FLIGHT = 2;
/**
 * A frame travels alone when the link needs longer than this (a frame's turn at `controlFps`) and than
 * `SLOW_FRAME_TRIPS` round trips to carry it. One frame at a time leaves the link idle for a round trip, so on a link
 * whose delay weighs as much as its bandwidth it costs more frames than it saves in waiting.
 */
const SLOW_FRAME_MS = 1000 / BROWSER_LIMITS.controlFps;
const SLOW_FRAME_TRIPS = 2;
/** Input events queued per page at most (a stalled sandboxd drops the newest instead of growing). */
const INPUT_QUEUE_MAX = 256;
const INPUT_BATCH_MAX = 64;
const OP_TIMEOUT_MS = 15_000;
const RECONNECT_MS = 1_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Input that may leave something in the page (ADR-0029: typed, clicked, pasted, tapped). Pointer moves and wheel scrolls
 * enter nothing: a person who only looked hands nothing over when their control ends.
 */
const entersSomething = (e: LiveInputFrame) =>
  !(e.type === "wheel" || (e.type === "mouse" && e.event === "move"));

const WHEEL_MAX = 10_000;

/**
 * Queues one input event (ADR-0153). A pointer position that nobody consumed yet is replaced by the newer one, and a
 * scroll at the same place adds up, so a slow page never works through a trail of old moves before a click.
 */
export function coalesceInput(queue: LiveInputFrame[], event: LiveInputFrame): void {
  const last = queue.at(-1);
  if (last?.type === "mouse" && last.event === "move" && event.type === "mouse" && event.event === "move") {
    queue[queue.length - 1] = event;
    return;
  }
  if (last?.type === "wheel" && event.type === "wheel" && last.x === event.x && last.y === event.y) {
    const bound = (v: number) => Math.max(-WHEEL_MAX, Math.min(WHEEL_MAX, v));
    queue[queue.length - 1] = { ...event, dx: bound(last.dx + event.dx), dy: bound(last.dy + event.dy) };
    return;
  }
  queue.push(event);
}

/** Close codes of the live-view socket (4xxx: application). */
export const LIVE_CLOSE = { ended: 1000, noPermission: 4403, sessionExpired: 4401 } as const;

/** A step of the turn's activity as the hub reads it (stored JSON: the fields it uses only). */
interface StoredStep {
  contextId?: string | null;
  outcome?: { kind?: string };
  approvalMessageRoute?: string | null;
}

export interface LiveViewDeps {
  core: Core;
  perms: PermissionService;
  access: ConversationAccess;
  client: SandboxdClient | null;
  allowedOrigins: Set<string>;
  /** The live phrase of a turn's step ("clicking “Orders” on panel.example"), from the Agent Channel's activity. */
  activityPhrase?(step: ActivityStep): string;
  /** Context row poll while watched (default 1 s). */
  pollMs?: number;
  /** Session and membership recheck of an open socket (default `SESSION_RECHECK_MS`). */
  sessionRecheckMs?: number;
  /** Lease sweep interval (default 15 s); `sweep(nowMs)` is also callable (tests). */
  sweepMs?: number;
  /**
   * 07.8-22: every viewer gets its current state again this often (default 10 s; `heartbeat()` is also callable), so a
   * client tells a dead socket (no message for 20 s) from a quiet page (a static page sends no frame). ADR-0153: and a
   * ping, so this side tells a dead client from a quiet one.
   */
  heartbeatMs?: number;
  /** ADR-0153: how long a holder whose connection dropped may come back (default `RESUME_GRACE_MS`). */
  graceMs?: number;
  /** ADR-0153: this API is shutting down, so the sockets it closes are dropped connections. */
  stopping?(): boolean;
}

/**
 * The one-frame slot of a viewer (drop-on-slow, P-08): `offer` replaces the waiting frame; the next frame is written
 * only once the previous write completed. A slow socket therefore holds at most the frame being written plus the one
 * waiting, and receives the latest frame when it catches up.
 *
 * Proof pipeline 55 (F-5, U-2): the privacy gate (`allowed`) is asked again at the moment a frame is handed to the
 * socket, not only when it was offered: a frame that waited behind a slow write while the page turned private is
 * dropped, never written.
 *
 * ADR-0153: a viewer that confirms frames (`ack`) has at most two on their way. A socket's write completes when the
 * operating system took it, long before a slow link delivered it, so without this the person controls a page they see
 * seconds late. When the link itself is what a frame waits for, only one travels: the next one is then the newest.
 */
export class FrameSlot<Frame extends object = Uint8Array> {
  private pending: Frame | null = null;
  private writing = false;
  private acking = false;
  private unconfirmed = 0;
  private limit = FRAMES_IN_FLIGHT;
  private readonly writtenAt: number[] = [];
  private lastAck = 0;
  private roundTrip = Number.POSITIVE_INFINITY;
  sent = 0;
  dropped = 0;
  maxBuffered = 0;
  constructor(
    private readonly sink: {
      readonly bufferedAmount: number;
      open(): boolean;
      /** The privacy filter's answer for this viewer now (absent: always). */
      allowed?(): boolean;
      write(frame: Frame, done: (sent?: boolean) => void): void;
    },
    private readonly now: () => number = () => performance.now(),
  ) {}
  /** The viewer answered a ping after `ms`: the shortest answer is the link's own delay, with no frame in the way. */
  answered(ms: number): void {
    this.roundTrip = Math.min(this.roundTrip, ms);
  }
  offer(frame: Frame): void {
    if (this.pending) this.dropped++;
    this.pending = frame;
    this.pump();
  }
  clear(): void {
    if (this.pending) this.dropped++;
    this.pending = null;
  }
  /** The viewer got one frame. The first one turns the limit on; a client that never confirms keeps the plain slot. */
  ack(): void {
    this.acking = true;
    this.unconfirmed = Math.max(0, this.unconfirmed - 1);
    this.measure();
    this.pump();
  }
  /** How long the confirmed frame needed on the link: since it was written, or since the link was done with the last. */
  private measure(): void {
    const written = this.writtenAt.shift();
    if (written === undefined) return;
    const now = this.now();
    const queued = this.lastAck > written;
    const took = now - (queued ? this.lastAck : written) - (queued ? 0 : this.roundTrip);
    this.lastAck = now;
    // Nothing known of the link's delay yet: a frame that travelled alone says nothing.
    if (!Number.isFinite(took)) return;
    const slow = took > Math.max(SLOW_FRAME_MS, SLOW_FRAME_TRIPS * this.roundTrip);
    this.limit = slow ? 1 : FRAMES_IN_FLIGHT;
  }
  private pump(): void {
    if (this.writing || !this.pending || !this.sink.open()) return;
    if (this.acking && this.unconfirmed >= this.limit) return;
    if (this.sink.allowed && !this.sink.allowed()) {
      this.clear();
      return;
    }
    const frame = this.pending;
    this.pending = null;
    this.writing = true;
    this.unconfirmed++;
    if (this.acking) this.writtenAt.push(this.now());
    this.maxBuffered = Math.max(this.maxBuffered, this.sink.bufferedAmount);
    this.sink.write(frame, (sent = true) => {
      this.writing = false;
      if (sent) this.sent++;
      else {
        this.dropped++;
        this.unconfirmed = Math.max(0, this.unconfirmed - 1);
        if (this.acking) this.writtenAt.pop();
      }
      this.pump();
    });
  }
}

interface Decision {
  watch: boolean;
  control: boolean;
  /** Why `browser.watch` was refused on the page (`member_session`, `not_conversation_reader`, …). */
  denial: string | null;
  /** The Browser module is off for this person (`browser.watch` refused at organization scope). */
  moduleOff: boolean;
  /**
   * The member-session fact this answer was decided on (U-2; null: no page was found, nothing is allowed anyway). It
   * answers only for a row with the same fact: a session loaded (or unloaded) since then makes it stale, and a stale
   * answer lets no frame through until the resolver answered again.
   */
  memberSession: boolean | null;
}

interface Viewer {
  id: string;
  auth: AuthContext;
  socket: WebSocket;
  watched: Watched;
  decision: Decision | null;
  slot: FrameSlot;
  /** May receive binary frames now (the privacy filter's answer). */
  frames: boolean;
  /** Its decision is stale for the page's row: no frame until the resolver answered again (the upstream stays up). */
  pending: boolean;
  last: { viewerCan?: string; state?: string };
  mode: "small" | "expanded" | "phone";
  phone: { width: number; height: number } | null;
  closed: boolean;
  deciding: boolean;
  again: boolean;
  recheck: NodeJS.Timeout | null;
  /** Pings sent since the last answer, and when the last one went out. */
  missedPings: number;
  pingedAt: number;
}

interface ContextView {
  row: BrowserContextRecord;
  botBrowser: boolean;
  orgEnabled: boolean;
  killed: boolean;
  activity: string | null;
  approvalRoute: string | null;
  memberName: string | null;
  controllerName: string | null;
}

interface LocalLease {
  /** The row's `lease_id`: the holder's key to come back with, and what every write of this lease names. */
  id: string;
  /** The holder's client asked for the key: a dropped connection leaves the lease waiting for them. */
  resumable: boolean;
  /** The holder's connection dropped: ends the lease when nobody came back. */
  grace: NodeJS.Timeout | null;
  privateId: string | null;
  generation: string | null;
  viewer: Viewer;
  /** When control ends without input (while a private operation runs: that operation's own deadline). */
  expiresAtMs: number;
  /** The row's expiry was last written then. */
  renewedAtMs: number;
  /** A read of the row numbered at most this one started before the lease was set here, so it may not show it. */
  readsBefore: number;
  lastKeepMs: number;
  warned: boolean;
  /**
   * The holder handed back (or lost the socket): the lease is ending. It stays held in the row until the hand back's
   * own transaction ends it (F-5 holds meanwhile on every instance); no input, keep or second end is taken.
   */
  ending: boolean;
  /** The row records that the holder sent input in this lease (`markInput`, before the first such input is sent). */
  inputMarked: boolean;
}

interface Watched {
  orgId: string;
  contextId: string;
  view: ContextView | null;
  viewers: Set<Viewer>;
  upstream: AbortController | null;
  reconnecting: boolean;
  retry: NodeJS.Timeout | null;
  poll: NodeJS.Timeout;
  refreshing: boolean;
  refreshAgain: boolean;
  /** Reads of the row started so far. */
  reads: number;
  lease: LocalLease | null;
  applied: string | null;
  inputs: LiveInputFrame[];
  flushing: boolean;
  /** The upstream said the page closed (or sandboxd lost it): the next refresh ends the row. */
  lost: BrowserEndReason | null;
}

export interface LiveViewStats {
  contexts: Array<{
    contextId: string;
    upstream: boolean;
    viewers: Array<{ userId: string; frames: boolean; sent: number; dropped: number; maxBuffered: number }>;
  }>;
}

export interface PrivateTab {
  active(generation: string | null): boolean;
  suspend(generation: string, deadline: number): boolean;
  renew(deadline: number): void;
}
export interface LiveViewHub {
  privateTab(auth: AuthContext, ctxId: string, leaseId: string): PrivateTab | null;
  /** Ends idle leases (an hour without input), warns their controller five minutes before, renews the others. */
  sweep(nowMs?: number): Promise<void>;
  /** Sends every open viewer its current state frame again (the client's liveness signal). */
  heartbeat(): void;
  stats(): LiveViewStats;
  close(): Promise<void>;
}

const name = (err: unknown) => (err as Error | undefined)?.name ?? "Error";

/** Registers `GET /live/browser/:contextId` (mounted under `/api/v1`) and returns this instance's hub. */
export function registerLiveView(app: App, deps: LiveViewDeps): LiveViewHub {
  const { core, perms, access } = deps;
  const log = core.log;
  const pollMs = deps.pollMs ?? 1_000;
  const recheckMs = deps.sessionRecheckMs ?? SESSION_RECHECK_MS;
  const graceMs = deps.graceMs ?? RESUME_GRACE_MS;
  const watched = new Map<string, Watched>();
  const phraseOf = (step: StoredStep) => {
    const parsed = ActivityStep.safeParse(step);
    return parsed.success && deps.activityPhrase ? deps.activityPhrase(parsed.data) || null : null;
  };

  // ---------------------------------------------------------------- shared subscriptions (lazy, once)

  let shared: Promise<Array<() => Promise<void>>> | null = null;
  const cellListeners = new Map<string, Promise<() => Promise<void>>>();
  const ensureShared = () => {
    shared ??= Promise.all([
      core.realtime.onRevocation((e) => {
        for (const w of watched.values()) {
          for (const v of w.viewers) {
            if (e.sessionIds?.includes(v.auth.sessionId) || (e.userId && e.userId === v.auth.userId)) {
              v.closed = true;
              v.socket.close(LIVE_CLOSE.sessionExpired, "session revoked");
            }
          }
        }
      }),
      core.realtime.onSubscriptionInvalidation((e) => {
        for (const w of watched.values()) {
          if (w.orgId !== e.organizationId) continue;
          const topic = w.view ? `conv:${w.view.row.conversationId}` : null;
          // A topic-scoped invalidation (a membership change of one conversation) concerns only that conversation's
          // pages; an organization-wide one (rules, units, roles) concerns every page.
          if (e.topics && (!topic || !e.topics.includes(topic))) continue;
          for (const v of w.viewers) {
            if (!e.userIds || e.userIds.includes(v.auth.userId)) redecide(v);
          }
        }
      }),
      core.bus.subscribe(LEASE_CHANNEL, (raw) => {
        const a = parseAnnouncement(raw);
        const w = a ? watched.get(`${a.organizationId}:${a.contextId}`) : undefined;
        if (w) refresh(w);
      }),
    ]);
    shared.catch(() => {
      shared = null;
    });
    return shared;
  };

  /** The cell topic of an organization with watched pages: a bot's switch or the organization's settings changed. */
  const watchCell = (orgId: string) => {
    if (cellListeners.has(orgId)) return;
    const stop = core.realtime.listen(`cell:${orgId}`, (frame) => {
      if (frame.op !== "ev" || frame.type !== AgentChannelEventTypes.configChanged) return;
      for (const w of watched.values()) {
        if (w.orgId !== orgId) continue;
        refresh(w, { redecide: true });
      }
    });
    cellListeners.set(orgId, stop);
    stop.catch(() => cellListeners.delete(orgId));
  };
  const unwatchCell = async (orgId: string) => {
    if ([...watched.values()].some((w) => w.orgId === orgId)) return;
    const stop = cellListeners.get(orgId);
    cellListeners.delete(orgId);
    await (await stop?.catch(() => null))?.();
  };

  // ---------------------------------------------------------------- reading the page (system, the page's tenant)

  async function readView(
    w: Watched,
  ): Promise<{ view: ContextView | null; ended: BrowserContextRecord | null }> {
    return core.db.withTenant({ organizationId: w.orgId, userId: null }, async (tx) => {
      const ctx = await contextById(tx, w.contextId);
      if (!ctx) return { view: null, ended: null };
      const [bot] = await tx
        .select({ capabilities: agents.capabilities, status: agents.status, deletedAt: agents.deletedAt })
        .from(agents)
        .where(eq(agents.id, ctx.agentId))
        .limit(1);
      const [policy] = await tx
        .select({ enabled: sandboxPolicies.enabled, killedAt: sandboxPolicies.killedAt })
        .from(sandboxPolicies)
        .limit(1);
      const caps = (bot?.capabilities ?? {}) as Record<string, unknown>;
      const botBrowser =
        !!bot && bot.deletedAt === null && bot.status !== "disabled" && caps.browser === true;
      const orgEnabled = policy?.enabled === true;
      const killed = !!policy?.killedAt;
      let row: BrowserContextRecord = ctx;
      let ended: BrowserContextRecord | null = null;
      if (ctx.closedAt === null) {
        // A page whose browser may no longer run ends here, for every viewer at once (and in sandboxd after the commit).
        const reason: BrowserEndReason | null = killed
          ? "kill_switch"
          : !orgEnabled || !botBrowser
            ? "module_off"
            : w.lost;
        if (reason) {
          const closed = await closeContext(tx, ctx.id, reason);
          if (closed) {
            await auditClosed(tx, core, closed, reason);
            if (ctx.controllerUserId) {
              await auditEnded(
                tx,
                core,
                { ...closed, requestedFor: closed.requestedForUserId, actorUserId: null },
                reason === "kill_switch" ? "kill_switch" : "context_ended",
              );
            }
            row = closed;
            ended = closed;
          }
        } else if (ctx.controllerUserId && !leaseLive(ctx)) {
          // The holder's instance is gone and nobody released it: cleared as idle (once, conditional). Abandoned after
          // input (or with a member's session loaded), the page closes with it and every viewer gets `ended` (ADR-0029).
          const cleared = await clearExpired(tx, core, { contextId: ctx.id });
          if (cleared?.closed) {
            row = cleared.closed;
            ended = cleared.closed;
          } else {
            row = { ...ctx, controllerUserId: null, leaseExpiresAt: null, leaseInput: false };
            tenantOf(tx).afterCommit(() => takeoverOff(w));
          }
        }
      }
      const activity = row.closedAt === null ? await activityOf(tx, row) : { phrase: null, route: null };
      const people = [row.requestedForUserId, row.controllerUserId].filter((x): x is string => !!x);
      const names = people.length
        ? await tx
            .select({ userId: orgMembers.userId, name: orgMembers.displayName })
            .from(orgMembers)
            .where(inArray(orgMembers.userId, people))
        : [];
      const nameOf = (id: string | null) => (id ? (names.find((n) => n.userId === id)?.name ?? null) : null);
      return {
        view: {
          row,
          botBrowser,
          orgEnabled,
          killed,
          activity: activity.phrase,
          approvalRoute: activity.route,
          memberName: nameOf(row.requestedForUserId),
          controllerName: nameOf(row.controllerUserId),
        },
        ended,
      };
    });
  }

  /** The bot's current step on this page (masked phrase, never typed text) and the waiting approval's permalink. */
  async function activityOf(tx: Tx, row: BrowserContextRecord) {
    const [turn] = await tx
      .select({ steps: botTurnActivity.steps, running: botTurnActivity.running })
      .from(botTurnActivity)
      .where(
        and(eq(botTurnActivity.agentId, row.agentId), eq(botTurnActivity.conversationId, row.conversationId)),
      )
      .orderBy(desc(botTurnActivity.updatedAt))
      .limit(1);
    const steps = (turn?.steps ?? []) as StoredStep[];
    const step = [...steps].reverse().find((s) => s.contextId === row.id);
    if (!turn?.running || !step) return { phrase: null, route: null };
    const route =
      step.outcome?.kind === "approval" && AgentCardRoute.safeParse(step.approvalMessageRoute).success
        ? (step.approvalMessageRoute as string)
        : null;
    const phrase = phraseOf(step);
    return { phrase: phrase ? phrase.slice(0, 80) : null, route };
  }

  /** Re-reads the page and pushes the new state to every viewer (coalesced: at most one read runs per page). */
  function refresh(w: Watched, opts: { redecide?: boolean } = {}): void {
    if (opts.redecide) for (const v of w.viewers) redecide(v);
    if (w.refreshing) {
      w.refreshAgain = true;
      return;
    }
    w.refreshing = true;
    void (async () => {
      try {
        const before = w.view;
        const n = ++w.reads;
        const { view, ended } = await readView(w);
        if (!ended && w.lease && n <= w.lease.readsBefore) {
          // Started before the lease was taken here, so it may not show it: read again.
          w.refreshAgain = true;
          return;
        }
        w.view = view;
        // A loaded session changes who may watch (U-2): every viewer is decided again, and one whose answer predates
        // the row's session fact (its decision raced this read) too. Until each new answer lands, `stateOf` holds that
        // viewer's frames (stale decision), so the push below never opens the page on the old answer.
        const sessionChanged = !!before?.row.sessionId !== !!view?.row.sessionId;
        for (const v of w.viewers) if (sessionChanged || stale(v)) redecide(v);
        if (ended) await afterEnded(w, ended);
        reconcileLease(w);
        for (const v of w.viewers) pushState(v);
      } catch (err) {
        log.warn({ contextId: w.contextId, error: name(err) }, "live view refresh failed");
      } finally {
        w.refreshing = false;
        if (w.refreshAgain) {
          w.refreshAgain = false;
          refresh(w);
        }
      }
    })();
  }

  /** A page that ended here: sandboxd closes it too (best effort; it may already be gone). */
  async function afterEnded(w: Watched, row: BrowserContextRecord) {
    w.lease = null;
    if (!deps.client) return;
    await deps.client
      .call(
        "contextClose",
        { target: { orgId: w.orgId, agentId: row.agentId }, contextId: row.id },
        { timeoutMs: OP_TIMEOUT_MS },
      )
      .catch(() => {});
  }

  /** The local lease must match the row: another lease (or none) in the row drops it here. */
  function reconcileLease(w: Watched) {
    const row = w.view?.row;
    if (!w.lease) return;
    if (
      !row ||
      row.closedAt !== null ||
      row.controllerUserId !== w.lease.viewer.auth.userId ||
      row.leaseId !== w.lease.id
    )
      w.lease = null;
  }

  // ---------------------------------------------------------------- deciding one viewer (the resolver)

  async function decide(v: Viewer): Promise<Decision> {
    const { auth } = v;
    return core.db.withTenant({ organizationId: auth.organizationId, userId: auth.userId }, async (tx) => {
      const none = { watch: false, control: false, denial: "missing", moduleOff: false, memberSession: null };
      // RLS: another organization's page does not exist here (ids resolved inside the tenant, 07.4 #169).
      const ctx = await contextById(tx, v.watched.contextId);
      if (!ctx) return none;
      const principal = { kind: "user" as const, userId: auth.userId };
      const moduleOff = !(await perms.decide(tx, principal, "browser.watch", orgResource())).allowed;
      // 07.23 (D-02): an agent chat's page is read like the DM's: its owner is its one reader.
      const reader = await access.isReadable(tx, auth.userId, ctx.conversationId, { kinds: BOT_TURN_KINDS });
      const [bot] = await tx
        .select({ ownerUserId: agents.ownerUserId })
        .from(agents)
        .where(eq(agents.id, ctx.agentId))
        .limit(1);
      const resource = browserContextResource({
        reader,
        botOwner: !!bot?.ownerUserId && bot.ownerUserId === auth.userId,
        requester: ctx.requestedForUserId === auth.userId,
        memberSession: ctx.sessionId !== null,
      });
      const watch = await perms.decide(tx, principal, "browser.watch", resource);
      const control = await perms.decide(tx, principal, "browser.control", resource);
      return {
        watch: watch.allowed,
        control: control.allowed,
        denial: watch.allowed ? null : (watch.denial?.reason ?? "missing_permission"),
        moduleOff,
        memberSession: ctx.sessionId !== null,
      };
    });
  }

  /** Decides the viewer again (coalesced) and pushes what changed; a controller who lost control hands back. */
  function redecide(v: Viewer): void {
    if (v.closed) return;
    if (v.deciding) {
      v.again = true;
      return;
    }
    v.deciding = true;
    void (async () => {
      try {
        const d = await decide(v);
        if (v.closed) return;
        v.decision = d;
        if (v.watched.lease?.viewer === v && (!d.control || d.moduleOff)) {
          await endLease(v.watched, "access_lost");
        }
        pushState(v);
        // The answer is newer than the page's row this instance holds: read the row again (it decides again if the
        // two still disagree); frames stay held meanwhile.
        if (stale(v)) refresh(v.watched);
      } catch (err) {
        // A failed decision is not a grant: the viewer keeps its last answer until the next one (fail closed for new).
        log.warn({ contextId: v.watched.contextId, error: name(err) }, "live view decision failed");
      } finally {
        v.deciding = false;
        if (v.again && !v.closed) {
          v.again = false;
          redecide(v);
        }
      }
    })();
  }

  // ---------------------------------------------------------------- what each viewer sees (the privacy filter)

  /**
   * The viewer's decision was made on another member-session fact than the page's row now has (a session was loaded or
   * unloaded since): it is no answer for this row.
   */
  function stale(v: Viewer): boolean {
    const row = v.watched.view?.row;
    const fact = v.decision?.memberSession ?? null;
    return fact !== null && !!row && fact !== (row.sessionId !== null);
  }

  /**
   * What the viewer sees now. `frame: null` is "held": no state change is sent and no frame passes until the resolver
   * answered for the page's current row (fail closed, proof pipeline 55).
   */
  function stateOf(v: Viewer): { frame: LiveStateFrame | null; frames: boolean; close: number | null } {
    const w = v.watched;
    const d = v.decision;
    const view = w.view;
    if (stale(v)) return { frame: null, frames: false, close: null };
    const base = {
      type: "state" as const,
      pausedFor: null,
      activity: null,
      host: null,
      secure: null,
      controller: null,
    };
    if (!d || !view) {
      return {
        frame: { ...base, state: d ? "no_permission" : "connecting" },
        frames: false,
        close: d ? LIVE_CLOSE.noPermission : null,
      };
    }
    const row = view.row;
    if (d.moduleOff && d.denial !== "not_conversation_reader") {
      return {
        frame: { ...base, state: "ended", endReason: "module_off" },
        frames: false,
        close: LIVE_CLOSE.ended,
      };
    }
    if (!d.watch) {
      if (d.denial === "member_session") {
        // U-2: the member's page is theirs alone; the others learn who, not where.
        return {
          frame: {
            ...base,
            state: "private",
            privateReason: "member_session",
            ...(view.memberName ? { memberName: view.memberName.slice(0, 200) } : {}),
          },
          frames: false,
          close: null,
        };
      }
      return { frame: { ...base, state: "no_permission" }, frames: false, close: LIVE_CLOSE.noPermission };
    }
    if (row.closedAt !== null) {
      return {
        frame: {
          ...base,
          state: "ended",
          endReason: row.endReason ?? "crashed",
          host: row.host,
          secure: row.secure,
        },
        frames: false,
        close: LIVE_CLOSE.ended,
      };
    }
    // 07.8-22: the requester's name travels with the page only, never to a viewer the page is withheld from.
    if (row.privateGeneration || w.lease?.generation) {
      if (w.lease?.viewer === v)
        return { frame: { ...base, state: "controlling", controller: "self" }, frames: false, close: null };
      return { frame: { ...base, state: "private", privateReason: "takeover" }, frames: false, close: null };
    }
    const page = {
      host: row.host,
      secure: row.secure,
      ...(view.memberName ? { requesterName: view.memberName.slice(0, 200) } : {}),
    };
    if (leaseLive(row)) {
      if (w.lease?.viewer === v) {
        return {
          frame: { ...base, ...page, state: "controlling", controller: "self" },
          frames: true,
          close: null,
        };
      }
      // F-5: during a takeover only the controlling socket receives frames.
      return {
        frame: {
          ...base,
          state: "private",
          privateReason: "takeover",
          controller: row.controllerUserId === v.auth.userId ? "other_device" : "other",
          ...(waitsFor(v) ? { resumable: true as const } : {}),
          ...(view.controllerName ? { memberName: view.controllerName.slice(0, 200) } : {}),
        },
        frames: false,
        close: null,
      };
    }
    if (w.reconnecting) {
      return { frame: { ...base, ...page, state: "reconnecting" }, frames: true, close: null };
    }
    if (row.pausedFor) {
      return {
        frame: {
          ...base,
          ...page,
          state: "paused",
          pausedFor: row.pausedFor,
          activity: view.activity,
          ...(view.approvalRoute ? { approvalRoute: view.approvalRoute } : {}),
        },
        frames: true,
        close: null,
      };
    }
    return {
      frame: { ...base, ...page, state: row.state === "idle" ? "idle" : "live", activity: view.activity },
      frames: true,
      close: null,
    };
  }

  /** ADR-0153: the lease whose holder's connection dropped, when `v` is that same person. */
  function waitsFor(v: Viewer): LocalLease | null {
    const l = v.watched.lease;
    return l?.grace && !l.ending && !l.generation && l.viewer.auth.userId === v.auth.userId ? l : null;
  }

  function sendJson(v: Viewer, frame: LiveServerFrame): void {
    if (v.socket.readyState === v.socket.OPEN) v.socket.send(JSON.stringify(frame));
  }

  /** Sends the viewer's rights and state when they changed, applies the frame filter, then the page's upstream. */
  function pushState(v: Viewer): void {
    // Nothing before the first decision: the first frames a viewer receives are `viewerCan`, then `state`.
    if (v.closed || !v.decision) return;
    const d = v.decision;
    {
      const can = {
        type: "viewerCan" as const,
        watch: d.watch && !d.moduleOff,
        control: d.control && !d.moduleOff,
      };
      const key = JSON.stringify(can);
      if (v.last.viewerCan !== key) {
        v.last.viewerCan = key;
        sendJson(v, can);
      }
    }
    const s = stateOf(v);
    v.frames = s.frames;
    v.pending = s.frame === null;
    if (!s.frames) v.slot.clear();
    if (s.frame === null) {
      syncUpstream(v.watched);
      return;
    }
    const key = JSON.stringify(s.frame);
    if (v.last.state !== key) {
      v.last.state = key;
      sendJson(v, s.frame);
    }
    if (s.close !== null) {
      v.closed = true;
      v.socket.close(s.close, s.frame.state);
    }
    syncUpstream(v.watched);
  }

  // ---------------------------------------------------------------- upstream (one per page, while someone may watch)

  /**
   * The privacy gate per frame, at the moment it is sent (F-5, U-2): the viewer's last pushed answer AND the answer for
   * the page as this instance knows it right now (lease, member session, decision). A frame captured or waiting while
   * either says no is dropped for that viewer.
   */
  function mayReceive(v: Viewer): boolean {
    return (
      !v.closed &&
      !v.watched.lease?.generation &&
      !v.watched.view?.row.privateGeneration &&
      v.frames &&
      stateOf(v).frames
    );
  }

  function wantsUpstream(w: Watched): boolean {
    return (
      !!deps.client &&
      !w.lease?.generation &&
      !w.view?.row.privateGeneration &&
      !!w.view &&
      w.view.row.closedAt === null &&
      // A viewer whose answer is held stays subscribed: the page needs no new stream once the resolver answered.
      [...w.viewers].some((v) => (v.frames || v.pending) && !v.closed)
    );
  }

  function syncUpstream(w: Watched): void {
    if (wantsUpstream(w)) {
      if (!w.upstream && !w.retry) startUpstream(w);
      else applySize(w);
    } else if (w.upstream) {
      w.upstream.abort();
      w.upstream = null;
      w.applied = null;
    }
  }

  function startUpstream(w: Watched): void {
    const client = deps.client;
    const view = w.view;
    if (!client || !view) return;
    const abort = new AbortController();
    w.upstream = abort;
    const target = { orgId: w.orgId, agentId: view.row.agentId };
    void (async () => {
      let closedByPage = false;
      try {
        const body = await client.stream(
          "contextFrames",
          { orgId: target.orgId, agentId: target.agentId, contextId: w.contextId },
          { signal: abort.signal },
        );
        applySize(w);
        closedByPage = await pumpFrames(w, body, abort.signal);
      } catch (err) {
        if (abort.signal.aborted) return;
        if (err instanceof SandboxdRefusedError && err.code === "no_context") {
          // sandboxd lost the page (its restart forgot the context map): it ends cleanly, nobody reopens it blind.
          w.lost = "crashed";
        } else if (err instanceof SandboxdRefusedError && err.code === "killed") {
          w.lost = "kill_switch";
        } else {
          log.warn({ contextId: w.contextId, error: name(err) }, "live view upstream failed");
        }
      } finally {
        if (w.upstream === abort) {
          w.upstream = null;
          w.applied = null;
        }
      }
      if (abort.signal.aborted) return;
      if (closedByPage && !w.lost) w.lost = "idle";
      if (w.lost) {
        refresh(w);
        return;
      }
      // The stream ended without the page closing (a broker hiccup): reconnect while someone watches.
      w.reconnecting = true;
      for (const v of w.viewers) pushState(v);
      w.retry = setTimeout(() => {
        w.retry = null;
        if (wantsUpstream(w)) startUpstream(w);
      }, RECONNECT_MS);
      w.retry.unref();
    })();
  }

  /** Reads the framed stream; returns true when sandboxd said the page closed. */
  async function pumpFrames(w: Watched, body: ReadableStream<Uint8Array>, signal: AbortSignal) {
    const reader = body.getReader();
    signal.addEventListener("abort", () => void reader.cancel().catch(() => {}), { once: true });
    let buf: Uint8Array = new Uint8Array(0);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return false;
        buf = buf.length ? concat(buf, value) : value;
        for (;;) {
          const header = decodeFrameHeader(buf);
          if (!header || buf.length < FRAME_HEADER_BYTES + header.length) break;
          const payload = buf.slice(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + header.length);
          buf = buf.slice(FRAME_HEADER_BYTES + header.length);
          if (header.type === FRAME_TYPES.jpeg) {
            if (w.reconnecting) {
              w.reconnecting = false;
              for (const v of w.viewers) pushState(v);
            }
            for (const v of w.viewers) if (mayReceive(v)) v.slot.offer(payload);
          } else if (onControl(w, payload)) {
            return true;
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  /** A control message of the stream; true when the page closed. */
  function onControl(w: Watched, payload: Uint8Array): boolean {
    let msg: SandboxdFrameControl;
    try {
      const parsed = SandboxdFrameControlSchema.safeParse(JSON.parse(Buffer.from(payload).toString("utf8")));
      if (!parsed.success) return false;
      msg = parsed.data;
    } catch {
      return false;
    }
    switch (msg.kind) {
      case "closed":
        return true;
      case "focus":
        for (const v of w.viewers) {
          if (mayReceive(v)) sendJson(v, { type: "focus", sensitive: msg.sensitive });
        }
        return false;
      case "navigated":
        // The row's host moves through sandboxd's event feed (host only); re-read now.
        refresh(w);
        return false;
      default:
        return false;
    }
  }

  /** The size the page should have now (R10): the controller's phone, else expanded while anyone expanded, else small. */
  function desiredSize(w: Watched) {
    const lease = w.lease?.viewer;
    if (lease?.mode === "phone" && lease.phone) return { ...lease.phone, mode: "phone" as const };
    const expanded = [...w.viewers].some((v) => v.frames && !v.closed && v.mode === "expanded");
    return expanded ? { ...EXPANDED, mode: "expanded" as const } : { ...SMALL, mode: "small" as const };
  }

  function applySize(w: Watched): void {
    const client = deps.client;
    const view = w.view;
    if (!client || !view || !w.upstream) return;
    const size = desiredSize(w);
    const key = `${size.mode}:${size.width}x${size.height}`;
    if (w.applied === key) return;
    w.applied = key;
    void client
      .call(
        "contextResize",
        { target: { orgId: w.orgId, agentId: view.row.agentId }, contextId: w.contextId, ...size },
        { timeoutMs: OP_TIMEOUT_MS },
      )
      .catch((err: unknown) => {
        if (w.applied === key) w.applied = null;
        log.warn({ contextId: w.contextId, error: name(err) }, "live view resize failed");
      });
  }

  // ---------------------------------------------------------------- the lease (take, keep, release, input)

  async function takeoverIn(w: Watched, active: boolean): Promise<void> {
    const view = w.view;
    if (!deps.client || !view) throw new Error("sandboxd unavailable");
    await deps.client.call(
      "contextTakeover",
      { target: { orgId: w.orgId, agentId: view.row.agentId }, contextId: w.contextId, active },
      { timeoutMs: OP_TIMEOUT_MS },
    );
  }

  async function takeoverOff(w: Watched): Promise<void> {
    await takeoverIn(w, false).catch(() => {});
  }

  const leaseFrame = (l: LocalLease): LiveServerFrame => ({
    type: "lease",
    expiresAt: new Date(l.expiresAtMs).toISOString(),
  });
  /** The answer to a take: also the holder's private id and key, which no other frame repeats. */
  const takenFrame = (l: LocalLease): LiveServerFrame => ({
    ...(leaseFrame(l) as Extract<LiveServerFrame, { type: "lease" }>),
    ...(l.privateId ? { privateId: l.privateId } : {}),
    ...(l.resumable ? { resume: l.id } : {}),
  });

  function newLease(v: Viewer, id: string, o: { privateVersion?: 1; resumable: boolean; input: boolean }) {
    const now = Date.now();
    const lease: LocalLease = {
      id,
      resumable: o.resumable,
      grace: null,
      privateId: o.privateVersion === 1 ? randomUUID() : null,
      generation: null,
      viewer: v,
      expiresAtMs: now + VIEW_IDLE_MS,
      renewedAtMs: now,
      readsBefore: v.watched.reads,
      lastKeepMs: now,
      warned: false,
      ending: false,
      inputMarked: o.input,
    };
    return lease;
  }

  /**
   * ADR-0153: the holder is back after a dropped connection. The row decides (the same person, the same lease, still
   * live), so it works on any instance and after a restart. The page never stopped being theirs: nothing is taken, the
   * bot was not resumed, and what they typed is still in it.
   */
  async function onResume(
    v: Viewer,
    id: string,
    o: { privateVersion?: 1; resumable: boolean },
  ): Promise<void> {
    const w = v.watched;
    const { auth } = v;
    const refuse = () => {
      sendJson(v, { type: "refused", op: "take", reason: "expired" });
      refresh(w);
    };
    const mine = () => (w.lease?.id === id && !w.lease.ending && !w.lease.generation ? w.lease : null);
    if (w.lease?.id === id && !mine()) return refuse();
    const back = await core.db.withTenant(
      { organizationId: auth.organizationId, userId: auth.userId, sessionId: auth.sessionId },
      (tx) => resume(tx, { contextId: w.contextId, userId: auth.userId, leaseId: id }),
    );
    if ("refused" in back || v.closed) return refuse();
    const local = mine();
    if (local) {
      const before = local.viewer;
      if (local.grace) clearTimeout(local.grace);
      local.grace = null;
      local.viewer = v;
      local.resumable = o.resumable;
      local.renewedAtMs = Date.now();
      local.privateId = o.privateVersion === 1 ? randomUUID() : null;
      v.mode = before.mode;
      v.phone = before.phone;
      // The old socket may not know yet that it is dead.
      if (before !== v && !before.closed) {
        before.slot.clear();
        before.socket.terminate();
      }
    } else {
      w.lease = newLease(v, id, { ...o, input: back.input });
      try {
        // The page kept its takeover; this only finds out whether it is still there.
        await takeoverIn(w, true);
      } catch (err) {
        if (err instanceof SandboxdRefusedError && err.code === "no_context") w.lost = "crashed";
      }
    }
    const lease = w.lease;
    if (lease?.viewer !== v || lease.ending || v.closed) return;
    sendJson(v, takenFrame(lease));
    await announce(core.bus, w.orgId, w.contextId);
    refresh(w);
  }

  async function onTake(v: Viewer, asked: { privateVersion?: 1; resume?: string | null }): Promise<void> {
    const w = v.watched;
    if (w.lease?.viewer === v && !w.lease.ending) {
      sendJson(v, takenFrame(w.lease));
      return;
    }
    const d = await decide(v);
    v.decision = d;
    if (!d.control || d.moduleOff) {
      sendJson(v, { type: "refused", op: "take", reason: "not_allowed" });
      pushState(v);
      return;
    }
    // Back with the key, or the same person without it while the page still waits for them (a reloaded page, a phone).
    const id = asked.resume ?? waitsFor(v)?.id;
    if (id)
      return onResume(v, id, {
        privateVersion: asked.privateVersion,
        resumable: asked.resume !== undefined,
      });
    const { auth } = v;
    const taken = await core.db.withTenant(
      { organizationId: auth.organizationId, userId: auth.userId, sessionId: auth.sessionId },
      (tx) => take(tx, core, { contextId: w.contextId, userId: auth.userId }),
    );
    if ("refused" in taken) {
      sendJson(v, { type: "refused", op: "take", reason: taken.refused });
      refresh(w);
      return;
    }
    w.lease = newLease(v, taken.lease.leaseId, {
      privateVersion: asked.privateVersion,
      resumable: asked.resume !== undefined,
      input: false,
    });
    try {
      await takeoverIn(w, true);
    } catch (err) {
      if (err instanceof SandboxdRefusedError && err.code === "no_context") w.lost = "crashed";
      await endLease(w, "upstream_failed");
      sendJson(v, { type: "refused", op: "take", reason: "expired" });
      return;
    }
    // 07.8-21: the member's waiting sign-in on this page reads "Signing in…".
    await core.db
      .withTenant({ organizationId: auth.organizationId, userId: auth.userId }, (tx) =>
        markSigningIn(tx, core, { contextId: w.contextId, userId: auth.userId }),
      )
      .catch((err: unknown) =>
        log.warn({ contextId: w.contextId, error: name(err) }, "sign-in state failed"),
      );
    // 07.8-28 (#284): the site's state before the member types, so a hand back that changed nothing seals nothing.
    // Captured before the lease frame, which is what lets the member's page start sending input.
    await captureSignInBaseline(
      { core, client: deps.client },
      { organizationId: auth.organizationId, contextId: w.contextId, userId: auth.userId },
    ).catch((err: unknown) =>
      log.warn({ contextId: w.contextId, error: name(err) }, "sign-in baseline failed"),
    );
    if (w.lease?.viewer !== v || w.lease.ending || v.closed) return;
    sendJson(v, takenFrame(w.lease));
    await announce(core.bus, w.orgId, w.contextId);
    refresh(w);
  }

  /**
   * Ends this instance's lease of the page (the holder's socket is here) and tells sandboxd and every instance.
   *
   * Proof pipeline 55 (F-5, U-2): the lease ends in the database in the SAME transaction as what the end decides: on a
   * hand back, the seal of the member's sign-in (or the card waiting again, or nothing); otherwise, the card waiting
   * again. The row therefore never reads "nobody controls it and no member session is loaded" while the page still
   * holds what the member typed, so no refresh (this instance's poll, a `navigated`, another instance) can open it to
   * anyone else in between. Until that commit the lease stays this socket's, marked `ending`: input is dropped. sandboxd
   * stops taking input first, as before (the row's lease keeps the bot waiting and the page private meanwhile).
   */
  async function endLease(w: Watched, reason: LeaseEndReason): Promise<void> {
    const lease = w.lease;
    if (!lease || lease.ending) return;
    lease.ending = true;
    if (lease.grace) clearTimeout(lease.grace);
    w.inputs = [];
    const { auth } = lease.viewer;
    const tenant = { organizationId: auth.organizationId, userId: auth.userId };
    const p = { organizationId: auth.organizationId, contextId: w.contextId, userId: auth.userId };
    // ADR-0029: a lease abandoned after input (or with a member's session loaded) closes the page in the transaction
    // that ends it (`release`); `closed` is that page, closed in sandboxd once it committed.
    let closed: BrowserContextRecord | null = null;
    const end = async (tx: Tx) => {
      const ended = await release(tx, core, {
        contextId: w.contextId,
        userId: auth.userId,
        leaseId: lease.id,
        reason,
      });
      closed = ended?.closed ?? null;
      return ended;
    };
    if (lease.generation) {
      await core.db.withTenant(tenant, async (tx) => {
        const latest = await contextById(tx, w.contextId);
        if (latest?.privateGeneration !== lease.generation) return;
        const row = await closeContext(tx, w.contextId, "takeover_abandoned");
        if (row) {
          await auditClosed(tx, core, row, "takeover_abandoned");
          closed = row;
        }
      });
      if (w.lease === lease) w.lease = null;
      if (closed) await afterEnded(w, closed);
      await announce(core.bus, w.orgId, w.contextId);
      refresh(w);
      await dropIfUnused(w);
      return;
    }
    await takeoverOff(w);
    try {
      if (reason === "released") {
        // 07.8-21: a hand back on a page with the member's waiting sign-in seals it (export, lock, seal, "Signed in").
        await onHandBack({ core, client: deps.client }, p, end);
      } else {
        // Control that ended any other way leaves the card waiting again, unless the page closed with it.
        await core.db.withTenant(tenant, async (tx) => {
          if (!(await end(tx))?.closed) await backToWaiting(tx, core, p);
        });
      }
    } catch (err) {
      closed = null;
      log.warn({ contextId: w.contextId, error: name(err) }, "sign-in hand back failed");
      // The lease ends whatever failed (idempotent: nothing is written when it already ended).
      await core.db
        .withTenant(tenant, (tx) => end(tx))
        .catch((e: unknown) => {
          closed = null;
          log.warn({ contextId: w.contextId, error: name(e) }, "live view lease release failed");
        });
    }
    if (w.lease === lease) w.lease = null;
    if (closed) await afterEnded(w, closed);
    await announce(core.bus, w.orgId, w.contextId);
    refresh(w);
    await dropIfUnused(w);
  }

  /**
   * ADR-0153: the holder's connection dropped. Their lease waits for them: the page stays private and the bot paused,
   * no longer than the grace, whatever happens to this instance (the row says so too).
   */
  async function onLost(w: Watched, lease: LocalLease): Promise<void> {
    const { auth } = lease.viewer;
    lease.grace = setTimeout(() => void onGraceOver(w, lease), graceMs);
    lease.grace.unref();
    for (const viewer of w.viewers) pushState(viewer);
    await core.db
      .withTenant({ organizationId: auth.organizationId, userId: auth.userId }, (tx) =>
        detach(tx, {
          contextId: w.contextId,
          userId: auth.userId,
          leaseId: lease.id,
          forMs: graceMs + GRACE_MARGIN_MS,
        }),
      )
      .catch((err: unknown) =>
        log.warn({ contextId: w.contextId, error: name(err) }, "live view lease grace not recorded"),
      );
  }

  /** Nobody came back in time: the lease ends as abandoned, unless the holder came back through another instance. */
  async function onGraceOver(w: Watched, lease: LocalLease): Promise<void> {
    lease.grace = null;
    if (w.lease === lease && !lease.ending) {
      const { auth } = lease.viewer;
      const elsewhere = await core.db
        .withTenant({ organizationId: auth.organizationId, userId: null }, async (tx) => {
          const row = await contextById(tx, w.contextId);
          // Written well ahead again: the holder is on another instance now, which renews it.
          return row?.leaseId === lease.id && Date.parse(String(row.leaseExpiresAt)) > Date.now() + 60_000;
        })
        .catch(() => false);
      if (w.lease === lease && !lease.ending && lease.grace === null && lease.viewer.closed) {
        if (elsewhere) w.lease = null;
        else await endLease(w, "closed");
      }
    }
    await dropIfUnused(w);
  }

  /** The holder is active: control ends an hour from now. */
  async function onKeep(v: Viewer): Promise<void> {
    const lease = v.watched.lease;
    if (!lease || lease.viewer !== v || lease.ending || lease.generation) return;
    active(lease);
    await renew(v.watched, lease);
  }

  function active(lease: LocalLease, now = Date.now()): void {
    lease.expiresAtMs = now + VIEW_IDLE_MS;
    lease.lastKeepMs = now;
    lease.warned = false;
    sendJson(lease.viewer, leaseFrame(lease));
  }

  /** Writes the row's expiry 10 minutes ahead again; a row that is no longer this lease's is read again. */
  async function renew(w: Watched, lease: LocalLease): Promise<void> {
    const { auth } = lease.viewer;
    lease.renewedAtMs = Date.now();
    const kept = await core.db.withTenant(
      { organizationId: auth.organizationId, userId: auth.userId },
      (tx) => keep(tx, { contextId: w.contextId, userId: auth.userId, leaseId: lease.id }),
    );
    if (!kept) refresh(w);
  }

  /** Input from the controller's socket only: queued and forwarded in order; anyone else's is ignored. */
  function onInput(v: Viewer, event: LiveInputFrame): void {
    const w = v.watched;
    const lease = w.lease;
    if (!lease || lease.viewer !== v || lease.ending || lease.generation || !w.view || !leaseLive(w.view.row))
      return;
    if (w.inputs.length >= INPUT_QUEUE_MAX) return;
    coalesceInput(w.inputs, event);
    const now = Date.now();
    lease.expiresAtMs = now + VIEW_IDLE_MS;
    if (lease.warned || now - lease.lastKeepMs >= KEEP_EVERY_MS) active(lease, now);
    void flushInputs(w);
  }

  async function flushInputs(w: Watched): Promise<void> {
    if (w.flushing) return;
    w.flushing = true;
    try {
      while (w.inputs.length && deps.client && w.view && w.lease && !w.lease.generation) {
        const lease = w.lease;
        const events = w.inputs.splice(0, INPUT_BATCH_MAX);
        if (!lease.inputMarked && events.some(entersSomething)) {
          // ADR-0029: the row learns of the holder's input before the page does, so a lease abandoned from here on
          // closes the page on any instance or sweep. Not recorded (the lease ended, the database failed): nothing of
          // it is sent (fail closed).
          const { auth } = lease.viewer;
          const marked = await core.db
            .withTenant({ organizationId: auth.organizationId, userId: auth.userId }, (tx) =>
              markInput(tx, { contextId: w.contextId, userId: auth.userId, leaseId: lease.id }),
            )
            .catch(() => false);
          if (!marked || w.lease !== lease || lease.ending) {
            w.inputs = [];
            if (!marked) log.warn({ contextId: w.contextId }, "live view input not recorded, dropped");
            return;
          }
          lease.inputMarked = true;
        }
        if (!w.view) return;
        const target = { orgId: w.orgId, agentId: w.view.row.agentId };
        try {
          await deps.client.call(
            "contextInput",
            { target, contextId: w.contextId, events },
            { timeoutMs: OP_TIMEOUT_MS },
          );
        } catch (err) {
          // The error's name only: never the events (P-10).
          log.warn({ contextId: w.contextId, error: name(err) }, "live view input not delivered");
        }
      }
    } finally {
      w.flushing = false;
    }
  }

  // ---------------------------------------------------------------- the sweep (idle leases)

  async function sweep(nowMs = Date.now()): Promise<void> {
    for (const w of watched.values()) {
      const lease = w.lease;
      // A lease waiting for its holder has its own timer.
      if (!lease || lease.ending || lease.grace) continue;
      if (nowMs >= lease.expiresAtMs) {
        await endLease(w, "idle");
        continue;
      }
      // A private operation writes its own deadline.
      if (lease.generation) continue;
      if (!lease.warned && nowMs >= lease.expiresAtMs - (VIEW_IDLE_MS - VIEW_WARN_MS)) {
        lease.warned = true;
        sendJson(lease.viewer, leaseFrame(lease));
      }
      if (nowMs - lease.renewedAtMs >= LEASE_RENEW_MS) await renew(w, lease).catch(() => {});
    }
  }
  const sweeper = setInterval(() => void sweep().catch(() => {}), deps.sweepMs ?? 15_000);
  sweeper.unref();

  function pingViewer(v: Viewer): void {
    v.missedPings++;
    v.pingedAt = performance.now();
    v.socket.ping();
  }

  /** The liveness signal: the last state each viewer was sent, again (no new decision, nothing else), and a ping. */
  function heartbeat(): void {
    for (const w of watched.values()) {
      for (const v of w.viewers) {
        if (v.closed || v.socket.readyState !== v.socket.OPEN) continue;
        if (v.missedPings >= MISSED_PINGS_MAX) {
          v.socket.terminate();
          continue;
        }
        pingViewer(v);
        if (v.last.state) v.socket.send(v.last.state);
      }
    }
  }
  const beat = setInterval(heartbeat, deps.heartbeatMs ?? 10_000);
  beat.unref();

  // ---------------------------------------------------------------- the route

  function watchedFor(orgId: string, contextId: string): Watched {
    const key = `${orgId}:${contextId}`;
    let w = watched.get(key);
    if (!w) {
      const created: Watched = {
        orgId,
        contextId,
        view: null,
        viewers: new Set(),
        upstream: null,
        reconnecting: false,
        retry: null,
        poll: setInterval(() => refresh(created), pollMs),
        refreshing: false,
        refreshAgain: false,
        reads: 0,
        lease: null,
        applied: null,
        inputs: [],
        flushing: false,
        lost: null,
      };
      created.poll.unref();
      watched.set(key, created);
      watchCell(orgId);
      w = created;
    }
    return w;
  }

  async function leave(v: Viewer, code: number): Promise<void> {
    // The server closed it (no access, session over): that is no dropped connection.
    const refused = v.closed;
    v.closed = true;
    if (v.recheck) clearInterval(v.recheck);
    const w = v.watched;
    w.viewers.delete(v);
    const lease = w.lease;
    if (lease?.viewer === v && !lease.ending) {
      const lost = !refused && (connectionLost(code) || deps.stopping?.() === true);
      // A private operation cannot be picked up again: it ends with its connection.
      if (lost && lease.resumable && !lease.generation) await onLost(w, lease);
      else await endLease(w, "closed");
    }
    syncUpstream(w);
    await dropIfUnused(w);
  }

  /** Forgets a page nobody watches, once no lease waits for its holder. */
  async function dropIfUnused(w: Watched): Promise<void> {
    if (w.viewers.size > 0 || w.lease) return;
    clearInterval(w.poll);
    if (w.retry) clearTimeout(w.retry);
    w.upstream?.abort();
    w.upstream = null;
    const key = `${w.orgId}:${w.contextId}`;
    if (watched.get(key) === w) watched.delete(key);
    await unwatchCell(w.orgId);
  }

  async function onMessage(v: Viewer, raw: unknown, isBinary: boolean): Promise<void> {
    if (isBinary || v.closed) return;
    let frame: LiveClientFrame;
    try {
      const parsed = LiveClientFrame.safeParse(JSON.parse(String(raw)));
      // An unknown or malformed frame is dropped without an echo: nothing of it is logged.
      if (!parsed.success) return;
      frame = parsed.data;
    } catch {
      return;
    }
    if (v.watched.lease?.generation && frame.type !== "release") return;
    switch (frame.type) {
      case "take":
        return onTake(v, frame);
      case "ack":
        v.slot.ack();
        return;
      case "release":
        if (v.watched.lease?.viewer === v) await endLease(v.watched, "released");
        return;
      case "keep":
        return onKeep(v);
      case "resize":
        if (frame.mode === "phone") {
          // R10: phone emulation changes the page for everyone, so only the controller asks for it.
          if (v.watched.lease?.viewer !== v || frame.width === undefined || frame.height === undefined)
            return;
          v.mode = "phone";
          v.phone = { width: frame.width, height: frame.height };
        } else {
          v.mode = frame.mode;
          v.phone = null;
        }
        applySize(v.watched);
        return;
      default:
        onInput(v, frame);
    }
  }

  app.get<{ Params: { contextId: string } }>(
    "/live/browser/:contextId",
    {
      websocket: true,
      // A person's socket: the JWT authenticates it before the upgrade; watch and control are the resolver's.
      config: { authz: "user" },
      // The upgrade's own log line only; no message of this socket is ever logged.
      logLevel: "warn",
      schema: { hide: true },
      onRequest: async (req, reply) => {
        const verdict = await authenticateUpgrade(req, {
          identity: core.identity,
          allowedOrigins: deps.allowedOrigins,
        });
        if ("refused" in verdict)
          return reply.code(verdict.refused.status).send({ error: verdict.refused.error });
        const contextId = (req.params as { contextId?: string }).contextId ?? "";
        if (!UUID.test(contextId)) {
          return reply.code(404).send({ error: { code: "not_found", message: "Not found" } });
        }
        await ensureShared();
        req.auth = verdict.auth;
      },
    },
    (socket: WebSocket, req: FastifyRequest<{ Params: { contextId: string } }>) => {
      const auth = req.auth as AuthContext;
      const installed = req.headers.origin === INSTALLED_WORKSPACE_ORIGIN;
      markDecided(req);
      const w = watchedFor(auth.organizationId, req.params.contextId.toLowerCase());
      const v: Viewer = {
        id: randomUUID(),
        auth,
        socket,
        watched: w,
        decision: null,
        slot: new FrameSlot({
          get bufferedAmount() {
            return socket.bufferedAmount;
          },
          open: () => socket.readyState === socket.OPEN,
          // The gate again when the frame is handed to the socket (it may have waited behind a slow write).
          allowed: () => mayReceive(v),
          write: (frame, done) => socket.send(frame, { binary: true }, () => done()),
        }),
        frames: false,
        pending: false,
        last: {},
        mode: "small",
        phone: null,
        closed: false,
        deciding: false,
        again: false,
        recheck: null,
        missedPings: 0,
        pingedAt: 0,
      };
      w.viewers.add(v);
      // Attached synchronously so early frames are not lost; handled once the first decision is known.
      let ready: Promise<void> = Promise.resolve();
      socket.on("message", (raw, isBinary) => {
        ready = ready
          .then(() => onMessage(v, raw, isBinary))
          .catch((err: unknown) =>
            log.warn({ contextId: w.contextId, error: name(err) }, "live view message failed"),
          );
      });
      socket.on("pong", () => {
        // With an older ping still out, this answer may be that one's.
        if (v.missedPings === 1) v.slot.answered(performance.now() - v.pingedAt);
        v.missedPings = 0;
      });
      // The link's delay is known before the first frame (ADR-0153).
      pingViewer(v);
      socket.on("close", (code) => void leave(v, code));
      v.recheck = setInterval(async () => {
        const still = await Promise.all([
          core.identity.isSessionActive(auth.sessionId, installed ? auth : undefined),
          core.identity.isMemberActive(auth.organizationId, auth.userId),
        ]).then(
          ([session, member]) => session && member,
          () => true,
        );
        if (!still) {
          if (w.lease?.viewer === v) await endLease(w, "access_lost");
          v.closed = true;
          socket.close(LIVE_CLOSE.sessionExpired, "session expired");
          return;
        }
        redecide(v);
        refresh(w);
      }, recheckMs);
      v.recheck.unref();
      ready = (async () => {
        try {
          const first = w.view === null;
          v.decision = await decide(v);
          if (first || !w.view) {
            const { view, ended } = await readView(w);
            w.view = view;
            if (ended) await afterEnded(w, ended);
          }
          pushState(v);
          // The first answer and the page's row disagree on the member session (it changed between the two reads):
          // nothing passes until they agree (the refresh decides again).
          if (stale(v)) refresh(w);
        } catch (err) {
          log.warn({ contextId: w.contextId, error: name(err) }, "live view open failed");
          v.closed = true;
          socket.close(1011, "unavailable");
        }
      })();
    },
  );

  return {
    privateTab(auth, contextId, leaseId) {
      const w = watched.get(`${auth.organizationId}:${contextId}`);
      const lease = w?.lease;
      if (
        !w ||
        !lease ||
        lease.privateId !== leaseId ||
        lease.viewer.auth.sessionId !== auth.sessionId ||
        lease.viewer.auth.userId !== auth.userId ||
        lease.viewer.auth.organizationId !== auth.organizationId
      )
        return null;
      const active = (generation: string | null) =>
        watched.get(`${auth.organizationId}:${contextId}`) === w &&
        w.lease === lease &&
        !lease.ending &&
        !lease.viewer.closed &&
        !w.lost &&
        lease.viewer.socket.readyState === lease.viewer.socket.OPEN &&
        lease.expiresAtMs > Date.now() &&
        lease.generation === generation;
      return {
        active,
        suspend(generation, deadline) {
          if (!active(null) || lease.inputMarked || w.flushing || w.inputs.length) return false;
          lease.generation = generation;
          lease.expiresAtMs = deadline;
          for (const viewer of w.viewers) {
            viewer.frames = false;
            viewer.pending = false;
            viewer.slot.clear();
          }
          w.inputs = [];
          syncUpstream(w);
          return true;
        },
        renew(deadline) {
          if (w.lease === lease && lease.generation) lease.expiresAtMs = deadline;
        },
      };
    },
    sweep,
    heartbeat,
    stats() {
      return {
        contexts: [...watched.values()].map((w) => ({
          contextId: w.contextId,
          upstream: w.upstream !== null,
          viewers: [...w.viewers].map((v) => ({
            userId: v.auth.userId,
            frames: v.frames,
            sent: v.slot.sent,
            dropped: v.slot.dropped,
            maxBuffered: v.slot.maxBuffered,
          })),
        })),
      };
    },
    async close() {
      clearInterval(sweeper);
      clearInterval(beat);
      for (const w of watched.values()) {
        clearInterval(w.poll);
        if (w.retry) clearTimeout(w.retry);
        if (w.lease?.grace) clearTimeout(w.lease.grace);
        w.upstream?.abort();
        for (const v of w.viewers) if (v.recheck) clearInterval(v.recheck);
      }
      watched.clear();
      const stops = await shared?.catch(() => []);
      for (const stop of stops ?? []) await stop().catch(() => {});
      for (const stop of cellListeners.values()) await (await stop.catch(() => null))?.();
      cellListeners.clear();
    },
  };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
