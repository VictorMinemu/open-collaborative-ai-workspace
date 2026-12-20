import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type FolderTransfer, FOLDER_LIMITS as L } from "@ocw/contracts";
import { callFixture } from "./call-fixture.js";
import { captureFolderBaseline, savePrivateImage, sealBaseline } from "./capture.js";
import { FolderLocks } from "./locks.js";
import type { FolderRelay } from "./relay.js";
import { buildFolderResult } from "./result.js";
import { FolderStages } from "./stage.js";
import { sealStopped } from "./stop.js";

/** Synthetic accounts, an actual sealed baseline and a distinct private
 * service tree. Only the authenticated transport is supplied in process. */
export async function reviewFixture() {
  const f = await callFixture(["list"]);
  await f.roots.update(f.folderId, async (record) => ({ ...record, grants: [] }));
  const locks = new FolderLocks(f.roots),
    vault = locks.vault;
  const { organizationId, ownerId, deviceId } = f.pairing;
  const identity = {
    ownerId,
    organizationId,
    deviceId,
    agents: [],
    deviceName: "Studio",
    ownerName: "Taylor",
  };
  const p = {
    organizationId,
    ownerId,
    originDeviceId: deviceId,
    serviceDeviceId: randomUUID(),
    folderId: f.folderId,
    preparationId: randomUUID(),
    generation: 1,
    phase: "preparation" as const,
  };
  const at = (path: string) => join(f.root, path);
  await mkdir(at("docs"), { mode: 0o700 });
  for (const [name, value] of Object.entries({
    "docs/alpha.md": "Original alpha.",
    "mode.txt": "Mode note.",
    "old.md": "One unique rename.",
    "remove.md": "Previously saved.",
  })) {
    await writeFile(at(name), value, { flag: "wx", mode: 0o600 });
  }
  const original = await captureFolderBaseline((await f.roots.pinFolderRoot(f.folderId)).volume, {
    kind: "archive",
  });
  await locks.freeze(p, 1, original.baseline, async () => {
    await sealBaseline(vault, p.preparationId, original);
    return true;
  });
  const stages = new FolderStages(f.vault, f.helper, p);
  await stages.initialize();
  await savePrivateImage(stages.incoming, stages.filename(p), original.image);
  const grant = {
    generation: p,
    stageId: randomUUID(),
    revision: 1,
    baseline: original.baseline,
    sha256: original.sha256,
    files: original.files.length,
    bytes: original.image.length,
    runtime: "codex" as const,
    model: "model-1",
    deadline: new Date(Date.now() + 60000).toISOString(),
  };
  await stages.materialize(grant);
  const service = await stages.verifiedTree(p),
    remote = (name: string) => join(service, name);
  await writeFile(remote("docs/alpha.md"), "Edited alpha.\nSecond line.");
  await chmod(remote("mode.txt"), 0o700);
  await rename(remote("old.md"), remote("renamed.md"));
  await rename(remote("remove.md"), join(f.vault, "retained.md"));
  await mkdir(remote("new"), { mode: 0o700 });
  await writeFile(remote("new/readme.md"), "A new note.", { mode: 0o600 });
  const g = { ...p, phase: "execution" as const, sessionId: randomUUID() };
  const closure = {
    stageId: grant.stageId,
    generation: g,
    baseline: original.baseline,
    revision: 1,
    stopId: randomUUID(),
  };
  await sealStopped(stages, closure, async () => true);
  const result = await buildFolderResult(stages, closure);
  if (!result) throw Error("No edited result");
  await locks.release(g);
  const target = {
    preparationId: p.preparationId,
    resultId: randomUUID(),
    originDeviceId: deviceId,
    generation: 1,
  };
  const releaseId = randomUUID();
  const content = {
    bytes: result.image.length,
    sha256: result.sha256,
    manifestSha256: result.manifestSha256,
  };
  const descriptor = {
    generation: g,
    releaseId,
    resultId: target.resultId,
    revision: 1,
    baseline: original.baseline,
    content,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + L.retentionMs).toISOString(),
    items: result.index.result.changes.map(() => ({ itemId: randomUUID(), outcome: "pending" as const })),
  };
  const transfer: FolderTransfer = {
    claimId: randomUUID(),
    objectId: randomUUID(),
    operationId: releaseId,
    generation: g,
    direction: "download",
    purpose: "result",
    revision: 1,
    ...content,
    expiresAt: new Date(Date.now() + L.claimMs).toISOString(),
  };
  const control = {
    live: true,
    grant: descriptor as unknown,
    reply: result.image,
    downloads: 0,
    complete: false,
    extra: async (_route: string, _body?: unknown): Promise<unknown> => {
      throw Error("Unexpected control request");
    },
  };
  const link: FolderRelay = {
    linkId: randomUUID(),
    serverUrl: f.pairing.origin,
    jwt: async () => "synthetic",
    current: () => control.live,
    request: async (route, body) => {
      if (route === "identity") return identity;
      if (route === "")
        return {
          folders: (await f.roots.list()).map(({ folderId, alias, revision, nonce, grants }) => ({
            folderId,
            alias,
            revision,
            nonce,
            grants,
            revokedAt: null,
          })),
        };
      if (route === "results/" + target.resultId + "/grant") return control.grant;
      if (route === "transfers/" + releaseId + "/prepare")
        return { state: control.complete ? "complete" : "ready", transfer };
      return control.extra(route, body);
    },
    fetcher: async (url, init) => {
      if (
        url.origin !== f.pairing.origin ||
        !url.pathname.endsWith("/transfers/" + releaseId) ||
        init.method !== "GET" ||
        init.redirect !== "error"
      )
        throw Error("Wrong download");
      control.downloads++;
      control.complete = true;
      return new Response(new Uint8Array(control.reply), {
        headers: {
          "content-length": String(control.reply.length),
          "content-type": "application/octet-stream",
        },
      });
    },
  };
  return {
    ...f,
    locks,
    localVault: vault,
    identity,
    at,
    g,
    p,
    original,
    result,
    target,
    descriptor,
    link,
    control,
    transfer,
  };
}
