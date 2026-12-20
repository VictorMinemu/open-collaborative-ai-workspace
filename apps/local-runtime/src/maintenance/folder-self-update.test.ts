import { randomUUID } from "node:crypto";
import { chmod, readFile, readlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CheckoutArtifact } from "@ocw/contracts";
import { expect, it } from "vitest";
import { nativeFixture } from "../local-folders/native-fixture.js";
import { prepareVersion } from "./self-update.js";
import { fakeNpm, scratchOcwHome, startDistStub, testBundle } from "./self-update-harness.js";

it("stages only the exact embedded helper and preserves the active version on corruption", async () => {
  const { base, metadata } = await nativeFixture();
  const bytes = await readFile(join(base, "ocw-folders"));
  const home = await scratchOcwHome({ installed: { version: "0.3.1", bundle: testBundle("0.3.1") } });
  const stub = await startDistStub();
  const npmPath = await fakeNpm(join(home.ocwHome, "..", "fake-bin"));
  const layout = join(home.ocwHome, "runtime");
  const old = await readlink(join(layout, "current"));
  try {
    await writeFile(join(home.ocwHome, "receipt"), "pending");
    const stage = (data: Buffer) => {
      stub.serve(
        "0.3.2",
        testBundle("0.3.2") +
          "// OCW_FOLDER_HELPERS_V1 " +
          JSON.stringify([{ metadata, bytes: data.toString("base64") }]) +
          "\n",
      );
      return prepareVersion({
        ocwHome: home.ocwHome,
        serverUrl: stub.url,
        env: { PATH: "/usr/bin:/bin", HOME: join(home.ocwHome, "..") },
        manifest: { ...stub.manifest, folderHelpers: [metadata] },
        runId: randomUUID(),
        execPath: process.execPath,
        nodeVersion: process.versions.node,
        requireScratchHome: true,
        npmPath,
      });
    };
    const good = await stage(bytes);
    expect(await readFile(join(layout, "versions", good.sha12, "ocw-folders"))).toEqual(bytes);
    await expect(stage(Buffer.from("corrupt"))).rejects.toMatchObject({ failure: "checksum" });
    const inputs: {
      targets: (CheckoutArtifact & {
        sourceSha256: string;
        license: string;
        format: string;
        base64: string;
      })[];
    } = JSON.parse(
      await readFile(join(import.meta.dirname, "../../native/checkout/service-inputs.json"), "utf8"),
    );
    const artifacts = inputs.targets.map(({ sourceSha256, license, format, base64, ...metadata }) => ({
      metadata,
      bytes: base64,
    }));
    const source = {
      repository: "https://github.com/VictorMinemu/open-collaborative-ai-workspace",
      commit: null,
    };
    const payload = {
      purpose: "service",
      source,
      sourceSha256: inputs.targets[0]!.sourceSha256,
      license: "AGPL-3.0-only",
      artifacts,
    };
    stub.serve(
      "0.3.3",
      [
        "// ocw-runtime OCW_CHECKOUT_REQUIRED_V1",
        "// commonjs",
        `// OCW_FOLDER_HELPERS_V1 ${JSON.stringify([{ metadata, bytes: bytes.toString("base64") }])}`,
        `// OCW_CHECKOUT_HELPERS_V1 ${JSON.stringify(payload)}`,
        testBundle("0.3.3"),
      ].join("\n"),
    );
    const combined = () =>
      prepareVersion({
        ocwHome: home.ocwHome,
        serverUrl: stub.url,
        env: { PATH: "/usr/bin:/bin", HOME: join(home.ocwHome, "..") },
        manifest: {
          ...stub.manifest,
          source,
          folderHelpers: [metadata],
          checkoutHelpers: artifacts.map((a) => a.metadata),
        },
        runId: randomUUID(),
        execPath: process.execPath,
        nodeVersion: process.versions.node,
        requireScratchHome: true,
        npmPath,
      });
    const pair = join(layout, "versions", (await combined()).sha12);
    expect(await readFile(join(pair, "ocw-folders"))).toEqual(bytes);
    const target = artifacts.find(
      (a) => a.metadata.platform === process.platform && a.metadata.arch === process.arch,
    )!;
    expect(await readFile(join(pair, "ocw-checkout"))).toEqual(Buffer.from(target.bytes, "base64"));
    expect((await combined()).reused).toBe(true);
    await chmod(join(pair, "ocw-folders"), 0o700);
    await writeFile(join(pair, "ocw-folders"), "changed");
    await expect(combined()).rejects.toMatchObject({ failure: "checksum" });
    expect(await readFile(join(pair, "ocw-folders"), "utf8")).toBe("changed");
    expect(await readlink(join(layout, "current"))).toBe(old);
    expect(await readFile(join(home.ocwHome, "receipt"), "utf8")).toBe("pending");
  } finally {
    await stub.close();
    home.cleanup();
  }
});
