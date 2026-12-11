import { describe, expect, it } from "vitest";
import {
  PDF_ZOOM_PERCENTS,
  type PdfKeyArea,
  parsePageInput,
  pdfKeyAction,
  stepZoom,
  zoomFromScale,
  zoomLabel,
} from "./pdf-keys";

/** 07.25 D-17, UI-SPEC § 7.4: the PDF viewer's keyboard map and zoom/page helpers, pure. */
describe("pdfKeyAction", () => {
  const key = (k: string, mods: Partial<Parameters<typeof pdfKeyAction>[1]> & { area?: PdfKeyArea } = {}) =>
    pdfKeyAction(k, { meta: false, ctrl: false, shift: false, alt: false, area: "viewer", ...mods });

  it("⌘F or Ctrl+F opens the search anywhere in the region", () => {
    expect(key("f", { meta: true, area: "viewer" })).toBe("openSearch");
    expect(key("f", { ctrl: true, area: "pages" })).toBe("openSearch");
    expect(key("F", { ctrl: true, area: "search" })).toBe("openSearch");
    expect(key("f", { area: "viewer" })).toBeNull();
  });

  it("Enter and Shift+Enter step through matches only in the search field", () => {
    expect(key("Enter", { area: "search" })).toBe("nextMatch");
    expect(key("Enter", { area: "search", shift: true })).toBe("previousMatch");
    expect(key("Enter", { area: "viewer" })).toBeNull();
    expect(key("Enter", { area: "pages" })).toBeNull();
    expect(key("Enter", { area: "search", meta: true })).toBeNull();
  });

  it("Escape closes the search from the search field", () => {
    expect(key("Escape", { area: "search" })).toBe("closeSearch");
    expect(key("Escape", { area: "viewer" })).toBeNull();
  });

  it("⌘/Ctrl + = + - 0 zoom", () => {
    expect(key("=", { ctrl: true })).toBe("zoomIn");
    expect(key("+", { meta: true })).toBe("zoomIn");
    expect(key("+", { meta: true, shift: true })).toBe("zoomIn");
    expect(key("-", { ctrl: true })).toBe("zoomOut");
    expect(key("0", { meta: true, area: "pages" })).toBe("zoomReset");
    expect(key("=", {})).toBeNull();
    expect(key("0", {})).toBeNull();
  });

  it("Home End [ ] move pages only while the pages area has focus", () => {
    expect(key("Home", { area: "pages" })).toBe("firstPage");
    expect(key("End", { area: "pages" })).toBe("lastPage");
    expect(key("[", { area: "pages" })).toBe("previousPage");
    expect(key("]", { area: "pages" })).toBe("nextPage");
    for (const area of ["search", "viewer"] as const) {
      for (const k of ["Home", "End", "[", "]"]) expect(key(k, { area })).toBeNull();
    }
    expect(key("Home", { area: "pages", meta: true })).toBeNull();
  });

  it("Alt never matches, so AltGr layouts type freely", () => {
    expect(key("f", { meta: true, alt: true })).toBeNull();
    expect(key("Enter", { area: "search", alt: true })).toBeNull();
    expect(key("Escape", { area: "search", alt: true })).toBeNull();
    expect(key("=", { ctrl: true, alt: true })).toBeNull();
    expect(key("[", { area: "pages", alt: true })).toBeNull();
    expect(key("Home", { area: "pages", alt: true })).toBeNull();
  });
});

describe("zoom helpers", () => {
  it("the presets run 50 to 400", () => {
    expect(PDF_ZOOM_PERCENTS).toEqual([50, 75, 100, 125, 150, 200, 300, 400]);
  });

  it("stepZoom moves to the next preset strictly above or below the actual scale", () => {
    expect(stepZoom(1, 1)).toBe(125);
    expect(stepZoom(1.1, 1)).toBe(125);
    expect(stepZoom(1.1, -1)).toBe(100);
    expect(stepZoom(4, 1)).toBeNull();
    expect(stepZoom(0.5, -1)).toBeNull();
    expect(stepZoom(0.3, 1)).toBe(50);
    expect(stepZoom(5, -1)).toBe(400);
    expect(stepZoom(1.25, -1)).toBe(100);
  });

  it("zoomLabel names the level", () => {
    expect(zoomLabel("page-width")).toBe("Fit width");
    expect(zoomLabel("page-fit")).toBe("Fit page");
    expect(zoomLabel(125)).toBe("125%");
  });

  it("zoomFromScale reads pdf.js's scalechanging event", () => {
    expect(zoomFromScale(0.8312, "page-width")).toBe("page-width");
    expect(zoomFromScale(0.6, "page-fit")).toBe("page-fit");
    expect(zoomFromScale(1.25, "1.25")).toBe(125);
    expect(zoomFromScale(1.2549, undefined)).toBe(125);
    expect(zoomFromScale(1, "auto")).toBe("page-width");
  });
});

describe("parsePageInput", () => {
  it("jumps to a page in range and keeps the current page otherwise", () => {
    expect(parsePageInput("7", 12, 3)).toBe(7);
    expect(parsePageInput(" 4 ", 12, 3)).toBe(4);
    expect(parsePageInput("12", 12, 3)).toBe(12);
    for (const text of ["0", "13", "x", "", "2.5", "-1", "1e1"]) expect(parsePageInput(text, 12, 3)).toBe(3);
  });
});
