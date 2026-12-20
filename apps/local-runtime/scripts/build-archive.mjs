// The archive process receives no paths. Send only this reviewed, self-contained
// module over stdin and give it one inherited pipe for the bounded data frame.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
export async function buildFolderArchive() {
  return build({
    entryPoints: [fileURLToPath(new URL("../src/local-folders/archive-worker.ts", import.meta.url))],
    absWorkingDir: fileURLToPath(new URL("..", import.meta.url)),
    platform: "node",
    format: "esm",
    target: "node24",
    bundle: true,
    minify: true,
    write: false,
    metafile: true,
    legalComments: "none",
    logLevel: "silent",
  });
}
