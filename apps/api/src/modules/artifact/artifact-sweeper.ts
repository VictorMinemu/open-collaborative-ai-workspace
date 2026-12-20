import { randomUUID } from "node:crypto";
import { Id } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { createSessionArtifactKeys } from "./artifact-keys";
import { lockArtifactPolicy } from "./artifact-lifetime";
import { objectKey } from "./session-storage";
import type { ObjectStorage } from "./storage";

// A distinct session lock serializes bounded batches across API replicas.
// Row claims survive a lost connection, even after this lock is released.
const LOCK = 0x0c3a_1218;
const BATCH = 32;
const INTERVAL_MS = 60_000;
const Due = z.strictObject({
  organization_id: Id,
  transfer_id: Id,
  kind: z.enum(["candidate", "staging"]),
  object_id: Id,
});
type Due = z.infer<typeof Due>;
type Claim = { actor_id: string; version: number };
type Settlement = { purged: boolean; key_ref: string | null; session_id: string; device_id: string };

async function sweepOne(core: Core, storage: ObjectStorage, due: Due) {
  const { organization_id: organizationId, transfer_id: id, kind, object_id: object } = due;
  const nonce = randomUUID();
  const claim = await core.db.withTenant({ organizationId }, async (tx) => {
    await lockArtifactPolicy(tx, "read");
    return (
      await tx.execute<Claim>(sql`select * from app.claim_artifact_sweep(${id},${kind},${object},${nonce})`)
    ).rows[0];
  });
  if (!claim) return false;

  const step = (action: "check" | "retry" | "settle") =>
    core.db.withTenant(
      { organizationId, userId: action === "settle" ? claim.actor_id : null },
      async (tx) => {
        await lockArtifactPolicy(tx, "read");
        const row = (
          await tx.execute<Settlement>(sql`select * from app.artifact_sweep_step(
        ${id},${kind},${object},${nonce},${claim.version},${action})`)
        ).rows[0];
        if (!row) return false;
        if (row.purged) {
          if (row.key_ref) {
            await createSessionArtifactKeys(tx, core.secrets, claim.actor_id).remove(row.key_ref);
            // A lost ownership match can make SecretsService.remove a no-op.
            // Roll the final tombstone and private metadata back for another pass.
            const left = await tx.execute(sql`select id from app.secrets where id=${row.key_ref}`);
            if (left.rows.length) throw Error("Artifact key still retained");
          }
          await core.audit.record(tx, {
            action: "work_session.artifact_purged",
            actorKind: "system",
            actorId: null,
            resourceType: "session_artifact_transfer",
            resourceId: id,
            sessionId: row.session_id,
            deviceId: row.device_id,
          });
        }
        return true;
      },
    );
  try {
    if (!(await step("check"))) return false;
    const key = objectKey({ kind, id: object });
    // No tenant transaction remains open across either storage request.
    const signal = AbortSignal.timeout(10_000);
    await storage.remove([key], signal);
    if (await storage.head(key, signal)) throw Error("Artifact removal incomplete");
    return await step("settle");
  } catch {
    // If the retry itself cannot commit, the original claim also has a deadline.
    await step("retry").catch(() => undefined);
    return false;
  }
}

export function createArtifactSweeper(core: Core, storage: ObjectStorage, intervalMs = INTERVAL_MS) {
  let active: Promise<number> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  async function scan() {
    const connection = await core.db.pool.connect();
    let destroy = false;
    try {
      const lock = await connection.query<{ held: boolean }>("select pg_try_advisory_lock($1) held", [LOCK]);
      if (!lock.rows[0]?.held) return 0;
      try {
        const result = await connection.query("select * from app.due_artifact_sweeps($1)", [BATCH]);
        let count = 0;
        for (const row of result.rows) {
          if (closed) break;
          const due = Due.parse(row);
          if (await sweepOne(core, storage, due).catch(() => false)) count++;
          else core.log.warn({ transferId: due.transfer_id }, "artifact cleanup deferred");
        }
        return count;
      } finally {
        try {
          await connection.query("select pg_advisory_unlock($1)", [LOCK]);
        } catch {
          destroy = true;
        }
      }
    } finally {
      connection.release(destroy);
    }
  }
  function runOnce() {
    if (closed) return Promise.resolve(0);
    active ??= scan().finally(() => {
      active = undefined;
    });
    return active;
  }
  function run() {
    void runOnce().catch(() => core.log.warn("artifact cleanup pass failed"));
  }
  return {
    runOnce,
    start() {
      if (timer || closed) return;
      run();
      timer = setInterval(run, intervalMs);
      timer.unref();
    },
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      await active?.catch(() => undefined);
    },
  };
}
