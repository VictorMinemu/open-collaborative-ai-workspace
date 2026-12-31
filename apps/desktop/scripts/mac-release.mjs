// The protected package command never discovers identities in user settings.
// Only a reviewed native provider can supply a signing context and submit a
// notary job. The standalone Node executable keeps its ADR-0082 signature.
import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { folderHelperMetadata } from "../../local-runtime/scripts/build-folders.mjs";
import { approvedMacTeam } from "../src/main/mac-swap.ts";
import { measureReleaseAsset, releaseLayout } from "../src/main/release-proof.ts";
import { writeResourceCopy } from "./package-security.mjs";
import { checkTargetInventory } from "./release-proof.mjs";
import { nativePackageFor } from "./release-provider.mjs";

const require = createRequire(import.meta.url);
const builder = createRequire(require.resolve("electron-builder"));
const { buildBlockMap } = builder("app-builder-lib/out/targets/blockmap/blockmap");
const plist = createRequire(builder.resolve("app-builder-lib"))("plist");
const yaml = createRequire(require.resolve("electron-updater"))("js-yaml");
const digest = (input) => createHash("sha256").update(input).digest("hex");
const refused = () => new Error("Mac release refused");
function check(value) {
  if (!value) throw refused();
}

const excluded = [
  "/Contents/Resources/daemon/ocw-folders$",
  "/Contents/Resources/daemon/ocw-checkout$",
  "/Contents/Resources/daemon/node_modules/@lydell/node-pty-darwin-(arm64|x64)/(pty\\.node|spawn-helper)$",
  "/Contents/Resources/runtime/node$",
];
// A directory-only target does not emit app-update.yml. Supply the same
// canonical provider and cache before the outer app is signed.
const updateSettings = {
  provider: "github",
  owner: "VictorMinemu",
  repo: "open-collaborative-ai-workspace",
  releaseType: "release",
  updaterCacheDirName: "@ocwdesktop-updater",
};
const updateBytes = Buffer.from(`${JSON.stringify(updateSettings)}\n`);
const jit = "com.apple.security.cs.allow-jit";
const audio = "com.apple.security.device.audio-input";

function readHelper(path) {
  const stat = lstatSync(path);
  check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 1024 * 1024);
  return readFileSync(path);
}

// The package entry and its in-process helper compiler both obtain this
// job's already approved publisher. Only the fixed build destinations can
// reach the native command adapter. No caller supplies tools or arguments.
export function productionMacRelease(target) {
  try {
    const { platform, arch, version } = target;
    const { publisher, policy, root, version: authorized } = nativePackageFor(target);
    check(
      version === authorized &&
        publisher.team === approvedMacTeam() &&
        publisher.identity === policy.identity,
    );
    const active = () => check(nativePackageFor({ platform, arch, version }).publisher === publisher);
    const mac = createMacRelease(target, {
      identity: publisher.identity,
      team: publisher.team,
      run(tool, args) {
        active();
        const result = publisher.run(tool, Object.freeze(args));
        check(typeof result === "string");
        return result;
      },
      async notarize(file) {
        active();
        const result = await publisher.notarize(file);
        active();
        return result;
      },
    });
    return Object.freeze({
      signDesktopHelpers(helpers) {
        active();
        if (helpers.checkout || helpers.outDir || helpers.folderHelper)
          check(
            helpers.outDir === join(root, "dist", "daemon") &&
              realpathSync(helpers.outDir) === helpers.outDir,
          );
        return mac.signDesktopHelpers(helpers);
      },
      signTerminal(dir) {
        active();
        check(dir === join(root, "dist", "daemon-stage") && realpathSync(dir) === dir);
        mac.signTerminal(dir);
      },
      checkHelpers(dir, manifest) {
        active();
        check(dir === join(root, "dist", "daemon-stage") && realpathSync(dir) === dir);
        mac.checkHelpers(dir, manifest);
      },
      builderConfig(work) {
        active();
        return mac.builderConfig(work);
      },
      finish(directory, inspect) {
        active();
        check(directory === join(root, "release") && realpathSync(directory) === directory);
        return mac.finish(directory, inspect);
      },
    });
  } catch {
    throw refused();
  }
}

// This is also exercised with an in-memory command recorder. No signer or
// submission implementation is available to ordinary builds or unit tests.
export function createMacRelease({ platform, arch, version }, provider) {
  const { identity, team, run, notarize } = provider ?? {};
  check(platform === "darwin" && arch === "arm64" && typeof team === "string" && /^[A-Z0-9]{10}$/.test(team));
  check(
    typeof identity === "string" &&
      /^Developer ID Application: [^\r\n\0]{1,128} \([A-Z0-9]{10}\)$/.test(identity) &&
      identity.endsWith(` (${team})`) &&
      typeof run === "function" &&
      typeof notarize === "function",
  );
  const layout = releaseLayout(version, platform);
  const signature = (file, kind) => {
    run("/usr/bin/codesign", [
      "--verify",
      ...(kind === "app" ? ["--deep"] : []),
      "--strict",
      "--all-architectures",
      file,
    ]);
    const details = run("/usr/bin/codesign", ["--display", "--verbose=4", file]);
    const lines = details.split(/\r?\n/);
    check(
      lines.includes(`Authority=${identity}`) &&
        lines.includes(`TeamIdentifier=${team}`) &&
        lines.some((line) => /^Timestamp=\S/.test(line)) &&
        (kind === "dmg" || lines.some((line) => /^CodeDirectory .*flags=.*\bruntime\b/.test(line))),
    );
  };
  function signHelper(file, name) {
    chmodSync(file, 0o700);
    run("/usr/bin/codesign", [
      "--force",
      "--sign",
      identity,
      "--timestamp",
      "--options",
      "runtime",
      "--identifier",
      `dev.ocw.runtime.${name}`,
      file,
    ]);
    const signed = readHelper(file);
    signature(file, "helper");
    chmodSync(file, name === "folders" ? 0o555 : 0o500);
    check(readHelper(file).equals(signed));
    return signed;
  }

  // Both the main process and daemon carry a signed control executable.
  // Re-embed the final bytes, lengths and digests before the JS is built.
  async function signDesktopHelpers({ control, checkout, outDir, folderHelper }) {
    const work = mkdtempSync(join(tmpdir(), "ocw-mac-helper-"));
    try {
      const valid = (meta) => meta?.platform === platform && meta.arch === arch && meta.protocol === 1;
      const controlRow = control.targets[0];
      check(
        control.purpose === "local" &&
          control.targets.length === 1 &&
          valid(controlRow) &&
          controlRow.basename === "ocw-control",
      );
      const raw = Buffer.from(controlRow.base64, "base64");
      check(raw.length === controlRow.bytes && raw.length <= 1048576 && digest(raw) === controlRow.sha256);
      const path = join(work, "ocw-control");
      writeFileSync(path, raw, { mode: 0o700, flag: "wx" });
      const signed = signHelper(path, "control");
      Object.assign(controlRow, {
        base64: signed.toString("base64"),
        bytes: signed.length,
        sha256: digest(signed),
      });
      if (!checkout && !outDir && !folderHelper) return;
      check(checkout.purpose === "desktop" && checkout.artifacts.length === 1 && valid(folderHelper));
      const record = checkout.artifacts[0];
      const checkoutPath = join(outDir, "ocw-checkout");
      const foldersPath = join(outDir, "ocw-folders");
      const initial = readHelper(checkoutPath);
      check(
        valid(record.metadata) &&
          record.metadata.basename === "ocw-checkout" &&
          record.metadata.bytes === initial.length &&
          record.metadata.sha256 === digest(initial) &&
          initial.toString("base64") === record.bytes &&
          digest(readHelper(foldersPath)) === folderHelper.sha256,
      );
      const binary = signHelper(checkoutPath, "checkout");
      record.bytes = binary.toString("base64");
      Object.assign(record.metadata, { bytes: binary.length, sha256: digest(binary) });
      signHelper(foldersPath, "folders");
      Object.assign(folderHelper, folderHelperMetadata(foldersPath, platform, arch));
    } catch {
      throw refused();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  // ADR-0203: the terminal component's native files, signed before the inventory records them.
  function signTerminal(dir) {
    const build = join(dir, "node_modules", "@lydell", `node-pty-${platform}-${arch}`);
    signHelper(join(build, "pty.node"), "terminal");
    signHelper(join(build, "spawn-helper"), "terminal-spawn");
  }

  function checkHelpers(dir, manifest) {
    const inventory = JSON.parse(manifest.toString());
    for (const kind of ["folders", "checkout"]) {
      const path = join(dir, `ocw-${kind}`);
      check(digest(readHelper(path)) === inventory[kind]);
      signature(path, "helper");
      check(digest(readHelper(path)) === inventory[kind]);
    }
  }

  function builderConfig(work) {
    const config = yaml.load(readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8"), {
      schema: yaml.JSON_SCHEMA,
    });
    check(
      config.appId === "dev.ocw.desktop" &&
        JSON.stringify(config.mac.signIgnore) === JSON.stringify(excluded),
    );
    const entitlements = fileURLToPath(new URL("../build/entitlements.mac.plist", import.meta.url));
    const permissions = plist.parse(readFileSync(entitlements, "utf8"));
    check(Object.keys(permissions).length === 2 && permissions[jit] === true && permissions[audio] === true);
    const entitlementsInherit = join(work, "entitlements.inherit.plist");
    writeFileSync(entitlementsInherit, plist.build({ [jit]: true }), { flag: "wx", mode: 0o600 });
    // The pinned builder signs its nested objects inside out. Its selector
    // omits the certificate prefix. Verify the complete identity on output.
    check(
      config.publish?.length === 1 &&
        !config.extraResources &&
        Object.entries(config.publish[0]).every(([name, value]) => updateSettings[name] === value) &&
        Object.keys(config.publish[0]).length === 4,
    );
    const from = join(work, "app-update.yml");
    writeFileSync(from, updateBytes, { flag: "wx", mode: 0o600 });
    config.extraResources = [{ from, to: "app-update.yml" }];
    config.forceCodeSigning = true;
    Object.assign(config.mac, {
      identity: identity.slice("Developer ID Application: ".length),
      target: [{ target: "dir", arch: ["arm64"] }],
      hardenedRuntime: true,
      strictVerify: true,
      preAutoEntitlements: false,
      entitlements,
      entitlementsInherit,
      additionalArguments: ["--timestamp"],
      notarize: false,
    });
    return config;
  }

  async function ticket(input, file, kind) {
    const source = lstatSync(input, { bigint: true });
    check(source.isFile() && source.nlink === 1n && source.size > 0n);
    check((await notarize(input)) === "Accepted");
    const current = lstatSync(input, { bigint: true });
    check(
      current.isFile() &&
        current.dev === source.dev &&
        current.ino === source.ino &&
        current.size === source.size &&
        current.mtimeNs === source.mtimeNs &&
        current.ctimeNs === source.ctimeNs,
    );
    run("/usr/bin/xcrun", ["stapler", "staple", file]);
    run("/usr/bin/xcrun", ["stapler", "validate", file]);
    signature(file, kind);
    const assess =
      kind === "app" ? ["--type", "execute"] : ["--type", "open", "--context", "context:primary-signature"];
    run("/usr/sbin/spctl", ["--assess", ...assess, file]);
  }

  // The ZIP submitted to the notary is disposable. Only the second ZIP,
  // formed after app stapling, can enter the independent release proof.
  async function finish(directory, inspect) {
    const work = mkdtempSync(join(tmpdir(), "ocw-mac-notary-"));
    try {
      const root = realpathSync(directory);
      checkTargetInventory(root, []);
      const app = join(root, "mac-arm64", "OCW.app");
      const resources = join(app, "Contents", "Resources");
      const [zip, dmg] = layout.payloads.map((name) => join(root, name));
      const checked = async () => {
        const result = await inspect();
        check(
          result.releaseBuild === true &&
            result.version === version &&
            /^[0-9a-f]{64}$/.test(result.sha256) &&
            /^[0-9a-f]{64}$/.test(result.executableSha256),
        );
        checkHelpers(join(resources, "daemon"), result.manifest);
        check(readHelper(join(resources, "app-update.yml")).equals(updateBytes));
        // inspectPackage checks the exact upstream Node and license pins.
        run("/usr/bin/codesign", [
          "--verify",
          "--strict",
          "--all-architectures",
          join(resources, "runtime", "node"),
        ]);
        signature(app, "app");
        return result;
      };
      const sealed = await checked();
      const verify = async () => {
        const now = await checked();
        check(
          now.manifest.equals(sealed.manifest) &&
            now.sha256 === sealed.sha256 &&
            now.executableSha256 === sealed.executableSha256,
        );
      };
      const archive = (file) => run("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, file]);
      const submission = join(work, "notary.zip");
      archive(submission);
      await ticket(submission, app, "app");
      await verify();
      checkTargetInventory(root, []);
      archive(zip);
      const measures = [];
      async function blockmap(file) {
        const measured = await measureReleaseAsset(file);
        const map = `${file}.blockmap`;
        const output = await buildBlockMap(file, "gzip", map);
        check(
          measured.unchanged() &&
            measured.asset.sha512 === output.sha512 &&
            measured.asset.size === output.size,
        );
        measures.push(measured, await measureReleaseAsset(map));
        return { url: measured.asset.name, sha512: measured.asset.sha512, size: measured.asset.size };
      }
      const primary = await blockmap(zip);
      run("/usr/bin/hdiutil", ["create", "-format", "UDZO", "-volname", "Tandem", "-srcfolder", app, dmg]);
      run("/usr/bin/codesign", [
        "--force",
        "--sign",
        identity,
        "--timestamp",
        "--identifier",
        "dev.ocw.desktop.dmg",
        dmg,
      ]);
      signature(dmg, "dmg");
      await ticket(dmg, dmg, "dmg");
      const manual = await blockmap(dmg);
      await verify();
      check(measures.every((item) => item.unchanged()));
      writeResourceCopy(root, platform, sealed);
      checkTargetInventory(root, layout.names);
      const feed = { version, files: [primary, manual], path: primary.url, sha512: primary.sha512 };
      writeFileSync(join(root, "latest-mac.yml"), `${JSON.stringify(feed)}\n`, { flag: "wx", mode: 0o600 });
    } catch {
      throw refused();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  return Object.freeze({ signDesktopHelpers, signTerminal, checkHelpers, builderConfig, finish });
}
