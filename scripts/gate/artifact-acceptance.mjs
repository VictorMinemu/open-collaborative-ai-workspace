// Local Playwright workers compare references in memory. Only closed case
// labels and numeric observations can cross the protected reporting boundary.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertArtifactProof, readProofFile } from "../../e2e/support/artifact-proof.ts";

const repo = resolve(import.meta.dirname, "../..");
const projects = { desktop: { width: 1440, height: 900 }, mobile: { width: 390, height: 844 } };
const steps = {
  A: ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A10"],
  B: ["B1", "B2", "B3", "B4", "B5", "return"],
};
const id = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const sha256 = /^[0-9a-f]{64}$/u;
const keys = (v, names) =>
  v !== null &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  Reflect.ownKeys(v).length === names.length &&
  names.every((k) => Object.hasOwn(v, k));
const validId = (v) => typeof v === "string" && v.length === 36 && id.test(v);
const validDigest = (v) => typeof v === "string" && v.length === 64 && sha256.test(v);
function requireJourney(ok) {
  if (!ok) throw new Error("Incomplete artifact journey");
}

function verifyA(e) {
  requireJourney(
    keys(e, [
      "caseId",
      "steps",
      "cleanup",
      "ownerId",
      "controllerId",
      "approverId",
      "approvalClient",
      "sessionId",
      "hostDigest",
      "ownerDigest",
      "controllerDigest",
      "revocationStatus",
      "revokedBytes",
    ]),
  );
  requireJourney([e.ownerId, e.controllerId, e.sessionId].every(validId) && e.ownerId !== e.controllerId);
  requireJourney(e.approvalClient === "web" && e.approverId === e.ownerId);
  requireJourney(
    validDigest(e.hostDigest) && e.hostDigest === e.ownerDigest && e.hostDigest === e.controllerDigest,
  );
}

function verifyB(e) {
  requireJourney(
    keys(e, [
      "caseId",
      "steps",
      "cleanup",
      "original",
      "launch",
      "publication",
      "returned",
      "generationsBefore",
      "generationsAfter",
      "viewerStatus",
      "revocationStatus",
      "revokedBytes",
    ]),
  );
  const { original, launch, publication, returned } = e;
  requireJourney(
    keys(original, ["chatId", "ownerId", "viewerId"]) &&
      Object.values(original).every(validId) &&
      original.ownerId !== original.viewerId,
  );
  requireJourney(
    keys(launch, ["chatId", "ownerId", "viewerId", "sessionId", "sourceMessageId"]) &&
      Object.values(launch).every(validId) &&
      Object.entries(original).every(([name, value]) => launch[name] === value),
  );
  requireJourney(
    keys(publication, ["artifactId", "version", "digest"]) &&
      validId(publication.artifactId) &&
      Number.isSafeInteger(publication.version) &&
      publication.version > 0 &&
      validDigest(publication.digest),
  );
  // The lifetime ceiling on AI handoffs retains the creator's independently
  // authorized download. The other reader must still receive a denial.
  requireJourney(
    isDeepStrictEqual(returned, {
      chatId: original.chatId,
      sessionId: launch.sessionId,
      sourceMessageId: launch.sourceMessageId,
      viewerId: original.viewerId,
      ...publication,
      downloadedBy: original.ownerId,
    }) && [403, 404].includes(e.viewerStatus),
  );
  requireJourney(e.generationsBefore === 3 && e.generationsAfter === e.generationsBefore);
}

function receipt(projectName, caseId) {
  return {
    projectName,
    caseId,
    ...projects[projectName],
    steps: [...steps[caseId]],
    cleanup: 1,
    revoked: 1,
    revokedBytes: 0,
    ...(caseId === "A"
      ? { webApproval: 1, matchedDownloads: 2 }
      : { b5: 1, return: 1, matchedDownloads: 1, deniedViewer: 1, addedGenerations: 0 }),
  };
}

export function reviewArtifactJourney(info, evidence) {
  const name = info?.project?.name;
  const key = evidence?.caseId;
  requireJourney(
    typeof key === "string" &&
      Object.hasOwn(steps, key) &&
      typeof name === "string" &&
      Object.hasOwn(projects, name) &&
      isDeepStrictEqual(info.project.use?.viewport, projects[name]),
  );
  requireJourney(
    info.retry === 0 &&
      info.repeatEachIndex === 0 &&
      info.file === join(repo, "e2e", "compose", `scenario-${key.toLowerCase()}.spec.ts`),
  );
  requireJourney(
    evidence.cleanup === true &&
      isDeepStrictEqual(evidence.steps, steps[key]) &&
      [403, 404].includes(evidence.revocationStatus) &&
      evidence.revokedBytes === 0,
  );
  if (key === "A") verifyA(evidence);
  else verifyB(evidence);
  return receipt(name, key);
}

function journeyPath(root, name, key) {
  return join(root, "proof", `journey-${name}-${key}.json`);
}

// Called after the scenario's own cleanup. A duplicate or partial write
// cannot replace an existing observation or satisfy the gate.
export function recordArtifactJourney(info, evidence, env = process.env) {
  const { root } = assertArtifactProof("compose", env);
  requireJourney(env.OCW_MODEL_PROVIDER === "mock");
  const entry = reviewArtifactJourney(info, evidence);
  try {
    writeFileSync(journeyPath(root, entry.projectName, entry.caseId), JSON.stringify(entry), {
      flag: "wx",
      mode: 0o600,
    });
  } catch {
    throw new Error("Incomplete artifact journey");
  }
}

export function readArtifactJourneys(env) {
  const { root } = assertArtifactProof("compose", env);
  const results = [];
  for (const name of Object.keys(projects))
    for (const key of Object.keys(steps)) {
      const expected = receipt(name, key);
      const actual = JSON.parse(readProofFile(journeyPath(root, name, key)));
      requireJourney(isDeepStrictEqual(actual, expected));
      results.push(expected);
    }
  return results;
}

// A workflow and a set of receipts can be inspected offline. Only an
// independently approved, native installation observer can issue a result.
const signedJob = "work-zone-signed-acceptance";
const repository = "VictorMinemu/open-collaborative-ai-workspace";
const targets = {
  darwin: {
    arch: "arm64",
    runner: "ocw-installed-macos-arm64",
    format: "mac-app",
    signature: "signature-and-notarization",
  },
  win32: {
    arch: "x64",
    runner: "ocw-installed-windows-x64",
    format: "nsis-user",
    signature: "publisher-and-installer",
  },
  linux: {
    arch: "x64",
    runner: "ocw-installed-linux-x64",
    format: "appimage",
    signature: "signed-deliverables",
  },
};
const platforms = Object.keys(targets);
const realOrigins = {
  physical: "two-physical-computers",
  claude: "authorized-claude-code",
  ai: "authorized-ai-provider",
  upgrade: "09-36-installed-matrix",
  ci: "combined-ci",
};
const positive = (v) => typeof v === "string" && /^[1-9]\d{0,19}$/u.test(v);
const revision = (v) => typeof v === "string" && /^[a-f0-9]{40}$/u.test(v);
const stable = (v) => typeof v === "string" && /^v(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/u.test(v);
function check(ok) {
  if (!ok) throw Error("Artifact acceptance unavailable");
}
function coordinate(invocation, platform, arch) {
  const { tag, revision: commit, workflow, run, attempt, releaseId } = invocation;
  check(stable(tag) && [commit, workflow].every(revision) && [run, attempt, releaseId].every(positive));
  check(typeof platform === "string" && Object.hasOwn(targets, platform) && targets[platform].arch === arch);
  return Object.freeze({ tag, revision: commit, workflow, run, attempt, releaseId, platform, arch });
}
export function signedArtifactContext(env, platform, arch) {
  check(
    env.OCW_WORK_ZONE_SIGNED_ACCEPTANCE === "1" &&
      env.GITHUB_EVENT_NAME === "push" &&
      env.GITHUB_REPOSITORY === repository &&
      env.GITHUB_REF_TYPE === "tag" &&
      env.GITHUB_REF_PROTECTED === "true" &&
      env.GITHUB_REF === `refs/tags/${env.TAG}` &&
      env.GITHUB_SHA === env.OCW_RELEASE_REVISION &&
      env.OCW_RELEASE_TARGET === platform &&
      env.AVAILABLE === "true" &&
      env.INSTALLED === "success" &&
      env.QUALIFIED === "success",
  );
  check(
    !Object.keys(env).some((key) =>
      /^(?:OCW_(?:ART_|INSTALLED_|RELEASE_BUILD|SIGN|PUBLISH)|CSC_|WIN_CSC_|APPLE_|GH_TOKEN$|GITHUB_TOKEN$|NODE_OPTIONS$|NODE_EXTRA_CA_CERTS$)/iu.test(
        key,
      ),
    ),
  );
  return coordinate(
    {
      tag: env.TAG,
      revision: env.OCW_RELEASE_REVISION,
      workflow: env.GITHUB_WORKFLOW_SHA,
      run: env.GITHUB_RUN_ID,
      attempt: env.GITHUB_RUN_ATTEMPT,
      releaseId: env.OCW_RELEASE_ID,
    },
    platform,
    arch,
  );
}

// The pinned Playwright installation already includes a YAML 1.2 parser.
// Keep it out of workers that only need the numeric journey writer.
export function readArtifactWorkflow() {
  const project = createRequire(import.meta.url);
  const testPath = project.resolve("@playwright/test/package.json");
  const playwright = createRequire(testPath).resolve("playwright/package.json");
  const core = createRequire(playwright);
  const { yaml } = core("playwright-core/lib/utilsBundle");
  return yaml.parse(readFileSync(join(repo, ".github/workflows/release.yml"), "utf8"), {
    maxAliasCount: 0,
    uniqueKeys: true,
  });
}
const prerequisites = ["prepare", "publish", "installed", "qualification"];
const conditions = [
  "github.event_name == 'push'",
  "github.ref_protected",
  "github.ref_type == 'tag'",
  `github.repository == '${repository}'`,
  "vars.OCW_WORK_ZONE_SIGNED_ACCEPTANCE == '1'",
  "needs.publish.outputs.available == 'true'",
  ...prerequisites.map((id) => `needs.${id}.result == 'success'`),
].sort();
const workflowEnv = {
  OCW_RELEASE_REVISION: `\${{ needs.prepare.outputs.revision }}`,
  OCW_RELEASE_TARGET: `\${{ matrix.platform }}`,
  OCW_RELEASE_ID: `\${{ needs.publish.outputs.release_id }}`,
  OCW_WORK_ZONE_SIGNED_ACCEPTANCE: `\${{ vars.OCW_WORK_ZONE_SIGNED_ACCEPTANCE }}`,
  INSTALLED: `\${{ needs.installed.result }}`,
  QUALIFIED: `\${{ needs.qualification.result }}`,
  AVAILABLE: `\${{ needs.publish.outputs.available }}`,
};
const toolchain = [
  "set -euo pipefail",
  `[[ "$(node -p 'process.versions.node')" == "$(cat .nvmrc)" && "$(pnpm --version)" == 12.8.1 ]]`,
  "pnpm install --offline --frozen-lockfile --ignore-scripts",
];
const nativeMatrix = {
  "fail-fast": false,
  matrix: {
    include: platforms.map((platform) => ({
      platform,
      arch: targets[platform].arch,
      runner: targets[platform].runner,
    })),
  },
};
const checkout = {
  uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
  with: { ref: `\${{ github.workflow_sha }}`, "persist-credentials": false },
};
function script(step, command) {
  const { name, run, ...rest } = step;
  check(
    (name === undefined || typeof name === "string") &&
      keys(rest, []) &&
      typeof run === "string" &&
      isDeepStrictEqual(
        run
          .trim()
          .split(/\r?\n/u)
          .map((s) => s.trim()),
        [...toolchain, command],
      ),
  );
}
export function verifyArtifactWorkflow(workflow) {
  const { jobs } = workflow;
  const { prepare, publish, installed, qualification } = jobs;
  const job = jobs[signedJob];
  const readonly = { contents: "read" };
  check(
    isDeepStrictEqual(workflow.permissions, readonly) &&
      isDeepStrictEqual(workflow.on.push.tags, ["v*.*.*"]) &&
      isDeepStrictEqual(workflow.env, {
        TAG: `\${{ inputs.tag || (github.ref_type == 'tag' && github.ref_name) || '' }}`,
      }) &&
      workflow.defaults === undefined,
  );
  check(
    prepare.outputs.revision === `\${{ steps.source.outputs.commit }}` &&
      isDeepStrictEqual(publish.needs, ["prepare", "seal"]) &&
      isDeepStrictEqual(publish.outputs, {
        release_id: `\${{ steps.publish.outputs.release_id }}`,
        available: `\${{ steps.publish.outputs.available }}`,
      }) &&
      isDeepStrictEqual(installed.needs, ["prepare", "publish"]) &&
      isDeepStrictEqual(qualification.needs, ["prepare", "publish", "installed"]) &&
      installed.environment === "desktop-installed-observation" &&
      qualification.environment === "desktop-release-review" &&
      isDeepStrictEqual(installed.strategy, nativeMatrix) &&
      prerequisites.every((id) => jobs[id]["continue-on-error"] === undefined),
  );
  script(installed.steps.at(-1), "node apps/desktop/scripts/release-gate.mjs --qualify");
  script(qualification.steps.at(-1), "node apps/desktop/scripts/release-gate.mjs --confirm");
  const { name, if: condition, steps: commands, "timeout-minutes": timeout, ...policy } = job;
  check(
    (name === undefined || typeof name === "string") &&
      Number.isSafeInteger(timeout) &&
      timeout > 0 &&
      timeout <= 360,
  );
  check(
    isDeepStrictEqual(
      condition
        .trim()
        .split(/\s*&&\s*/u)
        .sort(),
      conditions,
    ),
  );
  check(
    isDeepStrictEqual(policy, {
      needs: prerequisites,
      environment: signedJob,
      permissions: readonly,
      strategy: nativeMatrix,
      "runs-on": ["self-hosted", `\${{ matrix.runner }}`],
      env: workflowEnv,
      defaults: { run: { shell: "bash" } },
    }),
  );
  check(commands.length === 2 && isDeepStrictEqual(commands[0], checkout));
  script(commands[1], "node scripts/gate/artifact-acceptance.mjs --signed");
  return { targets: platforms.length };
}

function fresh(row, now, seen) {
  const { issuedAt, expiresAt, evidence } = row;
  check(
    Number.isSafeInteger(issuedAt) &&
      Number.isSafeInteger(expiresAt) &&
      issuedAt > 0 &&
      issuedAt <= now &&
      now < expiresAt,
  );
  check(validDigest(evidence) && !seen.has(evidence));
  seen.add(evidence);
  return { issuedAt, expiresAt, evidence };
}
function installation(release, row, clock) {
  const { platform, arch, inputs, image } = row;
  const binding = coordinate(release, platform, arch);
  const { format, signature } = targets[platform];
  check(
    validDigest(inputs) &&
      keys(image, ["version", "revision", "publisher", "feed", "payload", "archive", "executable"]),
  );
  check(
    image.revision === release.revision &&
      image.version === release.tag.slice(1) &&
      [image.publisher, image.feed, image.archive, image.executable].every(validDigest) &&
      typeof image.payload === "string" &&
      /^[a-f0-9]{128}$/u.test(image.payload),
  );
  check(isDeepStrictEqual(row, { ...binding, ...clock, inputs, image, format, signature }));
}
function signedObservation(release, install, row, clock) {
  const { image, platform, arch, format, evidence } = install;
  const { stack } = row;
  check(validDigest(stack));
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
  const journeys = Object.keys(projects).flatMap((project) =>
    Object.keys(steps).map((key) => ({
      result: receipt(project, key),
      before: live,
      after: live,
    })),
  );
  check(
    isDeepStrictEqual(row, {
      ...clock,
      job: signedJob,
      release,
      platform,
      arch,
      installation: evidence,
      stack,
      setup: 1,
      cleanup: 1,
      complete: 1,
      rebuilt: 0,
      skipped: 0,
      unexpected: 0,
      flaky: 0,
      journeys,
    }),
  );
}

// Structural comparison only. Installations come from the independent 09-36
// review. Partial inventories stay pending regardless of local gate success.
export function checkArtifactEvidence(release, installations, proof, now) {
  check(
    keys(release, ["tag", "revision", "workflow", "run", "attempt", "releaseId", "source"]) &&
      validDigest(release.source) &&
      Number.isSafeInteger(now) &&
      now > 0,
  );
  coordinate(release, "linux", "x64");
  check(keys(proof, ["signed", "real"]) && [installations, proof.signed, proof.real].every(Array.isArray));
  const records = new Set(),
    installed = new Map(),
    transitions = new Set(),
    executables = new Set(),
    references = new Map(),
    stacks = new Set(),
    origins = new Set();
  let signed = 0,
    real = 0;
  for (const row of installations) {
    installation(release, row, fresh(row, now, records));
    check(
      !installed.has(row.platform) && !executables.has(row.image.executable) && !transitions.has(row.inputs),
    );
    transitions.add(row.inputs);
    executables.add(row.image.executable);
    installed.set(row.platform, row);
  }
  function link(platform, reference, issuedAt) {
    const target = installed.get(platform);
    check(
      validDigest(reference) && (!target || (reference === target.evidence && issuedAt >= target.issuedAt)),
    );
    check(!references.has(platform) || reference === references.get(platform));
    references.set(platform, reference);
    return reference;
  }
  for (const row of proof.signed) {
    const clock = fresh(row, now, records);
    coordinate(release, row.platform, row.arch);
    check(!references.has(row.platform) && !stacks.has(row.stack));
    link(row.platform, row.installation, row.issuedAt);
    stacks.add(row.stack);
    const expected = installed.get(row.platform);
    if (!expected) {
      check(row.job === signedJob && isDeepStrictEqual(row.release, release) && validDigest(row.stack));
      continue;
    }
    signedObservation(release, expected, row, clock);
    signed++;
  }
  for (const row of proof.real) {
    const clock = fresh(row, now, records);
    const { kind } = row;
    check(typeof kind === "string" && Object.hasOwn(realOrigins, kind) && !origins.has(kind));
    origins.add(kind);
    const expected = { ...clock, kind, origin: realOrigins[kind], release };
    if (kind === "physical") {
      check(Array.isArray(row.machines) && row.machines.length === 2);
      const [owner, controller] = row.machines;
      check(validDigest(owner) && validDigest(controller) && owner !== controller);
      expected.machines = [owner, controller];
    }
    if (kind === "upgrade") {
      check(Array.isArray(row.installations) && row.installations.length === platforms.length);
      expected.installations = platforms.map((platform, index) =>
        link(platform, row.installations[index], row.issuedAt),
      );
    }
    check(isDeepStrictEqual(row, expected));
    if (kind !== "upgrade" || installed.size === platforms.length) real++;
  }
  // An unresolved installation stays pending. Its reference must still be
  // distinct from every other target and every record, in any row order.
  check(new Set(references.values()).size === references.size);
  for (const [platform, reference] of references) check(installed.has(platform) || !records.has(reference));
  const missing = platforms.length * 2 + Object.keys(realOrigins).length - installed.size - signed - real;
  return { installed: installed.size, signed, real, missing, complete: missing === 0, accepted: false };
}

export function installationChecks(confirm) {
  const sequence = Object.keys(projects).flatMap((project) =>
    Object.keys(steps).flatMap((caseId) => ["before", "after"].map((when) => ({ project, caseId, when }))),
  );
  let position = 0;
  let pending = false;
  let failed = false;
  return Object.freeze({
    async observe(step) {
      if (failed || pending || position >= sequence.length || !isDeepStrictEqual(sequence[position], step))
        failed = true;
      check(!failed);
      pending = true;
      try {
        await confirm();
        position++;
      } catch {
        failed = true;
        throw Error("Artifact acceptance unavailable");
      } finally {
        pending = false;
      }
    },
    finish() {
      check(!failed && !pending && position === sequence.length);
    },
  });
}

async function signed() {
  const context = signedArtifactContext(process.env, process.platform, process.arch);
  verifyArtifactWorkflow(readArtifactWorkflow());
  const {
    approvedReleaseProvider,
    checkAvailability,
    releaseContext,
    releaseImage,
    verifyHandoff,
    verifyReleasePackage,
  } = await import("../../apps/desktop/scripts/release-gate.mjs");
  const { platform, arch, releaseId, ...invocation } = context;
  check(isDeepStrictEqual(releaseContext(process.env), invocation));
  // Phase 9 alone authenticates the job and selects its role-scoped observer.
  const provider = await approvedReleaseProvider(signedJob, context);
  const methods = ["withInstallation", "signedPredecessor", "authenticatedRecord", "canonical", "record"];
  check(
    keys(provider, methods) &&
      Object.isFrozen(provider) &&
      methods.every((k) => typeof provider[k] === "function"),
  );
  const { reviewedInputs } = await import("../../apps/desktop/scripts/installed-upgrade.mjs");
  const { inspectPackage } = await import("../../apps/desktop/scripts/package-security.mjs");
  const { artifactRevision } = await import("./artifact-tls.mjs");
  const binding = Object.freeze({ ...invocation, platform, arch });
  const release = Object.freeze({ ...invocation, releaseId, source: artifactRevision() });
  check(validDigest(release.source));
  const { format, signature } = targets[platform];
  // Authenticated inventory and immutable installed transition come from
  // separate upstream roles. Never accept a file or a workflow output as either.
  let visits = 0;
  let closed = false;
  let issued;
  const visit = async (host) => {
    check(++visits === 1 && !closed);
    const { directory, review, resources, dist } = host;
    const immutable = structuredClone(review);
    await verifyHandoff(binding, directory, immutable);
    const image = await releaseImage(binding, directory, immutable);
    const inputs = reviewedInputs({
      platform,
      arch,
      format,
      predecessor: await provider.signedPredecessor(context),
      successor: image,
    });
    const transition = Object.freeze({
      ...binding,
      releaseId,
      inputs: createHash("sha256").update(JSON.stringify(inputs)).digest("hex"),
    });
    const record = await provider.authenticatedRecord(transition);
    check(
      validDigest(record.evidence) && isDeepStrictEqual(record, { ...transition, evidence: record.evidence }),
    );
    const installed = { ...record, format, signature, image };
    const bundle = dirname(resources);
    const executable = join(
      bundle,
      platform === "darwin" ? "MacOS/OCW" : platform === "win32" ? "OCW.exe" : "ocw",
    );
    const confirm = async () => {
      check(
        visits === 1 &&
          !closed &&
          isDeepStrictEqual(host.review, immutable) &&
          artifactRevision() === release.source &&
          realpathSync(resources) === resources &&
          realpathSync(executable) === executable,
      );
      await verifyHandoff(binding, directory, immutable);
      checkAvailability(binding, releaseId, image, await provider.canonical(binding, releaseId));
      const archive = await inspectPackage(resources, platform, arch, dist);
      check(
        archive.releaseBuild === true &&
          archive.version === image.version &&
          archive.sha256 === image.archive &&
          archive.executableSha256 === image.executable &&
          (await verifyReleasePackage(directory, resources, archive)) === image.publisher &&
          (await host.verifyPublisher(resources, image.executable, image.publisher)) === true &&
          visits === 1 &&
          !closed,
      );
    };
    await confirm();
    const manifest = Object.freeze({
      ...context,
      source: release.source,
      image,
      format,
      signature,
      installation: record.evidence,
    });
    // The native observer owns the installed launch. The development Electron
    // fixture never receives a release path, credential or mode switch.
    const checkpoints = installationChecks(confirm);
    const started = Date.now();
    const report = await host.runInstalledGate(
      Object.freeze({
        command: Object.freeze(["pnpm", "gate:compose"]),
        allowBuild: false,
        executable,
        manifest,
        checkpoint: checkpoints.observe,
      }),
    );
    checkpoints.finish();
    const observed = structuredClone(report);
    await confirm();
    check(isDeepStrictEqual(observed, report) && observed.issuedAt >= started);
    const seen = new Set([record.evidence]);
    signedObservation(release, installed, observed, fresh(observed, Date.now(), seen));
    issued = { observed, checkpoints };
    return report;
  };
  let result;
  try {
    result = await provider.withInstallation(context, visit);
  } finally {
    closed = true;
  }
  check(visits === 1 && issued && isDeepStrictEqual(issued.observed, result));
  // A retained checkpoint or a second visit invalidates even a successful callback.
  issued.checkpoints.finish();
  check(issued.observed.expiresAt > Date.now() && (await provider.record(context, issued.observed)) === true);
}

if (import.meta.main) {
  try {
    check(process.argv.length === 3);
    if (process.argv[2] === "--signed") await signed();
    else {
      check(process.argv[2] === "--check-workflow");
      verifyArtifactWorkflow(readArtifactWorkflow());
    }
  } catch {
    process.stderr.write("Artifact acceptance unavailable\n");
    process.exitCode = 1;
  }
}
