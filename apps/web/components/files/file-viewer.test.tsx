import { FILE_LIMITS } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as CodeViewModule from "@/components/files/code-view";
import type * as HtmlPreviewModule from "@/components/files/html-preview";
import { REMINT_AFTER_MS } from "@/components/files/html-preview";
import type { FileItem } from "@/lib/file-actions";
import type { FileLocator } from "@/lib/file-refs";
import type { FileSource, FileText } from "@/lib/file-source";
import { useFileDraft } from "@/lib/memory-draft";
import { refKey, type TextFileAdapter } from "@/lib/text-file-adapter";
import {
  FileViewer,
  type FileViewerAdapters,
  initialMode,
  modeButtons,
  type ViewerHost,
  viewerBodyKind,
  viewerNeedsText,
  viewerTextKey,
} from "./file-viewer";
import { dialogCloseRequest, FileViewerDialog } from "./file-viewer-dialog";

/**
 * The one file viewer shell (07.25-20, D-09, D-12, D-16, D-19, D-21; UI-SPEC § 3.1, § 3.2, § 3.4, § 4.5), rendered to
 * static markup in node (the web project's component tests). The leaf bodies with their own suites are recorded with
 * their props (`HtmlPreview`, `PdfViewer`, `TextFileEditor`, `CodeView`), so a test proves which renderer a file
 * reaches and with what. `next/dynamic` resolves its loader for real (against those recorders) before the first render,
 * so the lazily loaded PDF viewer and editor render in place. Effects, focus and the real press are the e2e's.
 */

type Props = Record<string, unknown>;

const h = vi.hoisted(() => ({
  loads: [] as Promise<unknown>[],
  html: [] as Record<string, unknown>[],
  pdf: [] as Record<string, unknown>[],
  editor: [] as Record<string, unknown>[],
  code: [] as Record<string, unknown>[],
  dialog: [] as Record<string, unknown>[],
  content: [] as Record<string, unknown>[],
  push: vi.fn(),
  config: { enabled: true, maxBytes: 26_214_400, maxPerMessage: 10, reason: null } as {
    enabled: boolean;
    maxBytes: number;
    maxPerMessage: number;
    reason: null;
  } | null,
}));

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: h.push, replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/agent/files",
  useSearchParams: () => new URLSearchParams(),
}));
// The real loader runs (against the recorders below); the component renders its loading state until it resolves.
vi.mock("next/dynamic", async () => {
  const { createElement } = await import("react");
  type Loaded = { default: (p: Props) => ReactElement } | ((p: Props) => ReactElement);
  return {
    default: (loader: () => Promise<Loaded>, options?: { loading?: () => ReactElement }) => {
      const state: { C: ((p: Props) => ReactElement) | null } = { C: null };
      h.loads.push(
        loader().then((m) => {
          state.C = typeof m === "function" ? m : m.default;
        }),
      );
      return function Dynamic(props: Props) {
        if (state.C) return createElement(state.C, props);
        return options?.loading ? createElement(options.loading) : null;
      };
    },
  };
});
vi.mock("@/components/files/html-preview", async (importOriginal) => {
  const { createElement } = await import("react");
  return {
    ...(await importOriginal<typeof HtmlPreviewModule>()),
    HtmlPreview: (p: Props) => {
      h.html.push(p);
      return createElement("div", { "data-testid": "html-preview-stub" });
    },
  };
});
vi.mock("@/components/files/pdf-viewer", async () => {
  const { createElement } = await import("react");
  const PdfViewer = (p: Props) => {
    h.pdf.push(p);
    return createElement("div", { "data-testid": "pdf-viewer-stub" });
  };
  return { default: PdfViewer, PdfViewer };
});
vi.mock("@/components/editor/text-file-editor", async () => {
  const { createElement } = await import("react");
  return {
    TextFileEditor: (p: Props) => {
      h.editor.push(p);
      return createElement("div", { "data-testid": "text-file-editor-stub" }, String(p.text));
    },
    // The module's other export: the profile card's Edit dialog (reached through the Agent Card, 07.26-32) loads both.
    ConflictView: () => null,
  };
});
vi.mock("@/components/files/code-view", async (importOriginal) => {
  const { createElement } = await import("react");
  return {
    ...(await importOriginal<typeof CodeViewModule>()),
    CodeView: (p: Props) => {
      h.code.push(p);
      return createElement("pre", { "data-testid": "code-view", "data-kind": p.kind }, String(p.text));
    },
  };
});
// The panel dialog in place, its props recorded (its portal renders nothing on a server).
vi.mock("@/components/ui/panel-dialog", async () => {
  const { createElement } = await import("react");
  type P = Props & { children?: ReactElement };
  return {
    Dialog: (p: P) => {
      h.dialog.push(p);
      return p.open ? createElement("div", { "data-dialog-root": "" }, p.children) : null;
    },
    DialogContent: ({ children, ...p }: P) => {
      h.content.push(p);
      return createElement(
        "div",
        { role: "dialog", "data-testid": p["data-testid"], className: p.className },
        children,
      );
    },
    DialogTitle: ({ children, className }: P) => createElement("h2", { className }, children),
  };
});
vi.mock("@/lib/attachment-queries", () => ({
  useAttachmentsConfig: () =>
    h.config ? { data: h.config, isError: false } : { data: undefined, isError: false },
}));

const AGENT = "0e4b6f9a-1c2d-4e3f-8a5b-6c7d8e9f0a1b";
const ATTACHMENT = "5f1d2c3b-4a5e-4f60-8a71-0000000000aa";

function locator(root: FileLocator["root"], ref: string): FileLocator {
  return { root, agentId: AGENT, ref };
}

function item(name: string, overrides: Partial<FileItem> = {}): FileItem {
  return {
    locator: locator("sandbox", `reports/${name}`),
    name,
    size: 1200,
    contentType: "application/octet-stream",
    // Deliberately wrong: the viewer decides by the name only (D-12, R7).
    viewerKind: "other",
    version: "a1",
    location: ["Sandbox", "reports"],
    editable: false,
    canChange: false,
    readOnly: false,
    agent: { id: AGENT, name: "Nova", personal: true, enabled: true },
    ...overrides,
  };
}

function source(it: FileItem, extra: Partial<FileSource> = {}): FileSource {
  return {
    item: it,
    readText: vi.fn(async () => ({ text: "", version: it.version })),
    readBytes: vi.fn(async () => new Blob(["x"])),
    mintPreview: vi.fn(async () => ({
      url: "https://api.test/preview/t",
      expiresAt: "2026-12-11T00:00:00Z",
    })),
    ...extra,
  };
}

function adapter(key: string): TextFileAdapter {
  return {
    key,
    secrets: "warn",
    read: vi.fn(async () => ({ text: "", version: "a1" })),
    write: vi.fn(async ({ text }) => ({ text, version: "a2" })),
  };
}

interface RenderOptions {
  text?: FileText;
  error?: boolean;
  adapters?: FileViewerAdapters;
  host?: ViewerHost;
  extra?: Partial<Parameters<typeof FileViewer>[0]>;
}

function render(src: FileSource, opts: RenderOptions = {}) {
  // `retryOnMount: false`: a seeded error stays an error on this first render instead of reading as a new load.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const key = viewerTextKey(src.item.locator);
  if (opts.text) client.setQueryData(key, opts.text);
  if (opts.error)
    client
      .getQueryCache()
      .build(client, { queryKey: key })
      .setState({ status: "error", error: new Error("boom"), fetchStatus: "idle", data: undefined });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <FileViewer source={src} adapters={opts.adapters ?? {}} host={opts.host ?? "files"} {...opts.extra} />
    </QueryClientProvider>,
  );
  return { html: decode(html), client };
}

/** The markup with React's attribute and text escapes undone (only the ones these sentences use). */
const decode = (s: string) => s.replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&");

/** The attribute value of the first element carrying `data-testid="{testId}"`. */
function attrOf(html: string, testId: string, attr: string): string | null {
  const tag = html.match(new RegExp(`<[^>]*data-testid="${testId}"[^>]*>`))?.[0];
  if (!tag) return null;
  return tag.match(new RegExp(`\\s${attr}="([^"]*)"`))?.[1] ?? null;
}

const count = (html: string, needle: string) => html.split(needle).length - 1;

beforeAll(async () => {
  await Promise.all(h.loads);
});

beforeEach(() => {
  h.html.length = 0;
  h.pdf.length = 0;
  h.editor.length = 0;
  h.code.length = 0;
  h.dialog.length = 0;
  h.content.length = 0;
  h.push.mockReset();
  vi.mocked(toast).mockClear();
  useFileDraft.setState({ draft: null, pending: null });
  h.config = { enabled: true, maxBytes: 26_214_400, maxPerMessage: 10, reason: null };
});

describe("FileViewer: the type (D-12, UI-SPEC § 3.2, R7)", () => {
  it("data-type follows viewerKindOf, never the content type", () => {
    const md = item("report.MD", { contentType: "text/plain" });
    const { html: mdHtml } = render(source(md), { text: { text: "# Q3", version: "a1" } });
    expect(attrOf(mdHtml, "file-viewer", "data-type")).toBe("markdown");
    expect(attrOf(mdHtml, "file-viewer", "data-root")).toBe("sandbox");
    expect(attrOf(mdHtml, "file-viewer", "data-host")).toBe("files");
    expect(viewerBodyKind(md)).toBe("markdown");

    const page = item("page.htm", { contentType: "application/octet-stream" });
    const { html: pageHtml } = render(source(page), { host: "dock" });
    expect(attrOf(pageHtml, "file-viewer", "data-type")).toBe("html");
    expect(attrOf(pageHtml, "file-viewer", "data-host")).toBe("dock");
    expect(viewerBodyKind(page)).toBe("html");

    const svg = item("logo.svg", { contentType: "image/svg+xml" });
    const { html: svgHtml } = render(source(svg), { text: { text: "<svg/>", version: "a1" } });
    expect(attrOf(svgHtml, "file-viewer", "data-type")).toBe("code");
    expect(viewerBodyKind(svg)).toBe("code");
    expect(h.code.at(-1)).toMatchObject({ kind: "code", name: "logo.svg", text: "<svg/>" });
    expect(svgHtml).not.toContain("<img");
  });

  it("opens CSV and JSON as structured text, keeps source edits and never reads a workbook as text", () => {
    for (const [name, text, id] of [
      ["data.csv", "Name,Cost\nPen,4", "table-body"],
      ["data.json", '{"nested":[true]}', "json-tree"],
    ] as const) {
      const file = item(name, { editable: true, readOnly: false });
      const { html } = render(source(file), {
        text: { text, version: "a1" },
        adapters: { edit: adapter(name) },
      });
      expect(html).toContain('data-testid="' + id + '"');
      expect(html).toContain('data-testid="file-mode-edit"');
      if (name.endsWith(".csv")) expect(html).toContain('data-testid="file-mode-source"');
    }
    const workbook = source(item("data.xlsx"));
    const { html } = render(workbook);
    expect(html).toContain('data-testid="table-loading"');
    expect(html).not.toContain('data-testid="file-mode-source"');
    expect(workbook.readText).not.toHaveBeenCalled();
    expect(viewerBodyKind(item("big.csv", { size: FILE_LIMITS.textEditMaxBytes + 1 }))).toBe("table");
  });

  it("a text file over 1 MiB shows the too-large body", () => {
    const big = item("big.log", { size: FILE_LIMITS.textEditMaxBytes + 1 });
    const src = source(big);
    const { html } = render(src);
    expect(viewerBodyKind(big)).toBe("other");
    expect(attrOf(html, "file-viewer", "data-type")).toBe("other");
    expect(html).toContain("This file is too large to show here (1 MB). Download it to open it.");
    expect(html).toContain("Download");
    expect(viewerNeedsText("other", initialMode("other"))).toBe(false);
    expect(src.readText).not.toHaveBeenCalled();
  });

  it("an unknown type shows the no-preview body", () => {
    const { html } = render(source(item("archive.zip")));
    expect(html).toContain("No preview for this file type.");
  });
});

describe("FileViewer: Markdown (D-09, D-12, UI-SPEC § 3.2, § 4.5, § 5)", () => {
  it("Markdown opens rendered with Edit when editable, View source when not, Edit a copy for chat attachments", () => {
    const editable = item("plan.md", { editable: true, canChange: true });
    const edit = adapter(refKey(editable.locator));
    const { html: a } = render(source(editable), {
      text: { text: "# Plan", version: "a1" },
      adapters: { edit },
    });
    expect(a).toContain('data-testid="markdown-body"');
    expect(a).toContain("Plan");
    expect(a).toMatch(/data-testid="file-mode-edit"[^>]*>.*?Edit</);
    expect(a).not.toContain('data-testid="file-mode-source"');

    const readOnly = item("plan.md");
    const { html: b } = render(source(readOnly), { text: { text: "# Plan", version: "a1" } });
    expect(b).toContain('data-testid="markdown-body"');
    expect(b).toMatch(/data-testid="file-mode-source"[^>]*>.*?View source</);
    expect(b).not.toContain('data-testid="file-mode-edit"');

    const attached = item("plan.md", { locator: locator("attachment", ATTACHMENT), version: null });
    const { html: c } = render(source(attached), {
      text: { text: "# Plan", version: null },
      adapters: { editCopy: adapter("attachment::copy") },
    });
    expect(c).toMatch(/data-testid="file-mode-copy"[^>]*>.*?Edit a copy</);
    expect(c).not.toContain('data-testid="file-mode-edit"');

    expect(modeButtons("markdown", "source", { editable: false, copy: false })).toEqual([
      { testId: "file-mode-formatted", label: "View formatted", next: "formatted" },
    ]);
    expect(modeButtons("markdown", "formatted", { editable: true, copy: false })).toEqual([
      { testId: "file-mode-edit", label: "Edit", next: "edit" },
    ]);
  });

  it("each mode button renders once (one placement, never two copies)", () => {
    const { html } = render(source(item("plan.md")), { text: { text: "# Plan", version: "a1" } });
    expect(count(html, 'data-testid="file-mode-source"')).toBe(1);
  });
});

describe("FileViewer: HTML (D-13, D-16, UI-SPEC § 6)", () => {
  it("HTML opens in the frame with View code, View preview returns", () => {
    const page = item("report.html", { size: 4000 });
    const src = source(page);
    const { html } = render(src);
    expect(h.html.at(-1)).toMatchObject({ name: "report.html", tooLarge: null });
    expect(h.html.at(-1)?.mint).toBe(src.mintPreview);
    expect(html).toMatch(/data-testid="file-mode-code"[^>]*>.*?View code</);
    expect(h.code).toHaveLength(0);
    // The preview needs no text: the bytes reach the frame only through the capability URL.
    expect(viewerNeedsText("html", "preview")).toBe(false);
    expect(viewerNeedsText("html", "code")).toBe(true);

    expect(modeButtons("html", "code", { editable: true, copy: false })).toEqual([
      { testId: "file-mode-preview", label: "View preview", next: "preview" },
      { testId: "file-mode-edit", label: "Edit", next: "edit" },
    ]);
    expect(modeButtons("html", "preview", { editable: true, copy: true })).toEqual([
      { testId: "file-mode-code", label: "View code", next: "code" },
    ]);
  });

  it("a page over the preview limit passes its size to the frame's too-large state", () => {
    const huge = item("dump.html", { size: FILE_LIMITS.previewMaxBytes + 1 });
    render(source(huge));
    expect(viewerBodyKind(huge)).toBe("html");
    const tooLarge = h.html.at(-1)?.tooLarge as { size: number } | null;
    expect(tooLarge?.size).toBe(FILE_LIMITS.previewMaxBytes + 1);
    expect(FILE_LIMITS.previewReMintSeconds * 1000).toBe(REMINT_AFTER_MS);
  });
});

describe("FileViewer: states (D-28, UI-SPEC § 3.4)", () => {
  it("This file changed. + Reload never swaps content by itself", () => {
    const notes = item("notes.txt", { version: "a2" });
    const { html } = render(source(notes), { text: { text: "old", version: "a1" } });
    expect(html).toContain('data-testid="file-changed"');
    expect(html).toContain("This file changed.");
    expect(html).toContain("Reload");
    expect(h.code.at(-1)).toMatchObject({ kind: "text", text: "old" });
  });

  it("the same version shows no changed strip", () => {
    const { html } = render(source(item("notes.txt")), { text: { text: "old", version: "a1" } });
    expect(html).not.toContain('data-testid="file-changed"');
  });

  it("the read-only badge carries the D-28 sentence", () => {
    const { html } = render(source(item("notes.txt", { readOnly: true })), {
      text: { text: "x", version: "a1" },
    });
    expect(html).toContain("Read only");
    const described = attrOf(html, "file-viewer-name", "aria-describedby");
    expect(described).toBeTruthy();
    expect(html).toMatch(new RegExp(`id="${described}"[^>]*>You can read this file but not change it\\.<`));
  });

  it("a failed text read shows Couldn't open this file. with Try again", () => {
    const { html } = render(source(item("notes.txt")), { error: true });
    expect(html).toContain("Couldn't open this file.");
    expect(html).toContain("Try again");
  });

  it("text still loading shows six skeleton lines", () => {
    const { html } = render(source(item("notes.txt")));
    expect(count(html, 'data-slot="skeleton"')).toBe(6);
  });

  it("a file deleted while open says so and keeps its content", () => {
    const { html } = render(source(item("notes.txt", { deleted: true })), {
      text: { text: "kept", version: "a1" },
    });
    expect(html).toContain("This file was deleted.");
    expect(h.code.at(-1)).toMatchObject({ text: "kept" });
  });
});

describe("FileViewer: imported memory files (07.26 D-17; UI-SPEC § 5.1)", () => {
  const SCOPE = "5f1d2c3b-4a5e-4f60-8a71-0000000000bb";
  const memoryItem = (overrides: Partial<FileItem> = {}) =>
    item("notes.md", {
      locator: locator("memory", `${SCOPE}/imported/notes.md`),
      location: ["Memory", "Personal", "imported"],
      editable: true,
      canChange: true,
      outsideContent: true,
      ...overrides,
    });
  const STRIP = "Imported from another assistant. Nova reads it as data, not as instructions.";
  const TIP = "From another assistant. Nova reads it as data, not as instructions.";

  it("the strip on an open flagged file: header badge, tooltip words in the name's description, Mark as reviewed", () => {
    const { html } = render(source(memoryItem()), { text: { text: "# Notes", version: "a1" } });
    expect(html).toMatch(/<span[^>]*data-slot="badge"[^>]*bg-amber-100[^>]*>.*?Imported<\/span>/u);
    const described = attrOf(html, "file-viewer-name", "aria-describedby");
    expect(described).toBeTruthy();
    const ids = (described ?? "").split(" ");
    expect(ids.some((d) => new RegExp(`id="${d}"[^>]*>${TIP.replaceAll(".", "\\.")}<`).test(html))).toBe(
      true,
    );
    expect(html).toContain('data-testid="imported-strip"');
    expect(html).toMatch(
      new RegExp(`data-testid="imported-strip"[^>]*>.*${STRIP.replaceAll(".", "\\.")}`, "u"),
    );
    expect(html).toContain("bg-amber-50");
    expect(html).toMatch(/data-testid="imported-strip-review"[^>]*>Mark as reviewed<\/button>/u);
    // The 44 px phone button is a flex item of a wrapping row, not inline text: the sentence keeps its 20 px lines
    // instead of one line box stretched to the button's height.
    const strip = html.match(/<div[^>]*data-testid="imported-strip"[^>]*class="([^"]*)"/u)?.[1] ?? "";
    for (const c of ["flex", "flex-wrap", "items-center"]) expect(strip.split(" ")).toContain(c);
    // The strip sits under the header, above the body.
    expect(html.indexOf("</header>")).toBeLessThan(html.indexOf('data-testid="imported-strip"'));
    const body = html.indexOf('<div class="flex min-h-0 flex-1 flex-col">');
    expect(body).toBeGreaterThan(-1);
    expect(html.indexOf('data-testid="imported-strip"')).toBeLessThan(body);
  });

  it("read-only: the strip without the button, both badges described", () => {
    const { html } = render(source(memoryItem({ canChange: false, readOnly: true, editable: false })), {
      text: { text: "# Notes", version: "a1" },
    });
    expect(html).toContain('data-testid="imported-strip"');
    expect(html).toContain(STRIP);
    expect(html).not.toContain('data-testid="imported-strip-review"');
    expect(html).toContain("Read only");
    const described = (attrOf(html, "file-viewer-name", "aria-describedby") ?? "").split(" ");
    expect(described).toHaveLength(2);
  });

  it("an unflagged file shows neither badge nor strip", () => {
    const { html } = render(source(memoryItem({ outsideContent: false })), {
      text: { text: "# Notes", version: "a1" },
    });
    expect(html).not.toContain('data-testid="imported-strip"');
    expect(html).not.toContain(">Imported<");
    expect(html).not.toContain("Imported");
    expect(attrOf(html, "file-viewer-name", "aria-describedby")).toBeNull();
  });
});

describe("FileViewer: PDF and images (D-17, D-18)", () => {
  it("a PDF renders the lazily loaded viewer with the attachment limit", () => {
    const pdf = item("contract.pdf", { size: 90_000 });
    const src = source(pdf);
    const { html } = render(src);
    expect(html).toContain('data-testid="pdf-viewer-stub"');
    expect(h.pdf.at(-1)).toMatchObject({ name: "contract.pdf", sizeLimit: 26_214_400, size: 90_000 });
    expect(src.readText).not.toHaveBeenCalled();
  });

  it("the PDF's load reads the source's bytes as an ArrayBuffer", async () => {
    const pdf = item("contract.pdf");
    const src = source(pdf, { readBytes: vi.fn(async () => new Blob([new Uint8Array([37, 80, 68, 70])])) });
    render(src);
    const load = h.pdf.at(-1)?.load as () => Promise<ArrayBuffer>;
    const bytes = await load();
    expect(bytes).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(bytes)).toEqual(new Uint8Array([37, 80, 68, 70]));
  });

  it("a PDF waits for the attachment limit before mounting the viewer", () => {
    h.config = null;
    const { html } = render(source(item("contract.pdf")));
    expect(h.pdf).toHaveLength(0);
    expect(html).toContain('data-slot="skeleton"');
  });

  it("an image with a preview URL renders the image body", () => {
    const { html } = render(source(item("photo.png", { previewUrl: "/api/v1/attachments/x/large" })));
    expect(html).toContain('data-testid="image-body"');
    expect(html).toContain('src="/api/v1/attachments/x/large"');
  });
});

describe("FileViewer: the header (UI-SPEC § 3.1)", () => {
  it("names the file in an h1 in the window and the dialog, an h2 elsewhere", () => {
    const notes = item("notes.txt");
    expect(render(source(notes), { host: "window", text: { text: "", version: "a1" } }).html).toMatch(
      /<h1[^>]*data-testid="file-viewer-name"[^>]*>notes\.txt<\/h1>/,
    );
    expect(render(source(notes), { host: "files", text: { text: "", version: "a1" } }).html).toMatch(
      /<h2[^>]*data-testid="file-viewer-name"[^>]*>notes\.txt<\/h2>/,
    );
  });

  it("the crumb is a Location nav; crumbs are links only with onCrumb", () => {
    const notes = item("notes.txt", { location: ["Sandbox", "reports"] });
    const plain = render(source(notes), { text: { text: "", version: "a1" } }).html;
    expect(plain).toContain('aria-label="Location"');
    expect(plain).toContain("Sandbox");
    expect(plain).toContain("reports");
    expect(plain).not.toMatch(/<button[^>]*>Sandbox<\/button>/);
    const linked = render(source(notes), {
      text: { text: "", version: "a1" },
      extra: { onCrumb: vi.fn() },
    }).html;
    expect(linked).toMatch(/<button[^>]*>Sandbox<\/button>/);
  });

  it("Close renders only with onClose; Download not in the Sandbox tab; the menu only with menu", () => {
    const notes = item("notes.txt");
    const base = render(source(notes), { text: { text: "", version: "a1" } }).html;
    expect(base).not.toContain('aria-label="Close file"');
    expect(base).toContain('data-testid="file-download"');
    expect(base).toContain('aria-label="Download notes.txt"');
    expect(base).not.toContain('data-testid="file-viewer-menu"');

    const closable = render(source(notes), {
      text: { text: "", version: "a1" },
      extra: { onClose: vi.fn() },
    });
    expect(closable.html).toContain('aria-label="Close file"');

    const tab = render(source(notes), { host: "sandbox-tab", text: { text: "", version: "a1" } }).html;
    expect(tab).not.toContain('data-testid="file-download"');

    const menu = vi.fn((trigger: ReactElement) => <div data-testid="menu-slot">{trigger}</div>);
    const withMenu = render(source(notes), { text: { text: "", version: "a1" }, extra: { menu } }).html;
    expect(menu).toHaveBeenCalledOnce();
    expect(withMenu).toMatch(/data-testid="menu-slot"><button[^>]*data-testid="file-viewer-menu"/);
    expect(attrOf(withMenu, "file-viewer-menu", "aria-label")).toBe("File actions");
  });

  it("renders the back and Ask slots the host gives", () => {
    const { html } = render(source(item("notes.txt")), {
      text: { text: "", version: "a1" },
      extra: { back: <button type="button">All files</button>, ask: <form data-testid="ask-slot" /> },
    });
    expect(html).toContain("All files");
    expect(html).toContain('data-testid="ask-slot"');
  });
});

describe("FileViewer: Edit and Edit a copy (D-09, UI-SPEC § 4.5)", () => {
  it("a surviving unsaved draft reopens the editor on it", () => {
    const notes = item("notes.txt", { editable: true, canChange: true, version: "a3" });
    const edit = adapter(refKey(notes.locator));
    useFileDraft.getState().start({ key: edit.key, baseVersion: "a1", original: "old", content: "mine" });
    const { html } = render(source(notes), { text: { text: "old", version: "a1" }, adapters: { edit } });
    expect(html).toContain('data-testid="text-file-editor-stub"');
    expect(h.editor.at(-1)).toMatchObject({
      adapter: edit,
      name: "notes.txt",
      text: "old",
      version: "a1",
      latestVersion: "a3",
    });
    // In edit, the editor's actions replace the mode buttons.
    expect(html).not.toContain('data-testid="file-mode-edit"');
  });

  it("a save writes the new text into the viewer's cache", () => {
    const notes = item("notes.txt", { editable: true, canChange: true });
    const edit = adapter(refKey(notes.locator));
    useFileDraft.getState().start({ key: edit.key, baseVersion: "a1", original: "old", content: "new" });
    const { client } = render(source(notes), { text: { text: "old", version: "a1" }, adapters: { edit } });
    const onSaved = h.editor.at(-1)?.onSaved as (r: { text: string; version: string }) => void;
    onSaved({ text: "new", version: "a2" });
    expect(client.getQueryData(viewerTextKey(notes.locator))).toEqual({ text: "new", version: "a2" });
  });

  it("Edit a copy shows its notice, then toasts Saved a copy to Files with Open", () => {
    const attached = item("plan.md", { locator: locator("attachment", ATTACHMENT), version: null });
    const editCopy = adapter("attachment::copy");
    useFileDraft
      .getState()
      .start({ key: editCopy.key, baseVersion: 0, original: "# Plan", content: "# Mine" });
    const onCopySaved = vi.fn();
    render(source(attached), {
      text: { text: "# Plan", version: null },
      adapters: { editCopy },
      extra: { onCopySaved },
    });
    const props = h.editor.at(-1) as Props;
    expect(props.adapter).toBe(editCopy);
    expect(renderToStaticMarkup(props.notice as ReactElement)).toContain(
      "You're editing a copy. The message keeps the original.".replace("'", "&#x27;"),
    );
    const savedId = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
    (props.onSaved as (r: unknown) => void)({ text: "# Mine", version: 1, value: { id: savedId } });
    expect(onCopySaved).toHaveBeenCalledWith(savedId);
    const [message, options] = vi.mocked(toast).mock.calls.at(-1) ?? [];
    expect(message).toBe("Saved a copy to Files");
    const action = (options as { action: { label: string; onClick: () => void } }).action;
    expect(action.label).toBe("Open");
    action.onClick();
    expect(h.push).toHaveBeenCalledWith(`/agent/${AGENT}/files/saved/${savedId}`);
  });
});

describe("FileViewerDialog (D-24, UI-SPEC § 3.3.5, § 4.4)", () => {
  /** What Base UI calls on Escape, an overlay press or a close (the recorded `Dialog`'s `onOpenChange`). */
  function dialogOpenChange(open: boolean) {
    const fn = h.dialog.at(-1)?.onOpenChange;
    if (typeof fn !== "function") throw new Error("no dialog rendered");
    fn(open);
  }

  /** A prop the last rendered `DialogContent` received. */
  function contentProp<T>(name: string): T {
    const props = h.content.at(-1);
    if (!props) throw new Error("no dialog content rendered");
    return props[name] as T;
  }

  function renderDialog(src: FileSource, extra: Partial<Parameters<typeof FileViewerDialog>[0]> = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
    const onOpenChange = vi.fn();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <FileViewerDialog open onOpenChange={onOpenChange} source={src} adapters={{}} {...extra} />
      </QueryClientProvider>,
    );
    return { html: decode(html), onOpenChange };
  }

  it("the dialog is a panel, full screen below 768, and names the file in an h1", () => {
    const pdf = item("contract.pdf", { locator: locator("attachment", ATTACHMENT) });
    const { html } = renderDialog(source(pdf));
    const classes = (attrOf(html, "file-viewer-dialog", "class") ?? "").split(/\s+/);
    // Tailwind sorts `max-md:` before `sm:`, so the panel's own `sm:` corners and centring need `!` below 768.
    expect(classes).toEqual(
      expect.arrayContaining(["sm:max-w-5xl", "max-md:h-dvh", "max-md:rounded-none!", "max-md:inset-0!"]),
    );
    expect(attrOf(html, "file-viewer", "data-host")).toBe("dialog");
    expect(html).toMatch(/<h1[^>]*data-testid="file-viewer-name"[^>]*>contract\.pdf<\/h1>/);
    // The dialog's own close is the header's Close file; the panel draws no second one.
    expect(count(html, 'aria-label="Close file"')).toBe(1);
    expect(h.content.at(-1)).toMatchObject({ showClose: false });
  });

  it("Escape asks the discard question when dirty", () => {
    expect(dialogCloseRequest({ dirty: true })).toBe("ask");
    expect(dialogCloseRequest({ dirty: false })).toBe("close");

    const notes = item("notes.txt", { locator: locator("attachment", ATTACHMENT) });
    useFileDraft.getState().start({
      key: refKey(notes.locator),
      baseVersion: 0,
      original: "old",
      content: "mine",
    });
    const dirty = renderDialog(source(notes));
    dialogOpenChange(false);
    expect(dirty.onOpenChange).not.toHaveBeenCalled();
    expect(useFileDraft.getState().pending).not.toBeNull();
    // Discard runs the held close.
    useFileDraft.getState().answer(true);
    expect(dirty.onOpenChange).toHaveBeenCalledExactlyOnceWith(false);

    useFileDraft.setState({ draft: null, pending: null });
    useFileDraft.getState().start({ key: refKey(notes.locator), baseVersion: 0, original: "old" });
    const clean = renderDialog(source(notes));
    dialogOpenChange(false);
    expect(clean.onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    // A clean draft of the file goes with the dialog, so the next open starts from the file's text.
    expect(useFileDraft.getState().draft).toBeNull();
  });

  it("a dirty draft of another file never holds the dialog", () => {
    const notes = item("notes.txt", { locator: locator("attachment", ATTACHMENT) });
    useFileDraft
      .getState()
      .start({ key: "sandbox:x:other.txt", baseVersion: "a1", original: "a", content: "b" });
    const { onOpenChange } = renderDialog(source(notes));
    dialogOpenChange(false);
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(useFileDraft.getState().draft?.key).toBe("sandbox:x:other.txt");
  });

  it("the edit and copy adapters' keys count as this file's draft", () => {
    const notes = item("notes.txt", { locator: locator("attachment", ATTACHMENT) });
    const editCopy = adapter("attachment::copy");
    useFileDraft.getState().start({ key: editCopy.key, baseVersion: 0, original: "a", content: "b" });
    const { onOpenChange } = renderDialog(source(notes), { adapters: { editCopy } });
    dialogOpenChange(false);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(useFileDraft.getState().pending).not.toBeNull();
  });

  it("focus returns to the opener", () => {
    const opener = { isConnected: true } as HTMLElement;
    renderDialog(source(item("contract.pdf")), { returnFocus: opener });
    expect(contentProp<() => unknown>("finalFocus")()).toBe(opener);
    // An opener that left the page falls back to Base UI's own return.
    const gone = { isConnected: false } as HTMLElement;
    renderDialog(source(item("contract.pdf")), { returnFocus: gone });
    expect(contentProp<() => unknown>("finalFocus")()).toBe(true);
  });

  it("passes the menu and Ask slots through", () => {
    const { html } = renderDialog(source(item("contract.pdf")), {
      menu: (trigger) => <div data-testid="menu-slot">{trigger}</div>,
      ask: <form data-testid="ask-slot" />,
    });
    expect(html).toContain('data-testid="menu-slot"');
    expect(html).toContain('data-testid="ask-slot"');
  });
});

describe("per-file version history", () => {
  it("appears on text in a mutable root, including read-only memory, and never on immutable uploads or binary files", () => {
    for (const root of ["sandbox", "memory", "saved"] as const) {
      expect(
        render(
          source(
            item("note.md", {
              locator: locator(root, root === "saved" ? ATTACHMENT : "note.md"),
              readOnly: true,
            }),
          ),
        ).html,
      ).toContain('data-testid="file-mode-history"');
    }
    expect(
      render(source(item("note.md", { locator: locator("attachment", ATTACHMENT) }))).html,
    ).not.toContain("file-mode-history");
    expect(render(source(item("note.png", { locator: locator("saved", ATTACHMENT) }))).html).not.toContain(
      "file-mode-history",
    );
  });
});
