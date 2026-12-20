// node --test scripts/gate/artifact-acceptance.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { claimArtifactRun, issueArtifactProof } from "../../e2e/support/artifact-proof.ts";
import {
  readArtifactJourneys,
  recordArtifactJourney,
  reviewArtifactJourney,
} from "./artifact-acceptance.mjs";

const digest = "f".repeat(64);
const ownerId = randomUUID(),
  viewerId = randomUUID(),
  chatId = randomUUID(),
  sessionId = randomUUID();
const sourceMessageId = randomUUID(),
  artifactId = randomUUID();
const a = {
  caseId: "A",
  steps: ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A10"],
  cleanup: true,
  ownerId,
  controllerId: viewerId,
  approverId: ownerId,
  approvalClient: "web",
  sessionId,
  hostDigest: digest,
  ownerDigest: digest,
  controllerDigest: digest,
  revocationStatus: 404,
  revokedBytes: 0,
};
const b = {
  caseId: "B",
  steps: ["B1", "B2", "B3", "B4", "B5", "return"],
  cleanup: true,
  original: { chatId, ownerId, viewerId },
  launch: { chatId, ownerId, viewerId, sessionId, sourceMessageId },
  publication: { artifactId, version: 1, digest },
  returned: {
    chatId,
    sessionId,
    sourceMessageId,
    viewerId,
    artifactId,
    version: 1,
    digest,
    downloadedBy: ownerId,
  },
  generationsBefore: 3,
  generationsAfter: 3,
  viewerStatus: 404,
  revocationStatus: 404,
  revokedBytes: 0,
};
const info = (id, mobile = false) => ({
  project: {
    name: mobile ? "mobile" : "desktop",
    use: { viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 } },
  },
  file: resolve(`e2e/compose/scenario-${id.toLowerCase()}.spec.ts`),
  retry: 0,
  repeatEachIndex: 0,
});
const expectedError = /Incomplete artifact journey/u;

test("recognizes one completed A and a separate B5 and return on both real viewports without persisting references", () => {
  for (const mobile of [false, true]) {
    for (const example of [a, b]) {
      const result = reviewArtifactJourney(info(example.caseId, mobile), example);
      assert.deepEqual(result.steps, example.steps);
      assert.equal(result.width, mobile ? 390 : 1440);
      assert.equal(result.height, mobile ? 844 : 900);
      assert.equal(result.cleanup, 1);
      if (example.caseId === "B") {
        assert.equal(result.b5, 1);
        assert.equal(result.return, 1);
        assert.equal(result.addedGenerations, 0);
      }
      for (const value of [ownerId, viewerId, chatId, sessionId, sourceMessageId, artifactId, digest])
        assert.ok(!JSON.stringify(result).includes(value));
    }
  }
});

test("refuses reordered or missing steps, stale attempts, conflicting projects and unsuccessful teardown", () => {
  for (const example of [a, b]) {
    const project = info(example.caseId);
    for (const key of Object.keys(example)) {
      const changed = structuredClone(example);
      delete changed[key];
      assert.throws(() => reviewArtifactJourney(project, changed), expectedError);
    }
    for (const step of example.steps)
      assert.throws(
        () => reviewArtifactJourney(project, { ...example, steps: example.steps.filter((s) => s !== step) }),
        expectedError,
      );
    for (const change of [
      { cleanup: false },
      { revokedBytes: 1 },
      { revocationStatus: 200 },
      { extra: "private-canary" },
      { steps: [...example.steps].reverse() },
      { steps: [...example.steps, example.steps[0]] },
    ]) {
      assert.throws(() => reviewArtifactJourney(project, { ...example, ...change }), expectedError);
    }
    for (const change of [
      { project: info("B", true).project.use },
      { retry: 1 },
      { repeatEachIndex: 1 },
      { file: info(example.caseId === "A" ? "B" : "A").file },
      { project: { ...project.project, use: { viewport: { width: 1440, height: 844 } } } },
    ])
      assert.throws(() => reviewArtifactJourney({ ...project, ...change }, example), expectedError);
  }
});

test("refuses substitutes for a separate controller, a web approver, a matching download or the original AI handoff", () => {
  for (const change of [
    { controllerId: ownerId },
    { approverId: viewerId },
    { approvalClient: "desktop" },
    { sessionId: "private" },
    { ownerDigest: "e".repeat(64) },
    { controllerDigest: "e".repeat(64) },
  ])
    assert.throws(() => reviewArtifactJourney(info("A"), { ...a, ...change }), expectedError);
  for (const section of ["original", "launch", "publication", "returned"]) {
    for (const key of Object.keys(b[section])) {
      const changed = structuredClone(b);
      changed[section][key] = key === "digest" ? "e".repeat(64) : key === "version" ? 2 : randomUUID();
      assert.throws(() => reviewArtifactJourney(info("B"), changed), expectedError);
    }
  }
  for (const change of [
    { generationsAfter: 4 },
    { generationsBefore: 2 },
    { generationsBefore: 0, generationsAfter: 0 },
    { viewerStatus: 200 },
    { returned: { ...b.returned, downloadedBy: viewerId } },
    { launch: { ...b.launch, hidden: "private" } },
  ])
    assert.throws(() => reviewArtifactJourney(info("B"), { ...b, ...change }), expectedError);
});

function fixture(t) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "artifact-proof-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, "root");
  claimArtifactRun(root);
  const ca = join(root, "proof", "ca.pem");
  writeFileSync(ca, "test-ca", { mode: 0o600 });
  const origin = "https://localhost:3443";
  const env = {
    OCW_ART_PROOF: "1",
    OCW_ART_PROFILE: "compose",
    PRIVATE_RUN_DIR: root,
    OCW_ART_RUN: "2".repeat(32),
    OCW_ART_REVISION: "a".repeat(64),
    OCW_ART_BUILD: "b".repeat(64),
    OCW_ART_PIN: `${"m".repeat(43)}=`,
    NODE_EXTRA_CA_CERTS: ca,
    OCW_SETUP_TOKEN: "a".repeat(32),
    OCW_E2E_ADMIN_EMAIL: "admin@ocw.test",
    OCW_E2E_ADMIN_PASSWORD: "synthetic-only",
    OCW_E2E_API_URL: origin,
    OCW_E2E_BASE_URL: origin,
    OCW_S3_PUBLIC_URL: origin,
    OCW_S3_ENDPOINT: "http://garage:3900",
    OCW_MODEL_PROVIDER: "mock",
  };
  issueArtifactProof("compose", env);
  return { root, env };
}
test("consumes all four private receipts inside the current TLS proof, rejecting expired, duplicated and stale copies", (t) => {
  const { root, env } = fixture(t);
  assert.throws(() => recordArtifactJourney(info("A"), a, {}));
  assert.throws(() => recordArtifactJourney(info("A"), a, { ...env, OCW_MODEL_PROVIDER: "real" }));
  for (const mobile of [false, true])
    for (const example of [a, b]) {
      assert.throws(() => readArtifactJourneys(env));
      recordArtifactJourney(info(example.caseId, mobile), example, env);
      assert.throws(() => recordArtifactJourney(info(example.caseId, mobile), example, env));
    }
  assert.equal(readArtifactJourneys(env).length, 4);
  const report = join(root, "proof", "journey-desktop-A.json");
  assert.ok(!readFileSync(report, "utf8").includes(ownerId));
  writeFileSync(
    report,
    JSON.stringify({ ...JSON.parse(readFileSync(report, "utf8")), url: "private-value" }),
  );
  assert.throws(() => readArtifactJourneys(env), expectedError);
  const proof = join(root, "proof", "compose.json");
  writeFileSync(
    proof,
    JSON.stringify({ ...JSON.parse(readFileSync(proof, "utf8")), started: Date.now() - 3600001 }),
  );
  assert.throws(() => recordArtifactJourney(info("B"), b, env), /expired/u);
});

// Offline fixtures exercise the protected graph and the receipt comparison.
// No supplied object can stand in for a live installation or issue acceptance.
const job = "work-zone-signed-acceptance";
const matrix = [
  ["darwin", "arm64", "mac-app", "signature-and-notarization"],
  ["win32", "x64", "nsis-user", "publisher-and-installer"],
  ["linux", "x64", "appimage", "signed-deliverables"],
];
const repository = "VictorMinemu/open-collaborative-ai-workspace";
const protectedEnv = {
  OCW_WORK_ZONE_SIGNED_ACCEPTANCE: "1",
  GITHUB_REPOSITORY: repository,
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF_TYPE: "tag",
  GITHUB_REF_PROTECTED: "true",
  TAG: "v2.1.0",
  GITHUB_REF: "refs/tags/v2.1.0",
  GITHUB_SHA: "a".repeat(40),
  GITHUB_WORKFLOW_SHA: "b".repeat(40),
  OCW_RELEASE_REVISION: "a".repeat(40),
  GITHUB_RUN_ID: "31",
  GITHUB_RUN_ATTEMPT: "2",
  OCW_RELEASE_ID: "123",
  OCW_RELEASE_TARGET: "linux",
  AVAILABLE: "true",
  QUALIFIED: "success",
  INSTALLED: "success",
};
const release = {
  tag: "v2.1.0",
  revision: "a".repeat(40),
  workflow: "b".repeat(40),
  run: "31",
  attempt: "2",
  releaseId: "123",
  source: digest,
};
const request = (platform, arch) => {
  const { source, ...binding } = release;
  assert.equal(source, digest);
  return { ...binding, platform, arch };
};

test("signed context accepts only an enabled protected native tag after release and installation success", async () => {
  const { signedArtifactContext } = await import("./artifact-acceptance.mjs");
  for (const [platform, arch] of matrix) {
    const env = { ...protectedEnv, OCW_RELEASE_TARGET: platform };
    assert.deepEqual(signedArtifactContext(env, platform, arch), request(platform, arch));
    assert.throws(() => signedArtifactContext(env, platform, arch === "arm64" ? "x64" : "arm64"));
    for (const key of Object.keys(env)) {
      const missing = { ...env };
      delete missing[key];
      assert.throws(() => signedArtifactContext(missing, platform, arch));
    }
    for (const change of [
      { OCW_WORK_ZONE_SIGNED_ACCEPTANCE: "0" },
      { TAG: "v2.1.0-dev", GITHUB_REF: "refs/tags/v2.1.0-dev" },
      { GITHUB_REF_PROTECTED: "false" },
      { GITHUB_EVENT_NAME: "workflow_dispatch" },
      { GITHUB_REF_TYPE: "branch" },
      { GITHUB_EVENT_NAME: "pull_request" },
      { GITHUB_REF: "refs/tags/v2.1.1" },
      { GITHUB_REPOSITORY: "elsewhere" },
      { GITHUB_SHA: "c".repeat(40) },
      { OCW_RELEASE_ID: "0" },
      { GITHUB_RUN_ATTEMPT: "0" },
      { GITHUB_WORKFLOW_SHA: "branch" },
      { OCW_ART_PROOF: "1" },
      { OCW_RELEASE_BUILD: "1" },
      { INSTALLED: "skipped" },
      { QUALIFIED: "failure" },
      { AVAILABLE: "false" },
      { GITHUB_TOKEN: "test" },
      { CSC_LINK: "test" },
      { OCW_INSTALLED_EXECUTABLE: "test" },
      { NODE_OPTIONS: "test" },
    ])
      assert.throws(() => signedArtifactContext({ ...env, ...change }, platform, arch));
  }
});

function nativeEnv(platform) {
  return {
    ...protectedEnv,
    GITHUB_JOB: job,
    GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/release.yml@${protectedEnv.GITHUB_REF}`,
    OCW_RELEASE_TARGET: platform,
  };
}

test("the signed entry point fails closed without independent approval even under a synthetic native tag", () => {
  const invoke = (args) =>
    spawnSync(process.execPath, ["scripts/gate/artifact-acceptance.mjs", ...args], {
      env: nativeEnv(process.platform),
      encoding: "utf8",
      timeout: 10000,
    });
  for (const args of [["--signed"], [], ["--signed", "--fallback"], ["--unsigned"]]) {
    const child = invoke(args);
    assert.equal(child.status, 1);
    assert.equal(child.stdout, "");
    assert.equal(child.stderr, "Artifact acceptance unavailable\n");
  }
});

test("the protected workflow graph requires the read-only job, three native targets and all upstream success conditions", async () => {
  const { readArtifactWorkflow, verifyArtifactWorkflow } = await import("./artifact-acceptance.mjs");
  const graph = readArtifactWorkflow();
  assert.deepEqual(verifyArtifactWorkflow(graph), { targets: 3 });
  const invalid = (change) => {
    const copy = structuredClone(graph);
    change(copy.jobs[job], copy);
    assert.throws(() => verifyArtifactWorkflow(copy));
  };
  for (const condition of graph.jobs[job].if.split(/\s*&&\s*/u))
    invalid((row) => {
      row.if = row.if.replace(condition, "true");
    });
  for (const mutate of [
    (row) => {
      row.if += " || true";
    },
    (row) => {
      row.needs.pop();
    },
    (row) => {
      row.environment = "wrong";
    },
    (row) => {
      row.permissions.contents = "write";
    },
    (row) => {
      row.permissions["id-token"] = "write";
    },
    (row) => {
      row["continue-on-error"] = true;
    },
    (row) => {
      row.strategy.matrix.include.pop();
    },
    (row) => {
      row.strategy.matrix.include[0].runner = "ubuntu-latest";
    },
    (row) => {
      row.steps[0].with["persist-credentials"] = true;
    },
    (row) => {
      row.steps[0].with.ref = "main";
    },
    (row) => {
      row.steps[1].run += " || true";
    },
    (row) => {
      row.steps[1].run = "node scripts/gate/artifact-acceptance.mjs --unsigned";
    },
    (row) => {
      row.steps.push({ run: "echo test" });
    },
    (row) => {
      row.env.GITHUB_TOKEN = "token";
    },
    (_row, copy) => {
      delete copy.jobs.installed;
    },
    (_row, copy) => {
      copy.jobs.qualification.needs.pop();
    },
    (_row, copy) => {
      copy.jobs.installed.steps[1].run = "true";
    },
    (_row, copy) => {
      copy.env.EXTRA = "outside";
    },
  ])
    invalid(mutate);
});

const expectedReal = [
  ["physical", "two-physical-computers"],
  ["claude", "authorized-claude-code"],
  ["ai", "authorized-ai-provider"],
  ["upgrade", "09-36-installed-matrix"],
  ["ci", "combined-ci"],
];
const now = 1_800_000_000_000;
const hex = (n) => n.toString(16).padStart(64, "0");
function evidenceFixture() {
  const clock = { issuedAt: now - 100, expiresAt: now + 100 };
  const installations = matrix.map(([platform, arch, format, signature], i) => ({
    ...request(platform, arch),
    ...clock,
    format,
    signature,
    inputs: hex(20 + i),
    evidence: hex(30 + i),
    image: {
      version: "2.1.0",
      revision: release.revision,
      publisher: hex(40 + i),
      feed: hex(50 + i),
      payload: hex(60 + i).repeat(2),
      archive: hex(70 + i),
      executable: hex(80 + i),
    },
  }));
  const signed = installations.map(({ platform, arch, format, image, evidence }, i) => {
    const stack = hex(90 + i);
    const live = {
      ...image,
      platform,
      arch,
      format,
      stack,
      source: release.source,
      signed: true,
      entry: "ordinary",
      launch: "os",
    };
    const journeys = [false, true].flatMap((mobile) =>
      [a, b].map((example) => ({
        result: reviewArtifactJourney(info(example.caseId, mobile), example),
        before: { ...live },
        after: { ...live },
      })),
    );
    return {
      ...clock,
      job,
      release: { ...release },
      platform,
      arch,
      installation: evidence,
      stack,
      evidence: hex(100 + i),
      setup: 1,
      cleanup: 1,
      complete: 1,
      rebuilt: 0,
      skipped: 0,
      unexpected: 0,
      flaky: 0,
      journeys,
    };
  });
  const real = expectedReal.map(([kind, origin], i) => ({
    origin,
    kind,
    ...clock,
    evidence: hex(110 + i),
    release: { ...release },
    ...(kind === "physical" ? { machines: [hex(200), hex(201)] } : {}),
    ...(kind === "upgrade" ? { installations: installations.map((row) => row.evidence) } : {}),
  }));
  return { installations, proof: { signed, real } };
}

// Preload only in a disposable child. The real --signed entry point, workflow,
// transition parser, release coordinates and canonical comparison run unchanged.
// Inert files stand in for the installed executable. No native command runs.
async function simulatedInstallation() {
  const { mock } = await import("node:test");
  const { createHash } = await import("node:crypto");
  const { readFileSync } = await import("node:fs");
  const { pathToFileURL } = await import("node:url");
  const { isDeepStrictEqual: equal } = await import("node:util");
  const { target, installed, report, directory, resources, executable, fault } = JSON.parse(
    readFileSync(0, "utf8"),
  );
  const { platform, arch, releaseId, ...run } = target;
  const binding = { ...run, platform, arch };
  const { image, signature, format, evidence } = installed;
  const { source } = report.release;
  const gate = pathToFileURL("apps/desktop/scripts/release-gate.mjs");
  const { checkAvailability, releaseContext } = await import(gate);
  // Load the upstream parser with its complete native module graph first.
  await import(pathToFileURL("apps/desktop/scripts/installed-upgrade.mjs"));
  const trace = { lookup: 0, visits: 0, launches: 0, measured: 0, writes: 0 };
  process.on("exit", () => process.stdout.write(JSON.stringify(trace)));
  Object.defineProperty(process, "platform", { value: platform });
  Object.defineProperty(process, "arch", { value: arch });
  const ensure = (ok) => {
    if (!ok) throw Error("private-observer-canary");
  };
  const predecessor = {
    ...image,
    version: "2.0.0",
    revision: "d".repeat(40),
    feed: "d".repeat(64),
    archive: "d".repeat(64),
    payload: "d".repeat(128),
  };
  const inputs = { platform, arch, format, predecessor, successor: image };
  const transition = {
    ...binding,
    releaseId,
    inputs: createHash("sha256").update(JSON.stringify(inputs)).digest("hex"),
  };
  const channel = { darwin: "latest-mac.yml", win32: "latest.yml", linux: "latest-linux.yml" };
  const review = { ...binding, archive: image.archive, executable: image.executable };
  let authorized;
  let returned = false;
  let retained;
  const host = {
    directory,
    resources,
    review,
    dist: directory,
    verifyPublisher(path, binary, publisher) {
      ensure(path === resources && binary === image.executable && publisher === image.publisher);
      trace.measured++;
      return fault !== "publisher";
    },
    async runInstalledGate(options) {
      trace.launches++;
      const { checkpoint, ...fixed } = options;
      retained = checkpoint;
      ensure(trace.measured === 1 && typeof checkpoint === "function");
      ensure([options, fixed.command, fixed.manifest, fixed.manifest.image].every(Object.isFrozen));
      ensure(
        equal(fixed, {
          command: ["pnpm", "gate:compose"],
          allowBuild: false,
          executable,
          manifest: { ...target, source, image, format, signature, installation: evidence },
        }),
      );
      const order = ["desktop", "mobile"].flatMap((project) =>
        ["A", "B"].flatMap((caseId) => ["before", "after"].map((when) => ({ project, caseId, when }))),
      );
      if (fault === "skip") order.pop();
      if (fault === "order") order.reverse();
      if (fault === "race") await Promise.allSettled([checkpoint(order[0]), checkpoint(order[0])]);
      for (const step of order) await checkpoint(step);
      report.issuedAt = Date.now() - (fault === "copied" ? 60000 : 0);
      report.expiresAt = Date.now() + (fault === "expired" ? 0 : 60000);
      if (fault === "cleanup") report.cleanup = 0;
      if (fault === "stack") report.journeys[2].after.stack = image.feed;
      if (fault === "build") report.rebuilt = 1;
      if (fault === "substitute") report.installation = image.archive;
      if (fault === "missing") report.journeys.pop();
      if (fault === "reused") report.evidence = evidence;
      return report;
    },
  };
  const observer = {
    async withInstallation(value, visit) {
      trace.visits++;
      ensure(value === authorized);
      if (fault === "no-visit") return report;
      if (fault === "concurrent") {
        const [first] = await Promise.allSettled([visit(host), visit(host)]);
        return first.value;
      }
      const result = await visit(host);
      if (fault === "repeat") await visit(host).catch(() => {});
      if (fault === "late") await retained({ project: "mobile", caseId: "B", when: "after" }).catch(() => {});
      returned = true;
      return fault === "changed" ? { ...result, stack: image.feed } : result;
    },
    signedPredecessor(value) {
      ensure(value === authorized);
      return fault === "predecessor" ? image : predecessor;
    },
    authenticatedRecord(value) {
      ensure(Object.isFrozen(value) && equal(value, transition));
      return { ...transition, evidence, attempt: fault === "transition" ? "5" : target.attempt };
    },
    canonical(value, id) {
      ensure(equal(value, binding) && id === releaseId);
      return {
        releaseId,
        tag: target.tag,
        revision: target.revision,
        latest: fault !== "superseded" || trace.measured < 9,
        draft: false,
        prerelease: false,
        immutable: true,
        channel: [
          "https://github.com",
          process.env.GITHUB_REPOSITORY,
          "releases/download",
          target.tag,
          channel[platform],
        ].join("/"),
        feed: image.feed,
        payload: image.payload,
      };
    },
    record(value, row) {
      trace.writes++;
      ensure(returned && trace.measured === 10 && authorized === value && equal(row, report));
      return fault !== "write";
    },
  };
  if (fault === "extra") observer.signDigest = () => false;
  if (fault === "incompatible") delete observer.record;
  mock.module(gate, {
    exports: {
      checkAvailability,
      releaseContext,
      approvedReleaseProvider(role, value) {
        trace.lookup++;
        ensure(role === report.job && Object.isFrozen(value) && equal(value, target));
        authorized = value;
        if (fault === "refused") throw Error("private-provider-canary");
        if (fault === "absent") return null;
        if (fault === "ambiguous") return [observer, observer];
        return Object.freeze(observer);
      },
      verifyHandoff(value, path, inventory) {
        ensure(equal(value, binding) && path === directory && equal(inventory, review));
        ensure(fault !== "handoff");
      },
      releaseImage: () => Object.freeze({ ...image }),
      verifyReleasePackage: () => image.publisher,
    },
  });
  mock.module(pathToFileURL("apps/desktop/scripts/package-security.mjs"), {
    exports: {
      inspectPackage(path, os, cpu, dist) {
        ensure(path === resources && os === platform && cpu === arch && dist === directory);
        ensure(readFileSync(executable, "utf8") === "inert");
        return {
          releaseBuild: true,
          version: image.version,
          sha256: image.archive,
          executableSha256: fault === "binary" && trace.measured === 5 ? image.feed : image.executable,
        };
      },
    },
  });
  mock.module(pathToFileURL("scripts/gate/artifact-tls.mjs"), {
    exports: { artifactRevision: () => (fault === "source" && trace.measured === 9 ? image.feed : source) },
  });
}

function simulate(t, index, fault = "") {
  const { installations, proof } = evidenceFixture();
  const installed = installations[index];
  const { platform, arch } = installed;
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "artifact-host-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const resources = join(directory, platform === "darwin" ? "Resources" : "resources");
  mkdirSync(resources);
  if (platform === "darwin") mkdirSync(join(directory, "MacOS"));
  const executable = join(directory, { darwin: "MacOS/OCW", win32: "OCW.exe", linux: "ocw" }[platform]);
  writeFileSync(executable, "inert", { mode: 0o600 });
  const preload = Buffer.from(`await (${simulatedInstallation.toString()})()`).toString("base64");
  const child = spawnSync(
    process.execPath,
    [
      "--experimental-test-module-mocks",
      "--disable-warning=ExperimentalWarning",
      "--import",
      `data:text/javascript;base64,${preload}`,
      "scripts/gate/artifact-acceptance.mjs",
      "--signed",
    ],
    {
      env: nativeEnv(platform),
      input: JSON.stringify({
        target: request(platform, arch),
        installed,
        report: proof.signed[index],
        directory,
        resources,
        executable,
        fault,
      }),
      encoding: "utf8",
      timeout: 10000,
    },
  );
  assert.equal(child.error, undefined);
  const trace = JSON.parse(child.stdout);
  assert.equal(trace.lookup, 1, "the signed job must request its exact Phase 9 observer once");
  assert.equal(child.status, fault ? 1 : 0, [fault || platform, JSON.stringify(trace)].join(" "));
  assert.equal(child.stderr, fault ? "Artifact acceptance unavailable\n" : "");
  return trace;
}

test("the protected entry point measures all four journeys and records once on each native target", (t) => {
  for (const index of matrix.keys())
    assert.deepEqual(simulate(t, index), { lookup: 1, visits: 1, launches: 1, measured: 10, writes: 1 });
});

test("an absent, ambiguous, refused or incompatible Phase 9 observer cannot reach the host", (t) => {
  for (const fault of ["absent", "ambiguous", "refused", "incompatible", "extra"])
    assert.deepEqual(simulate(t, 2, fault), { lookup: 1, visits: 0, launches: 0, measured: 0, writes: 0 });
});

test("the signed job rejects incomplete, repeated or changed observations and never retries a write", (t) => {
  for (const fault of ["no-visit", "handoff", "predecessor", "transition", "publisher"]) {
    const trace = simulate(t, 1, fault);
    assert.equal(trace.visits, 1, fault);
    assert.equal(trace.launches, 0, fault);
    assert.equal(trace.writes, 0, fault);
  }
  for (const fault of [
    "late",
    "concurrent",
    "repeat",
    "race",
    "skip",
    "order",
    "binary",
    "source",
    "superseded",
    "copied",
    "expired",
    "cleanup",
    "stack",
    "build",
    "substitute",
    "missing",
    "reused",
    "changed",
    "write",
  ]) {
    const trace = simulate(t, 0, fault);
    assert.equal(trace.launches, fault === "concurrent" ? 0 : 1, fault);
    assert.equal(trace.writes, fault === "write" ? 1 : 0, fault);
  }
});

test("complete offline evidence is only a structural match and each absent release row stays pending", async () => {
  const { checkArtifactEvidence } = await import("./artifact-acceptance.mjs");
  const { installations, proof } = evidenceFixture();
  const inspect = (copies, data) => checkArtifactEvidence(release, copies, data, now);
  assert.deepEqual(inspect(installations, proof), {
    installed: 3,
    signed: 3,
    real: 5,
    missing: 0,
    complete: true,
    accepted: false,
  });
  assert.deepEqual(inspect([], { signed: [], real: [] }), {
    installed: 0,
    signed: 0,
    real: 0,
    missing: 11,
    complete: false,
    accepted: false,
  });
  for (const group of [installations, proof.signed, proof.real])
    for (const row of group) {
      const missing = inspect(
        installations.filter((v) => v !== row),
        { signed: proof.signed.filter((v) => v !== row), real: proof.real.filter((v) => v !== row) },
      );
      // Without an installation its journey and the upgrade matrix are unverified too.
      assert.deepEqual(missing, {
        installed: group === installations ? 2 : 3,
        signed: group === proof.real ? 3 : 2,
        real: group === proof.signed ? 5 : 4,
        missing: group === installations ? 3 : 1,
        complete: false,
        accepted: false,
      });
    }
});

test("signed journeys and the independent upgrade matrix need distinct, prior installations", async () => {
  const { checkArtifactEvidence } = await import("./artifact-acceptance.mjs");
  for (const index of matrix.keys()) {
    const other = (index + 1) % matrix.length;
    for (const change of [
      (rows) => {
        rows[index].inputs = rows[other].inputs;
      },
      (rows, signed) => {
        signed[index].issuedAt = rows[index].issuedAt - 1;
      },
      (rows, _, upgrade) => {
        upgrade.issuedAt = rows[index].issuedAt - 1;
      },
      (rows, signed) => {
        signed[index].installation = rows[other].evidence;
      },
      (rows, _, upgrade) => {
        upgrade.installations[index] = rows[other].evidence;
      },
      (rows, signed) => {
        rows.splice(index, 1);
        signed[index].release.source = hex(999);
      },
      (rows, _, upgrade) => {
        rows.splice(index, 1);
        upgrade.installations.pop();
      },
    ]) {
      const { installations, proof } = evidenceFixture();
      change(installations, proof.signed, proof.real[3]);
      assert.throws(() => checkArtifactEvidence(release, installations, proof, now));
    }
  }
});

test("a missing installation cannot borrow another record's identity in either order", async () => {
  const { checkArtifactEvidence } = await import("./artifact-acceptance.mjs");
  for (const reverse of [false, true]) {
    const { installations, proof } = evidenceFixture();
    const [first, second] = proof.signed;
    first.installation = second.evidence;
    proof.real[3].installations[0] = second.evidence;
    if (reverse) proof.signed.reverse();
    assert.throws(() => checkArtifactEvidence(release, installations.slice(1), proof, now));
  }
});

test("refuses stale, copied, unsigned, mixed-build and synthetic substitutes for independent receipts", async () => {
  const { checkArtifactEvidence } = await import("./artifact-acceptance.mjs");
  assert.equal(typeof checkArtifactEvidence, "function");
  const refuse = (mutate) => {
    const { installations, proof } = evidenceFixture();
    mutate(installations, proof.signed, proof.real);
    assert.throws(() => checkArtifactEvidence(release, installations, proof, now));
  };
  const crossed = {
    tag: "v2.1.1",
    revision: "d".repeat(40),
    workflow: "e".repeat(40),
    run: "32",
    attempt: "3",
    releaseId: "124",
    source: hex(991),
  };
  for (const [group, rows] of [matrix, matrix, expectedReal].entries()) {
    for (const index of rows.keys()) {
      for (const [field, value] of Object.entries(crossed))
        refuse((...all) => {
          const row = all[group][index];
          const reference = group === 0 ? row : row.release;
          reference[field] = value;
        });
      refuse((...all) => {
        all[group][index].expiresAt = now;
      });
      refuse((...all) => {
        all[group][index].issuedAt = now + 1;
      });
      refuse((...all) => {
        all[group][index] = all[group][(index + 1) % rows.length];
      });
      refuse((...all) => {
        all[group][index].evidence = all[(group + 1) % all.length][0].evidence;
      });
    }
  }
  for (const index of [0, 1, 2]) {
    refuse((rows) => {
      rows[index].signature = "unsigned";
    });
    refuse((rows) => {
      rows[index].format = "bundle";
    });
    refuse((rows) => {
      rows[index].arch = rows[index].arch === "x64" ? "arm64" : "x64";
    });
    refuse((_, rows) => {
      rows[index].platform = rows[(index + 1) % matrix.length].platform;
    });
    for (const when of ["before", "after"])
      for (const n of [0, 1, 2, 3]) {
        for (const key of [
          "platform",
          "arch",
          "format",
          "version",
          "feed",
          "payload",
          "executable",
          "revision",
          "publisher",
          "archive",
          "signed",
          "launch",
          "entry",
          "source",
          "stack",
        ])
          refuse((_, rows) => {
            rows[index].journeys[n][when][key] = hex(777);
          });
        refuse((_, rows) => {
          rows[index].journeys[n].result.steps.pop();
        });
      }
  }
  for (const field of ["setup", "cleanup", "complete", "rebuilt", "skipped", "unexpected", "flaky"])
    refuse((_, rows) => {
      rows[0][field] = 1 - rows[0][field];
    });
  for (const mutate of [
    (_, rows) => {
      rows[2].journeys.pop();
    },
    (_, rows) => {
      rows[0].job = "other";
    },
    (_, rows) => {
      rows[1].installation = rows[0].installation;
    },
    (_, rows) => {
      rows[1].stack = rows[0].stack;
    },
    (_, rows) => {
      rows[0].journeys[0].result.webApproval = 0;
    },
    (_, rows) => {
      rows[0].journeys[2].result.matchedDownloads = 1;
    },
    (_, rows) => {
      rows[1].journeys[3].result.return = 0;
    },
    (_, rows) => {
      rows[1].journeys[2].result = reviewArtifactJourney(info("A"), a);
    },
    (_, rows) => {
      rows[0].journeys[1].result.addedGenerations = 1;
    },
    (_, rows) => {
      rows[2].release.source = hex(991);
    },
    (_, __, rows) => {
      rows[0].machines[1] = rows[0].machines[0];
    },
    (_, __, rows) => {
      rows[0].machines.length = 1;
      rows[0].machines.length = 2;
    },
    (_, __, rows) => {
      rows[3].installations.pop();
    },
    (_, __, rows) => {
      rows[1].origin = "recording";
    },
    (_, __, rows) => {
      rows[2].origin = "mock";
    },
  ])
    refuse(mutate);
});

test("the verified installation must be measured around each A and B launch at both widths", async () => {
  const { installationChecks } = await import("./artifact-acceptance.mjs");
  const order = ["desktop", "mobile"].flatMap((project) =>
    ["A", "B"].flatMap((caseId) => ["before", "after"].map((when) => ({ project, caseId, when }))),
  );
  const seen = [];
  const complete = installationChecks(async () => {
    seen.push(1);
  });
  for (const step of order) await complete.observe(step);
  complete.finish();
  assert.equal(seen.length, 8);
  await assert.rejects(() => complete.observe(order[0]));
  for (const step of order) {
    const missing = installationChecks(async () => {});
    for (const previous of order.slice(0, order.indexOf(step))) await missing.observe(previous);
    assert.throws(() => missing.finish());
    await assert.rejects(() => missing.observe({ ...step, caseId: "other" }));
  }
  const refused = installationChecks(async () => {
    throw Error("uncertain");
  });
  await assert.rejects(() => refused.observe(order[0]));
  assert.throws(() => refused.finish());
});
