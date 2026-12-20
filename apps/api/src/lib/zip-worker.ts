// Give each parser exactly its entry script and the standalone ZIP core.
// Neither package resolution nor a directory read is allowed in the child.
import { constants, copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const coreSource = createRequire(import.meta.url).resolve("@ocw/contracts/folder-zip-core");
export function prepareZipWorker(source: URL, opts: { workerUrl?: URL; coreUrl?: URL }) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "ocw-parser-"));
  const close = () => rmSync(dir, { recursive: true, force: true });
  try {
    const script = opts.workerUrl ? realpathSync(fileURLToPath(opts.workerUrl)) : join(dir, "worker.mjs");
    const core = join(dir, "zip-core.mjs");
    if (!opts.workerUrl) copyFileSync(source, script, constants.COPYFILE_EXCL);
    copyFileSync(opts.coreUrl ?? coreSource, core, constants.COPYFILE_EXCL);
    return { script, core, close };
  } catch (error) {
    close();
    throw error;
  }
}
