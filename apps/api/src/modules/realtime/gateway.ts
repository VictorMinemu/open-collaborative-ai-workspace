import { randomUUID } from "node:crypto";
import {
  ClientFrame,
  type DurableFrame,
  type EphemeralFrame,
  EphemeralTypes,
  EventTypes,
  INSTALLED_WORKSPACE_ORIGIN,
  isPresenceTopic,
  MiniAppChanged,
  PRESENCE_SNAPSHOT_LIMIT,
  type PresenceEntry,
  type PresenceFrame,
  type ServerFrame,
  WorkActivitySignal,
  WorkSessionAccessChanged,
  WorkSessionTerminal,
  WS_AUTH_PROTOCOL_PREFIX,
  WS_PROTOCOL,
} from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import type { App, AuthContext } from "../../core";
import type { IdentityService } from "../identity";
import type { OnlineSet } from "./online";
import { PRESENCE_HEARTBEAT_MS, type PresenceMember, type PresenceStore } from "./presence";
import type { RealtimeService } from "./service";

interface Subscription {
  phase: "replaying" | "live";
  buffer: DurableFrame[];
  lastSent: number;
  /** Only protected mounts wait for a second authorization after the complete replay. */
  mountReplay?: { lastSeq: number };
  stop: () => Promise<void>;
  /** The presence join was issued (set synchronously before awaiting it, so an unsub always leaves). */
  presenceJoined: boolean;
  /** The full snapshot was sent; presence deltas are forwarded from now on. */
  presenceLive: boolean;
  /** Presence deltas received between listen() and the snapshot, flushed in order after it (Research note 4). */
  presenceBuffer: PresenceFrame[];
  work?: {
    state: WorkActivitySignal["state"];
    revision: number;
    read: number;
    pending: boolean;
    entries?: Map<string, PresenceEntry>;
    typingUntil?: number;
    typingTimer?: ReturnType<typeof setTimeout>;
  };
  /**
   * Privacy first (07.9 fan-out): an invalidation matched this subscription and its re-decision has not answered yet.
   * Every frame for it waits here (at most HOLD_LIMIT); a denial drops them with the subscription, an allow delivers
   * them. Null while nothing is pending.
   */
  held: ServerFrame[] | null;
  /** More than HOLD_LIMIT frames waited: they are dropped and the client is told to `resync` once allowed. */
  heldOverflow: boolean;
  /** Hands one bus frame to this subscription (replay buffer, presence buffer or the socket). */
  deliver: (frame: ServerFrame) => void;
}

/** One open socket of this API instance. `id` is the presence `conn`: random, never the session id (D-03). */
interface Connection {
  id: string;
  auth: AuthContext;
  socket: WebSocket;
  subs: Map<string, Subscription>;
  presenceState: "online" | "away";
  /** Times of the presence changes applied in the current rate-limit window (sliding, oldest first). */
  presenceChanges: number[];
  presenceGeneration: number;
  /** Liveness: set by every pong and client frame, cleared (with a ping) on every heartbeat tick. */
  alive: boolean;
  /**
   * Bumped by every invalidation that matches this connection (RT-01, T-03-04-02). A subscribe whose decision
   * started before a bump is re-decided once it is live, so no subscribe slips past a concurrent removal.
   */
  authzEpoch: number;
  send(frame: ServerFrame): void;
  unsub(topic: string): Promise<void>;
}

/**
 * At most `max` presence state changes per socket per `windowMs` are applied (D-04, T-03-02-02); identical states
 * never count. A well-behaved client (500 ms throttle, 1 s input forwarding) stays far below it.
 */
export const PRESENCE_RATE_LIMIT = { max: 30, windowMs: 10_000 } as const;

/** Re-decisions of live subscriptions running at once per API instance (RT-01, T-03-04-04). */
export const REAUTH_CONCURRENCY = 4;

/** Frames one subscription may hold while its re-decision runs (07.9 fan-out); beyond it the client resyncs. */
export const HOLD_LIMIT = 1_000;

/**
 * Backstop for revocations and invalidations that never reached this instance (Redis down, expiry): Pitfall 5. Each
 * tick checks the session and membership, then re-decides every live subscription of the socket (RT-01).
 */
export const SESSION_RECHECK_MS = 5 * 60_000;
const CLIENT_EPHEMERAL_TYPE = /^user\.[a-z_.]{1,40}$/;

/** The `ocw.auth.<jwt>` entry of a `Sec-WebSocket-Protocol` header, without its prefix. */
function offeredToken(header: string | string[] | undefined): string | null {
  const offered = (Array.isArray(header) ? header.join(",") : (header ?? "")).split(",").map((p) => p.trim());
  const entry = offered.find((p) => p.startsWith(WS_AUTH_PROTOCOL_PREFIX));
  return entry ? entry.slice(WS_AUTH_PROTOCOL_PREFIX.length) || null : null;
}

/** A browser WebSocket upgrade refused before it completes: 403 for a foreign Origin, 401 without a valid token. */
export interface UpgradeRefusal {
  status: 401 | 403;
  error: { code: "forbidden_origin" | "unauthorized"; message: string };
}

/**
 * The authentication of every browser WebSocket (`/ws`, and the live view of 07.8-16): an allowed `Origin`, then the
 * access JWT offered as the `ocw.auth.<jwt>` subprotocol entry, verified BEFORE the upgrade (AUTH-06, D-01). Cookies never
 * open a socket (T-02-08-05). Returns the principal, or the refusal the route answers with.
 */
export async function authenticateUpgrade(
  req: FastifyRequest,
  deps: { identity: IdentityService; allowedOrigins: Set<string> },
): Promise<{ auth: AuthContext } | { refused: UpgradeRefusal }> {
  const origin = req.headers.origin;
  if (!origin || !deps.allowedOrigins.has(origin)) {
    return { refused: { status: 403, error: { code: "forbidden_origin", message: "Origin not allowed" } } };
  }
  const token = offeredToken(req.headers["sec-websocket-protocol"]);
  const auth = token ? await deps.identity.verifyAccessToken(token) : null;
  const refused: UpgradeRefusal = {
    status: 401,
    error: { code: "unauthorized", message: "Sign in required" },
  };
  if (!auth) return { refused };
  if (origin === INSTALLED_WORKSPACE_ORIGIN) {
    const offered = req.headers["sec-websocket-protocol"];
    const protocols = typeof offered === "string" ? offered.split(",").map((item) => item.trim()) : [];
    if (
      !req.headers.cookie ||
      req.headers.authorization !== undefined ||
      protocols.length !== 2 ||
      !protocols.includes(WS_PROTOCOL)
    )
      return { refused };
    const cookie = await deps.identity.authenticate({ cookie: req.headers.cookie });
    if (
      !cookie ||
      cookie.userId !== auth.userId ||
      cookie.organizationId !== auth.organizationId ||
      cookie.sessionId !== auth.sessionId ||
      !(await deps.identity.isSessionActive(auth.sessionId, auth))
    )
      return { refused };
  }
  return { auth };
}

/**
 * Browser realtime gateway `GET /ws` (research Pattern 5): Origin allowlist + access JWT (subprotocol
 * `ocw.auth.<jwt>`) BEFORE the upgrade, then `sub`/`unsub`/`ping`/`eph` frames. Subscribe = authorize → listen (buffer) → replay from
 * PostgreSQL → flush buffer → live. Exactly-once per (topic, seq) for the client.
 */
export function registerGateway(
  app: App,
  deps: {
    realtime: RealtimeService;
    identity: IdentityService;
    allowedOrigins: Set<string>;
    /** Session/member recheck interval for open sockets (tests lower it). */
    sessionRecheckMs?: number;
    presence: PresenceStore;
    /** Organization-level online set for @here (CHAT-08): one entry per open socket, refreshed on the heartbeat. */
    online: OnlineSet;
    /** Presence refresh interval (default PRESENCE_HEARTBEAT_MS; tests lower it). */
    heartbeatMs?: number;
    /** Presence change limit per socket (default PRESENCE_RATE_LIMIT; tests shorten the window). */
    presenceRateLimit?: { max: number; windowMs: number };
  },
) {
  const rateLimit = deps.presenceRateLimit ?? PRESENCE_RATE_LIMIT;
  const recheckMs = deps.sessionRecheckMs ?? SESSION_RECHECK_MS;
  const presence = deps.presence;
  const online = deps.online;
  // Open sockets of this API instance, so a revocation (Redis fan-out from any instance) closes them at once.
  const open = new Set<Connection>();
  const memberOf = (conn: Connection, sub?: Subscription): PresenceMember => {
    const hint = sub?.work?.state;
    const state = conn.presenceState === "away" || hint === "away" ? "away" : "online";
    return {
      conn: conn.id,
      userId: conn.auth.userId,
      state,
      ...(state === "online" && (hint === "typing" || hint === "viewing_diff") ? { activity: hint } : {}),
    };
  };

  const active = async (auth: AuthContext) =>
    (await deps.identity.isSessionActive(auth.sessionId, auth)) &&
    !(await deps.realtime.isSessionRevoked(auth.sessionId));

  // Treat a bus frame only as a reason to look again. The sorted set is tenant-scoped, the
  // authorization is current and a stale leave can never identify a member to a new reader.
  const readWork = async (orgId: string, topic: string) => {
    const members = await presence.snapshot(orgId, topic);
    const decisions = new Map<string, Awaited<ReturnType<RealtimeService["currentWorkActivity"]>>>();
    const users = new Set(members.map((m) => m.userId));
    const ids = users.values();
    const decide = async () => {
      for (const userId of ids)
        decisions.set(userId, await deps.realtime.currentWorkActivity(orgId, topic.slice(3), userId));
    };
    await Promise.all(Array.from({ length: Math.min(REAUTH_CONCURRENCY, users.size) }, decide));
    // Separate reader transactions can straddle a hand-off. Suppress a split
    // result until the next decision instead of attributing two active turns.
    const controllers = Array.from(decisions.values()).filter((d) => d?.controlling).length;
    const entries: PresenceFrame["entries"] = [];
    for (const { conn, userId, state, activity: hint } of members) {
      const rights = decisions.get(userId);
      if (!rights) continue;
      const activity =
        state === "away"
          ? undefined
          : controllers === 1 && rights.controlling
            ? "controlling"
            : hint === "viewing_diff" && rights.canViewDiff
              ? hint
              : hint === "typing" && rights.canType
                ? hint
                : rights.following
                  ? "following"
                  : undefined;
      entries.push({ conn, userId, state, ...(activity ? { activity } : {}) });
    }
    return entries;
  };

  // A single bus notification fans out to all local readers synchronously. Share that read only
  // within the notification, never across a later turn or permission change.
  const reads = new Map<string, ReturnType<typeof readWork>>();
  const snapshot = (orgId: string, topic: string) => {
    const key = `${orgId}|${topic}`;
    const existing = reads.get(key);
    if (existing) return existing;
    const task = readWork(orgId, topic);
    reads.set(key, task);
    queueMicrotask(() => reads.delete(key));
    return task;
  };
  const refreshWork = (conn: Connection, topic: string, sub: Subscription) => {
    const work = sub.work;
    if (!work || !sub.presenceJoined || sub.held) return;
    work.read++;
    if (work.pending) return;
    work.pending = true;
    const publish = async () => {
      while (conn.subs.get(topic) === sub && sub.presenceJoined && !sub.held) {
        const read = work.read;
        const epoch = conn.authzEpoch;
        const entries = await snapshot(conn.auth.organizationId, topic);
        const valid = (await active(conn.auth)) && (await deps.realtime.authorizeTopic(conn.auth, topic));
        if (read !== work.read) continue;
        if (
          !valid ||
          conn.subs.get(topic) !== sub ||
          !sub.presenceJoined ||
          sub.held ||
          epoch !== conn.authzEpoch
        )
          return;
        const current = new Map(entries.map((e) => [e.conn, e]));
        if (!sub.presenceLive && !current.has(conn.id) && entries.length < PRESENCE_SNAPSHOT_LIMIT) return;
        const delta: PresenceEntry[] = [];
        for (const member of work.entries?.values() ?? []) {
          if (!current.has(member.conn))
            delta.push({ conn: member.conn, userId: member.userId, state: "offline" });
        }
        for (const e of entries) {
          const old = work.entries?.get(e.conn);
          if (!old || old.userId !== e.userId || old.state !== e.state || old.activity !== e.activity)
            delta.push(e);
        }
        const full = !sub.presenceLive || delta.length > PRESENCE_SNAPSHOT_LIMIT;
        if (full || delta.length)
          conn.send({
            op: "presence",
            topic,
            full,
            entries: full ? entries : delta,
            generation: ++conn.presenceGeneration,
          });
        work.entries = current;
        sub.presenceLive = true;
        break;
      }
    };
    void publish()
      .catch(() => app.log.warn("work presence refresh failed"))
      .finally(() => {
        work.pending = false;
      });
  };

  // A late decision loses to the next hint, focus change, reauthorization or subscription.
  const setWorkState = async (
    conn: Connection,
    topic: string,
    sub: Subscription,
    state: WorkActivitySignal["state"],
    typingUntil = sub.work?.typingUntil ?? 0,
  ) => {
    const work = sub.work;
    if (!work || !sub.presenceJoined || sub.held) return;
    const revision = ++work.revision;
    const epoch = conn.authzEpoch;
    const { organizationId, userId } = conn.auth;
    const rights = await deps.realtime.currentWorkActivity(organizationId, topic.slice(3), userId);
    if (
      !rights ||
      !(await active(conn.auth)) ||
      conn.subs.get(topic) !== sub ||
      !sub.presenceJoined ||
      sub.held ||
      work.revision !== revision ||
      epoch !== conn.authzEpoch
    )
      return;
    const remaining = typingUntil - Date.now();
    work.state =
      (state === "typing" && (!rights.canType || remaining <= 0)) ||
      (state === "viewing_diff" && !rights.canViewDiff)
        ? "passive"
        : state;
    if (work.typingTimer) clearTimeout(work.typingTimer);
    work.typingUntil = work.state === "typing" ? typingUntil : undefined;
    if (work.state === "typing") {
      // An input burst has a finite lease even if the tab still answers WebSocket pings.
      work.typingTimer = setTimeout(() => {
        if (conn.subs.get(topic) === sub && work.typingUntil === typingUntil)
          updateWork(conn, topic, sub, "passive");
      }, remaining);
      work.typingTimer.unref();
    }
    await presence.join(organizationId, topic, memberOf(conn, sub));
    if (!sub.presenceLive) refreshWork(conn, topic, sub);
  };
  const updateWork = (
    conn: Connection,
    topic: string,
    sub: Subscription,
    state: WorkActivitySignal["state"],
    typingUntil?: number,
  ) => {
    void setWorkState(conn, topic, sub, state, typingUntil).catch(() =>
      app.log.warn("work presence update failed"),
    );
  };

  // Heartbeat (D-02): one tick per PRESENCE_HEARTBEAT_MS for the whole instance.
  //  1. liveness: a socket that did not answer the previous tick's ping (half-open: sleeping laptop, dead
  //     network) is terminated; its close handler leaves presence. Browsers answer protocol pings themselves.
  //  2. refresh: re-score every joined entry so it never expires while its socket lives.
  //  3. sweep: claim and announce entries that expired because their instance died, for every topic this
  //     instance has local subscribers on (somebody here is watching it).
  let ticking = false;
  const tick = async () => {
    if (ticking) return; // a slow Redis never stacks ticks
    ticking = true;
    try {
      const items: Array<{ orgId: string; topic: string; m: PresenceMember }> = [];
      const watched = new Map<string, { orgId: string; topic: string }>();
      for (const conn of open) {
        if (!conn.alive) {
          conn.socket.terminate();
          continue;
        }
        conn.alive = false;
        try {
          conn.socket.ping();
        } catch {
          // closing already: its close handler cleans up
        }
        for (const [topic, sub] of conn.subs) {
          if (!sub.presenceJoined) continue;
          const orgId = conn.auth.organizationId;
          if (sub.work) {
            if (sub.held) continue;
            if (!sub.presenceLive) {
              updateWork(conn, topic, sub, sub.work.state);
              continue;
            }
            // Periodic fresh decisions heal a missed Redis notification. A heartbeat cannot
            // extend a typing lease or make a second tab inherit the first tab's focus.
            refreshWork(conn, topic, sub);
          }
          items.push({ orgId, topic, m: memberOf(conn, sub) });
          watched.set(`${orgId}|${topic}`, { orgId, topic });
        }
      }
      await presence.refresh(items).catch((err: unknown) => app.log.warn({ err }, "presence refresh failed"));
      await online
        .refresh(
          [...open].map((c) => ({
            orgId: c.auth.organizationId,
            conn: c.id,
            userId: c.auth.userId,
            state: c.presenceState,
          })),
        )
        .catch((err: unknown) => app.log.warn({ err }, "online set refresh failed"));
      for (const { orgId, topic } of watched.values()) {
        await presence
          .sweep(orgId, topic)
          .catch((err: unknown) => app.log.warn({ err }, "presence sweep failed"));
      }
    } finally {
      ticking = false;
    }
  };
  const heartbeat = setInterval(() => void tick(), deps.heartbeatMs ?? PRESENCE_HEARTBEAT_MS);
  heartbeat.unref();

  let revocations: Promise<() => Promise<void>> | null = null;
  const watchRevocations = () => {
    revocations ??= deps.realtime.onRevocation((e) => {
      for (const conn of open) {
        if (e.sessionIds?.includes(conn.auth.sessionId) || (e.userId && e.userId === conn.auth.userId)) {
          conn.socket.close(4401, "session revoked");
        }
      }
    });
    // A failed subscription is retried by the next connection.
    revocations.catch(() => {
      revocations = null;
    });
    return revocations;
  };
  /**
   * Live re-authorisation (RT-01, 03-04 D-05): an access change re-decides the matching live subscriptions through
   * the same topic authorizers (the resolver) that decided them. "denied" drops the subscription (leaving its
   * presence) and tells the client with `revoked`; "error" keeps it for the next check. At most
   * REAUTH_CONCURRENCY re-decisions run at once on this instance.
   */
  const retireMount = (conn: Connection, topic: string, sub: Subscription) => {
    if (conn.subs.get(topic) !== sub) return;
    // unsub deletes synchronously, before it awaits broker cleanup. No late result reaches a replacement.
    void conn.unsub(topic).catch(() => {});
    conn.send(
      sub.mountReplay || sub.phase === "replaying"
        ? { op: "err", topic, code: "forbidden" }
        : { op: "revoked", topic, reason: "forbidden" },
    );
  };

  // Protected streams never get the generic resync or presence paths. Validate the complete
  // contiguous batch before emitting even the first frame, with no asynchronous work after authorization.
  const flushMount = (conn: Connection, topic: string, sub: Subscription) => {
    if (sub.phase === "replaying") return;
    if (sub.heldOverflow) return retireMount(conn, topic, sub);
    const frames: DurableFrame[] = [];
    for (const frame of sub.held ?? []) {
      if (
        frame.op !== "ev" ||
        frame.topic !== topic ||
        frame.type !== EventTypes.miniAppChanged ||
        !Number.isSafeInteger(frame.seq) ||
        frame.seq <= 0
      )
        return retireMount(conn, topic, sub);
      const payload = MiniAppChanged.safeParse(frame.data);
      if (!payload.success) return retireMount(conn, topic, sub);
      frames.push({ op: "ev", topic, type: EventTypes.miniAppChanged, seq: frame.seq, data: payload.data });
    }
    frames.sort((a, b) => a.seq - b.seq);
    let next = sub.lastSent;
    for (const f of frames) {
      if (f.seq <= next) continue;
      if (f.seq !== next + 1) return retireMount(conn, topic, sub);
      next = f.seq;
    }
    if (sub.mountReplay && next < sub.mountReplay.lastSeq) return retireMount(conn, topic, sub);
    sub.held = null;
    for (const f of frames)
      if (f.seq > sub.lastSent) {
        sub.lastSent = f.seq;
        conn.send(f);
      }
    if (sub.mountReplay) {
      delete sub.mountReplay;
      conn.send({ op: "subscribed", topic, lastSeq: sub.lastSent });
    }
  };

  const reauthorize = async (conn: Connection, topic: string, job: ReauthJob) => {
    const sub = conn.subs.get(topic);
    if (!sub) return;
    const verdict = await deps.realtime.reauthorizeTopic(conn.auth, topic).catch(() => "error" as const);
    // Replaced (a fresh `sub` was decided on its own) or removed meanwhile: nothing to do.
    if (conn.subs.get(topic) !== sub) return;
    if (topic.startsWith("map:")) {
      if (verdict !== "allowed") return retireMount(conn, topic, sub);
      if (!job.again) flushMount(conn, topic, sub);
      return;
    }
    if (verdict === "error") {
      app.log.warn({ topic, userId: conn.auth.userId }, "subscription re-decision failed; kept");
      // Kept (D-05), but what waited for this answer is never sent undecided: dropped, and the client re-reads.
      if (!job.again) release(conn, topic, sub, false);
    } else if (verdict === "allowed") {
      // Another invalidation arrived while this ran: the subscription stays held until the next run answers.
      if (!job.again) {
        // Only a held, retained reader needs to invalidate old controls. Send directly
        // on this connection's own private topic before any buffered session frame.
        // The periodic authorization check alone does not refresh the UI.
        const personal = `user:${conn.auth.userId}`;
        if (sub.held && topic.startsWith("ws:") && conn.subs.has(personal)) {
          const data = WorkSessionAccessChanged.parse({ sessionId: topic.slice(3) });
          conn.send({ op: "eph", topic: personal, type: EventTypes.workSessionAccessChanged, data });
        }
        release(conn, topic, sub, true);
        if (sub.work) updateWork(conn, topic, sub, sub.work.state);
      }
    } else {
      await conn.unsub(topic);
      // The cause is a fixed code (07.9, D-13), never a name; absent when the authorizer gave none.
      conn.send({
        op: "revoked",
        topic,
        reason: "forbidden",
        ...(verdict.cause ? { cause: verdict.cause } : {}),
      });
      app.log.info({ topic, userId: conn.auth.userId, cause: verdict.cause }, "live subscription revoked");
    }
  };
  /**
   * Ends a hold (07.9 fan-out). Allowed: the held frames go out in order (durable ones by seq), or a `resync` when more
   * than HOLD_LIMIT waited. Not decided (an authorizer error): they are dropped and the client re-reads (`resync`)
   * through the routes, which decide again.
   */
  const release = (conn: Connection, topic: string, sub: Subscription, allowed: boolean) => {
    const held = sub.held;
    if (!held) return;
    const overflow = sub.heldOverflow;
    sub.held = null;
    sub.heldOverflow = false;
    if (!allowed || overflow) {
      if (overflow || held.some((f) => f.op === "ev")) conn.send({ op: "resync", topic });
      return;
    }
    const durable = held.filter((f): f is DurableFrame => f.op === "ev").sort((a, b) => a.seq - b.seq);
    for (const f of held) if (f.op !== "ev") sub.deliver(f);
    for (const f of durable) sub.deliver(f);
  };
  /** Starts (or keeps) holding a live subscription whose re-decision is pending (07.9 fan-out). */
  const hold = (sub: Subscription) => {
    sub.held ??= [];
  };
  const holdFrame = (sub: Subscription, frame: ServerFrame) => {
    const held = sub.held as ServerFrame[];
    if (held.length < HOLD_LIMIT) held.push(frame);
    else sub.heldOverflow = true;
  };

  // Coalesced per (connection, topic): a waiting job is never queued twice; a running one is marked to run once
  // more when it finishes (its answer may predate the latest change). Bursts cost at most two decisions.
  interface ReauthJob {
    conn: Connection;
    topic: string;
    running: boolean;
    again: boolean;
  }
  const reauthJobs = new Map<string, ReauthJob>();
  const reauthQueue: ReauthJob[] = [];
  let reauthRunning = 0;
  const jobKey = (conn: Connection, topic: string) => `${conn.id}|${topic}`;
  const pumpReauth = () => {
    while (reauthRunning < REAUTH_CONCURRENCY && reauthQueue.length) {
      const job = reauthQueue.shift() as ReauthJob;
      job.running = true;
      reauthRunning++;
      reauthorize(job.conn, job.topic, job)
        .catch((err: unknown) => app.log.warn({ err, topic: job.topic }, "subscription re-decision failed"))
        .finally(() => {
          reauthRunning--;
          job.running = false;
          if (job.again && job.conn.subs.has(job.topic)) {
            job.again = false;
            reauthQueue.push(job);
          } else {
            reauthJobs.delete(jobKey(job.conn, job.topic));
          }
          pumpReauth();
        });
    }
  };
  const scheduleReauth = (conn: Connection, topic: string) => {
    const key = jobKey(conn, topic);
    const existing = reauthJobs.get(key);
    if (existing) {
      if (existing.running) existing.again = true;
      return;
    }
    const job: ReauthJob = { conn, topic, running: false, again: false };
    reauthJobs.set(key, job);
    reauthQueue.push(job);
    pumpReauth();
  };

  let invalidations: Promise<() => Promise<void>> | null = null;
  const watchInvalidations = () => {
    invalidations ??= deps.realtime.onSubscriptionInvalidation((e) => {
      for (const conn of open) {
        if (conn.auth.organizationId !== e.organizationId) continue;
        if (e.userIds && !e.userIds.includes(conn.auth.userId)) continue;
        conn.authzEpoch++;
        for (const [topic, sub] of conn.subs) {
          if (e.topics && !e.topics.includes(topic)) continue;
          // Privacy first (07.9 fan-out): nothing more reaches this subscription until it is decided again.
          hold(sub);
          scheduleReauth(conn, topic);
        }
      }
    });
    invalidations.catch(() => {
      invalidations = null;
    });
    return invalidations;
  };

  // Redis forgets what it published while our subscriber was away, and no socket can tell. 1012 (service restart)
  // makes each client reconnect and replay from its own cursor.
  const stopGaps = deps.realtime.onGap(() => {
    if (open.size) app.log.warn({ sockets: open.size }, "redis subscriber reconnected; sockets resume");
    for (const conn of open) conn.socket.close(1012, "resume");
  });

  app.addHook("onClose", async () => {
    clearInterval(heartbeat);
    stopGaps();
    // Leave every joined entry so watchers on other instances see this one's people go at once.
    const leaving: Promise<void>[] = [];
    for (const conn of open) {
      leaving.push(online.remove(conn.auth.organizationId, conn.id, conn.auth.userId));
      for (const [topic, sub] of conn.subs) {
        if (sub.presenceJoined) {
          sub.presenceJoined = false;
          if (sub.work?.typingTimer) clearTimeout(sub.work.typingTimer);
          leaving.push(presence.leave(conn.auth.organizationId, topic, memberOf(conn)));
        }
      }
    }
    await Promise.allSettled(leaving);
    const stop = await revocations?.catch(() => null);
    await stop?.();
    const stopInvalidations = await invalidations?.catch(() => null);
    await stopInvalidations?.();
  });

  app.get(
    "/ws",
    {
      websocket: true,
      // A user socket: the JWT authenticates it here, and every topic subscription is decided by the
      // resolver's topic authorizers (02-06).
      config: { authz: "user" },
      schema: { hide: true },
      onRequest: async (req, reply) => {
        // AUTH-06: Origin allowlist, then the access JWT from the Sec-WebSocket-Protocol entry, BEFORE the upgrade.
        const verdict = await authenticateUpgrade(req, deps);
        if ("refused" in verdict) {
          return reply.code(verdict.refused.status).send({ error: verdict.refused.error });
        }
        // Subscribed before the upgrade completes, so no revocation can slip between accept and register.
        await Promise.all([watchRevocations(), watchInvalidations()]);
        req.auth = verdict.auth;
      },
    },
    (socket: WebSocket, req: FastifyRequest) => {
      const auth = req.auth as AuthContext;
      const installed = req.headers.origin === INSTALLED_WORKSPACE_ORIGIN;
      const subs = new Map<string, Subscription>();
      // Per topic, bumped by every `sub` and `unsub` frame: a decision that finishes after a newer frame for the
      // same topic is dropped, so the latest frame always wins (the sidebar watcher and the channel view can
      // send two subs at once; an unsub can arrive while a sub is still being decided).
      const subGen = new Map<string, number>();
      const bumpGen = (topic: string) => {
        const g = (subGen.get(topic) ?? 0) + 1;
        subGen.set(topic, g);
        return g;
      };
      const send = (frame: ServerFrame) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
      };

      const unsub = async (topic: string) => {
        const s = subs.get(topic);
        subs.delete(topic);
        if (s?.presenceJoined) {
          s.presenceJoined = false;
          if (s.work?.typingTimer) clearTimeout(s.work.typingTimer);
          // The join was queued first on the same Redis connection, so this leave always lands after it.
          presence
            .leave(auth.organizationId, topic, memberOf(conn))
            .catch((err: unknown) => req.log.warn({ err, topic }, "presence leave failed"));
        }
        await s?.stop();
      };

      // The socket outlives its 10-minute JWT by design: it stays tied to the session, which must still
      // exist (not signed out or expired) and belong to an active member.
      const conn: Connection = {
        id: randomUUID(),
        auth,
        socket,
        subs,
        presenceState: "online",
        presenceChanges: [],
        presenceGeneration: 0,
        alive: true,
        authzEpoch: 0,
        send,
        unsub,
      };
      open.add(conn);
      // @here (CHAT-08): an open socket is online until it says away or closes.
      online
        .set(auth.organizationId, conn.id, auth.userId, conn.presenceState)
        .catch((err: unknown) => req.log.warn({ err }, "online set add failed"));
      socket.on("pong", () => {
        conn.alive = true;
      });

      const recheck = setInterval(async () => {
        const still = await Promise.all([
          deps.identity.isSessionActive(auth.sessionId, installed ? auth : undefined),
          deps.identity.isMemberActive(auth.organizationId, auth.userId),
        ]).then(
          ([session, member]) => session && member,
          () => true, // a transient lookup failure is not a revocation; the next recheck decides
        );
        if (!still) {
          socket.close(4401, "session expired");
          return;
        }
        // Backstop for lost invalidations (Redis pub/sub is at-most-once, T-03-06-03): every live subscription is
        // re-decided through the same queue, so a missed access change closes within one interval.
        for (const topic of subs.keys()) scheduleReauth(conn, topic);
      }, recheckMs);

      const admitPresence = () => {
        const now = Date.now();
        const recent = conn.presenceChanges;
        while (recent.length && (recent[0] as number) <= now - rateLimit.windowMs) recent.shift();
        if (recent.length >= rateLimit.max) {
          send({ op: "err", code: "rate_limited", message: "Too many presence changes" });
          return false;
        }
        recent.push(now);
        return true;
      };

      /**
       * RT-04 away (03-02, T-03-02-01): the frame names no user, topic or connection, so it can only change this
       * socket's own entries. Every joined presence topic is updated; the commands are queued in order on the one
       * Redis connection, so a later change or leave always lands after this one. Joins made afterwards already use
       * `conn.presenceState`.
       */
      const setOwnState = async (to: "online" | "away") => {
        const from = conn.presenceState;
        if (to === from || !admitPresence()) return;
        conn.presenceState = to;
        const updates: Promise<void>[] = [
          online
            .set(auth.organizationId, conn.id, auth.userId, to)
            .catch((err: unknown) => req.log.warn({ err }, "online set state change failed")),
        ];
        for (const [topic, sub] of subs) {
          if (!sub.presenceJoined) continue;
          if (sub.work) {
            updateWork(conn, topic, sub, "passive");
            continue;
          }
          updates.push(
            presence
              .setState(auth.organizationId, topic, conn.id, auth.userId, from, to)
              .catch((err: unknown) => req.log.warn({ err, topic }, "presence state change failed")),
          );
        }
        await Promise.all(updates);
      };

      /** After `subscribed`: join the topic's presence, send the snapshot, then flush buffered deltas. */
      const joinPresence = async (topic: string, sub: Subscription) => {
        sub.presenceJoined = true;
        if (sub.work) return updateWork(conn, topic, sub, "passive");
        try {
          await presence.join(auth.organizationId, topic, memberOf(conn));
          const entries = await presence.snapshot(auth.organizationId, topic);
          if (subs.get(topic) !== sub) return;
          send({ op: "presence", topic, full: true, entries });
        } catch (err) {
          req.log.warn({ err, topic }, "presence join failed");
          if (subs.get(topic) !== sub) return;
        }
        for (const f of sub.presenceBuffer) send(f);
        sub.presenceBuffer = [];
        sub.presenceLive = true;
      };

      const subscribe = async (topic: string, afterSeq: number, wantsPresence: boolean) => {
        const gen = bumpGen(topic);
        await unsub(topic);
        const epoch = conn.authzEpoch;
        const allowed = await deps.realtime.authorizeTopic(auth, topic);
        if (installed && !(await deps.identity.isSessionActive(auth.sessionId, auth))) {
          socket.close(4401, "session expired");
          return;
        }
        if (subGen.get(topic) !== gen) return; // superseded by a newer sub/unsub for this topic
        if (!allowed) {
          send({ op: "err", code: "forbidden", topic, message: "Not allowed to subscribe to this topic" });
          return;
        }
        // Only a subscriber that shows the conversation joins its presence and receives it (background unread
        // watchers do not count as "here").
        const withPresence = wantsPresence && isPresenceTopic(topic);
        // A slow terminal decision must not hold timeline delivery, checkpoint receipts or
        // another reader. Keep only a bounded live tail and check each frame at send time.
        const pending: EphemeralFrame[] = [];
        const flushTerminal = async () => {
          while (pending.length && subs.get(topic) === sub && socket.readyState === socket.OPEN) {
            const frame = pending[0]!;
            const epoch = conn.authzEpoch;
            try {
              if (
                !sub.held &&
                (await deps.identity.isSessionActive(auth.sessionId, auth)) &&
                (await deps.realtime.authorizeEphemeral(auth, frame)) &&
                epoch === conn.authzEpoch &&
                subs.get(topic) === sub &&
                !sub.held
              )
                send(frame);
            } catch {
              // No retries of transient bytes after a failed read decision.
            } finally {
              pending.shift();
            }
          }
        };
        const sub: Subscription = {
          phase: "replaying",
          buffer: [],
          lastSent: afterSeq,
          stop: async () => {},
          presenceJoined: false,
          presenceLive: false,
          presenceBuffer: [],
          ...(withPresence && topic.startsWith("ws:")
            ? { work: { state: "passive", revision: 0, read: 0, pending: false } }
            : {}),
          held: null,
          heldOverflow: false,
          deliver: (frame) => {
            if (frame.op === "eph") {
              if (frame.type === EphemeralTypes.workSessionActivity) return;
              if (frame.type === EventTypes.workSessionAccessChanged && topic === `user:${auth.userId}`) {
                const change = WorkSessionAccessChanged.safeParse(frame.data);
                if (change.success) {
                  const target = `ws:${change.data.sessionId}`;
                  const current = subs.get(target);
                  if (current?.work) updateWork(conn, target, current, current.work.state);
                }
              }
              if (frame.type !== EphemeralTypes.workSessionTerminal) return send(frame);
              if (frame.topic !== topic || sub.phase !== "live" || pending.length >= 16) return;
              const payload = WorkSessionTerminal.safeParse(frame.data);
              if (!payload.success || topic !== `ws:${payload.data.sessionId}`) return;
              pending.push({ op: "eph", type: frame.type, topic, data: payload.data });
              if (pending.length === 1) void flushTerminal();
              return;
            }
            if (frame.op === "presence") {
              if (!withPresence) return;
              if (sub.work) return refreshWork(conn, topic, sub);
              if (sub.presenceLive) send(frame);
              else sub.presenceBuffer.push(frame);
              return;
            }
            if (frame.op !== "ev") return;
            if (sub.phase === "replaying") sub.buffer.push(frame);
            else if (frame.seq > sub.lastSent) {
              sub.lastSent = frame.seq;
              send(frame);
              if (
                sub.work &&
                (frame.type === EventTypes.promptUpdated || frame.type === EventTypes.workSessionUpdated)
              )
                refreshWork(conn, topic, sub);
            }
          },
        };
        subs.set(topic, sub);
        if (topic.startsWith("map:")) {
          // The same bounded queue decides initial replay, held invalidations and every live batch.
          // A change arriving during a decision forces one more check, even if Redis lost the denial.
          hold(sub);
          try {
            sub.stop = await deps.realtime.listen(topic, (frame) => {
              if (subs.get(topic) !== sub) return;
              hold(sub);
              holdFrame(sub, frame);
              if (sub.phase === "live") scheduleReauth(conn, topic);
            });
            if (subs.get(topic) !== sub) return sub.stop();
            const replay = await deps.realtime.replay(auth, topic, afterSeq);
            if (subs.get(topic) !== sub) return;
            if (replay.truncated) return retireMount(conn, topic, sub);
            for (const ev of replay.events) holdFrame(sub, ev);
            sub.mountReplay = { lastSeq: replay.lastSeq };
            sub.phase = "live";
            scheduleReauth(conn, topic);
          } catch {
            retireMount(conn, topic, sub);
          }
          return;
        }
        // An invalidation arrived while this was being decided: hold it now, decide it again once it is live.
        const raced = conn.authzEpoch !== epoch;
        if (raced) hold(sub);
        sub.stop = await deps.realtime.listen(topic, (frame) => {
          if (subs.get(topic) !== sub) return;
          if (sub.held) return holdFrame(sub, frame);
          sub.deliver(frame);
        });
        if (subs.get(topic) !== sub) return sub.stop();

        const replay = await deps.realtime
          .replay({ organizationId: auth.organizationId, userId: auth.userId }, topic, afterSeq)
          .catch(async (error: unknown) => {
            // A revoked or failed cut cannot leave its listener alive, even during a new subscribe.
            if (subs.get(topic) === sub) await unsub(topic);
            throw error;
          });
        if (subs.get(topic) !== sub) return;
        // A held subscription (07.9 fan-out) sends nothing of its history until it is decided again.
        const out = (ev: DurableFrame) => {
          if (sub.held) return holdFrame(sub, ev);
          if (ev.seq > sub.lastSent) {
            sub.lastSent = ev.seq;
            send(ev);
          }
        };
        if (replay.truncated) {
          sub.lastSent = replay.lastSeq;
          send({ op: "resync", topic });
        } else {
          for (const ev of replay.events) out(ev);
        }
        for (const ev of sub.buffer.sort((a, b) => a.seq - b.seq)) out(ev);
        sub.buffer = [];
        sub.phase = "live";
        send({ op: "subscribed", topic, lastSeq: Math.max(sub.lastSent, replay.lastSeq) });
        // Presence only after the resolver allowed the subscription and `subscribed` was sent (T-03-01-01).
        if (withPresence) await joinPresence(topic, sub);
        // An invalidation arrived while this was being decided: decide it again now that it is live (held meanwhile).
        if ((raced || conn.authzEpoch !== epoch) && subs.get(topic) === sub) {
          hold(sub);
          scheduleReauth(conn, topic);
        }
      };

      // Attach synchronously so early frames are never dropped (Pitfall 8).
      socket.on("message", (raw) => {
        conn.alive = true;
        let frame: ClientFrame;
        try {
          const parsed = ClientFrame.safeParse(JSON.parse(String(raw)));
          if (!parsed.success) return send({ op: "err", code: "bad_frame" });
          frame = parsed.data;
        } catch {
          return send({ op: "err", code: "bad_frame" });
        }
        switch (frame.op) {
          case "ping":
            return send({ op: "pong" });
          case "sub":
            subscribe(frame.topic, frame.afterSeq ?? 0, frame.presence === true).catch((err: unknown) => {
              req.log.error({ err, topic: frame.topic }, "ws subscribe failed");
              send({ op: "err", code: "subscribe_failed", topic: frame.topic });
            });
            return;
          case "unsub":
            bumpGen(frame.topic);
            void unsub(frame.topic);
            return;
          case "presence":
            void setOwnState(frame.state);
            return;
          case "eph": {
            if (frame.type === EphemeralTypes.workSessionActivity) {
              const sub = subs.get(frame.topic);
              if (
                !sub?.work ||
                sub.phase !== "live" ||
                !sub.presenceJoined ||
                sub.held ||
                conn.presenceState === "away"
              )
                return send({ op: "err", code: "forbidden", topic: frame.topic });
              if (admitPresence()) {
                const { state } = WorkActivitySignal.parse(frame.data);
                updateWork(conn, frame.topic, sub, state, state === "typing" ? Date.now() + 6000 : undefined);
              }
              return;
            }
            if (!subs.has(frame.topic) || !CLIENT_EPHEMERAL_TYPE.test(frame.type)) {
              return send({ op: "err", code: "forbidden", topic: frame.topic });
            }
            const data = typeof frame.data === "object" && frame.data !== null ? frame.data : {};
            void deps.realtime.publishEphemeral(frame.topic, frame.type, { ...data, userId: auth.userId });
            return;
          }
        }
      });

      socket.on("close", () => {
        open.delete(conn);
        clearInterval(recheck);
        online
          .remove(auth.organizationId, conn.id, auth.userId)
          .catch((err: unknown) => req.log.warn({ err }, "online set remove failed"));
        for (const topic of [...subs.keys()]) void unsub(topic);
      });
    },
  );
}
