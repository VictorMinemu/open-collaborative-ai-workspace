import { inspectSessionArtifact, type SessionArtifactItem, SessionArtifactManifest } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { notFound } from "../../lib/errors";
import { createSessionArtifactKeys } from "./artifact-keys";
import { createSessionArtifactStorage } from "./session-storage";

// A viewer can never select a transfer, key or storage object. The caller
// passes the currently authorized revision and its server-resolved publisher.
export type ArtifactReadTarget = {
  organizationId: string;
  sessionId: string;
  publisherId: string;
  item: SessionArtifactItem;
};
export const ARTIFACT_CHUNK_BYTES = 256 * 1024;

export async function readSessionArtifactPart(
  core: Core,
  target: ArtifactReadTarget,
  offset: number,
  length: number,
  signal: AbortSignal,
) {
  const { item, sessionId, publisherId, organizationId } = target;
  if (
    signal.aborted ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    length > ARTIFACT_CHUNK_BYTES ||
    offset + length > item.sizeBytes ||
    (!length && item.sizeBytes)
  )
    throw notFound();
  const owner = { organizationId, userId: publisherId };
  try {
    const receipt = await core.db.withTenant(owner, async (tx) => {
      const {
        rows: [row],
      } = await tx.execute<{
        id: string;
        candidate_id: string;
        staging_id: string;
        key_ref: string;
        manifest: unknown;
        artifact_storage_mode: "enabled" | "encrypted_only";
      }>(sql`
        select t.id,t.candidate_id,t.staging_id,t.key_ref,t.manifest,p.artifact_storage_mode
          from app.session_artifacts a
          join app.session_artifact_transfers t on t.organization_id=a.organization_id and t.id=a.transfer_id
          join app.work_zone_policies p on p.organization_id=a.organization_id
          cross join lateral app.session_artifact_binding(a.work_session_id,a.id,a.version) b
        where a.id=${item.artifactId} and a.version=${item.version} and a.work_session_id=${sessionId}
          and a.actor_id=${publisherId} and a.size_bytes=${item.sizeBytes}
          and a.filename=${item.filename} and a.content_type=${item.contentType}
          and b.retire_at>clock_timestamp() and p.artifact_storage_mode in ('enabled','encrypted_only')
          and t.status='published' and t.key_ref is not null`);
      if (!row) throw notFound();
      const manifest = SessionArtifactManifest.parse(row.manifest);
      if (manifest.sizeBytes !== item.sizeBytes || manifest.contentType !== item.contentType)
        throw notFound();
      return { ...row, manifest };
    });
    // No transaction spans a Garage read. Its whole authenticated envelope
    // must verify even for a one-byte range or a zero-length original.
    const storage = createSessionArtifactStorage(core.env, core.secretStore, {
      mode: receipt.artifact_storage_mode,
      maxBytes: core.env.OCW_ATTACHMENT_MAX_BYTES,
      keys: {
        async put() {
          throw notFound();
        },
        async get(aad, id) {
          if (signal.aborted || id !== receipt.key_ref) throw notFound();
          return core.db.withTenant(owner, (tx) =>
            createSessionArtifactKeys(tx, core.secrets, publisherId).get(aad, id),
          );
        },
      },
    });
    if (!storage || signal.aborted) throw notFound();
    const plain = await storage.read(
      {
        organizationId,
        sessionId,
        transferId: receipt.id,
        sizeBytes: item.sizeBytes,
        sha256: receipt.manifest.sha256,
      },
      { kind: "candidate", id: receipt.candidate_id, stagingId: receipt.staging_id, keyRef: receipt.key_ref },
      signal,
    );
    try {
      if (
        signal.aborted ||
        plain.byteLength !== item.sizeBytes ||
        !inspectSessionArtifact(item.filename, item.contentType, plain).ok
      )
        throw notFound();
      return Buffer.from(plain.subarray(offset, offset + length));
    } finally {
      plain.fill(0);
    }
  } catch {
    throw notFound();
  }
}
