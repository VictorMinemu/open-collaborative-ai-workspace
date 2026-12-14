import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { WEB_LIMITS } from "@ocw/contracts";
import { type ChildResult, runBoundedChild } from "../../../lib/bounded-child";

const worker = new URL("./html-worker.mjs", import.meta.url);
const resolve = createRequire(import.meta.url).resolve;
const entry = (name: string) => realpathSync(resolve(name));
const packageRoot = (name: string) => dirname(dirname(entry(name)));
// The standalone worker contains the DOM parser. No node_modules tree, runtime package resolution or network access.
const libraries = [
  join(packageRoot("linkedom"), "worker.js"),
  entry("defuddle"),
  entry("@mozilla/readability"),
  entry("turndown"),
];
const allowRead = [
  packageRoot("linkedom"),
  packageRoot("defuddle"),
  dirname(entry("@mozilla/readability")),
  packageRoot("turndown"),
];
const args = libraries.map((path) => pathToFileURL(path).href);
let active = 0;

/** Keep bytes and page URLs off argv, logs and IPC. Unknown child replies must be validated by the caller. */
export async function parseDom(
  mode: "extract" | "sanitize" | "atom" | "ddg",
  input: Uint8Array,
  url = "",
): Promise<ChildResult> {
  if (input.byteLength > WEB_LIMITS.bodyMaxBytes) return { kind: "too_large" };
  if (active >= 2) return { kind: "failed" };
  active++;
  try {
    const header = Buffer.from(`${JSON.stringify({ mode, url, maxBytes: WEB_LIMITS.pageTextMaxBytes })}\n`);
    return await runBoundedChild(worker, Buffer.concat([header, input]), {
      args,
      allowRead,
      ms: 8_000,
      heapMb: 256,
      rssMb: 512,
      addressSpaceMb: 4096,
    });
  } finally {
    active--;
  }
}
