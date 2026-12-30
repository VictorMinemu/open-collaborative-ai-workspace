import { composeNoticeTitle, type MessagingCloseReason, type MessagingFrame } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { type Deps, mayManageLink } from "./access";
import { changeLink } from "./accounts";
import { clearCredentials, opaque } from "./credentials";
import { recordDelivery } from "./delivery-status";
import type { Transport } from "./dispatch";
import { bindIdentity } from "./fingerprint";
import { acceptDirectBatch, type PartialBatch, reconcileMapping } from "./ingress";
import { invalidate } from "./invalidate";
import { readKeys, writeKeys } from "./key-store";
import { fence, type Lease, type Link, liveLease, lockLease, lockLink } from "./leases";
import { requireRetention } from "./link-lifecycle";
import {
  historyDone,
  ingestAnchors,
  ingestChats,
  ingestPersonal,
  loadPersonalScope,
  personalHoldsLive,
  personalNamesMissing,
} from "./personal-ingest";
import type { PersonalTransport } from "./personal-send";
import { personalLinkAllowed } from "./personal-state";
import { PersonalWindows, verified, type WindowOptions } from "./personal-window";
import type { PairingFrames } from "./qr";
import type { ConnectWorker, WorkerLink } from "./worker-link";

type Session = { port: WorkerLink; lease: Lease };
type Current = Session & {
  timer?: NodeJS.Timeout;
  verified: boolean;
  pairing: boolean;
  ready: boolean;
  /** Phase 34: a member's own number (set once from the link; the mode never changes). */
  personal: boolean;
  pending?: boolean;
  partial?: PartialBatch;
  /** Phase 34: `already_linked` (the number is another account's) and `no_device_slot` are personal only. */
  reason?: MessagingCloseReason | "different_account" | "already_linked";
  /** ADR-0201: when this API sent a personal start newer than `frames: 2`, and no frame came since. */
  newStartAt?: number;
  /** The `frames` of that start. */
  startFrames?: StartFrames;
};
type StartFrames = 2 | 3 | 4;
/**
 * ADR-0201: a worker image older than this API refuses a start with a newer `frames` or `holdLive` (its strict parse
 * closes the wire at once, with no frame). Such a close within this time of the start is read as that refusal, not as a
 * lost link; for `LEGACY_START_MS` afterwards this API starts personal workers one frame older (`4` → `3` with
 * `holdLive`, `3` → `2` without), so a worker of the previous release keeps everything it reads.
 */
export const REFUSED_START_MS = 5_000;
export const LEGACY_START_MS = 10 * 60_000;
function same(a: Lease, b: Lease) {
  return (
    a.organizationId === b.organizationId &&
    a.writer === b.writer &&
    a.epoch === b.epoch &&
    a.linkId === b.linkId
  );
}
function refused() {
  return new Error("Messaging worker unavailable");
}

export function whatsappTransport(find: (id: string) => Session | undefined): Transport {
  return {
    async prepare(lease, outboxId) {
      const session = find(lease.linkId);
      if (!session || !same(lease, session.lease) || !session.port.wire.live()) return null;
      const { wire } = session.port;
      const prepared = await wire.request({ kind: "prepare", outboxId }, 6000).catch(() => null);
      if (prepared?.kind !== "prepared" || !prepared.ticket) return null;
      const ticket = prepared.ticket;
      let used = false;
      return {
        async submit(permit) {
          if (
            used ||
            !wire.live() ||
            find(lease.linkId)?.port.wire !== wire ||
            permit.outboxId !== outboxId ||
            Date.now() >= permit.expiresAt
          )
            return { kind: "refused" };
          used = true;
          const result = await wire.request({ kind: "send", permit, ticket }, 12000);
          if (result.kind !== "result") return { kind: "unknown" };
          if (result.outcome === "submitted") return { kind: "submitted", providerId: permit.providerId };
          return { kind: result.outcome };
        },
      };
    },
  };
}
/**
 * Phase 34-16: the same one-use prepare → submit as `whatsappTransport`, for one approved message of a member's own
 * WhatsApp (`personal_send`, groups included). Only a verified personal session gets a slot; the slot submits once,
 * only its own draft, only before the permit expires.
 */
export function personalTransport(find: (id: string) => Session | undefined): PersonalTransport {
  return {
    async prepare(lease, draftId) {
      const session = find(lease.linkId);
      if (!session || !same(lease, session.lease) || !session.port.wire.live()) return null;
      const { wire } = session.port;
      const prepared = await wire.request({ kind: "prepare", outboxId: draftId }, 6000).catch(() => null);
      if (prepared?.kind !== "prepared" || !prepared.ticket) return null;
      const ticket = prepared.ticket;
      let used = false;
      return {
        async submit(permit) {
          if (
            used ||
            !wire.live() ||
            find(lease.linkId)?.port.wire !== wire ||
            permit.outboxId !== draftId ||
            Date.now() >= permit.expiresAt
          )
            return "refused";
          used = true;
          const result = await wire
            .request({ kind: "personal_send", permit, ticket }, 12000)
            .catch(() => null);
          return result?.kind === "result" ? result.outcome : "unknown";
        },
      };
    },
  };
}
export function createWhatsAppController(
  d: Deps,
  frames: PairingFrames,
  connect: ConnectWorker,
  // Tests shorten the lease renewal (each renewal re-runs `validate`); production keeps 20 s.
  renewMs = 20000,
  // Phase 34: personal workers run in sync windows (personal-window.ts); tests shorten the timings and the cap.
  windowOptions: Partial<WindowOptions> = {},
) {
  const { core } = d;
  const sessions = new Map<string, Current>();
  let closing = false;
  // ADR-0201: until when personal workers get an older start frame, and which (a worker image older than this API
  // refused a newer one).
  let older: { frames: 2 | 3; until: number } | null = null;
  const windows = new PersonalWindows(
    d,
    {
      start: (lease, revision) => start(lease, revision),
      stop: (id) => stop(id, false),
      running: (id) => sessions.has(id),
      personalIds: () => [...sessions.values()].filter((s) => s.personal).map((s) => s.lease.linkId),
      async request(id, frame, ms) {
        const s = sessions.get(id);
        if (!s?.personal || !s.ready || !s.port.wire.live()) return null;
        return s.port.wire.request(frame, ms);
      },
    },
    windowOptions,
  );
  async function validate(tx: Tx, l: Link, checkPairing: boolean) {
    requireRetention(l);
    if (l.provider !== "whatsapp" || !l.riskBy || !l.riskAt) throw refused();
    // A personal link answers to its owner (personalAccess: active member, organization switch on, the resolver's
    // messaging.personal; and the owner's own risk decision), never to the org inbox's operator ACL.
    if (
      l.mode === "personal"
        ? !(await personalLinkAllowed(d, tx, l))
        : !(await mayManageLink(tx, d.perms, l.id, l.riskBy))
    )
      throw refused();
    if (checkPairing) {
      const actor = frames.actor(l);
      if (
        !actor ||
        actor.userId !== l.riskBy ||
        !(await core.identity.isSessionActive(actor.sessionId, {
          organizationId: l.organizationId,
          userId: actor.userId,
        }))
      )
        throw refused();
    }
  }
  async function ended(lease: Lease, reason: Current["reason"]) {
    await core.db
      .withTenant(lease, async (tx) => {
        const l = await lockLink(tx, lease.linkId);
        if (l.epoch !== lease.epoch || l.writer !== lease.writer) return;
        frames.cancel(l.id);
        await invalidate(tx, core, l.id);
        const personal = l.mode === "personal" && !!l.ownerUserId;
        // Phase 34: WhatsApp logging a personal companion out before it was ever verified is a refused device (the
        // phone has no free linked-device slot), not a logout of a working link.
        const why =
          personal && reason === "logout" && l.status === "pairing" ? "no_device_slot" : (reason ?? "lost");
        const erase =
          why === "logout" ||
          why === "different_account" ||
          why === "already_linked" ||
          why === "no_device_slot" ||
          (l.status === "pairing" && !l.claimed);
        if (erase) await clearCredentials(tx, core, l.id);
        await changeLink(tx, l, {
          ...fence(l),
          automatic: false,
          revision: l.revision + 1,
          status: "attention",
          reason: why,
          ...(erase ? { generation: l.generation + 1, keyRevision: 0, claimed: false } : {}),
        });
        await core.audit.record(tx, {
          action: "messaging.whatsapp_closed",
          resourceType: "messaging_link",
          resourceId: l.id,
          result: "denied",
          metadata: { reason: why },
        });
        // The owner, and only the owner, hears that their WhatsApp dropped the device (no number, no chat).
        if (personal && why === "logout" && l.ownerUserId && core.notices)
          await core.notices.write(tx, {
            userId: l.ownerUserId,
            kind: "agent.notice",
            title: composeNoticeTitle("agent.notice", {}),
            body: "Your WhatsApp was unlinked on your phone. Link it again from the WhatsApp page.",
            dedupeKey: `whatsapp-logout:${l.id}:${l.generation}`,
          });
      })
      .catch(() => {});
  }
  async function renew(s: Current) {
    if (s.pending || sessions.get(s.lease.linkId) !== s) return;
    s.pending = true;
    try {
      const until = await core.db.withTenant(s.lease, async (tx) => {
        const l = await lockLease(tx, s.lease);
        await validate(tx, l, s.pairing);
        const next = Date.now() + 90000;
        await changeLink(tx, l, { leaseUntil: new Date(next).toISOString() });
        return next;
      });
      await s.port.renew(until);
      const ack = await s.port.wire.request({ kind: "renew", until }, 5000);
      if (ack.kind !== "ack") throw refused();
    } catch {
      s.port.wire.close();
    } finally {
      s.pending = false;
    }
  }
  async function receive(s: Current, f: MessagingFrame): Promise<MessagingFrame | null> {
    // Any frame after the first `ready` (a second `ready` included) means the worker read its start: from here a
    // close is the link's own (ADR-0201).
    if (s.ready) s.newStartAt = undefined;
    const reply = await accept(s, f);
    // A personal worker's accepted frames drive its window (counts, drain, history pages, idle stop).
    if (s.personal && f.kind !== "ready" && sessions.get(s.lease.linkId) === s)
      windows.frame(s.lease.linkId, f);
    return reply;
  }
  async function accept(s: Current, f: MessagingFrame): Promise<MessagingFrame | null> {
    const { lease } = s;
    if (closing || sessions.get(lease.linkId) !== s || (!s.ready && f.kind !== "ready")) throw refused();
    if (s.partial && (f.kind === "drained" || f.kind === "syncing" || f.kind === "identity")) throw refused();
    switch (f.kind) {
      case "ready":
        if (s.ready) throw refused();
        s.ready = true;
        if (!f.available) {
          s.reason = "unavailable";
          return { kind: "ack" };
        }
        {
          const l = await core.db.withTenant(lease, async (tx) => {
            const l = await lockLease(tx, lease);
            await validate(tx, l, s.pairing);
            return l;
          });
          const start = { kind: "start" as const, revision: l.keyRevision, pairing: s.pairing };
          if (!s.personal) return start;
          // The pairing number crosses here, once: the pending pairing gives it up and keeps no copy.
          const phone = s.pairing ? frames.takePhone(l.id) : undefined;
          // ADR-0201: while an older worker image is about (it refused a newer start), the frame it read.
          const sent: StartFrames = older && Date.now() < older.until ? older.frames : 4;
          if (sent > 2) {
            s.newStartAt = Date.now();
            s.startFrames = sent;
          }
          return {
            ...start,
            mode: "personal" as const,
            frames: sent,
            scope: await loadPersonalScope(core, l),
            ...((await personalNamesMissing(core, l)) ? { names: true as const } : {}),
            ...(sent >= 3 && (await personalHoldsLive(core, l)) ? { holdLive: true as const } : {}),
            ...(phone ? { phone } : {}),
          };
        }
      case "read":
        return { kind: "values", values: await readKeys(core, lease, f.keys) };
      case "write":
        return { kind: "committed", revision: await writeKeys(core, lease, f.batch) };
      case "qr":
        if (s.verified || !s.pairing) throw refused();
        await core.db.withTenant(lease, async (tx) => validate(tx, await lockLease(tx, lease), true));
        frames.publish(lease, f.value);
        break;
      case "code":
        if (s.verified || !s.pairing || !s.personal) throw refused();
        await core.db.withTenant(lease, async (tx) => validate(tx, await lockLease(tx, lease), true));
        frames.publishCode(lease, f.value);
        break;
      case "identity": {
        const refusal = await core.db.withTenant(lease, async (tx) => {
          const l = await lockLease(tx, lease);
          await validate(tx, l, s.pairing);
          if (!l.keyRevision || !(await bindIdentity(tx, core, l, f.identity))) {
            // A personal number already bound to another account (an org inbox or another member) is
            // `already_linked`; the member is never told where.
            const other =
              !!l.fingerprint && l.fingerprint !== opaque(core, "identity", l.provider, f.identity);
            return s.personal && l.keyRevision && !other ? "already_linked" : "different_account";
          }
          await changeLink(tx, l, { enabled: true, drained: false, status: "syncing", reason: null });
          await core.audit.record(tx, {
            action: "messaging.whatsapp_verified",
            resourceType: "messaging_link",
            resourceId: l.id,
          });
          return null;
        });
        if (refusal) {
          s.reason = refusal;
          throw refused();
        }
        s.verified = true;
        s.pairing = false;
        frames.cancel(lease.linkId);
        break;
      }
      case "syncing":
        s.verified = false;
        await core.db.withTenant(lease, async (tx) => {
          const l = await lockLease(tx, lease);
          await invalidate(tx, core, l.id);
          await changeLink(tx, l, {
            drained: false,
            enabled: false,
            status: s.pairing ? "pairing" : "syncing",
          });
        });
        break;
      case "drained":
        if (!s.verified) throw refused();
        await core.db.withTenant(lease, async (tx) => {
          const l = await lockLease(tx, lease);
          await validate(tx, l, false);
          if (!l.claimed || !l.enabled || !l.keyRevision || !l.verifiedAt) throw refused();
          await changeLink(tx, l, { status: "connected", drained: true, reason: null });
          await core.audit.record(tx, {
            action: "messaging.whatsapp_ready",
            resourceType: "messaging_link",
            resourceId: l.id,
          });
        });
        break;
      case "mapping":
        if (!s.verified) throw refused();
        await reconcileMapping(core, lease, f.pn, f.lid);
        break;
      case "direct": {
        if (!s.verified || s.personal) throw refused();
        const partial = await acceptDirectBatch(core, lease, f.items, s.partial, f.more);
        if (partial) s.partial = partial;
        else delete s.partial;
        break;
      }
      case "receipt":
        if (!s.verified) throw refused();
        await recordDelivery(core, lease, f.peer, f.providerId);
        break;
      case "chats":
        if (!s.verified || !s.personal) throw refused();
        await ingestChats(core, lease, f.items);
        break;
      case "personal":
        if (!s.verified || !s.personal) throw refused();
        // Why the API kept or dropped each item, as counts for the window's audit (never a chat or text).
        windows.ingested(lease.linkId, await ingestPersonal(core, lease, f.items));
        break;
      case "anchors":
        if (!s.verified || !s.personal) throw refused();
        await ingestAnchors(core, lease, f.items);
        break;
      case "history_done":
        if (!s.verified || !s.personal) throw refused();
        // While the window fetches history on demand, it alone sets `history_state` (a chunk is not the end).
        if (!windows.fetching(lease.linkId)) await historyDone(core, lease, f);
        break;
      case "trace":
        // Counts of fixed words for the window's audit (ADR-0180): nothing to store here.
        if (!s.verified || !s.personal) throw refused();
        break;
      case "close":
        s.reason = f.reason;
        break;
      default:
        return null;
    }
    return { kind: "ack" };
  }
  async function stop(id: string, revoke: boolean) {
    frames.cancel(id);
    const s = sessions.get(id);
    if (!s) return false;
    sessions.delete(id);
    clearInterval(s.timer);
    // A stop (a window's end, a disconnect, the switch-off pause) is normal: `ended()` never runs for it.
    windows.detach(id, s.lease);
    const result = await s.port.wire.request({ kind: "stop", revoke }, 4000).catch(() => null);
    s.port.wire.close();
    return result?.kind === "stopped" && result.revoked;
  }
  /**
   * ADR-0201: the lease ends as at a window's end (a refused start is no fault of the link): fenced, and a verified
   * link connected again, so the next read or sync opens a window with the older frame.
   */
  async function released(lease: Lease) {
    await core.db
      .withTenant(lease, async (tx) => {
        const l = await lockLink(tx, lease.linkId);
        if (l.epoch !== lease.epoch || l.writer !== lease.writer) return;
        frames.cancel(l.id);
        await changeLink(tx, l, {
          ...fence(l),
          ...(verified(l) && l.status !== "pairing" ? { status: "connected" as const } : {}),
        });
        await core.audit.record(tx, {
          action: "messaging.whatsapp_closed",
          resourceType: "messaging_link",
          resourceId: l.id,
          result: "denied",
          metadata: { reason: "older_worker" },
        });
      })
      .catch(() => {});
  }
  async function start(lease: Lease, revision: number) {
    try {
      const link = await core.db.withTenant(lease, async (tx) => {
        const l = await lockLease(tx, lease);
        if (closing || l.revision !== revision || !liveLease(l, lease)) throw refused();
        await validate(tx, l, l.status === "pairing");
        return l;
      });
      const previous = sessions.get(link.id);
      if (previous) {
        if (same(previous.lease, lease)) return;
        if (previous.lease.epoch >= lease.epoch) throw refused();
        await stop(link.id, false);
      }
      const port = await connect(lease, Date.parse(link.leaseUntil ?? ""));
      if (closing || sessions.has(link.id)) {
        port.wire.close();
        throw refused();
      }
      const s: Current = {
        lease,
        port,
        pairing: link.status === "pairing",
        verified: false,
        ready: false,
        personal: link.mode === "personal",
      };
      sessions.set(link.id, s);
      if (s.personal) windows.attach(lease);
      port.wire.handle((f) => receive(s, f));
      s.timer = setInterval(() => void renew(s), renewMs).unref();
      void port.wire.closed.then(async () => {
        clearInterval(s.timer);
        if (sessions.get(link.id) !== s) return;
        sessions.delete(link.id);
        windows.detach(link.id, lease);
        // ADR-0201: a worker image older than this API closed on the newer start before any frame. The link is not
        // lost: its lease is released as at a window's end, the next start uses the older frame, and a read waiting
        // on this window answers "syncing" with the last finished sync.
        if (s.newStartAt !== undefined && !s.reason && Date.now() - s.newStartAt < REFUSED_START_MS) {
          older = { frames: s.startFrames === 4 ? 3 : 2, until: Date.now() + LEGACY_START_MS };
          // A pairing the member is watching ends as before (attention, so they can try again at once).
          if (!s.pairing) {
            await released(lease);
            return;
          }
        }
        await ended(lease, s.reason);
      });
    } catch {
      await ended(lease, "unavailable");
    }
  }
  return {
    start,
    stop,
    windows,
    transport: whatsappTransport((id) => {
      const s = sessions.get(id);
      return s?.partial ? undefined : s;
    }),
    personalTransport: personalTransport((id) => {
      const s = sessions.get(id);
      return s?.personal && s.verified && s.ready && !s.partial ? s : undefined;
    }),
    async close() {
      closing = true;
      await Promise.all([...sessions.keys()].map((id) => stop(id, false)));
    },
  };
}
