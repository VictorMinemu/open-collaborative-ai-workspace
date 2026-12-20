import { isDeepStrictEqual } from "node:util";
import {
  inspectSessionArtifact,
  SESSION_ARTIFACT_DOCUMENT_MAX_BYTES,
  type SessionArtifactCompleteRequest,
  SessionArtifactCompletion,
  sessionArtifactContentType,
} from "@ocw/contracts";
import { type Tx, sessionArtifactTransfers as transfers } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { notFound } from "../../lib/errors";
import { createSessionArtifactKeys } from "./artifact-keys";
import { createSessionArtifactStorage } from "./session-storage";
import { SNIFF_BYTES, sniff } from "./sniff";

type Transfer = typeof transfers.$inferSelect;
type Mode = "enabled" | "encrypted_only";
type Authorize = <T>(use: (tx: Tx, transfer: Transfer, mode: Mode) => Promise<T | null>) => Promise<T>;
type Lease = { transfer: Transfer; mode: Mode; keyRef: string };

function receipt(t: Transfer) {
  return SessionArtifactCompletion.parse({
    transferId: t.id,
    attemptId: t.attemptId,
    receiptId: t.receiptId,
  });
}

async function transition(tx: Tx, t: Transfer, action: "begin" | "verify" | "refuse") {
  const result = await tx.execute<{ ok: boolean }>(sql`select app.verify_session_artifact(
 ${t.id},${t.attemptId},${t.attemptGeneration},${t.candidateId},${JSON.stringify(t.manifest)}::jsonb,${action}) as ok`);
  if (!result.rows[0]?.ok || action === "refuse") return null;
  const [current] = await tx.select().from(transfers).where(eq(transfers.id, t.id));
  return current ?? null;
}

async function begin(
  tx: Tx,
  t: Transfer,
  mode: Mode,
  request: SessionArtifactCompleteRequest,
  maxBytes: number,
): Promise<Lease | SessionArtifactCompletion | null> {
  const { manifest } = request;
  if (
    !t.keyRef ||
    t.status !== "pending" ||
    t.ack !== "pending" ||
    t.attemptId !== request.attemptId ||
    t.policyRevision !== manifest.policyRevision ||
    sessionArtifactContentType(t.selection.path) !== manifest.contentType ||
    !isDeepStrictEqual(t.manifest, manifest) ||
    manifest.sizeBytes > Math.min(maxBytes, SESSION_ARTIFACT_DOCUMENT_MAX_BYTES)
  )
    return null;
  if (t.verification === "verified") return receipt(t);
  const current = await transition(tx, t, "begin");
  return current && { transfer: current, mode, keyRef: t.keyRef };
}

function sameAttempt({ transfer: p, mode: policy, keyRef }: Lease, t: Transfer, mode: Mode) {
  return (
    t.id === p.id &&
    t.requestHash === p.requestHash &&
    t.attemptId === p.attemptId &&
    t.attemptGeneration === p.attemptGeneration &&
    t.candidateId === p.candidateId &&
    t.stagingId === p.stagingId &&
    t.keyRef === keyRef &&
    t.attemptState === "verifying" &&
    t.verification === "pending" &&
    mode === policy &&
    isDeepStrictEqual(t.manifest, p.manifest) &&
    !!t.claimUntil &&
    Date.parse(t.claimUntil) > Date.now()
  );
}

async function checkCandidate(core: Core, lease: Lease, authorize: Authorize, maxBytes: number) {
  const { transfer: t, mode, keyRef } = lease;
  const manifest = t.manifest;
  if (!manifest || !t.claimUntil) return false;
  const remaining = Date.parse(t.claimUntil) - Date.now();
  if (!(remaining > 0)) return false;
  // All object I/O shares the original lease, including retries and stream bodies.
  const signal = AbortSignal.timeout(Math.min(remaining, 30_000));
  const storage = createSessionArtifactStorage(core.env, core.secretStore, {
    mode,
    maxBytes,
    keys: {
      async put() {
        throw notFound();
      },
      get: (aad, id) =>
        authorize(async (tx, current, policy) => {
          if (id !== keyRef || !sameAttempt(lease, current, policy)) return null;
          return createSessionArtifactKeys(tx, core.secrets, current.actorId).get(aad, id);
        }),
    },
  });
  if (!storage) return false;
  const scope = {
    organizationId: t.organizationId,
    sessionId: t.workSessionId,
    transferId: t.id,
    sizeBytes: manifest.sizeBytes,
    sha256: manifest.sha256,
  };
  // Only the staging key can be written by the device. Each verifier owns a
  // private copy whose durable cleanup row was checked before leaving begin().
  const candidate = await storage.freeze(
    scope,
    { kind: "staging", id: t.stagingId, keyRef },
    async (record) => {
      await authorize(async (_tx, current, policy) =>
        sameAttempt(lease, current, policy) &&
        record.id === current.candidateId &&
        record.stagingId === current.stagingId &&
        record.keyRef === current.keyRef
          ? true
          : null,
      );
    },
    t.candidateId,
    signal,
  );
  const plain = await storage.read(scope, candidate, signal);
  try {
    const kind = await sniff(plain.subarray(0, SNIFF_BYTES), manifest.contentType);
    if (!kind.ok || kind.raster || kind.contentType !== "application/octet-stream") return false;
    return inspectSessionArtifact(t.selection.path, manifest.contentType, plain).ok;
  } finally {
    plain.fill(0);
  }
}

/** Each authorization owns a separate short transaction. The copy and both
 * authenticated reads happen after commit. Only the device ACK can publish. */
export async function completeSessionArtifact(
  core: Core,
  request: SessionArtifactCompleteRequest,
  maxBytes: number,
  authorize: Authorize,
) {
  const lease = await authorize((tx, t, mode) => begin(tx, t, mode, request, maxBytes));
  if ("receiptId" in lease) return lease;
  const ok = await checkCandidate(core, lease, authorize, maxBytes).catch(() => false);
  return authorize(async (tx, t, mode) => {
    if (!sameAttempt(lease, t, mode)) return null;
    const current = await transition(tx, t, ok ? "verify" : "refuse");
    return current && receipt(current);
  });
}
