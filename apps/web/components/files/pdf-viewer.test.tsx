import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PdfZoom } from "@/lib/pdf-keys";
import { pdfDocumentOptions } from "@/lib/pdf-options";
import { PdfPagesPanel } from "./pdf-pages-panel";
import { PdfToolbar, type PdfToolbarProps } from "./pdf-toolbar";
import {
  createPdfKeyHandler,
  createPdfRuntime,
  type KeyEventLike,
  loadPdfBytes,
  matchCountLabel,
  openPdfDocument,
  type PdfLibs,
  PdfPasswordCard,
  PdfStateView,
  PdfViewer,
  pdfTooLarge,
  showPageFailure,
} from "./pdf-viewer";

/** Records whether pdf.js itself was ever evaluated: the viewer must import it only after mount. */
const factoryRuns = vi.hoisted(() => ({ pdfjs: 0, viewer: 0 }));
vi.mock("pdfjs-dist", () => {
  factoryRuns.pdfjs += 1;
  return { GlobalWorkerOptions: { workerSrc: "" }, getDocument: vi.fn(), AnnotationMode: { ENABLE: 1 } };
});
vi.mock("pdfjs-dist/web/pdf_viewer.mjs", () => {
  factoryRuns.viewer += 1;
  return {};
});
vi.mock("pdfjs-dist/web/pdf_viewer.css", () => ({}));

const decode = (s: string) =>
  s
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

const MIB = 1024 * 1024;

// ---------------------------------------------------------------------------------------------- fake pdf.js

type Listener = (event: Record<string, unknown>) => void;

interface FakeWorld {
  libs: PdfLibs;
  calls: string[];
  constructed: Record<string, unknown[]>;
  workerSrcAtGetDocument: string | undefined;
  getDocumentArgs: unknown[];
  listeners: Map<string, Listener[]>;
  dispatched: { name: string; payload: Record<string, unknown> }[];
  scriptingTouched: () => boolean;
  doc: { numPages: number; destroy: ReturnType<typeof vi.fn> };
  task: {
    promise: Promise<unknown>;
    destroy: ReturnType<typeof vi.fn>;
    onPassword?: (update: (password: string) => void, reason: number) => void;
    onProgress?: (progress: { loaded: number; total: number }) => void;
  };
  linkService:
    | { addLinkAttributes: (link: FakeAnchor, url: string, newWindow?: boolean) => void }
    | undefined;
  viewerInstance:
    | {
        currentScaleValue?: string;
        currentScale: number;
        currentPageNumber: number;
        pagesCount: number;
        scaleWrites: string[];
        update(): void;
        setDocument: ReturnType<typeof vi.fn>;
      }
    | undefined;
}

class FakeAnchor {
  attrs = new Map<string, string>();
  title = "";
  target = "";
  rel = "";
  set href(value: string) {
    this.attrs.set("href", value);
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  closest(selector: string) {
    return selector === "a[href]" && this.attrs.has("href") ? this : null;
  }
}

function fakeWorld(): FakeWorld {
  const world = {
    calls: [] as string[],
    constructed: {} as Record<string, unknown[]>,
    workerSrcAtGetDocument: undefined as string | undefined,
    getDocumentArgs: [] as unknown[],
    listeners: new Map<string, Listener[]>(),
    dispatched: [] as { name: string; payload: Record<string, unknown> }[],
  } as FakeWorld;
  let scripting = false;
  const record = (name: string, options: unknown) => {
    world.calls.push(`new ${name}`);
    world.constructed[name] = [...(world.constructed[name] ?? []), options];
  };
  const doc = { numPages: 14, destroy: vi.fn(async () => {}) };
  world.doc = doc;
  const task = { promise: Promise.resolve(doc), destroy: vi.fn(async () => {}) };
  world.task = task;
  const pdfjs = {
    GlobalWorkerOptions: { workerSrc: "" },
    AnnotationMode: { DISABLE: 0, ENABLE: 1, ENABLE_FORMS: 2, ENABLE_STORAGE: 3 },
    getDocument: (options: unknown) => {
      world.calls.push("getDocument");
      world.workerSrcAtGetDocument = pdfjs.GlobalWorkerOptions.workerSrc;
      world.getDocumentArgs.push(options);
      return task;
    },
  };
  const viewer = {
    LinkTarget: { NONE: 0, SELF: 1, BLANK: 2, PARENT: 3, TOP: 4 },
    FindState: { FOUND: 0, NOT_FOUND: 1, WRAPPED: 2, PENDING: 3 },
    EventBus: class {
      constructor() {
        record("EventBus", undefined);
      }
      on(name: string, listener: Listener) {
        world.listeners.set(name, [...(world.listeners.get(name) ?? []), listener]);
      }
      off(name: string, listener: Listener) {
        world.listeners.set(
          name,
          (world.listeners.get(name) ?? []).filter((l) => l !== listener),
        );
      }
      dispatch(name: string, payload: Record<string, unknown>) {
        world.dispatched.push({ name, payload });
      }
    },
    PDFLinkService: class {
      setViewer = vi.fn();
      setDocument = vi.fn();
      page = 1;
      constructor(options: unknown) {
        record("PDFLinkService", options);
        world.linkService = this;
      }
      addLinkAttributes(link: FakeAnchor, url: string, _newWindow?: boolean) {
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener noreferrer nofollow";
      }
    },
    PDFFindController: class {
      constructor(options: unknown) {
        record("PDFFindController", options);
      }
    },
    PDFViewer: class {
      #scale = "auto";
      scaleWrites: string[] = [];
      pagesCount = 0;
      get currentScaleValue() {
        return this.#scale;
      }
      set currentScaleValue(value: string) {
        this.#scale = value;
        this.scaleWrites.push(value);
      }
      currentPageNumber = 1;
      currentScale = 1;
      update = vi.fn();
      setDocument = vi.fn();
      constructor(options: unknown) {
        record("PDFViewer", options);
        world.viewerInstance = this;
      }
    },
    get PDFScriptingManager() {
      scripting = true;
      return class {};
    },
  };
  world.scriptingTouched = () => scripting;
  world.libs = { pdfjs, viewer } as unknown as PdfLibs;
  return world;
}

function fakeElements() {
  const listeners: { type: string; capture: boolean }[] = [];
  const element = () =>
    ({
      tagName: "DIV",
      addEventListener: (type: string, _l: unknown, capture?: boolean) =>
        listeners.push({ type, capture: capture === true }),
      removeEventListener: () => {},
      contains: () => true,
    }) as unknown as HTMLDivElement;
  return { container: element(), viewer: element(), listeners };
}

function fire(world: FakeWorld, name: string, payload: Record<string, unknown>) {
  for (const listener of world.listeners.get(name) ?? []) listener(payload);
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------------------------- tests

/** 07.25 D-17 / D-29: the core PDF viewer (plan 07; plan 25 completes the toolbar and states). Node, no DOM. */
describe("PdfViewer", () => {
  it("pdf.js is not imported before mount", () => {
    const load = vi.fn(async () => new ArrayBuffer(8));
    const html = decode(renderToStaticMarkup(<PdfViewer name="q3.pdf" load={load} sizeLimit={50 * MIB} />));

    expect(html).toContain('data-testid="pdf-viewer"');
    expect(html).toContain("Loading PDF…");
    expect(html).toContain('data-testid="pdf-toolbar"');
    expect(html).toContain('data-testid="pdf-search"');
    expect(load).not.toHaveBeenCalled();
    expect(factoryRuns.pdfjs).toBe(0);
    expect(factoryRuns.viewer).toBe(0);
  });

  it("the find controller's match count shows '1 of 14'", () => {
    expect(matchCountLabel({ status: "found", current: 1, total: 14 })).toBe("1 of 14");
    expect(matchCountLabel({ status: "searching" })).toBe("Searching…");
    expect(matchCountLabel({ status: "none" })).toBe("No matches");
    expect(matchCountLabel({ status: "idle" })).toBe("");
  });

  it("no PDFScriptingManager is constructed", async () => {
    const world = fakeWorld();
    const elements = fakeElements();
    const runtime = createPdfRuntime(world.libs, elements);

    expect(world.calls).toEqual([
      "new EventBus",
      "new PDFLinkService",
      "new PDFFindController",
      "new PDFViewer",
    ]);
    expect(world.scriptingTouched()).toBe(false);
    expect(world.constructed.PDFLinkService?.[0]).toMatchObject({
      externalLinkTarget: 2,
      externalLinkRel: "noopener noreferrer nofollow",
    });
    const viewerOptions = world.constructed.PDFViewer?.[0] as Record<string, unknown>;
    expect(viewerOptions).toMatchObject({
      container: elements.container,
      viewer: elements.viewer,
      annotationMode: 1,
    });
    expect("scriptingManager" in viewerOptions).toBe(false);
    expect(viewerOptions.findController).toBeDefined();
    expect(viewerOptions.linkService).toBe(world.linkService);
    expect(world.libs.pdfjs.GlobalWorkerOptions.workerSrc).toBe("/pdfjs/6.5.438/pdf.worker.min.mjs");

    const bytes = new Uint8Array([37, 80, 68, 70]);
    const outcome = await runtime.open(bytes, { onPassword: () => {} });
    expect(outcome).toEqual({ kind: "ready", doc: world.doc });
    expect(world.workerSrcAtGetDocument).toBe("/pdfjs/6.5.438/pdf.worker.min.mjs");
    expect(world.getDocumentArgs).toEqual([pdfDocumentOptions(bytes)]);
    expect(world.viewerInstance?.setDocument).toHaveBeenCalledWith(world.doc);
    expect(world.scriptingTouched()).toBe(false);

    // Fit width once the pages exist.
    fire(world, "pagesinit", {});
    expect(world.viewerInstance?.currentScaleValue).toBe("page-width");

    // Search goes through the find controller's event, highlighting every match.
    runtime.find("revenue");
    runtime.find("revenue", { again: true, previous: true });
    expect(world.dispatched).toEqual([
      {
        name: "find",
        payload: expect.objectContaining({
          type: "",
          query: "revenue",
          highlightAll: true,
          findPrevious: false,
        }),
      },
      {
        name: "find",
        payload: expect.objectContaining({
          type: "again",
          query: "revenue",
          highlightAll: true,
          findPrevious: true,
        }),
      },
    ]);

    await runtime.destroy();
    expect(world.task.destroy).toHaveBeenCalled();
  });

  it("listens for link clicks in the capture phase, mouse and middle button", () => {
    const world = fakeWorld();
    const elements = fakeElements();
    createPdfRuntime(world.libs, elements);
    expect(elements.listeners).toEqual(
      expect.arrayContaining([
        { type: "click", capture: true },
        { type: "auxclick", capture: true },
      ]),
    );
  });

  it("a file over sizeLimit shows the too-large state with Download and never calls load", async () => {
    expect(pdfTooLarge(50 * MIB + 1, 50 * MIB)).toBe(true);
    expect(pdfTooLarge(50 * MIB, 50 * MIB)).toBe(false);
    expect(pdfTooLarge(undefined, 50 * MIB)).toBe(false);

    const load = vi.fn(async () => new ArrayBuffer(8));
    const html = decode(
      renderToStaticMarkup(
        <PdfViewer name="atlas.pdf" load={load} size={60 * MIB} sizeLimit={50 * MIB} onDownload={() => {}} />,
      ),
    );
    expect(html).toContain("This PDF is larger than 50 MB, the most the viewer opens.");
    expect(html).toMatch(/<button[^>]*>.*Download<\/button>/s);
    expect(html).not.toContain("Loading PDF…");
    expect(load).not.toHaveBeenCalled();

    // Bytes that turn out larger than the limit never reach pdf.js either.
    const tooBig = await loadPdfBytes(async () => new ArrayBuffer(2048), 1024);
    expect(tooBig.kind).toBe("too_large");
    const fine = await loadPdfBytes(async () => new ArrayBuffer(1024), 1024);
    expect(fine.kind).toBe("ok");
  });

  it("a link click goes through pdfLinkHref", () => {
    const world = fakeWorld();
    const openWindow = vi.fn();
    const runtime = createPdfRuntime(world.libs, fakeElements(), { openWindow });

    const click = (href: string) => {
      const anchor = new FakeAnchor();
      anchor.href = href;
      const event = { target: anchor, preventDefault: vi.fn(), stopPropagation: vi.fn() };
      runtime.handleLinkClick(event as unknown as MouseEvent);
      return event;
    };

    const allowed = click("https://example.com/report");
    expect(allowed.preventDefault).toHaveBeenCalled();
    expect(openWindow).toHaveBeenCalledWith("https://example.com/report", "_blank", "noopener,noreferrer");

    openWindow.mockClear();
    const script = click("javascript:alert(1)");
    expect(script.preventDefault).toHaveBeenCalled();
    const data = click("data:text/html,<script>alert(1)</script>");
    expect(data.preventDefault).toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();

    // Internal destinations are the link service's: untouched.
    const internal = click("#page=3");
    expect(internal.preventDefault).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });

  it("a link pdf.js draws carries only a safe href", () => {
    const world = fakeWorld();
    createPdfRuntime(world.libs, fakeElements());
    const linkService = world.linkService;
    if (!linkService) throw new Error("no link service");

    const good = new FakeAnchor();
    linkService.addLinkAttributes(good, "https://example.com/a");
    expect(good.getAttribute("href")).toBe("https://example.com/a");
    expect(good.rel).toBe("noopener noreferrer nofollow");

    for (const url of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "tel:+1"]) {
      const bad = new FakeAnchor();
      linkService.addLinkAttributes(bad, url);
      expect(bad.getAttribute("href")).toBeNull();
    }
  });

  it("a fit preset is applied again when the container's width changes", () => {
    let callback: ((entries: { contentRect: { width: number } }[]) => void) | undefined;
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: typeof callback) {
          callback = cb;
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    try {
      const world = fakeWorld();
      const runtime = createPdfRuntime(world.libs, fakeElements());
      const viewer = world.viewerInstance;
      if (!viewer || !callback) throw new Error("not wired");

      callback([{ contentRect: { width: 1200 } }]);
      expect(viewer.scaleWrites).toEqual([]); // no pages yet

      viewer.pagesCount = 2;
      viewer.currentScaleValue = "page-width";
      viewer.scaleWrites.length = 0;
      callback([{ contentRect: { width: 390 } }]);
      callback([{ contentRect: { width: 390 } }]); // same width: nothing to do
      expect(viewer.scaleWrites).toEqual(["page-width"]);

      viewer.currentScaleValue = "1.25";
      viewer.scaleWrites.length = 0;
      callback([{ contentRect: { width: 600 } }]);
      expect(viewer.scaleWrites).toEqual([]); // an explicit zoom stays

      void runtime.destroy();
      expect(disconnect).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the visible page when zoom follows a jump before the next scroll frame", async () => {
    const world = fakeWorld();
    const runtime = createPdfRuntime(world.libs, fakeElements());
    const viewer = world.viewerInstance;
    if (!viewer) throw new Error("not wired");
    viewer.pagesCount = 12;

    // pdf.js records the visible position on the next scroll frame and reuses it on scale changes.
    let anchor = viewer.currentPageNumber;
    viewer.update = () => {
      anchor = viewer.currentPageNumber;
    };
    Object.defineProperty(viewer, "currentScaleValue", {
      set() {
        viewer.currentPageNumber = anchor;
      },
    });

    runtime.goToPage(3);
    runtime.setZoom(125);
    expect(runtime.currentPage()).toBe(3);
    runtime.goToPage(5);
    runtime.setZoom("page-width");
    expect(runtime.currentPage()).toBe(5);
    await runtime.destroy();
  });

  it("the find events drive the match count", () => {
    const world = fakeWorld();
    const states: unknown[] = [];
    const runtime = createPdfRuntime(world.libs, fakeElements());
    runtime.onMatch((state) => states.push(state));

    fire(world, "updatefindcontrolstate", { state: 3, matchesCount: { current: 0, total: 0 } });
    fire(world, "updatefindmatchescount", { matchesCount: { current: 1, total: 14 } });
    fire(world, "updatefindcontrolstate", { state: 1, matchesCount: { current: 0, total: 0 } });

    expect(states).toEqual([
      { status: "searching" },
      { status: "found", current: 1, total: 14 },
      { status: "none" },
    ]);
  });

  it("the region's keys drive the runtime", () => {
    const world = fakeWorld();
    const runtime = createPdfRuntime(world.libs, fakeElements());
    const viewer = world.viewerInstance;
    if (!viewer) throw new Error("not wired");
    viewer.pagesCount = 12;
    viewer.currentPageNumber = 3;

    const elsewhere = { tagName: "BUTTON" };
    const search = { focus: vi.fn(), select: vi.fn() };
    const pages = { focus: vi.fn(), contains: (node: unknown) => node === pages };
    const showSearch = vi.fn();
    const hideSearch = vi.fn();
    let query = "revenue";
    const handle = createPdfKeyHandler({
      runtime: () => runtime,
      query: () => query,
      searchInput: () => search as unknown as HTMLInputElement,
      pagesArea: () => pages as unknown as HTMLElement,
      showSearch,
      hideSearch,
    });
    const press = (key: string, mods: Partial<KeyEventLike> = {}, target: unknown = elsewhere) => {
      const event = {
        key,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target: target as EventTarget,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        ...mods,
      };
      handle(event);
      return event;
    };

    // ⌘F: the PDF search opens and takes focus; the browser's find is prevented (only here, in the region).
    const find = press("f", { metaKey: true });
    expect(find.preventDefault).toHaveBeenCalled();
    expect(showSearch).toHaveBeenCalled();
    expect(search.focus).toHaveBeenCalled();
    // A plain "f" is typing.
    expect(press("f").preventDefault).not.toHaveBeenCalled();

    // Enter / Shift+Enter in the field step through the matches, highlighting every one.
    world.dispatched.length = 0;
    press("Enter", {}, search);
    press("Enter", { shiftKey: true }, search);
    expect(world.dispatched).toEqual([
      {
        name: "find",
        payload: expect.objectContaining({
          type: "again",
          query: "revenue",
          highlightAll: true,
          findPrevious: false,
        }),
      },
      {
        name: "find",
        payload: expect.objectContaining({
          type: "again",
          query: "revenue",
          highlightAll: true,
          findPrevious: true,
        }),
      },
    ]);
    // Enter outside the field does nothing.
    world.dispatched.length = 0;
    press("Enter", {}, pages);
    expect(world.dispatched).toEqual([]);

    // Escape closes the search, clears the highlights and returns focus to the pages.
    const close = press("Escape", {}, search);
    expect(world.dispatched).toEqual([{ name: "findbarclose", payload: expect.anything() }]);
    expect(hideSearch).toHaveBeenCalled();
    expect(pages.focus).toHaveBeenCalled();
    expect(close.stopPropagation).toHaveBeenCalled();

    // ⌘= steps to the next preset above the actual scale; ⌘- below; ⌘0 back to Fit width.
    const zoomIn = press("=", { metaKey: true });
    expect(zoomIn.preventDefault).toHaveBeenCalled();
    expect(viewer.currentScaleValue).toBe("1.25");
    viewer.currentScale = 1.25;
    press("-", { ctrlKey: true });
    expect(viewer.currentScaleValue).toBe("1");
    press("0", { metaKey: true });
    expect(viewer.currentScaleValue).toBe("page-width");
    // At 400 % there is nothing above: no write.
    viewer.currentScale = 4;
    viewer.scaleWrites.length = 0;
    press("=", { metaKey: true });
    expect(viewer.scaleWrites).toEqual([]);

    // Home / End / [ / ] move pages while the pages area has focus, and only there.
    press("]", {}, pages);
    expect(viewer.currentPageNumber).toBe(4);
    press("[", {}, pages);
    expect(viewer.currentPageNumber).toBe(3);
    press("End", {}, pages);
    expect(viewer.currentPageNumber).toBe(12);
    press("]", {}, pages);
    expect(viewer.currentPageNumber).toBe(12);
    press("Home", {}, pages);
    expect(viewer.currentPageNumber).toBe(1);
    press("End", {}, search);
    expect(viewer.currentPageNumber).toBe(1);

    // An empty query never searches.
    query = "";
    world.dispatched.length = 0;
    press("Enter", {}, search);
    expect(world.dispatched).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------- toolbar, panel

const toolbar = (over: Partial<PdfToolbarProps> = {}) =>
  decode(
    renderToStaticMarkup(
      <PdfToolbar
        page={3}
        pageCount={12}
        zoom={125}
        scale={1.25}
        pagesOpen={false}
        searchOpen={false}
        query=""
        matchLabel=""
        hasMatches={false}
        onPage={() => {}}
        onZoom={() => {}}
        onQuery={() => {}}
        onFind={() => {}}
        onTogglePages={() => {}}
        onSearchOpen={() => {}}
        onSearchClose={() => {}}
        {...over}
      />,
    ),
  );

/** The opening tag of the element carrying `marker` (an attribute string). */
const tagWith = (html: string, marker: string): string => {
  const at = html.indexOf(marker);
  if (at < 0) throw new Error(`no ${marker}`);
  return html.slice(html.lastIndexOf("<", at), html.indexOf(">", at) + 1);
};
const isDisabled = (html: string, marker: string) => /\sdisabled=""/.test(tagWith(html, marker));

/** 07.25 D-17, UI-SPEC § 7.1-7.2: the full toolbar and the pages panel, as static markup. */
describe("PdfToolbar", () => {
  it("renders every control with its name at page 3 of 12, zoom 125", () => {
    const html = toolbar();
    expect(html).toContain('data-testid="pdf-toolbar"');
    const toggle = tagWith(html, 'data-testid="pdf-pages-toggle"');
    expect(toggle).toContain('aria-label="Show pages"');
    expect(toggle).toContain('aria-pressed="false"');
    expect(html).toContain('aria-label="Previous page"');
    expect(html).toContain('aria-label="Next page"');
    const input = tagWith(html, 'data-testid="pdf-page-input"');
    expect(input).toContain('aria-label="Page number, 12 pages"');
    expect(input).toContain('inputMode="numeric"');
    expect(input).toContain('value="3"');
    expect(html).toMatch(/>of 12</);
    expect(html).toMatch(/>\/ 12</);
    expect(html).toContain('aria-label="Zoom out"');
    expect(html).toContain('aria-label="Zoom in"');
    expect(tagWith(html, 'data-testid="pdf-zoom"')).toContain('aria-label="Zoom, 125%"');
    expect(html).toContain(">125%<");
    expect(tagWith(html, 'data-testid="pdf-search"')).toContain('placeholder="Search in this PDF"');
    expect(html).toContain('aria-label="Previous match"');
    expect(html).toContain('aria-label="Next match"');
    expect(tagWith(html, 'data-testid="pdf-match-count"')).toContain('role="status"');
    // One search field, one count: the test ids stay unique.
    expect(html.split('data-testid="pdf-search"').length).toBe(2);
    expect(html.split('data-testid="pdf-match-count"').length).toBe(2);

    const open = toolbar({ pagesOpen: true, zoom: "page-width", scale: 0.9 });
    const pressed = tagWith(open, 'data-testid="pdf-pages-toggle"');
    expect(pressed).toContain('aria-label="Hide pages"');
    expect(pressed).toContain('aria-pressed="true"');
    expect(tagWith(open, 'data-testid="pdf-zoom"')).toContain('aria-label="Zoom, Fit width"');
  });

  it("the ends disable their buttons", () => {
    expect(isDisabled(toolbar({ page: 1 }), 'aria-label="Previous page"')).toBe(true);
    expect(isDisabled(toolbar({ page: 1 }), 'aria-label="Next page"')).toBe(false);
    expect(isDisabled(toolbar({ page: 12 }), 'aria-label="Next page"')).toBe(true);
    expect(isDisabled(toolbar({ page: 12 }), 'aria-label="Previous page"')).toBe(false);
    const zoom = (z: PdfZoom, scale: number) => toolbar({ zoom: z, scale });
    expect(isDisabled(zoom(50, 0.5), 'aria-label="Zoom out"')).toBe(true);
    expect(isDisabled(zoom(50, 0.5), 'aria-label="Zoom in"')).toBe(false);
    expect(isDisabled(zoom(400, 4), 'aria-label="Zoom in"')).toBe(true);
    expect(isDisabled(zoom(400, 4), 'aria-label="Zoom out"')).toBe(false);
    expect(isDisabled(toolbar(), 'aria-label="Previous match"')).toBe(true);
    expect(isDisabled(toolbar(), 'aria-label="Next match"')).toBe(true);
    const found = toolbar({ query: "revenue", matchLabel: "2 of 14", hasMatches: true });
    expect(isDisabled(found, 'aria-label="Previous match"')).toBe(false);
    expect(isDisabled(found, 'aria-label="Next match"')).toBe(false);
    expect(found).toMatch(/data-testid="pdf-match-count"[^>]*>2 of 14</);
  });

  it("the compact search replaces the row", () => {
    const closed = toolbar();
    // Below 560 the Search button opens the search row; there is no Close search yet.
    expect(closed).toContain('aria-label="Search in this PDF"');
    expect(closed).not.toContain('aria-label="Close search"');
    expect(closed).toMatch(/data-pdf-search-row="closed"/);

    const open = toolbar({ searchOpen: true, query: "revenue", matchLabel: "2 of 14", hasMatches: true });
    expect(open).toContain('aria-label="Close search"');
    expect(open).toMatch(/data-pdf-search-row="open"/);
    expect(tagWith(open, 'data-testid="pdf-search"')).toContain('value="revenue"');
    // The page controls step aside on a narrow container while the search row is open.
    expect(tagWith(open, 'data-pdf-nav=""')).toContain("@max-[35rem]:hidden");
    expect(tagWith(closed, 'data-pdf-nav=""')).not.toContain("@max-[35rem]:hidden");
  });
});

describe("PdfPagesPanel", () => {
  it("the pages panel marks page 3 current", () => {
    const html = decode(
      renderToStaticMarkup(
        <PdfPagesPanel pageCount={12} current={3} renderThumbnail={async () => {}} onJump={() => {}} />,
      ),
    );
    const nav = tagWith(html, 'data-testid="pdf-pages"');
    expect(nav.startsWith("<nav")).toBe(true);
    expect(nav).toContain('aria-label="Pages"');
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(12);
    for (let n = 1; n <= 12; n++) expect(html).toContain(`aria-label="Page ${n}"`);
    const current = buttons.filter((b) => b.includes('aria-current="page"'));
    expect(current).toHaveLength(1);
    expect(current[0]).toContain('aria-label="Page 3"');
    // Each thumbnail is a skeleton until it renders.
    expect(html.split('data-slot="skeleton"').length - 1).toBe(12);
  });
});

// ---------------------------------------------------------------------------------------------- states

/** A fake loading task whose promise the test settles, with pdf.js's two callbacks as plain properties. */
function fakeTaskLibs() {
  let resolve: (doc: unknown) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const task = {
    promise: new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    }),
    destroy: vi.fn(async () => {}),
  } as FakeWorld["task"];
  const getDocument = vi.fn(() => task);
  const libs = { pdfjs: { getDocument } } as unknown as PdfLibs;
  return {
    libs,
    task,
    getDocument,
    resolve: (doc: unknown) => resolve(doc),
    reject: (e: unknown) => reject(e),
  };
}

/** 07.25 D-17, UI-SPEC § 7.5: loading progress, the password card, the broken state and page failures. */
describe("PDF states", () => {
  it("a wrong password shows the error on the card", async () => {
    const fetchSpy = vi.fn();
    const sessionSet = vi.fn();
    const localSet = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubGlobal("sessionStorage", { setItem: sessionSet, getItem: () => null });
    vi.stubGlobal("localStorage", { setItem: localSet, getItem: () => null });
    try {
      const fake = fakeTaskLibs();
      const prompts: { wrong: boolean; submit: (password: string) => void }[] = [];
      const bytes = new Uint8Array([37, 80, 68, 70]);
      const { outcome } = openPdfDocument(fake.libs, bytes, { onPassword: (prompt) => prompts.push(prompt) });
      expect(fake.getDocument).toHaveBeenCalledWith(pdfDocumentOptions(bytes));
      if (!fake.task.onPassword) throw new Error("onPassword not set");

      const update = vi.fn();
      fake.task.onPassword(update, 1); // PasswordResponses.NEED_PASSWORD
      expect(prompts.at(-1)?.wrong).toBe(false);
      fake.task.onPassword(update, 2); // PasswordResponses.INCORRECT_PASSWORD
      expect(prompts.at(-1)?.wrong).toBe(true);

      prompts.at(-1)?.submit("orchid-42");
      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith("orchid-42");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(sessionSet).not.toHaveBeenCalled();
      expect(localSet).not.toHaveBeenCalled();

      fake.resolve(fakeWorld().doc);
      expect((await outcome).kind).toBe("ready");
    } finally {
      vi.unstubAllGlobals();
    }

    const wrong = decode(renderToStaticMarkup(<PdfPasswordCard wrong onSubmit={() => {}} />));
    expect(wrong).toContain('data-testid="pdf-password"');
    expect(wrong).toContain("This PDF needs a password");
    expect(wrong).toContain("The password stays in this browser. It isn't sent anywhere.");
    expect(wrong).toMatch(/<label[^>]*>Password<\/label>/);
    expect(wrong).toMatch(/<input[^>]*type="password"/);
    expect(wrong).toMatch(/<button[^>]*type="submit"[^>]*>Open<\/button>/);
    expect(wrong).toMatch(/role="alert"[^>]*>That password didn't work. Try again.</);

    const first = decode(renderToStaticMarkup(<PdfPasswordCard wrong={false} onSubmit={() => {}} />));
    expect(first).toContain("This PDF needs a password");
    expect(first).not.toContain('role="alert"');
    expect(first).not.toContain("That password didn't work");
  });

  it("a broken file shows the broken state", async () => {
    const broken = fakeTaskLibs();
    const opened = openPdfDocument(broken.libs, new Uint8Array([1, 2, 3]), { onPassword: () => {} });
    broken.reject({ name: "InvalidPDFException", message: "Invalid PDF structure." });
    expect(await opened.outcome).toEqual({ kind: "broken" });

    // A password refusal while the card is open keeps the card.
    const locked = fakeTaskLibs();
    const prompts: unknown[] = [];
    const lockedOpen = openPdfDocument(locked.libs, new Uint8Array([1]), {
      onPassword: (p) => prompts.push(p),
    });
    locked.task.onPassword?.(() => {}, 1);
    locked.reject({ name: "PasswordException", message: "No password given" });
    expect(await lockedOpen.outcome).toEqual({ kind: "password" });
    expect(prompts).toHaveLength(1);

    // Without a card, a password refusal is a document that can't be opened.
    const unprompted = fakeTaskLibs();
    const unpromptedOpen = openPdfDocument(unprompted.libs, new Uint8Array([1]), { onPassword: () => {} });
    unprompted.reject({ name: "PasswordException" });
    expect(await unpromptedOpen.outcome).toEqual({ kind: "broken" });

    const html = decode(
      renderToStaticMarkup(
        <PdfStateView state={{ kind: "broken" }} sizeLimit={50 * MIB} onDownload={() => {}} />,
      ),
    );
    expect(html).toContain('data-testid="pdf-broken"');
    expect(html).toContain("This PDF can't be opened");
    expect(html).toContain("It may be damaged or use a format the viewer doesn't support.");
    expect(html).toMatch(/<button[^>]*>.*Download<\/button>/s);
  });

  it("loading shows progress", () => {
    const known = decode(
      renderToStaticMarkup(
        <PdfStateView state={{ kind: "loading", loaded: 512, total: 2048 }} sizeLimit={50 * MIB} />,
      ),
    );
    expect(known).toContain('data-testid="pdf-loading"');
    expect(known).toContain("Loading PDF… 25%");
    const bar = tagWith(known, 'role="progressbar"');
    expect(bar).toContain('aria-valuenow="25"');
    expect(bar).toContain('aria-label="Loading PDF"');

    const unknown = decode(
      renderToStaticMarkup(
        <PdfStateView state={{ kind: "loading", loaded: 512, total: null }} sizeLimit={50 * MIB} />,
      ),
    );
    expect(unknown).toContain('data-testid="pdf-loading"');
    expect(unknown).toMatch(/>Loading PDF…</);
    expect(unknown).not.toContain("%<");
    const indeterminate = tagWith(unknown, 'role="progressbar"');
    expect(indeterminate).not.toContain("aria-valuenow");
    expect(indeterminate).toContain('aria-label="Loading PDF"');
  });

  it("a page that fails says so", () => {
    const appended: { textContent: string; className: string; dataset: Record<string, string> }[] = [];
    const box = {
      querySelector: () => null,
      append: (node: (typeof appended)[number]) => appended.push(node),
      ownerDocument: {
        createElement: () => ({ textContent: "", className: "", dataset: {} as Record<string, string> }),
      },
    };
    const selectors: string[] = [];
    const viewer = {
      querySelector: (selector: string) => {
        selectors.push(selector);
        return box;
      },
    };
    showPageFailure(viewer as unknown as HTMLElement, 4);
    expect(selectors).toEqual(['.page[data-page-number="4"]']);
    expect(appended).toHaveLength(1);
    expect(appended[0]?.textContent).toBe("Couldn't show page 4.");

    // The runtime wires it to pdf.js's pagerendered event: only a render error writes the sentence.
    const world = fakeWorld();
    const elements = fakeElements();
    const written: number[] = [];
    (elements.viewer as unknown as { querySelector: (s: string) => unknown }).querySelector = (s: string) => {
      written.push(Number(/"(\d+)"/.exec(s)?.[1]));
      return null;
    };
    createPdfRuntime(world.libs, elements);
    fire(world, "pagerendered", { pageNumber: 2, error: null });
    fire(world, "pagerendered", { pageNumber: 4, error: new Error("bad page") });
    expect(written).toEqual([4]);
  });
});
