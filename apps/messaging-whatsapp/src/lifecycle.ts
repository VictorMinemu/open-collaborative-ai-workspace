import { randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay, setImmediate as nextTurn } from "node:timers/promises";
import type {
  DirectText,
  MessagingCloseReason,
  MessagingFrame,
  MessagingLease,
  MessagingPermit,
  PersonalScope,
  PersonalTrace,
} from "@ocw/contracts";
import { messagingControl, PAIR_CODE_WINDOW_MS } from "@ocw/contracts";
import { createAuthState, type StateRpc } from "./auth-state";
import { fields, jid, observeIncoming } from "./incoming";
import { type ContactWatch, contactChats, contactWatch, readNames } from "./names";
import { self, sendDirectText } from "./outgoing";
import { trackDirect } from "./pending-direct";
import {
  chatFrames,
  forApi,
  historyFrames,
  PersonalFilter,
  pairingCode,
  personalFrames,
  sendPersonalText,
} from "./personal";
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
  /**
   * Phase 34: a member's own number. The org inbox omits it. `phone` asks for a pairing code instead of a QR; the
   * session takes it out of these options at once and drops it right after the one request.
   */
  personal?: { scope: PersonalScope; phone?: string; names?: true; frames?: 2 | 3 | 4; holdLive?: true };
  /** Tests only: how long a pairing waits for the phone's history before it asks for the names. */
  namesAfterMs?: number;
}
/** WhatsApp sends the first history within seconds of a link, or not at all. */
const NAMES_AFTER_MS = 45_000;
const TRACE_EVERY_MS = 1_000;
const ANCHORS_EVERY_MS = 2_000;
/** ADR-0201: how many undecrypted message ids a session remembers (the oldest go first). */
export const UNREADABLE_IDS = 2_000;
/** The release's stub for a message it could not decrypt (`WebMessageInfo.StubType.CIPHERTEXT`). */
const CIPHERTEXT_STUB = 2;
type Ticket = { outboxId: string; until: number };
export type WorkerSession = Awaited<ReturnType<typeof startSession>>;
export async function startSession(opts: SessionOptions) {
  const auth = await createAuthState(opts.provider, opts.store, opts.revision, opts.pairing, !!opts.personal);
  // Personal mode keeps the member's own messages and groups, filtered to the member's scope before any frame.
  const filter = opts.personal
    ? new PersonalFilter(opts.personal.scope, {}, { holdLive: opts.personal.holdLive })
    : undefined;
  const peer = makePeer(opts.provider, auth.state, opts.network, !!filter, {
    trace,
    historyLost,
    fromPhone,
    own: (id) => typeof id === "string" && self(peer).includes(id.replace(/:\d+@/, "@")),
    undecrypted,
  });
  const earlyPersonal: MessagingFrame[] = [];
  let phone = opts.pairing ? opts.personal?.phone : undefined;
  if (opts.personal) delete opts.personal.phone;
  const byCode = !!phone;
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
  // ADR-0180: a pairing whose phone sent no history, or a link without any name, asks WhatsApp for the names once.
  let names: "wanted" | "reading" | "done" = opts.pairing || opts.personal?.names ? "wanted" : "done";
  let namesDue = false;
  let namesTimer: NodeJS.Timeout | undefined,
    traceTimer: NodeJS.Timeout | undefined,
    anchorTimer: NodeJS.Timeout | undefined;
  // ADR-0190: the contacts' collector outlives the first read until contacts came (the phone's key may come late).
  let contacts: ContactWatch | undefined;
  const traced = new Map<PersonalTrace, number>();
  // ADR-0201: ids of incoming messages this session could not decrypt, in memory only and bounded, so one its sender
  // sent again and that then decrypted is counted as recovered. No id leaves the worker.
  const unreadable = new Set<string>();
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
    phone = undefined;
    attempt++;
    revoke();
    processing.close();
    clearTimeout(syncTimer);
    clearTimeout(namesTimer);
    clearTimeout(traceTimer);
    clearTimeout(anchorTimer);
    contacts?.close();
    // ADR-0201: held messages live only as long as this session: a close, a disconnect or a new owner ends it.
    filter?.wipe();
    peer.ws.off("frame", seePhone);
    phoneIds.clear();
    unreadable.clear();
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
  // The ids of the peer messages (history notices and keys) of the member's own phone, read from the frame itself.
  // They are random and end-to-end between the member's devices, so nobody else's message can carry one.
  const phoneIds = new Set<string>();
  function seePhone(frame: unknown) {
    const { tag, attrs } = fields(frame);
    const { id, from, category } = fields(attrs);
    if (tag !== "message" || category !== "peer" || typeof from !== "string" || typeof id !== "string")
      return;
    const origin = jid(from.replace(/:\d+@/, "@"));
    if (!origin || !self(peer).includes(origin) || !/^[A-Za-z0-9_.:-]{8,128}$/.test(id)) return;
    const [oldest] = phoneIds;
    if (phoneIds.size >= 256 && oldest !== undefined) phoneIds.delete(oldest);
    phoneIds.add(id);
  }
  if (filter) peer.ws.prependListener("frame", seePhone);
  function fromPhone(line: string) {
    for (const id of phoneIds) if (line.includes(` id='${id}'`)) return phoneIds.delete(id);
    return false;
  }
  function undecrypted(key: unknown) {
    const { id } = fields(key);
    if (!filter || stopped || typeof id !== "string" || !/^[A-Za-z0-9_.:-]{8,128}$/.test(id)) return;
    const [oldest] = unreadable;
    if (unreadable.size >= UNREADABLE_IDS && oldest !== undefined) unreadable.delete(oldest);
    unreadable.add(id);
  }
  /** ADR-0201: rows of a batch that carry a message this session could not decrypt before. */
  function recovered(messages: unknown[]) {
    if (!unreadable.size) return;
    for (const row of messages) {
      const m = fields(row);
      const { id } = fields(m.key);
      if (typeof id !== "string" || !unreadable.has(id)) continue;
      if (m.message == null || m.messageStubType === CIPHERTEXT_STUB) continue;
      unreadable.delete(id);
      trace("undecrypted_recovered");
    }
  }
  /** Counts of fixed words, sent together so that a busy phone does not become a stream of frames. */
  function trace(event: PersonalTrace, n = 1) {
    if (!filter || stopped || n < 1) return;
    traced.set(event, Math.min(1_000_000, (traced.get(event) ?? 0) + n));
    traceTimer ??= setTimeout(() => void sendTrace(), TRACE_EVERY_MS).unref();
  }
  /** ADR-0190: the newest message of each chat, without text, a moment after it moved. */
  function moved() {
    if (!filter || stopped) return;
    anchorTimer ??= setTimeout(sendAnchors, ANCHORS_EVERY_MS).unref();
  }
  function sendAnchors() {
    anchorTimer = undefined;
    if (!filter || stopped) return;
    const items = filter.takeAnchors();
    if (!items.length) return;
    trace("anchors", items.length);
    const frames: MessagingFrame[] = [];
    for (let i = 0; i < items.length; i += 100)
      frames.push({ kind: "anchors", items: items.slice(i, i + 100) });
    queue(() => emitPersonal(frames));
  }
  /** Sends the counts so far; resolves once the API took them (a failed send is only a lost count). */
  async function sendTrace() {
    clearTimeout(traceTimer);
    traceTimer = undefined;
    if (!verified || !active() || !traced.size) return;
    const counts = Object.fromEntries(traced);
    traced.clear();
    const frame = forApi({ kind: "trace", counts }, opts.personal?.frames);
    if (frame) await opts.emit(frame).catch(() => {});
  }
  /** A history with chats was refused, or could not be downloaded or read. WhatsApp does not send it again. */
  function historyLost() {
    if (!filter || stopped) return;
    if (opts.pairing && names !== "done") return fillNames();
    if (opts.pairing) return;
    queue(() => emitPersonal([{ kind: "history_done", chats: 0, messages: 0, unavailable: true }]));
  }
  function fillNames() {
    if (!filter || stopped || names !== "wanted") return;
    if (!verified) {
      namesDue = true;
      return;
    }
    names = "reading";
    clearTimeout(namesTimer);
    const own = self(peer);
    const watch = contactWatch(peer, opts.provider.proto, opts.network, (rows) => {
      // The phone's key came after the first read: the release read the collection again by itself.
      const found = contactChats(filter, rows, own);
      watch.close();
      if (contacts === watch) contacts = undefined;
      if (!found.length || stopped) return;
      trace("contacts", found.length);
      queue(() => emitPersonal(chatFrames(found)));
    });
    contacts = watch;
    // Never on the event queue: these questions wait for WhatsApp, and messages must not wait for them.
    void readNames(peer, watch, filter, own, active)
      .then((found) => {
        // A history that arrived meanwhile already brought the chats, and it told the API so.
        const told = names === "done";
        names = "done";
        // Contacts came: nothing to wait for. None: the collector stays for the rest of the session.
        if (found.contacts) {
          watch.close();
          if (contacts === watch) contacts = undefined;
        }
        trace("contacts", found.contacts);
        trace("groups", found.groups);
        if (found.groupsFailed) trace("groups_failed");
        const frames: MessagingFrame[] = chatFrames(found.chats);
        if (opts.pairing && !told)
          frames.push({ kind: "history_done", chats: found.chats.length, messages: 0, unavailable: true });
        if (frames.length) queue(() => emitPersonal(frames));
      })
      .catch(() => {
        names = "done";
      });
  }
  function boundedSync() {
    clearTimeout(syncTimer);
    const window = opts.pairing ? (byCode ? PAIR_CODE_WINDOW_MS : 85000) : 60000;
    syncTimer = setTimeout(() => void stop(false, "sync"), window).unref();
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
        // ADR-0201: the counts (messages that could not be decrypted among them) reach the API before `drained`, so
        // an answer that waited for the drain knows them.
        if (filter) await sendTrace();
        await opts.emit({ kind: "drained" });
        if (verified && barrier && active()) {
          drained = true;
          clearTimeout(syncTimer);
          clearTimeout(namesTimer);
          if (filter && names === "wanted")
            namesTimer = setTimeout(
              fillNames,
              opts.pairing ? (opts.namesAfterMs ?? NAMES_AFTER_MS) : 0,
            ).unref();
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
    for (const frame of frames) {
      const sent = forApi(frame, opts.personal?.frames);
      if (sent) await opts.emit(sent);
    }
  }
  listen("messaging-history.set", (data) => {
    // Org mode ignores every contact, conversation and message in history. Protocol mappings
    // can settle a pending refusal even when no subsequent direct text arrives.
    const pairs = fields(data).lidPnMappings;
    if (Array.isArray(pairs)) mappings(pairs);
    if (!filter) return;
    // Mappings first, so every item of this set already carries its sender's other id.
    const result = filter.history(data, aliases, trace);
    if (!result) return;
    trace("history_set");
    moved();
    if (result.chats.length) {
      names = "done";
      clearTimeout(namesTimer);
    }
    const frames = historyFrames(result);
    queue(async () => {
      await emitPersonal(frames);
    });
  });
  // The release only logs a failed archive download, so without this the member waits for chats that never come.
  opts.network.onArchiveFailure(historyLost);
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
      trace("messages", batch.messages.length);
      recovered(batch.messages);
      const found = filter.observe(batch, drained && !offline, aliases, trace);
      moved();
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
        if (byCode) {
          // The QR event is the provider's signal that it can take a code request (Baileys 7.1.0 docs). Ask once;
          // never show the QR. The number leaves memory here: only the request itself carries it.
          const number = phone;
          phone = undefined;
          if (number) {
            const value = await peer.requestPairingCode(number, pairingCode());
            if (!/^[0-9A-HJKMNP-TV-Z]{8}$/.test(value)) throw new Error("Unexpected pairing code");
            await opts.emit({ kind: "code", value });
            boundedSync();
          }
        } else await opts.emit({ kind: "qr", value: event.qr });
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
        for (const frame of earlyPersonal.splice(0)) {
          const sent = forApi(frame, opts.personal?.frames);
          if (sent) await opts.emit(sent);
        }
        void sendTrace();
        if (namesDue) fillNames();
      }
      if (event.receivedPendingNotifications === true) barrier = true;
      checkDrain();
    });
  });
  function consume(id: string, outboxId: unknown) {
    const ticket = tickets.get(id);
    tickets.delete(id);
    return (
      !!ticket &&
      ticket.outboxId === outboxId &&
      ticket.until > Date.now() &&
      active() &&
      verified &&
      drained &&
      !processing.waiting() &&
      !peer.ev.isBuffering?.() &&
      !pending
    );
  }
  connect();
  return {
    flush,
    stop,
    personal: !!filter,
    /** How many messages the filter holds in memory now (ADR-0190, ADR-0201): a count, never which. */
    held: () => filter?.held ?? 0,
    /** A new scope from the API replaces the live filter at once. */
    setScope(next: PersonalScope) {
      if (!filter) return false;
      filter.setScope(next);
      // ADR-0190: the held history of the chats the member just allowed leaves now, the rest stays in memory.
      const released = filter.release();
      // ADR-0201: at a never-chosen link's first choice, the live messages of chats left out are deleted (a count).
      const discarded = filter.takeDiscarded();
      if (discarded) trace("discarded_live", discarded);
      if (released.length) {
        trace("released", released.length);
        queue(() => emitPersonal(personalFrames(released)));
      }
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
      return sendDirectText(peer, opts.scope, permit, () => consume(id, permit.outboxId));
    },
    /** Phase 34: one approved message to a personal chat (groups included). Never in org mode. */
    async personalSend(id: string, permit: unknown) {
      const outboxId = fields(permit).outboxId;
      if (!filter) {
        tickets.delete(id);
        return "refused" as const;
      }
      const outcome = await sendPersonalText(
        peer,
        opts.scope,
        permit,
        (chat) => !!filter.allowed(chat, aliases.get(chat)),
        () => consume(id, outboxId),
      );
      const providerId = fields(permit).providerId;
      if (outcome === "submitted" && typeof providerId === "string") {
        if (personalSent.size >= 256) personalSent.clear();
        personalSent.add(providerId);
      }
      return outcome;
    },
    /**
     * Phase 34: ask the phone for up to 50 messages older than `before` (or the chat's in-memory anchor). The result
     * comes back as ON_DEMAND history through the same filter. Not allowed, no anchor or a failed request: unavailable.
     */
    async fetchHistory(
      f: Pick<Extract<MessagingFrame, { kind: "fetch_history" }>, "chat" | "count" | "before">,
    ) {
      const unavailable = { kind: "history_done", chats: 0, messages: 0, unavailable: true } as const;
      if (!filter || !active() || !verified || filter.allowed(f.chat) !== f.chat) return unavailable;
      const known = filter.anchors.get(f.chat);
      const anchor = f.before ? { remoteJid: known?.remoteJid ?? f.chat, ...f.before } : known;
      if (!anchor) return unavailable;
      try {
        await peer.fetchMessageHistory(
          Math.min(50, Math.max(1, f.count)),
          { remoteJid: anchor.remoteJid, fromMe: anchor.fromMe, id: anchor.id },
          anchor.at,
        );
      } catch {
        return unavailable;
      }
      return { kind: "ack" } as const;
    },
  };
}
