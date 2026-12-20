import { fields, jid } from "./incoming";
import { self } from "./outgoing";
import type { Peer } from "./socket";

// Baileys 7.1.0 schedules offline message decryption independently of its
// pending-notifications marker and event buffer. Observe each direct envelope
// before the SDK handler runs. Keep only a volatile correlation key and flag.
export function trackDirect(peer: Peer, revoke: () => void, fail: () => void) {
  const pending = new Map<string, boolean>();
  let deadline: NodeJS.Timeout | undefined;
  function observe(frame: unknown) {
    const { from, id, recipient, category, offline } = fields(fields(frame).attrs);
    if (typeof from !== "string" || recipient || category === "peer") return;
    const origin = jid(from.replace(/:\d+@/, "@"));
    if (!origin || self(peer).includes(origin)) return;
    revoke();
    if (typeof id !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) return fail();
    const key = origin + "/" + id;
    if (!pending.has(key) && pending.size >= 4096) return fail();
    if (!pending.size) deadline = setTimeout(fail, 60000).unref();
    pending.set(key, !!offline || !!pending.get(key));
  }
  peer.ws.prependListener("CB:message", observe);
  return {
    waiting: () => pending.size > 0,
    decoded(messages: unknown[]) {
      let offline = false;
      for (const item of messages) {
        const row = fields(item);
        const { remoteJid, fromMe, id } = fields(row.key);
        if (fromMe !== false || typeof id !== "string" || typeof remoteJid !== "string") continue;
        // An undelivered ciphertext placeholder cannot prove the absence of a stop.
        if (row.messageStubType != null || !Object.values(fields(row.message)).some((v) => v != null))
          continue;
        const key = remoteJid + "/" + id;
        if (pending.get(key)) offline = true;
        pending.delete(key);
      }
      if (!pending.size) clearTimeout(deadline);
      return offline;
    },
    close() {
      peer.ws.off("CB:message", observe);
      clearTimeout(deadline);
      pending.clear();
    },
  };
}
