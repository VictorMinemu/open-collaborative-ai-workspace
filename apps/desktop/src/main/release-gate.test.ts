import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { releaseLayout, verifyReleaseFeed } from "./release-proof";
import { appImage, manual } from "./testing-linux-release";

const scripts = new URL("../../scripts/", import.meta.url);
const source = new URL("release-gate.mjs", scripts);
const workflow = readFileSync(new URL("../../../../.github/workflows/release.yml", import.meta.url), "utf8");
const req = createRequire(import.meta.url);
const yaml = createRequire(req.resolve("electron-updater"))("js-yaml");
const pipeline = yaml.load(workflow, { schema: yaml.JSON_SCHEMA });
const { jobs } = pipeline;
const platforms = ["darwin", "win32", "linux"] as const;
const version = "2.4.1";
const hash = (text: string, algorithm = "sha256") => createHash(algorithm).update(text).digest("hex");
const release = {
  tag: "v2.4.1",
  revision: "1".repeat(40),
  workflow: "2".repeat(40),
  run: "123456",
  attempt: "2",
};
const env = {
  TAG: release.tag,
  OCW_RELEASE_REVISION: release.revision,
  GITHUB_WORKFLOW_SHA: release.workflow,
  GITHUB_SHA: release.revision,
  GITHUB_RUN_ID: release.run,
  GITHUB_RUN_ATTEMPT: release.attempt,
  GITHUB_REPOSITORY: "VictorMinemu/open-collaborative-ai-workspace",
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF: "refs/tags/v2.4.1",
  GITHUB_REF_PROTECTED: "true",
};
const read = (name: string) => readFileSync(new URL(name, scripts), "utf8");
const gate = async () => import(source.href);
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock("../../scripts/release-provider.mjs");
  vi.doUnmock("../../scripts/release-roles.mjs");
  vi.doUnmock("../../scripts/runtime-inputs.mjs");
  vi.doUnmock("../../scripts/release-proof.mjs");
  vi.doUnmock("../../scripts/installed-upgrade.mjs");
  vi.doUnmock("../../scripts/desktop-evidence.mjs");
  vi.doUnmock("../../scripts/package-security.mjs");
  vi.doUnmock("node:url");
  vi.doUnmock("./release-proof");
  vi.doUnmock("./mac-swap");
  vi.doUnmock("./windows-publisher");
  vi.doUnmock("node:child_process");
  vi.resetModules();
  for (const directory of dirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function createFixture(platform: (typeof platforms)[number]) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "ocw-gate-")));
  dirs.push(directory);
  const layout = releaseLayout(version, platform);
  const feed = { darwin: "latest-mac.yml", win32: "latest.yml", linux: "latest-linux.yml" }[platform];
  const signatures = platform === "linux" ? layout.payloads.map((name) => `${name}.sig`) : [];
  const names = [...layout.names, feed, ...signatures].sort();
  const manifest = {
    schema: 1,
    platform,
    arch: layout.arch,
    application: hash("app"),
    node: hash("node"),
    license: hash("license"),
    daemon: hash("daemon"),
    checkout: hash("checkout"),
    folders: platform === "win32" ? null : hash("folders"),
    files: 2,
    tree: hash("tree"),
  };
  const files = names.map((name) => {
    const bytes = name.endsWith(".resources.json")
      ? `${JSON.stringify(manifest)}\n`
      : `inert fixture ${name}`;
    writeFileSync(join(directory, name), bytes, { flag: "wx" });
    return {
      name,
      size: Buffer.byteLength(bytes),
      sha512: createHash("sha512").update(bytes).digest("base64"),
    };
  });
  const binding = { ...release, platform, arch: layout.arch };
  const review = {
    ...binding,
    files,
    archive: hash("archive"),
    executable: hash("executable"),
    publisher: hash("publisher"),
  };
  return { binding, review, directory, names, feed, layout };
}

it("preserves the original triggers while removing write authority and signing from pull requests", () => {
  expect(Object.keys(pipeline.on).sort()).toEqual(["pull_request", "push", "workflow_dispatch"]);
  expect(pipeline.on.push.tags).toEqual(["v*.*.*"]);
  expect(pipeline.on.pull_request.paths).toEqual([
    "apps/desktop/**",
    "apps/local-runtime/**",
    ".github/workflows/release.yml",
  ]);
  expect(pipeline.permissions).toEqual({ contents: "read" });
  for (const job of [jobs.prepare, jobs.desktop, jobs.seal])
    expect(job.permissions ?? pipeline.permissions).toEqual({ contents: "read" });
  expect(jobs.desktop.environment).toBeUndefined();
  expect(JSON.stringify(jobs.desktop)).not.toContain("github.token");
  expect(JSON.stringify(jobs.desktop)).not.toContain("secrets.");
  expect(JSON.stringify(jobs.desktop)).toContain("test:update");
  expect(JSON.stringify(jobs.desktop)).not.toContain("release upload");
  expect(commands(jobs.desktop)).toContain("https://nodejs.org/dist/v24.22.1/");
  expect(commands(jobs.desktop)).toContain("pin.archiveSha256");
  expect(commands(jobs.seal)).not.toContain("nodejs.org");
  expect(JSON.stringify(jobs.seal)).not.toContain("github.token");
  expect(jobs.seal.environment).toBe("desktop-release-signing");
  expect(jobs.seal.if).toContain("github.event_name != 'pull_request'");
  expect(jobs.publish.permissions).toEqual({ contents: "write" });
  expect(jobs.publish.environment).toBe("desktop-release-publication");
  expect(jobs.publish.needs).toContain("seal");
  expect(jobs.publish.if).toContain("needs.seal.result == 'success'");
  expect(workflow).not.toContain("upload-artifact");
  expect(workflow).not.toContain("continue-on-error");
  for (const job of Object.values(jobs) as { steps: { uses?: string; with?: Record<string, unknown> }[] }[]) {
    for (const step of job.steps)
      if (step.uses) {
        expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
        if (step.uses.startsWith("actions/checkout@")) expect(step.with?.["persist-credentials"]).toBe(false);
      }
  }
});

function commands(job: { steps: { run?: string }[] }) {
  return job.steps.map((row) => row.run ?? "").join("\n");
}

it("requires all native producers, artifact inspection and dry checks before immutable private staging", () => {
  const rows = jobs.seal.strategy.matrix.include;
  expect(rows.map((row: { platform: string }) => row.platform).sort()).toEqual([...platforms].sort());
  const steps = commands(jobs.seal);
  let prior = -1;
  for (const step of [
    "release-gate.mjs --preflight",
    "pnpm --filter @ocw/desktop package",
    "node apps/desktop/scripts/check-package.mjs",
    `node apps/desktop/scripts/check-update-manifest.mjs --version "\${TAG#v}" --release-build`,
    "installed-upgrade.mjs --dry-run",
    "installed-recovery.mjs --dry-run",
    "release-gate.mjs --stage",
  ]) {
    expect(steps.indexOf(step), step).toBeGreaterThan(prior);
    prior = steps.indexOf(step);
  }
  expect(steps).not.toContain("sudo");
  expect(steps).not.toContain("--no-seal");
  expect(steps).not.toContain("gh release");
  expect(steps).toContain("--ignore-scripts");
  expect(jobs.seal.env.OCW_RELEASE_BUILD).toBe("1");
  expect(jobs.desktop.env.OCW_RELEASE_BUILD).toBe("0");
});

it("retains dispatch and latest guards and allows only verified files through the draft", () => {
  expect(commands(jobs.prepare)).toContain('release-tag.mjs dispatch "$TAG"');
  expect(commands(jobs.prepare)).toContain('check-runtime-version.mjs "$TAG"');
  const steps = commands(jobs.publish);
  for (const required of [
    "release-gate.mjs --collect",
    "gh release create",
    "--draft",
    "--verify-tag",
    "gh release upload",
    "SHA256SUMS",
    "gh release download",
    "sha256sum --check",
    'release-tag.mjs latest "$TAG" "$current"',
    'gh release edit "$TAG" --draft=false --latest="$mark"',
  ])
    expect(steps).toContain(required);
  expect(steps.indexOf("--collect")).toBeLessThan(steps.indexOf("gh release upload"));
  expect(steps.indexOf("sha256sum --check")).toBeLessThan(steps.indexOf("release-gate.mjs --verify-draft"));
  expect(steps.indexOf("release-gate.mjs --verify-draft")).toBeLessThan(steps.indexOf("gh release edit"));
  const reader = jobs.publish.steps.find((step: { run?: string }) => step.run?.includes("--verify-draft"));
  expect(reader.env?.GH_TOKEN).toBeUndefined();
  expect(steps).not.toContain("out/*");
  expect(steps).not.toContain("--clobber");
  expect(steps).not.toContain("pnpm --filter @ocw/desktop package");
});

it("joins the actual native package to the independent release producer before any runtime probe", () => {
  const build = read("package.mjs");
  expect(build.indexOf("prepareRelease(")).toBeGreaterThan(0);
  expect(build.indexOf("prepareRelease(")).toBeLessThan(build.indexOf('join(root, "scripts", "build.mjs")'));
  for (const statement of ["macRelease.finish(", "winRelease.build(", "writeResourceCopy("])
    expect(build.indexOf("sealRelease(")).toBeGreaterThan(build.indexOf(statement));
  const probe = read("check-package.mjs");
  expect(probe.indexOf("verifyReleasePackage(")).toBeGreaterThan(0);
  expect(probe.indexOf("verifyReleasePackage(")).toBeLessThan(probe.indexOf("standaloneDaemon(installed"));
});

it("requires a protected canonical tag event and a matching scoped source, workflow and run", async () => {
  const { releaseContext } = await gate();
  expect(releaseContext(env)).toEqual(release);
  const dispatch = {
    ...env,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: release.workflow,
  };
  expect(releaseContext(dispatch)).toEqual(release);
  for (const change of [
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_REPOSITORY: "other/other" },
    { GITHUB_REF: "refs/heads/main" },
    { TAG: "v2.4.1-rc.1" },
    { GITHUB_SHA: "3".repeat(40) },
    { GITHUB_WORKFLOW_SHA: "invalid" },
    { GITHUB_RUN_ATTEMPT: "0" },
    { OCW_RELEASE_REVISION: "unverified" },
    { GITHUB_RUN_ID: "" },
  ])
    expect(() => releaseContext({ ...env, ...change })).toThrow();
});

it.each(platforms)("measures only complete, target-bound current %s handoffs", async (platform) => {
  const { assetNames, checkHandoff } = await gate();
  const { binding, review, directory, names, feed, layout } = createFixture(platform);
  expect(assetNames(version, platform)).toEqual(names);
  await expect(checkHandoff(binding, directory, review)).resolves.toBeUndefined();
  for (const row of [
    { ...review, revision: "3".repeat(40) },
    { ...review, arch: "ia32" },
    { ...review, attempt: "1" },
    { ...review, files: review.files.filter((f) => f.name !== feed) },
    { ...review, files: [...review.files, review.files[0]] },
  ])
    await expect(checkHandoff(binding, directory, row)).rejects.toThrow();
  for (const name of names.filter(
    (n) =>
      n.endsWith(".blockmap") || n.endsWith(".sig") || n.endsWith(".resources.json") || n === layout.primary,
  )) {
    const file = join(directory, name);
    const previous = readFileSync(file);
    writeFileSync(file, "changed helper or package");
    await expect(checkHandoff(binding, directory, review)).rejects.toThrow();
    unlinkSync(file);
    await expect(checkHandoff(binding, directory, review)).rejects.toThrow();
    writeFileSync(file, previous, { flag: "wx" });
  }
  mkdirSync(join(directory, "extra"));
  await expect(checkHandoff(binding, directory, review)).rejects.toThrow();
});

it("never treats a dry inventory as a signed release, even on the expected target", async () => {
  const { verifyHandoff } = await gate();
  const { binding, review, directory } = createFixture("linux");
  await expect(verifyHandoff(binding, directory, review)).rejects.toThrow();
});

function invoke(args: string[], values: Record<string, string> = {}) {
  return spawnSync(process.execPath, [fileURLToPath(source), ...args], {
    encoding: "utf8",
    timeout: 15000,
    env: { SystemRoot: process.env.SystemRoot, ...values },
  });
}
it("returns a distinct, redacted result for missing reviewed providers or private transfer", () => {
  for (const action of ["--preflight", "--stage", "--collect", "--verify-draft"]) {
    const result = invoke([action], { ...env, OCW_RELEASE_TARGET: process.platform });
    expect(result.status).toBe(3);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe("Desktop release inputs unavailable");
  }
  const extra = invoke(["--stage", "private-label"], env);
  expect(extra.status).toBe(1);
  expect(extra.stderr.trim()).toBe("Desktop release refused");
});

it("identifies absent release context without conflating it with an invalid request", () => {
  const missing = invoke(["--preflight"]);
  expect(missing.status).toBe(3);
  expect(missing.stderr.trim()).toBe("Desktop release inputs unavailable");
  const invalid = invoke(["--preflight"], { ...env, GITHUB_EVENT_NAME: "pull_request" });
  expect(invalid.status).toBe(1);
  expect(invalid.stderr.trim()).toBe("Desktop release refused");
});

it("separates prepublication dry checks from every installed platform and rejects a skipped job", () => {
  expect(jobs.publish.outputs.available).toBeDefined();
  const writer = commands(jobs.publish);
  expect(writer.lastIndexOf("releases/latest")).toBeGreaterThan(writer.indexOf("gh release edit"));
  expect(jobs.installed.needs).toContain("publish");
  expect(jobs.installed.if).toContain("needs.publish.outputs.available == 'true'");
  expect(jobs.installed.environment).toBe("desktop-installed-observation");
  expect(jobs.qualification.environment).toBe("desktop-release-review");
  expect(jobs.qualification.needs).toContain("installed");
  expect(jobs.qualification.if).toContain("always()");
  expect(commands(jobs.qualification)).toContain('"$OBSERVED" == success');
  expect(jobs.qualification.env.OBSERVED).toContain("needs.installed.result");
  const targets = jobs.installed.strategy.matrix.include;
  expect(targets.map(({ platform, arch }: { platform: string; arch: string }) => [platform, arch])).toEqual([
    ["darwin", "arm64"],
    ["win32", "x64"],
    ["linux", "x64"],
  ]);
  expect(new Set(targets.map((item: { runner: string }) => item.runner)).size).toBe(3);
  for (const job of [jobs.installed, jobs.qualification]) {
    expect(job.permissions ?? pipeline.permissions).toEqual({ contents: "read" });
    const steps = commands(job);
    for (const forbidden of [
      "--dry-run",
      "test:update",
      "--feed",
      "--no-seal",
      "gh release",
      "--no-sandbox",
      "sudo",
    ])
      expect(steps).not.toContain(forbidden);
    expect(JSON.stringify(job)).not.toContain("github.token");
    expect(JSON.stringify(job)).not.toContain("secrets.");
    expect(job.env.OCW_RELEASE_ID).toContain("needs.publish.outputs.release_id");
  }
  expect(commands(jobs.installed)).toContain("release-gate.mjs --qualify");
  expect(commands(jobs.qualification)).toContain("release-gate.mjs --confirm");
});

it.each(platforms)(
  "ties the public %s channel to immutable bytes and the exact attested handoff",
  async (platform) => {
    const { checkAvailability, releaseImage } = await gate();
    const { binding, review, feed, layout, directory } = createFixture(platform);
    const observed = await releaseImage(binding, directory, review);
    const successor = {
      version,
      revision: binding.revision,
      publisher: review.publisher,
      executable: review.executable,
      archive: review.archive,
      payload: hash(`inert fixture ${layout.primary}`, "sha512"),
      feed: hash(`inert fixture ${feed}`),
    };
    expect(observed).toEqual(successor);
    const served = {
      releaseId: "359",
      tag: binding.tag,
      revision: binding.revision,
      latest: true,
      draft: false,
      prerelease: false,
      immutable: true,
      channel: `https://github.com/${env.GITHUB_REPOSITORY}/releases/download/${binding.tag}/${feed}`,
      feed: successor.feed,
      payload: successor.payload,
    };
    expect(checkAvailability(binding, "359", successor, served)).toBeUndefined();
    for (const change of [
      { releaseId: "360" },
      { draft: true },
      { latest: false },
      { prerelease: true },
      { immutable: false },
      { channel: "offline" },
      { revision: "4".repeat(40) },
      { tag: "v2.4.0" },
      { feed: hash("earlier") },
      { payload: hash("earlier", "sha512") },
      { skipped: true },
    ])
      expect(() => checkAvailability(binding, "359", successor, { ...served, ...change })).toThrow();
    writeFileSync(join(directory, feed), "a different feed");
    await expect(releaseImage(binding, directory, review)).rejects.toThrow();
  },
);

it("requires fresh protected accounts across the ordinary transition and each recovery", async () => {
  const { claimAccount } = await import(new URL("installed-upgrade.mjs", scripts).href);
  const accounts = new Set<string>();
  const machines = new Set<string>();
  const host = { account: hash("one"), instance: hash("one-machine") };
  expect(claimAccount(accounts, machines, host)).toBeUndefined();
  for (const other of [host, { ...host, instance: hash("other") }, { ...host, account: hash("other") }])
    expect(() => claimAccount(accounts, machines, other)).toThrow();
  expect(accounts.size).toBe(1);
  expect(machines.size).toBe(1);
});

it("refuses synthetic, serialized and partial receipt pairs at the installed gate", async () => {
  const { requireInstalledRelease, observeInstalledRelease, dryUpgrade } = await import(
    new URL("installed-upgrade.mjs", scripts).href
  );
  const { dryRecovery } = await import(new URL("installed-recovery.mjs", scripts).href);
  const { upgradeFixture } = await import("../../e2e/support/installed-profile");
  const { inputs } = upgradeFixture("linux");
  const simulated = { upgrade: dryUpgrade(), recovery: dryRecovery() };
  for (const pair of [
    simulated,
    { ...simulated, upgrade: { ...simulated.upgrade, kind: "signed-installed" } },
    {},
    null,
  ])
    await expect(requireInstalledRelease(pair, inputs)).rejects.toThrow("Installed upgrade unavailable");
  await expect(observeInstalledRelease(undefined, inputs)).rejects.toThrow("Installed upgrade unavailable");
});

it("leaves all protected installed entry points closed without an approved independent observer", () => {
  for (const action of ["--qualify", "--confirm"]) {
    const result = invoke([action], { ...env, OCW_RELEASE_ID: "359", OCW_RELEASE_TARGET: process.platform });
    expect(result.status).toBe(3);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe("Desktop release inputs unavailable");
  }
});

it("checks the release ID before looking up an installed or reviewer identity", () => {
  for (const action of ["--qualify", "--confirm"]) {
    const missing = invoke([action], { ...env, OCW_RELEASE_TARGET: process.platform });
    expect(missing.status).toBe(3);
    const invalid = invoke([action], { ...env, OCW_RELEASE_TARGET: process.platform, OCW_RELEASE_ID: "01" });
    expect(invalid.status).toBe(1);
    expect(invalid.stderr.trim()).toBe("Desktop release refused");
  }
});

it("does not accept provider selection or an implicit job from workflow inputs", async () => {
  const { approvedReleaseProvider } = await gate();
  await expect(approvedReleaseProvider("receive", release)).rejects.toThrow(
    "Desktop release inputs unavailable",
  );
  for (const action of ["--collect", "--verify-draft"]) {
    const result = invoke([action], { ...env, OCW_RELEASE_PROVIDER: "unreviewed", GITHUB_JOB: "seal" });
    expect(result.status).toBe(3);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe("Desktop release inputs unavailable");
  }
});

it("runs native helper signing in the permit process and retires the permit on every exit", () => {
  const script = read("package.mjs");
  expect(script).toContain("withNativePackage(permit,");
  expect(script).toContain('await import("./build.mjs")');
  expect(script).toMatch(/finally\s*\{\s*if \(permit\) abortRelease\(permit\)/);
});

function nativeBoundary(platform: "darwin" | "win32", native: object, policy: object) {
  const arch = platform === "darwin" ? "arm64" : "x64";
  const { directory } = createFixture(platform);
  const target = { platform, arch, version, release: true };
  const claimed = vi.fn((input) => {
    if (input.platform !== platform || input.arch !== arch || (input.version && input.version !== version))
      throw Error("changed target");
    return { version, publisher: Object.freeze(native), policy, root: directory };
  });
  vi.stubGlobal("process", Object.create(process, { platform: { value: platform }, arch: { value: arch } }));
  vi.doMock("../../scripts/release-provider.mjs", () => ({ nativePackageFor: claimed }));
  return { directory, target, claimed };
}

it("uses the authorized Developer ID for this version and rechecks the nested helper after signing", async () => {
  const team = "TEST000001";
  const identity = `Developer ID Application: Synthetic (${team})`;
  let timestamp = true;
  const run = vi.fn((tool: string, args: string[]) => {
    expect(tool).toBe("/usr/bin/codesign");
    if (args.includes("--sign")) {
      expect(args).toContain(identity);
      writeFileSync(args.at(-1)!, "signed");
    }
    return `Authority=${identity}\nTeamIdentifier=${team}\nCodeDirectory v=20500 flags=0x10000(runtime)\n${timestamp ? "Timestamp=present" : ""}`;
  });
  const policy = { identity };
  const { target, claimed } = nativeBoundary(
    "darwin",
    { team, identity, keyId: hash("key"), run, notarize: vi.fn() },
    policy,
  );
  vi.doMock("./mac-swap", () => ({ approvedMacTeam: () => team }));
  const { productionMacRelease } = await import("../../scripts/mac-release.mjs");
  const mac = productionMacRelease(target);
  expect(claimed).toHaveBeenCalledOnce();
  const row = {
    ...target,
    protocol: 1,
    basename: "ocw-control",
    base64: Buffer.from("inert").toString("base64"),
    bytes: 5,
    sha256: hash("inert"),
  };
  const input = { control: { purpose: "local", targets: [row] } };
  const again = structuredClone(input);
  await mac.signDesktopHelpers(input);
  expect(row.sha256).toBe(hash("signed"));
  timestamp = false;
  await expect(mac.signDesktopHelpers(again)).rejects.toThrow();
  expect(again.control.targets[0]?.sha256).toBe(hash("inert"));
  expect(() => productionMacRelease({ ...target, version: "2.4.2" })).toThrow();
  policy.identity = `Developer ID Application: Other (${team})`;
  expect(() => productionMacRelease(target)).toThrow();
});

it("pins the SignTool bytes and authority throughout a protected Windows helper run", async () => {
  const pin = { name: "Synthetic", certificateSha256: hash("publisher") };
  const timestamp = "https://timestamp.example.test/";
  const policy = { path: "", sha256: hash("pinned"), timestamp };
  const execute = vi.fn((tool: string, args: readonly string[]) => {
    expect(tool).toBe(policy.path);
    const file = args.at(-1)!;
    const bytes = readFileSync(file);
    bytes.writeUInt32LE(bytes.length, 248);
    bytes.writeUInt32LE(16, 252);
    writeFileSync(file, Buffer.concat([bytes, Buffer.alloc(16)]));
  });
  const { target, directory, claimed } = nativeBoundary(
    "win32",
    { keyId: hash("key"), sign: execute },
    policy,
  );
  const verify = vi.fn();
  vi.doMock("node:child_process", async () => ({
    ...(await vi.importActual<typeof import("node:child_process")>("node:child_process")),
    execFileSync: verify,
  }));
  vi.doMock("./windows-publisher", async () => ({
    ...(await vi.importActual<typeof import("./windows-publisher")>("./windows-publisher")),
    PRODUCTION_WINDOWS_PUBLISHER: pin,
    inspectWindowsSignature: () => ({
      status: "Valid",
      signatureType: "Authenticode",
      publisherName: pin.name,
      certificateSha256: pin.certificateSha256,
      chainTrusted: true,
      timestampTrusted: true,
    }),
  }));
  policy.path = join(directory, "signtool.exe");
  writeFileSync(policy.path, "pinned");
  const { windowsRelease } = await import(new URL("windows-release.mjs", scripts).href);
  const windows = windowsRelease(target);
  expect(claimed).toHaveBeenCalledOnce();
  const image = Buffer.alloc(512);
  image.write("MZ");
  image.writeUInt32LE(80, 60);
  image.write("PE", 80);
  image.writeUInt16LE(0x8664, 84);
  image.writeUInt16LE(0x20b, 104);
  const metadata = {
    ...target,
    basename: "ocw-control.exe",
    base64: image.toString("base64"),
    bytes: image.length,
    sha256: createHash("sha256").update(image).digest("hex"),
  };
  const control = () => windows.signDesktopHelpers({ control: { targets: [{ ...metadata }] } });
  control();
  expect(execute.mock.calls[0]?.[1]).toEqual([
    "sign",
    "/fd",
    "sha256",
    "/tr",
    timestamp,
    "/td",
    "sha256",
    "/n",
    pin.name,
    expect.any(String),
  ]);
  expect(verify).toHaveBeenCalledWith(
    policy.path,
    ["verify", "/pa", "/all", "/tw", expect.any(String)],
    expect.any(Object),
  );
  writeFileSync(policy.path, "altered");
  expect(control).toThrow();
  expect(execute).toHaveBeenCalledOnce();
  writeFileSync(policy.path, "pinned");
  for (const value of ["http://timestamp.example.test/", "https://user@timestamp.example.test/"]) {
    policy.timestamp = value;
    expect(() => windowsRelease(target)).toThrow();
  }
});

it("rejects either missing, exchanged or altered Linux sidecar despite a valid release envelope", async () => {
  const { directory, feed, layout } = createFixture("linux");
  const { produceRelease, inspectRelease } = await import(new URL("release-proof.mjs", scripts).href);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  const keyId = createHash("sha256").update(der).digest("hex");
  const now = Date.now();
  const trust = {
    keys: [
      {
        role: "desktop-release",
        keyId,
        publicKey: der.toString("base64url"),
        targets: ["linux-x64"],
        fromVersion: version,
        throughVersion: version,
        notBefore: now - 1,
        expiresAt: now + 120000,
      },
    ],
    revoked: [],
  };
  const options = {
    platform: "linux",
    arch: "x64",
    version,
    release: directory,
    trust,
    keyId,
    issuedAt: now,
    expiresAt: now + 60000,
  };
  const files = [appImage(), manual("amd64", version)].map((bytes, i) => {
    const url = layout.payloads[i]!;
    unlinkSync(join(directory, `${url}.sig`));
    writeFileSync(join(directory, url), bytes);
    return { url, size: bytes.length, sha512: createHash("sha512").update(bytes).digest("base64") };
  });
  const info = { version, path: layout.primary, files, sha512: files[0]!.sha512 };
  writeFileSync(join(directory, feed), JSON.stringify(info));
  const output = await produceRelease(options, ({ digest }: { digest: string }) =>
    sign(null, Buffer.from(digest, "base64url"), privateKey).toString("base64url"),
  );
  writeFileSync(join(directory, feed), output.yaml);
  const sealed = yaml.load(output.yaml);
  expect(
    verifyReleaseFeed(sealed, { platform: "linux", arch: "x64", expectedVersion: version }, trust).keyId,
  ).toBe(keyId);
  for (const item of output.signatures) writeFileSync(join(directory, item.name), item.text);
  await expect(inspectRelease(options)).resolves.toMatchObject({ keyId });
  for (const index of [0, 1]) {
    const row = output.signatures[index];
    const path = join(directory, row.name);
    unlinkSync(path);
    await expect(inspectRelease(options)).rejects.toThrow();
    for (const text of [
      output.signatures[1 - index].text,
      JSON.stringify({ ...JSON.parse(row.text), signature: "A".repeat(86) }),
    ]) {
      writeFileSync(path, text);
      await expect(inspectRelease(options)).rejects.toThrow();
    }
    writeFileSync(path, row.text);
  }
});

it.each(platforms)("an upgrade-only record never satisfies independent %s review", async (platform) => {
  const { releaseMethods } = await import(new URL("release-roles.mjs", scripts).href);
  const releaseId = "55";
  const rows = platforms.map((name) => ({
    ...release,
    platform: name,
    arch: releaseLayout(version, name).arch,
    releaseId,
    inputs: hash(name),
  }));
  const transition = rows.find((item) => item.platform === platform)!;
  const observations = {
    upgrade: hash("upgrade"),
    recovery: hash("recovery"),
    continuity: hash("reattachment"),
  };
  const evidence = hash(JSON.stringify({ transition, observations }));
  const record = { ...transition, evidence };
  const response: Record<string, unknown> = { namespace: "desktop", reviewed: true, record };
  const read = vi.fn(async () => response);
  const reviewer = releaseMethods({ role: "review", binding: { ...release, releaseId } }, read, vi.fn(), {
    transitions: rows,
  });
  await expect(reviewer.authenticatedRecord(transition)).rejects.toThrow();
  response.observations = observations;
  await expect(reviewer.authenticatedRecord(transition)).resolves.toEqual(record);
  for (const invalid of [
    { ...observations, recovery: undefined },
    { ...observations, continuity: undefined },
    { ...observations, continuity: observations.upgrade },
    { ...observations, upgrade: observations.recovery, recovery: observations.upgrade },
    { ...observations, wake: hash("sleep") },
  ]) {
    response.observations = invalid;
    await expect(reviewer.authenticatedRecord(transition)).rejects.toThrow();
  }
  const reads = read.mock.calls.length;
  for (const patch of [
    { releaseId: "56" },
    { inputs: hash("stale") },
    { arch: "other" },
    { revision: "3".repeat(40) },
  ])
    await expect(reviewer.authenticatedRecord({ ...transition, ...patch })).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(reads);
});

it("does not issue a desktop record for an upgrade or a reconstructed continuity receipt", async () => {
  const { requireDesktopObservation } = await gate();
  const { upgradeFixture } = await import("../../e2e/support/installed-profile");
  const { inputs } = upgradeFixture("win32");
  const row = {
    ...release,
    platform: "win32",
    arch: "x64",
    releaseId: "55",
    inputs: hash(JSON.stringify(inputs)),
  };
  const upgrade = { upgrade: inputs, recovery: { rows: Array.from({ length: 6 }) } };
  for (const candidate of [
    upgrade,
    { ...upgrade, continuity: { kind: "signed-installed", scenario: "desktop-continuity" } },
  ])
    await expect(requireDesktopObservation(candidate, row, {})).rejects.toThrow();
});

it("keeps the in-process helper compiler inside a claimed Mac permit and refuses arbitrary outputs", async () => {
  const { directory } = createFixture("darwin");
  const team = "TEST000001";
  const identity = `Developer ID Application: Local Recorder (${team})`;
  const archive = "inert node input";
  writeFileSync(join(directory, "archive"), archive);
  const peer = generateKeyPairSync("ed25519");
  const der = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" });
  const keyId = createHash("sha256").update(der).digest("hex");
  const now = Date.now();
  const trust = {
    keys: [
      {
        role: "desktop-release",
        keyId,
        publicKey: der.toString("base64url"),
        targets: ["darwin-arm64"],
        fromVersion: version,
        throughVersion: version,
        notBefore: now - 1000,
        expiresAt: now + 120_000,
      },
    ],
    revoked: [],
  };
  vi.stubGlobal(
    "process",
    Object.create(process, {
      platform: { value: "darwin" },
      arch: { value: "arm64" },
      env: {
        value: {
          ...env,
          OCW_RELEASE_BUILD: "1",
          OCW_RELEASE_TARGET: "darwin",
          OCW_NODE_ARCHIVES: directory,
          GITHUB_JOB: "seal",
          GITHUB_WORKFLOW_REF: `${env.GITHUB_REPOSITORY}/.github/workflows/release.yml@${env.GITHUB_REF}`,
        },
      },
    }),
  );
  vi.doMock("./mac-swap", () => ({ approvedMacTeam: () => team }));
  vi.doMock("./release-proof", async () => ({
    ...(await vi.importActual<typeof import("./release-proof")>("./release-proof")),
    PRODUCTION_RELEASE_TRUST: trust,
  }));
  vi.doMock("../../scripts/runtime-inputs.mjs", () => ({
    runtimeInput: () => ({ archive: "archive", archiveSha256: hash(archive), archiveBytes: archive.length }),
  }));
  const run = vi.fn((tool: string, args: readonly string[]) => {
    expect(tool).toBe("/usr/bin/codesign");
    if (args.includes("--sign")) writeFileSync(args.at(-1)!, "signed");
    return `Authority=${identity}\nTeamIdentifier=${team}\nTimestamp=present\nCodeDirectory flags=0x10000(runtime)\n`;
  });
  const notarize = vi.fn();
  let authorized = true;
  const adapter = {
    publicKey: peer.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    nativePolicy: { identity },
    nativePublisher: vi.fn(async () => ({ keyId, identity, team, run, notarize })),
    async exchange(bytes: Buffer) {
      const { operation, payload } = JSON.parse(bytes.toString());
      const issuedAt = Date.now();
      const value =
        operation === "authorize"
          ? { expiresAt: now + 60_000 }
          : operation === "manifestPolicy"
            ? { keyId, issuedAt: now, expiresAt: now + 60_000 }
            : operation === "nativePublisher" && payload.keyId === keyId && authorized;
      const receipt = {
        request: createHash("sha256").update(bytes).digest("hex"),
        issuedAt,
        expiresAt: issuedAt + 5000,
        value,
      };
      const signature = sign(
        null,
        Buffer.from(`ocw/release-provider/v1\0${JSON.stringify(receipt)}`),
        peer.privateKey,
      ).toString("base64url");
      return Buffer.from(JSON.stringify({ ...receipt, signature }));
    },
  };
  vi.doMock("../../scripts/release-roles.mjs", async () => ({
    ...(await vi.importActual<Record<string, unknown>>("../../scripts/release-roles.mjs")),
    selectReviewedPeer: () => adapter,
  }));
  const { prepareRelease, abortRelease } = await gate();
  const { nativePackageFor, nativePublisherFor, withNativePackage } = await import(
    new URL("release-provider.mjs", scripts).href
  );
  const { productionMacRelease } = await import("../../scripts/mac-release.mjs");
  const target = { platform: "darwin", arch: "arm64", version };
  const permit = await prepareRelease(version);
  const row = {
    ...target,
    protocol: 1,
    basename: "ocw-control",
    base64: Buffer.from("inert").toString("base64"),
    bytes: 5,
    sha256: hash("inert"),
  };
  await withNativePackage(permit, async () => {
    const mac = productionMacRelease(target);
    await mac.signDesktopHelpers({ control: { purpose: "local", targets: [row] } });
    expect(row.sha256).toBe(hash("signed"));
    expect(() => nativePackageFor({ ...target, version: "2.4.2" })).toThrow();
  });
  expect(run).toHaveBeenCalledTimes(3);
  expect(() => nativePackageFor(target)).toThrow();
  await expect(nativePublisherFor(permit)).rejects.toThrow();
  abortRelease(permit);
  for (const command of ["wrong-tool", "wrong-file", "wrong-ticket"]) {
    const other = await prepareRelease(version);
    await expect(
      withNativePackage(other, async () => {
        const { publisher } = nativePackageFor(target);
        if (command === "wrong-ticket") return publisher.notarize(join(directory, "archive"));
        const tool = command === "wrong-tool" ? "unapproved" : "/usr/bin/codesign";
        return publisher.run(tool, Object.freeze(["--display", "--verbose=4", join(directory, "archive")]));
      }),
    ).rejects.toThrow();
  }
  authorized = false;
  const attempts = adapter.nativePublisher.mock.calls.length;
  await expect(withNativePackage(await prepareRelease(version), vi.fn())).rejects.toThrow();
  expect(adapter.nativePublisher).toHaveBeenCalledTimes(attempts);
  expect(run).toHaveBeenCalledTimes(3);
  expect(notarize).not.toHaveBeenCalled();
});

// Stop short of issuance. These isolated boundaries exercise production gate
// ordering and realistic handoff bytes without a signed install or live job.
it("does not write when recovery, reattachment, availability or the final installed image is missing", async () => {
  const { directory, binding, layout, feed, review, names } = createFixture("linux");
  const releaseId = "55";
  const selected = join(directory, "release");
  mkdirSync(selected);
  const copy = (destination: string) => {
    for (const name of names) writeFileSync(join(destination, name), readFileSync(join(directory, name)));
  };
  copy(selected);
  const archive = {
    sha256: review.archive,
    executableSha256: review.executable,
    version,
    releaseBuild: true,
    manifest: readFileSync(join(directory, layout.names.at(-1)!)),
  };
  const successor = {
    version,
    revision: binding.revision,
    archive: review.archive,
    executable: review.executable,
    publisher: review.publisher,
    feed: hash(`inert fixture ${feed}`),
    payload: hash(`inert fixture ${layout.primary}`, "sha512"),
  };
  const predecessor = {
    ...successor,
    version: "2.4.0",
    revision: "4".repeat(40),
    feed: hash("prior"),
    payload: hash("prior", "sha512"),
    archive: hash("prior archive"),
  };
  const target = {
    kind: "signed-installed",
    target: "linux-x64",
    authorization: hash("approved"),
    binaries: {
      archive: review.archive,
      executable: review.executable,
      daemon: hash("daemon"),
      checkout: hash("checkout"),
      control: hash("control"),
    },
  };
  const expected = {
    inputs: {
      revision: binding.revision,
      source: hash("source"),
      fixtures: hash("fixtures"),
      tools: hash("tools"),
      policy: hash("policy"),
    },
    targets: [target],
  };
  let fault = "";
  const runner = {
    beginContinuity: vi.fn(async () => {
      if (fault === "missing") throw Error("missing independent journey");
      if (fault === "helper")
        return {
          ...expected,
          targets: [{ ...target, binaries: { ...target.binaries, checkout: hash("changed") } }],
        };
      return expected;
    }),
    installedResources: vi.fn(async () => directory),
    verifyPublisher: vi.fn(async () => true),
  };
  let reads = 0;
  const provider = {
    receive: async (row: object, destination: string) => {
      expect(row).toEqual(binding);
      copy(destination);
      return review;
    },
    signedPredecessor: async () => predecessor,
    canonical: async () => {
      reads++;
      return {
        releaseId,
        tag: binding.tag,
        revision: binding.revision,
        latest: fault !== `stale-${reads}`,
        draft: false,
        prerelease: false,
        immutable: true,
        channel: `https://github.com/${env.GITHUB_REPOSITORY}/releases/download/${binding.tag}/${feed}`,
        feed: successor.feed,
        payload: successor.payload,
      };
    },
    isolatedRunner: async () => runner,
    record: vi.fn(),
  };
  const simulated = { upgrade: { synthetic: true }, recovery: { synthetic: true } };
  const upgrade = vi.fn(async (source: unknown, inputs: unknown) => {
    expect(source).toBe(runner);
    expect(inputs).toEqual({ platform: "linux", arch: "x64", format: "appimage", predecessor, successor });
    return simulated;
  });
  const continuity = vi.fn(async (policy: unknown, source: unknown) => {
    expect(source).toBe(runner);
    expect(policy).toEqual(expected);
    return {
      ...target,
      inputs: expected.inputs,
      scenario: "desktop-continuity",
      binaries: {
        ...target.binaries,
        control: fault === "control" ? hash("stale") : target.binaries.control,
      },
    };
  });
  const inspect = vi.fn(async () => ({ ...archive, sha256: hash("changed installed archive") }));
  vi.stubGlobal(
    "process",
    Object.create(process, {
      platform: { value: "linux" },
      arch: { value: "x64" },
      env: { value: { ...env, OCW_RELEASE_ID: releaseId, OCW_RELEASE_TARGET: "linux" } },
    }),
  );
  vi.doMock("node:url", async () => ({
    ...(await vi.importActual<typeof import("node:url")>("node:url")),
    fileURLToPath: (url: URL | string) =>
      String(url).includes("scripts/release-gate.mjs")
        ? join(directory, "scripts", "release-gate.mjs")
        : fileURLToPath(url),
  }));
  vi.doMock("../../scripts/runtime-inputs.mjs", () => ({
    runtimeInput: () => ({ executableSha256: hash("node"), licenseSha256: hash("license") }),
  }));
  vi.doMock("../../scripts/release-proof.mjs", async () => ({
    ...(await vi.importActual<Record<string, unknown>>("../../scripts/release-proof.mjs")),
    inspectRelease: async () => ({
      files: layout.names.map((name) => review.files.find((row) => row.name === name)),
      keyId: review.publisher,
      expiresAt: Date.now() + 60000,
    }),
  }));
  vi.doMock("../../scripts/release-provider.mjs", () => ({ resolveReleaseProvider: async () => provider }));
  vi.doMock("../../scripts/package-security.mjs", () => ({
    inspectPackage: inspect,
    checkResourceCopy: vi.fn(),
  }));
  vi.doMock("../../scripts/installed-upgrade.mjs", async () => ({
    ...(await vi.importActual<Record<string, unknown>>("../../scripts/installed-upgrade.mjs")),
    observeInstalledRelease: upgrade,
    requireInstalledRelease: async (value: unknown) => {
      if (value !== simulated || fault === "recovery") throw Error("missing recovery");
    },
  }));
  vi.doMock("../../scripts/desktop-evidence.mjs", () => ({ observeDesktopContinuity: continuity }));
  const { runReleaseGate } = await gate();
  for (const scenario of ["recovery", "stale-2", "missing", "helper", "control", "stale-3", "final-image"]) {
    fault = scenario;
    reads = 0;
    vi.clearAllMocks();
    await expect(runReleaseGate("--qualify")).rejects.toThrow();
    expect(upgrade).toHaveBeenCalledOnce();
    expect(runner.beginContinuity).toHaveBeenCalledTimes(["recovery", "stale-2"].includes(fault) ? 0 : 1);
    expect(continuity).toHaveBeenCalledTimes(["control", "stale-3", "final-image"].includes(fault) ? 1 : 0);
    expect(inspect).toHaveBeenCalledTimes(fault === "final-image" ? 1 : 0);
    expect(provider.record).not.toHaveBeenCalled();
  }
});
