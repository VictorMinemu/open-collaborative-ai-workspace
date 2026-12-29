// Which updater this platform gets, and how it is set up (07.13.1, D-01, D-02, ADR-0046). The classes are constructed
// here, explicitly, and never through electron-updater's stock getter: that one would pick the Squirrel-based macOS
// updater (which refuses every ad-hoc build and opens a loopback listener) or a package-manager updater that installs
// as root. Windows gets the NSIS updater, Linux the AppImage updater (only inside an AppImage), macOS the ad-hoc updater
// built by the caller (plan 04); everything else gets the release-page notice. Semgrep `ocw.desktop-updater-class`
// guards the rest of apps/desktop. The feed is set in code: the canonical GitHub releases, stable only, no downgrade.
// The loopback test feed exists only for unpackaged builds (the e2e test and development).
// ADR-0105: an unsigned GitHub release build (`UNSIGNED_RELEASE_BUILD`) gets the `unsigned` mode: the same feed, the
// same classes and request gate, sha512 from latest*.yml, without ADR-0084's signed release proof or Windows publisher.
// ADR-0109: the unsigned and test modes also follow the Staging channel when the person picks it (GitHub pre-releases
// tagged vX.Y.Z-staging.N, read through staging*.yml); the request gate then admits only those tags and that file.
// Still no downgrade. Only `channelSwitch` changes the channel; the protected mode stays on Stable.

import { accessSync, constants as fsConstants } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { AppImageUpdater, type BaseUpdater, NsisUpdater } from "electron-updater";
import type { UpdateFallbackReason, UpdaterLike } from "./app-update";
import {
  type AppImageTarget,
  type ImageDownload,
  publishAppImage,
  selectAppImage,
  selectImageDownload,
} from "./linux-release";
import {
  bindReleaseCache,
  PRODUCTION_RELEASE_TRUST,
  selectedReleaseCache,
  type VerifiedRelease,
  verifyReleaseFeed,
  verifyReleaseFile,
} from "./release-proof";
import { channelFile, isChannelTag, isChannelVersion, UpdateChannel } from "./update-channel";
import {
  checkDownloadedSignature,
  checkWindowsInstaller,
  WINDOWS_NATIVE,
  windowsPublisher,
} from "./windows-publisher";

const unpackaged = new WeakSet<UpdaterMode>();
const unsignedBuild = new WeakSet<UpdaterMode>();
const switches = new WeakMap<object, (channel: UpdateChannel) => boolean>();
const OWNER = "VictorMinemu";
const REPO = "open-collaborative-ai-workspace";

export type UpdaterMode =
  | { kind: "github" }
  | { kind: "unsigned" }
  | { kind: "test"; feedUrl: string; configPath: string; macTestApp: string | null }
  | { kind: "off"; reason: "not_release" | "dev" };

export type MacUpdaterResult =
  | { ok: true; updater: BaseUpdater }
  | {
      ok: false;
      reason: "dmg" | "translocated" | "unwritable" | "unwritable_outside_applications" | "not_bundle";
    };

export interface PlatformUpdater {
  updater: BaseUpdater | null;
  /** Why there is none (the release-page notice is shown instead); null when there is one. */
  fallback: UpdateFallbackReason | null;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Plain http on 127.0.0.1, localhost or [::1], without credentials: the e2e test's own fake release server. */
export function isLoopbackHttpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]") &&
    !url.username &&
    !url.password
  );
}

/**
 * A packaged build updates only when the release workflow built it (`RELEASE_BUILD`), so a local package or a fork
 * never replaces itself with the upstream release (Pitfall 7); the test variables are ignored when packaged. An
 * unsigned GitHub release build (`UNSIGNED_RELEASE_BUILD`, ADR-0105) updates in the unsigned mode; the protected flag
 * wins. An unpackaged build updates only against a loopback test feed with an absolute config path.
 */
export function updaterMode(opts: {
  isPackaged: boolean;
  releaseBuild: boolean;
  unsignedReleaseBuild?: boolean;
  env: Env;
}): UpdaterMode {
  if (opts.isPackaged) {
    if (opts.releaseBuild) return { kind: "github" };
    if (!opts.unsignedReleaseBuild) return { kind: "off", reason: "not_release" };
    const mode = Object.freeze({ kind: "unsigned" as const });
    unsignedBuild.add(mode);
    return mode;
  }
  const feedUrl = opts.env.OCW_DESKTOP_UPDATE_FEED;
  const configPath = opts.env.OCW_DESKTOP_UPDATE_CONFIG;
  if (!feedUrl || !isLoopbackHttpUrl(feedUrl) || !configPath || !isAbsolute(configPath))
    return { kind: "off", reason: "dev" };
  const testApp = opts.env.OCW_DESKTOP_UPDATE_TEST_APP;
  const mode = Object.freeze({
    kind: "test" as const,
    feedUrl,
    configPath,
    macTestApp: testApp && isAbsolute(testApp) ? testApp : null,
  });
  unpackaged.add(mode);
  return mode;
}

function configure(updater: BaseUpdater, mode: Exclude<UpdaterMode, { kind: "off" }>): void {
  // No logger: electron-updater logs installer, cache and AppImage paths (Pitfall 8).
  updater.logger = null;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  // Set after construction: the constructor turns pre-releases on for a pre-release version. `lockChannel` then
  // replaces both with the channel's own fixed values.
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  if (mode.kind === "github" || mode.kind === "unsigned") {
    updater.setFeedURL({ provider: "github", owner: OWNER, repo: REPO, releaseType: "release" });
    return;
  }
  updater.forceDevUpdateConfig = true;
  updater.updateConfigPath = mode.configPath;
  updater.disableDifferentialDownload = true;
  updater.setFeedURL({ provider: "generic", url: mode.feedUrl });
}

/** The updater owns a dedicated Electron session. Check every request,
 * including redirects, without attaching hooks to any renderer session. */
function restrictRequests(
  updater: BaseUpdater,
  mode: Exclude<UpdaterMode, { kind: "off" }>,
  platform: NodeJS.Platform,
  channel: () => UpdateChannel,
) {
  const root = `/${OWNER}/${REPO}/releases`;
  let selected: Selected | undefined;
  const permits = (value: string, method: string) => {
    if (method !== "GET" && method !== "HEAD") return false;
    const url = new URL(value);
    if (url.username || url.password || url.hash) return false;
    if (mode.kind === "test") return isLoopbackHttpUrl(value) && url.origin === new URL(mode.feedUrl).origin;
    if (url.protocol !== "https:" || url.port) return false;
    if (
      url.hostname === "release-assets.githubusercontent.com" ||
      url.hostname === "objects.githubusercontent.com"
    )
      return /^\/github-production-release-asset(?:-[a-z0-9]+)?\/[0-9]+\/[a-zA-Z0-9-]+$/.test(url.pathname);
    if (url.hostname !== "github.com") return false;
    const path = url.pathname;
    const download = `${root}/download/`;
    // ADR-0109: Stable reads /releases/latest; Staging picks its pre-release from the feed and never reads it.
    const current = channel();
    if (path === `${root}.atom`) return true;
    if (path === `${root}/latest`) return current === "stable";
    // GitHub answers /releases/latest with a redirect to that release's own page, and this gate sees redirects too.
    const page = `${root}/tag/`;
    if (path.startsWith(page)) return current === "stable" && isChannelTag(path.slice(page.length), current);
    if (!path.startsWith(download)) return false;
    const [tag, name, ...extra] = path.slice(download.length).split("/");
    if (extra.length || !tag || !isChannelTag(tag, current)) return false;
    return (
      name === channelFile(current, platform) ||
      (!!selected && tag === `v${selected.version}` && name === selected.name)
    );
  };
  updater.netSession.webRequest.onBeforeRequest(({ url, method }, respond) => {
    let allowed = false;
    try {
      allowed = permits(url, method);
    } catch {
      /* Refuse malformed requests without logging addresses. */
    }
    respond({ cancel: !allowed });
  });
  // Lock out native auto-download and both native quit-and-install paths.
  Object.defineProperties(updater, {
    autoDownload: { value: false, writable: false, configurable: false },
    autoInstallOnAppQuit: { value: false, writable: false, configurable: false },
    quitAndInstall: { value: () => {}, writable: false, configurable: false },
    setFeedURL: {
      value: () => {
        throw new Error("Update source already selected");
      },
      writable: false,
      configurable: false,
    },
  });
  return (release?: Selected) => {
    selected = release;
  };
}

/**
 * ADR-0109: electron-updater's GitHub provider reads `channel` and `allowPrerelease` on every check; Stable is
 * `null` / false (/releases/latest and latest*.yml, as before), Staging `staging` / true (the newest
 * vX.Y.Z-staging.N in the releases feed and its staging*.yml). Both become read-only views of the one value set
 * through the returned function, and `allowDowngrade` is false for good (electron-updater's own channel setter would
 * turn it on). The function also forgets any download selected under the other channel.
 */
function lockChannel(
  updater: BaseUpdater,
  initial: UpdateChannel,
  onSwitch: () => void,
): { current: () => UpdateChannel; select: (next: UpdateChannel) => boolean } {
  let current = initial;
  const locked = () => {
    throw new Error("Update channel is set only by the channel switch");
  };
  Object.defineProperties(updater, {
    channel: { get: () => (current === "staging" ? "staging" : null), set: locked, configurable: false },
    allowPrerelease: { get: () => current === "staging", set: locked, configurable: false },
    allowDowngrade: { value: false, writable: false, configurable: false },
  });
  return {
    current: () => current,
    select: (next) => {
      if (!UpdateChannel.safeParse(next).success) return false;
      current = next;
      onSwitch();
      return true;
    },
  };
}

/** The one release file the gate lets the updater download, after a check selected it. */
type Selected = { version: string; name: string | undefined };
const fromProof = (release: VerifiedRelease): Selected => ({
  version: release.version,
  name: release.files[0]?.name,
});

type Downloaded = { version: string; downloadedFile: string };

/** Bind the NSIS installer's own selection to the one accepted by the
 * independent release verifier. Its fresh-download callback does not run for
 * cache hits, so approval never depends on that callback having fired. */
class ProtectedNsisUpdater extends NsisUpdater {
  constructor() {
    super();
    this.disableWebInstaller = true;
    this.verifyUpdateCodeSignature = async (names, file) => {
      try {
        const publisher = windowsPublisher(WINDOWS_NATIVE.pin);
        if (!Array.isArray(names) || names.length !== 1 || names[0] !== publisher.name) throw new Error();
        await checkDownloadedSignature(file, publisher, WINDOWS_NATIVE.read);
        return null;
      } catch {
        return "Windows publisher verification failed";
      }
    };
  }

  cacheSelection() {
    return selectedReleaseCache(this.app.baseCachePath, this.installerPath, this.downloadedUpdateHelper);
  }
  selected(file: string, release: VerifiedRelease): boolean {
    const helper = this.downloadedUpdateHelper;
    const info = helper?.downloadedFileInfo;
    const asset = release.files[0];
    return (
      !!asset &&
      this.disableWebInstaller &&
      !this.installDirectory &&
      this.installerPath === file &&
      helper?.file === file &&
      helper.packageFile === null &&
      info?.isAdminRightsRequired === false &&
      info.fileName === asset.name &&
      info.sha512 === asset.sha512
    );
  }

  // Keep NSIS's standard per-user arguments. An OS refusal must never cause
  // a second launch by elevation helper or file association.
  protected override async spawnLog(...args: Parameters<NsisUpdater["spawnLog"]>) {
    if (args[0] !== this.installerPath) throw new Error("Windows installer refused");
    try {
      return await super.spawnLog(...args);
    } catch {
      throw new Error("Windows installer refused");
    }
  }
}

/** ADR-0105: an unsigned release's NSIS installer has no publisher to verify; sha512 from latest.yml stays checked
 * by electron-updater, and the web installer stays off. */
class UnsignedNsisUpdater extends NsisUpdater {
  constructor() {
    super();
    this.disableWebInstaller = true;
    this.verifyUpdateCodeSignature = async () => null;
  }
}

const INSTALLER: Partial<Record<NodeJS.Platform, string>> = {
  win32: ".exe",
  darwin: ".zip",
  linux: ".AppImage",
};
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

/** ADR-0105: the unsigned mode opens the download of the one installer the checked feed names (a plain release file
 * name under a tag of the current channel, ADR-0109), and nothing before a check. A fresh check forgets the earlier
 * selection. */
function selectUnsignedDownload(
  updater: BaseUpdater,
  platform: NodeJS.Platform,
  selectRequest: (release?: Selected) => void,
  channel: () => UpdateChannel,
) {
  const checked = updater.checkForUpdates.bind(updater);
  updater.checkForUpdates = async () => {
    selectRequest();
    const result = await checked();
    const info = result?.isUpdateAvailable ? result.updateInfo : undefined;
    const suffix = INSTALLER[platform];
    if (!info || !suffix || !isChannelVersion(info.version, channel())) return result;
    const names = (Array.isArray(info.files) ? info.files : [])
      .map((file) => file?.url)
      .filter(
        (url): url is string => typeof url === "string" && PLAIN_NAME.test(url) && url.endsWith(suffix),
      );
    if (names.length === 1) selectRequest({ version: info.version, name: names[0] });
    return result;
  };
}

/** Keep the pinned AppImage transport. Its normal installer unlinks first and
 * delegates a move to PATH. Publish only our remeasured, adjacent copy. */
class ProtectedAppImageUpdater extends AppImageUpdater {
  readonly target: AppImageTarget;
  private authorized?: { image: ImageDownload; current: () => boolean };
  constructor(target: AppImageTarget) {
    super();
    this.target = target;
  }
  cacheSelection() {
    return selectedReleaseCache(this.app.baseCachePath, this.installerPath, this.downloadedUpdateHelper);
  }
  selected(file: string, release: VerifiedRelease): boolean {
    const helper = this.downloadedUpdateHelper;
    const info = helper?.downloadedFileInfo;
    const asset = release.files[0];
    return (
      !!asset &&
      this.installerPath === file &&
      helper?.file === file &&
      helper.packageFile === null &&
      helper.cacheDirForPendingUpdate === dirname(file) &&
      helper.cacheDir === dirname(dirname(file)) &&
      this.app.baseCachePath === dirname(helper.cacheDir) &&
      info?.isAdminRightsRequired === false &&
      info.fileName === asset.name &&
      info.sha512 === asset.sha512
    );
  }
  prepareImage(file: string, release: VerifiedRelease) {
    if (!this.selected(file, release)) throw new Error("release verification failed");
    return selectImageDownload(this.target, this.app.baseCachePath, file, release);
  }
  authorize(image: ImageDownload, current: () => boolean) {
    this.authorized = { image, current };
  }
  protected override doInstall(options: Parameters<AppImageUpdater["doInstall"]>[0]) {
    const active = this.authorized;
    this.authorized = undefined;
    if (!active || options.isAdminRightsRequired || !active.current()) return false;
    const launch = (file: string) => {
      const env: NodeJS.ProcessEnv = { ...process.env, APPIMAGE_SILENT_INSTALL: "true" };
      delete env.APPIMAGE;
      delete env.APPDIR;
      delete env.APPIMAGE_EXIT_AFTER_INSTALL;
      return this.spawnLog(file, [], env);
    };
    return publishAppImage(active.image, active.current, options.isForceRunAfter ? launch : undefined);
  }
}

/** Keep the native updater and its event handlers. The controller calls this
 * instance's prepareDownloaded before announcing readiness, including on cache
 * hits. A fresh check cancels every earlier authorization. */
function requirePublisher(
  updater: BaseUpdater,
  platform: NodeJS.Platform,
  selectRequest: (release?: Selected) => void,
) {
  const windows = updater instanceof ProtectedNsisUpdater ? updater : undefined;
  const linux = updater instanceof ProtectedAppImageUpdater ? updater : undefined;
  const checked = updater.checkForUpdates.bind(updater);
  const download = updater.downloadUpdate.bind(updater);
  const install = updater.install.bind(updater);
  const guarded = updater as BaseUpdater &
    Pick<UpdaterLike, "prepareDownloaded" | "readyForInstall"> & {
      cacheSelection?: () => ReturnType<typeof selectedReleaseCache>;
    };
  const prepare = guarded.prepareDownloaded?.bind(updater);
  const denied = () => new Error("release verification failed");
  type Pending = { info: unknown; release: VerifiedRelease; delivery?: Promise<string[]>; staging?: boolean };
  let generation = 0;
  let pending: Pending | undefined;
  let ready: ((install: boolean) => boolean) | undefined;
  const authorize = (info: unknown) =>
    verifyReleaseFeed(
      info,
      {
        platform,
        arch: process.arch,
        currentVersion: updater.currentVersion.version,
      },
      PRODUCTION_RELEASE_TRUST,
    );

  updater.checkForUpdates = async () => {
    const current = ++generation;
    selectRequest();
    pending = undefined;
    ready = undefined;
    if (!PRODUCTION_RELEASE_TRUST.keys.length) throw denied();
    if (platform === "linux" && !linux?.target.current()) throw denied();
    if (platform === "win32") {
      if (!windows || process.arch !== "x64") throw denied();
      try {
        windowsPublisher(WINDOWS_NATIVE.pin);
      } catch {
        throw denied();
      }
    }
    const result = await checked();
    if (current !== generation || result?.downloadPromise) throw denied();
    if (result?.isUpdateAvailable) {
      pending = { info: result.updateInfo, release: authorize(result.updateInfo) };
      selectRequest(fromProof(pending.release));
    }
    return result;
  };
  updater.downloadUpdate = async (token) => {
    const next = pending;
    if (!next || next.delivery) throw denied();
    try {
      // The native event can fire before the downloader resolves, especially
      // on a cache hit. Bind the two reports before using either file.
      next.delivery = Promise.resolve().then(() => {
        if (pending !== next || JSON.stringify(authorize(next.info)) !== JSON.stringify(next.release))
          throw denied();
        return download(token);
      });
      return await next.delivery;
    } catch (error) {
      if (pending === next) {
        pending = undefined;
        ready = undefined;
      }
      throw windows ? denied() : error;
    }
  };
  guarded.prepareDownloaded = async (event: Downloaded) => {
    const next = pending;
    if (!next?.delivery || next.staging || event.version !== next.release.version) throw denied();
    next.staging = true;
    const file = event.downloadedFile;
    const paths = await next.delivery;
    if (pending !== next || paths.length !== 1 || paths[0] !== file) throw denied();
    const sameRelease = () => {
      try {
        return JSON.stringify(authorize(next.info)) === JSON.stringify(next.release);
      } catch {
        return false;
      }
    };
    if (!sameRelease()) throw denied();
    const cache = bindReleaseCache(() => guarded.cacheSelection?.() ?? null, file, next.release);
    const unchanged = await verifyReleaseFile(next.release, file).catch(() => {
      if (pending === next) cache.discard();
      throw denied();
    });
    let image: ImageDownload | undefined;
    if (linux) {
      try {
        image = linux.prepareImage(file, next.release);
      } catch {
        throw denied();
      }
    }
    const current = () =>
      sameRelease() &&
      cache.current() &&
      unchanged() &&
      (!windows || windows.selected(file, next.release)) &&
      (!linux || (!!image && image.current() && linux.selected(file, next.release)));
    if (pending !== next || !current()) throw denied();
    if (windows) {
      try {
        await checkDownloadedSignature(file, WINDOWS_NATIVE.pin, WINDOWS_NATIVE.read);
      } catch {
        throw denied();
      }
      if (pending !== next || !current()) throw denied();
    }
    await prepare?.(event);
    if (pending !== next || !current()) throw denied();
    pending = undefined;
    const staged = generation;
    ready = (install) => {
      if (staged !== generation || !current()) return false;
      if (!install) return true;
      if (!unchanged.final() || !current()) return false;
      if (linux && image) linux.authorize(image, () => staged === generation && current());
      if (!windows) return true;
      try {
        checkWindowsInstaller(file, next.release.files[0]!, WINDOWS_NATIVE.pin, WINDOWS_NATIVE.readSync);
        return staged === generation && current();
      } catch {
        return false;
      }
    };
  };
  guarded.readyForInstall = () => {
    try {
      if (ready?.(false)) return true;
    } catch {
      /* Re-evaluate with a new check on an unavailable cache. */
    }
    ready = undefined;
    return false;
  };
  updater.install = (...args) => {
    const allowed = ready;
    ready = undefined;
    return !!allowed?.(true) && install(...args);
  };
}

const defaultIsWritable = (path: string): boolean => {
  try {
    accessSync(path, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
};

/** The platform's one allowed updater, configured; or none and why. */
export function createPlatformUpdater(opts: {
  platform: NodeJS.Platform;
  env: Env;
  mode: UpdaterMode;
  createMac: () => MacUpdaterResult;
  /** Linux: whether this user may write a path (default `access(W_OK)`). */
  isWritable?: (path: string) => boolean;
  /** ADR-0109: the channel to start on (default stable); the protected mode is always stable. */
  channel?: UpdateChannel;
}): PlatformUpdater {
  const { mode } = opts;
  if (mode.kind === "off") return { updater: null, fallback: mode.reason };
  if (mode.kind === "unsigned" && !unsignedBuild.has(mode)) return { updater: null, fallback: "not_release" };
  if (mode.kind === "test" && !unpackaged.has(mode)) return { updater: null, fallback: "dev" };
  let updater: BaseUpdater;
  switch (opts.platform) {
    case "win32":
      updater =
        mode.kind === "github"
          ? new ProtectedNsisUpdater()
          : mode.kind === "unsigned"
            ? new UnsignedNsisUpdater()
            : new NsisUpdater();
      break;
    case "linux":
      // Outside an AppImage (the .deb) there is no self-install: the notice names the AppImage (D-06).
      if (!opts.env.APPIMAGE) return { updater: null, fallback: "deb" };
      {
        // Keep the release-page fallback when this user cannot replace the file.
        const isWritable = opts.isWritable ?? defaultIsWritable;
        const appImage = opts.env.APPIMAGE;
        if (!isWritable(dirname(appImage)) || !isWritable(appImage))
          return { updater: null, fallback: "unwritable" };
        if (mode.kind === "github") {
          const target = selectAppImage(opts.env, isWritable);
          if (!target) return { updater: null, fallback: "unwritable" };
          updater = new ProtectedAppImageUpdater(target);
        } else updater = new AppImageUpdater();
      }
      break;
    case "darwin": {
      const mac = opts.createMac();
      if (!mac.ok) return { updater: null, fallback: mac.reason };
      updater = mac.updater;
      break;
    }
    default:
      return { updater: null, fallback: "unsupported" };
  }
  configure(updater, mode);
  // ADR-0109: Staging releases carry no signed release proof, so the protected mode stays on Stable.
  const switchable = mode.kind !== "github";
  let forget = () => {};
  const channel = lockChannel(updater, switchable ? (opts.channel ?? "stable") : "stable", () => forget());
  const selectRequest = restrictRequests(updater, mode, opts.platform, channel.current);
  forget = () => selectRequest();
  if (switchable) switches.set(updater, channel.select);
  if (mode.kind === "github") {
    // Blockmaps are signed for release inspection. Do not consume an
    // unverified differential download in this client.
    updater.disableDifferentialDownload = true;
    requirePublisher(updater, opts.platform, selectRequest);
  } else if (mode.kind === "unsigned") {
    // Full downloads only, checked against latest*.yml's sha512; native install, started only by the controller.
    updater.disableDifferentialDownload = true;
    selectUnsignedDownload(updater, opts.platform, selectRequest, channel.current);
  } else {
    updater.install = () => false;
  }
  return { updater, fallback: null };
}

/**
 * ADR-0109: the one way to change a platform updater's channel (a fresh check then reads the new one); null for no
 * updater and for the protected mode, which stays on Stable. False for anything but `stable` or `staging`.
 */
export function channelSwitch(updater: unknown): ((channel: UpdateChannel) => boolean) | null {
  return (typeof updater === "object" && updater !== null && switches.get(updater)) || null;
}
