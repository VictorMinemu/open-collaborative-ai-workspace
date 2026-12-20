import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  checkedMiniAppView,
  miniAppLimits as limits,
  MiniAppManifest,
  miniAppTags,
  redactSecrets,
} from "@ocw/contracts";
import { runBoundedChild } from "../../lib/bounded-child";
import { type CompiledMiniApp, miniAppVersion } from "./mini-app-version";

const worker = new URL("./compile-worker.mjs", import.meta.url);
const root = dirname(realpathSync(createRequire(import.meta.url).resolve("linkedom/package.json")));
const parser = join(root, "worker.js");
const settings = JSON.stringify({
  tags: miniAppTags,
  sourceBytes: limits.sourceBytes,
  nodes: limits.nodes,
  depth: limits.depth,
  attributes: limits.attributes,
});
let active = 0;

type Result =
  | { ok: true; value: CompiledMiniApp }
  | {
      ok: false;
      code: "unsupported" | "too_large" | "secret" | "busy" | "invalid_manifest" | "invalid_encoding";
    };

/** Author bytes pass through stdin only. No DOM parsing or authored program runs in this process. */
export async function compileMiniApp(input: Uint8Array, rawManifest: unknown): Promise<Result> {
  if (input.byteLength > limits.sourceBytes) return { ok: false, code: "too_large" };
  const manifest = MiniAppManifest.safeParse(rawManifest);
  if (!manifest.success) return { ok: false, code: "invalid_manifest" };
  const bytes = Buffer.from(input);
  const source = bytes.toString("utf8");
  if (!bytes.equals(Buffer.from(source)) || source.startsWith("\ufeff"))
    return { ok: false, code: "invalid_encoding" };
  if (redactSecrets(source) !== source) return { ok: false, code: "secret" };
  if (active >= 2) return { ok: false, code: "busy" };
  active++;
  try {
    const reply = await runBoundedChild(worker, bytes, {
      heapMb: limits.childHeapMiB,
      rssMb: 192,
      addressSpaceMb: 4096,
      ms: limits.childMs,
      answerMaxBytes: limits.childOutputBytes,
      args: [pathToFileURL(parser).href, settings],
      allowRead: [parser, join(root, "package.json")],
    });
    const view = reply.kind === "answer" ? checkedMiniAppView(manifest.data, reply.value) : null;
    if (!view) return { ok: false, code: "unsupported" };
    return { ok: true, value: miniAppVersion(bytes, manifest.data, view) };
  } finally {
    active--;
  }
}
