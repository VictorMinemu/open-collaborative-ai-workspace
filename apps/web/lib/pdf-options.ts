/**
 * Every pdf.js setting the app uses (07.25 D-17, D-29), in one module of plain data and functions: it imports
 * nothing from pdf.js, so it costs nothing in the main bundle, and the PDF viewer reads all of its worker URL,
 * `getDocument` options and viewer/link settings from here.
 *
 * Security posture, pinned to pdfjs-dist 6.5.438 (exact in package.json, version-checked by
 * scripts/copy-pdfjs.mjs):
 * - No PDF JavaScript: `enableScripting: false` and no `PDFScriptingManager` ever constructed (the pdf.js viewer
 *   only runs scripts through one); the sandbox bundle and the QuickJS eval decoder are never shipped.
 *   GHSA-hq66-cqwq-w95j / CVE-2026-16633 (script execution on open, vector: scripting on) is fixed in 6.2.108.
 * - No eval: `isEvalSupported` was removed in 4.2.67 together with the font `eval` path of
 *   GHSA-wgrm-67xf-hhpq / CVE-2024-4367, so there is no such option to set.
 * - No XFA forms: `enableXfa: false`.
 * - Self-hosted assets: the worker, wasm decoders, cMaps, standard fonts and ICC profiles come only from the
 *   app's own origin under `PDFJS_BASE`, never a CDN. No `rendererSrc` (the optional 6.x renderer worker stays off).
 * - The document is handed over as bytes (`data`); pdf.js never fetches it by URL.
 * - External links open only through `pdfLinkHref` (safeUrl, then absolute http/https/mailto), in a new tab.
 */
import { safeUrl } from "@/components/markdown/safe-url";

export const PDFJS_VERSION = "6.5.438";

/** The versioned public folder scripts/copy-pdfjs.mjs fills at build and dev. */
export const PDFJS_BASE = `/pdfjs/${PDFJS_VERSION}/`;

/** `GlobalWorkerOptions.workerSrc`, set before the first document loads. */
export const PDFJS_WORKER_SRC = `${PDFJS_BASE}pdf.worker.min.mjs`;

/** The `getDocument` parameters the viewer passes (each key checked against pdfjs-dist 6.5.438's `api.d.ts`). */
export interface PdfDocumentOptions {
  data: Uint8Array;
  cMapUrl: string;
  cMapPacked: true;
  standardFontDataUrl: string;
  wasmUrl: string;
  iccUrl: string;
  enableXfa: false;
  disableAutoFetch: true;
  stopAtErrors: false;
}

export function pdfDocumentOptions(data: Uint8Array): PdfDocumentOptions {
  return {
    data,
    cMapUrl: `${PDFJS_BASE}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${PDFJS_BASE}standard_fonts/`,
    wasmUrl: `${PDFJS_BASE}wasm/`,
    iccUrl: `${PDFJS_BASE}iccs/`,
    enableXfa: false,
    disableAutoFetch: true,
    stopAtErrors: false,
  };
}

/**
 * The app's own viewer settings. The viewer maps `annotationMode: "enable"` to pdf.js's `AnnotationMode.ENABLE`
 * (links and annotations drawn, no form scripting) and `externalLinkTarget: "blank"` to `LinkTarget.BLANK` when it
 * builds the components. pdf.js 6.5.438's `PDFViewer` has no `enableScripting` option: scripting is on only with a
 * scripting manager, which the viewer never constructs; `enableScripting` here records that decision.
 */
export const PDF_VIEWER_OPTIONS = Object.freeze({
  enableScripting: false,
  enableXfa: false,
  annotationMode: "enable",
  externalLinkTarget: "blank",
  externalLinkRel: "noopener noreferrer nofollow",
} as const);

const LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/**
 * The URL a link inside a PDF may open, or `undefined` to keep it inert. `safeUrl` first (control characters
 * stripped, only http, https and mailto), then only absolute URLs: a relative reference would resolve against the
 * app's own origin, which a document must not be able to navigate.
 */
export function pdfLinkHref(url: string | null | undefined): string | undefined {
  const safe = safeUrl(url);
  if (safe === undefined) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(safe);
  } catch {
    return undefined;
  }
  return LINK_PROTOCOLS.has(parsed.protocol) ? safe : undefined;
}
