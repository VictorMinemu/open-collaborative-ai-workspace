import { mkdir, mkdtemp, open, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderSyncRequest, FolderSyncState, FOLDER_LIMITS as limits } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { FolderCommands, type FolderConnection } from "./commands.js";
import { folderIsolationGuidance, probeFolderIsolation } from "./isolation.js";
import { FolderLocks } from "./locks.js";
import { loadFolderHelper, sha256 } from "./native.js";
import { nativeFixture } from "./native-fixture.js";
import { saveRecoveryCopy } from "./recovery.js";
import { FolderRoots } from "./roots.js";
import { commitFolderChange } from "./writer.js";

const id = (n: number) => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");
const ownerId = id(1),
  agentId = id(2),
  organizationId = id(3),
  deviceId = id(4);
const pairing = {
  ownerId,
  organizationId,
  deviceId,
  origin: "https://workspace.invalid",
  pairingId: "e".repeat(64),
};
describe("operator rehearsal", () => {
  it("keeps the runbook aligned with real limits and supported recovery controls", async () => {
    const text = await readFile(
      new URL("../../../../docs/workzone/local-folders.md", import.meta.url),
      "utf8",
    );
    for (const fact of [
      limits.read / 1024 + " KiB",
      limits.write / 1024 + " KiB",
      limits.file / 1024 / 1024 + " MiB",
      limits.nodes.toLocaleString("en-US") + " entries",
      limits.archive / 1024 / 1024 + " MiB",
      limits.capacity / 1024 / 1024 + " MiB",
      limits.retentionMs / 86400000 + " days",
      limits.executionMs / 1000 + " seconds",
      limits.renewMs / 1000 + " seconds",
      limits.confirmationMs / 1000 + " seconds",
      limits.claimMs / 60000 + " minutes",
      "OCW_FOLDER_SERVICE",
      "OCW_ISOLATED_SERVER",
      "ocw-runtime doctor",
      "SHA-256",
      "Review access",
      "Approve once",
      "Return changes",
      "Stop and discard",
      "Retry status",
      "Compare again",
      "View recovery copies",
      "Save a copy",
      "Retry remaining",
      "Git revision",
      "Folder archive",
      "vacant",
      "unsaved",
    ])
      expect(text).toContain(fact);
    for (const issue of [
      "linux_required",
      "delegation_required",
      "namespace_required",
      "adapter_unqualified",
    ] as const)
      expect(text).toContain(folderIsolationGuidance(issue));
    expect(text).not.toMatch(/\b(?:sudo|chmod|rm -rf|psql)\b|(?:Bearer |sk-)[A-Za-z0-9_.-]{12,}/);
  });
  it("reports missing helper or service prerequisites without identifying the root", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "ocw-operator-")));
    const bin = join(home, "release");
    await mkdir(bin, { mode: 0o700 });
    const metadata = {
      platform: process.platform,
      arch: process.arch,
      protocol: 1,
      sha256: sha256("not installed"),
    };
    expect(await loadFolderHelper(bin, metadata)).toBeNull();
    const unavailable = await probeFolderIsolation(home);
    if (unavailable.ready) throw Error("The disposable fixture should fail service qualification");
    const guidance = folderIsolationGuidance(unavailable.reason);
    expect(guidance).toMatch(/^Server folders require /);
    expect(guidance).not.toContain(home);
    expect(guidance).not.toMatch(/[\\/]/);
  });
  it("recovers an interrupted generation after offline withdrawal and preserves a late editor save", async () => {
    const f = await nativeFixture();
    const file = join(f.root, "note.txt");
    const original = "Original note.\n";
    await writeFile(file, original, { mode: 0o600, flag: "wx" });
    const roots = () => new FolderRoots(f.vault, pairing, f.helper);
    const { folderId, alias } = await roots().register(f.root, "Release notes");
    const grant = { agentId, requesterId: ownerId, rights: ["read" as const] };
    let remote: FolderSyncState = {
      folderId,
      alias,
      revision: 1,
      nonce: id(5),
      grants: [grant],
      revokedAt: null,
    };
    await roots().update(folderId, async (r) => ({
      ...r,
      revision: 1,
      nonce: remote.nonce,
      grants: [grant],
    }));
    const generation = {
      organizationId,
      ownerId,
      folderId,
      originDeviceId: deviceId,
      serviceDeviceId: id(6),
      generation: 1,
      phase: "preparation" as const,
      preparationId: id(7),
    };
    await new FolderLocks(roots()).freeze(generation, 1, sha256(original), async () => true);
    let connected = false;
    const link: FolderConnection = {
      linkId: id(8),
      current: () => connected,
      request: async (route, body) => {
        expect(connected).toBe(true);
        if (!route) return { folders: [remote] };
        expect(route).toBe("consent");
        const next = FolderSyncRequest.parse(body);
        expect(next.previousNonce).toBe(remote.nonce);
        expect(next.grants).toEqual([]);
        remote = FolderSyncState.parse({
          folderId,
          alias,
          nonce: next.nonce,
          revision: next.revision,
          grants: [],
          revokedAt: null,
        });
        return remote;
      },
    };
    const narrowed = await new FolderCommands(roots(), link).change(folderId, 1, []);
    expect(narrowed).toMatchObject({ pendingSync: true, grants: [] });
    expect(remote.grants).toEqual([grant]);
    const reboot = new FolderLocks(roots());
    await expect(reboot.assertAvailable(folderId)).rejects.toThrow("busy");
    connected = true;
    await new FolderCommands(roots(), { ...link, linkId: id(9) }).synchronize();
    expect(remote).toMatchObject({ grants: [], revision: 2 });
    await expect(reboot.release({ ...generation, generation: 2 })).rejects.toThrow();
    await expect(reboot.assertAvailable(folderId)).rejects.toThrow("busy");
    const { volume } = await roots().pinFolderRoot(folderId);
    const op = {
      id: id(11),
      path: "note.txt",
      before: { kind: "existing" as const, sha256: sha256(original) },
      text: "Returned note.\n",
    };
    await expect(commitFolderChange(volume, reboot.vault, op, async () => true)).rejects.toThrow("busy");
    expect(await readFile(file, "utf8")).toBe(original);
    const done = { ...generation, phase: "execution" as const, sessionId: id(10) };
    await reboot.release(done);
    await new FolderLocks(roots()).assertAvailable(folderId);
    const editor = await open(file, "r+");
    try {
      expect(await commitFolderChange(volume, reboot.vault, op, async () => true)).toBe("applied");
      const saved = "Late editor save.\n";
      await editor.truncate(0);
      await editor.write(saved, 0, "utf8");
      await editor.sync();
      expect(
        await saveRecoveryCopy(volume, reboot.vault, op.id, "note.txt", sha256(saved), async () => true),
      ).toBe("conflict");
      expect(await readFile(file, "utf8")).toBe(op.text);
      await saveRecoveryCopy(volume, reboot.vault, op.id, "editor-copy.txt", sha256(saved), async () => true);
      expect(await readFile(file, "utf8")).toBe(op.text);
      expect(await readFile(join(f.root, "editor-copy.txt"), "utf8")).toBe(saved);
    } finally {
      await editor.close();
    }
  }, 20000);
});
