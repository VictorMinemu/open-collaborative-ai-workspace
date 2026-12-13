import type { Attachment } from "@ocw/contracts";
import type { HighlightOptions, HighlightResult } from "@streamdown/code";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Lightbox, LightboxDownload, type LightboxImage } from "@/components/chat/attachments/lightbox";
import { CodeView, type CodeViewHighlighter, shikiLanguageFor } from "./code-view";
import { ImageBody } from "./image-body";
import { MarkdownBody } from "./markdown-body";
import { NoPreviewBody } from "./no-preview-body";

vi.mock("@/lib/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config")>()),
  useRuntimeConfig: () => ({ apiUrl: "http://api.test" }),
}));

/** Base UI's dialog as inline elements, so the lightbox's content renders in static markup. */
vi.mock("@base-ui/react/dialog", async () => {
  const { createElement, Fragment } = await import("react");
  type P = Record<string, unknown> & { children?: React.ReactNode };
  const strip = ({ forceRender: _f, onOpenChange: _o, open: _open, ...rest }: P) => rest;
  const tag =
    (name: string) =>
    ({ children, ...props }: P) =>
      createElement(name, strip(props), children);
  return {
    Dialog: {
      Root: ({ children }: P) => createElement(Fragment, null, children),
      Portal: ({ children }: P) => createElement(Fragment, null, children),
      Backdrop: tag("div"),
      Popup: tag("div"),
      Title: tag("h2"),
      Close: tag("button"),
    },
  };
});

/**
 * The leaf bodies of the shared file viewer (07.25-09, D-12, D-18, D-42), rendered to static markup in node: what
 * reaches the DOM is exactly this string.
 */

/** Every href value in the markup (attribute values are HTML-escaped by React). */
const hrefs = (html: string) => [...html.matchAll(/\shref="([^"]*)"/g)].map((m) => m[1] ?? "");

/** A highlighter that answers at once: one token per word, coloured, the way shiki's `codeToTokens` shapes them. */
function fakeHighlighter(supported: (language: string) => boolean = () => true) {
  const calls: HighlightOptions[] = [];
  const highlighter: CodeViewHighlighter = {
    getThemes: () => ["github-light", "github-dark"],
    supportsLanguage: (language) => supported(language),
    highlight: (options) => {
      calls.push(options);
      const tokens = options.code.split("\n").map((line) => {
        let offset = 0;
        return line
          .split(/(?<= )/u)
          .filter(Boolean)
          .map((content) => {
            const token = {
              content,
              offset,
              color: "#005CC5",
              htmlStyle: { color: "#005CC5", "--shiki-dark": "#79B8FF" },
            };
            offset += content.length;
            return token;
          });
      });
      return { tokens, fg: "#24292E", bg: "#FFFFFF" } as unknown as HighlightResult;
    },
  };
  return { highlighter, calls };
}

describe("MarkdownBody (D-12, UI-SPEC § 5)", () => {
  it("MarkdownBody renders a link through safeUrl and an image as a link", () => {
    const html = renderToStaticMarkup(
      <MarkdownBody
        text={[
          "[site](https://example.com)",
          "",
          "[bad](javascript:alert(1))",
          "",
          "![chart](https://example.com/c.png)",
          "",
          "[rel](notes/a.md)",
        ].join("\n")}
      />,
    );
    expect(html).toMatch(
      /<a [^>]*href="https:\/\/example\.com\/"[^>]*rel="noopener noreferrer nofollow"[^>]*>site<\/a>/,
    );
    expect(html).not.toMatch(/<[^>]*javascript:/i);
    expect(html).not.toMatch(/<img/i);
    // The image became a link to its URL with its alt text as the label.
    expect(html).toMatch(/<a [^>]*href="https:\/\/example\.com\/c\.png"[^>]*>chart<\/a>/);
    // A relative link with no resolver is plain text.
    expect(html).not.toMatch(/<a [^>]*>rel<\/a>/);
    expect(html).toContain(">rel<");
    expect(hrefs(html)).not.toContain("notes/a.md");
  });

  it("raw HTML in the file renders as text", () => {
    const html = renderToStaticMarkup(
      <MarkdownBody text={"<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>"} />,
    );
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<img/i);
    expect(html).not.toMatch(/<[a-z][^>]*\son[a-z]+\s*=/i);
  });

  it("a host resolver turns a relative link into an in-app href", () => {
    const resolveHref = (h: string) => (h === "notes/a.md" ? "/agent/x/files/memory/s/notes/a.md" : null);
    const html = renderToStaticMarkup(<MarkdownBody text="[rel](notes/a.md)" resolveHref={resolveHref} />);
    expect(hrefs(html)).toContain("/agent/x/files/memory/s/notes/a.md");
  });

  it("the scrolling body is a named region a keyboard reaches (axe scrollable-region-focusable)", () => {
    const html = renderToStaticMarkup(<MarkdownBody text="# Title" name="SKILL.md" />);
    expect(html).toMatch(
      /<div [^>]*role="region"[^>]*aria-label="Contents of SKILL.md"[^>]*tabindex="0"[^>]*data-testid="markdown-body"/,
    );
  });

  it("the top heading continues the viewer's outline, and an empty file says so", () => {
    const titled = renderToStaticMarkup(<MarkdownBody text="# Title" />);
    expect(titled).toContain('data-testid="markdown-body"');
    expect(titled).toMatch(/<h3[^>]*>Title<\/h3>/);
    const empty = renderToStaticMarkup(<MarkdownBody text={"  \n"} />);
    expect(empty).toContain('data-testid="markdown-body"');
    expect(empty).toContain("This file is empty.");
  });
});

describe("CodeView (D-12, UI-SPEC § 3.2)", () => {
  it("CodeView numbers lines and highlights a JSON file", () => {
    const { highlighter, calls } = fakeHighlighter();
    const html = renderToStaticMarkup(
      <CodeView text={'{\n  "a": 1\n}'} kind="code" name="config.json" highlighter={highlighter} />,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.language).toBe("json");
    // github-dark's comments (#6A737D) read 4.05:1 on the dark viewer; github-dark-default's (#8B949E) are AA (07.25-37).
    expect(calls[0]?.themes).toEqual(["github-light", "github-dark-default"]);
    expect(html).toMatch(
      /<[a-z]+ [^>]*role="region"[^>]*aria-label="Contents of config.json"[^>]*tabindex="0"/,
    );
    for (const n of [1, 2, 3]) expect(html).toMatch(new RegExp(`<span aria-hidden="true"[^>]*>${n}</span>`));
    // The gutter is the plain muted colour (UI-SPEC § 4.1): 4.5:1 on white, where /70 read 2.97:1 (07.25-37).
    expect(html).toMatch(
      /<span aria-hidden="true"[^>]*class="[^"]* text-muted-foreground [^"]*"[^>]*>1<\/span>/,
    );
    expect(html).not.toContain("text-muted-foreground/70");
    expect(html).not.toMatch(/<span aria-hidden="true"[^>]*>4<\/span>/);
    // One coloured span per token: `{` · ` `, ` `, `"a": `, `1` · `}` (the fake splits after each space).
    const tokens = html.match(/<span class="[^"]*sdm-c[^"]*" style="--sdm-c:#005CC5;--shiki-dark:#79B8FF">/g);
    expect(tokens).toHaveLength(6);
    expect(html).toContain("whitespace-pre");
    expect(html).not.toContain("whitespace-pre-wrap");
  });

  it("the text kind is not highlighted and wraps", () => {
    const { highlighter, calls } = fakeHighlighter();
    const html = renderToStaticMarkup(
      <CodeView text={"started\nfailed: <b>x</b>"} kind="text" name="run.log" highlighter={highlighter} />,
    );
    expect(calls).toHaveLength(0);
    expect(html).toContain("whitespace-pre-wrap");
    expect(html).toMatch(/<span aria-hidden="true"[^>]*>1<\/span>/);
    expect(html).toMatch(/<span aria-hidden="true"[^>]*>2<\/span>/);
    // Content is text, never markup.
    expect(html).toContain("failed: &lt;b&gt;x&lt;/b&gt;");
    expect(html).not.toContain("<b>");
  });

  it("a code file whose language the highlighter rejects renders plain", () => {
    const { highlighter, calls } = fakeHighlighter((language) => language !== "ruby");
    const html = renderToStaticMarkup(
      <CodeView text={"puts 1"} kind="code" name="main.rb" highlighter={highlighter} />,
    );
    expect(calls).toHaveLength(0);
    expect(html).toContain("puts 1");
    expect(html).not.toContain("sdm-c");
  });

  it("shikiLanguageFor maps the code list to shiki names and anything else to null", () => {
    expect(shikiLanguageFor("config.json", "code")).toBe("json");
    expect(shikiLanguageFor("index.ts", "code")).toBe("typescript");
    expect(shikiLanguageFor("App.tsx", "code")).toBe("tsx");
    expect(shikiLanguageFor("main.js", "code")).toBe("javascript");
    expect(shikiLanguageFor("run.py", "code")).toBe("python");
    expect(shikiLanguageFor("ci.yml", "code")).toBe("yaml");
    expect(shikiLanguageFor("setup.sh", "code")).toBe("shellscript");
    expect(shikiLanguageFor("site.css", "code")).toBe("css");
    expect(shikiLanguageFor("feed.xml", "code")).toBe("xml");
    expect(shikiLanguageFor("logo.svg", "code")).toBe("xml");
    expect(shikiLanguageFor("README.md", "markdown")).toBe("markdown");
    expect(shikiLanguageFor("index.html", "html")).toBe("html");
    expect(shikiLanguageFor("NOTES.TXT", "code")).toBeNull();
    expect(shikiLanguageFor("archive.zip", "code")).toBeNull();
    expect(shikiLanguageFor("config.json", "text")).toBeNull();
    expect(shikiLanguageFor("Makefile", "code")).toBeNull();
  });
});

const CHART: LightboxImage = {
  id: "img-1",
  name: "chart.png",
  src: "blob:chart",
  downloadHref: "/download/chart.png",
  size: 2048,
};
const PHOTO: LightboxImage = {
  id: "img-2",
  name: "photo.jpg",
  src: "blob:photo",
  downloadHref: "/download/photo.jpg",
};

const ATTACHMENT: Attachment = {
  id: "00000000-0000-4000-8000-000000000001",
  conversationId: "00000000-0000-4000-8000-000000000002",
  messageId: null,
  filename: "plot.png",
  contentType: "image/png",
  size: 1536,
  status: "ready",
  isImage: true,
  width: 800,
  height: 600,
  previewUrl: "/api/v1/attachments/00000000-0000-4000-8000-000000000001/preview",
  largeUrl: "/api/v1/attachments/00000000-0000-4000-8000-000000000001/large",
  downloadUrl: "/api/v1/attachments/00000000-0000-4000-8000-000000000001/download",
  createdAt: "2026-11-11T00:00:00.000Z",
};

/** The opening tag of the element with this test id. */
const tagOf = (html: string, testId: string) =>
  html.match(new RegExp(`<[a-z]+ [^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? "";

describe("Lightbox for any images (D-18, UI-SPEC § 8)", () => {
  it("the lightbox renders the menu slot and arrows across the given images", () => {
    const html = renderToStaticMarkup(
      <Lightbox images={[CHART, PHOTO]} index={0} onClose={() => {}} menu={({ trigger }) => trigger} />,
    );
    const menu = tagOf(html, "lightbox-menu");
    expect(menu).toContain('aria-label="File actions"');
    expect(html.indexOf('data-testid="lightbox-menu"')).toBeLessThan(
      html.indexOf('data-testid="lightbox-download"'),
    );
    expect(html).toContain("1 of 2");
    expect(html).toContain('data-testid="lightbox-prev"');
    expect(html).toContain('data-testid="lightbox-next"');
    expect(tagOf(html, "lightbox-image")).toContain('src="blob:chart"');
    expect(tagOf(html, "lightbox-download")).toContain('href="/download/chart.png"');

    const plain = renderToStaticMarkup(<Lightbox images={[CHART, PHOTO]} index={0} onClose={() => {}} />);
    expect(plain).not.toContain("lightbox-menu");
  });

  it("chat attachments keep the large rendition and the API download, as today", () => {
    const html = renderToStaticMarkup(<Lightbox images={[ATTACHMENT]} index={0} onClose={() => {}} />);
    expect(tagOf(html, "lightbox-image")).toContain(`src="http://api.test${ATTACHMENT.largeUrl}"`);
    expect(tagOf(html, "lightbox-download")).toContain(`href="http://api.test${ATTACHMENT.downloadUrl}"`);
    expect(html).toContain("800 × 600 · 1.5 KB");
    expect(html).not.toContain("lightbox-prev");
  });

  it("an image with onDownload and no downloadHref gets a Download button that calls it", () => {
    const onDownload = vi.fn();
    const image: LightboxImage = { id: "s-1", name: "shot.webp", src: "blob:shot", onDownload };
    const html = renderToStaticMarkup(<Lightbox images={[image]} index={0} onClose={() => {}} />);
    const download = tagOf(html, "lightbox-download");
    expect(download).toMatch(/^<button /);
    expect(download).toContain('aria-label="Download shot.webp"');
    const element = LightboxDownload({ image }) as ReactElement<{ onClick: () => void }>;
    element.props.onClick();
    expect(onDownload).toHaveBeenCalledOnce();
  });
});

describe("ImageBody and NoPreviewBody (D-42, UI-SPEC § 3.2, § 8)", () => {
  it("ImageBody is a fitted image inside a full-screen button; no source yet is the loading box", () => {
    const html = renderToStaticMarkup(<ImageBody name="chart.png" src="blob:x" />);
    expect(html).toContain('data-testid="image-body"');
    expect(html).toMatch(/<button [^>]*aria-label="View chart.png full screen"/);
    expect(html).toMatch(/<img [^>]*alt="chart.png"[^>]*>/);
    expect(html).toMatch(/<img [^>]*class="[^"]*object-contain/);
    expect(html).toContain('src="blob:x"');

    const loading = renderToStaticMarkup(<ImageBody name="chart.png" src={null} />);
    expect(loading).toContain('data-testid="image-body"');
    expect(loading).toContain('data-slot="skeleton"');
    expect(loading).not.toMatch(/<img /);
  });

  it("NoPreviewBody says why and offers Download", () => {
    const type = renderToStaticMarkup(<NoPreviewBody reason="type" onDownload={() => {}} />);
    expect(type).toContain("No preview for this file type.");
    expect(type).toMatch(/<button [^>]*>.*Download<\/button>/);
    const large = renderToStaticMarkup(
      <NoPreviewBody reason="too_large" size={3_145_728} onDownload={() => {}} />,
    );
    expect(large).toContain("This file is too large to show here (3 MB). Download it to open it.");
    expect(large).toMatch(/<button [^>]*>.*Download<\/button>/);
  });
});
