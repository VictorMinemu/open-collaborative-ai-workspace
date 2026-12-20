// Review happens separately, after inspecting each actual image and both
// accessibility sessions. This command never starts or enumerates a device.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { humanReview } from "./chmu-agent-gate.mjs";
import { checkNativeEvidence, checkWebEvidence, sourceRevision, verifyNative } from "./chmu-evidence.mjs";
import { directory, protectedFile, read, save } from "./chmu-native-files.mjs";
import {
  captureAction,
  captureName,
  checkReview,
  initialObservation,
  measuredCapture,
  pairedObservation,
} from "./chmu-native-observe.mjs";
import { nativeInputs, recordRun, scenarioSteps, validateCaptures } from "./chmu-native-run.mjs";
import { scanEvidence } from "./chmu-privacy.mjs";
import { bindProbes, runProbes } from "./chmu-probes.ts";

const scenarios = ["startup", "identity", "decisions", "notifications"];
const platforms = ["ios", "android"];
export function verifiedRuns(records, platform, revision, build) {
  assert.equal(records.length, scenarios.length);
  const runs = [],
    captures = [],
    seen = new Set();
  const runtime = records[0].runtime;
  for (const [index, scenario] of scenarios.entries()) {
    const current = records[index];
    const { binding, rows, record } = current;
    assert.match(binding.run, /^[a-f0-9]{32}$/u);
    assert.ok(!seen.has(binding.run));
    seen.add(binding.run);
    assert.deepEqual(binding, { platform, revision, build, run: binding.run, scenario });
    assert.equal(current.runtime, runtime);
    const derived = recordRun({ platform, scenario, build, revision, runtime, rows });
    assert.deepEqual(record, derived);
    const expected = rows.map((step) => captureName(scenario, step)).filter(Boolean);
    assert.deepEqual(
      current.captures.map((c) => c.action),
      expected,
    );
    for (const shot of current.captures) {
      const { action, sha256 } = shot;
      assert.deepEqual(shot, {
        platform,
        action,
        sha256,
        build,
        revision,
        file: "A/" + platform + "-" + action + ".png",
      });
      captures.push(shot);
    }
    runs.push({ revision, build, scenario, outcome: record.outcome });
  }
  return { platform, revision, runtime, build, runs, captures };
}
export function reviewedRows(images, hashes, revision) {
  humanReview(Object.fromEntries(images.map((i) => [i.file, i.sha256])), hashes);
  validateCaptures(
    images.map((row) => ({ ...row, reviewed: true })),
    revision,
  );
  return images.map(({ platform, action, file, build, sha256 }) => {
    const role =
      action === "revoked"
        ? "revoked"
        : action === "approval-review" || action === "stale"
          ? "approver"
          : "owner";
    return {
      viewport: platform,
      action,
      file,
      build,
      sha256,
      revision,
      role,
      scenario: "A",
      expected: 1,
      observed: 1,
      outcome: "passed",
      reviewed: true,
    };
  });
}

function recheck(observations, evidence, platform, scenario, pictures) {
  const folder = directory(observations, platform + "-" + scenario);
  const binding = read(join(folder, "run.json"));
  const record = read(join(evidence, platform + "-" + scenario + ".json"));
  const rows = [],
    captures = [];
  const files = new Set(["run.json", "measurement.json"]);
  const tokens = new Set();
  for (let sequence = 0; sequence <= scenarioSteps(scenario).length; sequence++) {
    const part = (suffix) => {
      const file = String(sequence).padStart(2, "0") + suffix;
      files.add(file);
      return join(folder, file);
    };
    const request = read(part("-request.json"));
    const { nonce, step } = request;
    assert.ok(!tokens.has(nonce));
    tokens.add(nonce);
    assert.deepEqual(request, { ...binding, sequence, nonce, step });
    const ui = read(part("-ui.json"));
    if (!sequence) {
      initialObservation(request, ui);
      continue;
    }
    const api = read(part("-api.json"));
    rows.push(pairedObservation(request, ui, api));
    if (captureAction(request)) {
      const path = part(".png");
      const shot = measuredCapture(
        request,
        read(part("-capture.json")),
        protectedFile(path, 16 * 1024 * 1024),
      );
      assert.ok(!pictures.has(shot.file));
      pictures.set(shot.file, path);
      captures.push(shot);
    }
  }
  assert.deepEqual(new Set(readdirSync(folder)), files);
  const measurement = { binding, runtime: record.runtime, rows, captures };
  assert.deepEqual(read(join(folder, "measurement.json")), measurement);
  return { ...measurement, record };
}

function review(argv, env) {
  const [action, ...hashes] = argv;
  assert.equal(action, "--review");
  assert.equal(hashes.length, 14);
  const { root, receipt } = nativeInputs(env);
  assert.equal(checkWebEvidence(), "web-passed");
  const evidence = realpathSync(env.OCW_CHMU_EVIDENCE_ROOT);
  const reviewed = directory(evidence, "reviewed");
  directory(reviewed, "A");
  const observations = directory(root, "observations");
  const revision = sourceRevision();
  const build = read(join(root, "native-build.json"));
  assert.deepEqual(build, { revision, receipt, ios: build.ios, android: build.android });
  const pictures = new Map();
  const measured = platforms.map((platform) => {
    const list = scenarios.map((scenario) => recheck(observations, evidence, platform, scenario, pictures));
    const result = verifiedRuns(list, platform, revision, build[platform]);
    checkReview(result, read(join(observations, platform + "-review.json")));
    return result;
  });
  const captures = reviewedRows(
    measured.flatMap((item) => item.captures),
    hashes,
    revision,
  );
  const report = {
    profile: "native",
    reviewed: true,
    revision,
    transport: "local-accepted",
    display: "simulated",
    tap: "authorized",
    liveDelivery: "untested",
    platforms: measured.map((item) => ({
      ...item,
      application: "dev.ocw.mobile.synthetic",
      target: item.platform === "ios" ? "simulator" : "emulator",
      installed: true,
      releaseFixtureAbsent: true,
      accessibility: true,
      captures: captures.filter((c) => c.viewport === item.platform),
    })),
  };
  verifyNative(report, revision, new Map(captures.map((c) => [c.file, c.sha256])));
  assert.ok(!existsSync(join(evidence, "native.json")));
  const seed = readFileSync(0, "utf8").trim();
  assert.match(seed, /^[a-f0-9]{32}$/u);
  const markers = runProbes(seed);
  bindProbes(evidence, revision, markers, false);
  for (const file of pictures.keys()) assert.ok(!existsSync(join(reviewed, file)));
  for (const [file, path] of pictures) {
    writeFileSync(join(reviewed, file), protectedFile(path, 16 * 1024 * 1024), { mode: 0o600, flag: "wx" });
  }
  const privacy = scanEvidence({
    root: evidence,
    markers,
    diagnostics: join(evidence, "restricted"),
    images: reviewed,
  });
  assert.equal(sourceRevision(), revision);
  save(join(evidence, "native-scan.json"), { revision, ...privacy });
  save(join(evidence, "native.json"), report);
  return { revision, privacy, status: checkNativeEvidence(), liveDelivery: report.liveDelivery };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.umask(0o077);
    console.log(JSON.stringify(review(process.argv.slice(2), process.env)));
  } catch {
    console.error(
      "Native review blocked. Check the frozen inputs, independent observations, screen review and privacy scan.",
    );
    process.exitCode = 1;
  }
}
