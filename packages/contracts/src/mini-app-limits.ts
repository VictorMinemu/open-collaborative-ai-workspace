/** One budget for compiler, storage, RPC, anonymous intake and synthetic examples. Counts are per app unless named. */
const KiB = 1024;
const MiB = 1024 * KiB;
export const miniAppLimits = Object.freeze({
  sourceBytes: 256 * KiB,
  manifestBytes: 64 * KiB,
  nodes: 1024,
  depth: 16,
  attributes: 16,
  childHeapMiB: 96,
  childOutputBytes: 2 * MiB,
  childMs: 5000,
  collections: 16,
  fields: 32,
  boards: 8,
  choices: 64,
  rowBytes: 32 * KiB,
  rows: 1000,
  dataBytes: 8 * MiB,
  recoveryBytes: 8 * MiB,
  versionBytes: 32 * MiB,
  draftsPerMember: 10,
  versions: 50,
  appsPerOrg: 100,
  stageHours: 24,
  pageRows: 50,
  resultBytes: 256 * KiB,
  predicates: 8,
  cursorMs: 300_000,
  exportRows: 1000,
  exportBytes: 8 * MiB,
  calls: 4,
  subscriptions: 8,
  startsPerMinute: 60,
  requestBytes: 64 * KiB,
  initBytes: 2 * MiB,
  mountsPerSession: 10,
  mounts: 200,
  mountMs: 300_000,
  handshakeMs: 5000,
  botDrafts: 1,
  botReads: 10,
  botChanges: 3,
  botDailyDrafts: 10,
  receipts: 10_000,
  receiptMs: 86_400_000,
  publicPerMinute: 600,
  publicLinkPerMinute: 120,
  publicClientPerMinute: 30,
  publicSubmitsPerMinute: 10,
  publicDays: 7,
  publicCheckMs: 15_000,
});
const utf8 = new TextEncoder();
export function miniAppBytes(value: string): number {
  return utf8.encode(value).byteLength;
}
/** Bound an untrusted structured clone before nested schema parsing. Covers cycles, getters and unknown prototypes. */
export function miniAppFits(input: unknown, max: number): boolean {
  let remaining = max;
  const check = (value: unknown, depth: number): boolean => {
    if (--remaining < 0 || depth > 24) return false;
    if (typeof value === "string") {
      if (value.length > remaining || !value.isWellFormed()) return false;
      remaining -= value.length;
      return true;
    }
    if (value === null || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value !== "object") return false;
    if (Array.isArray(value)) {
      if (
        Object.getPrototypeOf(value) !== Array.prototype ||
        value.length > remaining ||
        Reflect.ownKeys(value).length !== value.length + 1
      )
        return false;
      for (let i = 0; i < value.length; i++) {
        const item = Object.getOwnPropertyDescriptor(value, i);
        if (!item?.enumerable || !("value" in item) || !check(item.value, depth + 1)) return false;
      }
      return true;
    }
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      return false;
    for (const name of Reflect.ownKeys(value)) {
      if (typeof name !== "string") return false;
      if (name === "__proto__" || name === "constructor" || name === "prototype" || !check(name, depth + 1))
        return false;
      const prop = Object.getOwnPropertyDescriptor(value, name);
      if (!prop?.enumerable || !("value" in prop) || !check(prop.value, depth + 1)) return false;
    }
    return true;
  };
  try {
    return check(input, 0) && miniAppBytes(JSON.stringify(input)) <= max;
  } catch {
    return false;
  }
}
