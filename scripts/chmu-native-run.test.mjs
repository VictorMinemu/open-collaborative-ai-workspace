import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  checkInstalled,
  checkPrerequisites,
  checkTargets,
  command,
  recordRun,
  releaseBoundary,
  scenarioSteps,
  screenProof,
  validateCaptures,
  verifyMobileRoot,
} from "./chmu-native-run.mjs";

const revision = "1".repeat(64);
const build = "2".repeat(64);
const uuid = "13D3F430-204E-4114-B3E1-936DBD3FA7A2";
const application = "dev.ocw.mobile.synthetic";
const name = "OCW739-58a7e319";
const tools = {
  platform: "darwin",
  node: "24.22.1",
  pnpm: "12.8.1",
  xcode: "27.2",
  pod: "1.16.2",
  java: "21.0.9",
  compile: 37,
  target: 36,
  buildTools: "36.0.0",
  androidPlatform: true,
  simulator: true,
  emulator: true,
};
const targets = {
  name,
  ios: uuid,
  android: "emulator-6972",
  devices: {
    devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-17-5": [
        { udid: uuid, name, isAvailable: true, state: "Booted" },
      ],
    },
  },
  connected: "List of devices attached\nemulator-6972\tdevice\n",
  avd: name,
  api: "34",
  qemu: "1",
  serial: "emulator-6972",
};
test("only the four pinned, two-platform journeys are callable", () => {
  for (const scenario of ["startup", "identity", "decisions", "notifications"])
    assert.equal(command(["--platform", "both", "--scenario", scenario]), scenario);
  for (const argv of [
    ["--platform", "ios", "--scenario", "startup"],
    ["--platform", "both", "--scenario", "publish"],
    ["--platform", "both", "--scenario", "startup", "--device", "phone"],
    [],
  ])
    assert.throws(() => command(argv));
});
test("rejects an unreviewed graph before consulting a device, requiring the activated exact manifest and lock review", () => {
  const manifest = readFileSync("apps/mobile/package.manifest.json", "utf8");
  let reviewed = 0;
  const verify = () => {
    reviewed++;
    throw Error("No approved native graph");
  };
  for (const active of [undefined, JSON.stringify({ ...JSON.parse(manifest), private: false })])
    assert.throws(() => verifyMobileRoot({ active, manifest, verify }));
  assert.equal(reviewed, 0);
  assert.throws(() => verifyMobileRoot({ active: manifest, manifest, verify }), /No approved native graph/);
  assert.equal(reviewed, 1);
});
test("refuses the missing compile platform and any lower Android target, unverified host or absent native toolchain", () => {
  checkPrerequisites(tools);
  for (const patch of [
    { compile: 36 },
    { target: 35 },
    { androidPlatform: false },
    { simulator: false },
    { emulator: false },
    { java: "8" },
    { node: "25.0.0" },
    { pod: "" },
    { xcode: "" },
    { buildTools: "" },
    { platform: "linux" },
  ])
    assert.throws(() => checkPrerequisites({ ...tools, ...patch }));
});
test("discovers only one private, named booted simulator and one explicitly selected synthetic emulator", () => {
  assert.deepEqual(checkTargets(targets), {
    ios: { id: uuid, runtime: "17.5" },
    android: { id: "emulator-6972", runtime: "34" },
  });
  const bad = [
    { name: "Phone" },
    { ios: "booted" },
    { android: "device" },
    { connected: targets.connected + "real\toffline\n" },
    { avd: "Personal" },
    { api: "27" },
    { qemu: "0" },
    { serial: "other" },
  ];
  for (const patch of bad) assert.throws(() => checkTargets({ ...targets, ...patch }));
  for (const edits of [{ isAvailable: false }, { state: "Shutdown" }, { name: "Personal" }]) {
    const copy = structuredClone(targets);
    Object.assign(Object.values(copy.devices.devices)[0][0], edits);
    assert.throws(() => checkTargets(copy));
  }
  const duplicate = structuredClone(targets);
  Object.values(duplicate.devices.devices)[0].push({ ...Object.values(duplicate.devices.devices)[0][0] });
  assert.throws(() => checkTargets(duplicate));
});
test("a JS bundle, different package, unrelated runtime process, or missing heading never proves installation", () => {
  const receipt = {
    application,
    build,
    installed: build,
    live: true,
    visible: "ocw.signed-out",
    native: true,
  };
  checkInstalled(receipt);
  for (const patch of [
    { application: "dev.ocw.mobile" },
    { build: "bundle" },
    { installed: revision },
    { live: false },
    { visible: "" },
    { native: false },
  ])
    assert.throws(() => checkInstalled({ ...receipt, ...patch }));
  for (const marker of ["OCWTestDeviceToken", "OCWNativeProbe", "OCWSyntheticDelivery"]) {
    assert.throws(() => releaseBoundary(Buffer.from("bundle" + marker)));
    assert.throws(() => releaseBoundary(Buffer.from("bundle" + marker, "utf16le")));
  }
  releaseBoundary(Buffer.from("ordinary production source"));
  assert.throws(() => releaseBoundary(Buffer.alloc(0)));
});
test("a native run needs every ordered positive platform and API check with fresh local measurements", () => {
  for (const key of ["startup", "identity", "decisions", "notifications"]) {
    const required = scenarioSteps(key);
    const rows = required.map(({ name, screen, api }, i) => ({ name, screen, api, sequence: i + 1 }));
    const run = { scenario: key, platform: "ios", revision, runtime: "17.5", build, rows };
    assert.deepEqual(recordRun(run), {
      platform: "ios",
      revision,
      runtime: "17.5",
      build,
      scenario: key,
      outcome: "passed",
    });
    for (const altered of [
      rows.slice(1),
      [...rows, rows[0]],
      rows.map((r, i) => (i ? r : { ...r, api: "skipped" })),
      rows.map((r, i) => (i ? r : { ...r, screen: "blank" })),
      rows.map((r, i) => (i ? r : { ...r, sequence: 0 })),
    ])
      assert.throws(() => recordRun({ ...run, rows: altered }));
  }
  assert.ok(scenarioSteps("identity").some((s) => s.name === "account-replaced"));
  assert.ok(scenarioSteps("decisions").some((s) => s.name === "hash-changed"));
  assert.ok(scenarioSteps("notifications").some((s) => s.name === "reinstalled"));
});
test("rejects blind screenshots and requires all fourteen individually reviewed, distinct captures on the same source", () => {
  assert.throws(() => screenProof(Buffer.from("test"), "ios"));
  assert.throws(() => validateCaptures([], revision));
  const candidate = {
    platform: "ios",
    build,
    revision,
    reviewed: true,
    action: "signed-out",
    sha256: "a".repeat(64),
  };
  assert.throws(() => validateCaptures([candidate, candidate], revision));
});

test("the inactive command stops before toolchain discovery, application build or workspace changes", async () => {
  const { run } = await import("./chmu-native-run.mjs");
  const before = readFileSync("pnpm-lock.yaml");
  const env = new Proxy(
    {},
    {
      get() {
        throw Error("Unexpected device or environment probe");
      },
    },
  );
  const { existsSync } = await import("node:fs");
  if (!existsSync("apps/mobile/package.json")) {
    await assert.rejects(run(["--platform", "both", "--scenario", "startup"], env), /inactive/);
  }
  assert.deepEqual(readFileSync("pnpm-lock.yaml"), before);
});
test("the native build plans have no implicit package install, generic booted selector, unsigned archive, network service or device fallback", async () => {
  const { buildCommands, toolEnvironment } = await import("./chmu-native-platforms.mjs");
  const plan = buildCommands("/private/fixture", uuid);
  assert.ok(plan.some((argv) => argv.includes("prebuild") && argv.includes("--no-install")));
  assert.ok(
    plan.some(
      (argv) =>
        argv.includes("xcodebuild") &&
        argv.includes("iphonesimulator") &&
        argv.includes("CODE_SIGNING_ALLOWED=NO") &&
        argv.includes("id=" + uuid),
    ),
  );
  assert.ok(plan.some((argv) => argv.includes(":app:assembleRelease") && argv.includes("--offline")));
  assert.ok(
    plan.every(
      (args) =>
        !args.some((arg) =>
          /^(?:booted|archive|publish|--device|--tunnel|--no-verify|--latest|--connected)$/u.test(arg),
        ),
    ),
  );
  const isolated = toolEnvironment("/private/fixture", {
    PATH: "/usr/bin",
    HOME: "/real",
    EXPO_TOKEN: "blocked",
    NODE_OPTIONS: "blocked",
    ADB_VENDOR_KEYS: "blocked",
    ANDROID_HOME: "/sdk",
    JAVA_HOME: "/java",
  });
  assert.equal(isolated.HOME, "/private/fixture/home");
  assert.equal(isolated.EXPO_OFFLINE, "1");
  assert.equal(isolated.EXPO_PUBLIC_OCW_ORIGIN, "https://127.0.0.1:6978");
  for (const name of ["EXPO_TOKEN", "ADB_VENDOR_KEYS", "NODE_OPTIONS"]) assert.ok(!(name in isolated));
});
test("only discovery and checked read-only device observations run before launch approval", async () => {
  const { devicePorts } = await import("./chmu-native-platforms.mjs");
  const { challenge, pairedObservation } = await import("./chmu-native-observe.mjs");
  const stack = {
    OCW_POSTGRES_PORT: "6987",
    OCW_REDIS_PORT: "6988",
    OCW_E2E_WEB_PORT: "6989",
    OCW_E2E_API_PORT: "6990",
    OCW_E2E_FAKE_PORT: "6991",
    OCW_E2E_STORAGE_PORT: "6992",
    OCW_E2E_SANDBOX_PORT: "6993",
    OCW_E2E_IMAP_PORT: "6994",
    OCW_E2E_SMTP_PORT: "6995",
    OCW_E2E_TEI_PORT: "6996",
  };
  devicePorts(stack, "emulator-6972");
  for (const target of ["emulator-5554", "phone", "emulator-6974", "emulator-6978", "emulator-6988"])
    assert.throws(() => devicePorts(stack, target));
  const step = scenarioSteps("identity")[0];
  const request = challenge(
    { revision, build, platform: "ios", scenario: "identity", run: "3".repeat(32) },
    1,
  );
  const observed = { ...request, observer: "native-accessibility", screen: step.screen, visible: 1 };
  const api = { ...request, observer: "local-api", state: step.api, checked: true };
  assert.deepEqual(pairedObservation(request, observed, api), { ...step, sequence: 1 });
  for (const patch of [
    { run: "4".repeat(32) },
    { screen: "ocw.sign-in" },
    { verified: false },
    { observer: "js-only" },
    { api: "skipped" },
    { payload: "forbidden" },
    { build: revision },
    { platform: "android" },
  ])
    assert.throws(() => pairedObservation(request, { ...observed, ...patch }, api));
});

test("a failed Android launch always releases only its own 6978 mapping, and the installed APK must match by digest", async () => {
  const { withLoopback, installedHash } = await import("./chmu-native-platforms.mjs");
  const path = "/data/app/~~p1/dev.ocw.mobile.synthetic-2/base.apk";
  assert.equal(installedHash(build + "  " + path, path), build);
  for (const hash of [
    build,
    build + "  /data/app/different/base.apk",
    build + "  " + path + "\n" + build + "  /other",
    "x".repeat(64) + "  " + path,
  ])
    assert.throws(() => installedHash(hash, path));
  const calls = [];
  const tools = { serial: (...args) => args, output: (...args) => calls.push(args) };
  const reject = () => {
    throw Error("Launch failed");
  };
  await assert.rejects(withLoopback("android", tools, reject), /Launch failed/);
  assert.deepEqual(calls, [
    ["reverse", "--no-rebind", "tcp:6978", "tcp:6978"],
    ["reverse", "--remove", "tcp:6978"],
  ]);
  await assert.rejects(withLoopback("ios", tools, reject), /Launch failed/);
  assert.equal(calls.length, 2);
  const busy = {
    ...tools,
    output: (...args) => {
      calls.push(args);
      throw Error("Busy");
    },
  };
  await assert.rejects(withLoopback("android", busy, reject), /Busy/);
  assert.equal(calls.length, 3);
});

test("the native fixture lands only in the private post-scan stage and cannot silently miss a changed source marker", async () => {
  const { proofSource } = await import("./chmu-native-build.mjs");
  const source = readFileSync("apps/mobile/src/platform.ts", "utf8");
  const staged = proofSource(source);
  assert.ok(staged.includes("OCWTestDeviceToken(os)"));
  assert.ok(!source.includes("OCWTestDeviceToken"));
  for (const bad of ["", source + source, staged]) assert.throws(() => proofSource(bad));
});

test("preflight identifies the inactive workspace and missing target without echoing arbitrary tool errors", async () => {
  const { safeFailure } = await import("./chmu-native-run.mjs");
  let problem;
  try {
    verifyMobileRoot({ active: undefined });
  } catch (error) {
    problem = error;
  }
  assert.match(safeFailure(problem), /inactive.*review/iu);
  try {
    checkPrerequisites({ ...tools, androidPlatform: false });
  } catch (error) {
    problem = error;
  }
  assert.match(safeFailure(problem), /Android.*37/u);
  for (const text of [
    "private /tmp/path",
    "Bearer something",
    "Android SDK platform 37 must already be installed: token",
  ]) {
    assert.equal(
      safeFailure(new Error(text)),
      "Native verification blocked. Check the protected input and target requirements.",
    );
  }
});
test("provider test paths are also denied after a minifier strips the test function name", () => {
  for (const marker of ["/__chmu/device/", "/__chmu/alert/"]) {
    for (const encoding of ["utf8", "utf16le"])
      assert.throws(() => releaseBoundary(Buffer.from(marker, encoding)));
  }
});

test("checks actual package metadata for both compiled targets before any installation", async () => {
  const { checkIosBundle, checkApk } = await import("./chmu-native-platforms.mjs");
  const info = {
    CFBundleIdentifier: application,
    CFBundleExecutable: "OCWTest",
    DTPlatformName: "iphonesimulator",
    MinimumOSVersion: "16.4",
  };
  checkIosBundle(info);
  for (const patch of [
    { CFBundleIdentifier: "dev.ocw.mobile" },
    { DTPlatformName: "iphoneos" },
    { MinimumOSVersion: "15.0" },
    { CFBundleExecutable: "other" },
  ])
    assert.throws(() => checkIosBundle({ ...info, ...patch }));
  const apk =
    "package: name='" +
    application +
    "' versionCode='1' compileSdkVersion='37' compileSdkVersionCodename='17'\n" +
    "sdkVersion:'26'\ntargetSdkVersion:'36'\napplication-label:'Tandem Test'";
  checkApk(apk);
  for (const changed of [
    apk.replace(".synthetic", ""),
    apk.replace("'37'", "'36'"),
    apk.replace("'36'", "'35'"),
    apk + "\napplication-debuggable",
    apk + "\ntargetSdkVersion:'37'",
    apk + "\npackage: name='other'",
    apk.split("\n")[0],
  ])
    assert.throws(() => checkApk(changed));
});

test("keeps native scratch, approval inputs and protected evidence isolated", async (t) => {
  const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, chmodSync, linkSync, symlinkSync } =
    await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { nativeFolder, reviewInput } = await import("./chmu-native-run.mjs");
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "chmu-private-")));
  t.after(() => rmSync(parent, { recursive: true }));
  const child = (name) => {
    const dir = join(parent, name);
    mkdirSync(dir, { mode: 0o700 });
    return dir;
  };
  const native = child("native"),
    evidence = child("evidence");
  const lookup = (root, proof) => nativeFolder({ OCW_CHMU_NATIVE_ROOT: root, OCW_CHMU_EVIDENCE_ROOT: proof });
  assert.equal(lookup(native, evidence), native);
  for (const [root, proof] of [
    [native, native],
    [parent, native],
    [native, parent],
    [child("evidence/nested"), evidence],
    [native, child("native/nested")],
  ])
    assert.throws(() => lookup(root, proof));
  const input = join(native, "approval.json");
  writeFileSync(input, "fixture", { mode: 0o600 });
  assert.equal(reviewInput(native, "approval.json"), "fixture");
  chmodSync(input, 0o644);
  assert.throws(() => reviewInput(native, "approval.json"));
  chmodSync(input, 0o600);
  symlinkSync(input, join(native, "graph.json"));
  assert.throws(() => reviewInput(native, "graph.json"));
  linkSync(input, join(native, "base-lock.yaml"));
  assert.throws(() => reviewInput(native, "approval.json"));
  assert.throws(() => reviewInput(native, "base-lock.yaml"));
});

test("a fresh startup never replaces an existing installation or accepts an unreadable inventory", async () => {
  const { checkFreshTarget } = await import("./chmu-native-platforms.mjs");
  const ios = '{\n "com.apple.settings" = { CFBundleIdentifier = "com.apple.settings"; };\n}';
  const android = "package:android\npackage:com.android.settings";
  checkFreshTarget("ios", ios);
  checkFreshTarget("android", android);
  for (const pkg of [application, "dev.ocw.mobile"]) {
    assert.throws(() => checkFreshTarget("ios", ios.replace("com.apple.settings", pkg)));
    assert.throws(() => checkFreshTarget("android", android + "\npackage:" + pkg));
  }
  for (const platform of ["ios", "android"]) {
    for (const failed of ["", "No connection", "{}", "package:other"])
      assert.throws(() => checkFreshTarget(platform, failed));
  }
});
