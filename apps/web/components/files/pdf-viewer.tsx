"use client";

import "pdfjs-dist/web/pdf_viewer.css";
import { Download, FileWarning, LockKeyhole } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { formatBytes } from "@/components/chat/attachments/files";
import { Button } from "@/components/ui/button";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import {
  type PdfKeyArea,
  type PdfZoom,
  pdfKeyAction,
  stepZoom,
  zoomFromScale,
  zoomScaleValue,
} from "@/lib/pdf-keys";
import { PDF_VIEWER_OPTIONS, PDFJS_WORKER_SRC, pdfDocumentOptions, pdfLinkHref } from "@/lib/pdf-options";
import { PdfPagesPanel } from "./pdf-pages-panel";
import { PdfToolbar } from "./pdf-toolbar";

/**
 * The PDF viewer core (07.25 D-17, D-29, AGS3-05; UI-SPEC § 7): the document's bytes, handed to pdf.js as data,
 * shown as fit-width pages with previous/next page and a search whose match count reads "{i} of {n}". Plan 25
 * completes it (full toolbar, zoom, pages panel, keyboard, progress, password and broken states).
 *
 * Loading: consumers load this module only through `next/dynamic(() => import("./pdf-viewer"), { ssr: false })`, so
 * it and `pdf_viewer.css` live in their own chunk and never run on the server. pdf.js itself (`pdfjs-dist` and
 * `pdfjs-dist/web/pdf_viewer.mjs`) is imported only inside the mount effect; the worker and its data files come
 * from the app's own origin (`lib/pdf-options.ts`, the only source of every pdf.js setting).
 *
 * Security: no PDF JavaScript (no `PDFScriptingManager` is ever constructed, so pdf.js's scripting stays off), no
 * XFA, no eval; external links open only through `pdfLinkHref` in a new tab, `javascript:` and `data:` links stay
 * inert; nothing is rendered from the document as markup.
 */

type PdfjsModule = typeof import("pdfjs-dist");
type PdfViewerModule = typeof import("pdfjs-dist/web/pdf_viewer.mjs");
type PdfDocument = Awaited<ReturnType<PdfjsModule["getDocument"]>["promise"]>;
type PdfLoadingTask = ReturnType<PdfjsModule["getDocument"]>;
type PdfLinkService = InstanceType<PdfViewerModule["PDFLinkService"]>;

/** The two pdf.js modules, injected so the runtime can be built (and tested) without importing them here. */
export interface PdfLibs {
  pdfjs: PdfjsModule;
  viewer: PdfViewerModule;
}

export type MatchState =
  | { status: "idle" }
  | { status: "searching" }
  | { status: "found"; current: number; total: number }
  | { status: "none" };

/** The match count's words (UI-SPEC § 7.1): "Searching…", "{i} of {n}", "No matches"; nothing before a search. */
export function matchCountLabel(state: MatchState): string {
  switch (state.status) {
    case "searching":
      return "Searching…";
    case "found":
      return `${state.current} of ${state.total}`;
    case "none":
      return "No matches";
    default:
      return "";
  }
}

/** A size the host already knows is over the limit: the viewer never asks for the bytes. */
export function pdfTooLarge(size: number | undefined, sizeLimit: number): boolean {
  return size !== undefined && size > sizeLimit;
}

/** How far the bytes have come; `total` is null (or absent) when the source doesn't say. */
export interface PdfLoadProgress {
  loaded: number;
  total?: number | null;
}

/** Loads the bytes and refuses them over the limit before pdf.js ever sees them. */
export async function loadPdfBytes(
  load: (onProgress?: (progress: PdfLoadProgress) => void) => Promise<ArrayBuffer>,
  sizeLimit: number,
  onProgress?: (progress: PdfLoadProgress) => void,
): Promise<{ kind: "ok" | "too_large"; bytes: ArrayBuffer }> {
  const bytes = await load(onProgress);
  return { kind: bytes.byteLength > sizeLimit ? "too_large" : "ok", bytes };
}

/** The app's password card, asked for only by pdf.js's `onPassword` (never by the document). */
export interface PdfPasswordPrompt {
  /** pdf.js said the last password was wrong (`PasswordResponses.INCORRECT_PASSWORD`). */
  wrong: boolean;
  /** Hands the typed password to pdf.js's `updatePassword`, and nowhere else. */
  submit(password: string): void;
}

export interface PdfOpenHandlers {
  onPassword(prompt: PdfPasswordPrompt): void;
  onProgress?(progress: { loaded: number; total: number | null }): void;
}

/** How opening ended: a document, a file pdf.js can't read, or a password card still waiting. */
export type PdfOpenOutcome = { kind: "ready"; doc: PdfDocument } | { kind: "broken" } | { kind: "password" };

/** pdf.js 6.5.438 `PasswordResponses.INCORRECT_PASSWORD` (NEED_PASSWORD is 1). */
const INCORRECT_PASSWORD = 2;

/**
 * Starts pdf.js on the bytes (data only, `pdfDocumentOptions`) with the app's own password card and progress bar
 * wired to the loading task, and maps how it ends. A `PasswordException` while the card is open keeps the card;
 * anything else that fails (`InvalidPDFException`, a damaged stream…) is a PDF that can't be opened.
 */
export function openPdfDocument(
  libs: Pick<PdfLibs, "pdfjs">,
  bytes: Uint8Array,
  handlers: PdfOpenHandlers,
): { task: PdfLoadingTask; outcome: Promise<PdfOpenOutcome> } {
  const task = libs.pdfjs.getDocument(pdfDocumentOptions(bytes));
  let prompted = false;
  task.onPassword = (updatePassword: (password: string) => void, reason: number) => {
    prompted = true;
    handlers.onPassword({
      wrong: reason === INCORRECT_PASSWORD,
      submit: (password) => updatePassword(password),
    });
  };
  task.onProgress = ({ loaded, total }: { loaded: number; total?: number }) => {
    handlers.onProgress?.({ loaded, total: total && total > 0 ? total : null });
  };
  const outcome = task.promise.then(
    (doc): PdfOpenOutcome => ({ kind: "ready", doc }),
    (error: unknown): PdfOpenOutcome => {
      const name = (error as { name?: unknown } | null)?.name;
      return prompted && name === "PasswordException" ? { kind: "password" } : { kind: "broken" };
    },
  );
  return { task, outcome };
}

/**
 * A page pdf.js couldn't draw says so in its own box (UI-SPEC § 7.5): a fixed sentence with the page number, written
 * through `textContent`, never markup from the document.
 */
export function showPageFailure(viewer: Pick<HTMLElement, "querySelector">, pageNumber: number): void {
  const box = viewer.querySelector<HTMLElement>(`.page[data-page-number="${Math.trunc(pageNumber)}"]`);
  if (!box || box.querySelector("[data-pdf-page-error]")) return;
  const note = box.ownerDocument.createElement("p");
  note.dataset.pdfPageError = "";
  note.className =
    "absolute inset-0 grid place-items-center p-4 text-center text-[12px] text-muted-foreground";
  note.textContent = `Couldn't show page ${pageNumber}.`;
  box.append(note);
}

/** pdf.js scale presets that depend on the box's size. */
const FIT_PRESETS = new Set(["page-width", "page-fit", "auto"]);

type OpenWindow = (url: string, target: string, features: string) => unknown;

export interface PdfRuntime {
  handleLinkClick(event: MouseEvent): void;
  /** Opens the bytes (see `openPdfDocument`); a ready document is handed to the viewer and the link service. */
  open(bytes: Uint8Array, handlers: PdfOpenHandlers): Promise<PdfOpenOutcome>;
  find(query: string, options?: { again?: boolean; previous?: boolean }): void;
  clearFind(): void;
  /** Jumps to a page, clamped to the document. */
  goToPage(page: number): void;
  /** The page shown, and how many there are (0 before a document). */
  currentPage(): number;
  pageCount(): number;
  /** The viewer's actual scale (also under a fit mode) and a new level. */
  scale(): number;
  setZoom(zoom: PdfZoom): void;
  onPage(listener: (page: number) => void): void;
  /** pdf.js's `scalechanging`: the actual scale and the preset that set it ("page-width", "1.25", …). */
  onScale(listener: (event: { scale: number; presetValue?: string }) => void): void;
  onMatch(listener: (state: MatchState) => void): void;
  destroy(): Promise<void>;
}

/**
 * Builds the pdf.js components from the injected modules (EventBus → PDFLinkService → PDFFindController →
 * PDFViewer, the upstream component recipe without its scripting manager or sandbox bundle). The worker URL is set
 * here, before any document loads.
 */
export function createPdfRuntime(
  libs: PdfLibs,
  elements: { container: HTMLDivElement; viewer: HTMLDivElement },
  options: { openWindow?: OpenWindow } = {},
): PdfRuntime {
  const { pdfjs, viewer: components } = libs;
  const openWindow: OpenWindow =
    options.openWindow ?? ((url, target, features) => window.open(url, target, features));

  pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;

  const eventBus = new components.EventBus();
  const linkService = new components.PDFLinkService({
    eventBus,
    // PDF_VIEWER_OPTIONS.externalLinkTarget "blank".
    externalLinkTarget: components.LinkTarget.BLANK,
    externalLinkRel: PDF_VIEWER_OPTIONS.externalLinkRel,
  });
  guardLinkAttributes(linkService);
  const findController = new components.PDFFindController({ eventBus, linkService });
  const pdfViewer = new components.PDFViewer({
    container: elements.container,
    viewer: elements.viewer,
    eventBus,
    linkService,
    findController,
    // PDF_VIEWER_OPTIONS.annotationMode "enable": links and annotations drawn, never forms with scripting. pdf.js
    // 6.5.438's PDFViewer has no `enableScripting` option; scripting would need a scriptingManager, never passed.
    annotationMode: pdfjs.AnnotationMode.ENABLE,
  });
  linkService.setViewer(pdfViewer);

  const subscriptions: [string, (event: never) => void][] = [];
  const on = <E,>(name: string, listener: (event: E) => void) => {
    eventBus.on(name, listener);
    subscriptions.push([name, listener as (event: never) => void]);
  };
  on<{ pageNumber: number; error?: unknown }>("pagerendered", ({ pageNumber, error }) => {
    if (error) showPageFailure(elements.viewer, pageNumber);
  });
  on("pagesinit", () => {
    // Fit width by default (UI-SPEC § 7.1).
    pdfViewer.currentScaleValue = "page-width";
  });
  // The component viewer does not refit on its own: when the box's width changes (a dock resized, a phone turned),
  // a fit preset is applied again; an explicit zoom level stays as it is.
  let lastWidth = -1;
  const resizeObserver =
    typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver((entries) => {
          const width = Math.floor(entries[0]?.contentRect.width ?? 0);
          if (width === 0 || width === lastWidth) return;
          lastWidth = width;
          const preset = pdfViewer.currentScaleValue;
          if (pdfViewer.pagesCount > 0 && FIT_PRESETS.has(preset)) pdfViewer.currentScaleValue = preset;
        });
  resizeObserver?.observe(elements.container);

  const handleLinkClick = (event: MouseEvent) => {
    const target = event.target as Element | null;
    const anchor = target?.closest?.("a[href]");
    if (!anchor || !elements.viewer.contains(anchor)) return;
    const href = anchor.getAttribute("href") ?? "";
    // Internal destinations ("#…") are the link service's own; it jumps without leaving the app.
    if (href.startsWith("#")) return;
    event.preventDefault();
    event.stopPropagation();
    const url = pdfLinkHref(href);
    if (url !== undefined) openWindow(url, "_blank", "noopener,noreferrer");
  };
  // Capture phase, so the decision runs before pdf.js's own handlers and the browser's navigation.
  elements.viewer.addEventListener("click", handleLinkClick, true);
  elements.viewer.addEventListener("auxclick", handleLinkClick, true);

  let task: PdfLoadingTask | undefined;
  const findPayload = (query: string, type: "" | "again", previous: boolean) => ({
    source: null,
    type,
    query,
    caseSensitive: false,
    entireWord: false,
    highlightAll: true,
    findPrevious: previous,
    matchDiacritics: false,
  });

  return {
    handleLinkClick,
    async open(bytes, handlers) {
      const opened = openPdfDocument(libs, bytes, handlers);
      task = opened.task;
      const outcome = await opened.outcome;
      if (outcome.kind === "ready") {
        pdfViewer.setDocument(outcome.doc);
        linkService.setDocument(outcome.doc, null);
      }
      return outcome;
    },
    find(query, { again = false, previous = false } = {}) {
      eventBus.dispatch("find", findPayload(query, again ? "again" : "", previous));
    },
    clearFind() {
      eventBus.dispatch("findbarclose", { source: null });
    },
    goToPage(page) {
      const count = pdfViewer.pagesCount;
      if (count > 0) pdfViewer.currentPageNumber = Math.min(count, Math.max(1, Math.round(page)));
    },
    currentPage() {
      return pdfViewer.currentPageNumber;
    },
    pageCount() {
      return pdfViewer.pagesCount;
    },
    scale() {
      return pdfViewer.currentScale;
    },
    setZoom(zoom) {
      // A jump scrolls immediately, but pdf.js caches the new position on the next frame.
      // Refresh that position before zoom can restore the previous page.
      if (pdfViewer.pagesCount > 0) pdfViewer.update();
      pdfViewer.currentScaleValue = zoomScaleValue(zoom);
    },
    onPage(listener) {
      on<{ pageNumber: number }>("pagechanging", ({ pageNumber }) => listener(pageNumber));
    },
    onScale(listener) {
      on<{ scale: number; presetValue?: string }>("scalechanging", ({ scale, presetValue }) =>
        listener(presetValue === undefined ? { scale } : { scale, presetValue }),
      );
    },
    onMatch(listener) {
      const { FindState } = components;
      on<{ state: number; matchesCount?: { current: number; total: number } }>(
        "updatefindcontrolstate",
        ({ state, matchesCount }) => {
          if (state === FindState.PENDING) listener({ status: "searching" });
          else if (state === FindState.NOT_FOUND) listener({ status: "none" });
          else if (matchesCount && matchesCount.total > 0) listener({ status: "found", ...matchesCount });
        },
      );
      on<{ matchesCount: { current: number; total: number } }>(
        "updatefindmatchescount",
        ({ matchesCount }) => {
          if (matchesCount.total > 0) listener({ status: "found", ...matchesCount });
        },
      );
    },
    async destroy() {
      resizeObserver?.disconnect();
      elements.viewer.removeEventListener("click", handleLinkClick, true);
      elements.viewer.removeEventListener("auxclick", handleLinkClick, true);
      for (const [name, listener] of subscriptions) eventBus.off(name, listener);
      try {
        pdfViewer.setDocument(null as unknown as PdfDocument);
        linkService.setDocument(null);
      } finally {
        // Destroying the loading task destroys its document and the worker transport.
        await task?.destroy();
      }
    },
  };
}

/**
 * pdf.js puts every external link's `href` through `addLinkAttributes`; only a URL `pdfLinkHref` allows ever
 * reaches the attribute, so a context-menu "Open in new tab" or a drag cannot reach a `javascript:` or `data:` URL
 * either. Anything else stays an inert anchor without `href`.
 */
function guardLinkAttributes(linkService: PdfLinkService): void {
  const addLinkAttributes = linkService.addLinkAttributes.bind(linkService);
  linkService.addLinkAttributes = (link, url, newWindow) => {
    const href = pdfLinkHref(url);
    if (href === undefined) {
      link.removeAttribute("href");
      link.title = "";
      return;
    }
    addLinkAttributes(link, href, newWindow);
  };
}

// ---------------------------------------------------------------------------------------------- keyboard

/** The parts of a keydown the region's handler reads (a React or DOM keyboard event). */
export interface KeyEventLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  target: EventTarget | null;
  preventDefault(): void;
  stopPropagation(): void;
}

export interface PdfKeyContext {
  runtime(): PdfRuntime | null;
  query(): string;
  searchInput(): HTMLInputElement | null;
  pagesArea(): HTMLElement | null;
  /** Makes the search field visible (the compact toolbar opens its search row) before it takes focus. */
  showSearch(): void;
  /** Closes the compact search row and clears the query. */
  hideSearch(): void;
}

/**
 * The PDF region's one keydown handler (UI-SPEC § 7.4): it reads where focus is, asks `pdfKeyAction`, and applies the
 * action to the runtime. It lives on the region element, so ⌘/Ctrl+F replaces the browser's find only while focus is
 * inside the PDF.
 */
export function createPdfKeyHandler(ctx: PdfKeyContext): (event: KeyEventLike) => void {
  const areaOf = (target: EventTarget | null): PdfKeyArea => {
    if (target !== null && target === ctx.searchInput()) return "search";
    const pages = ctx.pagesArea();
    if (pages && target !== null && pages.contains(target as Node)) return "pages";
    return "viewer";
  };
  return (event) => {
    const runtime = ctx.runtime();
    if (!runtime) return;
    const action = pdfKeyAction(event.key, {
      meta: event.metaKey,
      ctrl: event.ctrlKey,
      shift: event.shiftKey,
      alt: event.altKey,
      area: areaOf(event.target),
    });
    if (action === null) return;
    event.preventDefault();
    switch (action) {
      case "openSearch": {
        ctx.showSearch();
        const input = ctx.searchInput();
        input?.focus();
        input?.select();
        return;
      }
      case "nextMatch":
      case "previousMatch": {
        const query = ctx.query();
        if (query.trim() !== "") runtime.find(query, { again: true, previous: action === "previousMatch" });
        return;
      }
      case "closeSearch":
        // Escape belongs to the search here, not to a dialog or dock around the viewer.
        event.stopPropagation();
        runtime.clearFind();
        ctx.hideSearch();
        ctx.pagesArea()?.focus();
        return;
      case "zoomIn":
      case "zoomOut": {
        const percent = stepZoom(runtime.scale(), action === "zoomIn" ? 1 : -1);
        if (percent !== null) runtime.setZoom(percent);
        return;
      }
      case "zoomReset":
        runtime.setZoom("page-width");
        return;
      case "firstPage":
        runtime.goToPage(1);
        return;
      case "lastPage":
        runtime.goToPage(runtime.pageCount());
        return;
      case "previousPage":
        runtime.goToPage(runtime.currentPage() - 1);
        return;
      case "nextPage":
        runtime.goToPage(runtime.currentPage() + 1);
        return;
    }
  };
}

function saveBytes(bytes: ArrayBuffer, name: string): void {
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.rel = "noopener";
    document.body.append(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

// ---------------------------------------------------------------------------------------------- viewer

export interface PdfViewerProps {
  name: string;
  /**
   * Reads the document's bytes (attachment presigned GET, API route…); never a URL pdf.js fetches. Called once per
   * mount (a new function identity does not reload): give the viewer a `key` per file to open another one. A loader
   * that reports `onProgress` fills the loading bar with the byte percentage; otherwise the bar is indeterminate.
   */
  load: (onProgress?: (progress: PdfLoadProgress) => void) => Promise<ArrayBuffer>;
  /** The most the viewer opens (the attachment limit). */
  sizeLimit: number;
  /** The size the host already knows: over `sizeLimit`, `load` is never called. */
  size?: number;
  /** Download when the viewer holds no bytes (a size known to be over the limit). */
  onDownload?: () => void;
}

export type PdfViewState =
  | { kind: "loading"; loaded: number; total: number | null }
  | { kind: "password"; wrong: boolean }
  | { kind: "ready" }
  | { kind: "broken" }
  | { kind: "too_large" };

const LOADING: PdfViewState = { kind: "loading", loaded: 0, total: null };

/** The pages panel's open state is remembered for the session (UI-SPEC § 7.1). */
const PAGES_PANEL_KEY = "ocw.pdf.pages";

/** Thumbnails are 96 px wide (UI-SPEC § 7.2). */
const THUMBNAIL_WIDTH = 96;

function readPagesPanel(): boolean {
  try {
    return window.sessionStorage.getItem(PAGES_PANEL_KEY) === "1";
  } catch {
    return false;
  }
}

function writePagesPanel(open: boolean): void {
  try {
    window.sessionStorage.setItem(PAGES_PANEL_KEY, open ? "1" : "0");
  } catch {
    // Storage refused (private window, blocked site data): the panel just isn't remembered.
  }
}

export function PdfViewer({ name, load, sizeLimit, size, onDownload }: PdfViewerProps) {
  const knownTooLarge = pdfTooLarge(size, sizeLimit);
  const containerRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const runtimeRef = useRef<PdfRuntime | null>(null);
  const docRef = useRef<PdfDocument | null>(null);
  const bytesRef = useRef<ArrayBuffer | null>(null);
  const queryRef = useRef("");
  const searchRef = useRef<HTMLInputElement>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const passwordRef = useRef<PdfPasswordPrompt["submit"] | null>(null);
  const [state, setState] = useState<PdfViewState>(knownTooLarge ? { kind: "too_large" } : LOADING);
  /** Remounts the password card for each pdf.js prompt, so a wrong password clears the field. */
  const [passwordAttempt, setPasswordAttempt] = useState(0);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(0);
  const [zoom, setZoom] = useState<PdfZoom>("page-width");
  const [scale, setScale] = useState(1);
  const [pagesOpen, setPagesOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [match, setMatch] = useState<MatchState>({ status: "idle" });

  // Read after mount: the server render and the first client render agree (off).
  useEffect(() => {
    setPagesOpen(readPagesPanel());
  }, []);

  useEffect(() => {
    if (knownTooLarge) return;
    let cancelled = false;
    let runtime: PdfRuntime | null = null;
    setState(LOADING);
    const progress = ({ loaded, total }: PdfLoadProgress) => {
      if (cancelled) return;
      const known = typeof total === "number" && total > 0 ? total : null;
      setState((current) =>
        current.kind === "loading" ? { kind: "loading", loaded, total: known } : current,
      );
    };
    // pdf.js loads while the bytes arrive; `pdf_viewer.mjs` reads the library from `globalThis.pdfjsLib`, so after.
    const libs: Promise<PdfLibs> = (async () => {
      const pdfjs = await import("pdfjs-dist");
      const viewer = await import("pdfjs-dist/web/pdf_viewer.mjs");
      return { pdfjs, viewer };
    })();
    libs.catch(() => {});
    (async () => {
      const result = await loadPdfBytes((onProgress) => loadRef.current(onProgress), sizeLimit, progress);
      if (cancelled) return;
      bytesRef.current = result.bytes;
      if (result.kind === "too_large") {
        setState({ kind: "too_large" });
        return;
      }
      const loaded = await libs;
      const container = containerRef.current;
      const viewer = viewerRef.current;
      if (cancelled || !container || !viewer) return;
      runtime = createPdfRuntime(loaded, { container, viewer });
      runtimeRef.current = runtime;
      runtime.onPage(setPage);
      runtime.onScale(({ scale: next, presetValue }) => {
        setScale(next);
        setZoom(zoomFromScale(next, presetValue));
      });
      runtime.onMatch((next) => {
        if (queryRef.current.trim() !== "") setMatch(next);
      });
      // pdf.js transfers the buffer it is given to its worker; hand it a copy so Download keeps the original.
      const outcome = await runtime.open(new Uint8Array(result.bytes.slice(0)), {
        onPassword: (prompt) => {
          if (cancelled) return;
          passwordRef.current = prompt.submit;
          setPasswordAttempt((n) => n + 1);
          setState({ kind: "password", wrong: prompt.wrong });
        },
        onProgress: progress,
      });
      if (cancelled) return;
      if (outcome.kind === "password") return; // the card stays
      // The password has done its job: nothing keeps it.
      passwordRef.current = null;
      if (outcome.kind === "broken") {
        setState({ kind: "broken" });
        return;
      }
      docRef.current = outcome.doc;
      setPages(outcome.doc.numPages);
      setPage(1);
      setState({ kind: "ready" });
    })().catch(() => {
      if (!cancelled) setState({ kind: "broken" });
    });
    return () => {
      cancelled = true;
      runtimeRef.current = null;
      docRef.current = null;
      passwordRef.current = null;
      void runtime?.destroy().catch(() => {});
    };
  }, [sizeLimit, knownTooLarge]);

  const onQuery = useCallback((next: string) => {
    setQuery(next);
    queryRef.current = next;
    const runtime = runtimeRef.current;
    if (next.trim() === "") {
      setMatch({ status: "idle" });
      runtime?.clearFind();
      return;
    }
    setMatch({ status: "searching" });
    runtime?.find(next);
  }, []);

  const onFind = useCallback((direction: "next" | "previous") => {
    const current = queryRef.current;
    if (current.trim() !== "")
      runtimeRef.current?.find(current, { again: true, previous: direction === "previous" });
  }, []);

  const onPage = useCallback((next: number) => {
    runtimeRef.current?.goToPage(next);
  }, []);

  const onZoom = useCallback((next: PdfZoom) => {
    runtimeRef.current?.setZoom(next);
  }, []);

  const onTogglePages = useCallback(() => {
    setPagesOpen((open) => {
      writePagesPanel(!open);
      return !open;
    });
  }, []);

  const showSearch = useCallback(() => {
    // The compact row must exist before its field can take focus.
    flushSync(() => setSearchOpen(true));
  }, []);

  const hideSearch = useCallback(() => {
    setSearchOpen(false);
    setQuery("");
    queryRef.current = "";
    setMatch({ status: "idle" });
  }, []);

  const onSearchOpen = useCallback(() => {
    showSearch();
    searchRef.current?.focus();
  }, [showSearch]);

  const onSearchClose = useCallback(() => {
    runtimeRef.current?.clearFind();
    hideSearch();
    containerRef.current?.focus();
  }, [hideSearch]);

  const renderThumbnail = useCallback(async (pageNumber: number, canvas: HTMLCanvasElement) => {
    const doc = docRef.current;
    if (!doc) throw new Error("no document");
    const pdfPage = await doc.getPage(pageNumber);
    const base = pdfPage.getViewport({ scale: 1 });
    const fit = THUMBNAIL_WIDTH / base.width;
    const ratio = window.devicePixelRatio || 1;
    const viewport = pdfPage.getViewport({ scale: fit * ratio });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.width = `${THUMBNAIL_WIDTH}px`;
    canvas.style.height = `${Math.floor(base.height * fit)}px`;
    await pdfPage.render({ canvas, viewport }).promise;
  }, []);

  const onKeyDown = useMemo(
    () =>
      createPdfKeyHandler({
        runtime: () => runtimeRef.current,
        query: () => queryRef.current,
        searchInput: () => searchRef.current,
        pagesArea: () => containerRef.current,
        showSearch,
        hideSearch,
      }),
    [showSearch, hideSearch],
  );

  const onPasswordSubmit = useCallback((password: string) => {
    passwordRef.current?.(password);
  }, []);

  const download = bytesRef.current
    ? () => {
        if (bytesRef.current) saveBytes(bytesRef.current, name);
      }
    : onDownload;
  const ready = state.kind === "ready";

  return (
    <div
      data-testid="pdf-viewer"
      role="region"
      aria-label={`PDF ${name}`}
      className="@container flex h-full min-h-0 flex-col"
      onKeyDown={onKeyDown}
    >
      <PdfToolbar
        page={page}
        pageCount={pages}
        zoom={zoom}
        scale={scale}
        pagesOpen={pagesOpen}
        searchOpen={searchOpen}
        query={query}
        matchLabel={matchCountLabel(match)}
        hasMatches={match.status === "found"}
        disabled={!ready}
        searchRef={searchRef}
        onPage={onPage}
        onZoom={onZoom}
        onQuery={onQuery}
        onFind={onFind}
        onTogglePages={onTogglePages}
        onSearchOpen={onSearchOpen}
        onSearchClose={onSearchClose}
      />
      <div className="flex min-h-0 flex-1">
        {ready && pagesOpen && pages > 0 ? (
          <PdfPagesPanel
            className="hidden @[37.5rem]:block"
            pageCount={pages}
            current={page}
            renderThumbnail={renderThumbnail}
            onJump={onPage}
          />
        ) : null}
        <div
          className="relative min-w-0 flex-1 bg-muted/50 dark:bg-muted/40"
          aria-busy={state.kind === "loading"}
        >
          {/* pdf.js requires an absolutely positioned scroll container around the `.pdfViewer` element. */}
          <div
            ref={containerRef}
            // Focusable: the pages scroll with the keyboard and take Home / End / [ / ] (UI-SPEC § 7.4).
            role="group"
            tabIndex={ready ? 0 : -1}
            aria-label={`Pages of ${name}`}
            className={
              ready
                ? "absolute inset-0 overflow-auto outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset"
                : "invisible absolute inset-0"
            }
          >
            <div ref={viewerRef} className="pdfViewer" />
          </div>
          {state.kind === "password" ? (
            <div className="absolute inset-0 grid place-items-center overflow-auto p-4">
              <PdfPasswordCard key={passwordAttempt} wrong={state.wrong} onSubmit={onPasswordSubmit} />
            </div>
          ) : state.kind !== "ready" ? (
            <div className="absolute inset-0 grid place-items-center p-6 text-center">
              <PdfStateView state={state} sizeLimit={sizeLimit} onDownload={download} />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------- states

/**
 * Loading, broken and too large (UI-SPEC § 7.5), centred in the body. Download saves the bytes the viewer already
 * holds through a local object URL (or the host's own download when it holds none), never a new fetch.
 */
export function PdfStateView({
  state,
  sizeLimit,
  onDownload,
}: {
  state: Exclude<PdfViewState, { kind: "ready" } | { kind: "password" }>;
  sizeLimit: number;
  onDownload?: (() => void) | undefined;
}) {
  if (state.kind === "loading") return <PdfLoading loaded={state.loaded} total={state.total} />;
  const downloadButton = onDownload ? (
    <Button variant="outline" size="sm" className="max-lg:h-11" onClick={onDownload}>
      <Download /> Download
    </Button>
  ) : null;
  if (state.kind === "too_large") {
    return (
      <div className="grid max-w-sm justify-items-center gap-3">
        <FileWarning aria-hidden className="size-6 text-muted-foreground" />
        <p className="text-[13px] text-muted-foreground">
          {`This PDF is larger than ${formatBytes(sizeLimit)}, the most the viewer opens.`}
        </p>
        {downloadButton}
      </div>
    );
  }
  return (
    <div data-testid="pdf-broken" className="grid max-w-sm justify-items-center gap-3">
      <FileWarning aria-hidden className="size-6 text-muted-foreground" />
      <div className="grid gap-1">
        <p className="font-semibold text-[15px]">This PDF can't be opened</p>
        <p className="text-[13px] text-muted-foreground">
          It may be damaged or use a format the viewer doesn't support.
        </p>
      </div>
      {downloadButton}
    </div>
  );
}

function PdfLoading({ loaded, total }: { loaded: number; total: number | null }) {
  const percent = total ? Math.min(100, Math.max(0, Math.round((loaded / total) * 100))) : null;
  return (
    <div data-testid="pdf-loading" className="grid justify-items-center gap-3">
      <p className="flex items-center gap-2 text-[13px] text-muted-foreground tabular-nums">
        <Spinner />
        {percent === null ? "Loading PDF…" : `Loading PDF… ${percent}%`}
      </p>
      <div
        role="progressbar"
        aria-label="Loading PDF"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        className="h-1 w-48 overflow-hidden rounded-full bg-muted"
      >
        {percent === null ? (
          <div className="h-full w-1/3 animate-pulse rounded-full bg-primary motion-reduce:animate-none" />
        ) : (
          <div
            className="h-full rounded-full bg-primary transition-[width]"
            style={{ width: `${percent}%` }}
          />
        )}
      </div>
    </div>
  );
}

/**
 * The app's own password card (UI-SPEC § 7.5), shown only when pdf.js's `onPassword` asks: a PDF cannot draw it. The
 * typed value lives only in this card's state and goes only to `onSubmit` (pdf.js's `updatePassword`); it is never
 * stored, logged or sent, and it goes away with the card once the document opens.
 */
export function PdfPasswordCard({ wrong, onSubmit }: { wrong: boolean; onSubmit(password: string): void }) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState("");
  const [pending, setPending] = useState(false);
  const error = wrong ? "That password didn't work. Try again." : undefined;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (value === "" || pending) return;
    setPending(true);
    onSubmit(value);
  };

  return (
    <form
      data-testid="pdf-password"
      onSubmit={submit}
      className="grid w-full max-w-sm gap-3 rounded-xl border bg-card p-5 text-left"
    >
      <LockKeyhole aria-hidden className="size-5 text-muted-foreground" />
      <div className="grid gap-1">
        <h2 className="font-semibold text-[15px]">This PDF needs a password</h2>
        <p className="text-[13px] text-muted-foreground">
          The password stays in this browser. It isn't sent anywhere.
        </p>
      </div>
      <FormField id={id} label="Password" error={error}>
        <Input
          ref={inputRef}
          id={id}
          type="password"
          autoComplete="off"
          value={value}
          aria-invalid={wrong || undefined}
          aria-describedby={describedBy(id, error)}
          className="max-lg:h-11 max-lg:text-base"
          onChange={(event) => setValue(event.currentTarget.value)}
        />
      </FormField>
      <Button type="submit" className="justify-self-start max-lg:h-11" disabled={pending}>
        {pending ? <Spinner /> : null}
        Open
      </Button>
    </form>
  );
}

export default PdfViewer;
