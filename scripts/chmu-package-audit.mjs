import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { checkWebEvidence, sourceRevision } from "./chmu-evidence.mjs";

export const profiles = {
  pdf: { pdfkit: "0.20.2" },
  mobile: {
    expo: "58.0.25",
    "react-native": "0.88.1",
    react: "19.3.0",
    "expo-secure-store": "58.0.3",
    "expo-notifications": "58.1.9",
    "@types/react": "19.3.0",
  },
};
const repos = {
  pdfkit: "foliojs/pdfkit",
  expo: "expo/expo",
  "expo-secure-store": "expo/expo",
  "expo-notifications": "expo/expo",
  "react-native": "react/react-native",
  react: "react/react",
  "@types/react": "DefinitelyTyped/DefinitelyTyped",
};
export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const read = (file) => readFileSync(file, "utf8");

// The reviewed artifact list comes from the immutable archive checks, never from package code.
// Both the approval digest and the lockfile must match again before a no-script install.
export function reviewGraph(graph, approved) {
  const direct = profiles[graph.profile];
  assert.ok(direct && Object.hasOwn(profiles, graph.profile));
  assert.deepEqual(graph, approved, "The reviewed dependency graph changed");
  assert.ok(graph.reviewedAt <= Date.now() && Date.now() - graph.reviewedAt < 7 * 86400000, "Review expired");
  for (const field of ["lock", "policy", "base"]) assert.match(graph[field], /^[a-f0-9]{64}$/);
  assert.deepEqual(graph.unrelatedChanges, []);
  const seen = new Set();
  for (const a of graph.artifacts) {
    const id = `${a.name}@${a.version}`;
    assert.ok(!seen.has(id));
    seen.add(id);
    if (a.verdict === "SLOP") throw Error("Refused package");
    if (a.verdict !== "OK")
      throw Error(
        `blocking-human: inspect https://npmjs.com/package/${a.name}/v/${a.version} and the exact registry archive`,
      );
    assert.match(a.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
    if (Object.hasOwn(direct, a.name)) {
      assert.equal(a.version, direct[a.name]);
      assert.equal(a.repository, repos[a.name]);
    }
    assert.match(a.repository, /^[\w.-]+\/[\w.-]+$/);
    assert.ok(a.verified === true && a.compatible === true && a.releaseAgeDays >= 7);
    assert.match(a.sha512, /^sha512-[A-Za-z0-9+/]{86}==$/);
    assert.match(a.license, /^(MIT|ISC|Apache-2\.0|BSD-[23]-Clause|0BSD|BlueOak-1\.0\.0|Unlicense)$/);
    assert.ok(["registry", "attested"].includes(a.provenance));
    assert.deepEqual(a.scripts, []);
    if (graph.profile === "pdf") assert.deepEqual(a.plugins, []);
    else for (const plugin of a.plugins) assert.match(plugin, /^[a-f0-9]{64}$/);
  }
  for (const [name, version] of Object.entries(direct)) assert.ok(seen.has(`${name}@${version}`));
  if (graph.profile === "mobile") {
    assert.ok(graph.reviewedWeb === true && graph.reactResolutions === 1);
    assert.equal(graph.sdk, 58);
    assert.ok(graph.artifacts.some((a) => a.name === "expo-notifications" && a.plugins.length));
  }
  return digest(JSON.stringify(graph));
}

// pnpm 12 writes the package manager in a separate YAML document. The
// workspace’s registry section must account for every entry, including any
// entry whose resolution is outside the reviewed SHA-512 format.
function packages(lock) {
  const docs = lock.split(/^---$/m);
  const workspace = docs.pop();
  const sections = workspace.split("\npackages:\n");
  assert.equal(sections.length, 2);
  const section = sections[1].split(/^\S/m, 1)[0];
  const deps = new Map();
  for (const entry of section.split(/(?=^ {2}\S)/m)) {
    if (!entry.trim()) continue;
    const match = /^ {2}('?)([^'\s]+)\1:\n {4}resolution: \{integrity: (sha512-[A-Za-z0-9+/]{86}==)\}\n/.exec(
      entry,
    );
    assert.ok(match, "Unrecognized package archive");
    const [, , key, integrity] = match;
    assert.equal(entry.match(/^ {4}resolution:/gm)?.length, 1);
    assert.ok(!deps.has(key), "Duplicate package archive");
    deps.set(key, integrity);
  }
  assert.ok(deps.size > 0);
  return { manager: docs, deps };
}
// Only pnpm's checked, expanded importer format is accepted. A second section,
// an alias, a new peer context on an existing consumer or an extra direct
// dependency must be reviewed before the workspace can be enabled.
function lockRows(lock, section) {
  const body = lock
    .split(/^---$/m)
    .at(-1)
    .split("\n" + section + ":\n");
  assert.equal(body.length, 2);
  const rows = new Map();
  for (const row of body[1].split(/^\S/m, 1)[0].split(/(?=^ {2}\S)/m)) {
    if (!row.trim()) continue;
    const match = /^ {2}('?)([^'\s]+)\1:(?:\n| \{\}\n)/.exec(row);
    assert.ok(match && !rows.has(match[2]));
    rows.set(match[2], row.trimEnd());
  }
  return rows;
}

// Keep the bootstrap documents and every non-row workspace byte, including
// settings in between the mutable sections and future unknown top-level keys.
// Plain pnpm mapping headers are the only boundaries that can introduce rows.
function frozenWorkspace(lock) {
  const documents = lock.split(/^---$/m);
  const workspace = documents.pop();
  const sections = workspace.split(/(?=^\S)/m);
  return [
    ...documents,
    sections.map((value) =>
      /^(?:importers|packages|snapshots):\n/.test(value) ? value.split("\n", 1)[0] : value,
    ),
  ];
}

export function verifyMobileInputs({ manifest, base, lock, graph, source, web }) {
  assert.equal(web, "web-passed");
  assert.match(source, /^[0-9a-f]{64}$/);
  assert.equal(graph.webRevision, source);
  const { "@types/react": types, ...runtime } = profiles.mobile;
  assert.deepEqual(manifest, {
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
  });
  assert.deepEqual(graph.bundled, {
    react: runtime.react,
    "react-native": runtime["react-native"],
    "expo-secure-store": "~" + runtime["expo-secure-store"],
    "expo-notifications": "~" + runtime["expo-notifications"],
  });
  assert.deepEqual(frozenWorkspace(lock), frozenWorkspace(base), "Changed workspace policy");
  for (const section of ["importers", "packages", "snapshots"]) {
    const previous = lockRows(base, section),
      next = lockRows(lock, section);
    for (const [key, value] of previous)
      assert.equal(next.get(key), value, `Changed ${section} entry for ${key}`);
    if (section !== "importers") {
      assert.deepEqual(
        [...next.keys()].filter((k) => k.startsWith("react@")),
        ["react@" + runtime.react],
      );
      continue;
    }
    assert.deepEqual(
      [...next.keys()].filter((k) => !previous.has(k)),
      ["apps/mobile"],
    );
    const lines = next.get("apps/mobile").split("\n").slice(1);
    for (const group of ["dependencies", "devDependencies"]) {
      assert.equal(lines.shift(), "    " + group + ":");
      const expected = new Map(Object.entries(manifest[group]));
      while (expected.size) {
        const name = /^ {6}('?)([\w@/-]+)\1:$/.exec(lines.shift())?.[2];
        assert.ok(expected.has(name));
        const spec = expected.get(name);
        expected.delete(name);
        assert.equal(lines.shift(), "        specifier: " + spec);
        const resolution = /^ {8}version: (\S+)$/.exec(lines.shift())?.[1];
        if (name === "@ocw/contracts") assert.equal(resolution, "link:../../packages/contracts");
        else if (name === "react" || name === "@types/react") assert.equal(resolution, spec);
        else {
          assert.ok(resolution.startsWith(spec + "("));
          const peerVersions = Array.from(resolution.matchAll(/\(react@([^)]+)\)/g), (m) => m[1]);
          assert.deepEqual([...new Set(peerVersions)], [runtime.react]);
        }
      }
    }
    assert.deepEqual(lines, []);
  }
}

export function verifyFrozen({ base, lock, policy, graph, approval }) {
  assert.equal(digest(base), graph.base);
  assert.equal(digest(lock), graph.lock);
  assert.equal(digest(policy), graph.policy);
  assert.match(policy, /^saveExact: true$/m);
  assert.match(policy, /^minimumReleaseAge: 10080$/m);
  assert.match(policy, /^allowBuilds:$/m);
  const { manager, deps: before } = packages(base);
  const { manager: nextManager, deps: after } = packages(lock);
  assert.deepEqual(nextManager, manager);
  for (const [id, integrity] of before) assert.equal(after.get(id), integrity);
  const additions = graph.artifacts.map((a) => [`${a.name}@${a.version}`, a.sha512]);
  for (const [id, integrity] of additions) assert.equal(after.get(id), integrity);
  const reviewed = new Set(additions.map(([key]) => key));
  for (const key of after.keys()) assert.ok(before.has(key) || reviewed.has(key), `Missing review of ${key}`);
  const receipt = reviewGraph(graph, approval);
  if (graph.profile === "mobile") {
    verifyMobileInputs({
      manifest: JSON.parse(read("apps/mobile/package.manifest.json")),
      base,
      lock,
      graph,
      source: sourceRevision(),
      web: checkWebEvidence(),
    });
  }
  return receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , base, lock, record, approved] = process.argv;
  const hash = verifyFrozen({
    base: read(base),
    lock: read(lock),
    policy: read("pnpm-workspace.yaml"),
    graph: JSON.parse(read(record)),
    approval: JSON.parse(read(approved)),
  });
  console.log(`Verified dependency review ${hash}`);
}
