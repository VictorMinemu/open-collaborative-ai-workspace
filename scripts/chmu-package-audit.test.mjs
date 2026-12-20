import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { profiles, reviewGraph, verifyFrozen } from "./chmu-package-audit.mjs";

const hash = (v) => createHash("sha256").update(v).digest("hex");
const lock = hash("lock");
const pdf = {
  name: "pdfkit",
  version: "0.20.2",
  repository: "foliojs/pdfkit",
  license: "MIT",
  verdict: "OK",
  sha512: `sha512-${Buffer.alloc(64, 1).toString("base64")}`,
  releaseAgeDays: 90,
  scripts: [],
  compatible: true,
  verified: true,
  provenance: "registry",
  plugins: [],
};
const graph = {
  profile: "pdf",
  lock,
  base: hash("base"),
  policy: hash("policy"),
  artifacts: [pdf],
  unrelatedChanges: [],
  reviewedAt: Date.now(),
};
test("requires the exact graph, package origin, immutable artifacts, compatibility and policy", () => {
  assert.equal(profiles.mobile["react-native"], "0.88.1");
  const reviewed = reviewGraph(graph, graph);
  assert.match(reviewed, /^[a-f0-9]{64}$/);
  for (const change of [
    { name: "wrong" },
    { version: "latest" },
    { version: "0.21.0" },
    { verdict: "SLOP" },
    { verdict: "ASSUMED" },
    { verdict: "SUS" },
    { scripts: ["postinstall"] },
    { plugins: ["other"] },
    { compatible: false },
    { releaseAgeDays: 1 },
    { sha512: "" },
    { repository: "other" },
  ]) {
    const rejected = { ...graph, artifacts: [{ ...pdf, ...change }] };
    assert.throws(() => reviewGraph(rejected, graph));
    assert.throws(() => reviewGraph(rejected, rejected));
  }
  for (const change of [
    { lock: hash("drift") },
    { unrelatedChanges: ["other"] },
    { policy: "" },
    { reviewedAt: 1 },
  ])
    assert.throws(() => reviewGraph({ ...graph, ...change }, graph));
});

test("the exact lock must enumerate each archive once and preserve pnpm's own graph", () => {
  const policy = "saveExact: true\nminimumReleaseAge: 10080\nallowBuilds:\n  esbuild: false\n";
  const manager = "---\nlockfileVersion: '9.0'\nimporters:\n  .:\n    packageManagerDependencies: {}\n";
  const unchanged = "  old@1.0.0:\n    resolution: {integrity: " + pdf.sha512 + "}\n";
  const addition = "  pdfkit@0.20.2:\n    resolution: {integrity: " + pdf.sha512 + "}\n";
  const prefix =
    manager + "---\nlockfileVersion: '9.0'\nimporters:\n  apps/api:\n    dependencies: {}\npackages:\n";
  const base = prefix + unchanged + "snapshots:\n";
  const locked = prefix + unchanged + addition + "snapshots:\n";
  function verify(lock) {
    const approved = { ...graph, base: hash(base), lock: hash(lock), policy: hash(policy) };
    return verifyFrozen({ base, lock, policy, graph: approved, approval: approved });
  }
  assert.match(verify(locked), /^[a-f0-9]{64}$/);
  for (const extra of [
    unchanged,
    "  extra@1.0.0:\n    resolution: {}\n",
    "  extra@1.0.0:\n    resolution: {tarball: file:other.tgz}\n",
    "  extra@1.0.0:\n    resolution: {integrity: " + pdf.sha512 + "}\n",
  ]) {
    assert.throws(() => verify(locked.replace("snapshots:", extra + "snapshots:")));
  }
  assert.throws(() =>
    verify(locked.replace("packageManagerDependencies: {}", "packageManagerDependencies: null")),
  );
});

const source = hash("reviewed Agent build");
const { "@types/react": types, ...runtime } = profiles.mobile;
const manifest = {
  name: "@ocw/mobile",
  version: "0.1.0",
  private: true,
  license: "AGPL-3.0-only",
  main: "index.ts",
  engines: { node: ">=24.22.1 <25" },
  scripts: {
    typecheck: "tsc --noEmit -p tsconfig.json",
    test: "vitest run --root ../.. --project unit apps/mobile/src",
  },
  dependencies: { "@ocw/contracts": "workspace:*", ...runtime },
  devDependencies: { "@types/react": types },
};
const importer = Object.entries({
  dependencies: manifest.dependencies,
  devDependencies: manifest.devDependencies,
})
  .flatMap(([section, deps]) => [
    `    ${section}:`,
    ...Object.entries(deps).map(([name, target]) => {
      const key = name.startsWith("@") ? `'${name}'` : name;
      const version =
        name === "@ocw/contracts"
          ? "link:../../packages/contracts"
          : name === "react-native" || name.startsWith("expo")
            ? target + "(react@19.3.0)"
            : target;
      return `      ${key}:\n        specifier: ${target}\n        version: ${version}`;
    }),
  ])
  .join("\n");
const prefix =
  "---\nlockfileVersion: '9.0'\nimporters:\n  .: {}\n  apps/web:\n    dependencies:\n      react:\n        specifier: 19.3.0\n        version: 19.3.0\n";
const baseMobile = prefix + "packages:\n  react@19.3.0: {}\nsnapshots:\n  react@19.3.0: {}\n";
const lockedMobile = baseMobile.replace("packages:", "  apps/mobile:\n" + importer + "\npackages:");
const mobileInputs = {
  manifest,
  base: baseMobile,
  lock: lockedMobile,
  source,
  web: "web-passed",
  graph: {
    webRevision: source,
    bundled: {
      react: "19.3.0",
      "react-native": "0.88.1",
      "expo-secure-store": "~58.0.3",
      "expo-notifications": "~58.1.9",
    },
  },
};
test("the mobile lock and importer require the current Agent proof and a single reviewed SDK tree", async () => {
  const { verifyMobileInputs } = await import("./chmu-package-audit.mjs");
  verifyMobileInputs(mobileInputs);
  for (const field of [
    { source: hash("different") },
    { web: "unreviewed" },
    { graph: { ...mobileInputs.graph, bundled: { ...mobileInputs.graph.bundled, react: "19.3.1" } } },
    { manifest: { ...manifest, scripts: { ...manifest.scripts, prepare: "run" } } },
    { manifest: { ...manifest, dependencies: { ...manifest.dependencies, expo: "^58.0.25" } } },
    { manifest: { ...manifest, dependencies: { ...manifest.dependencies, extra: "1.2.3" } } },
    { manifest: { ...manifest, devDependencies: { ...manifest.devDependencies, react: runtime.react } } },
    {
      lock: lockedMobile.replace(
        "  apps/mobile:",
        "  apps/mobile:\n    optionalDependencies: {}\n  apps/mobile:",
      ),
    },
    { lock: lockedMobile.replace("link:../../packages/contracts", "link:../elsewhere") },
    { lock: lockedMobile.replace("0.88.1(react@19.3.0)", "0.88.1(react@19.3.1)") },
    { lock: lockedMobile.replace("version: 19.3.0", "version: 19.3.0(updatedPeer)") },
    { lock: lockedMobile + "  react@19.3.1: {}\n" },
    { lock: lockedMobile.replace("  react@19.3.0: {}", "  react@19.3.0: {}\n  react@19.3.1: {}") },
    {
      lock: lockedMobile.replace(
        "snapshots:\n  react@19.3.0: {}",
        "snapshots:\n  react@19.3.0:\n    dependencies:\n      extra: 1.2.3",
      ),
    },
  ])
    assert.throws(() => verifyMobileInputs({ ...mobileInputs, ...field }));
});
test("the inactive mobile template contains only the six approved pins and workspace contracts", async () => {
  const { readFileSync } = await import("node:fs");
  assert.deepEqual(
    JSON.parse(readFileSync(new URL("../apps/mobile/package.manifest.json", import.meta.url), "utf8")),
    manifest,
  );
});

test("a mobile solve cannot rewrite the bootstrap, top-level policy or unknown workspace sections", async () => {
  const { verifyMobileInputs } = await import("./chmu-package-audit.mjs");
  function policy(value) {
    return value
      .replace(
        "importers:\n",
        "settings:\n  autoInstallPeers: false\n\noverrides:\n  safe: 1.2.3\n\nimporters:\n",
      )
      .replace("snapshots:\n", "ignoredOptionalDependencies:\n  - forbidden\n\nsnapshots:\n");
  }
  const base = policy(baseMobile),
    lock = policy(lockedMobile);
  verifyMobileInputs({ ...mobileInputs, base, lock });
  for (const changed of [
    lock.replace("9.0", "9.1"),
    lock.replace("false", "true"),
    lock.replace("1.2.3", "2.0.0"),
    lock.replace("forbidden", "different"),
    lock.replace("ignoredOptionalDependencies:\n  - forbidden\n\n", ""),
    lock.replace("packages:\n", "newUnknown: 1\npackages:\n"),
    lock.replace("snapshots:\n", "settings: {}\nsnapshots:\n"),
    lock + "unreviewed: {}\n",
    "---\nlockfileVersion: '9.0'\n" + lock,
  ]) {
    assert.throws(() => verifyMobileInputs({ ...mobileInputs, base, lock: changed }), /workspace policy/i);
  }
});
