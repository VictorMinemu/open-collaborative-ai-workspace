import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statfsSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { sourceRevision } from "./chmu-evidence.mjs";
import { fingerprint, protectedFile } from "./chmu-native-files.mjs";
import { releaseBoundary } from "./chmu-native-run.mjs";

const text = (file) => readFileSync(file, "utf8");
function copy(source, target) {
  const entry = lstatSync(source);
  if (entry.isDirectory()) {
    for (const name of readdirSync(source)) {
      if (
        name.startsWith(".") ||
        name === "node_modules" ||
        name.includes(".test.") ||
        name === "test-phone.ts"
      )
        continue;
      copy(join(source, name), join(target, name));
    }
    return;
  }
  assert.ok(entry.isFile() && entry.size <= 16 * 1024 * 1024);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  assert.ok(!existsSync(target));
  copyFileSync(source, target);
}
function stage(root) {
  const tree = join(root, "project");
  mkdirSync(tree, { mode: 0o700 });
  const app = join(tree, "apps/mobile");
  for (const path of [
    "package.json",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "packages/contracts/src",
    "packages/contracts/package.json",
    "apps/desktop/resources/icon.png",
    "apps/desktop/resources/tray/trayTemplate@2x.png",
    ...["src", "plugins", "modules", "app.config.ts", "index.ts", "App.tsx", "package.json"].map(
      (name) => "apps/mobile/" + name,
    ),
  ])
    copy(path, join(tree, path));
  for (const path of ["node_modules", "apps/mobile/node_modules", "packages/contracts/node_modules"]) {
    symlinkSync(realpathSync(path), join(tree, path), "dir");
  }
  return app;
}
export function proofSource(code) {
  const token = 'if (deployment !== "production") return null;';
  const returned = "return { device, listen };";
  const channel = 'if (!(await local) || (os === "android" && !(await androidChannel()))) return null;';
  const approved = token + "\n      " + channel;
  for (const marker of [approved, returned]) assert.equal(code.split(marker).length, 2);
  return (
    'import { OCWTestDeviceToken } from "./native-proof-token";\n' +
    'import { OCWSyntheticDelivery } from "./native-proof-delivery";\n' +
    code
      .replace(approved, channel + '\n      if (deployment !== "production") return OCWTestDeviceToken(os);')
      .replace(
        returned,
        'if (deployment === "sandbox") OCWSyntheticDelivery(os, Notifications, async () => (await device.permission()) === "granted");\n  ' +
          returned,
      )
  );
}
function scanExport(dir) {
  const walk = (folder) =>
    readdirSync(folder).flatMap((name) => {
      const path = join(folder, name);
      const entry = lstatSync(path);
      if (entry.isDirectory()) return walk(path);
      assert.ok(entry.isFile() && entry.size < 128 * 1024 * 1024);
      return [path];
    });
  const files = walk(dir);
  for (const os of ["ios", "android"]) {
    assert.ok(
      files.some((file) => relative(dir, file).split("/").includes(os) && /\.(?:hbc|js|bundle)$/u.test(file)),
    );
  }
  for (const file of files) if (lstatSync(file).size) releaseBoundary(readFileSync(file));
}
function stageFixtures(app) {
  const path = join(app, "src/platform.ts");
  writeFileSync(path, proofSource(text(path)));
  copy("e2e/native/token.fixture.ts", join(app, "src/native-proof-token.ts"));
  copy("e2e/native/notification.fixture.ts", join(app, "src/native-proof-delivery.ts"));
  assert.ok(text(join(app, "src/native-proof-token.ts")).includes("OCWTestDeviceToken"));
}

export async function iosFingerprint(bundle) {
  const hash = createHash("sha256");
  for (const name of ["Info.plist", "OCWTest", "main.jsbundle"]) {
    const file = join(bundle, name);
    hash.update(name + "\0" + (await fingerprint(file)) + "\0");
  }
  return hash.digest("hex");
}
async function inspect(root) {
  const ios = join(root, "DerivedData/Build/Products/Release-iphonesimulator/OCWTest.app");
  const android = join(root, "project/apps/mobile/android/app/build/outputs/apk/release/app-release.apk");
  for (const path of [ios, android]) assert.equal(realpathSync(path), path);
  return {
    ios: { bundle: ios, build: await iosFingerprint(ios) },
    android: { bundle: android, build: await fingerprint(android) },
  };
}
function validateDisk(dir, minGiB) {
  const free = statfsSync(dir);
  assert.ok(free.bavail * free.bsize >= minGiB * 1024 ** 3, "Insufficient space for a private native build");
}

export async function prepareBinaries({ root, revision, receipt, scenario }, tools, commands) {
  const record = join(root, "native-build.json");
  if (scenario !== "startup") {
    const binaries = await inspect(root);
    assert.deepEqual(JSON.parse(protectedFile(record).toString("utf8")), {
      revision,
      receipt,
      ios: binaries.ios.build,
      android: binaries.android.build,
    });
    return binaries;
  }
  assert.equal(sourceRevision(), revision);
  assert.ok(!existsSync(record));
  validateDisk(root, 9);
  const app = stage(root);
  const [release, prebuild, pods, ios, android] = commands;
  const build = (cwd, args, env = {}) => {
    assert.ok(relative(root, cwd).startsWith("project/"));
    validateDisk(root, 2);
    tools.invoke(args, { cwd, timeout: 30 * 60 * 1000, silent: true, env });
  };
  build(app, release, { EXPO_PUBLIC_OCW_VARIANT: "production", EXPO_PUBLIC_OCW_ORIGIN: "" });
  scanExport(join(root, "release-boundary"));
  stageFixtures(app);
  build(app, prebuild);
  const privateInputs = join(root, "offline");
  assert.equal(realpathSync(privateInputs), privateInputs);
  // Preserve the exact pre-reviewed native caches and locks. Never ask a
  // package manager to select versions or download a Gradle distribution.
  const podLock = join(privateInputs, "Podfile.lock");
  const gradle = realpathSync(join(privateInputs, "gradle/bin/gradle"));
  assert.equal(gradle, join(privateInputs, "gradle/bin/gradle"));
  const androidRoot = join(app, "android");
  const identity = JSON.parse(protectedFile(join(privateInputs, "fingerprints.json")).toString("utf8"));
  assert.deepEqual(identity, {
    revision,
    receipt,
    podLock: await fingerprint(podLock),
    gradle: await fingerprint(gradle),
    wrapper: await fingerprint(join(androidRoot, "gradle/wrapper/gradle-wrapper.properties")),
    verification: await fingerprint(join(privateInputs, "verification-metadata.xml")),
  });
  copy(podLock, join(app, "ios/Podfile.lock"));
  build(join(app, "ios"), pods);
  assert.equal(text(join(app, "ios/Pods/Manifest.lock")), text(podLock));
  build(join(app, "ios"), ios);
  const metadata = join(androidRoot, "gradle/verification-metadata.xml");
  copy(join(privateInputs, basename(metadata)), metadata);
  assert.equal(resolve(androidRoot, android[0]), join(androidRoot, "gradlew"));
  build(androidRoot, [gradle, ...android.slice(1), "--dependency-verification", "strict"]);
  assert.equal(sourceRevision(), revision);
  const binaries = await inspect(root);
  writeFileSync(
    record,
    JSON.stringify({ revision, receipt, ios: binaries.ios.build, android: binaries.android.build }) + "\n",
    { mode: 0o600, flag: "wx" },
  );
  return binaries;
}
