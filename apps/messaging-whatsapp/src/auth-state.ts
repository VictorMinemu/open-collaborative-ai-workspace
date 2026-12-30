import { randomUUID } from "node:crypto";
import { type MessagingKey, MessagingKeyBatch } from "@ocw/contracts";
import type { AuthState, Candidate } from "./socket";

export interface StateRpc {
  read(keys: MessagingKey[]): Promise<(string | null)[]>;
  write(batch: MessagingKeyBatch): Promise<number>;
}
const cred = { kind: "creds", id: "account" };
const kinds = new Set([
  "pre-key",
  "session",
  "sender-key",
  "sender-key-memory",
  "app-state-sync-key",
  "app-state-sync-version",
  "lid-mapping",
  "device-list",
  "tctoken",
  "identity-key",
]);
const unavailable = () => new Error("Protocol state unavailable");
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
// The controller takes 1,024 changes (`MessagingKeyBatch`) and 1 MiB of JSON in one write; half of that leaves room for
// the JSON around each value.
const BATCH = { changes: 1024, chars: 512 * 1024 };
function batches(changes: MessagingKeyBatch["changes"]) {
  const out: MessagingKeyBatch["changes"][] = [];
  let size = 0;
  for (const change of changes) {
    const chars = change.id.length + (change.value?.length ?? 0);
    const part = out.at(-1);
    if (!part || part.length >= BATCH.changes || size + chars > BATCH.chars) {
      out.push([change]);
      size = chars;
    } else {
      part.push(change);
      size += chars;
    }
  }
  return out;
}
export async function createAuthState(
  provider: Candidate,
  rpc: StateRpc,
  revision: number,
  pairing: boolean,
  personal = false,
) {
  const encode = (v: unknown) => JSON.stringify(v, provider.BufferJSON.replacer);
  // Phase 34: requestPairingCode puts the code and a placeholder identity (the member's number) in the creds. Neither
  // is persisted: the code never, the identity only once the phone registered this device (or a pairing bound an
  // account). Without a requested code the creds persist exactly as before.
  const persisted = (c: Record<string, unknown>) => {
    if (!Object.hasOwn(c, "pairingCode")) return c;
    const { pairingCode: _code, ...rest } = c;
    if (rest.registered !== true && rest.account == null) delete rest.me;
    return rest;
  };
  const decode = (v: string): unknown => JSON.parse(v, provider.BufferJSON.reviver);
  let failed = false,
    queue = Promise.resolve();
  function serial<T>(fn: () => Promise<T>) {
    const result = queue.then(async () => {
      if (failed) throw unavailable();
      try {
        return await fn();
      } catch {
        failed = true;
        throw unavailable();
      }
    });
    queue = result.then(
      () => {},
      () => {
        failed = true;
      },
    );
    return result;
  }
  async function commit(changes: MessagingKeyBatch["changes"]) {
    const batch = MessagingKeyBatch.parse({ operation: randomUUID(), revision: revision + 1, changes });
    if ((await rpc.write(batch)) !== batch.revision) throw unavailable();
    revision = batch.revision;
  }
  const [saved] = await rpc.read([cred]);
  if (saved === undefined || (!saved && (!pairing || revision !== 0)) || (saved && revision === 0))
    throw unavailable();
  const creds = saved ? decode(saved) : provider.initAuthCreds();
  if (!record(creds) || !Object.keys(creds).length) throw unavailable();
  if (!saved) await commit([{ ...cred, value: encode(creds) }]);
  // ADR-0180: where a synced collection stands grows with the member's contacts, past what the controller stores in one
  // value, and a refused write ends the link. It is only a cache: a personal session keeps it in memory and reads the
  // collection again when it needs one.
  const versions = new Map<string, unknown>();
  const inMemory = (kind: string) => personal && kind === "app-state-sync-version";
  const state: AuthState = {
    creds,
    keys: {
      get(kind, ids) {
        return serial(async () => {
          if (!kinds.has(kind)) throw unavailable();
          const values: Record<string, unknown> = Object.create(null);
          const list = [...new Set(ids)];
          if (inMemory(kind)) {
            for (const id of list) if (versions.has(id)) values[id] = versions.get(id);
            return values;
          }
          for (let start = 0; start < list.length; start += 256) {
            const chunk = list.slice(start, start + 256);
            const result = await rpc.read(chunk.map((id) => ({ kind, id })));
            if (result.length !== chunk.length) throw unavailable();
            for (const [i, id] of chunk.entries()) {
              const encoded = result[i];
              if (encoded === null) continue;
              if (!encoded) throw unavailable();
              const value = decode(encoded);
              if (kind === "app-state-sync-key") {
                if (!record(value)) throw unavailable();
                values[id] = provider.proto.Message.AppStateSyncKeyData.fromObject(value);
              } else values[id] = value;
            }
          }
          return values;
        });
      },
      set(data) {
        const changes: MessagingKeyBatch["changes"] = [];
        try {
          for (const [kind, entries] of Object.entries(data)) {
            if (!kinds.has(kind)) throw unavailable();
            for (const [id, value] of Object.entries(entries))
              if (inMemory(kind)) {
                if (value === null) versions.delete(id);
                else versions.set(id, value);
              } else changes.push({ kind, id, value: value === null ? null : encode(value) });
          }
        } catch {
          failed = true;
          return Promise.reject(unavailable());
        }
        // A member's first history brings two keys per contact in one call: more than one batch takes.
        return serial(async () => {
          for (const part of batches(changes)) await commit(part);
        });
      },
    },
  };
  return {
    state,
    patch(delta: unknown) {
      if (!record(delta) || ["__proto__", "prototype", "constructor"].some((k) => Object.hasOwn(delta, k))) {
        failed = true;
        return Promise.reject(unavailable());
      }
      // Snapshot before yielding. The socket can update its mutable creds object again immediately.
      Object.assign(creds, delta);
      let value: string;
      try {
        value = encode(persisted(creds));
      } catch {
        failed = true;
        return Promise.reject(unavailable());
      }
      return serial(() => commit([{ ...cred, value }]));
    },
    async flush() {
      await queue;
      if (failed) throw unavailable();
    },
    healthy: () => !failed,
  };
}
