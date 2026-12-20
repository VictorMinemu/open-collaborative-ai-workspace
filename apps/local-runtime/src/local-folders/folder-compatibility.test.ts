import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapabilitiesFrame, FolderCapabilities, HelloFrame, supportsFolderCommand } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { FolderBusy } from "./busy.js";
import { loadFolderHelper, sha256 } from "./native.js";
import { containsPrivateService, FolderServiceRuntime } from "./service.js";

const hello = {
  type: "hello",
  protocolVersion: 1,
  device: { name: "Local", platform: "darwin", host: "desktop" },
  runtimes: [{ id: "codex", installed: true, version: "0.172.0", loggedIn: true }],
};
const report = { type: "capabilities", catalogs: [], fullAccessOptIn: false };
describe("independent folder negotiation", () => {
  it("makes unsupported revisions unavailable without disrupting direct Work Zone or another capability", () => {
    for (const folders of [
      undefined,
      { source: { version: 2, write: true } },
      { service: { version: 2, isolated: true, supervised: true, proxyOnly: true, runtimes: ["codex"] } },
      { source: { version: 1 } },
      { source: { version: 1, write: true }, unexpected: true },
    ]) {
      expect(FolderCapabilities.safeParse(folders).success).toBe(false);
      const legacy = HelloFrame.parse({ ...hello, promptFiles: 1, folders });
      expect(legacy.runtimes).toEqual(hello.runtimes);
      expect(legacy.promptFiles).toBe(1);
      expect(legacy.folders).toBeUndefined();
      const other = CapabilitiesFrame.parse({ ...report, folders });
      expect(other.folders).toBeUndefined();
      expect(other.fullAccessOptIn).toBe(false);
    }
    expect(HelloFrame.safeParse({ ...hello, runtimes: "unsupported" }).success).toBe(false);
    expect(CapabilitiesFrame.safeParse({ ...report, catalogs: "unsupported" }).success).toBe(false);
  });
  it("respects a read-only source, proxy eligibility and recovery-only service", () => {
    const device = randomUUID();
    const generation = {
      phase: "preparation" as const,
      organizationId: randomUUID(),
      ownerId: randomUUID(),
      folderId: randomUUID(),
      generation: 3,
      preparationId: randomUUID(),
      originDeviceId: randomUUID(),
      serviceDeviceId: device,
    };
    const operationId = randomUUID(),
      folderId = generation.folderId;
    const source = HelloFrame.parse({ ...hello, folders: { source: { version: 1, write: false } } }).folders;
    expect(
      supportsFolderCommand(
        source,
        { action: "read", operationId, folderId, revision: 1 },
        generation.originDeviceId,
        false,
      ),
    ).toBe(true);
    expect(
      supportsFolderCommand(
        source,
        { action: "write", operationId, folderId, revision: 1 },
        generation.originDeviceId,
        false,
      ),
    ).toBe(false);
    const stage = { action: "stage" as const, operationId, generation };
    const service = FolderCapabilities.parse({
      service: { version: 1, isolated: true, supervised: true, proxyOnly: true, runtimes: ["codex"] },
    });
    expect(supportsFolderCommand(service, stage, device, true)).toBe(true);
    expect(supportsFolderCommand(service, stage, device, false)).toBe(false);
    expect(supportsFolderCommand(service, stage, generation.originDeviceId, true)).toBe(false);
    expect(supportsFolderCommand({ recovery: 1 }, stage, device, true)).toBe(false);
    expect(
      supportsFolderCommand(
        { recovery: 1 },
        { ...stage, action: "stop", stopId: randomUUID() },
        device,
        false,
      ),
    ).toBe(true);
  });
  it("does not announce an unknown helper or initialize a service on an unqualified host", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "ocw-legacy-")));
    const data = "unqualified companion";
    await writeFile(join(home, "ocw-folders"), data, { flag: "wx", mode: 0o555 });
    const table = { platform: process.platform, arch: process.arch, sha256: sha256(data), protocol: 1 };
    for (const meta of [
      { ...table, protocol: 2 },
      { ...table, platform: "unknown" },
      { ...table, arch: "unsupported" },
    ])
      expect(await loadFolderHelper(home, meta)).toBeNull();
    const fail = () => {
      throw Error("No network or retirement expected");
    };
    const host = await FolderServiceRuntime.create({
      home,
      eligible: false,
      isCurrentBearer: () => false,
      serverUrl: "https://workspace.invalid",
      allowed: () => false,
      connected: () => false,
      jwt: fail,
      retired: fail,
      busy: new FolderBusy(),
    });
    expect(host.detect()).toEqual([]);
    expect(host.capabilities(HelloFrame.parse(hello).runtimes, true)).toBeUndefined();
    expect(await containsPrivateService(home)).toBe(false);
    expect(await readdir(home)).toEqual(["ocw-folders"]);
  });
});
