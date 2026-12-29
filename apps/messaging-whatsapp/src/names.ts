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
/** Asks WhatsApp for the member's contact and group names. */
export async function readNames(
  peer: Peer,
  proto: Candidate["proto"],
  network: Transport,
  filter: PersonalFilter,
  own: readonly string[],
  live: () => boolean,
): Promise<Names> {
  const contacts = new Map<string, Record<string, unknown>>();
  const collect = (rows: unknown) => {
    for (const row of Array.isArray(rows) ? rows : []) {
      const c = fields(row);
      if (typeof c.id === "string" && c.name && contacts.size < CONTACT_CAP) contacts.set(c.id, c);
    }
  };
  // The transport lets a download through only by the exact path WhatsApp's own answer gave, and only during this read.
  const watch = (frame: unknown) => {
    try {
      for (const path of contactPaths(proto, frame)) network.allowArchive(path, "names");
    } catch {
      // An answer that cannot be read allows nothing.
    }
  };
  peer.ws.prependListener("frame", watch);
  peer.ev.on("contacts.upsert", collect);
  let groups: Record<string, unknown>[] = [];
  let groupsFailed = false;
  try {
    // The release gives up by itself after two failed pages and says so to its logger.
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
  } finally {
    peer.ws.off("frame", watch);
    peer.ev.off("contacts.upsert", collect);
  }
  const people = [...contacts.values()].map(({ id }) => ({ id }));
  const chats = filter
    .summariseChats({ chats: [...groups, ...people], contacts: [...contacts.values()] })
    .filter((c) => c.name && !own.includes(c.jid));
  const inGroups = chats.filter((c) => c.group).length;
  return { chats, contacts: chats.length - inGroups, groups: inGroups, groupsFailed };
}
