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
    proto: { Message: { AppStateSyncKeyData: { fromObject: (v) => ({ ...v, typed: true }) } } },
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
