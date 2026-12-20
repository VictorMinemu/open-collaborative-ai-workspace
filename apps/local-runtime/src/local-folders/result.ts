import { join } from "node:path";
import {
  canonicalJson,
  compareFolderFiles,
  decodeFolderText,
  type FolderClosure,
  type FolderGeneration,
  FolderHandoff,
  FolderHandoffGrant,
  FolderHandoffReceipt,
  FolderHandoffStatus,
  FolderResultIndex,
  folderResultEntries,
  Id,
  FOLDER_LIMITS as L,
  sameFolderGeneration,
} from "@ocw/contracts";
import { sanitizeString } from "../sanitize.js";
import { captureFolderBaseline, readPrivateImage, savePrivateImage } from "./capture.js";
import { type ImageFile, transform } from "./manifest.js";
import { FolderFault, sha256 } from "./native.js";
import { type FolderRelay, transferImage } from "./relay.js";
import { type FolderStages, fenceKey } from "./stage.js";
import { ordered } from "./state.js";
import { readStopped, sealStopped } from "./stop.js";

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new FolderFault("invalid");
}
export function resultFilename(g: FolderGeneration) {
  return "result-" + Id.parse(g.preparationId) + ".image";
}
export interface SealedResult {
  index: FolderResultIndex;
  files: ImageFile[];
  image: Buffer;
  sha256: string;
  manifestSha256: string;
}

function readResult(plain: Buffer, baseline: string, image: Buffer): SealedResult {
  const end = 4 + plain.readUInt32BE(0);
  requireValid(end <= plain.length);
  const raw = plain.subarray(4, end);
  const index = FolderResultIndex.parse(JSON.parse(raw.toString("utf8")));
  requireValid(
    sha256(canonicalJson(index.base)) === baseline &&
      index.result.baseline === baseline &&
      raw.equals(Buffer.from(canonicalJson(index))),
  );
  let offset = end;
  const files = folderResultEntries(index).map((f) => {
    const bytes = plain.subarray(offset, offset + f.bytes);
    offset += f.bytes;
    const text = decodeFolderText(bytes);
    requireValid(
      bytes.length === f.bytes &&
        sha256(bytes) === f.sha256 &&
        text !== null &&
        sanitizeString(text, []) === text &&
        sanitizeString(f.path, []) === f.path,
    );
    return { path: f.path, mode: f.mode, bytes };
  });
  requireValid(offset === plain.length);
  return { image, files, index, sha256: sha256(image), manifestSha256: sha256(raw) };
}
export async function decodeFolderResult(input: Buffer, baseline: string, deadline = Date.now() + L.scanMs) {
  const image = Buffer.from(input);
  return readResult(await transform(false, image, deadline, true), baseline, image);
}

/** No change can be inferred from an interrupted or partial extraction.
 * Files outside the selected baseline never enter this comparison. */
export async function buildFolderResult(
  stages: FolderStages,
  closure: FolderClosure,
): Promise<SealedResult | null> {
  const g = closure.generation,
    filename = resultFilename(g);
  return stages.serialize(g, async () => {
    const deadline = Date.now() + L.scanMs;
    const proof = await readStopped(stages, g),
      state = await stages.fence.read(fenceKey(g));
    requireValid(
      proof &&
        canonicalJson(proof.evidence.closure) === canonicalJson(closure) &&
        state?.status === "stopped" &&
        state.generation === g.generation &&
        state.preparationId === g.preparationId &&
        state.sessionId === (g.phase === "execution" ? g.sessionId : undefined),
    );
    if (proof.evidence.state === "absent") return null;
    requireValid(proof.evidence.state === "staged");
    try {
      const sealed = await readPrivateImage(stages.incoming, filename);
      return await decodeFolderResult(sealed, closure.baseline, deadline);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
    }
    const stage = await stages.examine(g);
    requireValid(
      stage?.status === "staged" &&
        stage.grant.stageId === closure.stageId &&
        stage.grant.baseline === closure.baseline,
    );
    const original = await stages.baseline(stage.grant);
    const { volume } = await stages.reopen(stage);
    const current = await captureFolderBaseline(volume, { kind: "archive" }, { result: true, deadline });
    const changes = compareFolderFiles(original.manifest, current.manifest);
    const index = FolderResultIndex.parse({
      base: original.manifest,
      result: { version: 1, baseline: closure.baseline, manifest: current.manifest, changes },
    });
    const after = new Map(current.files.map((f) => [f.path, f.bytes]));
    const entries = folderResultEntries(index).map((f) => {
      const body = after.get(f.path);
      requireValid(body && sha256(body) === f.sha256 && body.length === f.bytes);
      return body;
    });
    const raw = Buffer.from(canonicalJson(index)),
      size = Buffer.alloc(4);
    size.writeUInt32BE(raw.length);
    const plain = Buffer.concat([size, raw, ...entries]);
    const image = await transform(true, plain, deadline, true);
    const result = readResult(plain, closure.baseline, image);
    await savePrivateImage(stages.incoming, filename, image);
    requireValid((await readPrivateImage(stages.incoming, filename)).equals(image));
    return result;
  });
}

/** Independent of the Stop response. The platform may see either receipt
 * first and still requires both before it authorizes removal of this copy. */
export async function handoffFolder(
  stages: FolderStages,
  link: FolderRelay,
  cmd: { operationId: string; generation: FolderGeneration },
  drain: () => Promise<boolean>,
) {
  const { generation: g, operationId: id } = cmd;
  const base = "handoffs/" + Id.parse(id) + "/";
  return ordered(join(stages.journal, "handoff-" + id), async () => {
    const { closure, handoffId } = FolderHandoffGrant.parse(
      await link.request(base + "grant", { generation: g }),
    );
    requireValid(link.current() && handoffId === id && sameFolderGeneration(g, closure.generation));
    const stop = await sealStopped(stages, closure, drain);
    const saved = await buildFolderResult(stages, closure);
    const content = saved
      ? { bytes: saved.image.length, sha256: saved.sha256, manifestSha256: saved.manifestSha256 }
      : null;
    const claim = FolderHandoff.parse({ handoffId, stop, content });
    const ready = FolderHandoffStatus.parse(await link.request(base + "prepare", claim));
    if (ready.state === "upload") {
      requireValid(content);
      await transferImage(link, {
        ...content,
        generation: g,
        revision: closure.revision,
        operationId: id,
        direction: "upload",
        purpose: "result",
        dir: stages.incoming,
        file: resultFilename(g),
      });
    }
    const receipt = FolderHandoffReceipt.parse(await link.request(base + "complete", claim));
    requireValid(receipt.handoffId === id && receipt.empty === !saved?.index.result.changes.length);
    // Only an exact later cleanup command can retire the sealed service copy.
    return true;
  });
}
