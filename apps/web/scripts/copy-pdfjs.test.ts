import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** The `.mjs` script has no types (`allowJs: false`); this is the surface the tests use. */
interface CopyPdfjsModule {
  PDFJS_EXPECTED_VERSION: string;
  copyPdfjs(options: { packageDir: string; outDir: string }): Promise<string[]>;
}

// A computed specifier, so TypeScript does not try to resolve (and type) the `.mjs` file itself.
const scriptUrl = new URL("./copy-pdfjs.mjs", import.meta.url).href;
const { copyPdfjs, PDFJS_EXPECTED_VERSION } = (await import(scriptUrl)) as CopyPdfjsModule;

/** What the copy must ship, relative to the versioned public folder. */
const SHIPPED = [
  "cmaps/78-EUC-H.bcmap",
  "cmaps/LICENSE",
  "iccs/CGATS001Compat-v2-micro.icc",
  "iccs/LICENSE",
  "pdf.worker.min.mjs",
  "standard_fonts/FoxitSerif.pfb",
  "standard_fonts/LiberationSans-Regular.ttf",
  "wasm/LICENSE_OPENJPEG",
  "wasm/jbig2.wasm",
  "wasm/jbig2_nowasm_fallback.js",
  "wasm/openjpeg.wasm",
  "wasm/qcms_bg.wasm",
];

/** Files a real pdfjs-dist carries that must never reach `public/`. */
const NEVER_SHIPPED = [
  "build/pdf.mjs",
  "build/pdf.min.mjs",
  "build/pdf.sandbox.mjs",
  "build/pdf.sandbox.min.mjs",
  "build/pdf.renderer.min.mjs",
  "wasm/quickjs-eval.js",
  "wasm/quickjs-eval.wasm",
  "web/pdf_viewer.mjs",
  "legacy/build/pdf.mjs",
];

let root: string;

async function fakePackage(version: string, options: { omit?: string[] } = {}): Promise<string> {
  const packageDir = path.join(root, "node_modules", "pdfjs-dist");
  await mkdir(packageDir, { recursive: true });
  await writeFile(path.join(packageDir, "package.json"), JSON.stringify({ name: "pdfjs-dist", version }));
  const sources = [
    "build/pdf.worker.min.mjs",
    ...SHIPPED.filter((file) => file !== "pdf.worker.min.mjs"),
    ...NEVER_SHIPPED,
  ];
  for (const file of sources) {
    if (options.omit?.includes(file)) continue;
    const target = path.join(packageDir, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, `stand-in for ${file}`);
  }
  return packageDir;
}

async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await listFiles(path.join(dir, entry.name), rel)));
    else out.push(rel);
  }
  return out.sort();
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ocw-copy-pdfjs-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 07.25 D-17 / D-29: the pdf.js worker and data files are self-hosted from one versioned folder. */
describe("copy-pdfjs", () => {
  it("pins the version the app is built for", () => {
    expect(PDFJS_EXPECTED_VERSION).toBe("6.5.438");
  });

  it("the plan copies the worker and the wasm, cmaps, standard_fonts and iccs folders", async () => {
    const packageDir = await fakePackage("6.5.438");
    const outDir = path.join(root, "public", "pdfjs", "6.5.438");

    const copied = await copyPdfjs({ packageDir, outDir });

    expect(copied).toEqual(SHIPPED);
    expect(await listFiles(outDir)).toEqual(SHIPPED);
    expect(await readFile(path.join(outDir, "pdf.worker.min.mjs"), "utf8")).toBe(
      "stand-in for build/pdf.worker.min.mjs",
    );
  });

  it("it never copies pdf.sandbox.mjs or wasm/quickjs-eval.*", async () => {
    const packageDir = await fakePackage("6.5.438");
    const outDir = path.join(root, "public", "pdfjs", "6.5.438");

    const copied = await copyPdfjs({ packageDir, outDir });
    const shipped = await listFiles(outDir);

    for (const file of [...copied, ...shipped]) {
      expect(file).not.toMatch(/pdf\.sandbox|quickjs-eval|pdf\.mjs$|pdf\.min\.mjs$|pdf\.renderer/);
      expect(file).not.toMatch(/^(web|legacy|build)\//);
    }
  });

  it("replaces an earlier copy instead of merging into it", async () => {
    const packageDir = await fakePackage("6.5.438");
    const outDir = path.join(root, "public", "pdfjs", "6.5.438");
    await mkdir(outDir, { recursive: true });
    await writeFile(path.join(outDir, "pdf.sandbox.mjs"), "left over");

    await copyPdfjs({ packageDir, outDir });

    expect(await listFiles(outDir)).toEqual(SHIPPED);
    expect(await readdir(path.dirname(outDir))).toEqual(["6.5.438"]);
  });

  it("a pdfjs-dist other than 6.5.438 fails", async () => {
    const packageDir = await fakePackage("6.6.0");
    const outDir = path.join(root, "public", "pdfjs", "6.5.438");

    await expect(copyPdfjs({ packageDir, outDir })).rejects.toThrow(/6\.6\.0.*6\.5\.438|6\.5\.438.*6\.6\.0/);
    expect(existsSync(outDir)).toBe(false);
    expect(existsSync(path.join(root, "public"))).toBe(false);
  });

  it("a package that is not pdfjs-dist fails", async () => {
    const packageDir = await fakePackage("6.5.438");
    await writeFile(
      path.join(packageDir, "package.json"),
      JSON.stringify({ name: "pdfjs-fork", version: "6.5.438" }),
    );
    const outDir = path.join(root, "public", "pdfjs", "6.5.438");

    await expect(copyPdfjs({ packageDir, outDir })).rejects.toThrow(/pdfjs-dist/);
    expect(existsSync(outDir)).toBe(false);
  });

  it("a missing worker file fails without a partial copy", async () => {
    const packageDir = await fakePackage("6.5.438", { omit: ["build/pdf.worker.min.mjs"] });
    const parent = path.join(root, "public", "pdfjs");
    const outDir = path.join(parent, "6.5.438");

    await expect(copyPdfjs({ packageDir, outDir })).rejects.toThrow(/pdf\.worker\.min\.mjs/);
    expect(existsSync(outDir)).toBe(false);
    // No temporary sibling is left behind either.
    expect(existsSync(parent) ? await readdir(parent) : []).toEqual([]);
  });

  it("a failed copy keeps the earlier complete copy in place", async () => {
    const packageDir = await fakePackage("6.5.438", {
      omit: ["iccs/CGATS001Compat-v2-micro.icc", "iccs/LICENSE"],
    });
    const outDir = path.join(root, "public", "pdfjs", "6.5.438");
    await mkdir(outDir, { recursive: true });
    await writeFile(path.join(outDir, "pdf.worker.min.mjs"), "earlier copy");

    await expect(copyPdfjs({ packageDir, outDir })).rejects.toThrow(/iccs/);
    expect(await listFiles(outDir)).toEqual(["pdf.worker.min.mjs"]);
    expect(await readdir(path.dirname(outDir))).toEqual(["6.5.438"]);
  });
});
