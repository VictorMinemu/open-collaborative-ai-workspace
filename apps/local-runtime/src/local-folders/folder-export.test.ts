import { randomUUID } from "node:crypto";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FolderPreparation } from "@ocw/contracts";
import { folderDigest } from "@ocw/contracts/folder-channel";
import { FolderExportStart } from "@ocw/contracts/folder-native";
import { expect, it } from "vitest";
import { callFixture } from "./call-fixture.js";
import { FolderCommands } from "./commands.js";
import { FolderConsent } from "./consent.js";
import { FolderLocks } from "./locks.js";
import { sha256 } from "./native.js";
import { applySourceCommand } from "./source.js";

async function fixture() {
  const f = await callFixture(["list"]);
  await f.roots.update(f.folderId, async (r) => ({ ...r, grants: [] }));
  const file = join(f.root, "notes.md");
  await writeFile(file, "Only saved text.");
  const identity = {
    ownerId: f.pairing.ownerId,
    organizationId: f.pairing.organizationId,
    deviceId: f.pairing.deviceId,
    deviceName: "Laptop",
    ownerName: "Dana",
    agents: [],
  };
  const selection = {
    folderId: f.folderId,
    revision: 1,
    startId: randomUUID(),
    originDeviceId: identity.deviceId,
    serviceDeviceId: randomUUID(),
    runtime: "codex" as const,
    model: "model-1",
    source: { kind: "archive" as const },
  };
  const target = {
    selection,
    serviceName: "Studio",
    serviceOwnerName: "Sky",
    serviceOwnerId: randomUUID(),
    administrators: 1,
    targetHash: sha256("target"),
    audienceHash: sha256("viewers"),
    payerHash: sha256("proxy"),
  };
  const generation: FolderPreparation = {
    phase: "preparation",
    folderId: f.folderId,
    originDeviceId: identity.deviceId,
    organizationId: identity.organizationId,
    ownerId: identity.ownerId,
    serviceDeviceId: selection.serviceDeviceId,
    preparationId: randomUUID(),
    generation: 1,
  };
  const operationId = randomUUID();
  const sequence: string[] = [];
  let intent: FolderExportStart | undefined;
  const link = {
    ...f.cloud,
    serverUrl: f.pairing.origin,
    jwt: async () => "synthetic",
    request: async (path: string, body?: unknown) => {
      sequence.push(path);
      expect(JSON.stringify(body ?? null)).not.toContain(f.root);
      expect(JSON.stringify(body ?? null)).not.toContain("Only saved text.");
      if (path === "identity") return identity;
      if (path === "snapshots/preflight") return target;
      if (path === "snapshots/start") {
        intent = FolderExportStart.parse(body);
        return {
          kind: "started",
          generation: 1,
          preparationId: generation.preparationId,
          startId: selection.startId,
        };
      }
      if (path.endsWith("/source")) return intent;
      if (path.endsWith("/prepare") && intent)
        return {
          state: "ready",
          transfer: {
            claimId: randomUUID(),
            objectId: randomUUID(),
            operationId,
            generation,
            revision: 1,
            direction: "upload",
            purpose: "snapshot",
            sha256: intent.sha256,
            manifestSha256: intent.baseline,
            bytes: intent.bytes,
            expiresAt: new Date(Date.now() + 30000).toISOString(),
          },
        };
      return { ok: true };
    },
    fetcher: async (_url: URL, opts: RequestInit) => {
      sequence.push("upload");
      expect(sha256(opts.body as Uint8Array)).toBe(intent?.sha256);
      return new Response("{}", { status: 200 });
    },
  };
  const commands = new FolderCommands(f.roots, link);
  const consent = new FolderConsent({ commands, identity, connection: link }, () => true);
  const preview = await consent.handle({ step: "export-preview", identity, selection });
  if (preview.kind !== "preview") throw Error("Expected a preview");
  const digest = preview.digest;
  const frame = await consent.handle({
    step: "export-review",
    identity,
    proof: { startId: selection.startId, digest },
  });
  if (frame.kind !== "confirm-export") throw Error("Expected a native ticket");
  const confirm = { step: "export-confirm" as const, ticket: frame.ticket, identity, digest };
  const freeze = () => applySourceCommand(f.roots, link, { action: "freeze", operationId, generation });
  return {
    ...f,
    file,
    target,
    confirm,
    preview,
    frame,
    sequence,
    consent,
    freeze,
    generation,
    locks: new FolderLocks(f.roots),
  };
}
it("signs the actual archive preview and confirmation on the private channel without a Git field", async () => {
  const f = await fixture();
  for (const reply of [f.preview, f.frame]) {
    expect(folderDigest(reply)).toBe(folderDigest(JSON.parse(JSON.stringify(reply))));
  }
  expect(f.preview).not.toHaveProperty("commit");
});
it("pins a bot-free native preview and permits no byte before the fresh frozen manifest", async () => {
  const f = await fixture();
  expect(f.sequence).not.toContain("snapshots/start");
  expect((await f.consent.handle(f.confirm)).kind).toBe("started");
  expect((await f.consent.handle(f.confirm)).kind).toBe("refused");
  expect(f.sequence).not.toContain("upload");
  expect(await f.freeze()).toBe(true);
  expect(f.sequence.slice(-4).map((x) => x.split("/").at(-1))).toEqual([
    "frozen",
    "prepare",
    "upload",
    "dispatch",
  ]);
  await expect(f.locks.assertAvailable(f.folderId)).rejects.toThrow("busy");
  expect(await readdir(f.locks.vault)).toContain("baseline-" + f.generation.preparationId + ".image");
});
it("invalidates a preview when contents, destination, payer or audience change while the dialog is open", async () => {
  for (const change of ["file", "destination", "payer", "audience", "cancel"]) {
    const f = await fixture();
    if (change === "file") await writeFile(f.file, "different");
    if (change === "destination") f.target.serviceOwnerId = randomUUID();
    if (change === "payer") f.target.payerHash = sha256("replacement");
    if (change === "audience") f.target.audienceHash = sha256("bigger");
    if (change === "cancel") await f.consent.handle({ ...f.confirm, step: "export-cancel" });
    expect((await f.consent.handle(f.confirm)).kind).toBe("refused");
    expect(f.sequence).not.toContain("snapshots/start");
    await f.locks.assertAvailable(f.folderId);
  }
});
it("cancels before enqueue on a concurrent save after confirmation", async () => {
  const f = await fixture();
  expect((await f.consent.handle(f.confirm)).kind).toBe("started");
  await writeFile(f.file, "later");
  expect(await f.freeze()).toBe(false);
  expect(f.sequence.at(-1)).toMatch(/\/cancel$/);
  expect(f.sequence).not.toContain("upload");
});
