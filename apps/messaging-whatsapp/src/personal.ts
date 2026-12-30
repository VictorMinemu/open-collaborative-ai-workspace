import { randomInt } from "node:crypto";
import {
  type MessagingFrame,
  MessagingJid,
  type MessagingLease,
  PERSONAL_KINDS_V1,
  PERSONAL_TRACE_V1,
  PERSONAL_TRACE_V2,
  PERSONAL_TRACE_V3,
  PersonalAnchor,
  PersonalChat,
  PersonalJid,
  type PersonalNameSource,
  PersonalPermit,
  PersonalScope,
  PersonalText,
  type PersonalTrace,
} from "@ocw/contracts";
import { fields } from "./incoming";
import { self } from "./outgoing";
import type { Peer } from "./socket";

// Phase 34 (D-01, D-02): a member's own linked WhatsApp. The org inbox drops the member's own messages and groups;
// personal mode keeps both, but only for chats in the member's scope and newer than its window. Everything else is
// dropped here, in memory, before any frame leaves the worker. Chat names are the one exception: the picker needs them
// in every mode, so they leave without any message text.

/** HistorySyncType values of the pinned 7.1.0 protobuf: INITIAL_BOOTSTRAP, RECENT and ON_DEMAND. */
export const PERSONAL_SYNC_TYPES: readonly number[] = [0, 3, 6];
export const ON_DEMAND = 6;
const FRAME = 100,
  PER_CHAT = 500,
  PER_SET = 10_000,
  CHATS = 5_000,
  ANCHORS = 10_000,
  // ADR-0190: the history of chats not allowed yet waits in memory for the member's choice, never past the session.
  HELD = 20_000,
  HELD_CHARS = 8 * 1024 * 1024,
  // Deletes and edits of chats not allowed yet whose message is not held (yet): a later history page must not bring
  // the old text back.
  LATE = 2_000,
  LATE_CHARS = 1024 * 1024;
/** One delete (`gone`) or the last edit of one message, kept under every key the message is known by. */
type Late = { gone: boolean; kind: Item["kind"]; text: string; keys: Set<string> };
export type FilterLimits = { heldChars: number; late: number; lateChars: number };
export type Anchor = { remoteJid: string; id: string; fromMe: boolean; at: number };
type Source = PersonalText["source"];
type Item = PersonalText;
export type HistoryResult = { chats: PersonalChat[]; items: Item[]; syncType: number };

function personalJid(value: unknown) {
  return typeof value === "string" ? PersonalJid.safeParse(value.replace(/:\d+@/, "@")).data : undefined;
}
function contactJid(value: unknown) {
  return typeof value === "string" ? MessagingJid.safeParse(value.replace(/:\d+@/, "@")).data : undefined;
}
function seconds(value: unknown) {
  if (
    typeof value !== "number" &&
    typeof value !== "string" &&
    typeof value !== "bigint" &&
    !Object.hasOwn(fields(value), "low")
  )
    return 0;
  const s = String(value);
  return /^[1-9]\d{8,11}$/.test(s) ? Number(s) * 1000 : 0;
}
/** Clip by code points and drop NUL and other C0 controls except tab and newline. */
function clip(value: unknown, max: number) {
  if (typeof value !== "string") return undefined;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes
  const clean = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").toWellFormed();
  let out = "";
  for (const ch of clean) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}
type Content = { kind: Item["kind"]; text: string };
/** Why a decrypted message was not kept, as a fixed word (ADR-0190). */
type Note = (word: PersonalTrace) => void;
const quiet: Note = () => {};
function unwrap(message: unknown) {
  let body = fields(message);
  for (let i = 0; i < 4; i++) {
    const next =
      body.ephemeralMessage ??
      body.documentWithCaptionMessage ??
      body.deviceSentMessage ??
      body.editedMessage;
    if (!next) break;
    body = fields(fields(next).message);
  }
  return body;
}
function content(message: unknown): Content | undefined {
  const body = unwrap(message);
  // View-once media stays on the phone by design: never forward even its caption.
  if (body.viewOnceMessage || body.viewOnceMessageV2 || body.viewOnceMessageV2Extension) return;
  const text = (value: unknown) => clip(value, 4096) ?? "";
  if (typeof body.conversation === "string") return { kind: "text", text: text(body.conversation) };
  const ext = fields(body.extendedTextMessage);
  // Only the member's or sender's own text: never the nested quote or a link preview.
  if (typeof ext.text === "string") return { kind: "text", text: text(ext.text) };
  if (body.imageMessage) return { kind: "photo", text: text(fields(body.imageMessage).caption) };
  if (body.videoMessage) return { kind: "video", text: text(fields(body.videoMessage).caption) };
  if (body.documentMessage) return { kind: "file", text: text(fields(body.documentMessage).caption) };
  if (body.ptvMessage) return { kind: "video", text: "" };
  // ADR-0190: kept by kind without any content, so the agent can say a voice note or a sticker came.
  if (body.audioMessage) return { kind: "audio", text: "" };
  if (body.stickerMessage) return { kind: "sticker", text: "" };
  if (
    body.contactMessage ||
    body.contactsArrayMessage ||
    body.locationMessage ||
    body.liveLocationMessage ||
    body.pollCreationMessage ||
    body.pollCreationMessageV2 ||
    body.pollCreationMessageV3 ||
    body.eventMessage
  )
    return { kind: "other", text: "" };
}

export class PersonalFilter {
  #scope: PersonalScope;
  #chats: ReadonlySet<string>;
  /** In memory only: the newest key and timestamp per chat, the anchor for an on-demand history request. */
  readonly anchors = new Map<string, Anchor>();
  /** Chats whose anchor moved since the API last heard of it (ADR-0190). */
  #moved = new Set<string>();
  #fresh = new Map<string, PersonalChat>();
  /**
   * History of chats outside the scope, in memory only, until the member allows them or the session ends (ADR-0190).
   * ADR-0201: on a link whose chats were never chosen (`holdLive`), also the live messages of every chat, only until
   * that first choice: then the chosen chats' messages leave and every other live message is deleted.
   */
  #held: { m: Item; keys: string[]; live: boolean }[] = [];
  #heldChars = 0;
  /** Deletes and edits already seen, by message key; `#lateOrder` is oldest first, `#lateChars` its edit text. */
  #late = new Map<string, Late>();
  #lateOrder = new Set<Late>();
  #lateChars = 0;
  #limits: FilterLimits;
  /** ADR-0201: this link's chats were never chosen, so live messages are held until the first choice. */
  #holdLive: boolean;
  /** Live messages deleted at the first choice (their chats were not chosen), until `takeDiscarded`. */
  #discarded = 0;
  constructor(scope: PersonalScope, limits: Partial<FilterLimits> = {}, opts: { holdLive?: boolean } = {}) {
    this.#scope = PersonalScope.parse(scope);
    this.#chats = new Set(this.#scope.chats);
    this.#limits = { heldChars: HELD_CHARS, late: LATE, lateChars: LATE_CHARS, ...limits };
    this.#holdLive = !!opts.holdLive;
  }
  get scope() {
    return this.#scope;
  }
  /** A scope from the API. The first one a never-chosen link gets is its first choice: live holding ends (ADR-0201). */
  setScope(scope: PersonalScope) {
    this.#scope = PersonalScope.parse(scope);
    this.#chats = new Set(this.#scope.chats);
    this.#holdLive = false;
  }
  /** How many messages are held in memory now: a count, never which. */
  get held() {
    return this.#held.length;
  }
  /** How many held live messages the first choice deleted since the last call (a count, never which). */
  takeDiscarded() {
    const n = this.#discarded;
    this.#discarded = 0;
    return n;
  }
  /** Forgets every held message and every remembered edit or delete: the session is ending (ADR-0201). */
  wipe() {
    this.#held = [];
    this.#heldChars = 0;
    this.#late.clear();
    this.#lateOrder.clear();
    this.#lateChars = 0;
  }
  /** The id under which the scope allows this chat (the chat itself or its other id), else undefined. */
  allowed(chat: string, alias?: string) {
    if (this.#scope.mode === "none") return;
    if (this.#scope.mode === "all") return chat;
    if (this.#chats.has(chat)) return chat;
    if (alias && this.#chats.has(alias)) return alias;
  }
  accept(item: Item) {
    return this.allowed(item.chat) === item.chat && item.at >= this.#scope.since;
  }
  #anchor(remoteJid: string, alias: string | undefined, a: Anchor) {
    for (const chat of alias ? [remoteJid, alias] : [remoteJid]) {
      const known = this.anchors.get(chat);
      if (known && known.at >= a.at) continue;
      if (!known && this.anchors.size >= ANCHORS) continue;
      this.anchors.set(chat, a);
      if (chat === remoteJid) this.#moved.add(chat);
    }
  }
  /** The anchors that moved, without any text (ADR-0190). */
  takeAnchors(): PersonalAnchor[] {
    const out: PersonalAnchor[] = [];
    for (const chat of this.#moved) {
      const a = this.anchors.get(chat);
      const parsed = a && PersonalAnchor.safeParse({ chat, id: a.id, fromMe: a.fromMe, at: a.at });
      if (parsed?.success) out.push(parsed.data);
    }
    this.#moved.clear();
    return out;
  }
  /**
   * A new scope: the held history of the chats it now allows, inside the window (ADR-0190). The rest stays held, and
   * a chat the scope no longer allows is not held again. ADR-0201: once live holding has ended (the first choice), a
   * held live message of a chat that was not chosen is deleted, never kept for a later choice.
   */
  release(): Item[] {
    const out: Item[] = [];
    const kept: { m: Item; keys: string[]; live: boolean }[] = [];
    let chars = 0;
    for (const h of this.#held) {
      if (this.accept(h.m)) out.push(h.m);
      else if (h.live && !this.#holdLive) this.#discarded++;
      else if (h.m.at >= this.#scope.since) {
        kept.push(h);
        chars += h.m.text.length;
      }
    }
    this.#held = kept;
    this.#heldChars = chars;
    out.sort((a, b) => b.at - a.at);
    const per = new Map<string, number>();
    return out.filter((m) => {
      const n = (per.get(m.chat) ?? 0) + 1;
      per.set(m.chat, n);
      return n <= PER_CHAT;
    });
  }
  /**
   * Every key one message is known by: its chat under both ids, its id, whether it is the member's own and, in a
   * group, its author under both ids. A delete or edit matches a message when any key is shared.
   */
  #keys(m: Item, row: unknown, aliases: ReadonlyMap<string, string>) {
    const key = fields(fields(row).key);
    const remote = personalJid(key.remoteJid);
    const alias =
      remote && !remote.endsWith("@g.us") ? contactJid(key.remoteJidAlt ?? aliases.get(remote)) : undefined;
    const chats = [...new Set([m.chat, remote, alias].filter((c): c is string => !!c))];
    const authors = m.participant
      ? [m.participant, ...(m.participantAlias ? [m.participantAlias] : [])]
      : [""];
    return chats.flatMap((c) => authors.map((a) => `${c}\n${m.id}\n${m.fromMe}\n${a}`));
  }
  /** A history message as its sender left it: undefined once deleted, else with its last edit (ADR-0190). */
  #settle(m: Item, keys: string[]): Item | undefined {
    let item = m;
    for (const k of keys) {
      const late = this.#late.get(k);
      if (!late) continue;
      if (late.gone) return;
      item = { ...m, kind: late.kind, text: late.text };
    }
    return item;
  }
  #hold(m: Item, keys: string[], live = false): "held" | "full" {
    if (this.#held.length >= HELD || this.#heldChars + m.text.length > this.#limits.heldChars) return "full";
    this.#held.push({ m, keys, live });
    this.#heldChars += m.text.length;
    return "held";
  }
  #forget(l: Late) {
    this.#lateOrder.delete(l);
    if (!l.gone) this.#lateChars -= l.text.length;
    for (const k of l.keys) if (this.#late.get(k) === l) this.#late.delete(k);
  }
  /**
   * A delete or edit: applied to any held message it names, and remembered (bounded by count and characters) so a
   * history page that brings the message later brings it as the sender left it.
   */
  #change(e: Item, keys: string[]) {
    const match = new Set(keys);
    const next: { m: Item; keys: string[]; live: boolean }[] = [];
    for (const h of this.#held) {
      if (!h.keys.some((k) => match.has(k))) next.push(h);
      else if (
        e.op === "edit" &&
        this.#heldChars - h.m.text.length + e.text.length <= this.#limits.heldChars
      ) {
        this.#heldChars += e.text.length - h.m.text.length;
        next.push({ ...h, m: { ...h.m, kind: e.kind, text: e.text } });
      } else this.#heldChars -= h.m.text.length; // deleted, or the edit does not fit: never the old text
    }
    this.#held = next;
    // A delete wins over any edit, whatever comes later.
    const known = keys.map((k) => this.#late.get(k)).filter((l): l is Late => !!l);
    const gone = e.op === "revoke" || known.some((l) => l.gone);
    for (const l of known) this.#forget(l);
    const late: Late = { gone, kind: e.kind, text: gone ? "" : e.text, keys: new Set(keys) };
    for (const l of known) for (const k of l.keys) late.keys.add(k);
    while (
      this.#lateOrder.size &&
      (this.#lateOrder.size >= this.#limits.late ||
        this.#lateChars + late.text.length > this.#limits.lateChars)
    )
      this.#forget(this.#lateOrder.values().next().value as Late);
    // An edit larger than the whole budget is remembered as a delete: the old text must not come back.
    if (this.#lateChars + late.text.length > this.#limits.lateChars) {
      late.gone = true;
      late.text = "";
    }
    this.#lateOrder.add(late);
    this.#lateChars += late.text.length;
    for (const k of late.keys) this.#late.set(k, late);
  }
  /**
   * One decoded message as a personal item, before the scope check. Edits and deletes take `fromMe` and the author
   * from the event's own envelope, never from the embedded target key. A group sender is reported by its lid when the
   * pn/lid mapping is known, with the phone id as its alias.
   */
  toItem(
    row: unknown,
    source: Source,
    aliases: ReadonlyMap<string, string>,
    note: Note = quiet,
  ): Item | undefined {
    const m = fields(row),
      key = fields(m.key);
    const remote = personalJid(key.remoteJid);
    if (
      !remote ||
      typeof key.id !== "string" ||
      typeof key.fromMe !== "boolean" ||
      key.isViewOnce ||
      key.isBot ||
      m.isBot ||
      m.botMessageInvokerJid ||
      m.broadcast ||
      m.isStatus ||
      m.isNewsletter ||
      m.messageStubType != null
    )
      return;
    const at = seconds(m.messageTimestamp);
    if (!at) return;
    const group = remote.endsWith("@g.us");
    const chatAlias = group ? undefined : contactJid(key.remoteJidAlt ?? aliases.get(remote));
    const fromMe = key.fromMe;
    let author: Pick<Item, "participant" | "participantAlias"> = {};
    if (group && !fromMe) {
      const raw = contactJid(key.participant ?? m.participant);
      if (!raw) return;
      const alt = contactJid(key.participantAlt ?? aliases.get(raw));
      const paired = alt && alt.endsWith("@lid") !== raw.endsWith("@lid") ? alt : undefined;
      author = paired
        ? raw.endsWith("@lid")
          ? { participant: raw, participantAlias: paired }
          : { participant: paired, participantAlias: raw }
        : { participant: raw };
    }
    const chat = this.allowed(remote, chatAlias) ?? remote;
    const base = { chat, fromMe, at, source, ...author };
    const name = fromMe ? undefined : clip(m.pushName, 80)?.trim();
    const sender = name ? { senderName: name } : {};
    const protocol = fields(unwrap(m.message).protocolMessage);
    let item: unknown;
    if (Object.keys(protocol).length) {
      const target = fields(protocol.key).id;
      if (protocol.type === 0) item = { ...base, op: "revoke", id: target, kind: "text", text: "" };
      else if (protocol.type === 14) {
        const edited = content(protocol.editedMessage);
        if (!edited) return;
        item = { ...base, op: "edit", id: target, ...edited };
      } else return;
    } else {
      // Any plain message (allowed or not) moves its chat's anchor; protocol events never do. A chat first seen
      // live is announced by name for the picker (a group's subject is unknown here).
      if (source !== "history" && !this.anchors.has(remote) && this.#fresh.size < FRAME) {
        // The sender's push name is the one they chose for themselves: marked so, it never replaces a stored name.
        const announced = group ? null : name || null;
        const chat = PersonalChat.safeParse({
          jid: remote,
          group,
          name: announced,
          nameSource: announced ? "push" : null,
          lastAt: at,
        });
        if (chat.data) this.#fresh.set(remote, chat.data);
      }
      this.#anchor(remote, chatAlias, { remoteJid: remote, id: key.id, fromMe, at });
      const added = content(m.message);
      if (!added || (added.kind === "text" && !added.text.trim())) return void note("no_text");
      item = { ...base, ...sender, op: "add", id: key.id, ...added };
    }
    return PersonalText.safeParse(item).data;
  }
  /** Chats first seen in live traffic since the last call: names only. */
  takeFresh() {
    const out = [...this.#fresh.values()];
    this.#fresh.clear();
    return out;
  }
  /** A `messages.upsert` batch: the items of allowed chats inside the window. */
  observe(value: unknown, drained: boolean, aliases: ReadonlyMap<string, string>, note: Note = quiet) {
    const batch = fields(value);
    if (!Array.isArray(batch.messages) || !(batch.type === "notify" || batch.type === "append")) return [];
    const source: Source =
      batch.type === "append" || !drained || batch.requestId != null ? "offline" : "live";
    const out: Item[] = [];
    for (const row of batch.messages) {
      const item = this.toItem(row, source, aliases, note);
      if (!item) continue;
      if (item.fromMe) note("own");
      const why = this.#why(item);
      if (item.op !== "add") this.#change(item, this.#keys(item, row, aliases));
      if (why === "out_of_scope") this.#unpaired(row, aliases, note);
      // ADR-0201: until a never-chosen link's first choice, live messages are held for it like history, as their
      // sender left them: a delete or edit seen before the message itself applies first (the gate `history` uses).
      if (why === "out_of_scope" && this.#holdLive && item.op === "add" && item.at >= this.#scope.since) {
        const keys = this.#keys(item, row, aliases);
        const settled = this.#settle(item, keys);
        if (!settled) note("discarded_live");
        else note(this.#hold(settled, keys, true) === "held" ? "held_live" : why);
      } else if (why) note(why);
      else {
        note("kept");
        out.push(item);
      }
    }
    return out;
  }
  /**
   * Counts (never names) a direct-chat message out of a chosen scope whose other id (phone number or lid) is unknown:
   * the scope may hold that chat under the id this message did not carry, so it reads as out of scope.
   */
  #unpaired(row: unknown, aliases: ReadonlyMap<string, string>, note: Note) {
    // Only a scope that names chats can name this one under its other id.
    if (this.#scope.mode !== "chosen" || !this.#scope.chats.length) return;
    const key = fields(fields(row).key);
    const remote = personalJid(key.remoteJid);
    if (remote && !remote.endsWith("@g.us") && !contactJid(key.remoteJidAlt ?? aliases.get(remote)))
      note("unpaired");
  }
  #why(item: Item): PersonalTrace | undefined {
    if (this.allowed(item.chat) !== item.chat) return "out_of_scope";
    if (item.at < this.#scope.since) return "before_window";
  }
  /**
   * Names, group flag and last activity of every chat in a history set: never message text. Each name says where it
   * came from: the conversation's own `name` is the member's contact name (`contact`), or for a group its subject
   * (`subject`, which any group member can set); a display name, a push name (`notify`) or a username was chosen by
   * the other person (`push`). The API trusts only `contact`.
   */
  summariseChats(value: unknown): PersonalChat[] {
    const set = fields(value);
    const names = new Map<string, { name: string; nameSource: PersonalNameSource }>();
    for (const c of Array.isArray(set.contacts) ? set.contacts : []) {
      const row = fields(c);
      const id = personalJid(row.id);
      const own = clip(row.name, 100)?.trim();
      // Baileys fills a contact's `name` from the conversation's display name or username when nothing else is known.
      const contact = own && own !== clip(row.username, 100)?.trim() ? own : undefined;
      const name = contact || own || clip(row.notify, 100)?.trim();
      if (id && name) names.set(id, { name, nameSource: contact ? "contact" : "push" });
    }
    const out = new Map<string, PersonalChat>();
    for (const c of Array.isArray(set.chats) ? set.chats : []) {
      const row = fields(c);
      const jid = personalJid(row.id);
      if (!jid || out.has(jid) || out.size >= CHATS) continue;
      const group = jid.endsWith("@g.us");
      const own = clip(row.name, 100)?.trim();
      const shown = clip(row.displayName, 100)?.trim();
      const named: { name: string; nameSource: PersonalNameSource } | undefined = own
        ? { name: own, nameSource: group ? "subject" : "contact" }
        : shown
          ? { name: shown, nameSource: "push" }
          : names.get(jid);
      const lastAt = seconds(row.conversationTimestamp) || seconds(row.lastMessageRecvTimestamp) || null;
      const chat = PersonalChat.safeParse({
        jid,
        group,
        name: named?.name ?? null,
        nameSource: named?.nameSource ?? null,
        lastAt,
      }).data;
      if (chat) out.set(jid, chat);
    }
    return [...out.values()];
  }
  /**
   * A `messaging-history.set`: the chat names, and only the messages of allowed chats inside the window (newest
   * first, at most 500 per chat and 10,000 per set). Every message still moves its chat's anchor.
   */
  history(
    value: unknown,
    aliases: ReadonlyMap<string, string>,
    note: Note = quiet,
  ): HistoryResult | undefined {
    const set = fields(value);
    const syncType = set.syncType === undefined ? 0 : Number(set.syncType);
    if (!PERSONAL_SYNC_TYPES.includes(syncType)) return;
    const chats = this.summariseChats(set);
    const items: Item[] = [];
    for (const row of Array.isArray(set.messages) ? set.messages : []) {
      const raw = this.toItem(row, "history", aliases);
      if (raw?.op !== "add") continue;
      const keys = this.#keys(raw, row, aliases);
      // A message deleted since (in any chat, allowed or not) never comes back; an edited one comes as edited.
      const item = this.#settle(raw, keys);
      if (!item) continue;
      const why = this.#why(item);
      if (why === "out_of_scope") this.#unpaired(row, aliases, note);
      if (!why) items.push(item);
      // ADR-0190: a chat the member has not chosen yet keeps its history here, in memory, for when they choose it.
      else if (why === "out_of_scope" && item.at >= this.#scope.since)
        note(this.#hold(item, keys) === "held" ? "held" : why);
      else note(why);
    }
    items.sort((a, b) => b.at - a.at);
    const per = new Map<string, number>();
    const kept = items.filter((m) => {
      const n = (per.get(m.chat) ?? 0) + 1;
      per.set(m.chat, n);
      return n <= PER_CHAT;
    });
    return { chats, items: kept.slice(0, PER_SET), syncType };
  }
}

/**
 * ADR-0190: a personal frame as the API that started this worker reads it. An API from before ADR-0190 (no `frames`
 * in its start, possible while a deploy swaps images) gets no anchors, no message kinds it does not know and only the
 * ADR-0180 trace words: everything else would make it close the link.
 */
export function forApi(frame: MessagingFrame, frames: 2 | 3 | 4 | undefined): MessagingFrame | undefined {
  if (frames === 4) return frame;
  if (frames === 2 || frames === 3) {
    if (frame.kind !== "trace") return frame;
    const words = (frames === 3 ? PERSONAL_TRACE_V3 : PERSONAL_TRACE_V2) as readonly string[];
    const kept = Object.entries(frame.counts).filter(([w]) => words.includes(w));
    if (kept.length === Object.keys(frame.counts).length) return frame;
    return kept.length ? { kind: "trace", counts: Object.fromEntries(kept) } : undefined;
  }
  if (frame.kind === "anchors") return;
  if (frame.kind === "personal") {
    const items = frame.items.filter((i) => PERSONAL_KINDS_V1.includes(i.kind));
    return items.length ? { ...frame, items } : undefined;
  }
  if (frame.kind === "trace") {
    const counts = Object.fromEntries(
      Object.entries(frame.counts).filter(([w]) => (PERSONAL_TRACE_V1 as readonly string[]).includes(w)),
    );
    return Object.keys(counts).length ? { kind: "trace", counts } : undefined;
  }
  return frame;
}

// Baileys' own pairing alphabet without L: the contract's code frame accepts Crockford characters only.
const CODE_ALPHABET = "123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** A fresh 8-character pairing code from a CSPRNG (about 39.6 bits, Baileys' default is 40). */
export function pairingCode() {
  let out = "";
  for (let i = 0; i < 8; i++) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
}

/** One approved personal send: the same one-use ticket rules as the org send, to a chat of the member (groups too). */
export async function sendPersonalText(
  peer: Peer,
  scope: Pick<MessagingLease, "linkId" | "epoch">,
  input: unknown,
  allowed: (peer: string) => boolean,
  consume: () => boolean,
) {
  const parsed = PersonalPermit.safeParse(input);
  if (!parsed.success) return "refused";
  const p = parsed.data;
  if (
    !peer.user?.id ||
    self(peer).includes(p.peer) ||
    !allowed(p.peer) ||
    p.linkId !== scope.linkId ||
    p.epoch !== scope.epoch ||
    p.expiresAt <= Date.now() ||
    p.expiresAt > Date.now() + 3000 ||
    !consume()
  )
    return "refused";
  // No await between consuming the short-lived grant and invoking the irreversible send.
  try {
    const sent = await peer.sendMessage(
      p.peer,
      { text: p.text, linkPreview: null },
      { messageId: p.providerId },
    );
    return sent?.key?.id === p.providerId && sent.key.remoteJid === p.peer && sent.key.fromMe === true
      ? "submitted"
      : "unknown";
  } catch {
    return "unknown";
  }
}

function chunks<T>(items: readonly T[]) {
  const out: { items: T[]; more?: true }[] = [];
  for (let i = 0; i < items.length; i += FRAME)
    out.push({
      items: items.slice(i, i + FRAME),
      ...(i + FRAME < items.length ? { more: true as const } : {}),
    });
  return out;
}
export function personalFrames(items: readonly Item[]) {
  return chunks(items).map((c) => ({ kind: "personal" as const, ...c }));
}
export function chatFrames(chats: readonly PersonalChat[]) {
  return chunks(chats).map((c) => ({ kind: "chats" as const, ...c }));
}
/** Names first, then the allowed messages, then the counts. */
export function historyFrames(r: HistoryResult): MessagingFrame[] {
  return [
    ...chatFrames(r.chats),
    ...personalFrames(r.items),
    { kind: "history_done", chats: r.chats.length, messages: r.items.length },
  ];
}
