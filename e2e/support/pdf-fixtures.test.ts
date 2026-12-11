import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { brokenPdf, openActionJsPdf, PDF_JS_BEACON, passwordPdf, twelvePagePdf } from "./pdf-fixtures";

/**
 * 07.25-19 (D-17): the four PDF fixtures are well-formed where they should be and behave, in the very pdf.js the web
 * app ships (apps/web's pinned pdfjs-dist, legacy build for Node), exactly as the PDF journeys expect.
 */

const latin1 = (b: Buffer) => b.toString("latin1");

/** Every in-use xref entry's offset points at `N 0 obj`. */
function expectXrefConsistent(pdf: Buffer) {
  const text = latin1(pdf);
  const start = Number(/startxref\s+(\d+)\s+%%EOF\s*$/u.exec(text)?.[1]);
  expect(Number.isInteger(start)).toBe(true);
  expect(text.slice(start, start + 4)).toBe("xref");
  const header = /^xref\s+0 (\d+)\s+/u.exec(text.slice(start));
  expect(header).not.toBeNull();
  const size = Number(header?.[1]);
  const entries = text.slice(start + (header?.[0].length ?? 0)).match(/^\d{10} \d{5} [nf] ?\r?\n/gmu) ?? [];
  expect(entries.length).toBeGreaterThanOrEqual(size);
  for (let n = 1; n < size; n++) {
    const entry = entries[n] ?? "";
    expect(entry.length).toBe(20);
    expect(entry.slice(17, 18)).toBe("n");
    const offset = Number(entry.slice(0, 10));
    expect(text.slice(offset, offset + `${n} 0 obj`.length)).toBe(`${n} 0 obj`);
  }
  expect(new RegExp(`/Size ${size}\\b`, "u").test(text)).toBe(true);
}

describe("PDF fixtures: structure", () => {
  const all = {
    twelve: twelvePagePdf(),
    password: passwordPdf("orchid-42"),
    broken: brokenPdf(),
    openAction: openActionJsPdf("http://127.0.0.1:9"),
  };

  it("every fixture starts with a PDF header and ends with %%EOF; the well-formed ones have a consistent xref", () => {
    for (const [name, pdf] of Object.entries(all)) {
      expect(latin1(pdf.subarray(0, 7)), name).toBe("%PDF-1.");
      expect(latin1(pdf).trimEnd().endsWith("%%EOF"), name).toBe(true);
    }
    expectXrefConsistent(all.twelve);
    expectXrefConsistent(all.password);
    expectXrefConsistent(all.openAction);
  });

  it("twelvePagePdf has 12 page objects and /Count 12", () => {
    const text = latin1(all.twelve);
    expect(text.match(/\/Type \/Page(?!s)/gu)?.length).toBe(12);
    expect(text).toContain("/Count 12");
  });

  it("passwordPdf uses the standard security handler R2 and hides its page text", () => {
    const text = latin1(all.password);
    expect(text).toMatch(/\/Encrypt \d+ 0 R/u);
    expect(text).toMatch(/\/Filter \/Standard \/V 1 \/R 2\b/u);
    expect(/\/O <([0-9a-f]{64})>/u.test(text)).toBe(true);
    expect(/\/U <([0-9a-f]{64})>/u.test(text)).toBe(true);
    expect(text).toMatch(/\/ID \[<[0-9a-f]{32}> <[0-9a-f]{32}>\]/u);
    expect(text).not.toContain("Confidential");
    expect(text).not.toContain("orchid-42");
  });

  it("openActionJsPdf runs JavaScript on open toward the beacon", () => {
    const text = latin1(all.openAction);
    expect(PDF_JS_BEACON).toBe("pdf-js");
    expect(text).toContain("/OpenAction");
    expect(text).toContain("/S /JavaScript");
    expect(text).toMatch(/\/JS \([^\n]*http:\/\/127\.0\.0\.1:9\/__beacon\/pdf-js/u);
    expect(text).toContain("/Names << /JavaScript");
  });

  it("brokenPdf holds no object, xref or trailer", () => {
    const text = latin1(all.broken);
    for (const word of ["obj", "xref", "trailer"]) expect(text).not.toContain(word);
    expect(all.broken.length).toBeGreaterThan(2048);
  });

  it("the fixtures are deterministic", () => {
    expect(twelvePagePdf().equals(all.twelve)).toBe(true);
    expect(passwordPdf("orchid-42").equals(all.password)).toBe(true);
    expect(brokenPdf().equals(all.broken)).toBe(true);
  });
});

/** An independent R2 check (ISO 32000-1 § 7.6.3.3 Algorithms 2 and 4), not the fixture module's own code. */
describe("the password fixture follows the standard security handler", () => {
  const PAD = Buffer.from("28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a", "hex");
  const rc4 = (key: Buffer, data: Buffer) => {
    const s = Array.from({ length: 256 }, (_, i) => i);
    for (let i = 0, j = 0; i < 256; i++) {
      j = (j + (s[i] ?? 0) + (key[i % key.length] ?? 0)) & 255;
      [s[i], s[j]] = [s[j] ?? 0, s[i] ?? 0];
    }
    const out = Buffer.alloc(data.length);
    for (let n = 0, i = 0, j = 0; n < data.length; n++) {
      i = (i + 1) & 255;
      j = (j + (s[i] ?? 0)) & 255;
      [s[i], s[j]] = [s[j] ?? 0, s[i] ?? 0];
      out[n] = (data[n] ?? 0) ^ (s[((s[i] ?? 0) + (s[j] ?? 0)) & 255] ?? 0);
    }
    return out;
  };
  const padded = (pw: string) => Buffer.concat([Buffer.from(pw, "latin1"), PAD]).subarray(0, 32);
  const uFor = (pw: string, o: Buffer, p: number, id0: Buffer) => {
    const pBytes = Buffer.alloc(4);
    pBytes.writeInt32LE(p);
    const key = createHash("md5")
      .update(Buffer.concat([padded(pw), o, pBytes, id0]))
      .digest()
      .subarray(0, 5);
    return rc4(key, PAD);
  };

  it("recomputing U from the right password equals /U; from a wrong one it differs", () => {
    const text = latin1(passwordPdf("orchid-42"));
    const o = Buffer.from(/\/O <([0-9a-f]{64})>/u.exec(text)?.[1] ?? "", "hex");
    const u = Buffer.from(/\/U <([0-9a-f]{64})>/u.exec(text)?.[1] ?? "", "hex");
    const p = Number(/\/P (-?\d+)/u.exec(text)?.[1]);
    const id0 = Buffer.from(/\/ID \[<([0-9a-f]{32})>/u.exec(text)?.[1] ?? "", "hex");
    expect(p).toBe(-4);
    expect(uFor("orchid-42", o, p, id0).equals(u)).toBe(true);
    expect(uFor("wrong", o, p, id0).equals(u)).toBe(false);
    // The owner entry is RC4 of the padded user password under md5(padded owner password)[0..5] (Algorithm 3).
    const ownerKey = createHash("md5").update(padded("orchid-42-owner")).digest().subarray(0, 5);
    expect(rc4(ownerKey, o).equals(padded("orchid-42"))).toBe(true);
  });
});

interface PdfTextContent {
  items: Array<{ str?: string }>;
}
interface PdfPage {
  getTextContent(): Promise<PdfTextContent>;
}
interface PdfDocument {
  numPages: number;
  getPage(n: number): Promise<PdfPage>;
}
/** pdf.js 6 destroys a document through its loading task (the proxy's own `destroy()` is gone). */
interface PdfLoadingTask {
  promise: Promise<PdfDocument>;
  destroy(): Promise<void>;
}
interface PdfJs {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument(src: {
    data: Uint8Array;
    password?: string;
    disableFontFace: boolean;
    verbosity: number;
  }): PdfLoadingTask;
}

/** The pdf.js apps/web pins, legacy build (the Node one), with its worker set. */
async function loadPdfJs(): Promise<PdfJs> {
  const webPackage = fileURLToPath(new URL("../../apps/web/package.json", import.meta.url));
  const require = createRequire(webPackage);
  const lib = (await import(pathToFileURL(require.resolve("pdfjs-dist/legacy/build/pdf.mjs")).href)) as PdfJs;
  lib.GlobalWorkerOptions.workerSrc = pathToFileURL(
    require.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs"),
  ).href;
  return lib;
}

const tasks: PdfLoadingTask[] = [];
const open = (pdfjs: PdfJs, pdf: Buffer, password?: string) => {
  const task = pdfjs.getDocument({
    data: new Uint8Array(pdf),
    ...(password === undefined ? {} : { password }),
    disableFontFace: true,
    verbosity: 0,
  });
  tasks.push(task);
  return task.promise;
};
afterEach(async () => {
  await Promise.all(tasks.splice(0).map((task) => task.destroy()));
});

const pageText = async (doc: PdfDocument, n: number) =>
  (await (await doc.getPage(n)).getTextContent()).items.map((item) => item.str ?? "").join(" ");

const rejection = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { name?: string; code?: number };
  }
  throw new Error("expected the document to be refused");
};

describe("PDF fixtures in the installed pdf.js", () => {
  it("twelvePagePdf has 12 pages and exactly 14 matches of total", async () => {
    const pdfjs = await loadPdfJs();
    const doc = await open(pdfjs, twelvePagePdf());
    expect(doc.numPages).toBe(12);
    let matches = 0;
    for (let n = 1; n <= 12; n++) {
      const text = await pageText(doc, n);
      expect(text).toContain(`Page ${n} of 12`);
      matches += text.match(/total/giu)?.length ?? 0;
    }
    expect(await pageText(doc, 1)).toContain("Quarterly report");
    expect(matches).toBe(14);
  });

  it("passwordPdf asks for a password, refuses a wrong one and opens with the right one", async () => {
    const pdfjs = await loadPdfJs();
    const pdf = passwordPdf("orchid-42");
    const none = await rejection(open(pdfjs, pdf));
    expect(none.name).toBe("PasswordException");
    expect(none.code).toBe(1);
    const wrong = await rejection(open(pdfjs, pdf, "wrong"));
    expect(wrong.name).toBe("PasswordException");
    expect(wrong.code).toBe(2);
    const doc = await open(pdfjs, pdf, "orchid-42");
    expect(doc.numPages).toBe(1);
    expect(await pageText(doc, 1)).toContain("Confidential plan");
  });

  it("brokenPdf fails without a password error", async () => {
    const pdfjs = await loadPdfJs();
    const error = await rejection(open(pdfjs, brokenPdf()));
    expect(error.name).not.toBe("PasswordException");
  });

  it("openActionJsPdf opens (one page)", async () => {
    const pdfjs = await loadPdfJs();
    const doc = await open(pdfjs, openActionJsPdf());
    expect(doc.numPages).toBe(1);
    expect(await pageText(doc, 1)).toContain("Scripting test");
  });
});
