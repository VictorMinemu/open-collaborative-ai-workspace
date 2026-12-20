import assert from "node:assert/strict";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { checkStack } from "./chmu-agent-gate.mjs";
import { checkWebEvidence, sourceRevision } from "./chmu-evidence.mjs";
import { protectedFile } from "./chmu-native-files.mjs";
import { verifyFrozen } from "./chmu-package-audit.mjs";

const application = "dev.ocw.mobile.synthetic";
const digest = /^[0-9a-f]{64}$/;
const platforms = ["ios", "android"];
const journeys = {
  startup: [
    ["blank-login", "signed-out", "anonymous"],
    ["focus-email", "email", "no-mutation"],
    ["dismiss-keyboard", "signed-out", "no-mutation"],
    ["no-implicit-permission", "signed-out", "no-registration"],
  ],
  identity: [
    ["login", "inbox", "mobile-owner"],
    ["renew", "inbox", "renewed"],
    ["independent-browser", "inbox", "browser-live"],
    ["background", "locked", "no-mutation"],
    ["resume", "inbox", "same-session"],
    ["offline-lock", "offline", "no-mutation"],
    ["reconnect", "inbox", "same-session"],
    ["expired", "revoked", "expired"],
    ["account-replaced", "inbox", "other-owner"],
    ["logout", "signed-out", "invalidated"],
    ["revoked", "revoked", "revoked"],
  ],
  decisions: [
    ["fresh-list", "inbox", "pending"],
    ["exact-effect", "approval-review", "same-hash"],
    ["scope", "confirm-review", "offered-scope"],
    ["one-vote", "decision-result", "one-approval"],
    ["duplicate", "stale", "one-approval"],
    ["reject", "decision-result", "one-denial"],
    ["card", "decision-result", "one-card-decision"],
    ["question", "decision-result", "one-answer"],
    ["answered-elsewhere", "stale", "one-answer"],
    ["hash-changed", "stale", "no-mutation"],
    ["scope-changed", "stale", "no-mutation"],
    ["quorum-changed", "stale", "no-mutation"],
    ["origin-changed", "stale", "no-mutation"],
    ["membership-lost", "stale", "no-mutation"],
    ["response-lost", "stale", "one-approval"],
    ["open-only", "open-only", "no-mutation"],
    ["hidden-pointer", "open-only", "private-review"],
    ["missing-connection", "open-only", "unlinked"],
    ["lost-before-submit", "offline", "no-mutation"],
    ["notice", "notice", "own-notice"],
    ["seen", "inbox", "seen"],
    ["snooze", "inbox", "snoozed"],
    ["done", "inbox", "done"],
  ],
  notifications: [
    ["off", "settings", "no-registration"],
    ["denied", "permission-denied", "no-registration"],
    ["missing-token", "alert-state", "no-registration"],
    ["granted", "alert-state", "registered"],
    ["other-installation", "alert-state", "two-installations"],
    ["rotated", "alert-state", "old-proof-rejected"],
    ["display", "generic-alert", "local-accepted"],
    ["foreground-tap", "inbox", "same-session"],
    ["background-tap", "inbox", "same-session"],
    ["cold-tap", "signed-out", "no-mutation"],
    ["switched-account-tap", "inbox", "other-owner"],
    ["duplicate-tap", "inbox", "no-mutation"],
    ["os-revoked", "permission-denied", "retired"],
    ["offline-sign-out", "signed-out", "retirement-pending"],
    ["reconnected", "inbox", "retired"],
    ["reinstalled", "signed-out", "no-registration"],
    ["disabled", "alert-state", "retired"],
    ["signed-out-tap", "signed-out", "invalidated"],
  ],
};
const captures = [
  "signed-out",
  "inbox",
  "generic-alert",
  "approval-review",
  "stale",
  "revoked",
  "permission-denied",
];
export function command(argv) {
  const [, , , scenario] = argv;
  assert.ok(Object.hasOwn(journeys, scenario));
  assert.deepEqual(argv, ["--platform", "both", "--scenario", scenario]);
  return scenario;
}

const failures = new WeakMap();
function requireInput(condition, message) {
  if (condition) return;
  const error = new Error(message);
  failures.set(error, message);
  throw error;
}
// A tool exception can contain a private path or process input. Emit only
// fixed prerequisite messages created by this module.
export function safeFailure(error) {
  return (
    failures.get(error) ?? "Native verification blocked. Check the protected input and target requirements."
  );
}
export function requireAndroidPlatform(present) {
  requireInput(present === true, "Android SDK platform 37 must already be installed.");
}
export function verifyMobileRoot({ active, manifest, verify }) {
  requireInput(active, "Native workspace is inactive. Complete the exact package review first.");
  assert.deepEqual(JSON.parse(active), JSON.parse(manifest));
  return verify();
}
export function checkPrerequisites(tools) {
  assert.equal(tools.platform, "darwin");
  assert.equal(tools.node, "24.22.1");
  assert.equal(tools.pnpm, "12.8.1");
  assert.match(tools.xcode, /^27\.(?:[2-9]|[1-9]\d+)(?:\.\d+)?$/u);
  assert.equal(tools.pod, "1.16.2");
  assert.match(tools.java, /^(?:17|21)(?:\.\d+){0,3}$/u);
  assert.equal(tools.compile, 37);
  assert.equal(tools.target, 36);
  requireAndroidPlatform(tools.androidPlatform);
  assert.match(tools.buildTools, /^(?:36|37)\.\d+\.\d+$/u);
  assert.ok(tools.simulator === true && tools.emulator === true);
}
export function checkTargets({ name, ios, android, devices, connected, avd, api, qemu, serial }) {
  assert.match(name, /^OCW739-[a-f0-9]{8,24}$/u);
  assert.match(ios, /^[A-F0-9]{8}-(?:[A-F0-9]{4}-){3}[A-F0-9]{12}$/u);
  assert.match(android, /^emulator-69\d[02468]$/u);
  const booted = Object.entries(devices.devices).flatMap(([system, rows]) =>
    rows
      .filter((row) => row.state === "Booted" || row.name === name || row.udid === ios)
      .map((row) => ({ system, ...row })),
  );
  assert.equal(booted.length, 1);
  const simulator = booted[0];
  assert.equal(simulator.name, name);
  assert.equal(simulator.udid, ios);
  assert.equal(simulator.state, "Booted");
  assert.equal(simulator.isAvailable, true);
  const runtime = /^com\.apple\.CoreSimulator\.SimRuntime\.iOS-((?:1[7-9]|2[0-9])-\d+(?:-\d+)?)$/u.exec(
    simulator.system,
  )?.[1];
  assert.ok(runtime);
  assert.equal(connected.trim(), "List of devices attached\n" + android + "\tdevice");
  assert.equal(avd, name);
  assert.equal(serial, android);
  assert.equal(qemu, "1");
  assert.match(api, /^3[4-7]$/u);
  return { ios: { id: ios, runtime: runtime.replaceAll("-", ".") }, android: { id: android, runtime: api } };
}
export function checkInstalled({ application: identifier, build, installed, live, visible, native }) {
  assert.equal(identifier, application);
  assert.match(build, digest);
  assert.equal(installed, build);
  assert.equal(live, true);
  assert.equal(native, true);
  assert.equal(visible, "ocw.signed-out");
}
export function releaseBoundary(bytes) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0);
  for (const marker of ["OCWTestDeviceToken", "OCWNativeProbe", "OCWSyntheticDelivery", "/__chmu/"])
    for (const encoding of ["utf8", "utf16le"])
      assert.equal(bytes.includes(Buffer.from(marker, encoding)), false);
}
export function scenarioSteps(scenario) {
  assert.ok(Object.hasOwn(journeys, scenario));
  return journeys[scenario].map(([name, screen, api]) => ({ name, screen: "ocw." + screen, api }));
}
export function recordRun({ platform, scenario, revision, build, runtime, rows }) {
  assert.ok(platforms.includes(platform));
  assert.match(build, digest);
  assert.match(revision, digest);
  assert.match(runtime, platform === "ios" ? /^\d{2}\.\d{1,2}(?:\.\d+)?$/ : /^3[4-7]$/);
  assert.deepEqual(
    rows,
    scenarioSteps(scenario).map((step, index) => ({ ...step, sequence: index + 1 })),
  );
  return { platform, revision, runtime, build, scenario, outcome: "passed" };
}
export { screenProof } from "./chmu-native-capture.mjs";
export function validateCaptures(rows, revision) {
  assert.match(revision, digest);
  assert.equal(rows.length, captures.length * 2);
  const missing = new Set(platforms.flatMap((p) => captures.map((a) => p + "/" + a)));
  const seen = new Set(),
    builds = new Map();
  for (const row of rows) {
    assert.equal(row.revision, revision);
    assert.match(row.build, digest);
    assert.match(row.sha256, digest);
    assert.equal(row.reviewed, true);
    assert.ok(missing.delete(row.platform + "/" + row.action) && !seen.has(row.sha256));
    seen.add(row.sha256);
    if (!builds.has(row.platform)) builds.set(row.platform, row.build);
    assert.equal(row.build, builds.get(row.platform));
  }
  assert.equal(missing.size, 0);
  assert.equal(new Set(builds.values()).size, 2);
}

export function nativeFolder(env) {
  const dir = env.OCW_CHMU_NATIVE_ROOT;
  assert.ok(dir && isAbsolute(dir) && realpathSync(dir) === dir);
  const info = lstatSync(dir);
  assert.ok(info.isDirectory() && (info.mode & 0o077) === 0 && info.uid === process.getuid());
  for (const other of [process.cwd(), realpathSync(env.OCW_CHMU_EVIDENCE_ROOT)]) {
    assert.ok(relative(other, dir).startsWith("../") && relative(dir, other).startsWith("../"));
  }
  return dir;
}

export function reviewInput(root, name) {
  assert.ok(["base-lock.yaml", "graph.json", "approval.json"].includes(name));
  return protectedFile(join(root, name), 8 * 1024 * 1024).toString("utf8");
}

function approvedInputs(root) {
  const read = (name) => reviewInput(root, name);
  const graph = JSON.parse(read("graph.json"));
  assert.equal(graph.profile, "mobile");
  return verifyFrozen({
    base: read("base-lock.yaml"),
    lock: readFileSync("pnpm-lock.yaml", "utf8"),
    policy: readFileSync("pnpm-workspace.yaml", "utf8"),
    graph,
    approval: JSON.parse(read("approval.json")),
  });
}

// No toolchain discovery, dependency installation or device enumeration before
// the actual reviewed importer, graph, workspace and same-revision Agent proof.
export function nativeInputs(env) {
  const active = "apps/mobile/package.json";
  let root;
  const receipt = verifyMobileRoot({
    manifest: readFileSync("apps/mobile/package.manifest.json", "utf8"),
    active: lstatSync(active, { throwIfNoEntry: false })?.isFile() ? readFileSync(active, "utf8") : undefined,
    verify() {
      assert.equal(checkWebEvidence(), "web-passed");
      root = nativeFolder(env);
      return approvedInputs(root);
    },
  });
  assert.match(receipt, digest);
  return { root, receipt };
}
export async function run(argv, env = process.env) {
  const scenario = command(argv);
  const { root, receipt } = nativeInputs(env);
  checkStack(env);
  assert.equal(env.OCW_TEST_ROUTES, "on");
  const revision = sourceRevision();
  const { performNative } = await import("./chmu-native-platforms.mjs");
  const result = await performNative({ root, revision, scenario, receipt, env });
  assert.equal(sourceRevision(), revision);
  assert.equal(approvedInputs(root), receipt);
  return result;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.umask(0o077);
    const result = await run(process.argv.slice(2));
    process.stdout.write(JSON.stringify(result) + "\n");
  } catch (error) {
    console.error(safeFailure(error));
    process.exitCode = 1;
  }
}
