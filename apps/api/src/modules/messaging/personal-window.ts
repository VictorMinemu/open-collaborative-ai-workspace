import { type MessagingFrame, PersonalJid, type PersonalTrace } from "@ocw/contracts";
import { messagingLinks, messagingPersonal, messagingPersonalChats, type Tx } from "@ocw/db";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Deps } from "./access";
import { changeLink } from "./accounts";
import { clearCredentials, openRecord } from "./credentials";
import { acquireLease, fence, type Lease, type Link, lockLink } from "./leases";
import { type IngestCounts, loadPersonalScope, openAnchor } from "./personal-ingest";
import { type PersonalSyncReason, personalLinkAllowed, requestPersonalSync } from "./personal-state";

// Phase 34 (PWA-03, PWA-05; 34-RESEARCH Pitfalls 2, 10 and 11). A member's WhatsApp worker does not run all the time:
// 1,000 always-on workers would need about 375 GiB of limits. It runs while linking, during a sync window opened by the
// follow-up schedule, a stale tool read, a scope change or a send, and while a history or ready request needs it. A
// window ends `PERSONAL_WINDOW_IDLE_MS` after its worker drained with nothing pending; WhatsApp queues messages for the
// linked device in between and the next window drains them. At most `OCW_MESSAGING_PERSONAL_MAX_LIVE` personal workers
// run at once; a window beyond the cap is refused as busy and its job retries.
//
// The count is the controller's: the controller and its sessions live in the one API process (Pitfall 10, ADR-0070),
// and a lease cannot be counted across tenants without a definer function. A slot is reserved synchronously, before
// any await, so two jobs cannot both take the last one. Audit and logs carry ids and counts only: no chat, number or
// text. Chat ids exist in memory here only while a history request runs.

export const PERSONAL_WINDOW_IDLE_MS = 60_000;
/**
 * How long a pairing waits, drained, for the phone's first history. A phone with many chats takes minutes to prepare it
 * and sends it only once: a window that ends before then leaves the member with no chats until they link again.
 */
export const PERSONAL_FIRST_HISTORY_MS = 5 * 60_000;
/**
 * ADR-0190: at most this many chats per history request, the most recently active first. Only chats with a stored
 * newest message (an anchor) are asked: WhatsApp answers an on-demand request only from a known message.
 */
export const PERSONAL_HISTORY_CHATS = 50;
/** One history request every 2 s per link (ban risk grows with bursts, Pitfall 11). */
export const PERSONAL_HISTORY_PACE_MS = 2_000;
export const PERSONAL_HISTORY_PAGE = 50;
export const PERSONAL_HISTORY_MAX_PAGES = 10;
const DAY = 86_400_000;

export type WindowOptions = {
  /** Running personal workers allowed at once (env `OCW_MESSAGING_PERSONAL_MAX_LIVE`). */
  maxLive: number;
  /** How long a drained window waits with nothing pending before it stops its worker. */
  idleMs: number;
  /** The same wait for a pairing whose phone has not sent its first history yet. */
  firstHistoryMs: number;
  /** The gap between two history requests of one link. */
  paceMs: number;
  /** How long one history page may take to come back before the chat is given up. */
  historyWaitMs: number;
  /** A window a sync opened stops when its worker has not drained by then (a stuck worker never holds a slot). */
  drainMs: number;
  /** ADR-0190: at most one `messaging.personal_window_progress` audit per this long while a window is open. */
  progressMs: number;
};
/** ADR-0190: a long window says what its worker saw so far, once a minute at most, before it closes. */
export const PERSONAL_WINDOW_PROGRESS_MS = 60_000;
/** A personal link by id. Every call re-reads the link (and its owner's access) from the database. */
export type PersonalRef = { organizationId: string; linkId: string };
export type PersonalSyncResult = "opened" | "extended" | "denied" | "skipped";
export type PersonalHistoryResult = "done" | "unavailable";

/** Thrown when the installation's running-worker cap is reached: the sync job fails and pg-boss retries it. */
export class PersonalBusy extends Error {
  readonly code = "personal_busy";
  constructor() {
    super("Too many WhatsApp workers are running; this sync waits for a free slot.");
    this.name = "PersonalBusy";
  }
}

/** ADR-0201: `ready` waited its whole time and the worker had not caught up: the window goes on. */
export class PersonalNotCaughtUp extends Error {
  readonly code = "personal_not_caught_up";
  constructor() {
    super("WhatsApp did not catch up in time.");
    this.name = "PersonalNotCaughtUp";
  }
}

/** ADR-0201: the window ended (its worker stopped or was lost) before it caught up: a later one goes on. */
export class PersonalWindowEnded extends Error {
  readonly code = "personal_window_ended";
  constructor() {
    super("The WhatsApp sync window ended before it caught up.");
    this.name = "PersonalWindowEnded";
  }
}

/** What the window manager needs from the controller (it never touches the worker link itself). */
export interface WindowHooks {
  start(lease: Lease, revision: number): Promise<void>;
  /** Stops the worker without revoking the linked device. */
  stop(linkId: string): Promise<unknown>;
  running(linkId: string): boolean;
  /** The links with a running personal worker. */
  personalIds(): Iterable<string>;
  request(linkId: string, frame: MessagingFrame, ms: number): Promise<MessagingFrame | null>;
}

type Anchor = { id: string; fromMe: boolean; at: number };
type Page = { chat: string; items: number; oldest?: Anchor; done(): void };
type Waiter = { resolve(): void; reject(error: Error): void };
type Win = {
  lease: Lease;
  openedAt: number;
  /** Opened by a sync (not a pairing): bounded by `drainMs` until it drains. */
  bySync: boolean;
  started: boolean;
  drained: boolean;
  /** The worker finished (or could not fetch) a history chunk in this window. */
  historySeen: boolean;
  closing: boolean;
  scopeDirty: boolean;
  holds: number;
  fetching: number;
  idle?: NodeJS.Timeout;
  deadline?: NodeJS.Timeout;
  counts: { messages: number; chats: number; keyBatches: number };
  /** What the worker saw, as counts of fixed words (ADR-0180). In the window's audit when there is any. */
  trace: Partial<Record<PersonalTrace, number>>;
  /** What the API stored and why it dropped the rest, as counts of fixed words. In the window's audit when any. */
  ingest: Record<string, number>;
  /** When the last progress audit was written (or the window opened), and whether the trace moved since. */
  progressAt: number;
  progressDirty: boolean;
  waiters: Set<Waiter>;
  history: Promise<unknown>;
  lastRequestAt: number;
  page?: Page;
  /**
   * ADR-0201: undecrypted incoming messages seen in this window, less those that decrypted later, not stored yet. Kept
   * here and written once, at the drain and at the close, into `messaging_personal.undecrypted_untold`.
   */
  untold: number;
  /** The drain's write, which every `ready` of this window awaits before it resolves. */
  settled?: Promise<void>;
  /** The link's owner, read once for the owner-only write. */
  owner?: string | null;
};

/** ADR-0201: the stored count never goes below 0 or above 1,000,000. */
export const UNDECRYPTED_CAP = 1_000_000;
const untoldAfter = (delta: number) =>
  sql`least(${UNDECRYPTED_CAP}, greatest(0, ${messagingPersonal.undecryptedUntold} + ${delta}))`;

/** A pairing whose phone has not sent its first history. */
const awaitsHistory = (w: Win) => !w.bySync && !w.historySeen;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)).unref());
function unavailable() {
  return new Error("WhatsApp is not available right now.");
}
function userless(ref: PersonalRef) {
  return { organizationId: ref.organizationId, userId: null };
}
export function verified(l: Link) {
  return !!l.verifiedAt && l.keyRevision > 0 && l.claimed && !!l.fingerprint;
}
/**
 * Phase 34 review CR-01: the attention reasons of a transient failure (the worker's wire closed, sandboxd or Docker
 * refused once, a renew failed, or the worker stopped itself with more than 256 events pending: `sync`). Credentials
 * are kept for them, so a later window may resume the same device. Keep in step with `app.messaging_personal_due`.
 */
const TRANSIENT = new Set(["lost", "unavailable", "sync"]);
/** A verified link in attention after a transient failure: the sweep retries it with backoff (CR-01). */
export function resumable(l: Link) {
  return l.status === "attention" && TRANSIENT.has(l.reason ?? "") && verified(l);
}
/** A link a sync window may open for: connected, paused (access is re-checked) or resumable (CR-01, CR-02). */
export function syncableLink(l: Link) {
  return (l.status === "connected" || l.status === "paused" || resumable(l)) && verified(l);
}

/**
 * Fences a personal link whose lease expired with no worker behind it (an API restart mid-window or mid-pairing): org
 * maintenance never touches personal links (34-08). A verified link stays connected (or paused); a pairing that never
 * verified loses its credentials and needs attention, like a lost pairing. Call with the link locked.
 */
export async function expirePersonalLease(d: Deps, tx: Tx, l: Link, now = Date.now()) {
  if (l.mode !== "personal" || !l.writer || (l.leaseUntil && Date.parse(l.leaseUntil) > now)) return l;
  const keep = verified(l) && l.status !== "pairing";
  if (!keep && !l.claimed) await clearCredentials(tx, d.core, l.id);
  const saved = await changeLink(
    tx,
    l,
    keep
      ? { ...fence(l), status: l.status === "paused" ? "paused" : "connected" }
      : {
          ...fence(l),
          status: "attention",
          reason: "lost",
          revision: l.revision + 1,
          ...(l.claimed ? {} : { generation: l.generation + 1, keyRevision: 0 }),
        },
  );
  await d.core.audit.record(tx, {
    action: "messaging.lease_expired",
    resourceType: "messaging_link",
    resourceId: l.id,
  });
  return saved;
}

export class PersonalWindows {
  readonly #wins = new Map<string, Win>();
  readonly #opening = new Set<string>();
  /** Pairings whose worker is starting (WR-03): they count against the cap like an opening window. */
  readonly #pairing = new Set<string>();
  readonly #opts: WindowOptions;
  readonly #d: Deps;
  readonly #hooks: WindowHooks;

  constructor(d: Deps, hooks: WindowHooks, opts: Partial<WindowOptions> = {}) {
    this.#d = d;
    this.#hooks = hooks;
    this.#opts = {
      maxLive: opts.maxLive ?? d.core.env.OCW_MESSAGING_PERSONAL_MAX_LIVE ?? 50,
      idleMs: opts.idleMs ?? PERSONAL_WINDOW_IDLE_MS,
      firstHistoryMs: opts.firstHistoryMs ?? PERSONAL_FIRST_HISTORY_MS,
      paceMs: opts.paceMs ?? PERSONAL_HISTORY_PACE_MS,
      historyWaitMs: opts.historyWaitMs ?? 30_000,
      drainMs: opts.drainMs ?? 5 * 60_000,
      progressMs: opts.progressMs ?? PERSONAL_WINDOW_PROGRESS_MS,
    };
  }

  /** Running personal workers plus windows being opened and pairings being started. */
  live() {
    return new Set([...this.#hooks.personalIds(), ...this.#opening, ...this.#pairing]).size;
  }
  /**
   * Phase 34 review WR-03: a pairing starts a worker too, so it takes a slot under the same cap, checked and reserved
   * with no await in between. Throws `PersonalBusy` at the cap. The caller releases the reservation once the worker
   * started (it then counts as running) or the pairing was refused.
   */
  reservePairing(linkId: string): () => void {
    if (!this.#pairing.has(linkId) && this.live() >= this.#opts.maxLive) throw new PersonalBusy();
    this.#pairing.add(linkId);
    return () => {
      this.#pairing.delete(linkId);
    };
  }
  /** A history request is running on this link (the controller then leaves `history_state` to it). */
  fetching(linkId: string) {
    return (this.#wins.get(linkId)?.fetching ?? 0) > 0;
  }

  // --- Controller hooks -------------------------------------------------------------------------------------------

  /** A personal worker started (a pairing or a window): it is a window from now on. */
  attach(lease: Lease) {
    const id = lease.linkId;
    const previous = this.#wins.get(id);
    if (previous) this.#end(id, previous);
    const w: Win = {
      lease,
      openedAt: Date.now(),
      bySync: this.#opening.has(id),
      started: false,
      drained: false,
      historySeen: false,
      closing: false,
      scopeDirty: false,
      holds: 0,
      fetching: 0,
      counts: { messages: 0, chats: 0, keyBatches: 0 },
      trace: {},
      ingest: {},
      progressAt: Date.now(),
      progressDirty: false,
      waiters: new Set(),
      history: Promise.resolve(),
      lastRequestAt: 0,
      untold: 0,
    };
    if (w.bySync)
      w.deadline = setTimeout(() => {
        if (!w.drained) void this.close(id).catch(() => {});
      }, this.#opts.drainMs).unref();
    this.#wins.set(id, w);
  }
  /** The worker is gone (stopped, closed or replaced): timers cleared, waiters refused. Never fences by itself. */
  detach(linkId: string, lease?: Lease) {
    const w = this.#wins.get(linkId);
    if (!w || (lease && (w.lease.epoch !== lease.epoch || w.lease.writer !== lease.writer))) return;
    this.#end(linkId, w);
  }
  /** A frame the controller accepted from a personal worker. */
  frame(linkId: string, f: MessagingFrame) {
    const w = this.#wins.get(linkId);
    if (!w || w.closing) return;
    if (!w.started) {
      // The worker answered its `start`: a scope change that arrived meanwhile goes out now.
      w.started = true;
      if (w.scopeDirty) void this.#sendScope(w).catch(() => {});
    }
    switch (f.kind) {
      case "chats":
        w.counts.chats += f.items.length;
        break;
      case "personal": {
        w.counts.messages += f.items.length;
        const page = w.page;
        if (!page) break;
        for (const m of f.items) {
          if (m.chat !== page.chat || m.source !== "history") continue;
          page.items++;
          if (!page.oldest || m.at < page.oldest.at) page.oldest = { id: m.id, fromMe: m.fromMe, at: m.at };
        }
        break;
      }
      case "write":
        w.counts.keyBatches++;
        break;
      case "drained": {
        w.drained = true;
        clearTimeout(w.deadline);
        // ADR-0201: the window's count is stored before any wait resolves, so the read that waited reads it.
        const settled = this.#persistUntold(w);
        w.settled = settled;
        void settled.then(() => {
          for (const waiter of w.waiters) waiter.resolve();
          w.waiters.clear();
          this.#schedule(linkId, w);
        });
        break;
      }
      case "trace": {
        for (const [event, n] of Object.entries(f.counts) as [PersonalTrace, number][])
          w.trace[event] = (w.trace[event] ?? 0) + n;
        // Incoming ones only (never the member's own phone); one that decrypted after a resend is no longer lost.
        w.untold +=
          (f.counts.undecrypted_direct ?? 0) +
          (f.counts.undecrypted_group ?? 0) -
          (f.counts.undecrypted_recovered ?? 0);
        w.progressDirty = true;
        void this.#progress(w).catch(() => {});
        break;
      }
      case "history_done":
        // One lost part is not the end: the phone may still send another one, so a pairing keeps waiting for it.
        if (!f.unavailable) w.historySeen = true;
        w.page?.done();
        this.#schedule(linkId, w);
        break;
      default:
        break;
    }
  }

  /**
   * ADR-0201: stores the window's count (one owner-only write, bounded to 0 … 1,000,000). A failed write keeps it for
   * the next one.
   */
  async #persistUntold(w: Win) {
    const delta = w.untold;
    if (!delta) return;
    w.untold = 0;
    try {
      const owner = await this.#ownerOf(w);
      if (!owner) return;
      await this.#d.core.db.withTenant({ organizationId: w.lease.organizationId, userId: owner }, (tx) =>
        tx
          .update(messagingPersonal)
          .set({ undecryptedUntold: untoldAfter(delta), updatedAt: sql`now()` })
          .where(eq(messagingPersonal.linkId, w.lease.linkId)),
      );
    } catch {
      w.untold += delta;
    }
  }
  async #ownerOf(w: Win) {
    if (w.owner !== undefined) return w.owner;
    const [row] = await this.#d.core.db.withTenant(userless(w.lease), (tx) =>
      tx
        .select({ owner: messagingLinks.ownerUserId })
        .from(messagingLinks)
        .where(eq(messagingLinks.id, w.lease.linkId)),
    );
    w.owner = row?.owner ?? null;
    return w.owner;
  }
  /** What the API did with one `personal` frame of this window: stored, and dropped by reason (counts only). */
  ingested(linkId: string, c: IngestCounts) {
    const w = this.#wins.get(linkId);
    if (!w || w.closing) return;
    const add = (k: string, n: number) => {
      if (n > 0) w.ingest[k] = (w.ingest[k] ?? 0) + n;
    };
    add("stored", c.stored);
    add("changed", c.changed);
    for (const [k, n] of Object.entries(c.drops)) add(k, n ?? 0);
    w.progressDirty = true;
  }

  // --- Window lifecycle -------------------------------------------------------------------------------------------

  /** Keeps a running window open for another idle period. False when none runs. */
  extend(linkId: string) {
    const w = this.#wins.get(linkId);
    if (!w || w.closing) return false;
    this.#schedule(linkId, w);
    return true;
  }

  /**
   * The sync job: opens a window for a connected personal link, or extends the running one. Access is re-checked
   * every time: a denied grain, the organization switch off or a deactivated owner starts nothing and ends a running
   * window. Throws `PersonalBusy` at the cap.
   */
  async sync(ref: PersonalRef, reason: PersonalSyncReason): Promise<PersonalSyncResult> {
    const result = await this.#open(ref);
    if (result === "denied" || result === "skipped") return result;
    if (reason === "scope" && result === "extended") await this.pushScope(ref);
    if (reason === "history") void this.#resumeHistory(ref).catch(() => {});
    return result;
  }

  /** Ends a window: stop without revoke, fence the lease, `last_sync_at`, one audit with ids and counts only. */
  async close(linkId: string, why: "idle" | "denied" = "idle") {
    const w = this.#wins.get(linkId);
    if (!w || w.closing) return;
    w.closing = true;
    const { lease, counts, trace, ingest, drained } = w;
    const seconds = Math.max(0, Math.round((Date.now() - w.openedAt) / 1000));
    await this.#hooks.stop(linkId).catch(() => null);
    this.detach(linkId, lease);
    const { core } = this.#d;
    const owner = await core.db
      .withTenant(userless(lease), async (tx) => {
        const l = await lockLink(tx, lease.linkId);
        // Someone else already ended this lease (a disconnect, the switch-off pause): theirs is the record.
        if (l.epoch !== lease.epoch || l.writer !== lease.writer) return null;
        await changeLink(
          tx,
          l,
          why === "denied"
            ? { ...fence(l), status: "paused", reason: null, revision: l.revision + 1 }
            : { ...fence(l), ...(verified(l) && l.status !== "pairing" ? { status: "connected" } : {}) },
        );
        await core.audit.record(tx, {
          action: "messaging.personal_window",
          resourceType: "messaging_link",
          resourceId: l.id,
          metadata: {
            ...counts,
            seconds,
            ...(Object.keys(trace).length ? { trace } : {}),
            ...(Object.keys(ingest).length ? { ingest } : {}),
          },
        });
        return l.ownerUserId;
      })
      .catch(() => null);
    // ADR-0201: what this window still holds of its undecrypted count goes in the close's own write.
    const untold = w.untold;
    w.untold = 0;
    const wrote =
      !!owner &&
      drained &&
      (await core.db
        .withTenant({ organizationId: lease.organizationId, userId: owner }, (tx) =>
          tx
            .update(messagingPersonal)
            // A drained window is a healthy sync: the sweep's backoff starts over (CR-03).
            .set({
              lastSyncAt: sql`now()`,
              syncFailures: 0,
              updatedAt: sql`now()`,
              ...(untold ? { undecryptedUntold: untoldAfter(untold) } : {}),
              // The phone never sent its first history: the member is told, instead of waiting for chats.
              ...(awaitsHistory(w)
                ? {
                    historyState: sql`case when ${messagingPersonal.historyState} = 'idle' then 'unavailable' else ${messagingPersonal.historyState} end`,
                  }
                : {}),
            })
            .where(eq(messagingPersonal.linkId, lease.linkId)),
        )
        .then(
          () => true,
          () => false,
        ));
    if (!wrote && untold) {
      if (owner) w.owner = owner;
      w.untold = untold;
      await this.#persistUntold(w);
    }
  }

  // --- Scope, history and readiness -------------------------------------------------------------------------------

  /** The stored scope goes to the running worker; with none running, a window opens and its `start` carries it. */
  async pushScope(ref: PersonalRef) {
    const w = this.#wins.get(ref.linkId);
    if (w && !w.closing) {
      this.#schedule(ref.linkId, w);
      if (!w.started) w.scopeDirty = true;
      else await this.#sendScope(w);
      return;
    }
    try {
      await this.#open(ref);
    } catch (error) {
      if (!(error instanceof PersonalBusy)) throw error;
      // At the cap the change waits for the next window, which a retried job opens.
      await this.#d.core.db.withTenant(userless(ref), (tx) =>
        requestPersonalSync(this.#d, tx, { ...ref, reason: "scope" }),
      );
    }
  }

  /**
   * Resolves once a window's worker has drained (opening one if needed, waiting for a free slot), and keeps it open
   * for another idle period. Rejects after `timeoutMs`, when access is withdrawn or the link cannot sync.
   */
  async ready(ref: PersonalRef, timeoutMs = 60_000) {
    const id = ref.linkId,
      deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const result = await this.#open(ref);
        if (result === "denied" || result === "skipped") throw unavailable();
        break;
      } catch (error) {
        if (!(error instanceof PersonalBusy) || Date.now() >= deadline) throw error;
        await sleep(Math.min(1000, deadline - Date.now()));
      }
    }
    while (this.#opening.has(id) && Date.now() < deadline) await sleep(25);
    const w = this.#wins.get(id);
    if (!w || w.closing) throw unavailable();
    if (w.drained) {
      await w.settled;
      this.#schedule(id, w);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(
        () => {
          w.waiters.delete(waiter);
          this.#schedule(id, w);
          reject(new PersonalNotCaughtUp());
        },
        Math.max(0, deadline - Date.now()),
      ).unref();
      w.waiters.add(waiter);
      clearTimeout(w.idle);
    });
  }

  /**
   * Older messages of newly allowed chats (`messaging_personal_chats.id`, the owner's own): 50 a page, one request
   * every `paceMs`, per chat until the oldest returned message is older than `history_days` or after 10 pages. Sets
   * `history_state` to `pending`, then `done` (or `unavailable` when the worker could fetch none of them).
   */
  async fetchHistory(ref: PersonalRef, chatIds: string[]): Promise<PersonalHistoryResult> {
    const target = await this.#historyTargets(ref, chatIds);
    if (!target) return "done";
    // ADR-0190: allowed chats without any known message cannot be asked; nothing is sent and nothing waits for them.
    if (!target.chats.length) return target.allowed ? "unavailable" : "done";
    await this.ready(ref, 60_000);
    const w = this.#wins.get(ref.linkId);
    if (!w || w.closing) throw unavailable();
    w.holds++;
    w.fetching++;
    clearTimeout(w.idle);
    try {
      const run = w.history.then(() => this.#fetchAll(w, target.chats, target.since));
      w.history = run.catch(() => {});
      const outcome = await run;
      await this.#d.core.db.withTenant(target.owner, (tx) =>
        tx
          .update(messagingPersonal)
          .set({ historyState: outcome, updatedAt: sql`now()` })
          .where(eq(messagingPersonal.linkId, ref.linkId)),
      );
      return outcome;
    } finally {
      w.holds--;
      w.fetching--;
      this.#schedule(ref.linkId, w);
    }
  }

  // --- Internals --------------------------------------------------------------------------------------------------

  /**
   * ADR-0190: while a window is open, what its worker saw so far (counts of fixed words, the same metadata as the
   * closing audit, cumulative), at most once per `progressMs` and only when the trace moved. Ids and counts only.
   */
  async #progress(w: Win) {
    if (w.closing || !w.progressDirty || Date.now() - w.progressAt < this.#opts.progressMs) return;
    w.progressAt = Date.now();
    w.progressDirty = false;
    const seconds = Math.max(0, Math.round((Date.now() - w.openedAt) / 1000));
    const metadata = {
      ...w.counts,
      seconds,
      trace: { ...w.trace },
      ...(Object.keys(w.ingest).length ? { ingest: { ...w.ingest } } : {}),
    };
    await this.#d.core.db.withTenant(userless(w.lease), (tx) =>
      this.#d.core.audit.record(tx, {
        action: "messaging.personal_window_progress",
        resourceType: "messaging_link",
        resourceId: w.lease.linkId,
        metadata,
      }),
    );
  }

  #end(linkId: string, w: Win) {
    this.#wins.delete(linkId);
    w.closing = true;
    clearTimeout(w.idle);
    clearTimeout(w.deadline);
    for (const waiter of w.waiters) waiter.reject(new PersonalWindowEnded());
    w.waiters.clear();
    w.page?.done();
  }

  #schedule(linkId: string, w: Win) {
    clearTimeout(w.idle);
    if (w.closing || !w.drained || w.holds > 0 || w.waiters.size > 0) return;
    const ms = awaitsHistory(w) ? Math.max(this.#opts.firstHistoryMs, this.#opts.idleMs) : this.#opts.idleMs;
    w.idle = setTimeout(() => void this.close(linkId).catch(() => {}), ms).unref();
  }

  async #open(ref: PersonalRef): Promise<PersonalSyncResult> {
    const id = ref.linkId;
    let reserved = false;
    try {
      const plan = await this.#d.core.db.withTenant(userless(ref), async (tx) => {
        const found = await lockLink(tx, id).catch(() => null);
        if (found?.mode !== "personal" || found.provider !== "whatsapp") return { kind: "skipped" as const };
        if (!(await personalLinkAllowed(this.#d, tx, found))) return { kind: "denied" as const };
        // WR-06: a window that is closing is not extended (its work would be lost with it): busy, so the job
        // retries, `ready` waits and a scope change is re-queued, and the next attempt opens a new window.
        const current = this.#wins.get(id);
        if (current?.closing) throw new PersonalBusy();
        if (current || this.#opening.has(id) || this.#hooks.running(id)) return { kind: "extended" as const };
        let l = found;
        if (l.writer) {
          // A live lease without a worker here is another writer finishing; an expired one is fenced first.
          if (l.leaseUntil && Date.parse(l.leaseUntil) > Date.now()) throw new PersonalBusy();
          l = await expirePersonalLease(this.#d, tx, l);
        }
        if (!syncableLink(l)) return { kind: "skipped" as const };
        // Check and reserve with no await in between: two jobs cannot both take the last slot.
        if (this.live() >= this.#opts.maxLive) throw new PersonalBusy();
        this.#opening.add(id);
        reserved = true;
        const lease = await acquireLease(tx, l, "syncing");
        return { kind: "open" as const, lease, revision: l.revision };
      });
      if (plan.kind === "denied") {
        if (this.#wins.has(id) || this.#hooks.running(id)) await this.close(id, "denied");
        return "denied";
      }
      if (plan.kind === "skipped") return "skipped";
      if (plan.kind === "extended") {
        this.extend(id);
        return "extended";
      }
      await this.#hooks.start(plan.lease, plan.revision);
      return "opened";
    } finally {
      if (reserved) this.#opening.delete(id);
    }
  }

  async #sendScope(w: Win) {
    w.scopeDirty = false;
    const id = w.lease.linkId;
    const [l] = await this.#d.core.db.withTenant(userless(w.lease), (tx) =>
      tx.select().from(messagingLinks).where(eq(messagingLinks.id, id)),
    );
    if (!l || w.closing) return;
    const reply = await this.#hooks.request(
      id,
      { kind: "scope", scope: await loadPersonalScope(this.#d.core, l) },
      5000,
    );
    if (reply?.kind !== "ack") throw unavailable();
  }

  async #owner(ref: PersonalRef) {
    const [l] = await this.#d.core.db.withTenant(userless(ref), (tx) =>
      tx.select().from(messagingLinks).where(eq(messagingLinks.id, ref.linkId)),
    );
    if (l?.mode !== "personal" || !l.ownerUserId) return null;
    return { link: l, owner: { organizationId: ref.organizationId, userId: l.ownerUserId } };
  }

  /**
   * The owner's allowed chats among `chatIds` that have a stored anchor, the most recently active first (at most
   * `PERSONAL_HISTORY_CHATS`), their ids and anchors opened from the seals, and the N-day boundary. When allowed
   * chats are there but none has an anchor, history is `unavailable` at once (ADR-0190).
   */
  async #historyTargets(ref: PersonalRef, chatIds: string[]) {
    const found = await this.#owner(ref);
    if (!found || !chatIds.length) return null;
    const { link: l, owner } = found;
    const { core } = this.#d;
    return core.db.withTenant(owner, async (tx) => {
      const [p] = await tx.select().from(messagingPersonal).where(eq(messagingPersonal.linkId, l.id));
      if (!p || p.scope === "none") return null;
      const rows = await tx
        .select()
        .from(messagingPersonalChats)
        .where(
          and(
            eq(messagingPersonalChats.linkId, l.id),
            inArray(messagingPersonalChats.id, chatIds.slice(0, 500)),
          ),
        );
      // The most recently active first, then in the caller's order: one chat's pages, then the next chat's.
      const order = new Map(chatIds.map((chatId, i) => [chatId, i]));
      const recent = (r: (typeof rows)[number]) => (r.lastAt ? Date.parse(r.lastAt) : 0);
      rows.sort((x, y) => recent(y) - recent(x) || (order.get(x.id) ?? 0) - (order.get(y.id) ?? 0));
      const chats: { jid: string; before: Anchor }[] = [];
      let allowed = 0;
      for (const row of rows) {
        if ((p.scope === "chosen" && !row.allowed) || !row.addressId) continue;
        allowed++;
        if (chats.length >= PERSONAL_HISTORY_CHATS) continue;
        const before = await openAnchor(tx, core, l, row);
        if (!before) continue;
        // The same binding as the ingest's seal (personal-ingest.ts addressBinding).
        const binding = {
          organizationId: l.organizationId,
          linkId: l.id,
          provider: l.provider,
          generation: 0,
          kind: "address",
          handle: row.handle,
        };
        const jid = PersonalJid.safeParse(
          await openRecord(tx, core, binding, row.addressId).catch(() => null),
        );
        if (jid.success) chats.push({ jid: jid.data, before });
      }
      if (chats.length || allowed)
        await tx
          .update(messagingPersonal)
          .set({ historyState: chats.length ? "pending" : "unavailable", updatedAt: sql`now()` })
          .where(eq(messagingPersonal.linkId, l.id));
      return { chats, allowed, since: Date.now() - p.historyDays * DAY, owner };
    });
  }

  async #fetchAll(
    w: Win,
    chats: { jid: string; before: Anchor }[],
    since: number,
  ): Promise<PersonalHistoryResult> {
    const id = w.lease.linkId;
    let fetched = 0;
    for (const { jid: chat, before: anchor } of chats) {
      let before: Anchor | undefined = anchor;
      let pages = 0;
      while (pages < PERSONAL_HISTORY_MAX_PAGES && !w.closing) {
        const wait = w.lastRequestAt + this.#opts.paceMs - Date.now();
        if (wait > 0) await sleep(wait);
        if (w.closing) break;
        w.lastRequestAt = Date.now();
        const page = this.#expectPage(w, chat);
        const reply = await this.#hooks
          .request(
            id,
            { kind: "fetch_history", chat, count: PERSONAL_HISTORY_PAGE, ...(before ? { before } : {}) },
            6000,
          )
          .catch(() => null);
        if (reply?.kind !== "ack") {
          // Not allowed in the worker, no anchor, or the phone refused: this chat has no (more) history.
          if (w.page?.chat === chat) w.page = undefined;
          break;
        }
        if (pages === 0) fetched++;
        pages++;
        const got = await page;
        if (!got?.items || !got.oldest || got.oldest.at < since) break;
        before = got.oldest;
      }
    }
    return fetched ? "done" : "unavailable";
  }

  #expectPage(w: Win, chat: string) {
    return new Promise<{ items: number; oldest?: Anchor } | null>((resolve) => {
      const timer = setTimeout(() => {
        if (w.page === page) w.page = undefined;
        resolve(null);
      }, this.#opts.historyWaitMs).unref();
      const page: Page = {
        chat,
        items: 0,
        done: () => {
          clearTimeout(timer);
          if (w.page === page) w.page = undefined;
          resolve({ items: page.items, ...(page.oldest ? { oldest: page.oldest } : {}) });
        },
      };
      w.page = page;
    });
  }

  /** A `history` sync of a link whose history is still pending: the allowed chats with no history yet. */
  async #resumeHistory(ref: PersonalRef) {
    const found = await this.#owner(ref);
    if (!found || this.fetching(ref.linkId)) return;
    const ids = await this.#d.core.db.withTenant(found.owner, async (tx) => {
      const [p] = await tx.select().from(messagingPersonal).where(eq(messagingPersonal.linkId, ref.linkId));
      if (p?.historyState !== "pending") return null;
      const rows = await tx
        .select({ id: messagingPersonalChats.id })
        .from(messagingPersonalChats)
        .where(
          and(
            eq(messagingPersonalChats.linkId, ref.linkId),
            p.scope === "chosen" ? eq(messagingPersonalChats.allowed, true) : undefined,
            isNotNull(messagingPersonalChats.anchorId),
            sql`not exists (select 1 from app.messaging_personal_messages m
                 where m.chat_id = ${messagingPersonalChats.id} and m.source = 'history')`,
          ),
        )
        .orderBy(desc(messagingPersonalChats.lastAt))
        .limit(PERSONAL_HISTORY_CHATS);
      if (!rows.length)
        await tx
          .update(messagingPersonal)
          .set({ historyState: "done", updatedAt: sql`now()` })
          .where(eq(messagingPersonal.linkId, ref.linkId));
      return rows.map((r) => r.id);
    });
    if (ids?.length) await this.fetchHistory(ref, ids);
  }
}
