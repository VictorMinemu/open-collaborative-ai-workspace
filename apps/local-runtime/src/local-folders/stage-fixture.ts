import { randomUUID } from "node:crypto";
import { FolderStageGrant } from "@ocw/contracts";
import { savePrivateImage } from "./capture.js";
import { encodeFolderImage } from "./manifest.js";
import { nativeFixture } from "./native-fixture.js";
import { FolderStages } from "./stage.js";

/** Inert private bytes only. This fixture cannot qualify a host or launch an adapter. */
export async function stageFixture(git = false, store = true) {
  const f = await nativeFixture();
  const image = await encodeFolderImage(
    [
      { path: "docs/notes.md", mode: 0o644, bytes: Buffer.from("Saved note.") },
      { path: "readme.md", mode: 0o700, bytes: Buffer.from("Test documentation.") },
    ],
    git ? "c".repeat(40) : undefined,
  );
  const grant = FolderStageGrant.parse({
    generation: {
      phase: "preparation",
      folderId: randomUUID(),
      organizationId: randomUUID(),
      ownerId: randomUUID(),
      originDeviceId: randomUUID(),
      serviceDeviceId: randomUUID(),
      generation: 1,
      preparationId: randomUUID(),
    },
    stageId: randomUUID(),
    revision: 1,
    baseline: image.baseline,
    sha256: image.sha256,
    bytes: image.image.length,
    files: image.files.length,
    runtime: "codex",
    model: "model-1",
    deadline: new Date(Date.now() + 60000).toISOString(),
  });
  const stages = new FolderStages(f.vault, f.helper, grant.generation);
  await stages.initialize();
  if (store) await savePrivateImage(stages.incoming, stages.filename(grant.generation), image.image);
  return { ...f, grant, stages, image };
}
