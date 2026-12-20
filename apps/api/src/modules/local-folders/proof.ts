import { createPublicKey, verify } from "node:crypto";
import {
  canonicalJson,
  FolderClosure,
  FolderSha256,
  type FolderStopProof,
  Id,
  FOLDER_LIMITS as L,
} from "@ocw/contracts";
import { z } from "zod";
import { sha256Hex } from "../../lib/crypto";
import { type FolderLease, generationOf } from "./leases";

/** One retriable operation per generation and purpose, including across
 * an API restart before the handoff has its durable receipt. */
export function followupId(seed: string, action: "handoff" | "cleanup" | "forget" | "apply" | "applied") {
  const hash = sha256Hex("folder-736/" + action + "/" + seed);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}
export function closureOf(l: FolderLease) {
  if (!l.stopId || !l.stageId || !l.dispatchedAt || !["closing", "stopped", "released"].includes(l.phase))
    return null;
  return FolderClosure.parse({
    generation: generationOf(l),
    stageId: l.stageId,
    stopId: l.stopId,
    baseline: l.baseline,
    revision: l.revision,
  });
}

export function validStopSignature(proof: FolderStopProof) {
  try {
    const key = createPublicKey({ key: Buffer.from(proof.publicKey, "base64"), format: "der", type: "spki" });
    const signature = Buffer.from(proof.signature, "base64");
    return (
      key.asymmetricKeyType === "ed25519" &&
      key.export({ format: "der", type: "spki" }).toString("base64") === proof.publicKey &&
      signature.toString("base64") === proof.signature &&
      verify(null, Buffer.from(canonicalJson(proof.evidence)), key, signature)
    );
  } catch {
    return false;
  }
}

export const HandoffFacts = z
  .strictObject({ stopDigest: FolderSha256, empty: z.boolean(), itemIds: z.array(Id).max(L.nodes * 2) })
  .refine((v) => v.empty === (v.itemIds.length === 0) && new Set(v.itemIds).size === v.itemIds.length);
