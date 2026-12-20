import { isDeepStrictEqual } from "node:util";
import {
  SESSION_ARTIFACT_DOCUMENT_MAX_BYTES,
  SessionArtifactUploadInstruction,
  type SessionArtifactUploadRequest,
  sessionArtifactContentType,
} from "@ocw/contracts";
import { type sessionArtifactTransfers, type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { createSessionArtifactKeys } from "./artifact-keys";
import { createSessionArtifactStorage } from "./session-storage";

type Transfer = typeof sessionArtifactTransfers.$inferSelect;
type Binding = {
  transfer: Transfer;
  mode: "enabled" | "encrypted_only";
  maxBytes: number;
  request: SessionArtifactUploadRequest;
};
function unavailable() {
  return new HttpError(503, "storage_unavailable", "File storage is temporarily unavailable");
}

// The runtime route has already acquired the original command, policy and transfer
// locks. Only a server reservation can choose the object name or sealing identity.
function inputs(tx: Tx, core: Core, { transfer: t, request, mode, maxBytes }: Binding) {
  const { manifest } = request;
  const { organizationId, userId } = tenantOf(tx);
  if (
    !userId ||
    userId !== t.actorId ||
    organizationId !== t.organizationId ||
    t.attemptId !== request.attemptId ||
    t.status !== "pending" ||
    t.verification !== "pending" ||
    t.policyRevision !== manifest.policyRevision ||
    sessionArtifactContentType(t.selection.path) !== manifest.contentType ||
    manifest.sizeBytes > Math.min(maxBytes, SESSION_ARTIFACT_DOCUMENT_MAX_BYTES) ||
    !t.claimUntil ||
    Date.parse(t.claimUntil) <= Date.now()
  )
    return null;
  const storage = createSessionArtifactStorage(core.env, core.secretStore, {
    mode,
    maxBytes,
    keys: createSessionArtifactKeys(tx, core.secrets, userId),
  });
  if (!storage) return null;
  return {
    storage,
    scope: {
      organizationId,
      sessionId: t.workSessionId,
      transferId: t.id,
      sizeBytes: manifest.sizeBytes,
      sha256: manifest.sha256,
    },
  };
}

export async function reserveArtifactUpload(tx: Tx, core: Core, binding: Binding) {
  const {
    transfer: t,
    request: { manifest, attemptId },
  } = binding;
  const checked = inputs(tx, core, binding);
  if (!checked) return null;
  if (t.attemptState === "uploading") {
    return t.keyRef &&
      t.uploadUntil &&
      Date.parse(t.uploadUntil) > Date.now() &&
      isDeepStrictEqual(t.manifest, manifest)
      ? t.stagingId
      : null;
  }
  if (t.attemptState !== "claimed" || t.manifest || t.keyRef || t.uploadUntil) return null;
  // Committing the key without the exact cleanup owner would strand it. Throw so
  // both the protected key and transfer transition roll back in that case.
  const stage = await checked.storage.prepare(checked.scope, t.stagingId).catch(() => {
    throw unavailable();
  });
  const bound = await tx.execute<{ bound: boolean }>(sql`
 select app.stage_session_artifact(${t.id},${attemptId},${stage.id},${stage.keyRef},${JSON.stringify(manifest)}::jsonb) as bound`);
  if (!bound.rows[0]?.bound) throw unavailable();
  return stage.id;
}

/** A new authorized transaction only. Signing is local. Uploading the content
 * itself always happens on the device after both transactions have committed. */
export async function issueArtifactUpload(
  tx: Tx,
  core: Core,
  binding: Binding,
  stagingId: string,
): Promise<SessionArtifactUploadInstruction | null> {
  const {
    transfer: t,
    request: { manifest, attemptId },
  } = binding;
  const checked = inputs(tx, core, binding);
  if (
    !checked ||
    t.attemptState !== "uploading" ||
    t.stagingId !== stagingId ||
    !t.keyRef ||
    !t.uploadUntil ||
    !isDeepStrictEqual(manifest, t.manifest)
  )
    return null;
  const deadline = Math.min(Date.parse(t.uploadUntil), Date.parse(t.expiresAt), Date.parse(t.retireAt));
  // Presigning rounds to seconds. Leave one second for creating the response and
  // still reject an unexpectedly delayed signer against the original deadline.
  const seconds = Math.min(300, Math.floor((deadline - Date.now()) / 1000) - 1);
  if (seconds < 1) return null;
  let answer: SessionArtifactUploadInstruction | null = null;
  const stage = { kind: "staging" as const, id: stagingId, keyRef: t.keyRef };
  await checked.storage
    .issue(checked.scope, stage, seconds, async (put, key) => {
      const expires = Date.parse(put.expiresAt);
      if (expires > deadline || expires <= Date.now()) throw unavailable();
      answer = SessionArtifactUploadInstruction.parse({
        ...put,
        version: 1,
        method: "PUT",
        transferId: t.id,
        sessionId: t.workSessionId,
        stagingId,
        attemptId,
        manifest,
        key: key.toString("base64"),
      });
    })
    .catch(() => {
      throw unavailable();
    });
  return answer;
}
