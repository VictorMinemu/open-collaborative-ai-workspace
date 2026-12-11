import type { HighlightOptions, HighlightResult } from "@streamdown/code";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CodeView, type CodeViewHighlighter, shikiLanguageFor } from "./code-view";
import { MarkdownBody } from "./markdown-body";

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
    expect(calls[0]?.themes).toEqual(["github-light", "github-dark"]);
    expect(html).toMatch(
      /<[a-z]+ [^>]*role="region"[^>]*aria-label="Contents of config.json"[^>]*tabindex="0"/,
    );
    for (const n of [1, 2, 3]) expect(html).toMatch(new RegExp(`<span aria-hidden="true"[^>]*>${n}</span>`));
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
