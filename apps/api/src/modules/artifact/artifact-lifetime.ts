import { ArtifactPolicyRevision, ArtifactRetentionDays, ArtifactStorageMode } from "@ocw/contracts";
import { type Tx, tenantOf, workZonePolicies } from "@ocw/db";
import { sql } from "drizzle-orm";
import { z } from "zod";

export const StoredArtifacts = z.object({
  artifactStorageMode: ArtifactStorageMode,
  artifactRetentionDays: ArtifactRetentionDays,
  artifactPolicyRevision: ArtifactPolicyRevision,
});

/** Shared by admission and policy writes including an organization with no policy row. */
export async function lockArtifactPolicy(tx: Tx, access: "read" | "write"): Promise<void> {
  const key = `work-artifact-policy:${tenantOf(tx).organizationId}`;
  await tx.execute(
    access === "write"
      ? sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`
      : sql`select pg_advisory_xact_lock_shared(hashtextextended(${key},0))`,
  );
}

export type ArtifactStorageCheck = { sensitive: boolean; protectedStorage: boolean } & (
  | { kind: "reserve" }
  | { kind: "pending"; policyRevision: number }
  | {
      kind: "stored";
      policyRevision: number;
      publishedAt: Date;
      /** Persisted transfer.retireAt. The upload lease covers staging only. */
      expiresAt: Date;
      formatVerified: boolean;
      keyVerified: boolean;
    }
);

/** The caller supplies facts from the protected storage adapter and the authoritative
 * session, never a UI flag. The lifetime of a revision can only get shorter. */
export async function decideArtifactStorage(tx: Tx, check: ArtifactStorageCheck) {
  const deny = { allowed: false } as const;
  if (check.sensitive !== false || check.protectedStorage !== true) return deny;
  await lockArtifactPolicy(tx, "read");
  const [row] = await tx
    .select({
      artifactStorageMode: workZonePolicies.artifactStorageMode,
      artifactRetentionDays: workZonePolicies.artifactRetentionDays,
      artifactPolicyRevision: workZonePolicies.artifactPolicyRevision,
      artifactDisabledRevision: workZonePolicies.artifactDisabledRevision,
      now: sql<number>`floor(extract(epoch from clock_timestamp())*1000)::double precision`,
    })
    .from(workZonePolicies)
    .limit(1)
    .for("share");
  const policy = StoredArtifacts.safeParse(row).data;
  if (!row || !policy || policy.artifactStorageMode === "disabled") return deny;
  const {
    artifactStorageMode: mode,
    artifactPolicyRevision: revision,
    artifactRetentionDays: retentionDays,
  } = policy;
  const cutoff = row.artifactDisabledRevision;
  if (!Number.isSafeInteger(cutoff) || cutoff < 0 || cutoff >= revision) return deny;
  const allowed = { allowed: true, mode, revision, retentionDays } as const;
  if (check.kind === "reserve") return allowed;
  if (check.kind === "pending") return check.policyRevision === revision ? allowed : deny;
  if (
    check.kind !== "stored" ||
    !ArtifactPolicyRevision.safeParse(check.policyRevision).success ||
    check.policyRevision <= cutoff ||
    check.policyRevision > revision
  )
    return deny;
  // Both storage modes require a verified envelope. A policy edit is never evidence of a key.
  if (check.formatVerified !== true || check.keyVerified !== true) return deny;
  const published = check.publishedAt.getTime();
  const deadline = Math.min(check.expiresAt.getTime(), published + retentionDays * 86400000);
  if (!(published <= row.now && row.now < deadline)) return deny;
  return { ...allowed, expiresAt: new Date(deadline) };
}
