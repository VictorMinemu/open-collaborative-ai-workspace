import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RuntimeDistStore } from "./distribution.js";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
it("rejects a differently described helper even when the daemon itself hashes correctly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ocw-dist-"));
  const metadata = { platform: "darwin", arch: "arm64", protocol: 1, sha256: digest("one") };
  const code =
    "// test\n// test\n// OCW_FOLDER_HELPERS_V1 " +
    JSON.stringify([{ metadata, bytes: Buffer.from("one").toString("base64") }]) +
    "\n";
  const item = {
    version: "0.6.1",
    file: "ocw-runtime.mjs",
    bytes: Buffer.byteLength(code),
    sha256: digest(code),
    minNode: 24,
    external: [{ name: "@anthropic-ai/claude-agent-sdk", version: "0.3.282" }],
    externalLockSha256: digest("{}"),
    bundled: [],
    source: { repository: "https://example.org", commit: null },
    builtAt: new Date().toISOString(),
  };
  await writeFile(join(dir, item.file), code);
  await writeFile(join(dir, "npm-shrinkwrap.json"), "{}");
  const load = async (sha256: string) => {
    await writeFile(
      join(dir, "manifest.json"),
      JSON.stringify({ ...item, folderHelpers: [{ ...metadata, sha256 }] }),
    );
    return new RuntimeDistStore(dir).load();
  };
  expect(await load(metadata.sha256)).toMatchObject({ manifest: item });
  expect(await load(digest("two"))).toEqual("corrupt");
});
