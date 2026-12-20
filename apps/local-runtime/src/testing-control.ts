// Test process only. Disposable records live in memory and are never written to disk.
import { userInfo } from "node:os";
import {
  registerServiceControlProvider,
  type ServiceControlProvider,
  type ServiceControlRecord,
} from "./control-secret.js";

export function testControlHost() {
  const records = new Map<string, ServiceControlRecord>();
  let locked = false;
  const provider: ServiceControlProvider = {
    async attest() {
      if (locked) throw new Error("fixture locked");
      return {
        manager: "none",
        uid: process.getuid?.() ?? -1,
        account: userInfo().username,
        kind: "restricted-signer",
        isolation: "restricted-helper",
      };
    },
    async readControl(scope) {
      if (locked) throw new Error("fixture locked");
      return structuredClone(records.get(scope) ?? null);
    },
    async replaceControl(scope, revision, next) {
      if (locked || next.scope !== scope || (records.get(scope)?.revision ?? null) !== revision) return false;
      records.set(scope, structuredClone(next));
      return true;
    },
    authorizeControl(scope, revision) {
      return !locked && records.get(scope)?.revision === revision;
    },
  };
  return {
    provider,
    install: () => registerServiceControlProvider(async () => provider),
    lock: (value: boolean) => {
      locked = value;
    },
    count: () => records.size,
  };
}
