// One request, one typed tree. linkedom/worker is the only dependency permitted by the parent.
import { Socket } from "node:net";

function invalid() {
  throw new Error("Unsupported markup");
}
globalThis.fetch = invalid;
globalThis.WebSocket = invalid;
Socket.prototype.connect = invalid;
const [parser, settings] = process.argv.slice(2);
const { tags, sourceBytes, nodes, depth, attributes } = JSON.parse(settings);
const allowed = new Set(tags);
const bindings = new Map([
  ["data-source", "alias"],
  ["data-op", "op"],
  ["data-field", "field"],
  ["type", "type"],
]);

// Reject malformed tags before DOM error recovery can change their meaning. Rebuild and compare the
// parsed structure independently below. No attribute or text is interpreted as HTML a second time.
function preflight(source) {
  for (const char of source) {
    const code = char.charCodeAt(0);
    if (code === 127 || (code < 32 && code !== 9 && code !== 10 && code !== 13)) invalid();
  }
  if (
    /[\u202a-\u202e\u2066-\u2069\ufeff]|&(?:#|[a-z][a-z0-9]*;)|(?:https?:\/\/|javascript:|data:|file:)/iu.test(
      source,
    )
  )
    invalid();
  const stack = [];
  const expected = [];
  const tokens = /<[^<>]*>|[^<]+/y;
  let position = 0;
  while (position < source.length) {
    const raw = tokens.exec(source)?.[0];
    if (!raw) invalid();
    position += raw.length;
    if (!raw.trim()) continue;
    if (raw.startsWith("</")) {
      if (!stack.length || raw !== "</" + expected[stack.pop()].tag + ">") invalid();
      continue;
    }
    if (expected.length >= nodes || stack.length >= depth) invalid();
    const parent = stack.at(-1) ?? null;
    if (!raw.startsWith("<")) {
      expected.push({ tag: "#text", parent, text: raw });
      continue;
    }
    const match = /^<([a-z][a-z0-9]*)([\s\S]*)>$/.exec(raw);
    if (!match || !allowed.has(match[1])) invalid();
    const [, tag, attrs] = match;
    if (tag === "p" && stack.some((i) => expected[i].tag === "p")) invalid();
    const node = { tag, parent };
    const attr = /\s+([a-z-]+)="([a-z][a-z0-9_]{0,39})"/y;
    let offset = 0;
    let count = 0;
    while (offset < attrs.length) {
      if (!attrs.slice(offset).trim()) break;
      const part = attr.exec(attrs);
      if (!part || ++count > attributes) invalid();
      const key = bindings.get(part[1]);
      if (!key || Object.hasOwn(node, key)) invalid();
      node[key] = part[2];
      offset += part[0].length;
    }
    if (tag !== "input") stack.push(expected.length);
    expected.push(node);
  }
  if (stack.length || !expected.length) invalid();
  return expected;
}

async function compile() {
  const parts = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > sourceBytes) invalid();
    parts.push(chunk);
  }
  const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts));
  const expected = preflight(source);
  const { parseHTML } = await import(parser);
  const { document } = parseHTML("<html><head></head><body>" + source + "</body></html>");
  const result = [];
  function visit(node, parent) {
    if (node.nodeType === 3 && !node.textContent.trim()) return;
    const original = expected[result.length];
    if (!original || parent !== original.parent) invalid();
    const index = result.length;
    if (node.nodeType === 3) {
      if (original.tag !== "#text" || original.text !== node.textContent) invalid();
      result.push({ tag: "#text", parent, text: node.textContent });
      return;
    }
    if (
      node.nodeType !== 1 ||
      original.tag !== node.localName ||
      node.attributes.length !== Object.keys(original).length - 2
    )
      invalid();
    const fresh = { tag: node.localName, parent };
    for (const attr of node.attributes) {
      const key = bindings.get(attr.name);
      if (!key || original[key] !== attr.value) invalid();
      fresh[key] = attr.value;
    }
    result.push(fresh);
    for (const child of node.childNodes) visit(child, index);
  }
  for (const node of document.body.childNodes) visit(node, null);
  if (result.length !== expected.length) invalid();
  return result;
}
try {
  process.stdout.write(JSON.stringify(await compile()));
} catch {
  process.stdout.write("null");
}
