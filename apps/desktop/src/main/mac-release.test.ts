import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { releaseLayout } from "./release-proof";

const outputs: string[] = [];
const version = "1.2.3";
const target = { platform: "darwin", arch: "arm64", version };
const team = "TEST000001";
const identity = `Developer ID Application: Offline Fixture (${team})`;
const layout = releaseLayout(version, "darwin");
const hash = (value: Buffer) => createHash("sha256").update(value).digest("hex");

afterEach(() => {
  for (const output of outputs.splice(0)) rmSync(output, { recursive: true, force: true });
});

function fixture(fault = "") {
  const release = realpathSync(mkdtempSync(join(tmpdir(), "ocw-mac-release-")));
  outputs.push(release);
  const app = join(release, "mac-arm64", "OCW.app");
  const resources = join(app, "Contents", "Resources");
  const outDir = join(resources, "daemon");
  mkdirSync(outDir, { recursive: true });
  mkdirSync(join(resources, "runtime"));
  writeFileSync(join(resources, "runtime", "node"), "pinned");
  const feed = {
    provider: "github",
    owner: "VictorMinemu",
    repo: "open-collaborative-ai-workspace",
    releaseType: "release",
    updaterCacheDirName: "@ocwdesktop-updater",
  };
  if (fault !== "update config")
    writeFileSync(join(resources, "app-update.yml"), `${JSON.stringify(feed)}\n`);
  const zip = join(release, layout.primary);
  const dmg = join(release, layout.payloads[1]!);
  const calls: string[] = [];
  const tickets = new Set<string>();
  const authority = {
    team,
    identity,
    run(tool: string, args: readonly string[]) {
      const file = args.at(-1)!;
      const name = basename(file);
      if (tool === "/usr/bin/codesign") {
        if (args.includes("--sign")) {
          expect(args[args.indexOf("--sign") + 1]).toBe(identity);
          expect(args).toContain("--timestamp");
          if (file !== dmg) expect(args).toEqual(expect.arrayContaining(["--options", "runtime"]));
          calls.push(`sign ${name}`);
          appendFileSync(file, ":signed");
        } else if (args.includes("--display")) {
          const publisher = fault === "ad-hoc" && name === "ocw-folders" ? "-" : identity;
          return `Authority=${publisher}\nTeamIdentifier=${team}\nCodeDirectory v=20500 flags=0x10000(runtime)\n${fault === "timestamp" ? "" : "Timestamp=present"}`;
        } else {
          expect(args).toEqual(expect.arrayContaining(["--verify", "--strict"]));
          if (file === app) expect(args).toContain("--deep");
          if (fault === "node" && name === "node") throw new Error("unverified runtime");
          calls.push(`verify ${name}`);
        }
      } else if (tool === "/usr/bin/ditto") {
        expect(args).toEqual(["-c", "-k", "--keepParent", app, file]);
        calls.push(file === zip ? "update zip" : "notary zip");
        writeFileSync(file, tickets.has(app) ? "stapled" : "submission", { flag: "wx" });
      } else if (tool === "/usr/bin/hdiutil") {
        expect(args).toEqual(expect.arrayContaining(["create", "-srcfolder", app]));
        expect(tickets.has(app)).toBe(true);
        calls.push("create dmg");
        writeFileSync(file, "disk", { flag: "wx" });
      } else if (tool === "/usr/bin/xcrun") {
        expect(args[0]).toBe("stapler");
        if (args[1] === "staple") {
          tickets.add(file);
          if (file === dmg) appendFileSync(dmg, ":stapled");
        } else if (!tickets.has(file) || fault === `ticket ${file === dmg ? "dmg" : "app"}`) {
          throw new Error("unavailable ticket");
        }
        calls.push(`${args[1]} ${file === app ? "app" : "dmg"}`);
      } else if (tool === "/usr/sbin/spctl") {
        expect(tickets.has(file)).toBe(true);
        if (fault === "assessment") throw new Error("denied");
        calls.push(`assess ${file === app ? "app" : "dmg"}`);
      } else throw new Error("unexpected native command");
      return "";
    },
    async notarize(file: string) {
      calls.push(file === dmg ? "submit dmg" : "submit app");
      if (fault === "final zip" && file === dmg) appendFileSync(zip, "changed");
      if (fault === "changed nested") appendFileSync(join(outDir, "ocw-folders"), "changed");
      return fault === "notary" ? "Invalid" : "Accepted";
    },
  };
  function native(name: string) {
    const bytes = Buffer.from(`fixture ${name}`);
    writeFileSync(join(outDir, name), bytes);
    return {
      platform: "darwin",
      arch: "arm64",
      protocol: 1,
      basename: name,
      bytes: bytes.length,
      sha256: hash(bytes),
    };
  }
  const control = {
    purpose: "local",
    targets: [
      { ...native("ocw-control"), base64: readFileSync(join(outDir, "ocw-control")).toString("base64") },
    ],
  };
  rmSync(join(outDir, "ocw-control"));
  const checkout = {
    purpose: "desktop",
    artifacts: [
      {
        metadata: native("ocw-checkout"),
        bytes: readFileSync(join(outDir, "ocw-checkout")).toString("base64"),
      },
    ],
  };
  const { platform, arch, protocol, sha256 } = native("ocw-folders");
  const folderHelper = { platform, arch, protocol, sha256 };
  const helpers = { checkout, control, outDir, folderHelper };
  const inspect = async () => {
    calls.push("inspect");
    return {
      version,
      releaseBuild: true,
      sha256: hash(Buffer.from("archive")),
      executableSha256: hash(Buffer.from(fault === "outer seal" && tickets.has(app) ? "changed" : "exe")),
      manifest: Buffer.from(
        JSON.stringify({
          folders: folderHelper.sha256,
          checkout: checkout.artifacts[0]?.metadata.sha256,
        }),
      ),
    };
  };
  return { release, app, outDir, zip, dmg, calls, authority, helpers, inspect };
}

describe("protected macOS arm64 release", () => {
  it("checks protected authority before starting the desktop build", () => {
    const script = readFileSync(new URL("../../scripts/package.mjs", import.meta.url), "utf8");
    const gate = script.indexOf("productionMacRelease(");
    expect(gate, "a release must refuse missing Developer ID before building").toBeGreaterThan(0);
    expect(gate).toBeLessThan(script.indexOf('join(root, "scripts", "build.mjs")'));
  });
  it("requires independent production approval and a matching Developer ID on this target", async () => {
    const { productionMacRelease, createMacRelease } = await import("../../scripts/mac-release.mjs");
    const f = fixture();
    expect(() => productionMacRelease(target)).toThrow("Mac release refused");
    for (const input of [{ identity: "-" }, { identity: "" }, { team: "OTHER12345" }, { team: "" }]) {
      expect(() => createMacRelease(target, { ...f.authority, ...input })).toThrow("Mac release refused");
    }
    for (const change of [{ arch: "x64" }, { platform: "linux" }, { version: "1.2.3-beta" }])
      expect(() => createMacRelease({ ...target, ...change }, f.authority)).toThrow();
    expect(f.calls).toEqual([]);
  });

  it("hashes final helpers before embedding, keeps the upstream runtime and uses hardened directory output only", async () => {
    const { createMacRelease } = await import("../../scripts/mac-release.mjs");
    const f = fixture();
    const mac = createMacRelease(target, f.authority);
    await mac.signDesktopHelpers(f.helpers);
    const { checkout, control, folderHelper } = f.helpers;
    const raw = readFileSync(join(f.outDir, "ocw-folders"));
    expect(raw.toString()).toBe("fixture ocw-folders:signed");
    expect(folderHelper.sha256).toBe(hash(raw));
    const row = checkout.artifacts[0]!;
    const bytes = readFileSync(join(f.outDir, "ocw-checkout"));
    expect(row).toMatchObject({
      metadata: { sha256: hash(bytes), bytes: bytes.length },
      bytes: bytes.toString("base64"),
    });
    expect(control.targets[0]?.sha256).toBe(hash(Buffer.from("fixture ocw-control:signed")));
    expect(f.calls.filter((c) => c.startsWith("sign ")).sort()).toEqual([
      "sign ocw-checkout",
      "sign ocw-control",
      "sign ocw-folders",
    ]);
    const config = mac.builderConfig(f.release);
    expect(config.forceCodeSigning).toBe(true);
    expect(config.extraResources).toEqual([{ from: expect.any(String), to: "app-update.yml" }]);
    expect(JSON.parse(readFileSync(config.extraResources[0]!.from, "utf8"))).toEqual({
      provider: "github",
      owner: "VictorMinemu",
      repo: "open-collaborative-ai-workspace",
      releaseType: "release",
      updaterCacheDirName: "@ocwdesktop-updater",
    });
    expect(config.mac).toMatchObject({
      hardenedRuntime: true,
      strictVerify: true,
      notarize: false,
      preAutoEntitlements: false,
    });
    expect(config.mac.identity).toBe("Offline Fixture (TEST000001)");
    expect(config.mac.signIgnore).toEqual([
      "/Contents/Resources/daemon/ocw-folders$",
      "/Contents/Resources/daemon/ocw-checkout$",
      "/Contents/Resources/daemon/node_modules/@lydell/node-pty-darwin-(arm64|x64)/(pty\\.node|spawn-helper)$",
      "/Contents/Resources/runtime/node$",
    ]);
    expect(config.mac.target).toEqual([{ target: "dir", arch: ["arm64"] }]);
    const keys = (path: string) =>
      [...readFileSync(path, "utf8").matchAll(/<key>(.*?)<\/key>/g)].map((m) => m[1]);
    expect(keys(config.mac.entitlements)).toEqual([
      "com.apple.security.cs.allow-jit",
      "com.apple.security.device.audio-input",
    ]);
    expect(keys(config.mac.entitlementsInherit)).toEqual(["com.apple.security.cs.allow-jit"]);
  });

  it("signs the terminal component's two files before the inventory (ADR-0203)", async () => {
    const { createMacRelease } = await import("../../scripts/mac-release.mjs");
    const f = fixture();
    const build = join(f.outDir, "node_modules", "@lydell", "node-pty-darwin-arm64");
    mkdirSync(build, { recursive: true });
    for (const name of ["pty.node", "spawn-helper"]) writeFileSync(join(build, name), `fixture ${name}`);
    createMacRelease(target, f.authority).signTerminal(f.outDir);
    expect(f.calls.filter((c) => c.startsWith("sign "))).toEqual(["sign pty.node", "sign spawn-helper"]);
    for (const name of ["pty.node", "spawn-helper"])
      expect(readFileSync(join(build, name), "utf8")).toBe(`fixture ${name}:signed`);
    const script = readFileSync(new URL("../../scripts/build.mjs", import.meta.url), "utf8");
    expect(script.indexOf("signTerminal(stage)")).toBeLessThan(
      script.indexOf("= createResourceManifest(stage"),
    );
  });

  it("signs the main control payload only and refuses non-desktop helper metadata", async () => {
    const { createMacRelease } = await import("../../scripts/mac-release.mjs");
    const f = fixture();
    const mac = createMacRelease(target, f.authority);
    await mac.signDesktopHelpers({ control: f.helpers.control });
    expect(f.calls.filter((name) => name.startsWith("sign "))).toEqual(["sign ocw-control"]);
    const other = fixture();
    other.helpers.control.purpose = "service";
    await expect(mac.signDesktopHelpers(other.helpers)).rejects.toThrow("Mac release refused");
    expect(other.calls).toEqual([]);
  });

  it("staples and assesses the app before the update ZIP, then signs, staples and remeasures the DMG", async () => {
    const { createMacRelease } = await import("../../scripts/mac-release.mjs");
    const f = fixture();
    const mac = createMacRelease(target, f.authority);
    await mac.signDesktopHelpers(f.helpers);
    await mac.finish(f.release, f.inspect);
    expect(
      f.calls.filter((c) => !c.startsWith("verify") && !c.startsWith("sign ocw-") && c !== "inspect"),
    ).toEqual([
      "notary zip",
      "submit app",
      "staple app",
      "validate app",
      "assess app",
      "update zip",
      "create dmg",
      `sign ${basename(f.dmg)}`,
      "submit dmg",
      "staple dmg",
      "validate dmg",
      "assess dmg",
    ]);
    expect(f.calls).toContain("verify node");
    expect(readFileSync(f.zip, "utf8")).toBe("stapled");
    expect(readFileSync(f.dmg, "utf8")).toBe("disk:signed:stapled");
    const feed = JSON.parse(readFileSync(join(f.release, "latest-mac.yml"), "utf8"));
    expect(feed.files).toEqual(
      [f.zip, f.dmg].map((file) => ({
        url: basename(file),
        size: readFileSync(file).length,
        sha512: createHash("sha512").update(readFileSync(file)).digest("base64"),
      })),
    );
    expect(feed.ocwReleaseProof).toBeUndefined();
    for (const name of layout.names) expect(existsSync(join(f.release, name))).toBe(true);
  });

  it.each([
    "ad-hoc",
    "timestamp",
    "node",
    "changed nested",
    "update config",
    "outer seal",
    "notary",
    "ticket app",
    "ticket dmg",
    "assessment",
    "early zip",
    "final zip",
  ])("refuses %s without an update manifest", async (fault) => {
    const { createMacRelease } = await import("../../scripts/mac-release.mjs");
    const f = fixture(fault);
    const mac = createMacRelease(target, f.authority);
    if (fault === "early zip") writeFileSync(f.zip, "premature");
    await expect(
      (async () => {
        await mac.signDesktopHelpers(f.helpers);
        await mac.finish(f.release, f.inspect);
      })(),
    ).rejects.toThrow("Mac release refused");
    expect(existsSync(join(f.release, "latest-mac.yml"))).toBe(false);
    if (fault === "ticket app" || fault === "assessment" || fault === "early zip")
      expect(f.calls).not.toContain("update zip");
  });
});
