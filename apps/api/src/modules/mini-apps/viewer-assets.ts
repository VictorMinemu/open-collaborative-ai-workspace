import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { INSTALLED_WORKSPACE_ORIGIN, MiniAppOrigin } from "@ocw/contracts";

const script = readFileSync(new URL("./viewer-runtime.mjs", import.meta.url), "utf8");
const style = readFileSync(new URL("./viewer-style.css", import.meta.url), "utf8");
export function hashSource(text: string) {
  return `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
}
function parentOrigin(value: string) {
  const origin = MiniAppOrigin.parse(value);
  if (origin !== value) throw new Error("Expected a canonical viewer parent");
  return origin;
}

/** The only variable bytes are validated deployment origins. A fragment picks a parent by name. */
export function viewerDocument(
  member: string,
  external: string | null,
  installed: string = INSTALLED_WORKSPACE_ORIGIN,
) {
  if (installed !== INSTALLED_WORKSPACE_ORIGIN) throw new Error("Expected the installed workspace");
  const web = parentOrigin(member);
  const forms = external ? parentOrigin(external) : "";
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Mini app viewer</title><style>${style}</style></head><body data-member="${web}" data-public="${forms}" data-desktop="${installed}"><p id="status" role="status">Opening viewer…</p><main></main><script type="module">${script}</script></body></html>`;
  const policy = [
    "default-src 'none'",
    "sandbox allow-scripts",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "connect-src 'none'",
    "worker-src 'none'",
    "frame-src 'none'",
    "media-src 'none'",
    "img-src 'none'",
    `script-src ${hashSource(script)}`,
    `style-src ${hashSource(style)}`,
    `frame-ancestors ${[web, forms, installed].filter(Boolean).join(" ")}`,
  ].join("; ");
  return { body, policy };
}
