import { describe, expect, it } from "vitest";
import {
  PDF_VIEWER_OPTIONS,
  PDFJS_BASE,
  PDFJS_VERSION,
  PDFJS_WORKER_SRC,
  pdfDocumentOptions,
  pdfLinkHref,
} from "./pdf-options";

/** 07.25 D-17 / D-29: every pdf.js setting the app uses, and none that turns on scripting, eval or XFA. */
describe("pdf-options", () => {
  it("PDFJS_VERSION is 6.5.438 and PDFJS_BASE is /pdfjs/6.5.438/", () => {
    expect(PDFJS_VERSION).toBe("6.5.438");
    expect(PDFJS_BASE).toBe("/pdfjs/6.5.438/");
  });

  it("the worker is /pdfjs/6.5.438/pdf.worker.min.mjs", () => {
    expect(PDFJS_WORKER_SRC).toBe("/pdfjs/6.5.438/pdf.worker.min.mjs");
  });

  it("enableXfa false and no isEvalSupported key", () => {
    const options = pdfDocumentOptions(new Uint8Array([1]));
    expect(options.enableXfa).toBe(false);
    expect("isEvalSupported" in options).toBe(false);
  });

  it("enableScripting false", () => {
    expect(PDF_VIEWER_OPTIONS.enableScripting).toBe(false);
    expect(PDF_VIEWER_OPTIONS.enableXfa).toBe(false);
    for (const key of Object.keys(PDF_VIEWER_OPTIONS)) {
      expect(key).not.toMatch(/scriptingManager|sandbox|eval/i);
    }
    expect(Object.isFrozen(PDF_VIEWER_OPTIONS)).toBe(true);
  });

  it("cMapUrl, standardFontDataUrl, wasmUrl and iccUrl live under /pdfjs/6.5.438/", () => {
    const options = pdfDocumentOptions(new Uint8Array([1]));
    for (const url of [options.cMapUrl, options.standardFontDataUrl, options.wasmUrl, options.iccUrl]) {
      expect(url.startsWith(PDFJS_BASE)).toBe(true);
      expect(url.endsWith("/")).toBe(true);
    }
    expect(options.cMapUrl).toBe("/pdfjs/6.5.438/cmaps/");
    expect(options.standardFontDataUrl).toBe("/pdfjs/6.5.438/standard_fonts/");
    expect(options.wasmUrl).toBe("/pdfjs/6.5.438/wasm/");
    expect(options.iccUrl).toBe("/pdfjs/6.5.438/iccs/");
    expect(options.cMapPacked).toBe(true);
    expect(options.disableAutoFetch).toBe(true);
    expect(options.stopAtErrors).toBe(false);
  });

  it("data is passed through, never a url key", () => {
    const data = new Uint8Array([37, 80, 68, 70]);
    const options = pdfDocumentOptions(data);
    expect(options.data).toBe(data);
    expect("url" in options).toBe(false);
    expect("rendererSrc" in options).toBe(false);
  });

  it("external links get rel noopener noreferrer nofollow and pass safeUrl", () => {
    expect(PDF_VIEWER_OPTIONS.externalLinkRel).toBe("noopener noreferrer nofollow");
    expect(PDF_VIEWER_OPTIONS.externalLinkTarget).toBe("blank");
    expect(PDF_VIEWER_OPTIONS.annotationMode).toBe("enable");

    expect(pdfLinkHref("https://example.com/a")).toBe("https://example.com/a");
    expect(pdfLinkHref("http://example.com/a?b=1#c")).toBe("http://example.com/a?b=1#c");
    expect(pdfLinkHref("mailto:a@example.com")).toBe("mailto:a@example.com");

    expect(pdfLinkHref("javascript:alert(1)")).toBeUndefined();
    expect(pdfLinkHref("JavaScript:alert(1)")).toBeUndefined();
    expect(pdfLinkHref("java\tscript:x")).toBeUndefined();
    expect(pdfLinkHref("\u0001javascript:x")).toBeUndefined();
    expect(pdfLinkHref("data:text/html,x")).toBeUndefined();
    expect(pdfLinkHref("blob:https://example.com/1")).toBeUndefined();
    expect(pdfLinkHref("file:///etc/passwd")).toBeUndefined();
    expect(pdfLinkHref("/relative")).toBeUndefined();
    expect(pdfLinkHref("relative/page")).toBeUndefined();
    expect(pdfLinkHref("//evil.example/x")).toBeUndefined();
    expect(pdfLinkHref("")).toBeUndefined();
    expect(pdfLinkHref(null)).toBeUndefined();
  });
});
