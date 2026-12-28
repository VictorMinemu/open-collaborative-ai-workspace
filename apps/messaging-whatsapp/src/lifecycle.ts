import { randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay, setImmediate as nextTurn } from "node:timers/promises";
import type {
  DirectText,
  MessagingCloseReason,
  MessagingFrame,
  MessagingLease,
  MessagingPermit,
  PersonalScope,
} from "@ocw/contracts";
import { messagingControl } from "@ocw/contracts";
import { createAuthState, type StateRpc } from "./auth-state";
import { fields, jid, observeIncoming } from "./incoming";
import { self, sendDirectText } from "./outgoing";
import { trackDirect } from "./pending-direct";
import { chatFrames, historyFrames, PersonalFilter, personalFrames } from "./personal";
import { type Candidate, type EventName, makePeer } from "./socket";
import type { Transport } from "./transport";

interface SessionOptions {
  provider: Candidate;
  network: Transport;
  scope: MessagingLease;
  revision: number;
  pairing: boolean;
  store: StateRpc;
  live: () => boolean;
  emit: (frame: MessagingFrame) => Promise<void>;
  close: (reason: MessagingCloseReason) => void;
  pause?: (ms: number) => Promise<void>;
  /** Phase 34: a member's own number. The org inbox omits it. */
  personal?: { scope: PersonalScope };
}
type Ticket = { outboxId: string; until: number };
export type WorkerSession = Awaited<ReturnType<typeof startSession>>;
export async function startSession(opts: SessionOptions) {
  const auth = await createAuthState(opts.provider, opts.store, opts.revision, opts.pairing);
  // Personal mode keeps the member's own messages and groups, filtered to the member's scope before any frame.
  const filter = opts.personal ? new PersonalFilter(opts.personal.scope) : undefined;
  const peer = makePeer(opts.provider, auth.state, opts.network, !!filter);
  const earlyPersonal: MessagingFrame[] = [];
  const aliases = new Map<string, string>(),
    tickets = new Map<string, Ticket>();
  const early: DirectText[] = [];
  type Mapping = Extract<MessagingFrame, { kind: "mapping" }>;
  const earlyMappings: Mapping[] = [];
  const listeners = new Map<EventName, (e: unknown) => void>();
  let stopped = false,
    verified = false,
    drained = false,
    barrier = false,
    serial = Promise.resolve();
  let retries = 0,
    pairedRestarts = 0,
    attempt = 0,
    version = 0,
    pending = 0;
  let syncTimer: NodeJS.Timeout | undefined;
  let shutdown: Promise<boolean> | undefined;
  function revoke() {
    version++;
    tickets.clear();
  }
  function listen(name: EventName, fn: (data: unknown) => void) {
    listeners.set(name, fn);
    peer.ev.on(name, fn);
  }
  function active() {
    return !stopped && opts.live() && auth.healthy();
  }
  const processing = trackDirect(peer, revoke, () => void stop(false, "sync"));
  function stop(revokeRemote: boolean, reason?: MessagingCloseReason) {
    if (shutdown) return shutdown;
    stopped = true;
    attempt++;
    revoke();
    processing.close();
    clearTimeout(syncTimer);
    for (const [name, fn] of listeners) peer.ev.off(name, fn);
    listeners.clear();
    aliases.clear();
    early.length = 0;
    earlyMappings.length = 0;
    earlyPersonal.length = 0;
    shutdown = (async () => {
      let revoked = false;
      try {
        await auth.flush();
        if (revokeRemote) {
          await peer.logout();
          revoked = true;
        } else if (!reason) await peer.disconnect();
      } catch {
        /* Local teardown is unconditional. */
      } finally {
        await peer.destroy().catch(() => {});
        await opts.network.close().catch(() => {});
        if (reason) opts.close(reason);
      }
      return revoked;
    })();
    return shutdown;
  }
  function boundedSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => void stop(false, "sync"), opts.pairing ? 85000 : 60000).unref();
  }
  function connect() {
    if (!active()) return void stop(false, "lost");
    const current = ++attempt;
    boundedSync();
    // The release resolves connect() only after login. Blocking the control
    // channel or event queue here would also block cancellation and pairing.
    // A close notification owns its failure, including a required 515 restart.
    const failed = () => {
      if (!stopped && attempt === current) void stop(false, "offline");
    };
    try {
      void peer.connect().catch(failed);
    } catch {
      failed();
    }
  }
  function queue(fn: () => Promise<void>) {
    if (stopped) return;
    if (++pending > 256) {
      void stop(false, "sync");
      return;
    }
    serial = serial
      .then(async () => {
        if (!active()) {
          await stop(false, "auth");
          return;
        }
        await fn();
      })
      .catch(async () => {
        await stop(false, "auth");
      })
      .finally(() => {
        pending--;
      });
  }
  async function flush() {
    for (;;) {
      const current = serial;
      await current;
      if (serial === current) break;
    }
    if (shutdown) await shutdown;
    else await auth.flush();
  }
  function checkDrain() {
    if (!verified || !barrier || drained || !active() || processing.waiting()) return;
    const before = version;
    queue(async () => {
      // The socket may flush buffered upserts after announcing pending notifications.
      await nextTurn();
      while (verified && barrier && !drained && active() && before === version) {
        // Baileys can defer its buffered flush to a timer after the offline
        // notification. The independent sync deadline bounds this wait.
        if (peer.ev.isBuffering?.()) {
          await delay(20);
          continue;
        }
        await auth.flush();
        if (!active() || before !== version || processing.waiting()) return;
        if (peer.ev.isBuffering?.()) continue;
        await opts.emit({ kind: "drained" });
        if (verified && barrier && active()) {
          drained = true;
          clearTimeout(syncTimer);
        }
        return;
      }
    });
  }
  listen("creds.update", (data) => {
    revoke();
    const saving = auth.patch(data);
    void saving.catch(() => stop(false, "auth"));
    queue(async () => {
      await saving;
      checkDrain();
    });
  });
  // Personal mode keeps the pn/lid mappings in memory only: they name every contact of the member, so they never
  // leave as frames. Items carry the mapping of their own sender (participant and participantAlias).
  function remember(rows: unknown[]) {
    const own = self(peer);
    for (const row of rows.slice(0, 50000)) {
      const { lid, pn } = fields(row);
      const a = jid(lid),
        b = jid(pn);
      if (!a?.endsWith("@lid") || !b?.endsWith("@s.whatsapp.net") || own.includes(a) || own.includes(b))
        continue;
      if (aliases.size >= 65536 && !aliases.has(a)) return;
      aliases.set(a, b);
      aliases.set(b, a);
    }
  }
  function mappings(rows: unknown[]) {
    if (!rows.length) return;
    revoke();
    if (filter) return remember(rows);
    if (rows.length > 4096) {
      void stop(false, "sync");
      return;
    }
    const updates: Mapping[] = [];
    const own = self(peer);
    for (const row of rows) {
      const { lid, pn } = fields(row);
      const a = jid(lid),
        b = jid(pn);
      if (!a?.endsWith("@lid") || !b?.endsWith("@s.whatsapp.net") || own.includes(a) || own.includes(b))
        continue;
      if (aliases.get(a) === b && aliases.get(b) === a) continue;
      if (aliases.size >= 8192) {
        void stop(false, "sync");
        return;
      }
      aliases.set(a, b);
      aliases.set(b, a);
      updates.push({ kind: "mapping", lid: a, pn: b });
    }
    queue(async () => {
      if (!verified) {
        if (earlyMappings.length + updates.length > 4096) return void (await stop(false, "sync"));
        earlyMappings.push(...updates);
        return;
      }
      for (const item of updates) await opts.emit(item);
      checkDrain();
    });
  }
  listen("lid-mapping.update", (data) => mappings([data]));
  async function emitPersonal(frames: MessagingFrame[]) {
    if (!verified) {
      if (earlyPersonal.length + frames.length > 1024) return void (await stop(false, "sync"));
      earlyPersonal.push(...frames);
      return;
    }
    for (const frame of frames) await opts.emit(frame);
  }
  listen("messaging-history.set", (data) => {
    // Org mode ignores every contact, conversation and message in history. Protocol mappings
    // can settle a pending refusal even when no subsequent direct text arrives.
    const pairs = fields(data).lidPnMappings;
    if (Array.isArray(pairs)) mappings(pairs);
    if (!filter) return;
    // Mappings first, so every item of this set already carries its sender's other id.
    const result = filter.history(data, aliases);
    if (!result) return;
    const frames = historyFrames(result);
    queue(async () => {
      await emitPersonal(frames);
    });
  });
  async function publish(items: DirectText[]) {
    // Negative controls take precedence across all fragments of the same provider event.
    const negative = (text: string) => {
      const control = messagingControl(text);
      return control === "baja" || control === "persona";
    };
    items.sort((a, b) => Number(negative(b.text)) - Number(negative(a.text)));
    for (let i = 0; i < items.length; i += 32)
      await opts.emit({
        kind: "direct",
        items: items.slice(i, i + 32),
        ...(i + 32 < items.length ? { more: true as const } : {}),
      });
  }
  listen("messages.upsert", (data) => {
    revoke();
    const batch = fields(data);
    if (!Array.isArray(batch.messages) || batch.messages.length > 4096) {
      void stop(false, "sync");
      return;
    }
    const offline =
      (batch.type === "append" || batch.type === "notify") && processing.decoded(batch.messages);
    if (filter) {
      const found = filter.observe(batch, drained && !offline, aliases);
      const frames = [...chatFrames(filter.takeFresh()), ...personalFrames(found)];
      if (!frames.length) return void checkDrain();
      queue(async () => {
        await emitPersonal(frames);
        checkDrain();
      });
      return;
    }
    const items = observeIncoming(batch, drained && !offline, aliases, self(peer));
    if (!items.length) {
      checkDrain();
      return;
    }
    queue(async () => {
      if (!verified) {
        if (early.length + items.length > 256) {
          await stop(false, "sync");
          return;
        }
        early.push(...items.map((item) => ({ ...item, source: "offline" as const })));
        return;
      }
      await publish(items);
      checkDrain();
    });
  });
  // Personal mode reports delivery only for its own approved sends: other receipts name chats outside the scope.
  const personalSent = new Set<string>();
  function receipts(data: unknown, delivered: (e: Record<string, unknown>) => boolean) {
    if (!Array.isArray(data) || !verified) return;
    for (const row of data) {
      const r = fields(row),
        k = fields(r.key),
        peer = jid(k.remoteJid),
        id = k.id;
      if (filter && !(typeof id === "string" && personalSent.has(id))) continue;
      if (k.fromMe === true && peer && typeof id === "string" && /^[A-F0-9]{32}$/.test(id) && delivered(r)) {
        queue(() => opts.emit({ kind: "receipt", peer, providerId: id }));
      }
    }
  }
  listen("messages.update", (v) => receipts(v, (e) => [3, 4, 5].includes(Number(fields(e.update).status))));
  listen("message-receipt.update", (v) =>
    receipts(v, (e) => {
      const r = fields(e.receipt);
      return r.userJid === fields(e.key).remoteJid && !!(r.receiptTimestamp || r.readTimestamp);
    }),
  );
  listen("connection.update", (data) => {
    const event = fields(data);
    if (!event.connection && !event.qr && event.receivedPendingNotifications === undefined) return;
    revoke();
    if (event.connection === "close") attempt++;
    if (event.connection === "close" || event.connection === "connecting") {
      verified = false;
      drained = false;
      barrier = false;
    }
    queue(async () => {
      if (typeof event.qr === "string") {
        if (!opts.pairing || verified) {
          await stop(false, "logout");
          return;
        }
        await opts.emit({ kind: "qr", value: event.qr });
      }
      if (event.connection === "close") {
        verified = drained = barrier = false;
        const last = fields(event.lastDisconnect);
        const status = Number(fields(fields(last.error).output).statusCode);
        if (status === 401 || status === 403) {
          await stop(false, "logout");
          return;
        }
        if (status === 440) {
          await stop(false, "replaced");
          return;
        }
        if ([411, 500].includes(status) || last.initiatedBy === "local") {
          await stop(false, "auth");
          return;
        }
        if (processing.waiting()) {
          await stop(false, "sync");
          return;
        }
        if (status === 515 ? ++pairedRestarts > 2 : ++retries > 4) {
          await stop(false, "offline");
          return;
        }
        await opts.emit({ kind: "syncing" });
        await auth.flush();
        await (opts.pause ?? delay)(
          status === 515 ? 200 : Math.min(8000, 2 ** retries * 300) + randomInt(400),
        );
        if (!active()) {
          await stop(false, "lost");
          return;
        }
        connect();
        return;
      }
      if (event.connection === "open") {
        const identity = self(peer)
          .find((id) => id.endsWith("@s.whatsapp.net"))
          ?.split("@")[0];
        if (!identity) throw new Error("No verified identity");
        await auth.flush();
        await opts.emit({ kind: "identity", identity });
        verified = true;
        if (early.length) await publish(early.splice(0));
        for (const item of earlyMappings.splice(0)) await opts.emit(item);
        for (const frame of earlyPersonal.splice(0)) await opts.emit(frame);
      }
      if (event.receivedPendingNotifications === true) barrier = true;
      checkDrain();
    });
  });
  connect();
  return {
    flush,
    stop,
    personal: !!filter,
    /** A new scope from the API replaces the live filter at once. */
    setScope(next: PersonalScope) {
      if (!filter) return false;
      filter.setScope(next);
      return true;
    },
    async prepare(outboxId: string) {
      if (!active()) return null;
      await flush();
      if (
        !active() ||
        !verified ||
        !drained ||
        pending > 0 ||
        processing.waiting() ||
        peer.ev.isBuffering?.()
      )
        return null;
      for (const [id, t] of tickets) if (t.until <= Date.now()) tickets.delete(id);
      if (tickets.size >= 16 || [...tickets.values()].some((t) => t.outboxId === outboxId)) return null;
      const id = randomUUID();
      tickets.set(id, { outboxId, until: Date.now() + 5000 });
      return id;
    },
    async send(id: string, permit: MessagingPermit) {
      return sendDirectText(peer, opts.scope, permit, () => {
        const ticket = tickets.get(id);
        tickets.delete(id);
        return (
          !!ticket &&
          ticket.outboxId === permit.outboxId &&
          ticket.until > Date.now() &&
          active() &&
          verified &&
          drained &&
          !processing.waiting() &&
          !peer.ev.isBuffering?.() &&
          !pending
        );
      });
    },
  };
}
