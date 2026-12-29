// Resolve the tool that installed this workspace's Vite executable. Never let a
// global installation, npx or package manager auto-resolution replace it.
import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { copyPdfjs, PDFJS_EXPECTED_VERSION } from "../web/scripts/copy-pdfjs.mjs";
import { textScale } from "../web/scripts/postcss-text-scale.mjs";

const desktop = dirname(fileURLToPath(import.meta.url));
const web = resolve(desktop, "../web");
const fromWeb = createRequire(join(web, "package.json"));
const fromDesktop = createRequire(import.meta.url);
const fromVitest = createRequire(fromDesktop.resolve("vitest/package.json"));

const pdfRoot = "pdfjs/6.5.438";
const emojiRoot = "emojibase/17.0.0/en";
const assetName =
  /^(?:index\.html|assets\/[A-Za-z0-9_-]+\.(?:js|css|woff2)|assets\/workspace-icon\.png|emojibase\/17\.0\.0\/en\/(?:data|messages)\.json|pdfjs\/6\.5\.438\/(?:pdf\.worker\.min\.mjs|cmaps\/(?:[A-Za-z0-9_-]+\.bcmap|LICENSE)|standard_fonts\/(?:[A-Za-z0-9_-]+\.(?:ttf|pfb)|LICENSE_[A-Z]+)|iccs\/(?:CGATS001Compat-v2-micro\.icc|LICENSE)|wasm\/(?:(?:jbig2|openjpeg|qcms_bg)\.wasm|(?:jbig2|openjpeg)_nowasm_fallback\.js|LICENSE_[A-Z0-9_]+)))$/;

export async function stageWorkspaceResources(out) {
  if (PDFJS_EXPECTED_VERSION !== "6.5.438") throw new Error("Review the desktop PDF assets");
  const packageDir = dirname(fromWeb.resolve("pdfjs-dist/package.json"));
  await copyPdfjs({ packageDir, outDir: join(out, pdfRoot) });
  const target = join(out, emojiRoot);
  mkdirSync(target, { recursive: true });
  for (const name of ["data.json", "messages.json"]) {
    const input = join(web, "public", emojiRoot, name);
    if (!lstatSync(input).isFile()) throw new Error("Invalid emoji resource");
    copyFileSync(input, join(target, name), constants.COPYFILE_EXCL);
  }
  copyFileSync(
    join(desktop, "resources", "icon.png"),
    join(out, "assets/workspace-icon.png"),
    constants.COPYFILE_EXCL,
  );
}

// Read the final output, including lazy imports, instead of inferring the
// shipped graph from the entry HTML. Only exact installed paths are valid.
function checkReferences(root, names) {
  for (const name of names) {
    if (!name.startsWith("assets/") && name !== "index.html") continue;
    const refs =
      name === "index.html"
        ? /\b(?:src|href)=["']([^"']+)["']/gi
        : name.endsWith(".css")
          ? /(?:url\(\s*|@import\s*)["']?([^"')\s]+)["']?/g
          : name.endsWith(".js")
            ? /(?:\bimport\(\s*|\bfrom\s*)["']((?:\.\/|\/|https?:|data:|blob:)[^"']+)["']/g
            : null;
    if (!refs) continue;
    const source = readFileSync(join(root, name), "utf8");
    for (const [, reference] of source.matchAll(refs)) {
      if (
        name.endsWith(".css") &&
        (reference.startsWith("#") ||
          /^%23[\w-]+$/.test(reference) ||
          reference.startsWith("data:image/") ||
          reference.startsWith("data:font/"))
      )
        continue;
      const destination = new URL(reference, `https://workspace.invalid/${name}`);
      if (
        destination.origin !== "https://workspace.invalid" ||
        /^(?:\/\/|[a-z]+:)/i.test(reference) ||
        destination.search ||
        destination.hash ||
        !names.has(destination.pathname.slice(1))
      )
        throw new Error(`Unbound resource in ${name}`);
    }
  }
}

export function inventory(out) {
  const files = [];
  let bytes = 0;
  let appCount = 0,
    dataCount = 0;
  const folders = new Set([
    "assets",
    "emojibase",
    "emojibase/17.0.0",
    emojiRoot,
    "pdfjs",
    pdfRoot,
    ...["cmaps", "wasm", "standard_fonts", "iccs"].map((dir) => `${pdfRoot}/${dir}`),
  ]);
  for (const path of readdirSync(out, { recursive: true }).sort()) {
    const name = path.replaceAll("\\", "/");
    const file = join(out, path);
    const stat = lstatSync(file);
    if (folders.has(name) && stat.isDirectory()) continue;
    bytes += stat.size;
    if (name === "index.html" || name.startsWith("assets/")) appCount++;
    else dataCount++;
    if (
      !assetName.test(name) ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > 8 * 1024 * 1024 ||
      appCount > 256 ||
      dataCount > 256 ||
      bytes > 32 * 1024 * 1024
    )
      throw new Error(`Unexpected desktop application asset: ${name}`);
    files.push({
      name,
      size: stat.size,
      sha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
    });
  }
  const names = new Set(files.map((f) => f.name));
  if (
    ![
      "index.html",
      "assets/workspace-icon.png",
      `${emojiRoot}/data.json`,
      `${emojiRoot}/messages.json`,
      `${pdfRoot}/pdf.worker.min.mjs`,
      `${pdfRoot}/standard_fonts/LiberationSans-Regular.ttf`,
      `${pdfRoot}/cmaps/Adobe-Japan1-0.bcmap`,
      `${pdfRoot}/wasm/jbig2.wasm`,
    ].every((name) => names.has(name)) ||
    !files.some((f) => f.name.startsWith("assets/") && f.name.endsWith(".js")) ||
    !files.some((f) => f.name.endsWith(".css"))
  )
    throw new Error("Incomplete desktop workspace");
  checkReferences(out, names);
  writeFileSync(join(out, "assets.json"), JSON.stringify({ version: 1, files }), { flag: "wx" });
  return files;
}

// Client layouts below are also used by the browser build. Server wrappers,
// metadata and newly added, unbound pages must never leak into this graph.
const clientEntries = new Set([
  "providers",
  "(auth)/layout",
  "(auth)/login/page",
  "(auth)/setup/page",
  "(auth)/invite/[id]/page",
  "(auth)/reset-password/page",
  "(app)/approvals/layout",
  "(app)/layout",
  "(app)/work-zone/layout",
  "(app)/bots/automations/page",
  "(app)/bots/page",
  "(app)/hr/layout",
  "(app)/hr/me/layout",
  "(app)/hr/me/page",
  "(app)/hr/me/profile/page",
  "(app)/hr/me/time-off/page",
  "(app)/hr/page",
  "(app)/hr/payouts/page",
  "(app)/hr/people/import/page",
  "(app)/hr/people/page",
  "(app)/hr/settings/page",
  "(app)/memory/proposals/[id]/page",
  "(app)/memory/proposals/layout",
  "(app)/messaging/page",
  "(app)/search/page",
  "(app)/settings/account-pool/page",
  "(app)/settings/ai-chat/page",
  "(app)/settings/appearance/page",
  "(app)/settings/approval-policies/page",
  "(app)/settings/bot-policy/page",
  "(app)/settings/bots-runtime/page",
  "(app)/settings/company-appearance/page",
  "(app)/settings/connections/page",
  "(app)/settings/devices/page",
  "(app)/settings/dictation-language/page",
  "(app)/settings/dictation/page",
  "(app)/settings/digest/page",
  "(app)/settings/keychain/page",
  "(app)/settings/layout",
  "(app)/settings/marketplace/page",
  "(app)/settings/mcp-servers/page",
  "(app)/settings/messaging/page",
  "(app)/settings/models/page",
  "(app)/settings/modules/page",
  "(app)/settings/notifications/page",
  "(app)/settings/organization/page",
  "(app)/settings/page",
  "(app)/settings/people/page",
  "(app)/settings/profile/page",
  "(app)/settings/sandbox/page",
  "(app)/settings/search/page",
  "(app)/settings/security/page",
  "(app)/settings/web-search/page",
  "(app)/settings/work-zone-policy/page",
  "(app)/settings/work-zone/page",
  "(app)/skills/import/page",
  "(app)/skills/new/page",
  "(app)/skills/page",
  "(app)/teams/page",
]);
export function assertWorkspaceImport(specifier) {
  const id = specifier.replaceAll("\\", "/").split("?")[0];
  if (/^(?:node:|server-only$|next(?:\/|$))/.test(id))
    throw new Error("A server module reached the installed workspace");
  const page = id.match(/(?:@|\/apps\/web)\/app\/(.+)$/)?.[1]?.replace(/\.[cm]?[jt]sx?$/, "");
  if (page && !page.endsWith(".css") && !clientEntries.has(page))
    throw new Error("An unbound application route reached the installed workspace");
}
// An eager import cycle can fail during evaluation before React mounts the
// login form. Inspect the actual emitted graph, including deferred entry
// points. A lazy edge must exist but does not execute with its parent.
export function assertWorkspaceGraph(output) {
  const chunks = new Map(
    output.filter((file) => file.type === "chunk").map((chunk) => [chunk.fileName, chunk]),
  );
  const seen = new Set();
  const active = new Set();
  function visit(name) {
    if (active.has(name)) throw new Error("Static workspace import cycle");
    if (seen.has(name)) return;
    const chunk = chunks.get(name);
    if (!chunk || chunk.dynamicImports.some((path) => !chunks.has(path)))
      throw new Error("Missing workspace import");
    active.add(name);
    for (const dependency of chunk.imports) visit(dependency);
    active.delete(name);
    seen.add(name);
  }
  for (const name of chunks.keys()) visit(name);
}
export async function buildWorkspace(outDir) {
  if (
    fromVitest("vite/package.json").version !== "8.3.1" ||
    fromWeb("react/package.json").version !== "19.3.0" ||
    fromWeb("react-dom/package.json").version !== "19.3.0"
  ) {
    throw new Error("Review desktop renderer versions before building");
  }
  const { build } = await import(pathToFileURL(fromVitest.resolve("vite")).href);
  const result = await build({
    configFile: false,
    envDir: false,
    root: join(desktop, "src", "renderer", "workspace"),
    publicDir: false,
    base: "/",
    logLevel: "warn",
    resolve: {
      alias: [
        { find: /^next\/(navigation|dynamic)$/, replacement: join(web, "desktop/navigation.tsx") },
        { find: /^next\/link$/, replacement: join(web, "desktop/router.tsx") },
        { find: "@", replacement: web },
      ],
    },
    oxc: { jsx: { runtime: "automatic" } },
    css: { postcss: { plugins: [fromWeb("@tailwindcss/postcss")({ base: web }), textScale()] } },
    plugins: [
      {
        name: "workspace-client-boundary",
        transformIndexHtml(html) {
          return html.replace("</head>", '<link rel="icon" href="/assets/workspace-icon.png"></head>');
        },
        enforce: "pre",
        resolveId(id) {
          assertWorkspaceImport(id);
        },
        load(id) {
          if (id.startsWith(web)) assertWorkspaceImport(id);
        },
      },
    ],
    build: {
      outDir,
      emptyOutDir: false,
      target: "chrome140",
      modulePreload: false,
      // Inline only the viewer stylesheet's own cursor. Do not add a general
      // image-serving rule to the installed protocol.
      assetsInlineLimit: (path) =>
        path.replaceAll("\\", "/").endsWith("/pdfjs-dist/web/images/cursor-editorTextHighlight.svg")
          ? true
          : undefined,
      rolldownOptions: {
        output: {
          // Keep each group's dependencies together to preserve evaluation order.
          // The shared Markdown renderer loads grammars and themes lazily.
          // Alphabetical groups keep those imports within the 256-entry limit.
          codeSplitting: {
            groups: [
              { test: /\/@floating-ui\//, name: "floating-ui" },
              { test: /\/lucide-react\//, name: "icons" },
              { test: /\/@base-ui\//, name: "controls" },
              { test: /\/@tanstack\//, name: "queries" },
              {
                test: /\/apps\/web\/lib\/[^/]+-queries\.tsx?$/,
                name: "workspace-queries",
              },
              {
                debugName: "editor themes",
                test: /\/@shikijs\/themes\/dist\//,
                name: (id) =>
                  "theme-" +
                  (id
                    .split("/")
                    .pop()
                    ?.charAt(0)
                    .replace(/[^a-z0-9]/gi, "_") || "_"),
              },
              {
                debugName: "language grammars",
                test: /\/@shikijs\/langs\/dist\//,
                name: (id) =>
                  "grammar-" +
                  (id
                    .split("/")
                    .pop()
                    ?.charAt(0)
                    .replace(/[^a-z0-9]/gi, "_") || "_"),
              },
            ],
          },
        },
        onwarn(warning, forward) {
          // This is a browser-only graph. React server boundaries have no
          // effect here. Preserve every other directive and build diagnostic.
          if (warning.code === "MODULE_LEVEL_DIRECTIVE" && warning.message.includes('"use client"')) return;
          forward(warning);
        },
      },
      sourcemap: false,
    },
  });
  assertWorkspaceGraph(result.output);
  await stageWorkspaceResources(outDir);
  return inventory(outDir);
}
