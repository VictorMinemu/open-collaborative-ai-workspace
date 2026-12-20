import assert from "node:assert/strict";
import test from "node:test";
import { verifyEnvironment, verifyRecord } from "./chmu-evidence.mjs";

const env = {
  project: "ocw-chmu-739-bc06fd94",
  storage: "ocw-chmu-739-bc06fd94-storage",
  ports: [6987, 6988, 6989, 6990, 6991, 6992, 6993, 6994, 6995, 6996],
  host: "127.0.0.1",
  owned: true,
  vector: true,
  available: true,
};
test("refuses another project, missing vector, reused service or TEI collision", () => {
  assert.doesNotThrow(() => verifyEnvironment(env));
  for (const change of [
    { storage: env.project },
    { project: "demo" },
    { host: "remote" },
    { owned: false },
    { vector: false },
    { available: false },
    { ports: [...env.ports.slice(0, -1), 6991] },
  ])
    assert.throws(() => verifyEnvironment({ ...env, ...change }));
});
test("accepts only bounded, reviewed metadata", () => {
  const row = {
    revision: "0".repeat(64),
    scenario: "Q",
    role: "peer",
    viewport: "390",
    action: "copy",
    expected: 1,
    observed: 1,
    outcome: "passed",
    file: "Q/peer-copy.png",
  };
  verifyRecord(row);
  for (const change of [
    { text: "hidden" },
    { file: "../other.png" },
    { observed: 0 },
    { scenario: "unsupported" },
  ])
    assert.throws(() => verifyRecord({ ...row, ...change }));
});

test("the web prerequisite refuses missing, duplicate, stale or invented coverage", async () => {
  const { verifyWeb } = await import("./chmu-evidence.mjs");
  const { webCases, webCaseKey } = await import("../e2e/support/chmu-matrix.ts");
  const source = "a".repeat(64);
  const checks = {
    entry: true,
    action: true,
    refusal: true,
    focus: true,
    fit: true,
    keyboard: true,
    touch: true,
    safeArea: true,
  };
  const rows = webCases().map((s) => ({
    ...s,
    revision: source,
    key: webCaseKey(s),
    checks,
    outcome: "passed",
  }));
  const hash = (i) => i.toString(16).padStart(64, "0");
  const shots = [
    ["320", "before", "browser"],
    ["390", "active", "browser"],
    ["480", "completed", "electron"],
    ["768", "denied", "browser"],
    ["1279", "stale", "browser"],
    ["1440", "completed", "browser"],
  ].map(([viewport, action, surface], i) => ({
    viewport,
    scenario: "A",
    action,
    surface,
    file: "A/safe-" + i + ".png",
    role: "owner",
    revision: source,
    expected: 1,
    observed: 1,
    outcome: "passed",
    reviewed: true,
    sha256: hash(i + 1),
  }));
  const good = { revision: source, profile: "web", cases: rows, captures: shots, reviewed: true };
  const expected = new Map(shots.map((row) => [row.file, row.sha256]));
  assert.equal(verifyWeb(good, source, expected), "web-passed");
  const mismatch = (changes) => [{ ...rows[0], ...changes }, ...rows.slice(1)];
  for (const bad of [
    { reviewed: false },
    { profile: "native" },
    { revision: hash(1) },
    { cases: rows.slice(1) },
    { cases: [...rows, rows[1]] },
    { cases: mismatch({ outcome: "skipped" }) },
    { cases: mismatch({ revision: hash(1) }) },
    { cases: mismatch({ checks: { ...checks, refusal: false } }) },
    { cases: mismatch({ project: "unreviewed" }) },
    { cases: mismatch({ branch: "other" }) },
    { cases: mismatch({ body: "no private content" }) },
    { captures: [] },
    { captures: shots.slice(1) },
    { captures: [...shots, shots[2]] },
    { captures: [{ ...shots[0], reviewed: false }, ...shots.slice(1)] },
    { captures: [{ ...shots[0], surface: "ios" }, ...shots.slice(1)] },
  ])
    assert.throws(() => verifyWeb({ ...good, ...bad }, source, expected));
  assert.throws(() => verifyWeb(good, source, new Map()));
  assert.throws(() => verifyWeb(good, hash(8), expected));
});

test("the reporter collects only measured passes from the same checkout and project", async () => {
  const { collectWebCases } = await import("./chmu-evidence.mjs");
  const { webCases, webCaseKey } = await import("../e2e/support/chmu-matrix.ts");
  const source = "9".repeat(64);
  const rows = webCases().map((row) => ({
    key: webCaseKey(row),
    project: row.surface === "electron" ? "electron" : row.width < 1024 ? "mobile" : "desktop",
    revision: source,
    status: "passed",
    attempts: 1,
  }));
  const accepted = collectWebCases(rows, source);
  assert.equal(accepted.length, rows.length);
  for (const mutation of [
    { project: "only" },
    { attempts: 2 },
    { status: "skipped" },
    { key: "missing" },
    { revision: "0".repeat(64) },
    { text: "extra" },
  ]) {
    assert.throws(() => collectWebCases([{ ...rows[0], ...mutation }, ...rows.slice(1)], source));
  }
  assert.throws(() => collectWebCases(rows.slice(1), source));
  assert.throws(() => collectWebCases([...rows, rows[0]], source));
});

test("the phase runner collects each checked scoped task and never invokes itself recursively", async () => {
  const { taskCommands } = await import("./chmu-evidence.mjs");
  const tasks = taskCommands();
  assert.equal(tasks.length, 128);
  assert.equal(tasks.at(0).id, "07.39-01-1");
  assert.equal(tasks.at(-1).id, "07.39-64-2");
  assert.equal(new Set(tasks.map((t) => t.id)).size, 128);
  assert.ok(
    tasks.every((t) => !/(--run-local-phase|--check-phase|pnpm verify|git push|gh pr )/u.test(t.command)),
  );
  assert.ok(tasks.some((t) => t.command.includes("e2e/tests/chmu-agent-window.spec.ts")));
  assert.ok(tasks.some((t) => t.command.includes("chmu-native-run")));
  assert.throws(() => taskCommands("unreviewed"));
});

test("the source fingerprint and controlled plan parser reject edited commands and unmarked acceptance", async () => {
  const { readFileSync } = await import("node:fs");
  const { taskCommands, sourceRevision, checkPhaseEvidence } = await import("./chmu-evidence.mjs");
  const doc = readFileSync(
    ".planning/phases/07.39-chat-meetings-usage-and-mobile/07.39-VALIDATION.md",
    "utf8",
  );
  for (const change of [
    "sh -c env",
    "pnpm verify",
    "node --test scripts/../../x.test.mjs",
    "node scripts/chmu-evidence.mjs --run-local-phase",
  ])
    assert.throws(() => taskCommands(doc.replace("node --test scripts/chmu-decisions.test.mjs", change)));
  const revision = sourceRevision();
  assert.match(revision, /^[0-9a-f]{64}$/u);
  assert.equal(typeof checkPhaseEvidence, "function");
  const tasks = taskCommands().map(({ id }) => ({ id, outcome: "passed", revision, checks: 1 }));
  const required = {
    revision,
    reviewed: true,
    platforms: ["ios", "android"],
    web: "web-passed",
    native: "simulator-passed",
    liveDelivery: "untested",
    cases: ["Q", "I", "E", "M", "C", "U", "A", "V"],
    privacy: { files: 91, images: 90, controls: 8, probes: 8 },
    tasks,
  };
  assert.equal(checkPhaseEvidence(required, revision), "local-phase-passed");
  for (const change of [
    { tasks: tasks.slice(1) },
    { reviewed: false },
    { platforms: ["ios"] },
    { cases: ["Q"] },
    { liveDelivery: "sent" },
    { privacy: { ...required.privacy, controls: 0 } },
    { web: "partial" },
    { native: "unknown" },
    { title: "not safe" },
  ])
    assert.throws(() => checkPhaseEvidence({ ...required, ...change }, revision));
});

test("only installed synthetic devices prove local delivery and never imply live provider acceptance", async () => {
  const { verifyNative } = await import("./chmu-evidence.mjs");
  const hash = (i) => i.toString(16).padStart(64, "0");
  const revision = hash(4);
  const files = new Map();
  const platforms = ["ios", "android"].map((platform, index) => {
    const build = hash(index + 1);
    const captures = [
      "signed-out",
      "inbox",
      "generic-alert",
      "approval-review",
      "stale",
      "revoked",
      "permission-denied",
    ].map((action, i) => {
      const file = "A/" + platform + "-" + action + ".png";
      const sha256 = (index * 7 + i).toString(16).repeat(64);
      files.set(file, sha256);
      return {
        action,
        file,
        revision,
        expected: 1,
        observed: 1,
        outcome: "passed",
        role: "owner",
        scenario: "A",
        viewport: platform,
        build,
        sha256,
        reviewed: true,
      };
    });
    return {
      platform,
      application: "dev.ocw.mobile.synthetic",
      target: platform === "ios" ? "simulator" : "emulator",
      runtime: platform === "ios" ? "17.5" : "34",
      build,
      revision,
      installed: true,
      releaseFixtureAbsent: true,
      accessibility: true,
      runs: ["startup", "identity", "decisions", "notifications"].map((scenario) => ({
        revision,
        build,
        scenario,
        outcome: "passed",
      })),
      captures,
    };
  });
  const manifest = {
    revision,
    profile: "native",
    reviewed: true,
    platforms,
    transport: "local-accepted",
    display: "simulated",
    tap: "authorized",
    liveDelivery: "untested",
  };
  assert.equal(verifyNative(manifest, revision, files), "simulator-passed");
  const [ios, android] = platforms;
  for (const change of [
    { target: "physical" },
    { application: "dev.ocw.mobile" },
    { runtime: "" },
    { build: hash(6) },
    { installed: false },
    { accessibility: false },
    { releaseFixtureAbsent: false },
    { runs: ios.runs.slice(1) },
    { captures: ios.captures.slice(1) },
    { deviceToken: "not accepted" },
  ]) {
    assert.throws(() =>
      verifyNative({ ...manifest, platforms: [{ ...ios, ...change }, android] }, revision, files),
    );
  }
  assert.throws(() => verifyNative({ ...manifest, liveDelivery: "accepted" }, revision, files));
  assert.throws(() => verifyNative(manifest, revision, new Map()));
  assert.throws(() => verifyNative(manifest, hash(8), files));
});

test("the phase runner isolates scripted calls from live services, profiles and arbitrary shell input", async () => {
  const { phaseStep } = await import("./chmu-evidence.mjs");
  const before = phaseStep("bash scripts/e2e-isolated.sh e2e/tests/chmu-quote.spec.ts --project=desktop");
  assert.deepEqual(before.argv, [
    "bash",
    "scripts/e2e-isolated.sh",
    "--keep-db",
    "e2e/tests/chmu-quote.spec.ts",
    "--project=desktop",
  ]);
  assert.equal(before.isolated, true);
  for (const command of [
    "pnpm --dir apps/desktop run test:smoke",
    "node scripts/chmu-native-run.mjs --platform both --scenario identity",
  ]) {
    const step = phaseStep(command);
    assert.equal(step.isolated, true);
    assert.deepEqual(step.argv.slice(0, 4), ["bash", "scripts/e2e-isolated.sh", "--keep-db", "--cmd"]);
    assert.equal(step.argv[4], command);
  }
  for (const value of [
    "bash scripts/e2e-isolated.sh --cmd restart",
    "pnpm exec vitest run --project unit /tmp/test",
    "pnpm --dir apps/desktop run test:smoke; echo",
    "node scripts/chmu-evidence.mjs --run-local-phase",
  ])
    assert.throws(() => phaseStep(value));
  const unit = phaseStep("pnpm exec vitest run --project unit packages/contracts/src/native-notices.test.ts");
  assert.equal(unit.isolated, false);
  assert.ok(!unit.argv.includes("bash"));
});

test("a syntactically valid substitution still disagrees with the reviewed GSD plan", async () => {
  const { readFileSync } = await import("node:fs");
  const { taskCommands } = await import("./chmu-evidence.mjs");
  const source = readFileSync(
    ".planning/phases/07.39-chat-meetings-usage-and-mobile/07.39-VALIDATION.md",
    "utf8",
  );
  assert.throws(() =>
    taskCommands(
      source.replace(
        "node --test scripts/chmu-decisions.test.mjs",
        "node --test scripts/chmu-privacy.test.mjs",
      ),
    ),
  );
});

test("a reviewed phone screenshot must match its claimed CSS viewport at the captured device scale", async () => {
  const { checkWebViewport } = await import("./chmu-evidence.mjs");
  const header = (width, height) => {
    const bytes = Buffer.alloc(24);
    Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(bytes);
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return bytes;
  };
  assert.doesNotThrow(() => checkWebViewport("390", header(780, 1688)));
  assert.doesNotThrow(() => checkWebViewport("1440", header(1440, 900)));
  assert.doesNotThrow(() => checkWebViewport("480", header(960, 1520)));
  for (const [width, bytes] of [
    ["320", header(780, 1688)],
    ["390", header(390, 800)],
    ["480", header(480, 844)],
    ["1440", header(1440, 0)],
    ["390", header(1, 1)],
    ["800", header(800, 844)],
    ["320", Buffer.alloc(24)],
  ])
    assert.throws(() => checkWebViewport(width, bytes));
});
