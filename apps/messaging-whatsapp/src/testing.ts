// Synthetic port only. It never imports the candidate and has no network implementation.
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { StateRpc } from "./auth-state";
import type { Candidate, Peer, SocketConfig } from "./socket";
export function fakePackage() {
  let config: SocketConfig | undefined;
  const calls: string[] = [];
  const ev = new EventEmitter();
  const ws = new EventEmitter();
  const peer: Peer = {
    ev,
    ws,
    user: { id: "10000:18@s.whatsapp.net", lid: "10000@lid" },
    async connect() {
      calls.push("connect");
    },
    async destroy() {
      calls.push("destroy");
    },
    async logout() {
      calls.push("logout");
    },
    async disconnect() {
      calls.push("disconnect");
    },
    async sendMessage(remoteJid, _body, { messageId }) {
      calls.push("send");
      return { key: { id: messageId, remoteJid, fromMe: true } };
    },
    // As Baileys 7.1.0: the code and a placeholder identity go into the mutable creds, which are emitted whole.
    async requestPairingCode(phone, code) {
      calls.push("pair");
      const value = code ?? "ABCD2345";
      const creds = config?.auth.creds;
      if (creds) {
        Object.assign(creds, { pairingCode: value, me: { id: `${phone}@s.whatsapp.net`, name: "~" } });
        ev.emit("creds.update", creds);
      }
      return value;
    },
    async resyncAppState() {
      calls.push("contacts");
    },
    async groupFetchAllParticipating() {
      calls.push("groups");
      return {};
    },
    async fetchMessageHistory() {
      calls.push("history");
      return "synthetic-request";
    },
  };
  const lib: Candidate = {
    initAuthCreds: () => ({ seed: Buffer.of(1, 2, 3) }),
    makeWASocket(options) {
      config = options;
      return peer;
    },
    BufferJSON: {
      replacer(_key, v) {
        return v;
      },
      reviver(_key, v) {
        if (
          typeof v === "object" &&
          v &&
          "type" in v &&
          v.type === "Buffer" &&
          "data" in v &&
          Array.isArray(v.data)
        )
          return Buffer.from(v.data);
        return v;
      },
    },
    proto: {
      Message: { AppStateSyncKeyData: { fromObject: (v) => ({ ...v, typed: true }) } },
      ExternalBlobReference: { decode: () => ({}) },
      SyncdPatch: { decode: () => ({}) },
    },
  };
  return { ...lib, peer, ev, ws, calls, config: () => config };
}
export function testStore() {
  const slots = new Map<string, string>();
  let revision = 0,
    lost = false;
  const rpc: StateRpc = {
    async read(keys) {
      return keys.map((k) => slots.get(JSON.stringify([k.kind, k.id])) ?? null);
    },
    async write(batch) {
      if (batch.revision !== revision + 1) throw new Error("Unexpected revision");
      for (const { kind, id, value } of batch.changes) {
        const slot = JSON.stringify([kind, id]);
        if (value === null) slots.delete(slot);
        else slots.set(slot, value);
      }
      revision++;
      if (lost) throw new Error("No ACK");
      return revision;
    },
  };
  return {
    ...rpc,
    revision: () => revision,
    dropAck() {
      lost = true;
    },
  };
}
export function upsert(...items: string[]) {
  return {
    type: "notify",
    messages: items.map((conversation) => ({
      key: { fromMe: false, remoteJid: "10001@s.whatsapp.net", remoteJidAlt: "10001@lid", id: randomUUID() },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation },
    })),
  };
}
type PersonalRowOptions = {
  id?: string;
  fromMe?: boolean;
  at?: number;
  text?: string;
  participant?: string;
  pushName?: string;
  message?: Record<string, unknown>;
};
/** One synthetic personal message as Baileys decodes it (never a real account's data). */
export function personalRow(chat: string, o: PersonalRowOptions = {}) {
  return {
    key: {
      remoteJid: chat,
      fromMe: o.fromMe ?? false,
      id: o.id ?? randomUUID().replaceAll("-", "").toUpperCase(),
      ...(o.participant ? { participant: o.participant } : {}),
    },
    messageTimestamp: Math.floor((o.at ?? Date.now()) / 1000),
    pushName: o.pushName ?? "Contacto",
    message: o.message ?? { conversation: o.text ?? "Texto" },
  };
}
/** A synthetic `messaging-history.set`: `count` messages spread evenly over `days` across the given chats. */
export function historySet(chats: string[], count: number, o: { days?: number; syncType?: number } = {}) {
  const span = (o.days ?? 30) * 86_400_000,
    now = Date.now();
  const messages = Array.from({ length: count }, (_, i) => {
    const chat = chats[i % chats.length] as string;
    return personalRow(chat, {
      at: now - 1000 - Math.floor((i * span) / count),
      text: `History text ${i}`,
      ...(chat.endsWith("@g.us") ? { participant: "34600000009@s.whatsapp.net" } : {}),
    });
  });
  return {
    chats: chats.map((id, i) => ({ id, name: `Chat ${i}`, conversationTimestamp: Math.floor(now / 1000) })),
    contacts: [],
    messages,
    lidPnMappings: [],
    syncType: o.syncType ?? 0,
    progress: 100,
    isLatest: true,
  };
}
