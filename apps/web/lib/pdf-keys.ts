/**
 * The PDF viewer's keyboard map and zoom/page helpers (07.25 D-17, UI-SPEC § 7.1 and § 7.4). Pure: no pdf.js, no DOM,
 * so the viewer and its toolbar share one tested source for every key and every zoom step.
 *
 * Keys apply only while focus is inside the PDF region (the viewer attaches one handler there), so ⌘/Ctrl+F replaces
 * the browser's find only inside the PDF. ⌘ and Ctrl both count as the command modifier; Alt never matches, so AltGr
 * layouts type `[`, `]` and `=` freely.
 */

/** Where focus is inside the region: the search field, the pages area (`tabIndex={0}`), or anywhere else. */
export type PdfKeyArea = "search" | "pages" | "viewer";

export type PdfKeyAction =
  | "openSearch"
  | "nextMatch"
  | "previousMatch"
  | "closeSearch"
  | "zoomIn"
  | "zoomOut"
  | "zoomReset"
  | "firstPage"
  | "lastPage"
  | "previousPage"
  | "nextPage";

export interface PdfKeyMods {
  meta?: boolean;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  area: PdfKeyArea;
}

const PAGE_KEYS: Record<string, PdfKeyAction> = {
  Home: "firstPage",
  End: "lastPage",
  "[": "previousPage",
  "]": "nextPage",
};

/** The action a key press asks for in the given area, or null when the viewer leaves the key alone. */
export function pdfKeyAction(key: string, mods: PdfKeyMods): PdfKeyAction | null {
  if (mods.alt) return null;
  const command = mods.meta === true || mods.ctrl === true;
  if (command) {
    if (key.toLowerCase() === "f" && !mods.shift) return "openSearch";
    // `+` is Shift+`=` on many layouts, so Shift is ignored for the zoom keys.
    if (key === "=" || key === "+") return "zoomIn";
    if (key === "-") return "zoomOut";
    if (key === "0") return "zoomReset";
    return null;
  }
  if (mods.area === "search") {
    if (key === "Enter") return mods.shift ? "previousMatch" : "nextMatch";
    if (key === "Escape") return "closeSearch";
    return null;
  }
  if (mods.area === "pages") return PAGE_KEYS[key] ?? null;
  return null;
}

/** The explicit zoom levels, in percent (UI-SPEC § 7.1). */
export const PDF_ZOOM_PERCENTS = [50, 75, 100, 125, 150, 200, 300, 400] as const;

/** A zoom level: one of pdf.js's fit presets or a percentage. Fit width is the default. */
export type PdfZoom = "page-width" | "page-fit" | number;

const EPSILON = 1e-6;

/**
 * The next preset strictly above (`1`) or below (`-1`) the viewer's actual scale (also when a fit mode is active, whose
 * scale is any number), or null past the ends (50 % / 400 %).
 */
export function stepZoom(currentScale: number, direction: 1 | -1): number | null {
  if (direction === 1) {
    return PDF_ZOOM_PERCENTS.find((percent) => percent / 100 > currentScale + EPSILON) ?? null;
  }
  return [...PDF_ZOOM_PERCENTS].reverse().find((percent) => percent / 100 < currentScale - EPSILON) ?? null;
}

/** The zoom menu's words: "Fit width", "Fit page" or "125%". */
export function zoomLabel(zoom: PdfZoom): string {
  if (zoom === "page-width") return "Fit width";
  if (zoom === "page-fit") return "Fit page";
  return `${zoom}%`;
}

/** The level pdf.js's `scalechanging { scale, presetValue }` describes; pdf.js's "auto" reads as Fit width. */
export function zoomFromScale(scale: number, presetValue: string | undefined): PdfZoom {
  if (presetValue === "page-fit") return "page-fit";
  if (presetValue === "page-width" || presetValue === "auto") return "page-width";
  return Math.round(scale * 100);
}

/** The value pdf.js's `currentScaleValue` takes for a level. */
export function zoomScaleValue(zoom: PdfZoom): string {
  return typeof zoom === "number" ? String(zoom / 100) : zoom;
}

/** The page the page-number field asks for: a whole number in range, else the current page (the field resets). */
export function parsePageInput(text: string, pageCount: number, current: number): number {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return current;
  const page = Number(trimmed);
  return page >= 1 && page <= pageCount ? page : current;
}
