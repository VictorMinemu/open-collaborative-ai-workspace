// 07.25 D-17 / D-29: self-host the pdf.js worker and its data files from the app's own origin.
//
// `node scripts/copy-pdfjs.mjs` (run first by `build` and `dev`) copies, from the installed pdfjs-dist, exactly:
//   build/pdf.worker.min.mjs  -> public/pdfjs/<version>/pdf.worker.min.mjs
//   wasm/ (minus quickjs-eval.*), cmaps/, standard_fonts/, iccs/ -> public/pdfjs/<version>/<same folder>/
// Never the main library (it is bundled into the viewer's lazy chunk), never the scripting sandbox bundle or the
// QuickJS eval decoder (PDF JavaScript stays off: no PDFScriptingManager, CVE-2026-16633 class), never `web/` or
// `legacy/`. It refuses any pdfjs-dist other than PDFJS_EXPECTED_VERSION (kept equal to `PDFJS_VERSION` in
// lib/pdf-options.ts and the exact pin in package.json), and writes into a temporary sibling that replaces the
// target only once complete, so a failure never leaves a partial folder. The output folder is gitignored.
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PDFJS_EXPECTED_VERSION = "6.5.438";

/** The single worker file, copied to the root of the versioned folder. */
const WORKER = { from: "build/pdf.worker.min.mjs", to: "pdf.worker.min.mjs" };
/** Data folders the worker fetches by URL (`wasmUrl`, `cMapUrl`, `standardFontDataUrl`, `iccUrl`). */
const FOLDERS = ["wasm", "cmaps", "standard_fonts", "iccs"];

/** Names that never ship, wherever they appear: the scripting sandbox and the eval-based QuickJS decoder. */
function refused(name) {
  return name.startsWith("pdf.sandbox") || name.startsWith("quickjs-eval");
}

async function readPackage(packageDir) {
  const manifest = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8"));
  if (manifest.name !== "pdfjs-dist") {
    throw new Error(`copy-pdfjs: expected the pdfjs-dist package, found "${String(manifest.name)}"`);
  }
  if (manifest.version !== PDFJS_EXPECTED_VERSION) {
    throw new Error(
      `copy-pdfjs: installed pdfjs-dist is ${String(manifest.version)}, the app is built for ${PDFJS_EXPECTED_VERSION}; ` +
        "update the pin, PDFJS_EXPECTED_VERSION and lib/pdf-options.ts together",
    );
  }
}

async function requireExisting(packageDir, rel, kind) {
  const info = await stat(path.join(packageDir, rel)).catch(() => undefined);
  const ok = kind === "file" ? info?.isFile() : info?.isDirectory();
  if (!ok) throw new Error(`copy-pdfjs: pdfjs-dist ${PDFJS_EXPECTED_VERSION} has no ${rel}`);
}

async function listFiles(dir, prefix = "") {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await listFiles(path.join(dir, entry.name), rel)));
    else out.push(rel);
  }
  return out;
}

/**
 * Copies the pdf.js runtime assets of `packageDir` into `outDir` (replacing it) and returns the copied files,
 * relative to `outDir`, sorted. Nothing is written when the package is not pdfjs-dist PDFJS_EXPECTED_VERSION.
 */
export async function copyPdfjs({ packageDir, outDir }) {
  await readPackage(packageDir);
  await requireExisting(packageDir, WORKER.from, "file");
  for (const folder of FOLDERS) await requireExisting(packageDir, folder, "dir");

  const parent = path.dirname(outDir);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(path.join(parent, `.${path.basename(outDir)}-staging-`));
  let previous;
  try {
    await cp(path.join(packageDir, WORKER.from), path.join(staging, WORKER.to));
    for (const folder of FOLDERS) {
      await cp(path.join(packageDir, folder), path.join(staging, folder), {
        recursive: true,
        filter: (source) => !refused(path.basename(source)),
      });
    }
    const copied = (await listFiles(staging)).sort();
    for (const folder of FOLDERS) {
      if (!copied.some((file) => file.startsWith(`${folder}/`))) {
        throw new Error(`copy-pdfjs: pdfjs-dist ${PDFJS_EXPECTED_VERSION} has an empty ${folder}/`);
      }
    }
    if (copied.some((file) => refused(path.posix.basename(file)))) {
      throw new Error("copy-pdfjs: refused file in the copy");
    }

    // Swap in the complete copy: move the earlier one aside, rename, then drop the earlier one.
    if (await stat(outDir).catch(() => undefined)) {
      previous = await mkdtemp(path.join(parent, `.${path.basename(outDir)}-previous-`));
      await rename(outDir, path.join(previous, "copy"));
    }
    await rename(staging, outDir);
    if (previous) await rm(previous, { recursive: true, force: true });
    return copied;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (previous) {
      // Put the earlier copy back if the swap did not happen.
      if (!(await stat(outDir).catch(() => undefined))) {
        await rename(path.join(previous, "copy"), outDir).catch(() => undefined);
      }
      await rm(previous, { recursive: true, force: true });
    }
    throw error;
  }
}

/** The installed package root: resolve its main entry and walk up to the folder whose manifest names pdfjs-dist. */
async function installedPackageDir() {
  const require = createRequire(import.meta.url);
  let dir = path.dirname(require.resolve("pdfjs-dist"));
  for (;;) {
    const manifest = await readFile(path.join(dir, "package.json"), "utf8").catch(() => undefined);
    if (manifest && JSON.parse(manifest).name === "pdfjs-dist") return dir;
    const up = path.dirname(dir);
    if (up === dir) throw new Error("copy-pdfjs: pdfjs-dist is not installed");
    dir = up;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const webDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const outDir = path.join(webDir, "public", "pdfjs", PDFJS_EXPECTED_VERSION);
  try {
    const copied = await copyPdfjs({ packageDir: await installedPackageDir(), outDir });
    console.log(`copy-pdfjs: ${copied.length} files -> public/pdfjs/${PDFJS_EXPECTED_VERSION}/`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
