// Only the guarded entry in chmu-native-run may reach these device operations.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statfsSync } from "node:fs";
import { connect } from "node:net";
import { isAbsolute, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkFixtureEndpoints, checkFixtureHost } from "../e2e/native/fixture-control.ts";
import { sourceRevision } from "./chmu-evidence.mjs";
import { iosFingerprint, prepareBinaries } from "./chmu-native-build.mjs";
import { directory, protectedFile, read, save } from "./chmu-native-files.mjs";
import {
  captureAction,
  challenge,
  initialObservation,
  measuredCapture,
  pairedObservation,
} from "./chmu-native-observe.mjs";
import {
  checkInstalled,
  checkPrerequisites,
  checkTargets,
  recordRun,
  requireAndroidPlatform,
  scenarioSteps,
} from "./chmu-native-run.mjs";

const app = "dev.ocw.mobile.synthetic";
const loopback = "127.0.0.1";
const server = 6970;
export function devicePorts(env, android) {
  assert.match(android, /^emulator-69\d[02468]$/u);
  const consolePort = Number(android.slice("emulator-".length));
  const allocated = [
    server,
    consolePort,
    consolePort + 1,
    6974,
    6978,
    6979,
    Number(env.OCW_POSTGRES_PORT),
    Number(env.OCW_REDIS_PORT),
    ...["WEB", "API", "FAKE", "STORAGE", "SANDBOX", "IMAP", "SMTP", "TEI"].map((k) =>
      Number(env["OCW_E2E_" + k + "_PORT"]),
    ),
  ];
  assert.ok(allocated.every((p) => Number.isInteger(p) && p >= 6900 && p < 7000));
  assert.equal(new Set(allocated).size, allocated.length);
}
export function toolEnvironment(root, env) {
  const home = join(root, "home");
  return {
    HOME: home,
    USERPROFILE: home,
    PATH: env.PATH,
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    TMPDIR: join(root, "temp"),
    ANDROID_HOME: env.ANDROID_HOME,
    ANDROID_SDK_ROOT: env.ANDROID_HOME,
    ANDROID_USER_HOME: join(home, ".android"),
    ANDROID_AVD_HOME: join(root, "avd"),
    JAVA_HOME: env.JAVA_HOME,
    GRADLE_USER_HOME: join(home, ".gradle"),
    COCOAPODS_DISABLE_STATS: "true",
    CI: "1",
    EXPO_NO_TELEMETRY: "1",
    EXPO_OFFLINE: "1",
    COREPACK_ENABLE_NETWORK: "0",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    npm_config_update_notifier: "false",
    EXPO_NO_DOTENV: "1",
    EXPO_PUBLIC_OCW_VARIANT: "sandbox",
    EXPO_PUBLIC_OCW_ORIGIN: "https://127.0.0.1:6978",
    GOMAXPROCS: "2",
    RAYON_NUM_THREADS: "1",
    CIRCLE_NODE_TOTAL: "1",
    npm_config_ignore_scripts: "true",
    pnpm_config_ignore_scripts: "true",
    npm_config_offline: "true",
  };
}
export function buildCommands(root, uuid) {
  const cli = join(process.cwd(), "apps/mobile/node_modules/expo/bin/cli");
  return [
    [
      process.execPath,
      cli,
      "export",
      "--platform",
      "all",
      "--output-dir",
      join(root, "release-boundary"),
      "--max-workers",
      "1",
    ],
    [process.execPath, cli, "prebuild", "--platform", "all", "--no-install"],
    ["pod", "install", "--deployment", "--no-repo-update"],
    [
      "/usr/bin/xcrun",
      "xcodebuild",
      "-workspace",
      "OCWTest.xcworkspace",
      "-scheme",
      "OCWTest",
      "-configuration",
      "Release",
      "-sdk",
      "iphonesimulator",
      "-destination",
      "id=" + uuid,
      "-derivedDataPath",
      join(root, "DerivedData"),
      "-disableAutomaticPackageResolution",
      "-jobs",
      "1",
      "CODE_SIGNING_ALLOWED=NO",
      "build",
    ],
    ["./gradlew", "--offline", "--no-daemon", "--max-workers=1", ":app:assembleRelease"],
  ];
}
function ownsLock() {
  // The isolated Bash runner uses shlock on macOS. Do not start a second contender.
  const lock = "/tmp/ocw-e2e.lock";
  const info = lstatSync(lock);
  assert.ok(info.isFile() && info.uid === process.getuid() && info.size <= 64);
  const holder = Number(readFileSync(lock, "utf8").trim());
  assert.ok(Number.isSafeInteger(holder) && holder > 1);
  let pid = process.ppid;
  for (let i = 0; i < 4 && pid > 1; i++) {
    if (pid === holder) return;
    pid = Number(execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim());
  }
  throw Error("Expected the isolated runner's machine lock");
}
async function mounted(port) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: loopback, port, timeout: 2500 });
    socket.once("error", reject);
    socket.once("timeout", () => {
      socket.destroy();
      reject(Error("No private listener"));
    });
    socket.once("connect", () => {
      socket.destroy();
      resolve();
    });
  });
}
function toolset(root, env) {
  const ios = env.OCW_CHMU_IOS_ID,
    android = env.OCW_CHMU_ANDROID_ID;
  const name = "OCW739-" + env.COMPOSE_PROJECT_NAME.slice("ocw-chmu-739-".length);
  devicePorts(env, android);
  assert.match(ios, /^[A-F0-9]{8}-(?:[A-F0-9]{4}-){3}[A-F0-9]{12}$/u);
  for (const variable of ["JAVA_HOME", "ANDROID_HOME"]) {
    assert.ok(isAbsolute(env[variable]) && lstatSync(realpathSync(env[variable])).isDirectory());
  }
  const sdk = realpathSync(env.ANDROID_HOME);
  const androidPlatform = existsSync(join(sdk, "platforms/android-37/android.jar"));
  requireAndroidPlatform(androidPlatform);
  const tools = env.OCW_CHMU_ANDROID_BUILD_TOOLS;
  assert.match(tools, /^3[67]\.\d+\.\d+$/u);
  const bin = join(sdk, "build-tools", tools);
  const set = directory(root, "simulators");
  for (const dir of ["home", "temp", "avd"]) directory(root, dir);
  const child = toolEnvironment(root, env);
  function invoke(
    args,
    { cwd = root, maxBuffer = 1024 * 1024, timeout = 30000, env: overrides = {}, silent = false } = {},
  ) {
    const [command, ...argv] = args;
    return execFileSync(command, argv, {
      cwd,
      timeout,
      maxBuffer,
      shell: false,
      env: { ...child, ...overrides },
      stdio: ["ignore", silent ? "ignore" : "pipe", "ignore"],
    });
  }
  const output = (...args) => invoke(args).toString("utf8").trim();
  const adb = (...args) => [join(sdk, "platform-tools/adb"), "-P", String(server), ...args];
  const serial = (...args) => adb("-s", android, ...args);
  const simulator = (...args) => ["/usr/bin/xcrun", "simctl", "--set", set, ...args];
  async function discover() {
    const version = output(join(env.JAVA_HOME, "bin/java"), "--version").split(/\s+/u)[1];
    checkPrerequisites({
      platform: process.platform,
      node: process.versions.node,
      pnpm: output("pnpm", "--version"),
      xcode: /Xcode (\d+[\d.]*)/u.exec(output("/usr/bin/xcrun", "xcodebuild", "-version"))?.[1],
      pod: output("pod", "--version"),
      java: version,
      compile: 37,
      target: 36,
      buildTools: tools,
      androidPlatform: androidPlatform && existsSync(join(bin, "aapt")),
      simulator: existsSync(output("/usr/bin/xcrun", "--find", "simctl")),
      emulator: existsSync(join(sdk, "emulator/emulator")),
    });
    await mounted(server);
    const connected = output(...adb("devices"));
    assert.equal(connected, "List of devices attached\n" + android + "\tdevice");
    const alias = output(...serial("emu", "avd", "name")).split(/\r?\n/)[0];
    assert.equal(alias, name);
    const avd = directory(join(root, "avd"), name + ".avd");
    assert.ok(relative(root, avd).startsWith("avd/"));
    const device = JSON.parse(output(...simulator("list", "devices", "available", "-j")));
    return checkTargets({
      name,
      ios,
      android,
      devices: device,
      connected,
      avd: alias,
      serial: output(...serial("get-serialno")),
      api: output(...serial("shell", "getprop", "ro.build.version.sdk")),
      qemu: output(...serial("shell", "getprop", "ro.kernel.qemu")),
    });
  }
  return { root, invoke, output, serial, simulator, discover, ios, android, bin, set };
}

export function installedHash(measured, path) {
  const match = /^([a-f0-9]{64}) {2}(.+)$/u.exec(measured);
  assert.equal(match?.[2], path);
  return match[1];
}

export async function withLoopback(platform, tools, run) {
  if (platform === "ios") return run();
  assert.equal(platform, "android");
  tools.output(...tools.serial("reverse", "--no-rebind", "tcp:6978", "tcp:6978"));
  try {
    return await run();
  } finally {
    tools.output(...tools.serial("reverse", "--remove", "tcp:6978"));
  }
}

const iosMetadata = {
  CFBundleIdentifier: app,
  CFBundleExecutable: "OCWTest",
  DTPlatformName: "iphonesimulator",
  MinimumOSVersion: "16.4",
};
export function checkIosBundle(info) {
  assert.deepEqual(info, iosMetadata);
}
export function checkApk(badging) {
  const lines = badging.split(/\r?\n/u);
  const header = lines[0];
  assert.deepEqual(
    lines.filter((line) => line.startsWith("package:")),
    [header],
  );
  assert.ok(header.startsWith("package: name='" + app + "' "));
  assert.deepEqual(header.match(/ compileSdkVersion='[^']*'/gu), [" compileSdkVersion='37'"]);
  assert.deepEqual(
    lines.filter((line) => line.startsWith("targetSdkVersion:")),
    ["targetSdkVersion:'36'"],
  );
  assert.ok(!lines.some((line) => line.startsWith("application-debuggable")));
}

// These inventories are read only after validating the private simulator set
// and emulator identity. Keep them in memory and refuse an existing app.
export function checkFreshTarget(platform, inventory) {
  assert.ok(!inventory.includes("dev.ocw.mobile"));
  if (platform === "ios") {
    assert.ok(
      inventory.startsWith("{") && inventory.endsWith("}") && inventory.includes("CFBundleIdentifier"),
    );
  } else {
    assert.equal(platform, "android");
    const packages = inventory.split(/\r?\n/u);
    assert.ok(
      packages.includes("package:android") && packages.every((line) => /^package:[\w.]+$/u.test(line)),
    );
  }
}
function fresh(platform, tools) {
  const { output, simulator, ios, serial } = tools;
  checkFreshTarget(
    platform,
    platform === "ios"
      ? output(...simulator("listapps", ios))
      : output(...serial("shell", "pm", "list", "packages")),
  );
}

async function installed(platform, tools, binary, startup) {
  const { output, serial, simulator, ios, bin, set } = tools;
  let executable;
  if (platform === "ios") {
    const plist = join(binary.bundle, "Info.plist");
    checkIosBundle(
      Object.fromEntries(
        Object.keys(iosMetadata).map((key) => [
          key,
          output("/usr/bin/plutil", "-extract", key, "raw", plist),
        ]),
      ),
    );
    if (startup) {
      fresh(platform, tools);
      output(...simulator("install", ios, binary.bundle));
    }
    const dir = realpathSync(output(...simulator("get_app_container", ios, app, "app")));
    assert.ok(relative(set, dir).startsWith(ios + "/"));
    executable = await iosFingerprint(dir);
    assert.equal(executable, binary.build);
    const result = output(...simulator("launch", "--terminate-running-process", ios, app));
    assert.match(result, /^dev\.ocw\.mobile\.synthetic: [1-9]\d+$/u);
  } else {
    checkApk(output(join(bin, "aapt"), "dump", "badging", binary.bundle));
    if (startup) {
      fresh(platform, tools);
      assert.match(output(...serial("install", "-t", binary.bundle)), /Success$/u);
    }
    const base = output(...serial("shell", "pm", "path", app));
    assert.match(base, /^package:\/data\/app\/[a-zA-Z0-9=._~/-]+\/base\.apk$/u);
    assert.ok(!base.includes(".."));
    const path = base.slice("package:".length);
    executable = installedHash(output(...serial("shell", "sha256sum", path)), path);
    assert.equal(executable, binary.build);
    if (!startup) output(...serial("shell", "am", "force-stop", app));
    assert.match(
      output(...serial("shell", "am", "start", "-W", "-n", app + "/.MainActivity")),
      /Status: ok/u,
    );
    assert.match(output(...serial("shell", "pidof", app)), /^[1-9]\d*$/u);
  }
  return executable;
}

async function readStep(path, expires) {
  while (!existsSync(path)) {
    if (Date.now() >= expires) throw Error("Incomplete protected native observation");
    await delay(500);
  }
  return read(path);
}

// The OS accessibility observer and the independent local workspace probe must
// agree for each step. The launcher cannot infer success from an install or a
// screen capture. Observations include no names, account fields, routes or tokens.
async function measure(context, platform, tools, target, binary, host) {
  const { scenario, revision, root, env } = context;
  const folder = join(root, "observations", platform + "-" + scenario);
  mkdirSync(folder, { mode: 0o700 });
  const { build } = binary;
  const binding = { revision, platform, scenario, build, run: randomBytes(16).toString("hex") };
  const steps = scenarioSteps(scenario);
  const rows = [],
    captures = [];
  const expires = Date.now() + 30 * 60_000;
  return withLoopback(platform, tools, async () => {
    const current = await installed(platform, tools, binary, scenario === "startup");
    save(join(folder, "run.json"), binding);
    const stepFiles = async (sequence) => {
      const prefix = join(folder, String(sequence).padStart(2, "0"));
      const request = challenge(binding, sequence);
      await host.step(request);
      save(prefix + "-request.json", request);
      return { prefix, request };
    };
    const initial = await stepFiles(0);
    const screen = initialObservation(initial.request, await readStep(initial.prefix + "-ui.json", expires));
    checkInstalled({
      application: app,
      installed: current,
      build,
      live: true,
      native: true,
      visible: screen,
    });
    for (const [index] of steps.entries()) {
      const { prefix, request } = await stepFiles(index + 1);
      const ui = await readStep(prefix + "-ui.json", expires);
      const api = await readStep(prefix + "-api.json", expires);
      rows.push(pairedObservation(request, ui, api));
      host.verifyStep();
      if (captureAction(request)) {
        const proof = await readStep(prefix + "-capture.json", expires);
        const png = protectedFile(prefix + ".png", 16 * 1024 * 1024);
        captures.push(measuredCapture(request, proof, png));
      }
    }
    assert.equal(sourceRevision(), revision);
    const again = await tools.discover();
    assert.deepEqual(again[platform], target);
    const record = recordRun({ platform, revision, scenario, build, runtime: target.runtime, rows });
    save(join(folder, "measurement.json"), { binding, runtime: target.runtime, rows, captures });
    save(join(env.OCW_CHMU_EVIDENCE_ROOT, platform + "-" + scenario + ".json"), record);
    return record;
  });
}
export async function performNative(context) {
  const { root, env, scenario } = context;
  assert.equal(process.platform, "darwin");
  ownsLock();
  checkFixtureHost(env);
  checkFixtureEndpoints(env);
  assert.ok(!env.OCW_NATIVE_APNS && !env.OCW_NATIVE_FCM);
  assert.equal(env.OCW_MODEL_PROVIDER, "mock");
  const free = statfsSync(root);
  assert.ok(free.bavail * free.bsize >= 1887437 * 1024);
  directory(root, "observations");
  const tools = toolset(root, env);
  const targets = await tools.discover();
  if (scenario === "startup") {
    fresh("ios", tools);
    fresh("android", tools);
  }
  const offline = directory(root, "offline");
  const tls = {
    cert: protectedFile(join(offline, "loopback.crt")),
    key: protectedFile(join(offline, "loopback.key")),
  };
  const binaries = await prepareBinaries(context, tools, buildCommands(root, tools.ios));
  const { tsImport } = await import("tsx/esm/api");
  const { openNativeFixture } = await tsImport("../apps/api/src/testing-native-host.ts", import.meta.url);
  const host = await openNativeFixture(env, tls);
  try {
    const results = [];
    for (const platform of ["ios", "android"]) {
      ownsLock();
      assert.deepEqual(await tools.discover(), targets);
      results.push(await measure(context, platform, tools, targets[platform], binaries[platform], host));
    }
    return { scenario, platforms: results.map((r) => r.platform), revision: context.revision };
  } finally {
    await host.close();
  }
}
