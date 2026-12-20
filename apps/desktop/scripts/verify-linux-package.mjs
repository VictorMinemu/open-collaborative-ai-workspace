// Read-only offline command. Place the matching .sig beside the completed
// download. No release URL, public key or trust override is a command option.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { PRODUCTION_RELEASE_TRUST } from "../src/main/release-proof.ts";
import { verifyLinuxFile } from "./linux-release.mjs";
import { readReleaseMetadata } from "./release-proof.mjs";

const refusal = "Linux package verification failed";

export async function verifyLinuxPackage(args, trust = PRODUCTION_RELEASE_TRUST) {
  try {
    const { values } = parseArgs({
      args,
      strict: true,
      allowPositionals: false,
      options: {
        file: { type: "string" },
        type: { type: "string" },
        version: { type: "string" },
      },
    });
    if (args.length !== 6 || !values.file || !values.type || !values.version) throw new Error();
    const pins = structuredClone(trust);
    const file = resolve(values.file);
    if (realpathSync(file) !== file) throw new Error();
    const descriptor = await readReleaseMetadata(`${file}.sig`);
    await verifyLinuxFile(file, values.type, values.version, descriptor.text, pins);
    descriptor.unchanged();
    return values.type === "appimage" ? "Verified Linux x64 AppImage" : "Verified Linux amd64 Debian package";
  } catch {
    throw new Error(refusal);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    console.log(await verifyLinuxPackage(process.argv.slice(2)));
  } catch {
    console.error(refusal);
    process.exitCode = 1;
  }
}
