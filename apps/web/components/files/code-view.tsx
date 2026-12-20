"use client";

import { JSON_EXTENSIONS } from "@ocw/contracts";
import {
  type CodeHighlighterPlugin,
  code,
  type HighlightOptions,
  type HighlightResult,
} from "@streamdown/code";
import { type CSSProperties, useMemo, useState } from "react";
import { cn } from "@/lib/utils";

/**
 * `code`: a file of the code list (UI-SPEC § 3.2); `text`: the text list, never highlighted; `markdown` and `html`: the
 * source of a rendered file (View source, View code).
 */
export type CodeViewKind = "code" | "text" | "markdown" | "html";

/**
 * The view's shiki themes [light, dark]. Dark is `github-dark-default`, not streamdown's `github-dark`: the latter's
 * comment colour (#6A737D) reads 4.05:1 on the viewer's dark background, under WCAG AA; the default variant's (#8B949E)
 * passes. Light stays `github-light` (its comments read 4.8:1 on white).
 */
export const CODE_VIEW_THEMES: HighlightOptions["themes"] = ["github-light", "github-dark-default"];

/** The part of `@streamdown/code`'s plugin the view uses (tests pass a synchronous fake). */
export type CodeViewHighlighter = Pick<CodeHighlighterPlugin, "highlight" | "getThemes" | "supportsLanguage">;

type ShikiLanguage = HighlightOptions["language"];
type Token = HighlightResult["tokens"][number][number];

/** Files above this size are shown plain: tokenising a huge file must never freeze the tab. */
const HIGHLIGHT_MAX_CHARS = 100_000;

/** Extension → shiki language id for the code list (UI-SPEC § 3.2, F3). SVG is shown as its XML source. */
const CODE_LANGUAGES: Readonly<Record<string, string>> = {
  ...Object.fromEntries(JSON_EXTENSIONS.map((extension) => [extension, "json"])),
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  ts: "typescript",
  tsx: "tsx",
  css: "css",
  py: "python",
  rb: "ruby",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  sql: "sql",
  sh: "shellscript",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  xml: "xml",
  svg: "xml",
};

const SOURCE_LANGUAGES: Readonly<Record<"markdown" | "html", Readonly<Record<string, string>>>> = {
  markdown: { md: "markdown", markdown: "markdown" },
  html: { html: "html", htm: "html" },
};

/** The shiki language of a file shown as `kind`, or null when it is shown plain (the text kind, unknown types). */
export function shikiLanguageFor(name: string, kind: CodeViewKind): ShikiLanguage | null {
  if (kind === "text") return null;
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  const table = kind === "code" ? CODE_LANGUAGES : SOURCE_LANGUAGES[kind];
  return (table[ext] as ShikiLanguage | undefined) ?? null;
}

interface Line {
  text: string;
  tokens: Token[] | null;
}

/**
 * The lines to show: the tokens when they spell exactly the file's text (shiki's cache is keyed on the length and the
 * first and last 100 characters, so a same-length edit in the middle could return another version's tokens), else the
 * plain lines. A final newline does not add an empty numbered line.
 */
function linesOf(text: string, result: HighlightResult | null): Line[] {
  const normalized = text.replace(/\r\n/g, "\n");
  const plain = normalized.split("\n");
  const tokens =
    result && result.tokens.map((line) => line.map((t) => t.content).join("")).join("\n") === normalized
      ? result.tokens
      : null;
  const lines: Line[] = plain.map((line, i) => ({ text: line, tokens: tokens?.[i] ?? null }));
  if (lines.length > 1 && lines.at(-1)?.text === "") lines.pop();
  return lines;
}

/** A token painted the way streamdown paints its code blocks, so both themes follow the existing CSS variables. */
function tokenStyle(token: Token): { style: CSSProperties; background: boolean } {
  const style: Record<string, string> = {};
  let background = false;
  if (token.color) style["--sdm-c"] = token.color;
  if (token.bgColor) {
    style["--sdm-tbg"] = token.bgColor;
    background = true;
  }
  for (const [key, value] of Object.entries(token.htmlStyle ?? {})) {
    if (key === "color") style["--sdm-c"] = value;
    else if (key === "background-color") {
      style["--sdm-tbg"] = value;
      background = true;
    } else if (key.startsWith("--")) style[key] = value;
    else style[key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = value;
  }
  return { style: style as CSSProperties, background };
}

/**
 * Read-only code and text (D-12, AGS3-04): numbered lines in `font-mono` 13/20, code highlighted with the existing
 * `@streamdown/code` shiki tokens (no new package), text soft-wrapped and never highlighted. Content always renders as
 * text nodes: tokens are spans with their text as children, never an HTML string.
 */
export function CodeView({
  text,
  kind,
  name,
  highlighter = code,
}: {
  text: string;
  kind: CodeViewKind;
  name: string;
  highlighter?: CodeViewHighlighter;
}) {
  const request = useMemo<HighlightOptions | null>(() => {
    if (kind === "text" || text.length > HIGHLIGHT_MAX_CHARS) return null;
    const language = shikiLanguageFor(name, kind);
    if (!language || !highlighter.supportsLanguage(language)) return null;
    return { code: text, language, themes: CODE_VIEW_THEMES };
  }, [text, kind, name, highlighter]);
  // The plugin answers from its cache at once, or null while shiki loads and later through the callback.
  const [late, setLate] = useState<{ request: HighlightOptions; result: HighlightResult } | null>(null);
  const ready = useMemo(
    () => (request ? highlighter.highlight(request, (result) => setLate({ request, result })) : null),
    [request, highlighter],
  );
  const result = ready ?? (late && late.request === request ? late.result : null);
  const lines = useMemo(() => linesOf(text, result), [text, result]);
  const wrap = kind === "text";
  const gutter = `${String(lines.length).length}ch`;

  return (
    <div
      role="region"
      aria-label={`Contents of ${name}`}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard (axe)
      tabIndex={0}
      data-testid="code-view"
      className="scrollbar-thin min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset"
    >
      <pre
        className={cn(
          "py-3 font-mono text-[13px] leading-5",
          wrap ? "whitespace-pre-wrap break-words" : "w-max min-w-full whitespace-pre",
        )}
      >
        {lines.map((line, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a line is its position; the text never reorders
          <span key={i} className="flex">
            <span
              aria-hidden="true"
              style={{ minWidth: gutter }}
              className="box-content shrink-0 select-none pr-4 pl-4 text-right text-muted-foreground tabular-nums"
            >
              {i + 1}
            </span>
            <span className={cn("pr-4", wrap && "min-w-0 flex-1")}>
              {line.tokens
                ? line.tokens.map((token, j) => {
                    const { style, background } = tokenStyle(token);
                    return (
                      <span
                        // biome-ignore lint/suspicious/noArrayIndexKey: tokens of one line never reorder
                        key={j}
                        className={cn(
                          "text-[var(--sdm-c,inherit)] dark:text-[var(--shiki-dark,var(--sdm-c,inherit))]",
                          background && "bg-[var(--sdm-tbg)] dark:bg-[var(--shiki-dark-bg,var(--sdm-tbg))]",
                        )}
                        style={style}
                      >
                        {token.content}
                      </span>
                    );
                  })
                : line.text}
            </span>
          </span>
        ))}
      </pre>
    </div>
  );
}
