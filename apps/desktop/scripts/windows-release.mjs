// Protected Windows signing runs only on the approved x64 builder. The
// unsigned configuration remains a separate, non-publishable developer path.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { releaseLayout } from "../src/main/release-proof.ts";
import {
  checkWindowsChain,
  checkWindowsSignature,
  inspectWindowsSignature,
  PRODUCTION_WINDOWS_PUBLISHER,
  windowsPublisher,
} from "../src/main/windows-publisher.ts";
import { nativePackageFor } from "./release-provider.mjs";
import { verifyStandalone } from "./runtime-inputs.mjs";

const require = createRequire(import.meta.url);
const yaml = createRequire(require.resolve("electron-updater"))("js-yaml");
const digest = (data) => createHash("sha256").update(data).digest("hex");
const denied = () => new Error("Windows release refused");
function check(ok) {
  if (!ok) throw denied();
}
function protect(action) {
  try {
    return action();
  } catch {
    throw denied();
  }
}

// The reviewed signer adapter separately pins the local SignTool and the
// timestamp service. Neither the publisher callback nor the feed selects them.
function protectedWindows(target, publisher) {
  const { root, version, policy, publisher: native } = nativePackageFor(target);
  const { path, sha256, timestamp } = policy;
  check(process.platform === "win32" && process.arch === "x64");
  check(isAbsolute(path) && basename(path).toLowerCase() === "signtool.exe" && /^[0-9a-f]{64}$/.test(sha256));
  const url = new URL(timestamp);
  check(
    url.protocol === "https:" &&
      url.href === timestamp &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
  );
  const checkTool = () => {
    const stat = lstatSync(path);
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 64 * 1024 ** 2);
    check(realpathSync(path) === path && digest(readFileSync(path)) === sha256);
  };
  checkTool();
  const current = () => {
    check(nativePackageFor({ ...target, version }).publisher === native);
    checkTool();
  };
  return {
    root,
    version,
    inspect: inspectWindowsSignature,
    sign(file) {
      current();
      const args = ["sign", "/fd", "sha256", "/tr", timestamp, "/td", "sha256", "/n", publisher.name, file];
      check(native.sign(path, Object.freeze(args)) === undefined);
      current();
      // /tw turns a missing timestamp into a warning. A warning exits nonzero.
      execFileSync(path, ["verify", "/pa", "/all", "/tw", file], {
        stdio: "ignore",
        timeout: 120000,
        windowsHide: true,
      });
      current();
    },
  };
}

export function checkWindowsPublisher(value, pin) {
  protect(() => {
    const identity = windowsPublisher(pin);
    check(Array.isArray(value) && value.length === 1 && value[0] === identity.name);
  });
}

// Authenticode changes the checksum, certificate directory, optional padding
// and certificate table. Preserve the rest of the original image byte for byte,
// including any NSIS overlay. Large installers are read in bounded chunks.
function image(file, nsis = false) {
  const entry = lstatSync(file);
  check(
    entry.isFile() &&
      entry.nlink === 1 &&
      entry.size >= 256 &&
      entry.size <= 2 ** 32 &&
      realpathSync(file) === file,
  );
  const fd = openSync(file, "r");
  try {
    const stat = fstatSync(fd);
    check(stat.dev === entry.dev && stat.ino === entry.ino && stat.size === entry.size);
    const head = Buffer.alloc(Math.min(stat.size, 65536));
    check(readSync(fd, head, 0, head.length, 0) === head.length && head.readUInt16LE() === 0x5a4d);
    const pe = head.readUInt32LE(60);
    check(pe >= 64 && pe + 176 <= head.length && head.readUInt32LE(pe) === 0x4550);
    const machine = head.readUInt16LE(pe + 4);
    const magic = head.readUInt16LE(pe + 24);
    // NSIS itself can use an x86 bootstrap for the x64-only payload.
    check((machine === 0x8664 && magic === 0x20b) || (nsis && machine === 0x14c && magic === 0x10b));
    const directory = pe + 24 + (magic === 0x20b ? 112 : 96) + 32;
    const offset = head.readUInt32LE(directory);
    const length = head.readUInt32LE(directory + 4);
    check(
      (!offset && !length) ||
        (offset >= directory + 8 && offset % 8 === 0 && length >= 8 && offset + length === stat.size),
    );
    const end = offset || stat.size;
    const full = createHash("sha256");
    const content = createHash("sha256");
    const block = Buffer.alloc(Math.min(stat.size, 1024 * 1024));
    for (let at = 0; at < stat.size; at += block.length) {
      const n = Math.min(block.length, stat.size - at);
      check(readSync(fd, block, 0, n, at) === n);
      full.update(block.subarray(0, n));
      if (at === 0) {
        block.fill(0, pe + 24 + 64, pe + 24 + 68);
        block.fill(0, directory, directory + 8);
      }
      if (at < end) content.update(block.subarray(0, Math.min(n, end - at)));
    }
    content.update(Buffer.alloc((8 - (end % 8)) % 8));
    return { image: content.digest("hex"), sha256: full.digest("hex"), signed: !!length };
  } finally {
    closeSync(fd);
  }
}

function walkNative(root, visit) {
  check(lstatSync(root).isDirectory() && realpathSync(root) === root);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const file = join(root, entry.name);
    if (entry.isDirectory()) walkNative(file, visit);
    else {
      check(entry.isFile());
      if (/\.(exe|dll|node)$/i.test(entry.name)) visit(file);
    }
  }
}

export function inspectWindowsPackage(release, version) {
  protect(() => {
    const publisher = windowsPublisher();
    const root = join(release, "win-unpacked");
    const resources = join(root, "resources");
    const node = verifyStandalone(resources, "win32", "x64");
    const app = join(root, "OCW.exe");
    const checkout = join(resources, "daemon", "ocw-checkout.exe");
    const folders = join(resources, "daemon", "ocw-folders.exe");
    const installer = join(release, releaseLayout(version, "win32").primary);
    const seen = new Set();
    walkNative(root, (file) => {
      check(image(file).signed);
      if (file === node) {
        // The Node release is already signed and pinned byte for byte.
        checkWindowsChain(file);
        check(verifyStandalone(resources, "win32", "x64") === file);
      } else checkWindowsSignature(file, publisher);
      seen.add(file);
    });
    check(seen.has(node) && seen.has(app) && seen.has(checkout) && seen.has(folders));
    check(image(installer, true).signed);
    checkWindowsSignature(installer, publisher);
  });
}

export function windowsRelease({ platform, arch, release }, pin, boundary) {
  if (!release || platform !== "win32") return undefined;
  check(arch === "x64");
  const publisher = protect(() => windowsPublisher(boundary ? pin : PRODUCTION_WINDOWS_PUBLISHER));
  const native = boundary ?? protect(() => protectedWindows({ platform, arch }, publisher));
  const verify = (file) => checkWindowsSignature(file, publisher, native.inspect);
  function sign(file, nsis = false) {
    const before = image(file, nsis);
    native.sign(file, publisher);
    const after = image(file, nsis);
    check(after.signed && before.image === after.image);
    verify(file);
    check(after.sha256 === image(file, nsis).sha256);
    return after.sha256;
  }

  let checkoutHash;
  let foldersHash;
  // Called after the compiler and marker checks, before any helper is embedded
  // in the daemon or desktop. Source digests and protocol versions are retained.
  function signDesktopHelpers({ control, checkout, outDir, folderHelper }) {
    protect(() => {
      check(control.targets.length === 1);
      if (!boundary && checkout) check(outDir === join(native.root, "dist", "daemon"));
      const work = realpathSync(mkdtempSync(join(tmpdir(), "ocw-windows-sign-")));
      try {
        const update = (metadata, encoded, name) => {
          check(metadata.platform === "win32" && metadata.arch === "x64" && metadata.basename === name);
          const original = Buffer.from(encoded, "base64");
          check(
            original.length === metadata.bytes &&
              original.length <= 1048576 &&
              original.toString("base64") === encoded &&
              digest(original) === metadata.sha256,
          );
          const source = join(work, name);
          writeFileSync(source, original, { flag: "wx", mode: 0o600 });
          const hash = sign(source);
          const result = readFileSync(source);
          check(result.length <= 1048576 && digest(result) === hash);
          metadata.sha256 = hash;
          metadata.bytes = result.length;
          return result;
        };
        const row = control.targets[0];
        row.base64 = update(row, row.base64, "ocw-control.exe").toString("base64");
        if (checkout) {
          check(checkout.purpose === "desktop" && checkout.artifacts.length === 1 && !checkoutHash);
          const item = checkout.artifacts[0];
          const file = join(outDir, "ocw-checkout.exe");
          check(image(file).sha256 === item.metadata.sha256);
          const bytes = update(item.metadata, item.bytes, "ocw-checkout.exe");
          chmodSync(file, 0o600);
          writeFileSync(file, bytes);
          chmodSync(file, 0o500);
          checkoutHash = item.metadata.sha256;
          check(image(file).sha256 === checkoutHash);
          item.bytes = bytes.toString("base64");
        }
        // ADR-0107: the folder companion is signed once here and its metadata
        // follows the signed bytes. signNested verifies it, never re-signs it.
        if (folderHelper) {
          check(folderHelper.platform === "win32" && folderHelper.arch === "x64" && !foldersHash);
          const file = join(outDir, "ocw-folders.exe");
          const original = readFileSync(file);
          check(original.length <= 1048576 && digest(original) === folderHelper.sha256);
          const source = join(work, "ocw-folders.exe");
          writeFileSync(source, original, { flag: "wx", mode: 0o600 });
          const hash = sign(source);
          const signed = readFileSync(source);
          check(signed.length <= 1048576 && digest(signed) === hash);
          chmodSync(file, 0o600);
          writeFileSync(file, signed);
          chmodSync(file, 0o500);
          folderHelper.sha256 = foldersHash = hash;
          check(image(file).sha256 === foldersHash);
        }
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    });
  }

  function signNested(stage) {
    protect(() => {
      if (!boundary) check(stage === join(native.root, "dist", "daemon-stage"));
      const checkout = join(stage, "ocw-checkout.exe");
      const folders = join(stage, "ocw-folders.exe");
      let found = false;
      walkNative(stage, (file) => {
        if (file === checkout) {
          check(image(file).sha256 === checkoutHash);
          verify(file);
          found = true;
        } else if (file === folders) {
          check(!!foldersHash && image(file).sha256 === foldersHash);
          verify(file);
        } else sign(file);
      });
      check(found);
    });
  }

  let sealed;
  function configure(base, output, version) {
    if (!boundary) check(version === native.version && output === join(native.root, "release"));
    check(
      !sealed &&
        base.nsis.perMachine === false &&
        base.nsis.oneClick === true &&
        base.win.target.length === 1 &&
        base.win.target[0].target === "nsis" &&
        base.win.target[0].arch.length === 1 &&
        base.win.target[0].arch[0] === "x64" &&
        !base.win.azureSignOptions &&
        !base.win.signtoolOptions &&
        base.publish.every((feed) => !("publisherName" in feed)),
    );
    const root = join(output, "win-unpacked");
    const app = join(root, "OCW.exe");
    const installer = join(output, releaseLayout(version, "win32").primary);
    const uninstaller = installer.replace(/exe$/, "__uninstaller.exe");
    sealed = { app, installer };
    return {
      ...base,
      forceCodeSigning: true,
      nsis: { ...base.nsis, packElevateHelper: false, allowElevation: false },
      win: {
        ...base.win,
        signExecutable: true,
        verifyUpdateCodeSignature: true,
        signExts: [".dll", ".node"],
        signtoolOptions: {
          signingHashAlgorithms: ["sha256"],
          publisherName: [publisher.name],
          // The pinned builder invokes this on the temporary uninstaller
          // before embedding and deleting it. Refuse a missing callback.
          sign: async ({ path, hash }) =>
            protect(() => {
              check(hash === "sha256" && !sealed.setupHash);
              if (path === app) {
                check(!sealed.appHash);
                sealed.appHash = sign(path);
              } else if (path === uninstaller) {
                check(sealed.appHash && !sealed.uninstallHash);
                sealed.uninstallHash = sign(path, true);
              } else if (path === installer) {
                check(sealed.appHash && sealed.uninstallHash);
                sealed.setupHash = sign(path, true);
              } else {
                check(!sealed.uninstallHash && dirname(path) === root && /\.(dll|node|exe)$/i.test(path));
                sign(path);
              }
            }),
        },
      },
    };
  }
  function finish() {
    protect(() => {
      check(sealed?.appHash && sealed.uninstallHash && sealed.setupHash);
      verify(sealed.app);
      verify(sealed.installer);
      check(
        image(sealed.app).sha256 === sealed.appHash &&
          image(sealed.installer, true).sha256 === sealed.setupHash,
      );
    });
  }

  async function build(project) {
    try {
      check(process.platform === "win32" && process.arch === "x64");
      if (!boundary) check(realpathSync(project) === native.root);
      const { build, Platform, Arch } = require("electron-builder");
      const version = JSON.parse(readFileSync(join(project, "package.json"), "utf8")).version;
      const output = join(project, "release");
      const base = yaml.load(readFileSync(join(project, "electron-builder.yml"), "utf8"), {
        schema: yaml.JSON_SCHEMA,
      });
      const config = configure(base, output, version);
      await build({
        projectDir: project,
        targets: Platform.WINDOWS.createTarget(["nsis"], Arch.x64),
        config,
        publish: "never",
      });
      finish();
      const doc = yaml.load(
        readFileSync(join(output, "win-unpacked", "resources", "app-update.yml"), "utf8"),
        { schema: yaml.JSON_SCHEMA },
      );
      checkWindowsPublisher(doc.publisherName, publisher);
      inspectWindowsPackage(output, version);
    } catch {
      throw denied();
    }
  }
  return { signDesktopHelpers, signNested, configure, finish, build };
}
