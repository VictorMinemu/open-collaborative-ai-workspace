// A single-use DOM reader. No input in argv, no ambient environment, no navigation, no document scripts.
// A network attempt invalidates the entire answer, even when the extractor swallows the exception.
import { Socket } from "node:net";

let attemptedNetwork = false;
function blocked() {
  attemptedNetwork = true;
  throw new Error("Network access disabled");
}
globalThis.fetch = blocked;
globalThis.WebSocket = blocked;
globalThis.XMLHttpRequest = blocked;
Socket.prototype.connect = blocked;
for (const method of ["log", "info", "warn", "error", "debug", "trace", "time", "timeEnd", "dir", "table"])
  console[method] = () => {};

const [, , domPath, defuddlePath, readabilityPath, turndownPath] = process.argv;
const voidTags = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));

function tooDeep(html) {
  let depth = 0;
  let count = 0;
  for (const [tag, closing, name] of html.matchAll(/<(\/?)([a-zA-Z][\w:-]*)\b[^<>]*>/gu)) {
    if (++count > 150_000) return true;
    if (closing) depth = Math.max(0, depth - 1);
    else if (!tag.endsWith("/>") && !voidTags.has(name.toLowerCase()) && ++depth > 512) return true;
  }
  return false;
}

function hidden(element) {
  if (element.hasAttribute("hidden") || element.getAttribute("aria-hidden")?.trim().toLowerCase() === "true")
    return true;
  const style = element.getAttribute("style");
  if (!style) return false;
  const declarations = style
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/\s+|!important/giu, "")
    .toLowerCase()
    .split(";");
  return declarations.some((s) =>
    /^(?:display:none|visibility:(?:hidden|collapse)|content-visibility:hidden|(?:font-size|opacity):(?:0+(?:\.0*)?|\.0+)(?:[a-z]+|%)?)$/u.test(
      s,
    ),
  );
}

// Apply the same pre-pass to both extractors and to the fallback document.
function sanitizeHtml(doc) {
  for (const node of doc.querySelectorAll(
    "script,style,noscript,template,iframe,object,embed,svg,canvas,link,base,img,picture,source",
  ))
    node.remove();
  for (const node of doc.querySelectorAll("[hidden],[aria-hidden],[style]")) if (hidden(node)) node.remove();
  const walker = doc.createTreeWalker(doc, 128);
  const comments = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) comments.push(node);
  for (const node of comments) node.remove();
  for (const a of doc.querySelectorAll("a[href]")) {
    const url = URL.parse(a.getAttribute("href"), "https://local.invalid");
    if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password)
      a.removeAttribute("href");
  }
  return doc;
}

// DOM parsers can recover malformed XML as HTML. Check the narrow Atom grammar and bounds before building a DOM.
function validFeed(xml) {
  if (/<!DOCTYPE|<!ENTITY|&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[a-f\d]+;)/iu.test(xml)) return false;
  const stack = [];
  let root = false;
  let end = 0;
  for (const match of xml.matchAll(
    /\x3c!--[\s\S]*?-->|<\?xml\s[^<>]*\?>|<(\/?)([\w:.-]+)(?:\s[^<>]*)?\/?>/gu,
  )) {
    const [tag, closing, name] = match;
    const before = xml.slice(end, match.index);
    if (before.includes("<") || (!stack.length && before.trim())) return false;
    end = match.index + tag.length;
    if (!name) continue;
    if (closing) {
      if (stack.pop() !== name || tag !== `</${name}>`) return false;
    } else {
      if (!stack.length) {
        if (root || name !== "feed") return false;
        root = true;
      }
      if (stack.length >= 64) return false;
      if (!tag.endsWith("/>")) stack.push(name);
    }
  }
  return root && !stack.length && !xml.slice(end).trim();
}

function atom(xml, DOMParser) {
  if (!validFeed(xml)) return null;
  const feed = new DOMParser().parseFromString(xml, "text/xml");
  return [...feed.querySelectorAll("entry")].slice(0, 100).map((entry) => {
    const read = (name) => entry.querySelector(name)?.textContent.trim().replace(/\s+/gu, " ") ?? "";
    const id = read("id");
    return {
      id,
      title: read("title").slice(0, 1000),
      summary: read("summary").slice(0, 2000),
      published: read("published"),
      link:
        entry.querySelector('link[rel="alternate"]')?.getAttribute("href") ??
        entry.querySelector("link")?.getAttribute("href") ??
        id,
    };
  });
}

function ddg(doc) {
  return [...doc.querySelectorAll(".result")].slice(0, 40).flatMap((item) => {
    if (item.matches(".result--ad, .result--ad-domain") || item.querySelector(".badge--ad")) return [];
    const link = item.querySelector("a.result__a");
    if (!link) return [];
    return [
      {
        title: link.textContent.trim().slice(0, 500),
        url: (link.getAttribute("href") ?? "").slice(0, 4096),
        snippet: item.querySelector(".result__snippet")?.textContent.trim().slice(0, 1000) ?? "",
      },
    ];
  });
}

async function read({ mode, url, maxBytes }, input) {
  if (mode !== "atom" && tooDeep(input)) return "too_complex";
  const { DOMParser, parseHTML } = await import(domPath);
  if (mode === "atom") return atom(input, DOMParser);
  const html = /<html\b/iu.test(input) ? input : `<html><body>${input}</body></html>`;
  const { document, window } = parseHTML(html);
  const dynamic =
    Boolean(document.querySelector("script[src], #__next, #root, #app, [data-reactroot], [ng-app]")) ||
    /enable javascript|javascript (?:is )?required/iu.test(
      document.querySelector("noscript")?.textContent ?? "",
    );
  const cleaned = sanitizeHtml(document);
  if (mode === "sanitize") return cleaned.toString().slice(0, maxBytes);
  if (mode === "ddg") return ddg(cleaned);
  if (mode !== "extract") return null;

  globalThis.window = window;
  const { default: Defuddle } = await import(defuddlePath);
  const { default: TurndownService } = await import(turndownPath);
  const md = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
  const originalTitle = cleaned.title ?? "";
  let extractor = "defuddle";
  let title = originalTitle;
  let text = "";
  try {
    const result = new Defuddle(cleaned, { url, useAsync: false, removeImages: true }).parse();
    text = md.turndown(result.content ?? "");
    title = result.title || title;
  } catch {
    // The fallback below gets a fresh, sanitized DOM.
  }
  if (text.trim().length < 500) {
    const {
      default: { Readability },
    } = await import(readabilityPath);
    const fresh = sanitizeHtml(parseHTML(html).document);
    const result = new Readability(fresh, { maxElemsToParse: 75_000 }).parse();
    if (result?.content) {
      text = md.turndown(result.content);
      title = result.title || title;
      extractor = "readability";
    }
  }
  // Limit both raw bytes and JSON overhead. The parent performs the final UTF-8 cut and removes control characters.
  return {
    title: title.slice(0, 1024),
    text: text.slice(0, maxBytes),
    extractor,
    looksDynamic: dynamic && text.trim().length < 500,
  };
}

try {
  const chunks = [];
  for await (const data of process.stdin) chunks.push(data);
  const payload = Buffer.concat(chunks);
  const edge = payload.indexOf(10);
  const result = await read(
    JSON.parse(payload.toString("utf8", 0, edge)),
    payload.toString("utf8", edge + 1),
  );
  process.stdout.write(JSON.stringify(attemptedNetwork ? null : result));
} catch {
  process.stdout.write("null");
}
