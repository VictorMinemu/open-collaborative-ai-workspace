import { EventTypes, ServerSessionAction, WorkSessionAccessChanged } from "@ocw/contracts";
import { deviceCommands } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { publishSessionArtifact } from "../artifact";
import { authorizeSettledArtifact } from "./artifact-command";
import { lockArtifactPolicy } from "./policy";

type Deps = Parameters<typeof authorizeSettledArtifact>[1];

/** Both the signed result and independent verification must precede publication.
 * Never perform host or object I/O in this transaction. The relay rechecks the
 * original generation, then currentArtifactSource locks the session, membership,
 * grant and permission decision before the conditional transfer transition. */
export async function finalizeArtifact(
  deps: Deps,
  organizationId: string,
  actorId: string,
  transferId: string,
) {
  const { core } = deps;
  return core.db.withTenant({ organizationId, userId: actorId }, async (tx) => {
    await lockArtifactPolicy(tx, "read");
    const [command] = await tx
      .select()
      .from(deviceCommands)
      .where(
        and(
          eq(deviceCommands.id, transferId),
          eq(deviceCommands.organizationId, organizationId),
          eq(deviceCommands.kind, "session.artifact.publish"),
        ),
      );
    if (!command) return false;
    const current = await authorizeSettledArtifact(tx, deps, command);
    if (!current) {
      const result = await tx.execute<{ session_id: string; device_id: string }>(sql`
        select * from app.refuse_session_artifact(${transferId})`);
      const refusal = result.rows[0];
      if (refusal)
        await core.audit.record(tx, {
          action: "work_session.artifact_published",
          result: "denied",
          resourceType: "session_artifact_transfer",
          resourceId: transferId,
          sessionId: refusal.session_id,
          deviceId: refusal.device_id,
        });
      return false;
    }
    const { transfer: t, receiptId } = current;
    if (!(await publishSessionArtifact(tx, transferId, t.attemptGeneration, t.candidateId, receiptId)))
      return false;
    const { artifactId, workSessionId: sessionId, deviceId } = t;
    await core.audit.record(tx, {
      action: "work_session.artifact_published",
      resourceType: "session_artifact",
      resourceId: artifactId,
      sessionId,
      deviceId,
      metadata: { transferId },
    });
    // Preserve the per-session cursor without disclosing the file or who shares it.
    // Each protected action has a single reader. Replay never carries a capability.
    const topic = `ws:${sessionId}`;
    const users = [...new Set([actorId, ...t.recipientIds])].sort();
    await core.realtime.lockStreams(tx, [topic, ...users.map((id) => `user:${id}`)]);
    await core.realtime.appendEvent(
      tx,
      topic,
      EventTypes.workSessionAccessChanged,
      WorkSessionAccessChanged.parse({ sessionId }),
    );
    const created = ServerSessionAction.parse({ type: "artifact.created", sessionId, artifactId });
    // A publisher can also be a recipient. Emit one creation per reader,
    // without naming any recipient to another reader or to the session.
    for (const userId of users) await core.realtime.appendEvent(tx, `user:${userId}`, created.type, created);
    for (const userId of t.recipientIds) {
      const shared = ServerSessionAction.parse({
        type: "file.shared",
        sessionId,
        userId,
        fileId: artifactId,
      });
      await core.realtime.appendEvent(tx, `user:${userId}`, shared.type, shared);
    }
    return true;
  });
}

type Pending = { organization_id: string; actor_id: string; transfer_id: string };
const PAGE = 32;

// Each replica can reconcile the same batch. Existing command and transfer
// locks decide the winner. A failed row cannot prevent the next one running.
export function createArtifactRecovery(deps: Deps, intervalMs = 30_000) {
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<void> | undefined;
  let cursor: string | null = null;
  let closed = false;
  const { core } = deps;
  async function scan() {
    const page = await core.db.pool.query<Pending>(
      "select * from app.due_session_artifact_publications($1::uuid,$2::integer)",
      [cursor, PAGE],
    );
    for (const item of page.rows) {
      if (closed) return;
      const { organization_id: org, actor_id: actor, transfer_id: id } = item;
      try {
        await finalizeArtifact(deps, org, actor, id);
      } catch {
        core.log.warn({ transferId: id }, "Could not reconcile session artifact");
      }
    }
    cursor = page.rows.length === PAGE ? page.rows.at(-1)!.transfer_id : null;
  }
  function run() {
    if (closed) return Promise.resolve();
    active ??= scan()
      .catch(() => {
        core.log.warn("Could not scan pending session artifacts");
      })
      .finally(() => {
        active = undefined;
      });
    return active;
  }
  return {
    run,
    async start() {
      if (timer || closed) return;
      timer = setInterval(() => void run(), intervalMs);
      timer.unref();
      await run();
    },
    async close() {
      closed = true;
      clearInterval(timer);
      await active;
    },
  };
}
