import { setTimeout as delay } from "node:timers/promises";
import type { PersonalChat } from "@ocw/contracts";
import { fields } from "./incoming";
import type { PersonalFilter } from "./personal";
import type { Candidate, Peer } from "./socket";
import type { Transport } from "./transport";

// ADR-0180. A phone may send no history, and WhatsApp never sends it twice. The member still has to choose chats, so
// the names come from where WhatsApp keeps them: the account's synced contacts and the list of its groups. Names only:
// no message, picture, description or participant is kept.

/** The one synced collection with the member's contact names. */
export const CONTACTS = "critical_unblock_low";
const CONTACT_CAP = 20_000;

function children(node: unknown, tag: string) {
  const { content } = fields(node);
  return Array.isArray(content) ? content.map(fields).filter((n) => n.tag === tag) : [];
}
function bytes(value: unknown) {
  return value instanceof Uint8Array ? value : undefined;
}
/** The download paths of the contacts collection in one answer of WhatsApp. Any other collection is ignored. */
export function contactPaths(proto: Candidate["proto"], frame: unknown) {
  const paths: unknown[] = [];
  if (fields(frame).tag !== "iq") return paths;
  const collections = children(frame, "sync").flatMap((sync) => children(sync, "collection"));
  for (const c of collections) {
    if (fields(c.attrs).name !== CONTACTS) continue;
    for (const snapshot of children(c, "snapshot")) {
      const b = bytes(snapshot.content);
      if (b) paths.push(proto.ExternalBlobReference.decode(b).directPath);
    }
    for (const patch of [
      ...children(c, "patches").flatMap((p) => children(p, "patch")),
      ...children(c, "patch"),
    ]) {
      const b = bytes(patch.content);
      const path = b && proto.SyncdPatch.decode(b).externalMutations?.directPath;
      if (path) paths.push(path);
    }
  }
  return paths;
}

type Names = { chats: PersonalChat[]; contacts: number; groups: number; groupsFailed: boolean };
type Row = Record<string, unknown>;

/**
 * ADR-0190. The member's contacts as WhatsApp's synced collection brings them, for as long as the session wants them.
 * The release reads that collection only with the key the phone shares, and when the key comes late (minutes after the
 * link, or in a later window) it keeps the collection aside without a word and reads it again when the key arrives.
 * So the collector stays attached after the first read until contacts came: the transport still lets through only the
 * exact paths of WhatsApp's own answers for this collection.
 */
export function contactWatch(
  peer: Peer,
  proto: Candidate["proto"],
  network: Transport,
  late: (rows: Row[]) => void,
) {
  const contacts = new Map<string, Row>();
  const fresh = new Map<string, Row>();
  let reading = true,
    closed = false,
    timer: NodeJS.Timeout | undefined;
  const watch = (frame: unknown) => {
    try {
      for (const path of contactPaths(proto, frame)) network.allowArchive(path, "names");
    } catch {
      // An answer that cannot be read allows nothing.
    }
  };
  const flush = () => {
    timer = undefined;
    // The release holds its events back while it syncs: the page is complete once it lets them go.
    if (peer.ev.isBuffering?.()) {
      timer = setTimeout(flush, 150).unref();
      return;
    }
    if (closed || !fresh.size) return;
    const rows = [...fresh.values()];
    fresh.clear();
    late(rows);
  };
  const collect = (value: unknown) => {
    for (const row of Array.isArray(value) ? value : []) {
      const c = fields(row);
      if (typeof c.id !== "string" || !c.name || contacts.has(c.id) || contacts.size >= CONTACT_CAP) continue;
      contacts.set(c.id, c);
      if (!reading) fresh.set(c.id, c);
    }
    if (!reading && fresh.size) timer ??= setTimeout(flush, 500).unref();
  };
  peer.ws.prependListener("frame", watch);
  peer.ev.on("contacts.upsert", collect);
  return {
    /** The contacts the first read found. Later ones go to `late`. */
    found() {
      reading = false;
      return [...contacts.values()];
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      peer.ws.off("frame", watch);
      peer.ev.off("contacts.upsert", collect);
    },
  };
}
export type ContactWatch = ReturnType<typeof contactWatch>;

/** Contacts as chats for the picker: names only, never the member's own ids. */
export function contactChats(filter: PersonalFilter, rows: Row[], own: readonly string[]) {
  return filter
    .summariseChats({ chats: rows.map(({ id }) => ({ id })), contacts: rows })
    .filter((c) => c.name && !own.includes(c.jid));
}

/** Asks WhatsApp for the member's contact and group names. The contacts' watch stays with the caller. */
export async function readNames(
  peer: Peer,
  contacts: ContactWatch,
  filter: PersonalFilter,
  own: readonly string[],
  live: () => boolean,
): Promise<Names> {
  let groups: Row[] = [];
  let groupsFailed = false;
  try {
    // The release gives up by itself after two failed pages and says so to its logger. Without the phone's key it
    // keeps the collection aside and reads it again when the key comes: `contactWatch` is still listening then.
    await peer.resyncAppState([CONTACTS], true).catch(() => {});
    // It holds the events back for a moment; its own limit for that is 30 s.
    const until = Date.now() + 35_000;
    do await delay(150);
    while (live() && peer.ev.isBuffering?.() && Date.now() < until);
    if (live())
      groups = Object.values(await peer.groupFetchAllParticipating()).map((g) => {
        const { id, subject } = fields(g);
        return { id, name: subject };
      });
  } catch {
    groupsFailed = true;
  }
  const people = contacts.found();
  const chats = [
    ...filter.summariseChats({ chats: groups, contacts: [] }).filter((c) => c.name && !own.includes(c.jid)),
    ...contactChats(filter, people, own),
  ];
  const inGroups = chats.filter((c) => c.group).length;
  return { chats, contacts: chats.length - inGroups, groups: inGroups, groupsFailed };
}
