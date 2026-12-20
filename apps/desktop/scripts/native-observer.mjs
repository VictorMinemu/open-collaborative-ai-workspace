// Read-only acceptance boundary for the protected runner. No credentials,
// launch arguments, executable overrides or recorded "pass" files are inputs.
// The local CLI has no native driver and cannot issue an installation result.
import { randomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { PRODUCTION_RELEASE_TRUST } from "../src/main/release-proof.ts";
import { checkResourceCopy, inspectPackage } from "./package-security.mjs";
import { inspectRelease } from "./release-proof.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const release = join(root, "release");
const dist = join(root, "dist");
const destinations = {
  darwin: "mac-arm64/OCW.app/Contents/Resources",
  linux: "linux-unpacked/resources",
  win32: "win-unpacked/resources",
};
const denied = () => new Error("Desktop observation unavailable");
const scenarios = z.enum([
  "window-hardening",
  "installed-upgrade",
  "installed-recovery",
  "desktop-continuity",
]);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const image = z.strictObject({ archive: hash, executable: hash });
const correlation = { run: hash, episode: hash, elapsedMs: z.int().min(0).max(3_600_000) };
const roles = z.enum(["onboarding", "offline", "login", "main", "quick", "chat", "file"]);
const windowSample = z.strictObject({
  ...image.shape,
  ...correlation,
  process: z.int().positive(),
  endpointOwner: z.int().positive(),
  daemons: z.literal(1),
  roles: z.array(roles).min(1).max(roles.options.length),
  mode: z.literal("ordinary"),
  launch: z.literal("os"),
  inspected: z.literal(false),
});
const apiSample = z.strictObject({
  ...correlation,
  accepted: z.int().min(1).max(10_000),
  failures: z.literal(0),
  activeWriters: z.literal(1),
});

function requireObservation(condition) {
  if (!condition) throw denied();
}

async function compare(scenario, measure, native, api, challenge) {
  scenarios.parse(scenario);
  const before = image.parse(await measure());
  const desktop = windowSample.parse(await native(challenge));
  const outcome = apiSample.parse(await api(challenge));
  const after = image.parse(await measure());
  const visible = new Set(desktop.roles);
  requireObservation(
    desktop.executable === before.executable &&
      desktop.archive === before.archive &&
      after.executable === before.executable &&
      after.archive === before.archive &&
      desktop.process !== desktop.endpointOwner &&
      (!challenge || challenge === desktop.run) &&
      desktop.run === outcome.run &&
      desktop.episode === outcome.episode &&
      visible.size === desktop.roles.length &&
      visible.has("main") &&
      (scenario !== "window-hardening" || visible.size === roles.options.length),
  );
  // Neither process ids, server identities, member data nor private locations
  // leave this verifier. The scenario driver owns any additional assertions.
  return {
    scenario,
    windows: visible.size,
    accepted: outcome.accepted,
    daemons: desktop.daemons,
    elapsedMs: Math.max(desktop.elapsedMs, outcome.elapsedMs),
  };
}

export async function observeDevelopment(scenario, sources) {
  try {
    const result = await compare(scenario, sources.inspect, sources.native, sources.api);
    return { kind: "instrumented-development", ...result };
  } catch {
    throw denied();
  }
}

async function inspectDirectory(scenario) {
  requireObservation(scenario === "window-hardening");
  const resources = realpathSync(join(release, destinations[process.platform]));
  const archive = await inspectPackage(resources, process.platform, process.arch, dist);
  requireObservation(!archive.releaseBuild);
  return { kind: "unsigned-directory", scenario, archives: 1, installed: 0 };
}

// An installed transition needs both immutable release inventories. A single
// build's directory cannot be restaged between the two process observations.
const directory = z.string().min(1).max(32767);
const inputs = z.strictObject({ release: directory, dist: directory });
const pair = z.strictObject({ predecessor: inputs, successor: inputs });
const selection = z.strictObject({
  artifacts: pair,
  stage: z.enum(["predecessor", "successor"]),
  version: z.string().max(32),
  ...image.shape,
});
function contains(parent, child) {
  const name = relative(parent, child);
  return !isAbsolute(name) && name !== ".." && !name.startsWith(`..${sep}`);
}

export function pinObservationInputs(artifacts, installed = []) {
  try {
    const roots = Object.values(pair.parse(artifacts)).flatMap(({ release, dist }) => [release, dist]);
    const samples = z.array(directory).max(2).parse(installed);
    const pinned = [...roots, ...samples].map((path, i) => {
      requireObservation(isAbsolute(path) && realpathSync(path) === path);
      const stat = lstatSync(path, { bigint: true });
      requireObservation(stat.isDirectory() && stat.ino !== 0n);
      for (const other of roots.slice(0, i))
        requireObservation(!contains(other, path) && !contains(path, other));
      return { path, dev: stat.dev, ino: stat.ino };
    });
    return () => {
      try {
        for (const { path, dev, ino } of pinned) {
          const stat = lstatSync(path, { bigint: true });
          requireObservation(
            stat.isDirectory() && stat.dev === dev && stat.ino === ino && realpathSync(path) === path,
          );
        }
      } catch {
        throw denied();
      }
    };
  } catch {
    throw denied();
  }
}

// Protected callers supply native application and API observations separately.
// The artifact inspection is never supplied by the caller. Both stages must
// match the trusted release, the OS publisher and the original installation.
// A publisher and OS facilities are deliberately unavailable in ordinary jobs.
export async function observeInstalled(scenario, runner, selected) {
  try {
    scenarios.parse(scenario);
    requireObservation(
      PRODUCTION_RELEASE_TRUST.keys.length > 0 &&
        runner &&
        typeof runner.installedResources === "function" &&
        typeof runner.verifyPublisher === "function" &&
        typeof runner.native === "function" &&
        typeof runner.api === "function" &&
        !("inspect" in runner),
    );
    const platform = process.platform;
    const arch = process.arch;
    const resources = await runner.installedResources();
    requireObservation(
      realpathSync(resources) === resources && resources !== join(release, destinations[platform]),
    );
    const input = selected === undefined ? undefined : selection.parse(selected);
    requireObservation(!input || scenario === "installed-upgrade" || scenario === "installed-recovery");
    const source = input ? input.artifacts[input.stage] : { release, dist };
    const unchanged = input && pinObservationInputs(input.artifacts, [resources]);
    const measure = async () => {
      requireObservation(resources === (await runner.installedResources()));
      unchanged?.();
      const archive = await inspectPackage(resources, platform, arch, source.dist);
      requireObservation(archive.releaseBuild);
      if (input)
        requireObservation(
          input.version === archive.version &&
            input.archive === archive.sha256 &&
            input.executable === archive.executableSha256,
        );
      await inspectRelease({
        release: source.release,
        version: archive.version,
        platform,
        arch,
        trust: PRODUCTION_RELEASE_TRUST,
      });
      checkResourceCopy(source.release, platform, archive);
      requireObservation((await runner.verifyPublisher(resources, archive.executableSha256)) === true);
      unchanged?.();
      return { archive: archive.sha256, executable: archive.executableSha256 };
    };
    const result = await compare(
      scenario,
      measure,
      (run) => runner.native(run),
      (run) => runner.api(run),
      randomBytes(32).toString("hex"),
    );
    return { kind: "signed-installed", ...result };
  } catch {
    throw denied();
  }
}

if (import.meta.main) {
  try {
    const [mode, option, scenario, ...extra] = process.argv.slice(2);
    requireObservation(
      option === "--scenario" && extra.length === 0 && (mode === "--directory" || mode === "--installed"),
    );
    const result =
      mode === "--directory" ? await inspectDirectory(scenario) : await observeInstalled(scenario);
    console.log(JSON.stringify(result));
  } catch {
    console.error(denied().message);
    process.exitCode = 1;
  }
}
