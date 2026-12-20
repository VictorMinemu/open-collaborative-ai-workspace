import { readFileSync } from "node:fs";
import { MINI_APP_ACTION_PATH, MINI_APP_VIEWER_PATH, MiniAppOrigin } from "@ocw/contracts";
import { hashSource } from "./viewer-assets";

const script = readFileSync(new URL("./public-shell.mjs", import.meta.url), "utf8");
const style = readFileSync(new URL("./public-style.css", import.meta.url), "utf8");

/** The host, fixed exchange path, and first-party assets are the only inputs to the page.
 * Even the approved title is fetched after removing the fragment, never interpolated here. */
export function publicMiniAppShell(origin: string) {
  const viewer = MiniAppOrigin.parse(origin);
  if (viewer !== origin) throw new Error("Expected a canonical viewer origin");
  const body = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Shared mini app</title>
<style>${style}</style></head>
<body data-exchange="${MINI_APP_ACTION_PATH}" data-viewer="${viewer}${MINI_APP_VIEWER_PATH}">
<main><p role="status">Checking the link…</p></main>
<script type="module">${script}</script></body></html>`;
  const policy = [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "worker-src 'none'",
    "frame-ancestors 'none'",
    "frame-src " + viewer,
    "connect-src 'self'",
    "script-src " + hashSource(script),
    "style-src " + hashSource(style),
  ].join("; ");
  return { body, policy };
}
