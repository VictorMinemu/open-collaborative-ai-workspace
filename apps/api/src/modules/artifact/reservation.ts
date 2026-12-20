import { canonicalJson, SessionArtifactTransferStatus, sessionArtifactContentType } from "@ocw/contracts";
import { sessionArtifacts, type Tx, tenantOf, sessionArtifactTransfers as transfers } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import { conflict, notFound } from "../../lib/errors";
import type { ArtifactSelection, recheckArtifactSelection } from "../work-session";

type SelectionDeps = Parameters<typeof recheckArtifactSelection>[1];
/** Obtained by the server before selecting the file. Never accept these fields from the wire. */
type StorageFacts = { sensitive: boolean; protectedStorage: boolean; policyRevision: number };
export type SessionArtifactReservation = {
  created: boolean;
  transfer: SessionArtifactTransferStatus;
};

const unavailable = () => notFound("Session artifact unavailable");

async function replay(
  tx: Tx,
  actorId: string,
  operationId: string,
  hash: string,
): Promise<SessionArtifactReservation | null> {
  const [current] = await tx
    .select({
      id: transfers.id,
      requestHash: transfers.requestHash,
      status: transfers.status,
      expiresAt: transfers.expiresAt,
      failure: transfers.failure,
      pending: sql<boolean>`clock_timestamp()<least(${transfers.expiresAt},${transfers.retireAt})`,
    })
    .from(transfers)
    .where(and(eq(transfers.actorId, actorId), eq(transfers.operationId, operationId)));
  if (!current) return null;
  if (current.requestHash !== hash)
    throw conflict("The operation was already used for a different request.", "artifact_operation_changed");
  const transferId = current.id;
  let value: SessionArtifactTransferStatus;
  if (current.status === "published") {
    // RLS also checks the exact transfer, active audience, disabled generations and the
    // tighter of the stored and live retention cutoffs. This is a status, never a read grant.
    const [publication] = await tx
      .select({ id: sessionArtifacts.id })
      .from(sessionArtifacts)
      .where(eq(sessionArtifacts.transferId, transferId));
    if (!publication) throw unavailable();
    value = { status: "published", transferId, artifactId: publication.id };
  } else if (current.status === "failed" && current.failure) {
    value = { status: "failed", transferId, error: current.failure };
  } else if (current.status === "pending" && current.pending) {
    value = { status: "pending", transferId, expiresAt: new Date(current.expiresAt).toISOString() };
  } else throw unavailable();
  return { created: false, transfer: SessionArtifactTransferStatus.parse(value) };
}

/**
 * The caller opens withTenant and, only for a newly created reservation, enqueues the command
 * using transferId before that transaction commits. No host file or storage operation belongs here.
 */
export async function reserveSessionArtifact(
  tx: Tx,
  deps: SelectionDeps,
  selection: ArtifactSelection,
  storage: StorageFacts,
): Promise<SessionArtifactReservation> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId || selection.actorId !== userId || selection.organizationId !== organizationId)
    throw unavailable();
  // Work Session already consumes Artifact. Resolve its public operations after initialization.
  const owner = await import("../work-session");
  const policy = await owner.decideArtifactStorage(tx, {
    kind: "reserve",
    sensitive: storage.sensitive,
    protectedStorage: storage.protectedStorage,
  });
  if (!policy.allowed) throw unavailable();
  if (storage.policyRevision !== policy.revision)
    throw conflict("Artifact policy changed.", "artifact_policy_changed");

  // Serialize across pools before the final authorization read. The unique index also
  // covers a hidden previous operation, which must never create a second reservation.
  const operation = selection.operationId;
  const key = `session-artifact:${organizationId}:${userId}:${operation}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`);
  const checked = await owner.recheckArtifactSelection(tx, deps, selection);
  if (!checked || checked.operationId !== operation || !sessionArtifactContentType(checked.selection.path))
    throw unavailable();
  const recipients = [...checked.recipientIds].sort();
  const hash = sha256Hex(
    canonicalJson({ ...checked, recipientIds: recipients, policyRevision: policy.revision }),
  );
  const existing = await replay(tx, userId, operation, hash);
  if (existing) return existing;

  // Only these columns are writable by the app. PostgreSQL owns the identifiers and
  // inserts pending shares and cleanup records as children of the winning insert.
  const {
    rows: [row],
  } = await tx.execute<{ id: string }>(sql`
    insert into app.session_artifact_transfers
      (organization_id,work_session_id,device_id,project_id,actor_id,operation_id,request_hash,
       recipient_ids,checkout_generation,device_generation,connection_id,selection,source,policy_revision,
       retention_days,expires_at,retire_at)
    values (${organizationId},${checked.sessionId},${checked.deviceId},${checked.projectId},${userId},${operation},${hash},
       array(select jsonb_array_elements_text(${JSON.stringify(recipients)}::jsonb)::uuid),
       ${checked.checkoutGeneration},${checked.deviceGeneration},${checked.connectionId},
       ${JSON.stringify(checked.selection)}::jsonb,${JSON.stringify(checked.source)}::jsonb,${policy.revision},
       ${policy.retentionDays},${checked.selection.expiresAt},now()+${policy.retentionDays}::int * interval '24 hours')
      on conflict (organization_id,actor_id,operation_id) do nothing returning id`);
  if (!row) throw unavailable();
  return {
    created: true,
    transfer: SessionArtifactTransferStatus.parse({
      status: "pending",
      transferId: row.id,
      expiresAt: new Date(checked.selection.expiresAt).toISOString(),
    }),
  };
}
