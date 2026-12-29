import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { UpdaterLike } from "./app-update";
import { appImage, manual } from "./testing-linux-release";

// Exercise the production factory with an in-memory native downloader.
type RequestGate = (
  input: { url: string; method: string },
  respond: (reply: { cancel: boolean }) => void,
) => void;
const updates = vi.hoisted(() => ({
  info: undefined as unknown,
  gate: undefined as RequestGate | undefined,
  path: "",
  cache: "",
  launch: vi.fn(async (_path: string) => true),
  admin: false,
  packageFile: null as null | string,
  fresh: false,
  prepare: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("electron-updater", () => {
  class FakeUpdater {
    kind = "base";
    quitAndInstall() {
      this.install(true, true);
    }
    netSession = {
      webRequest: {
        onBeforeRequest: (gate: RequestGate) => {
          updates.gate = gate;
        },
      },
    };
    cacheSelection() {
      const feed = updates.info as { path: string; sha512: string };
      const cacheDir = join(updates.cache, "@ocwdesktop-updater");
      return {
        base: updates.cache,
        cacheDir,
        pending: join(cacheDir, "pending"),
        file: updates.path,
        name: feed.path,
        sha512: feed.sha512,
      };
    }
    currentVersion = { version: "1.2.3" };
    checkForUpdates = vi.fn(async () => ({
      isUpdateAvailable: true,
      updateInfo: updates.info ?? { version: "1.2.4" },
    }));
    downloadUpdate = vi.fn(async () => [updates.path]);
    prepareDownloaded = updates.prepare;
    install = vi.fn((_isSilent = false, _isForceRunAfter = false) => true);
    logger: unknown = "console";
    autoDownload = true;
    autoInstallOnAppQuit = true;
    allowPrerelease = true;
    allowDowngrade = true;
    forceDevUpdateConfig = false;
    disableDifferentialDownload = false;
    configPath: string | null = null;
    feeds: unknown[] = [];
    set updateConfigPath(value: string | null) {
      this.configPath = value;
    }
    setFeedURL(options: unknown) {
      this.feeds.push(options);
    }
  }
  class NsisUpdater extends FakeUpdater {
    override kind = "nsis";
    get app() {
      return { baseCachePath: updates.cache };
    }
    verifyUpdateCodeSignature?: (publishers: string[], path: string) => Promise<string | null>;
    get installerPath() {
      return updates.path;
    }
    get downloadedUpdateHelper() {
      const feed = updates.info as { path: string; sha512: string };
      return {
        file: updates.path,
        packageFile: updates.packageFile,
        cacheDir: join(updates.cache, "@ocwdesktop-updater"),
        cacheDirForPendingUpdate: join(updates.cache, "@ocwdesktop-updater", "pending"),
        downloadedFileInfo: {
          fileName: feed.path,
          sha512: feed.sha512,
          isAdminRightsRequired: updates.admin,
        },
      };
    }
    override downloadUpdate = vi.fn(async () => {
      if (
        updates.fresh &&
        this.verifyUpdateCodeSignature &&
        (await this.verifyUpdateCodeSignature(["Synthetic Publisher"], updates.path))
      )
        throw new Error("release verification failed");
      return [updates.path];
    });
  }
  class AppImageUpdater extends FakeUpdater {
    override kind = "appimage";
    get installerPath() {
      return updates.path;
    }
    get app() {
      return { baseCachePath: updates.cache };
    }
    get downloadedUpdateHelper() {
      const feed = updates.info as { path: string; sha512: string };
      const cacheDir = join(updates.cache, "@ocwdesktop-updater");
      return {
        file: updates.path,
        packageFile: null,
        cacheDir,
        cacheDirForPendingUpdate: join(cacheDir, "pending"),
        downloadedFileInfo: { fileName: feed.path, sha512: feed.sha512, isAdminRightsRequired: false },
      };
    }
    doInstall(_opts: { isSilent: boolean; isForceRunAfter: boolean }) {
      return true;
    }
    override install = vi.fn((isSilent = false, isForceRunAfter = false) =>
      this.doInstall({ isSilent, isForceRunAfter }),
    );
    spawnLog = updates.launch;
    emit = vi.fn();
  }
  return { NsisUpdater, AppImageUpdater, FakeUpdater };
});

const { channelSwitch, createPlatformUpdater, isLoopbackHttpUrl, updaterMode } = await import(
  "./platform-updater"
);
const fakes = (await import("electron-updater")) as unknown as {
  FakeUpdater: new () => Record<string, unknown>;
};

type Mode = Parameters<typeof createPlatformUpdater>[0]["mode"];
const GITHUB: Mode = { kind: "github" };
const GITHUB_FEED = {
  provider: "github",
  owner: "VictorMinemu",
  repo: "open-collaborative-ai-workspace",
  releaseType: "release",
};
const noMac = () => {
  throw new Error("createMac must not run off macOS");
};

function expectConfigured(updater: unknown) {
  expect(updater).toMatchObject({
    logger: null,
    autoDownload: false,
    autoInstallOnAppQuit: false,
    allowPrerelease: false,
    allowDowngrade: false,
  });
}

const pin = { name: "Synthetic Publisher", certificateSha256: "ae".repeat(32) };
const trusted = {
  status: "Valid",
  signatureType: "Authenticode",
  publisherName: pin.name,
  certificateSha256: pin.certificateSha256,
  chainTrusted: true,
  timestampTrusted: true,
};

async function withDownload(
  platform: "win32" | "darwin" | "linux",
  run: (fixture: {
    create: () => UpdaterLike;
    source: string;
    native: ReturnType<typeof vi.fn>;
    read: ReturnType<typeof vi.fn<(file: string) => unknown>>;
    root: string;
    downloadedFile: string;
    event: { version: string; downloadedFile: string };
  }) => Promise<void>,
  options: {
    custom?: boolean;
    data?: Buffer;
    onWritable?: (root: string, downloadedFile: string) => void;
  } = {},
) {
  const verifier = await import("./release-proof");
  const { releaseLayout, encodeReleaseProof, releaseDigest } = verifier;

  const version = "1.2.4";
  const layout = releaseLayout(version, platform);
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ format: "der", type: "spki" });
  const keyId = createHash("sha256").update(der).digest("hex");
  const now = Date.now();
  const key = {
    role: "desktop-release",
    keyId,
    publicKey: der.toString("base64url"),
    targets: [`${platform}-${layout.arch}`],
    fromVersion: version,
    throughVersion: version,
    notBefore: now - 60_000,
    expiresAt: now + 120_000,
  };
  const data = platform === "linux" ? (options.data ?? appImage()) : Buffer.from("final");
  const files = layout.names.map((name, i) => {
    const bytes = platform === "linux" && i === 1 ? manual("amd64", version) : data;
    return { name, size: bytes.length, sha512: createHash("sha512").update(bytes).digest("base64") };
  });
  const manifest = {
    schema: 1,
    product: "dev.ocw.desktop",
    channel: "stable",
    algorithm: "Ed25519",
    keyId,
    platform,
    arch: layout.arch,
    version,
    issuedAt: now,
    expiresAt: now + 60_000,
    files,
  };
  const signature = sign(null, releaseDigest(manifest), pair.privateKey).toString("base64url");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-release-")));
  const source = join(root, options.custom ? "My OCW.AppImage" : "OCW-v1.2.3-linux-x86_64.AppImage");
  updates.cache = join(root, "cache");
  const pending = join(updates.cache, "@ocwdesktop-updater", "pending");
  const mount = join(root, "mounted");
  mkdirSync(pending, { recursive: true, mode: 0o700 });
  if (platform === "linux") {
    mkdirSync(mount, { mode: 0o700 });
    writeFileSync(join(mount, "ocw"), "synthetic");
    const previous = appImage();
    previous[127] = 1;
    writeFileSync(source, previous, { mode: 0o700 });
  }
  const downloadedFile = join(pending, layout.primary);
  const event = { version, downloadedFile };
  const feed = {
    version,
    tag: `v${version}`,
    path: layout.primary,
    sha512: files[0]!.sha512,
    files: layout.payloads.map((url, i) => ({ url, sha512: files[i]!.sha512, size: files[i]!.size })),
    ocwReleaseProof: encodeReleaseProof(manifest, signature),
  };
  const native = vi.fn(async () => {});
  // Substitute the pinned module exclusively in this isolated test graph.
  const publisher = await import("./windows-publisher");
  const read = vi.fn<(file: string) => unknown>(() => trusted);
  vi.resetModules();
  vi.doMock("./windows-publisher", () => ({
    ...publisher,
    WINDOWS_NATIVE: { pin, readSync: read, read: async (file: string) => read(file) },
  }));
  vi.doMock("./release-proof", () => ({
    ...verifier,
    PRODUCTION_RELEASE_TRUST: { keys: [key], revoked: [] },
  }));
  // Model the release target in this worker. No host mount or installed app is opened.
  vi.stubGlobal(
    "process",
    Object.create(process, {
      arch: { value: layout.arch },
      ...(platform === "linux"
        ? {
            env: { value: { APPIMAGE: source, APPDIR: mount } },
            execPath: { value: join(mount, "ocw") },
            platform: { value: "linux" },
          }
        : {}),
    }),
  );
  try {
    const factory = await import("./platform-updater");
    updates.info = feed;
    updates.prepare = native;
    updates.path = downloadedFile;
    const create = () => {
      const { updater } = factory.createPlatformUpdater({
        platform,
        env: platform === "linux" ? process.env : {},
        ...(options.onWritable
          ? {
              isWritable: () => {
                options.onWritable?.(root, downloadedFile);
                return true;
              },
            }
          : {}),
        mode: GITHUB,
        createMac: () => ({ ok: true, updater: new fakes.FakeUpdater() as never }),
      });
      return updater as UpdaterLike;
    };
    writeFileSync(downloadedFile, data, { mode: 0o700 });
    await run({ create, native, read, event, root, downloadedFile, source });
  } finally {
    updates.info = undefined;
    updates.gate = undefined;
    updates.prepare = undefined;
    updates.path = "";
    updates.cache = "";
    updates.launch.mockReset();
    updates.admin = false;
    updates.packageFile = null;
    updates.fresh = false;
    vi.unstubAllGlobals();
    vi.doUnmock("./windows-publisher");
    vi.doUnmock("./release-proof");
    vi.resetModules();
    rmSync(root, { recursive: true, force: true });
  }
}

describe("createPlatformUpdater (07.13.1 D-01, D-02)", () => {
  it("Windows gets the NSIS updater on the canonical GitHub feed", () => {
    const { updater, fallback } = createPlatformUpdater({
      platform: "win32",
      env: {},
      mode: GITHUB,
      createMac: noMac,
    });
    expect(fallback).toBeNull();
    expect(updater).toMatchObject({ kind: "nsis", feeds: [GITHUB_FEED] });
    expectConfigured(updater);
    // The controller takes it as is.
    const asController: UpdaterLike | null = updater;
    expect(asController).toBe(updater);
  });

  it("cannot download or install a packaged release from a mutable feed without independent proof", async () => {
    const { updater } = createPlatformUpdater({
      platform: "win32",
      env: { OCW_DESKTOP_UPDATE_FEED: "http://127.0.0.1:9123/" },
      mode: GITHUB,
      createMac: noMac,
    });
    expect(updater).toMatchObject({ feeds: [GITHUB_FEED], forceDevUpdateConfig: false });
    await expect(updater!.checkForUpdates()).rejects.toThrow("release verification failed");
    await expect(updater!.downloadUpdate()).rejects.toThrow("release verification failed");
    expect(updater!.install()).toBe(false);
  });
  it("refuses a fabricated test mode even when the URL is loopback", () => {
    expect(
      createPlatformUpdater({
        platform: "win32",
        env: {},
        createMac: noMac,
        mode: {
          kind: "test",
          feedUrl: "http://localhost:9123/",
          configPath: "/tmp/fixture.yml",
          macTestApp: null,
        },
      }),
    ).toEqual({ updater: null, fallback: "dev" });
  });
  it("keeps requests inside the selected updater session and rejects alternate redirects", async () => {
    await withDownload("win32", async ({ create, event }) => {
      const updater = create();
      const allowed = (url: string, method = "GET") => {
        let result: boolean | undefined;
        updates.gate?.({ url, method }, ({ cancel }) => {
          result = !cancel;
        });
        return result;
      };
      const root = "https://github.com/VictorMinemu/open-collaborative-ai-workspace/releases";
      expect(allowed(`${root}.atom`)).toBe(true);
      expect(allowed(`${root}/latest`)).toBe(true);
      expect(allowed(`${root}/download/v1.2.4/latest.yml`)).toBe(true);
      await updater.checkForUpdates();
      const url = `${root}/download/v1.2.4/${basename(event.downloadedFile)}`;
      expect(allowed(url)).toBe(true);
      expect(
        allowed("https://release-assets.githubusercontent.com/github-production-release-asset/1/2?fixture=1"),
      ).toBe(true);
      for (const blocked of [
        url.replace("https:", "http:"),
        url.replace("v1.2.4/", "v1.2.5/"),
        url.replace("VictorMinemu", "Other"),
        `${url}.partial`,
        "https://example.invalid/update",
        "https://release-assets.githubusercontent.com/other",
      ]) {
        expect(allowed(blocked)).toBe(false);
      }
      expect(allowed(url, "POST")).toBe(false);
    });
  });

  it.each(["fresh", "cached", "resumed", "differential"] as const)(
    "accepts only complete reconstructed bytes and rejects an old result on a new updater (%s)",
    async (route) => {
      await withDownload("darwin", async ({ create, event, downloadedFile }) => {
        const updater = create();
        await updater.checkForUpdates();
        if (route === "fresh") {
          rmSync(downloadedFile);
          writeFileSync(downloadedFile, "final");
        }
        if (route === "resumed") {
          writeFileSync(downloadedFile, "fin");
          appendFileSync(downloadedFile, "al");
        }
        if (route === "differential") {
          const original = Buffer.from("first");
          Buffer.from("nal").copy(original, 2);
          writeFileSync(downloadedFile, original);
        }
        await updater.downloadUpdate();
        await updater.prepareDownloaded!(event);
        const reopened = create();
        await expect(reopened.prepareDownloaded!(event)).rejects.toThrow();
        expect(reopened.install()).toBe(false);
        expect(updater.install()).toBe(true);
      });
    },
  );

  it.each(["fresh", "cached", "resumed", "differential"] as const)(
    "checks final output and invalidates only its own rejected cache entry for %s data",
    async (route) => {
      await withDownload("darwin", async ({ create, event, downloadedFile, native }) => {
        const updater = create();
        const neighbor = join(dirname(downloadedFile), "other");
        writeFileSync(neighbor, "keep");
        await updater.checkForUpdates();
        // All four transports converge on the same completed file and event.
        if (route !== "cached") writeFileSync(downloadedFile, route === "fresh" ? "other" : "fin");
        await updater.downloadUpdate();
        if (route === "cached") writeFileSync(downloadedFile, "other");
        if (route === "differential") writeFileSync(downloadedFile, "finaX");
        await expect(updater.prepareDownloaded!(event)).rejects.toThrow();
        expect(existsSync(downloadedFile)).toBe(false);
        expect(readFileSync(neighbor, "utf8")).toBe("keep");
        expect(native).not.toHaveBeenCalled();
        expect(updater.install()).toBe(false);
      });
    },
  );

  it.each(["win32", "darwin", "linux"] as const)(
    "rejects a changed selection or metadata after ready on %s",
    async (platform) => {
      await withDownload(platform, async ({ create, event, root }) => {
        const updater = create();
        await updater.checkForUpdates();
        await updater.downloadUpdate();
        await updater.prepareDownloaded!(event);
        const feed = updates.info as { tag: string };
        const checked = updater as UpdaterLike & { readyForInstall: () => boolean };
        expect(checked.readyForInstall()).toBe(true);
        feed.tag = "v1.2.5";
        expect(checked.readyForInstall()).toBe(false);
        expect(updater.install()).toBe(false);
        feed.tag = "v1.2.4";
        expect(updater.install()).toBe(false);
        const next = create();
        await next.checkForUpdates();
        await next.downloadUpdate();
        await next.prepareDownloaded!(event);
        updates.cache = join(root, "other");
        expect(next.install()).toBe(false);
      });
    },
  );

  it("keeps the explicit downloader quit hook and automatic install disabled", async () => {
    await withDownload("darwin", async ({ create, event }) => {
      const updater = create() as UpdaterLike & { quitAndInstall: () => void; autoInstallOnAppQuit: boolean };
      await updater.checkForUpdates();
      await updater.downloadUpdate();
      await updater.prepareDownloaded!(event);
      updater.quitAndInstall();
      expect(Reflect.set(updater, "autoInstallOnAppQuit", true)).toBe(false);
      expect(updater.install(true, true)).toBe(true);
      expect(updater.install()).toBe(false);
    });
  });

  it("uses only final bytes from the checked download before native staging and install", async () => {
    await withDownload(
      process.arch === "arm64" ? "darwin" : "win32",
      async ({ create, native, event, root, downloadedFile }) => {
        const changed = create();
        await changed.checkForUpdates();
        await changed.downloadUpdate();
        writeFileSync(downloadedFile, "other");
        await expect(changed.prepareDownloaded!(event)).rejects.toThrow();
        expect(changed.install()).toBe(false);
        expect(native).not.toHaveBeenCalled();

        const swapped = create();
        writeFileSync(downloadedFile, "final");
        await swapped.checkForUpdates();
        updates.path = join(root, "unexpected");
        await swapped.downloadUpdate();
        await expect(swapped.prepareDownloaded!(event)).rejects.toThrow();
        expect(native).not.toHaveBeenCalled();
        expect(swapped.install()).toBe(false);

        const stale = create();
        await stale.checkForUpdates();
        const staleRequest = stale.downloadUpdate();
        const refresh = stale.checkForUpdates();
        await expect(staleRequest).rejects.toThrow("release verification failed");
        await refresh;
        expect(stale.install()).toBe(false);

        const valid = create();
        updates.path = downloadedFile;
        await valid.checkForUpdates();
        await valid.downloadUpdate();
        await valid.prepareDownloaded!(event);
        expect(native).toHaveBeenCalledTimes(1);
        expect(valid.install()).toBe(true);
        expect(valid.install()).toBe(false);

        await valid.checkForUpdates();
        await valid.downloadUpdate();
        await valid.prepareDownloaded!(event);
        writeFileSync(downloadedFile, "other");
        expect(valid.install()).toBe(false);
      },
    );
  });
  it.each(["cached", "fresh"] as const)(
    "rejects a %s installer signed by a different trusted publisher",
    async (delivery) => {
      await withDownload("win32", async ({ create, event, read, native }) => {
        updates.fresh = delivery === "fresh";
        read.mockReturnValue({ ...trusted, publisherName: "Other Publisher" });
        const updater = create();
        await updater.checkForUpdates();
        if (updates.fresh)
          await expect(updater.downloadUpdate()).rejects.toThrow(/^release verification failed$/);
        else {
          await updater.downloadUpdate();
          await expect(updater.prepareDownloaded!(event)).rejects.toThrow(/^release verification failed$/);
        }
        expect(updater.install()).toBe(false);
        expect(native).not.toHaveBeenCalled();
        expect(read).toHaveBeenCalled();
      });
    },
  );

  it.each(["missing-chain", "unsigned", "no-timestamp", "timeout", "changed", "new-selection"] as const)(
    "stops a cached Windows update on %s before staging",
    async (condition) => {
      await withDownload("win32", async ({ create, event, read, native, root }) => {
        const updater = create();
        await updater.checkForUpdates();
        await updater.downloadUpdate();
        if (condition === "missing-chain") read.mockReturnValue({ ...trusted, chainTrusted: false });
        if (condition === "unsigned") read.mockReturnValue({ ...trusted, status: "NotSigned" });
        if (condition === "no-timestamp") read.mockReturnValue({ ...trusted, timestampTrusted: false });
        if (condition === "timeout")
          read.mockImplementation(() => {
            throw Object.assign(new Error(root), { code: "ETIMEDOUT" });
          });
        if (condition === "changed")
          read.mockImplementation(() => {
            writeFileSync(event.downloadedFile, "other");
            return trusted;
          });
        if (condition === "new-selection")
          read.mockImplementation(() => {
            void updater.checkForUpdates();
            return trusted;
          });
        await expect(updater.prepareDownloaded!(event)).rejects.toThrow(/^release verification failed$/);
        expect(native).not.toHaveBeenCalled();
        expect(updater.install()).toBe(false);
      });
    },
  );

  it.each([
    "changed-publisher",
    "changed-path",
    "elevated",
    "extra-package",
    "changed-file",
    "timeout",
    "valid",
  ] as const)("checks the per-user Windows install immediately before execution (%s)", async (condition) => {
    await withDownload("win32", async ({ create, event, read, native, root }) => {
      updates.fresh = true;
      const updater = create();
      expect(updater).toMatchObject({ disableWebInstaller: true, disableDifferentialDownload: true });
      await updater.checkForUpdates();
      await updater.downloadUpdate();
      await updater.prepareDownloaded!(event);
      expect(native).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledTimes(2);
      if (condition === "changed-publisher")
        read.mockReturnValue({ ...trusted, certificateSha256: "af".repeat(32) });
      if (condition === "changed-path") updates.path = join(root, "another.exe");
      if (condition === "elevated") updates.admin = true;
      if (condition === "extra-package") updates.packageFile = join(root, "another.7z");
      if (condition === "changed-file") writeFileSync(event.downloadedFile, "other");
      if (condition === "timeout")
        read.mockImplementation(() => {
          throw new Error(root);
        });
      expect(updater.install(true, true)).toBe(condition === "valid");
      expect(updater.install()).toBe(false);
      if (condition === "valid") expect(read).toHaveBeenCalledTimes(3);
    });
  });

  it("does not allow the packaged configuration to nominate a new Windows identity", async () => {
    await withDownload("win32", async ({ create, event, read }) => {
      const updater = create() as UpdaterLike & {
        verifyUpdateCodeSignature(names: string[], file: string): Promise<string | null>;
      };
      for (const publishers of [[], ["*"], [pin.name, pin.name], ["Other"]]) {
        await expect(updater.verifyUpdateCodeSignature(publishers, event.downloadedFile)).resolves.toBe(
          "Windows publisher verification failed",
        );
      }
      expect(read).not.toHaveBeenCalled();
    });
  });

  it.each(["appimage", "custom", "stay-quit"] as const)(
    "publishes only the selected signed image and preserves its naming rule (%s)",
    async (scenario) => {
      await withDownload(
        "linux",
        async ({ create, event, source, root }) => {
          const updater = create();
          await updater.checkForUpdates();
          await updater.downloadUpdate();
          await updater.prepareDownloaded!(event);
          const next = scenario === "custom" ? source : join(root, basename(event.downloadedFile));
          expect(updater.install(true, scenario !== "stay-quit")).toBe(true);
          await Promise.resolve();
          expect(readFileSync(next)).toEqual(appImage());
          expect(existsSync(source)).toBe(scenario === "custom");
          expect(updates.launch).toHaveBeenCalledTimes(scenario === "stay-quit" ? 0 : 1);
          if (scenario !== "stay-quit") expect(updates.launch.mock.calls[0]?.[0]).toBe(next);
          expect(updater.install()).toBe(false);
        },
        { custom: scenario === "custom" },
      );
    },
  );
  it.each([
    "file",
    "parent",
    "changed-path",
    "symlink",
    "link-target",
    "cache",
    "helper",
    "occupied",
    "same-size",
  ] as const)("preserves the current Linux install if %s changes before quit", async (condition) => {
    await withDownload("linux", async ({ create, event, source, root, downloadedFile }) => {
      const old = readFileSync(source);
      const updater = create();
      await updater.checkForUpdates();
      await updater.downloadUpdate();
      await updater.prepareDownloaded!(event);
      const target = join(root, basename(downloadedFile));
      const retained = join(root, "retained");
      if (condition === "file") chmodSync(source, 0o500);
      if (condition === "parent") chmodSync(root, 0o500);
      if (condition === "changed-path") process.env.APPIMAGE = target;
      if (condition === "symlink") {
        renameSync(source, retained);
        symlinkSync(retained, source);
      }
      if (condition === "link-target") symlinkSync(source, target);
      if (condition === "cache") {
        renameSync(downloadedFile, retained);
        symlinkSync(retained, downloadedFile);
      }
      if (condition === "helper") updates.path = source;
      if (condition === "occupied") writeFileSync(target, "other");
      if (condition === "same-size") writeFileSync(downloadedFile, appImage(183));
      try {
        expect(updater.install(true, true)).toBe(false);
      } finally {
        chmodSync(root, 0o700);
      }
      expect(readFileSync(source)).toEqual(old);
      if (condition === "occupied") expect(readFileSync(target, "utf8")).toEqual("other");
      expect(updates.launch).not.toHaveBeenCalled();
    });
  });
  it.each(["deb", "bad-arch", "other-cache", "world-writable", "unsigned"] as const)(
    "refuses %s at the Linux download boundary",
    async (condition) => {
      await withDownload(
        "linux",
        async ({ create, event, root, downloadedFile, source }) => {
          const updater = create();
          const original = readFileSync(source);
          if (condition === "unsigned") {
            const { ocwReleaseProof: _, ...feed } = updates.info as {
              ocwReleaseProof: string;
              version: string;
            };
            updates.info = feed;
            await expect(updater.checkForUpdates()).rejects.toThrow();
          } else {
            await updater.checkForUpdates();
            if (condition === "other-cache") {
              updates.path = join(root, basename(downloadedFile));
              writeFileSync(updates.path, appImage(), { mode: 0o700 });
              event.downloadedFile = updates.path;
            }
            if (condition === "world-writable") chmodSync(dirname(downloadedFile), 0o777);
            await updater.downloadUpdate();
            await expect(updater.prepareDownloaded!(event)).rejects.toThrow(/^release verification failed$/);
          }
          expect(updater.install()).toBe(false);
          expect(readFileSync(source)).toEqual(original);
          expect(updates.launch).not.toHaveBeenCalled();
        },
        { data: condition === "deb" ? manual() : condition === "bad-arch" ? appImage(183) : appImage() },
      );
    },
  );

  it("refuses a changed AppImage cache during sibling staging", async () => {
    let changed = false;
    await withDownload(
      "linux",
      async ({ create, event, root, source }) => {
        const previous = readFileSync(source);
        const updater = create();
        await updater.checkForUpdates();
        await updater.downloadUpdate();
        await updater.prepareDownloaded!(event);
        expect(updater.install(true, true)).toBe(false);
        expect(changed).toBe(true);
        expect(readFileSync(source)).toEqual(previous);
        expect(existsSync(join(root, basename(event.downloadedFile)))).toBe(false);
        expect(readdirSync(root).some((name) => name.startsWith(".ocw-update-"))).toBe(false);
        expect(updates.launch).not.toHaveBeenCalled();
      },
      {
        onWritable(root, downloadedFile) {
          if (!changed && readdirSync(root).some((name) => name.startsWith(".ocw-update-"))) {
            changed = true;
            writeFileSync(downloadedFile, appImage(183));
          }
        },
      },
    );
  });

  it.each([false, true])("keeps the previous image on launch failure (renamed %s)", async (custom) => {
    await withDownload(
      "linux",
      async ({ create, event, root, source }) => {
        const previous = readFileSync(source);
        const updater = create();
        await updater.checkForUpdates();
        await updater.downloadUpdate();
        await updater.prepareDownloaded!(event);
        updates.launch.mockRejectedValueOnce(new Error("synthetic start failure"));
        updater.install(true, true);
        await vi.waitFor(() => expect(updates.launch).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(readFileSync(source)).toEqual(previous));
        expect(existsSync(join(root, basename(event.downloadedFile)))).toBe(false);
      },
      { custom },
    );
  });
  it.each(["relative", "symlink", "wrong-arch", "outside-mount", "override", "untrusted-folder"] as const)(
    "rejects an unsafe installed AppImage (%s) at discovery",
    async (condition) => {
      await withDownload("linux", async ({ root, source }) => {
        if (condition === "relative") process.env.APPIMAGE = basename(source);
        if (condition === "symlink") {
          renameSync(source, join(root, "old"));
          symlinkSync(join(root, "old"), source);
        }
        if (condition === "wrong-arch") writeFileSync(source, appImage(183));
        if (condition === "outside-mount") process.env.APPDIR = join(root, "unmounted");
        if (condition === "untrusted-folder") chmodSync(root, 0o777);
        const env =
          condition === "override" ? { ...process.env, APPIMAGE: join(root, "other.AppImage") } : process.env;
        expect(
          createPlatformUpdater({
            platform: "linux",
            env,
            mode: GITHUB,
            createMac: noMac,
            isWritable: () => true,
          }),
        ).toEqual({ updater: null, fallback: "unwritable" });
      });
    },
  );

  it("Linux gets the AppImage updater only with APPIMAGE set, else the .deb fallback", async () => {
    await withDownload("linux", async () => {
      const appImage = createPlatformUpdater({
        platform: "linux",
        env: process.env,
        mode: GITHUB,
        createMac: noMac,
        isWritable: () => true,
      });
      expect(appImage.fallback).toBeNull();
      expect(appImage.updater).toMatchObject({ kind: "appimage", feeds: [GITHUB_FEED] });
      expectConfigured(appImage.updater);
    });
    expect(createPlatformUpdater({ platform: "linux", env: {}, mode: GITHUB, createMac: noMac })).toEqual({
      updater: null,
      fallback: "deb",
    });
    expect(
      createPlatformUpdater({ platform: "linux", env: { APPIMAGE: "" }, mode: GITHUB, createMac: noMac }),
    ).toEqual({ updater: null, fallback: "deb" });
  });

  // Review WR-01: the AppImage updater replaces the file (unlink, rename), so an AppImage this user cannot replace
  // gets the release-page notice instead of a restart that closes the app for good.
  it("Linux: an AppImage whose folder or file this user cannot write gets the unwritable fallback", () => {
    const file = "/opt/OCW-v0.5.0-linux-x86_64.AppImage";
    for (const blocked of ["/opt", file]) {
      const isWritable = vi.fn((p: string) => p !== blocked);
      expect(
        createPlatformUpdater({
          platform: "linux",
          env: { APPIMAGE: file },
          mode: GITHUB,
          createMac: noMac,
          isWritable,
        }),
      ).toEqual({ updater: null, fallback: "unwritable" });
      expect(isWritable).toHaveBeenCalledWith(blocked);
    }
  });

  it("macOS gets the injected ad-hoc updater, configured the same way, or its refusal as the fallback", () => {
    const mac = new fakes.FakeUpdater();
    const createMac = vi.fn(() => ({ ok: true as const, updater: mac as never }));
    const built = createPlatformUpdater({ platform: "darwin", env: {}, mode: GITHUB, createMac });
    expect(createMac).toHaveBeenCalledTimes(1);
    expect(built.updater).toBe(mac);
    expect(built.fallback).toBeNull();
    expect(mac.feeds).toEqual([GITHUB_FEED]);
    expectConfigured(mac);
    for (const reason of ["dmg", "translocated", "unwritable", "not_bundle"] as const) {
      expect(
        createPlatformUpdater({
          platform: "darwin",
          env: {},
          mode: GITHUB,
          createMac: () => ({ ok: false, reason }),
        }),
      ).toEqual({ updater: null, fallback: reason });
    }
  });

  it("any other platform gets nothing", () => {
    expect(createPlatformUpdater({ platform: "freebsd", env: {}, mode: GITHUB, createMac: noMac })).toEqual({
      updater: null,
      fallback: "unsupported",
    });
  });

  it("an off mode builds nothing on any platform", () => {
    for (const reason of ["not_release", "dev"] as const) {
      for (const platform of ["win32", "linux", "darwin"] as const) {
        const createMac = vi.fn();
        expect(
          createPlatformUpdater({
            platform,
            env: { APPIMAGE: "/x.AppImage" },
            mode: { kind: "off", reason },
            createMac,
          }),
        ).toEqual({ updater: null, fallback: reason });
        expect(createMac).not.toHaveBeenCalled();
      }
    }
  });

  it("the test mode reads the given config and a loopback generic feed, full downloads only", () => {
    const { updater } = createPlatformUpdater({
      platform: "win32",
      env: {},
      mode: updaterMode({
        isPackaged: false,
        releaseBuild: false,
        env: {
          OCW_DESKTOP_UPDATE_FEED: "http://127.0.0.1:43123/",
          OCW_DESKTOP_UPDATE_CONFIG: "/tmp/ocw-e2e/app-update.yml",
        },
      }),
      createMac: noMac,
    });
    expect(updater).toMatchObject({
      forceDevUpdateConfig: true,
      configPath: "/tmp/ocw-e2e/app-update.yml",
      disableDifferentialDownload: true,
      feeds: [{ provider: "generic", url: "http://127.0.0.1:43123/" }],
    });
    expectConfigured(updater);
    expect(updater?.install()).toBe(false);
    let rejected = false;
    updates.gate?.({ url: "http://127.0.0.1:43124/latest.yml", method: "GET" }, ({ cancel }) => {
      rejected = cancel;
    });
    expect(rejected).toBe(true);
  });
});

describe("updaterMode (D-02, Pitfall 7)", () => {
  const testEnv = {
    OCW_DESKTOP_UPDATE_FEED: "http://127.0.0.1:43123/",
    OCW_DESKTOP_UPDATE_CONFIG: "/tmp/ocw-e2e/app-update.yml",
  };

  it("a packaged release build uses GitHub; a packaged local or fork build never updates, test variables or not", () => {
    expect(updaterMode({ isPackaged: true, releaseBuild: true, env: {} })).toEqual({ kind: "github" });
    expect(updaterMode({ isPackaged: true, releaseBuild: true, env: testEnv })).toEqual({ kind: "github" });
    expect(updaterMode({ isPackaged: true, releaseBuild: false, env: testEnv })).toEqual({
      kind: "off",
      reason: "not_release",
    });
  });

  it("unpackaged: the test feed only on loopback http with an absolute config, else off", () => {
    expect(updaterMode({ isPackaged: false, releaseBuild: false, env: testEnv })).toEqual({
      kind: "test",
      feedUrl: "http://127.0.0.1:43123/",
      configPath: "/tmp/ocw-e2e/app-update.yml",
      macTestApp: null,
    });
    expect(
      updaterMode({
        isPackaged: false,
        releaseBuild: true,
        env: { ...testEnv, OCW_DESKTOP_UPDATE_TEST_APP: "/tmp/ocw-e2e/OCW.app" },
      }),
    ).toMatchObject({ kind: "test", macTestApp: "/tmp/ocw-e2e/OCW.app" });
    expect(
      updaterMode({
        isPackaged: false,
        releaseBuild: false,
        env: { ...testEnv, OCW_DESKTOP_UPDATE_TEST_APP: "OCW.app" },
      }),
    ).toMatchObject({ kind: "test", macTestApp: null });
    const off = { kind: "off", reason: "dev" };
    expect(updaterMode({ isPackaged: false, releaseBuild: false, env: {} })).toEqual(off);
    for (const feed of [
      "https://example.com/",
      "http://10.0.0.1/",
      "http://user:pass@127.0.0.1:43123/",
      "http://127.0.0.1.example.com/",
      "file:///tmp/feed",
      "not a url",
    ]) {
      expect(
        updaterMode({
          isPackaged: false,
          releaseBuild: false,
          env: { ...testEnv, OCW_DESKTOP_UPDATE_FEED: feed },
        }),
      ).toEqual(off);
    }
    expect(
      updaterMode({
        isPackaged: false,
        releaseBuild: false,
        env: { ...testEnv, OCW_DESKTOP_UPDATE_CONFIG: "app-update.yml" },
      }),
    ).toEqual(off);
  });

  it("isLoopbackHttpUrl accepts http on 127.0.0.1, localhost and [::1] only", () => {
    for (const ok of ["http://127.0.0.1:1/", "http://localhost:8080/feed/", "http://[::1]:9/"]) {
      expect(isLoopbackHttpUrl(ok)).toBe(true);
    }
    for (const bad of [
      "https://127.0.0.1/",
      "http://127.0.0.2/",
      "http://a@localhost/",
      "http://localhost.evil/",
      "",
    ]) {
      expect(isLoopbackHttpUrl(bad)).toBe(false);
    }
  });
});

// ADR-0105: an unsigned GitHub release build (`OCW_UNSIGNED_RELEASE_BUILD=1`, release-unsigned.yml) updates like
// v0.6.8 did: the canonical GitHub feed, stable only, no downgrade, sha512 from latest*.yml, the ad-hoc macOS updater,
// NSIS without publisher verification, AppImage only inside an AppImage. Only ADR-0084's signed checks are skipped.
describe("unsigned release updates (ADR-0105)", () => {
  const unsigned = () =>
    updaterMode({ isPackaged: true, releaseBuild: false, unsignedReleaseBuild: true, env: {} });
  const root = "https://github.com/VictorMinemu/open-collaborative-ai-workspace/releases";
  const allowed = (url: string, method = "GET") => {
    let result: boolean | undefined;
    updates.gate?.({ url, method }, ({ cancel }) => {
      result = !cancel;
    });
    return result;
  };

  it("only a packaged unsigned release build selects the unsigned mode; the protected flag wins", () => {
    expect(unsigned()).toEqual({ kind: "unsigned" });
    expect(
      updaterMode({ isPackaged: true, releaseBuild: true, unsignedReleaseBuild: true, env: {} }),
    ).toEqual({ kind: "github" });
    expect(
      updaterMode({ isPackaged: true, releaseBuild: false, unsignedReleaseBuild: false, env: {} }),
    ).toEqual({ kind: "off", reason: "not_release" });
    expect(
      updaterMode({ isPackaged: false, releaseBuild: false, unsignedReleaseBuild: true, env: {} }),
    ).toEqual({ kind: "off", reason: "dev" });
  });

  it("refuses a fabricated unsigned mode", () => {
    for (const platform of ["win32", "linux", "darwin"] as const)
      expect(
        createPlatformUpdater({
          platform,
          env: { APPIMAGE: "/x.AppImage" },
          mode: { kind: "unsigned" },
          createMac: noMac,
          isWritable: () => true,
        }),
      ).toEqual({ updater: null, fallback: "not_release" });
  });

  it("Windows: NSIS on the canonical feed, no publisher check, checks and installs without release keys", async () => {
    updates.info = {
      version: "1.2.4",
      path: "OCW-v1.2.4-windows-x64-setup.exe",
      files: [{ url: "OCW-v1.2.4-windows-x64-setup.exe", sha512: "c2hh", size: 5 }],
    };
    try {
      const { updater, fallback } = createPlatformUpdater({
        platform: "win32",
        env: {},
        mode: unsigned(),
        createMac: noMac,
      });
      expect(fallback).toBeNull();
      expect(updater).toMatchObject({
        kind: "nsis",
        feeds: [GITHUB_FEED],
        disableDifferentialDownload: true,
      });
      expectConfigured(updater);
      const nsis = updater as unknown as {
        verifyUpdateCodeSignature: (names: string[], file: string) => Promise<string | null>;
        disableWebInstaller: boolean;
      };
      expect(await nsis.verifyUpdateCodeSignature(["Anyone"], "C:\\x.exe")).toBeNull();
      expect(nsis.disableWebInstaller).toBe(true);

      const file = `${root}/download/v1.2.4/OCW-v1.2.4-windows-x64-setup.exe`;
      expect(allowed(`${root}/latest`)).toBe(true);
      expect(allowed(`${root}/download/v1.2.4/latest.yml`)).toBe(true);
      expect(allowed(file)).toBe(false);
      await expect(updater!.checkForUpdates()).resolves.toMatchObject({ isUpdateAvailable: true });
      expect(allowed(file)).toBe(true);
      for (const blocked of [
        file.replace("https:", "http:"),
        file.replace("v1.2.4/", "v1.2.5/"),
        file.replace("VictorMinemu", "Other"),
        `${root}/download/v1.2.4-beta.1/latest.yml`,
        `${file}.blockmap`,
        "https://example.invalid/update",
      ])
        expect(allowed(blocked)).toBe(false);
      expect(allowed(file, "POST")).toBe(false);
      await expect(updater!.downloadUpdate()).resolves.toBeDefined();
      // Native install from quit only; no automatic or quit-time install path.
      expect(Reflect.set(updater!, "autoInstallOnAppQuit", true)).toBe(false);
      expect(updater!.install(true, true)).toBe(true);
    } finally {
      updates.info = undefined;
      updates.gate = undefined;
    }
  });

  it("Windows: a feed naming a file outside the release folder opens no download", async () => {
    updates.info = { version: "1.2.4", files: [{ url: "../x.exe", sha512: "c2hh", size: 5 }] };
    try {
      const { updater } = createPlatformUpdater({
        platform: "win32",
        env: {},
        mode: unsigned(),
        createMac: noMac,
      });
      await updater!.checkForUpdates();
      expect(allowed(`${root}/download/v1.2.4/x.exe`)).toBe(false);
      expect(allowed(`${root}/download/v1.2.4/../x.exe`)).toBe(false);
    } finally {
      updates.info = undefined;
      updates.gate = undefined;
    }
  });

  it("Linux: the plain AppImage updater inside an AppImage, else the .deb or unwritable fallback", () => {
    const appImage = createPlatformUpdater({
      platform: "linux",
      env: { APPIMAGE: "/home/u/OCW.AppImage" },
      mode: unsigned(),
      createMac: noMac,
      isWritable: () => true,
    });
    expect(appImage.fallback).toBeNull();
    expect(appImage.updater).toMatchObject({ kind: "appimage", feeds: [GITHUB_FEED] });
    expectConfigured(appImage.updater);
    expect(createPlatformUpdater({ platform: "linux", env: {}, mode: unsigned(), createMac: noMac })).toEqual(
      {
        updater: null,
        fallback: "deb",
      },
    );
    expect(
      createPlatformUpdater({
        platform: "linux",
        env: { APPIMAGE: "/opt/OCW.AppImage" },
        mode: unsigned(),
        createMac: noMac,
        isWritable: () => false,
      }),
    ).toEqual({ updater: null, fallback: "unwritable" });
  });

  it("macOS: the injected ad-hoc updater on the canonical feed, or its refusal", () => {
    const mac = new fakes.FakeUpdater();
    const built = createPlatformUpdater({
      platform: "darwin",
      env: {},
      mode: unsigned(),
      createMac: () => ({ ok: true, updater: mac as never }),
    });
    expect(built).toEqual({ updater: mac, fallback: null });
    expect(mac.feeds).toEqual([GITHUB_FEED]);
    expectConfigured(mac);
    expect(
      createPlatformUpdater({
        platform: "darwin",
        env: {},
        mode: unsigned(),
        createMac: () => ({ ok: false, reason: "dmg" }),
      }),
    ).toEqual({ updater: null, fallback: "dmg" });
  });

  it("the protected mode still refuses without release keys", async () => {
    const { updater } = createPlatformUpdater({ platform: "win32", env: {}, mode: GITHUB, createMac: noMac });
    await expect(updater!.checkForUpdates()).rejects.toThrow("release verification failed");
    expect(updater!.install()).toBe(false);
  });
});

// ADR-0109: the person picks Stable (unchanged) or Staging (GitHub pre-releases tagged vX.Y.Z-staging.N, with their own
// staging*.yml channel files). Each channel's gate admits its own tags and channel file only; no downgrade ever.
describe("update channels (ADR-0109)", () => {
  const unsigned = () =>
    updaterMode({ isPackaged: true, releaseBuild: false, unsignedReleaseBuild: true, env: {} });
  const root = "https://github.com/VictorMinemu/open-collaborative-ai-workspace/releases";
  const allowed = (url: string, method = "GET") => {
    let result: boolean | undefined;
    updates.gate?.({ url, method }, ({ cancel }) => {
      result = !cancel;
    });
    return result;
  };
  type Channelled = { channel: string | null; allowPrerelease: boolean; allowDowngrade: boolean };
  const state = (updater: unknown) => {
    const u = updater as Channelled;
    return { channel: u.channel, allowPrerelease: u.allowPrerelease, allowDowngrade: u.allowDowngrade };
  };
  const STABLE_STATE = { channel: null, allowPrerelease: false, allowDowngrade: false };
  const STAGING_STATE = { channel: "staging", allowPrerelease: true, allowDowngrade: false };
  const mac = () => {
    const updater = new fakes.FakeUpdater();
    return createPlatformUpdater({
      platform: "darwin",
      env: {},
      mode: unsigned(),
      channel: "staging",
      createMac: () => ({ ok: true, updater: updater as never }),
    });
  };

  it("defaults to stable: the feed, the gate and electron-updater's own settings are unchanged", () => {
    const { updater } = createPlatformUpdater({
      platform: "linux",
      env: { APPIMAGE: "/home/u/OCW.AppImage" },
      mode: unsigned(),
      createMac: noMac,
      isWritable: () => true,
    });
    expect(updater).toMatchObject({ feeds: [GITHUB_FEED] });
    expect(state(updater)).toEqual(STABLE_STATE);
    expect(allowed(`${root}/latest`)).toBe(true);
    expect(allowed(`${root}/download/v1.2.4/latest-linux.yml`)).toBe(true);
    for (const blocked of [
      `${root}/download/v1.2.4-staging.1/latest-linux.yml`,
      `${root}/download/v1.2.4-staging.1/staging-linux.yml`,
      `${root}/download/v1.2.4/staging-linux.yml`,
    ])
      expect(allowed(blocked)).toBe(false);
  });

  it("stable follows GitHub's redirect from /releases/latest to that release's page, and to no other", () => {
    const { updater } = createPlatformUpdater({
      platform: "linux",
      env: { APPIMAGE: "/home/u/OCW.AppImage" },
      mode: unsigned(),
      createMac: noMac,
      isWritable: () => true,
    });
    // `GET /releases/latest` answers 302 to this address, which names the release as JSON.
    expect(allowed(`${root}/tag/v1.2.4`)).toBe(true);
    for (const blocked of [
      `${root}/tag/v1.2.4-staging.1`,
      `${root}/tag/v1.2.4-beta.1`,
      `${root}/tag/1.2.4`,
      `${root}/tag/v1.2.4/x`,
      `${root}/tag/`,
      `${root.replace("VictorMinemu", "Other")}/tag/v1.2.4`,
    ])
      expect(allowed(blocked)).toBe(false);
    expect(allowed(`${root}/tag/v1.2.4`, "POST")).toBe(false);
    expect(channelSwitch(updater)!("staging")).toBe(true);
    expect(allowed(`${root}/tag/v1.2.4`)).toBe(false);
  });

  it("staging reads only staging tags and this platform's staging channel file, never /releases/latest", () => {
    const { updater } = mac();
    expect(updater).toMatchObject({ feeds: [GITHUB_FEED] });
    expect(state(updater)).toEqual(STAGING_STATE);
    expect(allowed(`${root}.atom`)).toBe(true);
    expect(allowed(`${root}/download/v1.2.4-staging.1/staging-mac.yml`)).toBe(true);
    expect(allowed(`${root}/download/v0.7.5-staging.12/staging-mac.yml`)).toBe(true);
    for (const blocked of [
      `${root}/latest`,
      `${root}/download/v1.2.4/latest-mac.yml`,
      `${root}/download/v1.2.4/staging-mac.yml`,
      `${root}/download/v1.2.4-staging.1/latest-mac.yml`,
      `${root}/download/v1.2.4-staging.1/staging.yml`,
      `${root}/download/v1.2.4-staging.1/staging-linux.yml`,
      `${root}/download/v1.2.4-beta.1/staging-mac.yml`,
      `${root}/download/v1.2.4-staging.01/staging-mac.yml`,
      `${root}/download/v1.2.4-staging.1.2/staging-mac.yml`,
      `${root}/download/v1.2.4-staging/staging-mac.yml`,
      `${root}/download/v1.2.4-staging.1/OCW-v1.2.4-staging.1-macos-arm64.zip`,
      `${root}/download/v1.2.4-staging.1/staging-mac.yml/x`,
      `${root.replace("VictorMinemu", "Other")}/download/v1.2.4-staging.1/staging-mac.yml`,
    ])
      expect(allowed(blocked)).toBe(false);
    expect(allowed(`${root}/download/v1.2.4-staging.1/staging-mac.yml`, "POST")).toBe(false);
  });

  it("staging opens the download of the one staging installer the checked feed names, and nothing stable", async () => {
    const version = "1.2.4-staging.2";
    const name = `OCW-v${version}-windows-x64-setup.exe`;
    updates.info = { version, path: name, files: [{ url: name, sha512: "c2hh", size: 5 }] };
    try {
      const { updater } = createPlatformUpdater({
        platform: "win32",
        env: {},
        mode: unsigned(),
        channel: "staging",
        createMac: noMac,
      });
      const file = `${root}/download/v${version}/${name}`;
      expect(allowed(file)).toBe(false);
      await updater!.checkForUpdates();
      expect(allowed(file)).toBe(true);
      expect(allowed(file.replace("staging.2", "staging.3"))).toBe(false);

      // A stable version in a staging answer (or the reverse) opens nothing.
      updates.info = {
        version: "1.2.4",
        path: "OCW-v1.2.4-windows-x64-setup.exe",
        files: [{ url: "OCW-v1.2.4-windows-x64-setup.exe", sha512: "c2hh", size: 5 }],
      };
      await updater!.checkForUpdates();
      expect(allowed(file)).toBe(false);
      expect(allowed(`${root}/download/v1.2.4/OCW-v1.2.4-windows-x64-setup.exe`)).toBe(false);
      expect(channelSwitch(updater)!("stable")).toBe(true);
      updates.info = { version, path: name, files: [{ url: name, sha512: "c2hh", size: 5 }] };
      await updater!.checkForUpdates();
      expect(allowed(file)).toBe(false);
    } finally {
      updates.info = undefined;
      updates.gate = undefined;
    }
  });

  it("switching changes the channel, the gate and drops an earlier selection; downgrade stays off", async () => {
    const name = "OCW-v1.2.4-windows-x64-setup.exe";
    updates.info = { version: "1.2.4", path: name, files: [{ url: name, sha512: "c2hh", size: 5 }] };
    try {
      const { updater } = createPlatformUpdater({
        platform: "win32",
        env: {},
        mode: unsigned(),
        createMac: noMac,
      });
      const select = channelSwitch(updater);
      expect(select).toBeTypeOf("function");
      await updater!.checkForUpdates();
      const file = `${root}/download/v1.2.4/${name}`;
      expect(allowed(file)).toBe(true);

      expect(select!("staging")).toBe(true);
      expect(state(updater)).toEqual(STAGING_STATE);
      expect(allowed(file)).toBe(false);
      expect(allowed(`${root}/latest`)).toBe(false);
      expect(allowed(`${root}/download/v1.2.4-staging.1/staging.yml`)).toBe(true);

      expect(select!("stable")).toBe(true);
      expect(state(updater)).toEqual(STABLE_STATE);
      expect(allowed(`${root}/latest`)).toBe(true);
      expect(allowed(`${root}/download/v1.2.4/latest.yml`)).toBe(true);
      expect(allowed(`${root}/download/v1.2.4-staging.1/staging.yml`)).toBe(false);

      expect(select!("beta" as never)).toBe(false);
      expect(state(updater)).toEqual(STABLE_STATE);
    } finally {
      updates.info = undefined;
      updates.gate = undefined;
    }
  });

  it("nothing but the switch changes the channel, pre-releases or downgrades", () => {
    const { updater } = mac();
    const u = updater as unknown as Record<string, unknown>;
    expect(() => {
      u.channel = "latest";
    }).toThrow();
    expect(() => {
      u.allowPrerelease = false;
    }).toThrow();
    expect(Reflect.set(u, "allowDowngrade", true)).toBe(false);
    expect(state(updater)).toEqual(STAGING_STATE);
  });

  it("a protected build stays on stable: no switch, a stored staging choice is ignored", async () => {
    const { updater } = createPlatformUpdater({
      platform: "win32",
      env: {},
      mode: GITHUB,
      channel: "staging",
      createMac: noMac,
    });
    expect(channelSwitch(updater)).toBeNull();
    expect(state(updater)).toEqual(STABLE_STATE);
    expect(allowed(`${root}/download/v1.2.4-staging.1/staging.yml`)).toBe(false);
    expect(channelSwitch(null)).toBeNull();
    expect(channelSwitch({})).toBeNull();
  });

  it("the unpackaged test feed can switch too (the e2e test's own loopback server)", () => {
    const { updater } = createPlatformUpdater({
      platform: "linux",
      env: { APPIMAGE: "/home/u/OCW.AppImage" },
      isWritable: () => true,
      mode: updaterMode({
        isPackaged: false,
        releaseBuild: false,
        env: {
          OCW_DESKTOP_UPDATE_FEED: "http://127.0.0.1:43123/",
          OCW_DESKTOP_UPDATE_CONFIG: "/tmp/ocw-e2e/app-update.yml",
        },
      }),
      channel: "staging",
      createMac: noMac,
    });
    expect(state(updater)).toEqual(STAGING_STATE);
    expect(channelSwitch(updater)!("stable")).toBe(true);
    expect(state(updater)).toEqual(STABLE_STATE);
  });
});
