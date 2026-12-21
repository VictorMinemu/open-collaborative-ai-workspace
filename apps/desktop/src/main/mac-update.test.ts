import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DownloadUpdateOptions } from "electron-updater/out/AppUpdater";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { zipDummyMacApp } from "../../e2e/support/mac-dummy-app";
import * as runtime from "../../scripts/runtime-inputs.mjs";
import * as swap from "./mac-swap";
import {
  AdhocMacUpdater,
  createAdhocMacUpdater,
  MacUpdateError,
  macInstallTarget,
  type RunTool,
  readSwapResult,
  recordInstallFailure,
  runTool,
  type SpawnDetached,
  stageUpdate,
  sweepLeftovers,
} from "./mac-update";

// electron-updater's BaseUpdater needs Electron; this stand-in records the download it is asked for and runs its task
// with the options (sha512 included) electron-updater would pass.
vi.mock("electron-updater", () => {
  class BaseUpdater {
    readonly httpExecutor = { download: vi.fn(async (_url: URL, dest: string, _opts: unknown) => dest) };
    readonly executeDownload = vi.fn(
      async (t: {
        task: (dest: string, opts: unknown, pkg: null, rm: () => Promise<void>) => Promise<unknown>;
      }) => {
        await t.task(
          "/cache/pending/OCW-v0.5.1-macos-arm64.zip",
          { sha512: "c2hhNTEy" },
          null,
          async () => {},
        );
        return { updateFile: "/cache/pending/OCW-v0.5.1-macos-arm64.zip" };
      },
    );
  }
  return { BaseUpdater };
});

/**
 * 07.13.1 (D-04, D-05): macOS gets its own installer because Squirrel.Mac refuses ad-hoc signed updates. A downloaded
 * zip becomes a staged app beside the installed one only after ditto extraction, a strict seal check, the bundle id,
 * the version and the daemon; otherwise nothing is left behind. Every test works in a temp folder; the darwin cases use
 * real ZIP extraction with inert content. No test signs an app or executes the staged content.
 */

const temps: string[] = [];
beforeEach(() => {
  vi.spyOn(swap, "approvedMacTeam").mockReturnValue("TEST000001");
});
function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ocw-mac-update-")));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const writable = () => true;

describe("macInstallTarget (D-05)", () => {
  it("accepts an OCW.app in a writable folder", () => {
    expect(macInstallTarget("/Applications/OCW.app/Contents/MacOS/OCW", { isWritable: writable })).toEqual({
      ok: true,
      app: "/Applications/OCW.app",
      parent: "/Applications",
    });
  });

  it("refuses a disk image, a translocated copy, a non-bundle and an unwritable folder", () => {
    expect(macInstallTarget("/Volumes/OCW/OCW.app/Contents/MacOS/OCW", { isWritable: writable })).toEqual({
      ok: false,
      reason: "dmg",
    });
    expect(
      macInstallTarget("/private/var/folders/x/AppTranslocation/y/d/OCW.app/Contents/MacOS/OCW", {
        isWritable: writable,
      }),
    ).toEqual({ ok: false, reason: "translocated" });
    expect(macInstallTarget("/usr/local/bin/ocw", { isWritable: writable })).toEqual({
      ok: false,
      reason: "not_bundle",
    });
    expect(macInstallTarget("relative/OCW.app/Contents/MacOS/OCW", { isWritable: writable })).toEqual({
      ok: false,
      reason: "not_bundle",
    });
    const isWritable = vi.fn(() => false);
    expect(macInstallTarget("/Applications/OCW.app/Contents/MacOS/OCW", { isWritable })).toEqual({
      ok: false,
      reason: "unwritable",
    });
    expect(isWritable).toHaveBeenCalledWith("/Applications");
  });

  // Review IN-02 (D-05, ADR-0046 § 5): an unwritable folder outside Applications can be left by moving the app; one in
  // an Applications folder cannot (Electron's mover does nothing there).
  it("tells an unwritable folder outside Applications from one inside", () => {
    const no = () => false;
    for (const exe of [
      "/Applications/OCW.app/Contents/MacOS/OCW",
      "/Applications/Tools/OCW.app/Contents/MacOS/OCW",
      "/Users/someone/Applications/OCW.app/Contents/MacOS/OCW",
    ]) {
      expect(macInstallTarget(exe, { isWritable: no })).toEqual({ ok: false, reason: "unwritable" });
    }
    for (const exe of [
      "/Users/Shared/OCW.app/Contents/MacOS/OCW",
      "/Users/someone/Applications Old/OCW.app/Contents/MacOS/OCW",
      "/opt/ApplicationsX/OCW.app/Contents/MacOS/OCW",
    ]) {
      expect(macInstallTarget(exe, { isWritable: no })).toEqual({
        ok: false,
        reason: "unwritable_outside_applications",
      });
    }
  });
});

type Call = { cmd: string; args: readonly string[]; timeoutMs: number };

/** A fake toolset: ditto writes a staged app with the given content; the other tools answer from `opts`. */
function fakeTools(
  opts: {
    seal?: boolean;
    id?: string;
    version?: string;
    daemon?: boolean;
    frameworkSymlink?: boolean;
    xattrFails?: boolean;
    team?: string;
    gatekeeper?: boolean;
    ticket?: boolean;
    quarantine?: string;
    hardened?: boolean;
    timestamp?: boolean;
  } = {},
) {
  const calls: Call[] = [];
  const run: RunTool = async (cmd, args, { timeoutMs }) => {
    calls.push({ cmd, args, timeoutMs });
    if (cmd === "/usr/bin/ditto") {
      const out = args[3] ?? "";
      const app = join(out, "OCW.app");
      mkdirSync(join(app, "Contents", "Resources"), { recursive: true });
      writeFileSync(join(app, "Contents", "Info.plist"), "<plist/>");
      if (opts.daemon !== false) {
        mkdirSync(join(app, "Contents", "Resources", "daemon", "bin"), { recursive: true });
        writeFileSync(join(app, "Contents", "Resources", "daemon", "bin", "ocw-runtime"), "#!/bin/sh\n");
      }
      if (opts.frameworkSymlink !== undefined) {
        const fw = join(app, "Contents", "Frameworks", "Electron Framework.framework", "Versions");
        mkdirSync(join(fw, "A"), { recursive: true });
        if (opts.frameworkSymlink) symlinkSync("A", join(fw, "Current"));
        else mkdirSync(join(fw, "Current"));
      }
      return { stdout: "" };
    }
    if (cmd === "/usr/bin/codesign") {
      if (args.includes("--display"))
        return {
          stdout: [
            `Authority=Developer ID Application: Offline Fixture (${opts.team ?? "TEST000001"})`,
            `TeamIdentifier=${opts.team ?? "TEST000001"}`,
            `CDHash=${"a".repeat(40)}`,
            opts.hardened === false ? "" : "CodeDirectory v=20500 flags=0x10000(runtime)",
            opts.timestamp === false ? "" : "Timestamp=present",
          ].join("\n"),
        };
      if (opts.seal === false) throw new Error(`${args.at(-1)}: a sealed resource is missing or invalid`);
      return { stdout: "" };
    }
    if (cmd === "/usr/bin/plutil") {
      if (args[1] === "CFBundleIdentifier") return { stdout: `${opts.id ?? "dev.ocw.desktop"}\n` };
      if (args[1] === "CFBundleShortVersionString") return { stdout: `${opts.version ?? "0.5.1"}\n` };
      throw new Error("unexpected key");
    }
    if (cmd === "/usr/bin/xattr") {
      if (opts.xattrFails) throw new Error("No such xattr: com.apple.quarantine");
      return { stdout: opts.quarantine ?? "0081;69200000;OCW;\n" };
    }
    if (cmd === "/usr/sbin/spctl") {
      if (opts.gatekeeper === false) throw new Error("assessment failed");
      return { stdout: "" };
    }
    if (cmd === "/usr/bin/xcrun") {
      if (opts.ticket === false) throw new Error("ticket unavailable");
      return { stdout: "" };
    }
    throw new Error(`unexpected tool ${cmd}`);
  };
  return { run, calls };
}

function targetIn(dir: string) {
  const parent = join(dir, "Applications");
  mkdirSync(join(parent, "OCW.app"), { recursive: true });
  return { app: join(parent, "OCW.app"), parent };
}

async function failure(p: Promise<unknown>): Promise<MacUpdateError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof MacUpdateError) return err;
    throw err;
  }
  throw new Error("expected stageUpdate to fail");
}

describe("stageUpdate (D-04, D-05)", () => {
  it("refuses an unavailable publisher without attempting to extract", async () => {
    const tools = fakeTools();
    vi.mocked(swap.approvedMacTeam).mockReturnValue(undefined);
    const target = targetIn(temp());
    expect(
      (await failure(stageUpdate({ zipPath: "missing.zip", version: "0.5.1", target, run: tools.run }))).code,
    ).toBe("wrong_publisher");
    expect(tools.calls).toHaveLength(0);
  });
  it("checks publisher, ticket and Gatekeeper and reads quarantine without clearing it", async () => {
    const dir = temp();
    const target = targetIn(dir);
    const zipPath = join(dir, "update.zip");
    const { run, calls } = fakeTools();
    const staged = await stageUpdate({ zipPath, version: "0.5.1", target, run });
    const stagingDir = join(target.parent, ".ocw-update-0.5.1");
    const app = join(stagingDir, "OCW.app");
    expect(staged).toEqual({ stagingDir, stagedApp: app, approval: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const plist = join(app, "Contents", "Info.plist");
    expect(calls.map(({ cmd, args }) => [cmd, ...args])).toEqual([
      ["/usr/bin/ditto", "-x", "-k", zipPath, stagingDir],
      ["/usr/bin/codesign", "--verify", "--strict", "--all-architectures", "--deep", app],
      ["/usr/bin/plutil", "-extract", "CFBundleIdentifier", "raw", "-o", "-", plist],
      ["/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist],
      ...[
        [app, "dev.ocw.desktop"],
        [join(app, "Contents", "Resources", "daemon", "ocw-checkout"), "dev.ocw.runtime.checkout"],
        [join(app, "Contents", "Resources", "daemon", "ocw-folders"), "dev.ocw.runtime.folders"],
      ].map(([file, id]) => [
        "/usr/bin/codesign",
        "--verify",
        "--strict",
        "--all-architectures",
        expect.stringContaining(`certificate leaf[subject.OU] = "TEST000001" and identifier "${id}"`),
        file,
      ]),
      ["/usr/bin/codesign", "--display", "--verbose=4", app],
      ["/usr/bin/xcrun", "stapler", "validate", app],
      ["/usr/sbin/spctl", "--assess", "--type", "execute", app],
      ["/usr/bin/xattr", "-p", "com.apple.quarantine", app],
    ]);
    expect(calls.map((c) => c.timeoutMs)).toEqual([
      300_000, 120_000, 30_000, 30_000, 120_000, 120_000, 120_000, 120_000, 120_000, 120_000, 30_000,
    ]);
    // The installed app is untouched; the staged one is in place.
    expect(existsSync(join(target.parent, "OCW.app"))).toBe(true);
    expect(existsSync(join(app, "Contents", "Resources", "daemon", "bin", "ocw-runtime"))).toBe(true);
  });

  it("replaces an earlier staging folder and only unlinks a symlink in its place", async () => {
    const dir = temp();
    const target = targetIn(dir);
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "keep.txt"), "keep");
    symlinkSync(elsewhere, join(target.parent, ".ocw-update-0.5.1"));
    const { run } = fakeTools();
    await stageUpdate({ zipPath: join(dir, "u.zip"), version: "0.5.1", target, run });
    expect(existsSync(join(elsewhere, "keep.txt"))).toBe(true);
    expect(lstatSync(join(target.parent, ".ocw-update-0.5.1")).isDirectory()).toBe(true);

    mkdirSync(join(target.parent, ".ocw-update-0.5.2", "stale"), { recursive: true });
    await stageUpdate({
      zipPath: join(dir, "u.zip"),
      version: "0.5.2",
      target,
      run: fakeTools({ version: "0.5.2" }).run,
    });
    expect(existsSync(join(target.parent, ".ocw-update-0.5.2", "stale"))).toBe(false);
  });

  it.each([
    ["seal_invalid", { seal: false }],
    ["wrong_bundle", { id: "dev.example.other" }],
    ["wrong_version", { version: "0.5.0" }],
    ["no_daemon", { daemon: false }],
    ["symlinks_lost", { frameworkSymlink: false }],
    ["wrong_publisher", { team: "OTHER00001" }],
    ["wrong_publisher", { team: "not set" }],
    ["wrong_publisher", { hardened: false }],
    ["wrong_publisher", { timestamp: false }],
    ["quarantine_invalid", { xattrFails: true }],
    ["quarantine_invalid", { quarantine: "" }],
    ["assessment_failed", { gatekeeper: false }],
    ["ticket_invalid", { ticket: false }],
  ] as const)("fails with %s, removes the staging folder and never names a path", async (code, opts) => {
    const dir = temp();
    const target = targetIn(dir);
    const err = await failure(
      stageUpdate({ zipPath: join(dir, "u.zip"), version: "0.5.1", target, run: fakeTools(opts).run }),
    );
    expect(err.code).toBe(code);
    expect(err.message).not.toContain(dir);
    expect(err.message).not.toContain("/");
    expect(String(err.stack)).not.toContain(dir);
    expect(existsSync(join(target.parent, ".ocw-update-0.5.1"))).toBe(false);
    expect(existsSync(target.app)).toBe(true);
  });

  it("keeps a bundle whose framework symlinks survived", async () => {
    const dir = temp();
    const target = targetIn(dir);
    await expect(
      stageUpdate({
        zipPath: join(dir, "u.zip"),
        version: "0.5.1",
        target,
        run: fakeTools({ frameworkSymlink: true }).run,
      }),
    ).resolves.toBeTruthy();
  });

  it("fails with extract_failed when ditto fails", async () => {
    const dir = temp();
    const target = targetIn(dir);
    const run: RunTool = async () => {
      throw new Error(`ditto: ${dir}/u.zip: Cannot open`);
    };
    const err = await failure(stageUpdate({ zipPath: join(dir, "u.zip"), version: "0.5.1", target, run }));
    expect(err.code).toBe("extract_failed");
    expect(err.message).not.toContain(dir);
    expect(existsSync(join(target.parent, ".ocw-update-0.5.1"))).toBe(false);
  });

  it("stages a staging build's version (ADR-0109) in its own folder", async () => {
    const dir = temp();
    const target = targetIn(dir);
    const version = "0.7.5-staging.2";
    const { run } = fakeTools({ version });
    await stageUpdate({ zipPath: join(dir, "u.zip"), version, target, run });
    expect(existsSync(join(target.parent, `.ocw-update-${version}`, "OCW.app"))).toBe(true);
  });

  it.each(["0.5.1-rc.1", "0.5.1-staging", "0.5.1-staging.01", "../x", "0.5", "v0.5.1", "0.5.1/../../x", ""])(
    "refuses the version %j before any command",
    async (version) => {
      const dir = temp();
      const target = targetIn(dir);
      const { run, calls } = fakeTools();
      const err = await failure(stageUpdate({ zipPath: join(dir, "u.zip"), version, target, run }));
      expect(err.code).toBe("bad_version");
      expect(calls).toEqual([]);
    },
  );
});

describe.runIf(process.platform === "darwin")("real macOS archive round trip with an inert fixture", () => {
  async function zipped(opts: Parameters<typeof fakeTools>[0] = {}) {
    const dir = temp();
    const build = join(dir, "build");
    const app = join(build, "OCW.app");
    const resources = join(app, "Contents", "Resources");
    mkdirSync(join(resources, "daemon", "bin"), { recursive: true });
    writeFileSync(join(resources, "daemon", "bin", "ocw-runtime"), "inert");
    writeFileSync(join(app, "Contents", "Info.plist"), "<plist/>");
    symlinkSync("daemon", join(resources, "current"));
    const zipPath = join(dir, "OCW-v0.5.1-macos-arm64.zip");
    await zipDummyMacApp(app, zipPath);
    const tools = fakeTools(opts);
    const run: RunTool = (cmd, args, options) =>
      cmd === "/usr/bin/ditto" ? runTool(cmd, args, options) : tools.run(cmd, args, options);
    return { zipPath, target: targetIn(dir), run, version: "0.5.1" };
  }
  it("preserves the bundled daemon and its symlink in the actual ZIP", async () => {
    const staged = await stageUpdate(await zipped());
    const resources = join(staged.stagedApp, "Contents", "Resources");
    expect(lstatSync(join(resources, "current")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(resources, "daemon", "bin", "ocw-runtime"), "utf8")).toBe("inert");
  });
  it.each([
    ["seal_invalid", { seal: false }],
    ["wrong_bundle", { id: "dev.example.other" }],
    ["wrong_publisher", { team: "not set" }],
  ] as const)("removes real extracted files on %s", async (code, opts) => {
    const input = await zipped(opts);
    expect((await failure(stageUpdate(input))).code).toBe(code);
    expect(existsSync(join(input.target.parent, ".ocw-update-0.5.1"))).toBe(false);
    expect(existsSync(input.target.app)).toBe(true);
  });
});

type FakeBase = {
  httpExecutor: { download: Mock };
  executeDownload: Mock;
};

/** Exposes the protected electron-updater hooks to the tests. */
class TestMacUpdater extends AdhocMacUpdater {
  download(o: DownloadUpdateOptions) {
    return this.doDownloadUpdate(o);
  }
  installNow(o: { isSilent: boolean; isForceRunAfter: boolean }) {
    return this.doInstall(o);
  }
  get fake(): FakeBase {
    return this as unknown as FakeBase;
  }
}

function releaseFile(name: string) {
  return {
    url: new URL(
      `https://github.com/VictorMinemu/open-collaborative-ai-workspace/releases/download/v0.5.1/${name}`,
    ),
    info: { url: name, sha512: "c2hhNTEy", size: 10 },
  };
}

function downloadOptions(files: ReturnType<typeof releaseFile>[]): DownloadUpdateOptions {
  const info = { version: "0.5.1", files: files.map((f) => f.info), path: "", sha512: "", releaseDate: "" };
  return {
    updateInfoAndProvider: { info, provider: { resolveFiles: () => files } },
    requestHeaders: {},
    cancellationToken: {},
  } as unknown as DownloadUpdateOptions;
}

function setup(opts: { daemonPid?: () => number; missingRuntime?: boolean; invalidUpdate?: boolean } = {}) {
  const dir = temp();
  const target = targetIn(dir);
  const installed = join(target.app, "Contents", "Resources");
  mkdirSync(join(installed, "runtime"), { recursive: true });
  if (!opts.missingRuntime) {
    // Isolate the swap wiring from native qualification. No fixture bytes are executed.
    const node = join(installed, "runtime", "node");
    writeFileSync(node, "synthetic installed runner", { mode: 0o500 });
    vi.spyOn(runtime, "verifyStandalone").mockImplementation((resources, platform, arch) => {
      expect([platform, arch]).toEqual(["darwin", "arm64"]);
      if (resources === installed) return node;
      expect(resources).toBe(join(target.parent, ".ocw-update-0.5.1", "OCW.app", "Contents", "Resources"));
      if (opts.invalidUpdate) throw new Error("Invalid replacement");
      return join(resources, "runtime", "node");
    });
    vi.spyOn(runtime, "verifyRuntimeExecutable").mockImplementation((file, platform, arch) => {
      expect([platform, arch]).toEqual(["darwin", "arm64"]);
      if (readFileSync(file, "utf8") !== "synthetic installed runner") throw new Error("changed");
    });
  }
  const userData = join(dir, "userData");
  mkdirSync(userData);
  const helperSource = join(dir, "mac-swap-helper.cjs");
  writeFileSync(helperSource, "// the bundled swap helper\n");
  const tools = fakeTools();
  const unref = vi.fn();
  const spawn = vi.fn<SpawnDetached>(() => ({ unref }));
  const updater = new TestMacUpdater({
    target,
    userData,
    helperSource,
    daemonPid: opts.daemonPid ?? (() => 4242),
    run: tools.run,
    spawn,
  });
  const cached = join(dir, "OCW-v0.5.1-macos-arm64.zip");
  writeFileSync(cached, "verified input");
  return { dir, target, userData, helperSource, tools, spawn, unref, updater, cached };
}

describe("AdhocMacUpdater (D-01, D-05)", () => {
  it("projects only the selected pending archive and rejects a mismatched installer", () => {
    const { updater, dir } = setup();
    const cacheDir = join(dir, "cache");
    const pending = join(cacheDir, "pending");
    const name = "OCW-v0.5.1-macos-arm64.zip";
    const file = join(pending, name);
    const helper = {
      file,
      packageFile: null,
      cacheDir,
      cacheDirForPendingUpdate: pending,
      downloadedFileInfo: { fileName: name, sha512: "fixture", isAdminRightsRequired: false },
    };
    Object.defineProperties(updater, {
      app: { value: { baseCachePath: dir } },
      downloadedUpdateHelper: { value: helper },
      installerPath: { value: file },
    });
    expect(updater.cacheSelection()).toEqual({ base: dir, cacheDir, pending, file, name, sha512: "fixture" });
    helper.file = join(dir, name);
    expect(updater.cacheSelection()).toBeNull();
  });

  it("downloads the release's zip through electron-updater, with its sha512", async () => {
    const { updater } = setup();
    const dmg = releaseFile("OCW-v0.5.1-macos-arm64.dmg");
    const zip = releaseFile("OCW-v0.5.1-macos-arm64.zip");
    await updater.download(downloadOptions([dmg, zip]));
    const { executeDownload, httpExecutor } = updater.fake;
    expect(executeDownload).toHaveBeenCalledTimes(1);
    expect(executeDownload.mock.calls[0]?.[0]).toMatchObject({ fileExtension: "zip", fileInfo: zip });
    expect(httpExecutor.download).toHaveBeenCalledTimes(1);
    expect(httpExecutor.download).toHaveBeenCalledWith(zip.url, "/cache/pending/OCW-v0.5.1-macos-arm64.zip", {
      sha512: "c2hhNTEy",
    });
  });

  it("rejects with no_zip when the release has no zip", async () => {
    const { updater } = setup();
    const err = await failure(updater.download(downloadOptions([releaseFile("OCW-v0.5.1-macos-arm64.dmg")])));
    expect(err.code).toBe("no_zip");
    expect(updater.fake.executeDownload).not.toHaveBeenCalled();
  });

  it("prepares the download: stages it and copies the helper beside the staged app (0600)", async () => {
    const { updater, target, tools, cached } = setup();
    await updater.prepareDownloaded({ version: "0.5.1", downloadedFile: cached });
    const staging = join(target.parent, ".ocw-update-0.5.1");
    const helper = join(staging, "swap-helper.cjs");
    expect(readFileSync(helper, "utf8")).toBe("// the bundled swap helper\n");
    expect(statSync(helper).mode & 0o777).toBe(0o600);
    expect(statSync(staging).mode & 0o777).toBe(0o700);
    expect(statSync(join(staging, "swap-node")).mode & 0o777).toBe(0o500);
    expect(readFileSync(join(staging, "swap-node"), "utf8")).toBe("synthetic installed runner");
    expect(tools.calls[0]?.args).toEqual(["-x", "-k", cached, staging]);
    // Already prepared for that version: nothing runs again.
    await updater.prepareDownloaded({ version: "0.5.1", downloadedFile: cached });
    expect(tools.calls.filter((c) => c.cmd === "/usr/bin/ditto")).toHaveLength(1);
  });

  it("requires new staging for a newly verified ZIP of the same version", async () => {
    const { updater, cached, tools, spawn } = setup();
    const event = { version: "0.5.1", downloadedFile: cached };
    await updater.prepareDownloaded(event);
    writeFileSync(cached, "fresh ZIP bytes");
    await updater.prepareDownloaded(event);
    expect(tools.calls.filter((c) => c.cmd === "/usr/bin/ditto")).toHaveLength(2);
    writeFileSync(cached, "changed after staging");
    expect(() => updater.installNow({ isSilent: true, isForceRunAfter: true })).toThrow(MacUpdateError);
    expect(spawn).not.toHaveBeenCalled();
  });
  it("fails to prepare with helper_failed and leaves no staging folder when the helper is missing", async () => {
    const { updater, target, helperSource, cached } = setup();
    rmSync(helperSource);
    const err = await failure(updater.prepareDownloaded({ version: "0.5.1", downloadedFile: cached }));
    expect(err.code).toBe("helper_failed");
    expect(err.message).not.toContain("/");
    expect(existsSync(join(target.parent, ".ocw-update-0.5.1"))).toBe(false);
    expect(updater.installNow({ isSilent: true, isForceRunAfter: true })).toBe(false);
  });

  it("refuses an unverified installed runner with no fallback to Electron or PATH", async () => {
    const { updater, target, spawn, cached } = setup({ missingRuntime: true });
    const err = await failure(updater.prepareDownloaded({ version: "0.5.1", downloadedFile: cached }));
    expect(err.code).toBe("helper_failed");
    expect(existsSync(join(target.parent, ".ocw-update-0.5.1"))).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("requires a verified replacement even when the installed runtime is valid", async () => {
    const { updater, spawn, cached } = setup({ invalidUpdate: true });
    const err = await failure(updater.prepareDownloaded({ version: "0.5.1", downloadedFile: cached }));
    expect(err.code).toBe("helper_failed");
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(["helper", "runner", "source", "staging", "installed", "staged", "link", "mode"])(
    "refuses a replaced %s before detaching",
    async (kind) => {
      const { updater, target, spawn, helperSource, cached } = setup();
      await updater.prepareDownloaded({ version: "0.5.1", downloadedFile: cached });
      const staging = join(target.parent, ".ocw-update-0.5.1");
      const helper = join(staging, "swap-helper.cjs");
      const runner = join(staging, "swap-node");
      if (kind === "helper") writeFileSync(helper, "changed");
      else if (kind === "runner") {
        chmodSync(runner, 0o700);
        writeFileSync(runner, "changed");
        chmodSync(runner, 0o500);
      } else if (kind === "source") writeFileSync(helperSource, "changed");
      else if (kind === "link") {
        rmSync(helper);
        symlinkSync(helperSource, helper);
      } else if (kind === "mode") chmodSync(staging, 0o755);
      else {
        const dir =
          kind === "installed" ? target.app : kind === "staged" ? join(staging, "OCW.app") : staging;
        renameSync(dir, `${dir}.old`);
        mkdirSync(dir);
      }
      expect(() => updater.installNow({ isSilent: true, isForceRunAfter: true })).toThrow(MacUpdateError);
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it("installs by spawning the verified private copy with argv only", async () => {
    const { updater, target, userData, spawn, unref, cached } = setup();
    await updater.prepareDownloaded({ version: "0.5.1", downloadedFile: cached });
    expect(updater.installNow({ isSilent: true, isForceRunAfter: true })).toBe(true);
    const staging = join(target.parent, ".ocw-update-0.5.1");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(
      join(staging, "swap-node"),
      [
        join(staging, "swap-helper.cjs"),
        String(process.pid),
        "4242",
        target.app,
        join(staging, "OCW.app"),
        join(userData, "update-result.json"),
        "0.5.1",
        "1",
        expect.stringMatching(/^[a-f0-9]{64}\.[a-f0-9]{64}$/),
      ],
      { detached: true, stdio: "ignore", cwd: staging, env: { NODE_V8_COVERAGE: undefined } },
    );
    const options = spawn.mock.calls[0]?.[2];
    expect(options?.env).toStrictEqual({ NODE_V8_COVERAGE: undefined });
    expect(options).not.toHaveProperty("shell");
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it.each([
    [0, "0"],
    [-1, "0"],
    [1.5, "0"],
    [Number.NaN, "0"],
    [77, "77"],
  ])("passes daemonPid %s as %j", async (pid, arg) => {
    const { updater, spawn, cached } = setup({ daemonPid: () => pid });
    await updater.prepareDownloaded({ version: "0.5.1", downloadedFile: cached });
    expect(updater.installNow({ isSilent: true, isForceRunAfter: false })).toBe(true);
    expect(spawn.mock.calls[0]?.[1][2]).toBe(arg);
    expect(spawn.mock.calls[0]?.[1][7]).toBe("0");
  });

  // Review WR-01: the detached spawn reports a missing helper only asynchronously, after the app has exited; checked
  // first, so the install reports false and the controller relaunches the app.
  it("refuses to install (install_failed) when the prepared helper is gone, and spawns nothing", async () => {
    const { updater, target, spawn, cached } = setup();
    await updater.prepareDownloaded({ version: "0.5.1", downloadedFile: cached });
    rmSync(join(target.parent, ".ocw-update-0.5.1", "swap-helper.cjs"));
    expect(() => updater.installNow({ isSilent: true, isForceRunAfter: true })).toThrow(MacUpdateError);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("keeps an unpackaged rehearsal staged without yielding a detached install", async () => {
    const { target, userData, helperSource, spawn, tools, cached } = setup();
    vi.mocked(swap.approvedMacTeam).mockReturnValue(undefined);
    const made = createAdhocMacUpdater({
      exePath: join(target.app, "Contents", "MacOS", "OCW"),
      installedAppOverride: target.app,
      userData,
      helperSource,
      daemonPid: () => 0,
      run: tools.run,
      spawn,
    });
    expect(made.ok).toBe(true);
    if (!made.ok) throw new Error("fixture unavailable");
    await made.updater.prepareDownloaded({ version: "0.5.1", downloadedFile: cached });
    expect(existsSync(join(target.parent, ".ocw-update-0.5.1", "swap-node"))).toBe(true);
    expect(
      Reflect.get(made.updater, "doInstall").call(made.updater, { isSilent: true, isForceRunAfter: true }),
    ).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("installs nothing before a download was prepared", () => {
    const { updater, spawn } = setup();
    expect(updater.installNow({ isSilent: true, isForceRunAfter: true })).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("createAdhocMacUpdater (D-05)", () => {
  const base = { userData: "/x", helperSource: "/x/h.cjs", daemonPid: () => 0 };

  it("returns the target's refusal reason", () => {
    expect(
      createAdhocMacUpdater({
        ...base,
        exePath: "/Volumes/OCW/OCW.app/Contents/MacOS/OCW",
        isWritable: writable,
      }),
    ).toEqual({ ok: false, reason: "dmg" });
    expect(
      createAdhocMacUpdater({
        ...base,
        exePath: "/Applications/OCW.app/Contents/MacOS/OCW",
        isWritable: () => false,
      }),
    ).toEqual({ ok: false, reason: "unwritable" });
  });

  it("builds the updater, with installedAppOverride replacing the computed bundle", () => {
    const dir = temp();
    const override = join(dir, "Applications", "OCW.app");
    mkdirSync(override, { recursive: true });
    const made = createAdhocMacUpdater({
      ...base,
      exePath: "/Volumes/OCW/OCW.app/Contents/MacOS/OCW",
      installedAppOverride: override,
    });
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.updater).toBeInstanceOf(AdhocMacUpdater);
    expect(made.updater.installedApp).toBe(override);
    const plain = createAdhocMacUpdater({
      ...base,
      exePath: "/Applications/OCW.app/Contents/MacOS/OCW",
      isWritable: writable,
    });
    expect(plain.ok && plain.updater.installedApp).toBe("/Applications/OCW.app");
  });
});

describe("readSwapResult and sweepLeftovers (D-05)", () => {
  it("returns the last result once and deletes it", async () => {
    const dir = temp();
    const result = {
      outcome: "failed",
      version: "0.5.1",
      reason: "swap_failed",
      at: "2026-11-26T10:00:00.000Z",
    };
    writeFileSync(join(dir, "update-result.json"), JSON.stringify(result));
    expect(await readSwapResult(dir)).toEqual(result);
    expect(existsSync(join(dir, "update-result.json"))).toBe(false);
    expect(await readSwapResult(dir)).toBeNull();
  });

  it("records an install that did not start, for the next start's notice (no path)", async () => {
    const dir = temp();
    recordInstallFailure(dir, "0.5.1", () => Date.parse("2026-11-26T10:00:00.000Z"));
    const raw = readFileSync(join(dir, "update-result.json"), "utf8");
    expect(raw).not.toContain(dir);
    expect(statSync(join(dir, "update-result.json")).mode & 0o777).toBe(0o600);
    expect(await readSwapResult(dir)).toEqual({
      outcome: "failed",
      version: "0.5.1",
      reason: "install_failed",
      at: "2026-11-26T10:00:00.000Z",
    });
    // Never throws: a missing folder or a bad version writes nothing.
    expect(() => recordInstallFailure(join(dir, "missing"), "0.5.1")).not.toThrow();
    expect(() => recordInstallFailure(dir, "../x")).not.toThrow();
    expect(existsSync(join(dir, "update-result.json"))).toBe(false);
  });

  it.each([
    "not json",
    JSON.stringify({ outcome: "installed", version: "0.5.1", at: "2026-11-26T10:00:00.000Z", path: "/x" }),
    JSON.stringify({ outcome: "installed", version: "../x", at: "2026-11-26T10:00:00.000Z" }),
  ])("deletes a malformed result and gives null (%s)", async (raw) => {
    const dir = temp();
    writeFileSync(join(dir, "update-result.json"), raw);
    expect(await readSwapResult(dir)).toBeNull();
    expect(existsSync(join(dir, "update-result.json"))).toBe(false);
  });

  it("removes only old bundles and staging folders beside the app", async () => {
    const dir = temp();
    const names = [
      "OCW.app",
      ".OCW.app.old-1732600000000",
      ".ocw-update-0.5.1",
      ".ocw-update-0.7.5-staging.2",
      ".ocw-update-0.7.5-beta.2",
      ".ocw-update-x",
      ".OCW.app.old-x",
      "Other.app",
    ];
    for (const name of names) mkdirSync(join(dir, name, "Contents"), { recursive: true });
    await sweepLeftovers(dir);
    expect(readdirSync(dir).sort()).toEqual([
      ".OCW.app.old-x",
      ".ocw-update-0.7.5-beta.2",
      ".ocw-update-x",
      "OCW.app",
      "Other.app",
    ]);
    // A missing folder is not an error.
    await expect(sweepLeftovers(join(dir, "missing"))).resolves.toBeUndefined();
  });

  // Review WR-04: after a failed rollback the old bundle (or the staged one) is the only copy left; without an OCW.app
  // beside them, nothing is removed.
  it("removes nothing when no OCW.app is beside the leftovers", async () => {
    const dir = temp();
    const names = [".OCW.app.old-1732600000000", ".ocw-update-0.5.1"];
    for (const name of names) mkdirSync(join(dir, name, "Contents"), { recursive: true });
    await sweepLeftovers(dir);
    expect(readdirSync(dir).sort()).toEqual(names);
  });
});

// ADR-0105: an unsigned release build stages like v0.6.8 did: ditto, `codesign --verify --deep --strict`, bundle id,
// version and the daemon, then clears quarantine. No Developer ID team, notarization ticket or Gatekeeper check; the
// staged app still gets an approval bound to its code directory hash, which the swap helper re-checks.
describe("stageUpdate in an unsigned release build (ADR-0105)", () => {
  async function unsignedBuild() {
    vi.resetModules();
    vi.doMock("./build-flags", () => ({ RELEASE_BUILD: false, UNSIGNED_RELEASE_BUILD: true }));
    try {
      const mod = await import("./mac-update");
      const swapMod = await import("./mac-swap");
      return { stage: mod.stageUpdate, swapMod };
    } finally {
      vi.doUnmock("./build-flags");
    }
  }
  afterEach(() => vi.resetModules());

  it("accepts an ad-hoc seal with the right bundle id, version and daemon, and approves it", async () => {
    const { stage, swapMod } = await unsignedBuild();
    expect(swapMod.approvedMacPublisher()).toBe(swapMod.UNSIGNED_PUBLISHER);
    const dir = temp();
    const target = targetIn(dir);
    const zipPath = join(dir, "update.zip");
    const { run, calls } = fakeTools({ team: "not set" });
    const staged = await stage({ zipPath, version: "0.5.1", target, run });
    const app = join(target.parent, ".ocw-update-0.5.1", "OCW.app");
    expect(staged).toMatchObject({ stagedApp: app, approval: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const plist = join(app, "Contents", "Info.plist");
    expect(calls.map(({ cmd, args }) => [cmd, ...args])).toEqual([
      ["/usr/bin/ditto", "-x", "-k", zipPath, join(target.parent, ".ocw-update-0.5.1")],
      ["/usr/bin/codesign", "--verify", "--strict", "--all-architectures", "--deep", app],
      ["/usr/bin/plutil", "-extract", "CFBundleIdentifier", "raw", "-o", "-", plist],
      ["/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist],
      ["/usr/bin/codesign", "--display", "--verbose=4", app],
      ["/usr/bin/xattr", "-dr", "com.apple.quarantine", app],
    ]);
  });

  it.each([
    ["seal_invalid", { seal: false }],
    ["wrong_bundle", { id: "dev.example.other" }],
    ["wrong_version", { version: "0.5.0" }],
    ["no_daemon", { daemon: false }],
    ["symlinks_lost", { frameworkSymlink: false }],
  ] as const)("still fails with %s and removes the staging folder", async (code, opts) => {
    const { stage } = await unsignedBuild();
    const dir = temp();
    const target = targetIn(dir);
    let err: unknown;
    try {
      await stage({ zipPath: join(dir, "u.zip"), version: "0.5.1", target, run: fakeTools(opts).run });
    } catch (e) {
      err = e;
    }
    expect((err as MacUpdateError).code).toBe(code);
    expect(existsSync(join(target.parent, ".ocw-update-0.5.1"))).toBe(false);
    expect(existsSync(target.app)).toBe(true);
  });

  it("refuses a seal without a code directory hash", async () => {
    const { swapMod } = await unsignedBuild();
    const run: RunTool = async (cmd, args) => {
      if (cmd === "/usr/bin/plutil")
        return { stdout: args[1] === "CFBundleIdentifier" ? "dev.ocw.desktop" : "0.5.1" };
      return { stdout: cmd === "/usr/bin/codesign" && args.includes("--display") ? "Signature=adhoc" : "" };
    };
    await expect(
      swapMod.assessMacApp("/Applications/OCW.app", "0.5.1", run, swapMod.UNSIGNED_PUBLISHER),
    ).rejects.toMatchObject({ code: "seal_invalid" });
  });

  it("an ordinary or protected build never selects the unsigned publisher", async () => {
    expect(swap.approvedMacPublisher()).not.toBe(swap.UNSIGNED_PUBLISHER);
  });
});
