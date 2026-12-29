import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseAst } from "vitest/node";
import { PRODUCT_NAME } from "./product";

/**
 * ADR-0165: the product is called Tandem in everything a person reads. This reads the literals and page text of the
 * apps and packages (never comments) and fails on the former name.
 *
 * Not a finding, by shape: `OCW_*`, `X-OCW-*`, `OCW-Uploads/`, `OCW-v1.2.3-…`, `OCW.app`, `OCW.exe`, `MacOS/OCW`. Those are
 * identifiers that installed apps, sessions and updates look for.
 */
const FORMER = /(?<![\w/.-])OCW(?!\w|-[A-Zv<*]|\.(?:app|exe)\b)|Open Collaborative AI Workspace/u;

/** Text that keeps the former name on purpose: the file, the whole text (or its line), why and how often (once). */
const KEPT: readonly { file: string; text: string; why: string; times?: number }[] = [
  {
    file: "apps/desktop/src/main/index.ts",
    text: "OCW",
    why: "app.setName and the executable: identities",
    times: 2,
  },
  { file: "apps/desktop/src/main/mac-update.ts", text: "OCW", why: "the executable inside the bundle" },
  { file: "apps/desktop/src/main/index.ts", text: "OCW Projects", why: "a folder that exists on disk" },
  {
    file: "apps/local-runtime/src/projects-root.ts",
    text: "OCW Projects",
    why: "a folder that exists on disk",
  },
  {
    file: "apps/local-runtime/src/service/systemd.ts",
    text: "Description=OCW Local Runtime (Work Zone device)",
    why: "installed service units stay byte for byte",
  },
  ...["accounts/codex-login.ts", "codex/catalog.ts", "codex/codex-runtime.ts", "codex/title.ts"].map(
    (path) => ({
      file: `apps/local-runtime/src/${path}`,
      text: "Open Collaborative AI Workspace",
      why: "the client identity Codex gets in the handshake, as in the recorded fixtures; no person reads it",
    }),
  ),
  {
    file: "apps/api/src/modules/device/install-script.sh",
    text: "# ocw-runtime: written by the OCW install script.",
    why: "a comment inside the file it writes",
  },
  {
    file: "README.md",
    text: "Tandem was called Open Collaborative AI Workspace (OCW).",
    why: "says what the former name was",
  },
  {
    file: "apps/desktop/electron-builder.yml",
    text: "productName: OCW",
    why: "decides profile and keychain",
  },
  {
    file: "apps/web/components/agent/today/procedures.ts",
    text: "OCW · ",
    why: "finds procedures saved before the change of name",
  },
  {
    file: "apps/openclaw-channel/src/mention-mapper.ts",
    text: "Its former name was OCW: people who say OCW mean Tandem. ",
    why: "agents understand the former name",
  },
  {
    file: "apps/api/src/modules/skills/system/about-ocw/SKILL.md",
    text: "description: What Tandem (formerly OCW) is",
    why: "agents understand the former name",
  },
  {
    file: "apps/api/src/modules/skills/system/about-ocw/SKILL.md",
    text: "Tandem was called OCW (Open Collaborative AI Workspace). When someone says OCW they mean Tandem",
    why: "agents understand the former name",
  },
];

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CODE: Readonly<Record<string, "ts" | "tsx" | "js">> = {
  ".ts": "ts",
  ".mts": "ts",
  ".tsx": "tsx",
  ".mjs": "js",
  ".cjs": "js",
  ".js": "js",
};
const TEXT = new Set([".md", ".html", ".svg", ".sh", ".yml", ".webmanifest"]);
/** What a person follows to install and run it, outside the apps. */
const GUIDES = [
  "README.md",
  "docs/INSTALL.md",
  "docs/SERVER.md",
  "docs/DEMO.md",
  "docs/MESSAGING.md",
  "scripts/install.sh",
  ".github/workflows/release.yml",
  ".github/workflows/release-unsigned.yml",
];
/** Built output, tests and their stand-ins, developer scripts, native helpers and the database's history. */
const SKIPPED_DIRS =
  /^(?:node_modules|dist|build|release|coverage|e2e|test|tests|testing|scripts|native|drizzle|sql|__\w+__|\..+)$/u;
const SKIPPED_FILES = /\.test\.|\.test-fixture\.|\.e2e\.|^testing\b|^README\.md$|\.d\.[cm]?ts$/u;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return SKIPPED_DIRS.test(entry.name) ? [] : files(join(dir, entry.name));
    const ext = extname(entry.name);
    return entry.isFile() && !SKIPPED_FILES.test(entry.name) && (ext in CODE || TEXT.has(ext))
      ? [join(dir, entry.name)]
      : [];
  });
}

/** Every string, template piece and JSX text of a source file. */
function literals(source: string, lang: "ts" | "tsx" | "js"): string[] {
  const found: string[] = [];
  const visit = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    const { type, value } = node as { type?: unknown; value?: unknown };
    if ((type === "Literal" || type === "JSXText") && typeof value === "string") found.push(value);
    else if (type === "TemplateElement") found.push((value as { cooked: string | null }).cooked ?? "");
    else for (const child of Object.values(node)) visit(child);
  };
  visit(parseAst(source, { lang }));
  return found;
}

function formerNames(file: string, source: string): string[] {
  const lang = CODE[extname(file)];
  const commented = /\.(?:sh|yml)$/u.test(file);
  const texts = lang
    ? literals(source, lang)
    : source.split("\n").filter((line) => !(commented && /^\s*#/u.test(line)));
  const left = new Map(KEPT.filter((kept) => kept.file === file).map((kept) => [kept, kept.times ?? 1]));
  return texts.filter((text) => {
    if (!FORMER.test(text)) return false;
    const kept = [...left].find(([k, n]) => n > 0 && (lang ? text === k.text : text.includes(k.text)));
    if (kept) left.set(kept[0], kept[1] - 1);
    return !kept;
  });
}

describe("the product's name", () => {
  it("is Tandem", () => {
    expect(PRODUCT_NAME).toBe("Tandem");
  });

  it("finds the former name in text and leaves identifiers and comments alone", () => {
    const source = [
      "// OCW in a comment",
      'const a = "Open OCW to continue";',
      "const b = `Sign in · OCW`;",
      "const c = <p title='x'>OCW's menu</p>;",
      'const d = ["OCW_HOME", "X-OCW-Grant", "OCW-v1.2.3-macos-arm64.zip", "OCW-Uploads/", "OCW.app", "MacOS/OCW"];',
      'const e = "an OCW-managed folder";',
    ].join("\n");
    expect(formerNames("apps/web/x.tsx", source)).toEqual([
      "Open OCW to continue",
      "Sign in · OCW",
      "OCW's menu",
      "an OCW-managed folder",
    ]);
    // An exception covers its own text once, not the next one like it.
    expect(formerNames("apps/desktop/src/main/index.ts", '["OCW", "OCW", "OCW"]')).toEqual(["OCW"]);
    expect(formerNames("apps/web/x.md", "# About OCW\nUse `ocw_settings`.")).toEqual(["# About OCW"]);
    expect(formerNames("apps/api/x.sh", '# OCW installer\nsay "OCW is ready"')).toEqual([
      'say "OCW is ready"',
    ]);
  });

  it("is the only name in what a person reads", () => {
    const found = [
      ...["apps", "packages"].flatMap((dir) => files(join(ROOT, dir))),
      ...GUIDES.map((file) => join(ROOT, file)),
    ].flatMap((path) => {
      const file = relative(ROOT, path).replaceAll("\\", "/");
      const source = readFileSync(path, "utf8");
      return FORMER.test(source) ? formerNames(file, source).map((text) => `${file}: ${text.trim()}`) : [];
    });
    expect(found, `Write ${PRODUCT_NAME} (ADR-0165), or add the text to KEPT with its reason`).toEqual([]);
  });

  it("keeps no exception that is no longer needed", () => {
    for (const { file, text } of KEPT) expect(readFileSync(join(ROOT, file), "utf8"), file).toContain(text);
  });
});
