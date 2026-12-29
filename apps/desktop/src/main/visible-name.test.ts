import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRODUCT_NAME } from "@ocw/contracts";
import { afterEach, describe, expect, it } from "vitest";

/**
 * ADR-0165: people read Tandem, and an app installed as OCW (v0.7.x) keeps its session and its updates. The identities
 * below are what the installed app, its updater, the keychain and Windows look for: a change here strands them.
 */
const req = createRequire(import.meta.url);
const { load } = createRequire(createRequire(req.resolve("electron-builder")).resolve("app-builder-lib"))(
  "js-yaml",
) as { load(text: string): unknown };
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const build = load(read("electron-builder.yml")) as {
  appId: string;
  productName: string;
  publish: unknown;
  mac: { artifactName: string; extendInfo: Record<string, unknown> };
  dmg: { title: string };
  nsis: { artifactName: string; shortcutName: string; uninstallDisplayName: string; guid?: string };
  linux: { executableName: string; desktop: { entry: Record<string, string> } };
  appImage: { artifactName: string };
  deb: { artifactName: string };
};
const { writeVisibleName } = req("../../scripts/after-pack.cjs") as { writeVisibleName(dir: string): void };

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("what an installed v0.7.x looks for stays as it was", () => {
  it("keeps the app id and the name that decides the profile, OCW.app, OCW.exe and the macOS helpers", () => {
    expect(build.appId).toBe("dev.ocw.desktop");
    expect(build.productName).toBe("OCW");
    expect((JSON.parse(read("package.json")) as { productName: string }).productName).toBe("OCW");
    expect(build.linux.executableName).toBe("ocw");
    // Windows derives the uninstall key from the app id. A fixed one would install a second copy beside the first.
    expect(build.nsis.guid).toBeUndefined();
  });

  it("keeps the keychain entry: the running app names itself once, as before", () => {
    const names = [...read("src/main/index.ts").matchAll(/\bapp\.(?:setName\(([^)]*)\)|name\s*=)/gu)];
    expect(names.map((m) => m[1])).toEqual(['"OCW"']);
  });

  it("keeps the names and the place of the update files", () => {
    // biome-ignore-start lint/suspicious/noTemplateCurlyInString: electron-builder macros
    expect(build.mac.artifactName).toBe("OCW-v${version}-macos-arm64.${ext}");
    expect(build.nsis.artifactName).toBe("OCW-v${version}-windows-x64-setup.${ext}");
    expect(build.appImage.artifactName).toBe("OCW-v${version}-linux-x86_64.${ext}");
    expect(build.deb.artifactName).toBe("OCW-v${version}-linux-amd64.${ext}");
    // biome-ignore-end lint/suspicious/noTemplateCurlyInString: electron-builder macros
    expect(build.publish).toEqual([
      {
        provider: "github",
        owner: "VictorMinemu",
        repo: "open-collaborative-ai-workspace",
        releaseType: "release",
      },
    ]);
  });
});

describe("what the system shows is the product's name", () => {
  it("macOS: a file per language, never the bundle's own name (Electron finds its helpers by it)", () => {
    expect(build.mac.extendInfo.LSHasLocalizedDisplayName).toBe(true);
    expect(build.mac.extendInfo).not.toHaveProperty("CFBundleName");
    expect(build.mac.extendInfo).not.toHaveProperty("CFBundleDisplayName");
    expect(build.mac.extendInfo.NSMicrophoneUsageDescription).toContain(PRODUCT_NAME);
    expect(build.dmg.title).toBe(PRODUCT_NAME);

    const resources = mkdtempSync(join(tmpdir(), "ocw-visible-name-"));
    made.push(resources);
    for (const dir of ["en.lproj", "es.lproj", "daemon"]) mkdirSync(join(resources, dir));
    writeVisibleName(resources);
    for (const language of ["en.lproj", "es.lproj"])
      expect(readFileSync(join(resources, language, "InfoPlist.strings"), "utf8")).toBe(
        `"CFBundleDisplayName" = "${PRODUCT_NAME}";\n"CFBundleName" = "${PRODUCT_NAME}";\n`,
      );
    expect(() => readFileSync(join(resources, "daemon", "InfoPlist.strings"))).toThrow();
  });

  it("macOS: refuses a package without languages, which would show the old name", () => {
    const resources = mkdtempSync(join(tmpdir(), "ocw-visible-name-"));
    made.push(resources);
    expect(() => writeVisibleName(resources)).toThrow("no languages");
  });

  it("Windows and Linux: the shortcut, the uninstall entry and the desktop entry", () => {
    expect(build.nsis.shortcutName).toBe(PRODUCT_NAME);
    expect(build.nsis.uninstallDisplayName).toBe(`${PRODUCT_NAME} \${version}`);
    expect(build.linux.desktop.entry.Name).toBe(PRODUCT_NAME);
  });

  it("menus never fall back to a role's own label, which would say the bundle's name", () => {
    const main = read("src/main/index.ts");
    for (const role of ["about", "hide", "quit"]) {
      const items = [...main.matchAll(new RegExp(`\\{[^{}]*role: "${role}"[^\\n]*`, "gu"))];
      expect(items.length, role).toBeGreaterThan(0);
      for (const [item] of items) expect(item, role).toContain("PRODUCT_NAME");
    }
  });
});
