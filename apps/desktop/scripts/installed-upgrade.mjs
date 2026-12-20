// ADR-0084. Only an in-process protected runner can submit independent OS
// and API observations. File fixtures exercise the comparison, never issuance.
import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { z } from "zod";
import { formats, upgradeFixture } from "../e2e/support/installed-profile.ts";
import { approvedMacTeam } from "../src/main/mac-swap.ts";
import { PRODUCTION_RELEASE_TRUST, releaseLayout } from "../src/main/release-proof.ts";
import { windowsPublisher } from "../src/main/windows-publisher.ts";
import { observeInstalled, pinObservationInputs } from "./native-observer.mjs";
import { checkResourceCopy, inspectPackage } from "./package-security.mjs";
import { inspectRelease, readReleaseMetadata } from "./release-proof.mjs";

const denied = () => new Error("Installed upgrade unavailable");
function check(ok) {
  if (!ok) throw denied();
}
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const nonce = () => randomBytes(32).toString("hex");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const version = z.string().regex(/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/);
const elapsedMs = z.int().min(1).max(3_600_000);
const counter = z.int().positive();
const target = z.strictObject({
  platform: z.enum(["darwin", "win32", "linux"]),
  arch: z.enum(["arm64", "x64"]),
});
const image = z.strictObject({
  version,
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  publisher: digest,
  feed: digest,
  payload: z.string().regex(/^[a-f0-9]{128}$/),
  archive: digest,
  executable: digest,
});
const inputs = target.extend({
  format: z.enum(["mac-app", "appimage", "nsis-user"]),
  predecessor: image,
  successor: image,
});
const identity = z.strictObject({
  journey: digest,
  account: digest,
  device: digest,
  registration: digest,
  project: digest,
  session: digest,
  intent: digest,
});
const profile = identity.extend({
  cursor: counter,
  writers: z.literal(1),
  queued: z.int().min(0).max(1),
  completed: z.int().min(0).max(1),
});
const view = z.strictObject({
  ...target.shape,
  ...image.shape,
  osAccount: digest,
  installation: digest,
  format: inputs.shape.format,
  signed: z.literal(true),
  entry: z.literal("ordinary"),
  launch: z.literal("os"),
  inspection: z.literal(false),
  injected: z.literal(false),
  runAsNode: z.literal(false),
  nodeOptions: z.literal(false),
  inspectArgs: z.literal(false),
  enrolled: z.literal(true),
  shortcut: z.literal(true),
  tray: z.literal(true),
  keyring: z.literal(true),
  daemons: z.literal(1),
  documents: counter.max(10_000),
  remote: z.literal(0),
});
const sample = view.extend({
  ...profile.shape,
  process: counter,
  owner: counter,
  challenge: digest,
  interval: digest,
});
const delivery = z.strictObject({
  journey: digest,
  interval: digest,
  cursor: counter,
  elapsedMs,
  process: counter,
  owner: counter,
  origin: z.literal("github-stable"),
  draft: z.literal(false),
  delivered: z.literal(true),
  feed: digest,
  payload: image.shape.payload,
  revision: image.shape.revision,
  hold: z.literal("held"),
  running: z.literal(0),
  steps: z.tuple(
    ["checked", "downloaded", "held", "quit", "installed", "reopened"].map((value) => z.literal(value)),
  ),
});
const transition = z.strictObject({ inputs, before: sample, event: delivery, after: sample });

// Recovery parses the same observations without issuing upgrade evidence.
export { reviewed as reviewedInputs, sample as installationSample };

function matches(actual, expected) {
  return Object.entries(expected).every(([key, value]) => actual[key] === value);
}
function reviewed(input) {
  const { platform, arch, format, predecessor, successor } = inputs.parse(input);
  check(formats[platform] === format && releaseLayout(predecessor.version, platform).arch === arch);
  const previous = predecessor.version.split(".").map(Number);
  const next = successor.version.split(".").map(Number);
  const first = next.findIndex((part, i) => part !== previous[i]);
  check(first >= 0 && next[first] > previous[first]);
  // A platform may reuse one Electron runtime across releases.
  for (const field of ["revision", "feed", "payload", "archive"])
    check(predecessor[field] !== successor[field]);
  return { platform, arch, format, predecessor, successor };
}

// Pure comparison only. It cannot turn an object, a dry run, a prepublication
// artifact or a serialized receipt back into a protected result.
export function checkUpgrade(value) {
  try {
    const { inputs: approved, before, event, after } = transition.parse(value);
    const { platform, arch, predecessor, successor } = reviewed(approved);
    for (const item of [before, after])
      check(matches(item, { platform, arch, format: approved.format }) && item.process !== item.owner);
    check(matches(before, predecessor) && matches(after, successor));
    check(new Set([before.process, before.owner, after.process, after.owner]).size === 4);
    check(before.osAccount === after.osAccount && before.installation === after.installation);
    check(before.interval !== after.interval && before.challenge !== after.challenge);
    check(before.cursor < event.cursor && event.cursor < after.cursor);
    check(
      matches(event, {
        process: before.process,
        owner: before.owner,
        journey: before.journey,
        interval: before.interval,
        feed: successor.feed,
        payload: successor.payload,
        revision: successor.revision,
      }),
    );
    check(Object.keys(identity.shape).every((key) => before[key] === after[key]));
    check(before.queued === 1 && before.completed === 0 && after.queued === 0 && after.completed === 1);
  } catch {
    throw denied();
  }
}

export function dryUpgrade() {
  const platforms = Object.keys(formats);
  for (const platform of platforms) checkUpgrade(upgradeFixture(platform));
  return { kind: "synthetic", scenario: "installed-upgrade", transitions: platforms.length, installed: 0 };
}

// The protected job supplies two reviewed inventories and the corresponding
// pre-inspected application trees. No environment, argument or receipt file
// can select a runner, publisher, endpoint, executable or trust set.
const path = z.string().min(1).max(32767);
const directory = z.strictObject({ release: path, dist: path });
const job = z.strictObject({
  inputs,
  artifacts: z.strictObject({ predecessor: directory, successor: directory }),
  references: z.strictObject({ predecessor: path, successor: path }),
});
const machine = z.strictObject({
  ...target.shape,
  journey: digest,
  native: z.literal(true),
  fresh: z.literal(true),
  disposable: z.literal(true),
  account: digest,
  instance: digest,
  installation: digest,
});
const windowEvidence = z.strictObject({ window: z.unknown(), view, identity });
const apiEvidence = z.strictObject({ outcome: z.unknown(), profile });
const channels = { darwin: "latest-mac.yml", win32: "latest.yml", linux: "latest-linux.yml" };

function publisher(platform, proof) {
  if (platform === "win32") return windowsPublisher().certificateSha256;
  if (platform === "darwin") {
    const team = approvedMacTeam();
    check(team);
    return sha256(team);
  }
  return proof.keyId;
}

async function inspectSource(context, stage) {
  const { inputs: approved, artifacts, references } = context;
  const { platform, arch } = approved;
  const { release, dist } = artifacts[stage];
  const expected = approved[stage];
  check(realpathSync(references[stage]).startsWith(release + sep));
  const metadata = await readReleaseMetadata(join(release, channels[platform]));
  const proof = await inspectRelease({
    release,
    platform,
    arch,
    version: expected.version,
    trust: PRODUCTION_RELEASE_TRUST,
  });
  check(sha256(metadata.text) === expected.feed && publisher(platform, proof) === expected.publisher);
  check(Buffer.from(proof.files[0].sha512, "base64").toString("hex") === expected.payload);
  await measure(context, stage, references[stage], dist);
  metadata.unchanged();
  return proof.expiresAt;
}

// inspectPackage reads the executable's actual fuse wire, verifies the ASAR,
// standalone runtime and helper inventory and computes both process hashes.
async function measure(context, stage, resources, dist) {
  const { inputs: approved, artifacts, runner } = context;
  const { platform, arch } = approved;
  const expected = approved[stage];
  const archive = await inspectPackage(resources, platform, arch, dist);
  check(
    archive.releaseBuild &&
      matches(expected, {
        archive: archive.sha256,
        executable: archive.executableSha256,
        version: archive.version,
      }),
  );
  checkResourceCopy(artifacts[stage].release, platform, archive);
  check((await runner.verifyPublisher(resources, archive.executableSha256, expected.publisher)) === true);
}

async function readInstalled(context, stage, step) {
  const { artifacts, runner, journey, scenario, inputs: approved } = context;
  const expected = approved[stage];
  let desktop;
  let server;
  const result = await observeInstalled(
    scenario,
    {
      installedResources: () => runner.installedResources(journey),
      verifyPublisher: (resources, executable) =>
        runner.verifyPublisher(resources, executable, expected.publisher),
      native: async (challenge) => {
        desktop = windowEvidence.parse(await runner.native({ journey, step, challenge }));
        desktop.window = structuredClone(desktop.window);
        return desktop.window;
      },
      api: async (challenge) => {
        server = apiEvidence.parse(await runner.api({ journey, step, challenge }));
        return server.outcome;
      },
    },
    {
      artifacts,
      stage,
      version: expected.version,
      archive: expected.archive,
      executable: expected.executable,
    },
  );
  check(
    result.kind === "signed-installed" &&
      server.profile.journey === journey &&
      matches(server.profile, desktop.identity),
  );
  const window = desktop.window;
  const observation = sample.parse({
    ...desktop.view,
    ...server.profile,
    challenge: window.run,
    process: window.process,
    owner: window.endpointOwner,
    interval: window.episode,
  });
  check(
    matches(observation, expected) &&
      matches(observation, {
        platform: approved.platform,
        arch: approved.arch,
        format: approved.format,
        osAccount: context.host.account,
        installation: context.host.installation,
      }),
  );
  return observation;
}

// prepareInstalled and finishInstalled are shared with the recovery driver.
// Only restricted actions get sent to the independent account provider. The
// observer brackets each live process with two stable artifact measurements.
export async function prepareInstalled(runner, scenario, purpose) {
  if (!runner) {
    await observeInstalled(scenario);
    throw denied();
  }
  check(PRODUCTION_RELEASE_TRUST.keys.length > 0 && !("inspect" in runner));
  check(scenario === "installed-upgrade" || scenario === "installed-recovery");
  const journey = nonce();
  const context = { ...job.parse(await runner.reviewedSources()), runner, scenario, journey };
  const approved = reviewed(context.inputs);
  const target = { platform: process.platform, arch: process.arch };
  check(matches(approved, target));
  const unchanged = pinObservationInputs(context.artifacts);
  const previous = await inspectSource(context, "predecessor");
  const next = await inspectSource(context, "successor");
  const expiresAt = Math.min(previous, next, Date.now() + 3_600_000);
  unchanged();
  check(Date.now() < expiresAt);
  const host = machine.parse(
    await runner.disposableAccount({ journey, purpose, ...target, format: approved.format }),
  );
  check(host.journey === journey && matches(host, target));
  const resources = await runner.installedResources(journey);
  const pinned = pinObservationInputs(context.artifacts, [resources]);
  check(!Object.values(context.references).includes(realpathSync(resources)));
  await measure(context, "predecessor", resources, context.artifacts.predecessor.dist);
  pinned();
  unchanged();
  check(Date.now() < expiresAt && resources === (await runner.installedResources(journey)));
  pinned();
  await runner.launch({ journey, method: "os" });
  await runner.pairSyntheticProfile({ journey });
  await runner.queueIntent({ journey, count: 1 });
  const before = await readInstalled({ ...context, host }, "predecessor", "before");
  pinned();
  check(before.queued === 1 && before.completed === 0);
  return { ...context, host, before, unchanged, expiresAt };
}

export async function reopenInstalled(context) {
  context.unchanged();
  check(Date.now() < context.expiresAt);
  return readInstalled(context, "predecessor", "recovery");
}

export async function finishInstalled(context, before = context.before) {
  const { runner, journey, inputs: approved, unchanged, expiresAt } = context;
  unchanged();
  check(Date.now() < expiresAt);
  const challenge = nonce();
  const action = z
    .strictObject({
      challenge: digest,
      method: z.literal("accessibility"),
      event: delivery,
      channel: z.literal(
        `https://github.com/VictorMinemu/open-collaborative-ai-workspace/releases/download/v${approved.successor.version}/${channels[approved.platform]}`,
      ),
    })
    .parse(await runner.accessibility({ journey, challenge, action: "check-and-restart" }));
  check(action.challenge === challenge);
  const after = await readInstalled(context, "successor", "after");
  const trace = { inputs: approved, before, event: action.event, after };
  checkUpgrade(trace);
  unchanged();
  check(Date.now() < expiresAt);
  return trace;
}

const issued = new WeakMap();
export async function observeUpgrade(runner) {
  try {
    const context = await prepareInstalled(runner, "installed-upgrade", "signed-to-signed");
    const { inputs: approved, event } = await finishInstalled(context);
    const receipt = Object.freeze({
      kind: "signed-installed",
      scenario: "installed-upgrade",
      transition: "signed-to-signed",
      platform: approved.platform,
      arch: approved.arch,
      format: approved.format,
      predecessor: Object.freeze({ ...approved.predecessor }),
      successor: Object.freeze({ ...approved.successor }),
      elapsedMs: event.elapsedMs,
      installed: 1,
      daemons: 1,
      completed: 1,
    });
    issued.set(receipt, { expiresAt: context.expiresAt, inputs: JSON.stringify(reviewed(approved)) });
    return receipt;
  } catch {
    throw denied();
  }
}

export function requireUpgrade(receipt, expected) {
  try {
    const record = issued.get(receipt);
    check(record && Date.now() < record.expiresAt && record.inputs === JSON.stringify(reviewed(expected)));
  } catch {
    throw denied();
  }
}

// Count the successful transition and all six fault journeys together. A
// runner may never recycle the first profile for a recovery or retry.
export function claimAccount(accounts, machines, host) {
  const account = digest.parse(host.account);
  const instance = digest.parse(host.instance);
  check(!accounts.has(account) && !machines.has(instance));
  accounts.add(account);
  machines.add(instance);
}

const observedPairs = new WeakSet();
export async function requireInstalledRelease(pair, expected) {
  try {
    check(observedPairs.has(pair));
    const { requireRecovery } = await import("./installed-recovery.mjs");
    requireUpgrade(pair.upgrade, expected);
    requireRecovery(pair.recovery, expected);
  } catch {
    throw denied();
  }
}

// Keep the policy selected by the protected job independent of the observer.
// Every journey must return the same two authenticated sources. Do not forward
// a general runner or make the in-process receipt serializable as authority.
export async function observeInstalledRelease(runner, expected) {
  try {
    const approved = reviewed(expected);
    check(runner && !("inspect" in runner));
    const accounts = new Set();
    const machines = new Set();
    const restricted = {
      async reviewedSources() {
        const candidate = job.parse(await runner.reviewedSources());
        check(JSON.stringify(reviewed(candidate.inputs)) === JSON.stringify(approved));
        return candidate;
      },
      async disposableAccount(request) {
        const host = machine.parse(await runner.disposableAccount(request));
        claimAccount(accounts, machines, host);
        return host;
      },
      installedResources: runner.installedResources.bind(runner),
      verifyPublisher: runner.verifyPublisher.bind(runner),
      launch: runner.launch.bind(runner),
      pairSyntheticProfile: runner.pairSyntheticProfile.bind(runner),
      queueIntent: runner.queueIntent.bind(runner),
      accessibility: runner.accessibility.bind(runner),
      native: runner.native.bind(runner),
      api: runner.api.bind(runner),
    };
    const { observeRecovery } = await import("./installed-recovery.mjs");
    const upgrade = await observeUpgrade(restricted);
    requireUpgrade(upgrade, approved);
    const recovery = await observeRecovery(restricted);
    check(accounts.size === 7 && machines.size === 7 && recovery.rows.length === 6);
    const pair = Object.freeze({ upgrade, recovery });
    observedPairs.add(pair);
    await requireInstalledRelease(pair, approved);
    return pair;
  } catch {
    throw denied();
  }
}

if (import.meta.main) {
  try {
    const [mode = "--dry-run", ...extra] = process.argv.slice(2);
    check(extra.length === 0 && (mode === "--dry-run" || mode === "--protected-native"));
    const result = mode === "--protected-native" ? await observeUpgrade() : dryUpgrade();
    console.log(JSON.stringify(result));
  } catch {
    console.error(denied().message);
    process.exitCode = 1;
  }
}
