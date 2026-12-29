import { randomUUID } from "node:crypto";
import {
  type BrowserEndReason,
  type BrowserFocusFrame,
  BrowserHost,
  INSTALLED_WORKSPACE_ORIGIN,
  type LiveInputFrame,
  type LiveServerFrame,
  type LiveStateFrame,
  WORK_BROWSER_AUDIT,
  WORK_BROWSER_LIMITS,
  type WorkBrowserFrame,
  WorkLiveClientFrame,
} from "@ocw/contracts";
import { auditEvents, orgMembers, type Tx, workBrowsers, workSessions } from "@ocw/db";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { RawData, WebSocket } from "ws";
import { markDecided } from "../../authz";
import type { App, AuthContext, Core } from "../../core";
import {
  coalesceInput,
  connectionLost,
  FrameSlot,
  LEASE_RENEW_MS,
  LIVE_CLOSE,
  RESUME_GRACE_MS,
  VIEW_IDLE_MS,
  VIEW_WARN_MS,
} from "../browser";
import {
  assertCurrentDeviceAuthority,
  currentDeviceRelay,
  type DeviceHub,
  DeviceRelay,
  deviceRelay,
  type VerifiedDeviceSocket,
} from "../device";
import type { PermissionService } from "../organization";
import { authenticateUpgrade, SESSION_RECHECK_MS } from "../realtime";
import { sessionFacts } from "../work-session";
import {
  announceLease,
  askerOf,
  detachWorkLease,
  endWorkLease,
  keepWorkLease,
  markWorkLeaseInput,
  pageTakeableBy,
  parseLeaseAnnouncement,
  resumeWorkLease,
  takeWorkLease,
  tellDeviceEnded,
  WORK_LEASE_CHANNEL,
  type WorkLeaseEnded,
  type WorkLeaseEndReason,
} from "./lease";
import type { LiveRelay } from "./live-relay";

/**
 * The live view of a Work Zone session's browser (07.13-10; D-15, D-20, D-27, D-33, PD-12, PD-13; WZB-05, WZB-08).
 *
 * `GET /api/v1/live/work-browser/<sessionId>` is a dedicated binary WebSocket on the API's own origin, opened exactly like
 * `/ws` and the bots' live view: an allowed Origin and the `ocw.auth.<jwt>` subprotocol, checked before the upgrade
 * (`authenticateUpgrade`). Who watches is the resolver's alone: `work_session.read` on the session resource built by
 * `sessionFacts` (the session's audience, D-15 research correction), decided in the viewer's tenant. Server → client:
 * the bots' JSON `LiveServerFrame`s, unchanged, and binary JPEG frames. Client → server: JSON `WorkLiveClientFrame`s
 * (07.13-18); anything else is dropped unread.
 *
 * Takeover (07.13-18; D-20, D-22, D-33, PD-14, PD-15; `lease.ts`): `viewerCan.control` is the right to take the page
 * (`work_session.prompt` ∧ the asker of the in-flight or last turn). `take` takes the lease on the row (one holder),
 * tells the device `browser.lease { held }` (its agent's browser tools answer `paused`) and the socket `lease
 * { expiresAt }`; from then on only that socket gets frames. Its input frames are batched (≤ 64 events, 20 ms) and
 * forwarded as `browser.input` through `hub.sendBrowserFrame` (directly, or across instances on the device's control
 * channel: Redis transit only, D-33), the first one that may leave something in the page only after `lease_input` is on
 * the row; input from any other socket is dropped. With the socket connected the lease lives an hour after the latest
 * input (`lease` again five minutes before: the warning), the row's expiry written again every 30 s (ADR-0153). It ends
 * on `release { save }` (the hand back; `save` mints the device's upload), the person closing the view, lost access, or
 * the page's end; an end without hand back after input abandons the page. A dropped connection ends it only after the
 * grace: until then the holder comes back with `take { resume }`, on any instance. Lease changes are announced
 * on `WORK_LEASE_CHANNEL` (ids only) so every instance re-reads the row at once; the device's focus hint
 * (`browser.focus`) reaches the holder's socket only, wherever it is.
 *
 * One hub per API instance, one entry per watched session. The device streams only while someone watches (PD-12): the
 * instance with at least one allowed viewer sends `browser.frames { on: true }` through `hub.sendBrowserFrame` at once
 * and again every `WORK_BROWSER_LIMITS.watchPingMs`; the last viewer leaving sends `on: false`. Frames arrive on the
 * Device Link of the instance holding the device (`onFrame`, after the module checked the session runs on that
 * device) and are fanned out through the bots' `FrameSlot` (latest wins: a slow viewer never buffers more than the
 * frame being written plus one waiting).
 *
 * Viewers on another instance (D-33, `live-relay.ts`): every instance with viewers announces its watch with each ping
 * and subscribes to the session's frames channel; the instance holding the link publishes a frame there only while
 * another instance announced within `watchLapseMs`, and never sends `on: false` while one does.
 *
 * The privacy gate (D-20, D-27, PD-13) decides per viewer from the session's `work_browsers` row, polled every second
 * while watched, and is asked again by `FrameSlot` at the moment a frame is written (a frame that waited while the page
 * turned private is dropped). The member sign-in is decided first (HI-03): a lease never shows a member's signed-in page
 * to anyone else.
 * - **takeover:** while `lease_id` is set (or a lease was just taken here, MD-02), frames go only to the socket that
 *   took it with `take` (07.13-18); every other viewer, the holder's other sockets included, gets `private`
 *   (`takeover`). A lease no socket here took (held on another instance) lets nothing through here;
 * - **member sign-in:** while `signin_user_id` is M, only M's sockets get frames; the others get `private`
 *   (`member_session`) with M's display name, never the page's host;
 * - **ended:** a closed row ends every viewer (`ended` with the reason of the page's last close) and closes 1000.
 *
 * Live re-authorization (ADR-0009): the gateway's invalidation bus (a device grant, a team project, a unit or a rule
 * changed), session revocations and the per-socket session recheck re-decide `work_session.read`; a viewer that lost it
 * gets `no_permission` and 4403, and no frame after. Every viewer gets its current state again every 10 s (heartbeat).
 *
 * Nothing of a frame or an input is persisted, logged or put in a span: log lines carry ids, counts and error names.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WorkLiveDeps {
  core: Core;
  perms: PermissionService;
  hub: DeviceHub;
  allowedOrigins: Set<string>;
  /** Frames to and from the other API instances (D-33); closed with the hub. */
  relay: LiveRelay;
  /** ADR-0153: how long a holder whose connection dropped may come back (default `RESUME_GRACE_MS`). */
  graceMs?: number;
  /** ADR-0153: this API is shutting down, so the sockets it closes are dropped connections. */
  stopping?(): boolean;
  /** The session's row poll while watched (default 1 s). */
  pollMs?: number;
  /** Session and membership recheck of an open socket (default `SESSION_RECHECK_MS`). */
  sessionRecheckMs?: number;
  /** `browser.frames { on: true }` again this often while watched (default `watchPingMs`). */
  pingMs?: number;
  /** Every viewer gets its current state again this often (default 10 s; `heartbeat()` is also callable). */
  heartbeatMs?: number;
}

export interface WorkLiveStats {
  sessions: Array<{
    sessionId: string;
    viewers: Array<{ viewerId: string; userId: string; frames: boolean; sent: number; dropped: number }>;
  }>;
}

export interface WorkLiveHub {
  /** A frame of `sessionId` from the device link of this instance (the module checked it runs on that device). */
  onFrame(device: VerifiedDeviceSocket, frame: WorkBrowserFrame): Promise<void>;
  /**
   * 07.13-18 (D-20): the device's focus hint for lease `leaseId` (the module checked the session runs on that device):
   * sent to the holder's socket only (here, or on the instance holding it); a stale lease's reaches nobody.
   */
  onFocus(device: VerifiedDeviceSocket, frame: BrowserFocusFrame): Promise<void>;
  /**
   * MD-02 (D-27): a member's sign-in was just recorded on the session's page (the load committed): every viewer here
   * but that member goes private at once, before the device receives the state; the row is then read again.
   */
  onSignInLoaded(organizationId: string, sessionId: string, userId: string): void;
  /** Ends idle leases (an hour without input), warns their holder five minutes before, renews the others. */
  sweep(nowMs?: number): Promise<void>;
  /** Sends every open viewer its current state frame again and a ping (each side's liveness signal). */
  heartbeat(): void;
  stats(): WorkLiveStats;
  close(): Promise<void>;
}

interface Decision {
  watch: boolean;
  /** `work_session.prompt`: a holder without it loses the lease (access loss). */
  prompt: boolean;
  /** May take the page (`viewerCan.control`): `prompt` ∧ the asker of the in-flight or last turn (D-20). */
  control: boolean;
}

/** Why a Work Zone page ended, as a viewer is told (`closed_by_bot`, `kill_switch` and `module_off` are the bots'). */
type WorkEndReason = Extract<BrowserEndReason, "idle" | "crashed" | "access_lost" | "takeover_abandoned">;
const END_REASONS: readonly string[] = ["idle", "crashed", "access_lost", "takeover_abandoned"];

/** The session's page row as the gate reads it: states and ids only. */
interface PageRow {
  state: "open" | "closed";
  origin: string | null;
  leaseId: string | null;
  controllerUserId: string | null;
  signinUserId: string | null;
}

/** The session and its page as the hub reads them (system, the session's tenant): ids, origin and states only. */
interface View {
  deviceId: string;
  page: PageRow | null;
  /** The signed-in member's display name (`member_session`). */
  memberName: string | null;
  /** The lease holder's display name (`takeover`). */
  controllerName: string | null;
  /** The reason of the page's last close, when the row is closed. */
  endReason: WorkEndReason | null;
}

type FrameSource = VerifiedDeviceSocket | DeviceRelay;
interface PendingFrame {
  jpeg: Uint8Array;
  source: FrameSource;
}
interface Viewer {
  id: string;
  auth: AuthContext;
  socket: WebSocket;
  entry: Entry;
  decision: Decision | null;
  slot: FrameSlot<PendingFrame>;
  /** May receive binary frames now (the gate's last pushed answer). */
  frames: boolean;
  last: { viewerCan?: string; state?: string };
  closed: boolean;
  deciding: boolean;
  again: boolean;
  recheck: NodeJS.Timeout | null;
  /** Pings sent since the last answer, and when the last one went out. */
  missedPings: number;
  pingedAt: number;
}

interface Entry {
  orgId: string;
  sessionId: string;
  viewers: Set<Viewer>;
  /** Null until read, or when the session is not in the organization. */
  view: View | null;
  poll: NodeJS.Timeout;
  refreshing: boolean;
  refreshAgain: boolean;
  /** Session reads started so far (`refresh`): a read numbered at most a local lease's `readsBefore` predates it. */
  reads: number;
  /** The ping timer while the device is asked for frames. */
  ping: NodeJS.Timeout | null;
  /** The device the last `on: true` went to (the `on: false` goes there too). */
  pinged: string | null;
  /** The socket here holding the page's lease (07.13-18). */
  lease: LocalLease | null;
  /** A frame of the session reached this entry (directly or through the relay): the fast pings stop. */
  framesSeen: boolean;
  fastPings: number;
  /** Ends this instance's follow of the session's watch channel. */
  release: () => void;
  /** This instance's subscription to the frames other instances publish for the session. */
  remote: Promise<(() => Promise<void>) | null>;
}

/** This instance's view of a lease one of its sockets holds (07.13-18). */
interface LocalLease {
  leaseId: string;
  viewer: Viewer;
  /** The holder's client asked for the key (the lease id): a dropped connection leaves the lease waiting for them. */
  resumable: boolean;
  /** The holder's connection dropped: ends the lease when nobody came back. */
  grace: NodeJS.Timeout | null;
  /** The session's device (input, lease and hand back frames go there); null when unknown. */
  deviceId: string | null;
  /** The row showed this lease (take wrote it, or a read found it): a row without it now means it ended elsewhere. */
  seen: boolean;
  /** When control ends without input (this instance's clock). */
  expiresAtMs: number;
  /** The row's expiry was last written then. */
  renewedAtMs: number;
  lastKeepMs: number;
  warned: boolean;
  /** The end is being written: no input, keep or second end is taken; frames stay the holder's until it committed. */
  ending: boolean;
  /** The row records input in this lease (`markWorkLeaseInput`, before the first such input is sent). */
  inputMarked: boolean;
  /**
   * The entry's `reads` when this lease was set here: a read started by then may predate the take's commit, so its
   * row (without this lease) is older than this instance's copy and never ends the lease (it is read again instead).
   */
  readsBefore: number;
  inputs: LiveInputFrame[];
  flush: NodeJS.Timeout | null;
  flushing: boolean;
}

/** The holder's screen learns their new idle deadline at most this often while they send input. */
const KEEP_EVERY_MS = 30_000;
/** Pings (one per heartbeat) a socket may leave unanswered before it counts as dropped. */
const MISSED_PINGS_MAX = 3;
/** The row outlives the grace by this much, so this instance ends the lease and the shared sweep is only the backstop. */
const GRACE_MARGIN_MS = 5_000;
/** Input events queued per page at most (a stalled link drops the newest instead of growing). */
const INPUT_QUEUE_MAX = 256;
/** At most this many input events per `browser.input` frame, gathered for at most `INPUT_BATCH_MS`. */
const INPUT_BATCH_MAX = 64;
const INPUT_BATCH_MS = 20;

/** Redis channel of the device's focus hint for a lease held on another instance: ids and the flag only. */
const WORK_FOCUS_CHANNEL = "ocw:wb:focus";

/**
 * Input that may leave something in the page (ADR-0029: typed, clicked, pasted, tapped). Pointer moves and wheel scrolls
 * enter nothing: a person who only looked hands nothing over when their control ends.
 */
const entersSomething = (e: LiveInputFrame) =>
  !(e.type === "wheel" || (e.type === "mouse" && e.event === "move"));

/** Pings before the first frame, one a second (see `ping`). */
const FAST_PINGS = 10;
const FAST_PING_MS = 1_000;

const name = (err: unknown) => (err as Error | undefined)?.name ?? "Error";

/** A `WORK_FOCUS_CHANNEL` message (`{"o","s","l","f","r"}`: ids, the flag and link correlation), or null. */
function parseFocus(raw: string) {
  if (raw.length > 768) return null;
  try {
    const v = JSON.parse(raw) as { o?: unknown; s?: unknown; l?: unknown; f?: unknown; r?: unknown };
    const ref = DeviceRelay.safeParse(v.r);
    return typeof v.o === "string" &&
      v.o.length <= 128 &&
      typeof v.s === "string" &&
      UUID.test(v.s) &&
      typeof v.l === "string" &&
      UUID.test(v.l) &&
      typeof v.f === "boolean" &&
      ref.success
      ? { o: v.o, s: v.s, l: v.l, f: v.f, r: ref.data }
      : null;
  } catch {
    return null;
  }
}

/** The page's host as a viewer in the audience may learn it (`host:port` of the origin), or null. */
function hostOf(origin: string | null): { host: string | null; secure: boolean | null } {
  if (!origin) return { host: null, secure: null };
  try {
    const url = new URL(origin);
    const host = BrowserHost.safeParse(url.host.toLowerCase());
    return { host: host.success ? host.data : null, secure: url.protocol === "https:" };
  } catch {
    return { host: null, secure: null };
  }
}

/** Registers `GET /live/work-browser/<sessionId>` (mounted under `/api/v1`) and returns this instance's hub. */
export function registerWorkLiveView(app: App, deps: WorkLiveDeps): WorkLiveHub {
  const { core, perms, hub, relay } = deps;
  const log = core.log;
  const pollMs = deps.pollMs ?? 1_000;
  const recheckMs = deps.sessionRecheckMs ?? SESSION_RECHECK_MS;
  const pingMs = deps.pingMs ?? WORK_BROWSER_LIMITS.watchPingMs;
  const graceMs = deps.graceMs ?? RESUME_GRACE_MS;
  const entries = new Map<string, Entry>();
  let stopped = false;
  const keyOf = (orgId: string, sessionId: string) => `${orgId}:${sessionId.toLowerCase()}`;

  // ---------------------------------------------------------------- reading the session (system, its tenant)

  async function readView(e: Entry): Promise<View | null> {
    return core.db.withTenant({ organizationId: e.orgId, userId: null }, async (tx) => {
      const [session] = await tx
        .select({ deviceId: workSessions.deviceId })
        .from(workSessions)
        .where(eq(workSessions.id, e.sessionId))
        .limit(1);
      if (!session) return null;
      const [row] = await tx
        .select({
          state: workBrowsers.state,
          origin: workBrowsers.origin,
          leaseId: workBrowsers.leaseId,
          controllerUserId: workBrowsers.controllerUserId,
          signinUserId: workBrowsers.signinUserId,
        })
        .from(workBrowsers)
        .where(eq(workBrowsers.workSessionId, e.sessionId))
        .limit(1);
      const page = row ?? null;
      // MD-02: a lease taken here is private before the row shows it (and while its end is written): the row names its
      // holder first, the local lease when the row has no controller.
      const holderId = page?.controllerUserId ?? e.lease?.viewer.auth.userId ?? null;
      const people = [page?.signinUserId, holderId].filter((x): x is string => !!x);
      const names = people.length
        ? await tx
            .select({ userId: orgMembers.userId, name: orgMembers.displayName })
            .from(orgMembers)
            .where(inArray(orgMembers.userId, people))
        : [];
      const nameOf = (id: string | null | undefined) =>
        id ? (names.find((n) => n.userId === id)?.name ?? null) : null;
      return {
        deviceId: session.deviceId,
        page,
        memberName: nameOf(page?.signinUserId),
        controllerName: nameOf(holderId),
        endReason: page?.state === "closed" ? await lastEndReason(tx, e.sessionId) : null,
      };
    });
  }

  /** The `endReason` of the page's last `work_browser.closed` audit (a plain close is `idle`: the device's idle close). */
  async function lastEndReason(tx: Tx, sessionId: string): Promise<WorkEndReason> {
    const [last] = await tx
      .select({ metadata: auditEvents.metadata })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.resourceType, "work_session"),
          eq(auditEvents.resourceId, sessionId),
          eq(auditEvents.action, WORK_BROWSER_AUDIT.closed),
        ),
      )
      .orderBy(desc(auditEvents.occurredAt))
      .limit(1);
    const reason = last?.metadata.endReason;
    return typeof reason === "string" && END_REASONS.includes(reason) ? (reason as WorkEndReason) : "idle";
  }

  /** Re-reads the session and pushes the new state to every viewer (coalesced: at most one read per session). */
  function refresh(e: Entry): void {
    if (e.refreshing) {
      e.refreshAgain = true;
      return;
    }
    e.refreshing = true;
    void (async () => {
      try {
        const n = ++e.reads;
        const view = await readView(e);
        const l = e.lease;
        if (l && n <= l.readsBefore) {
          // Started before the lease was taken here: older than the take's own copy of the row. Read again.
          e.refreshAgain = true;
          return;
        }
        e.view = view;
        reconcileLease(e);
        for (const v of e.viewers) pushState(v);
      } catch (err) {
        log.warn({ sessionId: e.sessionId, error: name(err) }, "work live view refresh failed");
      } finally {
        e.refreshing = false;
        if (e.refreshAgain) {
          e.refreshAgain = false;
          refresh(e);
        } else {
          dropIfUnused(e);
        }
      }
    })();
  }

  // ---------------------------------------------------------------- deciding one viewer (the resolver)

  async function decide(v: Viewer): Promise<Decision> {
    const { auth } = v;
    return core.db.withTenant({ organizationId: auth.organizationId, userId: auth.userId }, async (tx) => {
      // RLS and the audience backstop: a session of another organization (or outside the person's relations) is not
      // found here, which is a refusal.
      const [row] = await tx
        .select({ id: workSessions.id, createdBy: workSessions.createdBy, deviceId: workSessions.deviceId })
        .from(workSessions)
        .where(eq(workSessions.id, v.entry.sessionId))
        .limit(1);
      const none = { watch: false, prompt: false, control: false };
      if (!row) return none;
      const user = { kind: "user" as const, userId: auth.userId };
      const facts = await sessionFacts(tx, auth.userId, row);
      const read = await perms.decide(tx, user, "work_session.read", facts);
      if (!read.allowed) return none;
      const prompt = (await perms.decide(tx, user, "work_session.prompt", facts)).allowed;
      // D-20: only the person whose turn it is (in flight, else the last one) takes control; HI-03: never a page that
      // holds another member's sign-in.
      const control =
        prompt &&
        (await askerOf(tx, v.entry.sessionId)) === auth.userId &&
        (await pageTakeableBy(tx, v.entry.sessionId, auth.userId));
      return { watch: true, prompt, control };
    });
  }

  /** Decides the viewer again (coalesced) and pushes what changed. */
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
        // Access loss (D-20): a holder who may no longer read or prompt the session loses the lease.
        const l = v.entry.lease;
        if (l?.viewer === v && !l.ending && (!d.watch || !d.prompt)) await endLease(v.entry, "access_lost");
        pushState(v);
      } catch (err) {
        // A failed decision is not a grant: the viewer keeps its last answer until the next one.
        log.warn({ sessionId: v.entry.sessionId, error: name(err) }, "work live view decision failed");
      } finally {
        v.deciding = false;
        if (v.again && !v.closed) {
          v.again = false;
          redecide(v);
        }
      }
    })();
  }

  // ---------------------------------------------------------------- what each viewer sees (the privacy gate)

  /** What the viewer sees now, and whether binary frames may pass to it. */
  function stateOf(v: Viewer): { frame: LiveStateFrame; frames: boolean; close: number | null } {
    const d = v.decision;
    const view = v.entry.view;
    const base = {
      type: "state" as const,
      pausedFor: null,
      activity: null,
      host: null,
      secure: null,
      controller: null,
    };
    if (!d?.watch || !view) {
      return { frame: { ...base, state: "no_permission" }, frames: false, close: LIVE_CLOSE.noPermission };
    }
    const page = view.page;
    // No page yet: nothing private can be loaded in it (a sign-in and a lease live on the page's row).
    if (!page) return { frame: { ...base, state: "connecting" }, frames: true, close: null };
    if (page.state === "closed") {
      return {
        frame: { ...base, state: "ended", endReason: view.endReason ?? "idle" },
        frames: false,
        close: LIVE_CLOSE.ended,
      };
    }
    if (page.signinUserId && page.signinUserId !== v.auth.userId) {
      // D-27: a member's signed-in page is theirs alone; the others learn who, not where. HI-03: decided before the
      // lease, so a lease holder who is not that member never gets the frames of their signed-in page either.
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
    // MD-02: a lease taken here is private from the moment it is taken, before the row's next read shows it.
    const local = v.entry.lease;
    const leaseId = page.leaseId ?? local?.leaseId ?? null;
    if (leaseId) {
      if (local && local.leaseId === leaseId && local.viewer === v) {
        return {
          frame: { ...base, ...hostOf(page.origin), state: "controlling", controller: "self" },
          frames: true,
          close: null,
        };
      }
      // D-20: during a takeover only the controlling socket receives frames.
      return {
        frame: {
          ...base,
          state: "private",
          privateReason: "takeover",
          controller:
            (page.controllerUserId ?? local?.viewer.auth.userId) === v.auth.userId ? "other_device" : "other",
          ...(waitsFor(v) ? { resumable: true as const } : {}),
          ...(view.controllerName ? { memberName: view.controllerName.slice(0, 200) } : {}),
        },
        frames: false,
        close: null,
      };
    }
    return { frame: { ...base, ...hostOf(page.origin), state: "live" }, frames: true, close: null };
  }

  /** ADR-0153: the lease whose holder's connection dropped, when `v` is that same person. */
  function waitsFor(v: Viewer): LocalLease | null {
    const l = v.entry.lease;
    return l?.grace && !l.ending && l.viewer.auth.userId === v.auth.userId ? l : null;
  }

  function sendJson(v: Viewer, frame: LiveServerFrame): void {
    if (v.socket.readyState === v.socket.OPEN) v.socket.send(JSON.stringify(frame));
  }

  /** Sends the viewer's rights and state when they changed, applies the gate, then the device ping. */
  function pushState(v: Viewer): void {
    // Nothing before the first decision and the session's first read: the first frames are `viewerCan`, then `state`.
    if (v.closed || !v.decision) return;
    const d = v.decision;
    const can: LiveServerFrame = { type: "viewerCan", watch: d.watch, control: d.watch && d.control };
    const canKey = JSON.stringify(can);
    if (v.last.viewerCan !== canKey) {
      v.last.viewerCan = canKey;
      sendJson(v, can);
    }
    const s = stateOf(v);
    v.frames = s.frames;
    if (!s.frames) v.slot.clear();
    const key = JSON.stringify(s.frame);
    if (v.last.state !== key) {
      v.last.state = key;
      sendJson(v, s.frame);
    }
    if (s.close !== null) {
      v.closed = true;
      v.socket.close(s.close, s.frame.state);
    }
    syncPing(v.entry);
  }

  /** The gate per frame, at the moment it is written (FrameSlot asks again): the viewer's answer for the page now. */
  function mayReceive(v: Viewer): boolean {
    return !v.closed && v.frames && stateOf(v).frames;
  }

  // ---------------------------------------------------------------- frames on / off (PD-12)

  /** The device is asked for frames while at least one viewer here may watch the session. */
  function wantsFrames(e: Entry): string | null {
    const deviceId = e.view?.deviceId ?? null;
    if (!deviceId || e.view?.page?.state === "closed") return null;
    return [...e.viewers].some((v) => !v.closed && v.decision?.watch) ? deviceId : null;
  }

  function sendFrames(e: Entry, deviceId: string, on: boolean): void {
    void hub
      .sendBrowserFrame(deviceId, { type: "browser.frames", sessionId: e.sessionId, on })
      .catch((err: unknown) =>
        log.warn({ sessionId: e.sessionId, error: name(err) }, "work live view frames request failed"),
      );
  }

  /**
   * One ping: the device is asked for frames (wherever its link is) and the other instances learn this one watches.
   * Until the first frame arrived the ping repeats every second (at most `FAST_PINGS` times): the instance holding the
   * link follows the watch channel only once the session's frames reach it, so it misses the very first announcement.
   */
  function ping(e: Entry, deviceId: string): void {
    sendFrames(e, deviceId, true);
    void relay
      .announceWatch(e.sessionId)
      .catch((err: unknown) =>
        log.warn({ sessionId: e.sessionId, error: name(err) }, "work live view watch announce failed"),
      );
    const fast = !e.framesSeen && e.fastPings < FAST_PINGS;
    if (fast) e.fastPings++;
    e.ping = setTimeout(() => ping(e, deviceId), fast ? FAST_PING_MS : pingMs);
    e.ping.unref();
  }

  function syncPing(e: Entry): void {
    const deviceId = wantsFrames(e);
    if (deviceId && !e.ping) {
      e.pinged = deviceId;
      ping(e, deviceId);
    } else if (!deviceId && e.ping) {
      stopPing(e);
    }
  }

  /** The device stops streaming, unless another instance still watches (its pings keep it on). */
  function stopPing(e: Entry): void {
    if (e.ping) clearTimeout(e.ping);
    e.ping = null;
    if (e.pinged && !relay.remoteWatching(e.sessionId)) sendFrames(e, e.pinged, false);
    e.pinged = null;
    e.fastPings = 0;
  }

  /** An old callback may have waited for the session lookup, Redis, or a
   * slow socket. Lock the original device before the current session and page.
   * The callback initiates the write here, but never returns an I/O promise. */
  async function guardedFrame(
    organizationId: string,
    sessionId: string,
    source: FrameSource,
    send: (page: PageRow | null) => void,
  ) {
    const deviceId = "d" in source ? source.d : source.deviceId;
    const scope = sessionId.toLowerCase();
    await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
      if ("d" in source) {
        if (!(await currentDeviceRelay(tx, perms, scope, source))) return;
      } else {
        await assertCurrentDeviceAuthority(tx, source);
      }
      const [session] = await tx
        .select({ deviceId: workSessions.deviceId, folder: workSessions.folderPreparationId })
        .from(workSessions)
        .where(eq(workSessions.id, sessionId))
        .for("share");
      if (!session || session.deviceId !== deviceId || session.folder) return;
      const [page] = await tx
        .select({
          state: workBrowsers.state,
          origin: workBrowsers.origin,
          leaseId: workBrowsers.leaseId,
          controllerUserId: workBrowsers.controllerUserId,
          signinUserId: workBrowsers.signinUserId,
        })
        .from(workBrowsers)
        .where(eq(workBrowsers.workSessionId, sessionId))
        .for("share");
      if (page?.state === "closed") return;
      if ("d" in source) {
        if (source.e <= Date.now()) return;
      } else {
        await assertCurrentDeviceAuthority(tx, source);
      }
      if (!stopped) send(page ?? null);
    });
  }

  function currentViewer(v: Viewer, page: PageRow | null) {
    if (
      entries.get(keyOf(v.entry.orgId, v.entry.sessionId)) !== v.entry ||
      !mayReceive(v) ||
      v.socket.readyState !== v.socket.OPEN
    )
      return false;
    if (page?.signinUserId && page.signinUserId !== v.auth.userId) return false;
    const lease = v.entry.lease;
    if (page?.leaseId) {
      return (
        lease?.viewer === v &&
        !lease.ending &&
        lease.leaseId === page.leaseId &&
        lease.expiresAtMs > Date.now() &&
        page.controllerUserId === v.auth.userId
      );
    }
    return !lease && !page?.controllerUserId;
  }

  function sendToViewer(v: Viewer, packet: PendingFrame, done: (sent?: boolean) => void) {
    let started = false;
    void guardedFrame(v.entry.orgId, v.entry.sessionId, packet.source, (page) => {
      if (!currentViewer(v, page)) return;
      v.entry.framesSeen = true;
      v.socket.send(packet.jpeg, { binary: true }, (err) => done(!err));
      started = true;
    })
      .catch(() => {})
      .finally(() => {
        if (!started) done(false);
      });
  }

  function deliver(e: Entry, jpeg: Uint8Array, source: FrameSource): void {
    if (entries.get(keyOf(e.orgId, e.sessionId)) !== e) return;
    for (const v of e.viewers) if (mayReceive(v)) v.slot.offer({ jpeg, source });
  }

  // Keep the same latest-frame bound for a publisher waiting on the database
  // or Redis. A delayed read cannot grow a queue of unbounded image buffers.
  const publishing = new Map<string, { next?: { device: VerifiedDeviceSocket; frame: WorkBrowserFrame } }>();
  async function publishLatest(device: VerifiedDeviceSocket, frame: WorkBrowserFrame) {
    const key = keyOf(device.organizationId, frame.sessionId);
    const packet = { device, frame };
    const existing = publishing.get(key);
    if (existing) {
      existing.next = packet;
      return;
    }
    const queue: { next?: typeof packet } = { next: packet };
    publishing.set(key, queue);
    try {
      while (!stopped && queue.next) {
        const { device: current, frame: latest } = queue.next;
        queue.next = undefined;
        let published: Promise<boolean> | undefined;
        await guardedFrame(current.organizationId, latest.sessionId, current, () => {
          const source = deviceRelay(current, latest.sessionId.toLowerCase());
          if (!source) return;
          relay.touch(latest.sessionId);
          published = relay.publishFrame(latest.sessionId, { ...latest, source }).catch(() => false);
        }).catch(() => {});
        await published;
      }
    } finally {
      publishing.delete(key);
    }
  }

  // ---------------------------------------------------------------- the lease (07.13-18: take, keep, input, end)

  function newLease(
    viewer: Viewer,
    leaseId: string,
    deviceId: string | null,
    o: { resumable: boolean; input: boolean },
  ): LocalLease {
    const now = Date.now();
    return {
      leaseId: leaseId.toLowerCase(),
      viewer,
      resumable: o.resumable,
      grace: null,
      deviceId,
      seen: true,
      expiresAtMs: now + VIEW_IDLE_MS,
      renewedAtMs: now,
      lastKeepMs: now,
      warned: false,
      ending: false,
      inputMarked: o.input,
      readsBefore: viewer.entry.reads,
      inputs: [],
      flush: null,
      flushing: false,
    };
  }

  /** Forgets this instance's lease (no write: it ended elsewhere, or is ending here). */
  function dropLease(e: Entry, l: LocalLease): void {
    l.inputs = [];
    if (l.flush) clearTimeout(l.flush);
    l.flush = null;
    if (l.grace) clearTimeout(l.grace);
    l.grace = null;
    if (e.lease === l) e.lease = null;
  }

  /**
   * The local lease must match the row: once the row showed it, a row without it (another instance's end, the sweep,
   * the page's own close) drops it here; a closed page or a session that is gone drops it at once.
   */
  function reconcileLease(e: Entry): void {
    const l = e.lease;
    if (!l || l.ending) return;
    const page = e.view?.page;
    if (page && page.state === "open" && page.leaseId === l.leaseId) {
      l.seen = true;
      if (!l.deviceId) l.deviceId = e.view?.deviceId ?? null;
      return;
    }
    if (l.seen || !e.view || page?.state === "closed") dropLease(e, l);
  }

  const leaseFrame = (l: LocalLease): LiveServerFrame => ({
    type: "lease",
    expiresAt: new Date(l.expiresAtMs).toISOString(),
  });
  /** The answer to a take: also the holder's key, which no other frame repeats. */
  const takenFrame = (l: LocalLease): LiveServerFrame => ({
    ...(leaseFrame(l) as Extract<LiveServerFrame, { type: "lease" }>),
    ...(l.resumable ? { resume: l.leaseId } : {}),
  });

  /** The device pauses its agent's browser tools for lease `l` (again: the same lease changes nothing there). */
  const tellHeld = (e: Entry, l: LocalLease, deviceId: string) =>
    hub
      .sendBrowserFrame(deviceId, {
        type: "browser.lease",
        sessionId: e.sessionId,
        leaseId: l.leaseId,
        state: "held",
        // HI-03: the device checks the holder against a loaded sign-in itself (defence in depth behind the take).
        holderUserId: l.viewer.auth.userId,
      })
      .catch(() => "closed" as const);

  /**
   * ADR-0153: the holder is back after a dropped connection. The row decides (the same person, the same lease, still
   * live, no other member's sign-in), so it works on any instance and after a restart. Nothing is taken: the page never
   * stopped being theirs. A holder who may no longer prompt the session does not get it back.
   */
  async function onResume(v: Viewer, id: string, resumable: boolean): Promise<void> {
    const e = v.entry;
    const { auth } = v;
    const refuse = (reason: "expired" | "not_allowed") => {
      sendJson(v, { type: "refused", op: "take", reason });
      refresh(e);
    };
    if (!v.decision?.watch || !v.decision.prompt) return refuse("not_allowed");
    const mine = () => (e.lease?.leaseId === id && !e.lease.ending ? e.lease : null);
    if (e.lease?.leaseId === id && !mine()) return refuse("expired");
    const back = await core.db.withTenant(
      { organizationId: auth.organizationId, userId: auth.userId, sessionId: auth.sessionId },
      (tx) => resumeWorkLease(tx, { sessionId: e.sessionId, leaseId: id, userId: auth.userId }),
    );
    if (!back || v.closed) return refuse("expired");
    const local = mine();
    const deviceId = local?.deviceId ?? e.view?.deviceId ?? null;
    if (local) {
      const before = local.viewer;
      if (local.grace) clearTimeout(local.grace);
      local.grace = null;
      local.viewer = v;
      local.resumable = resumable;
      local.renewedAtMs = Date.now();
      // The old socket may not know yet that it is dead.
      if (before !== v && !before.closed) {
        before.slot.clear();
        before.socket.terminate();
      }
    } else {
      if (e.lease) dropLease(e, e.lease);
      e.lease = newLease(v, id, deviceId, { resumable, input: back.input });
    }
    const l = e.lease as LocalLease;
    if (deviceId) await tellHeld(e, l, deviceId);
    if (e.lease !== l || l.viewer !== v || l.ending || v.closed) return;
    sendJson(v, takenFrame(l));
    await announceLease(core.bus, e.orgId, e.sessionId);
    refresh(e);
  }

  async function onTake(v: Viewer, resume?: string | null): Promise<void> {
    const e = v.entry;
    const mine = e.lease;
    if (mine?.viewer === v && !mine.ending) {
      sendJson(v, takenFrame(mine));
      return;
    }
    const d = await decide(v);
    if (v.closed) return;
    v.decision = d;
    // Back with the key, or the same person without it while the page still waits for them (a reloaded page, a phone).
    const id = resume?.toLowerCase() ?? waitsFor(v)?.leaseId;
    if (id) return onResume(v, id, resume !== undefined);
    if (!d.watch || !d.control) {
      sendJson(v, { type: "refused", op: "take", reason: "not_allowed" });
      pushState(v);
      return;
    }
    if (mine) {
      // Another socket here holds it (or its end is being written).
      sendJson(v, { type: "refused", op: "take", reason: "someone_else" });
      return;
    }
    const { auth } = v;
    const taken = await core.db.withTenant(
      { organizationId: auth.organizationId, userId: auth.userId, sessionId: auth.sessionId },
      async (tx) => {
        const t = await takeWorkLease(tx, core, perms, { sessionId: e.sessionId, userId: auth.userId });
        if ("refused" in t) return t;
        // The holder's display name, read with the take: the others' first `takeover` frame names them (MD-02).
        const [me] = await tx
          .select({ name: orgMembers.displayName })
          .from(orgMembers)
          .where(eq(orgMembers.userId, auth.userId))
          .limit(1);
        return { ...t, holderName: me?.name ?? null };
      },
    );
    if ("refused" in taken) {
      sendJson(v, { type: "refused", op: "take", reason: taken.refused });
      refresh(e);
      return;
    }
    const l = newLease(v, taken.lease.leaseId, taken.lease.deviceId, {
      resumable: resume !== undefined,
      input: false,
    });
    e.lease = l;
    // MD-02: every viewer here goes private now, before the device or the holder hears of the lease (the row says so
    // from the commit on; this instance's copy of it is patched instead of waiting for the next read).
    if (e.view?.page) {
      e.view.page = { ...e.view.page, leaseId: l.leaseId, controllerUserId: auth.userId };
      e.view.controllerName = taken.holderName;
    }
    for (const viewer of e.viewers) pushState(viewer);
    if (v.closed) {
      await endLease(e, "closed");
      return;
    }
    // The device pauses its agent's browser tools first; a device this instance cannot reach ends the lease again.
    const sent = await tellHeld(e, l, taken.lease.deviceId);
    if (sent === "closed" || sent === "too_large" || sent === "unsupported") {
      await endLease(e, "upstream_failed");
      sendJson(v, { type: "refused", op: "take", reason: "expired" });
      return;
    }
    // The other instances re-read the row before the holder may type (MD-02; the poll stays the backstop).
    await announceLease(core.bus, e.orgId, e.sessionId);
    sendJson(v, takenFrame(l));
    refresh(e);
  }

  /** The holder is active: control ends an hour from now. */
  async function onKeep(v: Viewer): Promise<void> {
    const e = v.entry;
    const l = e.lease;
    if (!l || l.viewer !== v || l.ending) return;
    active(l);
    await renew(e, l);
  }

  function active(l: LocalLease, now = Date.now()): void {
    l.expiresAtMs = now + VIEW_IDLE_MS;
    l.lastKeepMs = now;
    l.warned = false;
    sendJson(l.viewer, leaseFrame(l));
  }

  /** Writes the row's expiry 10 minutes ahead again; a row that is no longer this lease's drops it here. */
  async function renew(e: Entry, l: LocalLease): Promise<void> {
    const { auth } = l.viewer;
    l.renewedAtMs = Date.now();
    const kept = await core.db
      .withTenant({ organizationId: auth.organizationId, userId: auth.userId }, (tx) =>
        keepWorkLease(tx, { sessionId: e.sessionId, leaseId: l.leaseId, userId: auth.userId }),
      )
      .catch(() => undefined);
    if (kept !== null || e.lease !== l || l.ending) return;
    dropLease(e, l);
    refresh(e);
  }

  /**
   * ADR-0153: the holder's connection dropped. Their lease waits for them: the page stays private and the agent's
   * browser tools paused, no longer than the grace, whatever happens to this instance (the row says so too).
   */
  async function onLost(e: Entry, l: LocalLease): Promise<void> {
    const { auth } = l.viewer;
    l.grace = setTimeout(() => void onGraceOver(e, l), graceMs);
    l.grace.unref();
    for (const viewer of e.viewers) pushState(viewer);
    await core.db
      .withTenant({ organizationId: auth.organizationId, userId: auth.userId }, (tx) =>
        detachWorkLease(tx, {
          sessionId: e.sessionId,
          leaseId: l.leaseId,
          userId: auth.userId,
          forMs: graceMs + GRACE_MARGIN_MS,
        }),
      )
      .catch((err: unknown) =>
        log.warn({ sessionId: e.sessionId, error: name(err) }, "work live view lease grace not recorded"),
      );
  }

  /** Nobody came back in time: the lease ends as abandoned, unless the holder came back through another instance. */
  async function onGraceOver(e: Entry, l: LocalLease): Promise<void> {
    l.grace = null;
    if (e.lease !== l || l.ending) return;
    const elsewhere = await core.db
      .withTenant({ organizationId: e.orgId, userId: null }, async (tx) => {
        const [row] = await tx
          .select({ leaseId: workBrowsers.leaseId, expiresAt: workBrowsers.leaseExpiresAt })
          .from(workBrowsers)
          .where(eq(workBrowsers.workSessionId, e.sessionId))
          .limit(1);
        // Written well ahead again: the holder is on another instance now, which renews it.
        return row?.leaseId === l.leaseId && Date.parse(String(row.expiresAt)) > Date.now() + 60_000;
      })
      .catch(() => false);
    if (e.lease !== l || l.ending || l.grace !== null || !l.viewer.closed) return;
    if (elsewhere) {
      dropLease(e, l);
      dropIfUnused(e);
    } else {
      await endLease(e, "closed");
    }
  }

  /** Input from the holder's socket only: queued, batched and forwarded in order; anyone else's is dropped. */
  function onInput(v: Viewer, event: LiveInputFrame): void {
    const e = v.entry;
    const l = e.lease;
    if (!l || l.viewer !== v || l.ending || !l.seen) return;
    if (l.inputs.length >= INPUT_QUEUE_MAX) return;
    coalesceInput(l.inputs, event);
    const now = Date.now();
    // An hour after the latest input. Any input counts, pointer moves and scrolls included (LO-01): a holder who only
    // looks around is still active. The row is renewed by the sweep, whatever the input.
    l.expiresAtMs = now + VIEW_IDLE_MS;
    if (l.warned || now - l.lastKeepMs >= KEEP_EVERY_MS) active(l, now);
    if (!l.flush && !l.flushing) {
      l.flush = setTimeout(() => void flushInputs(e, l), INPUT_BATCH_MS);
      l.flush.unref();
    }
  }

  async function flushInputs(e: Entry, l: LocalLease): Promise<void> {
    l.flush = null;
    if (l.flushing) return;
    l.flushing = true;
    try {
      while (l.inputs.length && e.lease === l && !l.ending) {
        const batch = l.inputs.splice(0, INPUT_BATCH_MAX);
        if (!l.inputMarked && batch.some(entersSomething)) {
          // ADR-0029: the row learns of the holder's input before the device does, so a lease abandoned from here on
          // closes the page on any instance or sweep. Not recorded (the lease ended, the database failed): nothing of
          // it is sent (fail closed).
          const { auth } = l.viewer;
          const marked = await core.db
            .withTenant({ organizationId: auth.organizationId, userId: auth.userId }, (tx) =>
              markWorkLeaseInput(tx, { sessionId: e.sessionId, leaseId: l.leaseId, userId: auth.userId }),
            )
            .catch(() => null);
          if (!marked || e.lease !== l || l.ending) {
            l.inputs = [];
            if (!marked) log.warn({ sessionId: e.sessionId }, "work live view input not recorded, dropped");
            return;
          }
          l.inputMarked = true;
          l.renewedAtMs = Date.now();
        }
        if (!l.deviceId) {
          l.inputs = [];
          return;
        }
        // D-33: across instances this crosses Redis in transit only; never logged (the error's name at most).
        await hub
          .sendBrowserFrame(l.deviceId, {
            type: "browser.input",
            sessionId: e.sessionId,
            leaseId: l.leaseId,
            events: batch,
          })
          .catch((err: unknown) =>
            log.warn({ sessionId: e.sessionId, error: name(err) }, "work live view input not delivered"),
          );
      }
    } finally {
      l.flushing = false;
      if (l.inputs.length && e.lease === l && !l.ending && !l.flush) {
        l.flush = setTimeout(() => void flushInputs(e, l), INPUT_BATCH_MS);
        l.flush.unref();
      }
    }
  }

  /**
   * Ends this instance's lease (the holder's socket is here): written in the session's tenant without a user (a holder
   * who lost access still ends it), the device told after the commit, every instance told (ids only). Until the commit
   * the lease stays this socket's, marked `ending`: input is dropped and frames stay private. A failed write leaves the
   * row's lease to the sweep, which ends it the same way.
   */
  async function endLease(e: Entry, reason: WorkLeaseEndReason, save = false): Promise<void> {
    const l = e.lease;
    if (!l || l.ending) return;
    l.ending = true;
    if (l.grace) clearTimeout(l.grace);
    l.grace = null;
    l.inputs = [];
    if (l.flush) clearTimeout(l.flush);
    l.flush = null;
    const userId = l.viewer.auth.userId;
    let ended: WorkLeaseEnded | null = null;
    try {
      ended = await core.db.withTenant({ organizationId: e.orgId, userId: null }, (tx) =>
        endWorkLease(tx, core, { sessionId: e.sessionId, leaseId: l.leaseId, userId, reason, save }),
      );
    } catch (err) {
      log.warn({ sessionId: e.sessionId, error: name(err) }, "work live view lease end failed");
    }
    if (e.lease === l) e.lease = null;
    if (ended) await tellDeviceEnded(hub, ended);
    await announceLease(core.bus, e.orgId, e.sessionId);
    if (entries.get(keyOf(e.orgId, e.sessionId)) === e) refresh(e);
  }

  /** The idle end and its warning, and the row's renewal, of this instance's leases. */
  async function sweep(nowMs = Date.now()): Promise<void> {
    for (const e of [...entries.values()]) {
      const l = e.lease;
      // A lease waiting for its holder has its own timer.
      if (!l || l.ending || l.grace) continue;
      if (nowMs >= l.expiresAtMs) {
        await endLease(e, "idle");
        continue;
      }
      if (!l.warned && nowMs >= l.expiresAtMs - (VIEW_IDLE_MS - VIEW_WARN_MS)) {
        l.warned = true;
        sendJson(l.viewer, leaseFrame(l));
      }
      if (nowMs - l.renewedAtMs >= LEASE_RENEW_MS) await renew(e, l);
    }
  }
  const sweeper = setInterval(() => void sweep().catch(() => {}), 15_000);
  sweeper.unref();

  /** The focus hint to the holder's socket here; false when no socket here holds that lease. */
  function deliverFocus(
    organizationId: string,
    sessionId: string,
    leaseId: string,
    sensitive: boolean,
    page: PageRow,
  ): boolean {
    const l = entries.get(keyOf(organizationId, sessionId))?.lease;
    if (
      !l ||
      l.ending ||
      l.leaseId !== leaseId.toLowerCase() ||
      l.viewer.closed ||
      !currentViewer(l.viewer, page)
    )
      return false;
    sendJson(l.viewer, { type: "focus", sensitive });
    return true;
  }

  async function onMessage(v: Viewer, raw: RawData, isBinary: boolean): Promise<void> {
    if (isBinary || v.closed) return;
    let frame: WorkLiveClientFrame;
    try {
      const parsed = WorkLiveClientFrame.safeParse(JSON.parse(String(raw)));
      // An unknown or malformed frame is dropped without an echo: nothing of it is logged.
      if (!parsed.success) return;
      frame = parsed.data;
    } catch {
      return;
    }
    switch (frame.type) {
      case "take":
        return onTake(v, frame.resume);
      case "ack":
        v.slot.ack();
        return;
      case "keep":
        return onKeep(v);
      case "release":
        if (v.entry.lease?.viewer === v) await endLease(v.entry, "released", frame.save);
        return;
      default:
        onInput(v, frame);
    }
  }

  // ---------------------------------------------------------------- re-authorization (shared subscriptions, once)

  let shared: Promise<Array<() => Promise<void>>> | null = null;
  const ensureShared = () => {
    shared ??= Promise.all([
      core.realtime.onRevocation((ev) => {
        for (const e of entries.values()) {
          for (const v of e.viewers) {
            if (ev.sessionIds?.includes(v.auth.sessionId) || (ev.userId && ev.userId === v.auth.userId)) {
              v.closed = true;
              v.socket.close(LIVE_CLOSE.sessionExpired, "session revoked");
            }
          }
        }
      }),
      core.realtime.onSubscriptionInvalidation((ev) => {
        for (const e of entries.values()) {
          if (e.orgId !== ev.organizationId) continue;
          // A topic-scoped invalidation concerns this session only when it names its `ws:` stream.
          if (ev.topics && !ev.topics.includes(`ws:${e.sessionId}`)) continue;
          for (const v of e.viewers) if (!ev.userIds || ev.userIds.includes(v.auth.userId)) redecide(v);
        }
      }),
      // 07.13-18: a lease changed on another instance (or the sweep): the row is read again at once.
      core.bus.subscribe(WORK_LEASE_CHANNEL, (raw) => {
        const a = parseLeaseAnnouncement(raw);
        const e = a ? entries.get(keyOf(a.organizationId, a.sessionId)) : undefined;
        if (e) refresh(e);
      }),
      // 07.13-18: a focus hint the device's instance could not deliver (the holder's socket is elsewhere).
      core.bus.subscribe(WORK_FOCUS_CHANNEL, (raw) => {
        const f = parseFocus(raw);
        if (f && entries.get(keyOf(f.o, f.s))?.lease?.leaseId === f.l.toLowerCase()) {
          void guardedFrame(f.o, f.s, f.r, (page) => {
            if (page?.leaseId === f.l.toLowerCase()) deliverFocus(f.o, f.s, f.l, f.f, page);
          }).catch(() => {});
        }
      }),
    ]);
    shared.catch(() => {
      shared = null;
    });
    return shared;
  };

  function pingViewer(v: Viewer): void {
    v.missedPings++;
    v.pingedAt = performance.now();
    v.socket.ping();
  }

  /** The liveness signal: the last state each viewer was sent, again (no new decision, nothing else), and a ping. */
  function heartbeat(): void {
    for (const e of entries.values()) {
      for (const v of e.viewers) {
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

  function entryFor(orgId: string, sessionId: string): Entry {
    const key = keyOf(orgId, sessionId);
    let e = entries.get(key);
    if (!e) {
      const created: Entry = {
        orgId,
        sessionId: sessionId.toLowerCase(),
        viewers: new Set(),
        view: null,
        poll: setInterval(() => refresh(created), pollMs),
        refreshing: false,
        refreshAgain: false,
        reads: 0,
        ping: null,
        pinged: null,
        lease: null,
        framesSeen: false,
        fastPings: 0,
        // While this instance has viewers: it learns of watches elsewhere (an `on: false` would stop them) and
        // receives the frames the instance holding the link publishes.
        release: relay.hold(sessionId),
        remote: relay
          .subscribeFrames(sessionId, (f) => deliver(created, f.jpeg, f.source))
          .catch((err: unknown) => {
            log.warn({ sessionId, error: name(err) }, "work live view frames subscribe failed");
            return null;
          }),
      };
      created.poll.unref();
      entries.set(key, created);
      e = created;
    }
    return e;
  }

  /** Forgets a session nobody watches, once no lease waits for its holder. */
  function dropIfUnused(e: Entry): void {
    if (e.viewers.size === 0 && !e.lease && entries.get(keyOf(e.orgId, e.sessionId)) === e) dropEntry(e);
  }

  function dropEntry(e: Entry): void {
    clearInterval(e.poll);
    stopPing(e);
    e.release();
    void e.remote.then((stop) => stop?.()).catch(() => {});
    entries.delete(keyOf(e.orgId, e.sessionId));
  }

  function leave(v: Viewer, code: number): void {
    // The server closed it (no access, session over): that is no dropped connection.
    const refused = v.closed;
    v.closed = true;
    if (v.recheck) clearInterval(v.recheck);
    v.slot.clear();
    const e = v.entry;
    e.viewers.delete(v);
    const l = e.lease;
    if (l?.viewer === v && !l.ending) {
      const lost = !refused && (connectionLost(code) || deps.stopping?.() === true);
      if (lost && l.resumable) void onLost(e, l);
      // D-20: the holder left without a hand back (abandoned after input).
      else void endLease(e, "closed");
    }
    syncPing(e);
    dropIfUnused(e);
  }

  app.get<{ Params: { sessionId: string } }>(
    "/live/work-browser/:sessionId",
    {
      websocket: true,
      // A person's socket: the JWT authenticates it before the upgrade; watching is the resolver's.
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
        const sessionId = (req.params as { sessionId?: string }).sessionId ?? "";
        if (!UUID.test(sessionId)) {
          return reply.code(404).send({ error: { code: "not_found", message: "Not found" } });
        }
        await ensureShared();
        req.auth = verdict.auth;
      },
    },
    (socket: WebSocket, req: FastifyRequest<{ Params: { sessionId: string } }>) => {
      const auth = req.auth as AuthContext;
      const installed = req.headers.origin === INSTALLED_WORKSPACE_ORIGIN;
      markDecided(req);
      const e = entryFor(auth.organizationId, req.params.sessionId);
      const v: Viewer = {
        id: randomUUID(),
        auth,
        socket,
        entry: e,
        decision: null,
        slot: new FrameSlot<PendingFrame>({
          get bufferedAmount() {
            return socket.bufferedAmount;
          },
          open: () => socket.readyState === socket.OPEN,
          // The gate again when the frame is handed to the socket (it may have waited behind a slow write).
          allowed: () => mayReceive(v),
          write: (frame, done) => sendToViewer(v, frame, done),
        }),
        frames: false,
        last: {},
        closed: false,
        deciding: false,
        again: false,
        recheck: null,
        missedPings: 0,
        pingedAt: 0,
      };
      e.viewers.add(v);
      // Attached synchronously so early frames are not lost; handled in order once the first decision is known.
      let ready: Promise<void> = Promise.resolve();
      socket.on("message", (raw, isBinary) => {
        ready = ready
          .then(() => onMessage(v, raw, isBinary))
          .catch((err: unknown) =>
            log.warn({ sessionId: e.sessionId, error: name(err) }, "work live view message failed"),
          );
      });
      socket.on("pong", () => {
        // With an older ping still out, this answer may be that one's.
        if (v.missedPings === 1) v.slot.answered(performance.now() - v.pingedAt);
        v.missedPings = 0;
      });
      // The link's delay is known before the first frame (ADR-0153).
      pingViewer(v);
      socket.on("close", (code) => leave(v, code));
      v.recheck = setInterval(async () => {
        const still = await Promise.all([
          core.identity.isSessionActive(auth.sessionId, installed ? auth : undefined),
          core.identity.isMemberActive(auth.organizationId, auth.userId),
        ]).then(
          ([session, member]) => session && member,
          () => true,
        );
        if (!still) {
          if (e.lease?.viewer === v) await endLease(e, "access_lost");
          v.closed = true;
          socket.close(LIVE_CLOSE.sessionExpired, "session expired");
          return;
        }
        redecide(v);
      }, recheckMs);
      v.recheck.unref();
      ready = (async () => {
        try {
          const decision = await decide(v);
          if (!e.view) e.view = await readView(e);
          v.decision = decision;
          pushState(v);
        } catch (err) {
          log.warn({ sessionId: e.sessionId, error: name(err) }, "work live view open failed");
          v.closed = true;
          socket.close(1011, "unavailable");
        }
      })();
    },
  );

  return {
    async onFrame(device, frame) {
      if (stopped) return;
      const e = entries.get(keyOf(device.organizationId, frame.sessionId));
      if (e) deliver(e, frame.jpeg, device);
      await publishLatest(device, frame);
    },
    async onFocus(device, frame) {
      const { organizationId } = device;
      const { sessionId, leaseId, sensitive } = frame;
      let published: Promise<void> | undefined;
      await guardedFrame(organizationId, sessionId, device, (page) => {
        if (!page?.leaseId || page.leaseId !== leaseId.toLowerCase() || !page.controllerUserId) return;
        if (deliverFocus(organizationId, sessionId, leaseId, sensitive, page)) return;
        const r = deviceRelay(device, sessionId.toLowerCase());
        if (r)
          published = core.bus
            .publish(
              WORK_FOCUS_CHANNEL,
              JSON.stringify({
                o: organizationId,
                s: sessionId,
                l: leaseId,
                f: sensitive,
                r,
              }),
            )
            .catch(() => {});
      });
      await published;
    },
    onSignInLoaded(organizationId, sessionId, userId) {
      const e = entries.get(keyOf(organizationId, sessionId));
      if (!e?.view) return;
      const page: PageRow = e.view.page ?? {
        state: "open",
        origin: null,
        leaseId: null,
        controllerUserId: null,
        signinUserId: null,
      };
      e.view.page = { ...page, signinUserId: userId };
      for (const v of e.viewers) pushState(v);
      refresh(e);
    },
    sweep,
    heartbeat,
    stats() {
      return {
        sessions: [...entries.values()].map((e) => ({
          sessionId: e.sessionId,
          viewers: [...e.viewers].map((v) => ({
            viewerId: v.id,
            userId: v.auth.userId,
            frames: v.frames,
            sent: v.slot.sent,
            dropped: v.slot.dropped,
          })),
        })),
      };
    },
    async close() {
      stopped = true;
      for (const queue of publishing.values()) queue.next = undefined;
      clearInterval(beat);
      clearInterval(sweeper);
      for (const e of [...entries.values()]) {
        for (const v of e.viewers) if (v.recheck) clearInterval(v.recheck);
        if (e.lease?.grace) clearTimeout(e.lease.grace);
        dropEntry(e);
      }
      await relay.close();
      const stops = await shared?.catch(() => []);
      for (const stop of stops ?? []) await stop().catch(() => {});
    },
  };
}
