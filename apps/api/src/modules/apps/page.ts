import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { type AppCollections, redactSecrets } from "@ocw/contracts";

/**
 * ADR-0173: from an author's HTML to the document a frame runs. Security never rests on reading the HTML here. The
 * document carries the lock first, then the markup as text the lock filters in the browser, then the author's code as
 * one hashed script. A page this file misreads is a broken page, not an open one.
 */

const asset = (name: string) => readFileSync(new URL(`./frame/${name}`, import.meta.url), "utf8");
const LOCK = asset("lock.js");
const SDK = asset("sdk.js");
const BASE = asset("base.css");

type Parts = { markup: string; style: string; code: string; hasCode: boolean; problems: string[] };

const MOST = 12;
const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;
/** Everything but line breaks removed, so what follows keeps its line number. */
const blank = (text: string) => text.replace(/[^\n]/g, "");

/** Take scripts, styles and page scaffolding out of the author's HTML. Code keeps the line numbers of the source. */
export function splitPage(html: string): Parts {
  const problems: string[] = [];
  const problem = (index: number, text: string) => {
    if (problems.length < MOST) problems.push(`Line ${lineAt(html, index)}: ${text}`);
  };
  // `[^<>]*`, never `[^>]*`: a tag that is not closed must not be read to the end again from every tag.
  const blocks =
    /<!--[\s\S]*?(?:-->|$)|<!doctype[^<>]*>|<(script|style|title)\b([^<>]*)>([\s\S]*?)(?:<\/\1\s*>|$)/gi;
  let markup = "";
  let style = "";
  let code = "";
  let hasCode = false;
  let at = 0;
  for (const found of html.matchAll(blocks)) {
    const [whole, tag, attributes = "", body = ""] = found;
    const before = html.slice(at, found.index);
    markup += before;
    code += blank(before);
    at = found.index + whole.length;
    const kind = tag?.toLowerCase();
    if (kind === "style") style += `${body}\n`;
    if (kind !== "script") {
      code += blank(whole);
      continue;
    }
    if (/\bsrc\s*=/i.test(attributes))
      problem(found.index, "a mini app cannot load scripts. Write the code inside the page.");
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attributes)?.[1]?.toLowerCase();
    if (type && !["module", "text/javascript", "application/javascript"].includes(type)) {
      problem(found.index, `only plain JavaScript runs in a mini app, not "${type.slice(0, 40)}".`);
      code += blank(whole);
      continue;
    }
    const open = whole.indexOf(">") + 1;
    code += `${blank(whole.slice(0, open))};${body};${blank(whole.slice(open + body.length))}`;
    hasCode ||= body.trim() !== "";
  }
  markup += html.slice(at);
  // The document already has these. The lock would show them as text.
  markup = markup.replace(/<\/?(?:html|head|body)\b[^<>]*>|<meta\b[^<>]*>/gi, "").trim();
  return { markup, style, code, hasCode, problems };
}

const wrap = (code: string) => `__ocwStarted.then(async()=>{${code}\n});`;

function syntaxProblem(code: string): string | null {
  try {
    // Parsed, never run.
    new Script(wrap(code), { filename: "app" });
    return null;
  } catch (error) {
    const stack = error instanceof Error ? (error.stack ?? "") : "";
    const line = /^app:(\d+)/.exec(stack)?.[1];
    const message = error instanceof Error ? error.message : "The code cannot run";
    const hint = /import statement|Unexpected token '(?:export|<)'/.test(message)
      ? " A mini app is one plain JavaScript page: no imports, exports or JSX."
      : "";
    return `${line ? `Line ${line}: ` : ""}${message}.${hint}`;
  }
}

const TAGS: [RegExp, string][] = [
  [/<link\b/gi, "a mini app cannot load files. Put the CSS in a <style> block."],
  [/<(?:iframe|frame|object|embed|base|portal)\b/gi, "a mini app cannot embed other pages."],
  [
    /<[a-z][^<>]*\son[a-z]+\s*=/gi,
    "handlers written in HTML (onclick=…) do not run. Use addEventListener in the script.",
  ],
  [
    /<(?:img|video|audio|source|image)\b[^<>]*\s(?:src|srcset|href)\s*=\s*["']?(?:https?:)?\/\//gi,
    "a mini app cannot load pictures or media from the internet. Use inline SVG or a data: address.",
  ],
];
const CODE: [RegExp, string][] = [
  [
    /(?<![.\w$])(?:window\.|globalThis\.)?(?:fetch|importScripts)\s*\(|\bnew\s+(?:XMLHttpRequest|WebSocket|EventSource|Worker)\b|\bsendBeacon\s*\(/g,
    "a mini app has no internet. Its data comes from ocw.db.",
  ],
  [
    /\b(?:localStorage|sessionStorage|indexedDB)\b|\bdocument\s*\.\s*cookie\b/g,
    "nothing is stored in the browser. Keep it in a collection with ocw.db.",
  ],
  [/\bdocument\s*\.\s*write(?:ln)?\s*\(/g, "document.write is not available. Create elements instead."],
  [/(?<![.\w$])eval\s*\(|\bnew\s+Function\s*\(/g, "code cannot be built from text."],
];

/** What stops this page from working, one sentence each with its line, for the agent that wrote it. */
export function pageProblems(html: string, collections: AppCollections): string[] {
  if (redactSecrets(html) !== html)
    return ["The page contains something that looks like a password or a key. Remove it."];
  const { markup, style, code, problems, hasCode } = splitPage(html);
  const list = [...problems];
  const scan = (text: string, rules: [RegExp, string][]) => {
    for (const [pattern, message] of rules)
      for (const found of [...text.matchAll(pattern)].slice(0, 3))
        list.push(`Line ${lineAt(text, found.index)}: ${message}`);
  };
  // Tags are looked for outside the code, where a line of HTML in a string is fine.
  scan(withoutBlocks(html), TAGS);
  scan(code, CODE);
  if (/@import\b|url\(\s*["']?(?:https?:)?\/\//i.test(style))
    list.push("The CSS loads something from the internet. Remove @import and url(https…).");
  const syntax = syntaxProblem(code);
  if (syntax) list.push(syntax);
  const known = new Set(collections.map((c) => c.key));
  const uses =
    /\bocw\s*\.\s*db\s*\.\s*(?:list|get|add|update|remove|watch|count|summary)\s*\(\s*["'`]([^"'`]{1,60})["'`]/g;
  const unknown = new Set<string>();
  for (const found of code.matchAll(uses))
    if (!known.has(found[1]!) && !unknown.has(found[1]!) && unknown.size < MOST) {
      unknown.add(found[1]!);
      list.push(
        `Line ${lineAt(code, found.index)}: the collection "${found[1]}" is not declared. Declared: ${[...known].join(", ") || "none"}.`,
      );
    }
  if (!markup && !hasCode) list.push("The page is empty.");
  return [...new Set(list)].slice(0, MOST);
}

function withoutBlocks(html: string) {
  return html.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, blank);
}

const hash = (text: string) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
const escapeText = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** The document and its policy. `ancestors` are the origins that may show it. */
export function framePage(page: { html: string; name: string }, ancestors: readonly string[]) {
  const { markup, style, code } = splitPage(page.html);
  const text = JSON.stringify(markup)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const body = `document.body.innerHTML=globalThis.trustedTypes?${text}:__ocwClean(${text});`;
  const author = wrap(code);
  // A style cannot end its own block early.
  const css = `${BASE}\n${style}`.replace(/<\/(?=style)/gi, "<\\/");
  const head = (line: number) =>
    `<!doctype html><html lang="en" data-line="${line}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeText(page.name)}</title><script>${LOCK}</script><script>${SDK}</script><style>${css}</style></head><body><script>${body}</script><script>`;
  const lines = head(0).split("\n").length - 1;
  const document = `${head(lines)}${author}</script></body></html>`;
  const policy = [
    "sandbox allow-scripts",
    "default-src 'none'",
    `script-src ${[LOCK, SDK, body, author].map(hash).join(" ")}`,
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "media-src data: blob:",
    "connect-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "require-trusted-types-for 'script'",
    "trusted-types default",
    `frame-ancestors ${ancestors.join(" ")}`,
  ].join("; ");
  return { document, policy };
}
