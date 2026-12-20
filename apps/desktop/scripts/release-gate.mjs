// The ordinary build, authenticated private transfer, signer and release
// writer are separate principals. A file inventory alone grants no authority.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { approvedMacTeam } from "../src/main/mac-swap.ts";
import { approvedReleaseKey } from "../src/main/release-policy.ts";
import { measureReleaseAsset, PRODUCTION_RELEASE_TRUST, releaseLayout } from "../src/main/release-proof.ts";
import { PRODUCTION_WINDOWS_PUBLISHER, windowsPublisher } from "../src/main/windows-publisher.ts";
import { checkResourceCopy, inspectPackage } from "./package-security.mjs";
import { inspectRelease, produceRelease, readReleaseMetadata } from "./release-proof.mjs";
import { resolveReleaseProvider } from "./release-provider.mjs";
import {
  check,
  coordinate,
  counter,
  denied,
  hash,
  inventory,
  invocation,
  MissingInput,
  policy,
  repository,
  required,
  workZone,
} from "./release-roles.mjs";
import { runtimeInput } from "./runtime-inputs.mjs";
import { inspectWindowsPackage } from "./windows-release.mjs";

const desktop = dirname(dirname(fileURLToPath(import.meta.url)));
const release = join(desktop, "release");
const dist = join(desktop, "dist");
const channels = { darwin: "latest-mac.yml", win32: "latest.yml", linux: "latest-linux.yml" };
const resources = {
  darwin: "mac-arm64/OCW.app/Contents/Resources",
  win32: "win-unpacked/resources",
  linux: "linux-unpacked/resources",
};
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export function releaseContext(env) {
  const request = invocation.parse({
    tag: required(env.TAG),
    revision: required(env.OCW_RELEASE_REVISION),
    workflow: required(env.GITHUB_WORKFLOW_SHA),
    run: required(env.GITHUB_RUN_ID),
    attempt: required(env.GITHUB_RUN_ATTEMPT),
  });
  check(env.GITHUB_REPOSITORY === repository && env.GITHUB_REF_PROTECTED === "true");
  if (env.GITHUB_EVENT_NAME === "push")
    check(env.GITHUB_REF === `refs/tags/${request.tag}` && env.GITHUB_SHA === request.revision);
  else
    check(
      env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
        env.GITHUB_REF === "refs/heads/main" &&
        env.GITHUB_SHA === request.workflow,
    );
  return Object.freeze(request);
}

function target(context, platform) {
  const version = context.tag.slice(1);
  return Object.freeze(
    coordinate.parse({ ...context, platform, arch: releaseLayout(version, platform).arch }),
  );
}
function host() {
  const context = target(releaseContext(process.env), process.platform);
  check(process.env.OCW_RELEASE_TARGET === context.platform && process.arch === context.arch);
  return context;
}

export function assetNames(version, platform) {
  const layout = releaseLayout(version, platform);
  return [
    channels[platform],
    ...layout.names,
    ...(platform === "linux" ? layout.payloads.map((name) => `${name}.sig`) : []),
  ].sort();
}

async function measure(directory, binding, withSidecars = true) {
  const names = assetNames(binding.tag.slice(1), binding.platform).filter(
    (name) => withSidecars || !name.endsWith(".sig"),
  );
  const files = [];
  const current = [];
  for (const name of names) {
    const file = join(directory, name);
    if (name === channels[binding.platform]) {
      const metadata = await readReleaseMetadata(file);
      const sha512 = createHash("sha512").update(metadata.text).digest("base64");
      files.push({ name, size: Buffer.byteLength(metadata.text), sha512 });
      current.push(metadata.unchanged);
    } else {
      const item = await measureReleaseAsset(file);
      files.push(item.asset);
      current.push(() => check(item.unchanged()));
    }
  }
  const unchanged = () => {
    for (const confirm of current) confirm();
  };
  unchanged();
  return { files, unchanged };
}

function exact(directory, names) {
  check(realpathSync(directory) === directory && lstatSync(directory).isDirectory());
  check(isDeepStrictEqual(readdirSync(directory).sort(), names));
}

// Structural comparison can be exercised with inert files. Every protected
// consumer separately requires authenticated transport and inspectRelease.
export async function checkHandoff(context, directory, review) {
  try {
    const binding = coordinate.parse(context);
    const { platform, arch, ...run } = binding;
    check(target(run, platform).arch === arch);
    const record = inventory.parse(review);
    check(Object.entries(binding).every(([key, value]) => record[key] === value));
    const names = assetNames(binding.tag.slice(1), platform);
    exact(directory, names);
    const measured = await measure(directory, binding);
    check(isDeepStrictEqual(record.files, measured.files));
    exact(directory, names);
    measured.unchanged();
  } catch {
    throw denied();
  }
}

export async function approvedReleaseProvider(role, binding) {
  return resolveReleaseProvider(role, binding);
}

export function currentReleaseBinding(role) {
  required(PRODUCTION_RELEASE_TRUST.keys.length);
  const request = role === "receive" || role === "review" ? releaseContext(process.env) : host();
  if (role === "installed" || role === "review" || role === workZone)
    return { ...request, releaseId: counter.parse(required(process.env.OCW_RELEASE_ID)) };
  return request;
}
function publisher(platform, proof) {
  if (platform === "win32") return windowsPublisher(required(PRODUCTION_WINDOWS_PUBLISHER)).certificateSha256;
  if (platform === "darwin") return sha256(required(approvedMacTeam()));
  return proof.keyId;
}
function checkRuntimeManifest(manifest, platform, arch) {
  const record = z
    .strictObject({
      schema: z.literal(1),
      platform: z.literal(platform),
      arch: z.literal(arch),
      application: hash,
      node: hash,
      license: hash,
      daemon: hash,
      checkout: hash,
      folders: platform === "win32" ? z.null() : hash,
      files: z.int().positive(),
      tree: hash,
    })
    .parse(JSON.parse(manifest));
  const pin = runtimeInput(platform, arch);
  check(record.node === pin.executableSha256 && record.license === pin.licenseSha256);
  return record;
}

async function proofFor(directory, binding) {
  const { platform, arch } = binding;
  const version = binding.tag.slice(1);
  const proof = await inspectRelease({
    release: directory,
    version,
    platform,
    arch,
    trust: PRODUCTION_RELEASE_TRUST,
  });
  const metadata = await readReleaseMetadata(join(directory, proof.files.at(-1).name));
  checkRuntimeManifest(metadata.text, platform, arch);
  metadata.unchanged();
  return proof;
}
export async function verifyHandoff(binding, directory, review) {
  await checkHandoff(binding, directory, review);
  const proof = await proofFor(directory, binding);
  check(review.publisher === publisher(binding.platform, proof));
  await checkHandoff(binding, directory, review);
  check(Date.now() < proof.expiresAt);
}

function verifyMacTickets(directory, bundle, version) {
  const team = required(approvedMacTeam());
  check(/^[A-Z0-9]{10}$/.test(team));
  const run = (tool, args) =>
    execFileSync(tool, args, {
      stdio: "ignore",
      timeout: 120000,
      env: { NODE_V8_COVERAGE: undefined },
    });
  const dmg = join(directory, releaseLayout(version, "darwin").payloads[1]);
  for (const file of [bundle, dmg]) {
    const app = file === bundle;
    const identity = app ? "dev.ocw.desktop" : "dev.ocw.desktop.dmg";
    const requirement = `anchor apple generic and certificate leaf[subject.OU] = "${team}" and identifier "${identity}"`;
    run("/usr/bin/codesign", [
      "--verify",
      "--strict",
      "--all-architectures",
      ...(app ? ["--deep"] : []),
      `-R=${requirement}`,
      file,
    ]);
    run("/usr/bin/xcrun", ["stapler", "validate", file]);
    run("/usr/sbin/spctl", [
      "--assess",
      "--type",
      ...(app ? ["execute"] : ["open", "--context", "context:primary-signature"]),
      file,
    ]);
  }
}

// inspectPackage verifies the ASAR, fuse wire, the Node executable and license,
// the external dependency tree and each helper against the embedded seal.
function verifyNative(directory, installed, archive) {
  check(archive.releaseBuild === true);
  checkRuntimeManifest(archive.manifest.toString("utf8"), process.platform, process.arch);
  checkResourceCopy(directory, process.platform, archive);
  if (process.platform === "darwin")
    verifyMacTickets(directory, dirname(dirname(installed)), archive.version);
  if (process.platform === "win32") inspectWindowsPackage(directory, archive.version);
}

export async function verifyReleasePackage(directory, installed, archive) {
  required(PRODUCTION_RELEASE_TRUST.keys.length);
  const proof = await proofFor(directory, {
    tag: `v${archive.version}`,
    platform: process.platform,
    arch: process.arch,
  });
  verifyNative(directory, installed, archive);
  check(Date.now() < proof.expiresAt);
  return publisher(process.platform, proof);
}

async function packageObservation(binding, signed) {
  const installed = realpathSync(join(release, resources[binding.platform]));
  const archive = await inspectPackage(installed, binding.platform, binding.arch, dist);
  check(`v${archive.version}` === binding.tag);
  const hashes = { archive: archive.sha256, executable: archive.executableSha256 };
  if (!signed) {
    verifyNative(release, installed, archive);
    return hashes;
  }
  return { ...hashes, publisher: await verifyReleasePackage(release, installed, archive) };
}

const permits = new WeakMap();
export function permitPolicy(permit, provider) {
  const authority = permits.get(permit);
  check(authority?.provider === provider && process.env.OCW_RELEASE_BUILD === "1");
  check(Date.now() < authority.request.expiresAt);
  return authority.request;
}
export function abortRelease(permit) {
  permits.delete(permit);
}

export async function prepareRelease(version) {
  const binding = host();
  required(PRODUCTION_RELEASE_TRUST.keys.length);
  check(binding.tag === `v${version}` && process.env.OCW_RELEASE_BUILD === "1");
  const provider = await approvedReleaseProvider("signer", binding);
  const pin = runtimeInput(binding.platform, binding.arch);
  const archives = required(process.env.OCW_NODE_ARCHIVES);
  check(realpathSync(archives) === archives);
  const file = join(archives, pin.archive);
  const stat = lstatSync(file);
  check(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.size === pin.archiveBytes &&
      sha256(readFileSync(file)) === pin.archiveSha256,
  );
  if (binding.platform === "win32") windowsPublisher(required(PRODUCTION_WINDOWS_PUBLISHER));
  if (binding.platform === "darwin") required(approvedMacTeam());
  const request = policy.parse(await provider.manifestPolicy(binding));
  approvedReleaseKey(
    PRODUCTION_RELEASE_TRUST,
    { ...request, platform: binding.platform, arch: binding.arch, version },
    Date.now(),
  );
  // host() issued this unique frozen object. A structural copy is never a permit.
  permits.set(binding, { provider, request: Object.freeze(request) });
  return binding;
}

export async function sealRelease(binding) {
  const authority = permits.get(binding);
  permits.delete(binding);
  check(authority && process.env.OCW_RELEASE_BUILD === "1" && isDeepStrictEqual(host(), binding));
  const before = await packageObservation(binding, false);
  const original = await measure(release, binding, false);
  const { provider, request } = authority;
  // produceRelease verifies the returned signature against reviewed pins,
  // then signs and checks both Linux package sidecars when applicable.
  const signed = await produceRelease(
    {
      release,
      platform: binding.platform,
      arch: binding.arch,
      version: binding.tag.slice(1),
      ...request,
      trust: PRODUCTION_RELEASE_TRUST,
    },
    (request) => provider.signDigest(binding, request),
  );
  const staging = mkdtempSync(join(release, ".seal-"));
  try {
    const feed = join(staging, signed.name);
    writeFileSync(feed, signed.yaml, { mode: 0o600, flag: "wx" });
    original.unchanged();
    for (const row of signed.signatures ?? [])
      writeFileSync(join(release, row.name), row.text, { mode: 0o600, flag: "wx" });
    renameSync(feed, join(release, signed.name));
    const after = await packageObservation(binding, true);
    check(after.archive === before.archive && after.executable === before.executable);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function copyAssets(source, destination, names) {
  for (const name of names)
    copyFileSync(join(source, name), join(destination, name), constants.COPYFILE_EXCL);
}
async function temporary(work) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "ocw-delivery-")));
  try {
    return await work(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// The private provider commits a write-once object and its authenticated
// inventory together. Local staging is disposable and never shared by hosts.
async function stage() {
  const binding = host();
  const provider = await approvedReleaseProvider("store", binding);
  check(process.env.OCW_RELEASE_BUILD === "1");
  const observed = await packageObservation(binding, true);
  const source = await measure(release, binding);
  const review = inventory.parse({ ...binding, ...observed, files: source.files });
  await temporary(async (directory) => {
    copyAssets(
      release,
      directory,
      review.files.map((file) => file.name),
    );
    source.unchanged();
    const committed = await provider.store(binding, directory, structuredClone(review));
    check(isDeepStrictEqual(inventory.parse(required(committed)), review));
    await verifyHandoff(binding, directory, review);
    source.unchanged();
  });
}

async function receive(binding, provider, directory) {
  // receive authenticates the producer, immutable object and run independently
  // of the contents. No mutable release alias or caller-supplied path is used.
  const review = inventory.parse(required(await provider.receive(binding, directory)));
  await verifyHandoff(binding, directory, review);
  return review;
}

async function collect(draft = false) {
  const request = releaseContext(process.env);
  const provider = await approvedReleaseProvider("receive", request);
  // Require the owner-controlled immutability setting before opening the draft.
  check((await provider.immutablePublication(request)) === true);
  const destination = resolve(draft ? "received" : "out");
  if (!draft) mkdirSync(destination, { mode: 0o700 });
  const names = [];
  const observations = [];
  for (const platform of Object.keys(channels)) {
    const binding = target(request, platform);
    await temporary(async (directory) => {
      const review = await receive(binding, provider, directory);
      const expected = assetNames(binding.tag.slice(1), platform);
      if (!draft) copyAssets(directory, destination, expected);
      const final = await measure(destination, binding);
      check(isDeepStrictEqual(final.files, review.files));
      const proof = await proofFor(directory, binding);
      observations.push(() => {
        final.unchanged();
        check(Date.now() < proof.expiresAt);
      });
      names.push(...expected);
    });
  }
  if (draft) {
    // Compare the actual download with authenticated inputs, independently of
    // checksums generated by the release writer or the contents of its stage.
    for (const [name, source] of [
      ["install.sh", resolve("source/scripts/install.sh")],
      ["SHA256SUMS", resolve("out/SHA256SUMS")],
    ]) {
      const input = await readReleaseMetadata(source);
      const downloaded = await readReleaseMetadata(join(destination, name));
      check(input.text === downloaded.text);
      observations.push(input.unchanged, downloaded.unchanged);
      names.push(name);
    }
  }
  exact(destination, names.sort());
  check((await provider.immutablePublication(request)) === true);
  exact(destination, names.sort());
  for (const confirm of observations) confirm();
  if (draft) return;
  // Only a complete, verified list reaches the draft step.
  process.stdout.write(`${names.join("\n")}\n`);
}

// Derive the expected installation from the signed private delivery. This
// comparison alone can neither issue a result nor create a release.
export async function releaseImage(binding, directory, review) {
  await checkHandoff(binding, directory, review);
  const metadata = await readReleaseMetadata(join(directory, channels[binding.platform]));
  const version = binding.tag.slice(1);
  const layout = releaseLayout(version, binding.platform);
  const primary = review.files.find((row) => row.name === layout.primary);
  const channel = review.files.find((row) => row.name === channels[binding.platform]);
  check(createHash("sha512").update(metadata.text).digest("base64") === channel.sha512);
  metadata.unchanged();
  return Object.freeze({
    version,
    revision: binding.revision,
    publisher: review.publisher,
    feed: sha256(metadata.text),
    payload: Buffer.from(primary.sha512, "base64").toString("hex"),
    archive: review.archive,
    executable: review.executable,
  });
}

export function checkAvailability(context, releaseId, successor, observed) {
  const binding = coordinate.parse(context);
  check(binding.tag === `v${successor.version}` && binding.revision === successor.revision);
  const channel = `https://github.com/${repository}/releases/download/${binding.tag}/${channels[binding.platform]}`;
  const expected = {
    releaseId: counter.parse(releaseId),
    tag: binding.tag,
    revision: binding.revision,
    latest: true,
    draft: false,
    prerelease: false,
    immutable: true,
    channel,
    feed: hash.parse(successor.feed),
    payload: z
      .string()
      .regex(/^[a-f0-9]{128}$/)
      .parse(successor.payload),
  };
  check(isDeepStrictEqual(observed, expected));
}

const formats = { darwin: "mac-app", win32: "nsis-user", linux: "appimage" };
async function expectedTransition(binding, releaseId, provider) {
  const { reviewedInputs } = await import("./installed-upgrade.mjs");
  const { successor, helpers } = await temporary(async (directory) => {
    const review = await receive(binding, provider, directory);
    const successor = await releaseImage(binding, directory, review);
    const copy = review.files.find((item) => item.name.endsWith(".resources.json"));
    const metadata = await readReleaseMetadata(join(directory, copy.name));
    check(createHash("sha512").update(metadata.text).digest("base64") === copy.sha512);
    const { daemon, checkout } = checkRuntimeManifest(metadata.text, binding.platform, binding.arch);
    metadata.unchanged();
    return { successor, helpers: { daemon, checkout } };
  });
  const predecessor = required(await provider.signedPredecessor(binding, releaseId));
  const { platform, arch } = binding;
  const inputs = reviewedInputs({ platform, arch, format: formats[platform], predecessor, successor });
  const available = async () => {
    checkAvailability(binding, releaseId, successor, required(await provider.canonical(binding, releaseId)));
  };
  await available();
  const transition = Object.freeze({ ...binding, releaseId, inputs: sha256(JSON.stringify(inputs)) });
  return { inputs, available, transition, helpers };
}

const desktopObservations = new WeakMap();

// A serialized receipt (or a successful upgrade alone) cannot reach the
// recording operation. The original runner consumes the result exactly once.
export async function requireDesktopObservation(observed, row, runner) {
  const issued = desktopObservations.get(observed);
  desktopObservations.delete(observed);
  check(issued && issued.runner === runner && isDeepStrictEqual(row, issued.transition));
  const { requireInstalledRelease } = await import("./installed-upgrade.mjs");
  await requireInstalledRelease(issued.pair, issued.inputs);
  check(Date.now() < issued.expiresAt);
  return issued.observations;
}

// The continuity observer reads the protected host's fixed release and dist
// directories. Recheck those sources against the independently transferred
// successor and the installed bytes after the native and API observations.
async function finalImage(binding, runner, inputs, helpers) {
  const { platform, arch } = binding;
  const { successor } = inputs;
  const metadata = await readReleaseMetadata(join(release, channels[platform]));
  check(sha256(metadata.text) === successor.feed);
  const proof = await proofFor(release, binding);
  check(publisher(platform, proof) === successor.publisher);
  check(Buffer.from(proof.files[0].sha512, "base64").toString("hex") === successor.payload);
  const path = await runner.installedResources();
  const archive = await inspectPackage(path, platform, arch, dist);
  check(
    archive.releaseBuild &&
      archive.version === successor.version &&
      archive.sha256 === successor.archive &&
      archive.executableSha256 === successor.executable,
  );
  checkResourceCopy(release, platform, archive);
  const resources = checkRuntimeManifest(archive.manifest.toString("utf8"), platform, arch);
  check(resources.daemon === helpers.daemon && resources.checkout === helpers.checkout);
  check((await runner.verifyPublisher(path, archive.executableSha256)) === true);
  check(path === (await runner.installedResources()));
  metadata.unchanged();
  check(Date.now() < proof.expiresAt);
  return proof.expiresAt;
}

async function qualify() {
  const binding = host();
  const releaseId = counter.parse(required(process.env.OCW_RELEASE_ID));
  const provider = await approvedReleaseProvider("installed", Object.freeze({ ...binding, releaseId }));
  const { inputs, available, transition, helpers } = await expectedTransition(binding, releaseId, provider);
  const { observeInstalledRelease, requireInstalledRelease } = await import("./installed-upgrade.mjs");
  const { observeDesktopContinuity } = await import("./desktop-evidence.mjs");
  const runner = required(await provider.isolatedRunner(transition));
  const pair = await observeInstalledRelease(runner, inputs);
  await requireInstalledRelease(pair, inputs);
  await available();

  // This eighth, independent journey tests shell reattachment. It cannot
  // replace a physical wake, which has its own operator evidence class.
  const expected = await runner.beginContinuity();
  const [target] = expected.targets;
  check(target.binaries.daemon === helpers.daemon && target.binaries.checkout === helpers.checkout);
  const continuity = await observeDesktopContinuity(expected, runner);
  check(
    continuity.kind === "signed-installed" &&
      continuity.scenario === "desktop-continuity" &&
      continuity.target === `${binding.platform}-${binding.arch}` &&
      continuity.authorization === target.authorization &&
      isDeepStrictEqual(continuity.binaries, target.binaries) &&
      isDeepStrictEqual(continuity.inputs, expected.inputs) &&
      continuity.inputs.revision === binding.revision,
  );
  await available();
  const expiresAt = await finalImage(binding, runner, inputs, helpers);
  await requireInstalledRelease(pair, inputs);

  const observed = Object.freeze({ ...pair, continuity });
  const digest = (kind, value) => sha256(JSON.stringify({ transition, kind, value }));
  const observations = Object.freeze({
    upgrade: digest("installed-upgrade", pair.upgrade),
    recovery: digest("installed-recovery", pair.recovery),
    continuity: digest("desktop-continuity", continuity),
  });
  desktopObservations.set(observed, { runner, transition, pair, inputs, observations, expiresAt });
  const evidence = sha256(JSON.stringify({ transition, observations }));
  const saved = required(await provider.record(transition, observed));
  check(!desktopObservations.has(observed) && isDeepStrictEqual(saved, { ...transition, evidence }));
  await requireInstalledRelease(pair, inputs);
  check(Date.now() < expiresAt);
}

async function confirm() {
  const request = releaseContext(process.env);
  const releaseId = counter.parse(required(process.env.OCW_RELEASE_ID));
  const provider = await approvedReleaseProvider("review", Object.freeze({ ...request, releaseId }));
  const digests = new Set();
  for (const platform of Object.keys(channels)) {
    const binding = target(request, platform);
    const { transition, available } = await expectedTransition(binding, releaseId, provider);
    // Fetch separately authenticated, immutable job attestations. A caller
    // cannot supply files, workflow outputs or copied installation receipts.
    const row = required(await provider.authenticatedRecord(transition));
    await available();
    const evidence = hash.parse(row.evidence);
    check(!digests.has(evidence) && isDeepStrictEqual(row, { ...transition, evidence }));
    digests.add(evidence);
  }
  check(digests.size === 3);
}

export async function runReleaseGate(action) {
  switch (action) {
    case "--preflight":
      abortRelease(await prepareRelease(process.env.TAG?.slice(1)));
      break;
    case "--stage":
      await stage();
      break;
    case "--collect":
      await collect();
      break;
    case "--verify-draft":
      await collect(true);
      break;
    case "--qualify":
      await qualify();
      break;
    case "--confirm":
      await confirm();
      break;
    default:
      throw denied();
  }
}

if (import.meta.main) {
  try {
    check(process.argv.length === 3);
    await runReleaseGate(process.argv[2]);
  } catch (error) {
    const missing = error instanceof MissingInput;
    console.error(missing ? "Desktop release inputs unavailable" : "Desktop release refused");
    process.exitCode = missing ? 3 : 1;
  }
}
