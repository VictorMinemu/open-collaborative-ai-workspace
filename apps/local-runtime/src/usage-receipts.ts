import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  normalizeRuntimeTotals,
  type RuntimeId,
  RuntimeUsageCapability,
  RuntimeUsageGrant,
  RuntimeUsageReceipt,
  type SessionEvent,
} from "@ocw/contracts";
import { z } from "zod";
export const runtimeUsageCapability = RuntimeUsageCapability.parse({
  version: 1,
  "claude-code": "aggregate",
  codex: "partial",
});
export const normalizeUsage = normalizeRuntimeTotals;
const limit = 128;
const pendingRows = z
  .array(RuntimeUsageReceipt)
  .max(limit)
  .refine(
    (rows) =>
      rows.every((r) => r.id === r.grantId && r.ordinal === 1) &&
      new Set(rows.map((r) => r.id)).size === rows.length,
  );
function recover(file: string) {
  const flags =
    process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(file, flags);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > 192 * 1024) return [];
    if (process.platform !== "win32" && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))
      return [];
    return pendingRows.parse(JSON.parse(readFileSync(fd, "utf8")));
  } finally {
    closeSync(fd);
  }
}
type Binding = { sessionId: string; runtime: RuntimeId; grant: RuntimeUsageGrant };

/** Persist only allowlisted numeric receipts, never a command, account, event or payload.
 * The server retains a pending reservation until ack or expiry, so an evicted receipt
 * becomes an explicit gap. A replay after an ack loss reuses its id and ordinal.
 */
export class UsageOutbox {
  private readonly active = new Map<string, Binding>();
  private readonly rows = new Map<string, RuntimeUsageReceipt>();
  private readonly declined = new Set<string>();
  private readonly file: string | undefined;
  constructor(home?: string) {
    if (!home) return;
    this.file = join(home, "usage-receipts.json");
    try {
      for (const row of recover(this.file)) this.rows.set(row.id, row);
    } catch {
      /* Missing or unreadable local state cannot authorize a receipt. */
    }
  }
  bind(sessionId: string, promptId: string, runtime: RuntimeId, grant: RuntimeUsageGrant) {
    if (this.active.size >= limit && !this.active.has(promptId)) return;
    this.active.set(promptId, { sessionId, runtime, grant: RuntimeUsageGrant.parse(grant) });
  }
  complete(sessionId: string, event: Extract<SessionEvent, { type: "prompt.completed" }>) {
    const b = this.active.get(event.promptId);
    if (!b || b.sessionId !== sessionId) return;
    this.active.delete(event.promptId);
    const r = RuntimeUsageReceipt.safeParse({
      version: 1,
      id: b.grant.id,
      grantId: b.grant.id,
      sessionId,
      promptId: event.promptId,
      ordinal: 1,
      model: b.grant.model,
      runtime: b.runtime,
      result: event.interrupted ? "interrupted" : event.isError ? "failed" : "completed",
      evidence: normalizeUsage(b.runtime, event.usage),
    });
    if (!r.success) return;
    const prior = this.rows.get(r.data.id);
    if (prior) return prior;
    if (this.rows.size >= limit) {
      // A permanent refusal must not starve future receipts. Never evict an
      // outstanding receipt that the server has not actually declined.
      const oldest = this.declined.values().next().value;
      if (!oldest) return;
      this.declined.delete(oldest);
      this.rows.delete(oldest);
    }
    this.rows.set(r.data.id, r.data);
    this.flush();
    return r.data;
  }
  end(sessionId: string) {
    for (const [id, b] of this.active) if (b.sessionId === sessionId) this.active.delete(id);
  }
  pending() {
    return Array.from(this.rows.values());
  }
  ack(id: string, accepted: boolean) {
    if (!this.rows.has(id)) return;
    if (!accepted) {
      // Reconcile only on a later connection, never retry in a live loop.
      this.declined.add(id);
      return;
    }
    this.declined.delete(id);
    this.rows.delete(id);
    this.flush();
  }
  private flush() {
    if (!this.file) return;
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(pendingRows.parse(this.pending())), { flag: "wx", mode: 0o600 });
      try {
        renameSync(tmp, this.file);
      } catch {
        unlinkSync(tmp);
      }
    } catch {
      /* Keep the bounded in-memory queue when private storage is unavailable. */
    }
  }
}
