import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import {
  canonicalJson,
  FolderClosure,
  type FolderCommand,
  FolderGeneration,
  FolderStopEvidence,
  FolderStopProof,
  Ok,
  sameFolderGeneration,
} from "@ocw/contracts";
import type { FolderConnection } from "./commands.js";
import { FolderFault } from "./native.js";
import { type FolderStages, fenceKey } from "./stage.js";
import { loadState, saveState } from "./state.js";

export type StopCommand = Extract<FolderCommand, { action: "stop" }>;
type Drain = () => Promise<boolean>;
function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new FolderFault("stale");
}
function name(g: FolderGeneration) {
  return "stop-" + FolderGeneration.parse(g).preparationId + ".json";
}
async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw new FolderFault("io");
  }
}
function evidenceFor(closure: FolderClosure, state: FolderStopEvidence["state"]) {
  const { generation: g } = closure;
  const evidence = FolderStopEvidence.parse({
    kind: "stopped",
    closure,
    quiescent: true,
    state,
    highWater: g.generation,
  });
  // The ephemeral signing key never leaves this stack. The server checks the
  // addressed command and the current device link before accepting the proof.
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return FolderStopProof.parse({
    evidence,
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    signature: sign(null, Buffer.from(canonicalJson(evidence)), privateKey).toString("base64"),
  });
}
export async function readStopped(stages: FolderStages, g: FolderGeneration) {
  const proof = await loadState(stages.journal, name(g), FolderStopProof);
  if (!proof) return null;
  requireMatch(sameFolderGeneration(proof.evidence.closure.generation, g));
  try {
    const pub = createPublicKey({ key: Buffer.from(proof.publicKey, "base64"), format: "der", type: "spki" });
    const signature = Buffer.from(proof.signature, "base64");
    requireMatch(
      pub.asymmetricKeyType === "ed25519" &&
        pub.export({ format: "der", type: "spki" }).toString("base64") === proof.publicKey &&
        signature.toString("base64") === proof.signature &&
        verify(null, Buffer.from(canonicalJson(proof.evidence)), pub, signature),
    );
  } catch {
    throw new FolderFault("stale");
  }
  return proof;
}

/** The expiration time is a ceiling on authority. Persist the rejection of
 * new work first, then wait for launch, transfer, and group quiescence. Only
 * the server can subsequently supply the Stop id to sign. */
export async function closeLocally(stages: FolderStages, g: FolderGeneration, quiesce: Drain) {
  const k = fenceKey(g);
  await stages.fence.beginClose(k, false, g.phase === "execution" ? g.sessionId : null);
  await stages.drainStage(g);
  await stages.serialize(g, () => stages.fence.close(k, quiesce));
}

async function classify(stages: FolderStages, closure: FolderClosure): Promise<FolderStopEvidence["state"]> {
  const g = closure.generation;
  const record = await stages.examine(g);
  if (!record) {
    if (
      g.phase === "execution" ||
      (await exists(join(stages.incoming, stages.filename(g)))) ||
      (await exists(join(stages.journal, "process-" + g.preparationId + ".json")))
    )
      return "partial";
    return "absent";
  }
  requireMatch(
    record.grant.baseline === closure.baseline &&
      record.grant.revision === closure.revision &&
      record.grant.stageId === closure.stageId,
  );
  if (record.status !== "staged") return "partial";
  const { volume } = await stages.reopen(record);
  const lock = await volume.lock();
  try {
    await volume.check();
    lock.assertHeld();
    return "staged";
  } finally {
    await lock.release();
  }
}

/** Even an apparent duplicate needs a live closure lookup. A disconnected
 * service never guesses which session (if any) won the bind race. */
export async function stopFolderGeneration(
  stages: FolderStages,
  link: FolderConnection,
  cmd: StopCommand,
  quiesce: Drain,
) {
  const { generation: g, operationId: id, stopId } = cmd;
  requireMatch(id === stopId && link.current());
  const base = "stops/" + id + "/";
  const closure = FolderClosure.parse(await link.request(base + "grant", { generation: g }));
  requireMatch(link.current() && closure.stopId === id && sameFolderGeneration(g, closure.generation));
  const receipt = await sealStopped(stages, closure, quiesce);
  requireMatch(link.current());
  Ok.parse(await link.request(base + "stopped", receipt));
  return true;
}

/** Only a fresh, authenticated Stop or handoff grant can supply closure. */
export async function sealStopped(stages: FolderStages, closure: FolderClosure, quiesce: Drain) {
  const g = closure.generation;
  await stages.fenceFirst(g);
  await stages.drainStage(g);
  return stages.serialize(g, async () => {
    const persisted = await readStopped(stages, g);
    const k = fenceKey(g);
    const state = await stages.fence.read(k);
    requireMatch(
      state?.generation === g.generation &&
        state.preparationId === g.preparationId &&
        state.sessionId === (g.phase === "execution" ? g.sessionId : undefined),
    );
    if (persisted) {
      requireMatch(
        (state.status === "stopped" || state.status === "released") &&
          canonicalJson(closure) === canonicalJson(persisted.evidence.closure),
      );
      return persisted;
    }
    requireMatch(state.status === "closing" || state.status === "stopped");
    const record = await stages.examine(g);
    if (record)
      requireMatch(
        record.grant.stageId === closure.stageId &&
          record.grant.baseline === closure.baseline &&
          record.grant.revision === closure.revision,
      );
    if (
      g.phase === "preparation" &&
      (await exists(join(stages.journal, "process-" + g.preparationId + ".json")))
    )
      throw new FolderFault("busy");
    await stages.fence.close(k, quiesce);
    const proof = evidenceFor(closure, await classify(stages, closure));
    await saveState(stages.journal, name(g), proof);
    return proof;
  });
}
