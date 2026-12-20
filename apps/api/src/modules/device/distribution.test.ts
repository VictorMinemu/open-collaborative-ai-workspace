import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeRuntimeDist } from "../../testing-runtime-dist";
import { RuntimeDistStore } from "./distribution";
import { DeviceHub, type DeviceHubOptions } from "./hub";

/**
 * 07.17.1-03 (PD-05, PD-15): the build the workspace serves, read from the device module's one dist store. A temp
 * directory per case; no database, no network.
 */

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ocw-runtime-served-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

// File-format fixtures exercise the API parser only. Never launch these vectors.
describe("checkout artifacts in the served distribution", () => {
  const sourceSha256 = "a".repeat(64);
  const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const artifacts = ["darwin", "linux"].flatMap((platform) =>
    ["arm64", "x64"].map((arch) => {
      const raw = Buffer.alloc(256);
      if (platform === "darwin") {
        raw.writeUInt32LE(0xfeedfacf);
        raw.writeUInt32LE(arch === "arm64" ? 0x0100000c : 0x01000007, 4);
        raw.writeUInt32LE(2, 12);
      } else {
        raw.set([127, 69, 76, 70, 2, 1]);
        raw.writeUInt16LE(3, 16);
        raw.writeUInt16LE(arch === "arm64" ? 183 : 62, 18);
      }
      raw.write(`OCW_CHECKOUT_V1:${platform}:${arch}:${sourceSha256}`, 96);
      return {
        metadata: {
          platform,
          arch,
          protocol: 1,
          basename: "ocw-checkout",
          bytes: raw.length,
          sha256: hash(raw),
        },
        bytes: raw.toString("base64"),
      };
    }),
  );
  const metadata = artifacts.map((a) => a.metadata);
  const source = {
    repository: "https://github.com/VictorMinemu/open-collaborative-ai-workspace",
    commit: null,
  };
  const body = { source, sourceSha256, license: "AGPL-3.0-only", purpose: "service", artifacts };
  async function load(record: unknown, checkoutHelpers: unknown, required = true) {
    const dir = await tempDir();
    const bundle = Buffer.from(
      [
        required ? "// ocw-runtime fixture OCW_CHECKOUT_REQUIRED_V1" : "// ocw-runtime fixture",
        "// commonjs",
        "// OCW_FOLDER_HELPERS_V1 []",
        record === undefined ? "" : `// OCW_CHECKOUT_HELPERS_V1 ${JSON.stringify(record)}`,
        "// fixture",
        "",
      ].join("\n"),
    );
    const { manifest } = await writeRuntimeDist(dir, { bundle });
    await writeFile(
      join(dir, "manifest.json"),
      JSON.stringify({ ...manifest, folderHelpers: [], checkoutHelpers }),
    );
    return new RuntimeDistStore(dir).load();
  }

  it("verifies four independent service targets and preserves older folder-only bundles", async () => {
    expect(await load(body, metadata)).toMatchObject({
      manifest: { checkoutHelpers: metadata, folderHelpers: [] },
    });
    expect(await load(undefined, undefined, false)).toMatchObject({ manifest: { folderHelpers: [] } });
  });
  it("rejects unadvertised, omitted, incomplete, mismatched and substituted records despite a fresh bundle checksum", async () => {
    expect(await load(body, undefined, false)).toBe("corrupt");
    expect(await load(undefined, undefined)).toBe("corrupt");
    expect(await load(undefined, metadata)).toBe("corrupt");
    expect(await load(body, metadata.slice(1))).toBe("corrupt");
    expect(await load(body, [metadata[0], ...metadata.slice(0, 3)])).toBe("corrupt");
    expect(await load({ ...body, artifacts: artifacts.slice(0, 1) }, metadata.slice(0, 1))).toBe("corrupt");
    expect(
      await load({ ...body, purpose: "local", artifacts: artifacts.slice(0, 1) }, metadata.slice(0, 1)),
    ).toBe("corrupt");
    for (const changes of [
      { source: { ...source, commit: "f".repeat(40) } },
      { source: { ...source, repository: "https://example.test" } },
      { sourceSha256: "b".repeat(64) },
      { purpose: "desktop" },
      { license: "MIT" },
      { extra: "unexpected" },
      { artifacts: [{ ...artifacts[0], bytes: artifacts[1]!.bytes }, ...artifacts.slice(1)] },
      { artifacts: [{ ...artifacts[0], bytes: "A".repeat(1398105) }, ...artifacts.slice(1)] },
    ])
      expect(await load({ ...body, ...changes }, metadata)).toBe("corrupt");
  });
  it("checks the machine, executable format, size and checkout marker even with a replacement artifact hash", async () => {
    for (const i of [0, 1, 2, 3]) {
      for (const at of [0, i < 2 ? 4 : 18, 96, 146, -1]) {
        const altered = structuredClone(artifacts);
        const row = altered[i]!;
        const binary = Buffer.from(row.bytes, "base64");
        if (at < 0) row.metadata.bytes++;
        else binary[at] = binary[at]! ^ 1;
        row.bytes = binary.toString("base64");
        row.metadata.sha256 = hash(binary);
        expect(
          await load(
            { ...body, artifacts: altered },
            altered.map((a) => a.metadata),
          ),
        ).toBe("corrupt");
      }
    }
  });
});

describe("RuntimeDistStore.served() (07.17.1-03, PD-05, PD-15)", () => {
  it("is null for a missing dist", async () => {
    expect(await new RuntimeDistStore(join(await tempDir(), "nothing-here")).served()).toBeNull();
  });

  it("is null for a corrupt dist (a bundle that is not the manifest's)", async () => {
    const dir = await tempDir();
    await writeRuntimeDist(dir);
    await writeFile(join(dir, "ocw-runtime.mjs"), "tampered\n");
    expect(await new RuntimeDistStore(dir).served()).toBeNull();
  });

  it("is the version and the first 12 hex of the bundle's sha256 for a verified dist, cached once verified", async () => {
    const dir = await tempDir();
    const { bundle } = await writeRuntimeDist(dir);
    const store = new RuntimeDistStore(dir);
    const build = createHash("sha256").update(bundle).digest("hex").slice(0, 12);
    expect(await store.served()).toEqual({ version: "0.3.1", build });
    // The verified dist is cached: nothing on disk is read again.
    await rm(dir, { recursive: true, force: true });
    expect(await store.served()).toEqual({ version: "0.3.1", build });
  });
});

/** The hub's other dependencies are never touched by `servedRuntime()`; the constructor only stores them. */
const hubOptions = (extra: Partial<DeviceHubOptions> = {}): DeviceHubOptions =>
  ({ db: {}, bus: {}, realtime: {}, audit: {}, log: {}, ...extra }) as unknown as DeviceHubOptions;

describe("DeviceHub.servedRuntime() (07.17.1-03, PD-15)", () => {
  it("is null without a dist source", async () => {
    expect(await new DeviceHub(hubOptions()).servedRuntime()).toBeNull();
  });

  it("is the dist source's answer", async () => {
    const served = { version: "0.3.1", build: "0123456789ab" };
    const hub = new DeviceHub(hubOptions({ runtimeDist: { served: async () => served } }));
    expect(await hub.servedRuntime()).toEqual(served);
    const none = new DeviceHub(hubOptions({ runtimeDist: { served: async () => null } }));
    expect(await none.servedRuntime()).toBeNull();
  });
});
